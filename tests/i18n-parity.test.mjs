/**
 * 中英词典的对称性。
 *
 * 这一套只有一条核心断言：**两边的键集合必须完全相等，每条文案的占位符
 * 变量也必须一致。** 少一个键不会报错——用户切到英文后看到的是键名本身
 * （`report.section.test`），像页面坏了；多一个键则是中文里查得到、英文里
 * 查不到的死引用。两种都要在这里拦住。
 *
 * 占位符更隐蔽：`'退出码 {exit}'` 翻成 `'exit {code}'` 不报错，只是那个位置
 * 永远显示 `{code}` 字面量。变量名对不上比漏译更难发现，因为界面不空白、
 * 只是某个数字变成了花括号。
 *
 * 顺带盯两件跟「不能翻」有关的事：机读字段名和枚举值一个字都不许进词典。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { sibling } from './paths.mjs'

const i18n = await import(pathToFileURL(sibling('shared/i18n/index.mjs')).href)
const { DICTIONARIES, LOCALES, keysOf, normalizeLocale, t, translator, varsOf } = i18n

const zh = DICTIONARIES['zh-CN']
const en = DICTIONARIES.en

// ── 一、键集合必须相等 ──────────────────────────────────

test('★ zh-CN 与 en 的键集合完全相等（双向查，不只查一边）', () => {
  const zhKeys = new Set(Object.keys(zh))
  const enKeys = new Set(Object.keys(en))
  const onlyZh = [...zhKeys].filter(key => !enKeys.has(key)).sort()
  const onlyEn = [...enKeys].filter(key => !zhKeys.has(key)).sort()
  // 两个方向都报：只查一边会漏掉「英文多出来的死键」。
  assert.deepEqual(onlyZh, [], `这些键只有中文，切到英文会显示键名本身：\n  ${onlyZh.join('\n  ')}`)
  assert.deepEqual(onlyEn, [], `这些键只有英文，是被删剩的死引用：\n  ${onlyEn.join('\n  ')}`)
})

test('★ 每个键的占位符变量两边一致', () => {
  const problems = []
  for (const key of Object.keys(zh)) {
    const a = varsOf(zh[key]).join(',')
    const b = varsOf(en[key] ?? '').join(',')
    if (a !== b) problems.push(`${key}：中文 [${a}] vs 英文 [${b}]`)
  }
  assert.deepEqual(problems, [], `占位符对不上（那个位置会显示花括号字面量）：\n  ${problems.join('\n  ')}`)
})

test('词典里没有空值', () => {
  for (const [locale, dict] of Object.entries(DICTIONARIES)) {
    const empty = Object.entries(dict)
      .filter(([, value]) => typeof value !== 'string' || value.trim() === '')
      .map(([key]) => key)
    assert.deepEqual(empty, [], `${locale} 里有空文案：${empty.join('、')}`)
  }
})

test('英文词典里不该有整段中文（漏译检查）', () => {
  // 允许出现中文字符的地方只有注释和少数专有名词。文案里成片中文就是漏译。
  const suspects = Object.entries(en)
    .filter(([key, value]) => !key.startsWith('report.html.th') && /[\u4e00-\u9fff]{3,}/u.test(value))
    .map(([key]) => key)
  assert.deepEqual(suspects, [], `英文词典里还有成片中文：${suspects.join('、')}`)
})

test('中文词典里不该有整段英文（反向漏译）', () => {
  // 允许英文词混在中文里（`token`、`PASS`、`git`），但整句英文就是没翻。
  const suspects = Object.entries(zh)
    .filter(([key, value]) => {
      if (key.includes('badge') || key.includes('th.')) return false
      const letters = value.replace(/[^A-Za-z]/gu, '').length
      const chinese = value.replace(/[^\u4e00-\u9fff]/gu, '').length
      return letters > 40 && chinese === 0
    })
    .map(([key]) => key)
  assert.deepEqual(suspects, [], `中文词典里有整句英文：${suspects.join('、')}`)
})

// ── 二、机读的东西不许进词典 ────────────────────────────

test('★ 机读字段名不在词典里（翻译它等于把脚本全弄坏）', () => {
  const machineKeys = [
    'requirement_met',
    'requirement_source',
    'cost_incurred',
    'retry_count',
    'files_modified',
    'remaining_risks',
    'schema_version',
    'verification',
    'outcome',
  ]
  for (const locale of LOCALES) {
    const dict = DICTIONARIES[locale]
    for (const machine of machineKeys) {
      const hit = Object.keys(dict).filter(key => key.includes(machine))
      assert.deepEqual(hit, [], `${locale} 的词典在翻机读字段 ${machine}：${hit.join('、')}`)
    }
  }
})

test('★ 枚举值不在词典里（passed / blocked 是契约不是文案）', () => {
  const enums = ['passed_unverified', 'test_failed', 'blocked', 'stopped']
  for (const locale of LOCALES) {
    const dict = DICTIONARIES[locale]
    const values = Object.values(dict).filter(value => enums.some(item => value.trim() === item))
    assert.deepEqual(values, [], `${locale} 把枚举值当文案翻了：${values.join('、')}`)
  }
})

// ── 三、语言归一化 ─────────────────────────────────────

test('normalizeLocale 认各种写法', () => {
  const cases = {
    'zh-CN': 'zh-CN',
    zh: 'zh-CN',
    'zh-cn': 'zh-CN',
    zh_CN: 'zh-CN',
    中文: 'zh-CN',
    简体中文: 'zh-CN',
    chinese: 'zh-CN',
    en: 'en',
    EN: 'en',
    'en-US': 'en',
    english: 'en',
    英文: 'en',
    ' en ': 'en',
  }
  for (const [input, expected] of Object.entries(cases)) {
    assert.equal(normalizeLocale(input), expected, `「${input}」应该归到 ${expected}`)
  }
})

test('写错的语言值退回中文，不退回英文', () => {
  // 这个插件的用户绝大多数是中文用户；认不出来时给中文，大概率才是他想要的。
  for (const bad of ['', '  ', 'fr', 'ja', 'klingon', undefined, null, 0, {}, []]) {
    assert.equal(normalizeLocale(bad), 'zh-CN', `${JSON.stringify(bad)} 该退回中文`)
  }
})

// ── 四、t() 的行为 ─────────────────────────────────────

test('t() 会替换占位符', () => {
  assert.equal(t('zh-CN', 'report.test.exit', { exit: 0 }), '退出码 **0**。')
  assert.equal(t('en', 'report.test.exit', { exit: 0 }), 'Exit code **0**.')
})

test('没给的占位符原样留着，不变成 undefined', () => {
  // 显示 `{exit}` 能让人看出是漏传了；显示 `undefined` 会以为是数据错了。
  const text = t('zh-CN', 'report.test.exit', {})
  assert.match(text, /\{exit\}/u)
  assert.doesNotMatch(text, /undefined/u)
})

test('查不到的键退回键名本身，不抛也不返回空串', () => {
  // 一条漏译应该让界面难看一点，而不是让整轮跑崩——
  // 报告渲染失败会把已经跑完的活藏起来。
  assert.equal(t('zh-CN', 'nope.not.a.key'), 'nope.not.a.key')
  assert.equal(t('en', 'nope.not.a.key'), 'nope.not.a.key')
})

test('locale 写错时 t() 退回中文，不抛', () => {
  assert.equal(t('fr', 'report.test.exit', { exit: 1 }), '退出码 **1**。')
})

test('translator 绑定语言之后不用每次传', () => {
  const tr = translator('en')
  assert.equal(tr('receipt.badge.passed'), 'PASS')
  assert.equal(translator('zh-CN')('receipt.badge.testFailed'), 'FAIL｜质检过了但测试没过')
})

test('vars 传 null 或省略都不炸', () => {
  assert.equal(typeof t('zh-CN', 'report.test.exit'), 'string')
  assert.equal(typeof t('zh-CN', 'report.test.exit', null), 'string')
})

// ── 五、辅助函数 ───────────────────────────────────────

test('keysOf 返回排序后的键，两个语言长度一致', () => {
  const a = keysOf('zh-CN')
  const b = keysOf('en')
  assert.equal(a.length, b.length)
  assert.deepEqual(a, [...a].sort(), 'keysOf 应该排好序')
})

test('varsOf 去重并排序', () => {
  assert.deepEqual(varsOf('{b} {a} {b}'), ['a', 'b'])
  assert.deepEqual(varsOf('没有占位符'), [])
  assert.deepEqual(varsOf(undefined), [])
})

// ── 六、规模合理 ───────────────────────────────────────

test('词典至少覆盖了报告与账单的核心段落', () => {
  // 防的是「加了个 i18n 目录但只放了两条」这种半成品。
  const required = [
    'report.section.test',
    'report.section.files',
    'report.section.spend',
    'report.spend.estimatedWarning',
    'receipt.line.test',
    'receipt.line.next',
    'receipt.next.testFailed',
    'conclusion.verified.label',
  ]
  for (const key of required) {
    assert.ok(Object.hasOwn(zh, key), `缺核心键 ${key}`)
    assert.ok(Object.hasOwn(en, key), `英文缺核心键 ${key}`)
  }
  assert.ok(Object.keys(zh).length >= 80, `键太少（${Object.keys(zh).length}），像是半成品`)
})
