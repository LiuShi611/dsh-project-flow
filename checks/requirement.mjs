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
    // 顶格的非列表项意味着 checks 这一段结束了。
    if (inChecks && /^(?!-)\S/u.test(line)) {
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

/**
 * 整份 Requirement.md 的指纹（含正文，不只是 checks 前置块）。
 *
 * 为什么只算 checks 不够（红队 RT-029）：`requirementFingerprint` 只喂
 * `parseRequirementChecks` 的结果，于是把正文里那条最难的要求整段换掉
 * ——「1. 改成 hello world」→「1. 随便改点什么都行」——指纹一个字节都不变，
 * 而第 4 阶质检照着**改过的**正文逐条核，核完给 PASS。考题被换了，判卷的人
 * 不知道。
 *
 * 归一化只做三件事，都是为了「同一份内容换个换行/空格不算改」：
 *   1. 行尾空白去掉（编辑器保存时经常补）
 *   2. 连续空行压成一个
 *   3. 首尾空白去掉
 *
 * **不剥任何段落**：`## 意图确认` 也是第 1 阶定稿的内容，第 3 阶没有理由改它。
 * 真需要动任务书的场景（用户说「放宽这条要求」）走的是重开项目，那时指纹
 * 会重新记——所以「改了就停机」不会挡正常流程。
 */
export function requirementBodyFingerprint(text) {
  const source = typeof text === 'string' ? text : ''
  const normalized = source
    .replace(/\r\n/gu, '\n')
    .split('\n')
    .map(line => line.replace(/\s+$/u, ''))
    .join('\n')
    .replace(/\n{2,}/gu, '\n\n')
    .trim()
  return createHash('sha256').update(normalized, 'utf8').digest('hex')
}

export function buildCheckEntries(requirements, checks) {
  const list = Array.isArray(requirements) ? requirements : []
  const extra = Array.isArray(checks) ? checks : []
  return list.map((line, index) => {
    const text = typeof line === 'string' ? line : String(line ?? '')
    const inline = /(?:\r?\n|\s*\|\|\s*)\s*check\s*:\s*([\s\S]+)$/u.exec(text)
    const fromList = extra.find(item => item !== null && typeof item === 'object' && Number(item.req) === index + 1)
    const listed =
      fromList !== undefined && typeof fromList.check === 'string' && fromList.check.trim() !== ''
        ? fromList.check.trim()
        : ''
    const cmd = listed !== '' ? listed : inline === null ? '' : inline[1].trim()
    // checks 列表中 exit 等价于 checkExit：两个字段都接收，checkExit 优先，缺省均为 0
    const rawExit =
      fromList !== undefined
        ? Number.isInteger(Number(fromList.checkExit))
          ? fromList.checkExit
          : Number.isInteger(Number(fromList.exit))
            ? fromList.exit
            : undefined
        : undefined
    const expectExit = Number.isInteger(Number(rawExit)) ? Number(rawExit) : 0
    return { req: index + 1, cmd, expectExit }
  })
}

export function stripInlineCheck(line) {
  const text = typeof line === 'string' ? line : String(line ?? '')
  return text.replace(/(?:\r?\n|\s*\|\|\s*)\s*check\s*:\s*[\s\S]+$/u, '').trim()
}
