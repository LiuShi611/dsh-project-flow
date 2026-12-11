/**
 * Codex 适配器：把 `codex exec` 包成假 ctx。
 *
 * 这一层的价值在于「pipeline 一行都不用改就能换个宿主」。所以测的也是这件事：
 * 事件解不解得对、工具边界配不配得上、退出码翻不翻得成 stopReason。
 *
 * 用假 codex（tests/fixtures/fake-codex.mjs）跑，不花钱、不联网。
 * 真机那一条已经在 D:\flow-codex-test 上跑通过了，那个不用天天跑。
 */

import { test } from 'node:test'
import { sibling } from './paths.mjs'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { createCodexCtx, findCodexBinary } = await import(
  pathToFileURL(sibling('host/codex.mjs')).href + `?t=${Date.now()}`
)

const FAKE = sibling('tests/fixtures/fake-codex.mjs')
const NODE = process.execPath

/** 用假 codex 造一个 ctx。剧本走环境变量，用完还原。 */
async function withFake(script, fn) {
  const cwd = await mkdtemp(join(tmpdir(), 'flow-codex-'))
  const previous = process.env.FAKE_CODEX_SCRIPT
  process.env.FAKE_CODEX_SCRIPT = script
  const ctx = createCodexCtx({ bin: NODE, binArgs: [FAKE], cwd, model: 'fake-model', sandbox: 'read-only' })
  try {
    await fn(ctx, cwd)
  } finally {
    if (previous === undefined) delete process.env.FAKE_CODEX_SCRIPT
    else process.env.FAKE_CODEX_SCRIPT = previous
    // 子进程刚被杀掉时 Windows 还会占一小会儿目录，直接 rm 会 EBUSY。
    // 这跟适配器无关，是文件系统的结算延迟。
    await rm(cwd, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 })
  }
}

test('正常一轮：拿到文本、收到 usage', async () => {
  await withFake('ok', async (ctx, cwd) => {
    const activation = await ctx.subagents.startActivation({
      label: '测试阶',
      prompt: [{ type: 'text', text: '跑一下' }],
      cwd,
    })
    assert.equal(activation.kind, 'external', '必须报 external：本地会话那套事件监听在这里没有对象可挂')
    const result = await activation.result
    assert.equal(result.stopReason, 'completed')
    // output 必须是块数组。给字符串的话 textOf 会静默返回空串，而且不报错。
    assert.ok(Array.isArray(result.output), 'output 要是内容块数组')
    assert.match(result.output[0].text, /hello\.txt/u)
    const usage = ctx.usage()
    assert.equal(usage.turns, 1)
    assert.equal(usage.input, 1000)
    assert.equal(usage.output, 50)
    assert.equal(usage.cached, 200)
  })
})

test('命令执行的前后会被报成工具开始 / 结束', async () => {
  await withFake('ok', async (ctx, cwd) => {
    const events = []
    const watchdog = {
      touch: () => events.push('touch'),
      toolStart: label => events.push(`start:${label}`),
      toolEnd: () => events.push('end'),
    }
    const ctx2 = createCodexCtx({ bin: NODE, binArgs: [FAKE], cwd, watchdog })
    const activation = await ctx2.subagents.startActivation({ label: 'x', prompt: '跑一下', cwd })
    await activation.result

    assert.ok(events.includes('start:echo hi'), `要报出工具开始并带上命令，实际：${events.join(',')}`)
    // start 必须排在 end 前面，配不上就是泄漏或者永久 busy
    const startAt = events.indexOf('start:echo hi')
    const endAt = events.indexOf('end')
    assert.ok(startAt >= 0 && endAt > startAt, `start/end 顺序不对：${events.join(',')}`)
    assert.ok(events.filter(e => e === 'touch').length >= 3, '每个事件都该顶一下心跳')
    void ctx
  })
})

test('没跑到 turn.completed 要判失败，不能当成功', async () => {
  await withFake('noturn', async (ctx, cwd) => {
    const activation = await ctx.subagents.startActivation({ label: 'x', prompt: '跑一下', cwd })
    const result = await activation.result
    assert.equal(result.stopReason, 'error', '断了半截还给 completed，等于把没干完的活当成功')
    assert.match(result.diagnostic, /turn\.completed/u, '要说清是没跑到收尾，而不是笼统一句失败')
  })
})

test('退出码非零要把 stderr 带出来', async () => {
  await withFake('fail', async (ctx, cwd) => {
    const activation = await ctx.subagents.startActivation({ label: '实施', prompt: '跑一下', cwd })
    const result = await activation.result
    assert.equal(result.stopReason, 'error')
    assert.match(result.diagnostic, /退出码 1/u)
    assert.match(result.diagnostic, /something went wrong/u, '不带 stderr 的话用户只能盯着一个退出码猜')
  })
})

test('取消能真的把子进程收掉', async () => {
  await withFake('hang', async (ctx, cwd) => {
    const controller = new AbortController()
    const activation = await ctx.subagents.startActivation({
      label: 'x',
      prompt: '跑一下',
      cwd,
      signal: controller.signal,
    })
    setTimeout(() => controller.abort(), 300)
    const result = await activation.result
    assert.equal(result.stopReason, 'error')
    assert.match(result.diagnostic, /已取消/u)
    await activation.dispose()
  })
})

test('prompt 是空的时候不许起空会话', async () => {
  await withFake('ok', async (ctx, cwd) => {
    const activation = await ctx.subagents.startActivation({ label: 'x', prompt: [], cwd })
    const result = await activation.result
    assert.equal(result.stopReason, 'error')
    assert.match(result.diagnostic, /prompt 是空的/u, '空 prompt 起 codex 会白烧一次调用')
  })
})

test('findCodexBinary 找不到时给空串，不抛', () => {
  const got = findCodexBinary({ USERPROFILE: 'Z:\\definitely-not-here', HOME: 'Z:\\definitely-not-here' })
  assert.equal(got, '')
  assert.equal(typeof got, 'string')
})

test('createCodexCtx 缺 bin 要当场报错', () => {
  assert.throws(() => createCodexCtx({}), /codex 可执行文件路径/u)
})
