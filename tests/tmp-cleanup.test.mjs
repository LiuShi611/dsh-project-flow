/**
 * 测试跑完不能在自己的系统临时目录里留垃圾。
 *
 * 为什么值得单独一套：这类泄漏**没有任何症状**。测试全绿、退出码 0、
 * 谁也不会去翻 `%TEMP%`。等发现的时候已经堆了两千多个目录、跨了一周
 * （2026-12-14 实测：2651 个 `pf-*`，约 5.7 MB，最早到 12-11）。
 *
 * 修法有两层，这一套两层都盯：
 *   1. `tests/paths.mjs` 的 `sweepTmpDirs` —— 兜底，按快照差集删掉新冒出来的；
 *   2. `tests/run-all.mjs` 每跑完一套就调一次 —— 接线，别只写了函数没人用。
 *
 * 为什么不能只验「函数算得对」：`sweepTmpDirs` 单独测起来很容易全绿
 * （传个假目录、断言删了），但 run-all 里忘了调它，产物照样漏。
 * 所以这里有一条真的起子进程、真的看 `%TEMP%` 前后差集。
 *
 * 为什么不能只验「全量跑完是干净的」：那要跑十几分钟，而且红了也说不清
 * 是哪一层坏的。所以用一套已知会建临时目录的小测试当靶子。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LIVE_DIR, sweepTmpDirs, tmpDirNames } from './paths.mjs'

/** 快照差集：`before` 之后新冒出来的 `pf-*` 名字。 */
function newPfDirs(before) {
  const after = tmpDirNames()
  return [...after].filter(name => !before.has(name) && name.startsWith('pf-'))
}

// ── 一、兜底函数本身 ────────────────────────────────────────

test('sweepTmpDirs 只删这一轮新冒出来的 pf-*，旧的不动', () => {
  // 造两个「旧」目录当快照，再造一个新的：只该删新的。
  const keepA = mkdtempSync(join(tmpdir(), 'pf-sweeptest-keepA-'))
  const keepB = mkdtempSync(join(tmpdir(), 'pf-sweeptest-keepB-'))
  const before = tmpDirNames()
  const victim = mkdtempSync(join(tmpdir(), 'pf-sweeptest-victim-'))
  try {
    assert.equal(existsSync(victim), true)
    const removed = sweepTmpDirs(before)
    assert.equal(removed, 1, `应只删 1 个，实际删了 ${removed}`)
    assert.equal(existsSync(victim), false, '新冒出来的那个必须被删掉')
    assert.equal(existsSync(keepA), true, '快照里已有的不能被删——那是别人的东西')
    assert.equal(existsSync(keepB), true, '快照里已有的不能被删')
  } finally {
    for (const dir of [keepA, keepB, victim]) rmSync(dir, { recursive: true, force: true })
  }
})

test('sweepTmpDirs 不碰名字不叫 pf- 的目录', () => {
  // 用户可能在 %TEMP% 里放了自己的东西，前缀不是 pf- 就一律不碰。
  const foreign = mkdtempSync(join(tmpdir(), 'notpftest-'))
  const before = tmpDirNames()
  try {
    const removed = sweepTmpDirs(before)
    assert.equal(removed, 0, `不该删任何东西，实际删了 ${removed}`)
    assert.equal(existsSync(foreign), true, '前缀不匹配的目录必须留着')
  } finally {
    rmSync(foreign, { recursive: true, force: true })
  }
})

test('sweepTmpDirs 删不掉的目录不会抛（Windows 上偶发 EBUSY）', () => {
  // 传一个不存在的快照也不会炸；清理是收尾动作，不能因为它把测试弄红。
  assert.doesNotThrow(() => sweepTmpDirs(undefined))
  assert.doesNotThrow(() => sweepTmpDirs(new Set()))
})

// ── 二、接线：run-all 真的调了它 ────────────────────────────

test('run-all.mjs 每跑完一套都调 sweepTmpDirs（不是只写了个函数没人用）', () => {
  const source = readFileSync(join(LIVE_DIR, 'tests', 'run-all.mjs'), 'utf8')
  assert.match(source, /sweepTmpDirs/u, 'run-all.mjs 必须 import 并使用 sweepTmpDirs')
  assert.match(source, /tmpDirNames\(\)/u, '要在起子进程之前取快照，否则不知道哪些是这一套新冒出来的')
  assert.match(source, /child\.on\('close'/u, '清理要挂在子进程退出之后')
  /**
   * 上面三句都太松：只 import 不调用照样全过，`swept: 0` 这种「调用被架空」
   * 也照样全过（这一步是实测出来的——反向验证 B 没变红，就是漏在这）。
   * 所以这里钉死真正的调用形态：必须把 sweepTmpDirs 的返回值算进结果里。
   */
  assert.match(
    source,
    /swept:\s*sweepTmpDirs\(before\)/u,
    'run-all 必须真的把 sweepTmpDirs(before) 的结果算进返回，不能只 import 不调用',
  )
  // 再钉一句「别用空函数顶替」：sweepTmpDirs 的实现体里必须真的有删除动作
  const paths = readFileSync(join(LIVE_DIR, 'tests', 'paths.mjs'), 'utf8')
  const body = paths.slice(paths.indexOf('export function sweepTmpDirs'))
  const end = body.indexOf('\n}\n')
  const impl = end === -1 ? body : body.slice(0, end)
  assert.match(impl, /rmSync\(/u, 'sweepTmpDirs 的实现里必须真的删文件')
  assert.match(impl, /startsWith\('pf-'\)/u, '只删 pf- 前缀的，别误伤别的')
})

// ── 三、行为：真起一套子进程，看它留下什么 ──────────────────

/**
 * 起一个「只建目录、不清理」的假脚本。
 *
 * 为什么不用现成的某个测试文件当靶子：那些文件现在自己就会清（这正是修的东西），
 * 拿它们当靶子，反向用例永远绿不了、正向用例又证明不了什么。靶子必须**确定会漏**，
 * 才验得出兜底层有没有在干活。
 */
function runLeakyScript() {
  const script = [
    "import { mkdtempSync } from 'node:fs'",
    "import { tmpdir } from 'node:os'",
    "import { join } from 'node:path'",
    "const dir = mkdtempSync(join(tmpdir(), 'pf-leaky-'))",
    'console.log(dir)',
  ].join('\n')
  return spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 60000 })
}

test('真起一个会建临时目录的子进程，兜底扫完之后不留 pf-*', () => {
  const before = tmpDirNames()
  const result = runLeakyScript()
  assert.equal(result.status, 0, `假脚本本身要能跑通，实际退出 ${result.status}`)
  // 先确认它真的建了（否则下面那句「扫完没了」毫无意义）
  const made = newPfDirs(before)
  assert.equal(made.length, 1, `假脚本应建出 1 个 pf-*，实际 ${made.length} 个：${made.join('、')}`)
  sweepTmpDirs(before)
  const left = newPfDirs(before)
  assert.deepEqual(left, [], `兜底扫完还留着：${left.join('、')}`)
})

test('反向：不调 sweepTmpDirs 时，同一个脚本确实会留下 pf-*', () => {
  // 这一条证明「上面那条不是恒真的」。少了它，上面那条可能因为
  // 靶子压根不建目录而永远绿——那种绿灯是最难发现的一种。
  const before = tmpDirNames()
  const result = runLeakyScript()
  assert.equal(result.status, 0, `假脚本本身要能跑通，实际退出 ${result.status}`)
  // 故意不清理，直接看差集
  const left = newPfDirs(before)
  // 把现场清干净（这一条自己也要守规矩）
  sweepTmpDirs(before)
  assert.ok(left.length > 0, '不清理就应该留垃圾——靶子必须真的建了临时目录')
})

test('修正后的测试自己就会清，不靠 run-all 兜底', () => {
  // 兜底是安全网。要是所有清理都靠那张网，单跑一个文件就会漏——
  // 而「单跑一个文件」正是改代码时最常做的事。
  for (const file of ['domains.test.mjs', 'flow-gate.test.mjs', 'no-check-run.test.mjs', 'aesthetic.test.mjs']) {
    const source = readFileSync(join(LIVE_DIR, 'tests', file), 'utf8')
    assert.match(source, /sweepTmpDirs\(tmpBefore\)/u, `${file} 收尾要自己调 sweepTmpDirs(tmpBefore)`)
    assert.match(source, /tmpDirNames\(\)/u, `${file} 要在开头取快照`)
  }
})
