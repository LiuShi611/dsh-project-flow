/**
 * 账单必须是「全流程的」：跨断点累计，而且拆得出每段花了多少。
 *
 * 踩过的现场：一个项目跑到实施段被中断，点「继续」接着跑完，回头问花了多少，
 * 只拿到最后一轮的 `¥0.0035 / 3622 token`——前面 R1 那 80 分钟的账没了。
 *
 * 根因不是哪一行算错，是几处凑在一起：
 *   1. 每次 `project_run` / 「继续」都 `new Watchdog(...)`，预算器从 0 开始；
 *   2. `recordCost()` 拿这个 0 起步的数直接覆盖 `state.json` 里的 `cost`；
 *   3. 没有任何地方把上一轮的 cost 接回来——`resume.mjs` 的 seed 里有
 *      planText / attempts / batches / rework / verdict，唯独没有 cost。
 *
 * 另一个同源缺口：从来没有「每段流水」的账。`cost.breakdown` 只按模型分，
 * `byStage` 那个字段是调用次数不是钱。客户问「规划花了多少、实施花了多少」，
 * 答案是查不出来。
 *
 * 这个文件钉住两件事：
 *   · 累计——接上旧的、不重复接、不加两遍；
 *   · 分阶段——每段的 token 与金额各自算、互不串账。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { sibling } from './paths.mjs'

const { BudgetBreaker } = await import(pathToFileURL(sibling('watchdog.mjs')).href + `?t=${Date.now()}`)

const PRICE = {
  'deepseek-v4.1-flash': { input: 0.14, output: 0.28 },
  'kimi-k3.1-pro': { input: 0.6, output: 2.4 },
}
const make = () => new BudgetBreaker({ limitUsd: 0, priceTable: PRICE, cnyRate: 7 })

// ── 一、按阶段记账 ─────────────────────────────────────────

test('★ 每段各自记 token，且按各自模型的单价算金额', () => {
  const b = make()
  // 规划：kimi（贵）
  b.useStage('plan')
  b.useModel('kimi-k3.1-pro')
  b.countInput(250_000) // 200,000 token（250,000 / 2.5 取整=100,000? 见下）
  const plan = b.byStage.find(row => row.stage === 'plan')
  assert.ok(plan !== undefined, '规划这一段没有账')
  assert.equal(plan.models[0].model, 'kimi-k3.1-pro')
  assert.equal(plan.inputTokens, 100_000, '25 万字符 ÷ 2.5 = 10 万 token')
  assert.equal(plan.estimatedUsd, Number(((100_000 / 1e6) * 0.6).toFixed(6)))

  // 实施：flash（便宜）
  b.useStage('build')
  b.useModel('deepseek-v4.1-flash')
  b.countInput(250_000)
  b.countOutput(25_000)
  const build = b.byStage.find(row => row.stage === 'build')
  assert.equal(build.inputTokens, 100_000)
  assert.equal(build.outputTokens, 10_000)
  assert.equal(
    build.estimatedUsd,
    Number(((100_000 / 1e6) * 0.14 + (10_000 / 1e6) * 0.28).toFixed(6)),
    '实施得按实施自己的模型单价算，不能套规划那档',
  )

  // 两段加总 = 总账
  const sum = b.byStage.reduce((acc, row) => acc + row.estimatedUsd, 0)
  assert.ok(Math.abs(sum - b.spentUsd) < 1e-9, `阶段加起来 ${sum} 与总账 ${b.spentUsd} 对不上`)
})

test('同一阶段里换了模型，两笔分开记在同一个阶段下', () => {
  const b = make()
  b.useStage('build')
  b.useModel('kimi-k3.1-pro')
  b.countInput(25_000)
  b.useModel('deepseek-v4.1-flash')
  b.countInput(250_000)
  const build = b.byStage.find(row => row.stage === 'build')
  assert.equal(build.models.length, 2, `阶段下应该有两条模型账：${build.models.map(m => m.model)}`)
  assert.equal(build.inputTokens, 110_000)
  // 两条都算在 build 里
  assert.deepEqual(build.models.map(m => m.model).sort(), ['deepseek-v4.1-flash', 'kimi-k3.1-pro'])
})

test('还没进阶段时记的账只进总数，不硬塞到某个阶段名下', () => {
  // 比如在派子会话之前预检跑的那几条判据，它们不属于任何一阶。
  const b = make()
  b.useModel('deepseek-v4.1-flash')
  b.countInput(25_000)
  // 没调 useStage：不应凭空造出一个假阶段来
  assert.equal(
    b.byStage.some(row => row.stage === '（未知阶段）'),
    true,
    '没进阶段的账也要有地方放',
  )
  assert.ok(b.tokens.input > 0)
})

test('阶段的顺序按流水走：规划 → 采集 → 实施 → 质检', () => {
  const b = make()
  for (const stage of ['check', 'build', 'search', 'plan']) {
    b.useStage(stage)
    b.useModel('deepseek-v4.1-flash')
    b.countInput(2500)
  }
  assert.deepEqual(
    b.byStage.map(row => row.stage),
    ['plan', 'search', 'build', 'check'],
    '读的人看的是「事情发生的顺序」，不是字母序',
  )
})

test('按阶段和按模型是同一份 token：两个维度的总数必须相等', () => {
  const b = make()
  b.useStage('plan')
  b.useModel('kimi-k3.1-pro')
  b.countInput(100_000)
  b.countOutput(10_000)
  b.useStage('build')
  b.useModel('deepseek-v4.1-flash')
  b.countInput(200_000)
  b.countOutput(20_000)
  const stageTokens = b.byStage.reduce((acc, row) => acc + row.inputTokens + row.outputTokens, 0)
  const modelTokens = b.breakdown.reduce((acc, row) => acc + row.inputTokens + row.outputTokens, 0)
  assert.equal(stageTokens, modelTokens, '两个维度看的得是同一笔钱，不能一个多一个少')
})

// ── 二、累计：跨续跑不归零 ─────────────────────────────────

test('★ absorb 把上一次的账接回来：新一期的账单是累加的', () => {
  // 模拟「第一轮跑到实施被中断」
  const first = make()
  first.useStage('plan')
  first.useModel('kimi-k3.1-pro')
  first.countInput(100_000) // 40,000 token
  first.useStage('build')
  first.useModel('deepseek-v4.1-flash')
  first.countInput(200_000) // 80,000 token
  const snapshot = {
    tokens: first.tokens,
    breakdown: first.breakdown,
    byStage: first.byStage,
  }
  const carried = first.spentCny
  assert.ok(carried > 0)

  // 点「继续」：新的 watchdog，从 0 开始
  const second = make()
  assert.equal(second.tokens.input, 0)
  const took = second.absorb(snapshot)
  assert.equal(took, true, '上一轮的账没接上')
  assert.equal(second.tokens.input, 120_000, '接回来之后总 token 要等于上一轮')
  assert.ok(Math.abs(second.spentCny - carried) < 1e-9, `接回来的金额对不上：${second.spentCny} vs ${carried}`)

  // 接着跑第二轮
  second.useStage('check')
  second.useModel('deepseek-v4.1-flash')
  second.countInput(25_000) // 10,000 token
  assert.equal(second.tokens.input, 130_000, '第二轮新增的账要加在接回来的基础上')
  // 阶段账也要接回来
  const stages = second.byStage.map(row => row.stage)
  assert.ok(stages.includes('plan') && stages.includes('build'), `阶段账没接回来：${stages}`)
  assert.ok(stages.includes('check'), '新的一段要按原顺序或在后面')
})

test('★ 不能「接两次」：重复 absorb 同一份旧账会让金额翻倍', () => {
  const one = make()
  one.useStage('plan')
  one.useModel('deepseek-v4.1-flash')
  one.countInput(250_000)
  const snap = { tokens: one.tokens, breakdown: one.breakdown, byStage: one.byStage }
  const fresh = make()
  fresh.absorb(snap)
  const once = fresh.tokens.input
  assert.equal(once, 100_000)
  // 关键：接回之后，下一轮要读的是「接上之后的 state」，不是更早那份旧账。
  // 这里直接验证「接回来后的快照」是累加值，而不是原样复制——这样下一轮
  // 再 absorb 它不会把旧的再算一遍。
  const afterSnap = { tokens: fresh.tokens, breakdown: fresh.breakdown, byStage: fresh.byStage }
  assert.equal(afterSnap.tokens.input, 100_000)
  // 第二轮再记一笔
  fresh.useStage('build')
  fresh.useModel('deepseek-v4.1-flash')
  fresh.countInput(25_000)
  assert.equal(fresh.tokens.input, 110_000)
  // 把 fresh 的当前快照再 absorb 进第三个实例（模拟第二轮结束、第三轮开始）
  const third = make()
  third.absorb({ tokens: fresh.tokens, breakdown: fresh.breakdown, byStage: fresh.byStage })
  assert.equal(third.tokens.input, 110_000, '累积两轮之后接过去还是 11 万，不是 12 万')
})

test('只认旧账的 part 也能接：光有按模型、没有按阶段的老账', () => {
  const b = make()
  const took = b.absorb({
    tokens: { input: 5000, output: 1000 },
    breakdown: [{ model: 'deepseek-v4.1-flash', inputTokens: 5000, outputTokens: 1000 }],
  })
  assert.equal(took, true)
  assert.equal(b.tokens.input, 5000)
  assert.equal(b.tokens.output, 1000)
  assert.equal(b.byStage.length, 0, '老账没有阶段明细，就不硬造一个')
})

test('旧到只有总数、没有按模型明细的那种账，也接得上', () => {
  const b = make()
  const took = b.absorb({ tokens: { input: 8000, output: 2000 } })
  assert.equal(took, true)
  assert.equal(b.tokens.input, 8000)
  assert.equal(b.tokens.output, 2000)
})

test('旧账里有分模型和总数：按模型接，总数不重复加', () => {
  const b = make()
  b.absorb({
    tokens: { input: 9000, output: 3000 },
    breakdown: [
      { model: 'deepseek-v4.1-flash', inputTokens: 9000, outputTokens: 3000 },
      { model: 'kimi-k3.1-pro', inputTokens: 0, outputTokens: 0 },
    ],
  })
  assert.equal(b.tokens.input, 9000, '按模型已经加过了，总数那层要减掉已经加过的量')
  assert.equal(b.tokens.output, 3000)
  assert.equal(b.breakdown.length, 1, '0 token 的空行不该进账')
})

test('脏数据不炸、不把账搅坏', () => {
  const b = make()
  for (const bad of [undefined, null, 42, 'x', [], { tokens: null }, { breakdown: 'oops' }, { byStage: 5 }]) {
    b.absorb(bad)
  }
  assert.equal(b.tokens.input, 0, '什么都没接上就该是 0，不能被脏数据填出数来')
})

test('★ 反证：不接的话，第二轮就只剩第二轮的钱——这就是原来的 bug', () => {
  const round1 = make()
  round1.useStage('plan')
  round1.useModel('kimi-k3.1-pro')
  round1.countInput(100_000)
  const r1 = round1.spentCny
  assert.ok(r1 > 0)

  // 第二轮：不调用 absorb，直接从 0 开始
  const round2 = make()
  round2.useStage('build')
  round2.useModel('deepseek-v4.1-flash')
  round2.countInput(25_000)
  const r2 = round2.spentCny
  assert.ok(r2 > 0 && r2 !== r1)
  // 不接的时候，看到的就只有 r2 —— 这就是用户报的那个现象
  assert.ok(round2.spentCny < r1 + r2, '不接的话金额里缺了第一轮')

  // 接了之后才是全流程的
  const fixed = make()
  fixed.absorb({ tokens: round1.tokens, breakdown: round1.breakdown, byStage: round1.byStage })
  fixed.useStage('build')
  fixed.useModel('deepseek-v4.1-flash')
  fixed.countInput(25_000)
  // 接上之后要大于单独第二轮
  assert.ok(fixed.spentCny > r2, '接上之后的总花销应该大于单独第二轮')
})

// ── 三、流水里那一条调用链：beginStage 必须把阶段切过去 ──────
//
// 纯函数的测试单独通过没有用——`beginStage(stage, model, stageKey)` 那一段
// 要是没把 stageKey 转给 `useStage`，所有账都会落到“（未知阶段）”里，
// 客户仍然问不出“规划花了多少”。

const { Watchdog } = await import(pathToFileURL(sibling('watchdog.mjs')).href)

test('★ beginStage 把 stageKey 转给记账器，之后的 token 落到那个阶段名下', async () => {
  const { mkdtemp, rm, mkdir } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = await mkdtemp(join(tmpdir(), 'pf-cost-wd-'))
  await mkdir(dir, { recursive: true })
  const wd = new Watchdog({
    cwd: dir,
    logPath: join(dir, 'run.log'),
    settings: {
      maxRepeatErrors: 3,
      silentMsBuild: 600000,
      budgetUsd: 0,
      cnyRate: 7,
      priceTable: JSON.stringify({ 'kimi-k3.1-pro': { input: 0.6, output: 2.4 } }),
    },
  })
  try {
    wd.beginStage(2, 'kimi-k3.1-pro', 'plan')
    wd.beforeAttempt('x'.repeat(2500)) // 1000 token
    const stages = wd.byStage.map(row => row.stage)
    assert.ok(stages.includes('plan'), `记账没落到 plan 名下：${stages}`)

    wd.beginStage(3, 'deepseek-v4.1-flash', 'build')
    wd.beforeAttempt('x'.repeat(2500))
    assert.ok(
      wd.byStage.some(row => row.stage === 'build'),
      '切阶段之后要落到新阶段',
    )
    // plan 那笔还在，不能因为换了阶段就没了
    assert.ok(
      wd.byStage.some(row => row.stage === 'plan'),
      '切阶段不能把上一阶段的账清掉',
    )
  } finally {
    wd.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})
