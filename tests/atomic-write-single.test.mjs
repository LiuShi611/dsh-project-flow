/**
 * 原子写只能有一份实现。
 *
 * 任务书那条说的是「persistence/atomic.mjs 的 writeFileAtomic 与 shared/fs.mjs
 * 的 writeFileAtomic 是两套语义不同的实现」。实际代码里这两个文件都不存在
 * ——真正的第二份不在这儿，而是在 `evidence.mjs::writeEvidence` 里内联了一份
 * 长得几乎一样的 tmp+rename：同样先写临时文件、同样在 Windows 被占用时退回
 * 覆盖、同样的 `.tmp-` 命名，但退避重试、失败清理、报错口径各写了一遍。
 *
 * 于是问题比任务书写的更大一点：不是「两个模块里各有一份」，而是「一份在
 * 共用工具里，另一份散在业务文件里，谁都不知道对方存在」。改一处忘一处，
 * 证据包和 state.json 的可靠性就分叉了。
 *
 * 这套测试盯四件事：
 *   1. 全仓库只有一处「造 .tmp- 临时名 + rename」的代码
 *   2. 唯一那处是 shared/util.mjs 的 writeFileAtomic
 *   3. 其它地方（这里点名 evidence.mjs）是转调，不是自己再写一遍
 *   4. 转调之后行为没变：覆盖、覆盖坏文件、不留临时文件、出错不回退成半截
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { LIVE_DIR, sourceFiles } from './paths.mjs'

const files = sourceFiles()

/** 造一个 `.tmp-` 临时文件名的地方。 */
function tmpNameBuilders() {
  const hits = []
  for (const [name, text] of Object.entries(files)) {
    if (/\.tmp-\$\{/u.test(text)) hits.push(name)
  }
  return hits.sort()
}

/** 直接 import node:fs/promises 里 rename 的文件。 */
function renameImporters() {
  const hits = []
  for (const [name, text] of Object.entries(files)) {
    for (const match of text.matchAll(/import\s*\{([^}]*)\}\s*from\s*'node:fs\/promises'/gu)) {
      if (/\brename\b/u.test(match[1])) hits.push(name)
    }
  }
  return hits.sort()
}

test('全仓库只有一处造 .tmp- 临时名：唯一实现不许有第二份', () => {
  assert.deepEqual(
    tmpNameBuilders(),
    ['shared/util.mjs'],
    '原子写的临时文件名只该由 shared/util.mjs 拼；这里列出了所有拼 .tmp- 的文件',
  )
})

test('只有 shared/util.mjs 从 node:fs/promises 拿 rename 做落盘', () => {
  // persistence/ 里那几个 rename 是「把坏文件挪走」和「日志轮转」，不是落盘；
  // 这里量的是「谁在拿 rename 当成写文件的手段」。
  const importers = renameImporters()
  assert.deepEqual(
    importers.filter(
      name =>
        name !== 'persistence/log.mjs' &&
        name !== 'persistence/recovery.mjs' &&
        name !== 'persistence/state.mjs' &&
        name !== 'persistence/lock.mjs',
    ),
    ['shared/util.mjs'],
    '落盘用的 rename 只该出现在 shared/util.mjs',
  )
})

test('writeFileAtomic 只从 shared/util.mjs 导出，shared/fs.mjs 不再自带一份', async () => {
  const util = await import(pathToFileURL(join(LIVE_DIR, 'shared', 'util.mjs')).href)
  assert.equal(typeof util.writeFileAtomic, 'function')

  const fsMod = await import(pathToFileURL(join(LIVE_DIR, 'shared', 'fs.mjs')).href)
  assert.equal('writeFileAtomic' in fsMod, false, 'shared/fs.mjs 又长出了一份 writeFileAtomic——两份语义迟早分叉')
})

test('evidence.mjs 的 writeEvidence 是转调，自己不再写 tmp、不再 import rename', () => {
  const text = files['evidence.mjs']
  assert.ok(text !== undefined, '没找到 evidence.mjs')
  assert.ok(
    /import\s*\{[^}]*writeFileAtomic[^}]*\}\s*from\s*'\.\/shared\/util\.mjs'/u.test(text),
    'writeEvidence 应该从 shared/util.mjs 取 writeFileAtomic',
  )
  assert.ok(
    !/import\s*\{[^}]*\brename\b[^}]*\}\s*from\s*'node:fs\/promises'/u.test(text),
    'evidence.mjs 不该再从 node:fs/promises 拿 rename 自己落盘',
  )
  assert.ok(!/\.tmp-\$\{/u.test(text), 'evidence.mjs 里还有第二份临时文件命名')
})

test('两处注释都写了为什么只有一个：改一处就够', () => {
  const util = files['shared/util.mjs']
  const evidence = files['evidence.mjs']
  // 断言的是「注释里点明了唯一性」，不是某句原话——原话改了不该红
  assert.ok(
    /唯一|只留一个|只有.{0,6}一份|唯一实现|一份实现/u.test(util),
    'shared/util.mjs 的原子写注释要说明这是唯一实现',
  )
  assert.ok(
    /唯一|只留一个|只有.{0,6}一份|不再自己写|转调/u.test(evidence),
    'evidence.mjs 的转调处要说明为什么不再自己写一份',
  )
})

// ── 行为：转调之后语义没变 ────────────────────────────────

const { writeEvidence, readEvidence, EVIDENCE_FILE } = await import(pathToFileURL(join(LIVE_DIR, 'evidence.mjs')).href)

test('writeEvidence 落盘能读回来', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-single-'))
  try {
    const payload = { schema: 3, requirement_met: true }
    const path = await writeEvidence(dir, payload)
    assert.equal(path, join(dir, EVIDENCE_FILE))
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), payload)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('writeEvidence 覆盖坏文件：半截 JSON 也整体换掉，不留临时文件', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-single-'))
  try {
    const path = join(dir, EVIDENCE_FILE)
    await writeFile(path, '{"schema": 3, "requirement_', 'utf8')
    await writeEvidence(dir, { schema: 3, requirement_met: false })
    const parsed = JSON.parse(await readFile(path, 'utf8'))
    assert.equal(parsed.requirement_met, false)
    const left = (await readdir(dir)).filter(name => name.includes('.tmp-'))
    assert.deepEqual(left, [], `留下了临时文件：${left.join(', ')}`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('writeEvidence 目录不存在时抛错，不静默吞掉', async () => {
  const missing = join(tmpdir(), `pf-single-missing-${Date.now()}`, 'nope')
  await assert.rejects(() => writeEvidence(missing, { schema: 3 }))
})

test('readEvidence 读到坏文件返回 undefined，不抛', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-single-'))
  try {
    await writeFile(join(dir, EVIDENCE_FILE), 'not json', 'utf8')
    assert.equal(await readEvidence(dir), undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
