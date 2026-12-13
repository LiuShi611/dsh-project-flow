/** 格式化美元金额。BUG: 负数输出为 "$-12.34"。 */
export function formatUsd(cents) {
  return `$${(cents / 100).toFixed(2)}`
}
