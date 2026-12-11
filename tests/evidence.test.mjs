import { test, before, after } from 'node:test'
import { pathToFileURL } from 'node:url'
import { sibling } from './paths.mjs'
import assert from 'node:assert/strict'
import { mkdir, writeFile, rm, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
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

// 临时产物放系统临时目录，不放 tests/ 里。tests/ 随包发布，跑一次测试就在
// 包里留一个 _ev_sandbox——after 会删，但测试中途崩了就会留下，用户解压后
// 看到一堆不属于他的目录。这和 _trial 那次是同一个毛病。
const sandbox = join(tmpdir(), 'pf-ev-sandbox')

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
  const rows = await collectFileChanges(fakeGit, [{ before: 'c1', after: 'c2' }], [])
  assert.equal(rows.length, 3)
  assert.deepEqual(rows[0], {
    path: 'src/a.js',
    change: 'modified',
    added_lines: 12,
    deleted_lines: 3,
    measured: true,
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
  await collectFileChanges(
    fakeGit,
    [
      { before: 'r1-before', after: 'r1-after' },
      { before: 'r2-before', after: 'r2-after' },
    ],
    [],
  )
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
    inputTokens: 1_000_000,
    outputTokens: 0,
    pricing: { input: 1, output: 0 },
    cnyRate: 'abc',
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
  const failed = await buildEvidence(
    sample({
      test: { command: 'pnpm test', ran: true, ok: false, exitCode: 1, durationMs: 900, reason: 'exit code 1' },
    }),
  )
  assert.equal(failed.requirement_met, false)
  assert.equal(failed.requirement_source.exit_code, 1)
})

test('成本标了估算口径，不冒充账单', async () => {
  const ev = await buildEvidence(sample())
  assert.equal(ev.cost_incurred.method, 'estimated_from_characters')
  assert.equal(ev.cost_incurred.total_tokens, 300_000)
  assert.match(ev.cost_incurred.precision_note, /估算/u)
})

// ── 执行环境与真实用量（2026-12-06 真跑 codex 之后加的）─────────

test('DSH 侧拿不到用量时写 null，不写 0', async () => {
  const ev = await buildEvidence(sample({ execution: { host: 'dsh', mode: 'safe' } }))
  assert.equal(ev.execution.host, 'dsh')
  // null 和 0 是两个意思：0 会被读成「跑了但一个 token 没花」。
  assert.equal(ev.execution.usage, null)
  assert.equal(ev.execution.host_version, '')
  assert.equal(ev.execution.mode, 'safe')
})

test('宿主报了真实用量：原样记下来，标出来源', async () => {
  const ev = await buildEvidence(
    sample({
      execution: {
        host: 'codex',
        host_version: 'codex-cli 0.173.0-alpha.4.1',
        model: '',
        sandbox: 'workspace-write',
        mode: 'safe',
        usage: { input: 111456, output: 1900, cached: 68736, turns: 3 },
      },
    }),
  )
  assert.equal(ev.execution.host, 'codex')
  assert.equal(ev.execution.host_version, 'codex-cli 0.173.0-alpha.4.1')
  assert.equal(ev.execution.sandbox, 'workspace-write')
  assert.deepEqual(ev.execution.usage, {
    input_tokens: 111456,
    output_tokens: 1900,
    cached_tokens: 68736,
    turns: 3,
    source: 'codex.turn.completed',
  })
})

test('有真账时 note 换成对照口径，算出估算只占实报多少', async () => {
  // 用真跑那次的数：插件按字符估 2213，codex 实报 113356，约合 2%。
  const ev = await buildEvidence(
    sample({
      cost: costOf({ inputTokens: 2000, outputTokens: 213, pricing: { input: 0.14, output: 0.28 }, cnyRate: 7.2 }),
      execution: {
        host: 'codex',
        host_version: 'codex-cli 0.173.0',
        mode: 'safe',
        usage: { input: 111456, output: 1900, cached: 68736, turns: 3 },
      },
    }),
  )
  const note = ev.cost_incurred.precision_note
  assert.match(note, /宿主报了真实用量/u)
  assert.match(note, /113356 token/u)
  assert.match(note, /2%/u)
  // 以前这里一律写「子会话不返回 token 用量」——在 Codex 上是假的，
  // 而且跟紧邻的 execution.usage 直接打架。
  assert.doesNotMatch(note, /子会话只返回文本/u)
})

test('用量字段名两种写法都认（input / input_tokens）', async () => {
  const snake = await buildEvidence(
    sample({
      execution: { host: 'codex', usage: { input_tokens: 100, output_tokens: 20, cached_input_tokens: 5, turns: 1 } },
    }),
  )
  const short = await buildEvidence(
    sample({
      execution: { host: 'codex', usage: { input: 100, output: 20, cached: 5, turns: 1 } },
    }),
  )
  assert.deepEqual(snake.execution.usage, short.execution.usage)
  assert.equal(snake.execution.usage.input_tokens, 100)
})

test('用量全是 0 时当成没数据，不伪造一份 0 消耗', async () => {
  const ev = await buildEvidence(
    sample({
      execution: { host: 'codex', usage: { input: 0, output: 0, cached: 0, turns: 0 } },
    }),
  )
  assert.equal(ev.execution.usage, null)
})

// ── 金额字段的命名（2026-12-06 评审提的）────────────────────
//
// 宿主（Codex）只报 token，从来没报过它收了多少钱。所有 usd / cny 都是
// token 乘插件价目表算出来的。叫 estimated_usd / actual_usd 会让人以为
// 后者是账单，所以一律写成 usd_from_xxx_tokens，并标出 usd_basis。

const BUDGET = {
  limit_usd: 10,
  estimated_usd: 0.01,
  actual_usd: 0.5,
  enforced_usd: 0.5,
  basis: 'actual',
  exceeded: false,
}

test('金额字段名带出来源：没有 estimated_usd / actual_usd 这种叫法', async () => {
  const c = (await buildEvidence(sample({ budget: BUDGET }))).cost_incurred
  assert.equal(c.estimated_usd, undefined, '不该再有 estimated_usd')
  assert.equal(c.actual_usd, undefined, '不该再有 actual_usd')
  assert.equal(typeof c.usd_from_estimated_tokens, 'number')
  assert.equal(typeof c.cny_from_estimated_tokens, 'number')
  assert.equal(c.usd_basis, 'plugin_price_table')
  assert.match(c.usd_note, /不是宿主编单/u)
})

test('预算那三个数也换成带来源的名字', async () => {
  const b = (await buildEvidence(sample({ budget: BUDGET }))).cost_incurred.budget
  assert.equal(b.actual_usd, undefined)
  assert.equal(b.usd_from_actual_tokens, 0.5)
  assert.equal(b.usd_from_estimated_tokens, 0.01)
  assert.equal(b.enforced_usd, 0.5)
  assert.equal(b.enforced_basis, 'actual')
})

test('预算那格写明是调用前熔断，不是绝对封顶', async () => {
  const b = (await buildEvidence(sample({ budget: BUDGET }))).cost_incurred.budget
  assert.equal(b.enforcement, 'before_each_attempt')
  assert.match(b.enforcement_note, /正在跑/u)
  assert.match(b.enforcement_note, /可能略超/u)
})

test('宿主没报用量时，usd_from_actual_tokens 是 null 不是 0', async () => {
  const b = (
    await buildEvidence(
      sample({
        budget: { ...BUDGET, actual_usd: null, basis: 'estimated' },
      }),
    )
  ).cost_incurred.budget
  assert.equal(b.usd_from_actual_tokens, null)
  assert.equal(b.enforced_basis, 'estimated')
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
  const ev = await buildEvidence(
    sample({
      counters: { stageRetries: 0, stageCalls: 3, byStage: { plan: 0, build: 0, check: 0 }, reworks: 0, rollbacks: 0 },
    }),
  )
  assert.equal(ev.retry_count.total, 0)
  assert.equal(ev.retry_count.stage_calls, 3)
})

test('max_rework_reached 只在真用满时才是 true', async () => {
  assert.equal(
    (
      await buildEvidence(
        sample({
          counters: {
            stageRetries: 0,
            stageCalls: 3,
            byStage: { plan: 0, build: 0, check: 0 },
            reworks: 0,
            rollbacks: 0,
            maxReworkReached: false,
          },
        }),
      )
    ).retry_count.max_rework_reached,
    false,
  )
  assert.equal(
    (
      await buildEvidence(
        sample({
          counters: {
            stageRetries: 0,
            stageCalls: 6,
            byStage: { plan: 0, build: 0, check: 0 },
            reworks: 2,
            rollbacks: 0,
            maxReworkReached: true,
          },
        }),
      )
    ).retry_count.max_rework_reached,
    true,
  )
})

test('风险合并 QA 报告与假设妥协并去重', async () => {
  const ev = await buildEvidence(
    sample({
      qa: { verdict: 'PASS', reasons: [], acceptableRisks: ['同一个', '只有一条'] },
      assumptions: ['同一个', '另一条'],
    }),
  )
  assert.equal(ev.remaining_risks.length, 3)
  assert.equal(ev.risk_sources.from_qa_report, 2)
  assert.equal(ev.risk_sources.from_assumptions, 2)
})

test('文件汇总行数正确，二进制让 measured 为 false', async () => {
  const ev = await buildEvidence(
    sample({
      files: [
        { path: 'a.js', change: 'modified', added_lines: 10, deleted_lines: 2, measured: true },
        { path: 'b.png', change: 'added', added_lines: null, deleted_lines: null, measured: false },
      ],
    }),
  )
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
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({
      scripts: { test: 'echo "Error: no test specified" && exit 1' },
    }),
  )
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

test('猜测试命令：工作流根目录不往下扫，免得把别的项目的测试算到自己头上', async () => {
  // 2026-12-06 现场：flow-bill-fix 在 D:\工作流 里跑，根目录没有测试，往下扫
  // 一层扫到 csv2md/test_csv2md.py（十二天前另一个项目的），跑通 exit 0，
  // 证据包里 requirement_met 就被填成 true。一条「测试通过」挂在错误的对象上，
  // 比没有更糟——它让人以为需求被外部测试验过了。
  const root = join(sandbox, 'probe-flowroot')
  const neighbour = join(root, 'csv2md')
  await mkdir(join(root, '.project-flow', 'someproject'), { recursive: true })
  await mkdir(neighbour, { recursive: true })
  await writeFile(join(neighbour, 'test_csv2md.py'), 'def test_x():\n    pass\n')
  const r = await detectTestCommand(root, { flowRoot: root })
  assert.equal(r.command, '', '工作流根目录往下扫，抓到了邻居项目的测试')
  assert.equal(r.cwd, root, '不该把 cwd 指到邻居项目目录')
  assert.match(r.why, /工作流根目录/u)
})

test('猜测试命令：有 .project-flow 的普通项目目录仍然往下扫', async () => {
  // 第一版拿「底下有 .project-flow」当容器信号，把 D:\flow-codex-test 也判成了
  // 工作流根——可它是自己的项目目录，产物就在它的子目录里。信号不对，靠 flowRoot。
  const dir = join(sandbox, 'probe-own-output')
  const sub = join(dir, 'output')
  await mkdir(join(dir, '.project-flow', 'p1'), { recursive: true })
  await mkdir(sub, { recursive: true })
  await writeFile(join(sub, 'test_own.py'), 'def test_o():\n    pass\n')
  const r = await detectTestCommand(dir, { flowRoot: join(sandbox, 'somewhere-else') })
  assert.match(r.command, /-m unittest discover/u, '自己的产物目录被当成邻居挡住了')
  assert.equal(r.cwd, sub)
})

test('猜测试命令：目录名就叫「工作流」也不往下扫', async () => {
  // 新建的工作流根还没跑过项目，没有 .project-flow，但名字就是工作流。
  const outer = join(sandbox, 'probe-named')
  const root = join(outer, '工作流')
  const neighbour = join(root, 'another')
  await mkdir(neighbour, { recursive: true })
  await writeFile(join(neighbour, 'test_other.py'), 'def test_o():\n    pass\n')
  const r = await detectTestCommand(root)
  assert.equal(r.command, '')
  assert.match(r.why, /工作流根目录/u)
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
  assert.match(line, /测试 通过（exit 0）/u)
  assert.match(line, /约 300000 token/u)
  assert.match(line, /重试 3 次/u)
  assert.match(line, /残留风险 2 条/u)
})

// ── 摘要的两处口径 ─────────────────────────────────
//
// 两件事各自锁住：
//   1. 「没跑」不能说成「未通过」——没配 testCommand 时 requirement_met 是 false，
//      但同一条摘要里的质检结论还是 PASS，两支写法会让它自相矛盾。
//   2. 消耗是插件按字符估的，必须写明，别和 codex 实报用量混成一份账单。

test('摘要：没配 testCommand 时写「未跑」并给出原因，不写「未通过」', async () => {
  const ev = await buildEvidence(
    sample({
      test: {
        command: '',
        ran: false,
        ok: false,
        exitCode: null,
        durationMs: 0,
        reason: '没有配置 testCommand',
      },
    }),
  )
  // 证据包本身的语义不变：没跑就是没达成要求，质检可以照样 PASS
  assert.equal(ev.requirement_met, false)
  assert.equal(ev.requirement_source.ran, false)
  assert.equal(ev.context.quality_verdict, 'PASS')

  const line = evidenceSummary(ev, '/tmp/x.json')
  assert.match(line, /测试 未跑/u)
  assert.match(line, /没有配置 testCommand/u)
  // 关键：不能把「没跑」说成「未通过」，否则和 PASS 结论当场打架
  assert.doesNotMatch(line, /测试 未通过/u)
})

test('摘要：真实失败仍写「未通过」并带真实 exit 码，不被未跑分支吞掉', async () => {
  const ev = await buildEvidence(
    sample({
      test: { command: 'pnpm test', ran: true, ok: false, exitCode: 1, durationMs: 900, reason: 'exit code 1' },
    }),
  )
  const line = evidenceSummary(ev, '/tmp/x.json')
  assert.match(line, /测试 未通过/u)
  assert.match(line, /测试 未通过（exit 1）/u)
  assert.doesNotMatch(line, /测试 未跑/u)
})

test('摘要：没有 note 时兜底写「没有配置 testCommand」', async () => {
  const ev = await buildEvidence(
    sample({
      test: { command: '', ran: false, ok: false, exitCode: null, durationMs: 0 },
    }),
  )
  const line = evidenceSummary(ev, '/tmp/x.json')
  assert.match(line, /测试 未跑（原因：没有配置 testCommand）/u)
})

test('摘要：消耗行标明 token 是估的、金额是折算的，都不是宿主账单', async () => {
  const ev = await buildEvidence(sample())
  const line = evidenceSummary(ev, '/tmp/x.json')
  assert.match(line, /插件按字符估算/u)
  assert.match(line, /按价目表折算/u)
  assert.match(line, /不是宿主账单/u)
  // 数值来源不变，还是 cost_incurred 那两个数
  assert.equal(ev.cost_incurred.total_tokens, 300_000)
  assert.equal(ev.cost_incurred.method, 'estimated_from_characters')
  assert.match(line, new RegExp(`¥${ev.cost_incurred.cny_from_estimated_tokens}`, 'u'))
})
