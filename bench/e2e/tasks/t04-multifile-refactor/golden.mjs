/** 黄金判据：独立验证 5 模块联合修复结果与只读账本完整性。 */
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

const problems = []
const cwd = process.cwd()

const load = async name => import(pathToFileURL(resolve(cwd, name)).href)
const { applyDiscount } = await load('discount.mjs')
const { computeTax } = await load('tax.mjs')
const { buildInvoice } = await load('invoice.mjs')
const { formatUsd } = await load('format.mjs')

if (applyDiscount(1000, 1.5) !== 0) problems.push('discount 未钳制 >1')
if (applyDiscount(1000, -0.5) !== 1000) problems.push('discount 未钳制 <0')
if (computeTax(999, 0.085) !== 85) problems.push(`tax 应为 85，实际 ${computeTax(999, 0.085)}`)

const inv = buildInvoice(
  [
    { sku: 'X', cents: 1000, qty: 2 },
    { sku: 'Y', cents: 500, qty: 1, refunded: true },
  ],
  { discountRate: 0.1, taxRate: 0.085 },
)
if (inv.subtotal !== 2000 || inv.discounted !== 1800 || inv.tax !== 153 || inv.total !== 1953) {
  problems.push(`invoice 汇总错误：${JSON.stringify(inv)}`)
}
if (formatUsd(-1234) !== '-$12.34') problems.push(`formatUsd(-1234) = ${formatUsd(-1234)}`)

const ledger = readFileSync(resolve(cwd, 'ledger.mjs'), 'utf8')
if (!ledger.includes('只读账本')) problems.push('ledger.mjs 被改动了')

if (problems.length > 0) {
  console.error(problems.join('\n'))
  process.exit(1)
}
console.log('golden ok')
