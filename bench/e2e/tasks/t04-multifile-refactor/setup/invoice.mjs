import { normalizeItems } from './ledger.mjs'
import { applyDiscount } from './discount.mjs'
import { computeTax } from './tax.mjs'

/** 汇总账单。BUG: 未过滤 refunded，且先算税再打折。 */
export function buildInvoice(rawItems, { discountRate = 0, taxRate = 0 } = {}) {
  const items = normalizeItems(rawItems)
  const subtotal = items.reduce((sum, item) => sum + item.cents * item.qty, 0)
  const tax = computeTax(subtotal, taxRate)
  const total = applyDiscount(subtotal + tax, discountRate)
  return { subtotal, discounted: subtotal, tax, total }
}
