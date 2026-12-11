/**
 * 内置版式骨架：40 条，随插件发布。
 *
 * 为什么要内置一批：
 *
 * 联网采集只能补「这个行业的新鲜做法」，补不了地基。一个刚装好的插件如果库是空的，
 * 第一次做东西就没有任何骨架可依，等于全靠模型自由发挥——那又回到「每个选择都挑最安全的」。
 * 所以地基得随插件一起来，联网采集负责往上加。
 *
 * 三条写这些条目的规矩：
 *
 * 1. **只写骨**。网格怎么分、层级怎么压、留白在哪、重心在哪。不写配色、字体、文案。
 * 2. **每条必须能施工**。反例「现代简约大气」是废话；正例「标题压在整幅图上，右下角一行小字注解」。
 * 3. **彼此不能同构**。40 条里有 3 条其实是同一个版式，那就等于只有 38 条。
 *
 * 这些是**默认分 0 分**的候选，不是推荐。用得好会加分，用不好会被减分——
 * 内置不代表正确，只代表它是个起点。
 */

/** @typedef {{ carrier: string, name: string, structure: string, why: string, tags: string[] }} Seed */

import { createHash } from 'node:crypto'

export const SEED_PATTERNS = [
  // ── PPT / 演示文稿（12）────────────────────────────
  {
    carrier: 'ppt',
    name: '大标题压图',
    structure: '标题压在整幅铺满的图上，右下角一行小字注解，其余区域全部留白',
    why: '开篇定调，气势靠留白',
    tags: ['开场', '留白'],
  },
  {
    carrier: 'ppt',
    name: '三栏对比',
    structure: '标题占左侧三分之一，右侧等分三栏放并列数据或三组对照内容',
    why: '并列对比，弱化装饰',
    tags: ['对比', '栅格'],
  },
  {
    carrier: 'ppt',
    name: '左文右图',
    structure: '版面沿中线对半，左半纯文字左对齐，右半一张通高图不裁切',
    why: '文图并重，最稳的分法',
    tags: ['分栏', '图文'],
  },
  {
    carrier: 'ppt',
    name: '大字报数字',
    structure: '单个数字占到版面宽度一半以上，只配一行不超过十五字的解释',
    why: '一个数字说一件事',
    tags: ['数据', '强调'],
  },
  {
    carrier: 'ppt',
    name: '横轴时间线',
    structure: '一条横线贯穿整页，节点在其上下交错排布，节点只用短标签不用长句',
    why: '进程与阶段',
    tags: ['时间线', '进程'],
  },
  {
    carrier: 'ppt',
    name: '全屏引语',
    structure: '一句话居中，字号占版面宽度三分之二，出处单独靠右下角',
    why: '强调一个判断',
    tags: ['引语', '大字'],
  },
  {
    carrier: 'ppt',
    name: '左目录右留白',
    structure: '左侧竖排编号加章名列表，右侧三分之二整片留白只放一条细线分隔',
    why: '章节页，节奏换气',
    tags: ['目录', '章节'],
  },
  {
    carrier: 'ppt',
    name: '图表主导',
    structure: '一张图占满内容区全宽，标题压在图左上角，图注贴右下角',
    why: '证据页，图表说话',
    tags: ['图表', '证据'],
  },
  {
    carrier: 'ppt',
    name: '对开双页',
    structure: '左半只放一句结论大字，右半放支撑它的三条证据，中间一条竖线',
    why: '结论配证据',
    tags: ['对开', '论证'],
  },
  {
    carrier: 'ppt',
    name: '九宫格',
    structure: '内容区等分三乘三九个格子，每格一句话或一个图形，格间不留间距只留细线',
    why: '并列多条目',
    tags: ['网格', '并列'],
  },
  {
    carrier: 'ppt',
    name: '上下分割',
    structure: '上三分之一是标题带，下三分之二放内容，分界处用一条粗横线压住',
    why: '信息量大时的骨架',
    tags: ['分区', '横线'],
  },
  {
    carrier: 'ppt',
    name: '出血角标',
    structure: '主图出血到页边不留边距，标题斜向压在图上的一角，正文退到另一角',
    why: '刻意破格，一页只破一次',
    tags: ['破格', '出血'],
  },

  // ── 网页 / 落地页（12）─────────────────────────────
  {
    carrier: 'page',
    name: '首屏单主体',
    structure: '首屏只有一句主标题与一个产品界面截图，其余模块全部压到折叠线以下',
    why: '一屏一件事',
    tags: ['首屏', '单主体'],
  },
  {
    carrier: 'page',
    name: '左右分栏',
    structure: '首屏左右分栏，左侧五成半文案、右侧四成半表单，两侧顶端对齐',
    why: '转化页，文案与动作同屏',
    tags: ['分栏', '转化'],
  },
  {
    carrier: 'page',
    name: '通栏大图',
    structure: '顶部一张通栏图占满宽，标题压在图上，图下开始两列正文',
    why: '品牌感，情绪先行',
    tags: ['通栏', '大图'],
  },
  {
    carrier: 'page',
    name: '交替图文',
    structure: '每屏一组图文左右交替，图宽固定，文字块高度不强制对齐',
    why: '功能罗列不枯燥',
    tags: ['交替', '节奏'],
  },
  {
    carrier: 'page',
    name: '数据横贯',
    structure: '三到四个大数字横排一行占满宽，每个数字下面一行说明，整块上下留双倍空白',
    why: '信任建立',
    tags: ['数据', '一排'],
  },
  {
    carrier: 'page',
    name: '索引式首屏',
    structure: '首屏做成条目索引，每条一行大字号链接，右侧标页码或分类',
    why: '内容站，导览优先',
    tags: ['索引', '导航'],
  },
  {
    carrier: 'page',
    name: '粘性侧栏',
    structure: '左侧窄栏固定目录随滚动常驻，右侧长文单列滚动，两者顶端对齐',
    why: '长文档，随时定位',
    tags: ['侧栏', '长文'],
  },
  {
    carrier: 'page',
    name: '三列定价',
    structure: '三列等宽对比表，中间列底色加深一档并略微上提，其余两列平铺',
    why: '选择页，突出主推',
    tags: ['定价', '对比'],
  },
  {
    carrier: 'page',
    name: '不等高瀑布',
    structure: '三列不等高网格，每张卡片保持原图比例不裁切，列间留固定间距',
    why: '案例墙',
    tags: ['网格', '案例'],
  },
  {
    carrier: 'page',
    name: '极简单列',
    structure: '全文单列，行宽控制在六十五字符内，段落之间只用空白分隔不用分割线',
    why: '阅读优先，最强留白',
    tags: ['单列', '留白'],
  },
  {
    carrier: 'page',
    name: '分屏封面',
    structure: '首屏上下两块大色块对分，标题压在分界线上，跨两块排布',
    why: '强对比开场',
    tags: ['分屏', '色块'],
  },
  {
    carrier: 'page',
    name: '竖向时间线',
    structure: '一条竖线贯穿左侧三分之一处，节点右侧展开说明，节点之间间距不等以制造节奏',
    why: '历程与版本',
    tags: ['时间线', '纵向'],
  },

  // ── 图文卡片 / 封面（8）───────────────────────────
  {
    carrier: 'card',
    name: '图上字下',
    structure: '上半部一张满宽图，下半部两行字，行距收紧到一点二倍',
    why: '最通用，靠图带点击',
    tags: ['图文', '通用'],
  },
  {
    carrier: 'card',
    name: '单句大字',
    structure: '整张只有一句话，字号大到占宽度八成，四周留白均等',
    why: '观点卡，一句话说透',
    tags: ['大字', '观点'],
  },
  {
    carrier: 'card',
    name: '色块对分',
    structure: '上三分之二是纯色块，下三分之一是文字区，两者不重叠',
    why: '系列统一，靠色块区分',
    tags: ['色块', '分区'],
  },
  {
    carrier: 'card',
    name: '编号序列',
    structure: '左上角一个大号序号，右下角两行小字，中间大片留白不放内容',
    why: '系列更新，靠序号串联',
    tags: ['序号', '系列'],
  },
  {
    carrier: 'card',
    name: '双图对比',
    structure: '左右两张等宽图，中间一条竖线分隔，标题压在竖线顶端',
    why: '前后或好坏对比',
    tags: ['对比', '双图'],
  },
  {
    carrier: 'card',
    name: '内缩边框',
    structure: '内容缩到画面中间七成，四周留白当边框，标题压在留白与内容的交界处',
    why: '克制，适合文字为主',
    tags: ['留白', '边框'],
  },
  {
    carrier: 'card',
    name: '竖排标题',
    structure: '标题竖排在左侧一列，正文横排靠右，两者基线对齐',
    why: '中文竖排，识别度高',
    tags: ['竖排', '中文'],
  },
  {
    carrier: 'card',
    name: '底图压字',
    structure: '整张铺一张图并整体压暗，文字全部压在画面最暗的那一块',
    why: '情绪卡，图为主',
    tags: ['压图', '情绪'],
  },

  // ── 文档 / 报告 / 简历（8）────────────────────────
  {
    carrier: 'doc',
    name: '单栏长文',
    structure: '正文单栏，每行控制在三十二个汉字左右，标题一律左对齐不居中',
    why: '阅读体验最稳',
    tags: ['单栏', '正文'],
  },
  {
    carrier: 'doc',
    name: '双栏报告',
    structure: '左侧窄栏放注释与出处，右侧宽栏放正文，两栏基线对齐',
    why: '严肃报告，注释不打断',
    tags: ['双栏', '注释'],
  },
  {
    carrier: 'doc',
    name: '表格主导',
    structure: '整页以一张表为主体，去掉全部竖线，横线只留表头与表尾',
    why: '数据密集，一眼可比',
    tags: ['表格', '数据'],
  },
  {
    carrier: 'doc',
    name: '提要框',
    structure: '每个章节开头一个浅底提要框，框内三行以内，正文从框下开始',
    why: '长文档，先给结论',
    tags: ['提要', '章节'],
  },
  {
    carrier: 'doc',
    name: '编号层级',
    structure: '层级只靠编号与字号表达，不用框线不用底色，一级两级字号差一倍',
    why: '最干净的分层法',
    tags: ['层级', '编号'],
  },
  {
    carrier: 'doc',
    name: '右侧边注',
    structure: '正文占左侧四分之三，右侧四分之一窄栏放边注，边注比正文小两号',
    why: '学术感，旁证清晰',
    tags: ['边注', '窄栏'],
  },
  {
    carrier: 'doc',
    name: '章节隔页',
    structure: '每章之前一页只放章节号与章名，编号大到占版面三分之一，其余全空',
    why: '长文档换气',
    tags: ['隔页', '章节'],
  },
  {
    carrier: 'doc',
    name: '左边线简历',
    structure: '左侧一列时间与机构名左对齐，右侧放经历描述，两列之间留一道竖线',
    why: '简历与履历',
    tags: ['简历', '时间线'],
  },
]

/**
 * 内置条目 id 的权威集合。
 *
 * 为什么要把这件事从「条目自己说自己是不是内置」改成「代码算出来的 id 集合」：
 *
 * 库文件在 `DSH_HOME/project-flow/aesthetic-library.json`，不在工作区里，
 * 任何进程都能写。往里塞一条 `{"id":"forged","builtin":true,...}`，旧实现
 * 就把它当插件自带骨架收下——写什么就变成模型看到什么（RT-044③）。
 *
 * 归属只能由代码决定：id 在内置集合里的才是内置，别的一律 false。
 * 这条判据不读文件里的任何自称字段，所以伪造不出来。
 */
export const SEED_IDS = new Set(SEED_PATTERNS.map(seed => localFingerprint(seed.carrier, seed.structure)))

/** 这个 id 是不是插件自带的那 40 条之一。 */
export function isSeedId(id) {
  return typeof id === 'string' && SEED_IDS.has(id)
}

/**
 * 内置条目全部倒进库，缺的补上，已有的保留它的分数。
 *
 * 为什么分数要保留：内置只是「起点」，不代表它好用。一条内置骨架如果连续几次
 * 被质检判 FAIL，它就该沉到后面去——这个判断只能来自实际战绩，不能来自「我写了它」。
 *
 * 文字部分永远以插件里的这份为准：改了措辞要能推下去，不然老用户永远看不到改进。
 *
 * ★ 库里的条目一律**解除**内置身份（RT-044③）：
 *
 * 旧实现的「不是内置就原样留后面」把库里的 `builtin` 字段原样带了出来——写
 * 一条 `builtin: true` 就能冒充插件自带骨架。现在库里的条目进来之前先把
 * `builtin` 压成 false，只有下面 SEED_PATTERNS 那一轮才置 true。归属由代码
 * 决定，不由文件自称。
 *
 * @param patterns 用户库里的条目
 * @returns 合并后的条目，内置在前
 */
export function withSeeds(patterns) {
  const byId = new Map()
  for (const pattern of Array.isArray(patterns) ? patterns : []) {
    if (pattern !== null && typeof pattern === 'object' && typeof pattern.id === 'string') {
      // 进来之前先认领身份：不在内置 id 集合里的，builtin 一律压成 false。
      byId.set(pattern.id, { ...pattern, builtin: isSeedId(pattern.id) })
    }
  }

  const merged = []
  const usedIds = new Set()

  for (const seed of SEED_PATTERNS) {
    const id = localFingerprint(seed.carrier, seed.structure)
    usedIds.add(id)
    const existing = byId.get(id)
    merged.push({
      ...seed,
      id,
      builtin: true,
      // 战绩跟着走，文字以插件里的为准
      score: typeof existing?.score === 'number' ? existing.score : 0,
      used: typeof existing?.used === 'number' ? existing.used : 0,
      wins: typeof existing?.wins === 'number' ? existing.wins : 0,
      ...(existing?.lastVerdict === undefined ? {} : { lastVerdict: existing.lastVerdict }),
      ...(existing?.lastUsedAt === undefined ? {} : { lastUsedAt: existing.lastUsedAt }),
    })
  }

  // 网上采集来的，或者被改过措辞的老条目，原样留在后面——但 builtin 已是 false
  for (const [id, pattern] of byId) {
    if (usedIds.has(id)) continue
    merged.push({ ...pattern, builtin: false })
  }
  return merged
}

/**
 * 和 aesthetic-library.mjs 里的 fingerprint 必须是同一套算法，逐字相同。
 *
 * 不同的话，内置条目算出来的 id 和库里学到的对不上，同一条骨架会被当成两条，
 * 战绩也就接不上。所以这里复制一份，而不是各写各的——
 * 测试里有一条专门比两边的结果。
 */
function localFingerprint(carrier, structure) {
  const normalized = `${carrier}:${structure}`.toLowerCase().replace(/[\s，。、；：""''（）()【】[\]—\-·.]+/gu, '')
  return createHash('sha1').update(normalized).digest('hex').slice(0, 12)
}
