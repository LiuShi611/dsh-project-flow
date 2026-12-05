#!/usr/bin/env node
/**
 * flow —— 在 DSH 之外跑同一套四阶流水。
 *
 * 用法
 * ────
 *   node bin/flow.mjs run --spec task.json [--cwd <目录>] [--project <名字>]
 *                         [--model <模型>] [--sandbox read-only|workspace-write|danger-full-access]
 *                         [--mode safe|quick] [--max-rework 2] [--dry-run]
 *
 * task.json 长这样：
 *
 *   {
 *     "intent": "把日志级别从 info 改成 debug",
 *     "requirements": ["config.json 里的 log.level 是 debug"],
 *     "checks": [{ "req": 1, "check": "node -e \"…\"", "checkExit": 0 }]
 *   }
 *
 * 为什么要有这个东西
 * ──────────────
 * 四阶、快照、台账、判据、证据包这些跟「跑在哪个宿主上」没关系，绑定的是
 * 「怎么起一个子会话」这一件事。把那一件事换成 `codex exec`，其余的全都白拿。
 *
 * 这条入口存在的意义是证明那件事真的成立——而不是为了再维护一套产品。
 */

import { readFileSync, existsSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { delimiter } from 'node:path'
import { configure, settingsOf } from '../config/settings.mjs'
import { createPipeline } from '../runner/pipeline.mjs'
import { createCodexCtx, findCodexBinary } from '../host/codex.mjs'
import { Watchdog } from '../watchdog.mjs'
import { stateDir, stripBom } from '../shared/util.mjs'

function usage(code = 0) {
  const text = `flow —— 在 DSH 之外跑同一套四阶流水

  node bin/flow.mjs run --spec <task.json> [选项]

选项
  --spec <文件>      任务书 JSON（必填）。字段：intent / requirements / checks
                     可选：constraints / forbidden / mode
  --cwd <目录>       工作目录，默认当前目录
  --project <名字>   项目名，默认取工作目录名
  --model <模型>     传给 codex 的模型，留空用 codex 自己的配置
  --sandbox <模式>   read-only / workspace-write / danger-full-access
                     默认 workspace-write（能写工作区，碰不到外面）
  --mode <模式>      safe（默认，四阶）或 quick（跳过规划和质检子会话）
  --max-rework <n>   最多返工几次，默认 2
  --dry-run          只检查环境，不起子会话、不花钱
  -h, --help         看这个

退出码：0 = 验收通过，1 = 没过或出错，2 = 用法错误
`
  process.stdout.write(text)
  process.exit(code)
}

function parseArgs(argv) {
  const out = { _: [] }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (!token.startsWith('--')) {
      out._.push(token)
      continue
    }
    const key = token.slice(2)
    if (key === 'dry-run' || key === 'help') {
      out[key] = true
      continue
    }
    const value = argv[i + 1]
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`--${key} 后面缺一个值`)
    }
    out[key] = value
    i += 1
  }
  return out
}

function readSpec(path) {
  // 带 BOM 的 UTF-8 在这里一定会踩：Windows 记事本、PowerShell 的
  // Set-Content -Encoding UTF8 都会加 BOM，而 JSON.parse 见到它直接报
  // 「Unexpected token」。用户看到的是「我的 JSON 明明是对的」。
  const raw = stripBom(readFileSync(path, 'utf8'))
  let spec
  try {
    spec = JSON.parse(raw)
  } catch (error) {
    throw new Error(`任务书不是合法 JSON：${error.message}`)
  }
  if (typeof spec?.intent !== 'string' || spec.intent.trim() === '') {
    throw new Error('任务书缺 intent')
  }
  const requirements = Array.isArray(spec.requirements)
    ? spec.requirements.filter(line => typeof line === 'string' && line.trim() !== '')
    : []
  if (requirements.length === 0) {
    throw new Error('任务书里 requirements 是空的：一条要求都没有，验收无从谈起')
  }
  return {
    intent: spec.intent.trim(),
    requirements,
    checks: Array.isArray(spec.checks) ? spec.checks : [],
    constraints: typeof spec.constraints === 'string' ? spec.constraints : '',
    forbidden: Array.isArray(spec.forbidden) ? spec.forbidden : [],
    mode: spec.deliveryMode ?? spec.mode,
  }
}

/** 把 pipeline 返回的东西压成给人看的一段。 */
function report(result) {
  const lines = []
  const badge = result.outcome === 'passed' ? 'PASS' : String(result.outcome ?? '?').toUpperCase()
  lines.push('')
  lines.push(`结论：${badge}（停在第 ${result.stage ?? '?'} 阶）`)
  if (typeof result.verdict === 'string' && result.verdict !== '') lines.push(`判词：${result.verdict}`)
  // 这些是质检给出的观察，不是「没闭环的问题」——只有返工那轮才算闭环与否。
  // 一次就过的时候把它们叫成「没闭环」，读起来像这活还有毛病没修。
  if (Array.isArray(result.issues) && result.issues.length > 0) {
    lines.push(result.outcome === 'passed' ? '质检记下的几点：' : '还没解决的几条：')
    for (const issue of result.issues.slice(0, 10)) lines.push(`  - ${issue}`)
  }
  if (typeof result.note === 'string' && result.note.trim() !== '') {
    lines.push('')
    lines.push(result.note.trim())
  }
  return lines.join('\n')
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help === true || args._[0] === 'help') usage(0)
  if (args._[0] !== 'run') {
    process.stderr.write(`不认识的子命令：${args._[0] ?? '（空）'}\n`)
    usage(2)
  }
  if (typeof args.spec !== 'string') {
    process.stderr.write('缺 --spec <task.json>\n')
    usage(2)
  }

  const cwd = resolve(typeof args.cwd === 'string' ? args.cwd : process.cwd())
  if (!existsSync(cwd)) {
    process.stderr.write(`工作目录不存在：${cwd}\n`)
    process.exit(2)
  }
  const project = typeof args.project === 'string' && args.project !== ''
    ? args.project
    : basename(cwd)

  const spec = readSpec(resolve(args.spec))
  const bin = findCodexBinary()
  if (bin === '') {
    process.stderr.write(
      '找不到 codex 可执行文件。\n'
      + '查过这两个位置：环境变量 CODEX_CLI_PATH、%USERPROFILE%\\AppData\\Local\\OpenAI\\Codex\\bin\\<build>\\codex.exe\n'
      + '装了 Codex 桌面版的话，CLI 二进制一般就在上面那个目录里。\n',
    )
    process.exit(2)
  }

  // 判据命令里写 `node -e "…"` 是常态，但很多人的 PATH 里根本没有 node
  // （本机就是这样：node 是 DSH 自带的，装在哪都不在 PATH 上）。
  // 把自己所在目录顶到最前面，让那些 check 跑得起来。
  const nodeDir = dirname(process.execPath)
  const parts = (process.env.PATH ?? '').split(delimiter)
  if (!parts.includes(nodeDir)) {
    process.env.PATH = `${nodeDir}${delimiter}${process.env.PATH ?? ''}`
  }

  process.stdout.write(`宿主：codex（${bin}）\n`)
  process.stdout.write(`工作目录：${cwd}\n项目：${project}\n`)
  process.stdout.write(`模型：${args.model ?? '（用 codex 自己的配置）'}\n`)
  process.stdout.write(`沙箱：${args.sandbox ?? 'workspace-write'}\n`)
  process.stdout.write(`模式：${args.mode ?? spec.mode ?? 'safe'}\n`)
  process.stdout.write(`要求 ${spec.requirements.length} 条，判据 ${spec.checks.length} 条\n`)

  if (args['dry-run'] === true) {
    process.stdout.write('\n环境没问题（--dry-run：没起子会话，没花钱）\n')
    return
  }

  // 读配置时别去碰 DSH 家的那一份：CLI 有自己的工作区，
  // 用户为 DSH 配的 flowRoot、模型路由在这里全无意义。
  process.env.DSH_HOME = join(cwd, '.flow-home')
  configure({
    deliveryMode: args.mode ?? spec.mode ?? 'safe',
    maxRework: args['max-rework'] !== undefined ? Number(args['max-rework']) : 2,
    watchdogEnabled: true,
    // quick 模式下把窗口放得比默认更松一点：codex 的流本来就密，
    // 会触发的多半是真卡住，不是渲染慢。
    snapshotEnabled: true,
  })
  const settings = settingsOf()

  const watchdog = new Watchdog({
    cwd,
    logPath: join(stateDir(cwd, project), 'Execution_Log.md'),
    settings,
    onTrip: fault => {
      process.stderr.write(`\n守护器熔断：${fault.detail}\n`)
    },
  })

  const ctx = createCodexCtx({
    bin,
    cwd,
    model: typeof args.model === 'string' ? args.model : '',
    sandbox: typeof args.sandbox === 'string' ? args.sandbox : 'workspace-write',
    watchdog,
    onRun: info => {
      process.stdout.write(`  起子会话：${info.label}（prompt ${info.promptChars} 字）\n`)
    },
  })

  // Ctrl+C 要能把子进程一起带走，不然 codex 会挂在后台继续烧钱
  const interrupt = new AbortController()
  process.on('SIGINT', () => {
    process.stderr.write('\n收到中断，正在收尾…\n')
    interrupt.abort()
  })

  const pipeline = createPipeline(ctx)
  let result
  try {
    result = await pipeline.runPipeline({
      cwd,
      project,
      intent: spec.intent,
      requirements: spec.requirements,
      checks: spec.checks,
      constraints: spec.constraints,
      forbidden: spec.forbidden,
      settings,
      watchdog,
      signal: interrupt.signal,
      mode: 'run',
    })
  } finally {
    watchdog.dispose()
  }

  process.stdout.write(report(result))

  // 两个花费数分开摆：插件的预算是按字符估的（它拿不到 token 数），
  // codex 自己报的是真账。把估算值单独标出来，别让人以为那就是账单。
  const usage = ctx.usage()
  if (usage.turns > 0) {
    process.stdout.write(
      `\ncodex 实报用量：${usage.turns} 轮，输入 ${usage.input}（缓存命中 ${usage.cached}）/ 输出 ${usage.output} token\n`,
    )
  }
  if (result?.cost?.spentCny !== undefined) {
    process.stdout.write(`插件估算花费：¥${result.cost.spentCny}（按字符估，仅供参考）\n`)
  }
  process.stdout.write(`\n产物：${stateDir(cwd, project)}\n`)
  process.exit(result?.outcome === 'passed' ? 0 : 1)
}

main().catch(error => {
  process.stderr.write(`\n出错了：${error?.stack ?? error}\n`)
  process.exit(1)
})