/**
 * 判据执行器：白名单、命令解析、Windows 上的 .cmd 走法、超时、输出只留尾巴。
 */
import { basename, join, isAbsolute, delimiter, dirname, relative, resolve } from 'node:path'
import { tmpdir, homedir } from 'node:os'
import { writeFileSync, rmSync, existsSync, realpathSync, readdirSync } from 'node:fs'
import { execFile } from 'node:child_process'
import {
  ALWAYS_BLOCKED_ESCAPE_FLAGS,
  ATTACHED_VALUE_FLAGS,
  CHECK_MISSING_BINARY_LIMIT,
  CODE_ESCAPE_FLAGS,
  DEFAULT_ALLOWED_COMMANDS,
  DEFAULT_CHECK_TAIL_CHARS,
  DEFAULT_CHECK_TIMEOUT_MS,
  GIT_DANGEROUS_CONFIG,
  GIT_ESCAPE_FLAGS,
  GIT_GLOBAL_VALUE_FLAGS,
  GIT_READONLY_SUBCOMMANDS,
  PACKAGE_RUNNERS,
  PYTHON_DANGEROUS_MODULES,
  STRICT_ONLY_FLAGS,
} from '../shared/constants.mjs'
import { messageOf, tailOf } from '../shared/util.mjs'

export function commandNameOf(token) {
  const base = basename(String(token ?? '').trim()).toLowerCase()
  return base.replace(/\.(exe|cmd|bat|ps1)$/u, '')
}

/**
 * `git config ...` 这个子命令里有没有危险键。
 *
 * `git config` 和 `git -c` 改的是同一份配置，能挂外部命令的键也一样。只认
 * `-c` 那种写法的话，同一个洞留了另一扇门：实测 `git config --global
 * core.pager "x"` 当时放行、`git -ccore.pager=x` 被拒。
 *
 * 认的写法：
 *   git config core.pager evil          键值各一个参数
 *   git config core.pager=evil          一个参数里带等号
 *   git config --global core.pager evil 中间隔着作用域开关
 *   git config --replace-all core.pager evil
 *
 * 不认的（放行）：
 *   git config / git config --list / git config --get user.name
 * 这些是读，改不了东西。`--unset` / `--get` 后面跟的键虽然也是键名，
 * 但它们改不了值，只有 set 系动作才拦。
 */
export function gitConfigSubcommandVerdict(args) {
  // 子命令必须是第一个非选项参数：`git config ...`。
  // 前面允许全局选项（--no-pager 之类），但 `-c` 已经在上面单独处理过。
  let subIndex = -1
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === '-c' || arg === '--config-env') {
      // -c / --config-env 后跟独立参数作为取值，跳过下一个参数
      i += 1
      continue
    }
    if (arg.startsWith('-c=') || (arg.startsWith('-c') && arg.length > 2) || arg.startsWith('--config-env=')) {
      // 紧贴取值（如 -cx=1 / -c=x=1 / --config-env=k=v）已包含在当前参数内，绝不能跳过下一个参数
      continue
    }
    if (arg.startsWith('-')) continue
    subIndex = i
    break
  }
  if (subIndex === -1 || args[subIndex] !== 'config') return { escaped: false }

  // config 之后，先跳过作用域/行为开关，再找键名与动作。
  const SETTING_ACTIONS = new Set(['--unset', '--unset-all', '--get', '--get-all', '--get-regexp', '--list', '-l'])
  const SCOPE_FLAGS = new Set(['--global', '--local', '--system', '--worktree', '--file', '-f', '--blob'])
  const VALUE_ACTIONS = new Set(['--add', '--replace-all', '--rename-section', '--remove-section'])
  let action = 'set'
  const keys = []
  for (let i = subIndex + 1; i < args.length; i += 1) {
    const arg = args[i]
    if (SCOPE_FLAGS.has(arg) || arg.startsWith('--file=') || arg.startsWith('--blob=')) {
      // --file / --blob 后面跟的是路径或对象名，不是键
      if ((arg === '--file' || arg === '-f' || arg === '--blob') && args[i + 1] !== undefined) i += 1
      continue
    }
    if (SETTING_ACTIONS.has(arg) || arg.startsWith('--get') || arg.startsWith('--list')) {
      action = 'read'
      continue
    }
    if (
      VALUE_ACTIONS.has(arg) ||
      arg.startsWith('--replace') ||
      arg.startsWith('--add') ||
      arg.startsWith('--rename')
    ) {
      action = 'set'
      continue
    }
    if (arg.startsWith('-')) continue
    // 第一个非开关参数就是键；写成 key=value 时切出键名。
    keys.push(arg.split('=')[0].trim())
    break
  }
  if (action === 'read') return { escaped: false }
  for (const key of keys) {
    if (key === '') continue
    if (GIT_DANGEROUS_CONFIG.test(key)) {
      return {
        escaped: true,
        reason: `git config ${key} 会把任意命令挂到 git 上执行（和 git -c ${key}=… 同一个洞），换成不带这条配置的写法`,
      }
    }
  }
  return { escaped: false }
}

/**
 * 严格模式下，git 的子命令必须落在只读白名单里。
 *
 * 只在 `checkStrictEval: true` 时执行（0.16.3 起这是默认）。非严格档不动——
 * 那一档 `node -e` 都是放行的，单独卡 git 只是让人写不成判据
 * （docs/CHECKS.md 里说清了这个分层）。
 *
 * 三战 S1-A 补的三处，都是「子命令名合法，但跑的地方/写的东西不合法」：
 *
 *   1. **全局选项改的是「在哪跑」**：`-C`、`--git-dir`、`--work-tree`、
 *      `--namespace`、`--super-prefix`。子命令名照样是白名单里的 `status`，
 *      但工作目录或仓库已经被换到工作区外——`git -C ../outside status` 就能
 *      读到外面那个仓库的状态。严格模式本来就不该有「换地方」这件事，
 *      所以它们一律拒，不是「跳过值继续判子命令」。
 *   2. **`diff --no-index`**：这个模式不受仓库约束，能拿两个任意路径比，
 *      于是 `git diff --no-index /etc/hosts a.txt` 变成一台任意文件读取器。
 *   3. **`hash-object -w`**：往对象库里写任意内容。只读白名单放行
 *      `hash-object` 是因为「算个 blob 哈希」是只读的，但 `-w` 不是。
 *      `cat-file --batch-all-objects` 同理——批量导出整个对象库。
 *
 * @returns {{escaped: boolean, reason?: string}}
 */
export function gitStrictSubcommandVerdict(args) {
  const list = Array.isArray(args) ? args : []
  let sub = ''
  const rest = []
  for (let i = 0; i < list.length; i += 1) {
    const arg = list[i]
    if (arg === '') continue
    // 全局选项一律拒：它们的作用就是「不在当前工作区跑」。
    //
    // 顺序要放在「跳过它的值」之前——以前这里只是 `i += 1; continue`，
    // 于是值被吞掉、子命令识别正确、白名单通过，等于给越界开了绿灯。
    const globalHit = GIT_GLOBAL_VALUE_FLAGS.find(flag => arg === flag || arg.startsWith(`${flag}=`))
    if (globalHit !== undefined) {
      return {
        escaped: true,
        reason:
          `git ${globalHit} 会改工作目录或换仓库，严格模式下不允许——` +
          '它的子命令名可以照样是白名单里的那个，但跑的地方已经不在工作区里了',
      }
    }
    if (arg.startsWith('-')) {
      if (arg === '--version' || arg === '-v') {
        sub = 'version'
        break
      }
      // 其它前面的开关（--no-pager 之类）不影响子命令识别
      continue
    }
    sub = arg
    rest.push(...list.slice(i + 1))
    break
  }
  if (sub === '') {
    return {
      escaped: true,
      reason:
        'git 后面没有子命令；checkStrictEval 开启时只放行只读子命令（' + `${GIT_READONLY_SUBCOMMANDS.join(' / ')}）`,
    }
  }
  const lowered = sub.toLowerCase()
  if (!GIT_READONLY_SUBCOMMANDS.includes(lowered)) {
    return {
      escaped: true,
      reason:
        `git ${sub} 不在严格模式的只读子命令白名单里（只放行 ${GIT_READONLY_SUBCOMMANDS.join(' / ')}）。` +
        'git 里能执行外部命令的子命令不止一种——rebase -x / bisect run / submodule foreach / ' +
        'difftool --extcmd 都算，逐条补黑名单补不完，所以严格模式改成白名单',
    }
  }
  // 白名单内的子命令仍不许把危险配置挂上去（-c / --config-env / --exec 已在上面查过，
  // 这里再看一眼子命令后面那些参数里的执行类开关）。
  for (const arg of rest) {
    const head = arg.split('=')[0]
    if (head === '-x' || head === '--exec' || head === '--extcmd') {
      return { escaped: true, reason: `git ${sub} ${head} 会执行外部命令，严格模式下不允许` }
    }
    // `diff --no-index`：不受仓库约束，能拿任意两个路径比，等于任意文件读取。
    if (lowered === 'diff' && head === '--no-index') {
      return {
        escaped: true,
        reason: 'git diff --no-index 不受仓库约束，能读工作区外的任意文件，严格模式下不允许',
      }
    }
    // `hash-object -w`：往对象库里写任意内容。只读的 hash-object 放行，写的不放。
    if (lowered === 'hash-object' && (head === '-w' || head === '--stdin' || head === '--stdin-paths')) {
      return {
        escaped: true,
        reason: `git hash-object ${head} 会往对象库写内容（或从标准输入读路径），严格模式下不允许`,
      }
    }
    // `cat-file --batch-all-objects`：把整个对象库批量导出来。
    if (lowered === 'cat-file' && head === '--batch-all-objects') {
      return { escaped: true, reason: 'git cat-file --batch-all-objects 会批量导出整个对象库，严格模式下不允许' }
    }
  }
  return { escaped: false }
}

export function checkCodeEscape(name, args, strictEval = false) {
  const alwaysBlocked = ALWAYS_BLOCKED_ESCAPE_FLAGS[name]
  if (Array.isArray(alwaysBlocked) && alwaysBlocked.length > 0) {
    for (const arg of args) {
      const head = arg.split('=')[0]
      if (alwaysBlocked.includes(arg) || alwaysBlocked.includes(head)) {
        return {
          escaped: true,
          reason: `${name} ${head} 会预加载或注入外部模块，等于绕过白名单`,
        }
      }
    }
  }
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
        // 紧贴取值：`python -cprint(1)` / `node --eval=1`（= 之外那种）
        for (const flag of ATTACHED_VALUE_FLAGS[name] ?? []) {
          if (arg.length > flag.length && arg.startsWith(flag) && !arg.startsWith(`${flag}=`)) {
            return {
              escaped: true,
              reason: strictEval
                ? `${name} ${flag} 等于直接执行一段代码（checkStrictEval 已开启，这类调用一律拒）`
                : `${name} ${flag} 会再起一个解释器，等于绕过白名单`,
            }
          }
        }
      }
    }
  }
  // python -m pytest 常见且正常，但 -m runpy / -m http.server 等危险模块不能放。
  if (name === 'python' || name === 'python3') {
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]
      let modName
      if (arg === '-m') modName = args[i + 1] ?? ''
      else if (arg.startsWith('-m') && arg.length > 2) modName = arg.slice(2)
      if (modName !== undefined) {
        const normalized = modName.trim().toLowerCase()
        if (strictEval) {
          return { escaped: true, reason: `${name} -m ${normalized} 在严格模式下不允许调用模块入口` }
        }
        if (PYTHON_DANGEROUS_MODULES.has(normalized)) {
          return { escaped: true, reason: `${name} -m ${normalized} 属于高危模块，不允许在判据里执行` }
        }
      }
    }
  }
  // git -c key=value / -c=key=value / --config-env=key=var / --upload-pack / config 子命令
  if (name === 'git') {
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]
      const head = arg.split('=')[0]
      if (GIT_ESCAPE_FLAGS.includes(head)) {
        return { escaped: true, reason: `git ${head} 会调用外部命令，不允许在判据里使用` }
      }
      let assignment
      if (arg === '-c') assignment = args[i + 1] ?? ''
      else if (arg.startsWith('-c=')) assignment = arg.slice(3)
      else if (arg.startsWith('-c') && arg.length > 2) assignment = arg.slice(2)
      else if (arg === '--config-env') assignment = args[i + 1] ?? ''
      else if (arg.startsWith('--config-env=')) assignment = arg.slice('--config-env='.length)
      if (assignment !== undefined) {
        const key = assignment.split('=')[0].trim()
        if (GIT_DANGEROUS_CONFIG.test(key)) {
          return { escaped: true, reason: `git -c ${key} 会把任意命令挂到 git 上执行，换成不带这条配置的写法` }
        }
      }
    }
    // `git config <key> <value>` 是同一件事的另一种写法。
    //
    // 只认 -c 是漏的：core.pager / core.hooksPath / core.fsmonitor 这些键
    // 走子命令一样能改，改完 git 就会执行外部命令——实测 `git config
    // --global core.pager "x"` 当时是放行的，而 `git -ccore.pager=x` 被拒。
    // 一条拦一条放，等于这条规则只在一种写法上成立。
    const configVerdict = gitConfigSubcommandVerdict(args)
    if (configVerdict.escaped) return configVerdict
    // 严格模式：黑名单之外再套一层只读白名单。
    //
    // 顺序放在配置检查之后：`git -c core.pager=x log`、`git config core.pager x`
    // 这些已经能给出一句点名到键的理由，比「不在白名单里」有用得多。
    // 走不到那两条的（rebase -x / bisect run / submodule foreach / difftool
    // --extcmd），由白名单兜底。
    if (strictEval) {
      const strictVerdict = gitStrictSubcommandVerdict(args)
      if (strictVerdict.escaped) return strictVerdict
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
  const names = [...DEFAULT_ALLOWED_COMMANDS, ...extra.split(/[,\s]+/u)].map(commandNameOf).filter(name => name !== '')
  return [...new Set(names)]
}

export function tokenizeCommandStrict(cmd) {
  const text = typeof cmd === 'string' ? cmd : ''
  const tokens = []
  let current = ''
  let quote = ''
  let started = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote !== '') {
      if (quote === '"' && ch === '\\') {
        const next = text[i + 1]
        if (next === '"' || next === '\\') {
          current += next
          i += 1
          continue
        }
      }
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
  return { tokens, unclosedQuote: quote !== '' }
}

export function tokenizeCommand(cmd) {
  return tokenizeCommandStrict(cmd).tokens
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

/**
 * 词法上属于 shell 的元字符，出现在引号外就不能当普通参数。
 *
 * `execFile` 不走 shell，所以这些符号不会真的被解释——后果不是「越权执行」，
 * 而是**命令被静默截断**：`node ok.mjs && node fail.mjs` 里后半段被当成
 * 普通 argv 传给第一个 node，ok 退出 0 就记成了 PASS，fail.mjs 根本没跑。
 * 假 PASS 比报错危险，所以这里直接拒，让人拆成多条 check 或写进 package.json。
 */
function shellMetaReason(cmd) {
  const text = typeof cmd === 'string' ? cmd : ''
  let quote = ''
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote !== '') {
      if (quote === '"' && ch === '\\') {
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
    if (ch === '&' || ch === '|' || ch === ';' || ch === '>' || ch === '<') {
      const pair = ch === '&' || ch === '|' ? text[i + 1] === ch : text[i + 1] === ch
      return `不支持复合命令或重定向（引号外出现「${pair ? ch + ch : ch}」）：把命令拆成多条 check，或写进 package.json scripts`
    }
    if (ch === '`') {
      return '不支持命令替换（引号外出现反引号）：把命令拆成多条 check，或写进 package.json scripts'
    }
    if (ch === '$' && text[i + 1] === '(') {
      return '不支持命令替换（引号外出现 $( ）：把命令拆成多条 check，或写进 package.json scripts'
    }
    if (ch === '*' || ch === '?') {
      return `不支持通配符（引号外出现「${ch}」）：命令不经过 shell，通配符不会被展开`
    }
  }
  return ''
}

export function checkDenial(cmd, allowed, options = {}) {
  const list = Array.isArray(allowed) ? allowed : DEFAULT_ALLOWED_COMMANDS
  if (typeof cmd !== 'string' || cmd.trim() === '') return { denied: true, reason: 'check 是空的' }
  if (/[\r\n\0]/u.test(cmd)) return { denied: true, reason: 'check 命令里不能包含换行或空字符' }
  const metaReason = shellMetaReason(cmd)
  if (metaReason !== '') return { denied: true, reason: metaReason }
  const { tokens, unclosedQuote } = tokenizeCommandStrict(cmd)
  if (unclosedQuote) return { denied: true, reason: 'check 命令里有未闭合的引号' }
  const name = commandNameOf(tokens[0] ?? '')
  if (name === '') return { denied: true, reason: '认不出命令名' }
  if (!list.includes(name)) {
    return { denied: true, reason: `命令 ${name} 不在白名单里（只放行 ${list.join(' / ')}）` }
  }
  const args = tokens.slice(1)
  // 名字在白名单里还有几种绕过路子（npm exec / pnpm dlx / git -c 挂命令）。
  // eval 类开关默认放行——那是写轻量判据的正常写法，见 CODE_ESCAPE_FLAGS 的说明。
  const escapeVerdict = checkCodeEscape(name, args, options.strictEval === true)
  if (escapeVerdict.escaped) return { denied: true, reason: escapeVerdict.reason }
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
 * 把一条参数转成「写进批处理也原样到达程序」的写法。
 *
 * 为什么需要它：`.cmd` / `.bat` 目标在 Windows 上只能经 cmd.exe 起，而写进
 * 批处理的参数会被**两层**解析：
 *
 *   1. 批处理先做变量展开，`%` 会被吃掉（`100%` → `100`，`%PATH%` → 一长串路径）；
 *   2. 解析器还会**按引号状态**处理 `& | < >`。引号一旦提前闭合，后面的 `&`
 *      就是命令分隔符，`echo INJECTED` 会真的执行。
 *   3. 目标程序最后按 CommandLineToArgvW / CRT 规则切参数：连续反斜杠只有在
 *      双引号前、或位于参数末尾时才翻倍。
 *
 * 早先这里只做了第 3 层（双引号写成 `\"`），那套规则 cmd 不认——`\"` 里的
 * 引号在 cmd 眼里既不是转义也不是边界，于是参数 `a" & echo INJECTED & "`
 * 真的执行出了 `echo INJECTED`（tests/bat-quoting.test.mjs 的基线）。
 *
 * 现在的写法把三层一起对上：
 *   · 内部双引号写成 `""`（cmd 认这个），同时按 CRT 规则把前面的反斜杠翻倍；
 *   · `%` → `%%`，只看百分号，不参与反斜杠计算；
 *   · 整串再包一层引号，让 cmd 始终处在「引号内」，`& | < >` 就不会断开命令。
 *
 * 实测（同一台机器、真 .bat 包装、目标用 `%*` 转发给 node 再回读 argv）：
 * 注入用例 `a" & echo INJECTED & "`、`x" | echo INJECTED`、`x" > f.txt`、
 * `x" < nul & echo INJECTED` 全部逐字回读、一个都没执行；`%PATH%`、`%*`、
 * `100%`、`a"b`、`trailing\`、中文空格路径、emoji 也都逐字一致。
 *
 * 也试过两条路，都在别的形状上翻车，记在这里别再走一遍：
 *   · caret 转义（`&` → `^&`）：caret 的个数取决于字符处在引号内还是引号外，
 *     而引号状态本身要先算一遍——两个不确定叠在一起，只能靠穷举调参。
 *   · `cmd /c ""bin" args"` 直接内联（不落 .bat）：`""` 在 `/s` 语义下会把
 *     首尾引号剥成一对，内部 `""` 于是重新变成引号边界，注入照样成立。
 *     必须落成批处理文件，`""` 才是「引号内的转义」。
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
      // `""` 交给 cmd 收掉一层、程序再收一层；前面的反斜杠只要翻一倍
      // （不是 CRT 那套 +1，因为这次不是用 `\"` 表示的）。
      out += `${'\\'.repeat(slashes * 2)}""`
      slashes = 0
      continue
    }
    out += '\\'.repeat(slashes) + ch
    slashes = 0
  }
  out += '\\'.repeat(slashes * 2) + '"'
  return out
}

/**
 * 参数里的 `&` `|` `<` `>` 怎么处理：照常写进 bat，由 `quoteForCmd` 负责让
 * 它们老实地留在参数里。
 *
 * 早先这里是一条**拒绝**规则：这几个字符出现在参数里就直接 exit 126，
 * 因为当时的 `quoteForCmd` 只写了 CRT 那一层，引号状态在 cmd 眼里是乱的，
 * 参数 `a" & echo INJECTED & "` 真的执行出了新命令。
 *
 * 拒绝是能堵住洞，但代价写错了人：`npm test -- --grep "a|b"` 这种判据会被
 * 判成「参数非法」，用户看到一条正确命令跑不起来，还以为是自己写错了。
 * 所以改成把引号写对：内部双引号写成 `""`，cmd 就始终待在引号内，
 * `& | < >` 不再断开命令。
 *
 * 实测（真 .bat 包装 + `%*` 转发 + node 回读 argv，见 tests/bat-quoting.test.mjs）：
 *   a" & echo INJECTED & "     → 逐字回读，没有 echo
 *   x" | echo INJECTED         → 逐字回读，没有管道
 *   x" > sentinel.txt          → 逐字回读，文件没建出来
 *   x" < nul & echo INJECTED   → 逐字回读，没有 echo
 *   a&b / x|y / x>y / a & b    → 逐字回读
 *
 * 换行和空字符依旧整体拒——那两个在批处理里没法表示，写进去就是改文件结构。
 */

export function escapeForSetLine(value) {
  return String(value ?? '')
    .replace(/%/gu, '%%')
    .replace(/\^/gu, '^^')
    .replace(/"/gu, '^"')
    .replace(/&/gu, '^&')
    .replace(/\|/gu, '^|')
    .replace(/</gu, '^<')
    .replace(/>/gu, '^>')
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
  //
  // 参数里的 `&` `|` `<` `>` 不再拒跑：`quoteForCmd` 现在把内部引号写成 `""`，
  // cmd 始终在引号内，这些字符就只是参数的一部分（实测逐字回读，理由见
  // 上面那段注释）。只有换行和空字符无法在批处理里表示，整体拒。
  let batPath
  const safeResolved = resolved.replace(/%/gu, '%%')
  if (/[\r\n\0]/u.test(resolved) || list.some(part => /[\r\n\0]/u.test(String(part ?? '')))) {
    return {
      file: resolved,
      args: list,
      viaCmd: false,
      resolved,
      invalid: true,
      invalidReason: '命令路径或参数里有换行或空字符，写进批处理会改掉文件结构',
    }
  }
  try {
    batPath = join(tmpdir(), `pf-run-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.bat`)
    const quotedArgs = list.map(part => quoteForCmd(part)).join(' ')
    const body = [
      '@echo off',
      // 延迟展开关掉，否则参数里的 `!` 会被当成变量吃掉。
      'setlocal DisableDelayedExpansion',
      'chcp 65001 >nul 2>&1',
      `"${safeResolved}"${quotedArgs === '' ? '' : ` ${quotedArgs}`}`,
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
      try {
        rmSync(batPath, { force: true })
      } catch {
        /* 删不掉就算了，在系统临时目录里 */
      }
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

  // 绝不能搜索 process.cwd()：否则工作区里放一个恶意 node.exe / git.exe
  // 就会劫持裸命令，直接绕过白名单。按 PATH → node 所在目录 → DSH 内置运行时兜底。
  const dirs = [...pathDirs(), ...dshRuntimeBinDirs()]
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
  if (resolved.invalid === true) {
    return Promise.resolve({
      exit: 126,
      output:
        typeof resolved.invalidReason === 'string' && resolved.invalidReason !== ''
          ? `拒绝执行：${resolved.invalidReason}`
          : '命令路径或参数包含非法的换行/空字符，拒绝执行',
    })
  }
  return new Promise(resolve => {
    execFile(
      resolved.file,
      resolved.args,
      {
        cwd,
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
        ...(env === undefined ? {} : { env }),
      },
      (error, stdout, stderr) => {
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
      },
    )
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
    const status =
      run.timedOut === true ? 'fail' : run.missing === true ? 'missing' : run.exit === expectExit ? 'pass' : 'fail'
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
