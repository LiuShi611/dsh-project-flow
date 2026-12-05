/**
 * Codex 宿主适配器：把 `codex exec` 包成一个假的 DSH ctx。
 *
 * 为什么是「假 ctx」而不是重写一条流水
 * ──────────────────────────────────
 * `runner/pipeline.mjs` 对 ctx 的依赖只有一处：把 ctx 原样递给 runStage。
 * 真正用 ctx 的只有 runStage 里的 `subagentsOf(ctx).startActivation(...)`。
 * 所以只要这个假 ctx 实现了 startActivation 的返回契约，**整条四阶流水
 * 一行都不用改**——快照、补丁台账、判据、问题闭环、返工、证据包全都白拿。
 *
 * 分叉出第二套流水是这里最该避免的事：两边各有各的 bug，修一边漏一边，
 * 三个月后没人说得清哪个才是真的。
 *
 * 返回契约（runStage 的 settle 要的）
 * ──────────────────────────────────
 *   { kind: 'external', result: Promise<{ stopReason, output, diagnostic }>, dispose() }
 *
 * `output` 必须是内容块数组 `[{ type: 'text', text }]`——shared/util 的 textOf
 * 只认这个形状，给字符串会得到空串，而且不报错。这是个安静的错误，容易踩。
 *
 * 事件流
 * ──────
 * `codex exec --json` 每行一个 JSON：
 *
 *   {"type":"thread.started","thread_id":"…"}
 *   {"type":"turn.started"}
 *   {"type":"item.started","item":{"id":"item_2","type":"command_execution",…,"status":"in_progress"}}
 *   {"type":"item.completed","item":{"id":"item_2","type":"command_execution",…,"exit_code":0}}
 *   {"type":"item.completed","item":{"id":"item_3","type":"agent_message","text":"…"}}
 *   {"type":"turn.completed","usage":{…}}
 *
 * 这一条比 DSH 那边强：`item.started` 和 `item.completed` 成对出现、带 id，
 * 工具边界是明确的观测，不是猜。DSH 外部后端拿不到任何活跃信号（连 agent
 * 对象都没有），只能靠文件 mtime 兜底。
 *
 * @module host/codex
 */

import { spawn } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

/** 缺省沙箱：能写工作区，但碰不到外面。 */
const DEFAULT_SANDBOX = 'workspace-write'

/**
 * 把内容块数组压成一段文本。
 *
 * runStage 传进来的 prompt 是 `[{type:'text',text},{type:'image',…}]` 这种形状。
 * 图片块先跳过——codex 支持 `-i`，但需要真实文件路径，而 DSH 的图片块里
 * 是 base64。要接的话得先落盘，那是下一步的事，不在这里假装支持。
 */
function promptTextOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block !== null && typeof block === 'object' && block.type === 'text')
    .map(block => (typeof block.text === 'string' ? block.text : ''))
    .join('\n\n')
}

/** 把一条命令压成一行，给熔断日志用。 */
function briefCommand(command) {
  const text = typeof command === 'string' ? command.replace(/\s+/gu, ' ').trim() : ''
  return text.length > 80 ? `${text.slice(0, 80)}…` : text
}

/**
 * 造一个假 ctx。pipeline 只认 `subagents.startActivation` 这一个方法。
 *
 * @param bin       codex 可执行文件绝对路径
 * @param cwd       默认工作目录（spec.cwd 优先）
 * @param model     留空表示用 codex 自己 config.toml 里的模型
 * @param sandbox   read-only / workspace-write / danger-full-access
 * @param watchdog  守护器。事件直接喂给它——它天然对应「当前在跑的那一阶」，
 *                  不需要再做一次路由。
 * @param onRun     可选：每次起子进程时回调，用来打印进度
 */
export function createCodexCtx(options = {}) {
  const {
    bin,
    // 放在 bin 前面的一串参数。正常用不到；测试时把 bin 指成 node、
    // 这里放一个假 codex 脚本，就能把整条解析链跑一遍而不碰真模型。
    binArgs = [],
    cwd = process.cwd(),
    model = '',
    sandbox = DEFAULT_SANDBOX,
    extraArgs = [],
    watchdog,
    onRun,
  } = options

  if (typeof bin !== 'string' || bin === '') {
    throw new Error('createCodexCtx 需要一个 codex 可执行文件路径')
  }

  // 累计真实 usage。插件的预算器是按字符估的（它拿不到 token 数），
  // 而 codex 每个 turn 结束都会报真账。两个数放一起给人看，别让人以为
  // 估算值就是账单。
  const totalUsage = { input: 0, output: 0, cached: 0, turns: 0 }

  return {
    /** 宿主名字，给日志和证据包用。 */
    host: { name: 'codex', model, sandbox },

    /** 截至目前的真实 token 用量（来自 codex 的 turn.completed）。 */
    usage() {
      return { ...totalUsage }
    },

    subagents: {
      /**
       * 起一次 codex exec，返回 runStage 要的 activation。
       *
       * spec 里 runStage 会塞：provider / label / prompt / parent / signal /
       * delivery / cwd / agentOptions。这里只用 prompt、cwd、signal 三样，
       * 其余是 DSH 的东西，对 codex 没意义。
       */
      async startActivation(spec = {}) {
        const workdir = typeof spec.cwd === 'string' && spec.cwd !== '' ? spec.cwd : cwd
        const prompt = promptTextOf(spec.prompt)
        if (prompt === '') {
          return failedActivation('这一阶的 prompt 是空的：没有内容投给 codex，不能起空会话')
        }

        const label = typeof spec.label === 'string' ? spec.label : 'codex'
        const args = [...binArgs, 'exec', '--json', '--skip-git-repo-check', '-C', workdir]
        if (typeof model === 'string' && model !== '') args.push('-m', model)
        if (typeof sandbox === 'string' && sandbox !== '') args.push('-s', sandbox)
        args.push(...extraArgs)
        // 用 `-` 让 codex 从 stdin 读 prompt：中文、换行、引号全不用转义。
        args.push('-')

        onRun?.({ label, workdir, promptChars: prompt.length })

        const controller = new AbortController()
        const forwardAbort = () => {
          try { controller.abort() } catch { /* 已经 abort 过 */ }
        }
        if (spec.signal?.aborted === true) forwardAbort()
        else spec.signal?.addEventListener('abort', forwardAbort, { once: true })

        let child
        try {
          child = spawn(bin, args, {
            cwd: workdir,
            stdio: ['pipe', 'pipe', 'pipe'],
            signal: controller.signal,
            windowsHide: true,
          })
        } catch (error) {
          return failedActivation(`codex 起不来：${error?.message ?? error}`)
        }

        // prompt 走 stdin。写失败（进程已经死了）不该抛到外面——下面的 close
        // 事件会带着退出码回来，那才是结论。
        try {
          child.stdin.on('error', () => {})
          child.stdin.end(prompt, 'utf8')
        } catch { /* 见上 */ }

        const openTools = new Set()
        let lastMessage = ''
        let stderrTail = ''
        let usage = undefined
        let sawTurnCompleted = false
        let killedBySignal = false

        child.stderr?.on('data', chunk => {
          stderrTail = (stderrTail + chunk.toString('utf8')).slice(-4000)
        })

        const rl = createInterface({ input: child.stdout })
        rl.on('line', line => {
          const text = line.trim()
          if (text === '') return
          let event
          try {
            event = JSON.parse(text)
          } catch {
            // 不是 JSON 的行（进度条、彩色的杂音）直接忽略，但要顶一下心跳：
            // 能吐字节就说明它还活着。
            watchdog?.touch()
            return
          }
          const type = typeof event?.type === 'string' ? event.type : ''
          const item = event?.item

          // 每一个事件都是活着的证据。codex 的流是有节奏的，比 DSH 外部后端
          // 那种「一句话不说九分钟」强太多。
          watchdog?.touch()

          if (type === 'item.started' && item?.type === 'command_execution') {
            openTools.add(item.id)
            watchdog?.toolStart(briefCommand(item.command) || 'command_execution')
            return
          }
          if (type === 'item.completed' && item?.type === 'command_execution') {
            if (openTools.delete(item.id)) watchdog?.toolEnd()
            return
          }
          if (type === 'item.completed' && item?.type === 'agent_message') {
            if (typeof item.text === 'string' && item.text !== '') lastMessage = item.text
            return
          }
          if (type === 'turn.completed') {
            sawTurnCompleted = true
            if (event.usage !== undefined) {
              usage = event.usage
              totalUsage.turns += 1
              totalUsage.input += Number(event.usage.input_tokens ?? 0) || 0
              totalUsage.output += Number(event.usage.output_tokens ?? 0) || 0
              totalUsage.cached += Number(event.usage.cached_input_tokens ?? 0) || 0
            }
            return
          }
          if (type === 'error' && typeof event.message === 'string') {
            // 重连提示不是失败：codex 会自己退到 HTTPS 再试。只留最后一条做诊断。
            stderrTail = `${stderrTail}\n${event.message}`.slice(-4000)
          }
        })

        const result = new Promise(resolve => {
          const finish = (stopReason, diagnostic) => {
            // 收尾时把没配对的工具全作废：被 kill 的命令不会再有 completed。
            for (const _ of openTools) watchdog?.toolEnd()
            openTools.clear()
            try { rl.close() } catch { /* 已经关了 */ }
            resolve({
              stopReason,
              diagnostic,
              usage,
              // textOf 只认块数组，给字符串会静默变空串
              output: lastMessage === '' ? [] : [{ type: 'text', text: lastMessage }],
            })
          }

          child.on('error', error => {
            killedBySignal = true
            // spawn 带 signal 时，abort 会走 error 而不是 close（消息是
            // "The operation was aborted"）。不在这儿认一次的话，用户按了
            // 停止却看到「codex 进程出错」，会以为插件坏了。
            if (spec.signal?.aborted === true) {
              finish('error', `${label}：已取消`)
              return
            }
            finish('error', `${label}：codex 进程出错（${error?.message ?? error}）`)
          })

          child.on('close', (code, signal) => {
            const aborted = spec.signal?.aborted === true
            if (aborted || killedBySignal) {
              finish('error', `${label}：已取消`)
              return
            }
            if (code === 0 && sawTurnCompleted) {
              finish('completed', undefined)
              return
            }
            const tail = stderrTail.trim().split(/\r?\n/u).slice(-6).join(' / ')
            finish(
              'error',
              `${label}：codex 退出码 ${code ?? signal ?? '?'}`
                + (sawTurnCompleted ? '' : '，没跑到 turn.completed')
                + (tail === '' ? '' : `｜${tail.slice(0, 400)}`),
            )
          })
        })

        return {
          // external：不要给 handle.agent。runStage 看到 external 就不去挂事件监听，
          // 那边的监听本来就是给 DSH 本地子会话准备的，这里没有。
          kind: 'external',
          result,
          dispose: async () => {
            spec.signal?.removeEventListener?.('abort', forwardAbort)
            const alive = () => child.exitCode === null && child.signalCode === null
            if (!alive()) return
            try { child.kill() } catch { /* 已经退了 */ }
            // Windows 上 SIGTERM 不一定立刻生效，尤其对方是个不肯退的 node 进程。
            // 等一小会儿还没死就硬杀——留在后台的 codex 会继续烧钱，那不是小事。
            await new Promise(resolve => setTimeout(resolve, 150))
            if (!alive()) return
            try { child.kill('SIGKILL') } catch { /* 系统不支持就直接算了 */ }
          },
        }
      },
    },
  }
}

/** 一起手就失败（比如 prompt 空）时用的占位 activation。 */
function failedActivation(message) {
  return {
    kind: 'external',
    result: Promise.resolve({ stopReason: 'error', diagnostic: message, output: [] }),
    dispose: async () => {},
  }
}

/**
 * 找本机的 codex 可执行文件。
 *
 * 顺序是有讲究的：
 *
 *   1. `CODEX_CLI_PATH` —— 用户或桌面应用明确指的那个，不猜
 *   2. `AppData\Local\OpenAI\Codex\bin\<build>\codex.exe` —— 真正的 CLI 二进制。
 *      `<build>` 是版本号目录（比如 45e749ac65b97f3a），升级就会换一个，
 *      所以得扫目录、取最新那个，不能写死。
 *
 * 不去碰 `Program Files\WindowsApps\...`：那是桌面应用自带的副本，路径带版本号
 * 还有 ACL 限制，拿来当 CLI 用是会踩坑的。
 *
 * @returns 找到的绝对路径；找不到返回空串，由调用方决定怎么报
 */
export function findCodexBinary(env = process.env) {
  const home = env.USERPROFILE ?? env.HOME ?? ''

  if (typeof env.CODEX_CLI_PATH === 'string' && env.CODEX_CLI_PATH !== '') {
    try {
      if (existsSync(env.CODEX_CLI_PATH)) return env.CODEX_CLI_PATH
    } catch { /* 路径里有权限问题就当没配 */ }
  }

  if (home === '') return ''
  const base = join(home, 'AppData', 'Local', 'OpenAI', 'Codex', 'bin')
  try {
    if (!existsSync(base)) return ''
    const found = readdirSync(base)
      .map(name => join(base, name, 'codex.exe'))
      .filter(candidate => existsSync(candidate))
    if (found.length > 0) return found[found.length - 1]
  } catch {
    // 目录读不动就当没装
  }
  return ''
}