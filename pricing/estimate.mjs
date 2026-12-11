/**
 * 估价：按模型单价和阶段 token 基线算，宁可估高。
 */
import { worstPrice, resolvePriceTable } from '../watchdog.mjs'
import { parseOverrideTable, priceFor as priceForModel } from '../prices.mjs'
import { STAGE_TOKEN_BASELINE } from '../shared/constants.mjs'
import { pfState } from '../state/registry.mjs'

export function priceOf(settings) {
  return worstPrice(resolvePriceTable(settings.priceTable))
}

/**
 * @param {import('../types/domain.d.ts').PluginSettings} settings
 * @param {{ requirements?: number, models?: string[] }} [options]
 */
export function estimateCost(settings, { requirements = 0, models } = {}) {
  const rate = Number.isFinite(settings.cnyRate) && settings.cnyRate > 0 ? settings.cnyRate : 7.2
  // 价目表要把「本机实际能选的模型」都包含进来：用户换任何模型都得有数。
  // models 显式传就用它，否则用启动时探测到的那份缓存。
  const effectiveModels = Array.isArray(models) ? models : pfState.detectedModelIds
  const overrides = parseOverrideTable(settings.priceTable)
  const priceFor = model => priceForModel(model, overrides)
  // 没指定模型（继承主对话）时按最贵估：不知道主对话用的是哪一个。
  const unknownModelPrice = worstPrice(resolvePriceTable(settings.priceTable, effectiveModels))

  const route = (provider, model) => {
    if (model === '') return { model: '（继承主对话）', price: unknownModelPrice, confidence: 'fallback' }
    const priced = priceFor(model)
    return { model, price: { input: priced.input, output: priced.output }, confidence: priced.confidence }
  }

  const stages = [
    { no: 2, ...STAGE_TOKEN_BASELINE[2], ...route(settings.planProvider, settings.planModel) },
    { no: 3, ...STAGE_TOKEN_BASELINE[3], ...route(settings.buildProvider, settings.buildModel) },
    { no: 4, ...STAGE_TOKEN_BASELINE[4], ...route(settings.checkProvider, settings.checkModel) },
  ]

  // 需求书本身要进规划段的输入：按用户列了几条要求加。
  stages[0].input += Math.max(0, Number(requirements) || 0) * 400

  const rows = stages.map(stage => {
    const usd = (stage.input / 1e6) * stage.price.input + (stage.output / 1e6) * stage.price.output
    return {
      no: stage.no,
      label: stage.label,
      model: stage.model,
      confidence: stage.confidence,
      priceInput: stage.price.input,
      priceOutput: stage.price.output,
      inputTokens: stage.input,
      outputTokens: stage.output,
      usd: Number(usd.toFixed(6)),
      cny: Number((usd * rate).toFixed(4)),
    }
  })

  const usd = rows.reduce((sum, row) => sum + row.usd, 0)

  // 返工一轮 = 实施 + 质检再跑一遍。单独给出来，不预埋进基线。
  const build = rows.find(row => row.no === 3)
  const check = rows.find(row => row.no === 4)
  const reworkUsd = build.usd + check.usd

  return {
    byStage: rows,
    usd: Number(usd.toFixed(6)),
    cny: Number((usd * rate).toFixed(4)),
    perRework: {
      usd: Number(reworkUsd.toFixed(6)),
      cny: Number((reworkUsd * rate).toFixed(4)),
    },
    note: '按各阶模型的单价分别估，不是拿最贵单价套所有 token。基线不含返工；实际以 state.json 里的 cost 为准。',
  }
}
