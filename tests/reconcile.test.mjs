/**
 * 熔断之后回头看：活到底干完没有。
 *
 * 这个测试锁的是那条最容易伤人的分支——「产物明明全对，插件却报失败」。
 * 现场：2026-12-03 的 wugan-30s-videos，五条成片 12 条要求逐条 PASS，
 * 因为渲染九分钟被守护器掐了，插件记成「实施失败」，还要人手动补质检。
 *
 * 判据和第四阶完全一样，只认 check 的退出码。这里验四件事：
 *   1) check 全过 → 判完成
 *   2) 有 check 没过 → 判失败（不能因为熔断就从宽）
 *   3) 一条 check 都没写 → 不算通过（空过的 PASS 救不了人）
 *   4) 只有一部分要求有 check → 不算通过（判不了就是判不了）
 */

import { test } from 'node:test'
import { sibling } from './paths.mjs'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const stamp = `?t=${Date.now()}`
const { reconcileAfterFault, describeReconcile } = await import(
  pathToFileURL(sibling('runner/reconcile.mjs')).href + stamp
)
const { renderRequirementChecks } = await import(pathToFileURL(sibling('checks/requirement.mjs')).href + stamp)

const NODE = process.execPath
const OK = `"${NODE}" --version`
const BAD = `"${NODE}" --definitely-not-a-flag`

const settings = { checkAllowedCommands: 'node', checkTimeoutMs: 30000 }

/** 用生产代码拼 front matter，免得测试自己写一份格式、以后跟实现对不上。 */
function requirementWith(entries) {
  return `${renderRequirementChecks(entries)}\n\n# 要求\n\n1. 随便写点什么\n`
}

test('check 全过就判完成——这正是本次修的目标', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'flow-rec-pass-'))
  try {
    const result = await reconcileAfterFault({
      cwd,
      settings,
      requirementText: requirementWith([
        { req: 1, cmd: OK, expectExit: 0 },
        { req: 2, cmd: OK, expectExit: 0 },
      ]),
    })
    assert.equal(result.ok, true, `全过却判不完成：${result.reason}`)
    assert.equal(result.verdict, 'PASS')
    assert.match(result.reason, /2 条 check 全过/u)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('有 check 没过就判失败——熔断不是免责条款', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'flow-rec-fail-'))
  try {
    const result = await reconcileAfterFault({
      cwd,
      settings,
      requirementText: requirementWith([
        { req: 1, cmd: OK, expectExit: 0 },
        { req: 2, cmd: BAD, expectExit: 0 },
      ]),
    })
    assert.equal(result.ok, false, '有一条没过还判完成，等于放水')
    assert.equal(result.verdict, 'FAIL')
    assert.equal(result.gate.failed.length, 1)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('一条 check 都没写，不算通过', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'flow-rec-none-'))
  try {
    const result = await reconcileAfterFault({
      cwd,
      settings,
      requirementText: '# 要求\n\n1. 连 front matter 都没有\n',
    })
    assert.equal(result.ok, false, '没有判据就敢说完成，那是自己给自己放行')
    assert.equal(result.verdict, 'UNVERIFIED')
    assert.match(result.reason, /解析不出任何要求|一条 check 都没写/u)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('只有一部分要求有 check，也不算通过', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'flow-rec-part-'))
  try {
    const result = await reconcileAfterFault({
      cwd,
      settings,
      requirementText: requirementWith([
        { req: 1, cmd: OK, expectExit: 0 },
        { req: 2, cmd: '', expectExit: 0 },
      ]),
    })
    assert.equal(result.ok, false, '有要求判不了，就不能说整件事完成了')
    assert.equal(result.verdict, 'UNVERIFIED')
    assert.match(result.reason, /判不了/u)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('说清楚是「凭什么」过的，不能只说一句通过了', async () => {
  const pass = describeReconcile(
    { ok: true, verdict: 'PASS', reason: '2 条 check 全过（过 2 / 未过 0 / 判不了 0）' },
    { faultCode: 'FAULT_SILENT_HANG' },
  )
  assert.match(pass, /FAULT_SILENT_HANG/u, '要说清是哪一种熔断')
  assert.match(pass, /2 条 check 全过/u, '要说清凭什么是完成，不能空口说通过')
  assert.match(pass, /继续进质检/u)

  const fail = describeReconcile(
    { ok: false, verdict: 'FAIL', reason: 'check 没过（过 1 / 未过 1 / 判不了 0）' },
    { faultCode: 'FAULT_TOOL_STALLED' },
  )
  assert.match(fail, /没达标/u)
  assert.match(fail, /按实施失败处理/u)
})

// ── 零改动：check 过不代表这次干了什么 ──────────────────
//
// 2026-12-06 的 hello-demo2 就是栽在这儿：codex 连不上（workspace routing
// discovery timed out），三次全部失败，一个字节没写；而判据是「hello.txt 存在
// 且内容 trim 后等于 ok」——那文件两小时前就在了。check 一跑就过，复核判定
// 「活是真的干完了」，用户拿到一个什么都没发生的 PASS。

test('check 全过但这轮一个文件都没改——不算完成', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'flow-rec-nochange-'))
  try {
    const result = await reconcileAfterFault({
      cwd,
      settings,
      requirementText: requirementWith([{ req: 1, cmd: OK, expectExit: 0 }]),
      changedFiles: [],
    })
    assert.equal(result.ok, false, '零改动还判完成，等于拿旧状态冒充成果')
    assert.equal(result.verdict, 'NO_CHANGE')
    assert.match(result.reason, /一个文件都没写/u)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('这轮确实改过文件，check 全过才算完成', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'flow-rec-changed-'))
  try {
    const result = await reconcileAfterFault({
      cwd,
      settings,
      requirementText: requirementWith([{ req: 1, cmd: OK, expectExit: 0 }]),
      changedFiles: ['src.txt'],
    })
    assert.equal(result.ok, true, `改了文件、check 也过了，却判不完成：${result.reason}`)
    assert.equal(result.verdict, 'PASS')
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('量不出改动时沿用老行为——宁可放过，不凭猜误杀', async () => {
  // 快照关掉时 changedFiles 传 undefined，代表「不知道」而不是「零改动」。
  const cwd = await mkdtemp(join(tmpdir(), 'flow-rec-unknown-'))
  try {
    const result = await reconcileAfterFault({
      cwd,
      settings,
      requirementText: requirementWith([{ req: 1, cmd: OK, expectExit: 0 }]),
    })
    assert.equal(result.ok, true)
    assert.equal(result.verdict, 'PASS')
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('零改动的结论要说出「判据可能太松」这层意思', () => {
  const text = describeReconcile(
    {
      ok: false,
      verdict: 'NO_CHANGE',
      reason: '1 条 check 全过，但这一轮一个文件都没写（快照 diff 是空的）——判据是拿现有状态过的，证明不了这次做了什么',
    },
    { faultCode: 'FAULT_SILENT_HANG' },
  )
  assert.match(text, /不按「完成」放行/u, '不能只说没达标，要说清没有按完成放行')
  assert.match(text, /状态不是变化/u, '要提示判据可能验的是状态而不是变化')
  assert.doesNotMatch(text, /产物没达标/u, '零改动不是「产物没达标」，别套错模板')
})
