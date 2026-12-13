/**
 * 账单与退出码：三态验收的出口。
 *
 * 这一套守的是 0.13.7 那个 P0：外部测试退出码非 0 时，结论绝不能叫通过。
 *
 * 为什么单独一套而不是塞进 e2e：e2e 验的是流水内部的 outcome 字段，
 * 而用户看到的是终端那几行和 `$?`。两者之间还隔着一层映射
 * （outcome → 抬头 → 退出码），那一层以前没被测过，因为它住在脚本里，
 * import 一次就把 main() 跑了。抽成 receipt.mjs 之后才碰得到。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { sibling } from './paths.mjs'

const mod = await import(pathToFileURL(sibling('bin/receipt.mjs')).href + `?t=${Date.now()}`)
const { badgeOf, exitCodeOf, filesLine, nextStepOf, report, verificationLine } = mod

// ── 退出码 ────────────────────────────────────────────────

test('passed 退出码是 0，passed_unverified 默认收紧为 1（显式 strict:false 才为 0）', () => {
  assert.equal(exitCodeOf({ outcome: 'passed' }), 0)
  assert.equal(exitCodeOf({ outcome: 'passed_unverified' }), 1)
  assert.equal(exitCodeOf({ outcome: 'passed_unverified' }, { strict: false }), 0)
})

test('test_failed 退出码是 1 —— 这是本套最要紧的一条', () => {
  assert.equal(exitCodeOf({ outcome: 'test_failed' }), 1)
})

test('停机和阻塞一律 1', () => {
  assert.equal(exitCodeOf({ outcome: 'stopped' }), 1)
  assert.equal(exitCodeOf({ outcome: 'blocked' }), 1)
})

test('什么都没有也算失败，不能默认成功', () => {
  assert.equal(exitCodeOf(undefined), 1)
  assert.equal(exitCodeOf({}), 1)
})

// ── 严格模式 ──────────────────────────────────────────────
//
// CI 和评审看的是退出码：一个 exit 0 在他们眼里就是「验证通过」。
// passed_unverified 默认给 0 是为了不误伤纯文档项目，但门禁场合需要另一套。

test('严格模式默认开启：没有外部测试就算失败，显式关闭才放行 0', () => {
  assert.equal(exitCodeOf({ outcome: 'passed_unverified' }), 1)
  assert.equal(exitCodeOf({ outcome: 'passed_unverified' }, { strict: true }), 1)
  assert.equal(exitCodeOf({ outcome: 'passed_unverified' }, { strict: false }), 0)
})

test('严格模式不影响另外两种结论', () => {
  assert.equal(exitCodeOf({ outcome: 'passed' }, { strict: true }), 0)
  assert.equal(exitCodeOf({ outcome: 'test_failed' }, { strict: true }), 1)
})

test('严格模式的抬头也换成失败，不能 exit 1 配一个 PASS 开头', () => {
  const normal = badgeOf('passed_unverified', { strict: false })
  const strict = badgeOf('passed_unverified')
  assert.match(normal, /^PASS/u)
  assert.match(strict, /^FAIL/u)
  assert.match(strict, /严格模式/u)
  assert.doesNotMatch(strict, /^PASS/u)
})

// ── 抬头 ──────────────────────────────────────────────────

test('三种结论的抬头互不相同，且 test_failed 里没有 PASS 字样', () => {
  const passed = badgeOf('passed')
  const unverified = badgeOf('passed_unverified', { strict: false })
  const failed = badgeOf('test_failed')
  assert.equal(passed, 'PASS')
  assert.match(unverified, /没验|未验/u)
  assert.match(failed, /FAIL/u)
  assert.doesNotMatch(failed, /PASS/u, '测试没过时抬头里不该出现 PASS')
  assert.notEqual(passed, unverified)
  assert.notEqual(passed, failed)
})

// ── 外部测试那一行 ────────────────────────────────────────

test('测试跑过：写退出码和命令', () => {
  const line = verificationLine({ test: { ran: true, exitCode: 3, command: 'npm test' } })
  assert.match(line, /退出码 3/u)
  assert.match(line, /npm test/u)
})

test('测试没跑：说没跑起来，不写「通过」', () => {
  const line = verificationLine({ test: { ran: false, exitCode: null, reason: '没找到测试命令' } })
  assert.match(line, /没跑起来/u)
  assert.match(line, /没找到测试命令/u)
  assert.doesNotMatch(line, /通过|退出码 0/u)
})

test('没有测试记录时不装作验过', () => {
  assert.match(verificationLine({}), /没有外部测试/u)
  assert.match(verificationLine({ test: null }), /没有外部测试/u)
})

// ── 整段账单 ──────────────────────────────────────────────

const summary = {
  requirements: { total: 2, passed: 2 },
  checks: { total: 2, passed: 2, failed: 0, unverified: 0 },
}

test('测试失败时，账单上同时出现的抬头和测试行不能自相矛盾', () => {
  const text = report({
    outcome: 'test_failed',
    stage: 4,
    rework: 0,
    verdict: 'PASS',
    assertions: summary,
    evidence: 'D:/x/Completion_Evidence.json',
    test: { ran: true, exitCode: 3, command: 'npm test' },
  })
  const head = text.split('\n').find(line => line.includes('停在第'))
  assert.ok(head !== undefined)
  assert.match(head, /FAIL/u)
  assert.doesNotMatch(head, /^PASS/u, '第一行不能以 PASS 开头')
  assert.match(text, /退出码 3/u)
})

test('通过时抬头是 PASS，且带出要求数和判据数', () => {
  const text = report({
    outcome: 'passed',
    stage: 4,
    rework: 1,
    assertions: summary,
    test: { ran: true, exitCode: 0, command: 'npm test' },
  })
  assert.match(text, /^PASS｜停在第 4 阶/mu)
  assert.match(text, /要求：2\/2 条过/u)
  assert.match(text, /判据：2\/2 条过/u)
  assert.match(text, /返工：1 次/u)
})

test('没跑外部测试时抬头写明「没验」，不混成普通 PASS', () => {
  const text = report(
    {
      outcome: 'passed_unverified',
      stage: 4,
      assertions: summary,
      test: { ran: false, exitCode: null, reason: '没配 testCommand' },
    },
    { strict: false },
  )
  const head = text.split('\n').find(line => line.includes('停在第'))
  assert.match(head, /没验|未验/u)
})

test('提示里的下一步跟结论对得上', () => {
  assert.match(nextStepOf('test_failed'), /测试/u)
  assert.match(nextStepOf('passed_unverified'), /外部测试|testCommand/u)
  assert.match(nextStepOf('passed'), /收工/u)
  assert.notEqual(nextStepOf('test_failed'), nextStepOf('passed'))
})

// ── 改动文件那一行 ────────────────────────────────────────
//
// 两个口径混过：账单数 `git status`（工作区当前脏文件），证据包数这轮快照
// 之间真的变了什么。一个项目如果开跑前就有未提交的改动，两个数就对不上——
// 2026-12-06 真跑 codex 那次就是「2 个」对「1 个」，多出来的是 task.json
// 那个本来就没跟踪的文件。

test('跑到验收了：数的是这轮，标出来', () => {
  assert.equal(filesLine({ files: 1, filesFromRun: true }), '1 个（这轮）')
  assert.equal(filesLine({ files: 0, filesFromRun: true }), '0 个（这轮）')
})

test('没跑到验收：退回数工作区，口径要写明', () => {
  const line = filesLine({ files: 3 })
  assert.match(line, /^3 个/u)
  assert.match(line, /工作区当前/u)
  assert.match(line, /这轮没跑到验收/u)
  // 不能让人以为这 3 个都是这轮改的
  assert.doesNotMatch(line, /这轮）/u)
})

test('不是 git 仓库：说数不出来，不印 0', () => {
  assert.match(filesLine({}), /数不出来/u)
  assert.match(filesLine({ files: undefined, filesFromRun: false }), /数不出来/u)
  assert.doesNotMatch(filesLine({}), /0 个/u)
})
