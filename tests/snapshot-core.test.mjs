/**
 * 快照核心：diff 要看得见「从没被 add 过的新文件」，回滚要删得掉它们。
 *
 * 这一套盯的是 0.10.1 修的那个根：`git diff <commit>` 只比较提交和索引，
 * 实施段新建、又没被 add 的文件两边都没有——于是 diff 里不出现、回滚时
 * 也不会被删，用户看到的现象是「回滚了，新文件还在」。八类场景各自独立，
 * 失败时能直接看出坏在哪一步。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { LIVE_DIR } from './paths.mjs'

const mod = await import(pathToFileURL(join(LIVE_DIR, 'index.js')).href)
const {
  takeSnapshot,
  snapshotDiff,
  restoreAll,
  restorePrecise,
  attemptFiles,
  pruneSnapshots,
  listSnapshots,
  gitAvailable,
} = mod

const PROJECT = 'demo'

const ready = (await gitAvailable()) === true
if (!ready) {
  // 不能静默 exit 0：那会让「没装 git 的机器」看起来像全过。
  console.log('⚠️ 跳过快照核心：这台机器上没有可用的 git，快照与回滚不可用')
}

/** 平台不支持的用例统一写成 skip，而不是删掉。 */
const needGit = { skip: ready ? false : '没有可用的 git' }

async function withWorkspace(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'pf-snap-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const exists = async path => {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

const read = async path => readFile(path, 'utf8')

// ── a 未跟踪文件进 diff ──────────────────────────────────────

test('diff：新建的文件（从没 add 过）也在差异里，中文路径是字面不是八进制', needGit, async () => {
  await withWorkspace(async dir => {
    await writeFile(join(dir, 'base.txt'), 'base\n', 'utf8')
    const before = await takeSnapshot(dir, PROJECT, '基线')
    assert.equal(before.ok, true, before.reason)
    await writeFile(join(dir, 'new.txt'), 'new\n', 'utf8')
    await writeFile(join(dir, '中文.txt'), '内容\n', 'utf8')
    const diff = await snapshotDiff(dir, PROJECT, before.commit)
    const byPath = new Map(diff.map(entry => [entry.path, entry.status]))
    assert.equal(byPath.get('new.txt'), '新增')
    assert.equal(byPath.get('中文.txt'), '新增', `中文路径没字面出现，实际有：${diff.map(e => e.path).join(' / ')}`)
    assert.ok(!diff.some(entry => /\\\d{3}/u.test(entry.path)), '路径里不该出现八进制转义')
  })
})

// ── b full 回滚删新增 ────────────────────────────────────────

test('full 回滚：新增文件被删掉，改过的那份回到快照内容，回滚后无差异', needGit, async () => {
  await withWorkspace(async dir => {
    await writeFile(join(dir, 'changed.txt'), '旧\n', 'utf8')
    const before = await takeSnapshot(dir, PROJECT, '基线')
    assert.equal(before.ok, true, before.reason)
    await writeFile(join(dir, 'changed.txt'), '新\n', 'utf8')
    await writeFile(join(dir, 'new.txt'), 'added\n', 'utf8')

    const result = await restoreAll(dir, PROJECT, before.commit)
    assert.equal(result.ok, true, result.reason)
    assert.ok(result.removed >= 1, `removed=${result.removed}`)
    assert.equal(await exists(join(dir, 'new.txt')), false, '新增文件没被删掉')
    assert.equal(await read(join(dir, 'changed.txt')), '旧\n')
    assert.deepEqual(await snapshotDiff(dir, PROJECT, before.commit), [])
  })
})

// ── c precise 回滚删新增 ────────────────────────────────────

test('precise 回滚：清单里的新增文件被删，清单外的不动', needGit, async () => {
  await withWorkspace(async dir => {
    await writeFile(join(dir, 'changed.txt'), '旧\n', 'utf8')
    await writeFile(join(dir, 'keep.txt'), '原样\n', 'utf8')
    const before = await takeSnapshot(dir, PROJECT, '基线')
    assert.equal(before.ok, true, before.reason)
    await writeFile(join(dir, 'changed.txt'), '新\n', 'utf8')
    await writeFile(join(dir, 'new.txt'), 'added\n', 'utf8')

    const scoped = await restorePrecise(dir, PROJECT, before.commit, ['changed.txt', 'new.txt'])
    assert.equal(scoped.ok, true, scoped.reason)
    assert.equal(scoped.removed, 1)
    assert.equal(await exists(join(dir, 'new.txt')), false, '新增文件没被删掉')
    assert.equal(await read(join(dir, 'changed.txt')), '旧\n')

    // scope 生效：只传 changed.txt 时，new.txt 不在清单里，不许删
    await writeFile(join(dir, 'new.txt'), 'added\n', 'utf8')
    const narrow = await restorePrecise(dir, PROJECT, before.commit, ['changed.txt'])
    assert.equal(narrow.ok, true, narrow.reason)
    assert.equal(await exists(join(dir, 'new.txt')), true, '清单外的文件被误删了')
  })
})

test('precise 回滚：删除后因此变空的目录会被清掉，非空目录保留', needGit, async () => {
  await withWorkspace(async dir => {
    await writeFile(join(dir, 'base.txt'), 'base\n', 'utf8')
    const before = await takeSnapshot(dir, PROJECT, '基线')
    assert.equal(before.ok, true, before.reason)
    await mkdir(join(dir, 'made', 'deep'), { recursive: true })
    await writeFile(join(dir, 'made', 'deep', 'a.txt'), 'a\n', 'utf8')
    await writeFile(join(dir, 'made', 'b.txt'), 'b\n', 'utf8')

    const result = await restorePrecise(dir, PROJECT, before.commit, ['made/b.txt'])
    assert.equal(result.ok, true, result.reason)
    assert.equal(await exists(join(dir, 'made', 'b.txt')), false)
    assert.equal(await exists(join(dir, 'made')), true, '非空目录不该被删')
    assert.equal(await exists(join(dir, 'base.txt')), true)
  })
})

// ── d 台账以 diff 为准，自述只作补充 ───────────────────────
//
// 这一块原来叫「模型没写 files 时退回 diff，写了就以它为准」，断言是
// 「自述非空时不该再算 diff」。那句话本身是 bug：它让补丁台账、越界检查、
// 证据包的 files_modified 三件事全由模型一句话决定，而 README 写的是
// 「台账记的是插件通过快照 diff 看到的实际改动」。
//
// 2026-12-09 改成以 diff 为准（要求 5），这条断言跟着反过来。改的是断言，
// 不是测试的意图：原来要守的是「台账里得有真实改动」，这个意图没变。

test('台账：一律以快照 diff 为准，自述不能盖掉它', needGit, async () => {
  await withWorkspace(async dir => {
    await writeFile(join(dir, 'base.txt'), 'base\n', 'utf8')
    const before = await takeSnapshot(dir, PROJECT, '基线')
    assert.equal(before.ok, true, before.reason)
    await writeFile(join(dir, 'new.txt'), 'new\n', 'utf8')

    const missing = await attemptFiles(dir, PROJECT, before.commit, undefined)
    assert.ok(missing.includes('new.txt'), `undefined 时没记录到 new.txt：${missing.join(' / ')}`)
    const empty = await attemptFiles(dir, PROJECT, before.commit, [])
    assert.ok(empty.includes('new.txt'), `空数组时没记录到 new.txt：${empty.join(' / ')}`)
    // 自述了一个实际不存在的文件：清单里只能是真实改动，不能是它说的那个
    const claimed = await attemptFiles(dir, PROJECT, before.commit, ['only/this.txt'])
    assert.deepEqual(claimed, ['new.txt'], '自述非空时也要算 diff，且以 diff 为准')
    assert.deepEqual(await attemptFiles(dir, PROJECT, '', undefined), [], '没有快照就没有 diff 可退')
  })
})

// ── e 用户手建与模型改动可区分 ──────────────────────────────

test('区分：快照后的两次改动，各归各的那一段 diff', needGit, async () => {
  await withWorkspace(async dir => {
    await writeFile(join(dir, 'base.txt'), 'base\n', 'utf8')
    const before = await takeSnapshot(dir, PROJECT, '实施前')
    assert.equal(before.ok, true, before.reason)
    await writeFile(join(dir, 'model.txt'), 'model\n', 'utf8')
    const after = await takeSnapshot(dir, PROJECT, '实施后')
    assert.equal(after.ok, true, after.reason)
    await writeFile(join(dir, 'user.txt'), 'user\n', 'utf8')

    const fromAfter = (await snapshotDiff(dir, PROJECT, after.commit)).map(entry => entry.path)
    assert.ok(fromAfter.includes('user.txt'), `after 之后没看到 user.txt：${fromAfter.join(' / ')}`)
    assert.ok(!fromAfter.includes('model.txt'), 'model.txt 是快照里的内容，不该算 after 之后的改动')

    const fromBefore = (await snapshotDiff(dir, PROJECT, before.commit)).map(entry => entry.path)
    assert.ok(fromBefore.includes('model.txt'))
    assert.ok(fromBefore.includes('user.txt'))
  })
})

// ── f snapshotExcludes 排除的文件不被误删 ───────────────────

test('排除规则：快照忽略的文件既不进 diff，也不会被回滚删掉', needGit, async () => {
  await withWorkspace(async dir => {
    await writeFile(join(dir, 'base.txt'), 'base\n', 'utf8')
    const before = await takeSnapshot(dir, PROJECT, '基线')
    assert.equal(before.ok, true, before.reason)
    await mkdir(join(dir, 'node_modules'), { recursive: true })
    await writeFile(join(dir, 'node_modules', 'keep.txt'), 'keep\n', 'utf8')
    await mkdir(join(dir, '.project-flow', 'x'), { recursive: true })
    await writeFile(join(dir, '.project-flow', 'x', 'y.txt'), 'y\n', 'utf8')

    const diff = await snapshotDiff(dir, PROJECT, before.commit)
    assert.ok(!diff.some(entry => entry.path.startsWith('node_modules/')), 'node_modules 不该进 diff')
    assert.ok(!diff.some(entry => entry.path.startsWith('.project-flow/')), '.project-flow 不该进 diff')

    const result = await restoreAll(dir, PROJECT, before.commit)
    assert.equal(result.ok, true, result.reason)
    assert.equal(await exists(join(dir, 'node_modules', 'keep.txt')), true, '被排除的文件被误删了')
    assert.equal(await exists(join(dir, '.project-flow', 'x', 'y.txt')), true, '.project-flow 里的文件被误删了')
  })
})

// ── g pruneSnapshots 截断数量正确 ───────────────────────────

test('截断：留 3 张之后 rev-list 就是 3 条，pruned 数与最新内容都对得上', needGit, async () => {
  await withWorkspace(async dir => {
    for (let i = 0; i < 6; i += 1) {
      await writeFile(join(dir, 'c.txt'), `${i}\n`, 'utf8')
      const snap = await takeSnapshot(dir, PROJECT, `第 ${i + 1} 张`)
      assert.equal(snap.ok, true, snap.reason)
    }
    const before = (await listSnapshots(dir, PROJECT, 20)).length
    assert.equal(before, 6)

    const pruned = await pruneSnapshots(dir, PROJECT, 3)
    assert.equal(pruned.ok, true, pruned.reason)
    assert.equal(pruned.pruned, 3)
    const after = await listSnapshots(dir, PROJECT, 20)
    assert.equal(after.length, 3)
    assert.deepEqual(
      after.map(item => item.label),
      ['第 6 张', '第 5 张', '更早的快照已截断'],
    )
    // 最新快照的树内容必须仍是最后一次写入的 5\n，绝不能倒退回旧版本
    await writeFile(join(dir, 'c.txt'), 'dirty\n', 'utf8')
    const restored = await restoreAll(dir, PROJECT, after[0].commit)
    assert.equal(restored.ok, true, restored.reason)
    assert.equal(await readFile(join(dir, 'c.txt'), 'utf8'), '5\n')
  })
})

// ── h snapshotKeep 生效 ─────────────────────────────────────

test('保留上限：takeSnapshot 带 keep 时自己就把数量截到该值且保留最新内容', needGit, async () => {
  await withWorkspace(async dir => {
    for (let i = 0; i < 5; i += 1) {
      await writeFile(join(dir, 'c.txt'), `${i}\n`, 'utf8')
      const snap = await takeSnapshot(dir, PROJECT, `第 ${i + 1} 张`, { keep: 2 })
      assert.equal(snap.ok, true, snap.reason)
    }
    const list = await listSnapshots(dir, PROJECT, 20)
    assert.equal(list.length, 2)
    assert.deepEqual(
      list.map(item => item.label),
      ['第 5 张', '更早的快照已截断'],
    )
    await writeFile(join(dir, 'c.txt'), 'dirty\n', 'utf8')
    const restored = await restoreAll(dir, PROJECT, list[0].commit)
    assert.equal(restored.ok, true, restored.reason)
    assert.equal(await readFile(join(dir, 'c.txt'), 'utf8'), '4\n')
  })
})
