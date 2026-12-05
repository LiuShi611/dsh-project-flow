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
const { reconcileAfterFault, describeReconcile } = await import(pathToFileURL(sibling('runner/reconcile.mjs')).href + stamp)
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