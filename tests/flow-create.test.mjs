/**
 * 工作流目录的自动创建。
 *
 * 用户报的两件事都在这里钉住：
 *   1. 「装上之后没法自动建工作流」——建不出来时以前静默退回，什么都不说；
 *   2. 「默认不要在此盘」——默认工作区在 C 盘，工作流不该建在系统盘上。
 *
 * 凡是会真建目录的用例，都用显式 flowRoot 指到临时目录，绝不按平台规则
 * 往真实磁盘上写东西。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { LIVE_DIR } from './paths.mjs'

const mod = await import(pathToFileURL(join(LIVE_DIR, 'index.js')).href + `?t=${Date.now()}`)
const { ensureFlowRoot, flowRootOf, insideFlow, flowModeOf, onSystemDrive, pickDataDrive } = mod

const settingsOf = over => ({
  flowRoot: '',
  // 和插件默认值对齐：不写 flowGate 就是 off。
  flowGate: 'off',
  autoCreateFlowDir: true,
  ...over,
})

/** 指到临时目录里，避免测试按平台规则往真实盘上写。strict 下才有「建了再进」。 */
const sandbox = dir => settingsOf({ flowRoot: join(dir, '工作流'), flowGate: 'strict' })

const withTemp = async fn => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-flow-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('默认是 off 门控 + 自动建目录', () => {
  assert.equal(flowModeOf({}), 'off', 'flowGate 不写就是 off，装上即可用')
  assert.equal(flowModeOf({ flowGate: 'off' }), 'off')
  assert.equal(flowModeOf({ flowGate: 'auto' }), 'auto', 'auto 是合法值，不该被归一掉')
  assert.equal(flowModeOf({ flowGate: 'strict' }), 'strict')
  assert.equal(flowModeOf({ flowGate: '瞎写' }), 'off', '认不出来的一律按 off，别悄悄把门关上')
})

test('默认 off：普通目录也能开，且不凭空建目录', () =>
  withTemp(async dir => {
    assert.equal(insideFlow(dir, settingsOf()), true, '默认不设目录边界')
    const ensured = await ensureFlowRoot(dir, settingsOf())
    assert.equal(ensured.created, false, '默认模式不该凭空造目录')
    assert.equal(ensured.root, dir, '工作目录就是当前目录')
  }))

test('strict 下普通目录不在工作流里', () =>
  withTemp(async dir => {
    assert.equal(insideFlow(dir, settingsOf({ flowGate: 'strict' })), false)
  }))

test('strict 下名字叫「工作流」的目录算在里面', () =>
  withTemp(async dir => {
    const flow = join(dir, '工作流')
    await mkdir(flow, { recursive: true })
    assert.equal(insideFlow(flow, settingsOf({ flowGate: 'strict' })), true)
  }))

test('strict 下工作流下面的子目录也算在里面', () =>
  withTemp(async dir => {
    const sub = join(dir, '工作流', '某个项目')
    await mkdir(sub, { recursive: true })
    assert.equal(insideFlow(sub, settingsOf({ flowGate: 'strict' })), true)
  }))

test('门控 off 时哪儿都能开，也不建目录', () =>
  withTemp(async dir => {
    const off = settingsOf({ flowGate: 'off' })
    assert.equal(insideFlow(dir, off), true, 'off 模式不设边界')
    const ensured = await ensureFlowRoot(dir, off)
    assert.equal(ensured.created, false, 'off 模式不该凭空造目录')
  }))

test('普通的目录里开工，会把「工作流」建出来', () =>
  withTemp(async dir => {
    assert.equal(existsSync(join(dir, '工作流')), false)
    const ensured = await ensureFlowRoot(dir, sandbox(dir))
    assert.equal(ensured.created, true, '应该建了')
    assert.equal(ensured.root, join(dir, '工作流'))
    assert.equal(ensured.moved, true)
    assert.equal(existsSync(join(dir, '工作流')), true, '目录真的在磁盘上')
  }))

test('建完之后 insideFlow 认这个新目录', () =>
  withTemp(async dir => {
    // 只在 strict 下才有「建出来再进门」这回事：off 不设边界，建不建都放行。
    const ensured = await ensureFlowRoot(dir, { ...sandbox(dir), flowGate: 'strict' })
    assert.equal(
      insideFlow(ensured.root, { flowGate: 'strict' }),
      true,
      '建完还认不出来的话，接下来的门控会立刻把刚建的目录拒掉',
    )
  }))

test('已经在工作流里就不再建，也不挪', () =>
  withTemp(async dir => {
    const flow = join(dir, '工作流')
    await mkdir(flow, { recursive: true })
    const ensured = await ensureFlowRoot(flow, { ...sandbox(dir), flowGate: 'strict' })
    assert.equal(ensured.created, false)
    assert.equal(ensured.moved, false)
    assert.equal(ensured.root, flow)
  }))

test('重复调用不会建出第二层', () =>
  withTemp(async dir => {
    await ensureFlowRoot(dir, sandbox(dir))
    const again = await ensureFlowRoot(dir, sandbox(dir))
    assert.equal(again.created, false, '第二次不该再报「新建了」')
    assert.equal(existsSync(join(dir, '工作流', '工作流')), false, '不该套娃')
  }))

test('建不出来要说清，不能静默退回', () =>
  withTemp(async dir => {
    // 拿一个已经存在的「文件」当目录用，mkdir 必失败。
    const blocker = join(dir, '被占住的名字')
    await writeFile(blocker, 'x', 'utf8')

    // 必须 strict 才会走到「建」这一步：off 压根不建目录，也就无从失败。
    const ensured = await ensureFlowRoot(dir, {
      flowRoot: join(blocker, '工作流'),
      flowGate: 'strict',
      autoCreateFlowDir: true,
    })

    assert.equal(ensured.created, false)
    assert.equal(ensured.root, dir, '失败时退回原目录')
    assert.ok(
      typeof ensured.error === 'string' && ensured.error !== '',
      '必须带上错误原因——以前这里什么都不说，用户只看到「不在工作流目录里」',
    )
    assert.equal(ensured.attempted, join(blocker, '工作流'), '还要说清试的是哪个路径')
  }))

// ── 默认不往系统盘上建 ──────────────────────────────────

test('系统盘判定：C 盘算，D 盘不算', () => {
  if (process.platform !== 'win32') return
  assert.equal(onSystemDrive('C:\\Users\\x'), true)
  assert.equal(onSystemDrive('c:/users/x'), true, '大小写和斜杠都要归一')
  assert.equal(onSystemDrive('D:\\work'), false)
})

test('cwd 在系统盘上时，根挪到别的盘', () => {
  if (process.platform !== 'win32') return
  const data = pickDataDrive()
  if (data === undefined) return // 单盘机器，没得挪，跳过
  const root = flowRootOf('C:\\Users\\someone\\default-workspace', settingsOf())
  assert.equal(onSystemDrive(root), false, `根不该落在系统盘上，实际 ${root}`)
  assert.ok(root.startsWith(data), `应该挪到 ${data}，实际 ${root}`)
})

test('cwd 本来就在别的盘上，就在它下面建', () => {
  if (process.platform !== 'win32') return
  const data = pickDataDrive()
  if (data === undefined) return
  const root = flowRootOf(`${data}\\myproj`, settingsOf())
  assert.equal(root, join(`${data}\\myproj`, '工作流'))
})

test('配了 flowRoot 就听配置的，不管在哪个盘', () => {
  // 「哪个盘」是 Windows 的说法；Linux 上对应的是「和 cwd 不在同一棵树」。
  // 验的语义一样：配了绝对路径就以它为准，不再按 cwd 推算。
  const cwd = process.platform === 'win32' ? 'C:\\whatever' : '/srv/whatever'
  const root = process.platform === 'win32' ? 'C:\\我就要这里' : '/srv/我就要这里'
  assert.equal(flowRootOf(cwd, settingsOf({ flowRoot: root })), join(root))
})

test('flowRootOf 不配且不是系统盘，就是 cwd 下的「工作流」', () => {
  if (process.platform !== 'win32') return
  const data = pickDataDrive()
  if (data === undefined) return
  assert.equal(flowRootOf(`${data}\\demo`, settingsOf()), join(`${data}\\demo`, '工作流'))
})

// ── 门控真跑：目录已存在时第二次也要能进去 ────────────────
//
// 这一节验的是「工具真的走完那段逻辑」，不是纯函数。
// 以前的毛病正是纯函数全绿、工具里判断错了字段：
//   if (ensured.created === true) cwd = ensured.root
// created 只表示「这次新建的」，第二次调用时目录早就在，它是 false，
// 于是 cwd 没换，紧接着被 insideFlow 拒掉，报「不在工作流目录里」——
// 目录明明就在那儿。只看纯函数永远发现不了。

/** 一个够 apply 跑起来的最小宿主。子会话一律失败：验的是门控，不是流水跑通。 */
function fakeCtx() {
  const tools = new Map()
  const commands = new Map()
  const cmdEffects = []
  const commandsSvc = {
    register(def) {
      commands.set(def.name, def)
      return () => commands.delete(def.name)
    },
  }
  const commandsCtx = {
    get: name => (name === 'commands' ? commandsSvc : undefined),
    effect: fn => {
      cmdEffects.push(fn)
    },
  }
  const ctx = {
    subagents: {
      startActivation() {
        return { result: Promise.reject(new Error('门控用例：子会话不起')), dispose: async () => {} }
      },
    },
    tools: {
      register(tool) {
        tools.set(tool.name, tool)
        return () => tools.delete(tool.name)
      },
    },
    systemPrompt: { section: () => () => {}, getSectionOrder: () => 2800 },
    // 工具注册包在 ctx.effect 里，不真跑一遍注册函数，tools 里就是空的。
    effect(fn) {
      const off = fn()
      return typeof off === 'function' ? off : () => {}
    },
    inject(_names, fn) {
      fn(commandsCtx)
      for (const effect of cmdEffects) effect()
    },
    get: () => undefined,
    on: () => () => {},
    logger: { info() {}, warn() {}, error() {} },
    root: {},
  }
  return { ctx, tools, commands }
}

/** 合格的盲区：门控会逐条读，写得太笼统会先被它拦掉，验不到目录逻辑。 */
const BLIND = {
  permissions: '只动这个临时目录里的 text.txt，不碰工作区以外任何路径，也不涉及外部账号或凭证',
  concurrency: '单人单次运行，同一时刻只有一个流水在跑，不需要排队也不需要加锁',
  edge_cases: '子会话失败就停在原地交人，不自动重试；目录建不出来就报错退出，不留半截产物',
  stack: '仓库里只有纯文本文件，不加任何依赖也不需要编译，Node 内置模块够用',
  data_flow: '读 text.txt 原内容再追加一行写回同一个文件，不经过第三方存储也不做脱敏',
}

/**
 * 把 DSH_HOME 指到临时目录再跑。
 *
 * 不隔离的话 settingsOf() 会合并用户真实的 `~/.dsh/project-flow.json`
 * （那台机器上 flowRoot 写着 D:\工作流），这一套就会往真实工作流目录里写东西。
 */
async function withIsolatedHome(fn) {
  const previous = process.env.DSH_HOME
  const home = await mkdtemp(join(tmpdir(), 'pf-create-home-'))
  process.env.DSH_HOME = home
  try {
    return await fn()
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  }
}

/**
 * 这一次调用有没有被「目录门控」拦下来。
 *
 * 不能只看 `outcome === 'blocked'`：阶段失败停机也是 blocked，而这一套的
 * 子会话是故意起的假的，规划必然失败。门控的独有特征是那句判词。
 */
const gatedOut = value => `${value.verdict}\n${value.note}`.includes('不在「工作流」目录里')

test('strict 下目录已存在时，第二次从普通目录开工也进得去', () =>
  withIsolatedHome(() =>
    withTemp(async dir => {
      const flowRoot = join(dir, '工作流')
      const { ctx, tools } = fakeCtx()
      mod.apply(ctx, {
        flowRoot,
        flowGate: 'strict',
        autoCreateFlowDir: true,
        snapshotEnabled: false,
        watchdogEnabled: false,
        maxStageRetries: 0,
        testTimeoutMs: 15000,
      })

      const tool = tools.get('project_run')
      assert.ok(tool !== undefined, 'project_run 没注册上')
      const call = () =>
        tool.execute(
          {
            project: 'gate-twice',
            intent: '写一个文件',
            requirements: ['有个文件'],
            intentConfidence: 96,
            questionsAsked: 1,
            blindspots: BLIND,
            assumptions: [],
          },
          { agent: { session: { header: { cwd: dir } } }, signal: undefined },
        )

      const first = await call()
      assert.equal(gatedOut(first), false, `第一次就被门控拦了：${first.verdict}`)
      assert.equal(existsSync(flowRoot), true, '第一次应该把工作流目录建出来')

      // 第二次：目录已经存在，created 是 false。这正是以前翻车的那一下。
      const second = await call()
      assert.equal(gatedOut(second), false, `第二次被门控拦了（目录明明已经存在）：${second.note}`)
      assert.ok(second.artifacts.startsWith(flowRoot), `产物应该落在工作流目录里，实际 ${second.artifacts}`)
    }),
  ))

test('配了还不存在的绝对 flowRoot：开跑时自动建出来并切进去', () =>
  withIsolatedHome(() =>
    withTemp(async dir => {
      // 三层都不存在：验的是递归建，不是「父目录刚好在」。
      const flowRoot = join(dir, '还没建', '工作流')
      assert.equal(existsSync(flowRoot), false, '前提：这个目录此刻不存在')
      const { ctx, tools } = fakeCtx()
      mod.apply(ctx, {
        flowRoot,
        flowGate: 'strict',
        autoCreateFlowDir: true,
        snapshotEnabled: false,
        watchdogEnabled: false,
        maxStageRetries: 0,
        testTimeoutMs: 15000,
      })

      const value = await tools.get('project_run').execute(
        {
          project: 'gate-mkdir',
          intent: '写一个文件',
          requirements: ['有个文件'],
          intentConfidence: 96,
          questionsAsked: 1,
          blindspots: BLIND,
          assumptions: [],
        },
        { agent: { session: { header: { cwd: dir } } }, signal: undefined },
      )

      assert.equal(existsSync(flowRoot), true, '配置指向的目录没被建出来')
      assert.equal(gatedOut(value), false, `建了目录还是被拦：${value.note}`)
      assert.ok(value.artifacts.startsWith(flowRoot), `产物应该落在配置的目录里，实际 ${value.artifacts}`)
    }),
  ))

test('/flow 在目录已存在时也要把 cwd 一路传下去', () =>
  withIsolatedHome(() =>
    withTemp(async dir => {
      const flowRoot = join(dir, '工作流')
      const { ctx, commands } = fakeCtx()
      mod.apply(ctx, {
        flowRoot,
        flowGate: 'strict',
        autoCreateFlowDir: true,
        snapshotEnabled: false,
        watchdogEnabled: false,
        maxStageRetries: 0,
      })
      const flow = commands.get('flow')
      assert.ok(flow !== undefined, '/flow 没注册上')
      const run = () => flow.handler({ agent: { session: { header: { cwd: dir } } }, rawInput: '做个东西' })

      const first = await run()
      assert.match(first.text, /cwd: "/, `第一次应该带上 cwd：${first.text.slice(0, 200)}`)
      // 第二次：目录已存在，created 是 false。不判 moved 的话这一行就没了，
      // 模型拿到的是会话默认目录，project_run 紧接着被门控拒掉。
      const second = await run()
      assert.match(second.text, /cwd: "/, `第二次没把 cwd 传下去：${second.text.slice(0, 200)}`)
      assert.ok(second.text.includes(flowRoot), `cwd 应该指向工作流目录：${second.text.slice(0, 200)}`)
    }),
  ))

// ── 没有配 flowRoot 的那条路 ────────────────────────────
//
// 上面三套都显式配了绝对 flowRoot，走的是「配了就直接干在那儿」那条分支，
// 根本到不了 ensureFlowRoot。而「判 created 而不是 moved」这个错只发生在
// ensureFlowRoot 那条分支上——没配 flowRoot、由插件自己建「工作流」目录时。
// 所以这一条必须单独验，否则那个 bug 一套都不会红。

/**
 * 在数据盘上开临时目录。
 *
 * 没配 flowRoot 时 `flowRootOf` 有一条「不往系统盘上建」的规则：cwd 在 C 盘
 * 就会把根挪到别的盘（本机是 D:\工作流）。测试目录落在系统盘上就会写到真实
 * 工作流目录里，那是绝不能发生的事。所以先挑一个非系统盘。
 */
const withDataTemp = async fn => {
  const candidates = process.platform === 'win32' ? ['D:\\', 'E:\\', 'F:\\'] : [tmpdir()]
  let dir
  for (const base of candidates) {
    try {
      dir = await mkdtemp(join(base, 'pf-create-'))
      break
    } catch {
      // 这个盘不能写，试下一个
    }
  }
  // 目录建出来了就一定得跑完：不能把 fn 包在「换个盘再试」的 catch 里，
  // 那会把断言失败也当成「这个盘不能写」吞掉，然后一路退到 return undefined，
  // 最后一条断言都没跑、测试却显示通过。
  if (dir === undefined) return undefined
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
  }
}

test('没配 flowRoot 时，第二次开工也要认已经建好的「工作流」目录', () =>
  withIsolatedHome(async () => {
    const done = await withDataTemp(async dir => {
      const settings = { flowGate: 'strict', autoCreateFlowDir: true }
      const expected = join(dir, '工作流')
      // 自检：确认这台机器上根就落在这个临时目录下。不等说明会挪到别处，
      // 那就不能在这儿跑（会把文件写进真实工作流目录）。
      if (flowRootOf(dir, settings) !== expected) return `根不在临时目录下：${flowRootOf(dir, settings)}`

      const { ctx, tools } = fakeCtx()
      mod.apply(ctx, {
        flowGate: 'strict',
        autoCreateFlowDir: true,
        snapshotEnabled: false,
        watchdogEnabled: false,
        maxStageRetries: 0,
        testTimeoutMs: 15000,
      })
      const tool = tools.get('project_run')
      assert.ok(tool !== undefined, 'project_run 没注册上')
      const call = () =>
        tool.execute(
          {
            project: 'gate-created',
            intent: '写一个文件',
            requirements: ['有个文件'],
            intentConfidence: 96,
            questionsAsked: 1,
            blindspots: BLIND,
            assumptions: [],
          },
          { agent: { session: { header: { cwd: dir } } }, signal: undefined },
        )

      const first = await call()
      assert.equal(gatedOut(first), false, `第一次就被门控拦了：${first.note}`)
      assert.equal(existsSync(expected), true, '第一次应该把「工作流」目录建出来')

      // 第二次：目录已经在，ensureFlowRoot 返回 created=false、moved=true。
      // 判 created 的话 cwd 不换，紧接着被门控拒。
      //
      // 注意：不能只看 outcome。stage 失败也是 blocked，所以这里认的是
      // 「产物落在哪儿」——门控把 cwd 留在原目录时，产物会写到
      // <dir>/.project-flow 而不是 <dir>/工作流/.project-flow。
      const second = await call()
      assert.equal(gatedOut(second), false, `第二次被门控拦了——目录明明已经建好：${expected}\n${second.note}`)
      assert.ok(second.artifacts.startsWith(expected), `第二次的产物跑到了工作流目录外面：${second.artifacts}`)
      return ''
    })
    // 没有可写的非系统盘（或根会被挪走）：写明原因而不是静默通过。
    if (typeof done === 'string' && done !== '') assert.diagnostic(`跳过：${done}`)
  }))
