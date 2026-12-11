/**
 * 回归测试：静默挂死的误判。
 *
 * 现场：2026-12-03 两次 project_run 都被 FAULT_SILENT_HANG 掐掉，而子会话日志显示
 * 它一直在干活（实施 114 步 / 260k token；渲染图 v7→v27 连续在写）。
 * 根因是心率只在「每阶结束」打一次，单阶跑过静默窗口就被判死。
 *
 * 这个测试锁两件事：
 *   1) 没有干活信号时，超窗口仍然要判死（熔断本身不能被修没了）
 *   2) 持续有干活信号时，绝不能判死（本次修复的核心）
 */

import { test } from 'node:test'
import { sibling } from './paths.mjs'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { LivenessProbe, Watchdog, FAULT } = await import(
  pathToFileURL(sibling('watchdog.mjs')).href + `?t=${Date.now()}`
)

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

test('没有任何活动信号时，超窗口照样判静默挂死', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'flow-silent-'))
  let fired
  const probe = new LivenessProbe({
    cwd,
    windowMs: 400,
    onSilent: seconds => {
      fired = seconds
    },
  })
  try {
    // 窗口 400ms，等下 1200ms，中间既无写文件也无 touch
    await sleep(1200)
    assert.notEqual(fired, undefined, '一直没动静必须判死，不然熔断就废了')
  } finally {
    probe.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('持续 touch 时绝不判死——这正是本次修的洞', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'flow-alive-'))
  let fired
  const probe = new LivenessProbe({
    cwd,
    windowMs: 400,
    onSilent: seconds => {
      fired = seconds
    },
  })
  try {
    // 总时长 1600ms，是窗口的 4 倍；每 100ms 顶一次心跳，模拟子会话一直吐 token
    for (let i = 0; i < 16; i += 1) {
      probe.touch()
      await sleep(100)
    }
    assert.equal(fired, undefined, `一直在干活却被判死（${fired}s 静默），修复没生效`)
  } finally {
    probe.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('touch 停止后仍然会判死——不会因为 touch 过就永久免疫', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'flow-stall-'))
  let fired
  const probe = new LivenessProbe({
    cwd,
    windowMs: 400,
    onSilent: seconds => {
      fired = seconds
    },
  })
  try {
    probe.touch()
    await sleep(1200)
    assert.notEqual(fired, undefined, 'touch 之后真的停住了，必须能判死')
  } finally {
    probe.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('Watchdog.touch() 在熔断之后不再洗白状态', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'flow-trip-'))
  const dog = new Watchdog({
    cwd,
    logPath: join(cwd, 'run.log'),
    settings: { silentMsBuild: 300, budgetUsd: 10 },
  })
  try {
    dog.beginStage(3, 'deepseek-v4.1-flash')
    // beginStage 会把窗口重置回内置默认（900s），测试里得在它之后再压低。
    dog.setWindows({ build: 300 })
    await sleep(1000)
    assert.equal(dog.fault?.code, FAULT.SILENT, '该判死的要判死')
    // 熔断后再 touch：不能把 fault 抹掉
    dog.touch()
    assert.equal(dog.fault?.code, FAULT.SILENT, '熔断已成立，touch 不该洗白')
  } finally {
    dog.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('Watchdog.touch() 让长阶不被误杀', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'flow-long-'))
  const dog = new Watchdog({
    cwd,
    logPath: join(cwd, 'run.log'),
    settings: { silentMsBuild: 300, budgetUsd: 10 },
  })
  try {
    dog.beginStage(3, 'deepseek-v4.1-flash')
    dog.setWindows({ build: 300 })
    // 跑满期窗口的 4 倍时长，但期间一直 touch
    for (let i = 0; i < 24; i += 1) {
      dog.touch()
      await sleep(50)
    }
    assert.equal(dog.fault, undefined, '一直在出活却熔断了，修复没生效')
  } finally {
    dog.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})
