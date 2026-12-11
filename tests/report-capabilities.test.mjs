/**
 * 能力清单进报告（P3-10 补完）。
 *
 * 证据包里已经写了 capabilities，但之前 bin/report.mjs 零引用。
 * 这套测试钉住：不可用的要列出来、可用的不吵人、unknown 不能写成不可用、老包和脏数据不崩。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { sibling } from './paths.mjs'

const { renderMarkdown, renderHtml } = await import(pathToFileURL(sibling('bin/report.mjs')).href + `?t=${Date.now()}`)

const BASE = {
  project: 'cap-demo',
  generated_at: '2026-12-09T10:00:00.000Z',
  requirement_met: true,
  requirement_source: { ran: true, command: 'npm test', exit_code: 0, duration_ms: 100 },
  cost_incurred: { total_tokens: 1000, usd_from_estimated_tokens: 0.001, cny_from_estimated_tokens: 0.01 },
  retry_count: { total: 0, stage_retries: 0, reworks: 0, rollbacks: 0, stage_calls: 3 },
  files_modified: [],
  remaining_risks: [],
  context: { intent: '测能力清单', requirement_count: 1, quality_verdict: 'PASS', quality_reasons: [] },
  execution: { host: 'dsh', mode: 'safe', usage: null },
}

test('available 为 false 的条目在 md 和 html 里都列出 consequence', () => {
  const ev = {
    ...BASE,
    capabilities: {
      snapshot: { available: false, consequence: 'git 不可用：快照、回滚、diff 全部降级' },
      cost_actual: { available: true, consequence: '不应该出现' },
    },
  }
  const md = renderMarkdown(ev)
  const html = renderHtml(ev)
  assert.match(md, /## 这份报告能信到什么程度（能力清单）/u)
  assert.match(md, /快照与回滚/u)
  assert.match(md, /git 不可用：快照、回滚、diff 全部降级/u)
  assert.match(html, /这份报告能信到什么程度（能力清单）/u)
  assert.match(html, /git 不可用：快照、回滚、diff 全部降级/u)
  const spendPos = md.indexOf('## 消耗')
  const capPos = md.indexOf('## 这份报告能信到什么程度（能力清单）')
  const reworkPos = md.indexOf('## 返工与回滚')
  assert.ok(spendPos >= 0 && capPos > spendPos && reworkPos > capPos, '能力清单应在消耗之后、返工之前')
})

test('available 为 true 的条目不出现', () => {
  const ev = {
    ...BASE,
    capabilities: {
      snapshot: { available: true, consequence: '快照正常标记不应该出现' },
      cost_actual: { available: false, consequence: '宿主没报真实用量：金额按字符估' },
    },
  }
  const md = renderMarkdown(ev)
  const html = renderHtml(ev)
  assert.doesNotMatch(md, /快照正常标记不应该出现/u)
  assert.doesNotMatch(md, /\*\*快照与回滚\*\*/u)
  assert.doesNotMatch(html, /快照正常标记不应该出现/u)
  assert.match(md, /宿主没报真实用量：金额按字符估/u)
})

test("available 为 'unknown' 要出现，且不能渲染成 false 或「不可用」", () => {
  const ev = {
    ...BASE,
    capabilities: {
      images: { available: 'unknown', consequence: '没探测模型收不收图' },
      custom_probe: { available: 'unknown', consequence: '' },
    },
  }
  const md = renderMarkdown(ev)
  const html = renderHtml(ev)
  assert.match(md, /模型视觉输入/u)
  assert.match(md, /没探测模型收不收图/u)
  assert.match(md, /custom_probe/u)
  assert.match(html, /没探测模型收不收图/u)
  const mdCapSection = md.slice(md.indexOf('## 这份报告能信到什么程度'), md.indexOf('## 返工与回滚'))
  assert.doesNotMatch(mdCapSection, /false|不可用/iu)
  const htmlCapStart = html.indexOf('这份报告能信到什么程度（能力清单）')
  const htmlCapSection = html.slice(htmlCapStart, html.indexOf('</section>', htmlCapStart))
  assert.doesNotMatch(htmlCapSection, /false|不可用/iu)
})

test('证据包里完全没有 capabilities 时提示没记环境能力，且不抛', () => {
  const md = renderMarkdown(BASE)
  const html = renderHtml(BASE)
  assert.match(md, /这份证据包没记环境能力（0\.14\.4 之前生成的）/u)
  assert.match(html, /这份证据包没记环境能力（0\.14\.4 之前生成的）/u)
})

test('capabilities 是字符串 / 数组 / null 或内含非对象时不抛，html 会转义', () => {
  for (const bad of ['oops', ['snapshot'], null, 123, { snapshot: null, weird: 'x' }]) {
    const ev = { ...BASE, capabilities: bad }
    assert.doesNotThrow(() => renderMarkdown(ev))
    assert.doesNotThrow(() => renderHtml(ev))
    assert.match(renderMarkdown(ev), /没记环境能力/u)
  }
  const xss = {
    ...BASE,
    capabilities: {
      '<script>alert(1)</script>': { available: false, consequence: '<img src=x onerror=alert(1)>' },
    },
  }
  const html = renderHtml(xss)
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/u)
  assert.doesNotMatch(html, /<img src=x onerror/u)
  assert.match(html, /&lt;script&gt;/u)
})
