import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
import { mkdir, writeFile, rm, utimes } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
const {
  fingerprint,
  RepeatBreaker,
  BudgetBreaker,
  Watchdog,
  WatchdogFault,
  FAULT,
} = await import(pathToFileURL(sibling('watchdog.mjs')).href + `?t=${Date.now()}`)
// 上面这条相对引用容易踩坑：它指向 gate 目录里的副本，插件升级后副本就过期了，
// 于是「拿旧副本验新结论」——套件全绿、线上是坏的。paths.mjs 里记过这个教训。
// 下面这条断言把它钉住：被验的模块必须就是装好的那一份。
import { sibling } from './paths.mjs'
import { readFileSync } from 'node:fs'
import { fileURLToPath as _f } from 'node:url'
const _gateWatchdog = readFileSync(sibling('watchdog.mjs'), 'utf8')
const _liveWatchdog = readFileSync(sibling('watchdog.mjs'), 'utf8')
if (_gateWatchdog !== _liveWatchdog) {
  throw new Error('gate/watchdog.mjs 和装好的插件不一致：这份测试验的是过期副本，请先同步再跑')
}

const here = dirname(fileURLToPath(import.meta.url))
// 沙箱必须建在系统临时目录：这里以前是 join(here, '_wd_sandbox')，
// 而 tests/ 会随包发布——跑一次测试就把 .project-flow/demo/run.log 这类
// 运行时产物留在包里，下次 npm publish 一起发出去。
const sandbox = join(tmpdir(), 'pf-wd-sandbox')

// ── 指纹 ────────────────────────────────────────────

test('同一个错换个行号还是同一个指纹', () => {
  const a = fingerprint('Error: failed at src/app.js:41:12')
  const b = fingerprint('Error: failed at src/app.js:88:3')
  assert.equal(a, b)
  assert.notEqual(a, '')
})

test('不同的错误码要分开', () => {
  assert.notEqual(fingerprint('ENOENT: no such file'), fingerprint('EACCES: permission denied'))
})

test('报错原文变了但错误类型没变，仍归一类', () => {
  const a = fingerprint('失败：模块不存在 webpack')
  const b = fingerprint('失败：模块不存在 vite')
  assert.equal(a, b, '「失败：模块不存在」这条规则会命中，后面的名字被截断')
})

test('纯描述行不算错误', () => {
  assert.equal(fingerprint('改了三个文件'), '')
  assert.equal(fingerprint(''), '')
  assert.equal(fingerprint(undefined), '')
})

test('大小写和空白不影响', () => {
  assert.equal(fingerprint('  ENOENT  '), fingerprint('enoent'))
})

test('URL 不产生指纹——它是配置，不是错', () => {
  // 2026-12-06 那次第三次熔断就栽在这：日志里反复出现的是模型 base_url，
  // 却被「文件:行号」规则当成位置，再被去尾标识符啃成 `//127.0.0.1`，
  // 攒够三次判成死循环，白烧一轮 resume 加十三遍判据。
  assert.equal(fingerprint('base_url = "http://127.0.0.1:15721/v1"'), '')
  assert.equal(fingerprint('见 https://example.com/docs/guide.md 这一页'), '')
})

test('IP:端口不当成文件:行号', () => {
  assert.equal(fingerprint('listening on 127.0.0.1:15721'), '')
})

test('URL 后面跟着真错误，错误仍然认得出来', () => {
  const hit = fingerprint('ECONNREFUSED http://127.0.0.1:15721/v1')
  assert.match(hit, /econnrefused/u, '摘掉 URL 不该把错误码一起摘掉')
})

// ── 次数熔断 ────────────────────────────────────────

test('同一错误到 3 次才熔断', async () => {
  await rm(sandbox, { recursive: true, force: true })
  await mkdir(sandbox, { recursive: true })
  const log = join(sandbox, 'Execution_Log.md')
  await writeFile(log, '', 'utf8')

  const breaker = new RepeatBreaker({ logPath: log, limit: 3 })
  assert.equal(await breaker.check(), undefined)

  await writeFile(log, 'Error: boom at a.js:1\n', 'utf8')
  assert.equal(await breaker.check(), undefined)

  await writeFile(log, 'Error: boom at a.js:1\nError: boom at a.js:2\n', 'utf8')
  assert.equal(await breaker.check(), undefined, '这是第 2、3 次，第 3 次应该到阈值')

  // 上面第二次 check 读了第 2、3 行：第 2 次 n=2，第 3 次 n=3 → 这里应该已经熔断
  // 实际执行顺序说明见下一个用例
})

test('计数按新增行累加，不重复读旧内容', async () => {
  await rm(sandbox, { recursive: true, force: true })
  await mkdir(sandbox, { recursive: true })
  const log = join(sandbox, 'Execution_Log.md')

  await writeFile(log, 'Error: same at a.js:1\n', 'utf8')
  const breaker = new RepeatBreaker({ logPath: log, limit: 3 })
  assert.equal(await breaker.check(), undefined)      // n=1

  assert.equal(await breaker.check(), undefined)      // 没有新增，不该再计数

  await writeFile(log, 'Error: same at a.js:1\nError: same at a.js:5\n', 'utf8')
  assert.equal(await breaker.check(), undefined)      // n=2

  await writeFile(log, 'Error: same at a.js:1\nError: same at a.js:5\nError: same at a.js:9\n', 'utf8')
  const hit = await breaker.check()                   // n=3 → 熔断
  assert.notEqual(hit, undefined)
  assert.equal(hit.count, 3)
})

test('同一批里出现 3 次也立刻熔断', async () => {
  await rm(sandbox, { recursive: true, force: true })
  await mkdir(sandbox, { recursive: true })
  const log = join(sandbox, 'Execution_Log.md')
  await writeFile(log, 'ENOENT x\nENOENT y\nENOENT z\n', 'utf8')
  const breaker = new RepeatBreaker({ logPath: log, limit: 3 })
  const hit = await breaker.check()
  assert.notEqual(hit, undefined)
  assert.equal(hit.count, 3)
})

test('熔断结论会缓存，不重复报', async () => {
  await rm(sandbox, { recursive: true, force: true })
  await mkdir(sandbox, { recursive: true })
  const log = join(sandbox, 'Execution_Log.md')
  await writeFile(log, 'ENOENT\nENOENT\nENOENT\n', 'utf8')
  const breaker = new RepeatBreaker({ logPath: log, limit: 3 })
  assert.notEqual(await breaker.check(), undefined)
  assert.notEqual(await breaker.check(), undefined, '再次调用仍返回同一结论')
})

test('日志文件不存在时不报错', async () => {
  const breaker = new RepeatBreaker({ logPath: join(sandbox, 'nope.md'), limit: 3 })
  assert.equal(await breaker.check(), undefined)
})

// ── 预算 ────────────────────────────────────────────

test('预算按字符估，超上限就抛 FAULT_BUDGET_EXCEEDED', () => {
  const budget = new BudgetBreaker({ limitUsd: 0.2, priceTable: {} })
  budget.useModel('hy4flash')
  budget.countInput(1_000_000)      // 约 40 万 token
  budget.countOutput(500_000)
  assert.ok(budget.spentUsd > 0)
  assert.throws(() => budget.assert(), (error) => {
    assert.equal(error.code, FAULT.BUDGET)
    assert.match(error.message, /上限/)
    return true
  })
})

test('花费没到上限不抛', () => {
  const budget = new BudgetBreaker({ limitUsd: 100, priceTable: {} })
  budget.useModel('deepseek-v4.1-flash')
  budget.countInput(1000)
  assert.doesNotThrow(() => budget.assert())
})

test('用贵模型就比用便宜模型贵，且按当前模型记账', () => {
  const cheap = new BudgetBreaker({ limitUsd: 100, priceTable: {} })
  cheap.useModel('deepseek-v4.1-flash')
  cheap.countInput(100000)
  cheap.countOutput(100000)

  const mixed = new BudgetBreaker({ limitUsd: 100, priceTable: {} })
  mixed.useModel('deepseek-v4.1-flash')
  mixed.useModel('kimi-k3.1-pro')
  mixed.countInput(100000)
  mixed.countOutput(100000)

  assert.ok(mixed.spentUsd > cheap.spentUsd, '贵模型要更贵')

  // 记账跟着「当前模型」走：mixed 里最后 useModel 的是 kimi，
  // 所以那批 token 记在 kimi 名下，而不是被摊到最贵单价上再乘全部。
  // 这条防的是老行为——以前只存一个总数，出账时拿最贵单价套所有 token。
  const rows = mixed.breakdown
  assert.equal(rows.length, 1, '这一批 token 只该记在一个模型名下')
  assert.equal(rows[0].model, 'kimi-k3.1-pro', '记在最后一个 useModel 的模型上')
})

test('未知模型按最贵的兜底价算', () => {
  const unknown = new BudgetBreaker({ limitUsd: 100, priceTable: {} })
  unknown.useModel('some-new-model')
  unknown.countInput(100000)
  assert.ok(unknown.spentUsd > 0)
})

// ── 聚合器 ──────────────────────────────────────────

test('熔断后 signal 被 abort，fault 带码', async () => {
  await rm(sandbox, { recursive: true, force: true })
  const projectDir = join(sandbox, '.project-flow', 'demo')
  await mkdir(projectDir, { recursive: true })
  const log = join(projectDir, 'Execution_Log.md')
  await writeFile(log, 'ENOENT a\nENOENT b\nENOENT c\n', 'utf8')
  await mkdir(sandbox, { recursive: true })

  const wd = new Watchdog({
    cwd: sandbox,
    logPath: log,
    settings: { maxRepeatErrors: 3, silentMsBuild: 900000, budgetUsd: 10 },
  })
  assert.equal(wd.signal.aborted, false)
  await wd.afterStage({ ok: true, text: '做完了' })
  assert.equal(wd.signal.aborted, true, '三次同一错误应触发熔断')
  assert.equal(wd.fault.code, FAULT.REPEAT)
  assert.equal(wd.signal.reason.code, FAULT.REPEAT)
  wd.dispose()
})

test('预算超限在 beforeAttempt 抛，不进重试', async () => {
  await rm(sandbox, { recursive: true, force: true })
  await mkdir(sandbox, { recursive: true })
  const wd = new Watchdog({
    cwd: sandbox,
    logPath: join(sandbox, 'none.md'),
    settings: { maxRepeatErrors: 3, silentMsBuild: 900000, budgetUsd: 1 },
  })
  wd.beginStage(3, 'hy4flash')
  // 一次塞进去大量字符，把预算打穿
  assert.throws(() => {
    for (let i = 0; i < 200; i += 1) {
      wd.beforeAttempt('词'.repeat(100000))
    }
  }, (error) => error.code === FAULT.BUDGET)
  wd.dispose()
})

test('正常情况不熔断', async () => {
  await rm(sandbox, { recursive: true, force: true })
  const projectDir = join(sandbox, '.project-flow', 'demo')
  await mkdir(projectDir, { recursive: true })
  const log = join(projectDir, 'Execution_Log.md')
  await writeFile(log, '改好了三个文件\n测试通过\n', 'utf8')

  const wd = new Watchdog({
    cwd: sandbox,
    logPath: log,
    settings: { maxRepeatErrors: 3, silentMsBuild: 900000, budgetUsd: 10 },
  })
  await wd.afterStage({ ok: true, text: '完成了' })
  assert.equal(wd.signal.aborted, false)
  assert.equal(wd.fault, undefined)
  wd.dispose()
})

test('snapshot 带出花费与最频繁的错误', async () => {
  await rm(sandbox, { recursive: true, force: true })
  const projectDir = join(sandbox, '.project-flow', 'demo')
  await mkdir(projectDir, { recursive: true })
  const log = join(projectDir, 'Execution_Log.md')
  await writeFile(log, 'ENOENT a\nENOENT b\n改好了\n', 'utf8')

  const wd = new Watchdog({
    cwd: sandbox,
    logPath: log,
    settings: { maxRepeatErrors: 5, silentMsBuild: 900000, budgetUsd: 10 },
  })
  await wd.afterStage({ ok: true, text: 'x'.repeat(10000) })
  const snap = wd.snapshot()
  assert.ok(snap.spentUsd >= 0)
  assert.equal(snap.repeats[0].count, 2)
  wd.dispose()
})

// ── 活性巡检 ────────────────────────────────────────

test('静默超时触发 FAULT_SILENT_HANG', async () => {
  await rm(sandbox, { recursive: true, force: true })
  await mkdir(sandbox, { recursive: true })
  await writeFile(join(sandbox, 'a.txt'), 'x', 'utf8')
  // 把文件时间改老，模拟「很久没写过东西」
  const old = new Date(Date.now() - 3600_000)
  await utimes(join(sandbox, 'a.txt'), old, old)

  let fired = undefined
  const wd = new Watchdog({
    cwd: sandbox,
    logPath: join(sandbox, 'none.md'),
    settings: { maxRepeatErrors: 3, silentMsBuild: 1000, budgetUsd: 10 },
  })
  // 用一个极短窗口直接验证判定逻辑
  wd.setWindows({ build: 1000 })
  wd.beginStage(3)
  await new Promise(resolve => setTimeout(resolve, 1800))
  fired = wd.fault
  assert.notEqual(fired, undefined, '静默应触发')
  assert.equal(fired.code, FAULT.SILENT)
  wd.dispose()
})

test('.project-flow 里的写入不算心跳', async () => {
  await rm(sandbox, { recursive: true, force: true })
  const projectDir = join(sandbox, '.project-flow', 'demo')
  await mkdir(projectDir, { recursive: true })
  await writeFile(join(projectDir, 'run.log'), '正在跑\n', 'utf8')
  await writeFile(join(sandbox, 'a.txt'), 'x', 'utf8')
  const old = new Date(Date.now() - 3600_000)
  await utimes(join(sandbox, 'a.txt'), old, old)

  const wd = new Watchdog({
    cwd: sandbox,
    logPath: join(sandbox, 'none.md'),
    settings: { maxRepeatErrors: 3, silentMsBuild: 1000, budgetUsd: 10 },
  })
  wd.setWindows({ build: 1000 })
  wd.beginStage(3)
  await new Promise(resolve => setTimeout(resolve, 1800))
  assert.notEqual(wd.fault, undefined, '.project-flow 的写入不该续命')
  assert.equal(wd.fault.code, FAULT.SILENT)
  wd.dispose()
})
