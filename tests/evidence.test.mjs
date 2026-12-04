import { test, before, after } from 'node:test'
import { pathToFileURL } from 'node:url'
import { sibling } from './paths.mjs'
import assert from 'node:assert/strict'
import { mkdir, writeFile, rm, readFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
const {
  runTestCommand,
  detectTestCommand,
  collectFileChanges,
  extractRisks,
  costOf,
  buildEvidence,
  writeEvidence,
  readEvidence,
  evidenceSummary,
  EVIDENCE_FILE,
} = await import(pathToFileURL(sibling('evidence.mjs')).href + `?t=${Date.now()}`)

const here = dirname(fileURLToPath(import.meta.url))
const sandbox = join(here, '_ev_sandbox')

before(async () => {
  await rm(sandbox, { recursive: true, force: true })
  await mkdir(sandbox, { recursive: true })
})
after(async () => {
  await rm(sandbox, { recursive: true, force: true })
})

// ── 测试命令 ───────────────────────────────────────

test('exit 0 才算通过', async () => {
  const ok = await runTestCommand('exit 0', sandbox)
  assert.equal(ok.ok, true)
  assert.equal(ok.exitCode, 0)
  assert.equal(ok.ran, true)
})

test('非零退出码判不通过，且记录真实码', async () => {
  const bad = await runTestCommand('exit 3', sandbox)
  assert.equal(bad.ok, false)
  assert.equal(bad.exitCode, 3)
})

test('命令不存在也是不通过，不崩', async () => {
  const missing = await runTestCommand('definitely-not-a-real-cmd-xyz', sandbox)
  assert.equal(missing.ok, false)
  assert.notEqual(missing.exitCode, 0)
})

test('没配命令时不跑，ok 为 false 但 ran 为 false', async () => {
  const none = await runTestCommand('', sandbox)
  assert.equal(none.ok, false)
  assert.equal(none.ran, false)
  assert.match(none.reason, /没有配置/u)
})

test('超时被杀也算不通过', async () => {
  const slow = await runTestCommand('sleep 5', sandbox, 300)
  assert.equal(slow.ok, false)
})

test('捕获 stdout 尾巴，供证据包引用', async () => {
  const out = await runTestCommand('echo hello-evidence', sandbox)
  assert.equal(out.ok, true)
  assert.match(out.stdoutTail, /hello-evidence/u)
})

// ── 行数变化 ───────────────────────────────────────

test('有快照时按 numstat 给出每个文件的行数', async () => {
  const calls = []
  const fakeGit = async args => {
    calls.push(args)
    if (args.includes('--name-status')) {
      return { ok: true, stdout: 'M\tsrc/a.js\nD\told.js\nA\tnew.js\n' }
    }
    return {
      ok: true,
      stdout: '12\t3\tsrc/a.js\n0\t5\told.js\n7\t0\tnew.js\n',
    }
  }
  const rows = await collectFileChanges(fakeGit, [
    { before: 'c1', after: 'c2' },
  ], [])
  assert.equal(rows.length, 3)
  assert.deepEqual(rows[0], {
    path: 'src/a.js', change: 'modified', added_lines: 12, deleted_lines: 3, measured: true,
  })
  assert.equal(rows[1].change, 'deleted')
  assert.equal(rows[2].change, 'added')
  // 用的是第一轮的 before 和最后一轮的 after
  assert.ok(calls[0].includes('c1'))
  assert.ok(calls[0].includes('c2'))
})

test('变更类型以 name-status 为准，不靠行数猜', async () => {
  // 纯追加的旧文件：numstat 是 +6/-0，看起来像新增，但 name-status 说它是 M
  const fakeGit = async args => {
    if (args.includes('--name-status')) return { ok: true, stdout: 'M\tREADME.md\n' }
    return { ok: true, stdout: '6\t0\tREADME.md\n' }
  }
  const rows = await collectFileChanges(fakeGit, [{ before: 'a', after: 'b' }], [])
  assert.equal(rows[0].change, 'modified', '纯追加不等于新增文件')
  assert.equal(rows[0].added_lines, 6)
})

test('name-status 拿不到时按行数降级推断', async () => {
  const fakeGit = async args => {
    if (args.includes('--name-status')) return { ok: false, stdout: '' }
    return { ok: true, stdout: '6\t0\tonly-add.js\n' }
  }
  const rows = await collectFileChanges(fakeGit, [{ before: 'a', after: 'b' }], [])
  assert.equal(rows[0].change, 'added')
})

test('多轮返工取第一轮前 / 最后一轮后，累加结果', async () => {
  let seen = null
  const fakeGit = async args => {
    seen = args
    return { ok: true, stdout: '1\t1\tx.js\n' }
  }
  await collectFileChanges(fakeGit, [
    { before: 'r1-before', after: 'r1-after' },
    { before: 'r2-before', after: 'r2-after' },
  ], [])
  assert.ok(seen.includes('r1-before'))
  assert.ok(seen.includes('r2-after'))
})

test('二进制文件行数记 null，不冒充 0', async () => {
  const fakeGit = async () => ({ ok: true, stdout: '-\t-\tlogo.png\n' })
  const rows = await collectFileChanges(fakeGit, [{ before: 'a', after: 'b' }], [])
  assert.equal(rows[0].added_lines, null)
  assert.equal(rows[0].measured, false)
})

test('没有快照时给文件清单，行数写 null 而不是 0', async () => {
  const rows = await collectFileChanges(async () => ({ ok: false }), [], ['a.js', 'b.js'])
  assert.equal(rows.length, 2)
  assert.equal(rows[0].added_lines, null)
  assert.equal(rows[0].measured, false)
})

test('git 不可用又没文件，返回空数组', async () => {
  const rows = await collectFileChanges(async () => ({ ok: false }), [], [])
  assert.deepEqual(rows, [])
})

// ── 风险提取 ───────────────────────────────────────

test('从 QA_Report 的「可接受的风险」节抠条目', () => {
  const qa = [
    '# 质检结论：PASS',
    '',
    'PASS',
    '',
    '## 核过的要求',
    '- 要求一已实现',
    '',
    '## 可接受的风险',
    '- 没写并发测试，单机场景够用',
    '- 大文件上传未做分片，暂限 10MB',
    '',
    '## 其它',
    '- 这条不该被算进去',
  ].join('\n')
  const risks = extractRisks(qa)
  assert.equal(risks.length, 2)
  assert.match(risks[0], /并发测试/u)
  assert.ok(!risks.some(item => item.includes('不该被算')))
})

test('英文标题的风险节也认', () => {
  assert.equal(extractRisks('## Risks\n- a\n- b\n').length, 2)
})

test('没有风险节就返回空', () => {
  assert.deepEqual(extractRisks('# 结论\nPASS\n'), [])
  assert.deepEqual(extractRisks(''), [])
  assert.deepEqual(extractRisks(undefined), [])
})

// ── 成本 ───────────────────────────────────────────

test('token 换算成美元和人民币', () => {
  const cost = costOf({
    inputTokens: 1_000_000,
    outputTokens: 500_000,
    pricing: { input: 0.14, output: 0.28 },
    cnyRate: 7.2,
  })
  // 0.14 + 0.14 = 0.28 USD
  assert.equal(cost.estimated_usd, 0.28)
  assert.equal(cost.estimated_cny, 2.016)
  assert.equal(cost.cny_rate, 7.2)
})

test('汇率非法就退回默认，不产生 NaN', () => {
  const cost = costOf({
    inputTokens: 1_000_000, outputTokens: 0,
    pricing: { input: 1, output: 0 }, cnyRate: 'abc',
  })
  assert.ok(Number.isFinite(cost.estimated_cny))
  assert.equal(cost.cny_rate, 7.2)
})

// ── 整份证据包 ─────────────────────────────────────

const sample = over => ({
  project: 'demo',
  artifacts: join(sandbox, '.project-flow', 'demo'),
  startedAt: '2026-11-30T00:00:00.000Z',
  intent: '做一个东西',
  requirements: ['a', 'b'],
  test: { command: 'pnpm test', ran: true, ok: true, exitCode: 0, durationMs: 1200, reason: 'exit code 0' },
  cost: costOf({ inputTokens: 200_000, outputTokens: 100_000, pricing: { input: 0.14, output: 0.28 }, cnyRate: 7.2 }),
  counters: { stageRetries: 2, stageCalls: 3, byStage: { plan: 0, build: 2, check: 0 }, reworks: 1, rollbacks: 0 },
  files: [{ path: 'a.js', change: 'modified', added_lines: 10, deleted_lines: 2, measured: true }],
  qa: { verdict: 'PASS', reasons: ['核过'], acceptableRisks: ['没写并发测试'] },
  assumptions: ['字体用系统默认'],
  ...over,
})

test('五个必填字段齐全', async () => {
  const ev = await buildEvidence(sample())
  for (const key of ['requirement_met', 'cost_incurred', 'retry_count', 'files_modified', 'remaining_risks']) {
    assert.ok(key in ev, `缺字段 ${key}`)
  }
})

test('requirement_met 直接来自 exit code', async () => {
  assert.equal((await buildEvidence(sample())).requirement_met, true)
  const failed = await buildEvidence(sample({
    test: { command: 'pnpm test', ran: true, ok: false, exitCode: 1, durationMs: 900, reason: 'exit code 1' },
  }))
  assert.equal(failed.requirement_met, false)
  assert.equal(failed.requirement_source.exit_code, 1)
})

test('成本标了估算口径，不冒充账单', async () => {
  const ev = await buildEvidence(sample())
  assert.equal(ev.cost_incurred.method, 'estimated_from_characters')
  assert.equal(ev.cost_incurred.total_tokens, 300_000)
  assert.match(ev.cost_incurred.precision_note, /估算/u)
})

test('retry_count 拆开三来源', async () => {
  const ev = await buildEvidence(sample())
  assert.equal(ev.retry_count.stage_retries, 2)
  assert.equal(ev.retry_count.reworks, 1)
  assert.equal(ev.retry_count.rollbacks, 0)
  assert.equal(ev.retry_count.total, 3)
  assert.equal(ev.retry_count.by_stage.build, 2)
  assert.equal(ev.retry_count.stage_calls, 3)
})

test('一次跑通时 retry_count.total 必须是 0，不能把首次调用算成重试', async () => {
  const ev = await buildEvidence(sample({
    counters: { stageRetries: 0, stageCalls: 3, byStage: { plan: 0, build: 0, check: 0 }, reworks: 0, rollbacks: 0 },
  }))
  assert.equal(ev.retry_count.total, 0)
  assert.equal(ev.retry_count.stage_calls, 3)
})

test('max_rework_reached 只在真用满时才是 true', async () => {
  assert.equal((await buildEvidence(sample({
    counters: { stageRetries: 0, stageCalls: 3, byStage: { plan: 0, build: 0, check: 0 }, reworks: 0, rollbacks: 0, maxReworkReached: false },
  }))).retry_count.max_rework_reached, false)
  assert.equal((await buildEvidence(sample({
    counters: { stageRetries: 0, stageCalls: 6, byStage: { plan: 0, build: 0, check: 0 }, reworks: 2, rollbacks: 0, maxReworkReached: true },
  }))).retry_count.max_rework_reached, true)
})

test('风险合并 QA 报告与假设妥协并去重', async () => {
  const ev = await buildEvidence(sample({
    qa: { verdict: 'PASS', reasons: [], acceptableRisks: ['同一个', '只有一条'] },
    assumptions: ['同一个', '另一条'],
  }))
  assert.equal(ev.remaining_risks.length, 3)
  assert.equal(ev.risk_sources.from_qa_report, 2)
  assert.equal(ev.risk_sources.from_assumptions, 2)
})

test('文件汇总行数正确，二进制让 measured 为 false', async () => {
  const ev = await buildEvidence(sample({
    files: [
      { path: 'a.js', change: 'modified', added_lines: 10, deleted_lines: 2, measured: true },
      { path: 'b.png', change: 'added', added_lines: null, deleted_lines: null, measured: false },
    ],
  }))
  assert.equal(ev.files_summary.count, 2)
  assert.equal(ev.files_summary.added_lines, 10)
  assert.equal(ev.files_summary.measured, false)
})

// ── 猜测试命令 ─────────────────────────────────────
//
// testCommand 默认 auto，这几条锁的是「猜错了也要说清依据」，
// 而不是「猜得准」——环境千差万别，唯一不能容忍的是静默装作没测试。

test('猜测试命令：没有测试就直接说没有，不编一条', async () => {
  const dir = join(sandbox, 'probe-empty')
  await mkdir(dir, { recursive: true })
  const r = await detectTestCommand(dir)
  assert.equal(r.command, '')
  assert.match(r.why, /没找到/u)
})

test('猜测试命令：有 test_*.py 就走 unittest discover，且不带引号', async () => {
  const dir = join(sandbox, 'probe-py')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'test_demo.py'), 'def test_x():\n    assert True\n')
  const r = await detectTestCommand(dir)
  assert.match(r.command, /-m unittest discover/u)
  assert.match(r.command, /-p test_\*\.py/u)
  // 带引号会被 cmd /c 吃掉一层，实测跑出 0 个测试
  assert.doesNotMatch(r.command, /"/u)
  assert.match(r.why, /test_demo\.py/u)
})

test('猜测试命令：package.json 里的占位脚本不算测试', async () => {
  const dir = join(sandbox, 'probe-node')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'package.json'), JSON.stringify({
    scripts: { test: 'echo "Error: no test specified" && exit 1' },
  }))
  const none = await detectTestCommand(dir)
  assert.notEqual(none.command, 'npm test')
  await writeFile(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'vitest run' } }))
  const yes = await detectTestCommand(dir)
  assert.equal(yes.command, 'npm test')
  assert.match(yes.why, /scripts\.test/u)
})

test('猜测试命令：有 pytest 配置就走 pytest，不退回 unittest', async () => {
  const dir = join(sandbox, 'probe-pytest')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'conftest.py'), '')
  await writeFile(join(dir, 'test_a.py'), 'def test_a():\n    pass\n')
  const r = await detectTestCommand(dir)
  assert.match(r.command, /-m pytest/u)
  assert.match(r.why, /pytest/u)
})

test('猜测试命令：没给目录就明说猜不了', async () => {
  const r = await detectTestCommand('')
  assert.equal(r.command, '')
  assert.match(r.why, /猜不了/u)
})

test('猜测试命令：根目录没有、子目录有，就往下扫一层并指明该在哪跑', async () => {
  const dir = join(sandbox, 'probe-nested')
  const sub = join(dir, 'output')
  await mkdir(sub, { recursive: true })
  await writeFile(join(sub, 'test_nested.py'), 'def test_n():\n    pass\n')
  const r = await detectTestCommand(dir)
  assert.match(r.command, /-m unittest discover/u)
  // 产物落在子目录里是常态：本机实测踩过，根目录干干净净，探测直接说没找到
  assert.equal(r.cwd, sub)
  assert.match(r.why, /output\//u)
})

test('猜测试命令：不往 node_modules 这类目录里钻', async () => {
  const dir = join(sandbox, 'probe-skip')
  const sub = join(dir, 'node_modules')
  await mkdir(sub, { recursive: true })
  await writeFile(join(sub, 'test_fake.py'), 'def test_f():\n    pass\n')
  const r = await detectTestCommand(dir)
  assert.equal(r.command, '')
})

test('猜出来的命令找不到可执行文件时，理由里要点明是环境问题', async () => {
  const dir = join(sandbox, 'probe-noexec')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'test_b.py'), 'def test_b():\n    pass\n')
  const r = await detectTestCommand(dir)
  // 这台机器上 PATH 的 python 是应用商店占位程序，探测要么挑到 DSH 自带的，
  // 要么如实写「找不到可用的 python」——两种都行，不能一个字不说。
  assert.match(r.why, /test_b\.py/u)
  assert.ok(r.command !== '' || r.why.includes('python'))
})

// ── 落盘 ───────────────────────────────────────────

test('写到约定文件名，读回来一致', async () => {
  const dir = join(sandbox, '.project-flow', 'demo')
  await mkdir(dir, { recursive: true })
  const ev = await buildEvidence(sample())
  const path = await writeEvidence(dir, ev)
  assert.match(path, new RegExp(`${EVIDENCE_FILE}$`))
  const back = await readEvidence(dir)
  assert.deepEqual(back, ev)
  // 必须是合法 JSON，机器能读
  const raw = await readFile(path, 'utf8')
  assert.doesNotThrow(() => JSON.parse(raw))
})

test('摘要一行一件事，便于塞进返回值', async () => {
  const ev = await buildEvidence(sample())
  const line = evidenceSummary(ev, '/tmp/x.json')
  assert.match(line, /测试 通过/u)
  assert.match(line, /约 300000 token/u)
  assert.match(line, /重试 3 次/u)
  assert.match(line, /残留风险 2 条/u)
})