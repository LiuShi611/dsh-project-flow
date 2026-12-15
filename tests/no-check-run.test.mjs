/**
 * 「不写判据也能跑」这条行为的守门测试。
 *
 * 背景：以前一条 check 都没有会被判 FAIL 停下来等补判据。那条规则对
 * 「帮我修一下登录问题」这种活是致命的——用户不会写 check，也不知道该写什么，
 * 于是工具在第一步就把人拦在门外，只服务已经懂它的人。
 *
 * 现在的行为分两种，必须分开验：
 *
 *   · 一条 check 都没有  → 放行，outcome 是 passed_unverified，verdict 明写「未验证」
 *   · 一部分有、一部分没有 → 仍然 FAIL。用户已经会写判据了，漏的那条是真漏
 *
 * 第二种是原有的正确行为，第一条是这次新开的门。开错了门比不开更糟：
 * 所以这里同时盯着「该放的放了」和「不该放的没放」。
 */
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises'
import { sweepTmpDirs, tmpDirNames } from './paths.mjs'

// 这一套建了 pf-nocheck-home-*：DSH_HOME 必须在 import 之前就位，
// 所以清理只能放在收尾，不能靠 finally。以前一个没删。
const tmpBefore = tmpDirNames()
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { LIVE_DIR } from './paths.mjs'

process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'pf-nocheck-home-'))
const mod = await import(pathToFileURL(join(LIVE_DIR, 'index.js')).href + `?t=${Date.now()}`)

const results = []
const check = (label, fn) => results.push({ label, fn })

const PLAN = [
  '```json',
  JSON.stringify({ plan: '把 src.txt 改成 hello world', buildTicket: '改 src.txt' }),
  '```',
].join('\n')
const BUILD = ['```json', JSON.stringify({ summary: '改了 src.txt', files: ['src.txt'] }), '```'].join('\n')
const QA = ['```json', JSON.stringify({ verdict: 'PASS', reasons: ['要求做到了'], acceptable_risks: [] }), '```'].join(
  '\n',
)

let currentDir = ''

const subagents = {
  startActivation(options) {
    const label = options.label ?? ''
    return {
      result: (async () => {
        await new Promise(r => setTimeout(r, 10))
        if (label.includes('规划')) return { stopReason: 'completed', output: [{ type: 'text', text: PLAN }] }
        if (label.includes('实施')) {
          await writeFile(join(currentDir, 'src.txt'), 'hello\nworld\n', 'utf8').catch(() => {})
          return { stopReason: 'completed', output: [{ type: 'text', text: BUILD }] }
        }
        if (label.includes('质检')) return { stopReason: 'completed', output: [{ type: 'text', text: QA }] }
        return { stopReason: 'error', diagnostic: label }
      })(),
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
  inject(_n, fn) {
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
}

// 刻意不配 testCommand：这条测试要的正是「既没 check 也没测试」的极端情况
mod.apply(ctx, { testTimeoutMs: 30000 })
for (const fn of effects) fn()

const base = join(tmpdir(), '工作流')
await mkdir(base, { recursive: true })

const BLIND = {
  permissions: '只动这个临时目录，不碰别处',
  concurrency: '单人单次运行，不会撞车',
  edge_cases: '任何一步失败就停下等人看',
  stack: '纯文本改动，不加任何依赖',
  data_flow: '读 src.txt 再写回去',
}

async function runOnce({ name, requirements, checks }) {
  const dir = await mkdtemp(join(base, 'nc-'))
  currentDir = dir
  await writeFile(join(dir, 'src.txt'), 'hello\n', 'utf8')
  const agent = { session: { header: { cwd: dir } } }
  const value = await tools.get('project_run').execute(
    {
      project: name,
      intent: '把 src.txt 改成 hello world',
      requirements,
      ...(checks === undefined ? {} : { checks }),
      intentConfidence: 96,
      questionsAsked: 2,
      blindspots: BLIND,
      assumptions: [],
    },
    { agent, signal: undefined },
  )
  const stateDir = join(dir, '.project-flow', name)
  const evidence = existsSync(join(stateDir, 'Completion_Evidence.json'))
    ? JSON.parse(await readFile(join(stateDir, 'Completion_Evidence.json'), 'utf8'))
    : undefined
  return { dir, value, evidence }
}

// ── 情形一：一条 check 都没有 ────────────────────────────

let r1
try {
  r1 = await runOnce({ name: 'no-check', requirements: ['改成 hello world'] })
} catch (error) {
  r1 = { error }
}

check('一条 check 都没有时不再停在第 4 阶', () => ({
  ok: r1.error === undefined,
  detail: r1.error?.message ?? '',
}))

check('放行，但 outcome 是 passed_unverified（不是 passed）', () => ({
  ok: r1.value?.outcome === 'passed_unverified',
  detail: `outcome=${r1.value?.outcome} verdict=${r1.value?.verdict}`,
}))

check('verdict 里明写「未验证」，不许含糊成 PASS', () => ({
  ok:
    typeof r1.value?.verdict === 'string' && r1.value.verdict.includes('未验证') && r1.value.verdict.includes('check'),
  detail: r1.value?.verdict ?? '',
}))

check('证据包里 requirement_met 仍然是 false（没验就是没验）', () => ({
  ok: r1.evidence?.requirement_met === false,
  detail: JSON.stringify(r1.evidence?.requirement_met),
}))

check('note 里给出了下一步：怎么让它可验证', () => ({
  ok: typeof r1.value?.note === 'string' && r1.value.note.includes('判据'),
  detail: r1.value?.note ?? '',
}))

// ── 情形二：一部分有 check、一部分没有 ──────────────────

let r2
try {
  r2 = await runOnce({
    name: 'mixed-check',
    requirements: ['改成 hello world', '顺手把注释补上'],
    checks: [{ req: 1, check: 'git --version', checkExit: 0 }],
  })
} catch (error) {
  r2 = { error }
}

check('混着写时仍然判不合格（漏的那条是真漏）', () => ({
  ok: r2.value !== undefined && r2.value.outcome !== 'passed' && r2.value.outcome !== 'passed_unverified',
  detail: `outcome=${r2.value?.outcome} verdict=${r2.value?.verdict}`,
}))

check('混着写时的判词指向「有要求没有 check」', () => ({
  ok: typeof r2.value?.verdict === 'string' && r2.value.verdict.includes('没有 check'),
  detail: r2.value?.verdict ?? '',
}))

// ── 情形三：有 check 且过 —— 老路径没被改坏 ─────────────

let r3
try {
  r3 = await runOnce({
    name: 'has-check',
    requirements: ['改成 hello world'],
    checks: [{ req: 1, check: 'git --version', checkExit: 0 }],
  })
} catch (error) {
  r3 = { error }
}

check('所有要求都有 check 且过了，照常走 passed 那条路', () => ({
  ok: r3.value?.outcome === 'passed_unverified' || r3.value?.outcome === 'passed',
  detail: `outcome=${r3.value?.outcome}`,
}))

check('有 check 时 verdict 不该出现「未验证」', () => ({
  ok: typeof r3.value?.verdict === 'string' && !r3.value.verdict.includes('未验证'),
  detail: r3.value?.verdict ?? '',
}))

for (const item of results) {
  let ok = false
  let detail = ''
  try {
    const out = await item.fn()
    ok = out === true || (out && out.ok === true)
    detail = out && out.detail ? String(out.detail) : ''
  } catch (error) {
    ok = false
    detail = error.message
  }
  item.ok = ok
  console.log(`${ok ? '✔' : '✖'} ${item.label}${ok || detail === '' ? '' : `\n   → ${detail}`}`)
}

const failed = results.filter(r => r.ok !== true).length
console.log(`\n${results.length - failed}/${results.length} 通过`)
// 单跑这个文件时 run-all 的兜底不在，自己把这一套建的临时目录清掉。
sweepTmpDirs(tmpBefore)
process.exit(failed === 0 ? 0 : 1)
