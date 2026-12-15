/**
 * 对比度硬算与新一代工艺/反默认风护栏测试（0.17.1）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LIVE_DIR } from './paths.mjs'
import {
  parseHex,
  contrastRatio,
  extractColorPairsFromCss,
  extractColorPairsFromHtml,
  scanProjectContrast,
  formatContrastReport,
} from '../checks/contrast.mjs'
import { CRAFT_ANTI_DEFAULTS, CEILING_QUESTIONS, planNote, buildRules, checkRules } from '../aesthetic.mjs'
import { BUILDER_RULES } from '../prompts/rules.mjs'

test('parseHex 与 contrastRatio 精确计算 WCAG 2.1 对比度', () => {
  assert.deepEqual(parseHex('#fff'), { r: 255, g: 255, b: 255 })
  assert.deepEqual(parseHex('#112233'), { r: 17, g: 34, b: 51 })
  assert.equal(parseHex('rgb(0,0,0)'), null)
  assert.equal(contrastRatio('#000000', '#FFFFFF'), 21)
  assert.equal(contrastRatio('#AAAAAA', '#FFFFFF'), 2.32)
  assert.ok(contrastRatio('#767676', '#FFFFFF') >= 4.5)
  assert.equal(contrastRatio('bad', '#FFFFFF'), null)
})

test('extractColorPairsFromCss 支持 :root 变量、区分大字阈值并跳过注释与渐变', () => {
  const css = `
    :root { --bg: #ffffff; --muted: #aaaaaa; --ink: #1a1a1a; }
    /* .ignored { color: #eee; background: #fff; } */
    .body { color: var(--muted); background-color: var(--bg); }
    .hero { font-size: 28px; color: #888888; background: #ffffff; }
    .grad { color: #ffffff; background: linear-gradient(90deg, #000, #333); }
    .ok { color: var(--ink); background: var(--bg); }
  `
  const pairs = extractColorPairsFromCss(css)
  assert.equal(pairs.length, 3)
  const body = pairs.find(p => p.selector === '.body')
  const hero = pairs.find(p => p.selector === '.hero')
  assert.equal(body.fg, '#AAAAAA')
  assert.equal(body.bg, '#FFFFFF')
  assert.equal(body.threshold, 4.5)
  assert.equal(body.ratio, 2.32)
  assert.equal(hero.threshold, 3.0)
  assert.ok(hero.ratio >= 3.5)
})

test('extractColorPairsFromHtml 同时覆盖 style 标签与内联样式', () => {
  const html = `
    <html><head><style>
      .tag { color: #cccccc; background: #ffffff; }
    </style></head>
    <body><span style="color: #999999; background-color: #ffffff;">x</span></body></html>
  `
  const pairs = extractColorPairsFromHtml(html)
  assert.equal(pairs.length, 2)
  assert.ok(pairs.every(p => p.ratio < 4.5))
})

test('scanProjectContrast 扫描项目并跳过 node_modules，formatContrastReport 输出数字明细', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-contrast-'))
  try {
    await writeFile(
      join(dir, 'app.css'),
      '.bad { color: #AAAAAA; background: #FFFFFF; }\n.good { color: #111111; background: #FFFFFF; }\n',
      'utf8',
    )
    await mkdir(join(dir, 'node_modules', 'pkg'), { recursive: true })
    await writeFile(join(dir, 'node_modules', 'pkg', 'x.css'), '.nm { color: #eee; background: #fff; }\n', 'utf8')
    const result = await scanProjectContrast(dir)
    assert.equal(result.checked, 2)
    assert.equal(result.passed, 1)
    assert.equal(result.failed.length, 1)
    assert.equal(result.failed[0].file, 'app.css')
    assert.equal(result.failed[0].ratio, 2.32)
    const report = formatContrastReport(result)
    assert.match(report, /2\.32:1/u)
    assert.match(report, /#AAAAAA/u)
    assert.match(report, /低于 4\.5:1/u)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('aesthetic.mjs 注入反新一代默认风、Token 契约、三步质检顺序与防改平护栏', () => {
  assert.ok(CRAFT_ANTI_DEFAULTS.length >= 4)
  // 定调三问这一版从 5 条收到 3 条：删掉的「破格点 / 唯一标志性元素」是把口味
  // 写成判死条款的源头（质检照着它开 FAIL，实测一个 21 页 PPT 返工十小时）。
  // 数量本身不是目的，所以这里只钉「不许再膨胀回 5 条」的实质：
  // 三问各管一件事，且都要求写出具体数值而不是形容词。
  assert.equal(CEILING_QUESTIONS.length, 3)
  const plan = planNote(['page'])
  assert.match(plan, /设计 Token 表/u)
  assert.match(plan, /默认风自检/u)
  const build = buildRules(['page'])
  assert.match(build, /伪高级 AI 默认风/u)
  assert.match(build, /One signature element/u)
  assert.match(build, /Remove one accessory/u)
  assert.match(build, /保存更改/u)
  const check = checkRules(['page'])
  // 质检的第一步换成了「30% 缩略图 / 眯眼法审本质」，然后才核物理底线。
  // 原来的「五道镜头」把可读性排第一、把口味排后面但仍带判死，现在整段重排了。
  assert.match(check, /30% 缩略图/u)
  assert.match(check, /眯眼/u)
  assert.match(check, /用数字说话，不用形容词/u)
  assert.match(check, /别把好设计改平/u)
  assert.match(check, /不过度挑刺/u)
  assert.match(check, /本轮保留的亮点/u)
})

test('返工实施提示词带防抹平护栏，流水线质检已接入对比度硬算', async () => {
  assert.match(BUILDER_RULES(1), /本轮保留的亮点/u)
  assert.doesNotMatch(BUILDER_RULES(0), /本轮保留的亮点/u)
  const pipeline = await readFile(join(LIVE_DIR, 'runner', 'pipeline.mjs'), 'utf8')
  assert.match(pipeline, /checks\/contrast\.mjs/u)
  assert.match(pipeline, /contrastNoteOf\(/u)
})
