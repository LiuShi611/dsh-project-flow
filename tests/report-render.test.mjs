/**
 * 报告渲染：同一份证据包，三种格式。
 *
 * 这一层最容易出的错不是排版，是两件具体的事：
 *   1. 用户写的东西没转义就塞进 HTML —— 意图里一个 <script> 就能把页面搞坏；
 *   2. 老证据包（schema v1）缺字段，渲染直接抛 undefined。
 * 所以套件里一半在验转义和容错。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { sibling } from './paths.mjs'

const mod = await import(pathToFileURL(sibling('bin/report.mjs')).href + `?t=${Date.now()}`)
const { conclusionOf, renderHtml, renderMarkdown, summaryLine } = mod

const BASE = {
  schema_version: 2,
  project: 'demo',
  generated_at: '2026-12-06T09:00:00.000Z',
  requirement_met: false,
  requirement_source: {
    kind: 'external_test',
    command: 'npm test',
    ran: true,
    exit_code: 1,
    duration_ms: 228,
    note: 'exit code 1',
  },
  cost_incurred: {
    input_tokens: 2000,
    output_tokens: 213,
    total_tokens: 2213,
    estimated_usd: 0.0022,
    estimated_cny: 0.02,
    method: 'estimated_from_characters',
    precision_note: '按字符估的',
    budget: {
      limit_usd: 10,
      estimated_usd: 0.0022,
      actual_usd: 0.16,
      enforced_usd: 0.16,
      basis: 'actual',
      exceeded: false,
    },
  },
  retry_count: { total: 1, stage_retries: 0, reworks: 1, rollbacks: 0, stage_calls: 4 },
  files_modified: [{ path: 'src/a.js', change: 'modified', added_lines: 3, deleted_lines: 1, measured: true }],
  remaining_risks: ['没测并发场景'],
  context: {
    intent: '把 add 改成加法',
    requirement_count: 2,
    quality_verdict: 'PASS',
    quality_reasons: ['核过了两条要求'],
    started_at: '2026-12-06T08:55:00.000Z',
  },
  execution: {
    host: 'codex',
    host_version: 'codex-cli 0.173.0-alpha.4.1',
    model: '',
    sandbox: 'workspace-write',
    mode: 'safe',
    usage: {
      input_tokens: 111456,
      output_tokens: 1900,
      cached_tokens: 68736,
      turns: 3,
      source: 'codex.turn.completed',
    },
  },
}

const over = patch => ({ ...BASE, ...patch })

// ── 结论三态 ──────────────────────────────────────────────

test('三态结论各不相同，测试失败那条说清两边对不上', () => {
  const failed = conclusionOf(BASE)
  const ok = conclusionOf(
    over({ requirement_met: true, requirement_source: { ...BASE.requirement_source, exit_code: 0 } }),
  )
  const none = conclusionOf(
    over({
      requirement_source: { ...BASE.requirement_source, ran: false, exit_code: null, note: '没有测试命令' },
    }),
  )
  assert.equal(failed.key, 'test_failed')
  assert.equal(ok.key, 'verified')
  assert.equal(none.key, 'unverified')
  assert.match(failed.text, /退出码 1/u)
  assert.match(none.text, /不覆盖/u)
})

test('没跑外部测试时，结论不能暗示验证过', () => {
  const none = conclusionOf(
    over({
      requirement_source: { ran: false, exit_code: null, note: '没配 testCommand' },
    }),
  )
  assert.doesNotMatch(none.label, /通过|已验证/u)
})

// ── 摘要行 ────────────────────────────────────────────────

test('摘要行带上结论、文件数、返工、真实 token', () => {
  const line = summaryLine(BASE)
  assert.match(line, /demo/u)
  assert.match(line, /测试未通过/u)
  assert.match(line, /改动 1 个文件/u)
  assert.match(line, /返工 1 次/u)
  assert.match(line, /113,356/u)
})

test('没有实报用量时摘要写「未报」，不写 0', () => {
  const line = summaryLine(over({ execution: { host: 'dsh' } }))
  assert.match(line, /未报/u)
  assert.doesNotMatch(line, /token 0/u)
})

// ── Markdown ──────────────────────────────────────────────

test('markdown 里有结论、测试命令、文件、消耗、风险', () => {
  const text = renderMarkdown(BASE)
  assert.match(text, /^# 交付报告：demo/mu)
  assert.match(text, /测试未通过/u)
  assert.match(text, /npm test/u)
  assert.match(text, /src\/a\.js/u)
  assert.match(text, /113,356/u)
  assert.match(text, /没测并发场景/u)
})

test('markdown 算出估算占实报多少', () => {
  // 2213 / 113356 ≈ 2%
  assert.match(renderMarkdown(BASE), /相当于实报的 \*\*2%\*\*/u)
})

test('markdown 里写明预算拿哪一边卡的', () => {
  assert.match(renderMarkdown(BASE), /宿主实报那一侧/u)
})

// ── HTML ──────────────────────────────────────────────────

test('html 是完整单文件：有 doctype、内联样式、不引外部资源', () => {
  const html = renderHtml(BASE)
  assert.match(html, /^<!doctype html>/u)
  assert.match(html, /<style>/u)
  assert.doesNotMatch(html, /<link[^>]+href=/u, '不该引外部样式表')
  assert.doesNotMatch(html, /src="http/u, '不该引外部脚本')
})

test('html 带上结论的样式类，颜色对得上', () => {
  assert.match(renderHtml(BASE), /class="verdict test_failed"/u)
})

test('html 把用户写的内容转义 —— 意图里塞脚本也炸不了页面', () => {
  const html = renderHtml(
    over({
      context: { ...BASE.context, intent: '<script>alert(1)</script> 顺便把 <b>加粗</b> 也测掉' },
    }),
  )
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/u)
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/u)
  assert.match(html, /&lt;b&gt;/u)
})

test('html 转义文件名和风险里的尖括号', () => {
  const html = renderHtml(
    over({
      files_modified: [{ path: 'a<b>.js', change: 'modified', added_lines: 1, deleted_lines: 0, measured: true }],
      remaining_risks: ['<img src=x onerror=alert(1)>'],
    }),
  )
  assert.doesNotMatch(html, /<img src=x onerror/u)
  assert.match(html, /a&lt;b&gt;\.js/u)
})

test('html 里没有外部链接依赖，offline 也能看', () => {
  const html = renderHtml(BASE)
  assert.doesNotMatch(html, /https?:\/\/[^"' ]+\.(css|js)/u)
})

// ── 容错 ──────────────────────────────────────────────────

test('只剩最小字段的老证据包也能渲染，不抛', () => {
  const old = { project: 'old', requirement_met: true, requirement_source: { ran: true, exit_code: 0 } }
  assert.doesNotThrow(() => renderMarkdown(old))
  assert.doesNotThrow(() => renderHtml(old))
  assert.match(renderMarkdown(old), /交付报告：old/u)
})

test('字段类型乱掉也不抛 —— 报告是观察者，不该因为数据脏就崩', () => {
  const messy = {
    project: 'messy',
    requirement_met: 'true',
    requirement_source: { ran: 'yes', exit_code: 'x' },
    cost_incurred: { total_tokens: 'abc', budget: null },
    retry_count: {},
    files_modified: 'not-an-array',
    remaining_risks: 42,
    context: {},
    execution: {},
  }
  assert.doesNotThrow(() => renderMarkdown(messy))
  assert.doesNotThrow(() => renderHtml(messy))
})

test('没有预算记录时明说没有，不编一个上限', () => {
  const text = renderMarkdown(
    over({
      cost_incurred: { ...BASE.cost_incurred, budget: null },
    }),
  )
  assert.doesNotMatch(text, /预算上限/u)
  assert.doesNotMatch(text, /超了/u)
})

// ── 金额来源 ──────────────────────────────────────────────

test('报告里写明金额是折算的，不是宿主账单', () => {
  const text = renderMarkdown(BASE)
  assert.match(text, /token × 插件价目表/u)
  assert.match(text, /不是宿主给的账单/u)
  const html = renderHtml(BASE)
  assert.match(html, /不是宿主给的账单/u)
  assert.doesNotMatch(html, /见宿主账单/u)
})

test('预算那行带出「调用前熔断」的说明', () => {
  const withNote = over({
    cost_incurred: {
      ...BASE.cost_incurred,
      budget: {
        ...BASE.cost_incurred.budget,
        enforcement_note: '调用前熔断：超限后不再起新的子会话，但正在跑的那一轮会跑完，所以实际可能略超上限。',
      },
    },
  })
  assert.match(renderMarkdown(withNote), /正在跑的那一轮会跑完/u)
  assert.match(renderHtml(withNote), /正在跑的那一轮会跑完/u)
})

test('v3 的新字段名能读，结果和旧名一致', () => {
  const v3 = over({
    cost_incurred: {
      total_tokens: 2213,
      usd_from_estimated_tokens: 0.0022,
      cny_from_estimated_tokens: 0.02,
      budget: {
        limit_usd: 10,
        usd_from_estimated_tokens: 0.0022,
        usd_from_actual_tokens: 0.16,
        enforced_usd: 0.16,
        enforced_basis: 'actual',
        exceeded: false,
        enforcement_note: '调用前熔断。',
      },
    },
  })
  const text = renderMarkdown(v3)
  assert.match(text, /\$0\.0022/u)
  assert.match(text, /宿主实报那一侧/u)
  // 旧名那份也该出同样的数
  const legacy = renderMarkdown(BASE)
  assert.match(legacy, /\$0\.0022/u)
  assert.match(legacy, /宿主实报那一侧/u)
})
