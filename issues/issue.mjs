/**
 * 问题闭环：编号、复验、按 diff 判断有没有真碰到那处。
 */
import { ISSUE_LIMIT, SEVERITIES } from '../shared/constants.mjs'
import { normalizeIssueText, quoteScalar, splitFrontMatter, unquoteScalar } from '../shared/util.mjs'

export function issueKeyOf(issue) {
  const loc = normalizeIssueText(issue?.location).toLowerCase().replace(/^\.\//u, '')
  const claim = normalizeIssueText(issue?.claim).toLowerCase()
    .replace(/[，。；：、,.;:!?！？"'“”‘’（）()]/gu, '')
  return `${loc}\u0000${claim}`
}

export function normalizeIncomingIssues(raw) {
  const list = Array.isArray(raw) ? raw : []
  const out = []
  for (const item of list) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const severity = normalizeIssueText(item.severity).toUpperCase()
    const issue = {
      severity: SEVERITIES.includes(severity) ? severity : 'P1',
      location: normalizeIssueText(item.location),
      claim: normalizeIssueText(item.claim),
      evidence: normalizeIssueText(item.evidence),
      detect: normalizeIssueText(item.detect),
      pass: normalizeIssueText(item.pass),
      resolved: item.resolved === true,
    }
    if (issue.claim === '' && issue.location === '') continue
    out.push(issue)
  }
  return out
}

export function parseAssertionBlock(text) {
  const { front } = splitFrontMatter(text)
  if (front === '') return []
  const rows = []
  let inBlock = false
  let current
  for (const rawLine of front.split(/\r?\n/u)) {
    const line = rawLine.replace(/\s+$/u, '')
    if (/^assertions\s*:\s*(\[\])?\s*$/u.test(line)) {
      inBlock = true
      continue
    }
    // 顶格的非空行意味着这一段结束了。
    if (inBlock && /^[A-Za-z_]\w*\s*:/u.test(line)) {
      inBlock = false
      current = undefined
    }
    if (!inBlock) continue
    const start = /^\s*-\s*req\s*:\s*(.+)$/u.exec(line)
    if (start !== null) {
      const req = Number.parseInt(unquoteScalar(start[1]), 10)
      current = { req: Number.isInteger(req) ? req : rows.length + 1 }
      rows.push(current)
      continue
    }
    if (current === undefined) continue
    const field = /^\s+(cmd|exit|durationMs|status)\s*:\s*(.*)$/u.exec(line)
    if (field === null) continue
    const [, key, rawValue] = field
    const value = unquoteScalar(rawValue)
    if (key === 'cmd') current.cmd = value
    else if (key === 'status') current.status = value
    else {
      const num = Number.parseInt(value, 10)
      current[key] = Number.isInteger(num) ? num : null
    }
  }
  return rows
}

export function parseIssueBlock(text) {
  const { front } = splitFrontMatter(text)
  if (front === '') return []
  const issues = []
  let inIssues = false
  let current
  for (const rawLine of front.split(/\r?\n/u)) {
    const line = rawLine.replace(/\s+$/u, '')
    if (/^issues\s*:\s*(\[\])?\s*$/u.test(line)) {
      inIssues = true
      continue
    }
    if (inIssues && /^[A-Za-z_]\w*\s*:/u.test(line)) {
      inIssues = false
      current = undefined
    }
    if (!inIssues) continue
    const start = /^\s*-\s*id\s*:\s*(.*)$/u.exec(line)
    if (start !== null) {
      current = { id: unquoteScalar(start[1]) }
      issues.push(current)
      continue
    }
    if (current === undefined) continue
    const field = /^\s+(severity|location|claim|evidence|detect|pass|status|note)\s*:\s*(.*)$/u.exec(line)
    if (field === null) {
      const rounds = /^\s+rounds\s*:\s*(\d+)\s*$/u.exec(line)
      if (rounds !== null && current !== undefined) current.roundsOpen = Number(rounds[1])
      continue
    }
    current[field[1]] = unquoteScalar(field[2])
  }
  return issues.filter(item => typeof item.id === 'string' && item.id !== '')
}

export function issueLines(issue) {
  const lines = [
    `  - id: ${quoteScalar(issue.id)}`,
    `    severity: ${quoteScalar(issue.severity)}`,
    `    location: ${quoteScalar(issue.location)}`,
    `    claim: ${quoteScalar(issue.claim)}`,
    `    evidence: ${quoteScalar(issue.evidence)}`,
    `    detect: ${quoteScalar(issue.detect)}`,
    `    pass: ${quoteScalar(issue.pass)}`,
    `    status: ${quoteScalar(issue.status)}`,
  ]
  if (typeof issue.note === 'string' && issue.note !== '') lines.push(`    note: ${quoteScalar(issue.note)}`)
  // 连续几轮没闭环。用来触发「别再无脑返工了」的那道闸，
  // 和 maxRework 不是一回事：maxRework 数的是整轮，这个数的是同一条问题。
  if (Number.isInteger(issue.roundsOpen) && issue.roundsOpen > 0) lines.push(`    rounds: ${issue.roundsOpen}`)
  return lines
}

export function mergeIssueRounds(previous, incoming, diffText) {
  const prev = Array.isArray(previous) ? previous : []
  const next = Array.isArray(incoming) ? incoming : []
  let maxIndex = 0
  for (const item of prev) {
    const match = /^Q-(\d+)$/u.exec(String(item?.id ?? ''))
    if (match !== null) maxIndex = Math.max(maxIndex, Number(match[1]))
  }
  const byKey = new Map()
  for (const item of prev) byKey.set(issueKeyOf(item), item)
  const touched = new Set()
  const issues = []
  const reopened = []
  const invalid = []

  for (const item of next) {
    const key = issueKeyOf(item)
    const old = byKey.get(key)
    const missing = normalizeIssueText(item.detect) === '' || normalizeIssueText(item.pass) === ''
    if (old !== undefined && touched.has(old.id) !== true) {
      touched.add(old.id)
      const sameFile = diffTouches(diffText, item.location)
      if (old.status === 'closed') {
        if (item.resolved === true) continue
        if (sameFile !== true) continue
        const revived = { ...old, ...item, id: old.id, status: 'reopened', note: '上一轮判 closed，这一轮 diff 又动了同一处' }
        issues.push(revived)
        reopened.push(revived)
        continue
      }
      const status = item.resolved === true ? 'closed' : missing ? 'invalid' : 'open'
      const roundsOpen = status === 'closed' ? 0 : (Number.isInteger(old.roundsOpen) ? old.roundsOpen : 0) + 1
      const merged = {
        ...old,
        ...item,
        id: old.id,
        status,
        roundsOpen,
        ...(missing ? { note: '缺少 detect 或 pass，验不了' } : {}),
      }
      issues.push(merged)
      if (status === 'invalid') invalid.push(merged)
      continue
    }
    // 新问题：发新号。同一轮里重复描述的，认第一个。
    if ([...issues, ...prev].some(candidate => issueKeyOf(candidate) === key)) continue
    maxIndex += 1
    const id = `Q-${String(maxIndex).padStart(3, '0')}`
    const status = missing ? 'invalid' : item.resolved === true ? 'closed' : 'open'
    const created = { ...item, id, status, ...(missing ? { note: '缺少 detect 或 pass，验不了' } : {}) }
    issues.push(created)
    if (status === 'invalid') invalid.push(created)
  }

  // 模型没提到的上轮问题：原样留下。不提到不等于修好，这条是闭环能不能信的关键。
  for (const item of prev) {
    if (touched.has(item.id)) continue
    if (item.status === 'closed') continue
    issues.push({
      ...item,
      roundsOpen: (Number.isInteger(item.roundsOpen) ? item.roundsOpen : 0) + 1,
    })
  }

  // 条数超限：先保 P0/P1，其余标 deferred，不参与返工判据。
  const processed = []
  const deferred = []
  for (const item of issues) {
    const counts = item.status === 'open' || item.status === 'reopened' || item.status === 'invalid'
    if (counts && item.severity === 'P2' && issues.length > ISSUE_LIMIT) {
      deferred.push({ ...item, status: 'deferred' })
      continue
    }
    processed.push(item)
  }
  const finalList = processed.concat(deferred)
  const open = finalList.filter(item => item.status === 'open' || item.status === 'reopened')
  // 同一条问题连着三轮没闭环：再多返工也是原地打转，这道闸比 maxRework 更早响。
  const stuck = open.filter(item => (Number.isInteger(item.roundsOpen) ? item.roundsOpen : 0) >= 3)
  return {
    issues: finalList,
    open,
    openCount: open.length,
    openP0P1: open.filter(item => item.severity === 'P0' || item.severity === 'P1').length,
    reopened,
    invalid,
    deferred,
    stuck,
  }
}

export function diffTouches(diffText, location) {
  const text = typeof diffText === 'string' ? diffText : ''
  const loc = normalizeIssueText(location)
  if (text === '' || loc === '') return false
  const filePart = loc.split(':')[0].trim().replace(/^\.\//u, '').replace(/^[ab]\//u, '')
  if (filePart === '') return false
  const lineMatch = /:(\d+)/u.exec(loc)
  const line = lineMatch === null ? undefined : Number(lineMatch[1])
  let currentFile = ''
  let range
  for (const rawLine of text.split(/\r?\n/u)) {
    const header = /^\+\+\+ b\/(.+)$/u.exec(rawLine)
    if (header !== null) {
      currentFile = header[1].trim()
      range = undefined
      continue
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/u.exec(rawLine)
    if (hunk !== null) {
      range = { start: Number(hunk[1]), count: hunk[2] === undefined ? 1 : Number(hunk[2]) }
      continue
    }
    if (currentFile === '' || range === undefined) continue
    if (currentFile !== filePart && currentFile.endsWith(`/${filePart}`) !== true) continue
    if (line === undefined) return true
    const end = range.start + Math.max(range.count, 1) - 1
    if (line >= range.start && line <= end) return true
  }
  return false
}

export function parseIssueTables(text) {
  const source = typeof text === 'string' ? text : ''
  const lines = source.split(/\r?\n/u)
  const issues = []
  for (let index = 0; index < lines.length; index += 1) {
    const header = lines[index].trim()
    if (header.startsWith('|') !== true || /^\|[\s:-]+\|/u.test(header)) continue
    const cells = header.split('|').map(cell => cell.trim()).filter((cell, at, all) => at > 0 && at < all.length - 1)
    const severityAt = cells.findIndex(cell => /^(严重级|严重程度|severity|优先级|级别)$/iu.test(cell))
    if (severityAt === -1) {
      // 整张跳过：没有声明严重级的表，说什么都不算缺陷清单。
      while (index < lines.length && lines[index].trim().startsWith('|')) index += 1
      continue
    }
    const pick = names => cells.findIndex(cell => names.some(name => new RegExp(name, 'iu').test(cell)))
    const locationAt = pick(['位置', 'location', '文件'])
    const claimAt = pick(['问题', 'claim', '描述', '缺陷'])
    const evidenceAt = pick(['证据', 'evidence'])
    const detectAt = pick(['检测', 'detect', '复现', '怎么验'])
    const passAt = pick(['通过', 'pass', '验收', '标准'])
    let row = index + 1
    if (row < lines.length && /^\|[\s:|-]+\|$/u.test(lines[row].trim())) row += 1
    for (; row < lines.length; row += 1) {
      const line = lines[row].trim()
      if (line.startsWith('|') !== true) break
      const cellsOfRow = line.split('|').map(cell => cell.trim()).filter((cell, at, all) => at > 0 && at < all.length - 1)
      const severity = (cellsOfRow[severityAt] ?? '').toUpperCase()
      if (SEVERITIES.includes(severity) !== true) continue
      issues.push({
        severity,
        location: locationAt === -1 ? '' : cellsOfRow[locationAt] ?? '',
        claim: claimAt === -1 ? '' : cellsOfRow[claimAt] ?? '',
        evidence: evidenceAt === -1 ? '' : cellsOfRow[evidenceAt] ?? '',
        detect: detectAt === -1 ? '' : cellsOfRow[detectAt] ?? '',
        pass: passAt === -1 ? '' : cellsOfRow[passAt] ?? '',
      })
    }
    index = row - 1
  }
  return issues
}

export function renderFixLog(fixes, round) {
  const list = Array.isArray(fixes) ? fixes : []
  if (list.length === 0) return ''
  const lines = [`## 本轮修复（R${round}）`, '']
  for (const item of list) {
    const id = normalizeIssueText(item?.id) || 'Q-???'
    const change = normalizeIssueText(item?.change) || '（没写改了什么）'
    const command = normalizeIssueText(item?.command)
    const result = normalizeIssueText(item?.result)
    lines.push(`- ${id} → ${change}${command === '' ? '' : ` → \`${command}\``} → ${result === '' ? '（没写结果）' : result}`)
  }
  return lines.join('\n')
}

export function renderKnownIssues(issues) {
  const list = Array.isArray(issues) ? issues : []
  const open = list.filter(item => item.status === 'open' || item.status === 'reopened')
  if (open.length === 0) return ''
  const lines = [
    '## 上一轮还没闭环的问题（逐条回答，别重新编号）',
    '',
  ]
  for (const item of open) {
    lines.push(`- ${item.id}｜${item.severity}｜${item.location || '（没写位置）'}｜${item.claim}`)
    if (item.pass !== '') lines.push(`  通过标准：${item.pass}`)
    if (item.detect !== '') lines.push(`  检测方式：${item.detect}`)
  }
  lines.push('', '修好了就在这一轮的 issues 里带上同一个 id 并写 "resolved": true；没修就照原样再列一遍。')
  return lines.join('\n')
}

