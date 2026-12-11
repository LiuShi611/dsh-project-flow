/**
 * 意图澄清门控（readiness gate）核心逻辑，纯函数、无 I/O。
 *
 * v2 改造要点——把「总分」和「扣分清单」并成一张表：
 *
 * 1. 模型只交一份 JSON：{ score, blindspots, assumptions }。
 *    score 是模型自报的主观大盘（0-100）；
 *    blindspots 是五个固定维度的客观清单，每项要么给结论，要么留空。
 *
 * 2. 放行条件是「与」，不是「或」：
 *    只有 score >= 95 且 五个维度全部有条目 时才算就绪。
 *    分数高但清单有空格 → 拦；清单填满但分数不够 → 也拦。
 *
 * 3. 为什么分数不能单独说了算：分数是模型自己打的，改一个数字零成本；
 *    盲区清单要写出「这个问题我问清了什么」，是编不出来的具体内容。
 *    两者同时满足，才叫「确实问过」。
 *
 * 4. assumptions 不参与放行，只决定第 5 段验收要核哪几条。
 */

/** 分数门槛，和插件里原有的 INTENT_CONFIDENCE_FLOOR 对齐。 */
/**
 * 门控的共享常量住在 shared/：分数门槛、五个维度、维度 key。
 *
 * 为什么不在这个文件里定义：分层规则要求 shared/ 不依赖上层，而
 * shared/constants.mjs 要用 SCORE_FLOOR 和 DIMENSIONS。放在这里定义、
 * 让 shared 反过来 import 上层，那条规则就破了。真正住处是 shared/intent.mjs。
 *
 * 这个文件仍然原样导出它们（下面那行 re-export），所以老调用方一行都不用改。
 * 注意 import 与 export 是两件事：`export … from` 不会在本模块里建本地绑定，
 * 而这个文件自己要读 SCORE_FLOOR，所以两条都得写。
 */
import { DIMENSION_KEYS, DIMENSIONS, MIN_CONCLUSION_LENGTH, SCORE_FLOOR, isFillerConclusion } from './shared/intent.mjs'

export { DIMENSION_KEYS, DIMENSIONS, MIN_CONCLUSION_LENGTH, SCORE_FLOOR } from './shared/intent.mjs'

/**
 * 就绪度评估的输入结构。
 * blindspots 必填五个键，值是要么一条结论（字符串），要么空串/null（表示没问）。
 */
export const READINESS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['score', 'blindspots'],
  properties: {
    score: {
      type: 'integer',
      minimum: 0,
      maximum: 100,
      description: `你主观判断的完备度，0-100。低于 ${SCORE_FLOOR} 不放行。`,
    },
    blindspots: {
      type: 'object',
      additionalProperties: false,
      required: DIMENSION_KEYS,
      description: '五个硬性维度的结论。有结论就写一句具体的；没问清楚就留空串。留空 = 一票否决。',
      properties: Object.fromEntries(
        DIMENSIONS.map(d => [d.key, { type: 'string', description: `${d.label}：${d.hint}` }]),
      ),
    },
    assumptions: {
      type: 'array',
      items: { type: 'string', minLength: 1 },
      description: '没问、按默认值定了的地方。不参与放行，只决定验收时核什么。',
    },
  },
}

/** 从模型回复里取出 JSON：先找 ```json 围栏，再退化成整体解析。 */
export function extractReadiness(text) {
  if (typeof text !== 'string' || text.trim() === '') return undefined
  const fenced = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/gu)]
  const candidates = [...fenced.map(m => m[1]), text]
  for (const raw of candidates.reverse()) {
    const trimmed = raw.trim()
    // 截取最外层花括号，容忍前后夹带解释文字
    const start = trimmed.indexOf('{')
    const end = trimmed.lastIndexOf('}')
    if (start === -1 || end === -1 || end <= start) continue
    try {
      return JSON.parse(trimmed.slice(start, end + 1))
    } catch {
      // ignore invalid JSON candidate
    }
  }
  return undefined
}

/** 归一化一条结论：去空白、压空格、限长。空串返回 ''。 */
export function normalizeLine(value, cap = 200) {
  if (typeof value !== 'string') return ''
  const line = value.trim().replace(/\s+/gu, ' ')
  if (line === '') return ''
  return line.length > cap ? `${line.slice(0, cap)}…` : line
}

/**
 * 这条结论算不算「真的写了」。
 * 空串不算；去掉空白和标点后不够 MIN_CONCLUSION_LENGTH 个字也不算——
 * 「已确认。」这类凑数的话在这一步就被拦下，而不是等质检才发现。
 */
/**
 * 这条结论算不算「真的写了」。
 *
 * 三道，一道比一道严：
 *   1. 空串不算；
 *   2. 去掉空白和标点后不够 MIN_CONCLUSION_LENGTH 个字不算——「已确认。」这类
 *      凑数的话在这一步就被拦下；
 *   3. **基本只由套话构成**的不算（RT-011 / RT-003）：「已确认没问题」六个字，
 *      正好越过门槛；`aaaaaaaaaaaa`、同一句复制五遍、「权限相关的事情都已经
 *      确认过了」也一样。判据在 `isFillerConclusion`。
 *
 * @param {string} line
 * @param {string} [dimensionLabel] 这一维度的中文名。给了就能判「照抄维度名」。
 */
export function isFilled(line, dimensionLabel) {
  if (line === '') return false
  if (line.replace(/[\s\p{P}]/gu, '').length < MIN_CONCLUSION_LENGTH) return false
  return isFillerConclusion(line, { dimensionLabel }) !== true
}

/**
 * 五维盲区判定的唯一实现。
 *
 * 这里是「一份逻辑两处用」的那个「一份」：`evaluateReadiness` 拿它算裁决，
 * `project_run` 拿它决定要不要拒跑。以前 index.js 里另抄了一份逐字相同的
 * 循环，改一边另一边不知道，两套测试于是测着两个不同的东西。
 *
 * @param blindspots 模型交上来的原始对象，可能是 null / 数组 / 字符串
 * @returns {{ lines:Record<string,string>, empty:string[], vague:string[], gaps:number }}
 *   lines 归一化后的结论（键永远是五个维度）；empty 是没写的；vague 是写了但太笼统的。
 */
export function blindspotGaps(blindspots) {
  const record = blindspots !== null && typeof blindspots === 'object' && !Array.isArray(blindspots) ? blindspots : {}
  const lines = {}
  const empty = []
  const vague = []
  for (const dim of DIMENSIONS) {
    const line = normalizeLine(record[dim.key])
    lines[dim.key] = line
    // 把维度名一起传下去：`权限相关的事情都已经确认过了` 这种照抄维度名的填充，
    // 只有知道这一维叫什么才判得出来。
    if (line === '') empty.push(dim.key)
    else if (!isFilled(line, dim.label)) vague.push(dim.key)
  }
  return { lines, empty, vague, gaps: empty.length + vague.length }
}

/** 维度 key → 中文名。写报错文案时用。 */
export function dimensionLabel(key) {
  const hit = DIMENSIONS.find(d => d.key === key)
  return hit === undefined ? String(key) : hit.label
}

/** 归一化假设列表：去空白、去空串、去重、限条数。 */
function normalizeList(value, cap = 12) {
  if (!Array.isArray(value)) return []
  const seen = new Set()
  const out = []
  for (const item of value) {
    const line = normalizeLine(item)
    if (line === '' || seen.has(line)) continue
    seen.add(line)
    out.push(line)
    if (out.length >= cap) break
  }
  return out
}

/** 判断一个对象是不是已经裁决过的 verdict。 */
function isVerdict(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof value.ready === 'boolean' &&
    typeof value.uiState === 'string' &&
    typeof value.score === 'number' &&
    Array.isArray(value.emptyBlindspots) &&
    Array.isArray(value.vagueBlindspots) &&
    Array.isArray(value.assumptions)
  )
}

/**
 * 门控裁决：唯一的真相来源。UI 高亮、工具拦截都读这个结果。
 *
 * @returns {{
 *   ready:boolean, score:number|null, floor:number,
 *   blindspots:Record<string,string>, emptyBlindspots:string[], vagueBlindspots:string[],
 *   emptyLabels:string[], assumptions:string[], reason:string, uiState:string,
 *   unmet:string[]
 * }}
 */
export function evaluateReadiness(raw) {
  // 幂等：裁决结果本身还能再喂回来（guardToolCall 会转发给 UI），
  // 已归一化的 verdict 直接当答案用，不能重新按原始 schema 校验一遍。
  if (isVerdict(raw)) return raw

  const unmet = []

  if (raw === undefined || raw === null) {
    return {
      ready: false,
      score: null,
      floor: SCORE_FLOOR,
      blindspots: {},
      emptyBlindspots: [...DIMENSION_KEYS],
      vagueBlindspots: [],
      emptyLabels: DIMENSIONS.map(d => d.label),
      assumptions: [],
      unmet: ['还没有交需求完备度自查表'],
      reason:
        '模型没有交《需求完备度自查表》。先让它输出包含 score、blindspots、assumptions 的 JSON，再谈能不能进下一步。',
      uiState: 'missing',
    }
  }

  // ---- 结构校验：类型错一律当不通过，绝不默认放行 ----
  const malformed = []
  const rawScore = raw.score
  let score = null
  if (typeof rawScore === 'number' && Number.isFinite(rawScore)) {
    score = Math.round(rawScore)
  } else {
    malformed.push('score 必须是 0-100 的数字')
  }
  if (raw.blindspots === null || typeof raw.blindspots !== 'object' || Array.isArray(raw.blindspots)) {
    malformed.push('blindspots 必须是按五个维度分组的对象')
  }

  const assumptions = normalizeList(raw.assumptions)

  if (malformed.length > 0) {
    return {
      ready: false,
      score,
      floor: SCORE_FLOOR,
      blindspots: {},
      emptyBlindspots: [...DIMENSION_KEYS],
      vagueBlindspots: [],
      emptyLabels: DIMENSIONS.map(d => d.label),
      assumptions,
      unmet: malformed,
      reason: `自查表格式不对：${malformed.join('；')}。`,
      uiState: 'malformed',
    }
  }

  // ---- 逐维度归一化，记下空着的和写得太笼统的 ----
  const gap = blindspotGaps(raw.blindspots)
  const blindspots = gap.lines
  const emptyBlindspots = gap.empty
  const vagueBlindspots = gap.vague
  const emptyLabels = [
    ...emptyBlindspots.map(dimensionLabel),
    ...vagueBlindspots.map(key => `${dimensionLabel(key)}（「${blindspots[key]}」太笼统）`),
  ]

  // ---- 两个条件独立判，都满足才放行 ----
  const scoreShort = score === null || score < SCORE_FLOOR
  const gapsPresent = emptyBlindspots.length > 0 || vagueBlindspots.length > 0

  if (scoreShort) unmet.push(`score 只有 ${score ?? '（缺失）'}，没到 ${SCORE_FLOOR}`)
  if (emptyBlindspots.length > 0)
    unmet.push(`这 ${emptyBlindspots.length} 个维度还没有结论：${emptyBlindspots.map(dimensionLabel).join('、')}`)
  if (vagueBlindspots.length > 0)
    unmet.push(
      `这 ${vagueBlindspots.length} 个维度写得太笼统，要说具体结论：${vagueBlindspots.map(dimensionLabel).join('、')}`,
    )

  if (scoreShort || gapsPresent) {
    return {
      ready: false,
      score,
      floor: SCORE_FLOOR,
      blindspots,
      emptyBlindspots,
      vagueBlindspots,
      emptyLabels,
      assumptions,
      unmet,
      reason: `门控未解锁。${unmet.join('；')}。`,
      uiState: 'blocked',
    }
  }

  return {
    ready: true,
    score,
    floor: SCORE_FLOOR,
    blindspots,
    emptyBlindspots: [],
    vagueBlindspots: [],
    emptyLabels: [],
    assumptions,
    unmet: [],
    reason:
      assumptions.length === 0
        ? `分数 ${score} 达标，五个盲区全部有结论，门控已解锁。`
        : `分数 ${score} 达标，五个盲区全部有结论，门控已解锁；另有 ${assumptions.length} 条假设妥协，验收时要逐条核。`,
    uiState: 'ready',
  }
}

/**
 * 工具调用拦截器：注册成 DSH 的前置钩子后，模型任何「往下走」的动作都会先过这里。
 *
 * 关键取舍——白名单而不是黑名单：
 * 拦截器只放任「问问题、查状态、看文件」这类不产生推进后果的工具，
 * 其余一律拦。这样模型以后新增工具也不会漏网，不必跟着工具清单改代码。
 */
export const PROGRESS_TOOLS = new Set([
  'project_run', // 一旦跑起来就是三段子会话，最贵的一步
  'project_resume', // 从磁盘状态接力，等于承认意图已定
  'project_rollback', // 回滚不只是查，会真改文件
])

/** 意图还没澄清完，这些工具仍然放行：不推进、只读、只提问。 */
export const ALLOWED_WHILE_BLOCKED = new Set([
  'ask_user_question',
  'project_context',
  'project_status',
  'project_doctor',
  'project_snapshots',
  'project_models',
  'read',
  'glob',
  'grep',
  'web_search',
  'web_fetch',
  'todo_write',
])

/**
 * @param {{toolName:string, readiness:object|undefined}} input
 * @returns {{allow:boolean, message?:string}}
 */
export function guardToolCall({ toolName, readiness }) {
  const verdict = evaluateReadiness(readiness)
  if (verdict.ready) return { allow: true }

  const nextSteps =
    verdict.emptyLabels.length > 0
      ? [
          `缺结论的维度：${verdict.emptyLabels.join('、')}。用 ask_user_question 一次问一个，问一个填一个。`,
          '每个维度要写出具体结论，不是写「已确认」这种空话。',
        ]
      : [`把 score 提到 ${SCORE_FLOOR} 再交一次。`]

  if (PROGRESS_TOOLS.has(toolName)) {
    return {
      allow: false,
      message: [
        `拦截：${toolName} 属于推进动作，但需求完备度自查表还没过门控。`,
        verdict.reason,
        '',
        '改做这三件事之一：',
        ...nextSteps.map((line, i) => `${i + 1}. ${line}`),
        `${nextSteps.length + 1}. 确实问不出来的，写进 assumptions 作为假设妥协，写清验收时怎么核。`,
        '',
        '注意：把维度留空、只把分数报到 95 以上，是不算的。分数是自评，清单是证据，两样都要。',
      ].join('\n'),
    }
  }

  if (!ALLOWED_WHILE_BLOCKED.has(toolName)) {
    return {
      allow: false,
      message: [
        `拦截：${toolName} 在意图未澄清时不该调用。`,
        verdict.reason,
        '先把五个维度的结论补齐；只读工具和不推进的查询仍然放行。',
      ].join('\n'),
    }
  }

  return { allow: true }
}

/** UI 按钮状态：只有 ready 才允许高亮并且可点。 */
export function buttonState(readiness) {
  const verdict = evaluateReadiness(readiness)
  const labels = {
    ready: '规划阶段就绪',
    blocked: '还有盲区没结论',
    missing: '待评估',
    malformed: '评估格式有误',
  }
  return {
    uiState: verdict.uiState,
    visible: verdict.uiState !== 'missing',
    highlighted: verdict.ready,
    disabled: !verdict.ready,
    label: labels[verdict.uiState],
    detail: verdict.reason,
    score: verdict.score,
    floor: verdict.floor,
    emptyDimensions: verdict.emptyLabels,
    vagueBlindspots: verdict.vagueBlindspots,
    blindspots: verdict.blindspots,
    assumptions: verdict.assumptions,
  }
}
