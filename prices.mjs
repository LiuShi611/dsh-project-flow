/**
 * 模型费率：让「选哪个模型」这件事不再被价目表限制。
 *
 * 背景：以前只内置了三个模型的价（deepseek-v4.1-flash / hy4flash /
 * kimi-k3.1-pro）。换任何一个别的模型，查不到价就退回「最贵兜底」，
 * 于是预估和实际都虚高，等于换模型就没法估预算。
 *
 * 现在的规则：
 *   1. 用户在配置里写死的最优先（confidence=exact）；
 *   2. 内置已知价次之（confidence=builtin）；
 *   3. 认不出型号但能认出「族」（flash / pro / max / glm / kimi / qwen …）
 *      就按该族的典型价估（confidence=family）——有数总比没数强；
 *   4. 连族都认不出才用最贵兜底（confidence=fallback）。
 *
 * 每一档都带 confidence，界面上必须如实标出来：估的就是估的。
 * family 和 fallback 的数字是**启发式**，不是厂商报价；
 * 要精确就写进配置的 priceTable，或者用 /flow-set 价格 覆盖。
 *
 * 单位：美元 / 百万 token。
 */

/** 内置已知价。这三个是插件原本就带的，属于「作者确认过」的那档。 */
export const BUILTIN_PRICE = {
  'deepseek-v4.1-flash': { input: 0.14, output: 0.28 },
  'hy4flash': { input: 0.20, output: 0.80 },
  'kimi-k3.1-pro': { input: 0.60, output: 2.40 },
  // glm-5.3 也放进内置：靠族规则猜的话，`kimi-k3.1-pro` 这种以 `-pro` 结尾的
  // 名字会先被「pro 级」那条抓走，拿到 0.51/1.02 的通用档价——差 2.4 倍。
  // 知道确切型号就别猜。
  'glm-5.3': { input: 0.69, output: 2.76 },
}

/**
 * 按型号族估的典型价。
 *
 * 顺序有意义：先匹配到的赢。所以窄规则（glm-5.3-flash）要排在
 * 宽规则（glm）前面，否则 flash 会被当成整族的价。
 *
 * 这些数字是启发式，用来「给个量级」，不是报价。为什么仍然要给：
 * 用户的诉求是换模型也能估预算。给一个标注为「估算」的数，
 * 比直接拿最贵兜底（能差十倍）有用得多。
 */
export const FAMILY_RULES = [
  // 免费档：显式 0
  { match: /-free$/iu, price: { input: 0, output: 0 }, label: '免费档' },

  // flash 级：各家最便宜的一档
  { match: /flash/iu, price: { input: 0.14, output: 0.28 }, label: 'flash 级' },

  /**
   * max / prime / ultra 级：最贵那一档。
   *
   * 必须卡词边界，不能只写 /max/——「MiniMax-M2.5」里的 Max 会被吞进来，
   * 把一个中档模型估成 2/8（贵八倍）。只认「-max」「max-」「开头就是 max」这几种。
   */
  { match: /(?:^|[-_])max(?:$|[-_\d])/iu, price: { input: 2.00, output: 8.00 }, label: 'max 级' },
  { match: /(?:^|[-_])(?:prime|ultra)(?:$|[-_\d])/iu, price: { input: 2.00, output: 8.00 }, label: '顶配级' },

  /** pro / plus / std 级：中间档。同样卡边界，「preview」不许被当成 pro。 */
  { match: /(?:^|[-_])(?:pro|plus|std)(?:$|[-_\d])/iu, price: { input: 0.51, output: 1.02 }, label: 'pro 级' },

  // 厂商族
  { match: /^space-bunny/iu, price: { input: 0.08, output: 0.32 }, label: 'Space-Bunny' },
  { match: /^minimax/iu, price: { input: 0.30, output: 1.20 }, label: 'MiniMax 族' },
  { match: /^glm/iu, price: { input: 0.69, output: 2.76 }, label: 'GLM 族' },
  { match: /^kimi/iu, price: { input: 0.60, output: 2.40 }, label: 'Kimi 族' },
  { match: /^qwen/iu, price: { input: 0.40, output: 1.60 }, label: 'Qwen 族' },
  { match: /^step/iu, price: { input: 0.33, output: 1.32 }, label: 'Step 族' },
  { match: /^mimo/iu, price: { input: 0.13, output: 0.52 }, label: 'MiMo 族' },
  { match: /^hy4/iu, price: { input: 0.20, output: 0.80 }, label: 'Hy4 族' },
  { match: /^deepseek/iu, price: { input: 0.28, output: 1.12 }, label: 'DeepSeek 族' },
]

/** 连族都认不出时的兜底：按最贵估，宁可估高。 */
export const FALLBACK_PRICE = { input: 0.60, output: 2.40 }

/** 合法 USD/百万 token 价。 */
function sane(input, output) {
  const i = Number(input)
  const o = Number(output)
  if (!Number.isFinite(i) || !Number.isFinite(o)) return undefined
  if (i < 0 || o < 0) return undefined
  return { input: i, output: o }
}

/**
 * 把配置里的 priceTable 解析成「模型 → 价」。
 *
 * 配置里写的键原样进表（用户说了算）。支持两种写法：
 *   { "glm-5.3": { "input": 0.69, "output": 2.76 } }
 *   { "glm-5.3": [0.69, 2.76] }
 *
 * @param {string|object|undefined} raw
 * @returns {Record<string, {input:number, output:number}>}
 */
export function parseOverrideTable(raw) {
  const out = {}
  if (raw === undefined || raw === null) return out
  if (typeof raw === 'string' && raw.trim() === '') return out
  let parsed = raw
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw)
    } catch {
      return out
    }
  }
  if (parsed === null || typeof parsed !== 'object') return out
  for (const [model, value] of Object.entries(parsed)) {
    const price = Array.isArray(value)
      ? sane(value[0], value[1])
      : sane(value?.input, value?.output)
    if (price !== undefined) out[model] = price
  }
  return out
}

/** 按型号族猜一个价。认不出返回 undefined。 */
export function familyPrice(model) {
  const id = String(model ?? '')
  if (id === '') return undefined
  for (const rule of FAMILY_RULES) {
    if (rule.match.test(id)) return { ...rule.price, label: rule.label }
  }
  return undefined
}

/**
 * 给一个模型定出价，并说明这个数是怎么来的。
 *
 * @returns {{ input:number, output:number, confidence:'exact'|'builtin'|'family'|'fallback', label:string }}
 */
/**
 * 剥掉 provider 前缀，只留模型本体。
 *
 * 为什么需要：族规则的锚点是 `^`——`^glm` 要求开头就是 glm。但用户配置里
 * 常见的写法带 provider 前缀：
 *
 *   workbuddy glm-5.3         ← 空格分隔（2026-12-07 实测，用户就是这么配的）
 *   openai/gpt-4o             ← 斜杠
 *   spawn:kimi-k3.1-pro       ← 冒号
 *
 * 不剥的后果不是「估不准」，是「估错档」：
 *   · `workbuddy kimi-k3.1-pro` 里 `-pro` 结尾，被 pro 级规则抓走 → 0.51/1.02，
 *     而 kimi 族是 0.60/2.40，低估 2.4 倍
 *   · `workbuddy glm-5.3` 一条族规则都不匹配，落到最贵兜底 → 0.60/2.40，
 *     而 glm 族是 0.69/2.76
 *
 * 估错的价会同时污染「预估」和「预算熔断」——后者是真金白银，按低估的数
 * 卡上限，等发现的时候已经超支了。
 */
export function bareModelId(model) {
  const s = String(model ?? '').trim()
  if (s === '') return s
  const parts = s.split(/[\s/:]+/u).filter(part => part !== '')
  if (parts.length <= 1) return s
  return parts[parts.length - 1]
}

export function priceFor(model, overrides = {}) {
  const id = String(model ?? '')
  const override = overrides[id]
  if (override !== undefined) {
    return { ...override, confidence: 'exact', label: '配置里写的' }
  }
  const builtin = BUILTIN_PRICE[id] ?? BUILTIN_PRICE[bareModelId(id)]
  if (builtin !== undefined) {
    return { ...builtin, confidence: 'builtin', label: '内置已知价' }
  }
  // 原串认不出就剥掉 provider 前缀再认一次。用户写 `workbuddy glm-5.3`
  // 和写 `glm-5.3` 是同一个模型，价也该是同一个。
  const bare = bareModelId(id)
  const family = familyPrice(bare) ?? (bare === id ? undefined : familyPrice(id))
  if (family !== undefined) {
    return {
      input: family.input,
      output: family.output,
      confidence: 'family',
      label: `按${family.label}估算`,
    }
  }
  return { ...FALLBACK_PRICE, confidence: 'fallback', label: '认不出型号，按最贵兜底' }
}

/**
 * 给一串模型名（通常来自本机 LLM 注册表）全部定价。
 *
 * @param {string[]} models 本机可用的模型 id
 * @param {Record<string,{input:number,output:number}>} overrides 用户配置
 * @returns {{ rows: object[], byConfidence: Record<string, number> }}
 */
export function priceCatalog(models, overrides = {}) {
  const seen = new Set()
  const rows = []
  for (const model of Array.isArray(models) ? models : []) {
    if (typeof model !== 'string' || model === '' || seen.has(model)) continue
    seen.add(model)
    rows.push({ model, ...priceFor(model, overrides) })
  }
  const byConfidence = { exact: 0, builtin: 0, family: 0, fallback: 0 }
  for (const row of rows) byConfidence[row.confidence] += 1
  return { rows, byConfidence }
}

/**
 * 把「用户覆盖 + 内置 + 族估算」合成一张完整表。
 *
 * 给预算熔断和预估共用。没列在 models 里的模型也会按同一套规则定价，
 * 所以任何时候查 priceFor 都能拿到一个数，不会因为是新模型就崩。
 */
export function resolvePriceTable(raw, models = []) {
  const overrides = parseOverrideTable(raw)
  const table = {}
  // 内置已知价先铺一层：即使本机没检测到，配置里写了也能用。
  for (const [id, price] of Object.entries(BUILTIN_PRICE)) {
    table[id] = { ...price }
  }
  for (const [id, price] of Object.entries(overrides)) {
    table[id] = { ...price }
  }
  // 本机检测到的模型逐个补齐（配置和内置都不覆盖才用族估算）。
  for (const model of Array.isArray(models) ? models : []) {
    if (typeof model !== 'string' || model === '') continue
    if (table[model] !== undefined) continue
    const priced = priceFor(model, overrides)
    table[model] = { input: priced.input, output: priced.output }
  }
  return table
}

/** 表里最贵的一档。查不到模型的价钱时用它兜底。 */
export function worstPrice(table) {
  let worst = { input: 0, output: 0 }
  for (const price of Object.values(table ?? {})) {
    const input = Number(price?.input)
    const output = Number(price?.output)
    if (Number.isFinite(input)) worst.input = Math.max(worst.input, input)
    if (Number.isFinite(output)) worst.output = Math.max(worst.output, output)
  }
  return worst.input > 0 || worst.output > 0 ? worst : FALLBACK_PRICE
}

/** confidence → 人话。界面上必须用它，别让人把估算当成报价。 */
export const CONFIDENCE_LABEL = {
  exact: '你配的',
  builtin: '内置',
  family: '估算',
  fallback: '兜底',
}