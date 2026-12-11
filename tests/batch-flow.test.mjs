/**
 * 分批实施跑一遍真流水：分不分、怎么分、某一批撑爆上下文怎么办。
 *
 * `build-batch.test.mjs` 测的是纯函数（怎么收拾清单、怎么劈半）。这一套要
 * 验的是另一件事：**流水真的照那份清单跑了吗**。
 *
 * 用假宿主（`subagents.startActivation` 回放固定文本）跑真实四阶。三个场景：
 *
 *   1. 文件少 → 不分批 → 实施段只起一次子会话。这条是防回归：分批的代码
 *      加进来之后，小活也必须还是「一次子会话」，不能被门槛算错而多起几次。
 *   2. 文件过门槛 + 规划段给了清单 → 一批一个子会话 → 台账里每批一个 batchId。
 *   3. 某一批撑爆上下文 + 这一批两个文件 → 劈成两半接着做完，不整轮作废。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { LIVE_DIR } from './paths.mjs'

process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'pf-batch-home-'))

const mod = await import(pathToFileURL(join(LIVE_DIR, 'index.js')).href + `?t=${Date.now()}`)
const { readLedger } = await import(pathToFileURL(join(LIVE_DIR, 'rollback/ledger.mjs')).href + `?t=${Date.now()}`)

const wrap = obj => ['```json', JSON.stringify(obj), '```'].join('\n')
const PASS_CHECK = [{ req: 1, check: 'git --version', checkExit: 0 }]
/** 超过 BATCH_FILE_THRESHOLD（15）的最小文件数。 */
const MANY = 16
const manyFiles = Array.from({ length: MANY }, (_, i) => `m${i}.ts`)

/**
 * 起一次完整流水。
 *
 * `onBuild(label, dir)` 决定这一批实施段到底干了什么，返回 `undefined` 时用
 * `buildReply(label)` 当它的文本输出；返回 `{ stopReason, diagnostic }` 就
 * 当作这一批没跑完（超限测试靠这个）。
 */
async function runFlow({ planFiles, planBatches, buildReply, onBuild, testCommand = '', snapshot = false }) {
  const base = join(tmpdir(), '工作流')
  const dir = await mkdtemp(join(base, 'pf-batch-'))
  const seed = Array.isArray(planFiles) && planFiles.length > 0 ? planFiles : ['a.ts', 'b.ts', 'c.ts']
  for (const name of seed) await writeFile(join(dir, name), 'old\n', 'utf8')

  const calls = []
  const subagents = {
    startActivation(options) {
      const label = String(options.label ?? '')
      calls.push(label)
      // `result` 必须**是**一个 promise（e2e.mjs 里就是这么用的），
      // 不是返回 promise 的函数——写成函数的话 runStage 会拿到 undefined，
      // 三阶全报「没给原因」。
      if (label.includes('规划')) {
        const payload = { plan: '按批改', buildTicket: '按批改这些文件', files: planFiles }
        if (planBatches !== undefined) payload.batches = planBatches
        return {
          result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: wrap(payload) }] }),
          dispose: async () => {},
        }
      }
      if (label.includes('实施')) {
        return {
          result: (async () => {
            const out = await onBuild(label, dir)
            if (out !== undefined && out.stopReason !== undefined) {
              return { stopReason: out.stopReason, ...(out.diagnostic ? { diagnostic: out.diagnostic } : {}) }
            }
            return { stopReason: 'completed', output: [{ type: 'text', text: out ?? buildReply(label) }] }
          })(),
          dispose: async () => {},
        }
      }
      return {
        result: Promise.resolve({
          stopReason: 'completed',
          output: [{ type: 'text', text: wrap({ verdict: 'PASS', reasons: [], acceptable_risks: [] }) }],
        }),
        dispose: async () => {},
      }
    },
  }
  const tools = new Map()
  const effects = []
  const ctx = {
    subagents,
    tools: {
      register(tool) {
        tools.set(tool.name, tool)
        return () => tools.delete(tool.name)
      },
    },
    systemPrompt: { section: () => () => {}, getSectionOrder: () => 2800 },
    effect: fn => effects.push(fn),
    inject: (_names, fn) => fn({ get: () => undefined, effect: () => {} }),
    get: () => undefined,
    on: () => () => {},
    logger: { info() {}, warn() {}, error() {} },
    root: {},
  }
  // 快照与守护器都关掉：这一套验的是「分了几批、每批写了什么」，不是它们。
  // 开着的话每个临时目录都要先 git init，测试时间和噪音都不值得；
  // 守护器开着还会因为假宿主不发心跳而误判，把一次实施当成三次重试。
  mod.apply(ctx, {
    testCommand,
    testTimeoutMs: 30000,
    snapshotEnabled: snapshot,
    watchdogEnabled: false,
  })
  for (const fn of effects) fn()
  const tool = tools.get('project_run')
  const value = await tool.execute(
    {
      project: 'batch-demo',
      intent: '把这些文件都改一下',
      requirements: ['文件都改过'],
      checks: PASS_CHECK,
      intentConfidence: 96,
      questionsAsked: 2,
      blindspots: {
        permissions: '只动这个临时目录里的 m*.ts，不碰工作区以外任何路径',
        concurrency: '单人单次运行，同一时刻只有一个流水在跑，不会撞车',
        edge_cases: '任何一批失败就停在原地交人，不自动重试下一批',
        stack: '仓库里只有纯文本文件，不加任何依赖也不需要编译',
        data_flow: '读 m*.ts 原内容，追加一行写回去，不经过第三方存储',
      },
      assumptions: [],
    },
    { agent: { session: { header: { cwd: dir } } }, signal: undefined },
  )
  const ledgerFile = join(dir, '.project-flow', 'batch-demo', 'ledger', 'patch-ledger.jsonl')
  const ledger = existsSync(ledgerFile) ? readLedger(dir, 'batch-demo') : []
  const state = JSON.parse(await readFile(join(dir, '.project-flow', 'batch-demo', 'state.json'), 'utf8'))
  const plan = await readFile(join(dir, '.project-flow', 'batch-demo', 'Plan.md'), 'utf8').catch(() => '')
  // logLine 写的是 run.log；Execution_Log.md 是产物，两回事。
  const log = await readFile(join(dir, '.project-flow', 'batch-demo', 'run.log'), 'utf8').catch(() => '')
  return { dir, value, calls, ledger, state, plan, log }
}

/** 从 `… 第2批` 里取出批号。 */
const batchNoOf = label => /第(\S+?)批/u.exec(label)?.[1] ?? ''

const cleanup = run => rm(run.dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 })

// ── 场景 1：文件少，不分批 ────────────────────────────────

test(
  '文件少的时候不分批：实施段只起一次子会话',
  async () => {
    // 这条是防回归。分批的代码加进来之后，小活也必须还是「一次子会话」——
    // 门槛算错（比如把 0 当成超过阈值）会让每件小事都变成三次调用。
    const run = await runFlow({
      planFiles: ['a.ts', 'b.ts', 'c.ts'],
      buildReply: () => wrap({ summary: '都改了', files: ['a.ts', 'b.ts', 'c.ts'] }),
      onBuild: async (_label, dir) => {
        for (const name of ['a.ts', 'b.ts', 'c.ts']) await writeFile(join(dir, name), 'new\n', 'utf8')
        return undefined
      },
    }).catch(error => ({ error }))
    if (run.error !== undefined) throw run.error
    try {
      const builds = run.calls.filter(label => label.includes('实施'))
      assert.equal(builds.length, 1, `三个文件却起了 ${builds.length} 次实施：${builds.join(' / ')}`)
      assert.equal((run.state.batches ?? []).length, 0, '三个文件不该分批')
      assert.equal(run.value.outcome, 'passed', `结论不是 passed：${run.value.outcome}｜${run.value.verdict}`)
    } finally {
      await cleanup(run)
    }
  },
  { timeout: 90000 },
)

// ── 场景 2：过门槛，分三批 ────────────────────────────────

test(
  `文件超过门槛（${MANY} 个）+ 规划段给清单：一批一个子会话，各写各的文件`,
  async () => {
    const groups = [manyFiles.slice(0, 6), manyFiles.slice(6, 11), manyFiles.slice(11)]
    const run = await runFlow({
      planFiles: manyFiles,
      planBatches: groups.map(files => ({ files, verify: '' })),
      buildReply: label => {
        const index = Number(batchNoOf(label)) - 1
        const files = groups[index] ?? groups[0]
        return wrap({ summary: `改了 ${files.length} 个`, files })
      },
      onBuild: async (label, dir) => {
        const index = Number(batchNoOf(label)) - 1
        const files = groups[index] ?? groups[0]
        for (const name of files) await writeFile(join(dir, name), `${name} 改过\n`, 'utf8')
        return undefined
      },
    }).catch(error => ({ error }))
    if (run.error !== undefined) throw run.error
    try {
      const builds = run.calls.filter(label => label.includes('实施'))
      assert.equal(builds.length, 3, `该分三批，实际起了 ${builds.length} 次：${builds.join(' / ')}`)
      // 台账里每批一个 batchId，这才让「只撤第 2 批」成为可能。
      const batchIds = [...new Set(run.ledger.map(entry => entry.batchId))]
      assert.equal(batchIds.length, 3, `台账里该有三个批次，实际：${batchIds.join(' / ')}`)
      assert.ok(
        batchIds.every(id => /-B\d+$/u.test(id)),
        `batchId 要带 -B{n} 才精确得到批，实际：${batchIds.join(' / ')}`,
      )
      // 每一批的条目只覆盖那一批的文件，没有串。
      for (const entry of run.ledger) {
        const batchNo = Number(/-B(\d+)$/u.exec(entry.batchId)?.[1] ?? 0)
        const allowed = groups[batchNo - 1] ?? []
        assert.ok(
          allowed.includes(entry.path),
          `${entry.path} 被记进了第 ${batchNo} 批，但那批只该动 ${allowed.join('、')}`,
        )
      }
      assert.equal(run.value.outcome, 'passed', `结论不是 passed：${run.value.outcome}｜${run.value.verdict}`)
      // 分批清单要落进 Plan.md：实施段读文件，不读内存。
      assert.match(run.plan, /## 分批实施/u, 'Plan.md 里没有分批那一节，实施段看不到清单')
    } finally {
      await cleanup(run)
    }
  },
  { timeout: 120000 },
)

// ── 场景 3：某一批撑爆上下文，劈成两半 ────────────────────

test(
  '某一批撑爆上下文：撤掉这一批、劈成两半重做，最后仍然跑完',
  async () => {
    // 16 个文件分两批，第二批 8 个。让第二批第一次就报超限——
    // 修完之后它应该劈成 2a / 2b 两半，各自做成。
    const groups = [manyFiles.slice(0, 8), manyFiles.slice(8)]
    let overflowCount = 0
    const run = await runFlow({
      planFiles: manyFiles,
      planBatches: groups.map(files => ({ files, verify: '' })),
      // 这个场景必须开快照：劈批的前提是「这一批开工前那张快照还在」，
      // 没有它就撤不回半拉子的写入，也就不该劈（那种情况停机交人才对）。
      snapshot: true,
      buildReply: label => {
        const no = batchNoOf(label)
        const key = Number.parseInt(no, 10) - 1
        const files = no.endsWith('b') ? groups[1].slice(4) : no.endsWith('a') ? groups[1].slice(0, 4) : groups[key]
        return wrap({ summary: `改了 ${files.length} 个`, files })
      },
      onBuild: async (label, dir) => {
        const no = batchNoOf(label)
        // 第 2 批的超限要报**两次**：第一次是原 prompt，第二次是 stage.mjs
        // 按 M1 Batch 03 做的「精简一次重试」。两次都超限，runStage 才会
        // 以 stopReason=context_overflow 退出——那才是值得劈批的那种失败。
        if (no === '2' && overflowCount < 2) {
          overflowCount += 1
          // 第一次超限时文件已经被改过一部分（真实世界里模型是写着写着才撞上限）
          await writeFile(join(dir, groups[1][0]), '半拉子\n', 'utf8')
          return {
            stopReason: 'error',
            diagnostic: 'context_length_exceeded: maximum context length is 200000 tokens, the input was 320000',
          }
        }
        const key = no.endsWith('b')
          ? groups[1].slice(4)
          : no.endsWith('a')
            ? groups[1].slice(0, 4)
            : groups[Number.parseInt(no, 10) - 1]
        for (const name of key ?? groups[0]) await writeFile(join(dir, name), `${name} 改过\n`, 'utf8')
        return undefined
      },
    }).catch(error => ({ error }))
    if (run.error !== undefined) throw run.error
    try {
      const builds = run.calls.filter(label => label.includes('实施'))
      assert.ok(overflowCount > 0, '超限那一次没触发，这个场景没验到东西')
      assert.ok(
        builds.some(label => label.includes('第2a批')),
        `该劈出 2a，实际标签：${builds.join(' / ')}`,
      )
      assert.ok(
        builds.some(label => label.includes('第2b批')),
        `该劈出 2b，实际标签：${builds.join(' / ')}`,
      )
      assert.equal(run.value.outcome, 'passed', `劈完之后该跑完，实际 ${run.value.outcome}｜${run.value.verdict}`)
      assert.match(run.log, /劈成/u, `日志里要看得到劈批这件事：${run.log.slice(-500)}`)
    } finally {
      await cleanup(run)
    }
  },
  { timeout: 120000 },
)
