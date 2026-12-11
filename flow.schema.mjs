/**
 * flow.yaml 的解析与校验。
 *
 * 为什么手写：红线 2 不许加依赖。这个文件只认本插件 schema 用得到的写法——
 * 缩进 map、块级 seq、行内 [a, b] 和 { a: 1 }、# 注释、引号标量。超出子集的
 * 写法一律报语法错并给行号，不猜、不兜底。猜错的 YAML 比报错危险得多：
 * 它会让一个写错的阶段配置看起来像生效了。
 *
 * 校验分两档：
 *   errors   阻止保存，project_run 直接拒跑
 *   warnings 只打日志，照常跑
 *
 * 行号是必须的。不给行号的配置错误，用户拿着只能从头数。
 */

/** 认得的顶层键。其余进 warnings，不拦。 */
const TOP_KEYS = ['process', 'limits', 'phases']

/**
 * 节点行号挂在解析结果的这个符号上。
 *
 * 用 Symbol 而不是 `__line` 这类普通键：Symbol 不会被 JSON.stringify 序列化，
 * 也不参与 Object.keys，深比较时天然被忽略。校验通过后这个标记就完成了使命。
 */
const NODE_LINE = Symbol('flow.node.line')

/** 取一个节点在原文里的起始行；取不到返回 0（表示「没有位置信息」）。 */
function lineOf(node) {
  const value = node !== null && typeof node === 'object' ? node[NODE_LINE] : undefined
  return Number.isInteger(value) ? value : 0
}

/** 认得的 phase 键。 */
const PHASE_KEYS = ['id', 'reads', 'writes', 'gate', 'model', 'instructions']

/**
 * 认得的产物名。`reads` / `writes` 里的每一项必须命中其中一个。
 *
 * 跟 shared/constants.mjs 的 ARTIFACT 是同一份清单——这里不 import 那个模块
 * 是为了保住 flow.schema 的独立性（它被 bin/flow.mjs 直接拿去用，越少依赖
 * 越好）。两边不一致时 tests/flow-schema.test.mjs 会报出来。
 */
const KNOWN_ARTIFACTS = ['Requirement.md', 'Plan.md', 'Execution_Log.md', 'QA_Report.md', 'Next_Step.md']

/**
 * 产物别名 → 真名。
 *
 * 三战 S1-E：执行器读产物走 `basename(file)` 再查表，于是
 * `reads: ["plan", "log"]` 查不到、返回 undefined、**什么都不加**——不报错、
 * 不警告、照常往下跑。实测那个复核阶段的 prompt 只有 18 个字，
 * Plan.md 和 Execution_Log.md 的内容一个字都没进去。
 *
 * 别名本身是合理的简写（`ARTIFACT` 的键就是这些名字），所以不拒，**归一**。
 * 归一之后执行器读到的是真名，`basename` 查表能命中，两个方向同时好了：
 * `reads` 的输入真进得去，`writes` 的门禁也判得出「产出没产出」。
 *
 * 只列 `ARTIFACT` 里那几个产物键；`requirementHash` / `requirementChecksHash`
 * 是指纹文件，不是产物，不该被写成 reads/writes 的目标。
 */
const ARTIFACT_ALIASES = new Map([
  ['requirement', 'Requirement.md'],
  ['plan', 'Plan.md'],
  ['log', 'Execution_Log.md'],
  ['qa', 'QA_Report.md'],
  ['nextstep', 'Next_Step.md'],
  ['next_step', 'Next_Step.md'],
  ['next-step', 'Next_Step.md'],
])

/**
 * 把 `reads` / `writes` 里的一项归一成产物真名。
 *
 * @param {string} file 用户写的原始值（可能带路径、可能只是个别名）
 * @returns {string|undefined} 真名；认不出时 undefined
 */
function artifactNameOf(file) {
  // 取末段比较，和执行器读产物时的 basename 语义一致（`sub/Plan.md` 也算）。
  // 不 import node:path 是为了让这个文件保持零依赖——bin/flow.mjs 直接用它，
  // 少一个 import 就少一次「在某个环境里解析不出来」的机会。
  const last =
    String(file ?? '')
      .split(/[\\/]/u)
      .pop() ?? ''
  if (KNOWN_ARTIFACTS.includes(last)) return last
  return ARTIFACT_ALIASES.get(last.toLowerCase())
}

/** 认得的 gate 键。 */
const GATE_KEYS = ['kind', 'on_fail', 'max_rework']

/**
 * 真正接进执行流程的 gate.kind。**只有这一个。**
 *
 * 以前这里列了四个（intent / artifact_present / assertions_exit_zero / verdict），
 * 但执行器只实现了 artifact_present——其余三个写进 flow.yaml 会被解析、被校验
 * 通过、然后被静默忽略。配置看起来生效了、实际没生效，比直接报错危险得多。
 *
 * 所以现在：写三个里的任何一个，validateFlow 直接给 errors 并拒绝运行，
 * 报错里说清「这个判定在四阶的哪一段里做」，让人知道该去哪改。
 */
const SUPPORTED_GATE_KINDS = ['artifact_present']

/**
 * 曾经暴露过、但没接进执行流程的判定。留着这张表是为了给出「你应该去哪」，
 * 而不是一句「不支持」。
 */
const UNSUPPORTED_GATE_HINTS = {
  intent: '第 1 阶的意图门控由 project_run 的参数（intentConfidence / blindspots）负责，不在 flow.yaml 里配。',
  assertions_exit_zero: '判据执行发生在第 4 阶质检，用 Requirement.md 前置块里的 check 命令，不在 flow.yaml 里配。',
  verdict: '质检判 FAIL 后按问题清单返工，由 flow.yaml 最后一个 phase 的 on_fail 表达，不用 gate.kind=verdict。',
}

/** 内置四阶的 id。不在这四个里的环节要靠 instructions 才知道该做什么。 */
const BUILTIN_PHASE_IDS = ['requirement', 'plan', 'build', 'qa']

/**
 * 去掉行尾注释。
 *
 * 引号里的 # 不是注释——`cmd: "echo #1"` 这种写法真的会出现。所以逐字符扫，
 * 碰到引号就进去，出来之前不认 #。
 */
function stripComment(line) {
  let quote = ''
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (quote !== '') {
      if (ch === '\\' && quote === '"') {
        i += 1
        continue
      }
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '#') return line.slice(0, i)
  }
  return line
}

/** 标量还原：引号走 JSON 转义，纯数字转 number，true/false 转 boolean。 */
function scalar(text) {
  const t = text.trim()
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    try {
      return String(JSON.parse(t))
    } catch {
      return t.slice(1, -1)
    }
  }
  if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) return t.slice(1, -1)
  if (t === 'true') return true
  if (t === 'false') return false
  if (t === 'null' || t === '~') return null
  if (/^-?\d+$/u.test(t)) return Number.parseInt(t, 10)
  if (/^-?\d+\.\d+$/u.test(t)) return Number.parseFloat(t)
  return t
}

/** 行内 [a, b] / { a: 1 }。返回 null 表示「这不是行内写法」。 */
function inlineValue(text) {
  const t = text.trim()
  if (t.startsWith('[') && t.endsWith(']')) {
    const inner = t.slice(1, -1).trim()
    if (inner === '') return []
    return splitTopLevel(inner, ',').map(part => scalar(part))
  }
  if (t.startsWith('{') && t.endsWith('}')) {
    const inner = t.slice(1, -1).trim()
    const out = {}
    if (inner === '') return out
    for (const part of splitTopLevel(inner, ',')) {
      const at = part.indexOf(':')
      if (at === -1) return null
      out[part.slice(0, at).trim()] = scalar(part.slice(at + 1))
    }
    return out
  }
  return null
}

/** 按分隔符切，但不切引号和括号里面的。 */
function splitTopLevel(text, sep) {
  const parts = []
  let depth = 0
  let quote = ''
  let start = 0
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote !== '') {
      if (ch === '\\' && quote === '"') {
        i += 1
        continue
      }
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '[' || ch === '{') {
      depth += 1
      continue
    }
    if (ch === ']' || ch === '}') {
      depth -= 1
      continue
    }
    if (ch === sep && depth === 0) {
      parts.push(text.slice(start, i))
      start = i + 1
    }
  }
  parts.push(text.slice(start))
  return parts
}

/**
 * 解析 flow.yaml。
 *
 * 返回 { value, errors }。errors 每条 { line, message }，value 可能残缺——
 * 语法错了就别拿它跑，但要把能读出来的部分带回去，方便报错时说清哪一段坏了。
 */
/**
 * 把块标量（`key: |` / `key: >`）的内容拼成一个字符串。
 *
 * 块标量的内容行必须按原样保留——里面的 `#` 不是注释，空行不是「没内容」。
 * 所以这一步在读原始行时做，不走 stripComment，也不走「跳过空行」。
 *
 * @param lines 原始行数组
 * @param start 标题行的下一行下标
 * @param headerIndent 标题行的缩进
 * @returns {{ text:string, next:number }}
 */
function readBlockScalar(lines, start, headerIndent, style, chomp) {
  const body = []
  let cursor = start
  let contentIndent = -1
  while (cursor < lines.length) {
    const line = lines[cursor]
    if (line.trim() === '') {
      // 空行属于内容，但它同时也会终止「还没确定缩进」的阶段
      body.push('')
      cursor += 1
      continue
    }
    const indent = line.length - line.trimStart().length
    if (indent <= headerIndent) break
    if (contentIndent === -1) contentIndent = indent
    // 缩进比基准少的行（但仍在标题之下）保留相对缩进，别把用户的排版吃掉
    body.push(line.length >= contentIndent ? line.slice(contentIndent) : line.trimStart())
    cursor += 1
  }

  // 尾部空行按 chomp 规则处理：- 全删，默认留一个换行，+ 全留
  let trailing = 0
  while (body.length - trailing > 0 && body[body.length - 1 - trailing].trim() === '') trailing += 1
  const core = body.slice(0, body.length - trailing)

  let text
  if (style === '|') {
    text = core.join('\n')
  } else {
    // `>` 折叠：相邻非空行用空格连起来，空行变成换行
    const out = []
    for (const line of core) {
      if (line.trim() === '') out.push('\n')
      else if (out.length === 0) out.push(line)
      else if (out[out.length - 1] === '\n') out.push(line)
      else out[out.length - 1] += ` ${line}`
    }
    text = out.join('')
  }

  if (chomp === '-') {
    text = text.replace(/\n+$/u, '')
  } else if (chomp === '+') {
    text = `${text}${'\n'.repeat(trailing)}`
  } else if (text !== '') {
    text = `${text}\n`
  }
  return { text, next: cursor }
}

export function parseFlowYaml(text) {
  const errors = []
  const root = {}
  if (typeof text !== 'string' || text.trim() === '') {
    return { value: root, errors: [{ line: 0, message: '文件是空的' }] }
  }

  // 预处理：留下有内容的行，记住原行号。
  //
  // 块标量在这一步就吃掉：它的内容行里 `#` 不是注释、空行也算内容，
  // 交给后面那套「剥注释 + 跳过空行」的流程会被啃得只剩半句。
  const rows = []
  const rawLines = text.split(/\r?\n/u)
  let i = 0
  while (i < rawLines.length) {
    const stripped = stripComment(rawLines[i])
    if (stripped.trim() === '') {
      i += 1
      continue
    }
    const indent = stripped.length - stripped.trimStart().length
    const trimmed = stripped.trim()

    // 只认「一行一个 key: |」的写法；`- id: |` 这种挂在下标量上的不处理，
    // 它极少出现，而且要处理得连下标量的缩进一起算，容易把别的写法读飞。
    const header = /^([^\-|>][^:]*?):\s*([|>])([+-]?)\s*$/u.exec(trimmed)
    if (header !== null) {
      const style = header[2]
      const chomp = header[3]
      const block = readBlockScalar(rawLines, i + 1, indent, style, chomp)
      rows.push({ indent, text: `${header[1]}:`, blockValue: block.text, line: i + 1 })
      i = block.next
      continue
    }

    rows.push({ indent, text: trimmed, line: i + 1 })
    i += 1
  }
  if (rows.length === 0) return { value: root, errors: [{ line: 0, message: '文件里只有注释' }] }

  // 块标量的值按原行号存一份：consumeMapEntry 拿得到行号，用不着靠遍历去找，
  // 也不怕两行恰好同号（`- id: |` 这种目前不处理，但索引方式不该依赖它）。
  const blockValues = new Map()
  for (const row of rows) {
    if (row.blockValue !== undefined) blockValues.set(row.line, row.blockValue)
  }

  let cursor = 0

  /** 解析一个缩进块，返回 [值, 是否 seq]。 */
  function parseBlock(indent) {
    if (cursor >= rows.length) return [{}, false]
    const isSeq = rows[cursor].text.startsWith('- ') || rows[cursor].text === '-'
    if (isSeq) {
      const arr = []
      while (
        cursor < rows.length &&
        rows[cursor].indent === indent &&
        (rows[cursor].text.startsWith('- ') || rows[cursor].text === '-')
      ) {
        const row = rows[cursor]
        const restRaw = row.text === '-' ? '' : row.text.slice(2)
        const rest = restRaw.trim()
        if (rest === '') {
          // 只有一根横杠，内容全在下面的子块里。
          cursor += 1
          if (cursor < rows.length && rows[cursor].indent > indent) {
            const [child] = parseBlock(rows[cursor].indent)
            arr.push(child)
          } else {
            arr.push({})
          }
          continue
        }
        // `- 一个纯标量`（不是 `- key: value`）：这一项就是那个值本身。
        // 以前不看这一条，一律当 map 项处理，于是 `reads:\n  - a.md` 会变成
        // [{}, {}] 加一句「看不懂」——README 里最常见的一种写法直接读不了。
        if (findColon(rest) === -1) {
          const inline = inlineValue(rest)
          arr.push(inline === null ? scalar(rest) : inline)
          cursor += 1
          continue
        }
        // `- id: xxx`：这一个 seq 项本身就是个 map，横杠后面那截是它的第一行。
        // 后续的兄弟字段缩进必须正好对齐这第一行内容的起始列，多一格少一格都不算。
        // 早先按 `indent + 2` 硬算，遇到 `-   id:` 这种多个空格的写法就对不上，
        // 而更常见的是忘了吃掉后续兄弟字段，游标卡住，后面整份配置全读飞。
        const pad = restRaw.length - restRaw.trimStart().length
        const itemIndent = indent + 2 + pad
        const item = {}
        // 把起始行号挂在这个节点上（不可枚举的 symbol，不进 JSON、不影响深比较），
        // 校验阶段报错时就能指到具体第几行。以前一律 line: 0，
        // 文档承诺的「报错带行号」其实只对语法错成立，语义错给不出位置。
        Object.defineProperty(item, NODE_LINE, { value: row.line, enumerable: false })
        cursor += 1
        consumeMapEntry(item, rest, row.line, itemIndent)
        while (cursor < rows.length && rows[cursor].indent === itemIndent) {
          const sub = rows[cursor]
          cursor += 1
          consumeMapEntry(item, sub.text, sub.line, itemIndent)
        }
        arr.push(item)
      }
      return [arr, true]
    }
    const obj = {}
    Object.defineProperty(obj, NODE_LINE, { value: rows[cursor]?.line ?? 0, enumerable: false })
    while (cursor < rows.length && rows[cursor].indent === indent) {
      const row = rows[cursor]
      cursor += 1
      consumeMapEntry(obj, row.text, row.line, indent)
    }
    return [obj, false]
  }

  /** 吃一条 `key: value`，value 空的话继续往下吃子块。 */
  function consumeMapEntry(target, text, line, indent) {
    // 块标量：值已经在预处理阶段拼好了，直接放进去。
    const blockValue = blockValues.get(line)
    const at = findColon(text)
    if (at === -1) {
      errors.push({ line, message: `这一行看不懂，应该是 \`键: 值\` 的形式：${text}` })
      return
    }
    const key = text.slice(0, at).trim()
    const rest = text.slice(at + 1).trim()
    if (key === '') {
      errors.push({ line, message: '冒号前面没有键名' })
      return
    }
    if (blockValue !== undefined) {
      target[key] = blockValue
      return
    }
    if (rest === '') {
      // 往下找子块。缩进必须更深，否则就是空值。
      if (cursor < rows.length && rows[cursor].indent > indent) {
        const [child] = parseBlock(rows[cursor].indent)
        target[key] = child
      } else {
        target[key] = {}
      }
      return
    }
    const inline = inlineValue(rest)
    target[key] = inline === null ? scalar(rest) : inline
  }

  function findColon(text) {
    let quote = ''
    let depth = 0
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i]
      if (quote !== '') {
        if (ch === '\\' && quote === '"') {
          i += 1
          continue
        }
        if (ch === quote) quote = ''
        continue
      }
      if (ch === '"' || ch === "'") {
        quote = ch
        continue
      }
      if (ch === '[' || ch === '{') {
        depth += 1
        continue
      }
      if (ch === ']' || ch === '}') {
        depth -= 1
        continue
      }
      if (ch === ':' && depth === 0) return i
    }
    return -1
  }

  const [first] = parseBlock(rows[0].indent)
  Object.assign(root, first)
  if (cursor < rows.length) {
    errors.push({ line: rows[cursor].line, message: '这一行的缩进对不上，没法归到任何一层' })
  }
  return { value: root, errors }
}

/**
 * 校验解析出来的结构。
 *
 * 返回 { ok, errors, warnings, phases }。ok=false 时 project_run 拒跑。
 * phases 是按 flow.yaml 顺序排好的数组，后续执行只认这个。
 */
export function validateFlow(doc) {
  const errors = []
  const warnings = []
  const phases = []

  const err = (line, message) => errors.push({ line, message })
  const warn = (line, message) => warnings.push({ line, message })

  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
    err(0, '顶层必须是一个 map')
    return { ok: false, errors, warnings, phases }
  }

  for (const key of Object.keys(doc)) {
    if (!TOP_KEYS.includes(key)) warn(0, `顶层有不认识的键 \`${key}\`，会被忽略`)
  }

  const process = doc.process
  if (process === undefined || process === null) {
    err(0, '缺 `process`')
  } else if (typeof process !== 'object') {
    err(0, '`process` 必须是 map')
  } else {
    if (typeof process.name !== 'string' || process.name.trim() === '') {
      err(0, '缺 `process.name`：没有名字的工作流没法在日志和状态里认出来')
    }
    if (process.version === undefined) warn(0, '`process.version` 没写，按 1 处理')
    else if (!Number.isInteger(process.version)) warn(0, '`process.version` 应该是整数')
  }

  const limits = doc.limits
  if (limits !== undefined && limits !== null) {
    if (typeof limits !== 'object' || Array.isArray(limits)) {
      err(0, '`limits` 必须是 map')
    } else {
      if (limits.max_rework !== undefined && !Number.isInteger(limits.max_rework)) {
        warn(0, '`limits.max_rework` 应该是整数，这一项会被忽略')
      }
      // max_total_tokens 以前是「校验通过 + 警告一句 + 然后谁都不读它」——
      // 用户写了以为生效，实际一分钱都拦不住。要么真做总预算闸，要么别收这个字段。
      // 现在选后者：写了就报错，把话说明白，别让人以为它在工作。
      if (limits.max_total_tokens !== undefined) {
        err(
          lineOf(limits.max_total_tokens),
          '`limits.max_total_tokens` 还没实现（没有任何执行器读它）。' +
            '要卡预算用 `~/.dsh/project-flow.json` 里的 budgetUsd，那个是真熔断的',
        )
      }
    }
  }

  const rawPhases = doc.phases
  if (!Array.isArray(rawPhases) || rawPhases.length === 0) {
    err(0, '`phases` 是空的：至少要有需求、规划、实施、质检四个环节')
    return { ok: false, errors, warnings, phases }
  }

  const seen = new Set()
  rawPhases.forEach((raw, index) => {
    const at = lineOf(raw)
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      err(at, `第 ${index + 1} 个环节不是 map`)
      return
    }
    const id = typeof raw.id === 'string' ? raw.id.trim() : ''
    if (id === '') {
      err(at, `第 ${index + 1} 个环节没有 \`id\`：环节之间靠 id 互相指，缺了就连不起来`)
      return
    }
    if (seen.has(id)) {
      err(at, `环节 id \`${id}\` 重复了`)
      return
    }
    seen.add(id)

    // 不认识的键直接报错。以前只给 warning，而 warnings 不拦运行——
    // 写错一个键名，配置看着生效了，实际整段被忽略。
    for (const key of Object.keys(raw)) {
      if (!PHASE_KEYS.includes(key)) {
        err(at, `环节 \`${id}\` 有不认识的键 \`${key}\`（只认 ${PHASE_KEYS.join(' / ')}）`)
      }
    }

    // 内置四阶各有专用实现，不写 instructions 也知道干什么。
    // 别的环节没有专用实现，只能靠 instructions——不写就别指望它跑出东西来。
    const instructions = typeof raw.instructions === 'string' ? raw.instructions.trim() : ''
    if (!BUILTIN_PHASE_IDS.includes(id) && instructions === '') {
      warn(at, `环节 \`${id}\` 不是内置四阶之一，又没写 \`instructions\`：跑起来会因为不知道该做什么而被跳过`)
    }

    const reads = normalizeStringList(raw.reads)
    const writes = normalizeStringList(raw.writes)
    if (reads === null) err(at, `环节 \`${id}\` 的 \`reads\` 必须是列表`)
    if (writes === null) err(at, `环节 \`${id}\` 的 \`writes\` 必须是列表`)

    /**
     * `reads` / `writes` 里写的文件，执行器到底读不读得到。
     *
     * 三战 S1-E：执行器读产物走 `basename(file)` 再查表，于是
     * `reads: ["plan", "log"]` 查不到、返回 undefined、**什么都不加**——不报错、
     * 不警告、照常往下跑。实测那个复核阶段的 prompt 只有 18 个字（一句
     * instructions），Plan.md 和 Execution_Log.md 的内容一个字都没进去，
     * 日志里也没有任何一句话说它被跳过了。
     *
     * `writes` 那边方向相反但同样糟：`writes: ["log"]` 会被
     * `middleArtifactStop` 判「跑完了但没产出它声明的任何文件」并停机。
     *
     * 但「认不出」有两类，性质完全不同，不能一起报错：
     *
     *   · **别名**（`plan` / `log` / `qa` …）—— 合理简写（`ARTIFACT` 的键就是
     *     这些名字），只是执行器按真名查表。**归一成真名**，不报错。
     *   · **自定义产物名**（中间阶段写 `Security_Report.md`）—— 完全正当。
     *     执行器读产物就是 `join(stateDir, basename(file))`，任何文件名都读得到。
     *     这类**原样保留**，不报警也不报错。
     *
     * 真正会「永远停机」的只有一种：**内置四阶**的产物名是写死的
     * （需求 → Requirement.md、规划 → Plan.md、实施 → Execution_Log.md、
     * 质检 → QA_Report.md），在这些环节的 `writes` 里挂别的名字，执行器不会
     * 去那个名字上找产物，于是 `artifact_present` 永远不满足。这一种报 error。
     */
    const knownHint = KNOWN_ARTIFACTS.join(' / ')
    const normalizeArtifactList = (list, field) => {
      const out = []
      for (const file of list) {
        const hit = artifactNameOf(file)
        if (hit === undefined) {
          out.push({ name: file, recognized: false })
          continue
        }
        if (hit !== String(file).split(/[\\/]/u).pop()) {
          warn(at, `环节 \`${id}\` 的 ${field} 里 \`${file}\` 是别名，已按 \`${hit}\` 处理`)
        }
        out.push({ name: hit, recognized: true })
      }
      return out
    }
    const readItems = normalizeArtifactList(reads ?? [], 'reads')
    const writeItems = normalizeArtifactList(writes ?? [], 'writes')
    // reads 里认不出的项：中间阶段能读（按文件名），内置四阶读不到四份之外的东西。
    for (const item of readItems) {
      if (item.recognized) continue
      if (BUILTIN_PHASE_IDS.includes(id)) {
        warn(
          at,
          `环节 \`${id}\` 是内置四阶之一，reads 里写了 \`${item.name}\` 但它不是产物名（只认 ${knownHint}），` +
            '这一项读不到任何内容——喂给模型的输入会少一块，而日志不会报错',
        )
      }
    }
    // writes 里认不出的项：内置四阶必须有至少一个产物名，否则必然停机。
    const recognizedWrites = writeItems.filter(item => item.recognized)
    if (BUILTIN_PHASE_IDS.includes(id) && writes !== null && writeItems.length > 0 && recognizedWrites.length === 0) {
      err(
        at,
        `环节 \`${id}\` 是内置四阶之一，writes 里一个产物名都没有（写的是 ${writeItems
          .map(item => item.name)
          .join('、')}；只认 ${knownHint}，别名也行：plan / log / qa …）。` +
          '内置四阶的产物名是写死的，这样一个都对不上，这个环节跑完必定停机',
      )
    }
    const normalizedReads = readItems.map(item => item.name)
    const normalizedWrites = writeItems.map(item => item.name)

    const gate = raw.gate
    if (gate === undefined || gate === null) {
      warn(at, `环节 \`${id}\` 没写 \`gate\`，这一阶不设门禁`)
    } else if (typeof gate !== 'object' || Array.isArray(gate)) {
      err(at, `环节 \`${id}\` 的 \`gate\` 必须是 map`)
    } else {
      for (const key of Object.keys(gate)) {
        if (!GATE_KEYS.includes(key)) {
          // gate 里的键要么执行器认，要么直接报错。以前只是 warn，
          // 而 warnings 不拦运行——写错了照样往下跑，用户以为配上了。
          err(at, `环节 \`${id}\` 的 gate 里有执行器不支持的键 \`${key}\`（只认 ${GATE_KEYS.join(' / ')}）`)
        }
      }
      if (gate.kind !== undefined && !SUPPORTED_GATE_KINDS.includes(gate.kind)) {
        const hint = UNSUPPORTED_GATE_HINTS[gate.kind]
        err(
          at,
          hint === undefined
            ? `环节 \`${id}\` 的 \`gate.kind\` 写的是 \`${gate.kind}\`，执行器只实现 ${SUPPORTED_GATE_KINDS.join(' / ')}`
            : `环节 \`${id}\` 的 \`gate.kind: ${gate.kind}\` 没有接进执行流程。${hint}`,
        )
      }
    }

    phases.push({
      id,
      index,
      reads: normalizedReads,
      writes: normalizedWrites,
      gate: gate === undefined || gate === null ? null : gate,
      model: raw.model === undefined ? null : raw.model,
      instructions: typeof raw.instructions === 'string' ? raw.instructions : '',
    })
  })

  // on_success / on_gate_fail 从 schema 里撤掉了：执行器没有跳转能力。
  //
  // 它们以前被解析、被校验（连「只能指向前面的环节」这种讲究都写了），
  // 但执行器从头到尾没读过这两个字段——写进去等于写了个注释。
  // 「gate.on_fail」是唯一真在用的返工入口（阶段级），保留。
  //
  // 报错已经在上面的 PHASE_KEYS 检查里给出了（带行号），这里不再重复一遍。

  // gate.on_fail 只能指向前面出现过的环节。
  //
  // 指到后面会成环：A 失败跳 B、B 失败跳 A，跑起来就是无限循环，
  // 而 max_rework 管的是「同一个环节返工几次」，管不了跨环节来回跳。
  const indexById = new Map(phases.map(p => [p.id, p.index]))
  const checkTarget = (phase, target, field) => {
    if (target === '') return
    const at = indexById.get(target)
    if (at === undefined) {
      err(0, `环节 \`${phase.id}\` 的 \`${field}\` 指向 \`${target}\`，但没有这个环节`)
      return
    }
    if (at >= phase.index) {
      err(
        0,
        `环节 \`${phase.id}\` 的 \`${field}\` 指向 \`${target}\`（第 ${at + 1} 个），只能指向它前面出现过的环节，否则会来回跳成死循环`,
      )
    }
  }
  for (const phase of phases) {
    const gateFail = phase.gate !== null && typeof phase.gate === 'object' ? phase.gate.on_fail : undefined
    if (typeof gateFail === 'string' && gateFail.trim() !== '') {
      checkTarget(phase, gateFail.trim(), 'gate.on_fail')
    }
  }

  // 质检环节的 on_fail 只有「指回第 3 个环节（实施段）」这一个能兑现的取值。
  //
  // 执行器的返工循环只有一条路：质检 FAIL → 回到实施段重做。它按**位置**认
  // 阶段（前三个是需求/规划/实施，最后一个是质检），不按 id。所以 on_fail 写
  // 成别的环节时，代码里没有任何一条路径会跳过去——那个值会被解析、被上面
  // 的「只能往前指」校验通过、然后被静默忽略。
  //
  // 以前 README 把它列在「真实行为」表里，读的人会以为改它就能换返工目标。
  // 现在写成别的直接拒跑，报错说清执行器能做什么。
  const lastPhase = phases.at(-1)
  const lastGate = lastPhase?.gate
  const lastFailRaw = lastGate !== null && typeof lastGate === 'object' ? lastGate.on_fail : undefined
  if (lastPhase !== undefined && typeof lastFailRaw === 'string' && lastFailRaw.trim() !== '') {
    const target = lastFailRaw.trim()
    const at = indexById.get(target)
    if (at !== undefined && at !== 2) {
      err(
        0,
        `质检环节 \`${lastPhase.id}\` 的 \`gate.on_fail\` 指向 \`${target}\`（第 ${at + 1} 个环节）。` +
          '执行器只会在质检 FAIL 后回到第 3 个环节（实施段）重做，指到别处不会生效——' +
          '要改返工几次用 `gate.max_rework`，那个是真生效的',
      )
    }
  }
  return { ok: errors.length === 0, errors, warnings, phases }
}

/** 列表字段：缺省算空，字符串当单元素，别的算写错。 */
function normalizeStringList(value) {
  if (value === undefined || value === null) return []
  if (typeof value === 'string') return value.trim() === '' ? [] : [value.trim()]
  if (!Array.isArray(value)) return null
  const out = []
  for (const item of value) {
    if (typeof item !== 'string') return null
    const t = item.trim()
    if (t !== '') out.push(t)
  }
  return out
}

/** 一步到位：文本进，结论出。项目里调用最多的就是这个。 */
export function loadFlow(text) {
  const { value, errors: syntaxErrors } = parseFlowYaml(text)
  if (syntaxErrors.length > 0) {
    return { ok: false, errors: syntaxErrors, warnings: [], phases: [], doc: value }
  }
  const result = validateFlow(value)
  return { ...result, doc: value }
}

/**
 * 把校验结果整理成给人看的一段话。
 *
 * 行号一定要出现在第一行：用户拿到报错第一件事是去文件里跳行，
 * 埋在第三行之后的正文里他看不见。
 */
export function describeFlowProblems(result) {
  const lines = []
  for (const e of result.errors) {
    lines.push(e.line > 0 ? `第 ${e.line} 行：${e.message}` : e.message)
  }
  for (const w of result.warnings) {
    lines.push(w.line > 0 ? `第 ${w.line} 行（提醒）：${w.message}` : `提醒：${w.message}`)
  }
  return lines.join('\n')
}

/** 内置四阶。没有 flow.yaml 时就是它，行为和 0.8.x 完全一致。 */
/**
 * 不装 flow.yaml 时用的内置四阶。
 *
 * gate.kind 只写 artifact_present：另外那三个（intent / verdict /
 * assertions_exit_zero）是写死的流程逻辑，不在执行器的 gate 分发里。
 * 以前这份默认值写着 intent / verdict / assertions_exit_zero，于是
 * 「默认配置自己过不了自己的校验」——把这份对象原样喂回 validateFlow 会报三条错。
 * 现在默认值和执行能力对齐，测试里有一条专门守着这件事。
 */
export const BUILTIN_FLOW = {
  process: { name: 'four-stage', version: 1 },
  phases: [
    { id: 'requirement', reads: [], writes: ['Requirement.md'] },
    { id: 'plan', reads: ['Requirement.md'], writes: ['Plan.md'], gate: { kind: 'artifact_present' } },
    { id: 'build', reads: ['Plan.md'], writes: ['Execution_Log.md'], gate: { kind: 'artifact_present' } },
    {
      id: 'qa',
      reads: ['Requirement.md', 'Plan.md', 'Execution_Log.md'],
      writes: ['QA_Report.md'],
      gate: { kind: 'artifact_present', on_fail: 'build' },
    },
  ],
}
