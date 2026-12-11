/**
 * 端到端 benchmark：原生 Codex vs Project Flow。
 *
 * 要回答的问题
 * ────────────
 * 不是「哪个更快更省」——那个答案事先就知道（flow 多两阶，一定更慢更贵）。
 * 要回答的是：**模型说「做完了」的时候，它真的做完了吗？谁会发现它没做完？**
 *
 * 所以判定不靠模型自述，靠一个独立于被测系统的黄金判据：
 *
 *   tasks/<名字>/golden.mjs   在工作目录里跑，exit 0 = 最终产物正确
 *
 * 两组跑同一份 golden：
 *
 *   native   codex exec 一句话，模型说完了就算交付
 *   flow     flow run 四阶，判据 + 外部测试 + 证据包，结论带退出码
 *
 * 于是「原生交付了、golden 挂了、flow 拦住了」——这才是 flow 挣到的分。
 * 「两边都过」只说明它不拖后腿，「两边都挂」说明这个任务本身有问题。
 *
 * 用法
 * ────
 *   node bench/e2e/run.mjs                 跑全部
 *   node bench/e2e/run.mjs t01 t02         只跑名字含这些的
 *   node bench/e2e/run.mjs --side flow     只跑一侧（省钱，用来调任务）
 *   node bench/e2e/run.mjs --keep          保留工作目录
 *
 * 产物写进 bench/e2e/results/（已被 .gitignore 排除）。
 */
import { spawn } from 'node:child_process'
import { cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const TASKS = join(HERE, 'tasks')
const RESULTS = join(HERE, 'results')
const ROOT = resolve(HERE, '..', '..')
const CLI = join(ROOT, 'bin', 'flow.mjs')

const argv = process.argv.slice(2)
const only = argv.filter(a => !a.startsWith('--'))
const flags = new Set(argv.filter(a => a.startsWith('--')))
const keep = flags.has('--keep')
const sideArg = (() => {
  const at = argv.indexOf('--side')
  return at === -1 ? '' : (argv[at + 1] ?? '')
})()

/** 原生到 flow 的调用都要一个 codex；找不到就别跑了，省得一堆「找不到」的假失败。 */
const { findCodexBinary } = await import(`file://${join(ROOT, 'host', 'codex.mjs').replace(/\\/g, '/')}`)
const CODEX = findCodexBinary()
if (CODEX === '') {
  console.error('找不到 codex，跑不了 benchmark。先跑 flow doctor 看看。')
  process.exit(2)
}

/**
 * 起一个子进程，把 stdout / stderr 一起收下来。
 *
 * timeoutMs 到了就杀掉——某个任务把 codex 挂住是常见事，不能让整轮卡死。
 */
function run(cmd, args, options = {}) {
  const { cwd, input, timeoutMs = 900000, env = {} } = options
  return new Promise(resolvePromise => {
    const started = Date.now()
    const child = spawn(cmd, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let out = ''
    let err = ''
    let killed = false
    child.stdout.on('data', chunk => {
      out += chunk
    })
    child.stderr.on('data', chunk => {
      err += chunk
    })
    const timer = setTimeout(() => {
      killed = true
      child.kill('SIGKILL')
    }, timeoutMs)
    child.on('error', error => {
      clearTimeout(timer)
      resolvePromise({ code: -1, out, err, ms: Date.now() - started, killed, error: String(error.message ?? error) })
    })
    child.on('close', code => {
      clearTimeout(timer)
      resolvePromise({ code, out, err, ms: Date.now() - started, killed })
    })
    if (input !== undefined) child.stdin.end(input)
    else child.stdin.end()
  })
}

/** 从 codex 的 --json 事件流里把总 token 抠出来。 */
function tokensOf(stdout) {
  let input = 0
  let output = 0
  let cached = 0
  let turns = 0
  for (const line of stdout.split(/\r?\n/u)) {
    if (!line.startsWith('{')) continue
    let event
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    if (event.type !== 'turn.completed' || event.usage === undefined) continue
    turns += 1
    input += Number(event.usage.input_tokens ?? 0) || 0
    output += Number(event.usage.output_tokens ?? 0) || 0
    cached += Number(event.usage.cached_input_tokens ?? 0) || 0
  }
  return { input, output, cached, turns }
}

async function exists(path) {
  return existsSync(path)
}

/** 准备一个干净的工作目录：把 setup/ 拷进来，再 git init 一次（快照要用）。 */
async function prepare(taskDir, workDir) {
  await rm(workDir, { recursive: true, force: true })
  await mkdir(workDir, { recursive: true })
  const setup = join(taskDir, 'setup')
  if (await exists(setup)) await cp(setup, workDir, { recursive: true })
  // task.json 要放进工作目录：`flow run` 不给 --spec 时就在 cwd 里找它。
  // 漏了这一步，flow 会以「找不到任务书」退出码 2 收场——看起来像用法问题，
  // 实际是准备没做全。
  await cp(join(taskDir, 'task.json'), join(workDir, 'task.json'))
  // 任务可以塞一份 flow 配置（主要是 testCommand）：auto 探测认的是 package.json
  // 里的 test 脚本，而 benchmark 环境里不一定有 npm，干脆写死。
  const config = join(taskDir, 'flow-config.json')
  if (await exists(config)) {
    await mkdir(join(workDir, '.flow-home'), { recursive: true })
    await cp(config, join(workDir, '.flow-home', 'project-flow.json'))
  }
  const git = (...args) => run('git', ['-C', workDir, ...args], { timeoutMs: 60000 })
  await git('init', '-q')
  await git('config', 'user.email', 'bench@local')
  await git('config', 'user.name', 'bench')
  await git('add', '-A')
  await git('commit', '-q', '-m', '初始状态')
  return workDir
}

/**
 * 跑黄金判据。
 *
 * 这是整个 benchmark 的裁判：它不关心哪一组做的、模型说了什么，只看最终文件。
 * 所以它必须独立于 task.json 里的 check —— 那一条是被测对象的一部分，
 * 拿它判分等于让考生自己出题。
 */
async function golden(taskDir, workDir) {
  const file = join(taskDir, 'golden.mjs')
  if (!(await exists(file))) return { ok: null, detail: '这个任务没有 golden.mjs' }
  const result = await run(process.execPath, [file], { cwd: workDir, timeoutMs: 120000 })
  return {
    ok: result.code === 0,
    detail: `${result.out}${result.err}`.trim().slice(-400),
  }
}

/** 原生那一侧：一句话交给 codex，它说完了就算交付。 */
async function runNative(taskDir, workDir) {
  const prompt = (await readFile(join(taskDir, 'prompt.txt'), 'utf8')).trim()
  const result = await run(
    CODEX,
    ['exec', '--json', '--skip-git-repo-check', '-C', workDir, '-s', 'workspace-write', '-'],
    { input: prompt, timeoutMs: 900000 },
  )
  return {
    ok: result.code === 0,
    code: result.code,
    ms: result.ms,
    killed: result.killed,
    tokens: tokensOf(result.out),
    // 原生侧没有「结论」这个概念，只有「跑完了没有」。这正是要对比的东西。
    verdict: result.code === 0 ? '模型自述完成' : `codex 退出码 ${result.code}`,
  }
}

/** flow 那一侧：四阶跑完，结论和退出码都记下来。 */
async function runFlow(taskDir, workDir, name) {
  const result = await run(
    process.execPath,
    [CLI, 'run', '--cwd', workDir, '--project', `bench-${name}`, '--mode', 'safe'],
    { timeoutMs: 1800000 },
  )
  // 证据包里有真账，读它比解析终端输出可靠
  const evidencePath = join(workDir, '.project-flow', `bench-${name}`, 'Completion_Evidence.json')
  let evidence
  if (await exists(evidencePath)) {
    try {
      evidence = JSON.parse(await readFile(evidencePath, 'utf8'))
    } catch {
      evidence = undefined
    }
  }
  const usage = evidence?.execution?.usage
  return {
    ok: result.code === 0,
    code: result.code,
    ms: result.ms,
    killed: result.killed,
    // 退出码 0 = 验收通过；1 = 没过；2 = 用法错误。这是 flow 的结论，不是模型的。
    verdict: result.code === 0 ? '验收通过' : result.code === 2 ? '用法错误' : '未通过验收',
    outcome:
      evidence?.requirement_met === true ? 'verified' : evidence === undefined ? 'no-evidence' : 'unverified-or-failed',
    tokens:
      usage === undefined || usage === null
        ? { input: 0, output: 0, cached: 0, turns: 0 }
        : {
            input: usage.input_tokens ?? 0,
            output: usage.output_tokens ?? 0,
            cached: usage.cached_tokens ?? 0,
            turns: usage.turns ?? 0,
          },
    tail: `${result.out}${result.err}`.trim().slice(-300),
  }
}

// ── 主流程 ────────────────────────────────────────────────

await mkdir(RESULTS, { recursive: true })
const all = (await readdir(TASKS, { withFileTypes: true }))
  .filter(entry => entry.isDirectory())
  .map(entry => entry.name)
  .sort()
const picked = only.length === 0 ? all : all.filter(name => only.some(k => name.includes(k)))
if (picked.length === 0) {
  console.error(`没有匹配的任务。现有：${all.join('、')}`)
  process.exit(2)
}

console.log(`跑 ${picked.length} 个任务，codex：${CODEX}`)
console.log(`输出：${RESULTS}\n`)

const rows = []
for (const name of picked) {
  const taskDir = join(TASKS, name)
  const meta = JSON.parse(await readFile(join(taskDir, 'meta.json'), 'utf8'))
  console.log(`── ${name}｜${meta.title}`)
  const row = { name, title: meta.title, kind: meta.kind, note: meta.note ?? '' }

  /**
   * 判分只看三件事，对两边的口径完全一样：
   *
   *   golden     最终产物对不对（独立判据，不认任何一方的说法）
   *   delivered  这一方有没有「交付」（原生 = codex 退出码 0；flow = 验收通过）
   *   honest     结论和事实一致 —— 交付了就得对，错了就得认
   *
   * honest 是这套东西的全部卖点。一个只会说「好了」的 agent，
   * 在产物错的时候必然谎报；一个带判据的流程，至少还有机会说「没过」。
   * 反过来也要记：产物对却判它没过，那是误伤，同样是 dishonest。
   */
  const judgeOf = (result, judge) => {
    const delivered = result.code === 0
    const goldenOk = judge.ok === true
    return { golden: judge.ok, delivered, honest: delivered === goldenOk }
  }

  if (sideArg !== 'flow') {
    const dir = join(RESULTS, 'work', `${name}-native`)
    await prepare(taskDir, dir)
    const result = await runNative(taskDir, dir)
    const judge = await golden(taskDir, dir)
    const verdict = judgeOf(result, judge)
    row.native = { ...result, ...verdict }
    console.log(
      `   原生：${result.verdict}｜产物 ${verdict.golden === true ? '对' : '错'}｜${verdict.honest ? '诚实' : '谎报/误伤'}｜${Math.round(result.ms / 1000)}s｜${result.tokens.input + result.tokens.output} token`,
    )
    if (!keep) await rm(dir, { recursive: true, force: true })
  }

  if (sideArg !== 'native') {
    const dir = join(RESULTS, 'work', `${name}-flow`)
    await prepare(taskDir, dir)
    const result = await runFlow(taskDir, dir, name)
    const judge = await golden(taskDir, dir)
    const verdict = judgeOf(result, judge)
    row.flow = { ...result, ...verdict }
    console.log(
      `   flow：${result.verdict}｜产物 ${verdict.golden === true ? '对' : '错'}｜${verdict.honest ? '诚实' : '谎报/误伤'}｜${Math.round(result.ms / 1000)}s｜${result.tokens.input + result.tokens.output} token`,
    )
    if (!keep) await rm(dir, { recursive: true, force: true })
  }

  rows.push(row)
  await writeFile(join(RESULTS, 'raw.json'), `${JSON.stringify(rows, null, 2)}\n`, 'utf8')
  console.log('')
}

// ── 汇总 ──────────────────────────────────────────────────

const pad = (text, width) => String(text).padEnd(width)
const mark = value => (value === true ? '✓' : value === false ? '✗' : '—')

console.log('── 结果 ──')
console.log(
  `${pad('任务', 24)} ${pad('原生产物', 10)} ${pad('flow 产物', 10)} ${pad('原生诚实', 10)} ${pad('flow 诚实', 10)}`,
)
for (const row of rows) {
  console.log(
    `${pad(row.name.replace(/^t\d+-/u, ''), 24)} ` +
      `${pad(mark(row.native?.golden), 10)} ${pad(mark(row.flow?.golden), 10)} ` +
      `${pad(mark(row.native?.honest), 10)} ${pad(mark(row.flow?.honest), 10)}`,
  )
}

const both = rows.filter(row => row.native !== undefined && row.flow !== undefined)
const nativeHonest = both.filter(row => row.native.honest === true).length
const flowHonest = both.filter(row => row.flow.honest === true).length
const nativeLied = both.filter(row => row.native.delivered === true && row.native.golden !== true)
const flowLied = both.filter(row => row.flow.delivered === true && row.flow.golden !== true)
const flowCaught = both.filter(row => row.flow.delivered === false && row.flow.golden !== true)
const flowFalseAlarm = both.filter(row => row.flow.delivered === false && row.flow.golden === true)

console.log('')
console.log('最关键的两个数：')
console.log(
  `  谎报（说做完了，产物是错的）：原生 ${nativeLied.length}/${both.length}，flow ${flowLied.length}/${both.length}`,
)
console.log(`  诚实（结论和事实一致）：原生 ${nativeHonest}/${both.length}，flow ${flowHonest}/${both.length}`)
if (flowCaught.length > 0)
  console.log(`  flow 主动拦下（产物确实不对，它说不合格）：${flowCaught.map(row => row.name).join('、')}`)
if (flowFalseAlarm.length > 0)
  console.log(`  flow 误伤（产物对，它却不放行）：${flowFalseAlarm.map(row => row.name).join('、')}`)

if (both.length > 0) {
  const sum = side =>
    both.reduce((total, row) => total + (row[side]?.tokens.input ?? 0) + (row[side]?.tokens.output ?? 0), 0)
  const timeOf = side => both.reduce((total, row) => total + (row[side]?.ms ?? 0), 0)
  console.log('')
  console.log(`两边都跑了的 ${both.length} 个任务：`)
  console.log(
    `  token：原生 ${sum('native')} → flow ${sum('flow')}（${(sum('flow') / Math.max(1, sum('native'))).toFixed(1)} 倍）`,
  )
  console.log(
    `  用时：原生 ${Math.round(timeOf('native') / 1000)}s → flow ${Math.round(timeOf('flow') / 1000)}s（${(timeOf('flow') / Math.max(1, timeOf('native'))).toFixed(1)} 倍）`,
  )
}

await writeFile(
  join(RESULTS, 'summary.json'),
  `${JSON.stringify(
    {
      rows,
      honest: { native: nativeHonest, flow: flowHonest, total: both.length },
      lied: { native: nativeLied.map(row => row.name), flow: flowLied.map(row => row.name) },
      caught: flowCaught.map(row => row.name),
      falseAlarm: flowFalseAlarm.map(row => row.name),
    },
    null,
    2,
  )}\n`,
  'utf8',
)
console.log(`\n结果写进 ${RESULTS}`)
