/**
 * 三件事各自真的发生了没有：
 *
 *   1. 第 4 阶拿得到 git diff，而且里面是真实改动
 *   2. 停下来时给的是「为什么 / 能不能接着跑 / 不管它会怎样」，并且落到 Next_Step.md
 *   3. 盲区确认过一次就记住，下次能沿用（project_context）
 *
 * 用真插件、真快照仓库、真磁盘，只有子会话是假的。
 */
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { LIVE_DIR } from './paths.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const LIVE = join(LIVE_DIR, 'index.js')
// 不读用户自己的运行时配置。以前这里直接 import，于是用户一旦把
// flowGate 调成 strict（只在自己的工作流目录里开工），测试目录立刻不在
// 允许范围内，16 条断言能挂 14 条——看着像代码坏了，其实是配置在起作用。
process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'pf-feedback-home-'))
const mod = await import(pathToFileURL(LIVE).href + `?t=${Date.now()}`)

const results = []
const check = (label, fn) => {
  let ok = false
  let detail = ''
  try {
    const out = fn()
    ok = out === true || (out && out.ok === true)
    detail = out && out.detail ? String(out.detail) : ''
  } catch (error) {
    ok = false
    detail = error.message
  }
  results.push({ label, ok, detail })
}

const BLINDSPOTS = {
  permissions: '只动这个临时目录，不碰别处',
  concurrency: '单人单次运行，不会撞车',
  edge_cases: '任何一步失败就停下等人看',
  stack: '纯文本改动，不加任何依赖',
  data_flow: '读 src.txt 再写回去',
}

const base = join(tmpdir(), '工作流')
await mkdir(base, { recursive: true })

/** 造一个跑批环境；script 决定每一阶怎么回。 */
async function harness(script) {
  const dir = await mkdtemp(join(base, 'pf-fb-'))
  await writeFile(join(dir, 'src.txt'), 'hello\n', 'utf8')
  const prompts = []
  const tools = new Map()
  const effects = []
  const ctx = {
    subagents: {
      startActivation(options) {
        prompts.push({ label: options.label, prompt: options.prompt?.[0]?.text ?? '' })
        const reply = script(options, dir, prompts.length)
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
    },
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
    inject() {},
    get() {
      return undefined
    },
    on() {
      return () => {}
    },
    logger: { info() {}, warn() {}, error() {} },
    root: {},
  }
  mod.apply(ctx, { testCommand: 'exit 0', testTimeoutMs: 60000, stageRetryDelayMs: 0 })
  for (const fn of effects) fn()
  const agent = { session: { header: { cwd: dir } } }
  return { dir, tools, agent, prompts, stateDir: join(dir, '.project-flow', 'demo') }
}

const runArgs = project => ({
  project,
  intent: '把 src.txt 改一下',
  requirements: ['改成 hello world'],
  intentConfidence: 96,
  questionsAsked: 2,
  blindspots: BLINDSPOTS,
  assumptions: ['按 UTF-8 读'],
})

// ── 场景 A：正常跑完，看 diff 和记忆 ────────────────────

const A = await harness(() => undefined)
// 用具体回复覆盖默认脚本
A.tools // 保持引用
const happy = await (async () => {
  const { dir, tools, agent, prompts, stateDir } = await harness((options, workdir) => {
    if (options.label.includes('规划')) {
      return '```json\n{"plan":"把 src.txt 改成 hello world","buildTicket":"在 src.txt 末尾加一行 world"}\n```'
    }
    if (options.label.includes('实施')) {
      return {
        text: '```json\n{"summary":"在 src.txt 加了 world","files":["src.txt"]}\n```',
        before: async () => {
          await writeFile(join(workdir, 'src.txt'), 'hello\nworld\n', 'utf8')
        },
      }
    }
    if (options.label.includes('质检')) {
      return '```json\n{"verdict":"PASS","reasons":["要求 1 做到了"],"acceptable_risks":["没测并发"]}\n```'
    }
    return undefined
  })
  const value = await tools.get('project_run').execute(runArgs('demo'), { agent, signal: undefined })
  return { value, prompts, stateDir, dir, tools, agent }
})()

const qaPrompt = happy.prompts.find(item => item.label.includes('质检'))?.prompt ?? ''
check('第 4 阶的提示词里有 diff 一节', () => ({
  ok: qaPrompt.includes('## 改动（从快照仓库两端算出来的 git diff）'),
  detail: qaPrompt.slice(-300),
}))
check('diff 里是真实改动，不是自述', () => ({
  ok: qaPrompt.includes('+world') && qaPrompt.includes('src.txt'),
  detail: qaPrompt.slice(-400),
}))
check('质检规则里写明 diff 高于自述', () => qaPrompt.includes('diff 是事实，自述是说法'))

const contextPath = join(happy.stateDir, '..', 'context.json')
check('盲区确认后被记住', () => existsSync(contextPath))
const remembered = existsSync(contextPath) ? JSON.parse(await readFile(contextPath, 'utf8')) : undefined
check('记住的内容是那五格', () => ({
  ok: remembered?.blindspots?.permissions === BLINDSPOTS.permissions,
  detail: JSON.stringify(remembered?.blindspots ?? null).slice(0, 200),
}))
check('假设也记住了', () => Array.isArray(remembered?.assumptions) && remembered.assumptions[0] === '按 UTF-8 读')

const contextTool = happy.tools.get('project_context')
check('project_context 工具注册上了', () => typeof contextTool?.execute === 'function')
const ctxOut = await contextTool.execute({}, { agent: happy.agent })
check('project_context 报告找到了，并带出五格', () => ({
  ok:
    ctxOut.found === true &&
    ctxOut.line.includes(BLINDSPOTS.permissions) &&
    ctxOut.line.includes('权限') &&
    ctxOut.line.includes('数据流向'),
  detail: ctxOut.line.slice(0, 300),
}))
check('project_context 明确说「能沿用就沿用」', () => ctxOut.line.includes('能沿用的照原样交上去'))

// ── 场景 B：规划连挂，看停机说明 ────────────────────────

const B = await harness(options => {
  if (options.label.includes('规划')) return undefined // 每试都失败
  return '```json\n{"verdict":"PASS","reasons":[],"acceptable_risks":[]}\n```'
})
const failed = await B.tools.get('project_run').execute(runArgs('broken'), { agent: B.agent, signal: undefined })
check('规划连挂时返回 blocked', () => ({ ok: failed.outcome === 'blocked', detail: failed.outcome }))
check('说明里有「为什么停」', () => failed.note.includes('为什么停'))
check('说明里有「能不能接着跑」', () => failed.note.includes('能不能接着跑'))
check('说明里有「不管它会怎样」', () => failed.note.includes('不管它会怎样'))
check('说明里点明是规划这一阶', () => failed.note.includes('第 2 阶'))

// 这一轮的项目叫 broken，不是 harness 里那个默认的 demo
const nextStepPath = join(B.dir, '.project-flow', 'broken', 'Next_Step.md')
check('Next_Step.md 落盘了', () => existsSync(nextStepPath))
const nextStep = existsSync(nextStepPath) ? await readFile(nextStepPath, 'utf8') : ''
check('Next_Step.md 内容是那份说明', () => ({
  ok: nextStep.includes('为什么停') && nextStep.includes('不管它会怎样'),
  detail: nextStep.slice(0, 200),
}))

// ── 汇总 ────────────────────────────────────────────────

let failedCount = 0
for (const r of results) {
  console.log(`${r.ok ? '✔' : '✖'} ${r.label}${r.ok || r.detail === '' ? '' : `\n   → ${r.detail}`}`)
  if (!r.ok) failedCount += 1
}
console.log(`\n${results.length - failedCount}/${results.length} 通过`)

for (const dir of [A.dir, happy.dir, B.dir]) {
  await rm(dir, { recursive: true, force: true }).catch(() => {})
}
process.exit(failedCount === 0 ? 0 : 1)
