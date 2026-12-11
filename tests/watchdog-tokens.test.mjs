/**
 * token 计数：完成证据包的 cost_incurred.input_tokens / output_tokens 只能从这里拿。
 *
 * 这个 getter 曾经只加在工作区副本上、没同步到装好的插件里，结果整份证据包
 * 每次生成都抛 `Cannot read properties of undefined (reading 'input')`，
 * 外面看只是 evidence 字段空着、摘要写着「证据包生成失败」。
 * 下面几条钉住它，另外 e2e.mjs 从整条链路再验一遍。
 */
import { test } from 'node:test'
import { sibling } from './paths.mjs'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
const { BudgetBreaker, Watchdog } = await import(pathToFileURL(sibling('watchdog.mjs')).href + `?t=${Date.now()}`)

const here = dirname(fileURLToPath(import.meta.url))
// 沙箱必须建在系统临时目录：这里以前是 join(here, '_wd_sandbox')，
// 而 tests/ 会随包发布——跑一次测试就把 .project-flow/demo/run.log 这类
// 运行时产物留在包里，下次 npm publish 一起发出去。
const sandbox = join(tmpdir(), 'pf-wd-sandbox')

test('BudgetBreaker 暴露累计 token 数', () => {
  const budget = new BudgetBreaker({ limitUsd: 10 })
  assert.deepEqual(budget.tokens, { input: 0, output: 0 })
  budget.countInput(2500)
  budget.countOutput(500)
  // 2.5 字符一 token：2500 → 1000，500 → 200
  assert.deepEqual(budget.tokens, { input: 1000, output: 200 })
})

test('Watchdog 把 tokens 转发出来，且和 spentUsd 同源', async () => {
  await mkdir(sandbox, { recursive: true })
  const wd = new Watchdog({
    cwd: sandbox,
    logPath: join(sandbox, 'none.md'),
    settings: { maxRepeatErrors: 3, silentMsBuild: 900000, budgetUsd: 10 },
  })
  wd.beforeAttempt('x'.repeat(2500))
  assert.deepEqual(wd.tokens, { input: 1000, output: 0 })
  assert.ok(wd.spentUsd > 0, '同一份计数也要反映到花费上')
  wd.dispose()
})

test('tokens 是快照，改它不影响内部计数', () => {
  const budget = new BudgetBreaker({ limitUsd: 10 })
  budget.countInput(2500)
  const snap = budget.tokens
  snap.input = 999999
  assert.equal(budget.tokens.input, 1000)
})
