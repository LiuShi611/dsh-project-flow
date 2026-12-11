#!/usr/bin/env node
/**
 * 架构门禁：分层方向和函数体量。
 *
 * 这两条都是「说了要守、但没人盯着」的规矩。写进代码注释里不算数——
 * 注释不会在 CI 里失败，也不会有人每周去读一遍。这个脚本把它们换成
 * 可执行的判据。
 *
 * 一、分层必须单向
 *
 *   index.js 开头声明：上层依赖下层，`shared/` 谁都不依赖。
 *   原先 `shared/constants.mjs` 反过来 `import { SCORE_FLOOR } from '../gate.mjs'`，
 *   那句声明当场就不成立——而没有任何东西会因此报错。
 *
 *   规则：shared/ 下任何文件不得 import gate.mjs / checks/ / runner/。
 *   （shared 可以用别的 shared、可以用 node 内置、可以用第三方。）
 *
 * 二、单个函数不超过 200 行
 *
 *   `runPipeline` 曾经是一个 1947 行的闭包，里面住着六个内嵌函数和约二十个
 *   闭包级可变变量。改一个阶段要在一千九百行里找它声明的那一行；任何一处
 *   写错都可能踩到另一阶段的状态，而 `node --check` 查不出来（那是作用域
 *   问题，不是语法问题）。
 *
 *   规则：单个函数体不超过 200 行。量的是「从 function 那一行到它自己的收尾
 *   大括号」。硬门禁目前只卡 `runner/pipeline.mjs`——其余几个既有大函数记在
 *   docs/KNOWN_ISSUES.md，`--list` 会把它们和体量一起列出来。
 *
 * 用法：
 *   node scripts/check-arch.mjs           # 检查，有问题退出 1
 *   node scripts/check-arch.mjs --list    # 顺带列出最大的几个函数
 */
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const MAX_FUNCTION_LINES = 200

/** 分层受限的目录：它们不许碰上层。 */
const LAYERED = {
  shared: { mustNotImport: ['gate.mjs', 'checks/', 'runner/', 'workspace/', 'http/', 'commands/', 'ui/'] },
}

/**
 * 体量受限的范围：只有流水那一段。
 *
 * 为什么不是整个仓库：别的文件里还有几个大函数（`commands/slash.mjs` 的
 * createSlash 803 行、`runner/stage.mjs` 的 runStage 295 行、`runner/tools/*`
 * 的几个 create、`http/routes.mjs` 的 createRoutes、`host/codex.mjs` 的
 * createCodexCtx）。它们是既有代码，这次改动的范围是「把 runPipeline 拆开」，
 * 顺手拆那五个会把风险混在一起——返工时分不清是重构引入的还是修复引入的。
 *
 * 已记进 docs/KNOWN_ISSUES.md，`--list` 会把它们一起列出来，下次动手前先看。
 */
const SIZED_FILES = ['runner/pipeline.mjs']

/** 递归列出某目录下的 .mjs / .js（跳过 node_modules 等）。 */
function walk(dir, out = []) {
  let items
  try {
    items = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const item of items) {
    if (item.name.startsWith('.')) continue
    if (item.name === 'node_modules' || item.name === 'soak-reports') continue
    const full = join(dir, item.name)
    if (item.isDirectory()) {
      walk(full, out)
      continue
    }
    if (!/\.(mjs|js)$/u.test(item.name)) continue
    out.push(full)
  }
  return out
}

/** 文件里所有 `import ... from '<spec>'` 的 spec。 */
function importSpecs(text) {
  const specs = []
  for (const match of text.matchAll(/from\s+'([^']+)'/gu)) specs.push(match[1])
  for (const match of text.matchAll(/import\s*\(\s*'([^']+)'\s*\)/gu)) specs.push(match[1])
  for (const match of text.matchAll(/require\(\s*'([^']+)'\s*\)/gu)) specs.push(match[1])
  return specs
}

/**
 * 找出一个文件里所有函数，返回 { name, span }。
 *
 * 只认「行首（可带缩进）的 function 声明」，因为这次要管的正是那些
 * 模块级/次层的大函数。箭头函数赋值也认（`const x = async (...) => {`），
 * 量的是从箭头那行到收尾括号。
 */
function functionSpans(text) {
  const lines = text.split(/\r?\n/u)
  const found = []
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const decl = /^(\s*)(?:export\s+)?(?:async\s+)?function\s+([A-Za-z0-9_$]+)\s*\(/u.exec(line)
    const arrow = /^(\s*)(?:export\s+)?const\s+([A-Za-z0-9_$]+)\s*=\s*(?:async\s*)?\(/u.exec(line)
    const match = decl ?? arrow
    if (match === null) continue
    const indent = match[1].length
    const name = match[2]
    let end = i
    for (let j = i + 1; j < lines.length; j += 1) {
      if (lines[j].trim() === '') continue
      const have = (/^(\s*)/u.exec(lines[j])?.[1] ?? '').length
      if (have <= indent && /^\s*\}/u.test(lines[j])) {
        end = j
        break
      }
      end = j
    }
    // 单行函数（`const f = x => x + 1`）算 1 行，不参与体量检查
    if (end === i) continue
    found.push({ name, line: i + 1, span: end - i + 1 })
  }
  return found
}

const problems = []
const biggest = []

// ── 一、分层 ────────────────────────────────────────────
for (const [dirName, rule] of Object.entries(LAYERED)) {
  const dir = join(ROOT, dirName)
  for (const file of walk(dir)) {
    const text = readFileSync(file, 'utf8')
    const rel = relative(ROOT, file).replace(/\\/gu, '/')
    for (const spec of importSpecs(text)) {
      for (const banned of rule.mustNotImport) {
        // shared/ 内部互相引用是允许的（./x 或 ../shared/x）
        if (spec.startsWith('./') || spec.startsWith('../shared/')) continue
        // 判定：spec 解析后落在被禁路径上
        const resolved = spec.startsWith('..') ? spec.replace(/^\.\.\//u, '') : spec.replace(/^\.\//u, '')
        const hit = banned.endsWith('/')
          ? resolved.startsWith(banned)
          : resolved === banned || resolved.endsWith(`/${banned}`)
        if (hit) {
          problems.push(`${rel} 反向依赖了上层：import from '${spec}'（${dirName}/ 不许碰 ${banned}）`)
        }
      }
    }
  }
}

// ── 二、函数体量 ────────────────────────────────────────
// 两个名单分开：enforced 是「这次必须达标」的，scanned 只用于 --list 展示。
// 合在一起会让既有的五个大函数挡住门禁，把它们一起拆分则会把这次修复的风险
// 和重构的风险搅在一起——返工时说不清是哪边引入的。
const enforced = new Set(SIZED_FILES)
const scanned = new Set(SIZED_FILES)
for (const file of walk(ROOT)) {
  const rel = relative(ROOT, file).replace(/\\/gu, '/')
  if (rel.startsWith('tests/') || rel.startsWith('scripts/') || rel.startsWith('bench/')) continue
  if (rel.includes('scripts/_')) continue
  scanned.add(rel)
}

for (const rel of scanned) {
  const text = readFileSync(join(ROOT, rel), 'utf8')
  for (const fn of functionSpans(text)) {
    biggest.push({ file: rel, name: fn.name, line: fn.line, span: fn.span })
    if (enforced.has(rel) && fn.span > MAX_FUNCTION_LINES) {
      problems.push(
        `${rel}:${fn.line} ${fn.name} 有 ${fn.span} 行，超过 ${MAX_FUNCTION_LINES}（这个规模的函数改一处要在一屏之外找声明）`,
      )
    }
  }
}

// ── 报告 ────────────────────────────────────────────────
biggest.sort((a, b) => b.span - a.span)
if (process.argv.includes('--list')) {
  console.log('最大的十个函数：')
  for (const item of biggest.slice(0, 10)) {
    console.log(`  ${String(item.span).padStart(4)} 行  ${item.file}:${item.line}  ${item.name}`)
  }
  console.log('')
}

if (problems.length === 0) {
  console.log(
    `✅ 架构门禁通过（${biggest.length} 个函数，门禁名单 ${enforced.size} 个文件；全局最大 ${biggest[0]?.span ?? 0} 行，不在名单内；shared/ 没有反向依赖）`,
  )
  process.exit(0)
}

console.log(`❌ ${problems.length} 处问题：`)
for (const line of problems) console.log(`  - ${line}`)
process.exit(1)
