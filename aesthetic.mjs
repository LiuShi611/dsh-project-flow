/**
 * 审美约束：把「去 AI 味」变成能写进 prompt、能被打分的条目。
 *
 * 为什么单独一个模块，而不是塞进四个 prompt 里各写一遍：
 *
 * 1. 只有**产出视觉载体**的任务才需要它。给「写个爬虫」的任务注入「留白不低于 30%」
 *    是纯噪音，还烧上下文。所以先判断载体，命中才注入。
 * 2. 质检要能照着打分。同一套条目写在一个地方，实施和质检看到的是同一份，
 *    不会出现「要求 A、检查 B」。
 * 3. 这些条目是可断言的：颜色种类数、字号阶数、留白比例、行高区间、中英混排留缝。
 *    不是「要有高级感」这种没法核的话。
 *
 * 它提高的是下限：挡住 AI 出图的固定套路（蓝紫渐变、居中堆叠、卡片装一切、
 * 中文加字距、思源黑体 Bold 居中 40px）。上限——真正好看的判断——这份文件给不了。
 */

/** 载体：关键词命中就算这类活。顺序即注入顺序。 */
/**
 * 汉字写作的 31 类模式，来自 humanizer-zh skill（基于 blader/humanizer v3.0.0，MIT）。
 *
 * 为什么不自己写规则：这套东西已经被几万人用过，而且它的每一条都是「模式」
 * 不是「词表」——清单本身反复强调「单个词不是修改理由，要回到上下文判断」。
 * 自己憋三条判断，不如老实引用这一套。
 *
 * 只用标题，不用那 20 KB 的示例：示例是给人学写作用的，塞进 prompt 只会挤掉
 * 真正要看的稿子。标题已经够指认。
 */
export const WRITING_PATTERNS = [
  '不是 X，而是 Y',
  '单句收尾与戏剧性碎片',
  '格言与伪深度',
  '起跑式铺垫',
  '与假想敌辩论',
  '强凑三段式',
  '句式开头复读',
  '破折号当万能连接',
  '限定词堆叠',
  '生造复合词与连接号',
  '被动与缺主语',
  'AI 高频词',
  '意义拔高',
  '模糊关联',
  '句尾补充式拔高',
  '宣传语',
  '借权威',
  '回避「是／有」',
  '粗体当装饰',
  '装饰性标题',
  '引号与中文标点',
  '客服腔',
  '知识边界免责与猜测填充',
  '首句复读标题',
  '谈论上一稿',
  '层叠的「的」',
  '「进行＋动词」',
  '被字句堆叠',
  '四字词排比',
  '「随着……的发展」式开头',
  '套话收尾',
]

/** 这 31 条管的是句子，管不了整篇有没有重心。结构层单独两条，是编辑的判断不是规则库的。 */
const WRITING_STRUCTURE = [
  '有没有一句是这篇存在的理由（删了它，这篇就没必要写）？找不到，说明只记录了过程，没有观点。',
  '有没有一段删掉之后主线完全不受影响？有就指出是哪一段——那种段落通常是为了「显得完整」加的。',
]

export const CARRIERS = [
  {
    id: 'ppt',
    label: '演示文稿 / PPT',
    keywords: /(ppt|pptx|演示|幻灯片|路演|deck|slide|keynote)/iu,
    rules: [
      '一页一个论点。标题就是那个论点，不是「项目背景」这种分类名。',
      '一页最多一个视觉主体：一张大图、一个大数、或一段大字。三个都要 = 什么都不突出。',
      '页与页之间要有节奏差。连续三页都是「标题 + 三个要点」就是模板。',
      '大标题要敢大到不合常理：占版面宽度 1/3 是常态。不敢放大说明这页没主张。',
      '每页留白不低于 30%。放不下就删内容，不要缩字号硬塞。',
      '讲稿信息放备注，不要塞进版面。',
    ],
    checks: [
      '是否存在连续三页以上同构版式（标题+要点）',
      '正文最小字号是否可读（投影环境不小于 14pt）',
      '每页是否只有一个视觉主体',
    ],
  },
  {
    id: 'page',
    label: '网页 / 落地页',
    keywords: /(网页|页面|落地页|官网|landing|html|css|响应式|前端页面)/iu,
    rules: [
      '一屏说一件事。首屏只放主视觉，不让第二个模块露头。',
      '左边缘和右边缘必须对齐成两条看不见的线。',
      '真实照片优先于插画，真实产品界面优先于示意图。',
      '卡片是最懒的容器。能用排版分组的不要用卡片装。',
      '交互反馈要存在：按钮按下有位移、卡片悬停轻微抬升、链接下划线有画出的过程。',
    ],
    checks: [
      '左右边缘是否对齐（同一容器内元素是否共线）',
      '是否大量使用卡片堆砌可以靠排版分组的区块',
      '是否有至少一处交互反馈（hover / active / focus）',
    ],
  },
  {
    id: 'card',
    label: '图文卡片 / 封面 / 展板',
    // 展板、易拉宝、画册、折页这些和卡片是一回事：单幅画面、信息密度高、要在
    // 一两米外或缩略图里读清。原来这条正则里只有小红书和公众号那类词，
    // 说「做一块科技展板」时一个载体都命中不了，等于整轮没有任何构图约束。
    keywords: /(小红书|公众号|封面|图文卡片|3:4|21:9|1:1|海报|poster|展板|易拉宝|画册|长图|折页|banner|kv)/iu,
    rules: [
      '第一张决定点击率：一张图 + 一句不超过 12 字的话，不要放目录。',
      '字号必须能在手机缩略图里读清，正文不小于版面的 3%。',
      '一套图共享一个网格，但每张的改变点只能有一个（图、字、色块，三选一）。',
      '不要把网页排版等比缩小塞进 3:4。',
    ],
    checks: ['首图是否只有一句话且不超过 12 字', '缩略图尺寸下正文是否仍可读', '一套图之间改变点是否超过一个'],
  },
  {
    id: 'doc',
    label: '文档 / 报告 / 简历',
    keywords: /(文档|报告|简历|白皮书|手册|说明书|docx|pdf|word)/iu,
    rules: [
      '层级靠字号和留白，不靠加粗加色加框三件套。',
      '正文一行 28–38 个汉字（西文 65–75 字符）。超了眼睛会跳行。',
      '一份文档只用两种强调：一种给结论，一种给警示。其余全是普通文字。',
      '表格去掉竖线，横线只留表头和表尾。',
    ],
    checks: ['是否用「加粗+变色+加框」三件套表达层级', '正文单行字数是否落在 28–38 汉字区间', '表格是否带竖线'],
  },

  {
    id: 'writing',
    label: '文章 / 长文 / 发布稿',
    // 跟上面四个不是一个东西：那几个是「看起来怎么样」，这个是「读进去有没有东西」。
    // 所以它没有预览图，判断落在文本本身。
    keywords:
      /(文章|长文|博文|博客|推文|公众号|知乎|专栏|复盘|发帖|帖子|文案|稿件|投稿|演讲|讲稿|新闻稿|发布说明|article|blog post|essay|newsletter)/iu,
    rules: [
      '第一句就要有信息。不写「随着……的发展」「在当今……」这类垫场，也不写「我盯着屏幕看了很久」这种替读者演反应。读者读完第一句该知道这篇在讲什么具体的矛盾。',
      '一篇只有一个重心，其余段落都是给它垫的。垫不动的那段删掉，不要留在那儿凑字数。',
      '不替读者下结论。「值得注意的是」「这很重要」「不难看出」——出现一次删一次。让事实自己站住。',
      '具体压过概括。能写「1682 秒」就不写「很长时间」，能写「三个字」就不写「一句话」。',
      '结论不放在最后一段。要说的在前文已经说完了，最后一段不该再抛新转折，也不该补一句总结陈词。',
      '写完对照下面 31 类模式读一遍（见质检那一节的清单）。它们是线索不是禁令：命中一个特征不算问题，回到上下文看这句是不是真的空泛或重复。',
    ],
    checks: [`对照这 31 类模式读一遍稿子：${WRITING_PATTERNS.join('、')}。`, ...WRITING_STRUCTURE],
  },
]

/** 需要看渲染结果的载体。写文章不在里面——它没有预览图，核的是文本。 */
export const VISUAL_CARRIERS = ['ppt', 'page', 'card', 'doc']

/**
 * 通用硬规矩。任何载体都适用，尤其是中文排版——这是中文 AI 生成页面最容易露馅的地方。
 * 外文 skill 里通常没有这一块。
 */
export const UNIVERSAL_RULES = [
  '中英混排留缝：汉字与西文/数字之间留 1/4 空格，紧贴会显廉价。',
  '不要两端对齐。中文两端对齐会拉出大片字距空洞，用左对齐、右不齐。',
  '不要给中文加字距。letter-spacing 超过 0.05em 中文就散了；想「高级」靠字重和字号。',
  '行高：正文 1.7–1.8，标题 1.2–1.3。不要全文 1.5。',
  '字重只用两档：400 配 700 或 900。500/600 在中文里几乎看不出差别，白占一档。',
  '标点用全角，不混英文逗号句号；引号用「」或弯引号，不混用。',
  '数字、金额、日期用等宽数字（tabular-nums），否则表格里的数字会跳。',
  '禁止用「思源黑体 Bold + 居中 + 40px」这一套。这是中文 AI 生成页面的头号指纹。',
  '字阶要有跳跃：1.25 比例尺（16/20/25/31/39/49），或刻意 2 倍跳（16/32/64）。差 2px 的两个字号不叫层级。',
  '主色不超过两种。禁止蓝紫渐变。阴影只在需要表达层级时出现，不要给每张卡片都加。',
]

/**
 * 判断这次要做的活有没有视觉载体。
 *
 * @param texts 任务描述、要求、意图——任何能说明「要产出什么」的文字
 * @returns 命中的载体 id 列表；空数组表示纯逻辑/代码任务，不该注入审美约束
 */
export function detectCarriers(...texts) {
  const joined = texts.filter(text => typeof text === 'string' && text !== '').join('\n')
  if (joined === '') return []
  return CARRIERS.filter(carrier => carrier.keywords.test(joined)).map(carrier => carrier.id)
}

/** 载体 id → 定义。认不出来的 id 直接忽略，不让配置写错把整条流水搞停。 */
function carriersOf(ids) {
  const wanted = new Set(Array.isArray(ids) ? ids : [])
  return CARRIERS.filter(carrier => wanted.has(carrier.id))
}

/**
 * 预览图放在哪里。
 *
 * 质检评的是「看到的东西」，不是「代码里写了什么」。所以视觉类任务必须留下能看的
 * 渲染结果，落在项目目录下的这个相对位置；质检先看这里，看不到就如实说没核。
 */
export const PREVIEW_DIR = 'preview'

/**
 * 抬高上限的三件事。跟硬规矩分开：硬规矩是「不许怎样」，这里是「必须想清楚什么」。
 *
 * 上限不在条目里，在判断里。所以这里不给答案，只逼出答案——
 * 逼它指认参照物、指认破格点、指认自己放弃了哪些安全选项。
 */
export const CEILING_QUESTIONS = [
  '参照物是什么：这张/这件/这个年代的具体东西叫什么。写不出具体名字，就是还没定调。',
  '第一眼要看到什么：一句话，说清观众先看哪一块。',
  '哪一处是刻意的破格：具体到「这一页标题压到图上去」这种程度，不是「有个性」。',
]

/** 规划阶用：把定调、破格点、反清单逼出来。 */
export function ceilingPlanNote(carriers) {
  const list = carriersOf(carriers)
  if (list.length === 0) return ''
  const visual = list.filter(carrier => VISUAL_CARRIERS.includes(carrier.id))
  const lines = [
    '',
    '## 定调（不写这三条，任务书不算写完）',
    ...CEILING_QUESTIONS.map((question, index) => `${index + 1}. ${question}`),
  ]
  // 两套方案这一步只对视觉载体要求。写文章没有「版面构图」这回事，
  // 硬塞一条构图对比只会让任务书多一段废话。
  if (visual.length > 0) {
    lines.push(
      '',
      '## 先出两套构图，再拍板（只写一套算任务书没写完）',
      '同一份内容用两种互不相似的版面各排一遍，写在任务书里，然后说明为什么留这套、弃那套。',
      '格式：',
      '```',
      '方案 A（保守平衡型）：<分几段、视觉重心在哪、留白多少>',
      '方案 B（强对比不对称型）：<哪里刻意失衡、哪一处破格、数字写出来>',
      '拍板：选 B —— 因为 <具体理由，带数字>；A 的问题是 <具体哪一点让它退回平均分布>',
      '```',
      '两套写得像同一个东西（只是换个配色或字号）就是没做这一步。**必须有一套是明显更冒险的那套。**',
      '拍板不许两边都好：说不出为什么弃，说明还没想清楚。',
    )
  }
  lines.push(
    '',
    '## 反清单（这一条决定东西会不会像模板）',
    'AI 味不是丑，是**每个选择都挑了最安全的那个**。所以任务书里必须写出你**放弃**的至少三个安全选项，以及为什么放弃。',
    '格式：`放弃：<安全但平庸的做法> —— 因为 <具体理由>`。',
    '凑不出三条，说明这一版还是最安全的那版。',
    '',
    '## 预览要求',
    `实施阶必须把渲染结果导出到 \`${PREVIEW_DIR}/\`（PPT 导 PNG、网页截图、卡片导 PNG）。`,
    '质检只看这里的东西。导不出来就写进 unresolved，不要用「代码看起来没问题」代替。',
  )
  return lines.join('\n')
}

/** 实施阶用：预览图是交付的一部分，不是可选步骤。写文章没这一节。 */
export function previewRules(carriers) {
  const list = carriersOf(carriers).filter(carrier => VISUAL_CARRIERS.includes(carrier.id))
  if (list.length === 0) return ''
  return [
    '',
    `## 预览（必须做，不是可选）`,
    `做完把渲染结果导出到 \`${PREVIEW_DIR}/\`：`,
    '- PPT / 文档：导出成 PNG，一页一张，命名 `p01.png`、`p02.png`',
    '- 网页：整屏截图，命名 `s01.png`、`s02.png`',
    '- 卡片：每张导出 PNG，命名 `c01.png`、`c02.png`',
    '导完自己先看一遍。看不出问题的图，说明你看得不够——缩到 30% 再看一次。',
    '导不出来（没有导出工具）就写进 unresolved 并说明原因，不要交一堆没人看过的代码。',
  ].join('\n')
}
export function planNote(carriers) {
  const all = carriersOf(carriers)
  if (all.length === 0) return ''
  const visual = all.filter(carrier => VISUAL_CARRIERS.includes(carrier.id))
  const writing = all.filter(carrier => carrier.id === 'writing')
  const lines = []
  if (visual.length > 0) {
    lines.push(
      '',
      '## 这次有视觉产出，任务书里必须给出这些（没有就是任务书没写完）',
      `载体：${visual.map(carrier => carrier.label).join('、')}`,
      '- 版式骨架：分几段、每段放什么、视觉重心在哪里',
      '- 硬上限：主色最多两种（写明具体色值）、字号最多四级（写明具体数值）',
      '- 禁止事项：把下面「审美硬规矩」里与本次载体相关的几条抄进禁止清单',
    )
  }
  if (writing.length > 0) {
    lines.push(
      '',
      '## 这次要交的是文字，任务书里必须给出这些（没有就是任务书没写完）',
      `载体：${writing.map(carrier => carrier.label).join('、')}`,
      '- 读者是谁：写给谁看的，他关心什么、已经知道什么。写不出具体的读者，就是还没想清楚。',
      '- 一句话的重心：这篇存在的理由是什么。删掉它这篇就没必要写的那一句。',
      '- 从哪儿进：打算用哪个具体场景/事实开头，不要从背景和意义开头。',
      '- 禁止事项：把下面「叙述硬规矩」抄进禁止清单。',
    )
  }
  return lines.join('\n')
}

/**
 * 实施阶用：直接可以照做的硬规矩。
 * 只给命中的载体 + 通用中文排版，不给全文——prompt 越长，真正被执行的越少。
 */
export function buildRules(carriers) {
  const all = carriersOf(carriers)
  if (all.length === 0) return ''
  const visual = all.filter(carrier => VISUAL_CARRIERS.includes(carrier.id))
  const writing = all.filter(carrier => carrier.id === 'writing')
  const lines = []
  if (visual.length > 0) {
    lines.push('', '## 审美硬规矩（不是建议，做完逐条自查）')
    for (const carrier of visual) {
      lines.push('', `### ${carrier.label}`)
      for (const rule of carrier.rules) lines.push(`- ${rule}`)
    }
    lines.push('', '### 通用（中文排版，最容易露馅的地方）')
    for (const rule of UNIVERSAL_RULES) lines.push(`- ${rule}`)
    lines.push('', '这些条目会被质检逐条核。做不到就写进 unresolved，不要装作做到了。')
    lines.push(previewRules(carriers))
  }
  if (writing.length > 0) {
    lines.push('', '## 叙述硬规矩（不是建议，写完逐条自查）')
    for (const carrier of writing) {
      lines.push('', `### ${carrier.label}`)
      for (const rule of carrier.rules) lines.push(`- ${rule}`)
    }
    lines.push('', '这些条目会被质检逐条核。做不到就写进 unresolved，不要装作做到了。')
    lines.push(
      '',
      '写完之后，把稿子当别人的文章读一遍：第一句想不想往下看？读到最后记住了什么？两个都答不上来就是没写好。',
    )
  }
  return lines.join('\n')
}

/**
 * 质检阶用：可打分的检查项。
 * 每一项都能落到「看渲染结果 / 数一数 / 量一量」，而不是「够不够高级」。
 */
export function checkRules(carriers) {
  const all = carriersOf(carriers)
  if (all.length === 0) return ''
  const visual = all.filter(carrier => VISUAL_CARRIERS.includes(carrier.id))
  const writing = all.filter(carrier => carrier.id === 'writing')
  const lines = []
  if (visual.length > 0) {
    lines.push(
      '',
      '## 审美这一维（本次有视觉产出，必须核）',
      '',
      `**先看 \`${PREVIEW_DIR}/\` 里的渲染结果，再评。** 有图就看图：一张张看完再写结论。`,
      '没有预览图，就在 reasons 里写「没有预览图，审美未核」——这是 FAIL 的理由之一，不是放行的理由。',
      '凭代码或描述想象出来的样子，评的都不是那个东西。',
      '',
      '三个不用工具的土办法，比任何检测器都灵：',
      '1. 缩到 30% 看：缩略图还成立说明结构对；糊成一团灰说明没有视觉重心。',
      '2. 眯眼看：看不清字时第一眼落在哪一块？不是你想让人看的就重排。',
      '3. 转灰度看：层次全塌说明你在靠颜色撑结构，这个结构本身是空的。',
      '',
      '**先核这一条，它比上面三个土办法都硬：**',
      '整套版面若依旧落入均分网格、默认居中卡片、四边等距堆叠、每页同一种版式，' +
        '且找不出一处刻意的破格（压过线的大字、跨栏的图、失衡的留白、被裁掉一角的元素），' +
        '**直接按「未破格」判 FAIL**，不要因为「没重叠、没溢出、没排版事故」就放行。',
      '「合规」是下限，不是通过理由：一份挑不出毛病的均分版式，正是最典型的模板。',
      '',
      '逐条核这些（命中即 FAIL，写进 reasons）：',
    )
    for (const carrier of visual) {
      lines.push('', `### ${carrier.label}`)
      for (const check of carrier.checks) lines.push(`- ${check}`)
    }
    lines.push('', '### 通用中文排版')
    for (const rule of UNIVERSAL_RULES) lines.push(`- ${rule}`)
  }
  if (writing.length > 0) {
    lines.push(
      '',
      '## 叙述这一维（本次交的是文字，必须核）',
      '',
      '**没有预览图可看，核的是稿子本身。** 把稿子从头读一遍，对照下面那份模式清单。',
      '',
      '**清单是检查线索，不是词语黑名单。** 命中一个特征——一个词、一个破折号、一个三段式、' +
        '一个「随着……的发展」——都不构成问题。要回到上下文看：这句是不是真的空泛、重复、' +
        '有歧义、跟文体不符？没问题的地方原样留着，不要为了展示工作量去改已经通顺的句子。',
      '',
      '**命中要指到句子。** 写「第 3 段第一句是起跑式铺垫」，不要写「有铺垫问题」——' +
        '指不到具体句子的结论，下一轮改不动，等于没说。',
      '',
      '逐条核这些（命中即 FAIL，写进 reasons，并指出具体是哪一句/哪一段）：',
    )
    for (const carrier of writing) {
      lines.push('', `### ${carrier.label}`)
      for (const check of carrier.checks) lines.push(`- ${check}`)
    }
    lines.push(
      '',
      '### 两条兜底',
      '- 全文读完，能不能用一句话说出它讲了什么？说不出说明没有重心。',
      '- 有没有哪一段是「为了显得完整」加的（背景介绍、意义阐述、展望未来）？有就指出来。',
      '',
      '**不评分。** 不说「语言流畅」「逻辑清晰」这种放之四海皆准的话——要么指出具体那一句有问题，要么说它没问题，不给中间态。',
    )
  }
  return lines.join('\n')
}

/** 合法的模式值。auto = 检测到载体才开；always = 一律开；off = 一律不开。 */
export const AESTHETIC_MODES = ['auto', 'always', 'off']

/**
 * 一次算好这次跑要不要审美约束。
 *
 * @param mode auto / always / off
 * @param texts 任务描述等用于判断载体的文字
 * @returns {{ mode: string, enabled: boolean, carriers: string[], reason: string }}
 */
export function resolveAesthetic(mode, ...texts) {
  const chosen = AESTHETIC_MODES.includes(mode) ? mode : 'auto'
  if (chosen === 'off') {
    return { mode: chosen, enabled: false, carriers: [], reason: '配置里关掉了（aesthetic=off）' }
  }
  const detected = detectCarriers(...texts)
  if (chosen === 'always') {
    // always 但没认出卖体：按文档类处理，通用中文排版那些条目仍然有意义
    const carriers = detected.length > 0 ? detected : ['doc']
    return { mode: chosen, enabled: true, carriers, reason: '配置成一律启用（aesthetic=always）' }
  }
  if (detected.length === 0) {
    return { mode: chosen, enabled: false, carriers: [], reason: '没检测到视觉载体，按代码/逻辑任务处理' }
  }
  return {
    mode: chosen,
    enabled: true,
    carriers: detected,
    reason: `检测到载体：${detected.join('、')}`,
  }
}
