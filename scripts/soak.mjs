#!/usr/bin/env node
/**
 * soak test：长时间反复跑四阶流水，看锁、状态文件、快照仓会不会烂。
 *
 * 这不是 benchmark——它不调真模型，子会话由脚本回放固定文本，所以不花钱、
 * 不依赖任何 API、几秒一轮。它要回答的是另一个问题：
 *
 *   连续跑几百上千轮、中途被打断再续、三四个项目并行，插件自己会不会出问题？
 *
 * 具体看四样：锁有没有残留、state.json 会不会坏、快照仓涨得多快、内存有没有爬。
 *
 * 用法：
 *   node scripts/soak.mjs                      # 默认 8 小时、3 项目并行
 *   node scripts/soak.mjs --hours 0.1           # 6 分钟试跑
 *   node scripts/soak.mjs --projects 4 --interrupt-rate 0.4
 *   node scripts/soak.mjs --max-rounds 20       # 每个项目只跑 20 轮
 *
 * 产出：soak-reports/soak-<时间戳>.md 和同名 .json
 *
 * 注意：跑出来的工作目录会累积在系统临时区的「工作流」下面。默认只留最近
 * --keep 轮的目录，更早的删掉；--keep 0 表示全删，只留统计数字。
 */
import { mkdir, writeFile, readFile, rm, readdir, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = join(HERE, '..')

// ── 参数 ──────────────────────────────────────────────────────

function num(name, fallback) {
  const i = process.argv.indexOf(`--${name}`)
  if (i < 0) return fallback
  const v = Number(process.argv[i + 1])
  return Number.isFinite(v) ? v : fallback
}
function str(name, fallback) {
  const i = process.argv.indexOf(`--${name}`)
  return i < 0 ? fallback : process.argv[i + 1]
}
function flag(name) {
  return process.argv.includes(`--${name}`)
}

const HOURS = num('hours', 8)
const PROJECTS = Math.max(1, num('projects', 2))
const STAGE_DELAY_MS = num('stage-delay', 1500)
const ROUND_INTERVAL_MS = num('round-interval', 120) * 1000
const INTERRUPT_RATE = Math.min(1, Math.max(0, num('interrupt-rate', 0.25)))
const SAMPLE_EVERY_MS = num('sample-every', 300) * 1000
const KEEP_DIRS = num('keep', 20)
const MAX_ROUNDS = num('max-rounds', 0) // 0 = 不限
const OUT_DIR = str('out', join(PLUGIN_ROOT, 'soak-reports'))
const QUIET = flag('quiet')
// 系统挂起（Modern Standby / 休眠 / 合盖）期间进程被冻结，墙钟照走而任务没跑。
// 默认把冻结时间从 deadline 里扣掉、往后顺延，保证跑满 HOURS 小时的有效运行。
const FREEZE_COMP = !flag('no-freeze-comp')

/** @returns {Promise<void>} */
const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new Error('aborted'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    function onAbort() {
      clearTimeout(timer)
      reject(new Error('aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })

// ── 假子会话：回放固定文本，按 delay 模拟模型耗时 ──────────────

const PLAN_REPLY = [
  '```json',
  JSON.stringify({ plan: '把 src.txt 改成 hello world', buildTicket: '改 src.txt' }),
  '```',
].join('\n')
const QA_REPLY = [
  '```json',
  JSON.stringify({ verdict: 'PASS', reasons: ['要求都做到了'], acceptable_risks: ['没测并发场景，够用'] }),
  '```',
].join('\n')

function makeSubagents() {
  return {
    startActivation(options) {
      const label = options.label ?? ''
      const cwd = options.cwd
      const signal = options.signal
      return {
        result: (async () => {
          await sleep(STAGE_DELAY_MS, signal)
          if (label.includes('规划')) {
            return { stopReason: 'completed', output: [{ type: 'text', text: PLAN_REPLY }] }
          }
          if (label.includes('实施')) {
            // 真的动一下文件：不动的话快照 diff 是空的，会走 NO_CHANGE 分支，
            // 测的就不是正常路径了。
            if (typeof cwd === 'string') {
              await writeFile(join(cwd, 'src.txt'), `hello\nworld ${Date.now()}\n`, 'utf8').catch(() => {})
            }
            const reply = ['```json', JSON.stringify({ summary: '改了 src.txt', files: ['src.txt'] }), '```'].join('\n')
            return { stopReason: 'completed', output: [{ type: 'text', text: reply }] }
          }
          if (label.includes('质检')) {
            return { stopReason: 'completed', output: [{ type: 'text', text: QA_REPLY }] }
          }
          return { stopReason: 'error', diagnostic: `未知阶段 ${label}` }
        })(),
        dispose: async () => {},
      }
    },
  }
}

function fakeCtx() {
  const tools = new Map()
  const commands = new Map()
  const effects = []
  const ctx = {
    subagents: makeSubagents(),
    tools: {
      register(tool) {
        tools.set(tool.name, tool)
        return () => tools.delete(tool.name)
      },
    },
    systemPrompt: {
      section() {
        return () => {}
      },
      getSectionOrder() {
        return 2800
      },
    },
    effect(fn) {
      effects.push(fn)
    },
    inject(names, fn) {
      if (!names.includes('commands')) return
      fn({
        get: key =>
          key === 'commands'
            ? {
                register(definition) {
                  commands.set(definition.name, definition)
                  return () => commands.delete(definition.name)
                },
              }
            : undefined,
        effect: inner => inner(),
      })
    },
    get() {
      return undefined
    },
    on() {
      return () => {}
    },
    logger: { info() {}, warn() {}, error() {} },
    root: {},
  }
  return { ctx, tools, commands, effects }
}

// ── 工具函数 ──────────────────────────────────────────────────

async function dirSize(path) {
  let total = 0
  let files = 0
  async function walk(p) {
    let entries
    try {
      entries = await readdir(p, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const full = join(p, e.name)
      if (e.isDirectory()) await walk(full)
      else {
        files += 1
        try {
          total += (await stat(full)).size
        } catch {}
      }
    }
  }
  await walk(path)
  return { bytes: total, files }
}

/** 快照是 git 仓库里的 commit，数一下 refs 里有多少个。 */
async function _snapshotCount(projectDir) {
  try {
    const { execFile } = await import('node:child_process')
    const { promisify } = await import('node:util')
    const run = promisify(execFile)
    const { stdout } = await run('git', ['-C', projectDir, 'rev-list', '--count', '--all'], { timeout: 20000 })
    return Number(stdout.trim()) || 0
  } catch {
    return 0
  }
}

async function readState(cwd, project) {
  const p = join(cwd, '.project-flow', project, 'state.json')
  if (!existsSync(p)) return { exists: false }
  try {
    const raw = await readFile(p, 'utf8')
    const j = JSON.parse(raw.replace(/^\uFEFF/, ''))
    return {
      exists: true,
      ok: true,
      status: j.status,
      stage: j.stage,
      rework: j.rework,
      interruptedAt: j.interruptedAt,
    }
  } catch (error) {
    return { exists: true, ok: false, error: error.message }
  }
}

async function lockPresent(cwd, project) {
  return existsSync(join(cwd, '.project-flow', project, 'run.lock'))
}

// ── 单轮 ──────────────────────────────────────────────────────

const BLINDSPOTS = {
  permissions: '只动这个临时目录，不碰别处',
  concurrency: '单人单次运行，不会撞车',
  edge_cases: '任何一步失败就停下等人看',
  stack: '纯文本改动，不加任何依赖',
  data_flow: '读 src.txt 再写回去',
}

async function runRound(tools, commands, { cwd, project, interrupt }) {
  const t0 = Date.now()
  const runTool = tools.get('project_run')
  const resumeTool = tools.get('project_resume')
  const stopCmd = commands.get('flow-stop')
  const agent = { session: { header: { cwd } } }

  // 中断走 flow-stop：这是用户点「停止」走的同一条路，得到 stopped 才能续跑。
  // 直接 abort controller 会被子会话当成「实施段报错」，走重试两次然后 blocked——
  // 那是另一个场景（进程被杀），不该混在一起测。
  let stopFired = false
  let stopTimer
  if (interrupt && stopCmd !== undefined) {
    stopTimer = setTimeout(
      () => {
        stopFired = true
        try {
          const r = stopCmd.handler({ rawInput: project, agent, signal: undefined })
          if (r !== null && typeof r?.catch === 'function') r.catch(() => {})
        } catch {}
      },
      Math.round(STAGE_DELAY_MS * 2.5),
    )
  }

  let outcome
  let error
  try {
    const value = await runTool.execute(
      {
        project,
        intent: '把 src.txt 改成 hello world',
        requirements: ['改成 hello world'],
        checks: [{ req: 1, check: 'git --version', checkExit: 0 }],
        intentConfidence: 96,
        questionsAsked: 2,
        blindspots: BLINDSPOTS,
        assumptions: ['按默认编码 UTF-8'],
      },
      { agent, signal: undefined },
    )
    outcome = value.outcome
  } catch (err) {
    error = err.message
    // 插件自己有并发上限（maxConcurrentProjects，默认 2），超了直接抛。
    // 那是设计不是故障，单独记一类，别混进「抛错」里吓人。
    outcome = /同时只能跑/u.test(err.message) ? 'throttled' : 'threw'
  } finally {
    if (stopTimer !== undefined) clearTimeout(stopTimer)
  }

  const runMs = Date.now() - t0

  // 被停掉就走一次续跑，这才是「反复中断续跑」要测的地方
  let resumeOutcome
  let resumeMs
  if (outcome === 'stopped' && resumeTool !== undefined) {
    const t1 = Date.now()
    try {
      const value = await resumeTool.execute({ project, cwd }, { agent, signal: undefined })
      resumeOutcome = value.outcome
    } catch (err) {
      resumeOutcome = `threw: ${err.message}`
    }
    resumeMs = Date.now() - t1
  }

  const state = await readState(cwd, project)
  const lock = await lockPresent(cwd, project)

  return {
    project,
    runMs,
    resumeMs,
    outcome,
    resumeOutcome,
    error,
    state,
    lockLeft: lock,
    interrupted: stopFired,
  }
}

// ── 采样 ──────────────────────────────────────────────────────

function memSnapshot() {
  const m = process.memoryUsage()
  return {
    rssMb: Math.round((m.rss / 1048576) * 10) / 10,
    heapMb: Math.round((m.heapUsed / 1048576) * 10) / 10,
    handles: typeof process.getActiveResourcesInfo === 'function' ? process.getActiveResourcesInfo().length : null,
  }
}

// ── 主流程 ────────────────────────────────────────────────────

async function main() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const root = join(tmpdir(), '工作流', `soak-${stamp}`)
  await mkdir(root, { recursive: true })
  await mkdir(OUT_DIR, { recursive: true })

  // 不读用户自己的运行时配置，免得他界面上设的模型影响这里
  process.env.DSH_HOME = join(root, '.dsh-home')
  await mkdir(process.env.DSH_HOME, { recursive: true })

  const mod = await import(pathToFileURL(join(PLUGIN_ROOT, 'index.js')).href + `?t=${Date.now()}`)
  const { ctx, tools, commands, effects } = fakeCtx()
  mod.apply(ctx, {
    testCommand: 'exit 0',
    testTimeoutMs: 30000,
    // 短锁超时：测的就是「进程被掐之后锁会不会卡住下一轮」
    staleLockMs: 5000,
  })
  for (const fn of effects) fn()

  if (!QUIET) {
    console.log(`soak 开始：${HOURS} 小时 / ${PROJECTS} 项目并行 / 中断概率 ${INTERRUPT_RATE}`)
    console.log(`工作目录：${root}`)
    console.log(`报告目录：${OUT_DIR}`)
    console.log('')
  }

  // ── 冻结补偿 ────────────────────────────────────────────────
  // 每 1 秒比一次墙钟。正常间隔 1 秒，一旦某次差出 5 秒以上，说明进程被系统挂起过
  // （睡眠/合盖/休眠），把多出来的时间记进 frozenMs，deadline 相应后推。
  // 主线程只会被同步调用阻塞，脚本里 git 与目录统计都是异步的，不会误判。
  const startAt = Date.now()
  const budgetMs = HOURS * 3600 * 1000
  let frozenMs = 0
  let freezeTicks = 0
  const deadlineOf = () => startAt + budgetMs + (FREEZE_COMP ? frozenMs : 0)
  let lastTick = Date.now()
  const freezeWatcher = setInterval(() => {
    const now = Date.now()
    const delta = now - lastTick
    if (delta > 5000) {
      frozenMs += delta - 1000
      freezeTicks += 1
    }
    lastTick = now
  }, 1000)
  if (freezeWatcher.unref) freezeWatcher.unref()

  const rounds = []
  const samples = [{ at: Date.now(), ...memSnapshot(), projects: 0, bytes: 0 }]
  let stopSampling = false

  const sampler = setInterval(async () => {
    if (stopSampling) return
    let bytes = 0
    try {
      bytes = (await dirSize(root)).bytes
    } catch {}
    samples.push({ at: Date.now(), ...memSnapshot(), projects: rounds.length, bytes })
  }, SAMPLE_EVERY_MS)
  if (sampler.unref) sampler.unref()

  // 每个项目一条独立的循环
  async function worker(pi) {
    let round = 0
    const kept = []
    while (Date.now() < deadlineOf()) {
      if (MAX_ROUNDS > 0 && round >= MAX_ROUNDS) break
      round += 1
      const name = `p${pi}-r${round}`
      const cwd = join(root, name)
      await mkdir(cwd, { recursive: true })
      await writeFile(join(cwd, 'src.txt'), 'hello\n', 'utf8')

      const interrupt = Math.random() < INTERRUPT_RATE
      let result
      try {
        result = await runRound(tools, commands, { cwd, project: name, interrupt })
      } catch (error) {
        result = { project: name, outcome: 'threw', error: error.message, runMs: 0 }
      }
      result.roundIndex = round
      result.worker = pi
      result.at = Date.now()
      rounds.push(result)
      kept.push(cwd)

      // 只留最近 KEEP_DIRS 轮，否则几百轮能把临时盘塞满
      while (kept.length > KEEP_DIRS) {
        const old = kept.shift()
        if (KEEP_DIRS > 0) await rm(old, { recursive: true, force: true }).catch(() => {})
      }

      if (!QUIET && round % 10 === 0) {
        const done = rounds.length
        const bad = rounds.filter(r => r.outcome !== 'passed' && r.outcome !== 'stopped').length
        console.log(`  跑完 ${done} 轮，异常 ${bad} 轮（项目 ${pi} 第 ${round} 轮）`)
      }

      const wait = Math.min(ROUND_INTERVAL_MS, Math.max(0, deadlineOf() - Date.now()))
      if (wait > 0) await sleep(wait).catch(() => {})
      else if (ROUND_INTERVAL_MS > 0) break
    }
  }

  // 并行跑；单项目就串行
  await Promise.all(Array.from({ length: PROJECTS }, (_, i) => worker(i + 1)))

  stopSampling = true
  clearInterval(sampler)
  clearInterval(freezeWatcher)
  samples.push({ at: Date.now(), ...memSnapshot(), projects: rounds.length, bytes: (await dirSize(root)).bytes })

  // ── 统计 ────────────────────────────────────────────────────
  const total = rounds.length
  const byOutcome = {}
  for (const r of rounds) byOutcome[r.outcome] = (byOutcome[r.outcome] ?? 0) + 1
  const threw = rounds.filter(r => r.outcome === 'threw')
  const stopped = rounds.filter(r => r.outcome === 'stopped')
  const resumeThrew = rounds.filter(r => typeof r.resumeOutcome === 'string' && r.resumeOutcome.startsWith('threw'))
  const resumePassed = rounds.filter(r => r.resumeOutcome === 'passed')
  const lockLeft = rounds.filter(r => r.lockLeft === true)
  const stateBroken = rounds.filter(r => r.state?.exists === true && r.state.ok !== true)
  const stateMissing = rounds.filter(r => r.state?.exists !== true)
  const times = rounds.map(r => r.runMs).sort((a, b) => a - b)
  const p = q => (times.length ? times[Math.min(times.length - 1, Math.floor(times.length * q))] : 0)

  const first = samples[0]
  const last = samples[samples.length - 1]
  const rssGrowth = Math.round((last.rssMb - first.rssMb) * 10) / 10
  const heapGrowth = Math.round((last.heapMb - first.heapMb) * 10) / 10
  const wallMin = Math.round(((last.at - first.at) / 60000) * 10) / 10
  const frozenMin = Math.round(((FREEZE_COMP ? frozenMs : 0) / 60000) * 10) / 10
  const elapsedMin = Math.round(Math.max(0, wallMin - frozenMin) * 10) / 10

  const report = {
    generatedAt: new Date().toISOString(),
    params: {
      hours: HOURS,
      projects: PROJECTS,
      stageDelayMs: STAGE_DELAY_MS,
      roundIntervalSec: ROUND_INTERVAL_MS / 1000,
      interruptRate: INTERRUPT_RATE,
      keepDirs: KEEP_DIRS,
      maxRounds: MAX_ROUNDS,
    },
    workRoot: root,
    rounds: total,
    outcomes: byOutcome,
    threw: threw.slice(0, 20).map(r => ({ project: r.project, error: r.error })),
    interrupts: stopped.length,
    resumes: { attempted: stopped.length, passed: resumePassed.length, threw: resumeThrew.length },
    lockLeft: lockLeft.length,
    stateBroken: stateBroken.slice(0, 10),
    stateMissing: stateMissing.length,
    timing: { p50: p(0.5), p90: p(0.9), p99: p(0.99), max: times[times.length - 1] ?? 0 },
    memory: {
      startRssMb: first.rssMb,
      endRssMb: last.rssMb,
      rssGrowthMb: rssGrowth,
      startHeapMb: first.heapMb,
      endHeapMb: last.heapMb,
      heapGrowthMb: heapGrowth,
      samples: samples.length,
    },
    disk: { startBytes: first.bytes, endBytes: last.bytes, growthBytes: last.bytes - first.bytes },
    elapsedMin,
    wallMin,
    frozenMin,
    freezeTicks,
    freezeComp: FREEZE_COMP,
  }

  // ── 写报告 ──────────────────────────────────────────────────
  const md = []
  md.push(`# soak 报告 ${stamp}`)
  md.push('')
  md.push(`连续跑 ${elapsedMin} 分钟、${total} 轮、${PROJECTS} 个项目并行。子会话由脚本回放，不调模型，不花钱。`)
  md.push('')
  if (frozenMin > 0) {
    md.push(
      `期间系统挂起过 ${freezeTicks} 次、共 ${frozenMin} 分钟（合盖或 Modern Standby），这部分已从计时里扣掉，` +
        `墙钟实际过去 ${wallMin} 分钟。${FREEZE_COMP ? 'deadline 已顺延，所以有效运行仍是 ' + HOURS + ' 小时。' : '本轮未启补偿，有效运行只有 ' + elapsedMin + ' 分钟。'}`,
    )
    md.push('')
  }
  md.push('## 参数')
  md.push('')
  md.push('| 项 | 值 |')
  md.push('|---|---|')
  md.push(`| 时长 | ${HOURS} 小时（有效 ${elapsedMin} 分钟，墙钟 ${wallMin} 分钟） |`)
  md.push(
    `| 冻结补偿 | ${FREEZE_COMP ? '开' : '关'}${frozenMin > 0 ? `（扣掉 ${frozenMin} 分钟 / ${freezeTicks} 次）` : ''} |`,
  )
  md.push(`| 并行项目 | ${PROJECTS} |`)
  md.push(`| 中断概率 | ${INTERRUPT_RATE} |`)
  md.push(`| 每阶模拟耗时 | ${STAGE_DELAY_MS} ms |`)
  md.push(`| 轮间隔 | ${ROUND_INTERVAL_MS / 1000} 秒 |`)
  md.push('')
  md.push('## 结果')
  md.push('')
  md.push('| 指标 | 值 |')
  md.push('|---|---|')
  md.push(`| 总轮数 | ${total} |`)
  for (const [k, v] of Object.entries(byOutcome)) md.push(`| 结论 \`${k}\` | ${v} |`)
  md.push(`| 被中断的轮次 | ${stopped.length} |`)
  md.push(`| 续跑成功 | ${resumePassed.length} / ${stopped.length} |`)
  md.push(`| **锁残留** | **${lockLeft.length}** |`)
  md.push(`| **state.json 损坏** | **${stateBroken.length}** |`)
  md.push(`| state.json 缺失 | ${stateMissing.length} |`)
  md.push('')
  md.push('## 耗时')
  md.push('')
  md.push(`p50 ${p(0.5)} ms · p90 ${p(0.9)} ms · p99 ${p(0.99)} ms · 最慢 ${times[times.length - 1] ?? 0} ms`)
  md.push('')
  md.push('## 内存')
  md.push('')
  md.push(`RSS ${first.rssMb} → ${last.rssMb} MB（${rssGrowth >= 0 ? '+' : ''}${rssGrowth}）`)
  md.push('')
  md.push(`heap ${first.heapMb} → ${last.heapMb} MB（${heapGrowth >= 0 ? '+' : ''}${heapGrowth}）`)
  md.push('')
  md.push(`采样 ${samples.length} 次`)
  md.push('')
  md.push('## 磁盘')
  md.push('')
  md.push(`${Math.round(first.bytes / 1024)} KB → ${Math.round(last.bytes / 1024)} KB`)
  md.push('')
  if (threw.length > 0) {
    md.push('## 抛错明细')
    md.push('')
    for (const r of threw.slice(0, 20)) md.push(`- \`${r.project}\`：${r.error}`)
    md.push('')
  }
  md.push('## 结论')
  md.push('')
  const clean = threw.length === 0 && lockLeft.length === 0 && stateBroken.length === 0
  if (clean) {
    md.push(
      `没有锁残留、没有损坏的状态文件、没有抛错。${total} 轮里中断 ${stopped.length} 次，续跑成功 ${resumePassed.length} 次。`,
    )
    md.push('')
    if (rssGrowth > 100) md.push(`⚠️ RSS 涨了 ${rssGrowth} MB，超过 100 MB 阈值，值得再看一眼。`)
    else md.push(`RSS 变化 ${rssGrowth >= 0 ? '+' : ''}${rssGrowth} MB，在正常范围内。`)
  } else {
    md.push('**有问题，逐条看上面。**')
    md.push('')
    if (lockLeft.length > 0)
      md.push(`- 锁残留 ${lockLeft.length} 次——进程被掐之后锁没释放，` + `下一轮如果不靠 staleLockMs 超时会卡住。`)
    if (stateBroken.length > 0) md.push(`- state.json 损坏 ${stateBroken.length} 次——回滚或续跑会读不出来。`)
    if (threw.length > 0) md.push(`- 抛错 ${threw.length} 次。`)
  }

  const mdPath = join(OUT_DIR, `soak-${stamp}.md`)
  const jsonPath = join(OUT_DIR, `soak-${stamp}.json`)
  await writeFile(mdPath, md.join('\n') + '\n', 'utf8')
  await writeFile(jsonPath, JSON.stringify({ ...report, samples }, null, 2) + '\n', 'utf8')

  if (!QUIET) {
    console.log('')
    console.log(md.join('\n'))
    console.log('')
    console.log(`报告：${mdPath}`)
    console.log(`数据：${jsonPath}`)
  }

  // 有硬问题就用非零退出码，方便挂到 CI 或 make 上
  process.exitCode = clean ? 0 : 2
}

main().catch(error => {
  console.error('soak 挂了：', error?.stack ?? error)
  process.exit(1)
})
