/**
 * 命令到底有没有把话送到模型手里。
 *
 * 用户报的问题（issue #1）：`/flow 测试` 界面上渲染出一整段指令，模型却什么都没收到。
 * 根因是宿主契约——`CommandResult.text` 只进 `command/done`，由界面渲染，不提交成用户消息。
 *
 * 这一套不验函数长得对不对，只验三件事：
 *   1. 有 steer 的宿主上，指令真的被塞进 agent 的收件箱，且形状过了会话校验；
 *   2. 返回值只留一句回执，不再把整段指令当 text 返回（那正是误以为成功的来源）；
 *   3. 老宿主没有 steer 时退回纯文本，不崩、也不静默。
 *
 * 用真插件、真命令处理器，只有 agent 和宿主校验是假的。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { requireTarget } from './paths.mjs'

// 不读用户自己的运行时配置：他在界面上设了哪个模型是他的事。
process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'pf-steer-home-'))

const mod = await import(pathToFileURL(requireTarget()).href + `?t=${Date.now()}`)

/** 假 ctx：只接住命令注册，别的按需给空实现。 */
function fakeCtx() {
  const commands = new Map()
  const ctx = {
    tools: {
      register() {
        return () => {}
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
      fn()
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
  mod.apply(ctx, {})
  return commands
}

const commands = fakeCtx()
const cwd = await mkdtemp(join(tmpdir(), 'pf-steer-'))

/** 接口和真 agent 一致的最小实现：只记下 steer 收到的消息。 */
function fakeAgent({ withSteer = true } = {}) {
  const steered = []
  const agent = { session: { header: { cwd } } }
  if (withSteer)
    agent.steer = message => {
      steered.push(message)
    }
  return { agent, steered }
}

/**
 * 宿主会话对 user 消息的硬要求（dsh-session 的 assertMessageEventShape）。
 * 形状不对的消息会在 append 时被拒，等于又变成「什么都没发生」。
 */
function assertShippableUserMessage(message) {
  assert.equal(typeof message, 'object', 'steer 的参数应该是消息对象')
  assert.equal(typeof message.id, 'string', '消息要有 id')
  assert.ok(message.id.length > 0, 'id 不能是空串')
  assert.equal(message.role, 'user', '这必须是 user 角色的消息')
  assert.ok(Array.isArray(message.content), 'content 要是数组')
  assert.ok(
    message.content.some(block => block.type === 'text' && typeof block.text === 'string' && block.text !== ''),
    'content 里要有一段非空文本',
  )
  assert.equal(typeof message.source, 'object', 'source 要有')
  assert.equal(typeof message.source.kind, 'string', 'source.kind 要是字符串')
  assert.ok(message.source.kind.length > 0, 'source.kind 不能是空串')
}

const textOf = message =>
  message.content
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('\n')

test('/flow 的指令进了 agent 的收件箱，形状过得了会话校验', async () => {
  const { agent, steered } = fakeAgent()
  const result = await commands
    .get('flow')
    .handler({ rawInput: '给仓库加一个 CHANGELOG 段落', agent, signal: undefined })
  assert.equal(steered.length, 1, '正好 steer 一条，不多不少')
  assertShippableUserMessage(steered[0])
  assert.match(textOf(steered[0]), /CHANGELOG/u, '用户输入的那句话要原样带进指令')
  assert.match(textOf(steered[0]), /ask_user_question/u, '第 1 阶的提问要求要在指令里')
  assert.match(textOf(steered[0]), /project_run/u, '要指明交给哪个工具')
  assert.equal(result.kind, 'success')
})

test('/flow 的返回值只是一句回执，不再谎报整段指令', async () => {
  const { agent } = fakeAgent()
  const result = await commands.get('flow').handler({ rawInput: '随便一个活', agent, signal: undefined })
  assert.ok(result.text.length < 40, `回执要短，实际是 ${result.text.length} 字`)
  assert.ok(!result.text.includes('ask_user_question'), '门槛说明不该再出现在返回值里')
})

test('/flow 留空输入时先让模型问，而不是自己编一个任务', async () => {
  const { agent, steered } = fakeAgent()
  await commands.get('flow').handler({ rawInput: '', agent, signal: undefined })
  assert.equal(steered.length, 1)
  assert.match(textOf(steered[0]), /还没说是什么/u)
})

test('/flow 在没 steer 的老宿主上退回纯文本，不崩也不静默', async () => {
  const { agent, steered } = fakeAgent({ withSteer: false })
  const result = await commands.get('flow').handler({ rawInput: '老宿主', agent, signal: undefined })
  assert.equal(steered.length, 0, '没有 steer 就什么都不该塞')
  assert.equal(result.kind, 'success', '不能改成报错')
  assert.match(result.text, /ask_user_question/u, '退回时要把指令原样显示出来，让用户至少能看见')
})

test('/flow-resume 带项目名时走 steer', async () => {
  const { agent, steered } = fakeAgent()
  const result = await commands.get('flow-resume').handler({ rawInput: '不存在的项目', agent, signal: undefined })
  assert.equal(steered.length, 1)
  assertShippableUserMessage(steered[0])
  assert.match(textOf(steered[0]), /project_resume|project_doctor/u, '要指明接下来调哪个工具')
  assert.equal(result.kind, 'success')
})

test('/flow-resume 不带项目名是纯展示：列清单，不动模型', async () => {
  const { agent, steered } = fakeAgent()
  const result = await commands.get('flow-resume').handler({ rawInput: '', agent, signal: undefined })
  assert.equal(steered.length, 0, '没指定项目时不该替用户决定续哪个')
  assert.equal(typeof result.text, 'string')
  assert.ok(result.text.length > 0)
})

test('纯展示类命令一律不 steer', async () => {
  const names = [
    'flow-status',
    'flow-models',
    'flow-cost',
    'flow-prices',
    'flow-snapshots',
    'flow-patterns',
    'flow-domain',
    'flow-doctor',
    'flow-set',
  ]
  for (const name of names) {
    const command = commands.get(name)
    assert.ok(command !== undefined, `${name} 应该注册着，别在测试里凭空假设`)
    const { agent, steered } = fakeAgent()
    await command.handler({ rawInput: '', agent, signal: undefined })
    assert.equal(steered.length, 0, `${name} 是纯展示，不该往对话里塞消息`)
  }
})

test('steerInstruction 对坏输入说不，而不是抛出去', async () => {
  assert.equal(await mod.steerInstruction(undefined, 'x'), false, '没有 agent 就交不出去')
  assert.equal(await mod.steerInstruction({}, 'x'), false, 'agent 没有 steer 就交不出去')
  assert.equal(await mod.steerInstruction({ steer() {} }, '   '), false, '空指令没有意义')
  const seen = []
  const ok = await mod.steerInstruction({ steer: message => seen.push(message) }, '一句话')
  assert.equal(ok, true)
  assertShippableUserMessage(seen[0])
})
