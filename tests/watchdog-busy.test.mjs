/**
 * 长命令不该被当成挂死。
 *
 * 现场：2026-12-03 的「五个 30 秒成片」项目，实施子会话调 ffmpeg 渲五条
 * 1080×1920 竖屏，跑了九分钟。那九分钟里它没吐一个字、没写一个文件、
 * 没有一次 API 往返——三条信号全断，活性探针判定静默挂死，把这一阶掐了。
 * 掐完之后 ffprobe 一验：12 条要求逐条全对，五条成片都在。
 *
 * 根因是探针只认「有没有动静」，量不到「正在跑一条长命令」。所以补了
 * toolStart / toolEnd 这一对：有工具还没返回，就不算静默。
 *
 * 这个文件锁四件事：
 *   1) 工具在跑时，超静默窗口不判死
 *   2) 工具返回后重新计时，停住了照样判死（不能被修成永远不判）
 *   3) 工具跑太久（超过 busyCapMs）要判，但控制码和静默挂死分开
 *   4) 计数不能泄漏：resetBusy / toolEnd 多调一次都要安全
 */

import { test } from 'node:test'
import { sibling } from './paths.mjs'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { LivenessProbe, Watchdog, FAULT } = await import(
  pathToFileURL(sibling('watchdog.mjs')).href + `?t=${Date.now()}`
)

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

test('有工具在跑时，超静默窗口不判死——这正是本次修的洞', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'flow-busy-'))
  let fired
  const probe = new LivenessProbe({
    cwd,
    windowMs: 400,
    toolStallCapMs: 60000,
    onSilent: seconds => {
      fired = seconds
    },
  })
  try {
    // 一个工具开始跑，之后再没有任何动静——模拟 ffmpeg 渲九分钟
    probe.toolStart('bash')
    await sleep(1600) // 窗口的 4 倍
    assert.equal(fired, undefined, `有工具在跑却被判死（${fired}s），长命令的保护没生效`)
    assert.equal(probe.busyCount, 1)
  } finally {
    probe.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('工具返回之后重新计时，真停住了照样判死', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'flow-busy-done-'))
  let fired
  const probe = new LivenessProbe({
    cwd,
    windowMs: 400,
    toolStallCapMs: 60000,
    onSilent: seconds => {
      fired = seconds
    },
  })
  try {
    probe.toolStart('bash')
    await sleep(600)
    probe.toolEnd()
    assert.equal(probe.busyCount, 0)
    await sleep(1200)
    assert.notEqual(fired, undefined, '工具已经返回了，之后一直没动静就是真挂死，必须判')
  } finally {
    probe.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('工具跑太久要判，但控制码是「卡住」不是「静默挂死」', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'flow-stall-'))
  let info
  const probe = new LivenessProbe({
    cwd,
    windowMs: 400,
    toolStallCapMs: 300,
    onSilent: (seconds, detail) => {
      info = { seconds, detail }
    },
  })
  try {
    probe.toolStart('bash')
    await sleep(1400)
    assert.notEqual(info, undefined, '一个工具跑过上限还不判，等于这个闸废了')
    assert.equal(info.detail?.stalledTool, true, '要标清楚是工具卡住，不是静默')
    assert.equal(info.detail?.label, 'bash', '得带上工具名，不然用户不知道是哪个命令')
    assert.ok(info.seconds >= 1, `跑了很久，报出来的秒数要合理，实际 ${info?.seconds}`)
  } finally {
    probe.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('resetBusy 之后立刻回到静默判定', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'flow-busy-reset-'))
  let fired
  const probe = new LivenessProbe({
    cwd,
    windowMs: 400,
    toolStallCapMs: 60000,
    onSilent: seconds => {
      fired = seconds
    },
  })
  try {
    probe.toolStart('bash')
    probe.toolStart('bash')
    assert.equal(probe.busyCount, 2)
    // 一阶被取消时工具不会再有 result，靠这个清
    probe.resetBusy()
    assert.equal(probe.busyCount, 0)
    await sleep(1200)
    assert.notEqual(fired, undefined, '计数清了之后就该按正常静默规则判')
  } finally {
    probe.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('toolEnd 多调几次不会把计数变成负数', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'flow-busy-over-'))
  const probe = new LivenessProbe({
    cwd,
    windowMs: 60000,
    toolStallCapMs: 60000,
    onSilent: () => {},
  })
  try {
    probe.toolStart('bash')
    probe.toolEnd()
    probe.toolEnd()
    probe.toolEnd()
    assert.equal(probe.busyCount, 0, '负数会让「有工具在跑」这个判断永远为假')
  } finally {
    probe.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('Watchdog 层透传 busy 状态，进新一阶时自动清零', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'flow-dog-busy-'))
  const dog = new Watchdog({
    cwd,
    logPath: join(cwd, 'run.log'),
    settings: { silentMsBuild: 400, budgetUsd: 10, toolStallCapMs: 60000 },
  })
  try {
    dog.beginStage(3, 'deepseek-v4.1-flash')
    dog.setWindows({ build: 400 })
    assert.equal(dog.busy, false)
    dog.toolStart('bash')
    assert.equal(dog.busy, true, '工具在跑，busy 要是 true')
    // 窗口 400ms，等 1200ms 都不该熔断
    await sleep(1200)
    assert.equal(dog.fault, undefined, '有工具在跑还被熔断，说明 busy 没接到探针上')

    // 进下一阶：上一阶那个工具永远不会有 result，计数必须在这里清掉
    dog.beginStage(4, 'deepseek-v4-pro')
    assert.equal(dog.busy, false, '进新阶要清掉上一阶泄漏的计数')
  } finally {
    dog.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('熔断之后 toolStart/toolEnd 不再改动状态', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'flow-dog-after-'))
  const dog = new Watchdog({
    cwd,
    logPath: join(cwd, 'run.log'),
    settings: { silentMsBuild: 300, budgetUsd: 10, toolStallCapMs: 60000 },
  })
  try {
    dog.beginStage(3, 'deepseek-v4.1-flash')
    dog.setWindows({ build: 300 })
    await sleep(1000)
    assert.equal(dog.fault?.code, FAULT.SILENT)
    // 熔断之后才冒出来的工具事件不能把状态洗白
    dog.toolStart('bash')
    dog.toolEnd()
    dog.resetTools()
    assert.equal(dog.fault?.code, FAULT.SILENT, '熔断已成立，后续工具事件不该改变它')
  } finally {
    dog.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

// ── 撤销熔断：复核证明产物达标之后要用 ──────────────────────────
//
// 没有这个，复核就是摆设：熔断留下的 fault 会让后面每一处 cancelled() 都抛，
// 复核通过了也照样出函数。真机第一次验证就是这么失败的——
// 240 秒的等待扛过去了，ok.txt 也写了，最后还是停在第 3 阶。

test('pardon() 撤销熔断，signal 换成没 abort 过的新的', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'flow-dog-pardon-'))
  const dog = new Watchdog({
    cwd,
    logPath: join(cwd, 'run.log'),
    settings: { silentMsBuild: 300, budgetUsd: 10, toolStallCapMs: 60000 },
  })
  try {
    dog.beginStage(3, 'deepseek-v4.1-flash')
    dog.setWindows({ build: 300, check: 60000 })
    await sleep(1000)
    assert.notEqual(dog.fault, undefined)
    const deadSignal = dog.signal
    assert.equal(deadSignal.aborted, true, '熔断会把 signal abort 掉')

    assert.equal(dog.pardon(), true, '真的撤销了一次熔断，要返回 true')
    assert.equal(dog.fault, undefined, '撤销之后不能再有 fault，否则后面每一步都抛')
    assert.notEqual(dog.signal, deadSignal, '必须换一个新 signal')
    assert.equal(dog.signal.aborted, false, 'abort 过的 signal 永远是 aborted，复用等于让下一阶一进去就被取消')
  } finally {
    dog.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('pardon() 之后守护器还能再熔断——不是一次性的免死金牌', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'flow-dog-rearm-'))
  const dog = new Watchdog({
    cwd,
    logPath: join(cwd, 'run.log'),
    settings: { silentMsBuild: 300, budgetUsd: 10, toolStallCapMs: 60000 },
  })
  try {
    dog.beginStage(3, 'deepseek-v4.1-flash')
    dog.setWindows({ build: 300, check: 400 })
    await sleep(1000)
    assert.equal(dog.fault?.code, FAULT.SILENT)
    dog.pardon()
    assert.equal(dog.fault, undefined)

    // 撤销之后又是一条好汉：进下一阶、还是不干活，就必须再判一次
    dog.beginStage(4, 'deepseek-v4-pro')
    await sleep(1400)
    assert.equal(dog.fault?.code, FAULT.SILENT, '恢复出来的守护器必须还在盯着，不能变成摆设')
  } finally {
    dog.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('没熔断时 pardon() 返回 false，什么都不改', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'flow-dog-nopardon-'))
  const dog = new Watchdog({
    cwd,
    logPath: join(cwd, 'run.log'),
    settings: { silentMsBuild: 60000, budgetUsd: 10, toolStallCapMs: 60000 },
  })
  try {
    const before = dog.signal
    assert.equal(dog.pardon(), false)
    assert.equal(dog.signal, before, '没事发生就不该动 signal')
  } finally {
    dog.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

// ── agent.status：不依赖事件通道的第二道保险 ────────────────────
//
// 真机上事件那条路挂过一次：events=0，一个事件都没接到，整条保护静默失效。
// 代码看着全对、测试全绿。所以补了这条路——直接读宿主的状态字段，
// 不需要通道，也就没有「接不上」这回事。

test('agent 说它不闲，就不判死——哪怕一个事件都没有', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'flow-agent-busy-'))
  let fired
  const probe = new LivenessProbe({
    cwd,
    windowMs: 400,
    toolStallCapMs: 60000,
    onSilent: s => {
      fired = s
    },
  })
  try {
    probe.watchAgent({ status: 'running' })
    await sleep(1600) // 窗口的 4 倍
    assert.equal(fired, undefined, `agent 在跑却被判死（${fired}s），status 这条路没接上`)
    assert.ok(probe.agentStats.seen > 0, '应该真的问过几次')
    assert.ok(probe.agentStats.busy > 0, '应该见到过非 idle')
  } finally {
    probe.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('agent 说它闲，就按正常静默规则判死', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'flow-agent-idle-'))
  let fired
  const probe = new LivenessProbe({
    cwd,
    windowMs: 400,
    toolStallCapMs: 60000,
    onSilent: s => {
      fired = s
    },
  })
  try {
    probe.watchAgent({ status: 'idle' })
    await sleep(1200)
    assert.notEqual(fired, undefined, 'agent 闲下来了、又没有别的动静，就该判死')
    assert.equal(probe.agentStats.busy, 0, '全程 idle，不该记成忙碌')
  } finally {
    probe.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('agent 说 running 就没有任何上限——超过 toolStallCapMs 也不判死', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'flow-agent-working-'))
  let info
  const probe = new LivenessProbe({
    cwd,
    windowMs: 400,
    toolStallCapMs: 300,
    onSilent: (s, d) => {
      info = { s, d }
    },
  })
  try {
    probe.watchAgent({ status: 'running' })
    await sleep(1400)
    assert.equal(info, undefined, 'agent 说自己在 running 时就是有效心跳，跑多久都不能判死')
    assert.ok(probe.agentStats.busy >= 2)
  } finally {
    probe.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('clearAgent 之后不再问状态，回到文件心跳判定', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'flow-agent-clear-'))
  let fired
  const probe = new LivenessProbe({
    cwd,
    windowMs: 400,
    toolStallCapMs: 60000,
    onSilent: s => {
      fired = s
    },
  })
  try {
    probe.watchAgent({ status: 'running' })
    await sleep(600)
    const seenBefore = probe.agentStats.seen
    probe.clearAgent()
    await sleep(1200)
    assert.notEqual(fired, undefined, '松手之后就该按正常规则判')
    assert.equal(probe.agentStats.seen, seenBefore, '松手之后不该再问')
  } finally {
    probe.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('agent 状态读不到（没有这个字段）时退回文件心跳，不能因此永远不判', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'flow-agent-nostatus-'))
  let fired
  const probe = new LivenessProbe({
    cwd,
    windowMs: 400,
    toolStallCapMs: 60000,
    onSilent: s => {
      fired = s
    },
  })
  try {
    probe.watchAgent({}) // 没有 status 字段
    await sleep(1200)
    assert.notEqual(fired, undefined, '读不到状态就当作没有这条路，该判还得判')
    assert.equal(probe.agentStats.busy, 0)
  } finally {
    probe.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

// ── 会话日志序号：唯一不依赖事件通道的保活信号 ──────────────
//
// 实测现场（ancient-lamps-deck，十小时）：每一阶都报「三条信号都没工作」。
// 查下来 agent/assistant-stream 的 payload 没有 agent 字段（被自己的归属过滤
// 全吃掉），而 session/event 一旦宿主换了签名也同样静默归零。
// session.seq 是日志长度，读一个整数就行——不注册监听、不猜事件名。

test('★ 序号在前进就不判死：这条信号不依赖任何事件通道', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'flow-seq-'))
  let fired
  const probe = new LivenessProbe({
    cwd,
    windowMs: 400,
    toolStallCapMs: 60000,
    onSilent: seconds => {
      fired = seconds
    },
  })
  const agent = { status: 'idle', session: { seq: 10 } }
  try {
    probe.watchAgent(agent)
    // 子会话一直在写日志，但**不发任何事件**——模拟事件通道整条接不上的情况
    for (let i = 0; i < 8; i += 1) {
      await sleep(200)
      agent.session.seq += 1
    }
    assert.equal(fired, undefined, `序号一路在涨却被判死（${fired}s）：兜底信号没生效，长任务会被误杀`)
    assert.ok(probe.seqStats.moved >= 4, `序号移动次数记错了：${probe.seqStats.moved}`)
  } finally {
    probe.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('序号不动 + 事件为零 → 照样判死（兜底不能变成免死金牌）', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'flow-seq-dead-'))
  let fired
  const probe = new LivenessProbe({
    cwd,
    windowMs: 400,
    toolStallCapMs: 60000,
    onSilent: seconds => {
      fired = seconds
    },
  })
  try {
    probe.watchAgent({ status: 'idle', session: { seq: 7 } })
    await sleep(1600)
    assert.notEqual(fired, undefined, '什么都没动却放过，等于这个熔断废了')
  } finally {
    probe.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('读不到 session（外部后端 / 老宿主）不影响判定，也不抛', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'flow-seq-none-'))
  let fired
  const probe = new LivenessProbe({
    cwd,
    windowMs: 400,
    toolStallCapMs: 60000,
    onSilent: seconds => {
      fired = seconds
    },
  })
  try {
    probe.watchAgent({ status: 'idle' }) // 没有 session 字段
    assert.equal(probe.sessionSeq, undefined, '读不到要给 undefined，不能给 0（0 是「确实没动」）')
    await sleep(1200)
    assert.notEqual(fired, undefined, '读不到序号就按老规矩判，不能因为少了这条信号就不判')
  } finally {
    probe.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('session 的 getter 抛错也要吃得下', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'flow-seq-throw-'))
  const probe = new LivenessProbe({ cwd, windowMs: 400, onSilent: () => {} })
  try {
    const agent = {
      status: 'idle',
      get session() {
        throw new Error('已释放')
      },
    }
    probe.watchAgent(agent)
    assert.equal(probe.sessionSeq, undefined, '心跳自己不能抛：它一抛，守护器整条就废了')
    await sleep(300)
  } finally {
    probe.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('换一阶时序号基线要重取，不然会读到上一阶的末序号', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'flow-seq-switch-'))
  const probe = new LivenessProbe({ cwd, windowMs: 400, onSilent: () => {} })
  try {
    const first = { status: 'idle', session: { seq: 100 } }
    probe.watchAgent(first)
    await sleep(250)
    assert.equal(probe.seqStats.moved, 0, '刚挂上时只建立基线，不该算「移动过」')
    const second = { status: 'idle', session: { seq: 2 } }
    probe.watchAgent(second)
    await sleep(250)
    assert.equal(probe.seqStats.moved, 0, '新一阶的小序号不能被当成「跳回去了」或者「长过」')
  } finally {
    probe.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})
