/**
 * 面板按钮的静默执行通道。
 *
 * 为什么不用 `remote.commands.execute`：宿主的命令服务每执行一次都会往会话
 * 日志里追加两条事件（`command/run` 和带 text 的 `command/done`），聊天界面
 * 把它们当消息渲染出来。于是用户每点一下状态栏上的「EN」或「Lite」，
 * 对话里就多一行 `> /flow-set · 已切到 English…`——连点十下就是十条。
 * 那些是界面动作，不是对话内容，不该占聊天记录。
 *
 * 所以这里直接把命令定义里的 handler 叫起来，绕开命令服务那层生命周期：
 * 同样的实现、同样的返回值，只是不落会话日志。
 *
 * 三条约束：
 *   1. **只走同源 POST**，和那四个只读路由同一套围栏（见 routes.mjs 的 localOnly）。
 *   2. **只认这个插件自己注册的命令名**（`flow-` 前缀）。放开任意命令名等于
 *      给浏览器开了一条绕过命令服务的后门，别的插件的命令也会被静默执行。
 *   3. **失败就让调用方退回命令服务**。取不到 agent、找不到定义、handler 抛错，
 *      一律回 5xx/4xx，客户端据此走老路——宁可多一条日志，也不能点了没反应。
 */
import { messageOf } from '../shared/util.mjs'
import { pfState } from '../state/registry.mjs'
import { createGuard } from './routes.mjs'

/** 这个插件注册的命令都长这样；别的一律不接。 */
const OWN_PREFIX = 'flow'

/**
 * 拆一行斜杠命令。语法与宿主的解析器一致：
 * 开头 `/`、名字是小写字母数字加 `_` `-`，其后全是 rawInput（含分隔空格）。
 *
 * @param {string} line
 * @returns {{ name: string, rawInput: string } | undefined}
 */
function parseLine(line) {
  if (typeof line !== 'string' || line.startsWith('/') !== true) return undefined
  const match = /^\/([a-z][a-z0-9_-]*)(?:\s([\s\S]*))?$/u.exec(line)
  if (match === null) return undefined
  return { name: match[1], rawInput: match[2] ?? '' }
}

/** 只放这个插件自己的命令过去。 */
function isOwnCommand(name) {
  return name === OWN_PREFIX || name.startsWith(`${OWN_PREFIX}-`)
}

/** 从请求体里读 JSON。超过 64 KB 直接拒——这里只该收到一行命令。 */
async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 65536) throw new Error('body too large')
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim() === '') return undefined
  return JSON.parse(text)
}

/**
 * 把一次调用交给命令定义自己的 handler。
 *
 * 拿不到 agent 就返回 undefined：有些命令要读会话（`cwdOf` 从 agent 上取目录），
 * 没有 agent 时它们会静默落到 process.cwd()，产物就写错地方了。
 */
async function invoke({ commands, sid, name, rawInput }) {
  const agent = pfState.agents?.get?.(sid)
  if (agent === undefined) return undefined
  const definition = commands.find(agent, name)
  if (definition === undefined || typeof definition.handler !== 'function') return undefined
  const invocation = Object.freeze({
    commandId: `panel-${Date.now()}`,
    agent,
    rawInput,
    attachments: Object.freeze([]),
    signal: undefined,
  })
  const output = await definition.handler(invocation)
  if (output === null || typeof output !== 'object') return undefined
  return { kind: typeof output.kind === 'string' ? output.kind : 'success', text: output.text }
}

/**
 * 返回卸载函数，交给调用方挂到 ctx.effect 上。
 *
 * @param {any} ctx 插件上下文
 */
export function createActions(ctx) {
  ctx.inject(['webServer'], webCtx => {
    const webServer = webCtx.get('webServer')
    if (webServer === undefined) return
    // 围栏和那四个只读路由共用一份实现，别各写一遍。
    const localOnly = createGuard(webCtx, { mutating: true })
    webCtx.effect(() => {
      const off = webServer.register({
        kind: 'exact',
        path: '/plugins/dsh-project-flow/act',
        handler: localOnly((req, res) => {
          void (async () => {
            const fail = (status, error) => {
              res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
              res.end(JSON.stringify({ ok: false, error }))
            }
            if (req.method !== 'POST') {
              fail(405, 'POST only')
              return
            }
            try {
              const body = await readBody(req)
              const line = typeof body?.line === 'string' ? body.line.trim() : ''
              const sid = typeof body?.sid === 'string' && body.sid !== '' ? body.sid : undefined
              if (sid === undefined) {
                fail(400, 'missing sid')
                return
              }
              const parsed = parseLine(line)
              if (parsed === undefined || isOwnCommand(parsed.name) !== true) {
                fail(400, 'not an own command')
                return
              }
              const commands = pfState.commands
              if (commands === undefined || typeof commands.find !== 'function') {
                fail(503, 'commands service unavailable')
                return
              }
              const result = await invoke({ commands, sid, ...parsed })
              if (result === undefined) {
                // 交给客户端退回命令服务：那条路一定会留日志，但至少点得动。
                fail(503, 'no agent or no such command')
                return
              }
              res.writeHead(200, {
                'content-type': 'application/json; charset=utf-8',
                'cache-control': 'no-store',
              })
              res.end(JSON.stringify({ ok: true, result }))
            } catch (error) {
              if (error?.message === 'body too large') {
                fail(413, 'body too large')
              } else if (error instanceof SyntaxError) {
                fail(400, `invalid json: ${messageOf(error)}`)
              } else {
                fail(500, messageOf(error))
              }
            }
          })()
        }),
      })
      return () => {
        off()
      }
    })
  })
}
