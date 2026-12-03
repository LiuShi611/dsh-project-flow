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
  BUDGET: 'FAULT_BUDGET_EXCEEDED',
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
  '.project-flow', '.git', '.hg', '.svn',
  'node_modules', '.venv', 'venv', '__pycache__',
  'dist', 'build', 'target', '.next',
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
  const text = line.trim()
  if (text === '') return ''
  const hits = []

  // 错误码只认 errno 白名单，大小写都算（ENOENT 和 enoent 是同一个东西）。
  // 不能用「E + 3~10 个大写字母」这种形状匹配：整行转大写之后，EVIDENCE、EXPORT、
  // EXECUTION 这类普通词全满足这个形状，会被当成错误码计数，正常运行攒够三次就误熔断。
  const code = /\b(ENOENT|EACCES|EPERM|EEXIST|ENOTDIR|EISDIR|ENOSPC|EMFILE|ENFILE|ETIMEDOUT|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|EADDRINUSE|EADDRNOTAVAIL|EPIPE|EAGAIN|EINTR|EINVAL|ENOMEM|ENOTEMPTY|ELOOP|ENAMETOOLONG|EROFS|EXDEV|EBUSY|EIO|ENODEV|ENXIO|ESPIPE|EOVERFLOW|ENOTSUP|EOPNOTSUPP|ESRCH|ECHILD)\b/iu.exec(text)
  if (code !== null) hits.push(code[1].toLowerCase())

  const rules = [
    /(?:Error|Exception|错误|失败|异常)[:：]\s*([^\n]{0,100})/u,
    /([\w./-]+\.\w+):\d+/u,                                  // 文件:行号 → 只留文件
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
 * 活性巡检：三条信号，取较新的那条算「活着」。
 *
 *   文件写入 —— 扫工作区 mtime
 *   子会话输出 —— 流式收到一段就 touch 一次
 *   API 返回 —— 每阶结束 beat 一次
 *
 * 第二条（touch）是补的一个洞：以前只有「每阶结束」才 beat，一阶跑一小时，
 * 中间那一个小时在探针眼里跟卡死没区别。实测踩过——实施子会话一直在吐 token、
 * 一直在写渲染图，累计 260k token / 114 步，却因为单阶超过 900 秒被判了
 * FAULT_SILENT_HANG 掐掉。真正的静默是「连一个 token 都不再吐」，
 * 只有接到了流上才分得出来。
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

  constructor({ cwd, windowMs, onSilent }) {
    this.#cwd = cwd
    this.#windowMs = windowMs
    this.#onSilent = onSilent
    // 间隔跟着窗口走：窗口小就查得勤，窗口大就不折腾。
    // 下限 200ms 是为了测试能验到判定本身，不是为了让线上跑这么快。
    const interval = Math.min(15000, Math.max(200, Math.floor(windowMs / 4)))
    this.#timer = setInterval(() => void this.#tick(), interval)
    this.#timer.unref?.()
  }

  setWindow(ms) {
    if (typeof ms === 'number' && ms > 0) this.#windowMs = ms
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

  get idleMs() {
    return Date.now() - Math.max(this.#lastFileWrite, this.#lastBeat, this.#lastTouch)
  }

  async #tick() {
    if (this.#fired) return
    const newest = await newestMtime(this.#cwd, 0)
    if (newest > this.#lastFileWrite) this.#lastFileWrite = newest
    if (this.idleMs > this.#windowMs) {
      this.#fired = true
      this.#onSilent(Math.round(this.idleMs / 1000))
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

  constructor({ limitUsd, priceTable, cnyRate }) {
    this.#limitUsd = limitUsd
    // 单测和直接 new 时不给价目表，就退回内置默认，别让花费恒为 0
    this.#price = priceTable !== undefined && Object.keys(priceTable).length > 0
      ? priceTable
      : DEFAULT_PRICE
    // 用户配置的那部分单独留一份：查不到的模型要靠它走族估算
    this.#overrides = parseOverrideTable(priceTable)
    // 汇率跟着配置走。不传才退回内置默认，绝不在两处各写一个数。
    this.#cnyRate = Number.isFinite(cnyRate) && cnyRate > 0 ? cnyRate : CNY_RATE
  }

  useModel(model) {
    if (typeof model === 'string' && model !== '' && !this.#models.includes(model)) {
      this.#models.push(model)
    }
    // 当前正在记账的模型：countInput / countOutput 落到它头上。
    this.#current = typeof model === 'string' ? model : ''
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
  }

  /** 每次 attempt 结束后累加输出成本。 */
  countOutput(replyChars) {
    const n = Math.ceil((replyChars ?? 0) / 2.5)
    this.#output += n
    this.#row(this.#current).output += n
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

  /** 超了就抛。onAttempt 里调用，等于每次 API 调用前查一次。 */
  assert() {
    const spent = this.spentUsd
    if (spent >= this.#limitUsd) {
      throw new WatchdogFault(
        FAULT.BUDGET,
        `累计约 $${spent.toFixed(4)}（¥${this.spentCny.toFixed(2)}），已到上限 $${this.#limitUsd}（按字符估算，不是账单精确值）`,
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

  constructor({ cwd, logPath, settings, onTrip }) {
    this.#onTrip = onTrip
    this.#repeat = new RepeatBreaker({
      logPath,
      limit: settings.maxRepeatErrors ?? 3,
    })
    this.#liveness = new LivenessProbe({
      cwd,
      windowMs: settings.silentMsBuild ?? 900000,
      onSilent: seconds => this.#trip(FAULT.SILENT, `连续 ${seconds} 秒既没写文件也没有 API 返回，判定静默挂死`),
    })
    this.#budget = new BudgetBreaker({
      limitUsd: settings.budgetUsd ?? 10,
      priceTable: parsePriceTable(settings.priceTable),
      cnyRate: settings.cnyRate,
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

  /** 累计 token 估算，完成证据包用。 */
  get tokens() {
    return this.#budget.tokens
  }

  /** 进某一阶时切静默窗口：规划短、实施和质检长。 */
  beginStage(stage, model) {
    this.#liveness.beat()
    this.#currentStage = stage
    const settings = this.#windowByStage(stage)
    if (settings !== undefined) this.#liveness.setWindow(settings)
    if (typeof model === 'string') this.#budget.useModel(model)
  }

  /**
   * 子会话有产出就把心跳顶一下。runStage 每收到一段流、每结束一步都调它。
   * 熔断已经触发过就不再动——否则 abort 之后还在吐的尾巴会把状态洗白。
   */
  touch() {
    if (this.#fault !== undefined) return
    this.#liveness.touch()
  }

  #windowByStage(stage) {
    if (stage === 2) return this.#silentPlan
    if (stage === 3) return this.#silentBuild
    if (stage === 4) return this.#silentCheck
    return undefined
  }

  #silentPlan = 300000
  #silentBuild = 900000
  #silentCheck = 900000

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
    this.#liveness.beat()
    this.#budget.countOutput(typeof outcome?.text === 'string' ? outcome.text.length : 0)

    const hit = await this.#repeat.check()
    if (hit !== undefined) {
      this.#trip(
        FAULT.REPEAT,
        `Execution_Log.md 里同一个错出现 ${hit.count} 次（${hit.key}），判定死循环`,
      )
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
      tokens,
      totalTokens: tokens.input + tokens.output,
      breakdown: this.breakdown,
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
  }
}

/** 配置里的价目表是 JSON 字符串；写坏了就用内置默认，别让插件起不来。 */
function parsePriceTable(raw) {
  // 统一走 resolvePriceTable：价目表的合并规则只该有一份实现，
  // 否则「预算熔断用的价」和「预估用的价」迟早又会分家。
  return resolvePriceTable(raw)
}