/**
 * 第 1 阶的提问协议：决策树 + 带推荐的选项 + 弱判据预检。
 *
 * 门控本身（`gate.mjs`）管的是「问完没有」，这里管的是「怎么问」。
 * 两件事分开：门控是硬判据，改不得；提问方式是话术，可以不断调。
 *
 * 三条规矩，都是从实际对话里总结出来的：
 *
 *   1. **一次只问一个。** 一次甩五个维度的填空表单，用户的反应是敷衍两句
 *      或者干脆说「你看着办」——那比不问更糟，因为门控会被糊过去。
 *   2. **每个问题带 2-3 个具体选项，标一个「推荐」。** 填空题没人答，
 *      选择题有人选。选项还要写清取舍，不然用户只能挑字面看着顺眼的那个。
 *   3. **能查到的绝不问。** 目录里摆着的语言、框架、测试命令，问一遍就是
 *      让用户重复劳动（见 `workspace/recon.mjs`）。
 *
 * 这个文件只算「该问哪几格、该带什么选项、开跑前判据是不是本来就绿」，
 * 不发问题、不写文件——那些由模型按这些结论去做。
 */

/**
 * 五个维度的提问优先级。
 *
 * 顺序不是随意的：越靠前，猜错的代价越大。
 *   permissions 猜错 → 白干（没权限改、或者授权范围不对）
 *   edge_cases  猜错 → 出事时没有退路
 *   data_flow   猜错 → 数据结构做错，要返工重写
 *   concurrency 猜错 → 撞车，但通常能事后补锁
 *   stack       猜错 → 反正有侦察，问到的多半是偏好
 */
export const ASK_ORDER = ['permissions', 'edge_cases', 'data_flow', 'concurrency', 'stack']

/**
 * 每个维度的默认选项集。
 *
 * 写的是「用户的处境」，不是「技术的选择」——用户答「这个只有我自己用，
 * 崩了重跑就行」比答「单线程」自然得多，而前者已经足以填好 concurrency 那格。
 *
 * `recommended` 指的是**最保守的那个**：能回滚、能停下、不扩大范围的选项。
 * 这不是替用户做最优决策，是在他懒得想的时候给一个不会出事的默认值。
 */
export const ASK_OPTIONS = {
  permissions: [
    {
      label: '只改这个工作目录里的文件',
      detail: '最保守：碰不到别人的东西，也不需要额外授权',
      recommended: true,
    },
    { label: '还要动系统配置或全局依赖', detail: '需要你先确认，出问题影响别的项目' },
    { label: '有账号/凭证要我用', detail: '告诉我用哪个、从哪读，别直接把密码贴进对话' },
  ],
  edge_cases: [
    {
      label: '出错就停下交给我，不要自动重试',
      detail: '最保守：不会在你不知道的情况下反复烧钱',
      recommended: true,
    },
    { label: '可以自动重试几次', detail: '网络、编译这类瞬时失败常见，但要设上限' },
    { label: '必须能回滚到动手之前', detail: '会额外打快照，慢一点但退得回去' },
  ],
  data_flow: [
    { label: '只读写本地文件，不碰数据库和网络', detail: '最简单，也最容易验证', recommended: true },
    { label: '要读写数据库', detail: '告诉我哪个库、哪张表，以及能不能在测试库上试' },
    { label: '要调外部接口', detail: '告诉我是哪个接口，有没有测试环境的凭证' },
  ],
  concurrency: [
    { label: '就我自己用，一次跑一个', detail: '默认按单次串行处理，不加锁', recommended: true },
    { label: '会同时开几个', detail: '要加锁或者排队，不然会互相踩' },
    { label: '会给别人用', detail: '要考虑别人同时操作的场景，复杂度上一个台阶' },
  ],
  stack: [
    { label: '照目录里现有的来，不加新依赖', detail: '侦察结果已经够用，这条通常不用问', recommended: true },
    { label: '可以加依赖', detail: '告诉我加什么、为什么现有的不够' },
    { label: '要换掉现有的技术选型', detail: '影响面大，得先说清为什么换' },
  ],
}

/**
 * 这条结论算不算「真问了」。
 *
 * 和 gate.mjs 的 isFilled 不同：那边只管长度，这边还要认出
 * 「已确认」「没问题」「按你说的」这类把门控糊过去的话。
 * 两处判据不一致是有意的——那边是门禁的最低线，这边是「值得落进
 * 需求文档」的质量线，后者更严。
 */
const FILLER = /^(已确认|确认了|没问题|都可以|随便|你看着办|按你说的|按推荐|都行|ok|好的)[。.!！]?$/iu

/**
 * @param {string} line 用户或模型给的那一格结论
 * @returns {boolean} 能不能算「这一格问清了」
 */
export function looksAnswered(line) {
  if (typeof line !== 'string') return false
  const text = line.trim()
  if (text === '') return false
  if (FILLER.test(text)) return false
  // 去掉空白和标点后太短，说明只是敷衍了一句。
  return text.replace(/[\s\p{P}]/gu, '').length >= 8
}

/**
 * 算出这次该问哪几格、按什么顺序、带什么选项。
 *
 * 三个输入会影响结果：
 *   · 已有结论（上次确认过的）→ 跳过，不重复问
 *   · 侦察事实 → `stack` 那格能自己填掉，除非项目里压根认不出技术栈
 *   · 模式 → `lite` 只问最关键的两格，其余按推荐值落进 assumptions
 *
 * @param {object} input
 * @param {Record<string,string>} [input.known]    上次确认过的五格
 * @param {Record<string, any>} [input.facts]      reconProject 的返回
 * @param {'safe'|'quick'|'lite'} [input.mode]     交付模式
 * @param {boolean} [input.lowRisk]                这次改动是不是低风险（lite 才看）
 * @returns {{ ask:string[], skip:Record<string,string>, fill:Record<string,string>, why:string }}
 *   ask  还要问的维度（已按优先级排好）
 *   skip 有现成结论的维度 → 结论（照原样沿用）
 *   fill 不用问、直接按推荐值定的维度 → 结论（要写进 assumptions）
 */
export function planInterview({ known = {}, facts, mode = 'safe', lowRisk = false } = {}) {
  const skip = {}
  const fill = {}
  for (const key of ASK_ORDER) {
    const line = known[key]
    if (looksAnswered(line)) skip[key] = line.trim()
  }

  // stack 那格侦察能自己填：认出了语言就算查到了。
  // 认不出语言说明这个目录里没有可识别的代码，那才是真需要问的。
  const stackFromRecon =
    facts !== undefined && facts.ok === true && Array.isArray(facts.languages) && facts.languages.length > 0
  if (skip.stack === undefined && stackFromRecon) {
    const parts = [facts.languages.join('/')]
    if (Array.isArray(facts.frameworks) && facts.frameworks.length > 0) parts.push(facts.frameworks.join('/'))
    if (typeof facts.packageManager === 'string' && facts.packageManager !== '') parts.push(facts.packageManager)
    fill.stack = `按目录侦察结果：${parts.join('、')}；不加新依赖（除非要求里明确说要加）`
  }

  let ask = ASK_ORDER.filter(key => skip[key] === undefined && fill[key] === undefined)

  let why
  if (mode === 'lite') {
    // lite 只问最关键的两格。其余按推荐值落进 assumptions，并在验收时核。
    const keep = ask.slice(0, lowRisk === true ? 2 : 3)
    const dropped = ask.filter(key => !keep.includes(key))
    ask = keep
    for (const key of dropped) fill[key] = recommendedOf(key)
    why = `lite 模式：只问最关键的 ${keep.length} 格${dropped.length === 0 ? '' : `，其余 ${dropped.length} 格按推荐值定并写进 assumptions`}`
  } else if (ask.length === 0) {
    why = '五格都有具体结论，不用再问；照原样交给 project_run'
  } else {
    why = `还要问 ${ask.length} 格，一次一个，越靠前猜错代价越大`
  }

  return { ask, skip, fill, why }
}

/** 某个维度的推荐选项如果被当成默认值，结论该怎么写。 */
function recommendedOf(key) {
  const options = ASK_OPTIONS[key] ?? []
  const pick = options.find(item => item.recommended === true) ?? options[0]
  if (pick === undefined) return ''
  // 写成一句能进 Requirement.md 的具体话，不是选项标签本身——
  // 「就我自己用」这种短语过不了 lookAnswered，也过不了质检的核对。
  const mapping = {
    permissions: `只改当前工作目录里的文件（默认：${pick.label}），不动系统配置和全局依赖`,
    edge_cases: `任何一步失败就停下等人看，不自动重试（默认：${pick.label}）`,
    data_flow: `只读写本地文件，不碰数据库和外部接口（默认：${pick.label}）`,
    concurrency: `单人单次运行，不并发（默认：${pick.label}）`,
    stack: `照目录里现有的技术栈来，不加新依赖（默认：${pick.label}）`,
  }
  return mapping[key] ?? pick.label
}

/** 维度的推荐默认结论（供 lite 模式直接落 assumptions 用）。 */
export function defaultConclusionOf(key) {
  return recommendedOf(key)
}

/**
 * 开跑前的判据预检结果怎么读。
 *
 * 一条判据如果在**动手之前**就是 exit 0，它区分不了「本轮改动确实生效了」
 * 和「本来就是这样」。这是判据最常见的一种假绿灯，比没判据更难发现——
 * 没判据至少报告里写着「未验证」。
 *
 * 这里只给警示，不拦：有些判据本来就该是绿的（比如「这个文件存在」），
 * 拦下来要用户解释，成本比他改一条判据高。
 *
 * @param {{cmd:string, status:string, exit:number|null}[]} assertions 预跑结果
 * @returns {{ weak:string[], line:string }} weak 是「开跑前就已经绿」的那些
 */
export function inspectPreRun(assertions) {
  const list = Array.isArray(assertions) ? assertions : []
  const weak = list
    .filter(item => item !== null && typeof item === 'object' && item.status === 'pass')
    .map(item => (typeof item.cmd === 'string' ? item.cmd : ''))
    .filter(cmd => cmd !== '')
  if (weak.length === 0) return { weak: [], line: '' }
  return {
    weak,
    line:
      `注意：这 ${weak.length} 条判据在动手之前就已经通过了——${weak.slice(0, 3).join('；')}` +
      `${weak.length > 3 ? ` 等 ${weak.length} 条` : ''}。` +
      '它们证明不了这一轮的改动真的生效了，因为不动手它们也会绿。' +
      '能改成「改动前后结果不同」的判据最好，改不了就记着这一条结论要打个折。',
  }
}
