/**
 * 接线：真跑一遍 runStage，看工具事件是不是真的接到了守护器上。
 *
 * 为什么非要这一层：纯函数（parseSessionEvent）测过了、探针（LivenessProbe）
 * 也测过了，但中间还隔着 attachHeartbeat 怎么把两者绑在一起。这一段断了，
 * 两边看着都是绿的，线上照样把渲染视频当成挂死。
 *
 * 所以这里造一个假的子会话：它按真实顺序发 tool/call 和 tool/result，
 * 然后才结束。要验的是三件事——开始回调带上了工具名、结束回调真的被调到、
 * 事件计数对得上（计数是给「事件通道没接上」那个自证报警用的）。
 *
 * 不花一分钱：startActivation 是假的，没有 LLM 参与。
 */

import { test } from 'node:test'
import { sibling } from './paths.mjs'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'

const { runStage } = await import(pathToFileURL(sibling('runner/stage.mjs')).href + `?t=${Date.now()}`)

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/**
 * 造一个假子会话。
 *
 * @param script 事件剧本：每条是 [type, data]，按顺序在会话结束前发出去
 * @param opts.foreignEvents 事件带着别人的 subject 发进来（验归属过滤）
 * @param opts.frames 模型输出帧：按顺序作为 agent/assistant-stream 的 payload 发出去
 */
function fakeCtx(script, opts = {}) {
  const seen = { registered: 0, unsubscribed: 0 }
  const ctx = {
    subagents: {
      async startActivation() {
        const handlers = []
        const frameHandlers = []
        // 这个 activation 自己的 session
        const session = { id: 'mine' }
        // 事件回调里当 subject 传的东西：默认就是它自己，也就是正常情况
        const subject = opts.foreignEvents === true ? { id: 'somebody-else' } : session
        const childCtx = {
          on(name, fn) {
            assert.ok(name === 'session/event' || name === 'agent/assistant-stream', `未知监听事件：${name}`)
            if (name === 'session/event') handlers.push(fn)
            else frameHandlers.push(fn)
            seen.registered += 1
            return () => {
              seen.unsubscribed += 1
            }
          },
        }
        const result = (async () => {
          // 等一会儿再发：handlers 要等 settle 里 attachHeartbeat 跑完才注册上
          await sleep(30)
          for (const [type, data] of script) {
            for (const fn of handlers) fn(subject, data === undefined ? { type } : { type, data })
          }
          for (const payload of opts.frames ?? []) {
            for (const fn of frameHandlers) fn(payload)
          }
          await sleep(10)
          return { stopReason: 'completed', output: '干完了' }
        })()
        return {
          kind: 'local',
          handle: { agent: { ctx: childCtx, session } },
          result,
          dispose: async () => {},
        }
      },
    },
  }
  return { ctx, frameHandlersSeen: seen }
}

function options(ctx, extra = {}) {
  return {
    ctx,
    provider: 'spawn',
    label: '测试阶',
    prompt: '跑一下',
    retries: 0,
    timeoutMs: 0,
    ...extra,
  }
}

test('tool/call 与 tool/result 真的接到了守护器上', async () => {
  const { ctx } = fakeCtx([
    ['tool/call', { name: 'bash' }],
    ['tool/result', { name: 'bash' }],
  ])
  const starts = []
  let ends = 0
  const result = await runStage(
    ctx,
    options(ctx, {
      onToolStart: label => starts.push(label),
      onToolEnd: () => {
        ends += 1
      },
    }),
  )

  assert.equal(result.ok, true)
  assert.deepEqual(starts, ['bash'], '工具开始要带着工具名报上来，不然熔断时不知道是哪个命令')
  assert.equal(ends, 1, '工具结束必须报，差一次计数就永远归不了零')
  assert.deepEqual(result.heartbeat, { events: 2, tools: 1, frames: 0 }, '计数是自证报警的依据，必须是真实数字')
})

test('别的子会话发的事件一律不算自己的', async () => {
  const { ctx } = fakeCtx(
    [
      ['tool/call', { name: 'bash' }],
      ['tool/result', { name: 'bash' }],
      ['assistant/chunk', undefined],
    ],
    { foreignEvents: true },
  )
  const starts = []
  const result = await runStage(
    ctx,
    options(ctx, {
      onToolStart: label => starts.push(label),
      onHeartbeat: () => {},
    }),
  )

  assert.deepEqual(starts, [], '旁边的人动一下不能把我们的心跳顶起来')
  assert.equal(result.heartbeat.events, 0, '被过滤掉的事件不该进计数')
})

test('一阶结束会把还没返回的工具计数清掉', async () => {
  // 只发开始不发结束：模拟被取消的长命令，它永远不会有 result
  const { ctx } = fakeCtx([['tool/call', { name: 'bash' }]])
  let resets = 0
  const result = await runStage(
    ctx,
    options(ctx, {
      onToolStart: () => {},
      onToolReset: () => {
        resets += 1
      },
    }),
  )

  assert.equal(result.ok, true)
  assert.equal(resets, 1, '收尾不清计数，下一阶一开场就在「在干活」状态，静默熔断等于没有')
})

test('没有心跳回调时也要能正常跑完——老调用方不受影响', async () => {
  const { ctx } = fakeCtx([['assistant/chunk', undefined]])
  const result = await runStage(ctx, options(ctx, {}))
  assert.equal(result.ok, true)
  assert.equal(result.heartbeat.events, 0, '没人接心跳就不该去挂监听')
})

test('外部后端的 activation 没有 session 可接，不能因此报错', async () => {
  const ctx = {
    subagents: {
      async startActivation() {
        return {
          kind: 'remote',
          result: Promise.resolve({ stopReason: 'completed', output: '远端干完了' }),
          dispose: async () => {},
        }
      },
    },
  }
  const result = await runStage(
    ctx,
    options(ctx, {
      onToolStart: () => {
        throw new Error('不该被调到')
      },
    }),
  )
  assert.equal(result.ok, true, '没有 session 的 activation 要照常跑完，不能因为没有事件通道就失败')
  assert.deepEqual(result.heartbeat, { events: 0, tools: 0, frames: 0 })
})

// ── 帧信号：payload 里没有 agent 字段，这条曾经被自己的过滤全吃掉 ──
//
// 实测现场（ancient-lamps-deck，十小时）：每一阶都报「0 帧模型输出」。
// 根因是宿主发这个事件时 payload 只有 `{ frame }`——见 dsh-agent-loop 的
// `this.dispatch.emit("agent/assistant-stream", { frame })`，agent 是被注入到
// 监听器的第三个参数上的，不在 payload 里。
// 旧写法 `if (payload?.agent !== child) return` 因此永远为真。

test('★ 宿主的真形状（payload 只有 frame、没有 agent）也能被接住', async () => {
  const { ctx } = fakeCtx([], { frames: [{ frame: { delta: '你' } }, { frame: { delta: '好' } }] })
  const beats = []
  const result = await runStage(
    ctx,
    options(ctx, {
      onHeartbeat: frame => beats.push(frame),
    }),
  )
  assert.equal(result.ok, true)
  assert.equal(result.heartbeat.frames, 2, '两帧必须都算上：这一条挂了，长任务里就等于完全没接心跳')
  assert.equal(beats.length, 2, '每帧都要顶一次心跳')
  assert.deepEqual(beats[0], { delta: '你' })
})

test('payload 自带 agent 且指向别人时仍然要过滤（兼容别的宿主）', async () => {
  // 现在的判法是「带了才判，没带就认」。带了别人就该丢——不能因为放宽
  // 真机上那个形状，把归属判断整个废掉。
  const { ctx } = fakeCtx([], { frames: [{ agent: { id: 'somebody-else' }, frame: { delta: 'x' } }] })
  const result = await runStage(ctx, options(ctx, { onHeartbeat: () => {} }))
  assert.equal(result.heartbeat.frames, 0, '别人的帧不该算进来')
})

test('帧与工具事件分开计数：混在一起就看不出是哪条通道坏了', async () => {
  const { ctx } = fakeCtx(
    [
      ['tool/call', { name: 'bash' }],
      ['tool/result', { name: 'bash' }],
    ],
    {
      frames: [{ frame: {} }],
    },
  )
  const result = await runStage(ctx, options(ctx, { onToolStart: () => {}, onToolEnd: () => {} }))
  assert.deepEqual(result.heartbeat, { events: 3, tools: 1, frames: 1 })
})
