/**
 * 把 client.js 真跑一遍，不靠浏览器。
 *
 * 前面几轮出过的两个错，都能被这一条挡住：
 *   1. 挂错槽位（`composer.dock` 是输入框**下面**，用户要的是上面）
 *   2. 没项目时 `return null` —— 装好了等于没装
 *
 * 做法：给一个假的 `window.__ModuleLoader__` 接住 factory，喂一个极简 React，
 * 拿到 apply 后调一次，再渲染一次组件，看它到底返回什么。
 * 这不是「真渲染」，但能证明 bundle 能加载、能注册、且一定不会返回 null。
 */
import { readFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LIVE_DIR } from './paths.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const source = await readFile(join(LIVE_DIR, 'client.js'), 'utf8')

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

/** 异步断言：排到队里，最后按顺序结算，位置不变。 */
const pendingChecks = []
const checkAsync = (label, fn) => { pendingChecks.push({ label, fn }) }

// ── 假 React：只够组件函数跑完一圈 ──────────────────────

// 组件第一次渲染时 useState 的初值由这里灌进去，用来模拟「有项目」的状态
let seeds = []
let seedIndex = 0

function resetSeeds(next) {
  seeds = next ?? []
  seedIndex = 0
}

function fakeReact() {
  return {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: initial => {
      const value = seedIndex < seeds.length ? seeds[seedIndex] : initial
      seedIndex += 1
      return [value, () => {}]
    },
    useEffect: () => {},
    useRef: initial => ({ current: initial }),
    useCallback: fn => fn,
    useMemo: fn => fn(),
  }
}

/** 在元素树里按条件收集节点。 */
function collect(node, predicate, out = []) {
  if (node === null || node === undefined || node === false) return out
  if (Array.isArray(node)) {
    for (const item of node) collect(item, predicate, out)
    return out
  }
  if (typeof node !== 'object') return out
  if (predicate(node)) out.push(node)
  for (const child of node.children ?? []) collect(child, predicate, out)
  return out
}

/** 把元素树里的纯文本拼起来，用来断言文案。 */
function textOf(node) {
  if (node === null || node === undefined || node === false) return ''
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (typeof node !== 'object') return ''
  return (node.children ?? []).map(textOf).join('')
}

// ── 假加载器：接住 factory ──────────────────────────────

let captured
const fakeWindow = {
  __ModuleLoader__: {
    load(entry) { captured = entry },
  },
}

check('client.js 调用了 window.__ModuleLoader__.load', () => {
  // eslint-disable-next-line no-new-func
  new Function('window', source)(fakeWindow)
  return { ok: captured !== undefined, detail: '没有被接住' }
})

check('注册的 id 与包名一致', () => ({
  ok: captured?.id === 'dsh-project-flow',
  detail: String(captured?.id),
}))

check('factory 是函数', () => typeof captured?.factory === 'function')

let exported
check('factory 跑完返回 { inject, apply }', () => {
  exported = captured.factory(name => {
    if (name === 'react') return fakeReact()
    if (name === 'react/jsx-runtime') return { jsx: fakeReact().createElement }
    throw new Error(`不该 require 的东西：${name}`)
  })
  return {
    ok: typeof exported?.apply === 'function' && Array.isArray(exported?.inject),
    detail: JSON.stringify(exported === undefined ? null : { inject: exported.inject }),
  }
})

check('一个服务都不声明——写了名字却不存在会让 apply 永远不跑', () => ({
  ok: JSON.stringify(exported?.inject) === '[]',
  detail: JSON.stringify(exported?.inject),
}))

// ── 调 apply，看它挂到哪个槽 ────────────────────────────

let injectedName
let registeredDef
let registeredComponent
const collectedRegistrations = []
const fakeSlots = {
  inject(name, callback) {
    // 只记第一个：它就是主槽位。兜底的那些不影响判断。
    if (injectedName === undefined) injectedName = name
    callback()
    return () => {}
  },
  register(definition, component) {
    registeredDef = definition
    registeredComponent = component
    collectedRegistrations.push(definition)
    return () => {}
  },
}

const logs = []
const warns = []
const originalLog = console.log
const originalError = console.error
console.log = (...args) => { logs.push(args.join(' ')) }
console.error = (...args) => { warns.push(args.join(' ')) }

let applyError
try {
  exported.apply({ slots: fakeSlots, remote: { workspaceFiles: { list: async () => undefined }, commands: { execute: async () => ({ ok: true, value: { kind: 'success' } }) } } })
} catch (error) {
  applyError = error
}
console.log = originalLog
console.error = originalError

check('apply 没抛错', () => ({ ok: applyError === undefined, detail: applyError?.message ?? '' }))
check('第一个注册的是会话标题栏（用户要的位置）', () => ({
  ok: collectedRegistrations[0]?.name === 'conversation.session.header.actions',
  detail: `实际第一个是 ${collectedRegistrations[0]?.name}`,
}))
check('只挂标题栏一个槽位，不再往输入框上下重复挂', () => {
  const start = source.indexOf('const SLOT_CANDIDATES')
  const block = source.slice(start, source.indexOf(']', start))
  const names = [...block.matchAll(/'([^']+)'/gu)].map(match => match[1])
  return {
    ok: names.length === 1 && names[0] === 'conversation.session.header.actions',
    detail: JSON.stringify(names),
  }
})
check('只注册一次，不会出现同样的东西三份', () => ({
  ok: collectedRegistrations.length === 1,
  detail: JSON.stringify(collectedRegistrations.map(def => def.id)),
}))
check('chip 底纹是透明的', () => {
  const chipRule = source.slice(source.indexOf('.pfchip{'), source.indexOf('\n', source.indexOf('.pfchip{')))
  return {
    ok: chipRule.includes('background:transparent'),
    detail: chipRule.includes('background:transparent') ? '' : chipRule.slice(0, 160),
  }
})
check('按钮外观被抹掉，不叠系统样式', () => {
  const chipRule = source.slice(source.indexOf('.pfchip{'), source.indexOf('\n', source.indexOf('.pfchip{')))
  return {
    ok: chipRule.includes('appearance:none') && chipRule.includes('box-shadow:none'),
    detail: chipRule.slice(0, 120),
  }
})
check('字体整套继承，不自己定字号字重', () => {
  // 它和「标准模式」「N 个子智能体」同一排，必须是同一行字。
  // 只要自己写一个 font-size，两边就会差一档，看着像插进去的小控件。
  const chipRule = source.slice(source.indexOf('.pfchip{'), source.indexOf('\n', source.indexOf('.pfchip{')))
  const inherits = ['font-family', 'font-size', 'font-weight', 'line-height', 'letter-spacing']
    .every(prop => chipRule.includes(`${prop}:inherit`))
  const ownSize = /\bfont-size:\s*\d/u.test(chipRule)
  return {
    ok: inherits && !ownSize && !/opacity:\s*0?\.\d/u.test(chipRule),
    detail: `继承=${inherits} 自定字号=${ownSize}`,
  }
})
check('打了一行能对上的日志', () => ({
  ok: logs.some(line => line.includes('[project-flow] 状态栏挂了')),
  detail: logs.join(' | ') || warns.join(' | '),
}))

// ── 渲染：收起是一格 chip，点开是浮层 ───────────────────

const DEFAULT_PANEL = { projects: [], routes: undefined, inside: false }

const project = over => ({
  project: 'demo',
  stage: 2,
  status: 'planning',
  rework: 0,
  maxRework: 2,
  routes: { plan: 'spawn/deepseek-v4.1-flash', build: 'spawn/hy4flash', check: 'spawn/deepseek-v4.1-flash' },
  updatedAt: '2026-11-30T10:00:00.000Z',
  running: true,
  ...over,
})

/** 组件拿到的文件服务桩：只要不是 undefined，就不算「接不上」。 */
const filesStub = {
  list: async () => undefined,
  read: async () => undefined,
  stat: async () => undefined,
  changes: async () => [],
}

/**
 * 组件的 state 顺序是 panel → open → busy → notice，按位灌进去。
 * @param panel 面板数据，不传就是组件自己的初值
 * @param open 是否处于展开态
 * @param files 文件服务；传 null 表示没接上
 */
const render = (panel, open, files = filesStub, catalog = [], runCommand = undefined) => {
  // state 顺序：panel → open → busy → notice → catalog
  resetSeeds([panel ?? DEFAULT_PANEL, open === true, false, '', catalog])
  return registeredComponent({ sessionId: 'session-test', files, runCommand }, {})
}

/** 一份假的本机模型清单。 */
const CATALOG = [
  { id: 'spawn', name: 'Spawn', models: [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' }, { id: 'hy4flash', name: 'hy4flash' }] },
  { id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' }] },
]

const chipOf = element => collect(element, node => node.type === 'button'
  && typeof node.props?.className === 'string'
  && node.props.className.startsWith('pfchip'))[0]

const popOf = element => collect(element, node => node.props?.className === 'pfpop')[0]

const segsOf = element => collect(element, node => node.type === 'span'
  && typeof node.props?.className === 'string'
  && node.props.className.startsWith('pfseg '))

check('收起态渲染出一格 chip，不是 null', () => {
  const chip = chipOf(render(undefined, false))
  return { ok: chip !== undefined, detail: JSON.stringify(render(undefined, false))?.slice(0, 160) ?? 'null' }
})

check('chip 是个可点的按钮，带 aria 展开状态', () => {
  const chip = chipOf(render(undefined, false))
  return {
    ok: chip?.props?.['aria-haspopup'] === 'dialog' && chip?.props?.['aria-expanded'] === false,
    detail: JSON.stringify({ haspopup: chip?.props?.['aria-haspopup'], expanded: chip?.props?.['aria-expanded'] }),
  }
})

check('收起状态也加载样式表，否则按钮露出浏览器默认灰底', () => {
  // 之前 <style> 只放在展开的浮层里，收起时整份 CSS 没加载，
  // <button> 就露出系统默认的灰底加边框——看上去像样式没生效。
  const styles = collect(render(undefined, false), node => node.type === 'style')
  return {
    ok: styles.length === 1 && textOf(styles[0]).includes('.pfchip{'),
    detail: `找到 ${styles.length} 个 style`,
  }
})

check('接不上宿主时写「未接上」，不谎称「未启用」', () => {
  // 这两个是不同的病：目录不对 vs 这一层连接没建立。
  // 混成一句话，用户会以为目录有问题，然后一直去改目录。
  const text = textOf(chipOf(render({ inside: false, projects: [], routes: undefined }, false, null)))
  return { ok: text.includes('未接上') && !text.includes('未启用'), detail: text }
})

check('只有文件服务和命令服务都断了才算「未接上」', () => {
  // 这个构建里 remote.workspaceFiles 取不到，remote.commands 能取到。
  // 有一条能走就不该说接不上——那会让人以为整个插件没工作。
  const withCommand = textOf(chipOf(render(
    { inside: false, projects: [], routes: undefined },
    false,
    null,
    [],
    async () => ({ ok: true, text: '{}' }),
  )))
  const withNothing = textOf(chipOf(render({ inside: false, projects: [], routes: undefined }, false, null)))
  return {
    ok: !withCommand.includes('未接上') && withNothing.includes('未接上'),
    detail: `有命令=${withCommand} / 都没=${withNothing}`,
  }
})
check('取面板数据只用 HTTP，绝不调命令（否则对话框里会多一条）', () => {
  // 用户报了两轮的那个毛病：点一下状态栏，对话框里就多一段看不懂的字。
  // 根子是「打开面板时自动调一次 /flow-panel」，而命令服务每次执行都会往
  // 会话里追加 command/run 和 command/done，界面当消息渲染出来。
  // 所以：整个文件里 runCommand 只能出现在用户点击的那一条路上。
  const calls = [...source.matchAll(/runCommand\(/gu)]
  const touchesPanel = source.includes("runCommand('/flow-panel')")
  const hasHttpFetcher = source.includes('refreshPanel')
  return {
    ok: calls.length === 1 && touchesPanel === false && hasHttpFetcher,
    detail: `runCommand 调用点=${calls.length} 调 flow-panel=${touchesPanel} 有HTTP取数=${hasHttpFetcher}`,
  }
})

checkAsync('宿主那边 /flow-panel 命令已下线', async () => {
  const { readFile } = await import('node:fs/promises')
  const { join } = await import('node:path')
  const { LIVE_DIR } = await import('./paths.mjs')
  const hostSource = await readFile(join(LIVE_DIR, 'index.js'), 'utf8')
  const registered = hostSource.includes("name: 'flow-panel'")
  return { ok: registered === false, detail: `还注册着=${registered}` }
})

check('在工作流目录但还没跑过项目时，chip 写「就绪」而不是 0/4', () => {
  // 0/4 看着像「一个阶段都没走完」，但这里其实是「目录对了，还没开工」。
  const text = textOf(chipOf(render({ inside: true, ranBefore: false, projects: [], routes: undefined }, false)))
  return { ok: text.includes('就绪'), detail: text }
})
check('跑过项目、现在一个都没有：也说就绪，不写 0/4', () => {
  // 0/4 是「一个阶段都没走完」，但空目录里根本没项目可走
  const text = textOf(chipOf(render({ inside: true, ranBefore: true, projects: [], routes: undefined }, false)))
  return { ok: !text.includes('0/4') && text.includes('就绪'), detail: text }
})

check('第 2 阶在跑时，chip 写状态词「进行中」', () => {
  // 用户要的是判词，不是计数：已通过 / 未通过 / 进行中
  const text = textOf(chipOf(render({ inside: true, projects: [project()], routes: undefined }, false)))
  return { ok: text.includes('进行中'), detail: text }
})

check('全部走完的项目：chip 写「已通过」', () => {
  const done = { ...project(), stage: 4, status: 'passed', running: false }
  const text = textOf(chipOf(render({ inside: true, projects: [done], routes: undefined }, false)))
  return { ok: text.includes('已通过'), detail: text }
})

check('阶段跑挂了：chip 写「出错了」，不跟「未通过」混', () => {
  // 子会话报错/超时是故障，「跑完了但质检判 FAIL」是结论，两件事
  const bad = { ...project(), status: '实施失败：error', running: false }
  const text = textOf(chipOf(render({ inside: true, projects: [bad], routes: undefined }, false)))
  return { ok: text.includes('出错了') && !text.includes('未通过'), detail: text }
})

check('质检判 FAIL（跑完了）：chip 写「未通过」', () => {
  const failed = { ...project(), stage: 4, status: 'qa-failed', running: false }
  const text = textOf(chipOf(render({ inside: true, projects: [failed], routes: undefined }, false)))
  return { ok: text.includes('未通过'), detail: text }
})

check('停住了的项目：chip 写「已停止」，不能写「进行中」', () => {
  // 真踩过：项目两小时前就停了，状态栏一直显示「进行中」，
  // 用户以为还在跑，等着。停下来的必须说停。
  const halted = { ...project(), stage: 3, status: 'stopped', running: false }
  const text = textOf(chipOf(render({ inside: true, projects: [halted], routes: undefined }, false)))
  return { ok: text.includes('已停止') && !text.includes('进行中'), detail: text }
})

check('收起态不渲染浮层——不占地方', () => {
  return { ok: popOf(render({ inside: true, projects: [project()], routes: undefined }, false)) === undefined }
})

// ── 点开后的全貌 ────────────────────────────────────────

const OPEN = { inside: true, projects: [project()], routes: undefined }

check('点开后渲染出浮层', () => ({ ok: popOf(render(OPEN, true)) !== undefined }))

check('浮层里四段齐全，一阶一段', () => {
  const segs = segsOf(render(OPEN, true))
  return { ok: segs.length === 4, detail: `实际 ${segs.length} 段` }
})

check('第 2 阶在跑：已过 / 进行中 / 没到 / 没到', () => {
  const classes = segsOf(render(OPEN, true)).map(node => node.props.className)
  return {
    ok: JSON.stringify(classes) === JSON.stringify([
      'pfseg is-done',
      'pfseg is-active',
      'pfseg is-idle',
      'pfseg is-idle',
    ]),
    detail: JSON.stringify(classes),
  }
})

check('每段都写明这一阶叫什么、现在什么状态', () => {
  const texts = segsOf(render(OPEN, true)).map(node => textOf(node))
  return {
    ok: ['需求', '规划', '实施', '质检'].every(label => texts.some(text => text.includes(label)))
      && texts.some(text => text.includes('已过'))
      && texts.some(text => text.includes('进行中')),
    detail: JSON.stringify(texts),
  }
})

check('浮层里能改三阶模型', () => {
  const element = render(OPEN, true)
  const selects = collect(element, node => node.type === 'select')
  const labels = collect(element, node => node.type === 'label').map(node => textOf(node))
  return {
    ok: selects.length === 3
      && ['规划', '实施', '质检'].every(label => labels.some(text => text.startsWith(label))),
    detail: `select=${selects.length} labels=${JSON.stringify(labels)}`,
  }
})

check('正在跑的时候，按钮是「停止第 2 阶」', () => {
  const text = textOf(popOf(render(OPEN, true)))
  return { ok: text.includes('停止第 2 阶'), detail: text }
})

check('停住的时候，按钮是「从第 3 阶继续」', () => {
  const element = render({ inside: true, projects: [project({ stage: 3, status: 'stopped', running: false })], routes: undefined }, true)
  const text = textOf(popOf(element))
  return { ok: text.includes('从第 3 阶继续') && text.includes('停在这一阶'), detail: text }
})

check('走完的时候，按钮禁用且写「四阶已经走完」', () => {
  const element = render({ inside: true, projects: [project({ stage: 4, status: 'passed', running: false })], routes: undefined }, true)
  const text = textOf(popOf(element))
  const disabled = collect(element, node => node.type === 'button'
    && textOf(node).includes('四阶已经走完'))[0]?.props?.disabled
  return { ok: text.includes('四阶已经走完') && disabled === true, detail: text }
})

check('不在工作流目录时，浮层说清工作流到底在哪', () => {
  // 只说「未启用」等于把人丢在原地。要给出具体路径，否则用户不知道该往哪切。
  //
  // 而且给的必须是「工作流在哪个盘」——以前显示的是会话目录，
  // 人在默认工作区（C 盘）打开就会写成「当前工作区：C:\…」，
  // 用户当场就问「我的工作流不是在 D 盘吗」。现在用宿主算出来的 wherePath。
  const text = textOf(popOf(render({
    inside: false,
    ranBefore: false,
    projects: [],
    routes: undefined,
    cwd: 'C:\\Users\\ASUS\\OneDrive\\ドキュメント\\deepseek-harness\\default-workspace',
    wherePath: 'D:\\新建文件夹 (4)\\工作流',
  }, true)))
  return {
    ok: text.includes('不在工作流目录')
      && text.includes('工作流在：D:\\新建文件夹 (4)\\工作流')
      && !text.includes('当前工作区：')
      && !text.includes('停止第'),
    detail: text,
  }
})

check('路径里已经有「工作流」就算启用——不必等它跑过一次项目', () => {
  // 之前只看 .project-flow 存不存在，新建的工作流目录永远显示「未启用」。
  const text = textOf(chipOf(render({
    inside: true,
    ranBefore: false,
    nameMatch: true,
    rootPath: 'D:\\工作流',
    suggestPath: 'D:\\工作流',
    projects: [],
    routes: undefined,
  }, false)))
  return { ok: text.includes('就绪'), detail: text }
})

check('客户端的目录名常量和宿主一致', () => {
  const host = readFileSync(join(LIVE_DIR, 'index.js'), 'utf8')
  const hostName = /const FLOW_DIR_NAME = '([^']+)'/u.exec(host)?.[1]
  const clientName = /const FLOW_DIR_NAME = '([^']+)'/u.exec(source)?.[1]
  return {
    ok: hostName !== undefined && hostName === clientName,
    detail: `宿主=${hostName} 客户端=${clientName}`,
  }
})

check('四段长条带流动斜纹的关键帧', () => ({
  ok: source.includes('@keyframes pfflow') && source.includes('.pfseg.is-active::before'),
  detail: source.includes('@keyframes pfflow') ? '' : '没有流动动画',
}))

check('不赌新语法：不用 color-mix', () => ({
  ok: !source.includes('color-mix'),
  detail: '还有 color-mix，老 Chromium 上会整条边框失效',
}))

check('浮层里有命令按钮，不用回输入框打斜杠', () => {
  const element = render(OPEN, true)
  const buttons = collect(element, node => node.type === 'button'
    && typeof node.props?.className === 'string'
    && node.props.className === 'pfcmd')
  const labels = buttons.map(node => textOf(node))
  const lines = buttons.map(node => node.props.title.split(' —— ')[0])
  return {
    // 面板上出现了「花费」，去掉了「面板」：前者是用户真要看的东西，
    // 后者返回的是一段 JSON，贴在浮层里没人看得懂。
    ok: buttons.length === 8
      && ['状态', '模型', '花费', '费率', '体检', '快照', '接续', '自检'].every(label => labels.includes(label))
      && !labels.includes('面板')
      && lines.includes('/flow-status')
      && lines.includes('/flow-cost')
      && lines.includes('/flow-diag'),
    detail: `${buttons.length} 个：${labels.join('/')}`,
  }
})

checkAsync('点命令按钮会真的把命令发出去', async () => {
  const sent = []
  resetSeeds([OPEN, true, false, ''])
  const element = registeredComponent({
    sessionId: 'session-test',
    files: filesStub,
    runCommand: async line => {
      sent.push(line)
      return { ok: true, text: '好了' }
    },
  }, {})
  const buttons = collect(element, node => node.props?.className === 'pfcmd')
  const status = buttons.find(node => textOf(node) === '状态')
  status.props.onClick()
  return { ok: sent[0] === '/flow-status', detail: JSON.stringify(sent) }
})

check('收起再打开，下方提示条必须是空的（不能残留上次那句）', () => {
  // 用户报的：工作模式未启用时点一下，下方自己冒出一段字。
  // 根因是清提示只挂在切换按钮那一条路上——点 ×、按 Esc、点外面都不清，
  // 旧提示就留到下次打开。现在 open 一变就清，这里钉住它。
  const clearsOnToggle = /useEffect\(\(\) => \{\s*setNotice\(''\)\s*\}, \[open\]\)/u.test(source)
  const clearsInToggleHandler = /if \(open === true\) setNotice\(''\)/u.test(source)
  return {
    ok: clearsOnToggle && clearsInToggleHandler === false,
    detail: `打开收起都清=${clearsOnToggle} 还挂在旧路径上=${clearsInToggleHandler}`,
  }
})

check('未启用状态下根本不渲染提示条（硬保证）', () => {
  // 光靠「收起时清空」还不够：只要别处留下过一个非空字符串，
  // 未启用状态还是会把它显示出来。所以渲染那一步也要挡一道。
  const gate = /notice === '' \|\| blind \|\| \(panel\.inside === false && panel\.projects\.length === 0\)/u.test(source)
  return {
    ok: gate,
    detail: `渲染处有状态门控=${gate}`,
  }
})

check('未启用状态下没有会写提示的调用', () => {
  // 那个分支里没有任何按钮能触发 act()，所以只要不在打开时残留，
  // 未启用状态下就永远不该出现提示条。
  const marker = 'panel.inside === false && panel.projects.length === 0'
  const from = source.indexOf(marker)
  const branch = from === -1 ? '' : source.slice(from, from + 1200)
  return {
    ok: branch !== '' && branch.includes('setNotice') === false,
    detail: `分支长度=${branch.length} 含 setNotice=${branch.includes('setNotice')}`,
  }
})
check('下拉里的模型来自本机检测，不是写死的', () => {
  const element = render(OPEN, true, filesStub, CATALOG)
  const selects = collect(element, node => node.type === 'select')
  const options = collect(selects[0], node => node.type === 'option').map(node => node.props.value)
  return {
    ok: options.includes('spawn/hy4flash') && options.includes('deepseek/deepseek-v4.1-flash'),
    detail: JSON.stringify(options),
  }
})
check('本机一个模型都没有时如实说「没检测到」，不编几个出来', () => {
  const element = render(OPEN, true, filesStub, [])
  const selects = collect(element, node => node.type === 'select')
  const labels = collect(selects[0], node => node.type === 'option').map(node => textOf(node))
  return {
    ok: labels.includes('没检测到可用模型'),
    detail: JSON.stringify(labels),
  }
})
check('源码里没有写死的模型名', () => {
  const hardcoded = ['hy4flash', 'kimi-k3.1-pro', 'deepseek-v4.1-flash']
    .filter(name => source.includes(`'${name}'`))
  return { ok: hardcoded.length === 0, detail: hardcoded.join(', ') }
})
check('模型清单从宿主那条路由取', () => ({
  ok: source.includes('plugins/dsh-project-flow/models'),
  detail: source.includes('plugins/dsh-project-flow/models') ? '' : '没有请求模型清单的路由',
}))
check('命令表里不重复放已经做成按钮的', () => {
  // 停止和继续在底部已经有按钮，模型在三个下拉里。
  // 再列一遍只是让浮层更挤，没有别的用处。
  const duplicate = ['/flow-stop', '/flow-continue', '/flow-set']
    .filter(line => source.includes(`line: '${line}'`))
  return { ok: duplicate.length === 0, detail: duplicate.join(', ') }
})

check('命令结果不再贴进浮层，只留一句短确认', () => {
  // 用户的反馈是：点状态栏下方会冒出一段看不懂的字，应该只在日志里出现。
  // 所以成功时只给一句固定确认，正文（状态表、花费表、体检清单）留在会话日志。
  const keepsAllLines = source.includes('setNotice(result.text.slice(0, 1200))')
  const shortConfirm = source.includes("setNotice('已执行 · 结果见会话日志')")
  const errorOnlyFirstLine = source.includes('reason.split')
  return {
    ok: keepsAllLines === false && shortConfirm && errorOnlyFirstLine,
    detail: `还在贴正文=${keepsAllLines} 短确认=${shortConfirm} 错误截首行=${errorOnlyFirstLine}`,
  }
})

// ── 四列面板（T5）──────────────────────────────────────
//
// 这一段验的是「新加的东西真的画出来了」，不是样式好不好看。
// 面板上面的数据来自 /panel 的 report 字段，喂进去不能崩、该出现的字得出现。

const openWith = (panel) => render(panel, true)
const PANEL_BASE = { version: '0.8.3', inside: true, routes: undefined }

check('展开态画出四列表格', () => {
  const pop = popOf(openWith({ ...PANEL_BASE, projects: [project()] }))
  const grid = collect(pop, node => node.props?.className === 'pfgrid')
  return { ok: grid.length === 1, detail: `找到 ${grid.length} 个 pfgrid` }
})

check('四列的表头是「阶段 / 状态 / 门禁 / 问题」', () => {
  const text = textOf(popOf(openWith({ ...PANEL_BASE, projects: [project()] })))
  const ok = text.includes('阶段') && text.includes('状态') && text.includes('门禁')
  return { ok, detail: text.slice(0, 200) }
})

check('顶部一条带版本号', () => {
  const text = textOf(popOf(openWith({ ...PANEL_BASE, projects: [project()] })))
  return { ok: text.includes('v0.8.3'), detail: text.slice(0, 200) }
})

check('项目带 report 时，两个折叠块都在', () => {
  const withReport = project({
    report: {
      issues: [{ id: 'Q-001', severity: 'P0', claim: '没实现', detect: 'npm test' }],
      assertions: { total: 2, pass: 1, fail: 1, unverified: 0 },
      failed: [{ req: 2, cmd: 'npm test', exit: 1, status: 'fail' }],
    },
  })
  const text = textOf(popOf(openWith({ ...PANEL_BASE, projects: [withReport] })))
  return {
    ok: text.includes('本轮没闭环 1 条') && text.includes('没过的命令 1 条'),
    detail: text.slice(0, 320),
  }
})

check('没有 report 字段也不崩——老项目的返回里没有这一项', () => {
  const text = textOf(popOf(openWith({ ...PANEL_BASE, projects: [project()] })))
  const ok = typeof text === 'string' && text.length > 0 && !text.includes('本轮没闭环')
  return { ok, detail: text.slice(0, 160) }
})

check('report 里没有问题时不画折叠块，不占地方', () => {
  const empty = project({ report: { issues: [], assertions: { total: 0, pass: 0, fail: 0, unverified: 0 }, failed: [] } })
  const text = textOf(popOf(openWith({ ...PANEL_BASE, projects: [empty] })))
  return { ok: !text.includes('本轮没闭环') && !text.includes('没过的命令'), detail: text.slice(0, 200) }
})

check('耗时算得出来才显示，算不出来就不写假数字', () => {
  // 只取汇总那一行的文本。取整个浮层的话会连 <style> 里的 CSS 一起拿到，
  // 断言就成了在 CSS 里找「5 分」，测的不是这件事。
  const sumOf = element => collect(element, node => node.props?.className === 'pfsum')[0]
  const long = project({ startedAt: '2026-11-30T09:55:00.000Z', updatedAt: '2026-11-30T10:00:00.000Z' })
  const withTime = textOf(sumOf(openWith({ ...PANEL_BASE, projects: [long] })))
  const withoutStart = textOf(sumOf(openWith({ ...PANEL_BASE, projects: [project({ startedAt: null })] })))
  return {
    ok: withTime.includes('5 分') && !withoutStart.includes('分'),
    detail: `有耗时="${withTime}"｜无耗时="${withoutStart}"`,
  }
})

for (const item of pendingChecks) {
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
  results.push({ label: item.label, ok, detail })
}

let failed = 0
for (const r of results) {
  console.log(`${r.ok ? '✔' : '✖'} ${r.label}${r.ok || r.detail === '' ? '' : `\n   → ${r.detail}`}`)
  if (!r.ok) failed += 1
}
console.log(`\n${results.length - failed}/${results.length} 通过`)
process.exit(failed === 0 ? 0 : 1)