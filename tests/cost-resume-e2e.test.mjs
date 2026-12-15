/**
 * 端到端：带着上一次的账单继续跑，state.json 里的 cost 应该是累计值。
 *
 * 这条盯着用户报的那个现象：「问流程账单的时候，只会给我报最后一段时间的账单」。
 * `cost-accumulate.test.mjs` 验的是 `absorb` 本身（纯函数），这里验的是它
 * 真的被流水接上了——不然纯函数再对，账照样归零。
 *
 * 做法：先往 state.json 里放一份「上一轮已经花了」的 cost，然后跑一轮，
 * 看跑完写回去的 cost 是不是把旧账接上了。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { sibling } from './paths.mjs'

process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'pf-cost-home-'))

const { Watchdog } = await import(pathToFileURL(sibling('watchdog.mjs')).href)
const { configure, settingsOf } = await import(pathToFileURL(sibling('config/settings.mjs')).href)
const { createPipeline } = await import(pathToFileURL(sibling('runner/pipeline.mjs')).href)
const { writeContract } = await import(pathToFileURL(sibling('persistence/state.mjs')).href)

const NODE = JSON.stringify(process.execPath)
const wrap = obj => ['```json', JSON.stringify(obj), '```'].join('\n')
const PLAN = wrap({ plan: '改文件', buildTicket: '改文件' })

/** 上一轮留下的账：kimi 规划段，一共 10 万 token。 */
const PREVIOUS_COST = {
  spentUsd: 0.096,
  spentCny: 0.672,
  cnyRate: 7,
  totalTokens: 100000,
  tokens: { input: 80000, output: 20000 },
  breakdown: [
    {
      model: 'kimi-k3.1-pro',
      inputTokens: 80000,
      outputTokens: 20000,
      totalTokens: 100000,
      priceInput: 0.6,
      priceOutput: 2.4,
      estimatedUsd: 0.096,
      estimatedCny: 0.672,
    },
  ],
  byStage: [
    {
      stage: 'plan',
      inputTokens: 80000,
      outputTokens: 20000,
      totalTokens: 100000,
      estimatedUsd: 0.096,
      estimatedCny: 0.672,
      models: [
        {
          model: 'kimi-k3.1-pro',
          inputTokens: 80000,
          outputTokens: 20000,
          estimatedUsd: 0.096,
          estimatedCny: 0.672,
        },
      ],
    },
  ],
}

test(
  '带上一轮的 cost 续跑：写回去的是累计值，不是只剩本轮',
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pf-cost-e2e-'))
    await writeFile(join(dir, 'base.txt'), 'base\n', 'utf8')
    const git = args => execFileSync('git', args, { cwd: dir, stdio: 'ignore' })
    git(['init', '-q'])
    git(['add', '-A'])
    git(['-c', 'user.email=a@b.c', '-c', 'user.name=t', 'commit', '-qm', 'init'])

    const ctx = {
      subagents: {
        startActivation(options) {
          const label = String(options.label ?? '')
          const isBuild = label.includes('实施')
          const text = label.includes('规划')
            ? PLAN
            : isBuild
              ? wrap({ summary: '改完了', files: ['built.txt'] })
              : wrap({ verdict: 'PASS', reasons: ['核过了'], acceptable_risks: [] })
          return {
            result: (async () => {
              if (isBuild) await writeFile(join(dir, 'built.txt'), 'built\n', 'utf8')
              return { stopReason: 'completed', output: [{ type: 'text', text }] }
            })(),
            dispose: async () => {},
          }
        },
      },
    }

    configure({
      deliveryMode: 'safe',
      maxRework: 0,
      watchdogEnabled: false,
      checkStrictEval: false,
      snapshotEnabled: true,
    })

    const stateDir = join(dir, '.project-flow', 'costdemo')
    await mkdir(stateDir, { recursive: true })
    await writeFile(join(stateDir, 'state.json'), JSON.stringify({ cost: PREVIOUS_COST }), 'utf8')
    await writeContract(dir, 'costdemo', { requirements: ['文件要在'], forbidden: [], doneWhen: [] })

    const watchdog = new Watchdog({
      cwd: dir,
      logPath: join(stateDir, 'run.log'),
      settings: {
        maxRepeatErrors: 3,
        silentMsBuild: 600000,
        budgetUsd: 0,
        cnyRate: 7,
        priceTable: JSON.stringify({ 'deepseek-v4.1-flash': { input: 0.14, output: 0.28 } }),
      },
    })

    const checkCmd = "const t=require('fs').readFileSync('built.txt','utf8'); if(!t.includes('built')) process.exit(1)"
    try {
      await createPipeline(ctx).runPipeline({
        cwd: dir,
        project: 'costdemo',
        intent: '改文件',
        requirements: [`文件要在\ncheck: ${NODE} -e "${checkCmd}"`],
        checks: [],
        forbidden: [],
        settings: settingsOf(),
        watchdog,
        mode: 'run',
      })
    } finally {
      watchdog.dispose()
    }

    const state = JSON.parse(await readFile(join(stateDir, 'state.json'), 'utf8'))
    const cost = state.cost
    assert.ok(cost !== undefined, 'state.json 里没有 cost')
    // 累计值必须大于上一轮那笔：说明旧账被接上并且加了这一轮的
    assert.ok(
      cost.spentCny > PREVIOUS_COST.spentCny || cost.totalTokens > PREVIOUS_COST.totalTokens,
      `续跑后 cost 没有累计：上一轮 ${PREVIOUS_COST.totalTokens} token → 现在 ${cost.totalTokens}`,
    )
    // 旧账里那条 plan 还在，这一轮新跑出来的 build 也在
    const stages = Array.isArray(cost.byStage) ? cost.byStage.map(row => row.stage) : []
    assert.ok(stages.includes('plan'), `旧账里的阶段明细丢了：${JSON.stringify(stages)}`)
    assert.ok(stages.includes('build'), `这一轮的阶段账没记上：${JSON.stringify(stages)}`)

    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 })
  },
  { timeout: 90000 },
)
