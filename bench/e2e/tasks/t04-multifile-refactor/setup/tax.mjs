/** 计算税额（分）。BUG: 使用 Math.floor 导致舍入偏差。 */
export function computeTax(cents, taxRate) {
  return Math.floor(cents * Number(taxRate ?? 0))
}
