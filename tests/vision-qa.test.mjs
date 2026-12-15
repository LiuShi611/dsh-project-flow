/**
 * 视觉质检的三处修复（0.17.2 实测踩出来的）。ancient-lamps-deck 一趟活
 * 十小时，其中大半是这三处内耗。
 *
 *   1. 带图请求被拒就整阶崩，还用同一批图重试三次，日志只说「模型不存在」
 *   2. 预览图按文件名序取前三张 ⇒ 21 页的项目只看得到开头三页
 *   3. 采集只按载体搜，不知道这次是做给谁看的，搜什么全凭模型套路
 *
 * 这一套钉住修完之后的行为，不钉实现形状。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { sibling, LIVE_DIR } from './paths.mjs'

process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'pf-vision-home-'))

const panel = await import(pathToFileURL(sibling('workspace/panel.mjs')).href)
const { orderPreviewNames, collectPreviewParts, previewImageParts } = panel
const pipeline = await import(pathToFileURL(sibling('runner/pipeline.mjs')).href)
const { aestheticBriefOf } = pipeline
const { SEARCH_RULES } = await import(pathToFileURL(sibling('prompts/rules.mjs')).href)
const { CUE_KEYS, LEGACY_CUE_KEYS, normalizeCues, describePatterns } = await import(
  pathToFileURL(sibling('aesthetic-library.mjs')).href
)

// 1x1 透明 PNG，字节是真的，读图只看扩展名
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

// ── 一、总览拼图优先 ────────────────────────────────────────

test('★ preview/ 里有 contact_sheet 时它排第一（一张覆盖全部页面）', () => {
  const names = ['page_01.png', 'page_02.png', 'contact_sheet.png', 'page_03.png', 'page_21.png']
  const ordered = orderPreviewNames(names)
  assert.equal(ordered[0], 'contact_sheet.png', `顺序是：${ordered.join(' ')}`)
})

test('拼图 + 首 + 尾：三个名额的覆盖面最大', () => {
  // 注意选名：`contact_sheet` 的 `c` 本来就排在 `page_*` 的 `p` 前面，
  // 所以「拼图排第一」这个断言在没有重排时也会通过。真正能分辨有没有重排的
  // 是末页——按字母序它排在最后，只有「拼图 + 首 + 尾」才会把它带进来，
  // 所以这一条同时钉住两件事：拼图在，末页也在。
  const names = ['contact_sheet.png', 'p01.png', 'p05.png', 'p12.png', 'p21.png']
  const ordered = orderPreviewNames(names)
  assert.deepEqual(ordered.slice(0, 3), ['contact_sheet.png', 'p01.png', 'p21.png'])
})

test('拼图的几种常见命名都认（大小写、下划线、连字符）', () => {
  for (const name of ['contact_sheet.png', 'Contact-Sheet.jpg', 'contactsheet.png', 'contact sheet.png']) {
    assert.equal(orderPreviewNames(['p01.png', name])[0], name, `没认出 ${name}`)
  }
})

test('没有拼图时保持原顺序——不能因为没拼图就少喂或乱序', () => {
  const names = ['p01.png', 'p02.png', 'p03.png']
  assert.deepEqual(orderPreviewNames(names), names)
})

test('只有一个文件时不会把同名单摆两次', () => {
  const ordered = orderPreviewNames(['contact_sheet.png'])
  assert.deepEqual(ordered, ['contact_sheet.png'])
})

test('脏输入不炸', () => {
  assert.deepEqual(orderPreviewNames([]), [])
  assert.deepEqual(orderPreviewNames(undefined), [])
  assert.deepEqual(orderPreviewNames([1, null, 'a.png']), ['a.png'])
})

test('★ 真的读目录：21 页 + 拼图，喂进去的三张覆盖头、中、尾', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-vision-'))
  try {
    // 流水读的是 cwd/preview，所以图要在 preview/ 下面（见 preview-path.test.mjs）。
    const preview = join(dir, 'preview')
    await mkdir(preview, { recursive: true })
    for (let i = 1; i <= 21; i += 1) {
      await writeFile(join(preview, `page_${String(i).padStart(2, '0')}.png`), PNG)
    }
    await writeFile(join(preview, 'contact_sheet.png'), PNG)
    // previewImageParts 才是流水真正走的那条路。只测 collectPreviewNames 不够：
    // 那测的是「读一个目录时怎么排」，而实测出问题的是「喂给质检的是哪几张」。
    const got = await previewImageParts(dir, 'demo', 3, 4 * 1024 * 1024)
    const names = got.parts.map(part => part.name)
    assert.equal(got.parts.length, 3, got.note)
    assert.ok(names.includes('contact_sheet.png'), `前三张里没有拼图：${names.join(' ')}`)
    // 这一条才是真正的判据。按字母序前 3 张是 contact_sheet / page_01 / page_02
    // ——「c」本来就排在「p」前面，所以拼图那条即使不重排也会通过（假绿灯）。
    // 末页在字母序末尾，只有真的做了「拼图 + 首 + 尾」才会被选进来。
    assert.ok(names.includes('page_21.png'), `末页没被选进来，说明只取了开头几页：${names.join(' ')}`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('★ 反证：不做重排的话，前三张全是开头几页，中段和末页看不到', () => {
  const names = Array.from({ length: 21 }, (_, i) => `page_${String(i + 1).padStart(2, '0')}.png`)
  const naive = [...names].sort().slice(0, 3)
  assert.deepEqual(naive, ['page_01.png', 'page_02.png', 'page_03.png'], '这就是修之前的行为')
  const ordered = orderPreviewNames([...names, 'contact_sheet.png']).slice(0, 3)
  assert.ok(ordered.includes('contact_sheet.png'), '修之后必须带上拼图')
})

// ── 二、采集带上任务语境 ────────────────────────────────────

const REQUIREMENT = [
  '# 需求',
  '',
  '## 要做什么',
  '',
  '给一个非遗漆器展做 20 页的提案，讲清场地、动线、预算。',
  '',
  '- 给甲方评审看，会上一页页过',
  '- 要的气质：克制、材料感，不要科技蓝紫',
  '',
  '## 判据',
  '',
  '- 页数正好 20',
  'check: node -e "process.exit(0)"',
].join('\n')

test('★ 从任务书里摘出目标、受众与气质', () => {
  const brief = aestheticBriefOf(REQUIREMENT)
  assert.match(brief, /这次要做的是/u)
  assert.match(brief, /非遗漆器/u, '目标要是用户自己的原话')
  assert.match(brief, /给谁看/u)
  assert.match(brief, /甲方评审/u)
  assert.match(brief, /要的气/u)
  assert.match(brief, /克制/u)
})

test('标题、判据行、代码围栏不进语境——它们不是「做给谁」', () => {
  const brief = aestheticBriefOf(REQUIREMENT)
  assert.doesNotMatch(brief, /^#/mu)
  assert.doesNotMatch(brief, /check:/u)
  assert.doesNotMatch(brief, /process\.exit/u)
})

test('摘不到就不给，绝不编一段填进去', () => {
  assert.equal(aestheticBriefOf(''), '')
  assert.equal(aestheticBriefOf(undefined), '')
  assert.equal(aestheticBriefOf('# 只有标题\n\n```\ncheck: x\n```'), '')
})

test('★ 语境真的进了采集提示词，并且明确要求贴着它搜', () => {
  const brief = aestheticBriefOf(REQUIREMENT)
  const prompt = SEARCH_RULES('PPT / 演示文稿', 5, '', ['ppt'], CUE_KEYS, brief)
  assert.ok(prompt.includes('甲方评审'), '提示词里没有受众信息')
  assert.match(prompt, /先看这段再动手搜/u)
  assert.match(prompt, /行业和气质从上面那段里取，不要自己编/u)
})

test('不传语境时不输出这一节（旧调用点不受影响）', () => {
  const prompt = SEARCH_RULES('PPT / 演示文稿', 5, '', ['ppt'], CUE_KEYS)
  assert.ok(!prompt.includes('先看这段再动手搜'))
})

test('★ 采集那一处真的把 brief 传给了 SEARCH_RULES（不能只是「函数写好了没人调」）', async () => {
  // 纯函数测试单独立得住，但它证明不了「这个函数被接上了」。这里读源码锚
  // 调用点：aestheticBriefOf( 出现在 readArtifact(ARTIFACT.requirement) 附近，
  // 且 SEARCH_RULES( 的实参里有那个变量。光有函数没人调，实测照样是没修。
  const { readFile } = await import('node:fs/promises')
  const source = await readFile(join(LIVE_DIR, 'runner', 'pipeline.mjs'), 'utf8')
  assert.match(source, /const brief = aestheticBriefOf\(\s*await readArtifact\(/u, '没从 Requirement.md 里摘语境')
  // SEARCH_RULES 的实参跨多行（carrierLabels, want, existing, carrierIds, CUE_KEYS, brief），
  // 所以从调用点往后取一段再找 brief。
  const at = source.indexOf('SEARCH_RULES(')
  assert.ok(at >= 0, '找不到 SEARCH_RULES 的调用')
  const callArgs = source.slice(at, at + 300)
  assert.match(callArgs, /\bbrief\b/u, `SEARCH_RULES 的实参里没有 brief，摘了也没用上：${callArgs.slice(0, 120)}`)
})

// ── 三、视觉锚点：从「找破格」改成「为什么站得住」 ─────────

test('★ 新锚点问视觉中心、色彩情绪、压重方式，不问破格', () => {
  assert.deepEqual(CUE_KEYS, ['focus', 'paletteMood', 'weight', 'whitespace'])
  const prompt = SEARCH_RULES('PPT', 5, '', ['ppt'], CUE_KEYS)
  assert.match(prompt, /`focus`：这是单视觉中心、双中心/u)
  assert.match(prompt, /色相倾向、明度与纯度区间/u)
  assert.match(prompt, /靠什么重锚点压住画面/u)
  // 破格不该出现在新提示词的锚点里
  assert.ok(!prompt.includes('`breakRule`：这个作品最反套路的那一笔'))
  // 但要明确劝它别硬找破格
  assert.match(prompt, /不要为了「有设计感」硬找破格/u)
})

test('老库里的 contrast / breakRule 仍然读得出来，不会被当脏数据扔掉', () => {
  assert.deepEqual(LEGACY_CUE_KEYS, ['contrast', 'breakRule'])
  const cues = normalizeCues({ breakRule: '标题压到图边缘', contrast: '主标题占幅宽 45%' })
  assert.equal(cues.breakRule, '标题压到图边缘')
  assert.equal(cues.contrast, '主标题占幅宽 45%')
})

test('新库只收新键，多出来的字段仍然进不了库', () => {
  const cues = normalizeCues({ focus: '单中心', weight: '右下重块', 随便一个键: '不该进库' })
  assert.deepEqual(Object.keys(cues).sort(), ['focus', 'weight'])
})

test('老条目渲染进上下文时带着旧标签，新条目带新标签', () => {
  const old = describePatterns([{ name: '旧骨架', structure: 'a'.repeat(30), visualCues: { breakRule: '压线' } }])
  assert.match(old, /破格：压线/u, '旧条目的锚点不该消失')
  const fresh = describePatterns([
    { name: '新骨架', structure: 'b'.repeat(30), visualCues: { focus: '单中心', weight: '右下' } },
  ])
  assert.match(fresh, /视觉中心：单中心/u)
  assert.match(fresh, /压重方式：右下/u)
})

test('渲染时不再把「破格」当成本次必须照做的依据', () => {
  const text = describePatterns([{ name: 'x', structure: 'c'.repeat(30), visualCues: { focus: '单中心' } }])
  assert.match(text, /视觉中心」「压重方式」「色彩情绪」/u)
  assert.doesNotMatch(text, /带「留白」「对比」「破格」的条目，那几个数字要照做/u)
})
