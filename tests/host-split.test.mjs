/**
 * 报告首页的宿主对照（P3-12）。
 *
 * DSH 和 Codex CLI 在成本和模型目录上的差异很大，报告必须按宿主和
 * spend.estimated 给出一致的说明，不互相打脸。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { sibling } from './paths.mjs'

const { renderMarkdown, renderHtml } = await import(pathToFileURL(sibling('bin/report.mjs')).href + `?t=${Date.now()}`)

function makeEvidence(execution, costExtra = {}) {
  return {
    project: 'host-demo',
    generated_at: '2026-12-09T10:00:00.000Z',
    requirement_met: true,
    requirement_source: { ran: true, command: 'npm test', exit_code: 0, duration_ms: 50 },
    cost_incurred: {
      total_tokens: 2000,
      usd_from_estimated_tokens: 0.002,
      cny_from_estimated_tokens: 0.01,
      ...costExtra,
    },
    retry_count: { total: 0, stage_retries: 0, reworks: 0, rollbacks: 0, stage_calls: 3 },
    files_modified: [],
    remaining_risks: [],
    context: { intent: '测宿主对照', requirement_count: 1, quality_verdict: 'PASS', quality_reasons: [] },
    execution,
  }
}

test('宿主 dsh + 无 usage → 出现「估算」和「4.5–9.9 倍」，且不出现「真账」', () => {
  const ev = makeEvidence({ host: 'dsh', mode: 'safe', usage: null }, { estimated: true })
  const md = renderMarkdown(ev)
  const html = renderHtml(ev)
  for (const out of [md, html]) {
    assert.match(out, /估算/u)
    assert.match(out, /4\.5–9\.9 倍/u)
    assert.match(out, /本机目录/u)
    assert.doesNotMatch(out, /真账/u)
  }
})

test('宿主 codex + 有 usage → 出现「真账」，不出现「本次成本为估算」或「没收到真账」', () => {
  const ev = makeEvidence({
    host: 'codex',
    host_version: 'codex-cli 0.173.0',
    mode: 'safe',
    usage: { input_tokens: 50000, output_tokens: 1200, cached_tokens: 0, turns: 2 },
  })
  const md = renderMarkdown(ev)
  const html = renderHtml(ev)
  for (const out of [md, html]) {
    assert.match(out, /真账/u)
    assert.match(out, /没有模型目录/u)
    assert.doesNotMatch(out, /本次成本为估算/u)
    assert.doesNotMatch(out, /没收到真账/u)
    assert.doesNotMatch(out, /成本是估算的/u)
  }
})

test('宿主 codex + 无 usage → 同时出现 codex/真账 与 估算，以估算为准', () => {
  const ev = makeEvidence({ host: 'codex', mode: 'safe', usage: null }, { estimated: true })
  const md = renderMarkdown(ev)
  const html = renderHtml(ev)
  for (const out of [md, html]) {
    assert.match(out, /说是 codex，但这一轮没收到真账，成本仍是估算/u)
    assert.match(out, /4\.5–9\.9 倍/u)
  }
  assert.match(md, /本次成本为估算，不可当账单/u)
})

test('宿主为空字符串或 undefined → 走 dsh 分支且不崩', () => {
  for (const exec of [{ host: '', usage: null }, { usage: null }, {}]) {
    const ev = makeEvidence(exec)
    const md = renderMarkdown(ev)
    const html = renderHtml(ev)
    assert.match(md, /四阶模型从本机目录里探/u)
    assert.match(html, /四阶模型从本机目录里探/u)
    assert.doesNotMatch(md, /真账/u)
    assert.doesNotMatch(html, /真账/u)
  }
})

test('不认识的宿主 → 给出未确认提示，md 和 html 都转义', () => {
  const ev = makeEvidence({ host: 'other<host>', usage: null })
  const md = renderMarkdown(ev)
  const html = renderHtml(ev)
  assert.match(md, /不认识这个宿主，成本和模型名的情况未确认/u)
  assert.match(html, /不认识这个宿主，成本和模型名的情况未确认/u)
  assert.doesNotMatch(html, /other<host>/u)
})
