/**
 * 补丁台账（T2）的单测。
 *
 * 盯四件事：
 *   1. 台账逐行 JSON 追加写，不覆盖
 *   2. 坏 JSON 行报错，不静默跳过
 *   3. ledger 回滚只动台账里的文件，不碰别的
 *   4. normalizedPatchPath 把反斜杠统一成正斜杠
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises'
import { existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { LIVE_DIR } from './paths.mjs'

const mod = await import(pathToFileURL(join(LIVE_DIR, 'index.js')).href + `?t=${Date.now()}`)
const {
  normalizedPatchPath,
  appendLedgerEntry,
  readLedger,
  recordFileWrite,
  commitLedgerEntry,
  rollbackByLedger,
  checkLedgerCoverage,
} = mod

async function withTempProject(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'pf-ledger-'))
  const project = 'test-ledger'
  const cwd = dir
  try {
    return await fn({ cwd, project, dir })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ── normalizedPatchPath ───────────────────────────────────────

test('反斜杠统一成正斜杠', () => {
  assert.equal(normalizedPatchPath('src\\a.ts'), 'src/a.ts')
  assert.equal(normalizedPatchPath('src\\sub\\b.ts'), 'src/sub/b.ts')
  assert.equal(normalizedPatchPath('src/a.ts'), 'src/a.ts')
  assert.equal(normalizedPatchPath('.\\src\\c.ts'), 'src/c.ts')
  assert.equal(normalizedPatchPath(''), '')
})

test('同一文件两种斜杠归一后是同一个 key', () => {
  const a = normalizedPatchPath('src\\a.ts')
  const b = normalizedPatchPath('src/a.ts')
  assert.equal(a, b)
})

// ── 追加写 ────────────────────────────────────────────────────

test('台账逐行 JSON 追加写，不覆盖', async () => {
  await withTempProject(async ({ cwd, project }) => {
    appendLedgerEntry(cwd, project, {
      index: 1,
      batchId: 'R1',
      stage: 3,
      path: 'src/a.ts',
      beforeSha: 'aaa',
      afterSha: 'bbb',
      status: 'applied',
      ts: '2026-01-01T00:00:00Z',
    })
    appendLedgerEntry(cwd, project, {
      index: 2,
      batchId: 'R1',
      stage: 3,
      path: 'src/b.ts',
      beforeSha: null,
      afterSha: 'ccc',
      status: 'applied',
      ts: '2026-01-01T00:00:01Z',
    })
    const entries = readLedger(cwd, project)
    assert.equal(entries.length, 2)
    assert.equal(entries[0].path, 'src/a.ts')
    assert.equal(entries[1].path, 'src/b.ts')
    assert.equal(entries[1].beforeSha, null)
  })
})

test('台账不存在时读出来是空表，不抛错', async () => {
  await withTempProject(async ({ cwd, project }) => {
    assert.deepEqual(readLedger(cwd, project), [])
  })
})

// ── 坏 JSON 行 ────────────────────────────────────────────────

test('坏 JSON 行报错并列出行号，不静默跳过', async () => {
  await withTempProject(async ({ cwd, project }) => {
    const path = join(cwd, '.project-flow', project, 'ledger', 'patch-ledger.jsonl')
    await mkdir(join(cwd, '.project-flow', project, 'ledger'), { recursive: true })
    // 第一行是好的，第二行是坏的
    writeFileSync(path, '{"index":1,"path":"a.ts"}\n{bad json}\n', 'utf8')
    assert.throws(() => readLedger(cwd, project), /坏 JSON/u)
    assert.throws(() => readLedger(cwd, project), /第 2 行/u)
  })
})

test('台账回滚遇到坏 JSON 时拒绝执行，一个文件都不动', async () => {
  await withTempProject(async ({ cwd, project, dir }) => {
    // 先放一个文件
    await mkdir(join(dir, 'src'), { recursive: true })
    await writeFile(join(dir, 'src/a.ts'), 'hello\n', 'utf8')
    // 台账里放一行好的 + 一行坏的
    const path = join(cwd, '.project-flow', project, 'ledger', 'patch-ledger.jsonl')
    await mkdir(join(cwd, '.project-flow', project, 'ledger'), { recursive: true })
    writeFileSync(
      path,
      '{"index":1,"batchId":"R1","stage":3,"path":"src/a.ts","beforeSha":null,"afterSha":"abc","status":"applied"}\n{broken}\n',
      'utf8',
    )
    // 回滚必须拒绝
    await assert.rejects(() => rollbackByLedger(cwd, project), /坏 JSON/u)
    // 文件还在
    assert.ok(existsSync(join(dir, 'src/a.ts')))
  })
})

// ── ledger 回滚：走快照仓库，真还原内容 ─────────────────────
//
// 这一组是任务书的四个场景。老实现只比 beforeSha（而且是写入后才算的），
// 所以「回滚」从来没改过任何文件，测试也一直是绿的——测的是「没坏」不是「有用」。
// 现在每条都要求：内容真的变回去了。

/** 建一个带 git 快照仓库的最小工作区。 */
async function withSnapshotProject(fn) {
  const { execFileSync } = await import('node:child_process')
  const dir = await mkdtemp(join(tmpdir(), 'pf-ledger-snap-'))
  const project = 'test-ledger'
  const gitDir = join(dir, '.project-flow', project, 'snap.git')
  const git = args => execFileSync('git', [`--git-dir=${gitDir}`, `--work-tree=${dir}`, ...args], { cwd: dir })

  await mkdir(gitDir, { recursive: true })
  execFileSync('git', ['init', '--bare', '--quiet', gitDir], { cwd: dir })
  git(['config', 'core.bare', 'false'])
  git(['config', 'core.worktree', dir])
  git(['config', 'user.name', 'test'])
  git(['config', 'user.email', 't@t.local'])
  git(['config', 'commit.gpgsign', 'false'])

  /** 打一张快照，返回 commit sha。 */
  const snap = label => {
    git(['add', '-A'])
    git(['commit', '--quiet', '--allow-empty', '-m', label])
    return git(['rev-parse', 'HEAD']).toString().trim()
  }
  try {
    return await fn({ cwd: dir, project, dir, snap, git })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('回滚：修改已有文件，内容真的回到修改前', async () => {
  await withSnapshotProject(async ({ cwd, project, dir, snap }) => {
    await mkdir(join(dir, 'src'), { recursive: true })
    await writeFile(join(dir, 'src/a.ts'), 'v1 原文\n', 'utf8')
    const before = snap('实施前')

    // 实施段改写
    await writeFile(join(dir, 'src/a.ts'), 'v2 被改坏了\n', 'utf8')
    const entry = await recordFileWrite(cwd, project, 'src/a.ts', 'R1', 3, 1, before)
    commitLedgerEntry(cwd, project, entry, 'sha-after')

    const result = await rollbackByLedger(cwd, project, { dryRun: false })
    assert.equal(result.ok, true, `回滚应成功：${JSON.stringify(result.failed)}`)
    assert.equal(await readFile(join(dir, 'src/a.ts'), 'utf8'), 'v1 原文\n', '文件内容必须真的回到实施前')
  })
})

test('回滚：新增文件，回滚后它被删掉', async () => {
  await withSnapshotProject(async ({ cwd, project, dir, snap }) => {
    await mkdir(join(dir, 'src'), { recursive: true })
    await writeFile(join(dir, 'src/keep.ts'), '原有文件\n', 'utf8')
    const before = snap('实施前')

    // 实施段新建一个文件。
    //
    // `existedBefore: false` 必须显式给：回滚靠它决定「该不该删」。以前这里
    // 不给也能删，因为旧实现拿「快照里查不到」去推「写入前不存在」——那条推断
    // 在快照排除目录（dist/、build/）上会把用户的成果一起删掉（RT-033②）。
    // 现在不确定就 blocked，宁可回滚不成，不许猜着删。
    await writeFile(join(dir, 'src/new.ts'), '新建的\n', 'utf8')
    const entry = await recordFileWrite(cwd, project, 'src/new.ts', 'R1', 3, 1, before, { existedBefore: false })
    commitLedgerEntry(cwd, project, entry, 'sha-after')

    const result = await rollbackByLedger(cwd, project, { dryRun: false })
    assert.equal(result.ok, true, `回滚应成功：${JSON.stringify(result.failed)}`)
    assert.equal(existsSync(join(dir, 'src/new.ts')), false, '新增的文件要被删掉')
    assert.equal(await readFile(join(dir, 'src/keep.ts'), 'utf8'), '原有文件\n', '没在台账里的文件不动')
  })
})

test('回滚：用户在实施后又手改过，仍然回到实施前而不是覆盖成别的东西', async () => {
  await withSnapshotProject(async ({ cwd, project, dir, snap }) => {
    await mkdir(join(dir, 'src'), { recursive: true })
    await writeFile(join(dir, 'src/a.ts'), 'v1 原文\n', 'utf8')
    const before = snap('实施前')

    await writeFile(join(dir, 'src/a.ts'), 'v2 实施改写\n', 'utf8')
    const entry = await recordFileWrite(cwd, project, 'src/a.ts', 'R1', 3, 1, before)
    commitLedgerEntry(cwd, project, entry, 'sha-after')

    // 用户之后又手动改了一版
    await writeFile(join(dir, 'src/a.ts'), 'v3 用户手改\n', 'utf8')

    const result = await rollbackByLedger(cwd, project, { dryRun: false })
    assert.equal(result.ok, true, `回滚应成功：${JSON.stringify(result.failed)}`)
    // 语义是「回到这批写入之前」，所以是 v1，不是 v3 也不是 v2
    assert.equal(
      await readFile(join(dir, 'src/a.ts'), 'utf8'),
      'v1 原文\n',
      '回滚的语义是回到这批写入之前，用户手改的那版会被 pre-rollback 快照保住',
    )
  })
})

test('回滚：默认干跑，一个文件都不动、台账也不追加', async () => {
  await withSnapshotProject(async ({ cwd, project, dir, snap }) => {
    await mkdir(join(dir, 'src'), { recursive: true })
    await writeFile(join(dir, 'src/a.ts'), 'v1 原文\n', 'utf8')
    const before = snap('实施前')

    await writeFile(join(dir, 'src/a.ts'), 'v2 改坏\n', 'utf8')
    const entry = await recordFileWrite(cwd, project, 'src/a.ts', 'R1', 3, 1, before)
    commitLedgerEntry(cwd, project, entry, 'sha-after')

    const beforeEntries = readLedger(cwd, project).length
    // 不传 dryRun：默认必须是干跑
    const result = await rollbackByLedger(cwd, project)
    assert.equal(result.dryRun, true, '默认必须干跑')
    assert.equal(await readFile(join(dir, 'src/a.ts'), 'utf8'), 'v2 改坏\n', '干跑不许动磁盘')
    assert.equal(readLedger(cwd, project).length, beforeEntries, '干跑不许追加台账')
    // 但要说清会动什么
    assert.ok(Array.isArray(result.plan) && result.plan.length > 0, '干跑要给出计划')
    assert.equal(result.plan[0].action, 'restore')
  })
})

test('回滚：老条目没记快照时明确报还原不了，不假装成功', async () => {
  await withTempProject(async ({ cwd, project, dir }) => {
    await mkdir(join(dir, 'src'), { recursive: true })
    await writeFile(join(dir, 'src/a.ts'), '改过的内容\n', 'utf8')
    // 模拟老版本写的条目：只有 beforeSha，没有 beforeCommit
    appendLedgerEntry(cwd, project, {
      index: 1,
      batchId: 'R1',
      stage: 3,
      path: 'src/a.ts',
      beforeSha: 'deadbeef',
      afterSha: 'deadbeef',
      status: 'applied',
      ts: '2026-01-01',
    })
    const result = await rollbackByLedger(cwd, project, { dryRun: false })
    assert.equal(result.ok, false, '还原不了就必须报失败')
    assert.ok(
      result.failed.some(line => /没有内容来源/u.test(line)),
      JSON.stringify(result.failed),
    )
    assert.equal(await readFile(join(dir, 'src/a.ts'), 'utf8'), '改过的内容\n', '没来源就不动文件')
  })
})

// ── 越界检测 ──────────────────────────────────────────────────

test('越界检测：台账里的文件算 in，不在的算 outOfBounds', async () => {
  await withTempProject(async ({ cwd, project }) => {
    appendLedgerEntry(cwd, project, {
      index: 1,
      batchId: 'R1',
      stage: 3,
      path: 'src/a.ts',
      beforeSha: null,
      afterSha: 'abc',
      status: 'applied',
      ts: '2026-01-01',
    })
    appendLedgerEntry(cwd, project, {
      index: 2,
      batchId: 'R1',
      stage: 3,
      path: 'src/b.ts',
      beforeSha: null,
      afterSha: 'def',
      status: 'applied',
      ts: '2026-01-01',
    })
    const coverage = checkLedgerCoverage(cwd, project, ['src/a.ts', 'src/c.ts', 'src\\b.ts'])
    assert.equal(coverage.total, 3)
    assert.equal(coverage.inLedger, 2)
    assert.deepEqual(coverage.outOfBounds, ['src/c.ts'])
  })
})

test('越界检测：反斜杠路径归一后能对上台账里的正斜杠', async () => {
  await withTempProject(async ({ cwd, project }) => {
    appendLedgerEntry(cwd, project, {
      index: 1,
      batchId: 'R1',
      stage: 3,
      path: 'src/sub/a.ts',
      beforeSha: null,
      afterSha: 'abc',
      status: 'applied',
      ts: '2026-01-01',
    })
    const coverage = checkLedgerCoverage(cwd, project, ['src\\sub\\a.ts'])
    assert.equal(coverage.outOfBounds.length, 0)
  })
})

// ── recordFileWrite + commitLedgerEntry ───────────────────────

test('recordFileWrite 拿到 beforeSha，commitLedgerEntry 补 afterSha 并追加台账', async () => {
  await withTempProject(async ({ cwd, project, dir }) => {
    await mkdir(join(dir, 'src'), { recursive: true })
    await writeFile(join(dir, 'src/a.ts'), 'before\n', 'utf8')
    const entry = await recordFileWrite(cwd, project, 'src/a.ts', 'R1', 3, 1)
    assert.ok(entry.beforeSha !== null)
    assert.equal(entry.path, 'src/a.ts')
    assert.equal(entry.status, 'pending')
    // 改文件
    await writeFile(join(dir, 'src/a.ts'), 'after\n', 'utf8')
    const { createHash } = await import('node:crypto')
    const shaAfter = createHash('sha256').update('after\n').digest('hex')
    const committed = commitLedgerEntry(cwd, project, entry, shaAfter)
    assert.equal(committed.status, 'applied')
    assert.equal(committed.afterSha, shaAfter)
    // 台账里有这条
    const entries = readLedger(cwd, project)
    assert.equal(entries.length, 1)
    assert.equal(entries[0].path, 'src/a.ts')
    assert.equal(entries[0].status, 'applied')
  })
})

test('回滚跳过已 reverted 的 batch，且拒绝越界路径并清理空父目录', async () => {
  await withSnapshotProject(async ({ cwd, project, dir, snap }) => {
    await mkdir(join(dir, 'src'), { recursive: true })
    await writeFile(join(dir, 'src/a.ts'), 'v1\n', 'utf8')
    const s1 = snap('R1 前')

    await writeFile(join(dir, 'src/a.ts'), 'v2\n', 'utf8')
    const e1 = await recordFileWrite(cwd, project, 'src/a.ts', 'R1', 3, 1, s1)
    commitLedgerEntry(cwd, project, e1, 'sha-r1')

    const s2 = snap('R2 前')
    await mkdir(join(dir, 'nested/deep'), { recursive: true })
    await writeFile(join(dir, 'nested/deep/new.ts'), 'new\n', 'utf8')
    // 同上：新建出来的文件必须显式标 existedBefore: false 才允许按删除回滚。
    const e2 = await recordFileWrite(cwd, project, 'nested/deep/new.ts', 'R2', 3, 2, s2, { existedBefore: false })
    commitLedgerEntry(cwd, project, e2, 'sha-r2')

    const first = await rollbackByLedger(cwd, project, { dryRun: false })
    assert.equal(first.ok, true)
    assert.equal(first.batchId, 'R2')
    assert.equal(existsSync(join(dir, 'nested/deep/new.ts')), false)
    assert.equal(existsSync(join(dir, 'nested')), false, '新增文件删掉后空父目录要清掉')

    const second = await rollbackByLedger(cwd, project, { dryRun: false })
    assert.equal(second.ok, true)
    assert.equal(second.batchId, 'R1', '第二次回滚必须跳过已回滚的 R2，回到 R1')
    assert.equal(await readFile(join(dir, 'src/a.ts'), 'utf8'), 'v1\n')

    const third = await rollbackByLedger(cwd, project, { dryRun: false })
    assert.equal(third.ok, false)
    assert.match(third.reason, /已全部回滚/u)

    // 越界路径必须被拦截
    appendLedgerEntry(cwd, project, {
      index: 99,
      batchId: 'R3',
      stage: 3,
      path: '../escape.txt',
      beforeSha: null,
      afterSha: 'abc',
      beforeCommit: s1,
      status: 'applied',
      ts: '2026-01-01',
    })
    const escaped = await rollbackByLedger(cwd, project, { dryRun: false })
    assert.equal(escaped.ok, false)
    assert.ok(escaped.failed.some(line => /越出工作区/u.test(line)))
  })
})
