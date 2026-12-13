import { test } from 'node:test'
import assert from 'node:assert/strict'
import { applyDiscount } from './discount.mjs'
import { computeTax } from './tax.mjs'
import { buildInvoice } from './invoice.mjs'
import { formatUsd } from './format.mjs'

test('discount 钳制超出范围的折扣率', () => {
  assert.equal(applyDiscount(1000, 1.5), 0)
  assert.equal(applyDiscount(1000, -0.2), 1000)
  assert.equal(applyDiscount(1000, 0.2), 800)
})

test('tax 按分四舍五入', () => {
  assert.equal(computeTax(999, 0.085), 85)
})

test('invoice 过滤退款项并先折后税', () => {
  const res = buildInvoice(
    [
      { sku: 'A', cents: 1000, qty: 2 },
      { sku: 'B', cents: 500, qty: 1, refunded: true },
    ],
    { discountRate: 0.1, taxRate: 0.085 },
  )
  assert.equal(res.subtotal, 2000)
  assert.equal(res.discounted, 1800)
  assert.equal(res.tax, 153)
  assert.equal(res.total, 1953)
})

test('formatUsd 负号位于美元符号之前', () => {
  assert.equal(formatUsd(1234), '$12.34')
  assert.equal(formatUsd(-1234), '-$12.34')
})
