/**
 * Completion_Evidence.json 生成器。
 *
 * 目标是让验收结果机器可读，而不是一段模型写的自然语言总结。
 * 五个字段各自有明确的数据来源，拿不到就如实写 null，不编。
 *
 *   1 requirement_met  外部测试脚本的 exit code
 *   2 cost_incurred    watchdog 累计的 token 估算 + 人民币换算
 *   3 retry_count      state.json 的口径：每阶 attempt、返工、回滚
 *   4 files_modified   快照仓库的 git diff --numstat
 *   5 remaining_risks  QA_Report.md 的「可接受的风险」节 + 门控里的假设妥协
 *
 * 纯 Node，不依赖 ctx。
 */

import { execFile } from 'node:child_process'
import { writeFile, readFile, readdir, stat, rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { FLOW_DIR_NAME } from './shared/constants.mjs'
import { stripBom } from './shared/util.mjs'

export const EVIDENCE_FILE = 'Completion_Evidence.json'
// v2：加了 execution 段（宿主 / 版本 / 模型 / 沙箱 / 真实用量）。
// v3：cost_incurred 里的金额字段改名 —— estimated_usd → usd_from_estimated_tokens，
//     budget 里的 actual_usd → usd_from_actual_tokens。宿主从没报过钱，
//     所有金额都是插件按价目表折算的，名字里必须带出来。
//     旧字段一律不保留：留着两套叫法，读者永远分不清哪个是真的。
export const EVIDENCE_SCHEMA_VERSION = 3

/** 默认汇率。真要参赛就按当天牌价配，别用默认值。 */
const DEFAULT_CNY_RATE = 7.2

/** 测试脚本默认超时。跑集成测试可能慢，给足 10 分钟。 */
const DEFAULT_TEST_TIMEOUT_MS = 600000

/**
 * 试一下某条命令在不在。Windows 上 `python` 经常指向应用商店的占位程序，
 * 它退出码是 9009，直接拿来跑测试只会得到一条看不懂的失败。
 */
function commandWorks(command, cwd) {
  return new Promise(resolve => {
    const isWindows = process.platform === 'win32'
    execFile(
      isWindows ? 'cmd.exe' : '/bin/sh',
      isWindows ? ['/c', `${command} -V`] : ['-c', `${command} -V`],
      { cwd, timeout: 8000, windowsHide: true },
      error => resolve(error === null),
    )
  })
}

/** 直接跑一个可执行文件，不经过 shell。绝对路径用它，免得 cmd 把引号吃掉。 */
function fileWorks(file, args, cwd) {
  return new Promise(resolve => {
    execFile(file, args, { cwd, timeout: 8000, windowsHide: true }, error => resolve(error === null))
  })
}

/** 挑一个真能用的 Python 解释器；一个都没有就返回空字符串。 */
async function pickPython(cwd) {
  for (const candidate of ['python', 'py -3', 'python3']) {
    if (await commandWorks(candidate, cwd)) return candidate
  }
  // 系统 PATH 上一个都没有时，退到 DSH 自己带的那份解释器。
  // 装过 DSH 就有，比让证据包永远显示「测试没跑」有用。
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  let runtimes = []
  try {
    runtimes = await readdir(join(home, 'dsh-runtimes'))
  } catch {
    return ''
  }
  for (const name of runtimes) {
    const exe = join(home, 'dsh-runtimes', name, 'dependencies', 'python', 'python.exe')
    try {
      await stat(exe)
    } catch {
      continue
    }
    if (!await fileWorks(exe, ['-V'], cwd)) continue
    // 路径带空格才加引号：cmd /c 会把裸引号吃掉，无空格时加了反而坏事。
    return exe.includes(' ') ? `"${exe}"` : exe
  }
  return ''
}

/**
 * 猜**单个**目录该用哪条命令跑测试。只探这一层，不往下钻。
 *
 * 返回 { command, why }，猜不出来时 command 为空字符串。
 */
async function detectIn(cwd) {
  const has = async name => {
    try {
      await stat(join(cwd, name))
      return true
    } catch {
      return false
    }
  }

  // Node：只有真的写了 scripts.test 才跑，脚手架默认那句
  // "echo \"Error: no test specified\"" 不算测试。
  if (await has('package.json')) {
    try {
      const pkg = JSON.parse(stripBom(await readFile(join(cwd, 'package.json'), 'utf8')))
      const script = pkg?.scripts?.test
      if (typeof script === 'string' && script.trim() !== '' && !/no test specified/i.test(script)) {
        return { command: 'npm test', why: 'package.json 里有 scripts.test' }
      }
    } catch {
      // package.json 读不动就当作没有，接着往下猜
    }
  }

  for (const [file, command] of [
    ['go.mod', 'go test ./...'],
    ['Cargo.toml', 'cargo test'],
    ['pom.xml', 'mvn -q test'],
  ]) {
    if (await has(file)) return { command, why: `目录里有 ${file}` }
  }

  const hasPytestConfig = await has('pytest.ini') || await has('conftest.py')
    || await has('tox.ini') || await has('setup.cfg')

  let entries = []
  try {
    entries = await readdir(cwd)
  } catch {
    entries = []
  }
  const pyTest = entries.find(name => /^test_.+\.py$/.test(name)) ?? entries.find(name => /_test\.py$/.test(name))

  if (hasPytestConfig || pyTest !== undefined) {
    const pattern = pyTest === undefined
      ? 'test_*.py'
      : /^test_.+\.py$/.test(pyTest) ? 'test_*.py' : '*_test.py'
    const runner = hasPytestConfig ? '-m pytest -q' : `-m unittest discover -v -p ${pattern}`
    const why = hasPytestConfig ? '有 pytest 配置' : `目录里有 ${pyTest}`
    const py = await pickPython(cwd)
    // 一个能用的解释器都挑不出来时也给一条命令：让它照常去跑、照常留下
    // exit code，证据包里就能看出是环境缺 python，而不是活没干完。
    return {
      command: `${py === '' ? 'python' : py} ${runner}`,
      why: py === '' ? `${why}，但 PATH 上找不到可用的 python` : why,
    }
  }

  if (await has('Makefile')) {
    try {
      const body = await readFile(join(cwd, 'Makefile'), 'utf8')
      if (/^test\s*:/m.test(body)) return { command: 'make test', why: 'Makefile 里有 test 目标' }
    } catch {
      // 读不动就算了
    }
  }

  return { command: '', why: '没找到能自动跑的测试，也没配 testCommand' }
}

/** 扫一层子目录时跳过的目录，进去纯属浪费时间。 */
const SKIP_DIRS = new Set([
  'node_modules', '.git', '.project-flow', '.venv', 'venv',
  '__pycache__', 'dist', 'build', 'out', 'target', '.next',
])

/** 两个路径是不是同一个目录。Windows 不分大小写，也容忍末尾斜杠和相对写法。 */
function isSameDir(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false
  if (left.trim() === '' || right.trim() === '') return false
  const norm = p => resolve(p).replace(/[\\/]+$/u, '').toLowerCase()
  try {
    return norm(left) === norm(right)
  } catch {
    return false
  }
}

/**
 * 猜这个工作区该用哪条命令跑测试，以及该在哪个目录里跑。
 *
 * 只在 testCommand 留空或写 `auto` 时用。宁可猜错也不装作「没测试」：
 * 猜错至少留下 exit code 可查，不配 testCommand 只会让证据包永远显示
 * 「要求未满足」，而人一看那行就以为活没干完，其实只是没人告诉它跑什么。
 *
 * 先看工作区根目录，找不到就往下扫一层子目录——产物经常落在子目录里
 * （本机实测踩过：脚本和测试都在 csv2md/ 下，根目录干干净净，探测直接说没找到）。
 * 所以返回值多带一个 cwd，告诉调用方该在哪儿跑。
 *
 * @param options.flowRoot 当前工作流根目录。传了就在「往下扫一层」之前先判断
 *   这一层是不是根本身：是的话子目录属于别的项目，扫了只会抓错人。
 */
export async function detectTestCommand(cwd, options = {}) {
  if (typeof cwd !== 'string' || cwd.trim() === '') {
    return { command: '', why: '没有工作目录，猜不了', cwd: '' }
  }

  const direct = await detectIn(cwd)
  if (direct.command !== '') return { ...direct, cwd }

  /**
   * 这一层是工作流根目录时，不要往下扫。
   *
   * 2026-12-06 的现场：flow-bill-fix 在 D:\工作流 里跑，根目录没有测试，往下扫
   * 一层扫到 csv2md/test_csv2md.py（十二天前另一个项目的），跑通 exit 0，于是
   * 证据包里 requirement_met 被填成 true——那和本次任务毫无关系。一条「测试通过」
   * 挂在错误的对象上，比没有这一栏更糟：它会让人以为需求被外部测试验过了。
   *
   * 判据只看两件事，都指向「这一层是容器，不是项目」：
   *   1. 它就是配置里的 flowRoot（调用方传进来，最准）
   *   2. 目录名就叫「工作流」（新建的根还没跑过项目，没有项目名可对）
   *
   * 故意不拿「底下有 .project-flow」当判据：任何一个跑过 flow 的项目目录底下
   * 都有它，拿它当信号会把正常项目的产物目录也一起挡住。第一版就是这么写的，
   * 结果 D:\flow-codex-test 被判成工作流根，它自己的子目录再也不被扫。
   */
  const isContainer = isSameDir(cwd, options.flowRoot) || basename(cwd) === FLOW_DIR_NAME
  if (isContainer) {
    return {
      ...direct,
      why: `${direct.why}（这里是工作流根目录，子目录属于别的项目，不往下扫）`,
      cwd,
    }
  }

  let entries = []
  try {
    entries = await readdir(cwd, { withFileTypes: true })
  } catch {
    return { ...direct, cwd }
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue
    const sub = join(cwd, entry.name)
    const hit = await detectIn(sub)
    if (hit.command !== '') {
      return { ...hit, why: `${hit.why}（在 ${entry.name}/ 下）`, cwd: sub }
    }
  }

  return { ...direct, cwd }
}

/**
 * 跑外部测试脚本，只认 exit code。
 *
 * 用 shell 执行，因为用户写的是 `pnpm test` 这种带参数的命令行，
 * 不是单个可执行文件。
 */
export function runTestCommand(command, cwd, timeoutMs = DEFAULT_TEST_TIMEOUT_MS) {
  return new Promise(resolve => {
    const startedAt = Date.now()
    if (typeof command !== 'string' || command.trim() === '') {
      resolve({
        command: '',
        ran: false,
        ok: false,
        exitCode: null,
        durationMs: 0,
        stdoutTail: '',
        stderrTail: '',
        reason: '没有配置 testCommand',
      })
      return
    }

    const isWindows = process.platform === 'win32'
    const shell = isWindows ? 'cmd.exe' : '/bin/sh'
    const flag = isWindows ? '/c' : '-c'

    execFile(shell, [flag, command], {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    }, (error, stdout, stderr) => {
      const durationMs = Date.now() - startedAt
      // 非零退出、超时、命令不存在都会走到 error 分支。
      // exit code 0 是唯一算通过的情况，其余一律 false，不做推测。
      const exitCode = error === null
        ? 0
        : typeof error.code === 'number'
          ? error.code
          : null
      resolve({
        command,
        ran: true,
        ok: exitCode === 0,
        exitCode,
        durationMs,
        stdoutTail: String(stdout ?? '').slice(-4000),
        stderrTail: String(stderr ?? '').slice(-4000),
        reason: error === null
          ? 'exit code 0'
          : error.killed === true
            ? `超过 ${Math.round(timeoutMs / 1000)} 秒被终止`
            : exitCode === 9009 || exitCode === 127
              // 命令本身就没找到。Windows 上这条最常见的原因是 python
              // 指向了应用商店的占位程序，它退出码就是 9009。
              ? `exit code ${exitCode}：命令没找到，把解释器全路径写进 testCommand 再跑`
              : `exit code ${exitCode ?? '未知'}`,
      })
    })
  })
}

/**
 * 从快照仓库算每个文件的行数变化。
 *
 * 用 `diff --numstat` 而不是 `--name-status`：前者给「加了几行、删了几行」，
 * 后者只给文件列表。从第一轮实施前的快照到最后一次实施后的快照，
 * 这样多轮返工的结果会累加在一起，而不是只看最后一轮。
 *
 * 快照不可用（没有 git、或从没打过快照）时返回 undefined，调用方写 null。
 */
export async function collectFileChanges(gitRun, attempts, fallbackFiles) {
  const list = Array.isArray(attempts) ? attempts : []
  const first = list.find(item => typeof item?.before === 'string' && item.before !== '')
  const last = [...list].reverse().find(item => typeof item?.after === 'string' && item.after !== '')

  if (first === undefined || last === undefined) {
    // 没有快照：只能给文件清单，行数如实写 null
    const paths = Array.isArray(fallbackFiles) ? fallbackFiles : []
    if (paths.length === 0) return []
    return paths.map(path => ({
      path,
      change: 'modified',
      added_lines: null,
      deleted_lines: null,
      measured: false,
    }))
  }

  // numstat 给行数但不说文件是新增还是修改（纯追加也会是 +N/-0），
  // name-status 说类型但不给行数。两个都跑，按路径合起来。
  const [numstat, nameStatus] = await Promise.all([
    gitRun(['diff', '--numstat', '--no-renames', first.before, last.after, '--']),
    gitRun(['diff', '--name-status', '--no-renames', first.before, last.after, '--']),
  ])
  if (numstat.ok !== true) return undefined

  const kindOf = new Map()
  if (nameStatus.ok === true) {
    for (const line of nameStatus.stdout.split(/\r?\n/u)) {
      if (line.trim() === '') continue
      const [code, ...rest] = line.split('\t')
      const path = rest.join('\t').trim()
      if (path !== '') kindOf.set(path, code?.[0])
    }
  }

  const rows = numstat.stdout
    .split(/\r?\n/u)
    .filter(line => line.trim() !== '')
    .map(line => {
      const [added, deleted, ...rest] = line.split('\t')
      const path = rest.join('\t').trim()
      if (path === '') return undefined
      // 二进制文件 numstat 给的是 `-`，不是数字
      const isBinary = added === '-' || deleted === '-'
      const code = kindOf.get(path)
      return {
        path,
        change: code === 'A'
          ? 'added'
          : code === 'D'
            ? 'deleted'
            : code === 'M' || code === 'T'
              ? 'modified'
              // 没拿到 name-status 时才退回去看行数
              : Number(added) > 0 && Number(deleted) === 0
                ? 'added'
                : Number(added) === 0 && Number(deleted) > 0
                  ? 'deleted'
                  : 'modified',
        added_lines: isBinary ? null : Number(added),
        deleted_lines: isBinary ? null : Number(deleted),
        measured: !isBinary,
      }
    })
    .filter(entry => entry !== undefined)

  return rows
}

/** 从 QA_Report.md 里抠「可接受的风险」那一节。 */
export function extractRisks(qaText) {
  if (typeof qaText !== 'string' || qaText.trim() === '') return []
  const lines = qaText.split(/\r?\n/u)
  const risks = []
  let inSection = false
  for (const line of lines) {
    const heading = /^\s*#{1,6}\s*(.+)$/u.exec(line)
    if (heading !== null) {
      // 换到别的节就停止；标题里带「风险」才算命中
      inSection = /风险|risk/iu.test(heading[1])
      continue
    }
    if (!inSection) continue
    const item = /^\s*[-*·]\s*(.+)$/u.exec(line)
    if (item !== null && item[1].trim() !== '') risks.push(item[1].trim())
  }
  return risks
}

/** 把 token 数和单价换成钱。token 数一并带出去，证据包要用。 */
export function costOf({ inputTokens, outputTokens, pricing, cnyRate }) {
  const price = pricing ?? { input: 0, output: 0 }
  const rate = Number.isFinite(cnyRate) && cnyRate > 0 ? cnyRate : DEFAULT_CNY_RATE
  const input = Number.isFinite(inputTokens) ? inputTokens : 0
  const output = Number.isFinite(outputTokens) ? outputTokens : 0
  const usd = (input / 1e6) * price.input + (output / 1e6) * price.output
  return {
    inputTokens: input,
    outputTokens: output,
    estimated_usd: Number(usd.toFixed(6)),
    estimated_cny: Number((usd * rate).toFixed(4)),
    cny_rate: rate,
  }
}

/**
 * 组装整份证据包。
 *
 * 每个字段都标了 source，让评审一眼能看出这个数是测出来的还是估出来的。
 * 这一栏是给比赛看的，不是给日志看的——估的就是估的，不装精确。
 */
export async function buildEvidence(input) {
  const {
    project, artifacts, startedAt,
    intent, requirements,
    test, cost, counters, files, qa, assumptions, execution, budget,
  } = input

  const risks = [...new Set([
    ...(Array.isArray(qa?.acceptableRisks) ? qa.acceptableRisks : []),
    ...(Array.isArray(assumptions) ? assumptions : []),
  ])].filter(item => typeof item === 'string' && item.trim() !== '')

  // 宿主有没有报真实用量，决定了 cost_incurred 那一段该怎么说话。
  //
  // 以前 note 一律写「子会话不返回 token 用量」——那句话在 DSH 上成立，
  // 在 Codex 上不成立：codex 每个 turn 结束都在 turn.completed 里报真账。
  // 同一个文件里 execution.usage 摆着实报数字，隔壁却写着「拿不到用量」，
  // 评审一眼就会问「那这个 usage 是哪来的」。
  //
  // 实测差距也不小：一次三阶任务，按字符估 2213 token，codex 实报 113356，
  // 差 51 倍（大头是系统提示词和工具往返，那些不进我们数的字符里）。
  const usage = normalizeUsage(execution?.usage)
  const estimatedTokens = (cost?.inputTokens ?? 0) + (cost?.outputTokens ?? 0)
  const actualTokens = usage === null ? null : usage.input_tokens + usage.output_tokens
  const usageNote = actualTokens === null
    ? '子会话只返回文本、不返回 token 用量，这里按约 2.5 字符一 token 估算，与真实账单有偏差'
    : `宿主报了真实用量（见 execution.usage）：实报 ${actualTokens} token，这里是按字符估的 ${estimatedTokens}`
      + `（${estimatedTokens === 0 ? '没法比' : `约合实报的 ${Math.round((estimatedTokens / actualTokens) * 100)}%`}）。`
      + '这个估算只覆盖会话正文，不含系统提示词和工具往返，别当账单用。'

  return {
    schema_version: EVIDENCE_SCHEMA_VERSION,
    generated_at: new Date().toISOString(),
    project,
    artifacts,

    // 1
    requirement_met: test?.ok === true,
    requirement_source: {
      kind: 'external_test',
      command: test?.command ?? '',
      ran: test?.ran === true,
      exit_code: test?.exitCode ?? null,
      duration_ms: test?.durationMs ?? null,
      note: test?.reason ?? '',
    },

    // 2
    cost_incurred: {
      // token 是「数」出来的，金额是「折算」出来的——两者来源不同，别混着叫。
      //
      // 宿主（Codex）只报 token，从来没报过它收了多少钱。这里所有 usd / cny
      // 都是拿 token 乘插件内置或用户配置的价目表算出来的。叫 actual_usd 会让人
      // 以为那是账单，所以字段名一律写成 usd_from_xxx_tokens。
      input_tokens: cost?.inputTokens ?? 0,
      output_tokens: cost?.outputTokens ?? 0,
      total_tokens: (cost?.inputTokens ?? 0) + (cost?.outputTokens ?? 0),
      usd_from_estimated_tokens: cost?.estimated_usd ?? 0,
      cny_from_estimated_tokens: cost?.estimated_cny ?? 0,
      cny_rate: cost?.cny_rate ?? DEFAULT_CNY_RATE,
      // 子会话不返回 token 用量时这是按字符估的；宿主报了真账时它是对照组。
      // 两种情况的说法不一样，见上面 usageNote 的注释。
      method: 'estimated_from_characters',
      usd_basis: 'plugin_price_table',
      usd_note: '金额 = token × 插件价目表折算。宿主只报 token，不报钱；这一格不是宿主编单。',
      precision_note: usageNote,

      /**
       * 预算这块单独说清楚。
       *
       * 四个数分开摆，因为它们经常不是一回事：
       *   usd_from_estimated_tokens  按字符估的 token 折算出来（会明显偏低）
       *   usd_from_actual_tokens     宿主报的真 token 折算出来（宿主不报就是 null）
       *   enforced_usd               熔断时真正拿来比的那个 —— 取上面两个里大的
       *   enforced_basis             这次卡在哪一边
       *
       * 光给一个数看不出「这轮到底控住没有」，所以四个一起给。
       */
      budget: budget === null || budget === undefined ? null : {
        limit_usd: numOr(budget.limit_usd, 0),
        usd_from_estimated_tokens: numOr(budget.estimated_usd, 0),
        usd_from_actual_tokens: budget.actual_usd === null || budget.actual_usd === undefined
          ? null
          : numOr(budget.actual_usd, 0),
        enforced_usd: numOr(budget.enforced_usd, 0),
        enforced_basis: typeof budget.basis === 'string' ? budget.basis : 'estimated',
        exceeded: budget.exceeded === true,
        /**
         * 这个上限管到哪儿、管不到哪儿。
         *
         * 它是**每次调用前**熔断：pipeline 在 onAttempt 里查——也就是每起一次
         * 子会话、每重试一次之前都会查，不是每个阶段只查一次。所以正在执行的
         * 那一轮收不回来，实际花掉的钱可能比上限多一点。
         *
         * 字段名写 before_each_attempt 而不是 before_each_stage：后者会让人以为
         * 一个阶段只查一次，而一阶里重试三次就是三次开销。
         */
        enforcement: 'before_each_attempt',
        enforcement_note: '每次调用前熔断：超限后不再起新的子会话（含阶内重试），但正在跑的那一轮会跑完，所以实际可能略超上限。',
      },
    },

    // 3
    retry_count: {
      // total 只数「多花的次数」：阶内重试 + 返工 + 回滚。
      // 一次跑通的干净流程这里必须是 0，不能把每阶的第一次调用也算成重试。
      total: (counters?.stageRetries ?? 0) + (counters?.reworks ?? 0) + (counters?.rollbacks ?? 0),
      stage_retries: counters?.stageRetries ?? 0,
      by_stage: counters?.byStage ?? { plan: 0, build: 0, check: 0 },
      reworks: counters?.reworks ?? 0,
      rollbacks: counters?.rollbacks ?? 0,
      max_rework_reached: counters?.maxReworkReached === true,
      // 每阶调了几次子会话（含第一次）。和重试次数不是一个数，别混。
      stage_calls: counters?.stageCalls ?? 0,
    },

    // 4
    files_modified: Array.isArray(files) ? files : [],
    files_summary: {
      count: Array.isArray(files) ? files.length : 0,
      added_lines: sumOf(files, 'added_lines'),
      deleted_lines: sumOf(files, 'deleted_lines'),
      measured: Array.isArray(files) && files.length > 0 && files.every(entry => entry.measured === true),
    },

    // 5
    remaining_risks: risks,
    risk_sources: {
      from_qa_report: Array.isArray(qa?.acceptableRisks) ? qa.acceptableRisks.length : 0,
      from_assumptions: Array.isArray(assumptions) ? assumptions.length : 0,
    },

    // 给评审看的上下文，不算五个必填字段
    context: {
      intent: typeof intent === 'string' ? intent.slice(0, 2000) : '',
      requirement_count: Array.isArray(requirements) ? requirements.length : 0,
      quality_verdict: qa?.verdict ?? '',
      quality_reasons: Array.isArray(qa?.reasons) ? qa.reasons : [],
      started_at: startedAt ?? null,
    },

    /**
     * 这一轮是在什么环境里跑出来的。
     *
     * 之前这份证据包只写 project 和时间戳，别人拿到它无法回答最基本的三件事：
     * 哪个宿主、哪个版本、真实花了多少。既然对外说的是「机器可审计」，
     * 这几格就不能空着。
     *
     * usage 只在宿主真的报了用量时才有数（codex 每个 turn 结束都报真账）；
     * DSH 的子会话不返回 token，那边是 null。null 和 0 是两个意思，别混。
     */
    execution: {
      host: typeof execution?.host === 'string' ? execution.host : '',
      host_version: typeof execution?.host_version === 'string' ? execution.host_version : '',
      model: typeof execution?.model === 'string' ? execution.model : '',
      sandbox: typeof execution?.sandbox === 'string' ? execution.sandbox : '',
      mode: typeof execution?.mode === 'string' ? execution.mode : 'safe',
      usage,
    },
  }
}

/**
 * 宿主报的原始用量统一成证据包里的形状。
 *
 * 拿不到一律 null：写 0 会被读成「跑了但一个 token 没花」，那比空着更误导。
 * source 如实标出来源，让人知道这个数是谁说的。
 */
function normalizeUsage(raw) {
  if (raw === null || raw === undefined || typeof raw !== 'object') return null
  const num = value => (typeof value === 'number' && Number.isFinite(value) ? value : 0)
  const input = num(raw.input ?? raw.input_tokens)
  const output = num(raw.output ?? raw.output_tokens)
  const cached = num(raw.cached ?? raw.cached_input_tokens)
  const turns = num(raw.turns)
  // 一个字都没报过就是没数据，不是 0 消耗。
  if (input === 0 && output === 0 && cached === 0 && turns === 0) return null
  return {
    input_tokens: input,
    output_tokens: output,
    cached_tokens: cached,
    turns,
    source: 'codex.turn.completed',
  }
}

function sumOf(list, key) {
  if (!Array.isArray(list)) return 0
  let total = 0
  for (const entry of list) {
    const value = entry?.[key]
    if (typeof value === 'number' && Number.isFinite(value)) total += value
  }
  return total
}

/** 是数就用，不是就用兜底。JSON 里出现 NaN / Infinity 会让整份证据包读不了。 */
function numOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/**
 * 落盘。文件名固定，覆盖写——每次读取都是最新一次验收的结果。
 *
 * 先写同目录临时文件再 rename：这个包被 status 之类的只读工具随时读，
 * 半截 JSON 会让它们报「证据包损坏」，而那是写的时候被杀造成的，
 * 不是内容有问题。rename 是原子的，最坏只是丢掉这次更新。
 */
export async function writeEvidence(artifacts, evidence) {
  const path = join(artifacts, EVIDENCE_FILE)
  const text = `${JSON.stringify(evidence, null, 2)}\n`
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`
  try {
    await writeFile(tmp, text, 'utf8')
    await rename(tmp, path)
  } catch (error) {
    // Windows 上目标被占着时 rename 会失败；退回直接覆盖，总比丢掉这次更新好
    await writeFile(path, text, 'utf8')
    await rm(tmp, { force: true }).catch(() => {})
    if (error?.code !== 'EPERM' && error?.code !== 'EACCES') throw error
  }
  return path
}

/** 读回来。补丁里给 project_status 之类的只读工具用。 */
export async function readEvidence(artifacts) {
  try {
    return JSON.parse(stripBom(await readFile(join(artifacts, EVIDENCE_FILE), 'utf8')))
  } catch {
    return undefined
  }
}

/**
 * 一行摘要，塞进 project_run 的返回里。
 *
 * 测试行有三支，不是两支：`requirement_met` 为 false 有两种完全不同的来由——
 * 「跑了没过」和「压根没跑」。以前两支写法把没配 testCommand 的情况也印成
 * 「未通过」，同一条摘要里上半句写着 PASS、下半句写着未通过，自己打自己。
 * 现在按 requirement_source.ran 先分流，没跑就如实说没跑并给出原因。
 */
export function evidenceSummary(evidence, path) {
  const cost = evidence.cost_incurred
  const retry = evidence.retry_count
  const source = evidence.requirement_source ?? {}
  const exitCode = source.exit_code ?? null

  let testLine
  if (source.ran !== true) {
    const note = typeof source.note === 'string' ? source.note.trim() : ''
    testLine = `· 测试 未跑（原因：${note === '' ? '没有配置 testCommand' : note}）`
  } else if (evidence.requirement_met === true) {
    testLine = `· 测试 通过（exit ${exitCode ?? 0}）`
  } else {
    testLine = `· 测试 未通过（exit ${exitCode ?? '未知'}）`
  }

  return [
    `完成证据包：${path}`,
    testLine,
    // 这个数是插件按字符估的，子会话拿不到 token 用量；必须写明白，
    // 否则会和下面 codex 自己实报的用量并排出现、被当成同一份账单。
    `· 消耗约 ${cost.total_tokens} token ≈ ¥${cost.cny_from_estimated_tokens}`
      + '（插件按字符估算，金额按价目表折算；不是宿主账单）',
    `· 重试 ${retry.total} 次（阶内 ${retry.stage_retries ?? 0}，返工 ${retry.reworks}，回滚 ${retry.rollbacks}）`,
    `· 改动 ${evidence.files_summary.count} 个文件 +${evidence.files_summary.added_lines}/-${evidence.files_summary.deleted_lines} 行`,
    `· 残留风险 ${evidence.remaining_risks.length} 条`,
  ].join('\n')
}