/**
 * flow.yaml 的解析与校验。
 *
 * 为什么手写：红线 2 不许加依赖。这个文件只认本插件 schema 用得到的写法——
 * 缩进 map、块级 seq、行内 [a, b] 和 { a: 1 }、# 注释、引号标量。超出子集的
 * 写法一律报语法错并给行号，不猜、不兜底。猜错的 YAML 比报错危险得多：
 * 它会让一个写错的阶段配置看起来像生效了。
 *
 * 校验分两档，照 workflow-execute 的结构：
 *   errors   阻止保存，project_run 直接拒跑
 *   warnings 只打日志，照常跑
 *
 * 行号是必须的。不给行号的配置错误，用户拿着只能从头数。
 */

/** 认得的顶层键。其余进 warnings，不拦。 */
const TOP_KEYS = ['process', 'limits', 'phases']

/** 认得的 phase 键。 */
const PHASE_KEYS = ['id', 'reads', 'writes', 'gate', 'model', 'instructions', 'on_success', 'on_gate_fail']

/** 认得的 gate 键。 */
const GATE_KEYS = ['kind', 'min_score', 'blindspots', 'on_fail', 'max_rework', 'assertions_exit_zero']

const KNOWN_GATE_KINDS = ['intent', 'artifact_present', 'assertions_exit_zero', 'verdict']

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
      if (ch === '\\' && quote === '"') { i += 1; continue }
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === '#') return line.slice(0, i)
  }
  return line
}

/** 标量还原：引号走 JSON 转义，纯数字转 number，true/false 转 boolean。 */
function scalar(text) {
  const t = text.trim()
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    try { return String(JSON.parse(t)) } catch { return t.slice(1, -1) }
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
      if (ch === '\\' && quote === '"') { i += 1; continue }
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === '[' || ch === '{') { depth += 1; continue }
    if (ch === ']' || ch === '}') { depth -= 1; continue }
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
export function parseFlowYaml(text) {
  const errors = []
  const root = {}
  if (typeof text !== 'string' || text.trim() === '') {
    return { value: root, errors: [{ line: 0, message: '文件是空的' }] }
  }

  // 预处理：留下有内容的行，记住原行号。
  const rows = []
  const rawLines = text.split(/\r?\n/u)
  for (let i = 0; i < rawLines.length; i += 1) {
    const stripped = stripComment(rawLines[i])
    if (stripped.trim() === '') continue
    const indent = stripped.length - stripped.trimStart().length
    rows.push({ indent, text: stripped.trim(), line: i + 1 })
  }
  if (rows.length === 0) return { value: root, errors: [{ line: 0, message: '文件里只有注释' }] }

  let cursor = 0

  /** 解析一个缩进块，返回 [值, 是否 seq]。 */
  function parseBlock(indent) {
    if (cursor >= rows.length) return [{}, false]
    const isSeq = rows[cursor].text.startsWith('- ') || rows[cursor].text === '-'
    if (isSeq) {
      const arr = []
      while (cursor < rows.length && rows[cursor].indent === indent && (rows[cursor].text.startsWith('- ') || rows[cursor].text === '-')) {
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
        // `- id: xxx`：这一个 seq 项本身就是个 map，横杠后面那截是它的第一行。
        // 后续的兄弟字段缩进必须正好对齐这第一行内容的起始列，多一格少一格都不算。
        // 早先按 `indent + 2` 硬算，遇到 `-   id:` 这种多个空格的写法就对不上，
        // 而更常见的是忘了吃掉后续兄弟字段，游标卡住，后面整份配置全读飞。
        const pad = restRaw.length - restRaw.trimStart().length
        const itemIndent = indent + 2 + pad
        const item = {}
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
    while (cursor < rows.length && rows[cursor].indent === indent) {
      const row = rows[cursor]
      cursor += 1
      consumeMapEntry(obj, row.text, row.line, indent)
    }
    return [obj, false]
  }

  /** 吃一条 `key: value`，value 空的话继续往下吃子块。 */
  function consumeMapEntry(target, text, line, indent) {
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
        if (ch === '\\' && quote === '"') { i += 1; continue }
        if (ch === quote) quote = ''
        continue
      }
      if (ch === '"' || ch === "'") { quote = ch; continue }
      if (ch === '[' || ch === '{') { depth += 1; continue }
      if (ch === ']' || ch === '}') { depth -= 1; continue }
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
      if (limits.max_total_tokens !== undefined && !Number.isInteger(limits.max_total_tokens)) {
        warn(0, '`limits.max_total_tokens` 应该是整数，这一项会被忽略')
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
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      err(0, `第 ${index + 1} 个环节不是 map`)
      return
    }
    const id = typeof raw.id === 'string' ? raw.id.trim() : ''
    if (id === '') {
      err(0, `第 ${index + 1} 个环节没有 \`id\`：环节之间靠 id 互相指，缺了就连不起来`)
      return
    }
    if (seen.has(id)) {
      err(0, `环节 id \`${id}\` 重复了`)
      return
    }
    seen.add(id)

    for (const key of Object.keys(raw)) {
      if (!PHASE_KEYS.includes(key)) warn(0, `环节 \`${id}\` 有不认识的键 \`${key}\`，会被忽略`)
    }

    // 内置四阶各有专用实现，不写 instructions 也知道干什么。
    // 别的环节没有专用实现，只能靠 instructions——不写就别指望它跑出东西来。
    const instructions = typeof raw.instructions === 'string' ? raw.instructions.trim() : ''
    if (!BUILTIN_PHASE_IDS.includes(id) && instructions === '') {
      warn(0, `环节 \`${id}\` 不是内置四阶之一，又没写 \`instructions\`：跑起来会因为不知道该做什么而被跳过`)
    }

    const reads = normalizeStringList(raw.reads)
    const writes = normalizeStringList(raw.writes)
    if (reads === null) err(0, `环节 \`${id}\` 的 \`reads\` 必须是列表`)
    if (writes === null) err(0, `环节 \`${id}\` 的 \`writes\` 必须是列表`)

    const gate = raw.gate
    if (gate === undefined || gate === null) {
      warn(0, `环节 \`${id}\` 没写 \`gate\`，这一阶不设门禁`)
    } else if (typeof gate !== 'object' || Array.isArray(gate)) {
      err(0, `环节 \`${id}\` 的 \`gate\` 必须是 map`)
    } else {
      for (const key of Object.keys(gate)) {
        if (!GATE_KEYS.includes(key)) warn(0, `环节 \`${id}\` 的 gate 有不认识的键 \`${key}\``)
      }
      if (gate.kind !== undefined && !KNOWN_GATE_KINDS.includes(gate.kind)) {
        err(0, `环节 \`${id}\` 的 \`gate.kind\` 写的是 \`${gate.kind}\`，只认 ${KNOWN_GATE_KINDS.join(' / ')}`)
      }
      if (gate.min_score !== undefined && !Number.isInteger(gate.min_score)) {
        warn(0, `环节 \`${id}\` 的 \`gate.min_score\` 应该是整数`)
      }
      if (gate.max_rework !== undefined && !Number.isInteger(gate.max_rework)) {
        warn(0, `环节 \`${id}\` 的 \`gate.max_rework\` 应该是整数`)
      }
      if (Array.isArray(gate.blindspots) === false && gate.blindspots !== undefined) {
        warn(0, `环节 \`${id}\` 的 \`gate.blindspots\` 应该是列表`)
      }
    }

    phases.push({
      id,
      index,
      reads: reads ?? [],
      writes: writes ?? [],
      gate: gate === undefined || gate === null ? null : gate,
      model: raw.model === undefined ? null : raw.model,
      instructions: typeof raw.instructions === 'string' ? raw.instructions : '',
      onSuccess: typeof raw.on_success === 'string' ? raw.on_success.trim() : '',
      onGateFail: typeof raw.on_gate_fail === 'string' ? raw.on_gate_fail.trim() : '',
    })
  })

  // 跳转目标只能指向前面出现过的环节。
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
      err(0, `环节 \`${phase.id}\` 的 \`${field}\` 指向 \`${target}\`（第 ${at + 1} 个），只能指向它前面出现过的环节，否则会来回跳成死循环`)
    }
  }
  for (const phase of phases) {
    checkTarget(phase, phase.onSuccess, 'on_success')
    checkTarget(phase, phase.onGateFail, 'on_gate_fail')
    const gateFail = phase.gate !== null && typeof phase.gate === 'object' ? phase.gate.on_fail : undefined
    if (typeof gateFail === 'string' && gateFail.trim() !== '') {
      checkTarget(phase, gateFail.trim(), 'gate.on_fail')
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
export const BUILTIN_FLOW = {
  process: { name: 'four-stage', version: 1 },
  phases: [
    { id: 'requirement', reads: [], writes: ['Requirement.md'], gate: { kind: 'intent', min_score: 95 } },
    { id: 'plan', reads: ['Requirement.md'], writes: ['Plan.md'], gate: { kind: 'artifact_present' } },
    { id: 'build', reads: ['Plan.md'], writes: ['Execution_Log.md'], gate: { kind: 'assertions_exit_zero' } },
    { id: 'qa', reads: ['Requirement.md', 'Plan.md', 'Execution_Log.md'], writes: ['QA_Report.md'], gate: { kind: 'verdict', on_fail: 'build' } },
  ],
}