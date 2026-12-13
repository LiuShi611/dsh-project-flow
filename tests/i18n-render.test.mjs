/**
 * 报告与账单的双语渲染。
 *
 * 词典对称性由 `i18n-parity.test.mjs` 守着，这一套看的是另一半：
 * **同一份数据，换 locale 之后渲染出来的东西确实换了一套措辞，
 * 而所有数字、路径、机读字段一个字都没变。**
 *
 * 第二条比第一条重要。翻译改动最容易犯的错是「顺手把某个值也改了」——
 * 比如把 `exit 1` 翻成「退出码一」，或者把 `requirement_met` 的键名
 * 一起改了。那种错不会让界面空白，只会让对账对不上。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { sibling } from './paths.mjs'

const report = await import(pathToFileURL(sibling('bin/report.mjs')).href + `?t=${Date.now()}`)
const receipt = await import(pathToFileURL(sibling('bin/receipt.mjs')).href + `?t=${Date.now()}`)

const { renderMarkdown, renderHtml, conclusionOf, summaryLine, hostNoteOf } = report
const { report: receiptOf, badgeOf, nextStepOf, verificationLine, filesLine, exitCodeOf } = receipt

/** 一份「测试挂了」的证据包：三态里最需要说清的那一种。 */
const EVIDENCE = {
  schema_version: '3',
  generated_at: '2026-12-10T02:00:00.000Z',
  project: 'demo',
  requirement_met: false,
  requirement_source: {
    kind: 'external_test',
    command: 'node --test',
    ran: true,
    exit_code: 1,
    duration_ms: 1840,
    note: 'exit code 1',
  },
  cost_incurred: {
    total_tokens: 45231,
    usd_from_estimated_tokens: 0.12,
    cny_from_estimated_tokens: 0.84,
    estimated: true,
  },
  retry_count: { total: 1, stage_retries: 0, stage_calls: 4, reworks: 1, rollbacks: 0 },
  files_modified: [{ path: 'src/add.js', change: 'modified', added_lines: 3, deleted_lines: 1 }],
  files_summary: { count: 1, added_lines: 3, deleted_lines: 1 },
  remaining_risks: ['没测并发场景'],
  context: {
    intent: '把 add 改成加法',
    requirement_count: 2,
    quality_verdict: 'PASS',
    quality_reasons: ['两处都改了'],
    started_at: '2026-12-10T01:50:00.000Z',
  },
  execution: { host: 'dsh', host_version: '0.14.4', model: 'x', sandbox: 'workspace-write', mode: 'safe', usage: null },
  capabilities: {
    snapshot: { available: true, consequence: '快照可用，回滚能退回去' },
    cost_actual: { available: false, consequence: '宿主没报真实用量，金额是估的' },
  },
}

const RESULT = {
  outcome: 'test_failed',
  stage: 4,
  rework: 1,
  verdict: 'FAIL（断言未过 1 条）',
  assertions: { requirements: { total: 2, passed: 1 }, checks: { total: 2, passed: 1, failed: 1, unverified: 0 } },
  test: { command: 'node --test', ran: true, exitCode: 1, reason: 'exit code 1' },
  evidence: '/tmp/ev.json',
  issues: ['第 2 条判据没过'],
  note: '返工 1 次后仍没过。',
}

// ── 一、两种语言确实给出两套措辞 ────────────────────────

test('★ 同一份数据，中英各显一套措辞', () => {
  const zh = renderMarkdown(EVIDENCE, { locale: 'zh-CN' })
  const en = renderMarkdown(EVIDENCE, { locale: 'en' })
  assert.notEqual(zh, en, '两种语言渲染出同一份内容，说明 locale 根本没生效')
  assert.match(zh, /交付报告/u)
  assert.match(en, /Delivery report/u)
  assert.match(zh, /## 外部测试/u)
  assert.match(en, /## External test/u)
})

test('HTML 的 lang 属性跟着 locale 走', () => {
  // 阅读器、拼写检查、无障碍工具都靠这个属性决定用哪套断词规则。
  assert.match(renderHtml(EVIDENCE, { locale: 'zh-CN' }), /<html lang="zh-CN">/u)
  assert.match(renderHtml(EVIDENCE, { locale: 'en' }), /<html lang="en">/u)
})

test('账单也换措辞', () => {
  const zh = receiptOf(RESULT, { locale: 'zh-CN' })
  const en = receiptOf(RESULT, { locale: 'en' })
  assert.match(zh, /停在第 4 阶/u)
  assert.match(en, /stopped at stage 4/u)
  assert.match(zh, /下一步：/u)
  assert.match(en, /^Next: /mu)
})

// ── 二、数字和值一个字都不许变 ──────────────────────────

test('★ 数字、退出码、路径两种语言完全一致', () => {
  const zh = renderMarkdown(EVIDENCE, { locale: 'zh-CN' })
  const en = renderMarkdown(EVIDENCE, { locale: 'en' })
  for (const needle of ['45,231', 'src/add.js', 'node --test', '/tmp/ev.json', '0.12', '0.84']) {
    // `/tmp/ev.json` 只在账单里出现，markdown 里没有——那两个单独验。
    if (needle === '/tmp/ev.json') continue
    assert.ok(zh.includes(needle), `中文版丢了 ${needle}`)
    assert.ok(en.includes(needle), `英文版丢了 ${needle}`)
  }
  // 退出码两边都得是 1，不能翻成「一」。
  assert.match(zh, /退出码 \*\*1\*\*/u)
  assert.match(en, /Exit code \*\*1\*\*/u)
})

test('★ 机读字段名不进渲染结果', () => {
  // 渲染的是给人看的东西。出现 `requirement_met` 这种键名说明有人把
  // 数据对象直接拼进去了，那是 bug 不是翻译。
  for (const locale of ['zh-CN', 'en']) {
    const md = renderMarkdown(EVIDENCE, { locale })
    for (const machine of ['requirement_met', 'requirement_source', 'cost_incurred', 'retry_count']) {
      assert.doesNotMatch(md, new RegExp(machine), `${locale} 的 markdown 里出现了机读字段名 ${machine}`)
    }
  }
})

test('退出码的计算完全不受 locale 影响', () => {
  // 这条是护栏：翻译改动最怕顺手把「哪个状态算成功」也动了。
  for (const locale of ['zh-CN', 'en']) {
    assert.equal(exitCodeOf({ outcome: 'passed' }, { locale }), 0)
    assert.equal(exitCodeOf({ outcome: 'passed_unverified' }, { locale }), 1)
    assert.equal(exitCodeOf({ outcome: 'passed_unverified' }, { locale, strict: false }), 0)
    assert.equal(exitCodeOf({ outcome: 'test_failed' }, { locale }), 1)
  }
})

test('结论的内部 key 两种语言相同（样式类靠它）', () => {
  // key 决定 `<div class="verdict test_failed">`，改了 CSS 就失效。
  for (const locale of ['zh-CN', 'en']) {
    assert.equal(conclusionOf(EVIDENCE, { locale }).key, 'test_failed')
    assert.equal(conclusionOf({ ...EVIDENCE, requirement_met: true }, { locale }).key, 'verified')
    assert.equal(conclusionOf({ ...EVIDENCE, requirement_source: { ran: false } }, { locale }).key, 'unverified')
  }
})

// ── 三、三态在两语言里都说得清 ──────────────────────────

test('三种结论的中英标签互不相同', () => {
  const verified = { ...EVIDENCE, requirement_met: true }
  const unverified = { ...EVIDENCE, requirement_source: { ...EVIDENCE.requirement_source, ran: false } }
  for (const locale of ['zh-CN', 'en']) {
    const a = conclusionOf(verified, { locale }).label
    const b = conclusionOf(EVIDENCE, { locale }).label
    const c = conclusionOf(unverified, { locale }).label
    assert.equal(new Set([a, b, c]).size, 3, `${locale} 里三种结论有重名：${a} / ${b} / ${c}`)
  }
})

test('★ 英文里「过但没验」也不许写成干净的 PASS', () => {
  // 这是整套三态验收的承诺，换语言不能打折。
  const badge = badgeOf('passed_unverified', { locale: 'en', strict: false })
  assert.match(badge, /not verified/u, `英文抬头没说清没验：${badge}`)
  assert.doesNotMatch(badge, /^PASS$/u)
})

test('英文下一步与中文下一步说的是同一件事', () => {
  // 不比字面，比「都提到了关键动作」。
  const zh = nextStepOf('test_failed', { locale: 'zh-CN' })
  const en = nextStepOf('test_failed', { locale: 'en' })
  for (const text of [zh, en]) {
    assert.match(text, /测试|test/iu)
  }
  assert.ok(zh.length > 20 && en.length > 20, '下一步不该只有一句话的开头')
})

// ── 四、默认值与兜底 ───────────────────────────────────

test('不给 locale 时默认中文（老调用方不用改）', () => {
  assert.match(renderMarkdown(EVIDENCE), /交付报告/u)
  assert.match(receiptOf(RESULT), /停在第 4 阶/u)
})

test('locale 写错时退回中文，不抛', () => {
  assert.doesNotThrow(() => renderMarkdown(EVIDENCE, { locale: 'fr' }))
  assert.match(renderMarkdown(EVIDENCE, { locale: 'fr' }), /交付报告/u)
})

test('脏数据在两种语言下都不抛', () => {
  for (const bad of [{}, { project: 'x' }, { files_modified: 'oops' }, null, undefined]) {
    for (const locale of ['zh-CN', 'en']) {
      assert.doesNotThrow(() => renderMarkdown(bad, { locale }), `${locale} 在脏数据上抛了`)
      assert.doesNotThrow(() => renderHtml(bad, { locale }))
    }
  }
})

test('没有实报用量时两语言都写「未报」，不写 0', () => {
  assert.match(renderMarkdown(EVIDENCE, { locale: 'zh-CN' }), /未报/u)
  assert.match(renderMarkdown(EVIDENCE, { locale: 'en' }), /not reported/u)
  for (const locale of ['zh-CN', 'en']) {
    assert.doesNotMatch(summaryLine(EVIDENCE, { locale }), /token 0\b|\b0 token/u)
  }
})

test('宿主说明两语言都提「不是账单」这件事', () => {
  const spend = { estimated: true }
  const zh = hostNoteOf({ host: 'dsh' }, spend, 'zh-CN')
  const en = hostNoteOf({ host: 'dsh' }, spend, 'en')
  assert.match(zh, /估算/u)
  assert.match(en, /estimated/u)
})

test('账单：改动文件的口径在两语言里都写明', () => {
  assert.match(filesLine({ files: 3, filesFromRun: true }, { locale: 'zh-CN' }), /这轮/u)
  assert.match(filesLine({ files: 3, filesFromRun: true }, { locale: 'en' }), /this run/u)
  assert.match(filesLine({ files: 3 }, { locale: 'en' }), /never reached acceptance/u)
})

test('账单：测试没跑起来时两语言都不写「通过」', () => {
  const notRun = { ...RESULT, test: { ran: false, reason: 'no testCommand' } }
  for (const locale of ['zh-CN', 'en']) {
    const line = verificationLine(notRun, { locale })
    assert.doesNotMatch(line, /通过|passed/iu, `${locale}：${line}`)
  }
})
