/**
 * 补丁台账必须以快照 diff 为准，模型自述只能作为补充字段。
 *
 * 现状（修之前实测）：
 *
 *   attemptFiles(cwd, p, 'deadbeef', ['a.ts'])   →  ['a.ts']
 *
 * 它压根不看真实改动，自述非空就直接返回。于是下游三件事全被模型的一句话
 * 决定了：
 *
 *   1. **补丁台账**记的是「它说改了哪些文件」，不是「实际改了哪些」。
 *      回滚按台账走，于是漏报的文件永远撤不掉。
 *   2. **越界检查**拿的也是这份清单。它说没碰 `src/legacy`，检查就看不见
 *      真的碰了——「不许碰」这个承诺靠自述兑现，等于没兑现。
 *   3. 证据包的 `files_modified` 跟着错。
 *
 * 而 README / CHANGELOG 的说法是「台账记的是插件通过快照 diff 看到的实际
 * 改动」「它说不说谎都一样」。这两句话在修之前是不成立的。
 *
 * 修法：先算 diff（真话），再单独留着自述（claimedFiles，补充字段），
 * 两者不一致时记一条违规落日志——"它说了 3 个、实际改了 5 个"这件事本身
 * 是有价值的信号，不该被悄悄抹平。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { sibling } from './paths.mjs'

const mod = await import(pathToFileURL(sibling('snapshot/repo.mjs')).href + `?t=${Date.now()}`)
const { attemptFiles, attemptLedger, gitAvailable, takeSnapshot } = mod

const ready = (await gitAvailable()) === true
const needGit = { skip: ready ? false : '没有可用的 git' }
const PROJECT = 'ledger-truth'

async function withWorkspace(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'pf-truth-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** 起一张快照，然后按 actual 列表真改文件。 */
async function setup(dir, actual) {
  await writeFile(join(dir, 'base.txt'), 'base\n', 'utf8')
  const before = await takeSnapshot(dir, PROJECT, '基线')
  assert.equal(before.ok, true, before.reason)
  for (const [name, body] of Object.entries(actual)) {
    await writeFile(join(dir, name), body, 'utf8')
  }
  return before.commit
}

// ── 一、自述不能盖掉 diff ─────────────────────────────────

test('attemptFiles：自述了一个不存在的文件，也不能把它当成真实改动', needGit, async () => {
  await withWorkspace(async dir => {
    const before = await setup(dir, { 'real.txt': 'real\n' })
    const got = await attemptFiles(dir, PROJECT, before, ['claimed-only.txt'])
    assert.deepEqual(
      got.includes('claimed-only.txt'),
      false,
      `自述的文件进了台账清单：${got.join(' / ')}（实测基线就是这条）`,
    )
    assert.ok(got.includes('real.txt'), `真实改动没进清单：${got.join(' / ')}`)
  })
})

test('attemptFiles：漏报的文件也必须出现在清单里', needGit, async () => {
  await withWorkspace(async dir => {
    const before = await setup(dir, { 'a.txt': 'a\n', 'b.txt': 'b\n' })
    const got = await attemptFiles(dir, PROJECT, before, ['a.txt'])
    assert.ok(got.includes('a.txt'), '报过的没记')
    assert.ok(got.includes('b.txt'), `漏报的 b.txt 没记（这就是回滚撤不掉的成因）：${got.join(' / ')}`)
  })
})

test('attemptFiles：自述与 diff 完全一致时结果就是 diff', needGit, async () => {
  await withWorkspace(async dir => {
    const before = await setup(dir, { 'a.txt': 'a\n' })
    const got = await attemptFiles(dir, PROJECT, before, ['a.txt'])
    assert.deepEqual(got, ['a.txt'])
  })
})

test('attemptFiles：没有快照时退回自述（否则老项目全部丢清单）', needGit, async () => {
  await withWorkspace(async dir => {
    await writeFile(join(dir, 'x.txt'), 'x\n', 'utf8')
    const got = await attemptFiles(dir, PROJECT, '', ['x.txt'])
    assert.deepEqual(got, ['x.txt'], '没有快照就等于没有 diff，自述是唯一来源')
  })
})

// ── 二、有 diff 时 diff 说了算，自述降级成 claimedFiles ────

test('attemptLedger：返回真实改动 + 自述 + 两者差异', needGit, async () => {
  await withWorkspace(async dir => {
    const before = await setup(dir, { 'real.txt': 'real\n' })
    const out = await attemptLedger(dir, PROJECT, before, ['claimed-only.txt'])
    assert.deepEqual(out.files, ['real.txt'], `台账该记真实改动：${out.files.join(' / ')}`)
    assert.deepEqual(out.claimedFiles, ['claimed-only.txt'], '自述要单独留着')
    assert.equal(out.source, 'diff')
    assert.equal(out.agrees, false, '两者不一致要能被下游看出来')
  })
})

test('attemptLedger：一致时 agrees 为真，没有违规记录', needGit, async () => {
  await withWorkspace(async dir => {
    const before = await setup(dir, { 'a.txt': 'a\n' })
    const out = await attemptLedger(dir, PROJECT, before, ['a.txt'])
    assert.equal(out.agrees, true)
    assert.deepEqual(out.violations, [])
  })
})

test('attemptLedger：违规要写清「多报」和「漏报」分别是什么', needGit, async () => {
  await withWorkspace(async dir => {
    const before = await setup(dir, { 'real.txt': 'real\n', 'extra.txt': 'e\n' })
    const out = await attemptLedger(dir, PROJECT, before, ['real.txt', 'ghost.txt'])
    assert.equal(out.agrees, false)
    const joined = out.violations.join('｜')
    assert.match(joined, /ghost\.txt/u, `没说多报了哪个：${joined}`)
    assert.match(joined, /extra\.txt/u, `没说漏报了哪个：${joined}`)
  })
})

test('attemptLedger：没有自述（undefined / 空数组）不算违规', needGit, async () => {
  await withWorkspace(async dir => {
    const before = await setup(dir, { 'a.txt': 'a\n' })
    for (const claimed of [undefined, [], ['', '  ']]) {
      const out = await attemptLedger(dir, PROJECT, before, claimed)
      assert.deepEqual(out.files, ['a.txt'])
      assert.equal(out.agrees, true, `空自述不该被当成违规：${JSON.stringify(claimed)}`)
    }
  })
})

// ── 三、没有 diff 时自述是唯一来源，但要标出来 ────────────

test('attemptLedger：没有快照时 source 标明是自述，不假装有 diff', needGit, async () => {
  await withWorkspace(async dir => {
    const out = await attemptLedger(dir, PROJECT, '', ['a.txt'])
    assert.deepEqual(out.files, ['a.txt'])
    assert.equal(out.source, 'claimed', '没有快照就必须说清单来自自述，不能看不出区别')
  })
})

// ── 四、中文路径（git 会加引号）也要走通 ──────────────────

test('attemptLedger：中文文件名照常进清单', needGit, async () => {
  await withWorkspace(async dir => {
    const before = await setup(dir, { '文档.txt': '内容\n' })
    const out = await attemptLedger(dir, PROJECT, before, [])
    assert.ok(out.files.includes('文档.txt'), `中文路径丢了：${out.files.join(' / ')}`)
  })
})
