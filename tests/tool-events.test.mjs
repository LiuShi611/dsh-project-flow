/**
 * session/event 的回调签名。
 *
 * 这一层最容易错，也最容易错得看不出来：参数解错，所有事件都被当成「别人的」
 * 丢掉，长命令保护静默失效——代码是对的、单测是绿的、线上照样把渲染视频
 * 当成挂死。所以把签名假设单独钉在这里，别让它靠集成测试去碰。
 *
 * 宿主给的是 `(subject, event)`，DSH 自己的 agent-loop 也这么写：
 *     ctx.on("session/event", (subject, event) => { if (subject !== session) return ... })
 *
 * 但插件里以前只接了第一个参数（当作 session，丢掉 event），所以只能盲打心跳。
 * 现在两个都解，同时兼容只给一个参数的调用方。
 */

import { test } from 'node:test'
import { sibling } from './paths.mjs'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'

const { parseSessionEvent } = await import(pathToFileURL(sibling('runner/stage.mjs')).href + `?t=${Date.now()}`)

const SESSION = { id: 'mine' }
const OTHER = { id: 'someone-else' }

test('tool/call 认成工具开始，工具名从 data.name 取', () => {
  const parsed = parseSessionEvent([SESSION, { type: 'tool/call', data: { name: 'bash' } }], SESSION)
  assert.equal(parsed.foreign, false)
  assert.equal(parsed.toolStart, true, 'tool/call 必须认成开始，否则长命令保护是空的')
  assert.equal(parsed.toolEnd, false)
  assert.equal(parsed.label, 'bash', '工具名要带出来，熔断时才知道是哪个命令')
})

test('tool/result 认成工具结束', () => {
  const parsed = parseSessionEvent([SESSION, { type: 'tool/result', data: { name: 'bash' } }], SESSION)
  assert.equal(parsed.toolEnd, true)
  assert.equal(parsed.toolStart, false)
})

test('别的子会话的事件一律丢掉', () => {
  const parsed = parseSessionEvent([OTHER, { type: 'tool/call', data: { name: 'bash' } }], SESSION)
  assert.equal(parsed.foreign, true, 'ctx.on 挂在整个 agent 上，不过滤的话旁边谁动一下都算自己的')
  assert.equal(parsed.toolStart, false)
})

test('只给一个参数时，当 event 用', () => {
  const parsed = parseSessionEvent([{ type: 'tool/call', data: { name: 'bash' } }], SESSION)
  assert.equal(parsed.foreign, false, '单参数调用不能被当成「别人的事件」丢掉')
  assert.equal(parsed.toolStart, true)
})

test('普通事件不算工具边界，但类型要认得出来', () => {
  for (const type of ['assistant/chunk', 'assistant/message', 'step/start', 'step/end', 'turn/end']) {
    const parsed = parseSessionEvent([SESSION, { type }], SESSION)
    assert.equal(parsed.foreign, false, `${type} 不该被过滤掉`)
    assert.equal(parsed.toolStart, false, `${type} 不是工具开始`)
    assert.equal(parsed.toolEnd, false, `${type} 不是工具结束`)
    assert.equal(parsed.type, type)
  }
})

test('带 dispatch 的那几种不算工具开始——它们跟 tool/result 不保证一对一', () => {
  for (const type of [
    'tool/ptc-dispatch',
    'tool/ptc-dispatch-start',
    'tool/code-dispatch',
    'tool/code-dispatch-start',
  ]) {
    const parsed = parseSessionEvent([SESSION, { type }], SESSION)
    assert.equal(parsed.toolStart, false, `${type} 记了会泄漏计数，泄漏会让后面整阶的静默熔断失效`)
  }
})

test('事件缺 type、缺 data、甚至不是对象，都不能抛', () => {
  for (const event of [{}, undefined, null, 'tool/call', 42]) {
    const parsed = parseSessionEvent([SESSION, event], SESSION)
    assert.equal(parsed.foreign, false)
    assert.equal(parsed.toolStart, false)
    assert.equal(parsed.label, '')
  }
})

test('工具名可以从 data.tool / 顶层 name 取到', () => {
  assert.equal(parseSessionEvent([SESSION, { type: 'tool/call', data: { tool: 'pwsh' } }], SESSION).label, 'pwsh')
  assert.equal(parseSessionEvent([SESSION, { type: 'tool/call', name: 'read' }], SESSION).label, 'read')
  assert.equal(
    parseSessionEvent([SESSION, { type: 'tool/call', data: { name: 123 } }], SESSION).label,
    '',
    '名字不是字符串时给空串，别把 123 塞进提示里',
  )
})
