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
 */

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
  const met = evidence?.requirement_met === true
  const ran = evidence?.requirement_source?.ran === true
  const exit = evidence?.requirement_source?.exit_code
  if (!ran) {
    return {
      key: 'unverified',
      label: '未验证',
      text: '质检和判据都过了，但没有可执行的外部测试——这份报告不覆盖「项目还能不能跑」。',
    }
  }
  if (met) {
    return { key: 'verified', label: '已验证', text: `外部测试真跑过，退出码 ${exit}。` }
  }
  return {
    key: 'test_failed',
    label: '测试未通过',
    text: `质检说按需求做完了，但外部测试退出码 ${exit}——两边对不上，交付前得先看这件事。`,
  }
}

/** 一行摘要，给「复制」用，也贴得进提交信息。 */
export function summaryLine(evidence, meta = {}) {
  const c = conclusionOf(evidence, meta)
  const files = Array.isArray(evidence?.files_modified) ? evidence.files_modified.length : 0
  const rework = evidence?.retry_count?.reworks ?? 0
  const usage = evidence?.execution?.usage
  const tokens = usage === null || usage === undefined
    ? '未报'
    : num((usage.input_tokens ?? 0) + (usage.output_tokens ?? 0))
  return [
    `${evidence?.project ?? '（未知项目）'}：${c.label}`,
    `改动 ${files} 个文件`,
    `返工 ${rework} 次`,
    `真实 token ${tokens}`,
  ].join('｜')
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
    basis: typeof raw.enforced_basis === 'string'
      ? raw.enforced_basis
      : (typeof raw.basis === 'string' ? raw.basis : 'estimated'),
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
    actualTokens: usage === null
      ? null
      : (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0),
    cachedTokens: usage === null ? null : (usage.cached_tokens ?? 0),
    turns: usage === null ? null : (usage.turns ?? 0),
    budget: budgetOf(cost),
  }
}

// ── Markdown ──────────────────────────────────────────────

export function renderMarkdown(evidence, meta = {}) {
  const project = evidence?.project ?? '（未知项目）'
  const c = conclusionOf(evidence, meta)
  const test = testOf(evidence)
  const spend = spendOf(evidence)
  const files = Array.isArray(evidence?.files_modified) ? evidence.files_modified : []
  const risks = Array.isArray(evidence?.remaining_risks) ? evidence.remaining_risks : []
  const retry = evidence?.retry_count ?? {}
  const exec = evidence?.execution ?? {}
  const lines = []

  lines.push(`# 交付报告：${project}`)
  lines.push('')
  lines.push(`**结论：${c.label}** — ${c.text}`)
  lines.push('')
  lines.push(`> ${summaryLine(evidence, meta)}`)
  lines.push('')

  lines.push('## 这是什么')
  lines.push('')
  const intent = evidence?.context?.intent
  if (typeof intent === 'string' && intent.trim() !== '') lines.push(intent.trim())
  else lines.push('（证据包里没记意图）')
  lines.push('')
  lines.push(`- 生成时间：${evidence?.generated_at ?? '—'}`)
  lines.push(`- 开工时间：${evidence?.context?.started_at ?? '—'}`)
  lines.push(`- 宿主：${exec.host === undefined || exec.host === '' ? '—' : exec.host}`
    + `${exec.host_version === undefined || exec.host_version === '' ? '' : `（${exec.host_version}）`}`)
  lines.push(`- 沙箱：${exec.sandbox === undefined || exec.sandbox === '' ? '—' : exec.sandbox}`)
  lines.push(`- 节奏：${exec.mode ?? '—'}`)
  lines.push('')

  lines.push('## 外部测试')
  lines.push('')
  if (!test.ran) {
    lines.push(`**没有跑起来。** ${test.note === '' ? '' : test.note}`)
    lines.push('')
    lines.push('这一份报告不覆盖「项目还能不能跑」，只看要求做到了没有。')
  } else {
    lines.push('```')
    lines.push(test.command === '' ? '（命令没记下来）' : test.command)
    lines.push('```')
    lines.push('')
    lines.push(`退出码 **${test.exit}**${typeof test.durationMs === 'number' ? `，用时 ${num(test.durationMs)} ms` : ''}。`)
  }
  lines.push('')

  lines.push(`## 改动的文件（${files.length} 个）`)
  lines.push('')
  if (files.length === 0) {
    lines.push('（这一轮没记到文件改动）')
  } else {
    lines.push('| 文件 | 变化 | 增 | 删 |')
    lines.push('|---|---|---|---|')
    for (const f of files) {
      const added = typeof f.added_lines === 'number' ? num(f.added_lines) : '—'
      const deleted = typeof f.deleted_lines === 'number' ? num(f.deleted_lines) : '—'
      lines.push(`| \`${String(f.path ?? '')}\` | ${f.change ?? '—'} | ${added} | ${deleted} |`)
    }
  }
  lines.push('')

  lines.push('## 要求与判据')
  lines.push('')
  const reqCount = evidence?.context?.requirement_count
  lines.push(`- 要求 ${reqCount === undefined ? '—' : reqCount} 条`)
  lines.push(`- 质检结论：${evidence?.context?.quality_verdict ?? '—'}`)
  const reasons = Array.isArray(evidence?.context?.quality_reasons) ? evidence.context.quality_reasons : []
  if (reasons.length > 0) {
    lines.push('')
    // 单独起一行标题：这些是质检「记下来的观察」，不是待办。
    // 混在「要求与判据」下面，读起来像这活还有毛病没修。
    lines.push('质检的几条观察：')
    lines.push('')
    for (const reason of reasons.slice(0, 10)) lines.push(`- ${reason}`)
  }
  lines.push('')

  lines.push('## 消耗')
  lines.push('')
  lines.push('| | token | 折算金额 |')
  lines.push('|---|---|---|')
  lines.push(`| 宿主实报 | ${spend.actualTokens === null ? '未报' : num(spend.actualTokens)}`
    + `${spend.cachedTokens === null ? '' : `（缓存命中 ${num(spend.cachedTokens)}）`} | 宿主不报金额 |`)
  lines.push(`| 插件估算 | ${spend.estimatedTokens === null ? '—' : num(spend.estimatedTokens)}`
    + ` | ${usd(spend.estimatedUsd)} / ${cny(spend.estimatedCny)} |`)
  lines.push('')
  // 这一句必须写：所有金额都是 token × 价目表折算的，宿主从来没报过钱。
  // 不写的话，那两个数字看起来像账单。
  lines.push('金额一栏是 **token × 插件价目表** 折算出来的，不是宿主给的账单。'
    + '宿主只报 token 数，收了多少钱它不报。')
  lines.push('')
  if (spend.actualTokens !== null && spend.estimatedTokens !== null && spend.actualTokens > 0) {
    const pct = Math.round((spend.estimatedTokens / spend.actualTokens) * 100)
    lines.push(`估算值只相当于实报的 **${pct}%**——它只数会话正文，不含系统提示词和工具往返。`)
    lines.push('')
  }
  if (spend.budget !== null) {
    const b = spend.budget
    lines.push(`预算上限 ${usd(b.limitUsd)}，熔断时用的是`
      + `${b.basis === 'actual' ? '宿主实报' : '插件估算'}那一侧（${usd(b.enforcedUsd)}）`
      + `${b.exceeded === true ? '，**这一轮超了**' : '，没超'}。`)
    lines.push('')
    lines.push(b.enforcementNote === ''
      ? '这个上限是**调用前**熔断：超了不再起新的子会话，正在跑的那一轮会跑完。'
      : b.enforcementNote)
    lines.push('')
  }

  lines.push('## 返工与回滚')
  lines.push('')
  lines.push(`- 重试合计 ${retry.total ?? 0} 次（阶内 ${retry.stage_retries ?? 0}，返工 ${retry.reworks ?? 0}，回滚 ${retry.rollbacks ?? 0}）`)
  lines.push(`- 每阶调用 ${retry.stage_calls ?? 0} 次子会话`)
  const rollbacks = meta.state?.rollbacks
  lines.push(`- 快照回滚：${Array.isArray(rollbacks) && rollbacks.length > 0 ? `${rollbacks.length} 次` : '没有用过'}`)
  lines.push('')

  lines.push(`## 剩余风险（${risks.length} 条）`)
  lines.push('')
  if (risks.length === 0) lines.push('（没有记录到风险）')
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
  const project = evidence?.project ?? '（未知项目）'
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

  const rows = files.map(f => `<tr><td><code>${esc(f.path)}</code></td><td>${esc(f.change ?? '—')}</td>`
    + `<td class="n">${typeof f.added_lines === 'number' ? num(f.added_lines) : '—'}</td>`
    + `<td class="n">${typeof f.deleted_lines === 'number' ? num(f.deleted_lines) : '—'}</td></tr>`).join('')

  const testBlock = test.ran
    ? `<pre><code>${esc(test.command === '' ? '（命令没记下来）' : test.command)}</code></pre>`
      + `<p style="margin-top:12px">退出码 <strong>${esc(test.exit)}</strong>`
      + `${typeof test.durationMs === 'number' ? `，用时 ${num(test.durationMs)} ms` : ''}。</p>`
    : `<p><strong>没有跑起来。</strong> ${esc(test.note)}</p>`
      + '<p class="muted">这份报告不覆盖「项目还能不能跑」，只看要求做到了没有。</p>'

  const ratio = spend.actualTokens !== null && spend.estimatedTokens !== null && spend.actualTokens > 0
    ? `<p>估算值只相当于实报的 <span class="ratio">${Math.round((spend.estimatedTokens / spend.actualTokens) * 100)}%</span>`
      + '<span class="muted">——它只数会话正文，不含系统提示词和工具往返。</span></p>'
    : ''

  const budgetLine = spend.budget === null
    ? '<p class="muted">证据包里没有预算记录（这一轮没开守护器，或者用的是旧版）。</p>'
    : `<p>预算上限 ${usd(spend.budget.limitUsd)}，熔断时用的是`
      + `<strong>${spend.budget.basis === 'actual' ? '宿主实报' : '插件估算'}</strong>那一侧（${usd(spend.budget.enforcedUsd)}）`
      + `${spend.budget.exceeded === true ? '，<span class="ratio">这一轮超了</span>' : '，没超'}。</p>`
      + `<p class="muted">${esc(spend.budget.enforcementNote === ''
        ? '这个上限是调用前熔断：超了不再起新的子会话，正在跑的那一轮会跑完。'
        : spend.budget.enforcementNote)}</p>`

  return `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>交付报告 · ${esc(project)}</title>
<style>${CSS}</style>
<main>
  <header>
    <h1>${esc(project)}</h1>
    <div class="sub">交付报告 · ${esc(evidence?.generated_at ?? '—')}</div>
    <div class="verdict ${esc(c.key)}">${esc(c.label)}</div>
    <p class="verdict-note">${esc(c.text)}</p>
    <div class="bar">
      <button id="copy" type="button">复制结果摘要</button>
    </div>
    <div class="summary" id="summary">${esc(summary)}</div>
  </header>

  <section>
    <h2>做了什么</h2>
    <p class="intent">${intent.trim() === '' ? '<span class="muted">（证据包里没记意图）</span>' : esc(intent.trim())}</p>
    <dl>
      <dt>宿主</dt><dd>${exec.host === undefined || exec.host === '' ? '—' : esc(exec.host)}${exec.host_version === undefined || exec.host_version === '' ? '' : ` <span class="muted">${esc(exec.host_version)}</span>`}</dd>
      <dt>沙箱</dt><dd>${exec.sandbox === undefined || exec.sandbox === '' ? '—' : esc(exec.sandbox)}</dd>
      <dt>节奏</dt><dd>${esc(exec.mode ?? '—')}</dd>
      <dt>开工时间</dt><dd>${esc(evidence?.context?.started_at ?? '—')}</dd>
    </dl>
  </section>

  <section>
    <h2>外部测试</h2>
    ${testBlock}
  </section>

  <section>
    <h2>改动的文件 · ${files.length} 个</h2>
    ${files.length === 0
    ? '<p class="muted">这一轮没记到文件改动。</p>'
    : `<table><thead><tr><th>文件</th><th>变化</th><th class="n">增</th><th class="n">删</th></tr></thead><tbody>${rows}</tbody></table>`}
  </section>

  <section>
    <h2>要求与判据</h2>
    <p>要求 <strong>${evidence?.context?.requirement_count ?? '—'}</strong> 条　·　质检结论 <strong>${esc(evidence?.context?.quality_verdict ?? '—')}</strong></p>
  </section>

  <section>
    <h2>消耗</h2>
    <table>
      <thead><tr><th></th><th class="n">token</th><th class="n">折算金额</th></tr></thead>
      <tbody>
        <tr><td>宿主实报</td><td class="n">${spend.actualTokens === null ? '<span class="muted">未报</span>' : num(spend.actualTokens)}</td><td class="n muted">宿主不报金额</td></tr>
        ${spend.cachedTokens === null ? '' : `<tr><td class="muted">　其中缓存命中</td><td class="n muted">${num(spend.cachedTokens)}</td><td></td></tr>`}
        <tr><td>插件估算</td><td class="n">${spend.estimatedTokens === null ? '—' : num(spend.estimatedTokens)}</td><td class="n">${usd(spend.estimatedUsd)} / ${cny(spend.estimatedCny)}</td></tr>
      </tbody>
    </table>
    <p class="muted">金额一栏是 token × 插件价目表折算出来的，不是宿主给的账单——宿主只报 token 数，收了多少钱它不报。</p>
    ${ratio}
    ${budgetLine}
  </section>

  <section>
    <h2>返工与回滚</h2>
    <dl>
      <dt>重试合计</dt><dd>${retry.total ?? 0} 次<span class="muted">（阶内 ${retry.stage_retries ?? 0}，返工 ${retry.reworks ?? 0}，回滚 ${retry.rollbacks ?? 0}）</span></dd>
      <dt>子会话</dt><dd>${retry.stage_calls ?? 0} 次调用</dd>
      <dt>快照回滚</dt><dd>${Array.isArray(rollbacks) && rollbacks.length > 0 ? `${rollbacks.length} 次` : '<span class="muted">没有用过</span>'}</dd>
    </dl>
  </section>

  <section>
    <h2>剩余风险 · ${risks.length} 条</h2>
    ${risks.length === 0 ? '<p class="muted">没有记录到风险。</p>' : `<ul>${risks.map(r => `<li>${esc(r)}</li>`).join('')}</ul>`}
  </section>

  <footer>
    由 dsh-project-flow 生成。数据来自同一目录下的 Completion_Evidence.json，页面只是渲染，不含额外判断。
  </footer>
</main>
<script>
document.getElementById('copy').addEventListener('click', async function () {
  var box = document.getElementById('summary')
  var text = box.textContent
  box.classList.add('on')
  try {
    await navigator.clipboard.writeText(text)
    this.textContent = '已复制'
  } catch (e) {
    // 打开 file:// 时剪贴板 API 常被拒，退回到选中让用户自己按 Ctrl+C
    var range = document.createRange()
    range.selectNodeContents(box)
    var sel = window.getSelection()
    sel.removeAllRanges()
    sel.addRange(range)
    this.textContent = '已选中，按 Ctrl+C'
  }
  setTimeout(() => { this.textContent = '复制结果摘要' }, 2400)
})
</script>
</html>
`
}