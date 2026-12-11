/**
 * 问题级闭环（T1）的端到端四场戏。
 *
 * 三阶子会话是假的（回放固定文本），但台账是真的：报告落盘、下一轮读回来、
 * 编号沿用、closed 不复活、连续三轮卡住就停。
 */
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { LIVE_DIR } from './paths.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const LIVE = join(LIVE_DIR, 'index.js')
process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'pf-issues-home-'))
const mod = await import(pathToFileURL(LIVE).href + `?t=${Date.now()}`)
const { parseIssueBlock } = mod

const issue = (over = {}) => ({
  severity: 'P1',
  location: 'src/a.ts:1',
  claim: '没有处理空数组',
  evidence: 'diff 第 1 行直接 reduce',
  detect: 'node -e "require(\'./src/a\')([])"',
  pass: '返回 [] 而不是抛错',
  ...over,
})

function fakeSubagents(script) {
  return {
    startActivation(options) {
      const reply = script(options)
      return {
        result: (async () => {
          if (reply === undefined) return { stopReason: 'error', diagnostic: '脚本没给这一段' }
          const text = typeof reply === 'string' ? reply : reply.text
          if (typeof reply === 'object') await reply.before?.()
          return { stopReason: 'completed', output: [{ type: 'text', text }] }
        })(),
        dispose: async () => {},
      }
    },
  }
}

function fakeCtx(subagents) {
  const tools = new Map()
  const effects = []
  return {
    tools,
    effects,
    ctx: {
      subagents,
      tools: {
        register(tool) {
          tools.set(tool.name, tool)
          return () => tools.delete(tool.name)
        },
      },
      systemPrompt: {
        section() {
          return () => {}
        },
        getSectionOrder() {
          return 2800
        },
      },
      effect(fn) {
        effects.push(fn)
      },
      inject(_names, fn) {
        fn({ get: () => undefined, effect: () => {} })
      },
      get() {
        return undefined
      },
      on() {
        return () => {}
      },
      logger: { info() {}, warn() {}, error() {} },
      root: {},
    },
  }
}

const results = []
const check = (label, fn) => {
  let ok = false
  let detail = ''
  try {
    const out = fn()
    ok = out === true || (out !== null && typeof out === 'object' && out.ok === true)
    detail = out !== null && typeof out === 'object' && typeof out.detail === 'string' ? out.detail : ''
  } catch (error) {
    ok = false
    detail = error.message
  }
  results.push({ label, ok, detail })
}

const planReply = ['```json', JSON.stringify({ plan: '把 src 改对', buildTicket: '改 src/a.ts' }), '```'].join('\n')

const qaReply = issues =>
  [
    '```json',
    JSON.stringify({
      verdict: issues.length === 0 ? 'PASS' : 'FAIL',
      issues,
      reasons: issues.length === 0 ? ['核过三条要求'] : issues.map(item => item.claim),
      acceptable_risks: [],
    }),
    '```',
  ].join('\n')

async function runOnce({ maxRework, qaFor, buildFixes = [] }) {
  const base = join(tmpdir(), '工作流')
  await mkdir(base, { recursive: true })
  const dir = await mkdtemp(join(base, 'pf-issues-'))
  await mkdir(join(dir, 'src'), { recursive: true })
  await writeFile(join(dir, 'src/a.ts'), 'const f = (x) => x\n', 'utf8')
  const stateDir = join(dir, '.project-flow', 'issue-demo')

  let round = 0
  const snapshots = []
  const subagents = fakeSubagents(options => {
    if (options.label.includes('规划')) return planReply
    if (options.label.includes('实施')) {
      return {
        text: [
          '```json',
          JSON.stringify({ summary: '改了 src/a.ts', files: ['src/a.ts'], fixes: buildFixes }),
          '```',
        ].join('\n'),
      }
    }
    if (options.label.includes('质检')) {
      round += 1
      // 每轮质检开跑之前，把上一轮写下的报告抄一份——报告每轮覆盖写，
      // 事后只能看到最后一版，而「修了一轮之后那一版」正是要验的东西。
      const path = join(stateDir, 'QA_Report.md')
      snapshots.push({ round, text: existsSync(path) ? readFileSync(path, 'utf8') : '' })
      return qaReply(qaFor(round))
    }
    return undefined
  })

  const { ctx, tools, effects } = fakeCtx(subagents)
  mod.apply(ctx, { testCommand: '', testTimeoutMs: 60000 })
  for (const fn of effects) fn()

  const runTool = tools.get('project_run')
  const agent = { session: { header: { cwd: dir } } }
  const value = await runTool.execute(
    {
      project: 'issue-demo',
      intent: '把 src/a.ts 改对，并且这件事要能被逐条核',
      requirements: ['处理空数组', '保留类型', '不引入依赖'],
      // 三条要求各配一条真判据。这一套验的是问题闭环（台账、编号、收敛），
      // 不是「没有 check 会怎样」——没有 check 的默认行为由 e2e.mjs 场景 7 单独验。
      checks: [
        { req: 1, check: 'git --version', checkExit: 0 },
        { req: 2, check: 'git --version', checkExit: 0 },
        { req: 3, check: 'git --version', checkExit: 0 },
      ],
      maxRework,
      intentConfidence: 96,
      questionsAsked: 2,
      blindspots: {
        permissions: '只动这个临时目录，不碰别处',
        concurrency: '单人单次运行，不会撞车',
        edge_cases: '任何一步失败就停下等人看',
        stack: '纯文本改动，不加任何依赖',
        data_flow: '读 src/a.ts 再写回去',
      },
      assumptions: [],
    },
    { agent, signal: undefined },
  )

  const read = async name => {
    const path = join(stateDir, name)
    return existsSync(path) ? readFile(path, 'utf8') : ''
  }
  const report = await read('QA_Report.md')
  return {
    dir,
    value,
    rounds: round,
    snapshots,
    report,
    issues: parseIssueBlock(report),
    log: await read('Execution_Log.md'),
    runLog: await read('run.log'),
    state: await read('state.json'),
    // 停机时也会落一份（completion: false），所以这里读得到；
    // 它记的是「这一轮查出了什么风险」，用来验「销不掉的时候有没有留痕」。
    evidence: await (async () => {
      const text = await read('Completion_Evidence.json')
      try {
        return text === '' ? undefined : JSON.parse(text)
      } catch {
        return undefined
      }
    })(),
  }
}

// ── 一：3 条要求只做 2 条 → 恰好三条问题，Q-001 / Q-002 / Q-003 ──

const threeIssues = [
  issue({ claim: '空数组会抛错', location: 'src/a.ts:1' }),
  issue({ claim: '类型没保留', location: 'src/a.ts:2', severity: 'P0' }),
  issue({ claim: '多了个依赖', location: 'package.json:3', severity: 'P2' }),
]
const runOne = await runOnce({ maxRework: 0, qaFor: () => threeIssues })
check('一：一轮就产出恰好三条问题，编号 Q-001 到 Q-003', () => ({
  ok: runOne.issues.length === 3 && runOne.issues.map(item => item.id).join(',') === 'Q-001,Q-002,Q-003',
  detail: JSON.stringify(runOne.issues.map(item => `${item.id}:${item.status}`)),
}))
check('一：三条都带 detect 和 pass（不然它们本来就该判 invalid）', () =>
  runOne.issues.every(item => item.detect !== '' && item.pass !== ''),
)
check('一：没闭环就不许算过，返工上限 0 时直接停在没闭环', () => ({
  ok: runOne.value.outcome !== 'passed' && /没闭环/u.test(runOne.value.verdict),
  detail: `${runOne.value.outcome}｜${runOne.value.verdict}`,
}))

// ── 二：只修 Q-002 → 它 closed，另外两条编号不变仍 open；三轮后停机 ──

const runTwo = await runOnce({
  maxRework: 5,
  qaFor: round => {
    if (round === 1) return threeIssues
    if (round === 2) return [issue({ claim: '类型没保留', location: 'src/a.ts:2', severity: 'P0', resolved: true })]
    return []
  },
  buildFixes: [{ id: 'Q-002', change: '补了类型注解', command: 'npx tsc --noEmit', result: '通过' }],
})
// 「只修 Q-002 再跑一轮」之后那一版报告：是第 2 轮写下的、第 3 轮开跑前抄到的那份。
const afterRound2 = parseIssueBlock(runTwo.snapshots.find(item => item.round === 3)?.text ?? '')
check('二：只修一轮之后的那版报告里，Q-002 是 closed，Q-001 / Q-003 仍是原编号 open', () => {
  const byId = new Map(afterRound2.map(item => [item.id, item]))
  return {
    ok:
      byId.get('Q-002')?.status === 'closed' &&
      byId.get('Q-001')?.status === 'open' &&
      byId.get('Q-003')?.status === 'open',
    detail: afterRound2.map(item => `${item.id}:${item.status}`).join(','),
  }
})
check('二：修好的那条不再参与返工判据（report 里剩下的 open 只有两条）', () => ({
  ok: runTwo.issues.filter(item => item.status === 'open').length === 2,
  detail: runTwo.issues.map(item => `${item.id}:${item.status}`).join(','),
}))
check('二：连续三轮不闭环 → 停机，判词点名卡在哪几条', () => ({
  ok: runTwo.value.outcome === 'stopped' && /连续 3 轮没闭环/u.test(runTwo.value.verdict),
  detail: `${runTwo.value.outcome}｜${runTwo.value.verdict}`,
}))
check(
  '二：停机说明里写得出编号（不是「有一些问题」）',
  () => /Q-001/u.test(runTwo.value.note) || /Q-003/u.test(runTwo.value.note),
)
check('二：Execution_Log.md 里有「本轮修复」，一行一条', () => ({
  ok: /## 本轮修复/u.test(runTwo.log) && /Q-002 → 补了类型注解/u.test(runTwo.log),
  detail: runTwo.log
    .split('\n')
    .filter(line => line.includes('本轮修复'))
    .join(''),
}))
check('二：台账里记着连续几轮没闭环', () => ({
  ok: runTwo.issues.some(item => typeof item.roundsOpen === 'number' && item.roundsOpen >= 3),
  detail: runTwo.issues.map(item => `${item.id}:${item.roundsOpen ?? 0}`).join(','),
}))

// ── 三：少写 detect → 判「问题缺少可执行定义」，整轮 FAIL，不返工 ──

const runThree = await runOnce({
  maxRework: 3,
  qaFor: () => [issue({ claim: '说不太清楚哪里不对', detect: '' })],
})
check('三：缺 detect 的问题 → 停机，判词是「问题缺少可执行定义」', () => ({
  ok: runThree.value.outcome === 'blocked' && /问题缺少可执行定义/u.test(runThree.value.verdict),
  detail: `${runThree.value.outcome}｜${runThree.value.verdict}`,
}))
check('三：这一轮不返工（只跑了一次质检）', () => runThree.rounds === 1)
check('三：报告里那条问题的状态是 invalid', () => ({
  ok: runThree.issues[0]?.status === 'invalid',
  detail: JSON.stringify(runThree.issues.map(item => `${item.id}:${item.status}`)),
}))

// ── 四：detect 销账通道的**两个方向**都要钉住 ─────────────────
//
// 2026-12-10 红队 RT-028 / RT-001 / RT-020 之后，这条通道加了资格闸：
//   · P1 的 detect 必须点名它落在哪个文件，否则 `git --version` 这种恒真命令
//     就能把真缺陷销掉（旧版本就是这么把 P0 数据丢失级缺陷判成 closed 的）
//   · P0 一律不许走这条路
//
// 所以场景四拆成两半：**够格的要能销**（否则这条通道就白建了），
// **不够格的必须销不掉**（否则红队那条 S0 又回来了）。

/** P1 落在 src/a.ts，detect 也点名了那一处 → 有资格销账。 */
const runFour = await runOnce({
  maxRework: 0,
  qaFor: () => [
    issue({
      claim: '其实已经能跑通',
      location: 'src/a.ts:1',
      detect: 'node --test src/a.ts',
    }),
  ],
})
check('四：P1 的 detect 点名了那一处、且退出 0 → 允许销账闭环', () => ({
  ok: runFour.issues.length === 1 && runFour.issues[0]?.status === 'closed',
  detail: JSON.stringify(runFour.issues.map(item => `${item.id}:${item.status}`)),
}))
check('四：销账归零后整轮 PASS，且 run.log 写明这是降级留痕', () => ({
  ok:
    (runFour.value.outcome === 'passed' || runFour.value.outcome === 'passed_unverified') &&
    /^PASS/u.test(runFour.value.verdict) &&
    /detect 销账/u.test(runFour.runLog),
  detail: `${runFour.value.outcome}｜${runFour.value.verdict}`,
}))

/** P1 落在 src/a.ts，detect 是恒真的 `git --version` → 不够格，不许销账。 */
const runFourB = await runOnce({
  maxRework: 0,
  qaFor: () => [issue({ claim: '其实已经能跑通', location: 'src/a.ts:1', detect: 'git --version' })],
})
check('四之二：detect 没点名 location 的 P1 不许被销账（RT-001 的根因）', () => ({
  ok: runFourB.issues.length === 1 && runFourB.issues[0]?.status !== 'closed',
  detail: JSON.stringify(runFourB.issues.map(item => `${item.id}:${item.status}`)),
}))
check('四之二：不销账就不许给 PASS，而且 run.log 说清为什么不销', () => ({
  ok: runFourB.value.outcome !== 'passed' && /不许销账|不销账/u.test(runFourB.runLog),
  detail: `${runFourB.value.outcome}｜${runFourB.value.verdict}`,
}))

/** P0 带一条完全合格的 detect（点名了 location）也不许销账。 */
const runFourC = await runOnce({
  maxRework: 0,
  qaFor: () => [
    issue({
      claim: '写入前没有备份，进程中断会丢掉用户原有内容',
      severity: 'P0',
      location: 'src/a.ts:1',
      detect: 'node --test src/a.ts',
    }),
  ],
})
check('四之三：P0 就算 detect 合格也不许销账（RT-028）', () => ({
  ok: runFourC.issues.length === 1 && runFourC.issues[0]?.status !== 'closed',
  detail: JSON.stringify(runFourC.issues.map(item => `${item.id}:${item.status}`)),
}))
check('四之三：P0 销不掉时要留痕（Completion_Evidence 里 remaining_risks 有它）', () => {
  const evidence = runFourC.evidence
  return {
    ok: Array.isArray(evidence?.remaining_risks) && evidence.remaining_risks.some(r => /备份|丢掉/u.test(r)),
    detail: JSON.stringify(evidence?.remaining_risks ?? []),
  }
})

// ── 收尾 ──────────────────────────────────────────────────────

let failed = 0
for (const item of results) {
  console.log(`${item.ok ? '✔' : '✖'} ${item.label}${item.ok || item.detail === '' ? '' : `\n   → ${item.detail}`}`)
  if (!item.ok) failed += 1
}
console.log(`\n${results.length - failed}/${results.length} 通过`)
for (const dir of [runOne.dir, runTwo.dir, runThree.dir, runFour.dir]) {
  await rm(dir, { recursive: true, force: true }).catch(() => {})
}
process.exit(failed === 0 ? 0 : 1)
