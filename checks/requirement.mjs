/**
 * 要求里的判据：从 Requirement.md 读出来、写回去、算指纹。
 */
import { createHash } from 'node:crypto'
import { quoteScalar, splitFrontMatter, unquoteScalar } from '../shared/util.mjs'

export function parseRequirementChecks(text) {
  const { front } = splitFrontMatter(text)
  if (front === '') return []
  const entries = []
  let inChecks = false
  let current
  for (const rawLine of front.split(/\r?\n/u)) {
    const line = rawLine.replace(/\s+$/u, '')
    if (/^checks\s*:\s*$/u.test(line)) {
      inChecks = true
      continue
    }
    // 顶格的非空行意味着 checks 这一段结束了。
    if (inChecks && /^\S/u.test(line)) {
      inChecks = false
      current = undefined
    }
    if (!inChecks) continue
    const reqMatch = /^\s*-\s*req\s*:\s*(\d+)\s*$/u.exec(line)
    if (reqMatch !== null) {
      current = { req: Number(reqMatch[1]), cmd: '', expectExit: 0 }
      entries.push(current)
      continue
    }
    if (current === undefined) continue
    const cmdMatch = /^\s+cmd\s*:\s*(.*)$/u.exec(line)
    if (cmdMatch !== null) {
      current.cmd = unquoteScalar(cmdMatch[1])
      continue
    }
    const exitMatch = /^\s+exit\s*:\s*(-?\d+)\s*$/u.exec(line)
    if (exitMatch !== null) current.expectExit = Number(exitMatch[1])
  }
  return entries
}

export function renderRequirementChecks(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return ''
  const lines = ['---', 'checks:']
  for (const entry of entries) {
    lines.push(`  - req: ${entry.req}`)
    lines.push(`    cmd: ${quoteScalar(entry.cmd ?? '')}`)
    lines.push(`    exit: ${Number.isInteger(entry.expectExit) ? entry.expectExit : 0}`)
  }
  lines.push('---')
  return lines.join('\n')
}

export function requirementFingerprint(entries) {
  const list = Array.isArray(entries) ? entries : []
  const canonical = JSON.stringify(
    list.map(entry => ({
      req: Number.isInteger(entry.req) ? entry.req : 0,
      cmd: typeof entry.cmd === 'string' ? entry.cmd : '',
      expectedExit: Number.isInteger(entry.expectExit) ? entry.expectExit : 0,
    })),
  )
  return createHash('sha256').update(canonical, 'utf8').digest('hex')
}

export function buildCheckEntries(requirements, checks) {
  const list = Array.isArray(requirements) ? requirements : []
  const extra = Array.isArray(checks) ? checks : []
  return list.map((line, index) => {
    const text = typeof line === 'string' ? line : String(line ?? '')
    const inline = /(?:\r?\n|\s*\|\|\s*)\s*check\s*:\s*([\s\S]+)$/u.exec(text)
    const fromList = extra.find(item => item !== null && typeof item === 'object' && Number(item.req) === index + 1)
    const listed = fromList !== undefined && typeof fromList.check === 'string' && fromList.check.trim() !== ''
      ? fromList.check.trim()
      : ''
    const cmd = listed !== '' ? listed : inline === null ? '' : inline[1].trim()
    // checks 列表中 exit 等价于 checkExit：两个字段都接收，checkExit 优先，缺省均为 0
    const rawExit = fromList !== undefined
      ? (Number.isInteger(Number(fromList.checkExit)) ? fromList.checkExit : (Number.isInteger(Number(fromList.exit)) ? fromList.exit : undefined))
      : undefined
    const expectExit = Number.isInteger(Number(rawExit)) ? Number(rawExit) : 0
    return { req: index + 1, cmd, expectExit }
  })
}

export function stripInlineCheck(line) {
  const text = typeof line === 'string' ? line : String(line ?? '')
  return text.replace(/(?:\r?\n|\s*\|\|\s*)\s*check\s*:\s*[\s\S]+$/u, '').trim()
}

