/**
 * flow report —— 把 Completion_Evidence.json 渲染成人能读的东西。
 *
 * 为什么要有这个
 * ──────────────
 * 证据包对机器很好，对人不友好：一份一百多行的 JSON，评审要自己找「测试跑了没」
 * 「花了多少」「返工几次」。现场演示时打开一个 JSON 文件，说服力等于零。
 *
 * 三种格式同一份数据：
 *   md    贴进 issue / PR / 文档
 *   html  单文件，双击就开，样式内联，不依赖网络
 *   json  原样输出，给脚本用
 *
 * 这里只读证据包和 state.json，不改任何东西——报告是观察者，不是执行者。
 *
 * 双语：**给人看的文案全部走 `shared/i18n/`，机读的字段一个都不翻**。
 * `Completion_Evidence.json` 的键名、`QA_Report.md` 的 front-matter、`passed`
 * / `blocked` 这些枚举值，翻译了就等于把下游脚本全弄坏。所以这里只换措辞，
 * 不动数据形状——每个函数多收一个 `meta.locale`，缺省中文。
 */
import { normalizeLocale, t } from '../shared/i18n/index.mjs'

/** HTML 转义。报告里会出现用户写的意图和要求，一律当纯文本处理。 */
function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** 数字加千分位。token 动辄六位数，不加分隔看不出来量级。 */
function num(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  return value.toLocaleString('en-US')
}

/** 金额。美元保留四位，人民币两位——本来就都是估的，位数再多是假精确。 */
function usd(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  return `$${value.toFixed(4)}`
}

function cny(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  return `¥${value.toFixed(2)}`
}

/**
 * 结论那一句。
 *
 * 和 CLI 账单同一套措辞：三态各自说清，别让人把「过但没验」读成「验证通过」。
 */
export function conclusionOf(evidence, meta = {}) {
  const locale = normalizeLocale(meta.locale)
  const key = conclusionKeyOf(evidence)
  const exit = evidence?.requirement_source?.exit_code
  return {
    key,
    label: t(locale, `conclusion.${KEY_TO_NAME[key]}.label`),
    text: t(locale, `conclusion.${KEY_TO_NAME[key]}.text`, { exit }),
  }
}

/** 三态的内部 key → 词典后缀。分开写是为了让键名不会拼错。 */
const KEY_TO_NAME = { verified: 'verified', test_failed: 'testFailed', unverified: 'unverified' }

/**
 * 这一轮属于三态里的哪一种。纯判定，不带文案——翻译和判定分开，
 * 免得以后加一门语言还要动判断逻辑。
 */
function conclusionKeyOf(evidence) {
  const met = evidence?.requirement_met === true
  const ran = evidence?.requirement_source?.ran === true
  if (!ran) return 'unverified'
  return met ? 'verified' : 'test_failed'
}

/** 一行摘要，给「复制」用，也贴得进提交信息。 */
export function summaryLine(evidence, meta = {}) {
  const locale = normalizeLocale(meta.locale)
  const c = conclusionOf(evidence, meta)
  const files = Array.isArray(evidence?.files_modified) ? evidence.files_modified.length : 0
  const rework = evidence?.retry_count?.reworks ?? 0
  const usage = evidence?.execution?.usage
  const tokens =
    usage === null || usage === undefined
      ? t(locale, 'common.notReported')
      : num((usage.input_tokens ?? 0) + (usage.output_tokens ?? 0))
  return t(locale, 'report.summary', {
    project: evidence?.project ?? t(locale, 'common.unknownProject'),
    label: c.label,
    files,
    rework,
    tokens,
  })
}

/** 外部测试那一段。 */
function testOf(evidence) {
  const src = evidence?.requirement_source ?? {}
  return {
    ran: src.ran === true,
    command: typeof src.command === 'string' && src.command !== '' ? src.command : '',
    exit: src.exit_code ?? null,
    durationMs: src.duration_ms ?? null,
    note: typeof src.note === 'string' ? src.note : '',
  }
}

/**
 * 消耗那一段：估算、实报、预算三件事分开说。
 *
 * 字段名读两套：v3 起叫 usd_from_estimated_tokens（说清了金额是折算的），
 * v2 那份叫 estimated_usd。旧文件也得能渲染——报告是观察者，不该要求
 * 调用方先把历史证据升级一遍。
 *
 * 输出形状统一成 camelCase，模板只认这一套，免得每个分支各写一遍兼容。
 */
function moneyOf(cost, key, legacy) {
  const value = cost?.[key] ?? cost?.[legacy]
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function budgetOf(cost) {
  const raw = cost?.budget
  if (raw === null || raw === undefined || typeof raw !== 'object') return null
  const actualRaw = raw.usd_from_actual_tokens ?? raw.actual_usd
  const num = value => (typeof value === 'number' && Number.isFinite(value) ? value : null)
  return {
    limitUsd: num(raw.limit_usd),
    estimatedUsd: num(raw.usd_from_estimated_tokens ?? raw.estimated_usd),
    actualUsd: actualRaw === null || actualRaw === undefined ? null : num(actualRaw),
    enforcedUsd: num(raw.enforced_usd),
    basis:
      typeof raw.enforced_basis === 'string'
        ? raw.enforced_basis
        : typeof raw.basis === 'string'
          ? raw.basis
          : 'estimated',
    exceeded: raw.exceeded === true,
    enforcementNote: typeof raw.enforcement_note === 'string' ? raw.enforcement_note : '',
  }
}

function spendOf(evidence) {
  const cost = evidence?.cost_incurred ?? {}
  const usage = evidence?.execution?.usage ?? null
  return {
    estimatedTokens: typeof cost.total_tokens === 'number' ? cost.total_tokens : null,
    estimatedUsd: moneyOf(cost, 'usd_from_estimated_tokens', 'estimated_usd'),
    estimatedCny: moneyOf(cost, 'cny_from_estimated_tokens', 'estimated_cny'),
    actualTokens: usage === null ? null : (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0),
    cachedTokens: usage === null ? null : (usage.cached_tokens ?? 0),
    turns: usage === null ? null : (usage.turns ?? 0),
    // v3 起 cost_incurred 里带 estimated: true（宿主没报真账）。旧证据没这个字段，
    // 用「没有 usage」兜底判断——效果一样：没实报就是估的。
    estimated: cost.estimated === true || usage === null,
    budget: budgetOf(cost),
  }
}

const CAPABILITY_LABELS = {
  snapshot: '快照与回滚',
  cost_actual: '宿主真实用量',
  images: '模型视觉输入',
  models: '模型目录',
  desktop: '桌面预览',
}

function capabilityLabel(key) {
  return CAPABILITY_LABELS[key] ?? String(key)
}

function capabilitiesOf(evidence) {
  const raw = evidence?.capabilities
  if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) return []
  const items = []
  for (const [key, value] of Object.entries(raw)) {
    if (value === null || value === undefined || typeof value !== 'object' || Array.isArray(value)) continue
    const available = value.available === true ? true : value.available === false ? false : 'unknown'
    const rawConsequence = typeof value.consequence === 'string' ? value.consequence.trim() : ''
    const detail = rawConsequence !== '' ? rawConsequence : available === 'unknown' ? '未探测，状态未知' : '未就绪'
    items.push({ key, label: capabilityLabel(key), available, detail })
  }
  return items
}

function capabilitySummary(evidence) {
  const items = capabilitiesOf(evidence)
  return {
    empty: items.length === 0,
    gaps: items.filter(item => item.available !== true),
  }
}

export function hostNoteOf(exec, spend, locale = 'zh-CN') {
  const host = typeof exec?.host === 'string' ? exec.host.trim().toLowerCase() : ''
  const estimated = spend?.estimated === true
  if (host === '' || host === 'dsh') {
    return [
      t(locale, estimated ? 'report.host.dsh.estimated' : 'report.host.dsh.actual'),
      t(locale, 'report.host.dsh.tail'),
    ].join('；')
  }
  if (host === 'codex') {
    return [
      t(locale, estimated ? 'report.host.codex.estimated' : 'report.host.codex.actual'),
      t(locale, 'report.host.codex.tail'),
    ].join('；')
  }
  return t(locale, 'report.host.unknown.text', {
    cost: t(locale, estimated ? 'report.host.unknown.estimated' : 'report.host.unknown.actual'),
  })
}

// ── Markdown ──────────────────────────────────────────────

export function renderMarkdown(evidence, meta = {}) {
  const locale = normalizeLocale(meta.locale)
  const project = evidence?.project ?? t(locale, 'common.unknownProject')
  const c = conclusionOf(evidence, meta)
  const test = testOf(evidence)
  const spend = spendOf(evidence)
  const files = Array.isArray(evidence?.files_modified) ? evidence.files_modified : []
  const risks = Array.isArray(evidence?.remaining_risks) ? evidence.remaining_risks : []
  const retry = evidence?.retry_count ?? {}
  const exec = evidence?.execution ?? {}
  const dash = t(locale, 'common.dash')
  const lines = []

  lines.push(t(locale, 'report.title', { project }))
  lines.push('')
  lines.push(t(locale, 'report.conclusion', { label: c.label, text: c.text }))
  lines.push('')
  lines.push(`> ${summaryLine(evidence, meta)}`)
  lines.push('')

  lines.push(t(locale, 'report.section.what'))
  lines.push('')
  const intent = evidence?.context?.intent
  if (typeof intent === 'string' && intent.trim() !== '') lines.push(intent.trim())
  else lines.push(t(locale, 'report.intent.missing'))
  lines.push('')
  lines.push(t(locale, 'report.field.generatedAt', { value: evidence?.generated_at ?? dash }))
  lines.push(t(locale, 'report.field.startedAt', { value: evidence?.context?.started_at ?? dash }))
  const hostValue = exec.host === undefined || exec.host === '' ? dash : exec.host
  const hostVersion = exec.host_version === undefined || exec.host_version === '' ? '' : exec.host_version
  lines.push(
    hostVersion === ''
      ? t(locale, 'report.field.host', { value: hostValue })
      : t(locale, 'report.field.hostVersioned', { host: hostValue, version: hostVersion }),
  )
  lines.push(
    t(locale, 'report.field.sandbox', {
      value: exec.sandbox === undefined || exec.sandbox === '' ? dash : exec.sandbox,
    }),
  )
  lines.push(t(locale, 'report.field.mode', { value: exec.mode ?? dash }))
  lines.push(t(locale, 'report.field.hostNote', { value: hostNoteOf(exec, spend, locale) }))
  lines.push('')

  lines.push(t(locale, 'report.section.test'))
  lines.push('')
  if (!test.ran) {
    lines.push(t(locale, 'report.test.notRun', { note: test.note === '' ? '' : test.note }))
    lines.push('')
    lines.push(t(locale, 'report.test.scope'))
  } else {
    lines.push('```')
    lines.push(test.command === '' ? t(locale, 'report.test.noCommand') : test.command)
    lines.push('```')
    lines.push('')
    lines.push(
      typeof test.durationMs === 'number'
        ? t(locale, 'report.test.exitWithTime', { exit: test.exit, ms: num(test.durationMs) })
        : t(locale, 'report.test.exit', { exit: test.exit }),
    )
  }
  lines.push('')

  lines.push(t(locale, 'report.section.files', { count: files.length }))
  lines.push('')
  if (files.length === 0) {
    lines.push(t(locale, 'report.files.empty'))
  } else {
    lines.push(t(locale, 'report.files.header'))
    lines.push('|---|---|---|---|')
    for (const f of files) {
      lines.push(
        t(locale, 'report.files.row', {
          path: String(f.path ?? ''),
          change: f.change ?? dash,
          added: typeof f.added_lines === 'number' ? num(f.added_lines) : dash,
          deleted: typeof f.deleted_lines === 'number' ? num(f.deleted_lines) : dash,
        }),
      )
    }
  }
  lines.push('')

  lines.push(t(locale, 'report.section.requirements'))
  lines.push('')
  const reqCount = evidence?.context?.requirement_count
  lines.push(t(locale, 'report.requirements.count', { count: reqCount === undefined ? dash : reqCount }))
  lines.push(t(locale, 'report.requirements.verdict', { value: evidence?.context?.quality_verdict ?? dash }))
  const reasons = Array.isArray(evidence?.context?.quality_reasons) ? evidence.context.quality_reasons : []
  if (reasons.length > 0) {
    lines.push('')
    // 单独起一行标题：这些是质检「记下来的观察」，不是待办。
    // 混在「要求与判据」下面，读起来像这活还有毛病没修。
    lines.push(t(locale, 'report.requirements.observations'))
    lines.push('')
    for (const reason of reasons.slice(0, 10)) lines.push(`- ${reason}`)
  }
  lines.push('')

  lines.push(t(locale, 'report.section.spend'))
  lines.push('')
  // 首页先把最要紧的那句说了：这条路上成本是估的，不是账单。
  // 实测低估 4.5–9.9 倍（AB-真实账-修正.md / AB-54.1-重算.md），
  // 只写在 precision_note 里等于没说——那是折叠在 JSON 里的小字。
  if (spend.estimated === true) {
    lines.push(t(locale, 'report.spend.estimatedWarning'))
    lines.push('')
  }
  lines.push(t(locale, 'report.spend.header'))
  lines.push('|---|---|---|')
  lines.push(
    t(locale, 'report.spend.actualRow', {
      tokens: spend.actualTokens === null ? t(locale, 'common.notReported') : num(spend.actualTokens),
      cached:
        spend.cachedTokens === null ? '' : t(locale, 'report.spend.actualCached', { cached: num(spend.cachedTokens) }),
    }),
  )
  lines.push(
    t(locale, 'report.spend.estimatedRow', {
      tokens: spend.estimatedTokens === null ? dash : num(spend.estimatedTokens),
      usd: usd(spend.estimatedUsd),
      cny: cny(spend.estimatedCny),
    }),
  )
  lines.push('')
  // 这一句必须写：所有金额都是 token × 价目表折算的，宿主从来没报过钱。
  // 不写的话，那两个数字看起来像账单。
  lines.push(t(locale, 'report.spend.basis'))
  lines.push('')
  if (spend.actualTokens !== null && spend.estimatedTokens !== null && spend.actualTokens > 0) {
    const pct = Math.round((spend.estimatedTokens / spend.actualTokens) * 100)
    lines.push(t(locale, 'report.spend.ratio', { pct }))
    lines.push('')
  }
  if (spend.budget !== null) {
    const b = spend.budget
    lines.push(
      t(locale, 'report.budget.text', {
        limit: usd(b.limitUsd),
        basis: t(locale, b.basis === 'actual' ? 'report.budget.basis.actual' : 'report.budget.basis.estimated'),
        enforced: usd(b.enforcedUsd),
        state: t(locale, b.exceeded === true ? 'report.budget.state.exceeded' : 'report.budget.state.within'),
      }),
    )
    lines.push('')
    lines.push(b.enforcementNote === '' ? t(locale, 'report.budget.note.default') : b.enforcementNote)
    lines.push('')
  }

  const caps = capabilitySummary(evidence)
  lines.push(t(locale, 'report.section.capabilitiesMarkdown'))
  lines.push('')
  if (caps.empty) {
    lines.push(t(locale, 'report.capabilities.empty'))
  } else if (caps.gaps.length === 0) {
    lines.push(t(locale, 'report.capabilities.allReady'))
  } else {
    for (const item of caps.gaps)
      lines.push(t(locale, 'report.capabilities.row', { label: item.label, detail: item.detail }))
  }
  lines.push('')

  lines.push(t(locale, 'report.section.rework'))
  lines.push('')
  lines.push(
    t(locale, 'report.rework.total', {
      total: retry.total ?? 0,
      stages: retry.stage_retries ?? 0,
      reworks: retry.reworks ?? 0,
      rollbacks: retry.rollbacks ?? 0,
    }),
  )
  lines.push(t(locale, 'report.rework.stageCalls', { count: retry.stage_calls ?? 0 }))
  const rollbacks = meta.state?.rollbacks
  lines.push(
    t(locale, 'report.rework.snapshots', {
      value:
        Array.isArray(rollbacks) && rollbacks.length > 0
          ? t(locale, 'report.rework.snapshotsUsed', { count: rollbacks.length })
          : t(locale, 'report.rework.snapshotsNever'),
    }),
  )
  lines.push('')

  lines.push(t(locale, 'report.section.risks', { count: risks.length }))
  lines.push('')
  if (risks.length === 0) lines.push(t(locale, 'report.risks.empty'))
  else for (const risk of risks) lines.push(`- ${risk}`)
  lines.push('')

  return lines.join('\n')
}

// ── HTML ──────────────────────────────────────────────────

const CSS = `
:root {
  --ink: #1c1c1a; --muted: #6b6b63; --line: #dedad2; --paper: #fbfaf7;
  --ok: #1f6f43; --bad: #a12a1e; --warn: #8a5a12;
}
* { box-sizing: border-box; }
body {
  margin: 0; padding: 40px 24px 80px; background: #f2f0ea; color: var(--ink);
  font: 15px/1.65 "Segoe UI", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
}
main { max-width: 860px; margin: 0 auto; background: var(--paper); border: 1px solid var(--line); }
header { padding: 32px 36px 24px; border-bottom: 1px solid var(--line); }
h1 { margin: 0 0 6px; font-size: 22px; letter-spacing: -0.01em; }
.sub { color: var(--muted); font-size: 13px; }
.verdict { display: inline-block; margin-top: 16px; padding: 6px 12px; border-radius: 3px;
  font-size: 13px; font-weight: 600; letter-spacing: 0.02em; }
.verdict.verified { background: #e7f0e9; color: var(--ok); }
.verdict.test_failed { background: #f7e6e3; color: var(--bad); }
.verdict.unverified { background: #f6efdf; color: var(--warn); }
.verdict-note { margin: 10px 0 0; font-size: 14px; }
section { padding: 26px 36px; border-bottom: 1px solid var(--line); }
section:last-child { border-bottom: 0; }
h2 { margin: 0 0 14px; font-size: 14px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--muted); }
p { margin: 0 0 10px; }
.intent { white-space: pre-wrap; }
dl { display: grid; grid-template-columns: 120px 1fr; gap: 7px 16px; margin: 0; font-size: 14px; }
dt { color: var(--muted); }
dd { margin: 0; }
table { width: 100%; border-collapse: collapse; font-size: 14px; }
th { text-align: left; font-weight: 600; color: var(--muted); font-size: 12px;
  text-transform: uppercase; letter-spacing: 0.06em; padding: 0 10px 8px 0; border-bottom: 1px solid var(--line); }
td { padding: 8px 10px 8px 0; border-bottom: 1px solid #eeece6; vertical-align: top; }
td.n, th.n { text-align: right; font-variant-numeric: tabular-nums; }
code { font: 13px/1.5 "Cascadia Mono", Consolas, monospace; background: #eeece6; padding: 1px 5px; border-radius: 2px; }
pre { margin: 0; padding: 12px 14px; background: #eeece6; border-radius: 3px; overflow-x: auto; }
pre code { background: 0; padding: 0; }
ul { margin: 0; padding-left: 20px; }
li { margin-bottom: 6px; }
.muted { color: var(--muted); }
.big { font-size: 26px; font-variant-numeric: tabular-nums; letter-spacing: -0.02em; }
.ratio { color: var(--bad); font-weight: 600; }
.bar { display: flex; gap: 8px; align-items: center; margin-top: 16px; }
button { font: inherit; font-size: 13px; padding: 7px 14px; border: 1px solid var(--line);
  background: #fff; border-radius: 3px; cursor: pointer; }
button:hover { background: #f0eee8; }
.summary { margin-top: 14px; padding: 12px 14px; background: #eeece6; border-radius: 3px;
  font: 13px/1.5 "Cascadia Mono", Consolas, monospace; white-space: pre-wrap; word-break: break-all; display: none; }
.summary.on { display: block; }
footer { padding: 18px 36px; color: var(--muted); font-size: 12px; }
@media print { body { padding: 0; background: #fff; } main { border: 0; } .bar, .summary { display: none !important; } }
@media (max-width: 640px) { body { padding: 16px 12px; } header, section, footer { padding-left: 18px; padding-right: 18px; } dl { grid-template-columns: 1fr; gap: 2px; } dd { margin-bottom: 8px; } }
`.trim()

export function renderHtml(evidence, meta = {}) {
  const locale = normalizeLocale(meta.locale)
  const project = evidence?.project ?? t(locale, 'common.unknownProject')
  const c = conclusionOf(evidence, meta)
  const test = testOf(evidence)
  const spend = spendOf(evidence)
  const files = Array.isArray(evidence?.files_modified) ? evidence.files_modified : []
  const risks = Array.isArray(evidence?.remaining_risks) ? evidence.remaining_risks : []
  const retry = evidence?.retry_count ?? {}
  const exec = evidence?.execution ?? {}
  const intent = typeof evidence?.context?.intent === 'string' ? evidence.context.intent : ''
  const rollbacks = meta.state?.rollbacks
  const summary = summaryLine(evidence, meta)
  const dash = t(locale, 'common.dash')

  const rows = files
    .map(
      f =>
        `<tr><td><code>${esc(f.path)}</code></td><td>${esc(f.change ?? dash)}</td>` +
        `<td class="n">${typeof f.added_lines === 'number' ? num(f.added_lines) : dash}</td>` +
        `<td class="n">${typeof f.deleted_lines === 'number' ? num(f.deleted_lines) : dash}</td></tr>`,
    )
    .join('')

  const testBlock = test.ran
    ? `<pre><code>${esc(test.command === '' ? t(locale, 'report.test.noCommand') : test.command)}</code></pre>` +
      `<p style="margin-top:12px">${esc(
        typeof test.durationMs === 'number'
          ? t(locale, 'report.test.exitWithTime', { exit: test.exit, ms: num(test.durationMs) })
          : t(locale, 'report.test.exit', { exit: test.exit }),
      )}</p>`
    : `<p>${esc(t(locale, 'report.test.notRun', { note: test.note }))}</p>` +
      `<p class="muted">${esc(t(locale, 'report.test.scope'))}</p>`

  const ratio =
    spend.actualTokens !== null && spend.estimatedTokens !== null && spend.actualTokens > 0
      ? `<p>${esc(t(locale, 'report.spend.ratio', { pct: Math.round((spend.estimatedTokens / spend.actualTokens) * 100) }))}</p>`
      : ''

  const budgetLine =
    spend.budget === null
      ? `<p class="muted">${esc(t(locale, 'report.budget.none'))}</p>`
      : `<p>${esc(
          t(locale, 'report.budget.text', {
            limit: usd(spend.budget.limitUsd),
            basis: t(
              locale,
              spend.budget.basis === 'actual' ? 'report.budget.basis.actual' : 'report.budget.basis.estimated',
            ),
            enforced: usd(spend.budget.enforcedUsd),
            state: t(
              locale,
              spend.budget.exceeded === true ? 'report.budget.state.exceeded' : 'report.budget.state.within',
            ),
          }),
        )}</p>` +
        `<p class="muted">${esc(
          spend.budget.enforcementNote === '' ? t(locale, 'report.budget.note.default') : spend.budget.enforcementNote,
        )}</p>`

  const hostNote = hostNoteOf(exec, spend, locale)
  const caps = capabilitySummary(evidence)
  const capBlock = caps.empty
    ? `<p class="muted">${esc(t(locale, 'report.capabilities.empty'))}</p>`
    : caps.gaps.length === 0
      ? `<p class="muted">${esc(t(locale, 'report.capabilities.allReady'))}</p>`
      : `<ul>${caps.gaps
          .map(
            item =>
              `<li>${esc(t(locale, 'report.capabilities.listItem', { label: item.label, detail: item.detail }))}</li>`,
          )
          .join('')}</ul>`

  return `<!doctype html>
<html lang="${locale === 'en' ? 'en' : 'zh-CN'}">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(t(locale, 'report.html.title', { project }))}</title>
<style>${CSS}</style>
<main>
  <header>
    <h1>${esc(project)}</h1>
    <div class="sub">${esc(t(locale, 'report.html.subtitle', { value: evidence?.generated_at ?? dash }))}</div>
    <div class="verdict ${esc(c.key)}">${esc(c.label)}</div>
    <p class="verdict-note">${esc(c.text)}</p>
    <div class="bar">
      <button id="copy" type="button">${esc(t(locale, 'report.html.copy'))}</button>
    </div>
    <div class="summary" id="summary">${esc(summary)}</div>
  </header>

  <section>
    <h2>${esc(t(locale, 'report.html.section.what'))}</h2>
    <p class="intent">${intent.trim() === '' ? `<span class="muted">${esc(t(locale, 'report.intent.missing'))}</span>` : esc(intent.trim())}</p>
    <dl>
      <dt>${esc(t(locale, 'report.html.field.host'))}</dt><dd>${exec.host === undefined || exec.host === '' ? dash : esc(exec.host)}${exec.host_version === undefined || exec.host_version === '' ? '' : ` <span class="muted">${esc(exec.host_version)}</span>`}</dd>
      <dt>${esc(t(locale, 'report.html.field.sandbox'))}</dt><dd>${exec.sandbox === undefined || exec.sandbox === '' ? dash : esc(exec.sandbox)}</dd>
      <dt>${esc(t(locale, 'report.html.field.mode'))}</dt><dd>${esc(exec.mode ?? dash)}</dd>
      <dt>${esc(t(locale, 'report.html.field.startedAt'))}</dt><dd>${esc(evidence?.context?.started_at ?? dash)}</dd>
      <dt>${esc(t(locale, 'report.html.field.hostNote'))}</dt><dd class="muted">${esc(hostNote)}</dd>
    </dl>
  </section>

  <section>
    <h2>${esc(t(locale, 'report.html.section.test'))}</h2>
    ${testBlock}
  </section>

  <section>
    <h2>${esc(t(locale, 'report.html.section.files', { count: files.length }))}</h2>
    ${
      files.length === 0
        ? `<p class="muted">${esc(t(locale, 'report.files.empty'))}</p>`
        : `<table><thead><tr><th>${esc(t(locale, 'report.html.th.file'))}</th><th>${esc(t(locale, 'report.html.th.change'))}</th><th class="n">${esc(t(locale, 'report.html.th.added'))}</th><th class="n">${esc(t(locale, 'report.html.th.deleted'))}</th></tr></thead><tbody>${rows}</tbody></table>`
    }
  </section>

  <section>
    <h2>${esc(t(locale, 'report.html.section.requirements'))}</h2>
    <p>${t(locale, 'report.html.requirements', {
      count: esc(String(evidence?.context?.requirement_count ?? dash)),
      verdict: esc(String(evidence?.context?.quality_verdict ?? dash)),
    })}</p>
  </section>

  <section>
    <h2>${esc(t(locale, 'report.html.section.spend'))}</h2>
    <table>
      <thead><tr><th></th><th class="n">${esc(t(locale, 'report.html.th.tokens'))}</th><th class="n">${esc(t(locale, 'report.html.th.amount'))}</th></tr></thead>
      <tbody>
        <tr><td>${esc(t(locale, 'report.html.row.hostReported'))}</td><td class="n">${spend.actualTokens === null ? `<span class="muted">${esc(t(locale, 'common.notReported'))}</span>` : num(spend.actualTokens)}</td><td class="n muted">${esc(t(locale, 'report.html.hostNoAmount'))}</td></tr>
        ${spend.cachedTokens === null ? '' : `<tr><td class="muted">${esc(t(locale, 'report.html.row.cacheHit'))}</td><td class="n muted">${num(spend.cachedTokens)}</td><td></td></tr>`}
        <tr><td>${esc(t(locale, 'report.html.row.pluginEstimate'))}</td><td class="n">${spend.estimatedTokens === null ? dash : num(spend.estimatedTokens)}</td><td class="n">${usd(spend.estimatedUsd)} / ${cny(spend.estimatedCny)}</td></tr>
      </tbody>
    </table>
    <p class="muted">${esc(t(locale, 'report.spend.basis'))}</p>
    ${ratio}
    ${budgetLine}
  </section>

  <section>
    <h2>${esc(t(locale, 'report.html.section.capabilities'))}</h2>
    ${capBlock}
  </section>

  <section>
    <h2>${esc(t(locale, 'report.html.section.rework'))}</h2>
    <dl>
      <dt>${esc(t(locale, 'report.html.rework.total'))}</dt><dd>${t(locale, 'report.rework.total', {
        total: retry.total ?? 0,
        stages: retry.stage_retries ?? 0,
        reworks: retry.reworks ?? 0,
        rollbacks: retry.rollbacks ?? 0,
      })}</dd>
      <dt>${esc(t(locale, 'report.html.rework.stageCalls'))}</dt><dd>${esc(t(locale, 'report.html.rework.calls', { count: retry.stage_calls ?? 0 }))}</dd>
      <dt>${esc(t(locale, 'report.html.rework.snapshots'))}</dt><dd>${Array.isArray(rollbacks) && rollbacks.length > 0 ? esc(t(locale, 'report.rework.snapshotsUsed', { count: rollbacks.length })) : `<span class="muted">${esc(t(locale, 'report.rework.snapshotsNever'))}</span>`}</dd>
    </dl>
  </section>

  <section>
    <h2>${esc(t(locale, 'report.html.section.risks', { count: risks.length }))}</h2>
    ${risks.length === 0 ? `<p class="muted">${esc(t(locale, 'report.risks.empty'))}</p>` : `<ul>${risks.map(r => `<li>${esc(r)}</li>`).join('')}</ul>`}
  </section>

  <footer>
    ${esc(t(locale, 'report.html.footer'))}
  </footer>
</main>
<script>
var PF_COPY = ${JSON.stringify({
    copy: t(locale, 'report.html.copy'),
    copied: t(locale, 'report.html.copied'),
    fallback: t(locale, 'report.html.copyFallback'),
  })}
document.getElementById('copy').addEventListener('click', async function () {
  var box = document.getElementById('summary')
  var text = box.textContent
  box.classList.add('on')
  try {
    await navigator.clipboard.writeText(text)
    this.textContent = PF_COPY.copied
  } catch (e) {
    // 打开 file:// 时剪贴板 API 常被拒，退回到选中让用户自己按 Ctrl+C
    var range = document.createRange()
    range.selectNodeContents(box)
    var sel = window.getSelection()
    sel.removeAllRanges()
    sel.addRange(range)
    this.textContent = PF_COPY.fallback
  }
  setTimeout(() => { this.textContent = PF_COPY.copy }, 2400)
})
</script>
</html>
`
}
