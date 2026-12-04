/**
 * 中间阶段（T4 第二部分）的测试。
 *
 * 要守的就一件事：**flow.yaml 能在实施和质检之间插阶段，而内置四阶不受影响**。
 *
 * 上半部分验 schema：五个环节的配置能过校验，slice(2, -1) 切出来的正是中间那个。
 * 下半部分是静态断言：执行器里确实有那段循环，且空数组时不跑任何东西。
 *
 * 真起子会话跑五阶需要 dsh 运行环境，这里跑不了；这一层只保证调度逻辑对。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { LIVE_DIR } from './paths.mjs'

const mod = await import(pathToFileURL(join(LIVE_DIR, 'flow.schema.mjs')).href + `?t=${Date.now()}`)
const { loadFlow, BUILTIN_FLOW, describeFlowProblems } = mod

const source = await readFile(join(LIVE_DIR, 'index.js'), 'utf8')

const WITH_SECURITY = `process: { name: with-security, version: 1 }
phases:
  - id: requirement
    reads: []
    writes: [Requirement.md]
    gate: { kind: artifact_present }
  - id: plan
    reads: [Requirement.md]
    writes: [Plan.md]
    gate: { kind: artifact_present }
  - id: build
    reads: [Plan.md]
    writes: [Execution_Log.md]
    gate: { kind: artifact_present }
  - id: security
    reads: [Plan.md]
    writes: [Security_Report.md]
    instructions: 评审这份方案的安全风险，把结论写进 Security_Report.md
    gate: { kind: artifact_present }
  - id: qa
    reads: [Requirement.md, Plan.md, Execution_Log.md]
    writes: [QA_Report.md]
    gate: { kind: artifact_present, on_fail: build }
`

test('插了 security 的五环节配置能过校验', () => {
  const r = loadFlow(WITH_SECURITY)
  assert.equal(r.ok, true, describeFlowProblems(r))
  assert.equal(r.phases.length, 5)
  assert.deepEqual(r.phases.map(p => p.id), ['requirement', 'plan', 'build', 'security', 'qa'])
})

test('slice(3, -1) 切出来的正是插在中间的那些', () => {
  const r = loadFlow(WITH_SECURITY)
  assert.ok(r.ok, describeFlowProblems(r))
  const middle = r.phases.slice(3, -1)
  assert.equal(middle.length, 1)
  assert.equal(middle[0].id, 'security')
})

test('内置四阶切出来是空的——这就是「行为不变」的兑现处', () => {
  // 四个阶段时 slice(3, -1) 必须一个都不剩。
  // 写成 slice(2, -1) 会切出 build，内置四阶下等于把实施阶段当中间阶段又跑一遍。
  const middle = BUILTIN_FLOW.phases.slice(3, -1)
  assert.equal(middle.length, 0)
})

test('额外环节没写 instructions 会被提醒，但不拦', () => {
  const r = loadFlow(`process: { name: x }
phases:
  - id: requirement
  - id: plan
  - id: build
  - id: security
    reads: [Plan.md]
  - id: qa
`)
  assert.equal(r.ok, true, describeFlowProblems(r))
  assert.ok(
    r.warnings.some(w => w.message.includes('security') && w.message.includes('instructions')),
    `应该有一条提到 security 缺 instructions 的提醒，实际：${JSON.stringify(r.warnings)}`,
  )
})

test('内置四阶那四个不写 instructions 不该被提醒', () => {
  const r = loadFlow(`process: { name: x }
phases:
  - id: requirement
  - id: plan
  - id: build
  - id: qa
`)
  assert.equal(r.ok, true, describeFlowProblems(r))
  assert.equal(
    r.warnings.filter(w => w.message.includes('instructions')).length,
    0,
    '内置四阶各有专用实现，不该要求写 instructions',
  )
})

test('执行器里有中间阶段那段循环', () => {
  assert.ok(source.includes('phases.slice(3, -1)'), '要按位置切出中间阶段；用 slice(2,-1) 会把 build 也切进去')
  assert.ok(source.includes('const middlePhases'), '切完要存成变量')
  assert.ok(source.includes('for (const phase of middlePhases)'), '要真的循环跑')
})

test('中间阶段没写 instructions 就跳过，不硬跑', () => {
  assert.ok(
    source.includes('没写 instructions，跳过'),
    '没有指令的中间阶段应该跳过并记日志，而不是拿空 prompt 起一个子会话',
  )
})

test('中间阶段失败要停机，不能悄悄往下走质检', () => {
  const at = source.indexOf('for (const phase of middlePhases)')
  assert.ok(at > 0, '找不到中间阶段循环')
  const window = source.slice(at, at + 4000)
  assert.ok(window.includes("outcome: 'blocked'"), '中间阶段失败要 blocked 收场')
})

test('入口允许超过四个环节，但少于四个要拒', () => {
  assert.ok(source.includes('phases.length < 4'), '少于四个环节应该拒跑')
  assert.ok(!source.includes('phases.length !== 4'), '不该再有「必须正好四个」的死判断')
})

test('中间阶段按 artifact_present 判门禁', () => {
  const at = source.indexOf('for (const phase of middlePhases)')
  const window = source.slice(at, at + 4000)
  assert.ok(window.includes("gateOfMiddle.kind === 'artifact_present'"), '要认 artifact_present')
  assert.ok(window.includes('没产出它声明的任何文件'), '产物缺失要报出来')
})