#!/usr/bin/env node
/**
 * flow —— 在 DSH 之外跑同一套四阶流水。
 *
 * 用法
 * ────
 *   flow doctor [--cwd <目录>]
 *   flow init   [--out task.json] [--force]
 *   flow run    [--spec task.json] [--cwd <目录>] [--project <名字>]
 *               [--model <模型>] [--sandbox read-only|workspace-write|danger-full-access]
 *               [--mode safe|quick|lite] [--max-rework 2] [--dry-run] *
 * task.json 长这样（`flow init` 会写一份）：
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
 *
 * 它跑的是 Codex CLI，不是 ChatGPT 网页端
 * ────────────────────────────────────
 * 这里调的是本机装的 `codex` 可执行文件（`codex exec --json`）。ChatGPT 网页
 * 对话框、ChatGPT 的插件/连接器、MCP 客户端都走不到这条路上：那边没有本地
 * 文件系统权限，也跑不了你的判据命令。不要把它理解成「插件接进了 ChatGPT」。
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import { configure, settingsOf } from '../config/settings.mjs'
import { buildCheckEntries } from '../checks/requirement.mjs'
import { createPipeline } from '../runner/pipeline.mjs'
import { createCodexCtx, findCodexBinary } from '../host/codex.mjs'
import { Watchdog } from '../watchdog.mjs'
import { exitCodeOf, report } from './receipt.mjs'
import { renderHtml, renderMarkdown } from './report.mjs'
import { stateDir, stripBom } from '../shared/util.mjs'
import { normalizeLocale } from '../shared/i18n/index.mjs'

const SANDBOX_MODES = ['read-only', 'workspace-write', 'danger-full-access']

/** 数改动文件时不算进去的目录：产物和临时状态不是「改了项目」。 */
const NOT_PROJECT_CHANGES = ['.project-flow/', '.flow-home/', 'node_modules/']

const TEMPLATE = `${JSON.stringify(
  {
    intent: '给这个项目加一个健康检查接口',
    requirements: ['访问 /health 返回 JSON，里面 status 是 ok', '现有测试全部还能跑过'],
    checks: [
      { req: 1, check: 'node -e "process.exit(0)"', checkExit: 0 },
      { req: 2, check: 'npm test', checkExit: 0 },
    ],
    constraints: '只改实现和测试，CI 配置和依赖锁文件不要动',
    forbidden: ['.env', 'secrets/'],
  },
  null,
  2,
)}\n`

function usage(code = 0) {
  const text = `flow —— 在 DSH 之外跑同一套四阶流水（宿主是 Codex CLI）

  flow doctor                     检查环境：node / codex / 依赖 / 目录 / 配置
  flow init                       写一份能直接跑的任务书模板
  flow run [选项]                  跑一次
  flow report [选项]               把证据包渲染成 md / html / json

run 的选项
  --spec <文件>      任务书 JSON。不给就在工作目录里找 task.json
  --cwd <目录>       工作目录，默认当前目录
  --project <名字>   项目名，默认取工作目录名
  --model <模型>     传给 codex 的模型，留空用 codex 自己的配置
  --sandbox <模式>   ${SANDBOX_MODES.join(' / ')}
                     默认 workspace-write（能写工作区，碰不到外面）
  --mode <模式>      safe（默认，四阶）/ quick（跳过规划和质检子会话）/
                     lite（更轻：没写判据也能跑，结论只标未验证）
  --lang <语言>      zh-CN（默认）或 en，只影响报告与账单的措辞；
                     机读字段（证据包键名、枚举值）不翻译
  --max-rework <n>   最多返工几次，默认 2
  --allow-unverified 一条 check 都没有时，允许按质检的判断算过
                     默认不许：没有可执行判据就不判 PASS，停机等补判据
  --strict-verification
                     只认「外部测试真跑过且过」。没有外部测试也算失败（退出码 1）。
                     默认不严格：那种情况退出码 0，但报告上写明「外部测试没验」。
                     CI 里跑、或者要把结论当门禁用时打开这个。
  --dry-run          只检查环境，不起子会话、不花钱
  -h, --help         看这个

退出码：0 = 验收通过（含「过但没跑外部测试」，严格模式下不给 0），
        1 = 没过或出错，2 = 用法错误

report 的选项
  --project <名字>   不给就按工作目录名找，只有一个项目时自动取它
  --format <格式>    md（默认）/ html / json
  --out <文件>       写到文件而不是打到终端
  --cwd <目录>       工作目录，默认当前目录

report 只读证据包（Completion_Evidence.json）和 state.json，不改任何东西。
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
    if (
      key === 'dry-run' ||
      key === 'help' ||
      key === 'force' ||
      key === 'allow-unverified' ||
      key === 'strict-verification'
    ) {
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
    throw new Error('任务书缺 intent：一句话说明这次要做什么，没有它后面全是猜')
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

// ── 数改动文件 ─────────────────────────────────────────────

function gitOutput(cwd, args) {
  const result = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
  })
  if (result.error !== undefined || result.status !== 0) return undefined
  return result.stdout
}

/**
 * 这次改了项目里几个文件。
 *
 * 走 git status 而不是自己记账：记账那份在这个进程里拿不到（它是子会话写的
 * 文件），而 git 是现成的事实源。不是 git 仓库就返回 undefined——报告里写
 * 「数不出来」，不要印一个 0 假装没改动。
 */
function filesChangedOf(cwd) {
  const text = gitOutput(cwd, ['status', '--porcelain'])
  if (text === undefined) return undefined
  const paths = new Set()
  for (const line of text.split(/\r?\n/u)) {
    if (line.trim() === '') continue
    // porcelain v1：两个状态位 + 空格 + 路径；重命名是「旧 -> 新」
    let path = line.slice(3).trim()
    const arrow = path.indexOf(' -> ')
    if (arrow !== -1) path = path.slice(arrow + 4)
    path = path.replace(/^"|"$/gu, '')
    if (NOT_PROJECT_CHANGES.some(prefix => path.startsWith(prefix))) continue
    paths.add(path)
  }
  return paths.size
}

/** 回滚还管不管用：快照仓在、而且里面有东西。 */
function rollbackOf(cwd, project) {
  const gitDir = join(stateDir(cwd, project), 'snap.git')
  if (!existsSync(gitDir)) {
    return { ok: false, detail: '没有快照（这个目录不是 git 仓库，或者快照关了）' }
  }
  const result = spawnSync('git', [`--git-dir=${gitDir}`, 'rev-list', '--count', 'HEAD'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
  })
  if (result.error !== undefined || result.status !== 0) return { ok: true, detail: `快照仓在 ${gitDir}` }
  const count = String(result.stdout).trim()
  return { ok: true, detail: `可用，${count} 张快照` }
}

/**
 * 出错了给人话说一句。
 *
 * 堆栈对写插件的人有用，对用插件的人就是噪音。这里把它翻成「哪一类、下一步
 * 干嘛」，堆栈仍然打，但放在最后。
 */
function classifyError(error) {
  const text = `${error?.code ?? ''} ${error?.message ?? error}`
  if (/ENOENT|not recognized|not found|找不到/iu.test(text)) {
    return { kind: '缺东西', next: '跑 flow doctor，它会把 node / codex / 依赖逐项报出来。' }
  }
  if (/EACCES|EPERM|access is denied|permission|权限|拒绝访问/iu.test(text)) {
    return { kind: '权限不足', next: '换个能写的目录，或者把 --sandbox 调成 danger-full-access。' }
  }
  if (/ERR_MODULE_NOT_FOUND/iu.test(text)) {
    return { kind: '依赖没装', next: '包里缺文件：重新下载一份 release 包，或 npm i dsh-project-flow 覆盖安装。' }
  }
  if (/不是合法 JSON|Unexpected token/iu.test(text)) {
    return { kind: '任务书读不了', next: 'flow init --force 重新生成一份，别用会加 BOM 的编辑器另存。' }
  }
  if (/exit code|退出码/iu.test(text)) {
    return { kind: '命令跑挂了', next: '看那条命令自己的输出，先把命令单独跑通再说。' }
  }
  return { kind: '没归类', next: '把下面这段堆栈贴到 issues 里，标一下系统。' }
}

// ── doctor ────────────────────────────────────────────────

const MARK = { ok: '✓', bad: '✗', warn: '!' }

function row(mark, label, detail) {
  return `  ${MARK[mark]} ${label}：${detail}`
}

function codexVersionOf(bin) {
  const result = spawnSync(bin, ['--version'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
    // .cmd 包装脚本不带 shell 起不来；.exe 加了反而会把参数再解释一遍。
    shell: process.platform === 'win32' && /\.(cmd|bat)$/iu.test(bin),
  })
  if (result.error !== undefined) return { ok: false, detail: String(result.error.message ?? result.error) }
  if (result.status !== 0) return { ok: false, detail: `跑 --version 退出码 ${result.status}` }
  const first = String(result.stdout ?? '')
    .trim()
    .split(/\r?\n/u)[0]
  return { ok: true, detail: first === '' ? '能跑，但没报版本号' : first }
}

async function dependencyOk() {
  // 查的是「引擎自己能不能起来」，不是「DSH 的 schema 库在不在」。
  //
  // 以前这里 import('@deepseek-ai/schemastery')：引擎只要被 constants.mjs
  // 带着走，就非得装那个包才能跑，哪怕 codex 这条路一个字段都用不到它。
  // schema 拆到 config/schema.mjs 之后，import 一次 pipeline 就等于把整条
  // 依赖链验过了——这才是真的「能不能跑」。
  try {
    await import('../runner/pipeline.mjs')
    return { ok: true, detail: '引擎能加载（不需要 DSH 的 schema 库）' }
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') {
      return { ok: false, detail: `缺文件：${String(error?.message ?? error).slice(0, 200)}` }
    }
    return { ok: false, detail: String(error?.message ?? error) }
  }
}

function writableOk(dir) {
  const probe = join(dir, `.flow-doctor-${process.pid}.tmp`)
  try {
    writeFileSync(probe, 'ok')
    rmSync(probe, { force: true })
    return { ok: true, detail: dir }
  } catch (error) {
    return { ok: false, detail: `${dir}（${error?.code ?? error?.message ?? error}）` }
  }
}

function dshConfigOk() {
  const home =
    typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME !== ''
      ? process.env.DSH_HOME
      : join(homedir(), '.dsh')
  const path = join(home, 'project-flow.json')
  if (!existsSync(path)) return { ok: true, skipped: true, detail: `没有 ${path}，全用包里的默认值` }
  try {
    const parsed = JSON.parse(stripBom(readFileSync(path, 'utf8')))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, detail: `${path} 不是一个 JSON 对象` }
    }
    return { ok: true, detail: `${path}（${Object.keys(parsed).length} 个键，能解析）` }
  } catch (error) {
    return { ok: false, detail: `${path} 解析不了：${error?.message ?? error}` }
  }
}

async function cmdDoctor(args) {
  const cwd = resolve(typeof args.cwd === 'string' ? args.cwd : process.cwd())
  const blockers = []
  const lines = ['flow doctor —— 能不能跑，逐项看', '']

  // ① Node
  const major = Number(String(process.versions.node).split('.')[0])
  if (major >= 20) {
    lines.push(row('ok', 'Node', `${process.versions.node}`))
  } else {
    lines.push(row('bad', 'Node', `${process.versions.node} —— 需要 20 或更新`))
    blockers.push('Node 太旧：升级到 20 以上再来。')
  }

  // ② codex
  const bin = findCodexBinary()
  if (bin === '') {
    lines.push(row('bad', 'codex', '没找到（查过 CODEX_CLI_PATH、PATH、AppData\\Local\\OpenAI\\Codex\\bin）'))
    blockers.push('装 Codex CLI，或者用环境变量 CODEX_CLI_PATH 指到 codex 可执行文件。')
  } else {
    const version = codexVersionOf(bin)
    lines.push(row(version.ok ? 'ok' : 'bad', 'codex', `${bin}｜${version.detail}`))
    if (!version.ok) blockers.push('codex 找到了但跑不动：重装一次 Codex CLI。')
  }

  // ③ 依赖
  const dep = await dependencyOk()
  lines.push(row(dep.ok ? 'ok' : 'bad', '依赖', dep.detail))
  if (!dep.ok) blockers.push('在包目录里跑 npm i。')

  // ④ 工作目录
  if (!existsSync(cwd)) {
    lines.push(row('bad', '工作目录', `${cwd} 不存在`))
    blockers.push('--cwd 指错了，或者先建这个目录。')
  } else {
    const writable = writableOk(cwd)
    lines.push(row(writable.ok ? 'ok' : 'bad', '工作目录可写', writable.detail))
    if (!writable.ok) blockers.push('换一个能写的目录，或者把 sandbox 调到 danger-full-access（仍然要目录本身可写）。')
  }

  // ⑤ 沙箱
  lines.push(row('ok', 'sandbox 可选值', SANDBOX_MODES.join(' / ')))
  lines.push(
    row('warn', 'sandbox 现状', '能不能写只有真跑一次才知道；默认 workspace-write，写不进去就换 danger-full-access'),
  )

  // ⑥ DSH 配置
  const config = dshConfigOk()
  lines.push(row(config.ok ? (config.skipped ? 'warn' : 'ok') : 'bad', 'DSH 配置', config.detail))
  if (!config.ok) blockers.push('把 ~/.dsh/project-flow.json 修好或者直接删掉（删掉就全用默认值）。')

  // ⑦ git
  if (gitOutput(cwd, ['rev-parse', '--is-inside-work-tree']) === undefined) {
    lines.push(row('warn', 'git', '这个目录不是 git 仓库：流水照跑，但没有快照、也不能回滚'))
  } else {
    lines.push(row('ok', 'git', '是 git 仓库，快照和回滚都可用'))
  }

  lines.push('')
  if (blockers.length === 0) {
    lines.push('结论：能跑。下一步 —— flow init 写任务书，然后 flow run --dry-run 确认一遍再真跑。')
  } else {
    lines.push(`结论：还有 ${blockers.length} 件要处理：`)
    for (const item of blockers) lines.push(`  - ${item}`)
    // 有 blocker 时更要给下一步。以前这里只列问题就走人，读完还是不知道
    // 该先干哪件事——CI 上（没有 codex）跑出来就是这个样子。
    lines.push('')
    lines.push(
      '下一步 —— 按上面几条逐个解决，再跑一次 flow doctor 确认；' +
        '只缺 codex 的话，装完 Codex CLI 或者用 CODEX_CLI_PATH 指过去就行，' +
        'DSH 插件本身不依赖它。',
    )
  }
  process.stdout.write(`${lines.join('\n')}\n`)
  process.exit(blockers.length === 0 ? 0 : 1)
}

function cmdInit(args) {
  const cwd = resolve(typeof args.cwd === 'string' ? args.cwd : process.cwd())
  const out = resolve(cwd, typeof args.out === 'string' ? args.out : 'task.json')
  if (existsSync(out) && args.force !== true) {
    process.stderr.write(`${out} 已经在了。要覆盖就加 --force，不然就换个 --out。\n`)
    process.exit(2)
  }
  try {
    writeFileSync(out, TEMPLATE, 'utf8')
  } catch (error) {
    const { kind, next } = classifyError(error)
    process.stderr.write(`写不了 ${out}（${kind}）：${error?.message ?? error}\n下一步：${next}\n`)
    process.exit(2)
  }
  process.stdout.write(
    `${out} 写好了。\n\n` +
      '接下来：\n' +
      '  1. 把 intent 改成要做的事，requirements 一条一行写成人能判对错的样子\n' +
      '  2. checks 里第几条对应第几条要求，命令退出码 0 就算过\n' +
      '  3. flow run --dry-run 看环境，再 flow run\n',
  )
  process.exit(0)
}

// ── run ───────────────────────────────────────────────────

async function cmdRun(args) {
  const cwd = resolve(typeof args.cwd === 'string' ? args.cwd : process.cwd())
  if (!existsSync(cwd)) {
    process.stderr.write(`工作目录不存在：${cwd}\n`)
    process.exit(2)
  }

  // 不给 --spec 就在工作目录里找 task.json：`flow init` 写完直接 `flow run`
  // 是新手最自然的顺序，不该因为他没记住那个参数就报错。
  const specPath = typeof args.spec === 'string' ? resolve(cwd, args.spec) : join(cwd, 'task.json')
  if (!existsSync(specPath)) {
    process.stderr.write(`找不到任务书：${specPath}\n` + '先跑 flow init 生成一份，或者用 --spec 指到你的文件。\n')
    process.exit(2)
  }

  const project = typeof args.project === 'string' && args.project !== '' ? args.project : basename(cwd)

  const spec = readSpec(specPath)

  // 顺序是有讲究的：先查任务书本身，再查环境。
  //
  // 一开始 codex 检查写在最前面，结果 CI 里（没有 codex）跑出来的报错全是
  // 「找不到 codex」——任务书写错的真实原因被盖住了。谁的问题先说谁：
  // 任务书缺判据跟装没装 codex 无关，装 codex 也不是靠改任务书能解决的。

  // 配置先读：预检要用它（allowUnverified 可能写在配置文件里，不只在命令行），
  // dry-run 也要把它算进去。读的时候别去碰 DSH 家的那一份——CLI 有自己的工作区，
  // 用户为 DSH 配的 flowRoot、模型路由在这里全无意义。
  process.env.DSH_HOME = join(cwd, '.flow-home')
  configure({
    deliveryMode: args.mode ?? spec.mode ?? 'safe',
    maxRework: args['max-rework'] !== undefined ? Number(args['max-rework']) : 2,
    watchdogEnabled: true,
    // 轻量模式下窗口放得比默认更松一点：codex 的流本来就密，
    // 会触发的多半是真卡住，不是渲染慢。
    snapshotEnabled: true,
  })
  const settings = settingsOf()
  // 命令行开关压过配置文件。settingsOf() 会把文件里的值盖在 base 上，
  // 于是 `--allow-unverified` 在「文件里写了 false」时就悄悄失效了——
  // 一个只对这一次生效的开关，被一份持久配置压掉，说不通。
  if (args['allow-unverified'] === true) settings.allowUnverified = true

  /**
   * 判据够不够，起子会话之前就要知道。
   *
   * 这个检查以前只住在第 4 阶：三条要求只写了两条判据，得等规划、实施、质检
   * 三次子会话全烧完，才被告知「第 3 条没判据，判不了 PASS」。能提前发现的事
   * 拖到最后，代价是整轮的钱。
   */
  const entries = buildCheckEntries(spec.requirements, spec.checks)
  const covered = entries.filter(entry => entry.cmd !== '')
  const uncovered = entries
    .filter(entry => entry.cmd === '')
    .map(entry => ({
      req: entry.req,
      text: String(spec.requirements[entry.req - 1] ?? '').split(/\r?\n/u)[0],
    }))

  // 拦不拦，跟 DSH 那条路保持一致：一条 check 都没有的活放行，
  // 一部分有、一部分没有才拦。理由写在 pipeline 里同一处决策旁边——
  // 「帮我修一下登录问题」这种活用户写不出 check，在第一步拦住等于只服务熟手；
  // 但已经在写判据的人漏了一条，那就是真漏。
  const noneAtAll = covered.length === 0

  if (uncovered.length > 0 && settings.allowUnverified !== true && !noneAtAll) {
    process.stderr.write(
      `\n有 ${uncovered.length} 条要求没写 check，而另外 ${covered.length} 条写了——差的那几条是真漏：\n` +
        uncovered.map(item => `  第 ${item.req} 条：${item.text === '' ? '（空）' : item.text}`).join('\n') +
        '\n\n补齐了再跑，或者按下面的第二条路明说这次不验：\n' +
        '  1. 给这几条补上 check（task.json 的 checks 里加 { "req": 3, "check": "…" }，' +
        '也可以直接写在 requirements 那一行后面：`要求文本 || check: 命令`）\n' +
        '  2. 确实写不出命令的活（纯文档、纯汇报），加 --allow-unverified 明说这次按模型判断算过\n',
    )
    process.exit(2)
  }

  // 任务书查完了，再看环境。
  const bin = findCodexBinary()
  if (bin === '') {
    process.stderr.write(
      '找不到 codex 可执行文件。\n' +
        '查过这三个位置：环境变量 CODEX_CLI_PATH、PATH 上的 codex、' +
        '%LOCALAPPDATA%\\OpenAI\\Codex\\bin\\<build>\\codex.exe\n' +
        '装了 Codex 桌面版的话，CLI 二进制一般就在上面那个目录里；' +
        '用 npm 装的话先看 npm bin 在不在 PATH 上。\n' +
        '跑 flow doctor 可以逐项看到底卡在哪。\n',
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
  process.stdout.write(`要求 ${spec.requirements.length} 条，有判据 ${covered.length} 条\n`)
  if (uncovered.length > 0) {
    process.stdout.write(
      noneAtAll
        ? `\n注意：这次一条 check 都没写。放行，但结论只会是「未验证」——` +
            `质检说过了也标 passed_unverified，证据包里 requirement_met 仍是 false。\n` +
            `想让它可验证，下次给要求加一条 check（写「跑什么能看到结果」就行）。\n`
        : `\n注意：${uncovered.length} 条要求没写 check，按 --allow-unverified 放行，结论会是「没验外部判据」。\n`,
    )
  }

  if (args['dry-run'] === true) {
    const dep = await dependencyOk()
    if (!dep.ok) {
      process.stderr.write(`\n依赖没装好：${dep.detail}\n`)
      process.exit(2)
    }
    process.stdout.write('\n环境没问题（--dry-run：没起子会话，没花钱）\n')
    return
  }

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
      const images = info.images === undefined || info.images === 0 ? '' : `，图片 ${info.images} 张`
      process.stdout.write(`  起子会话：${info.label}（prompt ${info.promptChars} 字${images}）\n`)
    },
    onImage: info => {
      if (info.skipped === 0) return
      process.stderr.write(
        `\n有 ${info.skipped} 张图片没能传给 codex（这个内容块里找不到 base64 数据）。\n` +
          'codex 能收图，但得是真实文件；认不出的块只能跳过。' +
          '如果这阶的活依赖看图，先把图存成文件再在 prompt 里给路径。\n\n',
      )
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
      // 显式递进去。pipeline 里也从 settings 兜底了，但 `--max-rework` 是用户
      // 看得见的那个旋钮，就该明着传，别靠两边各自兜底对得上。
      maxRework: args['max-rework'] !== undefined ? Number(args['max-rework']) : 2,
      settings,
      watchdog,
      signal: interrupt.signal,
      mode: 'run',
    })
  } finally {
    watchdog.dispose()
  }

  // 「改动文件」优先用这轮快照之间算出来的数（跟证据包同源）。
  // 只有没跑到第 4 阶、拿不到那份清单时，才退回数工作区——这时候口径不一样，
  // 报告里会标出来，免得人以为两个数是一回事。
  const fromRun = Number.isInteger(result?.filesChanged) ? result.filesChanged : undefined
  const strict = args['strict-verification'] === true || settings.strictVerification === true
  process.stdout.write(
    report(result, {
      files: fromRun === undefined ? filesChangedOf(cwd) : fromRun,
      filesFromRun: fromRun !== undefined,
      strict,
      rollback: rollbackOf(cwd, project),
      locale: settings.locale,
    }),
  )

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
  // 三态验收：只有「测试跑过且挂」算失败（见 receipt.mjs 的 exitCodeOf）。
  // 严格模式把「没验外部测试」也算失败。
  process.exit(exitCodeOf(result, { strict }))
}

// ── report ────────────────────────────────────────────────

const REPORT_FORMATS = new Set(['md', 'markdown', 'html', 'json'])

function readJsonFile(path) {
  try {
    return JSON.parse(stripBom(readFileSync(path, 'utf8')))
  } catch {
    // 文件不在、或者半截 JSON（写的时候被杀）——两种情况都当「没有」
    return undefined
  }
}

/**
 * 猜用户要看哪个项目。
 *
 * 顺序：--project → 工作目录同名 → 只有一个项目就用它。
 * 有多个又没指名时不猜，列出来让他自己挑——猜错了会渲染出别人那份报告，
 * 那种错误比报错难发现得多。
 */
function pickProject(cwd, args) {
  if (typeof args.project === 'string' && args.project !== '') return { project: args.project, dirs: [] }
  const base = join(cwd, '.project-flow')
  if (!existsSync(base)) return { project: '', dirs: [] }
  const dirs = readdirSync(base, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
  const named = basename(cwd)
  if (dirs.includes(named)) return { project: named, dirs }
  if (dirs.length === 1) return { project: dirs[0], dirs }
  return { project: '', dirs }
}

function cmdReport(args) {
  const cwd = resolve(typeof args.cwd === 'string' ? args.cwd : process.cwd())
  const formatRaw = typeof args.format === 'string' ? args.format.toLowerCase() : 'md'
  if (!REPORT_FORMATS.has(formatRaw)) {
    process.stderr.write(`不认识的格式：${formatRaw}。可用的：md / html / json\n`)
    process.exit(2)
  }

  const picked = pickProject(cwd, args)
  if (picked.project === '') {
    const list =
      picked.dirs.length === 0
        ? `（${join(cwd, '.project-flow')} 不存在，或者里面没有项目）`
        : `现有的：${picked.dirs.join('、')}`
    process.stderr.write(`不知道要看哪个项目。用 --project <名字> 指定。\n${list}\n`)
    process.exit(2)
  }

  const dir = stateDir(cwd, picked.project)
  const evidence = readJsonFile(join(dir, 'Completion_Evidence.json'))
  if (evidence === undefined) {
    process.stderr.write(
      `这个项目还没有证据包：${dir}\n` +
        '证据包只在质检通过之后才生成，跑到验收再来看。\n' +
        '（中途停下的情况看 Next_Step.md，那里写着停在哪、为什么停。）\n',
    )
    process.exit(2)
  }
  // 报告的语言跟配置走；`--lang en` 可以临时覆盖一次，不用改配置文件。
  // CLI 这条路上没有 DSH 那份配置，所以 settingsOf() 读的是 cwd 下自己的
  // .flow-home —— `flow run` 那边也是这么设的，两边口径一致。
  const langArg = typeof args.lang === 'string' && args.lang !== '' ? args.lang : undefined
  const meta = {
    state: readJsonFile(join(dir, 'state.json')) ?? {},
    locale: normalizeLocale(langArg ?? settingsOf().locale),
  }

  let text
  if (formatRaw === 'json') text = `${JSON.stringify(evidence, null, 2)}\n`
  else if (formatRaw === 'html') text = renderHtml(evidence, meta)
  else text = renderMarkdown(evidence, meta)

  if (typeof args.out === 'string' && args.out !== '') {
    const target = resolve(cwd, args.out)
    try {
      writeFileSync(target, text, 'utf8')
    } catch (error) {
      const { kind, next } = classifyError(error)
      process.stderr.write(`写不了 ${target}（${kind}）：${error?.message ?? error}\n下一步：${next}\n`)
      process.exit(2)
    }
    process.stdout.write(`${target} 写好了（${formatRaw}，${text.length} 字符）\n`)
    return
  }
  process.stdout.write(text)
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help === true) usage(0)
  const command = args._[0]
  if (command === undefined) usage(2)
  if (command === 'doctor') return cmdDoctor(args)
  if (command === 'init') return cmdInit(args)
  if (command === 'run') return cmdRun(args)
  if (command === 'report') return cmdReport(args)
  process.stderr.write(`不认识的子命令：${command}\n\n可用的：doctor、init、run、report\n`)
  usage(2)
}

main().catch(error => {
  const { kind, next } = classifyError(error)
  process.stderr.write(`\n出错了（${kind}）：${error?.message ?? error}\n下一步：${next}\n`)
  if (process.env.FLOW_DEBUG === '1') process.stderr.write(`\n${error?.stack ?? ''}\n`)
  process.exit(1)
})
