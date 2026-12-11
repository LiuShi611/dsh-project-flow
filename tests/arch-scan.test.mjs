/**
 * 架构扫描与文档大函数表自洽。
 *
 * KNOWN_ISSUES.md 曾经把表格行数写成 9、标题写成 5，还漏掉了最大的
 * FlowChip；check-arch.mjs 收尾只打印「通过（…最大 N 行）」，没说清大函数
 * 不在门禁名单内。这一套把两处数字和口吻一起钉死。
 *
 * 验的对象**只在源码仓库里**：`scripts/check-arch.mjs` 不在 `files` 白名单里，
 * 所以不进发布包；`docs/KNOWN_ISSUES.md` 记的是源码仓库里的函数体量。
 * 包里没有可查的对象——这不是失败，要说明白（口径同 `scripts/typecheck.mjs`）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { LIVE_DIR, isSourceCheckout } from './paths.mjs'

const SOURCE_ONLY =
  '这条要在源码仓库里才有对象可查（包里没有 scripts/check-arch.mjs 与 docs/KNOWN_ISSUES.md），当前是对着发布包跑的'

/**
 * 延迟读，不在模块顶层读。
 *
 * 顶层 `readFileSync` 在包里会直接抛——还没走到 test() 就先炸了，
 * 降级判断根本没机会执行。懒加载之后，只有真要用它的那条才会读。
 */
function knownIssuesText() {
  return readFileSync(join(LIVE_DIR, 'docs', 'KNOWN_ISSUES.md'), 'utf8')
}

function parseBigFunctionsSection(text) {
  const headMatch = /###\s+还有(\d+|十|九|八|七|六|五|四|三|二|一)个大函数没拆/u.exec(text)
  assert.ok(headMatch !== null, 'KNOWN_ISSUES.md 找不到「还有 N 个大函数没拆」标题')
  const zhMap = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 }
  const count = zhMap[headMatch[1]] ?? Number(headMatch[1])
  const after = text.slice(headMatch.index)
  const nextSection = after.indexOf('\n### ', 1)
  const block = nextSection === -1 ? after : after.slice(0, nextSection)
  const rows = []
  for (const line of block.split(/\r?\n/u)) {
    const m = /^\|\s*`([^`]+)`\s*\|\s*(\d+)\s*\|/u.exec(line)
    if (m !== null) rows.push({ label: m[1].trim(), lines: Number(m[2]) })
  }
  return { count, rows }
}

function runCheckArch(args = []) {
  return execFileSync(process.execPath, [join(LIVE_DIR, 'scripts', 'check-arch.mjs'), ...args], {
    cwd: LIVE_DIR,
    encoding: 'utf8',
  })
}

test('KNOWN_ISSUES 大函数表：标题人数 = 表格行数，第一行是最大的那个，体量降序', () => {
  if (!isSourceCheckout()) {
    assert.ok(true, SOURCE_ONLY)
    return
  }
  const { count, rows } = parseBigFunctionsSection(knownIssuesText())
  assert.equal(rows.length, count, `标题写 ${count} 个，表格实际 ${rows.length} 行`)
  // 以前这条断言写死「第一行必须是 client.js: FlowChip」。那假设它会永远是最大的，
  // 而它只是当时最大的——后来 createSlash 涨到 886 行超了过去，断言就红了，
  // 红的还不是产品问题。改成验「表头那行确实是最大的」，表怎么排都说得通。
  for (let i = 1; i < rows.length; i += 1) {
    assert.ok(
      rows[i - 1].lines >= rows[i].lines,
      `表格未按降序排列：第 ${i} 行 ${rows[i - 1].lines} < 第 ${i + 1} 行 ${rows[i].lines}`,
    )
  }
  assert.match(
    rows[0].label,
    /^(client\.js: FlowChip|commands\/slash\.mjs: createSlash)$/u,
    `第一行是最大的函数，实际：${rows[0].label}`,
  )
})

test('check-arch.mjs --list 与 KNOWN_ISSUES 大函数表逐行对得上，收尾语注明「不在名单」', () => {
  if (!isSourceCheckout()) {
    assert.ok(true, SOURCE_ONLY)
    return
  }
  const out = runCheckArch(['--list'])
  assert.match(out, /不在名单/u, '收尾语必须注明全局最大函数不在门禁名单内')
  assert.match(out, /门禁名单\s*1\s*个文件/u)

  const listed = []
  for (const line of out.split(/\r?\n/u)) {
    const m = /^\s*(\d+)\s+行\s+([^\s:]+):\d+\s+(\S+)/u.exec(line)
    if (m !== null) listed.push({ lines: Number(m[1]), file: m[2], name: m[3] })
  }
  assert.equal(listed.length, 10, `--list 应列出 10 个函数，实际 ${listed.length}`)
  // 第一行是最大的那个函数。不写死名字：谁涨上去了就是谁，
  // 表格跟着 --list 走才是这张表的意义。
  assert.ok(listed[0].lines > 0)

  const { rows } = parseBigFunctionsSection(knownIssuesText())
  assert.equal(rows.length, listed.length)
  for (let i = 0; i < listed.length; i += 1) {
    assert.equal(rows[i].label, `${listed[i].file}: ${listed[i].name}`, `第 ${i + 1} 行函数名对不上`)
    assert.equal(rows[i].lines, listed[i].lines, `第 ${i + 1} 行（${rows[i].label}）行数对不上`)
  }
})
