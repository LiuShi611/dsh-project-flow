/**
 * 面板按钮的静默通道（`http/actions.mjs`）。
 *
 * 这一批要解决的两件事，都在这个文件里：
 *
 *   1. **点一下就往对话里写一条命令回执。** 宿主命令服务每次执行都会追加
 *      `command/run` + `command/done`，聊天界面把它们当消息渲染。面板上的
 *      「EN」「Lite」「停止」是界面动作，不该占聊天记录。
 *   2. **围栏不能因为多了个 POST 就松。** `/act` 能改配置，比四个只读路由
 *      更该严；但它和只读路由共用同一份同源检查，不能再写一遍。
 *
 * 这里不启真 HTTP 服务：把 register 的 handler 抠出来直接喂假 req/res，
 * 断言的是「放不放行、调没调 handler、日志里会不会多东西」。
 */
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { LIVE_DIR } from './paths.mjs'

const here = LIVE_DIR
const load = async rel => import(pathToFileURL(join(here, rel)).href + `?t=${Date.now()}`)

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

const pending = []
const checkAsync = (label, fn) => pending.push({ label, fn })

const { createActions } = await load('http/actions.mjs')
const { createGuard } = await load('http/routes.mjs')
// registry 要取规范实例：actions.mjs 里是裸 import，带 ?t= 再引会得到
// 另一个模块实例，测试里写 pfState.commands 那边看不见。
const { pfState } = await import(pathToFileURL(join(here, 'state/registry.mjs')).href)

// ── 假宿主：webServer 只记路由，effect 直接跑 ──────────────

/** 起一个假的 webServer，返回登记过的路由表。 */
function fakeHost({ connection } = {}) {
  const routes = new Map()
  const webServer = {
    register(route) {
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  }
  const webCtx = {
    get: name => {
      if (name === 'webServer') return webServer
      if (name === 'connection') return connection
      return undefined
    },
    effect(fn) {
      const off = fn()
      return () => off?.()
    },
  }
  const ctx = {
    inject(names, fn) {
      fn(webCtx)
      return () => {}
    },
    get: name => (name === 'webServer' ? webServer : undefined),
    effect: fn => fn(),
  }
  createActions(ctx)
  return routes
}

/** 假 req：只实现 actions.mjs 用到的那几个字段。 */
function fakeReq({ method = 'POST', body, headers = {} } = {}) {
  const payload = body === undefined ? '' : JSON.stringify(body)
  return {
    method,
    headers: { 'sec-fetch-site': 'same-origin', ...headers },
    async *[Symbol.asyncIterator]() {
      if (payload !== '') yield Buffer.from(payload, 'utf8')
    },
  }
}

/** 假 res：把状态码和正文记下来。 */
function fakeRes() {
  const state = { status: 0, body: '', headers: {} }
  return {
    state,
    writeHead(status, headers) {
      state.status = status
      state.headers = headers ?? {}
    },
    end(text) {
      state.body = text ?? ''
    },
  }
}

/** 调一次路由，等它把异步那段跑完。 */
async function call(route, req) {
  const res = fakeRes()
  route.handler(req, res)
  // handler 内部是 `void (async () => …)()`，让出一轮事件循环等它写完。
  for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve))
  return res.state
}

// ── 围栏 ────────────────────────────────────────────────

checkAsync('★ /act 与只读路由共用同一份同源围栏', async () => {
  // 不是「也有个围栏」，是同一份实现：两边各写一遍，改一处漏一处，
  // 而漏的那一边是能改配置的 POST。
  const { readFile } = await import('node:fs/promises')
  const actions = await readFile(join(here, 'http/actions.mjs'), 'utf8')
  const routes = await readFile(join(here, 'http/routes.mjs'), 'utf8')
  return {
    ok:
      routes.includes('export function createGuard(') &&
      actions.includes("import { createGuard } from './routes.mjs'") &&
      actions.includes('createGuard(webCtx)'),
    detail: 'routes 导出 createGuard / actions 引它',
  }
})

checkAsync('★ 跨站请求一律 403，不管方法是什么', async () => {
  const routes = fakeHost()
  const route = routes.get('/plugins/dsh-project-flow/act')
  if (route === undefined) return { ok: false, detail: '没有登记 /act 路由' }
  const out = await call(
    route,
    fakeReq({ body: { sid: 's1', line: '/flow-set 模式 lite' }, headers: { 'sec-fetch-site': 'cross-site' } }),
  )
  return { ok: out.status === 403, detail: `状态 ${out.status}` }
})

checkAsync('★ 宿主 connection 判跨站时也 403', async () => {
  const routes = fakeHost({ connection: { requestRejection: () => 403 } })
  const route = routes.get('/plugins/dsh-project-flow/act')
  const out = await call(route, fakeReq({ body: { sid: 's1', line: '/flow-set 模式 lite' } }))
  return { ok: out.status === 403, detail: `状态 ${out.status}` }
})

checkAsync('只收 POST，GET 回 405', async () => {
  const routes = fakeHost()
  const out = await call(routes.get('/plugins/dsh-project-flow/act'), fakeReq({ method: 'GET' }))
  return { ok: out.status === 405, detail: `状态 ${out.status}` }
})

// ── 命令白名单 ───────────────────────────────────────────

checkAsync('★ 不是本插件的命令一律拒（不给浏览器开静默执行别的命令的后门）', async () => {
  const routes = fakeHost()
  const route = routes.get('/plugins/dsh-project-flow/act')
  const cases = ['/plan on', '/compact', '/flowx', '/flow', '/bash ls', 'flow-status']
  const statuses = []
  for (const line of cases) {
    // 注意 `/flow` 也在里面：它是本插件的命令，但这条通道只给面板按钮用，
    // 面板上没有 /flow（要一段任务描述）。所以它被「白名单 = flow- 前缀」挡住，
    // 而 `flow-` 开头的会继续往下走，这里不启动真命令服务，所以回 503。
    const out = await call(route, fakeReq({ body: { sid: 's1', line } }))
    statuses.push(`${line}:${out.status}`)
  }
  const allowed = statuses.filter(item => item.endsWith(':200'))
  return { ok: allowed.length === 0, detail: statuses.join(' ') }
})

checkAsync('★ 少了 sid 直接拒，不猜一个默认会话', async () => {
  const routes = fakeHost()
  const out = await call(
    routes.get('/plugins/dsh-project-flow/act'),
    fakeReq({ body: { line: '/flow-set 模式 lite' } }),
  )
  return { ok: out.status === 400, detail: `状态 ${out.status} ${out.body}` }
})

checkAsync('命令服务没接上时回 503，让客户端退回命令服务', async () => {
  const before = pfState.commands
  pfState.commands = undefined
  try {
    const routes = fakeHost()
    const out = await call(
      routes.get('/plugins/dsh-project-flow/act'),
      fakeReq({ body: { sid: 's1', line: '/flow-status' } }),
    )
    return { ok: out.status === 503, detail: `状态 ${out.status} ${out.body}` }
  } finally {
    pfState.commands = before
  }
})

// ── 真的调 handler，且不碰会话日志 ─────────────────────────

/** 装一个假的 commands 服务和假 agent，看 handler 有没有被叫到。 */
function stubCommands({ handler }) {
  const calls = []
  pfState.commands = {
    find(agent, name) {
      calls.push(`find:${name}`)
      if (name !== 'flow-status') return undefined
      return {
        name,
        description: '',
        handler: async invocation => {
          calls.push(`handler:${invocation.rawInput}`)
          return handler(invocation)
        },
      }
    },
  }
  pfState.agents = { get: sid => (sid === 's1' ? { session: { header: { cwd: process.cwd() } } } : undefined) }
  return calls
}

checkAsync('★ 正常调用不产生任何 command/run 事件（这正是这个通道存在的理由）', async () => {
  const { readFile } = await import('node:fs/promises')
  const source = await readFile(join(here, 'http/actions.mjs'), 'utf8')
  // 结构性断言比「跑一遍看有没有日志」更可靠：这里根本不该出现命令服务那条路。
  const usesExecute = /commands\.execute\s*\(/u.test(source)
  const usesAppend = /appendLifecycle|session\.append/u.test(source)
  return { ok: usesExecute === false && usesAppend === false, detail: `调 execute=${usesExecute} 写日志=${usesAppend}` }
})

checkAsync('★ 命中白名单时真的调到命令定义自己的 handler', async () => {
  const calls = stubCommands({ handler: () => ({ kind: 'success', text: '好了' }) })
  const routes = fakeHost()
  const out = await call(
    routes.get('/plugins/dsh-project-flow/act'),
    fakeReq({ body: { sid: 's1', line: '/flow-status' } }),
  )
  const body = JSON.parse(out.body === '' ? '{}' : out.body)
  return {
    ok: out.status === 200 && body.ok === true && body.result?.text === '好了' && calls.includes('handler:'),
    detail: `状态 ${out.status} 调用 ${calls.join(' ')} 正文 ${out.body}`,
  }
})

checkAsync('handler 的返回值原样带回，kind 不丢', async () => {
  stubCommands({ handler: () => ({ kind: 'error', text: '不认识的阶段' }) })
  const routes = fakeHost()
  const out = await call(
    routes.get('/plugins/dsh-project-flow/act'),
    fakeReq({ body: { sid: 's1', line: '/flow-status' } }),
  )
  const body = JSON.parse(out.body === '' ? '{}' : out.body)
  return {
    ok: body.ok === true && body.result?.kind === 'error' && body.result?.text === '不认识的阶段',
    detail: out.body,
  }
})

checkAsync('★ 会话不在内存里时回 503，不拿别人的 agent 顶替', async () => {
  stubCommands({ handler: () => ({ kind: 'success', text: '不该走到这里' }) })
  const routes = fakeHost()
  const out = await call(
    routes.get('/plugins/dsh-project-flow/act'),
    fakeReq({ body: { sid: 'no-such', line: '/flow-status' } }),
  )
  return { ok: out.status === 503, detail: `状态 ${out.status} ${out.body}` }
})

checkAsync('handler 抛错回 500，不吞成成功', async () => {
  stubCommands({
    handler: () => {
      throw new Error('炸了')
    },
  })
  const routes = fakeHost()
  const out = await call(
    routes.get('/plugins/dsh-project-flow/act'),
    fakeReq({ body: { sid: 's1', line: '/flow-status' } }),
  )
  return { ok: out.status === 500 && out.body.includes('炸了'), detail: `状态 ${out.status} ${out.body}` }
})

// ── 客户端那一侧 ─────────────────────────────────────────

checkAsync('★ 客户端先走静默通道，失败才退回命令服务', async () => {
  const { readFile } = await import('node:fs/promises')
  const source = await readFile(join(here, 'client.js'), 'utf8')
  const hasSilent = source.includes('plugins/dsh-project-flow/act')
  const triesFirst =
    /const quiet = await silentAct\(sessionId, line\)\s*\n\s*if \(quiet !== undefined\) return quiet/u.test(source)
  const fallsBack = source.includes('commands.execute(sessionId, line, [])')
  return {
    ok: hasSilent && triesFirst && fallsBack,
    detail: `有通道=${hasSilent} 先走=${triesFirst} 有退路=${fallsBack}`,
  }
})

checkAsync('★ 静默通道失败时不能静默失败，必须退回', async () => {
  const { readFile } = await import('node:fs/promises')
  const source = await readFile(join(here, 'client.js'), 'utf8')
  // silentAct 里每一处失败都要 return undefined（= 让调用方退回），
  // 不能 return { ok: false } —— 那会让调用方以为「宿主明确拒绝了」，于是不退回。
  const start = source.indexOf('const silentAct = async')
  const block = source.slice(start, source.indexOf('const definitionOf', start))
  const returnsUndefined = (block.match(/return undefined/gu) ?? []).length
  const returnsFailure = /return \{ ok: false/u.test(block)
  return {
    ok: returnsUndefined >= 3 && returnsFailure === false,
    detail: `return undefined=${returnsUndefined} 假失败=${returnsFailure}`,
  }
})

checkAsync('★ 界面文案全部走词典，不留中文字面量（英文界面才有意义）', async () => {
  const { readFile } = await import('node:fs/promises')
  const source = await readFile(join(here, 'client.js'), 'utf8')
  // 允许的中文：STAGES.label（命令参数）、FLOW_DIR_NAME（真实目录名）、
  // 正则里的宿主数据前缀、以及 I18N 词典自己。
  const allowed = [
    /label: '(需求|规划|实施|质检)'/,
    /FLOW_DIR_NAME = '工作流'/,
    /raw\.startsWith\('(规划|实施|质检)失败'\)/,
    /const GATE_TEXT = \{/,
    // 词典查不到时的中文回退表；有词典就是死代码，没有也不该白屏
    /const SEG_LABEL = \{/,
    // 「继承」是 /flow-set 的参数值，翻成英文命令就发不出去
    /raw === '继承'/,
    // /flow-set 的整行命令：参数永远是中文，见 stageLabelOf 的说明
    /\/flow-set /,
    // 控制台日志是给开发者看的，不是界面文案
    /console\.log\(/,
  ]
  const lines = source.split(/\r?\n/)
  const dictStart = lines.findIndex(line => line.includes('const I18N = {'))
  const dictEnd = lines.findIndex(line => line.includes('function tr(locale, key, vars)'))
  const bad = []
  lines.forEach((line, index) => {
    if (index >= dictStart && index < dictEnd) return
    // 行尾注释不算界面文案：三元表达式里那种 `: // 说明` 也算。
    const code = line.replace(/\/\/.*$/u, '')
    const text = code.trim()
    if (text === '' || text.startsWith('*') || text.startsWith('/*')) return
    if (!/[\u4e00-\u9fa5]/u.test(code)) return
    if (allowed.some(pattern => pattern.test(code))) return
    // 正则里拿宿主写的中文状态做分支判断，属于数据不是文案。
    if (/\/[^/]*[\u4e00-\u9fa5][^/]*\/[iu]*\.test\(/u.test(code)) return
    bad.push(`${index + 1}: ${text.slice(0, 90)}`)
  })
  return { ok: bad.length === 0, detail: bad.slice(0, 6).join(' | ') }
})

for (const item of pending) {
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
