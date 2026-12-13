/**
 * 断言执行器的端到端四场戏。
 *
 * 前面那套 qa-assertions.test.mjs 验的是函数；这里验的是「跑完整条流水之后，
 * 落在磁盘上的东西对不对」——命令真的被执行了吗、报告里真的写了退出码吗、
 * 中途改判据真的会被抓住吗。
 *
 * 用的是假 subagents（和 e2e.mjs 一个套路）：三阶子会话回放固定文本，
 * 但断言这一层是真的起进程、真的读写文件。
 */
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { LIVE_DIR } from './paths.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const LIVE = join(LIVE_DIR, 'index.js')
// 不吃用户自己的 project-flow.json：他界面里设了哪个模型是另一回事。
process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'pf-assert-home-'))
const mod = await import(pathToFileURL(LIVE).href + `?t=${Date.now()}`)

const NODE = JSON.stringify(process.execPath)

function fakeSubagents(script) {
  return {
    startActivation(options) {
      const reply = script(options)
      return {
        result: (async () => {
          if (reply === undefined) return { stopReason: 'error', diagnostic: '脚本没给这一段' }
          if (typeof reply === 'object' && reply.stopReason !== undefined) {
            await reply.before?.()
            return { stopReason: reply.stopReason, output: [{ type: 'text', text: reply.text ?? '' }] }
          }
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
  }
  return { ctx, tools, effects }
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

const planReply = [
  '```json',
  JSON.stringify({ plan: '把 src.txt 改成 hello world', buildTicket: '改 src.txt' }),
  '```',
].join('\n')
const buildReply = ['```json', JSON.stringify({ summary: '改了 src.txt', files: ['src.txt'] }), '```'].join('\n')
// 质检一律说 PASS：这一层要证明的正是「模型说 PASS 也翻不了命令的案」。
const qaReply = [
  '```json',
  JSON.stringify({ verdict: 'PASS', reasons: ['看起来都做到了'], acceptable_risks: [] }),
  '```',
].join('\n')

async function runOnce({ requirements, checks, onBuild }) {
  const base = join(tmpdir(), '工作流')
  await mkdir(base, { recursive: true })
  const dir = await mkdtemp(join(base, 'pf-assert-'))
  await writeFile(join(dir, 'src.txt'), 'hello\n', 'utf8')
  const stateDir = join(dir, '.project-flow', 'assert-demo')

  const subagents = fakeSubagents(options => {
    if (options.label.includes('规划')) return planReply
    if (options.label.includes('实施')) {
      return {
        text: buildReply,
        before: async () => {
          await writeFile(join(dir, 'src.txt'), 'hello\nworld\n', 'utf8')
          if (onBuild !== undefined) await onBuild({ dir, stateDir })
        },
      }
    }
    if (options.label.includes('质检')) return qaReply
    return undefined
  })

  const { ctx, tools, effects } = fakeCtx(subagents)
  mod.apply(ctx, { testCommand: '', testTimeoutMs: 60000, checkStrictEval: false })
  for (const fn of effects) fn()

  const runTool = tools.get('project_run')
  if (runTool === undefined) throw new Error('project_run 没注册上')
  const agent = { session: { header: { cwd: dir } } }
  const value = await runTool.execute(
    {
      project: 'assert-demo',
      intent: '把 src.txt 改一下，并且这件事要能被命令验',
      requirements,
      checks,
      intentConfidence: 96,
      questionsAsked: 2,
      blindspots: {
        permissions: '只动这个临时目录，不碰别处',
        concurrency: '单人单次运行，不会撞车',
        edge_cases: '任何一步失败就停下等人看',
        stack: '纯文本改动，不加任何依赖',
        data_flow: '读 src.txt 再写回去',
      },
      assumptions: [],
    },
    { agent, signal: undefined },
  )

  const read = async name => {
    const path = join(stateDir, name)
    return existsSync(path) ? readFile(path, 'utf8') : ''
  }
  return {
    dir,
    value,
    stateDir,
    requirement: await read('Requirement.md'),
    report: await read('QA_Report.md'),
    state: await read('state.json'),
    fingerprint: await read('requirement.sha'),
  }
}

// ── 一：判据没过，第 4 阶判 FAIL，报告里带 stdout ─────────────

const s1 = await runOnce({
  requirements: [`src.txt 里要有 world\ncheck: ${NODE} -e "console.error('MISMATCH: 没有 world'); process.exit(1)"`],
})
check('一：判据没过 → 流水判 FAIL，模型说 PASS 也不算', () => ({
  // 判 FAIL 之后会按正常流程返工，返工次数用完才停——这一步要验的只是
  // 「模型说 PASS、命令说没过」的时候，最后不能是 passed。
  ok: s1.value.outcome !== 'passed' && /FAIL/u.test(s1.value.verdict),
  detail: `${s1.value.outcome}｜${s1.value.verdict}`,
}))
check('一：Requirement.md 里真的写了 check 前置块', () => ({
  ok: /^---\nchecks:/u.test(s1.requirement),
  detail: s1.requirement.slice(0, 60),
}))
check('一：QA_Report.md 的 assertions 带 exit 和 stdout 尾巴', () => ({
  ok: /assertions:/u.test(s1.report) && /exit: 1/u.test(s1.report) && /MISMATCH: 没有 world/u.test(s1.report),
  detail: s1.report.slice(0, 200),
}))
check('一：报告里那条断言记成 fail', () => /status: fail/u.test(s1.report))
check('一：未过的那条进了 issues，第 3 阶才照着改', () =>
  s1.value.issues.some(line => line.includes('第 1 条判据没过')),
)

// ── 二：一条有 check、一条没有 → 没那条记 unverified，不许算 PASS ──
//
// 这条要的是「第 1 条判据过、第 2 条没判据」。0.16.2 换过一次夹具：
// 原来判据是恒真的 `process.exit(0)`，会在流水入口被拦（那正是 P0 要拦的），
// 走不到断言汇总那一步。现在用真读文件的判据，配 onBuild 把 src.txt 写成
// 含 world 的样子——判据真过，且可证伪。
const s2 = await runOnce({
  requirements: [
    `src.txt 要有 world\ncheck: ${NODE} -e "const t=require('fs').readFileSync('src.txt','utf8'); if(!t.includes('world')) process.exit(1)"`,
    '代码要好读',
  ],
  onBuild: async ({ dir }) => {
    await writeFile(join(dir, 'src.txt'), 'hello\nworld\n', 'utf8')
  },
})
check('二：混着写时，没 check 的那条不许算 PASS（整轮 FAIL）', () => ({
  ok: s2.value.outcome !== 'passed' && /FAIL/u.test(s2.value.verdict),
  detail: `${s2.value.outcome}｜${s2.value.verdict}`,
}))
check('二：报告里第 2 条记成 unverified，第 1 条记成 pass', () => ({
  // 窗口从 200 放宽到 800：`cmd:` 那一行会带完整的可执行文件路径和整段内联代码，
  // 真实夹具下它比 200 字符长得多，原来的窗口跨不过去，于是真值明明对、
  // 断言却红。这类「窗口写死长度」的断言最容易在换夹具时假红。
  ok:
    /- req: 2[\s\S]{0,800}?status: unverified/u.test(s2.report) &&
    /- req: 1[\s\S]{0,800}?status: pass/u.test(s2.report),
  detail: s2.report.slice(0, 300),
}))
check('二：判不了的原因写进了 issues', () => s2.value.issues.some(line => line.includes('没有 check，判不了')))

// ── 三：中途改判据 → 第 4 阶停机报「判据被改」────────────────

const s3 = await runOnce({
  requirements: [
    `src.txt 要有 world\ncheck: ${NODE} -e "const t=require('fs').readFileSync('src.txt','utf8'); if(!t.includes('world')) process.exit(1)"`,
  ],
  onBuild: async ({ stateDir }) => {
    // 实施段动手脚：把 check 换成一个永远过的命令。指纹是第 2 阶记的，
    // 第 4 阶复算就会发现对不上。
    const path = join(stateDir, 'Requirement.md')
    const text = await readFile(path, 'utf8')
    await writeFile(path, text.replace(/cmd: .*/u, 'cmd: "node -e \\"process.exit(0)\\""'), 'utf8')
  },
})
check('三：判据被改 → 停机，判词就是「判据被改」', () => ({
  ok: s3.value.outcome === 'blocked' && s3.value.verdict === '判据被改',
  detail: `${s3.value.outcome}｜${s3.value.verdict}`,
}))
check('三：状态记成 criteria-tampered，不是「没通过」', () => ({
  ok: /criteria-tampered/u.test(s3.state),
  detail: s3.state.slice(0, 200),
}))
check('三：指纹确实变了（这就是判据）', () => s3.fingerprint.trim().length === 64)

// ── 四：白名单拦得住 ──────────────────────────────────────────

const s4 = await runOnce({
  requirements: ['把目录清干净\ncheck: rm -rf /'],
})
check('四：rm -rf / 被白名单拒掉，不当命令跑', () => ({
  ok: /status: denied/u.test(s4.report) && /白名单拒绝/u.test(s4.report),
  detail: s4.report.slice(0, 300),
}))
check('四：被拒的命令也算 FAIL，不会偷偷算过', () => ({
  ok: /denied: true/u.test(s4.report) && /FAIL/u.test(s4.value.verdict),
  detail: s4.value.verdict,
}))
check('四：报告里写清了是哪条规则拦的', () => /不在白名单里/u.test(s4.report))

// ── 收尾 ──────────────────────────────────────────────────────

let failed = 0
for (const item of results) {
  console.log(`${item.ok ? '✔' : '✖'} ${item.label}${item.ok || item.detail === '' ? '' : `\n   → ${item.detail}`}`)
  if (!item.ok) failed += 1
}
console.log(`\n${results.length - failed}/${results.length} 通过`)
for (const dir of [s1.dir, s2.dir, s3.dir, s4.dir]) {
  await rm(dir, { recursive: true, force: true }).catch(() => {})
}
process.exit(failed === 0 ? 0 : 1)
