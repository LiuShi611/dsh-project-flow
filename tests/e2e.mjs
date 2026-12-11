/**
 * 端到端：真跑一遍四阶流水，看证据包是不是真的落盘、字段是不是真的对。
 *
 * 前面那些套件验的是「函数对不对」，这个验的是「整条链路通不通」：
 * apply → project_run → 三阶子会话（假）→ 质检 PASS → 跑测试命令 → 写 JSON。
 *
 * 用一个临时目录当工作区，一个假 subagents 服务，回放固定文本。
 */
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { LIVE_DIR } from './paths.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const LIVE = join(LIVE_DIR, 'index.js')
// 测试不读用户自己的运行时配置（~/.dsh/project-flow.json）：
// 他在界面上设了哪三个模型是他的事，不该让这里的断言红得莫名其妙。
process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'pf-e2e-home-'))
const mod = await import(pathToFileURL(LIVE).href + `?t=${Date.now()}`)

// ── 假 subagents：按 label 回放固定文本 ──────────────────

const calls = []
function fakeSubagents(script) {
  return {
    startActivation(options) {
      // 记下这条 activation 到底带了没带模型覆盖：回退逻辑测的就是这个。
      calls.push({ label: options.label, provider: options.provider, model: options.agentOptions?.model })
      const reply = script(options)
      return {
        // reply 可以是字符串，也可以是 { text, before } —— before 在返回前执行，
        // 用来模拟实施段真的动了文件。也可以是 { stopReason: 'error' }，
        // 用来模拟「模型不存在」那种起得来、但一起来就报错且一个字不吐的情况。
        result: (async () => {
          if (reply === undefined) return { stopReason: 'error', diagnostic: '脚本没给这一段' }
          if (typeof reply === 'object' && reply.stopReason !== undefined) {
            await reply.before?.()
            // 故意不带 diagnostic：真实世界里模型不存在就是这个样子
            return reply.stopReason === 'completed'
              ? { stopReason: 'completed', output: [{ type: 'text', text: reply.text ?? '' }] }
              : { stopReason: reply.stopReason }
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

// ── 假 ctx ────────────────────────────────────────────────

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

// ── 断言收集 ──────────────────────────────────────────────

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

const scriptFor =
  (opts = {}) =>
  () =>
    undefined // 不用

// ── 起一个完整的跑批 ──────────────────────────────────────

// 默认给一条真判据。
//
// 以前这里的场景一条 check 都不传，靠「没有判据就退回模型判断」跑通。
// 0.13.7 把那个宽松默认关掉之后，这些场景全部停在第 4 阶——那正是新行为该有的
// 样子，所以这里补上判据，让每个场景验它本来就该验的那件事；「没有判据会怎样」
// 单独开一个场景（场景 7）去验。
const PASS_CHECK = [{ req: 1, check: 'git --version', checkExit: 0 }]

async function runOnce({
  testCommand,
  qaExtra = '',
  files = [],
  cnyRate = undefined,
  routes = {},
  checks = PASS_CHECK,
  allowUnverified = undefined,
}) {
  // 工作模式只在「工作流」目录里开，所以测试目录必须落在这样一段路径下面
  const base = join(tmpdir(), '工作流')
  await mkdir(base, { recursive: true })
  const dir = await mkdtemp(join(base, 'pf-e2e-'))
  await writeFile(join(dir, 'src.txt'), 'hello\n', 'utf8')

  const planReply = [
    '```json',
    JSON.stringify({ plan: '把 src.txt 改成 hello world', buildTicket: '改 src.txt' }),
    '```',
  ].join('\n')
  const buildReply = ['```json', JSON.stringify({ summary: '改了 src.txt', files: ['src.txt'] }), '```'].join('\n')
  const qaReply = [
    '```json',
    JSON.stringify({
      verdict: 'PASS',
      reasons: ['要求都做到了'],
      acceptable_risks: ['没测并发场景，够用'],
    }),
    '```',
    qaExtra,
  ].join('\n')

  const subagents = fakeSubagents(options => {
    // 模拟「这个 profile 里没有这个模型」：起得来，但一起来就报错、一个字不吐
    if (options.agentOptions?.model === 'ghost-model') return { stopReason: 'error' }
    if (options.label.includes('规划')) return planReply
    if (options.label.includes('实施')) {
      // 真的改一下文件，否则快照比对拿不到任何变更，files_modified 永远是空的
      return {
        text: buildReply,
        before: async () => {
          await writeFile(join(dir, 'src.txt'), 'hello\nworld\n', 'utf8')
        },
      }
    }
    if (options.label.includes('质检')) return qaReply
    return undefined
  })

  const { ctx, tools, effects } = fakeCtx(subagents)
  // calls 是模块级的，多个场景会互相污染；只取这次跑出来的那一段
  const callStart = calls.length
  const config = {
    ...(cnyRate === undefined ? {} : { cnyRate }),
    ...routes,
    testCommand: testCommand ?? '',
    testTimeoutMs: 60000,
    ...(allowUnverified === undefined ? {} : { allowUnverified }),
  }
  mod.apply(ctx, config)
  for (const fn of effects) fn()

  const runTool = tools.get('project_run')
  if (runTool === undefined) throw new Error('project_run 没注册上')

  const agent = { session: { header: { cwd: dir } } }
  const value = await runTool.execute(
    {
      project: 'e2e-demo',
      intent: '把 src.txt 改一下',
      requirements: ['改成 hello world'],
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
      assumptions: ['按默认编码 UTF-8'],
    },
    { agent, signal: undefined },
  )

  const stateDir = join(dir, '.project-flow', 'e2e-demo')
  const evidencePath = join(stateDir, 'Completion_Evidence.json')
  const evidence = existsSync(evidencePath) ? JSON.parse(await readFile(evidencePath, 'utf8')) : undefined
  const files2 = await readdir(stateDir).catch(() => [])
  return { dir, value, evidence, evidencePath, stateDir, files: files2, calls: calls.slice(callStart), tools }
}

// ── 场景 1：配了测试命令，且通过 ──────────────────────────

let r1
try {
  r1 = await runOnce({ testCommand: 'exit 0' })
} catch (error) {
  console.log('场景 1 直接抛了：', error.stack)
  process.exit(1)
}

check('流水跑完并返回 passed', () => r1.value.outcome === 'passed')
check('证据包真的落盘了', () => existsSync(r1.evidencePath))
check('五个必填字段都在', () => {
  const bag = ['requirement_met', 'cost_incurred', 'retry_count', 'files_modified', 'remaining_risks']
  const miss = bag.filter(k => r1.evidence?.[k] === undefined)
  return { ok: miss.length === 0, detail: miss.join(',') }
})
check('requirement_met 是 true（exit 0）', () => r1.evidence?.requirement_met === true)
check('exit_code 记成 0', () => r1.evidence?.requirement_source?.exit_code === 0)
check('remaining_risks 收进了质检给的风险', () => r1.evidence?.remaining_risks?.some(x => x.includes('并发')))
check('remaining_risks 也收进了 assumptions', () => r1.evidence?.remaining_risks?.some(x => x.includes('UTF-8')))
check('files_modified 里有 src.txt', () => r1.evidence?.files_modified?.some(f => f.path === 'src.txt'))
check('files_modified 的行数来自 git（不是 null）', () => {
  const hit = r1.evidence?.files_modified?.find(f => f.path === 'src.txt')
  return { ok: hit !== undefined && typeof hit.added_lines === 'number', detail: JSON.stringify(hit) }
})
check('context.started_at 不是 null', () => r1.evidence?.context?.started_at !== null)
check('cost_incurred 有 method 说明', () => typeof r1.evidence?.cost_incurred?.method === 'string')
check('返回值带了 evidence 路径', () => typeof r1.value.evidence === 'string' && r1.value.evidence !== '')
check('evidenceDigest 不是空', () => typeof r1.value.evidenceDigest === 'string' && r1.value.evidenceDigest !== '')
// 账单那行「改动文件」用这个数，跟证据包的 files_modified 同源。
// 以前 CLI 自己跑 git status，会把开跑之前就没提交的改动算进去。
check('返回值带上这轮改了几个文件（账单用这个数）', () => r1.value.filesChanged === 1)

// ── 场景 2：测试命令返回非零 ──────────────────────────────

let r2
try {
  r2 = await runOnce({ testCommand: 'exit 3' })
  check('测试失败时 requirement_met 是 false', () => r2.evidence?.requirement_met === false)
  check('测试失败时 exit_code 记成 3', () => r2.evidence?.requirement_source?.exit_code === 3)
  // 这一条是 0.13.7 的 P0 回归点。
  //
  // 以前这里写的是「测试失败不改写质检结论（仍 passed）」，等于把「退出码 3 还
  // 报 PASS」这个行为固定成了正确行为。报告上同时出现「PASS」和「测试 未通过」，
  // 用户只会觉得这东西自相矛盾。
  check('测试失败时结论不许叫 passed（三态验收）', () => r2.value.outcome === 'test_failed')
  check('verification 记成 test_failed', () => r2.value.verification === 'test_failed')
  check(
    '测试失败时 CLI 侧退出码会是 1',
    () => (r2.value.outcome === 'passed' || r2.value.outcome === 'passed_unverified') === false,
  )
  check('state.json 里段位仍是 passed（续跑和幂等靠它认）', () => {
    // check() 不支持 async，这里必须同步读。
    const raw = readFileSync(join(r2.stateDir, 'state.json'), 'utf8')
    const parsed = JSON.parse(raw)
    return { ok: parsed.status === 'passed' && parsed.verification === 'test_failed', detail: raw.slice(0, 200) }
  })
} catch (error) {
  check('场景 2 能跑完', () => ({ ok: false, detail: error.message }))
}

// ── 场景 3：没配测试命令，但有判据 ────────────────────────
//
// 2026-12-10 改过这里的期望。以前这一场验的是「没配 testCommand → 未跑 → 未验证」；
// Batch 02 之后规矩变了：任务书里有可执行 check 时，判据的退出码就是验收口径，
// 不再去猜一条外部命令。所以这一场现在的期望是「判据过了 → verified」。
// 「判据也没有、外部命令也没有」那一档留在场景 7 / no-check-run 里验。

let r3
try {
  r3 = await runOnce({ testCommand: '', checks: [] })
  check('没配命令、也没判据时 ran=false', () => r3.evidence?.requirement_source?.ran === false)
  check('没配命令时 note 写明原因', () => /testCommand/u.test(r3.evidence?.requirement_source?.note ?? ''))
  check('没配命令时 requirement_met 是 false', () => r3.evidence?.requirement_met === false)
  check('没配命令时结论是 passed_unverified，不冒充 passed', () => r3.value.outcome === 'passed_unverified')
  check('证据包里 execution 段记下了运行环境', () => {
    const ex = r3.evidence?.execution
    return { ok: ex !== undefined && typeof ex === 'object' && typeof ex.mode === 'string', detail: JSON.stringify(ex) }
  })
} catch (error) {
  check('场景 3 能跑完', () => ({ ok: false, detail: error.message }))
}

// ── 场景 3b：没配测试命令，但任务书里写了判据 ──────────────
//
// 这是 Batch 02 的口径：判据在场就以判据为准，不许因为「没配 testCommand」
// 或者「猜出来一条跑不了的外部命令」把已经过了的结论翻成未验证。

let r3b
try {
  r3b = await runOnce({ testCommand: '' })
  check('有判据时验收口径是判据本身', () => r3b.evidence?.requirement_source?.kind === 'requirement_checks')
  check('有判据且全过时 requirement_met 是 true', () => r3b.evidence?.requirement_met === true)
  check('有判据且全过时结论是 passed', () => r3b.value.outcome === 'passed')
} catch (error) {
  check('场景 3b 能跑完', () => ({ ok: false, detail: error.message }))
}

// ── 场景 4：测试命令根本不存在 ────────────────────────────

let r4
try {
  r4 = await runOnce({ testCommand: 'definitely-not-a-real-command-xyz' })
  check('命令不存在时 exit_code 不为 0', () => r4.evidence?.requirement_met === false)
  check(
    '命令不存在时 ran=true 且有 exit_code',
    () => r4.evidence?.requirement_source?.ran === true && r4.evidence?.requirement_source?.exit_code !== 0,
  )
  check('命令不存在时结论是 test_failed', () => r4.value.outcome === 'test_failed')
} catch (error) {
  check('场景 4 能跑完', () => ({ ok: false, detail: error.message }))
}

// ── 场景 5：cnyRate 传小数 ────────────────────────────────

try {
  const r5 = await runOnce({ testCommand: 'exit 0', cnyRate: 7.2 })
  check('cnyRate=7.2 能被配置接受', () => r5.evidence?.cost_incurred?.cny_rate === 7.2)
} catch (error) {
  check('cnyRate=7.2 能被配置接受', () => ({ ok: false, detail: error.message.slice(0, 200) }))
}

// ── 场景 6：配置里写了一个本机没有的模型 ──────────────────
//
// 这是最要命的一种坏法：不修就是「实施失败：error」，连查三天都查不出来。
// 期望的表现是自动改走主对话模型，把活干完，并且把换路这件事记下来。

let r6
try {
  r6 = await runOnce({ testCommand: 'exit 0', routes: { buildModel: 'ghost-model' } })
  check('模型不存在时自动改走主对话模型，流水不卡死', () => r6.value.outcome === 'passed')
  check('回退之后那次子会话没再带模型覆盖（也就是继承主对话）', () => {
    const build = r6.calls.filter(c => c.label.includes('实施'))
    return {
      ok: build.length >= 2 && build[0].model === 'ghost-model' && build[1].model === undefined,
      detail: JSON.stringify(build),
    }
  })
  check('换路这件事写进了返回值，不是悄悄吞掉', () => JSON.stringify(r6.value).includes('改走主对话模型'))
  check('没配模型时子会话一律不带模型覆盖，直接继承主对话', () => {
    const bad = r1.calls.filter(c => c.model !== undefined)
    return { ok: bad.length === 0, detail: JSON.stringify(bad) }
  })
} catch (error) {
  check('场景 6 能跑完', () => ({ ok: false, detail: error.message }))
}

// ── 场景 7：一条 check 都没有 ──────────────────────────────
//
// 0.13.7 的另一个 P0。原来 criteriaInPlay() 在没有断言时返回 false，整段门控
// 直接不生效，于是「模型说 PASS 就 PASS」——跟 README 写的「每个要求都有可执行
// 检查，退出码决定结论」是两套说法。现在的默认：没有判据 = 判不了 = 不 PASS。

// 场景 7 传了 testCommand: 'exit 0'，所以这里是「没有 check、但有外部测试且过了」。
// 两层验证要分开算：外部测试过 = verified，那是实打实的退出码；check 一条没写
// 是另一回事，体现在 verdict 和 note 上。真正「两层都没有」的情况由
// no-check-run.test.mjs 覆盖（那条走 passed_unverified）。
let r7
try {
  r7 = await runOnce({ testCommand: 'exit 0', checks: [] })
  check('没有 check 时 verdict 明写未验证，不许只说 PASS', () => ({
    ok: String(r7.value.verdict ?? '').includes('未验证'),
    detail: `outcome=${r7.value.outcome} verdict=${r7.value.verdict}`,
  }))
  check('外部测试过了就先算 verified（那是真退出码，不是自评）', () => ({
    ok: r7.value.verification === 'verified',
    detail: `verification=${r7.value.verification}`,
  }))
  check('没有 check 时返回值说清要补什么', () => {
    const text = String(r7.value.note ?? '')
    return { ok: text.includes('check') || text.includes('判据'), detail: text.slice(0, 200) }
  })
} catch (error) {
  check('场景 7 能跑完', () => ({ ok: false, detail: error.message }))
}

// ── 场景 8：明示放行才允许不过判据 ────────────────────────
//
// 纯文档、纯汇报这类写不出命令的活确实存在，所以留一个逃生口——
// 但必须是明示打开，不是默认宽松。

let r8
try {
  r8 = await runOnce({ testCommand: 'exit 0', checks: [], allowUnverified: true })
  check('allowUnverified 明示打开后，没有 check 才允许过', () => r8.value.outcome === 'passed')
} catch (error) {
  check('场景 8 能跑完', () => ({ ok: false, detail: error.message }))
}

// ── 汇总 ──────────────────────────────────────────────────

let failed = 0
for (const r of results) {
  console.log(`${r.ok ? '✔' : '✖'} ${r.label}${r.ok || r.detail === '' ? '' : `  → ${r.detail}`}`)
  if (!r.ok) failed += 1
}
console.log(`\n${results.length - failed}/${results.length} 通过`)

await rm(r1.dir, { recursive: true, force: true }).catch(() => {})
for (const r of [r2, r3, r4, r6, r7, r8]) {
  if (r !== undefined) await rm(r.dir, { recursive: true, force: true }).catch(() => {})
}
process.exit(failed === 0 ? 0 : 1)
