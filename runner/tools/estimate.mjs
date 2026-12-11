/**
 * estimateTool。正文原样搬自 runner/tools.mjs 1008-1058。
 */
import { CONFIDENCE_LABEL } from '../../prices.mjs'
import { defineTool } from '../../shared/tool.mjs'
import { estimateCost } from '../../pricing/estimate.mjs'
import { settingsOf } from '../../config/settings.mjs'

export function create(ctx, rt) {
  const estimateTool = defineTool({
    name: 'project_estimate',
    description:
      '开工前估算这个项目跑完四阶要花多少人民币（按各阶模型单价分别算）。回答「这活大概多少钱」用这个，别用 project_status——那个只有已经花掉的。',
    parameters: {
      requirements: {
        type: 'integer',
        description: '这次列了几条要求，影响规划段的输入量。不填按 8 条估。',
      },
      cwd: {
        type: 'string',
        description: '.project-flow 所在的绝对目录；不填就用当前对话的工作目录。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['line', 'cny', 'usd'],
        properties: {
          line: { type: 'string' },
          cny: { type: 'number' },
          usd: { type: 'number' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.line }],
    },
    async execute(args) {
      const settings = settingsOf()
      const estimate = estimateCost(settings, { requirements: args.requirements ?? 8 })
      // 每个模型都要标清楚这个价是怎么来的：估的就是估的，不能拿去对账。
      const mark = row => CONFIDENCE_LABEL[row.confidence] ?? row.confidence
      const estimatedCount = estimate.byStage.filter(
        row => row.confidence === 'family' || row.confidence === 'fallback',
      ).length
      const lines = [
        `开工前预估：约 ¥${estimate.cny}（$${estimate.usd}，汇率 ${settings.cnyRate}）——这是「一次过」的账，不含返工`,
        '',
        '| 阶段 | 模型 | 单价 $/M（入·出） | 输入 token | 输出 token | 估算 | 价的来源 |',
        '|---|---|---|---|---|---|---|',
        ...estimate.byStage.map(
          row =>
            `| ${row.label} | ${row.model} | ${row.priceInput}·${row.priceOutput} | ${row.inputTokens.toLocaleString()} | ${row.outputTokens.toLocaleString()} | ¥${row.cny} | ${mark(row)} |`,
        ),
        '',
        `返工一轮（重跑实施+质检）约再加 ¥${estimate.perRework.cny}。配置里返工上限 ${settings.maxRework} 次，真全用满最多约 ¥${(estimate.cny + estimate.perRework.cny * settings.maxRework).toFixed(2)}。`,
        estimatedCount === 0
          ? ''
          : `其中 ${estimatedCount} 档的单价是按型号族估算的，不是厂商报价——按它算的预算要留余量；要精确就用 /flow-set 价格 模型名 输入价 输出价。`,
        '',
        estimate.note,
        '跑起来之后，每阶结束会把真实 token 和分模型账单写进 state.json 的 cost，用 project_status 或 /flow-cost 看实际数。',
      ].filter(line => line !== '')
      return { line: lines.join('\n'), cny: estimate.cny, usd: estimate.usd }
    },
  })

  return estimateTool
}
