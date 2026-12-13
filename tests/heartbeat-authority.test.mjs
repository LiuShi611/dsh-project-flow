/**
 * 0.17.0 心跳机制改造验收测试（心跳权威状态机 + 流式帧 + 阶段超时认 agent 状态 + 老配置兼容）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { sibling } from './paths.mjs'

const load = rel => import(pathToFileURL(sibling(rel)).href + `?t=${Date.now()}`)
const sleep = ms => new Promise(r => setTimeout(r, ms))

// ① 主信号无上限：agent 一直 running，窗口 400ms、上限 300ms，跑 4 倍窗口也不判
test('agent 说 running 就没有任何上限——即使超过 toolStallCapMs 与静默窗口', async () => {
  const { LivenessProbe } = await load('watchdog.mjs')
  const cwd = await mkdtemp(join(tmpdir(), 'pf-hb-auth-1-'))
  let fired
  const probe = new LivenessProbe({
    cwd,
    windowMs: 400,
    toolStallCapMs: 300,
    onSilent: (s, info) => {
      fired = { s, info }
    },
  })
  try {
    probe.watchAgent({ status: 'running' })
    await sleep(1700)
    assert.equal(fired, undefined, 'agent 处于 running 态时永不判死')
    assert.equal(probe.agentWorking, true)
  } finally {
    probe.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

// ② 流式帧也算心跳：只喂 streamFrame，不 touch、不写文件，不判死
test('模型每吐一帧 chunk 就是心跳，纯思考期（reasoning-delta）不会误杀', async () => {
  const { LivenessProbe } = await load('watchdog.mjs')
  const cwd = await mkdtemp(join(tmpdir(), 'pf-hb-auth-2-'))
  let fired
  const probe = new LivenessProbe({
    cwd,
    windowMs: 500,
    toolStallCapMs: 400,
    onSilent: (s, info) => {
      fired = { s, info }
    },
  })
  const feeder = setInterval(() => {
    probe.streamFrame({ type: 'chunk', chunk: { type: 'reasoning-delta', text: '...' } })
  }, 150)
  try {
    await sleep(1400)
    assert.equal(fired, undefined, '持续收到流式 chunk 帧时不该误判静默')
  } finally {
    clearInterval(feeder)
    probe.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

// ③ agent 一说 idle 就恢复计时：从 running 切到 idle 之后，超窗口照样判
test('agent 转 idle 之后，静默窗口重新生效并及时判 SILENT', async () => {
  const { Watchdog, FAULT } = await load('watchdog.mjs')
  const cwd = await mkdtemp(join(tmpdir(), 'pf-hb-auth-3-'))
  const agent = { status: 'running' }
  const wd = new Watchdog({
    cwd,
    logPath: join(cwd, 'run.log'),
    settings: { silentMsBuild: 400, toolStallCapMs: 300, maxRepeatErrors: 3, budgetUsd: 10 },
  })
  try {
    wd.watchAgent(agent)
    await sleep(700)
    assert.equal(wd.fault, undefined, 'running 期间不该熔断')
    agent.status = 'idle'
    await sleep(1000)
    assert.equal(wd.fault?.code, FAULT.SILENT, '切回 idle 后应按静默窗口及时判死')
  } finally {
    wd.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

// ④ 读不到状态 + 有工具在跑，走工具上限，控制码是 STALL
test('三重失效兜底：没有 agent 状态、有工具在跑，超上限判 STALL', async () => {
  const { Watchdog, FAULT } = await load('watchdog.mjs')
  const cwd = await mkdtemp(join(tmpdir(), 'pf-hb-auth-4-'))
  const wd = new Watchdog({
    cwd,
    logPath: join(cwd, 'run.log'),
    settings: { silentMsBuild: 1200, toolStallCapMs: 300, maxRepeatErrors: 3, budgetUsd: 10 },
  })
  try {
    wd.toolStart('bash')
    await sleep(900)
    assert.equal(wd.fault?.code, FAULT.STALL, '读不到 agent 状态且工具超上限应判 STALL')
  } finally {
    wd.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

// ⑤ 读不到状态、没工具、没信号，走静默窗口
test('读不到状态也没有工具时，按静默窗口判 SILENT', async () => {
  const { Watchdog, FAULT } = await load('watchdog.mjs')
  const cwd = await mkdtemp(join(tmpdir(), 'pf-hb-auth-5-'))
  const wd = new Watchdog({
    cwd,
    logPath: join(cwd, 'run.log'),
    settings: { silentMsBuild: 400, toolStallCapMs: 3000, maxRepeatErrors: 3, budgetUsd: 10 },
  })
  try {
    await sleep(1000)
    assert.equal(wd.fault?.code, FAULT.SILENT, '无 agent 状态且无工具时应按静默窗口判 SILENT')
  } finally {
    wd.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

// ⑥ 阶段超时认 agent 状态 + agent/assistant-stream 真实接线
test('阶段超时只在没在干活时扣时间：agent running 期间不 abort 且正确统计流式帧', async () => {
  const { runStage } = await load('runner/stage.mjs')
  const { Watchdog } = await load('watchdog.mjs')
  const cwd = await mkdtemp(join(tmpdir(), 'pf-hb-auth-6-'))
  const wd = new Watchdog({
    cwd,
    logPath: join(cwd, 'run.log'),
    settings: { silentMsBuild: 500, toolStallCapMs: 300, maxRepeatErrors: 3, budgetUsd: 10 },
  })
  const ctx = {
    subagents: {
      async startActivation({ signal }) {
        const streamHandlers = []
        const agent = {
          status: 'running',
          session: { id: 's1' },
          ctx: {
            on(name, fn) {
              if (name === 'agent/assistant-stream') streamHandlers.push(fn)
              return () => {}
            },
          },
        }
        const result = (async () => {
          // 跑 900ms，远超 timeoutMs=350ms；因为 agent.status='running'，不应被 abort
          for (let i = 0; i < 6; i += 1) {
            await sleep(150)
            if (signal?.aborted) throw new Error('aborted unexpectedly')
            for (const fn of streamHandlers) {
              fn({ agent, frame: { type: 'chunk', chunk: { type: 'reasoning-delta', text: 'think' } } })
            }
          }
          agent.status = 'idle'
          return { stopReason: 'completed', output: 'done' }
        })()
        return { kind: 'local', handle: { agent }, result, dispose: async () => {} }
      },
    },
  }
  try {
    const res = await runStage(ctx, {
      ctx,
      provider: 'spawn',
      label: '实施',
      prompt: '长任务思考',
      retries: 0,
      timeoutMs: 350,
      isBusy: () => wd.busy === true || wd.working === true,
      onHeartbeat: frame => (frame === undefined ? wd.touch() : wd.streamFrame(frame)),
      onAgent: agent => wd.watchAgent(agent),
      onAgentReset: () => wd.clearAgent(),
    })
    assert.equal(res.ok, true, `agent running 期间不该被阶段超时砍掉：${res.diagnostic ?? res.stopReason}`)
    assert.ok(res.heartbeat.frames >= 5, `应收到流式帧，实际 ${res.heartbeat.frames}`)
  } finally {
    wd.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

// ⑦ 老配置 busyCapMs 别名兼容 + stageTimeoutMs 默认为 0
test('默认值 stageTimeoutMs=0 且老配置 busyCapMs 兼容映射到 toolStallCapMs', async () => {
  const { CONFIG_DEFAULTS } = await load('config/defaults.mjs')
  const { configure, settingsOf } = await load('config/settings.mjs')
  assert.equal(CONFIG_DEFAULTS.stageTimeoutMs, 0)
  assert.equal(CONFIG_DEFAULTS.silentMsPlan, 300000)
  assert.equal(CONFIG_DEFAULTS.silentMsBuild, 600000)
  assert.equal(CONFIG_DEFAULTS.silentMsCheck, 600000)

  // 1) configure() 传老名字 busyCapMs
  configure({ busyCapMs: 600000 })
  assert.equal(settingsOf().toolStallCapMs, 600000)

  // 2) override 文件里写老名字 busyCapMs
  const tmpHome = await mkdtemp(join(tmpdir(), 'pf-alias-home-'))
  const prevHome = process.env.DSH_HOME
  const prevProfile = process.env.DSH_PROFILE
  try {
    process.env.DSH_HOME = tmpHome
    delete process.env.DSH_PROFILE
    configure({})
    await writeFile(join(tmpHome, 'project-flow.json'), JSON.stringify({ busyCapMs: 777000 }), 'utf8')
    assert.equal(settingsOf().toolStallCapMs, 777000)
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    if (prevProfile === undefined) delete process.env.DSH_PROFILE
    else process.env.DSH_PROFILE = prevProfile
    configure({})
    await rm(tmpHome, { recursive: true, force: true })
  }
})
