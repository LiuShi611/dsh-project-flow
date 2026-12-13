/** 计算折后金额（分）。BUG: 未对 rate 做 [0, 1] 钳制。 */
export function applyDiscount(cents, rate) {
  const r = Number(rate ?? 0)
  return Math.round(cents * (1 - r))
}
