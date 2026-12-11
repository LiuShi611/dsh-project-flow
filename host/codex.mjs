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

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'

/** 缺省沙箱：能写工作区，但碰不到外面。 */
const DEFAULT_SANDBOX = 'workspace-write'

/** mediaType → 落盘扩展名。codex 的 `-i` 只吃真实文件，扩展名不对它不认。 */
const IMAGE_EXT = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

/**
 * 把一个 image 内容块抠成 `{ mediaType, base64 }`，认三种写法。
 *
 * DSH 那边给过的形状不止一种，而且中间改过。与其约定「必须是 source.type
 * === 'base64'」然后对旧形状静默丢图，不如三种都认一遍——丢图是安静的，
 * 用户只会看到「模型说没看到图片」，查半天。
 *
 * 抠不出来返回 undefined，由调用方计数并明说「这张没传过去」。
 */
function decodeImageBlock(block) {
  // ① { image: 'data:image/png;base64,xxxx' }
  const inline = block.image
  if (typeof inline === 'string' && inline.startsWith('data:')) {
    const matched = /^data:([^;,]+);base64,(.+)$/su.exec(inline)
    if (matched !== null) return { mediaType: matched[1].toLowerCase(), base64: matched[2] }
  }
  // ② { source: { type: 'base64', mediaType, data } } —— DSH 的正式形状
  const source = block.source
  if (source !== null && typeof source === 'object' && typeof source.data === 'string') {
    const mediaType = typeof source.mediaType === 'string' ? source.mediaType : 'image/png'
    return { mediaType: mediaType.toLowerCase(), base64: source.data }
  }
  // ③ { data, mediaType }
  if (typeof block.data === 'string') {
    const mediaType = typeof block.mediaType === 'string' ? block.mediaType : 'image/png'
    return { mediaType: mediaType.toLowerCase(), base64: block.data }
  }
  return undefined
}

/**
 * 把内容块数组拆成文字和图片。
 *
 * 早先这里只取文字，图片块直接丢掉——文本任务看不出毛病，一到「看截图说
 * 哪里错位了」这种活就整段能力消失，而且没有任何提示。现在图片会落盘、
 * 用 `-i` 传给 codex；实在抠不出来的才跳过，并且由调用方喊一声。
 *
 * @returns {{ text: string, images: Array<{mediaType: string, base64: string}>, skipped: number }}
 */
export function promptPartsOf(content) {
  if (typeof content === 'string') return { text: content, images: [], skipped: 0 }
  if (!Array.isArray(content)) return { text: '', images: [], skipped: 0 }

  const texts = []
  const images = []
  let skipped = 0

  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'text') {
      if (typeof block.text === 'string') texts.push(block.text)
      continue
    }
    if (block.type === 'image') {
      const decoded = decodeImageBlock(block)
      if (decoded === undefined) skipped += 1
      else images.push(decoded)
    }
  }

  return { text: texts.join('\n\n'), images, skipped }
}

/**
 * 图片落盘，返回文件路径。
 *
 * codex 的 `-i/--image` 只吃真实文件路径，没有 base64 入口，所以必须写一次
 * 临时文件。目录单开一个 `mkdtemp`，跑完在 finish 里整棵删掉——不删的话
 * 每次带图的任务都会在 %TEMP% 里留几张图，攒久了很脏。
 */
function spillImages(images) {
  if (images.length === 0) return { files: [], dir: '' }
  const dir = mkdtempSync(join(tmpdir(), 'pf-codex-img-'))
  const files = []
  for (let index = 0; index < images.length; index += 1) {
    const image = images[index]
    const ext = IMAGE_EXT[image.mediaType] ?? 'png'
    const path = join(dir, `img-${index + 1}.${ext}`)
    writeFileSync(path, Buffer.from(image.base64, 'base64'))
    files.push(path)
  }
  return { files, dir }
}

/** 把一条命令压成一行，给熔断日志用。 */
function briefCommand(command) {
  const text = typeof command === 'string' ? command.replace(/\s+/gu, ' ').trim() : ''
  return text.length > 80 ? `${text.slice(0, 80)}…` : text
}

/**
 * 跑一次 `codex --version`，拿宿主版本号。
 *
 * 为什么要这个：证据包只写 `host: "codex"` 是不够的。复现的人看到这一行，
 * 还得知道是哪个 codex——同一个 `exec --json` 的参数在不同版本上体会过差异。
 * 拿不到就返回空串，不编。
 */
export function codexVersionOf(bin) {
  if (typeof bin !== 'string' || bin === '') return ''
  // 走和起子会话同一条路：`.cmd` 包装落一个 bat 再交出去，不再靠 shell 拼行。
  // 以前这里单独写了一份 `shell: …cmd|bat` ——两处各判一次，改一处就会分叉。
  const launch = launchSpecOf(bin, ['--version'])
  try {
    const result = spawnSync(launch.file, launch.args, {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
      windowsVerbatimArguments: launch.verbatim,
    })
    if (result?.error !== undefined) return ''
    if (result?.status !== 0) return ''
    const first = String(result.stdout ?? '')
      .trim()
      .split(/\r?\n/u)[0]
    return typeof first === 'string' ? first.trim() : ''
  } catch {
    return ''
  } finally {
    launch.cleanup?.()
  }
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
 * @param onImage   可选：图片处理结果回调（传了几张、丢了几张）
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
    onImage,
  } = options

  if (typeof bin !== 'string' || bin === '') {
    throw new Error('createCodexCtx 需要一个 codex 可执行文件路径')
  }

  // 累计真实 usage。插件的预算器是按字符估的（它拿不到 token 数），
  // 而 codex 每个 turn 结束都会报真账。两个数放一起给人看，别让人以为
  // 估算值就是账单。
  const totalUsage = { input: 0, output: 0, cached: 0, turns: 0 }

  // 版本号只查一次。spawnSync 会阻塞，不该每起一次子会话就跑一遍。
  const hostVersion = codexVersionOf(bin)

  return {
    /** 宿主名字和版本，给日志和证据包用。 */
    host: { name: 'codex', version: hostVersion, model, sandbox },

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
        const parts = promptPartsOf(spec.prompt)
        const prompt = parts.text
        if (prompt === '' && parts.images.length === 0) {
          return failedActivation('这一阶的 prompt 是空的：没有内容投给 codex，不能起空会话')
        }

        const label = typeof spec.label === 'string' ? spec.label : 'codex'
        const spilled = spillImages(parts.images)
        if (parts.skipped > 0) {
          // 静默丢图是最坏的一种错：模型只会说「我没看到图」，人会以为是模型不行。
          onImage?.({ sent: spilled.files.length, skipped: parts.skipped })
        }

        const args = [...binArgs, 'exec', '--json', '--skip-git-repo-check', '-C', workdir]
        if (typeof model === 'string' && model !== '') args.push('-m', model)
        if (typeof sandbox === 'string' && sandbox !== '') args.push('-s', sandbox)
        for (const file of spilled.files) args.push('-i', file)
        args.push(...extraArgs)
        // 用 `-` 让 codex 从 stdin 读 prompt：中文、换行、引号全不用转义。
        args.push('-')

        onRun?.({
          label,
          workdir,
          promptChars: prompt.length,
          images: spilled.files.length,
          skippedImages: parts.skipped,
        })

        const controller = new AbortController()
        const forwardAbort = () => {
          try {
            controller.abort()
          } catch {
            /* 已经 abort 过 */
          }
        }
        if (spec.signal?.aborted === true) forwardAbort()
        else spec.signal?.addEventListener('abort', forwardAbort, { once: true })

        // 起法先算好：.cmd 包装会落一个临时 bat（参数在里面已封好），.exe 直接起。
        // 放在 try 外面是为了让 dispose 和 finish 都能清掉那个 bat。
        const launch = launchSpecOf(bin, args)
        let child
        try {
          child = spawn(launch.file, launch.args, {
            cwd: workdir,
            stdio: ['pipe', 'pipe', 'pipe'],
            signal: controller.signal,
            windowsHide: true,
            // 这一段是这次修的核心，别再改回 `shell: needsShell(bin)`。
            //
            // 以前是 `shell: needsShell(bin)`：碰上 .cmd / .bat 包装就开 shell，
            // 而 Node 此时把 args **拼成一行命令行**交给 cmd（DEP0190 那条警告
            // 说的就是这件事），`--model 'a&calc'` 里的 `&` 就把命令断开了。
            // 现在参数由 quoteForBatch 逐条封好写进自己的 bat，用
            // windowsVerbatimArguments 原样交出去——cmd 没有解释空间。
            windowsVerbatimArguments: launch.verbatim,
          })
        } catch (error) {
          launch.cleanup?.()
          cleanup(spilled.dir)
          return failedActivation(`codex 起不来：${error?.message ?? error}`)
        }

        // prompt 走 stdin。写失败（进程已经死了）不该抛到外面——下面的 close
        // 事件会带着退出码回来，那才是结论。
        try {
          child.stdin.on('error', () => {})
          child.stdin.end(prompt, 'utf8')
        } catch {
          /* 见上 */
        }

        const openTools = new Set()
        let lastMessage = ''
        let stderrTail = ''
        let usage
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
            try {
              rl.close()
            } catch {
              /* 已经关了 */
            }
            cleanup(spilled.dir)
            launch.cleanup?.()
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
              `${label}：codex 退出码 ${code ?? signal ?? '?'}` +
                (sawTurnCompleted ? '' : '，没跑到 turn.completed') +
                (tail === '' ? '' : `｜${tail.slice(0, 400)}`),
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
            if (!alive()) {
              cleanup(spilled.dir)
              launch.cleanup?.()
              return
            }
            try {
              child.kill()
            } catch {
              /* 已经退了 */
            }
            // Windows 上 SIGTERM 不一定立刻生效，尤其对方是个不肯退的 node 进程。
            // 等一小会儿还没死就硬杀——留在后台的 codex 会继续烧钱，那不是小事。
            await new Promise(resolve => setTimeout(resolve, 150))
            if (!alive()) {
              cleanup(spilled.dir)
              launch.cleanup?.()
              return
            }
            try {
              child.kill('SIGKILL')
            } catch {
              /* 系统不支持就直接算了 */
            }
            cleanup(spilled.dir)
            launch.cleanup?.()
          },
        }
      },
    },
  }
}

/** 删临时目录，失败当没事。 */
function cleanup(dir) {
  if (typeof dir !== 'string' || dir === '') return
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    /* 删不掉留给系统清 */
  }
}

/**
 * 把一条参数写成「进了批处理也原样到达程序」的样子。
 *
 * 三层规则，顺序不能反：
 *   1. 批处理先做变量展开，`%` 会被吃掉（`100%` → `100`，`%PATH%` → 一长串
 *      路径），所以先 `%` → `%%`。这一步只看百分号，不参与反斜杠计算。
 *   2. 内部双引号写成 `""`。cmd 认这个；写成 `\"`（CRT 那套）在 cmd 眼里既
 *      不是转义也不是边界——引号状态一乱，参数里的 `&` 就成了命令分隔符。
 *   3. 目标程序按 CommandLineToArgvW 切参数：双引号前的连续反斜杠翻一倍，
 *      参数末尾的反斜杠也翻一倍（否则它会跟收尾引号配成一对转义）。
 *
 * 实测回读（真 .bat + `%*` 转发 + node 打印 argv）：`a&echo INJECTED>f`、
 * `100%`、`%PATH%`、`%*`、`a"b`、`a"`、`trailing\`、中文空格路径、emoji
 * 全部逐字一致，注入一个都没成立。
 */
export function quoteForBatch(arg) {
  const text = String(arg ?? '')
  if (text === '') return '""'
  const escaped = text.replace(/%/gu, '%%')
  let out = '"'
  let slashes = 0
  for (const ch of escaped) {
    if (ch === '\\') {
      slashes += 1
      continue
    }
    if (ch === '"') {
      out += `${'\\'.repeat(slashes * 2)}""`
      slashes = 0
      continue
    }
    out += '\\'.repeat(slashes) + ch
    slashes = 0
  }
  return `${out}${'\\'.repeat(slashes * 2)}"`
}

/**
 * 决定这次怎么起子进程。
 *
 * 为什么不再用 `shell: needsShell(bin)`：Windows 上 PATH 里的 codex 通常是
 * `.cmd` 包装，`spawn` 不带 shell 会 EINVAL；但带 `shell: true` 时 Node 把
 * args **拼成一行命令行**交给 cmd（DEP0190 那条警告说的就是这件事），参数里
 * 的 `&` 于是能断出新命令。实测 `--model 'a&calc'` 这个形状：
 *
 *   spawn(fakeCmd, ['exec','-m','a&echo INJECTED>sentinel.txt','-'], {shell:true})
 *   → stdout 只剩 `a`，sentinel.txt 真的建了出来
 *
 * 现在分两条路：
 *   · `.exe` / 非批处理：直接 spawn，参数进 argv，不过 shell。
 *   · `.cmd` / `.bat`：自己落一个 bat（参数逐条 `quoteForBatch`），再用
 *     `cmd /d /s /c <bat>` + `windowsVerbatimArguments` 原样交出去。cmd 看到
 *     的是已经封好的一行，没有自己的解释空间。
 *
 * 两条都实测过：批处理那条 15 类参数（含注入用例与 `%PATH%`、`%*`、emoji、
 * 中文空格路径）全部逐字回读。
 *
 * @returns {{file:string, args:string[], verbatim:boolean, cleanup?:() => void}}
 */
export function launchSpecOf(bin, args) {
  const list = Array.isArray(args) ? args : []
  if (process.platform !== 'win32' || !/\.(cmd|bat)$/iu.test(String(bin))) {
    return { file: bin, args: list, verbatim: false }
  }
  const quoted = list.map(part => quoteForBatch(part)).join(' ')
  const body = [
    '@echo off',
    // 延迟展开关掉，否则参数里的 `!` 会被当成变量吃掉。
    'setlocal DisableDelayedExpansion',
    'chcp 65001 >nul 2>&1',
    `"${String(bin).replace(/%/gu, '%%')}"${quoted === '' ? '' : ` ${quoted}`}`,
    'exit /b %ERRORLEVEL%',
    '',
  ].join('\r\n')
  let batPath
  try {
    batPath = join(tmpdir(), `pf-codex-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.bat`)
    writeFileSync(batPath, body, 'utf8')
  } catch {
    // 写不出临时文件就别退回 shell：宁可让 spawn 报 EINVAL，也不要走回那条
    // 能被参数注入的路径。
    return { file: bin, args: list, verbatim: false }
  }
  return {
    file: process.env.ComSpec ?? 'cmd.exe',
    args: ['/d', '/s', '/c', batPath],
    verbatim: true,
    cleanup: () => {
      try {
        rmSync(batPath, { force: true })
      } catch {
        /* 删不掉就算了，在系统临时目录里 */
      }
    },
  }
}

function statOf(path) {
  try {
    return statSync(path)
  } catch {
    return undefined
  }
}

function isFile(path) {
  const stat = statOf(path)
  return stat !== undefined && stat.isFile()
}

/** 目录名里抠 semver；抠不出返回 undefined（Codex 的 build 目录名是 hash）。 */
function versionOf(name) {
  const matched = /(\d+)\.(\d+)\.(\d+)/u.exec(name)
  if (matched === null) return undefined
  return [Number(matched[1]), Number(matched[2]), Number(matched[3])]
}

function compareVersion(left, right) {
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] - right[index]
  }
  return 0
}

/**
 * 从候选里挑最新的。
 *
 * 早先是 `found[found.length - 1]`——目录枚举顺序当版本顺序用。Windows 上
 * `readdirSync` 的顺序既不是字母序也不是时间序，升级一次可能挑到旧的那个，
 * 而且症状是「新功能没生效」，最难查的一种。
 *
 * 排序键三层，逐层比：
 *   1. 目录名里能解析出版本号的优先（那是明确的版本，不是猜的）
 *   2. 有版本号的之间按版本号降序
 *   3. 都没有版本号时按 mtime 降序——Codex 的 `<build>` 是 hash，升级会换
 *      一个新目录，新的那份 mtime 一定更新
 *
 * @param candidates [{ path, name, mtimeMs }]
 */
export function newestCandidate(candidates) {
  if (candidates.length === 0) return ''
  const scored = candidates.map(item => ({ ...item, version: versionOf(item.name) }))
  scored.sort((left, right) => {
    if ((left.version !== undefined) !== (right.version !== undefined)) {
      return left.version !== undefined ? -1 : 1
    }
    if (left.version !== undefined && right.version !== undefined) {
      const byVersion = compareVersion(right.version, left.version)
      if (byVersion !== 0) return byVersion
    }
    return (right.mtimeMs ?? 0) - (left.mtimeMs ?? 0)
  })
  return scored[0].path
}

/** 在 PATH 里找。Windows 上要连同 PATHEXT 一起试。 */
function findOnPath(env, names) {
  const raw = env.PATH ?? env.Path ?? env.path ?? ''
  if (typeof raw !== 'string' || raw === '') return ''
  for (const dir of raw.split(delimiter)) {
    if (dir.trim() === '') continue
    for (const name of names) {
      const candidate = join(dir.trim(), name)
      if (isFile(candidate)) return candidate
    }
  }
  return ''
}

/** 各平台常见的安装位置。找不到 PATH 上那个时按这个兜底。 */
function knownDirs(env, home) {
  if (process.platform === 'win32') {
    const local = env.LOCALAPPDATA ?? (home === '' ? '' : join(home, 'AppData', 'Local'))
    return local === '' ? [] : [join(local, 'OpenAI', 'Codex', 'bin')]
  }
  return [
    home === '' ? '' : join(home, '.codex', 'bin'),
    home === '' ? '' : join(home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ].filter(dir => dir !== '')
}

function binaryNames() {
  return process.platform === 'win32' ? ['codex.exe', 'codex.cmd', 'codex.bat'] : ['codex']
}

/**
 * 找本机的 codex 可执行文件。
 *
 * 顺序（前一个命中就返回，不再往下猜）：
 *
 *   1. `CODEX_CLI_PATH` —— 人明确指的那个，不猜
 *   2. `PATH` 上的 `codex` —— 用户多半是用 `npm i -g` 或官方安装脚本装的，
 *      这种装法本来就该能用，之前漏了它
 *   3. `%LOCALAPPDATA%\OpenAI\Codex\bin\<build>\codex.exe` —— Codex 桌面版
 *      自带的 CLI。`<build>` 是 hash，升级会换目录，所以按 mtime 取最新
 *   4. macOS / Linux 的常见位置（`~/.codex/bin`、`~/.local/bin`、
 *      `/opt/homebrew/bin`、`/usr/local/bin`）
 *
 * 不去碰 `Program Files\WindowsApps\...`：那是桌面应用自带的副本，路径带
 * 版本号还有 ACL 限制，拿来当 CLI 用是会踩坑的。
 *
 * @returns 找到的绝对路径；找不到返回空串，由调用方决定怎么报
 */
export function findCodexBinary(env = process.env) {
  const home = env.USERPROFILE ?? env.HOME ?? ''

  // ① 显式指定。相对路径按 HOME 展开，省得用户填一个只有自己 shell 认得的写法。
  if (typeof env.CODEX_CLI_PATH === 'string' && env.CODEX_CLI_PATH !== '') {
    const explicit = env.CODEX_CLI_PATH
    const resolved = isAbsolute(explicit) || home === '' ? explicit : join(home, explicit)
    const stat = statOf(resolved)
    if (stat !== undefined && stat.isFile()) return resolved
  }

  // ② PATH。这是最该优先的一条：从 npm / brew 装的 codex 就在这儿。
  const fromPath = findOnPath(env, binaryNames())
  if (fromPath !== '') return fromPath

  // ③④ 已知安装目录。同一层目录下可能有多个 build，挑最新的。
  const names = binaryNames()
  const candidates = []
  for (const dir of knownDirs(env, home)) {
    let entries
    try {
      if (!existsSync(dir)) continue
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      // 目录读不动就当没装
      continue
    }
    for (const entry of entries) {
      // 两种布局：<dir>/codex.exe（直接装）和 <dir>/<build>/codex.exe（桌面版）
      if (entry.isFile()) {
        if (names.includes(entry.name)) {
          const path = join(dir, entry.name)
          const stat = statOf(path)
          if (stat !== undefined) candidates.push({ path, name: entry.name, mtimeMs: stat.mtimeMs })
        }
        continue
      }
      if (!entry.isDirectory()) continue
      for (const name of names) {
        const path = join(dir, entry.name, name)
        const stat = statOf(path)
        if (stat !== undefined && stat.isFile()) {
          candidates.push({ path, name: entry.name, mtimeMs: stat.mtimeMs })
          break
        }
      }
    }
  }

  return newestCandidate(candidates)
}

/** 一起手就失败（比如 prompt 空）时用的占位 activation。 */
function failedActivation(message) {
  return {
    kind: 'external',
    result: Promise.resolve({ stopReason: 'error', diagnostic: message, output: [] }),
    dispose: async () => {},
  }
}
