/**
 * 审美约束的单元测试。
 *
 * 盯三件事：
 * 1. 载体判断别误伤——纯代码任务不该被塞排版规矩，那是掏 token 买噪音。
 * 2. 注入的文字里必须有能照着做的硬条目，不是「要有高级感」。
 * 3. 质检那一份要能打分：数得出颜色、量得出留白、比得出字号。
 */
import { readFile, writeFile, mkdtemp } from 'node:fs/promises'
import { sibling } from './paths.mjs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { LIVE_DIR, sourceText, sourceFiles, orderHolds } from './paths.mjs'
const {
  CARRIERS,
  UNIVERSAL_RULES,
  AESTHETIC_MODES,
  PREVIEW_DIR,
  CEILING_QUESTIONS,
  detectCarriers,
  resolveAesthetic,
  planNote,
  ceilingPlanNote,
  previewRules,
  buildRules,
  checkRules,
  WRITING_PATTERNS,
} = await import(pathToFileURL(sibling('aesthetic.mjs')).href + `?t=${Date.now()}`)

const results = []
// 断言先排队、最后统一跑：这样 async 的断言（读预览图那几条）也能等。
const pending = []
const check = (label, fn) => { pending.push({ label, fn }) }
/** 要等 IO 的断言走这里，位置照样按书写顺序。 */
const checkAsync = (label, fn) => { pending.push({ label, fn }) }

// ── 载体判断 ────────────────────────────────────────────

check('PPT 任务认得出', () => ({
  ok: JSON.stringify(detectCarriers('做一份 40 页 PPT，浅色工程图纸风')) === '["ppt"]',
  detail: JSON.stringify(detectCarriers('做一份 40 页 PPT，浅色工程图纸风')),
}))

check('网页任务认得出', () => ({
  ok: detectCarriers('做一个落地页 html').includes('page'),
  detail: JSON.stringify(detectCarriers('做一个落地页 html')),
}))

check('卡片与文档也认得出', () => ({
  ok: detectCarriers('出一套小红书 3:4 图文卡片').includes('card')
    && detectCarriers('写一份 12 页的简历 docx').includes('doc'),
}))

check('纯代码任务一个载体都不命中', () => ({
  ok: detectCarriers('写个爬虫抓取新闻，存成 csv，带重试').length === 0,
  detail: JSON.stringify(detectCarriers('写个爬虫抓取新闻，存成 csv，带重试')),
}))

check('一次任务命中多个载体时全都要带出来', () => {
  const got = detectCarriers('做一个产品官网，再配套一份路演 PPT')
  return { ok: got.includes('page') && got.includes('ppt'), detail: JSON.stringify(got) }
})

check('空输入不会崩', () => ({ ok: detectCarriers('', undefined, null).length === 0 }))

// ── 开关 ────────────────────────────────────────────────

check('auto 遇到视觉载体才开', () => {
  const on = resolveAesthetic('auto', '做一份 PPT')
  const off = resolveAesthetic('auto', '写个爬虫')
  return { ok: on.enabled === true && off.enabled === false, detail: `${on.reason} / ${off.reason}` }
})

check('off 一律不开，哪怕是 PPT', () => ({
  ok: resolveAesthetic('off', '做一份 PPT').enabled === false,
}))

check('always 一律开，纯代码也带上通用中文排版', () => {
  const resolved = resolveAesthetic('always', '写个爬虫')
  return {
    ok: resolved.enabled === true && resolved.carriers.length > 0,
    detail: JSON.stringify(resolved),
  }
})

check('写错的模式值退到 auto，不静默变成 always', () => {
  const resolved = resolveAesthetic('瞎写', '写个爬虫')
  return { ok: resolved.mode === 'auto' && resolved.enabled === false, detail: JSON.stringify(resolved) }
})

// ── 三阶注入的内容 ──────────────────────────────────────

check('规划阶要求给出骨架与硬上限，不然任务书没写完', () => {
  const text = planNote(['ppt'])
  return {
    ok: text.includes('版式骨架') && text.includes('主色最多两种') && text.includes('字号最多四级'),
    detail: text.slice(0, 120),
  }
})

check('实施阶给的是能照着做的句子，不是空话', () => {
  const text = buildRules(['ppt'])
  const concrete = ['一页一个论点', '留白不低于 30%', '行高', '字阶']
  return { ok: concrete.every(item => text.includes(item)), detail: concrete.filter(item => !text.includes(item)).join(', ') }
})

check('通用中文排版那几条必须在场', () => {
  const text = buildRules(['doc'])
  const required = ['中英混排留缝', '不要两端对齐', '全角', 'tabular-nums', '字阶要有跳跃']
  return { ok: required.every(item => text.includes(item)), detail: required.filter(item => !text.includes(item)).join(', ') }
})

check('头号指纹被点名禁掉', () => ({
  ok: UNIVERSAL_RULES.some(rule => rule.includes('思源黑体 Bold')),
}))

check('质检阶的每一条都能核：看、数、量', () => {
  const text = checkRules(['ppt'])
  const needs = ['preview/', '缩到 30%', '眯眼', '灰度']
  return { ok: needs.every(item => text.includes(item)), detail: needs.filter(item => !text.includes(item)).join(', ') }
})

check('没有预览图是 FAIL 的理由，不是放行的理由', () => {
  const text = checkRules(['page'])
  return {
    ok: text.includes('没有预览图，审美未核') && text.includes('这是 FAIL 的理由之一'),
    detail: text.slice(0, 200),
  }
})

// ── 抬高上限的部分 ──────────────────────────────────────

check('规划阶逼出定调三句：参照物、第一眼、破格点', () => {
  const text = ceilingPlanNote(['ppt'])
  const needs = ['参照物是什么', '第一眼要看到什么', '哪一处是刻意的破格']
  return { ok: needs.every(item => text.includes(item)), detail: needs.filter(item => !text.includes(item)).join(', ') }
})

check('反清单：必须写出放弃的三个安全选项', () => {
  const text = ceilingPlanNote(['doc'])
  return {
    ok: text.includes('放弃') && text.includes('三个安全选项') && text.includes('凑不出三条'),
    detail: text.slice(0, 160),
  }
})

check('实施阶必须导出预览，不许只交代码', () => {
  const text = buildRules(['ppt'])
  return {
    ok: text.includes('preview/') && text.includes('不是可选') && text.includes('unresolved'),
    detail: text.slice(-200),
  }
})

check('没命中载体时上限那部分也不注入', () => ({
  ok: ceilingPlanNote([]) === '' && previewRules([]) === '',
}))

check('没命中载体时三阶都不注入', () => ({
  ok: planNote([]) === '' && buildRules([]) === '' && checkRules([]) === '',
}))

check('载体配错 id 时忽略，不炸', () => ({
  ok: buildRules(['no-such-carrier']) === '' && checkRules(['no-such-carrier']) === '',
}))

check('每个载体都有规矩和检查项', () => ({
  ok: CARRIERS.every(carrier => carrier.rules.length >= 3 && carrier.checks.length >= 2),
  detail: CARRIERS.map(carrier => `${carrier.id}:${carrier.rules.length}/${carrier.checks.length}`).join(' '),
}))

check('模式值只有三个', () => ({
  ok: JSON.stringify(AESTHETIC_MODES) === '["auto","always","off"]',
  detail: JSON.stringify(AESTHETIC_MODES),
}))

// ── 版式库：自己上网找骨架、沉淀、反馈 ─────────────────

const {
  emptyLibrary,
  mergePatterns,
  pickPatterns,
  feedbackPatterns,
  librarySummary,
  describePatterns,
  fingerprint,
} = await import(pathToFileURL(join(LIVE_DIR, 'aesthetic-library.mjs')).href)

check('搜到的骨架能入库，同一骨架换个来源不会重复', () => {
  const first = mergePatterns(emptyLibrary(), [
    { carrier: 'ppt', name: '大标题压图', structure: '标题压在整幅图上，右下角一行小字注解，其余留白', source: 'https://a' },
    { carrier: 'ppt', name: '三栏对比', structure: '标题占左侧三分之一，右侧等分三栏放并列数据', source: 'https://b' },
  ])
  // 同一骨架从另一个站再搜到一次：只算合并，不新增
  const second = mergePatterns(first.library, [
    { carrier: 'ppt', name: '大标题压图', structure: '标题压在整幅图上，右下角一行小字注解，其余留白。', source: 'https://c' },
  ])
  return {
    ok: first.added === 2 && second.added === 0 && second.merged === 1 && second.library.patterns.length === 2,
    detail: `第一次 ${first.added}，第二次 新增 ${second.added} 合并 ${second.merged}，共 ${second.library.patterns.length}`,
  }
})

check('载体不同就是不同骨架，不会被当成重复', () => {
  const merged = mergePatterns(emptyLibrary(), [
    { carrier: 'ppt', name: '同一句', structure: '首屏只有一句主标题和一个主体' },
    { carrier: 'page', name: '同一句', structure: '首屏只有一句主标题和一个主体' },
  ])
  return { ok: merged.added === 2, detail: String(merged.added) }
})

check('结构太短或没载体的脏数据直接丢掉', () => {
  const merged = mergePatterns(emptyLibrary(), [
    { carrier: 'ppt', structure: '太短' },
    { carrier: '', structure: '缺少载体但结构描述够长够长够长' },
    null,
  ])
  return { ok: merged.added === 0, detail: String(merged.added) }
})

check('只挑这次命中载体的骨架', () => {
  const merged = mergePatterns(emptyLibrary(), [
    { carrier: 'ppt', name: 'A', structure: '标题压图，其余留白，右下角一行注解' },
    { carrier: 'page', name: 'B', structure: '首屏一句话加一个产品截图，其余压到折叠线下' },
  ])
  const picked = pickPatterns(merged.library, ['page'], 4)
  return { ok: picked.length === 1 && picked[0].name === 'B', detail: picked.map(p => p.name).join(',') }
})

check('挑的时候带随机，不会永远只出同一个', () => {
  // 永远取第一名 = 做十份东西十份一个样，那是另一种模板味。
  const many = mergePatterns(emptyLibrary(), Array.from({ length: 6 }, (_, index) => ({
    carrier: 'ppt',
    name: `骨架${index}`,
    structure: `第 ${index} 种版式：标题位置与栏数各不相同，能照着搭结构`,
  })))
  const seen = new Set()
  for (let round = 0; round < 40; round += 1) {
    const picked = pickPatterns(many.library, ['ppt'], 2)
    seen.add(picked.map(pattern => pattern.id).join('+'))
  }
  return { ok: seen.size > 1, detail: `40 次里出现了 ${seen.size} 种组合` }
})

check('质检过了加分，没过减分，分数有上下限', () => {
  const merged = mergePatterns(emptyLibrary(), [
    { carrier: 'ppt', name: 'A', structure: '标题压图，其余留白，右下角一行注解' },
  ])
  const id = merged.library.patterns[0].id
  let library = merged.library
  for (let index = 0; index < 15; index += 1) library = feedbackPatterns(library, [id], 'PASS').library
  const capped = library.patterns[0]
  for (let index = 0; index < 30; index += 1) library = feedbackPatterns(library, [id], 'FAIL').library
  const floored = library.patterns[0]
  return {
    ok: capped.score === 10 && floored.score === -5 && capped.used === 15 && capped.wins === 15,
    detail: `封顶 ${capped.score} / 触底 ${floored.score} / 用过 ${capped.used} 过关 ${capped.wins}`,
  }
})

check('分数低的会被排到后面，慢慢没人用它', () => {
  const merged = mergePatterns(emptyLibrary(), [
    { carrier: 'ppt', name: '被否的', structure: '标题居中堆叠，三个要点横排，全是安全选项' },
    { carrier: 'ppt', name: '过关的', structure: '标题压图占三分之一版面，其余全部留白' },
  ])
  const [bad, good] = merged.library.patterns
  let library = feedbackPatterns(merged.library, [bad.id], 'FAIL').library
  library = feedbackPatterns(library, [good.id], 'PASS').library
  const picked = pickPatterns(library, ['ppt'], 1)
  return { ok: picked[0].name === '过关的', detail: picked.map(p => p.name).join(',') }
})

check('给模型看的是骨架描述，明说只借结构不借皮', () => {
  const merged = mergePatterns(emptyLibrary(), [
    { carrier: 'ppt', name: '三栏对比', structure: '标题占左侧三分之一，右侧等分三栏放并列数据', why: '并列对比' },
  ])
  const text = describePatterns(merged.library.patterns)
  return {
    ok: text.includes('只借结构，不借皮') && text.includes('三栏对比') && text.includes('并列对比'),
    detail: text.split('\n').slice(0, 5).join(' | '),
  }
})

check('库为空时不给模型塞空话', () => ({
  ok: describePatterns([]) === '',
}))

check('摘要能算出库的规模与战绩', () => {
  const merged = mergePatterns(emptyLibrary(), [
    { carrier: 'ppt', name: 'A', structure: '标题压图，其余留白，右下角一行注解' },
    { carrier: 'page', name: 'B', structure: '首屏一句话加一个产品截图，其余压到折叠线下' },
  ])
  const fed = feedbackPatterns(merged.library, [merged.library.patterns[0].id], 'PASS').library
  const summary = librarySummary(fed)
  return {
    ok: summary.total === 2 && summary.tried === 1 && summary.proven === 1 && summary.byCarrier.ppt === 1,
    detail: JSON.stringify(summary),
  }
})

check('指纹与空格标点无关，撞车能认出来', () => ({
  ok: fingerprint('ppt', 'A B，C') === fingerprint('ppt', 'ab c'),
}))

// ── 内置的 40 条骨架：随插件发布的固定体系 ──────────────

const { SEED_PATTERNS, withSeeds } = await import(pathToFileURL(join(LIVE_DIR, 'aesthetic-seeds.mjs')).href)

check('内置骨架正好 40 条', () => ({
  ok: SEED_PATTERNS.length === 40,
  detail: String(SEED_PATTERNS.length),
}))

check('四类载体都有，且分布不是全堆在一种上', () => {
  const count = {}
  for (const seed of SEED_PATTERNS) count[seed.carrier] = (count[seed.carrier] ?? 0) + 1
  return {
    ok: ['ppt', 'page', 'card', 'doc'].every(carrier => (count[carrier] ?? 0) >= 8),
    detail: JSON.stringify(count),
  }
})

check('40 条彼此不同——有三条是一个版式，就等于只有 38 条', () => {
  const ids = new Set(SEED_PATTERNS.map(seed => fingerprint(seed.carrier, seed.structure)))
  return { ok: ids.size === SEED_PATTERNS.length, detail: `去重后 ${ids.size}` }
})

check('每条都能施工：有名字、有场景、结构写够长', () => {
  const bad = SEED_PATTERNS.filter(seed => typeof seed.name !== 'string'
    || seed.name === '' || seed.name.length > 8
    || typeof seed.why !== 'string' || seed.why === ''
    || typeof seed.structure !== 'string' || seed.structure.length < 20
    || !Array.isArray(seed.tags) || seed.tags.length === 0)
  return { ok: bad.length === 0, detail: bad.map(seed => seed.name).join(', ') }
})

check('内置条目只写骨不写皮：不出现具体色值、字体名、文案', () => {
  const leaky = SEED_PATTERNS.filter(seed => /#[0-9a-f]{3,6}|rgb\(|思源|苹方|微软雅黑|欢迎使用|点击这里/iu.test(seed.structure))
  return { ok: leaky.length === 0, detail: leaky.map(seed => seed.name).join(', ') }
})

check('空库也有 40 条可用——地基随插件来，不靠联网', () => {
  const merged = withSeeds([])
  return { ok: merged.length === 40 && merged.every(item => item.builtin === true), detail: String(merged.length) }
})

check('内置条目的战绩会跟进来，但文字以插件里那份为准', () => {
  const seed = SEED_PATTERNS[0]
  const stored = [{ id: fingerprint(seed.carrier, seed.structure), carrier: seed.carrier, name: '改过的名', structure: seed.structure, score: 6, used: 4, wins: 3 }]
  const merged = withSeeds(stored)
  const first = merged.find(item => item.id === fingerprint(seed.carrier, seed.structure))
  return {
    ok: first.score === 6 && first.used === 4 && first.wins === 3 && first.name === seed.name && merged.length === 40,
    detail: `score=${first.score} name=${first.name} 总数=${merged.length}`,
  }
})

check('网上采集的条目不会被内置挤掉', () => {
  const learned = { id: 'learned-1', carrier: 'ppt', name: '网上搜的', structure: '从某个真实案例里抽出来的骨架，结构描述足够长', score: 2, used: 1, wins: 1 }
  const merged = withSeeds([learned])
  return { ok: merged.length === 41 && merged.some(item => item.id === 'learned-1'), detail: String(merged.length) }
})

checkAsync('读库时空库也带出 40 条内置', async () => {
  const { loadLibrary } = await import(pathToFileURL(join(LIVE_DIR, 'aesthetic-library.mjs')).href)
  const empty = await mkdtemp(join(tmpdir(), 'pf-lib-'))
  const library = await loadLibrary(join(empty, 'aesthetic-library.json'))
  return { ok: library.patterns.length === 40, detail: String(library.patterns.length) }
})

checkAsync('存库时不会把没战绩的内置条目写盘', async () => {
  const { loadLibrary, saveLibrary } = await import(pathToFileURL(join(LIVE_DIR, 'aesthetic-library.mjs')).href)
  const dir = await mkdtemp(join(tmpdir(), 'pf-lib2-'))
  const file = join(dir, 'aesthetic-library.json')
  const library = await loadLibrary(file)
  // 让其中一条有战绩
  library.patterns[0].score = 3
  library.patterns[0].used = 2
  library.patterns[0].wins = 2
  const saved = await saveLibrary(library, file)
  return {
    ok: saved.patterns.length === 1 && saved.patterns[0].score === 3,
    detail: `写盘 ${saved.patterns.length} 条`,
  }
})

const host = sourceText()
const files = sourceFiles()
const pkg = JSON.parse(await readFile(join(LIVE_DIR, 'package.json'), 'utf8').catch(() => '{}'))

check('宿主真的 import 了这个模块', () => ({
  // 拆分之后 import 分散在各模块里，扫全树即可——要验的是「有人用了它」
  ok: host.includes("from './aesthetic.mjs'") || host.includes("from '../aesthetic.mjs'"),
}))

check('三阶 prompt 都接上了', () => ({
  ok: host.includes('planNote(aesthetic.carriers)')
    && host.includes('buildRules(aesthetic.carriers)')
    && host.includes('checkRules(aesthetic.carriers)'),
}))

check('审美判定在函数级，三阶都够得着', () => {
  // 之前写进 `if (fromStage <= 2)` 里面，实施和质检引用会抛 ReferenceError。
  //
  // 拆分之后这段住在 runner/pipeline.mjs 里，但「声明在分支之前」这个关系
  // 仍然要在**同一个文件**里成立：拼起来扫的话，测到的是拼接顺序，不是代码。
  return {
    ok: orderHolds(files, 'const aesthetic = resolveAesthetic(', 'if (fromStage <= 2)'),
    detail: '要知道有没有写进分支里',
  }
})

check('载体判断用意图加要求，不是只看标题', () => ({
  ok: host.includes("resolveAesthetic(settings.aesthetic, intent, requirements.join('\\n'))"),
}))

check('关掉的时候一次都不注入', () => ({
  ok: (host.match(/aesthetic\.enabled === true \?/gu) ?? []).length === 3,
}))

check('打包清单带上了这个模块', () => ({
  ok: Array.isArray(pkg.files) && pkg.files.includes('aesthetic.mjs'),
  detail: JSON.stringify(pkg.files),
}))

check('配置里默认是 auto', () => ({
  ok: /aesthetic: z\.string\(\)\.default\('auto'\)/u.test(host),
}))

// ── 质检真的看图：把预览图读成能喂的内容块 ──────────────

const tmp = await mkdtemp(join(tmpdir(), 'pf-preview-'))
// 1x1 的透明 PNG，够小，但字节是真的
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

const { collectPreviewParts } = await import(pathToFileURL(join(LIVE_DIR, 'index.js')).href).catch(() => ({}))

check('预览图会被读成 image 内容块，不是塞一行文件名', async () => {
  await writeFile(join(tmp, 'p01.png'), TINY_PNG)
  await writeFile(join(tmp, 'p02.png'), TINY_PNG)
  await writeFile(join(tmp, 'note.txt'), '不是图')
  const got = await collectPreviewParts(tmp)
  return {
    ok: got.parts.length === 2
      && got.parts.every(part => part.type === 'image' && part.mediaType === 'image/png')
      && got.parts.every(part => typeof part.data === 'string' && part.data.length > 0)
      && !got.parts.some(part => part.name === 'note.txt'),
    detail: `${got.parts.length} 张 / ${got.note}`,
  }
})

check('张数有上限，超了就明说跳过了几张', async () => {
  const many = await mkdtemp(join(tmpdir(), 'pf-many-'))
  for (let index = 1; index <= 12; index += 1) {
    await writeFile(join(many, `p${String(index).padStart(2, '0')}.png`), TINY_PNG)
  }
  const got = await collectPreviewParts(many, 8)
  return { ok: got.parts.length === 8 && got.note.includes('跳过'), detail: got.note }
})

check('目录不存在时不炸，只说没有预览图', async () => {
  const got = await collectPreviewParts(join(tmp, 'nope'))
  return { ok: got.parts.length === 0 && got.note === '没有预览图', detail: got.note }
})

check('质检那一路把图片接进了 promptParts', () => ({
  ok: host.includes('promptParts: qaText ===') && host.includes('...preview.parts'),
}))

check('runStage 接受内容块，不再只认纯文本', () => ({
  ok: host.includes('Array.isArray(promptParts)') && host.includes('prompt: content'),
}))

// ── 采集环节接上了没有 ──────────────────────────────────

check('开工前会去网上找骨架，并把结果入库', () => ({
  ok: host.includes('SEARCH_RULES(')
    && host.includes('mergePatterns(library, incoming)')
    && host.includes('saveLibrary(library, libraryFile)'),
}))

check('骨架同时进规划和实施，不用靠任务书转述', () => ({
  ok: (host.match(/describePatterns\(patterns\)/gu) ?? []).length >= 2,
}))

check('质检结论会反馈给库，库才会越来越准', () => ({
  ok: host.includes('feedbackPatterns(current, patterns.map'),
}))

check('骨架与库位置在函数级，三阶都够得着', () => {
  // 这个坑踩过两次：写进 if (fromStage <= 2) 里，实施和质检引用会抛 ReferenceError。
  // 同上：顺序关系只在同一个文件里有意义。
  return {
    ok: orderHolds(files, 'let patterns = []', 'if (fromStage <= 2) {')
      && orderHolds(files, 'let patterns = []', 'describePatterns(patterns)'),
    detail: '声明要早于分支与使用',
  }
})

check('库文件不放在项目里，审美是跨项目的手艺', async () => {
  // 放在项目里的话，每换一个工作区就归零，等于永远从零开始学。
  const libSource = await readFile(join(LIVE_DIR, 'aesthetic-library.mjs'), 'utf8')
  return {
    ok: libSource.includes("join(home, 'project-flow', 'aesthetic-library.json')")
      && !libSource.includes("join(cwd, '.project-flow'"),
    detail: 'libraryPath 的实现位置',
  }
})

check('命令行能看库', () => ({
  ok: host.includes("name: 'flow-patterns'"),
}))

check('打包清单带上了库模块', () => ({
  ok: Array.isArray(pkg.files) && pkg.files.includes('aesthetic-library.mjs'),
  detail: JSON.stringify(pkg.files),
}))

// ── 写文章这一维 ────────────────────────────────────────
//
// 视觉那套核的是「看起来怎么样」，这套核的是「读进去有没有东西」。
// 两者共用载体机制，但判断的东西完全不一样：写文章没有预览图，核的是文本本身。

check('文章任务认得出，且只认 writing', () => {
  const ids = detectCarriers('写一篇技术文章，讲这次误伤的复盘')
  return { ok: JSON.stringify(ids) === '["writing"]', detail: JSON.stringify(ids) }
})

check('发布说明、公众号推文也算文字产物', () => {
  const a = detectCarriers('帮我写个发布说明')
  const b = detectCarriers('给公众号写篇推文')
  return {
    ok: a.includes('writing') && b.includes('writing'),
    detail: `${JSON.stringify(a)} / ${JSON.stringify(b)}`,
  }
})

check('纯代码任务不注入叙述规矩', () => {
  const ids = detectCarriers('重构认证模块，把 JWT 校验抽出来')
  return { ok: ids.length === 0, detail: JSON.stringify(ids) }
})

check('写作任务不要求预览图', () => ({
  ok: previewRules(['writing']) === '',
  detail: JSON.stringify(previewRules(['writing'])),
}))

check('写作任务的实施规矩是叙述，不是排版', () => {
  const text = buildRules(['writing'])
  return {
    ok: text.includes('叙述硬规矩') && !text.includes('中文排版') && !text.includes('留白'),
    detail: text.slice(0, 120),
  }
})

check('写作任务的质检走文本那一维，不走预览图那一维', () => {
  const text = checkRules(['writing'])
  return {
    ok: text.includes('叙述这一维') && !text.includes(PREVIEW_DIR) && !text.includes('缩到 30%'),
    detail: text.slice(0, 120),
  }
})

check('视觉任务的规矩没被叙述那一套污染', () => {
  const build = buildRules(['ppt'])
  const qa = checkRules(['ppt'])
  return {
    ok: !build.includes('叙述硬规矩') && !qa.includes('叙述这一维') && qa.includes(PREVIEW_DIR),
    detail: `build=${build.includes('叙述硬规矩')} qa=${qa.includes('叙述这一维')}`,
  }
})

check('公众号推文这种混合任务两套都给', () => {
  const build = buildRules(['card', 'writing'])
  return {
    ok: build.includes('审美硬规矩') && build.includes('叙述硬规矩'),
    detail: build.includes('审美硬规矩') ? 'both' : 'missing visual',
  }
})

check('规划阶要问出读者是谁和一句话的重心', () => {
  const text = planNote(['writing'])
  return {
    ok: text.includes('读者是谁') && text.includes('一句话的重心') && text.includes('从哪儿进'),
    detail: text.slice(0, 160),
  }
})

// 这一条原来断言「检查项里有能直接搜的标志词」，那是自己造词表的时代的写法。
// 现在规则来自 humanizer-zh 的 31 类模式——它明确说「清单是线索不是词表」，
// 所以自造词表反而是错的。改成验三件事：模式在、约束在、模式数对得上。
check('质检引的是 31 类模式，不是自造词表', () => {
  const text = checkRules(['writing'])
  const sample = ['起跑式铺垫', '套话收尾', '意义拔高', '强凑三段式']
  const miss = sample.filter((m) => !text.includes(m))
  return { ok: miss.length === 0, detail: miss.join(',') }
})

check('31 类模式一条不差地写进了检查项', () => {
  const writing = CARRIERS.find((c) => c.id === 'writing')
  const joined = writing.checks.join('')
  const miss = WRITING_PATTERNS.filter((p) => !joined.includes(p))
  return { ok: miss.length === 0, detail: `${WRITING_PATTERNS.length} 条里缺 ${miss.length}：${miss.slice(0, 3).join(',')}` }
})

check('把「线索不是词表」这条约束写进去了', () => {
  const text = checkRules(['writing'])
  return {
    ok: text.includes('检查线索') && text.includes('不是词语黑名单'),
    detail: text.includes('检查线索') ? 'ok' : 'missing',
  }
})

check('质检被明确要求不评分', () => {
  const text = checkRules(['writing'])
  return {
    ok: text.includes('不评分') && text.includes('要么指出具体那一句有问题'),
    detail: text.includes('不评分') ? 'ok' : 'missing',
  }
})

// 规则数量是硬约束，不是审美偏好：条目越多，互相打架的概率越高，
// 而打架这件事已经在「或做多了」那三个字上演出过一次（整条流水空转 28 分钟）。
check('叙述规矩的数量压在 8 条以内', () => {
  const writing = CARRIERS.find((c) => c.id === 'writing')
  return {
    ok: writing.rules.length <= 8 && writing.checks.length <= 8,
    detail: `rules=${writing.rules.length} checks=${writing.checks.length}`,
  }
})

check('每条叙述检查都指得出「违反了会怎样」', () => {
  const writing = CARRIERS.find((c) => c.id === 'writing')
  // 空话的特征：只描述愿望，不说怎么核。要么带动作动词，要么是个「有没有」式的可答问题。
  const weak = writing.checks.filter((c) => c.length < 20 || !/(搜|读|指出|数|找|删|换|记|有没有|核)/u.test(c))
  return { ok: weak.length === 0, detail: weak.join(' | ') }
})

for (const item of pending) {
  let ok = false
  let detail = ''
  try {
    const out = await item.fn()
    ok = out === true || (out && out.ok === true)
    detail = out && out.detail ? String(out.detail) : ''
  } catch (error) {
    ok = false
    detail = error.message
  }
  results.push({ label: item.label, ok, detail })
}

let failed = 0
for (const r of results) {
  console.log(`${r.ok ? '✔' : '✖'} ${r.label}${r.ok || r.detail === '' ? '' : `\n   → ${r.detail}`}`)
  if (!r.ok) failed += 1
}
console.log(`\n${results.length - failed}/${results.length} 通过`)
process.exit(failed === 0 ? 0 : 1)