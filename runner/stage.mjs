/**
 * 单阶执行：开子会话、合并信号、超时、重试、把结果压成一段文字。
 */
import { phaseReadKeys, readArtifact } from '../persistence/state.mjs'
import { ARTIFACT, DIFF_LIMIT_CHARS, LOG_TAIL_CHARS, STAGE_IO, STAGE_LABEL } from '../shared/constants.mjs'
import { messageOf, sleep, textOf } from '../shared/util.mjs'
import { snapshotCommand } from '../snapshot/repo.mjs'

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

export async function runStage(ctx, options) {
  const {
    provider, llmProvider = '', model, label, prompt, promptParts, parent, signal, cwd,
    retries = 0, retryDelayMs = 0, timeoutMs = 0, onAttempt, onFail, onHeartbeat, onBegin,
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
  const content = Array.isArray(promptParts) && promptParts.length > 0
    ? promptParts
    : [{ type: 'text', text: prompt }]

  const attemptOnce = async () => {
    const deadline = stageDeadline(signal, timeoutMs)
    const start = async route => subagentsOf(ctx).startActivation({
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
     * 缺陷背景：以前只有「每阶结束」才 beat 一次心跳，一阶跑一小时，
     * 中间那一个小时在活性探针眼里跟挂死没区别。实测踩过——实施子会话一直在
     * 吐 token、一直在写渲染图（260k token / 114 步），却被连续 900 秒无心跳
     * 判成 FAULT_SILENT_HANG 掐掉。
     *
     * 接入点选在子会话自己的 session/event 上：那是它每出一步都会响的地方，
     * 文本增量、工具调用、工具结果都算。真正的静默是「连一个事件都不再有了」，
     * 这一点只有接到会话流上才看得出来。
     *
     * 非本地的 activation（外部后端）没有 session 可接，静默窗口还是老规矩
     * 按「每阶结束」算——那种情况下人也确实没别的信号可看。
     */
    const attachHeartbeat = activation => {
      if (onHeartbeat === undefined) return () => {}
      const child = activation?.kind === 'local' ? activation.handle?.agent : undefined
      if (child?.ctx?.on === undefined) return () => {}
      const session = child.session
      let off
      try {
        off = child.ctx.on('session/event', eventSession => {
          // 只认这个孩子自己的事件：ctx.on 挂在整个 agent 的上下文上，
          // 不判归属的话，旁边随便谁动一下都会把心跳顶起来。
          if (eventSession !== undefined && eventSession !== session) return
          onHeartbeat()
        })
      } catch {
        return () => {}
      }
      return () => {
        try {
          off?.()
        } catch {
          // 摘监听失败不能影响主流程收尾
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
        try {
          await activation.dispose()
        } catch {
          // teardown failure does not change the captured result
        }
      }
      const timedOut = deadline.timedOut()
      // diagnostic 有时候是空的：不同 stopReason 下 DSH 把原因放在
      // result.error / result.reason 里。只读 diagnostic 会得到一句
      // 「直接报错退出，没给原因」，等于什么都没说。
      const reason = result.diagnostic
        ?? (typeof result.error === 'string' ? result.error : result.error?.message)
        ?? (typeof result.reason === 'string' ? result.reason : undefined)
      return {
        stopReason: timedOut ? 'timeout' : result.stopReason,
        diagnostic: timedOut
          ? `${label}：超过 ${Math.round(timeoutMs / 1000)} 秒仍未结束，已取消`
          : reason,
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
      const describe = route => route.model === ''
        ? '主对话模型'
        : `${route.llmProvider === '' ? route.provider : route.llmProvider}/${route.model}`
      if (used !== routes[0]) {
        routeNote = `${label}｜` + failures
          .map(item => `tried=${describe(item.route)} reason=${messageOf(item.error).slice(0, 120)}`)
          .join('；')
          + `｜fellBackTo=${describe(used)}`
      }

      let outcome = await settle(activation)

      // 模型能起来、但一起来就报错且一个字都没吐——多半是这个 profile 里
      // 压根没有这个模型。改走主对话模型再试一次，总比让人对着一个光秃秃的
      // error 猜半天强。只有确实没产出文本才回退，真跑崩的那种不回退。
      if (outcome.stopReason === 'error' && used.model !== '' && outcome.text.trim() === '') {
        try {
          const fallback = await settle(await start({ provider: used.provider, llmProvider: '', model: '' }))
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
    // A caller-side abort is the user stopping the run: never retry it.
    if (signal?.aborted === true) {
      return { ...outcome, routeNote: notes.join('；'), diagnostic: outcome.diagnostic ?? '已被取消' }
    }
    if (attempt >= retries) {
      return {
        ...outcome,
        routeNote: notes.join('；'),
        diagnostic: notes.length === 0 || outcome.diagnostic === undefined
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
  return '子会话直接报错退出，没给原因。多半是这一阶指定的模型在这个 profile 里不存在或被禁用：'
    + '先看 project_models 当前路由，再用 project_set_model 或 /flow-set 换成列表里真有的模型'
}

export function stageDeadline(parent, timeoutMs) {
  const controller = new AbortController()
  let timedOut = false
  const forward = () => controller.abort(new Error('aborted by caller'))
  if (parent?.aborted === true) forward()
  else parent?.addEventListener('abort', forward, { once: true })
  const timer = timeoutMs > 0
    ? setTimeout(() => {
      timedOut = true
      controller.abort(new Error('stage deadline exceeded'))
    }, timeoutMs)
    : undefined
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    dispose: () => {
      if (timer !== undefined) clearTimeout(timer)
      parent?.removeEventListener('abort', forward)
    },
  }
}

export function mergeSignals(...sources) {
  const live = sources.filter(source => source !== undefined && source !== null)
  if (live.length === 0) return undefined
  if (live.length === 1) return live[0]
  const merged = new AbortController()
  for (const source of live) {
    if (source.aborted === true) {
      merged.abort(source.reason)
      return merged.signal
    }
    source.addEventListener('abort', () => { merged.abort(source.reason) }, { once: true })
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
    resumable
      ? `能不能接着跑：能。${next}`
      : `能不能接着跑：不能自动接。${next}`,
    '不管它会怎样：它不会自己动，也不会自己重试。产物全在磁盘上，等你说一声。',
  ].join('\n')
}

export async function stageContext(cwd, project, stage, extraKeys = [], flow = undefined, contractText = undefined) {
  const keys = flow === undefined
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
    if (key === 'log' && text.length > LOG_TAIL_CHARS) {
      text = `（只保留最后 ${LOG_TAIL_CHARS} 字，更早的轮次已省略）\n\n${text.slice(-LOG_TAIL_CHARS)}`
    }
    parts.push(`## ${ARTIFACT[key]}\n\n${text.trim()}`)
  }
  return parts.join('\n\n')
}

export async function attemptDiff(cwd, project, attempts, limitChars = DIFF_LIMIT_CHARS) {
  const list = Array.isArray(attempts) ? attempts : []
  const first = list.find(item => typeof item?.before === 'string' && item.before !== '')
  const last = [...list].reverse().find(item => typeof item?.after === 'string' && item.after !== '')
  if (first === undefined || last === undefined) return { ok: false, text: '' }
  const result = await snapshotCommand(cwd, project, [
    'diff', '--no-renames', first.before, last.after, '--',
  ], { timeoutMs: 300000 })
  if (result.ok !== true) return { ok: false, text: '' }
  const text = result.stdout
  if (text.trim() === '') return { ok: true, text: '' }
  const body = text.length > limitChars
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

