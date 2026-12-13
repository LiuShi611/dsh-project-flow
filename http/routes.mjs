/**
 * 给状态栏用的四个只读路由。同源校验，跨站一律 403。
 */
import { isAbsolute } from 'node:path'
import { settingsOf } from '../config/settings.mjs'
import { PKG_VERSION, messageOf, nowIso } from '../shared/util.mjs'
import { panelSnapshot } from '../workspace/panel.mjs'
import { cwdFromSessionStore, cwdOf } from '../workspace/paths.mjs'
import { pfState } from '../state/registry.mjs'

/**
 * Host 头是不是环回地址。
 *
 * DNS Rebinding 的防线：攻击者的域名先解析到 127.0.0.1，浏览器就把它当同源，
 * 于是 Host 头是 attacker.com 而连接落在本机。只认字面量的环回名。
 *
 * 没带 Host（HTTP/1.0 的老客户端、本地 socket 直连）按放行处理——那种请求
 * 不经过浏览器，DNS Rebinding 这条攻击路径就用不上。
 *
 * @param {unknown} hostHeader `req.headers.host`
 * @returns {boolean}
 */
function isLoopbackHost(hostHeader) {
  if (typeof hostHeader !== 'string' || hostHeader.trim() === '') return true
  const raw = hostHeader.trim().toLowerCase()
  const host = raw.startsWith('[') ? raw.slice(0, raw.indexOf(']') + 1) : raw.replace(/:\d+$/u, '')
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]'
}

/**
 * 同源围栏。四个只读路由和 `/act` 共用这一份。
 *
 * 原先它长在 `createRoutes` 里面。`/act` 也要用，而它是个 POST、能改配置，
 * 围栏只能比只读那边更严不能更松——复制一份出来两边迟早会漂，
 * 于是抽成模块级函数，谁用谁传 `webCtx` 进来。
 *
 * @param {any} webCtx 注入了 webServer 的上下文
 * @param {{ mutating?: boolean }} [options] `mutating: true` 表示这是写接口，围栏更严
 * @returns {(handler: (req: any, res: any) => any) => any}
 */
export function createGuard(webCtx, { mutating = false } = {}) {
  // 下面四个路由都是只读的，但原先没有任何来源检查：浏览器里随便哪个网页
  // 都能对 127.0.0.1 发一条简单请求。跨域拿不到响应体，可 ?cwd= 是请求方
  // 可控的，靠响应大小和耗时就能一位一位地问出某个路径下有没有项目。
  // 这层壳只放同源页面和地址栏直开，别的来源一律 403。
  // 宿主的准入检查。DSH 的 connection 服务自己有 Host/Origin 围栏和浏览器
  // 会话，它比下面这层更权威：它判跨站就一律拒。
  // 它回 401 只表示「这个请求没带浏览器会话」——地址栏直开、curl、桌面端
  // 都可能没有那个 cookie，本地诊断还要用，所以不拿 401 当拒绝。
  // 老版本宿主没有这个服务，就只靠下面这层自己判。
  const hostRejection = req => {
    try {
      const connection = webCtx.get('connection')
      if (connection === undefined || typeof connection.requestRejection !== 'function') return undefined
      return connection.requestRejection(req)
    } catch {
      return undefined
    }
  }

  return handler => (req, res) => {
    // DNS Rebinding 防护：只要带了 Host 头，就必须是环回地址。
    if (!isLoopbackHost(req.headers?.host)) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('non-loopback host blocked')
      return
    }
    const site = req.headers['sec-fetch-site']
    if (typeof site === 'string' && site !== 'same-origin' && site !== 'none') {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('cross-site blocked')
      return
    }
    // 不认 sec-fetch-site 的老客户端退回比对 Origin；只读路由允许无头命令行本地诊断，
    // 写路由（mutating）必须来自同源浏览器页面（sec-fetch-site=same-origin 或同源 Origin）。
    const origin = req.headers.origin
    if (typeof site !== 'string' && typeof origin === 'string' && origin !== '') {
      let same = false
      try {
        same = new URL(origin).host === (req.headers.host ?? '')
      } catch {
        same = false
      }
      if (!same) {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('cross-site blocked')
        return
      }
    } else if (mutating === true && site !== 'same-origin') {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('same-origin browser required')
      return
    }
    // 宿主说是跨站，一律拒；写路由上 401（缺少浏览器会话）同样拒。
    const rejection = hostRejection(req)
    if (rejection === 403) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('cross-site blocked')
      return
    }
    if (mutating === true && rejection === 401) {
      res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('session required')
      return
    }
    return handler(req, res)
  }
}

/**
 * 返回卸载函数，交给调用方挂到 ctx.effect 上。
 * 整段就是一条 ctx.inject：宿主有那个服务时才跑，服务晚到也能补上。
 */
export function createRoutes(ctx, rt) {
  const { listModelCatalog } = rt
  ctx.inject(['webServer'], webCtx => {
    const webServer = webCtx.get('webServer')
    if (webServer === undefined) return
    const localOnly = createGuard(webCtx)

    webCtx.effect(() => {
      const offPing = webServer.register({
        kind: 'exact',
        path: '/plugins/dsh-project-flow/ping',
        handler: localOnly((req, res) => {
          let stage = ''
          try {
            stage = new URL(req.url ?? '/', 'http://localhost').searchParams.get('stage') ?? ''
          } catch {
            stage = ''
          }
          pfState.clientHits.push({ stage, at: nowIso() })
          // 留够条数：现在客户端每一步都报，20 条装不下一次刷新
          while (pfState.clientHits.length > 80) pfState.clientHits.shift()
          // 只留在内存里给 /flow-diag 读。
          // 之前还往插件安装目录写 client-hits.jsonl，那是排查期间的自救手段——
          // 装到别人机器上，往自己的安装目录写文件是不该做的事（可能只读、也会留垃圾）。
          res.writeHead(204, { 'cache-control': 'no-store' })
          res.end()
        }),
      })

      // 模型清单：客户端下拉的选项全部来自这里，代码里不再写死模型名。
      // 别人的 dsh 里装了什么就用什么；一个都没有就如实返回空表。
      const offModels = webServer.register({
        kind: 'exact',
        path: '/plugins/dsh-project-flow/models',
        handler: localOnly((req, res) => {
          void (async () => {
            try {
              const catalog = await listModelCatalog()
              const body = JSON.stringify(catalog)
              res.writeHead(200, {
                'content-type': 'application/json; charset=utf-8',
                'cache-control': 'no-store',
              })
              res.end(body)
            } catch (error) {
              res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
              res.end(JSON.stringify({ providers: [], error: messageOf(error) }))
            }
          })()
        }),
      })

      // 状态栏不显示的时候，光盯着界面分不清三件事：
      // 宿主算错了、宿主算对了但浏览器没拿到、浏览器拿到了但没渲染。
      // 这个路由把它们一次说清——顺带报出当前真正在跑的是哪个版本。
      const offDiag = webServer.register({
        kind: 'exact',
        path: '/plugins/dsh-project-flow/diag',
        handler: localOnly((req, res) => {
          void (async () => {
            const version = PKG_VERSION !== '' ? PKG_VERSION : '读不到'
            // 带 ?cwd= 就现场算那一个目录，省得为了验证一个路径去开会话：
            // 宿主的逻辑对不对，一条 URL 就能问清楚。
            // 带 ?sid= 则走「会话 → 目录」那条真正的解析链，把中间每一步报出来。
            let probe = null
            try {
              const url = new URL(req.url ?? '/', 'http://localhost')
              const cwd = url.searchParams.get('cwd')
              const sid = url.searchParams.get('sid')
              if (typeof cwd === 'string' && cwd !== '') {
                const snap = await panelSnapshot(cwd, settingsOf())
                probe = {
                  cwd,
                  root: snap.root,
                  inside: snap.inside,
                  watching: snap.watching,
                  willCreate: snap.willCreate ?? null,
                  projects: snap.projects.map(item => `${item.project}:第${item.stage}阶 ${item.status}`),
                }
              } else if (typeof sid === 'string' && sid !== '') {
                // 状态栏走的就是这条：只有 sid，没有路径。
                const liveAgent = pfState.agents?.get?.(sid)
                const fromAgent = liveAgent === undefined ? undefined : cwdOf(ctx, liveAgent)
                const fromDisk = await cwdFromSessionStore(sid)
                probe = {
                  sid,
                  agentsService: pfState.agents === undefined ? '取不到' : '有',
                  agentFound: liveAgent !== undefined,
                  cwdFromAgent: fromAgent ?? null,
                  cwdFromDisk: fromDisk ?? null,
                  resolved: fromAgent ?? fromDisk ?? null,
                }
              }
            } catch (error) {
              probe = { error: messageOf(error) }
            }
            const body = JSON.stringify(
              {
                version,
                clientHits: pfState.clientHits.slice(),
                lastPanel: pfState.lastPanelReport,
                probe,
              },
              null,
              2,
            )
            res.writeHead(200, {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
            })
            res.end(body)
          })()
        }),
      })

      // 状态栏的数据出口。命令那条路只用来触发计算，真数据从这儿取——
      // commands.execute 的返回值形状不可靠，实测宿主算成功了客户端却拿到 ok=false。
      // 走 HTTP 就绕开了那层包装，不依赖任何插件间的调用约定。
      //
      // 用一个会话 id 问出它的工作目录。状态栏那条 HTTP 路只有 sid，没有路径；
      // 宿主这边认得会话，可以直接问。会话不在内存里就问不出来，返回 undefined，
      // 调用方如实回 empty，而不是拿别人的数据顶上。
      const resolveSessionCwd = async sid => {
        try {
          // 优先用活着的会话表：注入了才拿得到，见上面 agents 的说明。
          const live = pfState.agents?.get?.(sid)
          if (live !== undefined) {
            const fromLive = cwdOf(ctx, live)
            if (typeof fromLive === 'string' && isAbsolute(fromLive) && fromLive !== '') return fromLive
          }
          // 会话不在内存里（冷会话、刚重启、或者 agents 没注入上）：
          // 退到磁盘上的会话记录，它的 identity.cwd 就是当时的目录。
          return await cwdFromSessionStore(sid)
        } catch {
          return undefined
        }
      }
      const offPanel = webServer.register({
        kind: 'exact',
        path: '/plugins/dsh-project-flow/panel',
        handler: localOnly((req, res) => {
          void (async () => {
            let body
            try {
              const url = new URL(req.url ?? '/', 'http://localhost')
              const cwd = url.searchParams.get('cwd')
              const sessionId = url.searchParams.get('sid')
              const sid = typeof sessionId === 'string' && sessionId !== '' ? sessionId : undefined

              // 有 cwd 就用；没有就拿 sid 去问宿主「这个会话的工作目录在哪」。
              //
              // 这一步是必须的：客户端那边的 workspaceFiles 服务在有些 profile 里
              // 根本不存在（实测本项目就是 svc-nofiles），它连自己的目录都读不到，
              // 更别说把 cwd 传上来了。状态栏因此整块空着——数据在这边明明算得出来。
              // 宿主自己认得会话，就别要求浏览器先知道路径。
              let resolved = typeof cwd === 'string' && cwd !== '' ? cwd : undefined
              if (resolved === undefined && sid !== undefined) {
                resolved = await resolveSessionCwd(sid)
              }

              const snap =
                resolved === undefined ? undefined : await panelSnapshot(resolved, settingsOf(), undefined, sid)
              body = JSON.stringify(snap === null || snap === undefined ? { empty: true } : snap)
            } catch (error) {
              body = JSON.stringify({ empty: true, error: messageOf(error) })
            }
            res.writeHead(200, {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
            })
            res.end(body)
          })()
        }),
      })

      return () => {
        offPing()
        offModels()
        offDiag()
        offPanel()
      }
    })
  })
}
