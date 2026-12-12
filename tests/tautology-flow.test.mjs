/**
 * 恒真判据在**流水入口**也被拦住。
 *
 * P0 第 1 条修了两处：
 *   ① `flow init` 不再生成恒真判据（见 tests/p0-fixes.test.mjs）
 *   ② `flow run` 起子会话之前就拦
 *
 * 但 `project_run` 才是主入口。模型给你写
 * `checks: [{ req: 1, check: "true" }]` 的时候，CLI 那道闸根本不在路上——
 * 判据会一路进 `Requirement.md` 的前置块，第 4 阶照着它跑、跑完给 PASS，
 * 而那条要求其实一个字都没验过。
 *
 * 这一套直接从 `createPipeline(...).runPipeline(...)` 进去，验两件事：
 *   · 恒真判据 → 停在**规划段之前**（一个子会话都不起，省钱也省时间）
 *   · 真判据   → 照常往下跑（不能因为加了这道闸就把正常活挡住）
 *
 * 用假的 subagents 桩：这一套验的是「拦不拦」，不是「跑得对不对」，
 * 真起子会话会让这一套变成几分钟、还得配模型。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { LIVE_DIR } from './paths.mjs'

const { createPipeline } = await import(pathToFileURL(join(LIVE_DIR, 'runner', 'pipeline.mjs')).href)

/**
 * 造一个最小项目，跑一次流水，返回「起过哪些子会话」和结果。
 *
 * `checks` 直接透传，这样每条用例只改一个变量。
 */
async function runOnce({ requirements, checks, allowUnverified = false }) {
  const dir = await mkdtemp(join(tmpdir(), 'pf-taut-flow-'))
  const home = await mkdtemp(join(tmpdir(), 'pf-taut-home-'))
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  await mkdir(join(dir, '.project-flow'), { recursive: true })
  await writeFile(join(dir, 'src.txt'), 'hello\n', 'utf8')

  const seen = []
  const ctx = {
    subagents: {
      startActivation(options) {
        seen.push(String(options.label ?? ''))
        return {
          result: (async () => ({
            stopReason: 'completed',
            output: [{ type: 'text', text: '```json\n{"files":["src.txt"]}\n```' }],
          }))(),
          dispose: async () => {},
        }
      },
    },
    usage: () => ({ turns: 0, input: 0, cached: 0, output: 0 }),
  }

  try {
    const result = await createPipeline(ctx).runPipeline({
      cwd: dir,
      project: 'taut',
      intent: '把 src.txt 改成 hello world',
      requirements,
      checks,
      settings: { maxRework: 1, allowUnverified, checkTimeoutMs: 15000, checkStdoutTailChars: 800 },
      mode: 'run',
    })
    const stateDir = join(dir, '.project-flow', 'taut')
    let nextStep = ''
    try {
      nextStep = await readFile(join(stateDir, 'Next_Step.md'), 'utf8')
    } catch {
      nextStep = ''
    }
    // 有没有留下 Requirement.md：它是「判据已经进前置块」的标志
    const requirementWritten = existsSync(join(stateDir, 'Requirement.md'))
    return { result, seen, nextStep, requirementWritten }
  } finally {
    process.env.DSH_HOME = prevHome
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 }).catch(() => {})
    await rm(home, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 }).catch(() => {})
  }
}

test('恒真判据在流水入口就停：一个子会话都不起', async () => {
  const { result, seen, nextStep } = await runOnce({
    requirements: ['src.txt 里要有 world'],
    checks: [{ req: 1, check: 'true' }],
  })
  assert.equal(result.outcome, 'blocked', `应该停机，实际 ${result.outcome}`)
  assert.equal(result.stage, 2, `应该停在规划段（stage 2），实际 ${result.stage}`)
  assert.deepEqual(seen, [], `不该起任何子会话，实际起了：${seen.join('、')}`)
  assert.match(nextStep, /恒真/u, 'Next_Step 要说清是判据恒真')
  assert.match(nextStep, /换成|判据脚本/u, '要给出改法')
})

test('`node -e "process.exit(0)"` 这条也在流水入口被拦', async () => {
  const { result, seen } = await runOnce({
    requirements: ['接口能访问'],
    checks: [{ req: 1, check: 'node -e "process.exit(0)"' }],
  })
  assert.equal(result.outcome, 'blocked')
  assert.deepEqual(seen, [])
})

test('内联判据（`要求 || check: true`）同样被拦', async () => {
  // 内联写法是另一条进入路径：它不经过 checks 数组，由 buildCheckEntries 从
  // requirements 里剥出来。只查 checks 数组会漏掉这一半。
  const { result, seen } = await runOnce({
    requirements: ['src.txt 里要有 world || check: true'],
    checks: [],
  })
  assert.equal(result.outcome, 'blocked', '内联恒真判据没被拦')
  assert.deepEqual(seen, [])
})

test('拦下时没有把 Requirement.md 写出去（判据没进前置块）', async () => {
  const { requirementWritten } = await runOnce({
    requirements: ['接口能访问'],
    checks: [{ req: 1, check: 'echo ok' }],
  })
  assert.equal(requirementWritten, false, '既然停了就不该留 Requirement.md——留着等于把恒真判据定稿成「用户的判据」')
})

test('真判据不会被误拦：照常起子会话往下跑', async () => {
  // `npm test` 这类真判据要放过去。这一条防的是「加了一道闸之后正常活全被挡」，
  // 那种回归比不修还糟。
  const { result, seen } = await runOnce({
    requirements: ['src.txt 里要有 world'],
    checks: [{ req: 1, check: 'node --test x.mjs' }],
  })
  assert.notEqual(result.outcome, 'blocked', `真判据被拦了：${result.outcome}`)
  assert.ok(seen.length > 0, '该起子会话的却没起')
})

test('明确说了这次不验（allowUnverified），恒真判据也放行', async () => {
  // 用户明说「按模型判断算过」时，判据本来就不会被当成验证依据。
  // 这时候再拦，等于把 --allow-unverified 这条出口堵死。
  const { result, seen } = await runOnce({
    requirements: ['src.txt 里要有 world'],
    checks: [{ req: 1, check: 'true' }],
    allowUnverified: true,
  })
  assert.notEqual(result.outcome, 'blocked', 'allowUnverified 下不该因为恒真判据停机')
  assert.ok(seen.length > 0, 'allowUnverified 下应该照常跑')
})
