/**
 * 判据是不是「恒真」的——也就是「无论被验的东西是什么样，它都退出 0」。
 *
 * 存在理由（P0 第 1 条）：`flow init` 生成的模板里，第 1 条判据是
 *
 *   node -e "process.exit(0)"
 *
 * 那是个恒真检查。用户照着模板填完跑一轮，第 1 条要求拿到的 PASS 是命令
 * 自带的，跟代码有没有改对毫无关系——这正是这套东西最不能出的错：
 * **假通过比没判据更糟**，没判据至少报告里写着「未验证」。
 *
 * 判据本身在 `issues/issue.mjs` 里已经有了一份很细的实现
 * （`verdictSignalOf`，八层判定，为「一条命令能不能替 P1 销账」写的）。
 * 但那是**事后**判：等模型把命令写进问题单，再判断它配不配销账。
 * 而模板生成和 `flow run` 的预检都发生在**事前**——那时还没有问题单。
 *
 * 所以这里做的不是第二份判定逻辑，而是把同一个问题在事前问一次：
 *
 *   「这条命令，有没有一个能让它退非 0 的世界？」
 *
 * 答不上来就是恒真。判定分三层，宁可漏判也不误判（误判会把正当判据挡掉，
 * 那比放过一条恒真命令更让人难受）：
 *
 *   1. **剥壳**：`npx --yes true` / `npm exec -- true` 这类包运行器，剥到真命令再判。
 *   2. **白名单式的确凿恒真**：`true` / `:` / `echo` / `exit 0` / `node -e "process.exit(0)"`
 *      …——这些不是「看不出来」，是「看得很清楚就是恒真」。
 *   3. **判据不像能失败**：既没有断言语义、也不跑测试、也不是在跑一个判据脚本。
 *
 * 第 3 层只在**能确定**时判定，拿不准就放行并把理由带出来，让调用方自己决定
 * 是警告还是拦。
 *
 * @param {string} command 用户写的判据命令
 * @returns {{tautology: boolean, why: string, confident: boolean}}
 *   tautology=true 表示它是恒真；confident=false 表示「像是，但拿不准」
 */
export function tautologyVerdict(command) {
  const raw = typeof command === 'string' ? command.trim() : ''
  if (raw === '') return { tautology: true, why: '命令是空的，跑不出来任何东西', confident: true }

  const tokens = tokenize(raw)
  if (tokens.length === 0) return { tautology: true, why: '命令里没有一个可执行的词', confident: true }

  // ① 剥包运行器：`npx --yes true x` 真正跑的是 `true`。
  const inner = innerOf(tokens)
  if (inner !== undefined) {
    const sub = tautologyVerdict(inner.join(' '))
    if (sub.tautology === true) {
      return {
        tautology: true,
        why: `外层是包运行器，真正跑的是「${inner.join(' ')}」——${sub.why}`,
        confident: sub.confident,
      }
    }
    return { tautology: false, why: '', confident: true }
  }

  const head = String(tokens[0] ?? '')
    .toLowerCase()
    .replace(/^.*[\\/]/u, '')
    .replace(/\.(?:exe|cmd|bat|ps1)$/u, '')

  // ② 确凿恒真：这些命令的退出码跟被验对象没有因果关系。
  const CONSTANT_TRUE_HEADS = new Set([
    'true',
    ':',
    'echo',
    'print',
    'printf',
    'cat',
    'type',
    'more',
    'ls',
    'dir',
    'pwd',
    'cd',
    'where',
    'which',
    'printenv',
    'env',
    'set',
    'date',
    'whoami',
    'head',
    'tail',
    'wc',
    'stat',
    'sleep',
    'ver',
    'uname',
    'hostname',
    'uptime',
  ])
  if (CONSTANT_TRUE_HEADS.has(head) === true) {
    // `echo x | grep x` 这种尾巴里有验证动作的不能一刀切——管道最后一段
    // 才是真正决定退出码的那个。
    if (hasVerifyingTail(raw) !== true) {
      return { tautology: true, why: `「${head}」只看不判，退出码跟被验的东西没有因果关系`, confident: true }
    }
  }

  // ③ `exit 0` / `exit(0)`：常量退出码。
  if (head === 'exit') {
    const code = String(tokens[1] ?? '0').trim()
    if (code === '0') return { tautology: true, why: '「exit 0」是写死的成功码', confident: true }
    return { tautology: false, why: '', confident: true }
  }

  // ④ `node -e "process.exit(0)"` / `python -c "sys.exit(0)"`：
  //    引号里那段代码剥掉常量退出码之后，还剩下能判的东西吗？
  //
  //    这里的顺序要紧：**先看剥完还剩什么，再看剩下的是不是判据**。
  //    反过来先判「以 process.exit(N) 结尾」会把
  //    `if (r.status !== 'ok') process.exit(1)` 当成恒真——那是一条真判据，
  //    它有一个退 1 的世界。所以只有「剥完什么都不剩」才是恒真。
  //
  //    **退 0 才是恒真，退非 0 不是。** `node -e "process.exit(1)"` 是一条
  //    恒假判据：它一定红。恒真给出假通过（要拦），恒假给出的是一条永远过不去
  //    的判据——那会失败，但不会骗人，用户看得见。把它也拦掉，等于把「先写一条
  //    一定失败的判据占位」这种正当写法禁掉，而测试夹具里常用它造「判据红」的场景。
  const inline = inlineCodeOf(raw)
  if (inline === '' && INLINE_EVAL.test(raw) === true) {
    // `node -e ""`——给了内联入口但代码是空的。
    return { tautology: true, why: '内联代码是空的，跑完什么也没做', confident: true }
  }
  if (inline !== '') {
    // 整段只有一句常量退出码？先看它退的是不是 0。
    const onlyExit = /^(?:process\.exit|sys\.exit)\s*\(\s*(\d+)\s*\)\s*;?$/u.exec(inline.trim())
    if (onlyExit !== null) {
      const code = Number(onlyExit[1])
      if (code === 0) {
        return {
          tautology: true,
          why: `引号里只有一句写死的退出码（${inline.trim()}），跑完必然是同一个结果`,
          confident: true,
        }
      }
      // 退非 0：一定失败。它证明不了「修好了」，但也不会给出假通过——
      // 那不是这道闸要管的东西（用户会看见它红）。
      return { tautology: false, why: '', confident: true }
    }

    // 剥掉「只打印不算」的部分再判：`console.error('MISMATCH…'); process.exit(1)`
    // 是一条常见的判据写法——先打一行给人看，再按结果退码。打印本身不构成判断，
    // 剥完剩什么才是关键：只剩常量退出码就按那个码的语义判（退 0 恒真、退非 0 恒假）；
    // 还剩比较或断言，就是真判据。
    const withoutNoise = inline
      .replace(/\bconsole\.(?:log|error|warn|info|debug)\s*\((?:[^()]|\([^()]*\))*\)\s*;?/giu, ' ')
      .trim()
    const strippedOnlyExit = /^(?:process\.exit|sys\.exit)\s*\(\s*(\d+)\s*\)\s*;?$/u.exec(withoutNoise)
    if (strippedOnlyExit !== null) {
      const code = Number(strippedOnlyExit[1])
      if (code !== 0) return { tautology: false, why: '', confident: true }
      return {
        tautology: true,
        why: `引号里除了打印就只有一句写死的退 0（${inline.trim().slice(0, 40)}），跑完必然是同一个结果`,
        confident: true,
      }
    }

    const meaningful = withoutNoise.replace(/\b(?:process\.exit|sys\.exit)\s*\(\s*\d+\s*\)/giu, ' ').trim()
    const leftover = meaningful.replace(/[;\s]+/gu, '')
    if (leftover === '') {
      // 走到这儿说明有多句、但都是常量退出码。退 0 的那句才是恒真。
      return {
        tautology: /\b(?:process\.exit|sys\.exit)\s*\(\s*0\s*\)/u.test(inline),
        why: `引号里只有写死的退出码（${inline.trim().slice(0, 40)}），跑完必然是同一个结果`,
        confident: true,
      }
    }
    if (HAS_ASSERTION.test(meaningful) !== true) {
      return {
        tautology: true,
        why: `引号里的代码（${inline.trim().slice(0, 40)}）没有任何断言、比较或条件，跑完必然是同一个结果`,
        confident: true,
      }
    }
    return { tautology: false, why: '', confident: true }
  }

  // ⑤ 判据像不像「能失败」的那一类。判断顺序：先看有没有断言语义，再看
  //    是不是在跑测试，最后才看「跑的是不是一个脚本」。
  if (HAS_ASSERTION.test(raw) === true) return { tautology: false, why: '', confident: true }
  if (RUNS_TESTS.test(raw) === true) return { tautology: false, why: '', confident: true }
  // 跑一个脚本文件（`node check.mjs`、`./verify.sh`、`bash verify.sh`）——
  // 退出码由脚本自己决定，我们看不到里面，无从断定它是恒真。
  if (RUNS_SCRIPT.test(raw) === true) return { tautology: false, why: '', confident: false }
  if (hasVerifyingTail(raw) === true) return { tautology: false, why: '', confident: true }
  // 剩下的：既没断言、不跑测试、也不像判据脚本。但「不像判据」不等于「恒真」——
  // `npm run build` 就是一条会失败的构建命令，它证明不了业务要求，却也不是
  // 恒真。这类一律不判恒真（confident=false 表示「我们看不出它能不能失败」）。
  //
  // 这一层刻意不放宽：把「看不出来」当成「恒真」去拦，正常判据会被挡在门外，
  // 那个代价比放过一条弱判据更高——而弱判据另有零改动兜底（NO_CHANGE）在管。
  return { tautology: false, why: '', confident: false }
}

/** 有断言语义的词：出现任意一个就认为这条命令能失败。 */
const HAS_ASSERTION =
  /\b(assert|expect|throw|fail|should|must|require|rejects?|equal|notEqual|deepEqual|strictEqual|ok)\b|===|!==|==|!=|>=|<=|\.includes\(|\.startsWith\(|\.endsWith\(|\.match\(/iu

/** 跑测试的那几种典型入口。 */
const RUNS_TESTS =
  /\bnode\s+--test\b|\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|t)\b|\bpytest\b|\bpython[0-9.]*\s+-m\s+(?:pytest|unittest)\b|\bcargo\s+test\b|\bgo\s+test\b|\bdotnet\s+test\b|\bjest\b|\bvitest\b|\bmocha\b|\beslint\b|\bbiome\s+(?:check|lint)\b|\btsc\b/iu

/** 跑一个判据脚本：解释器后面跟一个非开关参数。 */
const RUNS_SCRIPT = /^\s*(?:node|deno|bun|python[0-9.]*|bash|sh|zsh|pwsh|powershell|\.{1,2}\/[^\s]+)\s+(?!-)\S+/iu

/** 内联求值入口（`-e` / `-c` / `--eval`），后面本该跟一段代码。 */
const INLINE_EVAL = /\s(?:-e|-c|--eval)\b/iu

/** 管道/分号后面那一段是检索或校验：`curl … | grep -q ok` 的退出码由尾段决定。 */
const VERIFY_TAIL = /[|;]|&&/u

/** 检索类命令名：管道尾巴里有它就是在真查东西。 */
const SEARCH_SIGNAL = /\b(?:grep|rg|ag|ack|findstr|select-string)\b/iu

/** 按空白和分隔符切词，够辨认第一个词与管道尾段。 */
function tokenize(command) {
  return String(command ?? '')
    .split(/[\s;&|]+/u)
    .map(part => part.trim())
    .filter(part => part !== '' && part.startsWith('#') !== true)
}

/** 管道/分号后面还有一段——`echo x | grep x` 的退出码由 `grep` 决定。 */
function hasVerifyingTail(command) {
  const joined = String(command ?? '')
  if (VERIFY_TAIL.test(joined) !== true) return false
  // 尾段里有断言语义、跑测试、或者做检索，就算「真在验」
  const tail = joined
    .split(/[|;]|&&/u)
    .slice(1)
    .join(' ')
  return HAS_ASSERTION.test(tail) === true || RUNS_TESTS.test(tail) === true || SEARCH_SIGNAL.test(tail) === true
}

/** 包运行器后面真正跑的那个命令。不是包运行器就返回 undefined。 */
function innerOf(tokens) {
  const [, first] = tokens
  const head = String(tokens[0] ?? '')
    .toLowerCase()
    .replace(/^.*[\\/]/u, '')
  if (!new Set(['npx', 'pnpm', 'yarn', 'bunx', 'npm']).has(head)) return undefined
  // npm/pnpm/yarn 只有在 exec / dlx / x 这种「跑别人的命令」的子命令下才算包运行器
  if (head !== 'npx' && head !== 'bunx') {
    const sub = String(first ?? '').toLowerCase()
    if (sub !== 'exec' && sub !== 'dlx' && sub !== 'x') return undefined
  }
  // 跳过所有开关（`--yes` / `-y` / `--`）
  let start = 1
  if (tokens[start] !== undefined && /^(exec|dlx|x)$/iu.test(tokens[start]) === true) start += 1
  while (start < tokens.length && tokens[start].startsWith('-') === true) start += 1
  if (start >= tokens.length) return undefined
  return tokens.slice(start)
}

/**
 * 命令里被引号包起来的那段**代码**，多条用换行拼。
 *
 * 不能把所有引号段都收进来。真实命令长这样：
 *
 *   "D:\…\node.exe" -e "process.exit(1)"
 *    ^^^^^^^^^^^^^^ 可执行文件路径也带引号，但它不是代码
 *
 * 第一版就是全收，于是 node 的路径被当成「内联代码」，判成「没有任何断言」→
 * 恒真。整条合法判据被拦掉，而理由读起来毫无道理（引号里那段是文件路径）。
 *
 * 所以只收**在内联求值开关后面**的那一段：`-e` / `-c` / `--eval` 之后的第一组
 * 引号。找不到开关就返回空串，让调用方走后面的路径判定。
 */
function inlineCodeOf(command) {
  const text = String(command ?? '')
  // 开关本身可能在引号里出现，也可能被反斜杠转义——只认「作为独立词出现」。
  const flag = /\s(?:-e|-c|--eval)\s+(?:"([^"]*)"|'([^']*)')/u.exec(text)
  if (flag === null) return ''
  return (flag[1] ?? flag[2] ?? '').trim()
}
