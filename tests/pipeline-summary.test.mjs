/**
 * 流水结束时给人看的那个 summary，以及返工上限。
 *
 * 这两件事都是在 0.13.x 里从「只有 DSH 用」变成「CLI 也用」的过程中出过事的地方：
 *
 *   1. `result.assertions` 是给外部入口（bin/flow.mjs 的七行账单）用的。
 *      数字必须是活的——要求几条过、判据几条过，都得跟着实际情况变。
 *      没跑到第 4 阶时必须是 null（「还没验」），不能是 0（「零条验过」）。
 *
 *   2. 返工上限曾经完全不生效。`maxRework` 从 options 解构，DSH 那边传、
 *      CLI 那边不传，于是判断成了 `rework > undefined`——永远 false。
 *      判据不过就一直返工，没有上限，一路烧钱，而用户看着 `--max-rework 0`
 *      完全想不通为什么它没用。这一条必须钉死在测试里。
 *
 * 子会话是假的，判据真起进程跑，快照关掉。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { sibling } from './paths.mjs'

process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'pf-summary-home-'))

const { configure, settingsOf } = await import(pathToFileURL(sibling('config/settings.mjs')).href)
const { createPipeline } = await import(pathToFileURL(sibling('runner/pipeline.mjs')).href)

const NODE = JSON.stringify(process.execPath)
const wrap = obj => ['```json', JSON.stringify(obj), '```'].join('\n')
const PLAN = wrap({ plan: '改 src.txt', buildTicket: '改 src.txt' })
const BUILD = wrap({ summary: '改了 src.txt', files: ['src.txt'] })
const QA = wrap({ verdict: 'PASS', reasons: ['都做到了'], acceptable_risks: [] })

/**
 * 三条意见模板，分别造三种「还开着」的状态。detect 一律让它**失败**——
 * 这里要验的是返工 / 熔断闸，不是 detect 销账那条路（那条在 issue-citation 里）。
 */
const issueOf = (severity, location, claim) => ({
  severity,
  location,
  claim,
  evidence: '现场如述',
  detect: `${NODE} -e "process.exit(1)"`,
  pass: '这一处改到符合要求',
})

/** P2，位置不是文档、判据命令里也没有它——会一直开着，但不该拦放行。 */
const QA_P2 = wrap({
  verdict: 'FAIL',
  reasons: ['Q-001 没闭环'],
  acceptable_risks: [],
  issues: [issueOf('P2', 'notes/todo.md', '注释措辞还能再顺一点')],
})

/** P1 落在真代码文件上：判据跑过不能替它签字，必须停机交人。 */
const QA_P1_CODE = wrap({
  verdict: 'FAIL',
  reasons: ['Q-001 没闭环'],
  acceptable_risks: [],
  issues: [issueOf('P1', 'src.txt:2', '第二行写错了，world 后面还有别的')],
})

/** P1 落在文档条款上、自称任何实施都满足不了：归 needs_human，不进返工。 */
const QA_DOC_CONFLICT = wrap({
  verdict: 'FAIL',
  reasons: ['Q-001 没闭环'],
  acceptable_risks: [],
  issues: [
    {
      severity: 'P1',
      location: 'Plan.md 第五步 vs Requirement.md「只改 src.txt」',
      claim: '两条要求冲突：Plan 第五步要求本轮全量判据绿，但范围只到 src.txt，这样限定下来这轮验收没法满足',
      evidence: 'Plan 第五步原文与 Requirement 的范围互斥',
      detect: `${NODE} -e "process.exit(1)"`,
      pass: '任务书把冲突解开',
    },
  ],
})

/**
 * 跑一次完整流水。
 *
 * @param checkCmd  判据命令的 node 参数（"const t=require('fs').readFileSync('src.txt','utf8'); if(!t.includes('world')) process.exit(1)" 或 'process.exit(1)'）
 * @param breakBuild 实施段直接返回 error，用来造「没跑到第 4 阶」
 * @param maxRework undefined 表示不传（走 settings 兜底）
 * @param qa        质检每轮回什么；给数组则按第几次质检取
 * @param buildWrites 实施段每轮写什么；false 表示一个字都不写（造零改动返工）
 */
async function run({
  checkCmd = "const t=require('fs').readFileSync('src.txt','utf8'); if(!t.includes('world')) process.exit(1)",
  breakBuild = false,
  maxRework,
  deliveryMode = 'quick',
  initial = 'hello\n',
  snapshot = false,
  seed,
  qa = QA,
  buildWrites = true,
} = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'pf-sum-'))
  await writeFile(join(dir, 'src.txt'), initial, 'utf8')
  const git = args => execFileSync('git', args, { cwd: dir, stdio: 'ignore' })
  git(['init', '-q'])
  git(['add', '-A'])
  git(['-c', 'user.email=a@b.c', '-c', 'user.name=t', 'commit', '-qm', 'init'])

  const seen = []
  let buildCount = 0
  let qaCount = 0
  const ctx = {
    subagents: {
      startActivation(options) {
        const label = String(options.label ?? '')
        seen.push(label)
        const isBuild = label.includes('实施')
        const isQa = label.includes('质检')
        const text = label.includes('规划')
          ? PLAN
          : isBuild
            ? BUILD
            : Array.isArray(qa)
              ? qa[Math.min(qaCount, qa.length - 1)]
              : qa
        if (isQa) qaCount += 1
        return {
          result: (async () => {
            if (isBuild) {
              if (breakBuild) return { stopReason: 'error', diagnostic: '实施段炸了', output: [] }
              buildCount += 1
              if (buildWrites === true) {
                // 每轮内容都不一样：这样「文件真的变了」和「零改动」两种情况
                // 都能造出来，不至于都落进同一个 diff。
                await writeFile(join(dir, 'src.txt'), `hello\nworld${buildCount}\n`, 'utf8')
              } else if (buildWrites === 'once') {
                // 只有第一次写，之后每轮一个字都不动——造「空转返工」用。
                if (buildCount === 1) await writeFile(join(dir, 'src.txt'), 'hello\nworld\n', 'utf8')
              } else if (typeof buildWrites === 'string') {
                await writeFile(join(dir, buildWrites), `第 ${buildCount} 次\n`, 'utf8')
              }
            }
            return { stopReason: 'completed', output: [{ type: 'text', text }] }
          })(),
          dispose: async () => {},
        }
      },
    },
  }

  configure({ deliveryMode, maxRework, watchdogEnabled: false, checkStrictEval: false, snapshotEnabled: snapshot })
  const options = {
    cwd: dir,
    project: 'summary',
    intent: '把 src.txt 改成带 world 的',
    requirements: [`src.txt 里要有 world\ncheck: ${NODE} -e "${checkCmd}"`],
    checks: [],
    settings: settingsOf(),
    mode: 'run',
  }
  // 只有明确给了才传：不传的情况本身就是要验的东西
  if (maxRework !== undefined) options.maxRework = maxRework
  if (seed !== undefined) options.seed = seed

  const evidencePath = join(dir, '.project-flow', 'summary', 'Completion_Evidence.json')
  try {
    const result = await createPipeline(ctx).runPipeline(options)
    const state = JSON.parse(
      (await readFile(join(dir, '.project-flow', 'summary', 'state.json'), 'utf8')).replace(/^\uFEFF/, ''),
    )
    let evidence
    try {
      evidence = JSON.parse((await readFile(evidencePath, 'utf8')).replace(/^\uFEFF/, ''))
    } catch {
      evidence = undefined
    }
    return { result, seen, state, evidence }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 })
  }
}

// ── assertions 是活的 ───────────────────────────────────

test(
  '判据全过：要求 1/1、判据 1/1，验收口径就是判据本身',
  async () => {
    const { result, evidence } = await run()
    // 这条期望在 Batch 02 里改过。改之前是 passed_unverified：判据明明跑过、
    // 明明全过，证据包却去猜一条不存在的外部命令，于是 requirement_met: false,
    // outcome 变成「未验证」。同一份证据包里 QA 写「断言 PASS」、验收写「没验过」，
    // 自相矛盾。现在判据在场就直接当验收口径。
    assert.equal(result.outcome, 'passed')
    assert.equal(result.verification, 'verified')
    assert.deepEqual(result.assertions.requirements, { total: 1, passed: 1 })
    assert.equal(result.assertions.checks.passed, 1)
    assert.equal(result.assertions.checks.failed, 0)
    assert.equal(result.assertions.verdict, 'PASS')
    assert.equal(evidence.requirement_met, true)
    assert.equal(evidence.requirement_source.kind, 'requirement_checks')
    assert.equal(evidence.requirement_source.ran, true)
    assert.equal(evidence.requirement_source.exit_code, 0)
    // 判据原文要落进证据包：报告上得能看见「验的是什么」，不能只有一个 exit_code。
    // 这里只验「命令原文被记下来了」，不绑死某条具体命令——夹具换过一次
    // （`process.exit(0)` 恒真，0.16.2 起会在这道闸被拦，已换成真读文件的判据），
    // 断言跟着命令原文跑才是对的。
    assert.match(evidence.requirement_source.command, /readFileSync|process\.exit/u)
  },
  { timeout: 30000 },
)

test(
  '判据不过：要求 0/1、判据未过 1，模型说 PASS 也翻不了案',
  async () => {
    const { result } = await run({ checkCmd: 'process.exit(1)' })
    assert.notEqual(result.outcome, 'passed')
    assert.deepEqual(result.assertions.requirements, { total: 1, passed: 0 })
    assert.equal(result.assertions.checks.failed, 1)
    assert.equal(result.assertions.verdict, 'FAIL')
    // 假质检一律回 PASS，这里判 FAIL 说明命令的退出码压过了模型判断
    assert.match(result.verdict, /断言未过/u)
  },
  { timeout: 30000 },
)

test(
  '没跑到第 4 阶：assertions 是 null，不是零',
  async () => {
    // 判据也得不过，否则「实施失败但判据全过」会被 reconcile 复核成成功——
    // 那是 0.11.0 的设计，不是这里的 bug。
    const { result } = await run({ checkCmd: 'process.exit(1)', breakBuild: true })
    assert.equal(result.stage, 3)
    assert.equal(result.assertions, null)
  },
  { timeout: 30000 },
)

test(
  '实施没写任何文件、判据却全过——不能算 PASS（2026-12-06 的假通过）',
  async () => {
    // 完整复现那天的事：codex 连不上，三次全败、零改动；判据是
    // 「文件在且内容对」，而 src.txt 开工前就满足。以前这里会返回 passed，
    // 账单上写「要求 1/1」，证据包里却写着 requirement_met: false。
    //
    // 夹具换过一次（0.16.2）：原来判据是 `process.exit(0)`——恒真，正是
    // 0.16.2 要拦的那种，会在流水入口被拦下来，这条用例就走不到零改动那段。
    // 现在用的是「真读 src.txt 看有没有 world」的判据，配合 initial 直接把
    // src.txt 写成含 world 的样子——于是判据同样「开工前就满足」，但它是
    // 可证伪的（文件内容不对会红）。这样「判据全过 + 零改动」这个组合还在，
    // 验的还是那天那件事。
    const { result } = await run({ breakBuild: true, maxRework: 0, snapshot: true, initial: 'hello\nworld\n' })
    assert.equal(result.outcome, 'blocked', '零改动还判 PASS，就是 12/6 那次')
    assert.equal(result.stage, 3)
    assert.equal(result.assertions, null)
    assert.match(result.issues.join('｜'), /一个文件都没写/u)
  },
  { timeout: 30000 },
)

// ── 返工上限 ────────────────────────────────────────────

test(
  '显式传 maxRework: 0 —— 一次都不许返工，立即停',
  async () => {
    const { result, seen } = await run({ checkCmd: 'process.exit(1)', maxRework: 0 })
    assert.equal(result.outcome, 'stopped')
    assert.equal(result.rework, 0)
    // 实施 + 质检各一次，没有 R2
    assert.equal(seen.filter(label => label.includes('实施')).length, 1)
  },
  { timeout: 30000 },
)

test(
  '不传 maxRework —— 退回 settings 里的值，上限照样生效',
  async () => {
    // 这条是防回归的核心：CLI 那条路就是不传。以前这里会变成
    // `rework > undefined`，永远 false，于是一直返工下去。
    const { result, seen } = await run({ checkCmd: 'process.exit(1)' })
    assert.equal(result.outcome, 'stopped')
    assert.equal(result.rework, 2)
    assert.equal(seen.filter(label => label.includes('实施')).length, 3)
  },
  { timeout: 30000 },
)

test(
  '显式传 maxRework: 1 —— 恰好一轮返工',
  async () => {
    const { result, seen } = await run({ checkCmd: 'process.exit(1)', maxRework: 1 })
    assert.equal(result.outcome, 'stopped')
    assert.equal(result.rework, 1)
    assert.equal(seen.filter(label => label.includes('实施')).length, 2)
  },
  { timeout: 30000 },
)

// ── 轮次编号 ────────────────────────────────────────────

test(
  'resume 回来 round 继续往上数，不会几条全记成同一轮',
  async () => {
    // 2026-12-06 那次 state.json 里 attempts 四条 round 都是 2：resume 不改
    // rework，而 round 记的是 rework + 1，于是每轮都记成 2。证据包的
    // retry_count 跟着算错（写着 build 0 次，实际跑了 4 次），回滚时
    // 「第 2 轮实施之前」指哪一个也说不清。
    const seed = {
      attempts: [
        { round: 1, files: [], at: 'seed-1' },
        { round: 2, files: [], at: 'seed-2' },
      ],
    }
    const { state } = await run({ checkCmd: 'process.exit(1)', maxRework: 0, seed })
    const rounds = state.attempts.map(item => item.round)
    assert.deepEqual(rounds.slice(0, 2), [1, 2], 'seed 里的轮次不该被改写')
    assert.equal(rounds.at(-1), 3, 'resume 回来这一轮该是第 3 次，不是又记一次 2')
    assert.equal(new Set(rounds).size, rounds.length, '轮次重复了')
  },
  { timeout: 30000 },
)

// ── Batch 02：空转熔断与返工上限兜底 ─────────────────────
//
// AB-150 三轮重跑的账：三次返工（R2/R3/R4）代码快照 hash 全是 b9c46050、
// 日志写着「无变化，复用」，断言每次 PASS｜过 4 / 未过 0，¥4.14 全烧在
// 子会话重读同一批文档、重写一遍同样的说明上。下面两条把它钉死。

test(
  '零改动返工熔断：实施一个字没改、判据全过，不许再起下一轮返工',
  async () => {
    // 场景就是 AB-150：判据全过，质检每轮都挂着同一条措辞意见。
    // 第 1 次实施写了文件，第 2 次起一个字都不写——那正是「返工没产生改动」。
    // 必须用 safe 模式：quick 在判据全过时会跳过质检，那段根本跑不到。
    // 用 P2 而不是文档冲突那条：文档冲突在 Batch 01 里就归 needs_human 放行了，
    // 走不到这里；这里要验的是「真有没闭环的意见、但返工确实是空转」。
    const { result, seen, state } = await run({
      deliveryMode: 'safe',
      maxRework: 4,
      snapshot: true,
      qa: QA_P2,
      buildWrites: 'once',
    })
    // 改之前：rework 一路顶到 4，起 5 次实施子会话然后停机，代码一行没变。
    const builds = seen.filter(label => label.includes('实施')).length
    assert.ok(builds <= 3, `空转不该继续起实施子会话，实际起了 ${builds} 次`)
    assert.equal(result.idleReworkBreaker, true, '必须明确标注这次是空转熔断放行的')
    assert.equal(state.status, 'passed')
    assert.equal(state.idleReworkBreaker, true)
    assert.ok(result.rework <= 2, `不该烧到返工上限，实际返工 ${result.rework} 次`)
    assert.ok(
      (result.acceptableRisks ?? []).some(item => /注释措辞/u.test(item)),
      '没闭环的意见要如实降级成可接受风险，不许悄悄丢掉',
    )
  },
  { timeout: 40000 },
)

test(
  '空转熔断只在判据全过时生效：判据没过就还得接着返工',
  async () => {
    // 判据红说明返工确实还有活可干（只是模型没干），这时候截断就是放走没做完的活。
    const { result } = await run({
      deliveryMode: 'safe',
      checkCmd: 'process.exit(1)',
      maxRework: 2,
      snapshot: true,
      qa: QA_P2,
      buildWrites: false,
    })
    assert.notEqual(result.outcome, 'passed')
    assert.equal(result.idleReworkBreaker, undefined, '判据没过时不许走空转熔断')
    assert.equal(result.outcome, 'stopped')
  },
  { timeout: 40000 },
)

test(
  '返工上限用尽但判据全过、没有未闭环 P0/P1 —— 按通过收尾，剩余降级为可接受风险',
  async () => {
    // 用 maxRework: 0 直接把上限压到地板上：一次返工都不许，但判据是绿的、
    // 只挂着一条 P2 措辞意见。旧版本这里直接 stopped，用户拿到一份
    // 「代码全对、判据全过、结论是失败」的报告。
    const { result, state, evidence } = await run({ deliveryMode: 'safe', maxRework: 0, qa: QA_P2, snapshot: false })
    assert.equal(result.reworkLimitReached, true, '要明确标出这是返工上限用尽后的放行')
    assert.equal(state.status, 'passed')
    assert.equal(result.outcome, 'passed')
    assert.ok(
      (result.acceptableRisks ?? []).some(item => /注释措辞/u.test(item)),
      `剩下的 P2 要写进可接受风险，实际：${JSON.stringify(result.acceptableRisks)}`,
    )
    assert.equal(evidence.requirement_met, true)
  },
  { timeout: 30000 },
)

test(
  '返工上限用尽但还有未闭环 P1 —— 照旧停机，不许拿上限当借口放行',
  async () => {
    // 和上一条的区别只有 severity：真实原因还开着，就不能算过。
    // 位置用真代码文件：文档位置 + 「任何实施都满足不了」会走 needs_human，
    // 那是另一条路，这里要验的是「P1 开着就停」。
    const { result } = await run({ deliveryMode: 'safe', maxRework: 0, qa: QA_P1_CODE, snapshot: false })
    assert.equal(result.outcome, 'stopped')
    assert.equal(result.reworkLimitReached, undefined)
  },
  { timeout: 30000 },
)

test(
  '传了 checks、testCommand 是 auto：不许再去猜外部命令覆盖判据结论',
  async () => {
    // AB-150 重跑第二轮：4 条 check 全过，证据包却写「命令没找到」（9009），
    // requirement_met: false。这条钉住「判据优先」这个口径。
    const { result, evidence } = await run({ snapshot: false })
    assert.equal(result.outcome, 'passed')
    assert.equal(evidence.requirement_met, true)
    assert.equal(evidence.requirement_source.kind, 'requirement_checks')
    assert.equal(evidence.requirement_source.ran, true)
    assert.doesNotMatch(evidence.requirement_source.note, /命令没找到|npm/iu)
  },
  { timeout: 30000 },
)
