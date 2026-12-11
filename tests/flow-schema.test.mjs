/**
 * 声明式 flow.yaml（T4）的单测。
 *
 * 这一套只盯解析和校验两件事，不跑工作流：
 *   1. 认得的写法要解析对——行内列表、行内 map、块级 seq、注释、引号标量
 *   2. 不认得的写法要报错，并且带行号
 *   3. errors 和 warnings 分得清：拼错的配置拦下来，多余的键只提醒
 *   4. 跳转只能往前指，往后指会成环
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { LIVE_DIR } from './paths.mjs'

const mod = await import(pathToFileURL(join(LIVE_DIR, 'flow.schema.mjs')).href + `?t=${Date.now()}`)
const { parseFlowYaml, validateFlow, loadFlow, describeFlowProblems, BUILTIN_FLOW } = mod

const SAMPLE = `process: { name: four-stage, version: 1 }
limits: { max_rework: 2 }
phases:
  - id: requirement
    reads: []
    writes: [Requirement.md]
  - id: plan
    reads: [Requirement.md]
    writes: [Plan.md]
    gate: { kind: artifact_present }
  - id: build
    reads: [Plan.md]
    writes: [Execution_Log.md, 'src/**']
    gate: { kind: artifact_present }
  - id: qa
    reads: [Requirement.md, Plan.md, Execution_Log.md]
    writes: [QA_Report.md]
    gate: { kind: artifact_present, on_fail: build, max_rework: 2 }
`

test('示例配置能解析出来，四个环节顺序对', () => {
  const r = loadFlow(SAMPLE)
  assert.equal(r.ok, true, describeFlowProblems(r))
  assert.equal(r.phases.length, 4)
  assert.deepEqual(
    r.phases.map(p => p.id),
    ['requirement', 'plan', 'build', 'qa'],
  )
  assert.deepEqual(r.phases[1].reads, ['Requirement.md'])
  assert.deepEqual(r.phases[2].writes, ['Execution_Log.md', 'src/**'])
  assert.equal(r.phases[3].gate.on_fail, 'build')
})

test('行内 map 和块级 map 混着写也认', () => {
  const r = loadFlow(`process:
  name: mixed
  version: 3
phases:
  - id: a
    gate:
      kind: artifact_present
      max_rework: 3
`)
  assert.equal(r.ok, true, describeFlowProblems(r))
  assert.equal(r.doc.process.name, 'mixed')
  assert.equal(r.doc.process.version, 3)
  assert.equal(r.phases[0].gate.max_rework, 3)
})

test('注释不算内容，引号里的 # 也不是注释', () => {
  const r = loadFlow(`process: { name: c }   # 行尾注释
phases:
  - id: a
    reads: ["file#1.md", 'b # c.md']
`)
  assert.equal(r.ok, true, describeFlowProblems(r))
  // 第一个元素的 # 在引号里，必须原样留着
  assert.deepEqual(r.phases[0].reads, ['file#1.md', 'b # c.md'])
})

test('看不懂的行报错，并且给行号', () => {
  const r = loadFlow(`process: { name: x }
phases:
  - id: a
    这一行没有冒号
`)
  assert.equal(r.ok, false)
  assert.ok(r.errors.length >= 1)
  assert.equal(r.errors[0].line, 4, `行号应该是 4，实际 ${r.errors[0].line}`)
})

test('缺 process.name 报错', () => {
  const r = loadFlow(`process: { version: 1 }
phases:
  - id: a
`)
  assert.equal(r.ok, false)
  assert.ok(r.errors.some(e => e.message.includes('process.name')))
})

test('phases 为空报错', () => {
  const r = loadFlow(`process: { name: x }
phases: []
`)
  assert.equal(r.ok, false)
  assert.ok(r.errors.some(e => e.message.includes('phases')))
})

test('on_fail 指向不存在的环节，必须报错并点名', () => {
  const r = loadFlow(`process: { name: x }
phases:
  - id: build
  - id: qa
    gate: { kind: verdict, on_fail: build2 }
`)
  assert.equal(r.ok, false)
  assert.ok(
    r.errors.some(e => e.message.includes('build2')),
    '报错里要点出被指的那个名字',
  )
})

test('on_fail 指向后面的环节也算错——那会来回跳成死循环', () => {
  const r = loadFlow(`process: { name: x }
phases:
  - id: qa
    gate: { kind: verdict, on_fail: build }
  - id: build
`)
  assert.equal(r.ok, false)
  assert.ok(r.errors.some(e => e.message.includes('死循环')))
})

test('不认识的键直接报错，不再只提醒', () => {
  const r = loadFlow(`process: { name: x }
phases:
  - id: build
    foo: 1
`)
  // 以前这里只给 warning，而 warnings 不拦运行——写错一个键名，
  // 配置看着生效了，实际整段被忽略。现在直接拒跑并带行号。
  assert.equal(r.ok, false)
  assert.ok(r.errors.some(e => e.message.includes('foo')))
  assert.ok(
    r.errors.some(e => e.line > 0),
    '报错要带行号',
  )
})

test('不认识的 gate.kind 是错误，不是提醒', () => {
  const r = loadFlow(`process: { name: x }
phases:
  - id: build
    gate: { kind: 瞎写的 }
`)
  assert.equal(r.ok, false)
  assert.ok(r.errors.some(e => e.message.includes('gate.kind')))
})

test('环节缺 id 报错', () => {
  const r = loadFlow(`process: { name: x }
phases:
  - reads: [a]
`)
  assert.equal(r.ok, false)
  assert.ok(r.errors.some(e => e.message.includes('id')))
})

test('环节 id 重复报错', () => {
  const r = loadFlow(`process: { name: x }
phases:
  - id: a
  - id: a
`)
  assert.equal(r.ok, false)
  assert.ok(r.errors.some(e => e.message.includes('重复')))
})

test('报错说明的第一行就要带行号', () => {
  const r = loadFlow(`process: { name: x }
phases:
  - id: a
    坏行
`)
  const text = describeFlowProblems(r)
  assert.ok(/^第 \d+ 行/u.test(text.split('\n')[0]), `第一行应该是「第 N 行：…」，实际：${text.split('\n')[0]}`)
})

test('内置四阶是四段，和 0.8.x 的结构对得上', () => {
  assert.equal(BUILTIN_FLOW.process.name, 'four-stage')
  assert.deepEqual(
    BUILTIN_FLOW.phases.map(p => p.id),
    ['requirement', 'plan', 'build', 'qa'],
  )
  assert.deepEqual(BUILTIN_FLOW.phases[0].reads, [])
  assert.equal(BUILTIN_FLOW.phases[3].gate.on_fail, 'build')
})

test('内置四阶自己也要能过校验——不能配一个自己都不合法的默认值', () => {
  const r = validateFlow(JSON.parse(JSON.stringify(BUILTIN_FLOW)))
  assert.equal(r.ok, true, describeFlowProblems(r))
})

test('空文件不算合法配置', () => {
  const r = loadFlow('')
  assert.equal(r.ok, false)
  assert.ok(r.errors.length >= 1)
})

test('只有注释也不算合法配置', () => {
  const r = loadFlow('# 什么都没写\n\n')
  assert.equal(r.ok, false)
})

test('数字、布尔、null 标量还原对', () => {
  const { value } = parseFlowYaml(`a: 42
b: 3.5
c: true
d: null
e: "带空格的值"
`)
  assert.equal(value.a, 42)
  assert.equal(value.b, 3.5)
  assert.equal(value.c, true)
  assert.equal(value.d, null)
  assert.equal(value.e, '带空格的值')
})
test('limits.max_total_tokens 还没实现，写了就报错而不是收下再忽略', () => {
  const body = SAMPLE.replace('limits: { max_rework: 2 }', 'limits: { max_rework: 2, max_total_tokens: 400000 }')
  const r = loadFlow(body)
  assert.equal(r.ok, false, '没实现的字段不该悄悄放行')
  assert.ok(
    r.errors.some(item => /max_total_tokens/u.test(item.message)),
    JSON.stringify(r.errors),
  )
})

test('CONFIG_DEFAULTS 与 Config schema、configure 默认值逐项对齐', async () => {
  const { CONFIG_DEFAULTS } = await import(pathToFileURL(join(LIVE_DIR, 'config', 'defaults.mjs')).href)
  const { Config } = await import(pathToFileURL(join(LIVE_DIR, 'config', 'schema.mjs')).href)
  const { configure, settingsOf } = await import(pathToFileURL(join(LIVE_DIR, 'config', 'settings.mjs')).href)

  const schemaDefaults = Config({})
  assert.deepEqual(Object.keys(schemaDefaults).sort(), Object.keys(CONFIG_DEFAULTS).sort())
  for (const key of Object.keys(CONFIG_DEFAULTS)) {
    assert.equal(schemaDefaults[key], CONFIG_DEFAULTS[key], `schema 默认值与 CONFIG_DEFAULTS 不一致：${key}`)
  }

  const prevHome = process.env.DSH_HOME
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const isolated = await mkdtemp(join(tmpdir(), 'pf-defaults-'))
  process.env.DSH_HOME = isolated
  try {
    configure({})
    const runtime = settingsOf()
    for (const key of Object.keys(CONFIG_DEFAULTS)) {
      assert.equal(runtime[key], CONFIG_DEFAULTS[key], `configure({}) 与 CONFIG_DEFAULTS 不一致：${key}`)
    }
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    await rm(isolated, { recursive: true, force: true })
  }
})
