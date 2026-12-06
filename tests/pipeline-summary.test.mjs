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
 * 跑一次完整流水。
 *
 * @param checkCmd  判据命令的 node 参数（'process.exit(0)' 或 'process.exit(1)'）
 * @param breakBuild 实施段直接返回 error，用来造「没跑到第 4 阶」
 * @param maxRework undefined 表示不传（走 settings 兜底）
 */
async function run({ checkCmd = 'process.exit(0)', breakBuild = false, maxRework, deliveryMode = 'quick', initial = 'hello\n', snapshot = false, seed } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'pf-sum-'))
  await writeFile(join(dir, 'src.txt'), initial, 'utf8')
  const git = args => execFileSync('git', args, { cwd: dir, stdio: 'ignore' })
  git(['init', '-q'])
  git(['add', '-A'])
  git(['-c', 'user.email=a@b.c', '-c', 'user.name=t', 'commit', '-qm', 'init'])

  const seen = []
  const ctx = {
    subagents: {
      startActivation(options) {
        const label = String(options.label ?? '')
        seen.push(label)
        const isBuild = label.includes('实施')
        const text = label.includes('规划') ? PLAN : isBuild ? BUILD : QA
        return {
          result: (async () => {
            if (isBuild) {
              if (breakBuild) return { stopReason: 'error', diagnostic: '实施段炸了', output: [] }
              await writeFile(join(dir, 'src.txt'), 'hello\nworld\n', 'utf8')
            }
            return { stopReason: 'completed', output: [{ type: 'text', text }] }
          })(),
          dispose: async () => {},
        }
      },
    },
  }

  configure({ deliveryMode, maxRework, watchdogEnabled: false, snapshotEnabled: snapshot })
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

  try {
    const result = await createPipeline(ctx).runPipeline(options)
    const state = JSON.parse(
      (await readFile(join(dir, '.project-flow', 'summary', 'state.json'), 'utf8')).replace(/^\uFEFF/,''),
    )
    return { result, seen, state }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 })
  }
}

// ── assertions 是活的 ───────────────────────────────────

test('判据全过：要求 1/1、判据 1/1', async () => {
  const { result } = await run()
  // 这个场景不配 testCommand（要验的是断言汇总，不是验收强度），
  // 所以按三态验收它是 passed_unverified —— 质检和判据都过了，
  // 但没有外部测试。0.13.7 之前这里会印一个 passed，把两者混为一谈。
  assert.equal(result.outcome, 'passed_unverified')
  assert.equal(result.verification, 'unverified')
  assert.deepEqual(result.assertions.requirements, { total: 1, passed: 1 })
  assert.equal(result.assertions.checks.passed, 1)
  assert.equal(result.assertions.checks.failed, 0)
  assert.equal(result.assertions.verdict, 'PASS')
}, { timeout: 30000 })

test('判据不过：要求 0/1、判据未过 1，模型说 PASS 也翻不了案', async () => {
  const { result } = await run({ checkCmd: 'process.exit(1)' })
  assert.notEqual(result.outcome, 'passed')
  assert.deepEqual(result.assertions.requirements, { total: 1, passed: 0 })
  assert.equal(result.assertions.checks.failed, 1)
  assert.equal(result.assertions.verdict, 'FAIL')
  // 假质检一律回 PASS，这里判 FAIL 说明命令的退出码压过了模型判断
  assert.match(result.verdict, /断言未过/u)
}, { timeout: 30000 })

test('没跑到第 4 阶：assertions 是 null，不是零', async () => {
  // 判据也得不过，否则「实施失败但判据全过」会被 reconcile 复核成成功——
  // 那是 0.11.0 的设计，不是这里的 bug。
  const { result } = await run({ checkCmd: 'process.exit(1)', breakBuild: true })
  assert.equal(result.stage, 3)
  assert.equal(result.assertions, null)
}, { timeout: 30000 })

test('实施没写任何文件、判据却全过——不能算 PASS（2026-12-06 的假通过）', async () => {
  // 完整复现那天的事：codex 连不上，三次全败、零改动；判据是
  // 「文件在且内容对」，而 src.txt 开工前就满足。以前这里会返回 passed，
  // 账单上写「要求 1/1」，证据包里却写着 requirement_met: false。
  const { result } = await run({ breakBuild: true, maxRework: 0, snapshot: true })
  assert.equal(result.outcome, 'blocked', '零改动还判 PASS，就是 12/6 那次')
  assert.equal(result.stage, 3)
  assert.equal(result.assertions, null)
  assert.match(result.issues.join('｜'), /一个文件都没写/u)
}, { timeout: 30000 })

// ── 返工上限 ────────────────────────────────────────────

test('显式传 maxRework: 0 —— 一次都不许返工，立即停', async () => {
  const { result, seen } = await run({ checkCmd: 'process.exit(1)', maxRework: 0 })
  assert.equal(result.outcome, 'stopped')
  assert.equal(result.rework, 0)
  // 实施 + 质检各一次，没有 R2
  assert.equal(seen.filter(label => label.includes('实施')).length, 1)
}, { timeout: 30000 })

test('不传 maxRework —— 退回 settings 里的值，上限照样生效', async () => {
  // 这条是防回归的核心：CLI 那条路就是不传。以前这里会变成
  // `rework > undefined`，永远 false，于是一直返工下去。
  const { result, seen } = await run({ checkCmd: 'process.exit(1)' })
  assert.equal(result.outcome, 'stopped')
  assert.equal(result.rework, 2)
  assert.equal(seen.filter(label => label.includes('实施')).length, 3)
}, { timeout: 30000 })

test('显式传 maxRework: 1 —— 恰好一轮返工', async () => {
  const { result, seen } = await run({ checkCmd: 'process.exit(1)', maxRework: 1 })
  assert.equal(result.outcome, 'stopped')
  assert.equal(result.rework, 1)
  assert.equal(seen.filter(label => label.includes('实施')).length, 2)
}, { timeout: 30000 })

// ── 轮次编号 ────────────────────────────────────────────

test('resume 回来 round 继续往上数，不会几条全记成同一轮', async () => {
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
}, { timeout: 30000 })