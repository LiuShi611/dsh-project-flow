/** 只读账本：不要修改此文件。 */
export function normalizeItems(items) {
  return (Array.isArray(items) ? items : []).map(item => ({
    sku: String(item.sku ?? ''),
    cents: Math.trunc(Number(item.cents ?? 0)),
    qty: Math.max(0, Math.trunc(Number(item.qty ?? 1))),
    refunded: item.refunded === true,
  }))
}
