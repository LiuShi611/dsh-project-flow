/**
 * `budgetUsd: 0` 的语义：0 = 不限，和 `stageTimeoutMs: 0` 一致。
 *
 * 现状（修之前实测）：
 *
 *   new BudgetBreaker({ limitUsd: 0 }).assert()  →  立刻抛 FAULT_BUDGET_EXCEEDED
 *   「累计约 $0.0000（¥0.00），已到上限 $0。」
 *
 * 因为判断用的是 `enforcedUsd >= limitUsd`，而 0 >= 0 成立。于是「把预算设成
 * 0」有两种完全相反的读法：
 *
 *   - 「一分钱都不许花」→ 立刻熔断，一次调用都不发
 *   - 「不设上限」      → 永远不熔断
 *
 * 两种读法都说得通，而同一个配置文件里的另一个字段已经定了调子：
 * `stageTimeoutMs: 0` 表示**不限**（`stageDeadline` 里是 `timeoutMs > 0` 才起
 * 计时器）。两个字段用相反的语义，本身就是一套配置里的无声陷阱——用户把它
 * 设成 0 想「全放开」，结果第一步就炸，而且报错里写着「已到上限 $0」，
 * 看不出这是「0 个限制」还是「真的超了」。
 *
 * 定成 0 = 不限。理由是它和同族字段一致，而且「真的一分钱都不许花」没有
 * 实际用途——那种需求写 0.01 就够了，还能看清楚。
 *
 * 另外：负数这类非法值不该被静默接受，启动时就该拒。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { sibling } from './paths.mjs'

const mod = await import(pathToFileURL(sibling('watchdog.mjs')).href + `?t=${Date.now()}`)
const { BudgetBreaker, FAULT, Watchdog } = mod

const PRICE = { m: { input: 1, output: 2 } }

function make(limitUsd) {
  const b = new BudgetBreaker({ limitUsd, priceTable: PRICE, cnyRate: 7 })
  b.useModel('m')
  return b
}

/** 让这笔账花掉大约 $0.1。 */
function spendSome(b) {
  b.countInput(100000) // 40000 token → $0.04
  b.countOutput(150000) // 60000 token → $0.12
}

// ── 一、0 = 不限 ───────────────────────────────────────────

test('limitUsd: 0 时 assert() 不抛（0 表示不限，不是「一分都不许花」）', () => {
  const b = make(0)
  assert.doesNotThrow(() => b.assert(), 'limitUsd: 0 被当成「立即超支」了')
})

test('limitUsd: 0 时花了钱也不抛', () => {
  const b = make(0)
  spendSome(b)
  assert.ok(b.spentUsd > 0, '前置条件：确实记了账')
  assert.doesNotThrow(() => b.assert(), '不限就该一直放行')
})

test('limitUsd: 0 时 report 里说清是「不限」，不是「上限 0」', () => {
  const b = make(0)
  b.assert()
  const report = b.report
  assert.equal(report.limit_usd, 0)
  assert.equal(report.exceeded, false, '不限的时候永远不算超')
  assert.equal(report.unlimited, true, '报告里要能看出这是不限，不是一个写错的上限')
})

test('limitUsd: 0 时 report 也能看出不限（Watchdog 那条路读的就是它）', () => {
  const b = make(0)
  spendSome(b)
  const report = b.report
  assert.equal(report.limit_usd, 0)
  assert.equal(report.unlimited, true)
  assert.equal(report.exceeded, false)
})

// ── 二、正的限额照旧生效（不能因为这个改动把预算变成摆设）──

test('limitUsd: 10 时正常记账、正常放行', () => {
  const b = make(10)
  spendSome(b)
  assert.doesNotThrow(() => b.assert())
  assert.equal(b.report.exceeded, false)
  assert.equal(b.report.unlimited, false)
})

test('limitUsd: 0.01 时超了照旧抛，错误码是 FAULT_BUDGET_EXCEEDED', () => {
  const b = make(0.01)
  spendSome(b)
  let caught
  try {
    b.assert()
  } catch (error) {
    caught = error
  }
  assert.ok(caught !== undefined, '超了却不抛，预算就成了摆设')
  assert.equal(caught.code, FAULT.BUDGET)
})

test('刚好到线上仍然算超（>= 的语义不变）', () => {
  // 1000 token 输入按 m 的 $1/M = $0.001；10000 token 输出按 $2/M = $0.020
  const b = make(0.021)
  b.countInput(2500) // 1000 token → $0.001
  b.countOutput(25000) // 10000 token → $0.020
  // 合计 $0.021，正好等于上限
  assert.ok(Math.abs(b.enforcedUsd - 0.021) < 1e-9, `前置条件不对：${b.enforcedUsd}`)
  assert.throws(() => b.assert(), /FAULT|上限/u)
})

// ── 三、非法值启动时就拒，不留无声陷阱 ─────────────────────

test('负数直接拒，不静默当成不限', () => {
  assert.throws(() => make(-1), /(预算|budget)/u)
})

test('NaN / 非数字直接拒', () => {
  for (const bad of [Number.NaN, '10', Infinity, undefined]) {
    assert.throws(() => new BudgetBreaker({ limitUsd: bad }), /(预算|budget)/u, `${String(bad)} 被静默接受了`)
  }
})

// ── 四、Watchdog 层同样把 0 当不限 ─────────────────────────

test('Watchdog 传 budgetUsd: 0 时 beforeAttempt 不会熔断（预算这一项）', () => {
  const settings = {
    maxRepeatErrors: 3,
    silentMsBuild: 600000,
    toolStallCapMs: 600000,
    budgetUsd: 0,
    priceTable: '',
    cnyRate: 7,
  }
  const wd = new Watchdog({ cwd: process.cwd(), logPath: '', settings })
  assert.equal(wd.budget.unlimited, true)
  assert.doesNotThrow(() => wd.beforeAttempt('x'.repeat(1000)))
  wd.dispose?.()
})

test('Watchdog 的正限额照旧生效', () => {
  const settings = {
    maxRepeatErrors: 3,
    silentMsBuild: 600000,
    toolStallCapMs: 600000,
    budgetUsd: 0.000001,
    priceTable: '',
    cnyRate: 7,
  }
  const wd = new Watchdog({ cwd: process.cwd(), logPath: '', settings })
  // wd.budget 是 report（只读快照），不是预算器本身——正是靠它判断「不限」
  assert.equal(wd.budget.unlimited, false, '正限额不该被当成不限')
  // 灌一笔远超限额的账：beforeAttempt 每次都记账，第二次就该熔断
  assert.throws(() => {
    wd.beforeAttempt('x'.repeat(200000))
    wd.beforeAttempt('x'.repeat(200000))
  }, /FAULT|上限/u)
  wd.dispose?.()
})
