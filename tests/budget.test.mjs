/**
 * 预算熔断：估算和实报两个数怎么并成一个判断。
 *
 * 这一套守的是 0.14.0 的核心：以前 budgetUsd 只看按字符估的 token，
 * 而宿主（Codex）每轮都报真账，两者差 50 倍——预算等于没设。
 *
 * 现在两边都记，判断时取大的。取大而不是取某一个，是因为两边各有洞：
 *   - 估算漏掉系统提示词和工具往返，明显偏低；
 *   - 实报是滞后的，当前这一轮还在飞的时候它还没更新。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { sibling } from './paths.mjs'

const mod = await import(pathToFileURL(sibling('watchdog.mjs')).href + `?t=${Date.now()}`)
const { BudgetBreaker, FAULT } = mod

// 100 万 token 正好对上单价，算起来好核对。
const PRICE = { m: { input: 1, output: 2 } }

function make(limitUsd = 10) {
  const b = new BudgetBreaker({ limitUsd, priceTable: PRICE, cnyRate: 7 })
  b.useModel('m')
  return b
}

// ── 只有估算的时候 ────────────────────────────────────────

test('没实报时：basis 是 estimated，enforced 就是估算', () => {
  const b = make()
  b.countInput(2500) // 2500 / 2.5 = 1000 token
  b.countOutput(2500) // 1000 token
  // 1000/1e6*1 + 1000/1e6*2 = 0.003
  assert.ok(Math.abs(b.spentUsd - 0.003) < 1e-9)
  assert.equal(b.hasActual, false)
  assert.equal(b.actualUsd, 0)
  assert.equal(b.basis, 'estimated')
  assert.equal(b.enforcedUsd, b.spentUsd)
})

// ── 实报进来之后 ──────────────────────────────────────────

test('实报比估算大：enforced 用实报，basis 说 actual', () => {
  const b = make()
  b.countInput(2500) // 估算 1000 token
  b.syncActual({ input: 1_000_000, output: 100_000, cached: 0, turns: 3 })
  // 1e6/1e6*1 + 1e5/1e6*2 = 1 + 0.2 = 1.2
  assert.ok(Math.abs(b.actualUsd - 1.2) < 1e-9)
  assert.equal(b.basis, 'actual')
  assert.ok(Math.abs(b.enforcedUsd - 1.2) < 1e-9)
  // 估算那一路还在，只是不参与判断
  assert.ok(b.spentUsd < 0.01)
})

test('实报比估算小：enforced 仍然用估算，别因为宿主报得少就放松', () => {
  const b = make()
  b.countInput(25_000) // 估算 10000 token = 0.01
  b.syncActual({ input: 100, output: 0, cached: 0, turns: 1 }) // 0.0001
  assert.equal(b.basis, 'estimated')
  assert.equal(b.enforcedUsd, b.spentUsd)
})

test('实报是累计值，覆盖不是累加', () => {
  const b = make()
  b.syncActual({ input: 1000, output: 0, cached: 0, turns: 1 })
  const first = b.actualUsd
  b.syncActual({ input: 1000, output: 0, cached: 0, turns: 1 })
  // 累加的话这里会翻倍，那第二次就误熔断了。
  assert.equal(b.actualUsd, first)
})

test('全 0 的用量当没报，不覆盖已有的真账', () => {
  const b = make()
  b.syncActual({ input: 5000, output: 500, cached: 0, turns: 2 })
  assert.equal(b.hasActual, true)
  const before = b.actualUsd
  assert.equal(b.syncActual({ input: 0, output: 0, cached: 0, turns: 0 }), false)
  assert.equal(b.actualUsd, before)
})

test('usage 传 null / 乱东西都不炸，只是没数据', () => {
  const b = make()
  assert.equal(b.syncActual(null), false)
  assert.equal(b.syncActual(undefined), false)
  assert.equal(b.syncActual('abc'), false)
  assert.equal(b.syncActual({}), false)
  assert.equal(b.hasActual, false)
})

test('input / input_tokens 两种字段名都认', () => {
  const a = make()
  a.syncActual({ input: 1000, output: 200, cached: 100, turns: 1 })
  const b = make()
  b.syncActual({ input_tokens: 1000, output_tokens: 200, cached_input_tokens: 100, turns: 1 })
  assert.deepEqual(a.report.actual_tokens, b.report.actual_tokens)
})

test('缓存命中按半价算，不整份按原价', () => {
  const fresh = make()
  fresh.syncActual({ input: 1_000_000, output: 0, cached: 0, turns: 1 })
  const cached = make()
  cached.syncActual({ input: 1_000_000, output: 0, cached: 1_000_000, turns: 1 })
  assert.ok(cached.actualUsd < fresh.actualUsd)
  // 全命中 = 一半
  assert.ok(Math.abs(cached.actualUsd - fresh.actualUsd / 2) < 1e-9)
})

// ── 熔断 ──────────────────────────────────────────────────

test('实报超限：抛 BUDGET，并且文案说清是拿实报卡住的', () => {
  const b = make(0.5)
  b.syncActual({ input: 1_000_000, output: 0, cached: 0, turns: 1 }) // $1
  let caught
  try {
    b.assert()
  } catch (error) {
    caught = error
  }
  assert.ok(caught !== undefined, '应该抛错')
  assert.equal(caught.code, FAULT.BUDGET)
  assert.match(caught.message, /上限/u)
  assert.match(caught.message, /实报/u)
})

test('估算没超但实报超了，照样熔断 —— 这是这次改动的核心', () => {
  // 上限 0.5，估算只有 0.001，实报 1.2。
  // 0.14.0 之前这里不会熔断，因为判断只看估算。
  const b = make(0.5)
  b.countInput(2500)
  assert.ok(b.spentUsd < 0.5, '估算这一侧确实没超')
  b.syncActual({ input: 1_000_000, output: 100_000, cached: 0, turns: 3 })
  assert.throws(
    () => b.assert(),
    error => error.code === FAULT.BUDGET,
  )
})

test('两边都没超就不抛', () => {
  const b = make(10)
  b.countInput(2500)
  b.syncActual({ input: 100_000, output: 1_000, cached: 0, turns: 1 })
  assert.doesNotThrow(() => b.assert())
})

// ── 报告 ──────────────────────────────────────────────────

test('report 把三个数分开摆，并说明这次卡在哪一边', () => {
  const b = make(2)
  b.countInput(2500)
  b.syncActual({ input: 1_000_000, output: 0, cached: 200_000, turns: 2 })
  const r = b.report
  assert.equal(r.limit_usd, 2)
  assert.ok(r.estimated_usd > 0)
  assert.ok(r.actual_usd > 0)
  assert.equal(r.enforced_usd, Math.max(r.estimated_usd, r.actual_usd))
  assert.equal(r.basis, 'actual')
  assert.equal(r.exceeded, false)
  assert.deepEqual(r.estimated_tokens, { input: 1000, output: 0 })
  assert.equal(r.actual_tokens.turns, 2)
  assert.equal(r.actual_tokens.cached, 200_000)
})

test('没实报时 report.actual_usd 是 null，不是 0', () => {
  const b = make()
  b.countInput(2500)
  assert.equal(b.report.actual_usd, null)
  assert.equal(b.report.actual_tokens, null)
  assert.equal(b.report.basis, 'estimated')
})

test('report 里的数都是有限值，写进 JSON 不会变成 NaN', () => {
  const b = new BudgetBreaker({ limitUsd: 1, priceTable: PRICE, cnyRate: 7 })
  const r = b.report
  for (const key of ['limit_usd', 'estimated_usd', 'enforced_usd']) {
    assert.ok(Number.isFinite(r[key]), `${key} 应该是有限数`)
  }
})
