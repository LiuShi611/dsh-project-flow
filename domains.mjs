/**
 * 领域配置：让这套流水不只服务写代码的。
 *
 * 四阶的骨架是通用的——先问清楚要什么、再排怎么干、再照干、再挑毛病。
 * 但「交什么」「怎么算干完了」「什么算毛病」每个行当都不一样：
 *
 * - 前端：交付物是页面，验收是构建通过、可访问性、性能预算
 * - 服装：交付物是版片、工艺单、尺码表，验收是版型闭环、缝制可行性、号型覆盖
 * - 工业：交付物是零件图、装配图、规格书，验收是公差、材料、可制造性
 * - 软件后端：交付物是代码与迁移，验收是测试、幂等、回滚
 *
 * 所以这些东西不写死在一个 prompt 里，而是做成数据。用户加一个 JSON 文件，
 * 就是给自己行业定制了一套 —— 不用改一行代码。
 *
 * 三层优先级：config 指定的 > 关键词检测到的 > software 兜底。
 */
import { isMissingError } from './shared/fs.mjs'
import { createLogger } from './shared/logger.mjs'

const domainLog = createLogger('domains')

/**
 * 内置领域。
 *
 * 每条的字段含义：
 * - keywords：拿任务的意图和要求去匹配，命中最多者胜
 * - deliverables：这一行当的「东西」是什么，进规划的任务书要求
 * - planNote / buildRules / qaChecks：三阶各自要看到的话
 * - vocabulary：术语对照，防止用软件的行话去描述版片和公差
 */
export const BUILTIN_DOMAINS = [
  {
    id: 'software',
    name: '软件开发',
    keywords: /(代码|函数|接口|api|数据库|后端|服务端|脚本|爬虫|部署|测试用例|重构|bug|sdk)/iu,
    deliverables: ['可运行的代码或脚本', '必要的迁移与配置', '验证方式（测试或可复现的检查步骤）'],
    planNote: [
      '交付物要落到具体文件路径，写清每个文件干什么。',
      '验收标准写成可执行的：跑什么命令、看什么输出、期望是什么。',
    ],
    buildRules: [
      '改动要能独立跑起来，不要留半截实现。',
      '新增行为要有验证方式；改不动的老逻辑写进 deviations。',
      '不留调试输出、不提交密钥、不改与任务无关的文件。',
    ],
    qaChecks: [
      '能否从零跑通：依赖、入口、命令都说清楚了没有',
      '边界：空输入、超时、失败重试，有没有明确行为',
      '有没有把范围扩大：任务书没要求的东西改了吗',
    ],
    vocabulary: [],
  },
  {
    id: 'frontend',
    name: '前端与界面',
    keywords: /(前端|页面|组件|样式|响应式|交互|vue|react|小程序|h5|动画|布局)/iu,
    deliverables: ['可打开的页面或组件', '不同尺寸下的表现说明', '交互状态（悬停、禁用、错误、空态）'],
    planNote: ['写清信息层级：第一眼看到什么、第二步看什么。', '写清响应式断点与每个断点下版式怎么变。'],
    buildRules: [
      '交互状态要齐：默认、悬停、按下、禁用、加载、错误、空。少一个就算没做完。',
      '空数据、超长文本、图片缺失三种情况都要有样子，不能一崩了之。',
      '左右边缘对齐成两条线，不靠卡片堆砌分组。',
    ],
    qaChecks: ['七种交互状态齐不齐', '窄屏下会不会溢出错位、文字截断', '空态与超长内容有没有处理，而不是空白一片'],
    vocabulary: [],
  },
  {
    id: 'fashion',
    name: '服装设计',
    keywords: /(服装|时装|成衣|版型|版片|打版|纸样|工艺单|面料|辅料|样衣|lookbook|走秀|系列|尺码表|号型|缝制)/iu,
    deliverables: [
      '版片或纸样（含放码与缝份）',
      '工艺单（缝制顺序、针距、后整）',
      '尺码表 / 号型覆盖',
      '面料与辅料清单',
    ],
    planNote: [
      '交付物按「版、工、料、码」四块写，缺一块任务书就不完整。',
      '写清版型依据：参照的是什么廓形或号型体系，放码按几档。',
      '工艺单要能交给打样师傅照着做：缝制顺序、关键部位针距、需要加固的地方。',
    ],
    buildRules: [
      '版片必须标清纱向、对位刀口、缝份宽度，缺一项师傅就做错。',
      '缝制顺序要写成人能照着走的步骤，不要把三处工艺压成一句。',
      '面料缩率、熨烫收缩、里布搭配这类影响成衣尺寸的，必须单列。',
      '用服装的话说事：不要说「优化结构」，说「把袖山吃势减 0.5cm」。',
    ],
    qaChecks: [
      '版片闭环：袖窿与袖山的弧长能不能对上，领口与领子的周长差多少',
      '工艺可行性：写的缝制顺序，打样时会不会出现「缝到这里手伸不进去」',
      '号型覆盖：尺码表是不是只有中间码，两端有没有放码依据',
      '面料与版型是否匹配：垂坠面料配了硬挺版型、或反之',
    ],
    vocabulary: [
      ['代码', '版片 / 纸样'],
      ['测试', '样衣 / 试身'],
      ['部署', '投产 / 大货'],
      ['接口', '部位拼接'],
    ],
  },
  {
    id: 'industrial',
    name: '工业制造',
    keywords: /(零件|装配|公差|材料|模具|加工|工艺|制造|结构件|钣金|注塑|cnc|焊接|图纸|bom|规格书)/iu,
    deliverables: [
      '零件图 / 装配图（含关键尺寸与公差）',
      '材料与表面处理说明',
      'BOM 清单',
      '可制造性说明（工艺、装夹、检测）',
    ],
    planNote: [
      '交付物按「图、料、单、验」四块写：图纸、材料、BOM、检验方式。',
      '关键尺寸必须给公差，不给公差的尺寸在制造里等于没定义。',
    ],
    buildRules: [
      '所有配合尺寸标公差与配合等级，形位公差该标的不能省。',
      '材料写清牌号与状态（如 6061-T6），表面处理写清工艺与膜厚。',
      '每个零件都要能被加工出来：写明工艺路线与装夹基准，做不到的写进 unresolved。',
      '用制造的话说事：不要说「更精准」，说「配合改为 H7/g6」。',
    ],
    qaChecks: [
      '公差与配合是否齐全，有没有「看着对就行」的尺寸',
      '可制造性：有没有无法装夹、无法脱模、刀具进不去的结构',
      'BOM 与图纸是否一致：数量、材料、表面处理对得上吗',
      '装配顺序是否可行，有没有装到一半卡住的部位',
    ],
    vocabulary: [
      ['代码', '零件 / 图纸'],
      ['测试', '检验 / 首件'],
      ['部署', '投产'],
      ['接口', '配合面'],
    ],
  },
  {
    id: 'generic',
    name: '通用',
    keywords: /$^/u,
    deliverables: ['这次要交的具体东西', '判断做没做成的标准'],
    planNote: ['交付物落到具体形态（文件、图、文档），验收标准写成能核对的话。'],
    buildRules: ['按任务书交付，不扩大范围；做不到的写进 unresolved。'],
    qaChecks: ['是否逐条对应任务书', '有没有遗漏或超出范围的改动'],
    vocabulary: [],
  },
]

/** 认得的领域 id 全在这里。加了新领域要同步进这个表。 */
export const DOMAIN_IDS = BUILTIN_DOMAINS.map(domain => domain.id)

/**
 * 按关键词判断这次是哪个行当。
 *
 * 命中最多的胜出；平手时按内置顺序（越靠前越具体）。一个都不命中就用 general。
 * 注意 software 和 frontend 有重叠，所以 frontend 排前面：写「做页面」的活
 * 不该被当成写后端。
 */
export function detectDomain(...texts) {
  return detectDomainIn(BUILTIN_DOMAINS, ...texts)
}

/**
 * 在给定的一组领域里做关键词匹配。
 *
 * 用户自己加的领域必须能参与检测——否则他写了 JSON、也放了文件，却永远匹配不上，
 * 只能每次手动指定 domain，那这套「可塑」就是半残的。
 *
 * 顺序有意义：同分时排在前面的胜，所以传进来的 userDomains 要排在内置前面。
 */
export function detectDomainIn(domains, ...texts) {
  const joined = texts.filter(text => typeof text === 'string' && text !== '').join('\n')
  if (joined === '') return 'generic'
  let best = { id: 'generic', score: 0 }
  for (const domain of Array.isArray(domains) ? domains : []) {
    if (domain.id === 'generic') continue
    const matches = joined.match(new RegExp(domain.keywords.source, 'giu'))
    const score = matches === null ? 0 : matches.length
    if (score > best.score) best = { id: domain.id, score }
  }
  return best.id
}

/** 领域定义里必须有的字段。用户自己写的 JSON 少一个就整条作废，不要半残着用。 */
function isValidDomain(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof value.id === 'string' &&
    /^[a-z][a-z0-9-]{1,31}$/u.test(value.id) &&
    typeof value.name === 'string' &&
    value.name !== '' &&
    Array.isArray(value.deliverables) &&
    value.deliverables.length > 0 &&
    value.deliverables.every(item => typeof item === 'string' && item !== '')
  )
}

/**
 * 把用户写的领域配置整理成和内置一样的形状。
 * 关键词允许写成字符串或字符串数组；写成字符串时按字面匹配，不解析正则——
 * 用户写 `设计[稿图]` 这种不合法正则会让整个插件在启动时崩掉。
 */
function normalizeDomain(raw) {
  const keywords = Array.isArray(raw.keywords)
    ? raw.keywords.filter(word => typeof word === 'string' && word !== '')
    : typeof raw.keywords === 'string' && raw.keywords !== ''
      ? [raw.keywords]
      : []
  const strings = value => (Array.isArray(value) ? value.filter(item => typeof item === 'string' && item !== '') : [])
  return {
    id: raw.id,
    name: raw.name,
    keywords:
      keywords.length === 0
        ? /$^/u
        : new RegExp(keywords.map(word => word.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('|'), 'iu'),
    deliverables: strings(raw.deliverables),
    planNote: strings(raw.planNote),
    buildRules: strings(raw.buildRules),
    qaChecks: strings(raw.qaChecks),
    vocabulary: Array.isArray(raw.vocabulary)
      ? raw.vocabulary.filter(
          pair => Array.isArray(pair) && pair.length === 2 && pair.every(item => typeof item === 'string'),
        )
      : [],
    custom: true,
  }
}

/**
 * 读用户目录下的领域文件。
 *
 * 一个文件一个领域，`.json` 结尾。坏文件跳过并记下来，不要因为用户写错一个
 * 字段就让整个插件起不来——这份配置是他自己加的，出错要说清而不是罢工。
 *
 * @returns {Promise<{ domains: Array<{ id: string, name: string, [key: string]: any }>, problems: string[] }>}
 */
export async function loadUserDomains(readdir, readFile, dir) {
  if (typeof dir !== 'string' || dir === '') return { domains: [], problems: [] }
  let names = []
  try {
    names = (await readdir(dir)).filter(name => name.toLowerCase().endsWith('.json'))
  } catch (error) {
    if (!isMissingError(error)) {
      domainLog.warn(`读取领域目录失败：${dir}（${error?.code ?? error?.message ?? 'unknown'}）`)
      return { domains: [], problems: [`${dir}: ${error?.code ?? error?.message ?? '读取失败'}`] }
    }
    return { domains: [], problems: [] }
  }
  const domains = []
  const problems = []
  for (const name of names.sort()) {
    try {
      const raw = JSON.parse((await readFile(`${dir}/${name}`, 'utf8')).replace(/^\uFEFF/u, ''))
      const list = Array.isArray(raw) ? raw : [raw]
      for (const item of list) {
        if (isValidDomain(item) !== true) {
          problems.push(`${name}：缺字段或 id 不合法（id 只能小写字母、数字、连字符）`)
          continue
        }
        domains.push(normalizeDomain(item))
      }
    } catch (error) {
      problems.push(`${name}：读不了（${error.message.slice(0, 80)}）`)
    }
  }
  return { domains, problems }
}

/**
 * 定这次的领域。
 *
 * 优先级：配置指名 > 关键词检测 > 内置兜底。
 * 配置指了一个不存在的 id 时降级到检测，并在 reason 里写清楚——
 * 静默变成 software 会让人以为自己配的领域生效了。
 */
export function resolveDomain(configured, texts, userDomains = []) {
  // texts 允许传一个字符串或者一组字符串。
  // 直接 `...texts` 展开字符串会变成一个个字符——关键词永远匹配不上，
  // 而且不会报错，只会一直落到 generic。这个坑必须在这里收掉。
  const list = Array.isArray(texts) ? texts : [texts]
  const all = [...userDomains, ...BUILTIN_DOMAINS]
  const wanted = typeof configured === 'string' ? configured.trim() : ''
  if (wanted !== '' && wanted !== 'auto') {
    const found = all.find(domain => domain.id === wanted)
    if (found !== undefined) {
      return { domain: found, reason: `配置指定（domain=${wanted}）` }
    }
    const detected = detectDomainIn(all, ...list)
    const fallback = all.find(domain => domain.id === detected) ?? BUILTIN_DOMAINS[BUILTIN_DOMAINS.length - 1]
    return {
      domain: fallback,
      reason: `配置里的 domain=${wanted} 不存在，已降级到检测结果（${fallback.id}）`,
    }
  }
  const detected = detectDomainIn(all, ...list)
  const found = all.find(domain => domain.id === detected) ?? BUILTIN_DOMAINS[BUILTIN_DOMAINS.length - 1]
  return {
    domain: found,
    reason: detected === 'generic' ? '没识别出具体行当，按通用处理' : `按关键词识别为「${found.name}」`,
  }
}

/** 规划阶：交付物清单 + 这一行当的任务书要求。 */
export function domainPlanNote(domain) {
  if (domain === undefined) return ''
  const lines = ['', `## 这一版按「${domain.name}」的口径做`]
  lines.push('', '这次必须交出这些东西（缺任何一块，任务书都算没写完）：')
  for (const item of domain.deliverables) lines.push(`- ${item}`)
  if (domain.planNote.length > 0) {
    lines.push('')
    for (const rule of domain.planNote) lines.push(`- ${rule}`)
  }
  if (domain.vocabulary.length > 0) {
    lines.push('', '用这一行的话说事，不要拿软件的行话套：')
    for (const [from, to] of domain.vocabulary) lines.push(`- 「${from}」→「${to}」`)
  }
  return lines.join('\n')
}

/** 实施阶：这一行当的施工规矩。 */
export function domainBuildRules(domain) {
  if (domain === undefined || domain.buildRules.length === 0) return ''
  return ['', `## 「${domain.name}」的施工规矩`, ...domain.buildRules.map(rule => `- ${rule}`)].join('\n')
}

/** 质检阶：这一行当的验收项。 */
export function domainQaChecks(domain) {
  if (domain === undefined || domain.qaChecks.length === 0) return ''
  return [
    '',
    `## 「${domain.name}」的专业验收项（逐条核，命中即写进 reasons）`,
    ...domain.qaChecks.map(rule => `- ${rule}`),
  ].join('\n')
}
