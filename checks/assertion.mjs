/**
 * 断言判定：退出码说了算；判不了不等于判过了。
 */
import { issueLines } from '../issues/issue.mjs'
import { quoteScalar } from '../shared/util.mjs'

export function criteriaInPlay(assertions) {
  const list = Array.isArray(assertions) ? assertions : []
  return list.some(item => item.status !== 'unverified')
}

export function gateAssertions(assertions, requirementCount) {
  const list = Array.isArray(assertions) ? assertions : []
  const failed = list.filter(item => item.status === 'fail' || item.status === 'denied')
  const unverified = list.filter(item => item.status === 'unverified')
  const passed = list.filter(item => item.status === 'pass')
  const covered = new Set(list.map(item => item.req))
  const total = Number.isInteger(requirementCount) && requirementCount > 0 ? requirementCount : covered.size
  const uncovered = []
  for (let index = 1; index <= total; index += 1) if (!covered.has(index)) uncovered.push(index)
  // 一条 check 都没有时的判定：UNVERIFIED，不是 PASS。
  //
  // 原来这里是 `failed ? FAIL : (unverified || uncovered) ? UNVERIFIED : PASS`。
  // 看着没问题，但漏了一种输入：assertions 是空数组、requirementCount 也是 0
  // （或者调用方没传），于是 failed / unverified / uncovered 全是空，
  // 三个条件都不成立，**空集直接判 PASS**。加上 list.length === 0 堵住这个口子：
  // 什么都没验过，就没有「通过」可言。
  const verdict =
    failed.length > 0
      ? 'FAIL'
      : unverified.length > 0 || uncovered.length > 0 || list.length === 0
        ? 'UNVERIFIED'
        : 'PASS'
  return {
    verdict,
    failed,
    unverified,
    passed,
    uncovered,
    total,
    checked: list.length,
  }
}

export function describeAssertions(gate) {
  if (gate === undefined || gate === null) return ''
  const lines = [
    '## 插件自己跑过的断言（这部分不是模型判断，是命令的退出码）',
    '',
    `结论：${gate.verdict}｜共 ${gate.total} 条要求，有判据 ${gate.checked} 条，过 ${gate.passed.length} 条，` +
      `未过 ${gate.failed.length} 条，判不了 ${gate.unverified.length + gate.uncovered.length} 条`,
  ]
  if (gate.checked === 0) {
    lines.push('', '这次一条 check 都没有：所有要求都是 unverified，按规矩不能算 PASS。')
    return lines.join('\n')
  }
  for (const item of gate.failed) {
    lines.push('', `- 第 ${item.req} 条：${item.cmd}`, `  退出码 ${item.exit ?? '?'}，用时 ${item.durationMs}ms`)
    if (item.timeout === true) lines.push('  超时被收掉（timeout: true）')
    const tail = String(item.stdoutTail ?? '').trim()
    if (tail !== '')
      lines.push(
        '  输出的尾巴：',
        '  ```',
        ...tail
          .split(/\r?\n/u)
          .slice(-15)
          .map(line => `  ${line}`),
        '  ```',
      )
  }
  for (const item of gate.unverified) {
    lines.push('', `- 第 ${item.req} 条：没有 check，判不了（unverified）`)
  }
  return lines.join('\n')
}

export function renderAssertionsBlock(assertions, meta = {}) {
  const lines = ['---']
  if (typeof meta.verdict === 'string' && meta.verdict !== '') lines.push(`verdict: ${quoteScalar(meta.verdict)}`)
  if (Number.isInteger(meta.round)) lines.push(`round: ${meta.round}`)
  lines.push(...assertionFrontLines(assertions))
  lines.push('---')
  return lines.join('\n')
}

export function assertionFrontLines(assertions) {
  const list = Array.isArray(assertions) ? assertions : []
  if (list.length === 0) return ['assertions: []']
  const lines = ['assertions:']
  for (const item of list) {
    lines.push(`  - req: ${Number.isInteger(item.req) ? item.req : 0}`)
    lines.push(`    cmd: ${!item.cmd && item.cmd !== 0 ? "''" : quoteScalar(String(item.cmd))}`)
    lines.push(`    exit: ${typeof item.exit === 'number' ? item.exit : 'null'}`)
    lines.push(`    durationMs: ${Number.isInteger(item.durationMs) ? item.durationMs : 0}`)
    lines.push(`    status: ${item.status ?? 'unknown'}`)
    if (item.timeout === true) lines.push('    timeout: true')
    if (item.denied === true) lines.push('    denied: true')
    const tail = String(item.stdoutTail ?? '')
    if (tail === '') {
      lines.push("    stdoutTail: ''")
    } else {
      lines.push('    stdoutTail: |')
      for (const line of tail.split(/\r?\n/u)) lines.push(`      ${line}`)
    }
  }
  return lines
}

export function renderQaFrontMatter(meta = {}) {
  const lines = ['---']
  if (typeof meta.verdict === 'string' && meta.verdict !== '') lines.push(`verdict: ${quoteScalar(meta.verdict)}`)
  if (Number.isInteger(meta.round)) lines.push(`round: ${meta.round}`)
  const issues = Array.isArray(meta.issues) ? meta.issues : []
  if (issues.length === 0) {
    lines.push('issues: []')
  } else {
    lines.push('issues:')
    for (const issue of issues) lines.push(...issueLines(issue))
  }
  lines.push(...assertionFrontLines(meta.assertions))
  lines.push('---')
  return lines.join('\n')
}
