/**
 * 停止 → 继续：这条链走通没有。
 *
 * 验的是用户真正会做的事：跑到一半按停止，然后让它接着跑，
 * 已经跑过的段不重做。
 *
 * 用的是真插件、真命令处理器、真磁盘状态，只有子会话是假的
 * （`startActivation` 由脚本回放，规划那一阶故意挂住等 abort）。
 */
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { LIVE_DIR } from './paths.mjs'

void dirname
void fileURLToPath
// 以前这里把安装路径写死了。别人下载这个包、或在开发目录里跑，都会
// 悄悄验到「已经装好的旧副本」——看起来全过，其实验的不是手上这份代码。
// 走 paths.mjs 就跟着 PF_LIVE_DIR / 包根走。
const LIVE = join(LIVE_DIR, 'index.js')
// 同上：测试不该受用户 flowGate 影响。strict 时这个目录不在他的工作流根下，
// project_run 会被门控拒掉，然后卡在「等不到：规划开始」。
process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'pf-stop-home-'))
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

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** 等一个条件成立，超时就放弃。 */
async function until(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await sleep(30)
  }
  throw new Error(`等不到：${label}`)
}

/** 假 ctx：工具、命令、subagents 全接住，其余按需给空实现。 */
function fakeCtx(subagents) {
  const tools = new Map()
  const commands = new Map()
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
    inject(names, fn) {
      if (!names.includes('commands')) return
      fn({
        get: key =>
          key === 'commands'
            ? {
                register(definition) {
                  commands.set(definition.name, definition)
                  return () => commands.delete(definition.name)
                },
              }
            : undefined,
        effect: inner => inner(),
      })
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
  return { ctx, tools, commands, effects }
}

// 工作模式只在「工作流」目录里开，所以测试目录必须落在这样一段路径下面
const base = join(tmpdir(), '工作流')
await mkdir(base, { recursive: true })
const dir = await mkdtemp(join(base, 'pf-stop-'))
await writeFile(join(dir, 'src.txt'), 'hello\n', 'utf8')

let planAborted = false
let planEntered = false
let planCalls = 0
const calls = []

const subagents = {
  startActivation(options) {
    calls.push(options.label)
    if (options.label.includes('规划')) {
      planCalls += 1
      if (planCalls === 1) {
        // 第一轮规划故意挂住，等用户按停止
        planEntered = true
        return {
          result: new Promise((resolve, reject) => {
            const signal = options.signal
            if (signal?.aborted === true) {
              planAborted = true
              reject(new Error('aborted'))
              return
            }
            signal?.addEventListener(
              'abort',
              () => {
                planAborted = true
                reject(new Error('aborted'))
              },
              { once: true },
            )
          }),
          dispose: async () => {},
        }
      }
      return {
        result: (async () => ({
          stopReason: 'completed',
          output: [
            { type: 'text', text: '```json\n{"plan":"把 src.txt 改成 hello world","buildTicket":"改 src.txt"}\n```' },
          ],
        }))(),
        dispose: async () => {},
      }
    }
    if (options.label.includes('实施')) {
      return {
        result: (async () => {
          await writeFile(join(dir, 'src.txt'), 'hello\nworld\n', 'utf8')
          return {
            stopReason: 'completed',
            output: [{ type: 'text', text: '```json\n{"summary":"改了 src.txt","files":["src.txt"]}\n```' }],
          }
        })(),
        dispose: async () => {},
      }
    }
    if (options.label.includes('质检')) {
      return {
        result: (async () => ({
          stopReason: 'completed',
          output: [
            { type: 'text', text: '```json\n{"verdict":"PASS","reasons":["ok"],"acceptable_risks":["没测并发"]}\n```' },
          ],
        }))(),
        dispose: async () => {},
      }
    }
    return { result: Promise.resolve({ stopReason: 'error', diagnostic: '没给这一段' }), dispose: async () => {} }
  },
}

const { ctx, tools, commands, effects } = fakeCtx(subagents)
mod.apply(ctx, { testCommand: 'exit 0', testTimeoutMs: 60000 })
for (const fn of effects) fn()

const agent = { session: { header: { cwd: dir } } }
const statePath = join(dir, '.project-flow', 'stop-demo', 'state.json')

check('三个新命令都注册上了', () => {
  // /flow-panel 已下线：它会往会话里追加 command/done，把 JSON 显示到对话框里。
  // 状态栏现在只走 HTTP，不再有这条命令。这里顺手钉住它确实没了。
  const want = ['flow-stop', 'flow-continue']
  const missing = want.filter(name => !commands.has(name))
  const removed = !commands.has('flow-panel')
  return { ok: missing.length === 0 && removed, detail: `缺:${missing.join(',')} flow-panel已下线:${removed}` }
})

// ── 起一轮，跑到规划就停 ────────────────────────────────

const runTool = tools.get('project_run')
const running = runTool.execute(
  {
    project: 'stop-demo',
    intent: '把 src.txt 改一下',
    requirements: ['改成 hello world'],
    // 续跑之后要一路跑到第 4 阶，所以得有真判据：
    // 没有 check 的项目现在默认不判 PASS（会停在 qa-unverified），
    // 那会让这套「停了再续」的测试卡在与它无关的地方。
    checks: [{ req: 1, check: 'git --version', checkExit: 0 }],
    intentConfidence: 96,
    questionsAsked: 2,
    blindspots: {
      permissions: '只动这个临时目录，不碰别处',
      concurrency: '单人单次运行，不会撞车',
      edge_cases: '任何一步失败就停下等人看',
      stack: '纯文本改动，不加任何依赖',
      data_flow: '读 src.txt 再写回去',
    },
    assumptions: ['按 UTF-8'],
  },
  { agent, signal: undefined },
)

await until(() => planEntered, 3000, '规划开始')

// 状态栏数据现在直接从导出函数取，不再绕命令——
// 走命令会把结果写进会话，正是「点一下对话框多一段字」那个毛病。
const panelJson = await mod.panelSnapshot(dir, {}, undefined, 'sess-stop-test')
check('panelSnapshot 能取到状态，且认出在跑', () => {
  const hit = panelJson.projects?.find(item => item.project === 'stop-demo')
  return { ok: hit !== undefined && hit.running === true, detail: JSON.stringify(hit) }
})

const stop = await commands.get('flow-stop').handler({ rawInput: 'stop-demo', agent, signal: undefined })
check('flow-stop 报告已停', () => ({
  ok: stop.kind === 'success' && stop.text.includes('已停'),
  detail: stop.text.slice(0, 120),
}))

const stopped = await running
check('停止后流水正常返回 stopped，不抛错', () => ({
  ok: stopped.outcome === 'stopped',
  detail: `outcome=${stopped.outcome} verdict=${stopped.verdict}`,
}))
check('返回里指明停在第 2 段', () => stopped.stage === 2)
check('提示里给了继续的办法', () => /继续/u.test(stopped.note))
check('子会话确实是被 abort 掉的', () => planAborted === true)

await until(() => existsSync(statePath), 3000, 'state.json 落盘')
const afterStop = JSON.parse(await readFile(statePath, 'utf8'))
check('state.json 记成 stopped', () => ({ ok: afterStop.status === 'stopped', detail: `status=${afterStop.status}` }))
check('state.json 留了 interruptedAt', () => typeof afterStop.interruptedAt === 'string')
check('state.json 的阶段停在 2', () => afterStop.stage === 2)
check(
  '意图和要求还在，不用重问',
  () =>
    typeof afterStop.intent === 'string' &&
    afterStop.intent !== '' &&
    Array.isArray(afterStop.requirements) &&
    afterStop.requirements.length === 1,
)

// ── 继续：从第 2 段接着跑完 ────────────────────────────

const cont = await commands.get('flow-continue').handler({ rawInput: 'stop-demo', agent, signal: undefined })
check('flow-continue 立刻返回，不卡住', () => ({
  ok: cont.kind === 'success' && /从第 2 段/u.test(cont.text),
  detail: cont.text,
}))

await until(
  async () => {
    if (!existsSync(statePath)) return false
    const now = JSON.parse(await readFile(statePath, 'utf8'))
    return now.status === 'passed'
  },
  25000,
  '续跑跑完',
)

const evidencePath = join(dir, '.project-flow', 'stop-demo', 'Completion_Evidence.json')
// state 先写 passed，跑外部测试和落证据包在那之后，所以要多等一会儿
await until(() => existsSync(evidencePath), 15000, '证据包落盘')

const after = JSON.parse(await readFile(statePath, 'utf8'))
check('续跑后走到 passed', () => ({ ok: after.status === 'passed', detail: `status=${after.status}` }))
check('已经跑过的规划段没有重跑', () => ({
  ok: planCalls === 2,
  detail: `规划被调用了 ${planCalls} 次（第一次挂住被停，续跑只调一次）`,
}))
const evidence = existsSync(evidencePath) ? JSON.parse(await readFile(evidencePath, 'utf8')) : undefined
check('证据包也生成了，且测试通过', () => ({
  ok: evidence?.requirement_met === true,
  detail: evidence === undefined ? '没有 Completion_Evidence.json' : `requirement_met=${evidence.requirement_met}`,
}))

const srcNow = await readFile(join(dir, 'src.txt'), 'utf8')
check('实施真的改了文件', () => ({
  ok: srcNow.includes('world'),
  detail: JSON.stringify(srcNow),
}))

// ── 汇总 ────────────────────────────────────────────────

let failed = 0
for (const r of results) {
  console.log(`${r.ok ? '✔' : '✖'} ${r.label}${r.ok || r.detail === '' ? '' : `\n   → ${r.detail}`}`)
  if (!r.ok) failed += 1
}
console.log(`\n${results.length - failed}/${results.length} 通过`)

await rm(dir, { recursive: true, force: true }).catch(() => {})
process.exit(failed === 0 ? 0 : 1)
