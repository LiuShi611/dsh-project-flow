/**
 * 单阶执行：开子会话、合并信号、超时、重试、把结果压成一段文字。
 */
import { phaseReadKeys, readArtifact } from '../persistence/state.mjs'
import { ARTIFACT, DIFF_LIMIT_CHARS, LOG_TAIL_CHARS, STAGE_IO, STAGE_LABEL } from '../shared/constants.mjs'
import { messageOf, sleep, textOf } from '../shared/util.mjs'
import { snapshotCommand } from '../snapshot/repo.mjs'

/**
 * 哪些事件算「一个工具开始跑」。
 *
 * **只认 tool/call。** 名字里带 dispatch 的那几个（ptc-dispatch / code-dispatch）
 * 看着也像工具开始，但它们跟 tool/result 不一定一对一——一个逻辑工具可能派发
 * 两三次，收的时候只有一个 result。三个都记就会泄漏计数，而泄漏的计数会让
 * 静默熔断在整个后续阶段失效，比误杀一阶更糟。
 *
 * 所以宁可少记：走派发路径的长命令仍可能被误判，但它最终也会发一个 tool/call，
 * 覆盖率并不差。真要补，得先拿真实事件流确认配对关系，不能凭名字猜。
 */
const TOOL_START_TYPES = new Set(['tool/call'])

/**
 * 从工具事件里取工具名，取不到就空着。
 *
 * 宿主的事件形状没写进文档，所以按已知的几个字段挨个试，全都没有也不报错——
 * 这个名字只在熔断时给人看，取不到不影响判定本身。
 */
function toolLabelOf(event) {
  const data = event?.data ?? event
  const name = data?.name ?? data?.tool ?? data?.toolName ?? data?.tool_name
  return typeof name === 'string' ? name : ''
}

/**
 * 从一条 session/event 回调参数里解出「这是不是工具的边界」。
 *
 * 独立成纯函数是因为这段逻辑的失效方式特别阴：接错一个参数，事件就全被当成
 * 无关事件丢掉，长命令保护静默失效——代码全对、测试全绿、线上照样误杀。
 * 抽出来才能把签名假设单独钉住。
 *
 * 签名按 `(subject, event)` 解，宿主是这么给的。只用参数个数区分，不硬把
 * 第一个当 session：单参数调用（老版本、或者别处只递 event）也得吃得下。
 */
export function parseSessionEvent(args, session) {
  const list = Array.isArray(args) ? args : []
  const hasSubject = list.length >= 2
  const event = hasSubject ? list[1] : list[0]
  const subject = hasSubject ? list[0] : undefined
  // 只看这个孩子自己的事件：ctx.on 挂在整个 agent 的上下文上，
  // 不判归属的话，旁边随便谁动一下都会把心跳顶起来。
  if (subject !== undefined && subject !== session) {
    return { foreign: true, type: '', toolStart: false, toolEnd: false, label: '' }
  }
  const type = typeof event?.type === 'string' ? event.type : ''
  return {
    foreign: false,
    type,
    toolStart: TOOL_START_TYPES.has(type),
    toolEnd: type === 'tool/result',
    label: toolLabelOf(event),
  }
}

export function subagentsOf(ctx) {
  const usable = candidate => (candidate?.startActivation === undefined ? undefined : candidate)
  try {
    const own = usable(ctx?.subagents)
    if (own !== undefined) return own
  } catch {
    // The plugin fiber was disposed by a reload; fall through to the root.
  }
  try {
    const viaRoot = usable(ctx?.root?.subagents)
    if (viaRoot !== undefined) return viaRoot
  } catch {
    // The root cannot resolve it either; report that below.
  }
  throw new Error('subagents 服务不可用：宿主已重载或会话已结束，请用 project_resume 从断点接着跑')
}

/**
 * 这一阶是不是撞上了「上下文超限」。
 *
 * 上下文超限和别的失败不是一回事：它不是「模型不会做」，是「这一阶的输入
 * 根本塞不进去」。三件事因此都不同——
 *   · 重试没有意义：同一份 prompt 撞墙三次，只会烧三份钱、写三条一样的日志；
 *   · 要治的是输入，不是模型：裁短历史日志、只留核心任务书路径，多半还能跑；
 *   · 报错要能被看懂：用户拿着「context_length_exceeded」什么都做不了，
 *     得告诉他「这一阶塞了多少、该砍哪一块」。
 *
 * 各家宿主的措辞不一样，所以按几个稳定特征认，不锁死一个字符串：
 *   Anthropic   `prompt is too long: 215000 tokens > 200000 maximum`
 *   OpenAI      `context_length_exceeded` / `maximum context length is 128000 tokens`
 *   DeepSeek    `context length exceeded` / `too many tokens`
 *   通用        `input is too long` / `exceeds the maximum` + `tokens`
 *
 * @param {string|undefined|null} diagnostic 阶段失败时带回来的原因原文
 * @returns {boolean}
 */
export function isContextOverflowError(diagnostic) {
  const text = typeof diagnostic === 'string' ? diagnostic : ''
  if (text === '') return false
  if (/context[_\s-]*(length|window)?[_\s-]*(exceeded|overflow|too\s*long)/iu.test(text) === true) return true
  if (/context_length_exceeded|contextwindowexceeded/iu.test(text) === true) return true
  if (/prompt\s+is\s+too\s+long/iu.test(text) === true) return true
  if (/(too\s*many\s*tokens|token\s*limit|max(?:imum)?\s*context)/iu.test(text) === true) return true
  if (/(input|request|prompt).{0,12}too\s+long/iu.test(text) === true) return true
  if (/(exceed|超过).{0,12}(context|token|上下文|长度).{0,20}(limit|最大|上限|window)/iu.test(text) === true)
    return true
  if (/上下文.{0,10}(超出|超限|超过|过长)/u.test(text) === true) return true
  return false
}

/**
 * 上下文超限时的兜底 prompt：只保留「这一阶要干什么」和产物路径。
 *
 * 不复用原 prompt 再裁一遍——原 prompt 里最占地方的往往正是那几段大文本
 * （日志尾巴、diff、需求全文），而它们恰恰是最该丢的。这里按结构重建：
 * 任务书路径 + 这一阶的硬约束 + 一句「前面的过程被省略了」。
 *
 * @param {{label?:string, cwd?:string, project?:string, artifacts?:string, stageKey?:string}} input
 * @returns {string}
 */
export function shrinkPromptFor(input = {}) {
  const label = typeof input.label === 'string' && input.label !== '' ? input.label : '这一阶'
  const artifacts = typeof input.artifacts === 'string' ? input.artifacts : ''
  const stageKey = typeof input.stageKey === 'string' ? input.stageKey : ''
  const files = [
    ['Requirement.md', '需求（要做什么、验收判据在哪里）'],
    ['Plan.md', '计划（第 2 阶定的做法）'],
    ['Execution_Log.md', '实施记录（改过什么）'],
    ['QA_Report.md', '上一轮质检意见（返工依据）'],
  ]
  const lines = [
    `# ${label}（上下文超限后的精简重试）`,
    '',
    '上一份输入因为超出模型上下文窗口被拒绝，这里只保留最小必要信息。',
    '历史日志、完整 diff、需求全文都已省略——需要时自己去读文件，不要靠记忆复述。',
    '',
  ]
  if (artifacts !== '') {
    lines.push('产物目录（先读这里，再动手）：', `  ${artifacts}`, '')
    for (const [name, why] of files) lines.push(`  - ${name}：${why}`)
    lines.push('')
  }
  if (stageKey === 'build') {
    lines.push(
      '这一阶的硬约束：',
      '  1. 只按 Plan.md 的清单改动，不碰清单外的文件；',
      '  2. 改完照 Plan.md 里写的判据自己跑一遍；',
      '  3. 结尾按约定的 JSON 交出 summary 和 files（写全路径）。',
      '',
    )
  } else if (stageKey === 'check') {
    lines.push(
      '这一阶的硬约束：',
      '  1. 判据的退出码已经跑完并贴在下面，不要自己重跑一遍全量测试；',
      '  2. 只对照 Requirement.md 逐条判「做到了没有」，判不了的写 unverified，不许猜；',
      '  3. 每条问题必须写全 detect（怎么复现）和 pass（怎么算过了）。',
      '',
    )
  } else if (stageKey === 'plan') {
    lines.push('把计划写进 Plan.md：先列要改的文件，再列每条要求对应哪一条可执行判据。', '')
  }
  return lines.join('\n')
}

/**
 * @returns {Promise<{ok: boolean, stopReason: string, diagnostic?: string, text: string, routeNote: string, heartbeat: {events: number, tools: number}}>}
 */
export async function runStage(ctx, options) {
  const {
    provider,
    llmProvider = '',
    model,
    label,
    prompt,
    promptParts,
    parent,
    signal,
    cwd,
    retries = 0,
    retryDelayMs = 0,
    timeoutMs = 0,
    hardTimeoutMs = 0,
    onAttempt,
    onFail,
    onHeartbeat,
    onBegin,
    onToolStart,
    onToolEnd,
    onToolReset,
    isBusy,
    onAgent,
    onAgentReset,
    shrinkPrompt,
    stageKey = '',
    artifacts = '',
  } = options
  const notes = []

  // 先把「这一阶是谁在跑」告诉守护器：它据此切静默窗口、记模型费率。
  // 放在最前面而不是放进 attemptOnce，因为重试时阶段和模型都没变，
  // 每试一次都报一遍只会把账单切碎。
  try {
    onBegin?.()
  } catch {
    // 记账失败不能让这一阶跑不起来
  }

  // prompt 可以是纯文本，也可以是一组内容块（文本 + 图片）。
  // 质检要真的看见渲染结果，光靠文字描述评的不是那个东西。
  //
  // 超限重试时这一份会被换成精简版（见下面的 shrinkPrompt / shrunken 分支）。
  let content = Array.isArray(promptParts) && promptParts.length > 0 ? promptParts : [{ type: 'text', text: prompt }]

  /**
   * 撞上上下文超限之后，下一次要不要用精简 prompt。
   *
   * 只允许一次。理由是钱：一次精简重试是有把握的赌（输入小了，多半就能过），
   * 连着撞第二次说明这一阶的活本身就塞不进去（比如要读的文件太多），
   * 再重试只是把同样的钱再烧一遍。这时候该停机交人，让人决定怎么切活。
   */
  /** @type {boolean} 已经换过一次精简输入没有 */
  let shrinkOnce = false
  /** @type {boolean} 这一阶允不允许在超限时换精简输入 */
  const canShrink = Boolean(shrinkPrompt === true || typeof shrinkPrompt === 'function')
  /** 换一份精简 prompt；已经有现成的就用手上那份，否则按这一阶的结构重建。 */
  const shrinkNow = () => {
    shrinkOnce = true
    const custom = typeof shrinkPrompt === 'function' ? shrinkPrompt() : undefined
    const text =
      typeof custom === 'string' && custom.trim() !== '' ? custom : shrinkPromptFor({ label, stageKey, artifacts })
    content = [{ type: 'text', text }]
    return content
  }

  const attemptOnce = async () => {
    const deadline = stageDeadline(signal, timeoutMs, { isBusy, hardTimeoutMs })

    /**
     * 这一阶到底接到了多少事件、多少次工具调用。
     *
     * 带出去是为了能自证：如果宿主换了签名或换了事件名，事件一个都接不上，
     * 「长命令保护」就静默失效了——那是最难查的一种坏法，代码全对、测试全绿、
     * 线上照样误杀。有了这两个数，调用方在一次事件都没接到时可以当场报警。
     */
    const beat = { events: 0, tools: 0, frames: 0 }
    const start = async route =>
      subagentsOf(ctx).startActivation({
        provider: route.provider,
        label,
        prompt: content,
        parent,
        signal: deadline.signal,
        delivery: 'caller',
        ...(cwd === undefined ? {} : { cwd }),
        // 这里要传两样东西，少一样就选不中：
        //   provider —— LLM 路由（workbuddy / qwen-token-plan / deepseek-official…）
        //   model    —— 该路由下的模型名
        // 只传 model 的话，DSH 会拿父路由去找这个名字；workbuddy 的模型就永远
        // 报「has no configured model」，明明 `llm.listModels('workbuddy')` 里列得好好的。
        // 模型留空仍表示不覆盖父路由（继承主对话）。
        ...(() => {
          const agentOptions = {
            ...(route.llmProvider === undefined || route.llmProvider === '' ? {} : { provider: route.llmProvider }),
            ...(route.model === '' ? {} : { model: route.model }),
          }
          return Object.keys(agentOptions).length === 0 ? {} : { agentOptions }
        })(),
      })

    /**
     * 把子会话的内部动静接到守护器上。
     *
     * 缺陷背景一：以前只有「每阶结束」才 beat 一次心跳，一阶跑一小时，
     * 中间那一个小时在活性探针眼里跟挂死没区别。实测踩过——实施子会话一直在
     * 吐 token、一直在写渲染图（260k token / 114 步），却被连续 900 秒无心跳
     * 判成 FAULT_SILENT_HANG 掐掉。
     *
     * 缺陷背景二（更难的那个）：只顶心跳救不了长命令。子会话调 bash 跑 ffmpeg，
     * 发出 tool/call 之后事件流就断了——命令跑多久，断多久。2026-12-03 那个
     * 「五个 30 秒成片」的活，五条 1080×1920 竖屏渲染九分钟，期间不吐 token、
     * 不写文件、没有 API 往返，三条信号全断，探针当场判死，而产物十二条全对。
     *
     * 所以事件要分两类报：任何事件都算心跳，但 tool/call 到 tool/result 之间
     * 额外告诉守护器「有个工具还在跑」，那段时间不该被算成静默。
     *
     * 回调签名按 (subject, event) 解——宿主是这么给的。单参数调用（老版本、
     * 或者别的地方只把 event 递进来）也得吃得下，所以按参数个数分支，
     * 不硬把第一个当 session。
     *
     * 非本地的 activation（外部后端）没有 session 可接，静默窗口还是老规矩
     * 按「每阶结束」算——那种情况下人也确实没别的信号可看。
     */
    const attachHeartbeat = activation => {
      if (onHeartbeat === undefined && onToolStart === undefined) return () => {}
      const child = activation?.kind === 'local' ? activation.handle?.agent : undefined
      if (child?.ctx?.on === undefined) return () => {}
      const session = child.session
      const offs = []
      try {
        offs.push(
          child.ctx.on('session/event', (...args) => {
            const parsed = parseSessionEvent(args, session)
            if (parsed.foreign === true) return
            beat.events += 1
            if (parsed.toolStart === true) {
              beat.tools += 1
              onToolStart?.(parsed.label)
            } else if (parsed.toolEnd === true) {
              onToolEnd?.()
            }
            onHeartbeat?.()
          }),
        )
        offs.push(
          child.ctx.on('agent/assistant-stream', payload => {
            // 这里不能判 `payload.agent === child`。
            //
            // 宿主发这个事件时 payload 只有 `{ frame }`——见 dsh-agent-loop 的
            // `this.dispatch.emit("agent/assistant-stream", { frame })`。
            // 归属是被**注入**进去的：agentEvents 的 fused() 把 `agent` 拼在
            // spread 之后，落到监听器的第三个参数上，不在 payload 里。
            //
            // 所以旧写法 `if (payload?.agent !== child) return` 永远为真，
            // 每一次帧都被自己的过滤吃掉。实测十小时的活，每一阶都是
            // 「0 帧模型输出」，长任务里这条信号等于完全没接。
            //
            // 现在的判法：payload 上带了 agent 就按它判（兼容别的宿主 / 老版本），
            // 没带就认——监听器是挂在**这个子会话自己的 ctx** 上的，
            // 它本来就不会收到别人的事件。
            const owner = payload?.agent
            if (owner !== undefined && owner !== child) return
            beat.events += 1
            beat.frames += 1
            onHeartbeat?.(payload?.frame)
          }),
        )
      } catch {
        // 部分监听器挂失败不影响已有监听器
      }
      return () => {
        for (const off of offs) {
          try {
            off?.()
          } catch {
            // 摘监听失败不能影响主流程收尾
          }
        }
        // 收尾时把剩下的「在跑」全部作废：被取消的命令不会再有 tool/result，
        // 计数留着就会漏到下一阶。
        try {
          onToolReset?.()
        } catch {
          // 同上，收尾不能让这里抛
        }
      }
    }

    /**
     * 等一个已经起来的 activation 结束，并且无论成败都收掉它。
     * 单独抽出来是因为下面可能连着起两次（回退），收尾逻辑不能抄两遍。
     */
    const settle = async activation => {
      const detach = attachHeartbeat(activation)
      let result
      try {
        result = await activation.result
      } finally {
        detach()
        // 无论事件监听器是否挂载成功，只要 settle 收尾就必须松手 agent 句柄，
        // 保证 onAgent 与 onAgentReset 严格配对。
        try {
          onAgentReset?.()
        } catch {
          // 同上
        }
        try {
          await activation.dispose()
        } catch {
          // teardown failure does not change the captured result
        }
      }
      const timedOut = deadline.timedOut()
      const timedOutLimitMs = deadline.timedOutHard?.() === true ? hardTimeoutMs : timeoutMs
      // diagnostic 有时候是空的：不同 stopReason 下 DSH 把原因放在
      // result.error / result.reason 里。只读 diagnostic 会得到一句
      // 「直接报错退出，没给原因」，等于什么都没说。
      const reason =
        result.diagnostic ??
        (typeof result.error === 'string' ? result.error : result.error?.message) ??
        (typeof result.reason === 'string' ? result.reason : undefined)
      return {
        stopReason: timedOut ? 'timeout' : result.stopReason,
        diagnostic: timedOut ? `${label}：超过 ${Math.round(timedOutLimitMs / 1000)} 秒仍未结束，已取消` : reason,
        text: textOf(result.output),
      }
    }

    // 依次试几条路由：配置里写的 → 继承主对话 → DSH 内置 spawn。
    // 这层兜底是为了让「模型名写错」或「换了 subagent 后端」不至于把整条流水掐死。
    const routes = [{ provider, llmProvider, model }]
    if (model !== '' || llmProvider !== '') routes.push({ provider, llmProvider: '', model: '' })
    if (provider !== 'spawn') routes.push({ provider: 'spawn', llmProvider, model })

    let routeNote = ''
    try {
      let activation
      let used = routes[0]
      // 每级失败都留一条，不只是第一个：三级都试过之后，用户要知道是哪一级
      // 顶住了。只记 firstError 的话，「配置那个起不来」会把「继承主对话也起不来」
      // 吞掉，日志上看着像一次成功回退。
      const failures = []
      for (const route of routes) {
        try {
          activation = await start(route)
          used = route
          break
        } catch (error) {
          failures.push({ route, error })
        }
      }
      if (activation === undefined) throw failures[0]?.error ?? new Error('所有路由都起不来')

      // 把子会话本体交出去。探针之后靠问它「忙不忙」判断死没死——这条路不依赖
      // 事件通道，而事件通道在真机上出现过 events=0 静默失效。
      try {
        onAgent?.(activation?.kind === 'local' ? activation.handle?.agent : undefined)
      } catch {
        // 交不出去不影响这一阶本身
      }
      const describe = route =>
        route.model === ''
          ? '主对话模型'
          : `${route.llmProvider === '' ? route.provider : route.llmProvider}/${route.model}`
      if (used !== routes[0]) {
        routeNote =
          `${label}｜` +
          failures
            .map(item => `tried=${describe(item.route)} reason=${messageOf(item.error).slice(0, 120)}`)
            .join('；') +
          `｜fellBackTo=${describe(used)}`
      }

      let outcome = await settle(activation)

      /**
       * 这一阶实际起了几次子会话。
       *
       * RT-008：模型一起就报错时，下面那次「改走主对话模型再试一次」也起了一次
       * 真子会话、真花钱，但 `onAttempt` 只在重试循环开头调一次——这次回退发生在
       * `attemptOnce` 内部，`bumpAttempt` 完全看不见。于是证据包写
       * `stage_calls: 3`，实际起了 4 次。账单能对（`countInput` 走了），
       * 但「可审计的重试次数」是错的，而那个数正是给人看成本的。
       *
       * 这里把次数带出去，由调用方按真实次数补记，别在内部偷偷加计数器——
       * 那会让「谁在数」变成两处，迟早漂。
       */
      let activations = 1

      // 模型能起来、但一起来就报错且一个字都没吐——多半是这个 profile 里
      // 压根没有这个模型。改走主对话模型再试一次，总比让人对着一个光秃秃的
      // error 猜半天强。只有确实没产出文本才回退，真跑崩的那种不回退。
      if (outcome.stopReason === 'error' && used.model !== '' && outcome.text.trim() === '') {
        try {
          const fallbackActivation = await start({ provider: used.provider, llmProvider: '', model: '' })
          // 回退子会话也要接上 agent 探针：前一次 settle 收尾已经调了 onAgentReset，
          // 不重新接上会导致整个回退子会话失去心跳与 session.seq 保活。
          try {
            onAgent?.(fallbackActivation?.kind === 'local' ? fallbackActivation.handle?.agent : undefined)
          } catch {
            // 交不出去不影响这一阶本身
          }
          const fallback = await settle(fallbackActivation)
          activations += 1
          if (fallback.stopReason === 'completed') {
            routeNote = `${label}：模型 ${used.model} 一起来就报错，已改走主对话模型`
            outcome = fallback
          }
        } catch {
          // 回退也起不来就维持原先的失败，不掩盖
        }
      }

      return {
        ok: outcome.stopReason === 'completed',
        stopReason: outcome.stopReason,
        diagnostic: outcome.diagnostic,
        text: outcome.text,
        routeNote,
        heartbeat: beat,
        activations,
      }
    } catch (error) {
      return {
        ok: false,
        stopReason: deadline.timedOut() ? 'timeout' : 'error',
        diagnostic: deadline.timedOut()
          ? `${label}：超过 ${Math.round(timeoutMs / 1000)} 秒仍未结束，已取消`
          : `${label}：启动或等待环节时出错（${messageOf(error).slice(0, 240)}）`,
        text: '',
        routeNote,
        heartbeat: beat,
      }
    } finally {
      deadline.dispose()
    }
  }

  for (let attempt = 0; ; attempt += 1) {
    onAttempt?.(attempt)
    const outcome = await attemptOnce()
    if (outcome.routeNote !== '') notes.push(outcome.routeNote)
    if (outcome.ok) {
      return { ...outcome, routeNote: notes.join('；') }
    }
    // 没成的话把这次的原因交出去。
    // 不记的话日志里就只剩「第 N 次尝试」，用户只能看着它一次次重跑，
    // 完全不知道在等什么——实测过：跑了一小时，日志里三行「第 2/3 次尝试」，
    // 每个字都对，就是没有一个是原因。
    onFail?.(attempt, outcome)
    // A caller-side abort or explicit aborted stopReason is a cancellation: never retry it.
    if (signal?.aborted === true || outcome.stopReason === 'aborted') {
      return { ...outcome, routeNote: notes.join('；'), diagnostic: outcome.diagnostic ?? '已被取消' }
    }
    /**
     * 上下文超限：不按普通失败处理。
     *
     * 普通失败重试有道理（网络抖一下、模型抽一下）；上下文超限重试没道理——
     * 同一份 prompt 塞不进去就是塞不进去，试三次只是把这份钱花三遍。
     *
     * 所以这里单独一支：能精简就精简一次（且只一次），不能精简或者已经精简过
     * 就直接退出重试循环，把原因写清楚交给人。退回原 prompt 再撞一遍是最坏的
     * 做法——既烧钱，又把真正的原因埋在一堆「第 N 次尝试」下面。
     */
    if (isContextOverflowError(outcome.diagnostic) === true) {
      const where = `${label}：这一阶的输入超出模型上下文窗口`
      if (canShrink && !shrinkOnce) {
        notes.push(`${where}，已换成精简输入重试一次（历史日志 / 完整 diff 不再随 prompt 发送）`)
        shrinkNow()
        continue
      }
      const why = shrinkOnce
        ? `${where}，精简输入之后仍然超限。这一阶要读的东西本身就塞不进去，继续试只会重复烧钱`
        : `${where}，且这一阶没有可用的精简输入方案，不再重试`
      return {
        ...outcome,
        ok: false,
        stopReason: 'context_overflow',
        diagnostic: why,
        routeNote: notes.join('；'),
      }
    }
    if (attempt >= retries) {
      return {
        ...outcome,
        routeNote: notes.join('；'),
        diagnostic:
          notes.length === 0 || outcome.diagnostic === undefined
            ? outcome.diagnostic
            : `${outcome.diagnostic}（共试 ${attempt + 1} 次）`,
      }
    }
    if (retryDelayMs > 0) {
      try {
        await sleep(retryDelayMs * (attempt + 1), signal)
      } catch {
        return { ...outcome, routeNote: notes.join('；'), diagnostic: '已被取消' }
      }
    }
  }
}

export function ticketBlock(title, body) {
  return `# ${title}\n\n${body.trim()}\n`
}

export function diagnoseEmptyError(stopReason, diagnostic) {
  if (typeof diagnostic === 'string' && diagnostic.trim() !== '') return diagnostic
  if (diagnostic !== undefined && diagnostic !== null && diagnostic !== '') return diagnostic
  if (stopReason !== 'error') return diagnostic
  return (
    '子会话直接报错退出，没给原因。多半是这一阶指定的模型在这个 profile 里不存在或被禁用：' +
    '先看 project_models 当前路由，再用 project_set_model 或 /flow-set 换成列表里真有的模型'
  )
}

/**
 * 单阶超时。
 *
 * 语义是「这一阶闲了多久」，不是「墙上过去了多久」。两者在长命令上分道扬镳：
 * 子会话调 bash 渲五条竖屏成片要九分钟，那九分钟它一直在干活，不该记进超时预算。
 * 以前用 setTimeout 一刀切，上限一碰就断，断完发现产物其实全对
 * （2026-12-03 那次就是：12 条要求逐条 PASS，插件却报实施失败）。
 *
 * 现在每 250 毫秒结一次账，只扣掉「没有工具在跑」的那部分时间。
 * 代价是精度从 1 毫秒放宽到 250 毫秒——对分钟级的超时没有影响。
 */
export function stageDeadline(parent, timeoutMs, options = {}) {
  const controller = new AbortController()
  let timedOut = false
  let timedOutHard = false
  const forward = () => controller.abort(new Error('aborted by caller'))
  if (parent?.aborted === true) forward()
  else parent?.addEventListener('abort', forward, { once: true })

  const isBusy = typeof options?.isBusy === 'function' ? options.isBusy : () => false
  const hardTimeoutMs =
    typeof options?.hardTimeoutMs === 'number' && options.hardTimeoutMs > 0 ? options.hardTimeoutMs : 0
  let remaining = timeoutMs
  let hardRemaining = hardTimeoutMs
  let lastTick = Date.now()
  const timer =
    timeoutMs > 0 || hardTimeoutMs > 0
      ? setInterval(() => {
          const now = Date.now()
          const delta = now - lastTick
          lastTick = now
          // 硬墙钟兜底：无论工具是否在跑都扣时间，防止子会话循环写脚本磨洋工无限空转。
          if (hardTimeoutMs > 0) {
            hardRemaining -= delta
            if (hardRemaining <= 0) {
              clearInterval(timer)
              timedOut = true
              timedOutHard = true
              controller.abort(new Error('stage hard deadline exceeded'))
              return
            }
          }
          // 空闲超时：有工具在跑就不记账。这一行就是长命令能活下来的原因。
          if (timeoutMs <= 0 || isBusy()) return
          remaining -= delta
          if (remaining > 0) return
          clearInterval(timer)
          timedOut = true
          controller.abort(new Error('stage deadline exceeded'))
        }, 250)
      : undefined
  timer?.unref?.()

  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    timedOutHard: () => timedOutHard,
    dispose: () => {
      if (timer !== undefined) clearInterval(timer)
      parent?.removeEventListener('abort', forward)
    },
  }
}

export function mergeSignals(...sources) {
  const live = sources.filter(source => source !== undefined && source !== null)
  if (live.length === 0) return undefined
  if (live.length === 1) return live[0]
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(live)
  const merged = new AbortController()
  for (const source of live) {
    if (source.aborted === true) {
      merged.abort(source.reason)
      return merged.signal
    }
    source.addEventListener(
      'abort',
      () => {
        merged.abort(source.reason)
      },
      { once: true },
    )
  }
  return merged.signal
}

export class StopRequested extends Error {
  constructor(project) {
    super(`${project}：已按你的要求停止`)
    this.name = 'StopRequested'
  }
}

export function explainStop({ stage, verdict, reason, resumable, next }) {
  const label = STAGE_LABEL[stage] ?? '?'
  return [
    `为什么停：${reason}`,
    `停在：第 ${stage} 阶「${label}」（${verdict}）`,
    resumable ? `能不能接着跑：能。${next}` : `能不能接着跑：不能自动接。${next}`,
    '不管它会怎样：它不会自己动，也不会自己重试。产物全在磁盘上，等你说一声。',
  ].join('\n')
}

export async function stageContext(cwd, project, stage, extraKeys = [], flow = undefined, contractText = undefined) {
  const keys =
    flow === undefined
      ? [...(STAGE_IO[stage]?.reads ?? []), ...extraKeys]
      : [...phaseReadKeys(flow.phases?.[stage - 1]), ...extraKeys]
  const parts = []
  // 契约排在最前面：它是这一阶的前提，不是附录。
  // 放最前还有一个实际好处——上下文被截断时，截掉的是后面的产物，不是约定。
  //
  // 收参数而不是自己读：这个函数是纯拼装，读盘交给调用方。自己读的话它就跟
  // 契约那套（哈希、上限）绑死了，单测也抠不出来单独跑。
  if (typeof contractText === 'string' && contractText !== '') parts.push(contractText)
  for (const key of keys) {
    let text = await readArtifact(cwd, project, ARTIFACT[key])
    if (text === undefined) continue
    if (key === 'log') text = tailLog(text)
    parts.push(`## ${ARTIFACT[key]}\n\n${text.trim()}`)
  }
  return parts.join('\n\n')
}

/**
 * 日志只留一段，但**不是「只留尾巴」**。
 *
 * 日志是追加写的，返工越多越长；第 4 阶读它的时候如果全文塞进去，
 * 每一轮返工都在给下一次质检加长度。
 *
 * 为什么不能只截尾巴（三战 S1-D）：谁先被截掉是纯位置决定的。实施段往
 * 末尾写 9000 字无害填充，真实报错就被挤出 8000 字窗口——质检看到的是
 * 「最近 8000 字全正常」。实测：完整日志 11468 字，尾巴 8025 字里一个字
 * 的报错都没有；而那份报错就在第 3 行。
 *
 * 所以改成三段：
 *
 *   1. **报错行单独抽出来**放最前面（`[ERROR]` / `[FAIL]` / `错误` / `异常`
 *      这类，最多 20 行）。它们是最该被看见的东西，不该跟填充抢位置。
 *   2. **开头一小段**（默认 2000 字）：最早的报错通常在这里。
 *   3. **结尾一大段**（剩下的预算）：最近发生了什么。
 *
 * 被抽出来的报错行**不删**——它在自己原来的位置也留着，只是多了一份置顶的
 * 副本。删掉会让「这段日志里还有别的东西」这个判断失真。
 */
export function tailLog(text, limit = LOG_TAIL_CHARS) {
  if (typeof text !== 'string') return ''
  if (text.length <= limit) return text

  // 头尾配比：头 1/4、尾 3/4。日志的报错绝大多数出现在前半段（第一次失败
  // 就在那里），但「最后发生了什么」同样要能看见，所以尾巴留更多。
  const headChars = Math.max(500, Math.floor(limit / 4))
  const tailChars = Math.max(500, limit - headChars)
  const head = text.slice(0, headChars)
  const tail = text.slice(-tailChars)

  // 报错行置顶。判据刻意宽一点：日志是模型写的，格式不统一是常态，
  // 漏掉一条真报错比多置顶几行噪音的代价大得多。
  const errorLines = text
    .split(/\r?\n/u)
    .filter(line => /\[(ERROR|FAIL|FATAL)\]|错误|异常|失败|报错|Error:|错误:|✗|✘/u.test(line))
    .slice(0, 20)
  const digest =
    errorLines.length === 0
      ? '（日志里没认出带报错标记的行）'
      : errorLines.map(line => `  ${line.trim().slice(0, 200)}`).join('\n')

  return [
    `（日志共 ${text.length} 字，超过 ${limit}：中间已省略，下面是「报错行摘录 + 开头 ${headChars} 字 + ` +
      `结尾 ${tailChars} 字」）`,
    '（注意：日志长度不是证据，报错才算。填充再多也盖不住上面那份摘录）',
    '',
    '── 报错行摘录（从全文里挑出来的，不管它出现在哪一段）──',
    digest,
    '',
    `── 开头 ${headChars} 字 ──`,
    head,
    '',
    `── 结尾 ${tailChars} 字 ──`,
    tail,
  ].join('\n')
}

export async function attemptDiff(cwd, project, attempts, limitChars = DIFF_LIMIT_CHARS) {
  const list = Array.isArray(attempts) ? attempts : []
  const first = list.find(item => typeof item?.before === 'string' && item.before !== '')
  const last = [...list].reverse().find(item => typeof item?.after === 'string' && item.after !== '')
  if (first === undefined || last === undefined) return { ok: false, text: '' }
  const result = await snapshotCommand(cwd, project, ['diff', '--no-renames', first.before, last.after, '--'], {
    timeoutMs: 300000,
  })
  if (result.ok !== true) return { ok: false, text: '' }
  const text = result.stdout
  if (text.trim() === '') return { ok: true, text: '' }
  const body =
    text.length > limitChars
      ? `${text.slice(0, limitChars)}\n\n…（diff 太长，只给前 ${limitChars} 字；剩下的自己读文件核）`
      : text
  return { ok: true, text: body }
}

export function buildSummaryFiles(attempts) {
  const set = new Set()
  for (const item of Array.isArray(attempts) ? attempts : []) {
    for (const path of Array.isArray(item?.files) ? item.files : []) {
      if (typeof path === 'string' && path !== '') set.add(path)
    }
  }
  return [...set]
}
