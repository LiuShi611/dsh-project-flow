/**
 * 判据执行器：白名单、命令解析、Windows 上的 .cmd 走法、超时、输出只留尾巴。
 */
import { basename, join, isAbsolute, delimiter, dirname, relative, resolve } from 'node:path'
import { tmpdir, homedir } from 'node:os'
import { writeFileSync, rmSync, existsSync, realpathSync, readdirSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { CHECK_MISSING_BINARY_LIMIT, CODE_ESCAPE_FLAGS, DEFAULT_ALLOWED_COMMANDS, DEFAULT_CHECK_TAIL_CHARS, DEFAULT_CHECK_TIMEOUT_MS, GIT_DANGEROUS_CONFIG, PACKAGE_RUNNERS, STRICT_ONLY_FLAGS } from '../shared/constants.mjs'
import { messageOf, tailOf } from '../shared/util.mjs'

export function commandNameOf(token) {
  const base = basename(String(token ?? '').trim()).toLowerCase()
  return base.replace(/\.(exe|cmd|bat|ps1)$/u, '')
}

export function checkCodeEscape(name, args, strictEval = false) {
  const direct = CODE_ESCAPE_FLAGS[name]
  if (Array.isArray(direct) && direct.length > 0) {
    // 严格模式下才管 eval 类开关；包运行器不受这个开关影响。
    const enforced = strictEval || !STRICT_ONLY_FLAGS.has(name)
    if (enforced) {
      for (const arg of args) {
        // `--eval=code` 这样的写法也要认
        const head = arg.split('=')[0]
        if (direct.includes(arg) || direct.includes(head)) {
          return {
            escaped: true,
            reason: strictEval
              ? `${name} ${head} 等于直接执行一段代码（checkStrictEval 已开启，这类调用一律拒）`
              : `${name} ${head} 会再起一个解释器，等于绕过白名单`,
          }
        }
      }
    }
  }
  // git -c key=value：只有那几个能把命令挂上去的键才拦。
  if (name === 'git') {
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] !== '-c') continue
      const assignment = args[i + 1] ?? ''
      const key = assignment.split('=')[0].trim()
      if (GIT_DANGEROUS_CONFIG.test(key)) {
        return { escaped: true, reason: `git -c ${key} 会把任意命令挂到 git 上执行，换成不带这条配置的写法` }
      }
    }
  }
  // 包运行器：npm exec / pnpm dlx 后面跟的其实是另一条命令，递归看一眼。
  if (PACKAGE_RUNNERS.has(name) && args.length > 0) {
    const sub = args.find(arg => !arg.startsWith('-'))
    if (sub !== undefined) {
      const subName = commandNameOf(sub)
      if (PACKAGE_RUNNERS.has(subName) || (CODE_ESCAPE_FLAGS[subName] ?? []).length > 0) {
        return { escaped: true, reason: `${name} ${sub} 会再起一个解释器，等于绕过白名单` }
      }
    }
  }
  return { escaped: false }
}

export function allowedCommandsOf(settings) {
  const extra = typeof settings?.checkAllowedCommands === 'string' ? settings.checkAllowedCommands : ''
  const names = [...DEFAULT_ALLOWED_COMMANDS, ...extra.split(/[,\s]+/u)]
    .map(commandNameOf)
    .filter(name => name !== '')
  return [...new Set(names)]
}

export function tokenizeCommand(cmd) {
  const text = typeof cmd === 'string' ? cmd : ''
  const tokens = []
  let current = ''
  let quote = ''
  let started = false
  for (const ch of text) {
    if (quote !== '') {
      if (ch === quote) {
        quote = ''
        continue
      }
      current += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      started = true
      continue
    }
    if (/\s/u.test(ch)) {
      if (started) {
        tokens.push(current)
        current = ''
        started = false
      }
      continue
    }
    current += ch
    started = true
  }
  if (started) tokens.push(current)
  return tokens
}

/** target 是否落在 dir 里面（含相等）。跨盘符时 relative 会给出绝对路径，也算不在里面。 */
function isInside(dir, target) {
  const rel = relative(dir, target)
  if (rel === '' || rel === '.') return true
  return !rel.startsWith('..') && !isAbsolute(rel) && !/^[a-zA-Z]:/u.test(rel)
}

/** PATH 里的目录，去掉首尾引号与空项，逐个解析成绝对路径。 */
function pathDirs() {
  const dirs = []
  for (const raw of (process.env.PATH ?? '').split(delimiter)) {
    let entry = raw.trim()
    if (entry.length >= 2 && entry.startsWith('"') && entry.endsWith('"')) entry = entry.slice(1, -1).trim()
    if (entry === '') continue
    try {
      dirs.push(resolve(entry))
    } catch {
      // 这条写坏了就跳过，不影响别的
    }
  }
  // node 自己所在目录永远算数：本机经常没有 node 在 PATH 里，
  // 而 Requirement 的判据就是拿 process.execPath 跑的那条命令。
  dirs.push(dirname(process.execPath))
  return dirs
}

/**
 * 这个 token 算不算「带路径」的写法。
 *
 * 只看有没有分隔符是不够的：`C:node.exe` 是盘符相对写法，一个分隔符都没有，
 * 跑起来却是 C 盘当前目录下的同名二进制——按名字放行等于白名单被绕开。
 * 所以盘符前缀（含 `C:` 后面不跟反斜杠的那种）一律当路径处理。
 */
function isPathLike(token) {
  const text = String(token ?? '')
  return /[\\/]/u.test(text) || /^[A-Za-z]:/u.test(text)
}

/**
 * 带路径的命令单独判一次。
 *
 * 白名单按「命令名」放行，而 `D:\evil\node.exe` 的名字也叫 node——光看名字
 * 等于任何同名二进制都能跑。所以命令里带路径时，只认真实路径落在 PATH
 * 目录（或 node 所在目录）里的那些；解析不到的（不存在、没权限）直接拒，
 * 绝不退回「按名字放行」。
 *
 * 返回 '' 表示放行，否则返回拒的理由。
 */
function pathVerdict(rawFile) {
  let real
  try {
    // 盘符相对写法（`C:node.exe`）交给 resolve 时会被当成 C 盘根下的同名文件，
    // 与 cmd 的语义（C 盘当前目录）不完全一样；这里取保守方向——解析不到就拒。
    real = realpathSync(resolve(rawFile))
  } catch {
    return `命令带了路径，但找不到这个文件，没法确认它在 PATH 里：${rawFile}`
  }
  const win = process.platform === 'win32'
  const target = win ? real.toLowerCase().replace(/[\\/]+$/u, '') : real
  for (const dir of pathDirs()) {
    const probe = win ? dir.toLowerCase().replace(/[\\/]+$/u, '') : dir
    if (probe === '' || target === '') continue
    if (isInside(probe, target)) return ''
  }
  return `命令带了路径，且不在 PATH 或 node 所在目录内：${rawFile}`
}

export function checkDenial(cmd, allowed, options = {}) {
  const list = Array.isArray(allowed) ? allowed : DEFAULT_ALLOWED_COMMANDS
  if (typeof cmd !== 'string' || cmd.trim() === '') return { denied: true, reason: 'check 是空的' }
  const tokens = tokenizeCommand(cmd)
  const name = commandNameOf(tokens[0] ?? '')
  if (name === '') return { denied: true, reason: '认不出命令名' }
  if (!list.includes(name)) {
    return { denied: true, reason: `命令 ${name} 不在白名单里（只放行 ${list.join(' / ')}）` }
  }
  const args = tokens.slice(1)
  // 名字在白名单里还有几种绕过路子（npm exec / pnpm dlx / git -c 挂命令）。
  // eval 类开关默认放行——那是写轻量判据的正常写法，见 CODE_ESCAPE_FLAGS 的说明。
  const escape = checkCodeEscape(name, args, options.strictEval === true)
  if (escape.escaped) return { denied: true, reason: escape.reason }
  // 带路径的写法要单独查：名字对不代表跑的就是那个程序。
  // `C:node.exe` 这类盘符相对写法也算路径，不然它绕开这条一路按名字放行。
  const rawFile = tokens[0] ?? ''
  if (isPathLike(rawFile)) {
    const verdict = pathVerdict(rawFile)
    if (verdict !== '') return { denied: true, reason: verdict }
  }
  return { denied: false, name, file: tokens[0], args }
}

/**
 * 把一条参数转成能原样交回给程序的批处理写法。
 *
 * 两层规则叠加，顺序不能反：
 *   1. 批处理先做变量展开，`%` 会被吃掉（`100%` 变 `100`，`%PATH%` 变成路径），
 *      所以先 `%` → `%%`。这一步只看百分号，不参与下面的反斜杠计算。
 *   2. 目标程序按 CommandLineToArgvW / CRT 的规则解析命令行：连续反斜杠只有
 *      在双引号前、或位于参数末尾时才翻倍，双引号本身写成 \"。
 * 以前只把 `"` 换成 `""`，那是给 cmd 内建命令用的写法，交给程序解析时是坏的。
 */
export function quoteForCmd(arg) {
  const text = String(arg ?? '')
  if (text === '') return '""'
  const escaped = text.replace(/%/gu, '%%')
  let out = '"'
  let slashes = 0
  for (const ch of escaped) {
    if (ch === '\\') {
      slashes += 1
      continue
    }
    if (ch === '"') {
      out += `${'\\'.repeat(slashes * 2 + 1)}"`
      slashes = 0
      continue
    }
    out += '\\'.repeat(slashes) + ch
    slashes = 0
  }
  out += '\\'.repeat(slashes * 2) + '"'
  return out
}

export function resolveWindowsCommand(file, args) {
  const list = Array.isArray(args) ? args : []
  if (process.platform !== 'win32') return { file, args: list, viaCmd: false, resolved: file }

  const lower = String(file).toLowerCase()
  const isBatch = lower.endsWith('.cmd') || lower.endsWith('.bat')

  let resolved = file
  if (!isBatch) {
    const found = whichSync(file)
    if (found === undefined) return { file, args: list, viaCmd: false, resolved: file }
    resolved = found
    const foundLower = found.toLowerCase()
    if (!foundLower.endsWith('.cmd') && !foundLower.endsWith('.bat')) {
      // 找到的是 .exe，直接跑，不用过 cmd
      return { file: found, args: list, viaCmd: false, resolved: found }
    }
  }

  // 写一个临时 bat：把路径和参数原样写进去。
  //
  // 编码是个坑：cmd.exe 默认按系统 ANSI 代码页（简中 Windows 是 GBK/936）读
  // 批处理，写 UTF-8 会让中文路径变成乱码，写 ascii 会丢字。这里用
  // `chcp 65001` 把控制台切到 UTF-8，再以 UTF-8 写文件——这样中文、emoji
  // 路径都不受系统代码页影响。切代码页只影响这个 bat 自己的进程，不外溢。
  let batPath
  try {
    batPath = join(tmpdir(), `pf-run-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.bat`)
    const quotedArgs = list.map(part => quoteForCmd(part)).join(' ')
    const body = [
      '@echo off',
      // 延迟展开关掉，否则参数里的 `!` 会被当成变量吃掉。
      'setlocal DisableDelayedExpansion',
      'chcp 65001 >nul 2>&1',
      `"${resolved}"${quotedArgs === '' ? '' : ` ${quotedArgs}`}`,
      // 这一行是常量，单独拼，不能进 quoteForCmd 的 % 处理。
      'exit /b %ERRORLEVEL%',
    ].join('\r\n')
    writeFileSync(batPath, `${body}\r\n`, 'utf8')
  } catch {
    // 写不出临时文件就退回直连，至少 exe 类命令不受影响
    return { file: resolved, args: list, viaCmd: false, resolved }
  }

  return {
    file: process.env.ComSpec ?? 'cmd.exe',
    args: ['/d', '/s', '/c', batPath],
    viaCmd: true,
    resolved,
    cleanup: () => {
      try { rmSync(batPath, { force: true }) } catch { /* 删不掉就算了，在系统临时目录里 */ }
    },
  }
}

/**
 * DSH 自己带的那套运行时解释器目录（node 就在里面）。
 *
 * 本机踩过的真实坑：GUI 在 node 出现在用户 PATH 之前就启动了，子进程拿到的
 * PATH 快照里没有 node。判据写的是 `node xxx.test.mjs`，解析时按名字找不到，
 * 于是 spawn 直接 ENOENT、记成 exit 127——判据明明能跑，结论却是环境错。
 * 装过 DSH 就有一份 node，退到它比把「能跑」说成「跑不起来」更接近事实。
 */
function dshRuntimeBinDirs() {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const root = join(home, 'dsh-runtimes')
  const dirs = []
  let names = []
  try {
    names = readdirSync(root)
  } catch {
    return dirs
  }
  for (const name of names) {
    const bin = join(root, name, 'dependencies', 'node', 'bin')
    try {
      if (existsSync(bin)) dirs.push(bin)
    } catch {
      // 这个目录不可访问，跳过
    }
  }
  return dirs
}

export function whichSync(name) {
  if (typeof name !== 'string' || name === '') return undefined
  if (isAbsolute(name)) return existsSync(name) ? name : undefined

  const exts = (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(e => e !== '')
  // 名字本身已经带扩展名就只试那一个
  const hasExt = exts.some(ext => name.toLowerCase().endsWith(ext.toLowerCase()))
  const candidates = hasExt ? [name] : exts.map(ext => `${name}${ext.toLowerCase()}`)

  // 顺序有讲究：cwd 和 PATH 优先，DSH 自带解释器只作兜底，
  // 免得哪天用户自己装了 node 却被抢走。
  const dirs = [
    process.cwd(),
    ...(process.env.PATH ?? '').split(';').filter(d => d !== ''),
    ...dshRuntimeBinDirs(),
  ]
  for (const dir of dirs) {
    for (const candidate of candidates) {
      const full = join(dir, candidate)
      try {
        if (existsSync(full)) return full
      } catch {
        // 这个目录不可访问，试下一个
      }
    }
  }
  return undefined
}

export function defaultSpawnCheck({ file, args, cwd, timeoutMs, env }) {
  const resolved = resolveWindowsCommand(file, args)
  return new Promise(resolve => {
    execFile(resolved.file, resolved.args, {
      cwd,
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
      ...(env === undefined ? {} : { env }),
    }, (error, stdout, stderr) => {
      // 临时 bat 用完就删，别在系统临时目录里攒
      if (typeof resolved.cleanup === 'function') resolved.cleanup()
      const output = `${stdout ?? ''}${stderr ?? ''}`
      if (error === null || error === undefined) {
        resolve({ exit: 0, output })
        return
      }
      if (error.code === 'ENOENT') {
        // 说清「找的是哪个文件」：Windows 上常见的坑是 npm 装成了 npm.cmd，
        // 只报一句「命令不存在」会让人去重装，实际是路径没解析到。
        resolve({
          exit: 127,
          output: `${output}${error.message}`,
          missing: true,
          ...(resolved.resolved !== file ? { triedPath: resolved.resolved } : {}),
        })
        return
      }
      const timedOut = error.killed === true || (error.signal !== undefined && error.signal !== null)
      // 超时一律记 124（和 shell timeout 命令一致），不用内核信号码。
      if (timedOut) {
        resolve({ exit: 124, output, timedOut: true })
        return
      }
      if (typeof error.code === 'number') {
        resolve({ exit: error.code, output })
        return
      }
      resolve({ exit: 1, output: `${output}${error.message}` })
    })
  })
}

export async function runRequirementChecks(options) {
  const {
    entries = [],
    cwd,
    allowed = DEFAULT_ALLOWED_COMMANDS,
    strictEval = false,
    timeoutMs = DEFAULT_CHECK_TIMEOUT_MS,
    tailChars = DEFAULT_CHECK_TAIL_CHARS,
    env,
    spawnCheck = defaultSpawnCheck,
  } = options ?? {}
  const assertions = []
  for (const entry of Array.isArray(entries) ? entries : []) {
    const req = Number.isInteger(entry?.req) ? entry.req : assertions.length + 1
    const cmd = typeof entry?.cmd === 'string' ? entry.cmd.trim() : ''
    if (cmd === '') {
      assertions.push({ req, cmd: null, exit: null, durationMs: 0, stdoutTail: '', status: 'unverified' })
      continue
    }
    const denial = checkDenial(cmd, allowed, { strictEval })
    if (denial.denied === true) {
      assertions.push({
        req,
        cmd,
        exit: 126,
        durationMs: 0,
        stdoutTail: `白名单拒绝：${denial.reason}`,
        status: 'denied',
        denied: true,
      })
      continue
    }
    const startedAt = Date.now()
    let run
    try {
      run = await spawnCheck({ file: denial.file, args: denial.args, cwd, timeoutMs, env })
    } catch (error) {
      run = { exit: 1, output: messageOf(error) }
    }
    const durationMs = Date.now() - startedAt
    const expectExit = Number.isInteger(entry?.expectExit) ? entry.expectExit : 0
    const status = run.timedOut === true
      ? 'fail'
      : run.missing === true
        ? 'missing'
        : run.exit === expectExit ? 'pass' : 'fail'
    assertions.push({
      req,
      cmd,
      exit: run.exit ?? null,
      durationMs,
      stdoutTail: tailOf(run.output ?? '', tailChars),
      status,
      ...(run.timedOut === true ? { timeout: true } : {}),
      ...(expectExit === 0 ? {} : { expectExit }),
    })
  }
  const missing = assertions.filter(item => item.status === 'missing')
  const degrade = missing.length > CHECK_MISSING_BINARY_LIMIT
  for (const item of assertions) {
    if (item.status !== 'missing') continue
    // 环境里没有这条命令：少数几条按 FAIL 记（应该是这次实现要用的工具），
    // 成片缺失按 unverified 记（更像是这台机器没装）。
    item.status = degrade ? 'unverified' : 'fail'
  }
  return assertions
}

