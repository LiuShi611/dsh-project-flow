/**
 * 质检判词的解析：必须按词边界，不能用子串。
 *
 * 现状（修之前实测）：模型没按 JSON 回的时候，插件从正文里找判词，
 * 用的是 `upper.lastIndexOf('PASS')` / `lastIndexOf('FAIL')`。
 *
 *   「这套东西 BYPASS 不了。结论：PASSED 全部用例。」 → 解析成 PASS
 *   「明确写着 FAILURE 的情形。」                      → 解析成 FAIL
 *   「这是 PASSPORT 检查。」                            → 解析成 PASS
 *
 * BYPASS 里的 PASS、PASSED 里的 PASS、FAILURE 里的 FAIL 都是别的词的一部分，
 * 却被当成了判词。后果是不对称的：误判成 PASS 就是假通过（放走了没做完的活），
 * 误判成 FAIL 只是白返工一轮。两种都不能留。
 *
 * 第二条规则同样重要：**gate 说 FAIL 时，正文里的任何判词都不能翻盘。**
 * 命令的退出码是硬结论，模型在正文里写一遍 PASS 不该把它盖掉——那正是
 * 「退出码决定结论」这个承诺的落点。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { sibling } from './paths.mjs'

const mod = await import(pathToFileURL(sibling('runner/verdict.mjs')).href + `?t=${Date.now()}`)
const { parseVerdict, resolveVerdict } = mod

// ── 一、子串不能算判词 ────────────────────────────────────

test('BYPASS / PASSED / PASSPORT 不算 PASS', () => {
  for (const text of [
    '这套东西 BYPASS 不了。',
    '结论：PASSED 全部用例。',
    '这是 PASSPORT 检查。',
    'password 字段为空',
  ]) {
    const got = parseVerdict(text)
    assert.notEqual(got, 'PASS', `「${text}」被解析成 PASS`)
  }
})

test('FAILURE / FAILED / FAILOVER 不算 FAIL（但也别被误读成 PASS）', () => {
  for (const text of ['明确写着 FAILURE 的情形。', 'FAILED 三次。', 'failover 已切换。', 'prefailure 阶段']) {
    const got = parseVerdict(text)
    assert.notEqual(got, 'FAIL', `「${text}」被解析成 FAIL`)
  }
})

test('中英混排里的裸判词仍然认得出（这是它的用处）', () => {
  assert.equal(parseVerdict('核完了，PASS'), 'PASS')
  assert.equal(parseVerdict('结论：FAIL'), 'FAIL')
  assert.equal(parseVerdict('PASS 吧'), 'PASS')
  assert.equal(parseVerdict('（FAIL）'), 'FAIL')
  assert.equal(parseVerdict('**PASS**'), 'PASS')
  assert.equal(parseVerdict('`PASS`'), 'PASS')
})

test('大小写不敏感，但仍然是完整词', () => {
  assert.equal(parseVerdict('pass'), 'PASS')
  assert.equal(parseVerdict('Fail'), 'FAIL')
  assert.equal(parseVerdict('bypass'), undefined)
})

test('取最后出现的那个判词（结论通常写在末尾）', () => {
  assert.equal(parseVerdict('先写了 PASS，复核之后改成 FAIL'), 'FAIL')
  assert.equal(parseVerdict('先写了 FAIL，修完之后 PASS'), 'PASS')
})

test('一个判词都没有时返回 undefined，不猜', () => {
  for (const text of ['', '都没问题', 'BYPASS', 'FAILURE PASSAGE PASSED']) {
    assert.equal(parseVerdict(text), undefined, `「${text}」不该给出结论`)
  }
  assert.equal(parseVerdict(undefined), undefined)
  assert.equal(parseVerdict(null), undefined)
})

// ── 二、gate 说 FAIL 时，正文判词不能翻盘 ──────────────────

test('gate 判 FAIL：正文写 PASS 也不能翻成 PASS', () => {
  const out = resolveVerdict({
    raw: '',
    text: '我逐条核过了，结论 PASS。',
    gateVerdict: 'FAIL',
    gateActive: true,
    failedCount: 2,
  })
  assert.equal(out.passed, false, 'gate 说 FAIL，正文的 PASS 把结论翻了')
  assert.match(out.verdict, /FAIL/u)
})

test('gate 判 FAIL：正文连判词都没有也照样 FAIL', () => {
  const out = resolveVerdict({ raw: '', text: '都挺好', gateVerdict: 'FAIL', gateActive: true, failedCount: 1 })
  assert.equal(out.passed, false)
  assert.match(out.verdict, /FAIL/u)
})

test('gate 判 PASS：正常读正文判词', () => {
  const pass = resolveVerdict({ raw: '', text: '结论 PASS', gateVerdict: 'PASS', gateActive: true, failedCount: 0 })
  assert.equal(pass.passed, true)
  const fail = resolveVerdict({ raw: '', text: '结论 FAIL', gateVerdict: 'PASS', gateActive: true, failedCount: 0 })
  assert.equal(fail.passed, false)
})

test('gate 没启用（无 check 且 allowUnverified）：正文判词说了算', () => {
  const out = resolveVerdict({
    raw: '',
    text: '结论 PASS',
    gateVerdict: 'UNVERIFIED',
    gateActive: false,
    failedCount: 0,
  })
  assert.equal(out.passed, true, '没有判据、又选了放行，就该按模型说的走')
})

test('raw 是 JSON 给的判词时直接用，不回正文找', () => {
  const out = resolveVerdict({
    raw: 'FAIL',
    text: '正文里写着 PASS',
    gateVerdict: 'PASS',
    gateActive: true,
    failedCount: 0,
  })
  assert.equal(out.passed, false, 'JSON 说 FAIL 就把正文的 PASS 覆盖了')
  assert.equal(out.raw, 'FAIL')
})

// ── 三、判词要能被报告直接印出来 ──────────────────────────

test('没给判词时 verdict 文案说明「没给出判词」，不是空串', () => {
  const out = resolveVerdict({
    raw: '',
    text: '一段没有判词的话',
    gateVerdict: 'PASS',
    gateActive: true,
    failedCount: 0,
  })
  assert.equal(out.passed, false)
  assert.equal(out.raw, '')
  assert.match(out.verdict, /没说|没给出|没有判词/u)
})

test('gate 判 FAIL 时 verdict 里带上未过的条数', () => {
  const out = resolveVerdict({ raw: 'PASS', text: '', gateVerdict: 'FAIL', gateActive: true, failedCount: 3 })
  assert.match(out.verdict, /3/u, `判词里没写未过几条：${out.verdict}`)
})

// ── 四、词边界在中文标点旁边也要成立 ──────────────────────

test('中文标点紧贴判词时仍然是完整词', () => {
  assert.equal(parseVerdict('结论：PASS。'), 'PASS')
  assert.equal(parseVerdict('结论：FAIL，返工。'), 'FAIL')
  assert.equal(parseVerdict('判定「PASS」'), 'PASS')
  assert.equal(parseVerdict('【FAIL】'), 'FAIL')
})
