/**
 * 上下文超限（context_length_exceeded）不能按普通失败处理。
 *
 * 背景：`runner/stage.mjs` 的重试循环以前一视同仁——失败就重试，试满
 * `maxStageRetries` 次为止。对网络抖动、模型抽风这是对的；对「输入塞不进
 * 上下文窗口」是错的：同一份 prompt 撞三次墙，只会把同一份钱花三遍，
 * 而日志里留下三行「第 N 次尝试没成」，真正的原因埋在最下面。
 *
 * 这里钉四件事：
 *   1. 各家的超限措辞都认出来（别只认一个字符串）；
 *   2. 认出来之后**不按原 prompt 重试**，而是换一份精简输入，且只换一次；
 *   3. 精简之后还超限，立刻停手并把原因写清楚——不许再撞第三遍；
 *   4. 没开精简（shrinkPrompt 没给）时，第一次超限就返回，一次都不重试。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { isContextOverflowError, runStage, shrinkPromptFor } from '../runner/stage.mjs'

// ── 措辞识别 ──────────────────────────────────────────────────

test('各家宿主的超限措辞都认', () => {
  const cases = [
    'context_length_exceeded',
    "This model's maximum context length is 128000 tokens. However, your messages resulted in 215412 tokens.",
    'prompt is too long: 215000 tokens > 200000 maximum',
    'ContextWindowExceeded',
    'input is too long for this model',
    'too many tokens in the request',
    '请求的上下文长度超出上限',
    '上下文超限',
  ]
  for (const text of cases) {
    assert.equal(isContextOverflowError(text), true, `没认出来：${text}`)
  }
})

test('别的失败不许被误判成超限', () => {
  const cases = [
    '',
    undefined,
    null,
    'ECONNRESET',
    'rate limit exceeded',
    'model not found',
    '子会话直接报错退出，没给原因',
    '超过 900 秒仍未结束，已取消',
    // 「超出上限」但说的是速率，不是上下文：这是最容易误判的一条
    'requests per minute 超过上限',
  ]
  for (const text of cases) {
    assert.equal(isContextOverflowError(text), false, `误判成超限：${String(text)}`)
  }
})

// ── 精简 prompt ───────────────────────────────────────────────

test('精简输入保留产物路径与本阶硬约束，不夹带历史日志', () => {
  const text = shrinkPromptFor({
    label: 'demo 实施 R2',
    stageKey: 'build',
    artifacts: 'D:/工作流/demo/.project-flow/demo',
  })
  assert.match(text, /上下文超限后的精简重试/u)
  assert.match(text, /D:\/工作流\/demo\/\.project-flow\/demo/u, '产物路径必须留着，否则它不知道去哪读')
  assert.match(text, /Plan\.md/u)
  assert.match(text, /只按 Plan\.md 的清单改动/u)
})

test('精简输入按阶段给不同的硬约束', () => {
  const check = shrinkPromptFor({ stageKey: 'check' })
  assert.match(check, /判据的退出码已经跑完/u)
  const plan = shrinkPromptFor({ stageKey: 'plan' })
  assert.match(plan, /把计划写进 Plan\.md/u)
})

// ── 重试行为 ─────────────────────────────────────────────────

/**
 * 假宿主：按次数返回预设结果，并把每次收到的 prompt 记下来。
 *
 * @param {Array<{stopReason?:string, diagnostic?:string, text?:string}>} replies
 */
function fakeCtx(replies) {
  const seen = []
  let index = 0
  return {
    seen,
    ctx: {
      subagents: {
        startActivation(options) {
          const prompt = Array.isArray(options.prompt) ? options.prompt.map(part => part.text).join('') : ''
          seen.push(prompt)
          const reply = replies[Math.min(index, replies.length - 1)]
          index += 1
          return {
            result: (async () => ({
              stopReason: reply.stopReason ?? 'completed',
              diagnostic: reply.diagnostic,
              output: [{ type: 'text', text: reply.text ?? 'done' }],
            }))(),
            dispose: async () => {},
          }
        },
      },
    },
  }
}

const OVERFLOW = {
  stopReason: 'error',
  diagnostic: 'context_length_exceeded: maximum context length is 200000 tokens, the input was 320000',
}

test('超限且允许精简：换一份精简输入重试一次，第二次的 prompt 明显更短', async () => {
  const { ctx, seen } = fakeCtx([OVERFLOW, { stopReason: 'completed', text: '第二次成功' }])
  const outcome = await runStage(ctx, {
    provider: 'spawn',
    model: '',
    label: 'demo 实施',
    prompt: `任务书全文${'很长的历史日志'.repeat(2000)}`,
    retries: 3,
    shrinkPrompt: true,
    stageKey: 'build',
    artifacts: 'D:/工作流/demo/.project-flow/demo',
  })
  assert.equal(outcome.ok, true, '精简之后应当跑通')
  assert.equal(seen.length, 2, '只该重试一次')
  assert.ok(seen[1].length < seen[0].length / 10, `精简输入该明显更短：${seen[0].length} → ${seen[1].length}`)
  assert.match(seen[1], /上下文超限后的精简重试/u)
  assert.match(outcome.routeNote, /换成精简输入重试一次/u, '换过路这件事必须写进 routeNote')
})

test('超限且精简之后仍超限：立刻停手，不许撞第三遍', async () => {
  const { ctx, seen } = fakeCtx([OVERFLOW, OVERFLOW, OVERFLOW])
  const outcome = await runStage(ctx, {
    provider: 'spawn',
    model: '',
    label: 'demo 质检',
    prompt: 'x'.repeat(1000),
    retries: 5,
    shrinkPrompt: true,
    stageKey: 'check',
  })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.stopReason, 'context_overflow', '要单独标出来，不能混成普通的 error')
  assert.equal(seen.length, 2, `只许试两次（原始 + 精简），实际 ${seen.length} 次`)
  assert.match(outcome.diagnostic, /仍然超限/u)
  assert.match(outcome.diagnostic, /重复烧钱/u)
})

test('超限但没开精简：一次都不重试，直接交回', async () => {
  const { ctx, seen } = fakeCtx([OVERFLOW])
  const outcome = await runStage(ctx, {
    provider: 'spawn',
    model: '',
    label: 'demo 规划',
    prompt: 'x'.repeat(1000),
    retries: 5,
  })
  assert.equal(outcome.stopReason, 'context_overflow')
  assert.equal(seen.length, 1, '没有可精简的方案时，原 prompt 撞第二遍毫无意义')
  assert.match(outcome.diagnostic, /没有可用的精简输入方案/u)
})

test('普通失败照旧按 retries 重试，不被超限那支带偏', async () => {
  const { ctx, seen } = fakeCtx([{ stopReason: 'error', diagnostic: 'ECONNRESET' }, { stopReason: 'completed' }])
  const outcome = await runStage(ctx, {
    provider: 'spawn',
    model: '',
    label: 'demo 实施',
    prompt: 'x',
    retries: 2,
    shrinkPrompt: true,
  })
  assert.equal(outcome.ok, true)
  assert.equal(seen.length, 2, '普通失败该按原样重试，prompt 不变')
  assert.equal(seen[1], seen[0], '普通重试不该换输入')
})

test('自定义 shrinkPrompt 函数优先于内置重建', async () => {
  const { ctx, seen } = fakeCtx([OVERFLOW, { stopReason: 'completed' }])
  const outcome = await runStage(ctx, {
    provider: 'spawn',
    model: '',
    label: 'demo 实施',
    prompt: 'x'.repeat(500),
    retries: 1,
    shrinkPrompt: () => '我自己写的精简版',
  })
  assert.equal(outcome.ok, true)
  assert.equal(seen[1], '我自己写的精简版')
})
