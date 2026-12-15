/**
 * 执行守护器：三个熔断，各自独立，互不干扰。
 *
 *   次数熔断 —— Execution_Log.md 里同一个错出现 N 次，判为死循环
 *   活性巡检 —— 一段时间内既没写文件也没有 API 返回，判为静默挂死
 *   预算熔断 —— 每次 API 调用前查累计花费，超了硬断
 *
 * 设计上刻意不碰 runPipeline 的流程逻辑：它只对外提供一个 signal、
 * 一个 beforeAttempt、一个 afterStage。熔断时 abort signal，主流程
 * 那边一取消，runStage 自然收尾。
 *
 * 纯 Node，无外部依赖，不读 ctx。
 */

import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import {
  BUILTIN_PRICE,
  FALLBACK_PRICE,
  parseOverrideTable,
  priceFor,
  resolvePriceTable as resolvePriceTableFrom,
  worstPrice as worstPriceFrom,
} from './prices.mjs'

export const FAULT = {
  REPEAT: 'FAULT_HUMAN_INTERVENTION_REQUIRED',
  SILENT: 'FAULT_SILENT_HANG',
  STALL: 'FAULT_TOOL_STALLED',
  BUDGET: 'FAULT_BUDGET_EXCEEDED',
}

/**
 * 一个工具最多允许跑多久（毫秒）。超了才算卡住。
 *
 * 这个数是给「渲染、编译、跑测试」这类活留的：30 秒竖屏成片渲 5 条，
 * ffmpeg 老老实实跑九分钟，中途一个字都不吐——它不是在挂死，它是在干活。
 * 默认 30 分钟，够渲一部长片；真要跑更久的活，配置里调 toolStallCapMs。
 * 这条只在读不到 agent 状态时才生效——它说自己在 running 的时候不看这个数。
 */
/**
 * 读不到 agent 状态、同时有工具在跑时，最多容忍多久。
 *
 * 这不是「干活太久了判死」，而是**三重失效兜底**：事件通道断了、agent 对象
 * 拿不到、只剩下一个工具计数。这种情况下除了它的持续时间没有任何信息，
 * 才拿这个数当上限。正常状态（agent 说自己在 running）不受它约束。
 */
const DEFAULT_TOOL_STALL_CAP_MS = 1800000

/**
 * 进程级共享预算池。
 *
 * 为什么需要（RT-048③）：守护器是**每个项目一个**（execute-run 里 new Watchdog）。
 * 于是 `budgetUsd: 1` + `maxConcurrentProjects: 2` 的实际上限是 $2——两个项目
 * 各拿一份 1 美元的上限，谁都没超，加起来是两倍。用户配的是一个数，实际能花
 * 的是「那个数 × 并发数」。这不是设计选择，是漏。
 *
 * 做法：同一个进程里、同一个限额的 breaker 加入同一个池；判断时**两边都看**
 * ——自己那份（单项目别超）和池子总量（加起来别超）。池子里的数不另记一份账，
 * 而是把成员各自的 enforcedUsd 现算加起来：没有重复记账，也不会因为读取次数
 * 不同而对不上。
 *
 * 只在**确实共用一份配置**的场景启用（execute-run 走这里）。单测里直接
 * `new BudgetBreaker({ limitUsd })` 不传 pool，行为与以前完全一致——那些用例
 * 测的是「这个 breaker 自己的上限」，不该被别的实例影响。
 */
export class SharedBudgetPool {
  #members = new Set()
  #limitUsd

  constructor(limitUsd) {
    this.#limitUsd = limitUsd
  }

  get limitUsd() {
    return this.#limitUsd
  }

  get size() {
    return this.#members.size
  }

  join(breaker) {
    this.#members.add(breaker)
    return () => {
      this.#members.delete(breaker)
    }
  }

  /** 池子里所有成员加起来花了多少。现算，不另记一份账。 */
  get spentUsd() {
    let total = 0
    for (const member of this.#members) {
      const value = member.enforcedUsd
      if (Number.isFinite(value)) total += value
    }
    return total
  }

  /** 池子总量到线了没有。0 = 不限，永远不到线。 */
  get exceeded() {
    if (this.#limitUsd === 0) return false
    return this.spentUsd >= this.#limitUsd
  }

  /** 池子里还有几个项目在跑。停机说明里要说这个数。 */
  get projectCount() {
    return this.#members.size
  }
}

/** 进程级池表：限额 → 池。同一个限额的项目共用一份。 */
const POOLS = new Map()

/**
 * 取这个进程里「限额为 limitUsd」的那个共享池。
 *
 * 按限额分池而不是只做一个全局池：两个项目配了不同的预算时，它们本来就不该
 * 共用一个上限；而配了同一个数的项目，用户的意思就是「一共这么多」。
 */
export function sharedBudgetPool(limitUsd) {
  const limit = typeof limitUsd === 'number' && Number.isFinite(limitUsd) && limitUsd >= 0 ? limitUsd : 0
  let pool = POOLS.get(limit)
  if (pool === undefined) {
    pool = new SharedBudgetPool(limit)
    POOLS.set(limit, pool)
  }
  return pool
}

/** 测试用：清空池表。 */
export function resetSharedBudgetPools() {
  POOLS.clear()
}

export class WatchdogFault extends Error {
  constructor(code, detail) {
    super(`[${code}] ${detail}`)
    this.name = 'WatchdogFault'
    this.code = code
    this.detail = detail
  }
}

/**
 * 价目表的唯一实现在 prices.mjs。
 *
 * 这里只做转发，不再自己维护一份——以前 watchdog 和 index.js 各存一套价，
 * 空表时的处理还不一样，同一个项目能报出两个差好几倍的钱数。
 * 现在两边都从这里走，改价只改 prices.mjs 一处。
 */
export function resolvePriceTable(raw, models) {
  return resolvePriceTableFrom(raw, models)
}

/** 表里最贵的一档。查不到模型的价钱时用它兜底，宁可估高。 */
export function worstPrice(table) {
  return worstPriceFrom(table)
}

/** 内置已知价，给老调用方留的名字。 */
const DEFAULT_PRICE = BUILTIN_PRICE

/**
 * 美元折人民币的默认汇率。
 *
 * 价目表里全是美元/百万 token，用户的账单是人民币。
 * 只在这个值没被配置覆盖时才用它——真正生效的是 settings.cnyRate
 * （cordis.patch.yml 里默认 7，可以用 /flow-set 或 project-flow.json 改）。
 *
 * 这里**必须**接受外部传入，不能自己写死：以前这里固定 7.2，
 * 而配置里是 7，同一个项目在 /flow-cost 和证据包里会报出两个不同的钱数。
 */
export const CNY_RATE = 7.2

/** 心跳扫描跳过这些目录：不让守护器自己的日志给自己当心跳。 */
const SKIP_DIRS = new Set([
  '.project-flow',
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  'dist',
  'build',
  'target',
  '.next',
])

/**
 * 把一行日志归成一个错误指纹。
 *
 * 规则刻意放宽，否则同一个错因为行号偏移或对象名不同就认不出来，永远到不了阈值：
 *   - 行号一律抹掉
 *   - 中文错误描述后面的具体对象名（模块名、文件名）也抹掉，只留错误类别
 *   - 错误码先转大写再匹配，免得大小写让它分成两类
 */
export function fingerprint(line) {
  if (typeof line !== 'string') return ''
  /**
   * 先把 URL 整段摘掉。
   *
   * 不摘的话 `http://127.0.0.1:15721` 会先被下面「文件:行号」那条规则当成
   * `127.0.0.1:15721`，再被「去尾部标识符」啃成 `//127.0.0.1`——同一个地址
   * 出现三次就熔断。2026-12-06 那次 live 运行的第三次熔断就是这么来的：
   * 日志里反复出现的是模型配置的 base_url，不是错。白烧了一轮 resume 加
   * 十三遍判据，用户看到的是「判定死循环」。
   *
   * 摘掉 URL 不影响真错误：`ECONNREFUSED http://…` 剩下的错误码还在。
   */
  const text = line.replace(/\b[a-z][\w+.-]*:\/\/[^\s"'`）)]*/giu, ' ').trim()
  if (text === '') return ''
  const hits = []

  // 错误码只认 errno 白名单，大小写都算（ENOENT 和 enoent 是同一个东西）。
  // 不能用「E + 3~10 个大写字母」这种形状匹配：整行转大写之后，EVIDENCE、EXPORT、
  // EXECUTION 这类普通词全满足这个形状，会被当成错误码计数，正常运行攒够三次就误熔断。
  const code =
    /\b(ENOENT|EACCES|EPERM|EEXIST|ENOTDIR|EISDIR|ENOSPC|EMFILE|ENFILE|ETIMEDOUT|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|EADDRINUSE|EADDRNOTAVAIL|EPIPE|EAGAIN|EINTR|EINVAL|ENOMEM|ENOTEMPTY|ELOOP|ENAMETOOLONG|EROFS|EXDEV|EBUSY|EIO|ENODEV|ENXIO|ESPIPE|EOVERFLOW|ENOTSUP|EOPNOTSUPP|ESRCH|ECHILD)\b/iu.exec(
      text,
    )
  if (code !== null) hits.push(code[1].toLowerCase())

  const rules = [
    /(?:Error|Exception|错误|失败|异常)[:：]\s*([^\n]{0,100})/u,
    // 文件:行号 → 只留文件名。必须带已知扩展名：不然 `127.0.0.1:15721` 这种
    // IP:端口也会被当成源码位置，而它跟「代码第几行出错」毫无关系。
    /([\w./-]+\.(?:mjs|cjs|js|ts|tsx|jsx|py|rb|go|rs|java|kt|php|cs|cpp|cc|c|h|hpp|json|ya?ml|toml|md|txt|log|sh|ps1|bat|cmd)):(\d+)/iu,
    /(command not found|permission denied|timed out|no such file|模块不存在|命令不存在|权限不足)/iu,
    /(cannot find module|is not a function|is not defined|undefined is not)/iu,
  ]
  for (const re of rules) {
    const m = re.exec(text)
    if (m === null) continue
    const raw = (m[1] ?? m[0]).trim().toLowerCase().replace(/:\d+/gu, '')
    // 去掉尾部挂着的英文标识符：「模块不存在 webpack」和「模块不存在 vite」是同一类
    const core = raw.replace(/[\s:：]*[a-z0-9_.\-/[\]]+$/u, '').trim()
    hits.push((core === '' ? raw : core).slice(0, 80))
  }
  return hits.join('|')
}

/**
 * 次数熔断：盯 Execution_Log.md。
 *
 * 靠 offset 只看新增内容。每次读整份的话，同一句话会被重复计数，
 * 第二轮返工就误熔断。
 */
export class RepeatBreaker {
  #logPath
  #offset = 0
  #seen = new Map()
  #limit
  #tripped

  constructor({ logPath, limit = 3 }) {
    this.#logPath = logPath
    this.#limit = limit
  }

  /** 每阶结束后调一次。返回命中的指纹和次数，没命中返回 undefined。 */
  async check() {
    if (this.#tripped !== undefined) return this.#tripped
    const text = await readFile(this.#logPath, 'utf8').catch(() => '')
    if (text.length <= this.#offset) return undefined
    const fresh = text.slice(this.#offset)
    this.#offset = text.length

    for (const line of fresh.split(/\r?\n/u)) {
      const key = fingerprint(line)
      if (key === '') continue
      const n = (this.#seen.get(key) ?? 0) + 1
      this.#seen.set(key, n)
      if (n >= this.#limit) {
        this.#tripped = { key, count: n }
        return this.#tripped
      }
    }
    return undefined
  }

  /** 导出统计，写进 state.json 供 project_status 看。 */
  summary() {
    const top = [...this.#seen.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5)
    return top.map(([key, n]) => ({ key, count: n }))
  }
}

/**
 * 活性巡检：四条信号，取较新的那条算「活着」。
 *
 *   文件写入 —— 扫工作区 mtime
 *   子会话输出 —— 流式收到一段就 touch 一次
 *   API 返回 —— 每阶结束 beat 一次
 *   工具在跑 —— tool/call 与 tool/result 之间的那一段
 *
 * 第二条（touch）是补的一个洞：以前只有「每阶结束」才 beat，一阶跑一小时，
 * 中间那一个小时在探针眼里跟卡死没区别。实测踩过——实施子会话一直在吐 token、
 * 一直在写渲染图，累计 260k token / 114 步，却因为单阶超过 900 秒被判了
 * FAULT_SILENT_HANG 掐掉。真正的静默是「连一个 token 都不再吐」，
 * 只有接到了流上才分得出来。
 *
 * 第四条（busy）是再补的一个洞，而且比第二条更隐蔽：**光有心跳救不了长命令**。
 * 子会话调 bash 跑 ffmpeg，发出 tool/call 之后就没有下一个事件了——命令跑多久，
 * 事件流就断多久。2026-12-03 那个「五个 30 秒成片」的活就是这么被掐掉的：
 * 五条 1080×1920 竖屏渲染花了九分钟，期间不吐 token、不写文件、没有 API 往返，
 * 三条信号全断，探针判定静默挂死，而产物十二条要求逐条全对。
 *
 * 所以「有一个工具还没返回」本身就得算活着。但不能算免死金牌：一个命令卡住
 * 三小时和真挂死没有区别，所以给了 toolStallCapMs 上限——超了照样判，只是判的
 * 理由和控制码跟静默挂死分开（FAULT_TOOL_STALLED），重试策略也应当不同。
 * 上限只在「读不到 agent 状态」这条路上生效：能读到 agent 且它说自己 running 时，
 * 由上一条（RUNNING 永不判死）负责，这里不插手。
 *
 * 跳掉 .project-flow 是关键：那里面 run.log 一直在写，
 * 算进来等于心跳永远新鲜，这个熔断就废了。
 */
export class LivenessProbe {
  #cwd
  #windowMs
  #lastFileWrite = 0
  #lastBeat = Date.now()
  #lastTouch = 0
  #timer
  #onSilent
  #fired = false
  /** 还没返回的工具个数。>0 表示子会话卡在一条命令里，不是在挂死。 */
  #busy = 0
  #busySince = 0
  #toolStallCapMs
  #busyLabel = ''
  /**
   * 子会话本体，用来问它忙不忙。
   *
   * 这是第二条「它在干活」的路，而且比事件可靠得多。事件通道会因各种原因
   * 接不上——回调签名变了、activation 不是 local、归属过滤误杀——一断就
   * 整条保护静默失效，而且看不出来。`agent.status` 是宿主自己的状态机，
   * 读一个字段就行，不需要任何通道。
   */
  #agent
  #agentSince = 0
  #agentSeen = 0
  #agentBusy = 0
  /** 这一阶到现在为止，agent 有没有说过自己在 running（用于诊断输出）。 */
  #agentEverRan = false
  /** 上一次观测到的会话日志序号。undefined 表示还没读到过。 */
  #lastSeq
  /** 序号往前长过几次。0 表示这条信号一次都没工作。 */
  #seqMoved = 0

  /**
   * @param {{ cwd: string, windowMs: number, onSilent: (seconds: number, info?: object) => void,
   *   toolStallCapMs?: number, busyCapMs?: number }} options
   */
  constructor({ cwd, windowMs, onSilent, toolStallCapMs, busyCapMs }) {
    this.#cwd = cwd
    this.#windowMs = windowMs
    this.#onSilent = onSilent
    const cap = toolStallCapMs ?? busyCapMs
    this.#toolStallCapMs = Number.isFinite(cap) && cap > 0 ? cap : DEFAULT_TOOL_STALL_CAP_MS
    // 间隔跟着窗口走：窗口小就查得勤，窗口大就不折腾。
    // 下限 200ms 是为了测试能验到判定本身，不是为了让线上跑这么快。
    const interval = Math.min(15000, Math.max(200, Math.floor(windowMs / 4)))
    this.#timer = setInterval(() => void this.#tick(), interval)
    this.#timer.unref?.()
  }

  setWindow(ms) {
    if (typeof ms === 'number' && ms > 0) this.#windowMs = ms
  }

  setToolStallCap(ms) {
    if (typeof ms === 'number' && ms > 0) this.#toolStallCapMs = ms
  }

  beat() {
    this.#lastBeat = Date.now()
    this.#fired = false
  }

  /**
   * 子会话还在出东西：吐一段文本、跑完一次工具、回了一帧流。
   * 这是「活着」最直接的证据，比文件 mtime 更早、更灵敏。
   */
  touch() {
    this.#lastTouch = Date.now()
    if (this.#fired === true) this.#fired = false
  }

  /**
   * 模型吐出了一帧。只看 chunk 帧（含纯思考期的 reasoning-delta）。
   * @param {{type?: string}} frame 宿主发来的 AssistantStreamFrame
   */
  streamFrame(frame) {
    const kind = typeof frame?.type === 'string' ? frame.type : ''
    if (kind !== 'chunk') return
    this.#lastTouch = Date.now()
    if (this.#fired === true) this.#fired = false
  }

  /**
   * 一个工具开始跑。
   *
   * 从这里到对应的 toolEnd 之间，探针当它活着——不管中间多久没别的动静。
   * 只记个数不记 id：并行工具调用、报错不返回都会让配对错位，
   * 与其猜得精细，不如按个数加总，再加两道兜底（busyCap 与 resetBusy）。
   */
  toolStart(label) {
    if (this.#busy === 0) {
      this.#busySince = Date.now()
      this.#busyLabel = typeof label === 'string' ? label : ''
    }
    this.#busy += 1
    this.#lastTouch = Date.now()
  }

  /** 一个工具返回了。计数减到 0 就把计时重置，别让上一段的时长记到下一段头上。 */
  toolEnd() {
    this.#busy = Math.max(0, this.#busy - 1)
    this.#lastTouch = Date.now()
    if (this.#busy === 0) {
      this.#busySince = 0
      this.#busyLabel = ''
    }
  }

  /**
   * 强制把「有工具在跑」清零。
   *
   * 子会话被取消时，正在跑的工具不会再有 tool/result——不同步的话计数会泄漏，
   * 下一阶一上来就在 busy 状态里，静默熔断整个失效。所以每阶开始和结束各清一次。
   */
  resetBusy() {
    this.#busy = 0
    this.#busySince = 0
    this.#busyLabel = ''
  }

  /**
   * 盯住这个子会话，之后每次 tick 直接问它忙不忙。
   *
   * @param agent 带 `status` 字段的宿主 agent 对象；传 undefined 表示不知道
   */
  watchAgent(agent) {
    this.#agent = agent
    this.#agentSince = 0
    // 统计在挂上新 agent 时清零：留着上一阶的数只会让人读错。
    this.#agentSeen = 0
    this.#agentBusy = 0
    // 序号基线也要重取：留着上一阶的末序号，下一阶第一次 tick 会看到
    // 「序号跳回去了」或者「一上来就长了」，两种都是假信号。
    this.#lastSeq = undefined
    this.#seqMoved = 0
    // 「这一阶有没有跑起来过」也要清。
    //
    // 探针可能跨阶复用（watchdog 只有一个 liveness），上一阶确实 running 过，
    // 这一阶从第一秒就卡死。不清的话诊断日志会说「它曾经在跑」——那句话对
    // 这一阶是假的，而且正好会把人往「是不是模型在想着」引，掩盖真卡死。
    this.#agentEverRan = false
  }

  /** 松手。只清 agent 本身，统计留着给调用方读——那是诊断用的证据。 */
  clearAgent() {
    this.#agent = undefined
    this.#agentSince = 0
  }

  /** 观测统计：问了几次、其中几次它不闲。用来判断这条路有没有真的接通。 */
  get agentStats() {
    return { seen: this.#agentSeen, busy: this.#agentBusy }
  }

  get busyCount() {
    return this.#busy
  }

  /** 主信号说了算：agent 现在是不是 running。 */
  get agentWorking() {
    if (this.#agent === undefined) return false
    const status = this.#agent.status
    return typeof status === 'string' && status !== 'idle'
  }

  get idleMs() {
    return Date.now() - Math.max(this.#lastFileWrite, this.#lastBeat, this.#lastTouch)
  }

  /**
   * 会话日志的当前序号。
   *
   * 这是第四条保活信号，也是**唯一一条不依赖任何事件通道**的：宿主的
   * `session.seq` 就是日志长度（`seq = log.length`），子会话每 append 一个事件
   * 它就加一。读一个整数，不需要注册监听、不需要猜事件名、不会被归属过滤误杀。
   *
   * 为什么需要它（实测踩到）：`ancient-lamps-deck` 那一趟十小时，每一阶都报
   * 「三条信号都没工作（0 个事件，0 帧模型输出，0 次工具调用）」。查下来是两个
   * 各自独立的坑：
   *
   *   ① `agent/assistant-stream` 的 payload **只有 `frame`，没有 `agent` 字段**
   *      （见 dsh-agent-loop 的 `this.dispatch.emit("agent/assistant-stream", { frame })`），
   *      而 `stage.mjs` 写的是 `if (payload?.agent !== child) return`——那个判断
   *      永远为真，帧信号被自己的过滤全吃掉。
   *   ② `session/event` 的回调参数是 `(session, event)`，归属判断要拿
   *      `session` 和子会话比；这条在 DSH 上是对的，但一旦宿主换了签名或
   *      activation 不是 local，它同样静默归零，而且**看不出来**。
   *
   * 所以保活不能只挂在那两条通道上。序号是朴素的、可观测的，而且和「子会话
   * 到底有没有在动」直接对应。
   *
   * @returns {number|undefined} 读不到返回 undefined（别把它当成 0，那是「确实没动」）
   */
  get sessionSeq() {
    return this.#sessionSeqOf()
  }

  /** 读子会话日志长度。任何异常都返回 undefined，绝不让心跳自己抛。 */
  #sessionSeqOf() {
    try {
      const seq = this.#agent?.session?.seq
      return typeof seq === 'number' && Number.isFinite(seq) ? seq : undefined
    } catch {
      return undefined
    }
  }

  /** 上一次观测到的序号，以及「序号真的动过」的次数（诊断用）。 */
  get seqStats() {
    return { last: this.#lastSeq, moved: this.#seqMoved }
  }

  async #tick() {
    if (this.#fired) return

    // 〇、先看会话日志有没有往前长。这条在最后一道兜底之前：
    //    它证明的是「子会话确实在往日志里写东西」，比事件通道可信。
    const seq = this.#sessionSeqOf()
    if (seq !== undefined) {
      if (this.#lastSeq === undefined) {
        this.#lastSeq = seq
      } else if (seq > this.#lastSeq) {
        this.#seqMoved += 1
        this.#lastSeq = seq
        this.#lastBeat = Date.now()
        this.#fired = false
      }
    }

    // 一、先问 agent：它在 running 吗。主信号不设任何上限——有心跳就不能停。
    if (this.#agent !== undefined) {
      this.#agentSeen += 1
      const status = this.#agent.status
      if (typeof status === 'string') {
        if (status !== 'idle') {
          this.#agentBusy += 1
          this.#agentEverRan = true
          this.#lastTouch = Date.now()
          if (this.#agentSince === 0) this.#agentSince = Date.now()
          return
        }
        this.#agentSince = 0
      }
    }

    // 二、三重失效兜底：只在读不到 agent 状态且有工具在跑时按 toolStallCapMs 判死。
    const hasAgentStatus = this.#agent !== undefined && typeof this.#agent.status === 'string'
    if (this.#busy > 0 && !hasAgentStatus) {
      const held = Date.now() - this.#busySince
      if (held <= this.#toolStallCapMs) return
      this.#fired = true
      this.#onSilent(Math.max(1, Math.round(held / 1000)), {
        stalledTool: true,
        label: this.#busyLabel,
        busyCount: this.#busy,
        noAgentStatus: true,
      })
      return
    }

    // 三、兜底：agent 说 idle 或读不到状态时，按静默窗口判死。
    const newest = await newestMtime(this.#cwd, 0)
    if (newest > this.#lastFileWrite) this.#lastFileWrite = newest
    if (this.idleMs > this.#windowMs) {
      this.#fired = true
      this.#onSilent(Math.round(this.idleMs / 1000), {
        noAgentStatus: !hasAgentStatus,
        agentEverRan: this.#agentEverRan,
        // 序号有没有动过：这是判断「事件通道死了还是真的没动静」的关键证据。
        seqMoved: this.#seqMoved,
      })
    }
  }

  dispose() {
    clearInterval(this.#timer)
  }
}

/** 工作区里最新的文件 mtime。限深限目录，别把整个盘扫一遍。 */
async function newestMtime(dir, depth) {
  if (depth > 6) return 0
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  let newest = 0
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      const sub = await newestMtime(full, depth + 1)
      if (sub > newest) newest = sub
      continue
    }
    const info = await stat(full).catch(() => undefined)
    if (info !== undefined && info.mtimeMs > newest) newest = info.mtimeMs
  }
  return newest
}

/**
 * 预算熔断。
 *
 * 拿不到真实 usage，按字符估：中文约 1.5 字一 token，英文约 4 字符，
 * 取 2.5 字符一 token 是个折中。估偏的方向不确定，所以上限要设得紧一点。
 */
export class BudgetBreaker {
  #limitUsd
  #price
  #input = 0
  #output = 0
  #models = []
  #cnyRate
  /** 用户配置的价目表（已解析），查不到的模型靠它走族估算。 */
  #overrides = {}
  /**
   * 按模型分开记账：model → { input, output }。
   *
   * 以前只有一个总数，出账时拿「用过的最贵那档单价」去乘全部 token——
   * 规划用 kimi（$0.60/$2.40）、实施用 flash（$0.14/$0.28），
   * 结果实施那几百万 token 也按 kimi 的价算，报出来的钱能虚高好几倍。
   * 用户要的是「按各个模型的费率统计」，那就必须分开存、分开算。
   */
  #byModel = new Map()
  #current = ''
  /**
   * 按阶段记账：stage → Map(model → { input, output })。
   *
   * 以前只有「按模型」一维，客户问「规划花了多少、实施花了多少、质检花了多少」
   * 时答不上来——`byStage` 那个字段只是调用次数，不是钱。
   * 这里记的是原始 token，出账时按各自模型的单价算，不是拿一个均价乘总数。
   */
  #byStage = new Map()
  #stage = ''
  /**
   * 宿主实报的累计用量。
   *
   * 这一格是 0.14.0 加的核心：以前预算只看按字符估出来的 token，而宿主
   * （Codex）每个 turn 结束都在 `turn.completed` 里报真账。两个数量级差 50 倍
   * ——估 2200、实报 11 万——预算就成了摆设：插件觉得还很宽裕，实际早超了。
   *
   * 现在两边都记，判断时取大的那个。宁可早停，也不要在超支之后才发现。
   */
  #actual = { input: 0, output: 0, cached: 0, turns: 0, seen: false }
  /** 共享池（并发多项目时的进程内总上限）。不传就独立记账。 */
  #pool
  #leavePool

  constructor({ limitUsd, priceTable, cnyRate, pool = undefined }) {
    // 0 = 不限，负数/非数字直接拒。
    //
    // 以前这里不加校验，判断用的是 `enforcedUsd >= limitUsd`，于是
    // `limitUsd: 0` 在第一次 assert() 时就抛「已到上限 $0」——把「不限」
    // 读成了「一分钱都不许花」。而同一份配置里的 `stageTimeoutMs: 0`
    // 表示不限（`stageDeadline` 里是 `timeoutMs > 0` 才起计时器）。
    // 两个字段相反的语义本身就是无声陷阱：用户把预算设成 0 想全放开，
    // 结果是第一步就炸，报错还写着「已到上限 $0」，看不出是哪层意思。
    //
    // 现在统一成 0 = 不限。真要「一分钱都不花」写 0.01 就行，还能看清楚。
    // 负数、NaN、字符串这类值在启动时就拒——静默当成「不限」比熔断更危险。
    if (typeof limitUsd !== 'number' || !Number.isFinite(limitUsd) || limitUsd < 0) {
      throw new TypeError(`预算需要是一个非负的数字（0 表示不限），收到：${String(limitUsd)}`)
    }
    this.#limitUsd = limitUsd
    // 单测和直接 new 时不给价目表，就退回内置默认，别让花费恒为 0
    this.#price = priceTable !== undefined && Object.keys(priceTable).length > 0 ? priceTable : DEFAULT_PRICE
    // 用户配置的那部分单独留一份：查不到的模型要靠它走族估算
    this.#overrides = parseOverrideTable(priceTable)
    // 汇率跟着配置走。不传才退回内置默认，绝不在两处各写一个数。
    this.#cnyRate = Number.isFinite(cnyRate) && cnyRate > 0 ? cnyRate : CNY_RATE
    // 共享池：并发跑多个项目时，总额也得卡住（RT-048③）。
    //
    // 不传 pool 就是独立记账——那是一战以来的行为，单测和 /flow-cost 都依赖它。
    // 只有 execute-run 那条「多项目并发」的路会传进来，见那里的说明。
    if (pool !== undefined && pool !== null) {
      this.#pool = pool
      this.#leavePool = pool.join(this)
    }
  }

  /** 这个 breaker 是不是挂在共享池上（几个项目共用一份上限）。 */
  get sharesBudget() {
    return this.#pool !== undefined
  }

  /** 退出共享池。项目跑完要调，否则池子会一直背着已经结束的项目。 */
  leavePool() {
    this.#leavePool?.()
    this.#leavePool = undefined
    this.#pool = undefined
  }

  /** 这一轮有没有设上限。0 = 不限。 */
  get unlimited() {
    return this.#limitUsd === 0
  }

  useModel(model) {
    if (typeof model === 'string' && model !== '' && !this.#models.includes(model)) {
      this.#models.push(model)
    }
    // 当前正在记账的模型：countInput / countOutput 落到它头上。
    this.#current = typeof model === 'string' ? model : ''
  }

  /**
   * 切到某一阶段开始记账：之后 countInput / countOutput 同时落到这个阶段名下。
   *
   * `stage` 用进程内约定的小写键：plan / search / build / check，或者 flow.yaml
   * 里自定义中间阶段的 id。空串表示还没进任何阶段——那种情况只记总数，不摊到阶段上。
   */
  useStage(stage) {
    this.#stage = typeof stage === 'string' ? stage : ''
  }

  /** 取某一档模型的行；没有就现建一行。 */
  #row(model) {
    const key = model === '' ? '（未知）' : model
    let row = this.#byModel.get(key)
    if (row === undefined) {
      row = { input: 0, output: 0 }
      this.#byModel.set(key, row)
    }
    return row
  }

  /** 取某阶段里某模型的原始 token 行；没有就现建。 */
  #stageRow(model) {
    const stage = this.#stage === '' ? '（未知阶段）' : this.#stage
    let byModel = this.#byStage.get(stage)
    if (byModel === undefined) {
      byModel = new Map()
      this.#byStage.set(stage, byModel)
    }
    const key = model === '' ? '（未知）' : model
    let row = byModel.get(key)
    if (row === undefined) {
      row = { input: 0, output: 0 }
      byModel.set(key, row)
    }
    return row
  }

  #priceOf(model) {
    // 表里有就用表里的；没有就现算——内置 → 型号族估算 → 最贵兜底。
    // 这一步让「换任何模型都有价」成立：不再只有那三个代表型号才有数。
    const hit = this.#price[model]
    if (hit !== undefined) return hit
    const priced = priceFor(model, this.#overrides)
    return { input: priced.input, output: priced.output }
  }

  /** 按用过的模型取最贵的那档，保守估。 */
  #effective() {
    if (this.#models.length === 0) return FALLBACK_PRICE
    let worst = { input: 0, output: 0 }
    for (const model of this.#models) {
      const price = this.#price[model] ?? FALLBACK_PRICE
      worst = {
        input: Math.max(worst.input, price.input),
        output: Math.max(worst.output, price.output),
      }
    }
    return worst
  }

  /** 每次 attempt 前累加这一轮的输入成本。 */
  countInput(promptChars) {
    const n = Math.ceil((promptChars ?? 0) / 2.5)
    this.#input += n
    this.#row(this.#current).input += n
    this.#stageRow(this.#current).input += n
  }

  /** 每次 attempt 结束后累加输出成本。 */
  countOutput(replyChars) {
    const n = Math.ceil((replyChars ?? 0) / 2.5)
    this.#output += n
    this.#row(this.#current).output += n
    this.#stageRow(this.#current).output += n
  }

  /**
   * 逐模型账单：每个模型用自己的费率算自己的 token。
   * 这是「按各个模型的费率统计」那个要求的落点。
   */
  get breakdown() {
    const rows = []
    for (const [model, row] of this.#byModel) {
      const price = this.#priceOf(model)
      const usd = (row.input / 1e6) * price.input + (row.output / 1e6) * price.output
      rows.push({
        model,
        inputTokens: row.input,
        outputTokens: row.output,
        totalTokens: row.input + row.output,
        priceInput: price.input,
        priceOutput: price.output,
        estimatedUsd: Number(usd.toFixed(6)),
        estimatedCny: Number((usd * this.#cnyRate).toFixed(4)),
      })
    }
    rows.sort((a, b) => b.estimatedUsd - a.estimatedUsd)
    return rows
  }

  /** 全项目累计的美元花费：逐模型加总，不是拿最贵单价套总数。 */
  get spentUsd() {
    let usd = 0
    for (const row of this.breakdown) usd += row.estimatedUsd
    return usd
  }

  /**
   * 按阶段账单：[{ stage, inputTokens, outputTokens, totalTokens, estimatedUsd, estimatedCny, models }]。
   *
   * 每个阶段内部仍按模型各自的单价算——规划用 kimi、实施用 flash，两段的
   * 单价差好几倍，混在一起算就把成本算歪了。`models` 给出该阶段里各模型的
   * token，客户要核实账时能对着看。
   *
   * 顺序按「大阶段在前」：plan、search、build、中间阶段、check。
   * 不用纯字母序，那样 build 会排在 search 前面，读起来不像流水顺序。
   */
  get byStage() {
    const order = stage => {
      if (stage === 'plan') return 0
      if (stage === 'search') return 1
      if (stage === 'build') return 2
      if (stage === 'check') return 9
      return 5
    }
    const rows = []
    for (const [stage, byModel] of this.#byStage) {
      let inputTokens = 0
      let outputTokens = 0
      let usd = 0
      const models = []
      for (const [model, row] of byModel) {
        const price = this.#priceOf(model)
        const rowUsd = (row.input / 1e6) * price.input + (row.output / 1e6) * price.output
        inputTokens += row.input
        outputTokens += row.output
        usd += rowUsd
        models.push({
          model,
          inputTokens: row.input,
          outputTokens: row.output,
          estimatedUsd: Number(rowUsd.toFixed(6)),
          estimatedCny: Number((rowUsd * this.#cnyRate).toFixed(4)),
        })
      }
      models.sort((a, b) => b.estimatedUsd - a.estimatedUsd)
      rows.push({
        stage,
        inputTokens,
        outputTokens,
        totalTokens: inputTokens + outputTokens,
        estimatedUsd: Number(usd.toFixed(6)),
        estimatedCny: Number((usd * this.#cnyRate).toFixed(4)),
        models,
      })
    }
    rows.sort((a, b) => order(a.stage) - order(b.stage) || a.stage.localeCompare(b.stage))
    return rows
  }

  /**
   * 把上一轮（或同一次中断前）已经花掉的钱接回来。
   *
   * 为什么必须有这一条：守护器每次 `project_run` / 「继续」都会 `new` 一个，
   * 里面全是 0。`recordCost()` 又拿它覆盖 `state.json` 里的 `cost` ——
   * 于是每断一次，之前那段的账就没了。用户那句「只给我报最后一段时间的账单」
   * 说的就是这个。
   *
   * 接的是原始 token（按模型分开），不是直接接金额：单价可能被用户改过，
   * 金额得按这次的价目表重算一遍才对得上。传进来的形状不完整就忽略那一块，
   * 绝不因为账本坏了就把流水拖停。
   *
   * @param {{ tokens?: {input?: number, output?: number},
   *   breakdown?: Array<{model?: string, inputTokens?: number, outputTokens?: number}>,
   *   byStage?: Array<{stage?: string, models?: Array<{model?: string, inputTokens?: number, outputTokens?: number}>}>}} previous
   * @returns {boolean} 有没有真的接上
   */
  absorb(previous) {
    if (previous === null || typeof previous !== 'object' || Array.isArray(previous)) return false
    const n = value => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0)
    let took = false
    // 按模型接：每行把 model 的 token 加回去。
    if (Array.isArray(previous.breakdown)) {
      for (const row of previous.breakdown) {
        if (row === null || typeof row !== 'object') continue
        const model = typeof row.model === 'string' && row.model !== '' ? row.model : '（未知）'
        const input = n(row.inputTokens)
        const output = n(row.outputTokens)
        if (input === 0 && output === 0) continue
        const hit = this.#row(model)
        hit.input += input
        hit.output += output
        if (model !== '（未知）' && !this.#models.includes(model)) this.#models.push(model)
        took = true
      }
    }
    // 按阶段接：每段里每个模型的 token 加回该阶段的账。
    if (Array.isArray(previous.byStage)) {
      for (const stageRow of previous.byStage) {
        if (stageRow === null || typeof stageRow !== 'object') continue
        const stage = typeof stageRow.stage === 'string' && stageRow.stage !== '' ? stageRow.stage : '（未知阶段）'
        const models = Array.isArray(stageRow.models) ? stageRow.models : []
        for (const row of models) {
          if (row === null || typeof row !== 'object') continue
          const model = typeof row.model === 'string' && row.model !== '' ? row.model : '（未知）'
          const input = n(row.inputTokens)
          const output = n(row.outputTokens)
          if (input === 0 && output === 0) continue
          const saved = this.#stage
          this.#stage = stage
          const hit = this.#stageRow(model)
          hit.input += input
          hit.output += output
          this.#stage = saved
          took = true
        }
      }
    }
    // 总数那一层：旧版本那种「只有总数没有分模型」的账（或者账本被截断只剩
    // 总数的情况），差额补进「（未知）」这一行，别让总额凭空比明细多。
    const totals = previous.tokens
    if (totals !== null && typeof totals === 'object') {
      const totalInput = n(totals.input)
      const totalOutput = n(totals.output)
      const already = { input: 0, output: 0 }
      for (const row of this.#byModel.values()) {
        already.input += row.input
        already.output += row.output
      }
      if (totalInput > already.input || totalOutput > already.output) {
        const missing = this.#row('（未知）')
        missing.input += Math.max(0, totalInput - already.input)
        missing.output += Math.max(0, totalOutput - already.output)
        took = true
      }
    }
    // 不变量：总 token 永远等于各模型行之和——`#input` 是派生量，
    // 每次改完分模型账都重算一遍，免得总数和明细对不上。
    let sumInput = 0
    let sumOutput = 0
    for (const row of this.#byModel.values()) {
      sumInput += row.input
      sumOutput += row.output
    }
    this.#input = sumInput
    this.#output = sumOutput
    return took
  }

  /** 全项目累计人民币花费。 */
  get spentCny() {
    return Number((this.spentUsd * this.#cnyRate).toFixed(4))
  }

  /** 实际生效的汇率。快照要带它，别让读的人以为用的是别的数。 */
  get cnyRate() {
    return this.#cnyRate
  }

  /**
   * 累计的 token 估算。完成证据包的 cost_incurred.input_tokens / output_tokens
   * 直接取这个——没有它证据包每次都抛 undefined。
   */
  get tokens() {
    return { input: this.#input, output: this.#output }
  }

  /**
   * 收下宿主报的真实用量。
   *
   * 传进来的是**累计值**（codex 的 turn.completed 每轮带一份累计 usage），
   * 所以这里覆盖，不累加——累加会把它越算越大，第二次就熔断了。
   *
   * 拿不到就返回 false，让调用方知道这条信息没进来；返回 true 才说明这一格可用。
   */
  syncActual(usage) {
    if (usage === null || usage === undefined || typeof usage !== 'object') return false
    const num = value => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0)
    const input = num(usage.input ?? usage.input_tokens)
    const output = num(usage.output ?? usage.output_tokens)
    const cached = num(usage.cached ?? usage.cached_input_tokens)
    const turns = num(usage.turns)
    // 一个字都没报过，就是没数据。别拿全 0 覆盖掉之前记下来的真账。
    if (input === 0 && output === 0 && turns === 0) return false
    this.#actual = { input, output, cached, turns, seen: true }
    return true
  }

  /** 宿主到底报过用量没有。报告里要区分「0 消耗」和「不知道」。 */
  get hasActual() {
    return this.#actual.seen
  }

  /**
   * 实报换算成钱。
   *
   * 缓存命中那部分按输入价的一半算。各家对 cached input 的折扣不一样
   * （有的九折、有的一折），取一半是个折中——这个数只用来和预算比，
   * 真要精确账单还得看宿主自己的账单页。
   */
  get actualUsd() {
    if (!this.#actual.seen) return 0
    const price = this.#effective()
    const fresh = Math.max(0, this.#actual.input - this.#actual.cached)
    return (
      (fresh / 1e6) * price.input +
      (this.#actual.cached / 1e6) * price.input * 0.5 +
      (this.#actual.output / 1e6) * price.output
    )
  }

  /**
   * 预算判断用的那个数：估算和实报取大的。
   *
   * 取大而不是取某一个：估算漏掉了系统提示词和工具往返（实测差 50 倍），
   * 实报则是滞后的（当前这一轮还在飞的时候它还没更新）。任何一个单独用都有洞。
   */
  get enforcedUsd() {
    return Math.max(this.spentUsd, this.actualUsd)
  }

  /** 这次判断依据的是哪一边，报告里要写清楚。 */
  get basis() {
    if (!this.#actual.seen) return 'estimated'
    return this.actualUsd > this.spentUsd ? 'actual' : 'estimated'
  }

  /**
   * 预算这块的完整说法，给证据包用。
   *
   * 三个数分开摆：估了多少、实报多少、最后拿哪个去卡的。混成一个数就说不清了。
   */
  get report() {
    return {
      limit_usd: this.#limitUsd,
      // 0 是「不限」，不是「上限 0」。分开写，读报告的人一眼能看出来。
      unlimited: this.unlimited,
      estimated_usd: Number(this.spentUsd.toFixed(6)),
      actual_usd: this.#actual.seen ? Number(this.actualUsd.toFixed(6)) : null,
      enforced_usd: Number(this.enforcedUsd.toFixed(6)),
      basis: this.basis,
      estimated_tokens: { input: this.#input, output: this.#output },
      actual_tokens: this.#actual.seen
        ? {
            input: this.#actual.input,
            output: this.#actual.output,
            cached: this.#actual.cached,
            turns: this.#actual.turns,
          }
        : null,
      exceeded: this.unlimited ? false : this.enforcedUsd >= this.#limitUsd,
    }
  }

  /** 超了就抛。onAttempt 里调用，等于每次 API 调用前查一次。 */
  assert() {
    // 0 = 不限：直接放行，连「已到上限 $0」这种误导性的错都不该出。
    if (this.unlimited) return
    const enforced = this.enforcedUsd
    if (enforced >= this.#limitUsd) {
      const spent = `累计约 $${enforced.toFixed(4)}（¥${(enforced * this.#cnyRate).toFixed(2)}），已到上限 $${this.#limitUsd}`
      const why =
        this.basis === 'actual'
          ? `按宿主实报的 ${this.#actual.input + this.#actual.output} token（${this.#actual.turns} 轮）算的`
          : this.#actual.seen
            ? `按字符估算的 ${this.#input + this.#output} token 算的（实报那边更便宜）`
            : `按字符估算的 ${this.#input + this.#output} token 算的——宿主没报真实用量，只能估`
      throw new WatchdogFault(FAULT.BUDGET, `${spent}。这次是${why}。估算和实报取大的那个，宁可早停。`)
    }
    /**
     * 共享池那一半：并发 N 个项目时，加起来也不能超（RT-048③）。
     *
     * 上游那个判断只看**自己**花了多少。两个项目各拿一份 $1 的上限、各自花到
     * $0.9，谁都不会停——实际已经花掉 $1.8，而用户配的数是一个。
     *
     * 这一条必须放在上面那段**之后**：单项目先自己兜住，池子那一条才有意义
     * （否则一个项目拖着不花，池子永远不到线）。两条都不改对方的账，
     * 只是各判各的。
     */
    const pool = this.#pool
    if (pool !== undefined && pool.exceeded) {
      const total = pool.spentUsd
      throw new WatchdogFault(
        FAULT.BUDGET,
        `这次是并发共享预算：同时在跑 ${pool.projectCount} 个项目，合计已花约 ` +
          `$${total.toFixed(4)}（¥${(total * this.#cnyRate).toFixed(2)}），已达到全局上限 $${pool.limitUsd}。` +
          '预算是一个进程的总数，不是每个项目各一份；想同时跑更多就把 budgetUsd 调大。',
      )
    }
  }
}

/**
 * 聚合器。对外只有四个方法，主流程除了换成它的 signal 之外不用改别的。
 */
export class Watchdog {
  #repeat
  #liveness
  #budget
  #controller = new AbortController()
  #fault
  #onTrip
  #cwd
  #toolStallCapMs

  /**
   * 探针报静默时的处理。
   *
   * 提成字段而不是写在构造里，是为了 pardon() 能重建探针——重建时必须把同一个
   * 回调再递一次，否则恢复出来的探针永远不报警，比不恢复还糟。
   */
  #onSilent = (seconds, info) => {
    // 两种「没动静」要分开报：一种是真挂死，一种是一条命令跑了太久。
    // 它们的处置完全不同——挂死值得重试，卡住的命令重试只会再卡一次，
    // 而且第二次可能带着副作用。控制码分开，调用方才分得清。
    if (info?.stalledTool === true) {
      const which = info.label === '' ? '' : `（${info.label}）`
      this.#trip(
        FAULT.STALL,
        `一个工具${which}已经跑了 ${seconds} 秒还没返回，而且拿不到子会话的状态——` +
          '事件通道、agent 状态、文件写入三条信号全断，只剩这一个工具计数，判定卡住。' +
          '上限是 toolStallCapMs。接着跑之前先确认那个命令是不是真该跑这么久。',
      )
      return
    }
    const why =
      info?.noAgentStatus === true
        ? `连续 ${seconds} 秒既没写文件也没有事件，而且读不到子会话的状态（这一阶可能用的是 spawn 后端）`
        : `连续 ${seconds} 秒既没写文件也没有事件，子会话状态是 idle`
    this.#trip(FAULT.SILENT, `${why}，判定静默挂死`)
  }

  constructor({ cwd, logPath, settings, onTrip = undefined, sharedBudget = false }) {
    this.#onTrip = onTrip
    this.#cwd = cwd
    this.#toolStallCapMs = settings.toolStallCapMs ?? settings.busyCapMs
    this.#repeat = new RepeatBreaker({
      logPath,
      limit: settings.maxRepeatErrors ?? 3,
    })
    this.#liveness = this.#makeProbe(settings.silentMsBuild ?? 600000)
    const limitUsd = settings.budgetUsd ?? 10
    this.#budget = new BudgetBreaker({
      limitUsd,
      priceTable: parsePriceTable(settings.priceTable),
      cnyRate: settings.cnyRate,
      // 并发多项目时共用一份上限（RT-048③）。execute-run 传 true；
      // 单测和 /flow-cost 那种一次性场景不传，行为跟以前一样。
      pool: sharedBudget === true ? sharedBudgetPool(limitUsd) : undefined,
    })
  }

  /** 退出共享预算池。项目收工时调，别让池子一直背着已经结束的项目。 */
  releaseBudget() {
    this.#budget.leavePool()
  }

  #makeProbe(windowMs) {
    return new LivenessProbe({
      cwd: this.#cwd,
      windowMs,
      toolStallCapMs: this.#toolStallCapMs,
      onSilent: this.#onSilent,
    })
  }

  /** 传给 runStage 的 signal。熔断时它被 abort，子会话当场收工。 */
  get signal() {
    return this.#controller.signal
  }

  get fault() {
    return this.#fault
  }

  get spentUsd() {
    return this.#budget.spentUsd
  }

  /** 累计人民币花费，逐模型加总后折算。 */
  get spentCny() {
    return this.#budget.spentCny
  }

  /** 逐模型账单。收尾时写进 state.json，也是 /flow-cost 的输出。 */
  get breakdown() {
    return this.#budget.breakdown
  }

  /** 按阶段账单：每阶段各模型的 token 与金额。 */
  get byStage() {
    return this.#budget.byStage
  }

  /**
   * 把上一次运行（或同一个项目中断前那些轮）已经花掉的钱接回来。
   *
   * 每次 `project_run` / 继续都会 new 一个 Watchdog，里面从 0 开始；不接的话
   * `recordCost()` 一覆盖，之前的所有花费就没了——账单只剩最后一段。
   *
   * @param {Record<string, any> | undefined} previous state.json 里那份 cost
   * @returns {boolean} 有没有接上
   */
  absorbCost(previous) {
    return this.#budget.absorb(previous)
  }

  /**
   * 把宿主报的真实用量喂给预算器。
   *
   * 谁调：pipeline 在每次 attempt 之前。宿主不报用量（DSH 那条路）时
   * 这个方法什么都不会发生，预算退回纯估算，跟以前一样。
   */
  syncUsage(usage) {
    return this.#budget.syncActual(usage)
  }

  /** 预算这块的完整说法：估了多少、实报多少、拿哪个卡的。证据包用。 */
  get budget() {
    return this.#budget.report
  }

  /** 这次判断依据的是估算还是实报。 */
  get budgetBasis() {
    return this.#budget.basis
  }

  /** 累计 token 估算，完成证据包用。 */
  get tokens() {
    return this.#budget.tokens
  }

  /** 进某一阶时切静默窗口：规划短、实施和质检长。 */
  beginStage(stage, model, stageKey) {
    // 每阶开始先把「有工具在跑」清零：上一阶被取消时，正在跑的命令不会再有
    // tool/result，计数不同步就会漏到这一阶，静默熔断整个失效。
    this.#liveness.resetBusy()
    this.#liveness.beat()
    this.#currentStage = stage
    const settings = this.#windowByStage(stage)
    if (settings !== undefined) this.#liveness.setWindow(settings)
    if (typeof model === 'string') this.#budget.useModel(model)
    // 按阶段记账用的是流程自己那种键（plan / search / build / check /
    // 中间阶段 id），不是数字段号：数字看不出「审美采集」和「规划」是两笔账。
    this.#budget.useStage(typeof stageKey === 'string' && stageKey !== '' ? stageKey : String(stage))
  }

  /**
   * 子会话有产出就把心跳顶一下。runStage 每收到一段流、每结束一步都调它。
   * 熔断已经触发过就不再动——否则 abort 之后还在吐的尾巴会把状态洗白。
   */
  touch() {
    if (this.#fault !== undefined) return
    this.#liveness.touch()
  }

  /** 模型吐出了一帧，顶一次心跳（补纯思考期 reasoning-delta 空档）。 */
  streamFrame(frame) {
    if (this.#fault !== undefined) return
    this.#liveness.streamFrame(frame)
  }

  /**
   * 子会话刚发出一个工具调用。从这里到 toolEnd 之间不算静默。
   *
   * 这一对是修「长命令被误判挂死」的落点：跑渲染、编译、跑测试的时候，
   * 事件流是真的会断上十几分钟，光靠 touch 救不了。
   */
  toolStart(label) {
    if (this.#fault !== undefined) return
    this.#liveness.toolStart(label)
  }

  /** 工具返回了，或者这一阶结束了（收尾时统一清，别让计数泄漏）。 */
  toolEnd() {
    if (this.#fault !== undefined) return
    this.#liveness.toolEnd()
  }

  /**
   * 把「有工具在跑」全部作废。
   *
   * 用在一次尝试收尾的时候：被取消或被打断的命令永远不会有 tool/result，
   * 计数留着的话，下一次尝试、甚至下一阶一开场就处于「在干活」状态，
   * 那个阶段的静默熔断等于没有。
   */
  resetTools() {
    if (this.#fault !== undefined) return
    this.#liveness.resetBusy()
  }

  /** 当前有没有工具在跑。给状态栏和阶段超时用。 */
  get busy() {
    return this.#liveness.busyCount > 0
  }

  /** agent 是不是在干活。给阶段超时用，模型思考期也算在干活。 */
  get working() {
    return this.#liveness.agentWorking
  }

  /**
   * 把子会话本体交给探针，之后它每次 tick 都问一句「你还忙吗」。
   *
   * 这条路和 tool/call 事件是并行的两道保险：事件到得快但可能接不上，
   * status 一定能读到但粒度粗（只能区分 idle 和非 idle）。两道都在，
   * 才不会因为其中一道静默坏掉就整条保护失效。
   */
  watchAgent(agent) {
    this.#liveness.watchAgent(agent)
  }

  /** 这一阶收工，松手。 */
  clearAgent() {
    this.#liveness.clearAgent()
  }

  /** 观测统计：问了几次、几次不闲。这是判断这条路通没通的唯一证据。 */
  get agentStats() {
    return this.#liveness.agentStats
  }

  /**
   * 撤销这次熔断，把守护器恢复成能用的状态。
   *
   * 只在一种情况下调用：熔断之后复核发现产物其实全对（Requirement.md 里的 check
   * 全过）。那时候熔断本身就是误判，留着它会让后面每一步 cancelled() 都抛，
   * 复核等于白做；而且段 4 还要接着跑，没有静默保护的话质检卡死也没人管。
   *
   * 重建 controller 是必须的：原来那个已经 abort 过，abort 过的 signal 永远
   * 是 aborted，复用等于让下一阶一进去就被取消。
   *
   * @returns 是否真的撤销了一次熔断
   */
  pardon() {
    if (this.#fault === undefined) return false
    this.#fault = undefined
    this.#controller = new AbortController()
    this.#liveness.dispose()
    // 窗口先用「质检」那档：撤销之后通常就是往下走质检。
    // 真进了别的阶段，beginStage 会按阶段再切一次。
    this.#liveness = this.#makeProbe(this.#silentCheck)
    return true
  }

  #windowByStage(stage) {
    if (stage === 2) return this.#silentPlan
    if (stage === 3) return this.#silentBuild
    if (stage === 4) return this.#silentCheck
    return undefined
  }

  #silentPlan = 300000
  #silentBuild = 600000
  #silentCheck = 600000

  /** 配三个窗口。 */
  setWindows({ plan, build, check }) {
    this.#silentPlan = plan ?? this.#silentPlan
    this.#silentBuild = build ?? this.#silentBuild
    this.#silentCheck = check ?? this.#silentCheck
    // 探针一开始是按构造时的 silentMsBuild 起的；如果这时已经进了某一阶，
    // 光改字段不改探针，正在跑的这一阶还留着旧窗口——配置改了不生效最难查。
    // 已经把窗口切到当前阶段的，就用这个阶段的窗口回写一次。
    if (this.#currentStage !== undefined) {
      const window = this.#windowByStage(this.#currentStage)
      if (window !== undefined) this.#liveness.setWindow(window)
    }
  }

  #currentStage

  /**
   * 每次 API 调用前。先查预算（超了直接抛），再累加这次 attempt 的输入成本。
   * 抛出来的 WatchdogFault 会被 runStage 的调用方接下，不会进重试。
   */
  beforeAttempt(promptText) {
    this.#budget.assert()
    this.#budget.countInput(typeof promptText === 'string' ? promptText.length : 0)
  }

  /** 每阶结束后：记心跳、记输出成本、看一眼日志有没有死循环迹象。 */
  async afterStage(outcome) {
    // 已经熔断过了就不再累加：探针 dispose 之后 beat() 没有意义，
    // 再往上抛错只会盖掉真正的熔断原因。
    if (this.#fault !== undefined) return
    // 这一阶收工了，工具计数一律归零。泄漏的计数会让下一阶一开场就处于
    // 「在干活」状态，那个阶段的静默熔断等于没有。
    this.#liveness.resetBusy()
    this.#liveness.beat()
    this.#budget.countOutput(typeof outcome?.text === 'string' ? outcome.text.length : 0)

    const hit = await this.#repeat.check()
    if (hit !== undefined) {
      this.#trip(FAULT.REPEAT, `Execution_Log.md 里同一个错出现 ${hit.count} 次（${hit.key}），判定死循环`)
    }
  }

  /**
   * 给 state.json 用的快照。
   *
   * 带上人民币和逐模型账单：这两个数以前只在收尾写证据包时算一次，
   * 中途停住（熔断、手动停）就再也看不到了——用户问「这单花了多少」
   * 只能翻证据包，而证据包只在 PASS 之后才有。现在每阶结束都会落盘。
   */
  snapshot() {
    const tokens = this.tokens
    return {
      spentUsd: Number(this.spentUsd.toFixed(4)),
      spentCny: this.spentCny,
      cnyRate: this.#budget.cnyRate,
      // 预算这块的三个数：限额、是不是不限、拿哪个数卡。状态栏和证据包都读它。
      limitUsd: this.#budget.report.limit_usd,
      unlimited: this.#budget.unlimited,
      tokens,
      totalTokens: tokens.input + tokens.output,
      breakdown: this.breakdown,
      byStage: this.byStage,
      repeats: this.#repeat.summary(),
      trippedAt: this.#fault === undefined ? undefined : new Date().toISOString(),
      code: this.#fault?.code,
      detail: this.#fault?.detail,
    }
  }

  #trip(code, detail) {
    if (this.#fault !== undefined) return
    this.#fault = new WatchdogFault(code, detail)
    try {
      this.#onTrip?.(this.#fault)
    } catch {
      // 回调失败不影响熔断本身
    }
    this.#controller.abort(this.#fault)
    this.dispose()
  }

  dispose() {
    this.#liveness.dispose()
    // 退出共享池：项目收工了还挂在池子里，会让下一个项目的总额永远带着
    // 已经花完的钱——那时「并发上限」就变成了「历史累计上限」。
    this.#budget.leavePool()
  }
}

/** 配置里的价目表是 JSON 字符串；写坏了就用内置默认，别让插件起不来。 */
function parsePriceTable(raw) {
  // 统一走 resolvePriceTable：价目表的合并规则只该有一份实现，
  // 否则「预算熔断用的价」和「预估用的价」迟早又会分家。
  return resolvePriceTable(raw)
}
