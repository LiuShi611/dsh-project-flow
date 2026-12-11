/**
 * 门控接线（P1-4）：buttonState / extractReadiness / 白名单真实工具校验。
 *
 * 之前 gate.mjs 里的 buttonState 和 extractReadiness 只在单测里被调用，
 * 生产代码零引用；ALLOWED_WHILE_BLOCKED 里还写了一个不存在的工具名
 * project_readiness。这一套把这三条线全部钉住。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { LIVE_DIR, requireTarget, sibling } from './paths.mjs'

const gateMod = await import(pathToFileURL(sibling('gate.mjs')).href + `?t=${Date.now()}`)
const { ALLOWED_WHILE_BLOCKED, buttonState } = gateMod
const { panelSnapshot } = await import(pathToFileURL(sibling('workspace/panel.mjs')).href + `?t=${Date.now()}`)
const { rememberReadiness } = await import(pathToFileURL(sibling('workspace/paths.mjs')).href + `?t=${Date.now()}`)
const { pfState } = await import(pathToFileURL(sibling('state/registry.mjs')).href + `?t=${Date.now()}`)
const plugin = await import(pathToFileURL(requireTarget()).href + `?t=${Date.now()}`)

const FULL_BLINDSPOTS = {
  permissions: '只动当前项目目录，不改系统全局配置',
  concurrency: '单机串行执行，同一项目不并发启动',
  edge_cases: '失败自动回滚快照，不留半成品',
  stack: 'Node ESM 零运行时依赖',
  data_flow: '读取源码目录，产物写入 .project-flow',
}

function baseSettings(over = {}) {
  return {
    flowGate: 'off',
    flowRoot: '',
    intentGate: 'off',
    intentModel: 'deepseek-v4.1-flash',
    maxRework: 2,
    maxConcurrentProjects: 2,
    provider: 'spawn',
    planModel: '',
    buildModel: '',
    checkModel: '',
    planProvider: '',
    buildProvider: '',
    checkProvider: '',
    domain: 'auto',
    autoCreateFlowDir: true,
    ...over,
  }
}

test('门控 off 时 panelSnapshot 不放 readiness，routes.intent 保留模型名', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-gate-off-'))
  const prev = pfState.lastReadiness
  pfState.lastReadiness = undefined
  try {
    const snap = await panelSnapshot(dir, baseSettings({ intentGate: 'off' }))
    assert.equal('readiness' in snap, false, '门控关闭时不该挂出 readiness 假警报')
    assert.equal(snap.routes.intent, 'deepseek-v4.1-flash')
  } finally {
    pfState.lastReadiness = prev
    await rm(dir, { recursive: true, force: true })
  }
})

test('门控 enforce + 没交表 → readiness 与 buttonState(undefined) 逐字段相等且 uiState 为 missing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-gate-missing-'))
  const prev = pfState.lastReadiness
  pfState.lastReadiness = undefined
  try {
    const snap = await panelSnapshot(dir, baseSettings({ intentGate: 'enforce' }))
    assert.equal(snap.routes.intent, 'deepseek-v4.1-flash', 'routes.intent 不能被覆盖')
    assert.deepEqual(snap.readiness, buttonState(undefined))
    assert.equal(snap.readiness.uiState, 'missing')
    assert.equal(snap.readiness.label, '待评估')
  } finally {
    pfState.lastReadiness = prev
    await rm(dir, { recursive: true, force: true })
  }
})

test('门控 enforce + rememberReadiness 交了合格表 → readiness.uiState 为 ready 且逐字段相等', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-gate-ready-'))
  const prev = pfState.lastReadiness
  pfState.lastReadiness = undefined
  try {
    const sheet = { score: 97, blindspots: FULL_BLINDSPOTS, assumptions: ['测试使用临时目录'] }
    rememberReadiness({ id: 'agent-1' }, sheet)
    const snap = await panelSnapshot(dir, baseSettings({ intentGate: 'enforce' }))
    assert.deepEqual(snap.readiness, buttonState(sheet))
    assert.equal(snap.readiness.uiState, 'ready')
    assert.equal(snap.readiness.highlighted, true)
    assert.equal(snap.routes.intent, 'deepseek-v4.1-flash')
  } finally {
    pfState.lastReadiness = prev
    await rm(dir, { recursive: true, force: true })
  }
})

test('/flow-gate 能从最近一条 assistant 围栏 JSON 抽表并给出裁决，抽不到不抛', async () => {
  const commands = new Map()
  const ctx = {
    tools: {
      register: () => () => {},
      guard: () => () => {},
    },
    systemPrompt: { section: () => () => {}, getSectionOrder: () => 2800 },
    effect: fn => fn(),
    inject(names, fn) {
      if (!names.includes('commands')) return
      fn({
        get: key =>
          key === 'commands'
            ? {
                register(def) {
                  commands.set(def.name, def)
                  return () => commands.delete(def.name)
                },
              }
            : undefined,
        effect: inner => inner(),
      })
    },
    get: () => undefined,
    on: () => () => {},
    root: {},
  }
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'pf-gate-cmd-home-'))
  try {
    plugin.apply(ctx, {})
    const gateCmd = commands.get('flow-gate')
    assert.ok(gateCmd !== undefined, '应该注册了 /flow-gate 命令')

    const validJson = JSON.stringify({ score: 96, blindspots: FULL_BLINDSPOTS, assumptions: [] })
    const agentWithTable = {
      session: {
        messages: [
          { role: 'user', content: [{ type: 'text', text: '帮我做个工具' }] },
          { role: 'assistant', content: [{ type: 'text', text: `自查如下：\n\`\`\`json\n${validJson}\n\`\`\`` }] },
        ],
      },
    }
    const okRes = await gateCmd.handler({ rawInput: '', agent: agentWithTable })
    assert.equal(okRes.kind, 'success')
    assert.match(okRes.text, /规划阶段就绪/u)
    assert.match(okRes.text, /可放行/u)

    const agentNoTable = {
      session: {
        messages: [{ role: 'assistant', content: '我先看看你的代码结构。' }],
      },
    }
    const missRes = await gateCmd.handler({ rawInput: '', agent: agentNoTable })
    assert.equal(missRes.kind, 'success')
    assert.match(missRes.text, /没找到自查表/u)

    const emptyRes = await gateCmd.handler({ rawInput: '', agent: undefined })
    assert.equal(emptyRes.kind, 'success')
    assert.match(emptyRes.text, /没找到自查表/u)
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
  }
})

test('ALLOWED_WHILE_BLOCKED 里的每个 project_* 都能对上 runner/tools/ 真实注册的工具', async () => {
  const toolsDir = join(LIVE_DIR, 'runner', 'tools')
  const entries = await readdir(toolsDir)
  const registered = new Set()
  for (const name of entries) {
    if (!name.endsWith('.mjs')) continue
    const text = await readFile(join(toolsDir, name), 'utf8')
    const hit = /name:\s*'(project_[^']+)'/u.exec(text)
    if (hit !== null) registered.add(hit[1])
  }
  const whitelistedProjectTools = [...ALLOWED_WHILE_BLOCKED].filter(name => name.startsWith('project_'))
  const missing = whitelistedProjectTools.filter(name => !registered.has(name))
  assert.deepEqual(missing, [], `白名单里有未注册的工具：${missing.join(', ')}`)
  assert.equal(ALLOWED_WHILE_BLOCKED.has('project_readiness'), false, '假工具名 project_readiness 不能留在白名单')
  assert.equal(ALLOWED_WHILE_BLOCKED.has('project_context'), true, '只读查询 project_context 应在白名单')
})

test('死导出 interceptAdvanceClaim 已从 gate.mjs 清除', () => {
  assert.equal('interceptAdvanceClaim' in gateMod, false)
})

test('client.js 的 chip title 只在有 readiness 时提示门控状态，关闭时不挂假警报', async () => {
  const clientSrc = await readFile(join(LIVE_DIR, 'client.js'), 'utf8')
  assert.match(clientSrc, /readiness:\s*data\?\.readiness/u, 'commitPanel 要把 data.readiness 塞进 panel')
  let captured
  new Function('window', clientSrc)({
    __ModuleLoader__: {
      load(entry) {
        captured = entry
      },
    },
  })
  let seeds = []
  let idx = 0
  const react = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: initial => [idx < seeds.length ? seeds[idx++] : initial, () => {}],
    useEffect: () => {},
    useRef: initial => ({ current: initial }),
    useCallback: fn => fn,
    useMemo: fn => fn(),
  }
  let Chip
  captured
    .factory(id => (id === 'react' ? react : { jsx: react.createElement }))
    .apply({
      slots: {
        inject(_name, cb) {
          cb()
          return () => {}
        },
        register(_def, comp) {
          Chip = comp
          return () => {}
        },
      },
      remote: { commands: { execute: async () => ({ ok: true }) } },
    })
  const renderChip = panel => {
    seeds = [panel, false, false, '', [], null]
    idx = 0
    const tree = Chip({ sessionId: 's1', files: null, runCommand: async () => ({ ok: true }) })
    const btn = tree.children.find(n => n?.type === 'button')
    return btn.props.title
  }
  const titleOff = renderChip({ inside: true, projects: [], routes: undefined })
  assert.doesNotMatch(titleOff, /意图门控|待评估|未评估/u)
  const titleBlocked = renderChip({
    inside: true,
    projects: [],
    routes: undefined,
    readiness: { label: '还有盲区没结论' },
  })
  assert.match(titleBlocked, /意图门控：还有盲区没结论/u)
})
