/**
 * 版式库：让插件越用越有审美。
 *
 * 思路很简单，但差别很大：
 *
 * - 规矩（aesthetic.mjs）压的是下限：不许蓝紫渐变、不许卡片装一切。写完就这些，不会长。
 * - 这个库长的是上限：每次开工前去网上找几个优秀案例，**只抄骨不抄皮**——
 *   网格怎么分、层级怎么压、留白留多少、视觉重心放哪。抄完入库，下次直接能用。
 *
 * 三条硬约束，不然会变成抄作业：
 *
 * 1. **只存结构，不存像素**。库里是「大标题压图 + 右侧三栏数据」这种句子，
 *    不存图片、不存配色、不存文案。抄皮的东西一律不入库。
 * 2. **每次只取几条，而且带随机**。永远取第一名，做十份东西十份一个样——
 *    那是另一种模板味。
 * 3. **要有反馈**。被采用且质检通过的结构加分，被判 FAIL 的减分。分低自然淘汰，
 *    库会自己收敛到「这套活里真的好用的」那几条。
 *
 * 库文件放在 DSH home 下，不放在项目里：审美是跨项目的手艺，
 * 每换一个工作区就归零，等于永远从零开始学。
 */
import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { createHash } from 'node:crypto'
import { withSeeds, isSeedId } from './aesthetic-seeds.mjs'
import { writeFileAtomic } from './shared/util.mjs'
import { readJsonIfExists } from './shared/fs.mjs'

/** 库文件位置。DSH_HOME 优先，跟 profile 走。 */
export function libraryPath(home = process.env.DSH_HOME ?? join(homedir(), '.dsh')) {
  return join(home, 'project-flow', 'aesthetic-library.json')
}

/**
 * 载体标签 → 内部 id。
 *
 * 为什么要这张表：采集提示词里给模型看的是人话（「PPT / 演示文稿」），
 * 模型就照着这个填 `carrier`，而挑选那一步拿英文 id（`ppt` / `card`）过滤。
 * 两边对不上，采回来的条目 100% 被静默丢弃——库永远只有内置那 40 条，
 * 联网采集这件事实际从没生效过，而且不报错、不写日志，看着一切正常。
 *
 * 所以入口统一收口：不管外部给的是 id、中文标签还是混着写的，都先过一遍这里。
 */
const CARRIER_ALIASES = {
  ppt: ['ppt', 'pptx', 'slide', 'deck', 'keynote', '演示文稿', '演示', '幻灯片', '路演'],
  page: ['page', 'web', 'html', 'landing', '网页', '页面', '落地页', '官网'],
  card: ['card', 'poster', '封面', '图文卡片', '卡片', '海报', '展板', '易拉宝', '画册', '长图', '折页'],
  doc: ['doc', 'docx', 'word', 'pdf', '文档', '报告', '简历', '白皮书', '手册', '说明书'],
  writing: [
    'writing',
    'article',
    'essay',
    'blog',
    '文章',
    '长文',
    '博文',
    '文案',
    '稿件',
    '演讲',
    '讲稿',
    '新闻稿',
    '推文',
  ],
}

/** 认得的载体 id，顺序即优先级。 */
export const CARRIER_IDS = Object.keys(CARRIER_ALIASES)

/**
 * 把载体写法归一成内部 id。
 *
 * 认不出来的原样返回（去掉首尾空白），不丢——库里可能有用户自己加的载体，
 * 那部分不该被这次收口牵连。真正空白的返回空串，交由调用方按脏数据丢掉。
 */
export function normalizeCarrier(raw) {
  if (typeof raw !== 'string') return ''
  const text = raw.trim()
  if (text === '') return ''
  const lower = text.toLowerCase()
  if (CARRIER_IDS.includes(lower)) return lower
  const hit = CARRIER_IDS.find(id => CARRIER_ALIASES[id].some(alias => lower.includes(alias)))
  return hit ?? text
}

/**
 * 视觉锚点的键。顺序即渲染顺序。
 *
 * 换过一版（0.17.3）：原来的四个是 contrast / whitespace / paletteMood /
 * breakRule，其中 `breakRule`（「这个作品最反套路的那一笔」）把采集的注意力
 * 引到「找破格」上，而破格根本不该是判据——上一版质检就因此照着它开 FAIL，
 * 一句「找不出一处刻意的破格」能让 21 页的课件返工十小时。
 *
 * 现在问的是三件能照着做、也能对着渲染图核的事：视觉中心是哪种、色彩是什么
 * 情绪、靠什么压住画面。`whitespace` 保留（留白职责仍然要写），
 * `breakRule` 留成可选兼容键——老库里攒的那些条目还得能读出来，不能因为
 * 改了一版就让用户的历史记录变成垃圾。
 */
export const CUE_KEYS = ['focus', 'paletteMood', 'weight', 'whitespace']

/** 老库里的键。只读不写：新采集不再产 `breakRule` / `contrast`，但读到要能显示。 */
export const LEGACY_CUE_KEYS = ['contrast', 'breakRule']

/** 渲染时用的中文名。 */
export const CUE_LABELS = {
  focus: '视觉中心',
  paletteMood: '色彩情绪',
  weight: '压重方式',
  whitespace: '留白职责',
  // 老条目
  contrast: '对比',
  breakRule: '破格',
}

/**
 * 收一下视觉锚点。
 *
 * 只认那几个键、只认非空字符串，多出来的交互字段一概不进库——
 * 这东西会被渲染进提示词，放任意字段进去等于让采集结果直接改写提示词。
 *
 * 老键也收：读到旧条目时不该把它们当脏数据扔掉，那是用户攒下来的。
 */
export function normalizeCues(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out = {}
  for (const key of [...CUE_KEYS, ...LEGACY_CUE_KEYS]) {
    const value = raw[key]
    if (typeof value !== 'string') continue
    const text = value.trim()
    if (text === '') continue
    out[key] = text.slice(0, 160)
  }
  return Object.keys(out).length === 0 ? undefined : out
}

/** 空的库。 */
export function emptyLibrary() {
  return { version: 1, updatedAt: new Date().toISOString(), patterns: [] }
}

/**
 * 读库。
 *
 * 返回的永远是「内置 40 条 + 采集到的」：内置那批随插件发布，是地基。
 * 空库也有 40 条可用，不然第一次做东西就没有任何骨架，等于全靠模型自由发挥。
 *
 * 文件不在、坏了、字段不对，一律当成「只有内置」——不能因为库读不出来就把流水停了。
 */
export async function loadLibrary(path = libraryPath()) {
  const data = await readJsonIfExists(path, { tolerateCorrupt: true, tolerateIoError: true })
  // 读的时候过一遍 normalizeCarrier：用户电脑上已经攒下的中文 carrier 就地纠正，
  // 不用等他删库重来。不纠正的话那些条目挑不出来，等于白采。
  const raw = Array.isArray(data?.patterns) ? data.patterns.map(normalizeStoredPattern).filter(isPattern) : []
  // ★ 自称内置但不是内置的，整条丢掉（RT-044③）。
  //
  // 归属只能由代码算出来的 id 集合决定（见 aesthetic-seeds.mjs 的 SEED_IDS）。
  // 一条 id 不在集合里、却写着 `builtin: true` 的条目，是在**谎报出身**——
  // 它进库之后会被当成「插件自带的地基」，而插件从没写过这条东西。
  //
  // 为什么不「压成 false 留下」：留着它，文件里的文字照样进提示词，攻击面
  // 一点没减，只是换了个分类。既然它连出身都要编，这条就不能用。
  const stored = raw.filter(pattern => pattern.builtin !== true || isSeedId(pattern.id))
  const discarded = raw.length - stored.length
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    patterns: withSeeds(stored),
    // 丢掉的条数要能被调用方看见：静默丢弃会让人以为「我明明存过」。
    ...(discarded === 0 ? {} : { discardedBuiltin: discarded }),
  }
}

/** 一条已入库条目的载体与锚点就地纠正。认不出的原样留着。 */
function normalizeStoredPattern(pattern) {
  if (pattern === null || typeof pattern !== 'object') return pattern
  const carrier = normalizeCarrier(pattern.carrier)
  const cues = normalizeCues(pattern.visualCues)
  const next = { ...pattern, carrier }
  if (cues === undefined) delete next.visualCues
  else next.visualCues = cues
  return next
}

/**
 * 写库。
 *
 * 只落两种：采集来的，以及有战绩的内置条目。内置条目没被用过就不必写盘——
 * 文字永远以插件里那份为准，写下来只是白占地方，还会让改了措辞的更新推不下去。
 */
export async function saveLibrary(library, path = libraryPath()) {
  const all = Array.isArray(library?.patterns) ? library.patterns.filter(isPattern) : []
  const patterns = all.filter(
    pattern =>
      pattern.builtin !== true || (pattern.used ?? 0) > 0 || (pattern.wins ?? 0) > 0 || (pattern.score ?? 0) !== 0,
  )
  const payload = {
    version: 1,
    updatedAt: new Date().toISOString(),
    patterns,
  }
  await mkdir(dirname(path), { recursive: true })
  await writeFileAtomic(path, `${JSON.stringify(payload, null, 2)}\n`)
  return payload
}

/** 一条结构至少要有这些，缺了就是脏数据。 */
function isPattern(item) {
  return (
    item !== null &&
    typeof item === 'object' &&
    typeof item.id === 'string' &&
    item.id !== '' &&
    typeof item.carrier === 'string' &&
    item.carrier !== '' &&
    typeof item.name === 'string' &&
    item.name !== '' &&
    typeof item.structure === 'string' &&
    item.structure.length >= 8
  )
}

/**
 * 一条结构的指纹。
 *
 * 用载体 + 归一化后的结构描述算，这样同一个骨架从两个网站各搜到一次不会重复入库。
 * 只比结构文本，不比来源——来源不同但骨架一样，那就是同一个骨架。
 */
export function fingerprint(carrier, structure) {
  const normalized = `${carrier}:${structure}`.toLowerCase().replace(/[\s，。、；：""''（）()【】[\]—\-·.]+/gu, '')
  return createHash('sha1').update(normalized).digest('hex').slice(0, 12)
}

/**
 * 把搜到的一批结构并入库。
 *
 * 已有同指纹的：保留原分数，只更新来源和描述（描述可能更准确）。
 * 新指纹：以 0 分入库，等被采用之后靠反馈往上走。
 *
 * @returns {{ library: { version: number, updatedAt: string, patterns: any[] }, added: number, merged: number }}
 */
export function mergePatterns(library, incoming, now = new Date().toISOString()) {
  const patterns = Array.isArray(library?.patterns) ? [...library.patterns] : []
  const byId = new Map(patterns.map(pattern => [pattern.id, pattern]))
  let added = 0
  let merged = 0

  for (const raw of Array.isArray(incoming) ? incoming : []) {
    if (raw === null || typeof raw !== 'object') continue
    const carrier = normalizeCarrier(raw.carrier)
    const structure = typeof raw.structure === 'string' ? raw.structure.trim() : ''
    const name = typeof raw.name === 'string' ? raw.name.trim() : ''
    if (carrier === '' || structure.length < 8) continue
    const cues = normalizeCues(raw.visualCues)

    const id = fingerprint(carrier, structure)
    const existing = byId.get(id)
    if (existing !== undefined) {
      existing.structure = structure
      if (name !== '') existing.name = name
      if (typeof raw.why === 'string' && raw.why !== '') existing.why = raw.why
      if (typeof raw.source === 'string' && raw.source !== '') {
        existing.source = raw.source
        existing.evidenceChain = buildPatternEvidenceChain(carrier, raw.source, structure, now)
      }
      if (cues !== undefined) existing.visualCues = cues
      existing.updatedAt = now
      merged += 1
      continue
    }

    const pattern = {
      id,
      carrier,
      name: name === '' ? structure.slice(0, 16) : name,
      structure,
      ...(typeof raw.why === 'string' && raw.why !== '' ? { why: raw.why } : {}),
      ...(typeof raw.source === 'string' && raw.source !== ''
        ? { source: raw.source, evidenceChain: buildPatternEvidenceChain(carrier, raw.source, structure, now) }
        : {}),
      ...(cues === undefined ? {} : { visualCues: cues }),
      tags: Array.isArray(raw.tags) ? raw.tags.filter(tag => typeof tag === 'string').slice(0, 6) : [],
      score: 0,
      used: 0,
      wins: 0,
      createdAt: now,
      updatedAt: now,
    }
    patterns.push(pattern)
    byId.set(id, pattern)
    added += 1
  }

  return { library: { version: 1, updatedAt: now, patterns }, added, merged }
}

/**
 * 明显的占位 / 保留域名。
 *
 * 为什么要有这张表（RT-044②）：原来只判「长得像不像一个 http(s) 链接」。
 * 模型离线时编一条 `https://example.com/made-up-case-study`，形状完全合法，
 * 于是「必须有出处」这道闸只挡住了老实说「我没联网」的那一半，编的照样入库，
 * 之后被当成「从优秀案例抽出来的骨架」反复推荐。
 *
 * 这里不能做可达性校验（那要联网，遇到断网就全拒），也不该做——真要伪造，
 * 编一个真实存在的域名比编 example.com 更省事。所以只掐掉「一眼就是占位」
 * 的那一类：RFC 2606 / 6761 的保留域名、本机地址、以及空壳 TLD。
 *
 * 剩下那些编得像真 URL 的条目由另一条路挡：入库日志里点名「可疑」+ 排序
 * 权重封顶（见 rankOf），别让它靠篡改库文件永久霸榜。
 */
const PLACEHOLDER_HOSTS = [
  'example.com',
  'example.org',
  'example.net',
  'example.edu',
  'localhost',
  'localhost.localdomain',
  'invalid',
  'test',
  'example',
  'local',
]

/** 主机名是不是保留/占位域名。 */
function isPlaceholderHost(host) {
  const name = String(host ?? '')
    .trim()
    .toLowerCase()
    .replace(/\.$/u, '')
  if (name === '') return true
  // 本机地址：127.0.0.0/8、0.0.0.0、::1
  if (name === '0.0.0.0' || name === '::1' || name === '[::1]') return true
  if (/^127\./u.test(name)) return true
  return PLACEHOLDER_HOSTS.some(entry => name === entry || name.endsWith(`.${entry}`))
}

/**
 * 一条采集结果是不是真有外部出处。
 *
 * 采集提示词允许「没有联网工具就凭经验写」，而模型照做之后那些条目和真案例
 * 长得一模一样，一起入库，之后被当成「从优秀案例抽出来的骨架」反复推荐。
 * 库就这么被模型自己的套路填满，越用越像它自己——这是自产自销。
 *
 * 判据三条硬碰硬的：
 *   1. 来源必须是 http(s) 链接；
 *   2. 主机名不能是占位 / 保留域名（example.com 这一类）；
 *   3. notes 里自己承认没联网的整批不算（在 selfReportedOffline 里）。
 *
 * @returns {string} '' 表示合格，否则是拒的理由
 */
export function evidenceOfCollected(raw) {
  if (raw === null || typeof raw !== 'object') return '不是对象'
  const source = typeof raw.source === 'string' ? raw.source.trim() : ''
  if (!/^https?:\/\/\S+/iu.test(source)) return '没写来源链接'
  let host = ''
  try {
    host = new URL(source).hostname
  } catch {
    return '来源链接解析不出来'
  }
  if (isPlaceholderHost(host)) {
    return `来源是占位/保留域名（${host}），不算可核的出处`
  }
  return ''
}

/** 采回来整批的可信度：notes 自己说没联网，就整批不算。 */
export function selfReportedOffline(parsed) {
  const notes = typeof parsed?.notes === 'string' ? parsed.notes : ''
  return /无联网|没有联网|凭经验|未联网|不能联网|无法联网|无法访问网络/iu.test(notes)
}

/**
 * 挑这次要用的结构。
 *
 * 不按分数硬排第一——那样做十份东西十份一个样，只是换了一种模板味。
 * 做法是：按分数分层，高分的进池子，池子里随机抽；分数相同的时候机会一样。
 *
 * 但只靠这个还不够：内置那 40 条里只要有一条拿过 PASS，它就永远排在
 * 没被用过的网采骨架前面——新骨架一次都抽不到，也就永远没有战绩，
 * 于是永远排在后面。这是逆向淘汰：越安全越被用，越被用越显得安全。
 * 所以条目多的时候要强留探索名额。
 *
 * @param carriers 这次命中的载体，只从这些载体里挑
 * @param count 最多给几条
 * @param random 注入随机源，测试用
 * @param now 当前时刻，用于判断「刚用过」的冷却
 */
export function pickPatterns(library, carriers, count = 4, random = Math.random, now = Date.now()) {
  const wanted = new Set(Array.isArray(carriers) ? carriers : [])
  const pool = (Array.isArray(library?.patterns) ? library.patterns : []).filter(pattern => wanted.has(pattern.carrier))

  if (pool.length === 0) return []

  const size = Number.isInteger(count) && count > 0 ? count : 0
  if (size === 0) return []
  // 只要一条的时候保持老行为：那一条就是当下最该用的那条。加探索在这里没有意义，
  // 只会让「用最好的一条」变成「用一个没用过的」。
  if (size === 1) return pickByRank(pool, 1, random, now)

  // 探索名额：条目越多越该留，但最多两条——再多就不是「借骨架」，是随机乱抽。
  const quota = Math.min(2, Math.ceil(size / 2))
  const reserved = shuffle(
    pool.filter(pattern => isExplorer(pattern, now)),
    random,
  ).slice(0, quota)
  const taken = new Set(reserved.map(pattern => pattern.id))
  const rest = pickByRank(
    pool.filter(pattern => !taken.has(pattern.id)),
    size - reserved.length,
    random,
    now,
  )
  /**
   * 名额是「保证被选中」，不是「保证排第一」。
   *
   * 旧写法是 `[...reserved, ...rest]`——探索名额恒在最前，于是每份东西的第一个
   * 骨架永远是最新采回来的那一条，直到它被用过为止；这跟「按分数分层、层内
   * 随机」的原意正好相反，还给投毒留了口子：往库文件里写一条非内置条目，它
   * 就能连续霸占第一位（RT-044③ 实测 8/8）。
   *
   * 现在先**整体洗一遍**再按 rank 稳定排序：
   *   · 成员不变——探索名额仍然在里面，逆向淘汰挡住了；
   *   · 同 rank 内部的次序来自这次洗牌，位置不再由「谁在数组前面」决定；
   *   · 高 rank 仍然压在上面（真赢过的骨架该排第一），这一点没动。
   *
   * 两件事因此同时成立：该用的条目照旧优先；一条靠改库文件冒充出来的条目，
   * 拿不到任何位置优势——它最多和同层其它条目平起平坐。
   */
  return sortByRankStable(shuffle([...reserved, ...rest], random), now).slice(0, size)
}

/**
 * 按 rank 降序稳定排序。
 *
 * 稳定性在这里是功能不是巧合：调用方传进来的顺序已经随机洗过，同 rank 的
 * 条目必须保持那个次序，否则「层内随机」退化成「按插入顺序」。
 */
function sortByRankStable(list, now) {
  return list
    .map((pattern, index) => ({ pattern, index, rank: rankOf(pattern, now) }))
    .sort((a, b) => (b.rank - a.rank === 0 ? a.index - b.index : b.rank - a.rank))
    .map(item => item.pattern)
}

/** 刚用过多久算「还没冷却」。两小时：同一个下午连着做几份东西不该总抽到同几条。 */
export const COOLDOWN_MS = 2 * 60 * 60 * 1000

/**
 * 是不是「还没被证明过的新骨架」。
 *
 * 内置条目不算：它们是地基，随机性已经有了；要救的是网上采回来、
 * 因为没战绩而被永远排到后面的那些。内置条目也没战绩，但它不会被淘汰，
 * 因为它是唯一一批「至少能施工」的兜底。
 *
 * 「被用过」也用可信口径：伪造 `used: 999` + 假的 lastUsedAt 不能把一条
 * 条目从探索池里踢出去——反过来，伪造也不能让它长期占着探索名额（后者
 * 由冷却那句挡：cooling 认时间戳，假时间戳要么过去太久、要么不成立）。
 */
function isExplorer(pattern, now = Date.now()) {
  if (pattern.builtin === true) return false
  if (effectiveUsed(pattern) === 0) return true
  return cooling(pattern, now) === false
}

/** 刚用过：还在冷却窗口里。时间戳坏了就当没冷却，不能因此把条目埋掉。 */
function cooling(pattern, now) {
  const last = Date.parse(String(pattern.lastUsedAt ?? ''))
  if (!Number.isFinite(last)) return false
  return now - last < COOLDOWN_MS
}

/**
 * 战绩字段的可信上限。
 *
 * 为什么要有（RT-044③）：库文件在 `DSH_HOME` 下，任何进程都能写。把某一条的
 * `score/used/wins` 改成 999，它就会永远排在第一位——投毒一次，此后每份东西
 * 都是同一个版式，而「每次都换骨架」正是这个库存在的理由。
 *
 * 封顶的依据是真实使用量：`used` 涨得再快也不会超过轮次，`wins ≤ used`，
 * `score` 本来就被 feedbackPatterns 夹在 ±5 到 10。超过这个范围的值只可能
 * 来自手改，按上限算——不按 0 算：那条可能真的被用过很多次，只是被人顺手
 * 加了两个 9。
 */
const USED_CAP = 200
const SCORE_CAP = 10
const SCORE_FLOOR = -5

/** 把一个数值字段夹到可信区间；不是数字就给 fallback。 */
function clampNumber(value, low, high, fallback = 0) {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : fallback
  return Math.max(low, Math.min(high, n))
}

/**
 * 一条条目的战绩能不能拿来排序。
 *
 * 为什么需要（RT-044③）：库文件在 `DSH_HOME/project-flow/aesthetic-library.json`，
 * 不在工作区里，任何进程都能写。把某一条改成 `wins: 999, used: 999, score: 10`，
 * 它就会永远排在第一位——投毒一次，此后每份东西都是同一个版式，而「每次都换
 * 骨架」正是这个库存在的理由。
 *
 * 判据要能自己站住，不能为某一种篡改形状定制：
 *
 *   · **上限**：`used` / `wins` 超过 USED_CAP 的只可能是手改（一个条目被选中
 *     几百次已经很多了）。超了按上限算，不按 0 算——那条可能真被用过很多次，
 *     只是被人顺手加了两个 9。
 *   · **`wins ≤ used`**：赢的次数不可能超过用的次数，反了就是编的。
 *   · **用过的必须有可信的 lastUsedAt**：`feedbackPatterns` 每次记账都写这个
 *     字段。一条声称用了 999 次、却把最后使用时间写成 1970 年的条目，
 *     战绩无从核实——按「没用过」处理，它也就拿不到最高那一档。
 *
 * 最后那条不是形状匹配：它问的是「这个战绩能不能对上一个真实的时刻」。
 * 对不上就是没有战绩，跟「被人改成 999」是同一件事。
 */
const PLAUSIBLE_EPOCH_MS = Date.UTC(2000, 0, 1)

function lastUsePlausible(pattern) {
  const raw = pattern?.lastUsedAt
  if (typeof raw !== 'string' || raw.trim() === '') return false
  const at = Date.parse(raw)
  if (!Number.isFinite(at)) return false
  // 1970 一类的时间戳：要么是占位默认值，要么是手写进来的
  if (at < PLAUSIBLE_EPOCH_MS) return false
  // 比现在还晚：同样不是真记出来的账
  if (at > Date.now() + 24 * 60 * 60 * 1000) return false
  return true
}

/** 可信的 used。不可信时返回 0（拿不到任何战绩加成）。 */
function effectiveUsed(pattern) {
  const used = clampNumber(pattern?.used, 0, USED_CAP)
  if (used === 0) return 0
  return lastUsePlausible(pattern) ? used : 0
}

/** 可信的 wins。`wins ≤ used` 之外的一律截掉。 */
function effectiveWins(pattern) {
  const used = effectiveUsed(pattern)
  if (used === 0) return 0
  return Math.min(clampNumber(pattern?.wins, 0, USED_CAP), used)
}

/**
 * 分数分层：用过的且赢过的 > 没用过的 > 用过没赢的 > 被否过的。
 *
 * 三个数都过一遍「可信」那道闸（见 effectiveUsed / effectiveWins）：
 * 库文件里写什么由不得它自己说。
 *
 * ★ 投毒改 score 这一路（RT-044③）：`score` 只用来判「是不是被否过」（负数
 * 落底、永不再用），**不参与层内排序**。原因很直接——score 是库文件里一个
 * 普通的数字，写 10 就是 10，没有任何东西能验证它。把它当一个正权重去排序，
 * 等于把「谁排第一」的决定权交给一份任何人都能改的 JSON。
 *
 * 真正决定先后的是「用过几次」「赢过几次」，而这两个数有 lastUsedAt 作旁证
 * （见 lastUsePlausible）：改大它们必须同时编一个像样的时间戳，而且 wins
 * 还被 used 卡着。门槛高了，而且是可解释的。
 */
function rankOf(pattern, now) {
  const used = effectiveUsed(pattern)
  const wins = effectiveWins(pattern)
  const score = clampNumber(pattern.score, SCORE_FLOOR, SCORE_CAP)
  if (score < 0) return 0
  const base = used === 0 ? 2 : wins > 0 ? 3 : 1
  // 冷却：连着两次都抽到同一条，第二次把它压一档，给别的条目让位。
  // 不解成「永不再用」——真好的骨架过两小时还会回来。
  return cooling(pattern, now) ? Math.max(0, base - 1) : base
}

/** 按层取，层内随机。 */
function pickByRank(pool, count, random, now) {
  if (count <= 0) return []
  const buckets = new Map()
  for (const pattern of pool) {
    const key = rankOf(pattern, now)
    if (!buckets.has(key)) buckets.set(key, [])
    buckets.get(key).push(pattern)
  }

  const picked = []
  for (const key of [3, 2, 1, 0]) {
    const bucket = buckets.get(key)
    if (bucket === undefined || bucket.length === 0) continue
    for (const pattern of shuffle(bucket, random)) {
      picked.push(pattern)
      if (picked.length >= count) return picked.slice(0, count)
    }
  }
  return picked.slice(0, count)
}

/** Fisher-Yates，不改原数组。 */
function shuffle(list, random) {
  const out = [...list]
  for (let index = out.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1))
    const hold = out[index]
    out[index] = out[swap]
    out[swap] = hold
  }
  return out
}

/**
 * 反馈：这一轮用到的结构，质检过了加分，没过分减分。
 *
 * `used` 记被用过几次，`wins` 记其中几次过关。分数夹在 -5 到 +10：
 * 加到 10 就不再涨（一条结构不该永远压制别的），减到 -5 后基本不会被选中。
 *
 * @param verdict 'PASS' / 'FAIL'
 */
export function feedbackPatterns(library, ids, verdict, now = new Date().toISOString()) {
  const wanted = new Set(Array.isArray(ids) ? ids : [])
  const good = verdict === 'PASS'
  let touched = 0
  const patterns = (Array.isArray(library?.patterns) ? library.patterns : []).map(pattern => {
    if (!wanted.has(pattern.id)) return pattern
    touched += 1
    const used = (typeof pattern.used === 'number' ? pattern.used : 0) + 1
    const wins = (typeof pattern.wins === 'number' ? pattern.wins : 0) + (good ? 1 : 0)
    const raw = (typeof pattern.score === 'number' ? pattern.score : 0) + (good ? 1 : -1)
    return {
      ...pattern,
      used,
      wins,
      score: Math.max(-5, Math.min(10, raw)),
      lastVerdict: good ? 'PASS' : 'FAIL',
      lastUsedAt: now,
    }
  })
  return { library: { ...library, patterns, updatedAt: now }, touched }
}

/** 库的现状，给命令和状态看。 */
export function librarySummary(library) {
  const patterns = Array.isArray(library?.patterns) ? library.patterns : []
  const byCarrier = new Map()
  for (const pattern of patterns) {
    byCarrier.set(pattern.carrier, (byCarrier.get(pattern.carrier) ?? 0) + 1)
  }
  return {
    total: patterns.length,
    byCarrier: Object.fromEntries(byCarrier),
    builtin: patterns.filter(pattern => pattern.builtin === true).length,
    learned: patterns.filter(pattern => pattern.builtin !== true).length,
    tried: patterns.filter(pattern => (pattern.used ?? 0) > 0).length,
    proven: patterns.filter(pattern => (pattern.wins ?? 0) > 0).length,
  }
}

/**
 * 把挑出来的结构写成能给模型看的一段话。
 *
 * 只说骨架。不说「配色参考这张图」——那是抄皮，抄完四不像，还会撞车。
 *
 * 但光有骨架不够。一句「左文右图」交到模型手里，填细节时它只能退回最安全的
 * 平均分布——骨架是对的，做出来还是模板。所以网采条目带回来的视觉张力锚点
 * （主标题占多少、留白聚在哪、打破规矩的那一笔是什么）要一起渲染进去，
 * 那才是「照着搭」和「照着猜」的区别。
 */
export function describePatterns(patterns) {
  const list = Array.isArray(patterns) ? patterns : []
  if (list.length === 0) return ''
  const lines = [
    '',
    '## 从网上案例里提炼的版式骨架（只借结构，不借皮）',
    '',
    '这些是从真实优秀案例里抽出来的骨架。**只照结构做，不要照搬配色、文案、图片。**',
    '抄皮会撞车，抄骨才长本事。',
    '',
  ]
  for (const pattern of list) {
    const marks = []
    if ((pattern.wins ?? 0) > 0) marks.push(`用过 ${pattern.used ?? 0} 次，过关 ${pattern.wins ?? 0} 次`)
    else if ((pattern.used ?? 0) > 0) marks.push(`用过 ${pattern.used ?? 0} 次`)
    lines.push(`- **${pattern.name}**：${pattern.structure}`)
    if (typeof pattern.why === 'string' && pattern.why !== '') lines.push(`  - 适合：${pattern.why}`)
    // 新键在前、老键在后：老条目里的「破格」照旧显示，但它不再是这次要照做的判据。
    for (const key of [...CUE_KEYS, ...LEGACY_CUE_KEYS]) {
      const cue = pattern.visualCues?.[key]
      if (typeof cue !== 'string' || cue.trim() === '') continue
      lines.push(`  - ${CUE_LABELS[key] ?? key}：${cue}`)
    }
    if (marks.length > 0) lines.push(`  - 战绩：${marks.join('，')}`)
  }
  lines.push(
    '',
    '选一到两条作为这次的主骨架。骨架定了再谈细节，别一开始就抠颜色。',
    '带「视觉中心」「压重方式」「色彩情绪」的条目，那几个说的是这个版式为什么站得住——照它的做法来，但色彩该是这个项目的色彩，不要照搬。',
  )
  return lines.join('\n')
}

/**
 * 为采集到的审美骨架生成可核验的证据链摘要（来源 URL、采集时间与内容哈希）。
 */
export function buildPatternEvidenceChain(carrier, sourceUrl, structure, capturedAt = new Date().toISOString()) {
  const sourceSha256 = createHash('sha256')
    .update(`${String(carrier ?? '')}\0${String(sourceUrl ?? '').trim()}\0${String(structure ?? '').trim()}`, 'utf8')
    .digest('hex')
  return {
    sourceUrl: String(sourceUrl ?? '').trim(),
    capturedAt,
    sourceSha256,
  }
}
