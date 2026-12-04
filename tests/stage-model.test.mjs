/**
 * 阶段级模型路由（T6）的测试。
 *
 * 要守两件事：
 *   1. 优先级顺序：flow.yaml 的 phase.model > project-flow.json > 继承主对话（空串）
 *   2. 回退日志要能看出是哪一级顶住了——三级都试过之后只记第一条等于没说
 *
 * 上半部分真调 stageModelOf；下半部分是静态断言，盯回退日志的字段和校验入口。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { LIVE_DIR } from './paths.mjs'

const mod = await import(pathToFileURL(join(LIVE_DIR, 'index.js')).href + `?t=${Date.now()}`)
const { stageModelOf } = mod

const source = await readFile(join(LIVE_DIR, 'index.js'), 'utf8')

const settings = { provider: 'workbuddy', planProvider: '', planModel: '', buildProvider: '', buildModel: '', checkProvider: '', checkModel: '' }

const flowOf = phases => ({ process: { name: 't' }, phases })

test('flow.yaml 里写了 model，就用它——压过配置', () => {
  const flow = flowOf([
    { id: 'req', reads: [], writes: [] },
    { id: 'plan', reads: [], writes: [], model: { provider: 'wb', model: 'kimi-k3.1-pro' } },
    { id: 'build', reads: [], writes: [], model: { provider: 'wb', model: 'hy4flash' } },
    { id: 'qa', reads: [], writes: [] },
  ])
  const plan = stageModelOf(settings, flow, 2, { llmProvider: 'workbuddy', model: '配置里的模型' })
  assert.equal(plan.model, 'kimi-k3.1-pro')
  assert.equal(plan.llmProvider, 'wb')
  assert.equal(plan.source, 'flow.yaml')

  const build = stageModelOf(settings, flow, 3, { llmProvider: 'workbuddy', model: '配置里的模型' })
  assert.equal(build.model, 'hy4flash')
})

test('flow.yaml 那个阶段没写 model，退回配置里的', () => {
  const flow = flowOf([
    { id: 'req' }, { id: 'plan' }, { id: 'build' }, { id: 'qa' },
  ])
  const plan = stageModelOf(settings, flow, 2, { llmProvider: 'workbuddy', model: 'hy4flash' })
  assert.equal(plan.model, 'hy4flash')
  assert.equal(plan.llmProvider, 'workbuddy')
  assert.equal(plan.source, 'config')
})

test('两边都空就是继承主对话——空串不是「没设」', () => {
  const flow = flowOf([{ id: 'req' }, { id: 'plan' }, { id: 'build' }, { id: 'qa' }])
  const plan = stageModelOf(settings, flow, 2, { llmProvider: '', model: '' })
  assert.equal(plan.model, '')
  assert.equal(plan.llmProvider, '')
  assert.equal(plan.source, 'inherit')
})

test('flow 缺失时不炸，等于没配', () => {
  const plan = stageModelOf(settings, undefined, 2, { llmProvider: 'workbuddy', model: 'hy4flash' })
  assert.equal(plan.model, 'hy4flash')
  const also = stageModelOf(settings, { phases: [] }, 2, { llmProvider: '', model: '' })
  assert.equal(also.model, '')
})

test('阶段序号越界也不炸', () => {
  const flow = flowOf([{ id: 'req' }])
  const out = stageModelOf(settings, flow, 4, { llmProvider: 'wb', model: 'x' })
  assert.equal(out.model, 'x')
})

test('只写 provider 不写 model，只换 provider', () => {
  const flow = flowOf([
    { id: 'req' }, { id: 'plan' }, { id: 'build' }, { id: 'qa', model: { provider: 'other' } },
  ])
  const qa = stageModelOf(settings, flow, 4, { llmProvider: 'workbuddy', model: 'deepseek-v4-pro' })
  assert.equal(qa.llmProvider, 'other')
  assert.equal(qa.model, 'deepseek-v4-pro', '没写 model 就该沿用配置里的那个')
})

test('三个阶段都真的走了 stageModelOf，没有哪个漏掉', () => {
  assert.ok(source.includes('const planRoute = stageModelOf('), '规划段要接')
  assert.ok(source.includes('const buildRoute = stageModelOf('), '实施段要接')
  assert.ok(source.includes('const checkRoute = stageModelOf('), '质检段要接')
  // 接上之后就不能再直接拿 settings 里的模型字段喂 stageOptions 了。
  // 盯的是 `provider: settings.provider` 紧接着 `llmProvider: settings.xxxProvider`
  // 这个组合——单独一句 `llmProvider: settings.buildProvider` 还留着，
  // 那是 stageModelOf 的 fallback 参数，是应该有的。
  //
  // 规划段不查：审美采集（stageKey: 'search'）本来就用 planProvider，
  // 它不是四阶里的任何一阶，不该被 phase.model 覆盖。
  for (const key of ['buildProvider', 'checkProvider']) {
    const stale = new RegExp(`provider: settings\\.provider,\\s*\\n\\s*llmProvider: settings\\.${key}`, 'u')
    assert.ok(!stale.test(source), `${key} 那一段还留着直接读 settings 的老写法`)
  }
  // 规划段单独确认：真正的规划调用喂的是 planRoute，不是 settings
  assert.ok(source.includes('provider: planRoute.provider'), '规划段要用 planRoute')
})

test('回退日志带 tried / reason / fellBackTo 三段', () => {
  assert.ok(source.includes('tried=${describe(item.route)}'), '要记试过哪一级')
  assert.ok(source.includes('reason=${messageOf(item.error)'), '要记失败原因')
  assert.ok(source.includes('fellBackTo=${describe(used)}'), '要记最后落到哪一级')
  assert.ok(source.includes('const failures = []'), '要收集每一级的失败，不是只留第一个')
})

test('模型名写错在保存时就拒，并列出可用的', () => {
  assert.ok(source.includes('const unknownModelMessage = async model =>'), '要有校验函数')
  assert.ok(source.includes('不在本机可用列表里，没有写入'), '拒绝时要说清没写入')
  assert.ok(source.includes('return { ok: false, line: unknown }'), 'project_set_model 要真的拿它拦')
})

test('一个模型都探不到时放行，不把人锁死', () => {
  const at = source.indexOf('const unknownModelMessage = async model =>')
  assert.ok(at > 0)
  const window = source.slice(at, at + 900)
  assert.ok(window.includes('if (known.length === 0) return undefined'),
    '探测不到列表就得放行——那时候拦人等于把人锁在配置外面')
})