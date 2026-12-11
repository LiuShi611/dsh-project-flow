/**
 * decorateCost。正文原样搬自 runner/tools.mjs 1059-1096。
 */
import { CONFIDENCE_LABEL } from '../../prices.mjs'
import { estimateCost } from '../../pricing/estimate.mjs'
import { readState } from '../../persistence/state.mjs'

export function create(ctx, rt) {
  async function decorateCost(result, settings, requirements, cwd) {
    if (result === null || typeof result !== 'object') return result
    const money = value => `¥${Number(value ?? 0).toFixed(2)}`

    // 预估：开工前那一份。跑完了也留着，好跟实际比一比估得准不准。
    const estimate = estimateCost(settings, {
      requirements: Array.isArray(requirements) ? requirements.length : 0,
    })
    const estimateLine = [
      `开工前预估：约 ${money(estimate.cny)}（$${estimate.usd}，不含返工）`,
      ...estimate.byStage.map(
        row =>
          `  ${row.label}（${row.model}）：${money(row.cny)} · ${CONFIDENCE_LABEL[row.confidence] ?? row.confidence}`,
      ),
      `  返工一轮约再加 ${money(estimate.perRework.cny)}`,
    ].join('\n')

    // 实际：从 state.json 读回来。
    let costLine = ''
    try {
      const state = await readState(cwd, result.project)
      const cost = state?.cost
      if (cost !== undefined && cost !== null) {
        const rows = Array.isArray(cost.breakdown) ? cost.breakdown : []
        costLine = [
          `实际花费：${money(cost.spentCny)}（$${Number(cost.spentUsd ?? 0).toFixed(4)}，汇率 ${cost.cnyRate ?? 7.2}）`,
          ...(rows.length === 0
            ? []
            : [
                `  按模型分账：`,
                ...rows.map(
                  row =>
                    `    ${row.model}：${money(row.estimatedCny)}（输入 ${Number(row.inputTokens).toLocaleString()} / 输出 ${Number(row.outputTokens).toLocaleString()} token）`,
                ),
              ]),
        ].join('\n')
      }
    } catch {
      // 读不到就不写这一段，别让记账拖垮结果
    }

    return { ...result, estimate: estimateLine, cost: costLine }
  }

  return decorateCost
}
