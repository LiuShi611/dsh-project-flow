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
 *     "checks": [{ "req": 1, "check": "node check-config.mjs", "checkExit": 0 }]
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
import { tautologyVerdict } from '../checks/tautology.mjs'
import { createPipeline } from '../runner/pipeline.mjs'
import { createCodexCtx, findCodexBinary } from '../host/codex.mjs'
import { Watchdog } from '../watchdog.mjs'
import { exitCodeOf, report } from './receipt.mjs'
import { conclusionOf, renderHtml, renderMarkdown } from './report.mjs'
import { projectNameProblem, stateDir, stripBom } from '../shared/util.mjs'
import { normalizeLocale } from '../shared/i18n/index.mjs'

const SANDBOX_MODES = ['read-only', 'workspace-write', 'danger-full-access']

/** `--mode` 的三档。跟 config/schema.mjs 里那个枚举保持一致。 */
const DELIVERY_MODES = ['safe', 'quick', 'lite']

/** `--lang` 认的两种。`normalizeLocale` 对认不出的值会退回 zh-CN——那是兜底，
 *  不是「接受任意值」。命令行上得当场拒，不然 `--lang en` 写成 `--lang eng`
 *  会静默出中文报告，用户以为英文版就是这个样子。 */
const LANGS = ['zh-CN', 'en']

/** `--format` 认的几种。 */
const REPORT_FORMATS = new Set(['md', 'markdown', 'html', 'json'])

/**
 * `flow init` 生成的占位判据里那个标记。
 *
 * 判据是「占位没换」还是「写错了」，处置不同：前者是还没准备好，要给一句
 * 能照着做的话；后者是真错，要说清错在哪。靠命令里的标记区分——占位那条
 * 命令是我们自己写的，标记就放在 `throw new Error('ReplaceMe')` 里。
 */
const PLACEHOLDER_MARK = /ReplaceMe/u

/**
 * 判据有问题时的劝告，抽出来是因为它涨了两次、每次都在挤 `cmdRun` 的 200 行。
 *
 * 建议的写法必须是「默认配置下真能跑」的。0.16.3 把 `checkStrictEval` 默认打开
 * 之后，这里原来举的 `node -e "…"` 和 `curl … | grep -q …` 全被白名单拒了：
 * 照着提示填完，判据记 `denied`，结论成了「判不了」。提示本身给的是跑不通的
 * 命令，比不给提示更坏。所以默认档只举判据脚本与测试命令，`node -e` 那类挪到
 * 「要显式放宽」里说清楚。
 *
 * 两件事分开写而不是合成一段：占位没换是「还没准备好」，恒真是「以为在验、
 * 其实没验」。前者只要一句能照做的话，后者要说清它为什么什么都没证明。
 *
 * @param {Array<{ req: number, cmd: string }>} placeholders
 * @param {Array<{ req: number, cmd: string, why: string }>} tautologies
 */
function reportBadChecks(placeholders, tautologies) {
  if (placeholders.length > 0) {
    process.stderr.write(
      '\n有判据还是 flow init 生成的占位，没有换成真的：\n' +
        placeholders.map(item => `  第 ${item.req} 条：${item.cmd}`).join('\n') +
        '\n\n占位那条命令一定失败，它的作用就是提醒你这里要填东西。换成能看到结果的那条：\n' +
        '  · 跑测试：          npm test\n' +
        '  · 写个判据脚本：    node check.mjs（脚本里自己读文件、比结果、不对就 exit 1）\n' +
        '  · 跑一段测试：      node --test tests/xxx.test.mjs\n' +
        '判断标准只有一条：**代码没改对的时候，这条命令会红**。\n' +
        '想直接用 node -e "…" 这种单行写法，得显式放宽：加 --no-strict-eval\n' +
        '（默认开着 checkStrictEval，会把 node -e / python -c 这类入口一并拒掉）。\n',
    )
    process.exit(2)
  }

  if (tautologies.length === 0) return
  process.stderr.write(
    '\n这些判据恒真——不管代码写成什么样它们都退出 0，给了 PASS 也说明不了任何事：\n' +
      tautologies.map(item => `  第 ${item.req} 条：${item.cmd}\n      └ ${item.why}`).join('\n') +
      '\n\n判据要有一个「能失败」的世界。换成能看见结果的那种：\n' +
      '  · 写成判据脚本：      node check.mjs（里面读产物、比期望值、不对就 exit 1）\n' +
      '  · 跑测试：            npm test / node --test\n' +
      '  · 恒真的 echo / true / cat 一律换成上面两种\n\n' +
      '确实写不出命令的活（纯文档、纯汇报），加 --allow-unverified 明说这次按模型判断算过。\n',
  )
  process.exit(2)
}

/**
 * 命令行参数校验。**所有枚举和数字参数都在这里直接报错，不静默回退。**
 *
 * 为什么专门写一段（P0 第 2 条）：`--sandbox` 的帮助里列了三个允许值，但从来
 * 没有校验过——`--sandbox banana` 会原样递给 codex，报错发生在子会话里，长得
 * 像「codex 挂了」。`--max-rework -1` 会变成返工上限 -1，返工循环一次都不进，
 * 报告上却写着「已返工 0/2」。这两类错误都有一个共同点：**命令被接受了，
 * 后果在很远的地方才现形**。
 *
 * 校验只管「值本身合不合法」，不管「这个选项在这一步有没有意义」——后者各
 * 子命令自己管。
 *
 * @param {Record<string, unknown>} args parseArgs 的产物
 * @returns {string[]} 人话错误，空数组表示没问题
 */
function validateArgs(args) {
  const problems = []

  if (args.sandbox !== undefined) {
    const value = String(args.sandbox)
    if (SANDBOX_MODES.includes(value) !== true) {
      problems.push(`--sandbox 只认 ${SANDBOX_MODES.join(' / ')}，收到的是「${value}」`)
    }
  }

  if (args.mode !== undefined) {
    const value = String(args.mode)
    if (DELIVERY_MODES.includes(value) !== true) {
      problems.push(`--mode 只认 ${DELIVERY_MODES.join(' / ')}，收到的是「${value}」`)
    }
  }

  if (args.lang !== undefined) {
    const value = String(args.lang)
    if (LANGS.includes(value) !== true) {
      problems.push(`--lang 只认 ${LANGS.join(' / ')}，收到的是「${value}」`)
    }
  }

  if (args.format !== undefined) {
    const value = String(args.format).toLowerCase()
    if (REPORT_FORMATS.has(value) !== true) {
      problems.push(`--format 只认 ${[...REPORT_FORMATS].join(' / ')}，收到的是「${value}」`)
    }
  }

  // 数字参数：必须是一个非负整数。
  //
  // `--max-rework -1` 之前会被接受（`Number('-1')` 是 -1），返工上限变成负的，
  // 循环一次都不进。`--max-rework abc` 会变成 NaN，NaN 在比较里全是 false，
  // 表现和「不限次」撞在一起——最坏的一种静默。
  //
  // 这里只列一个，但写成表是为了下面接着加参数时不用改循环：
  // 一条一条 if 下去，加第二个的时候一定会有人复制粘贴漏掉某个判断。
  //
  // 用对象数组而不是元组：元组在 `checkJs` 下会被推断成 `unknown[]`，
  // `rule.min` 就报 TS2339。对象字面量的字段类型是推得出来的。
  const numeric = [{ flag: '--max-rework', raw: args['max-rework'], min: 0 }]
  for (const item of numeric) {
    const { flag, raw } = item
    if (raw === undefined) continue
    const text = String(raw).trim()
    if (/^-?\d+$/u.test(text) !== true) {
      problems.push(`${flag} 要一个整数，收到的是「${raw}」`)
      continue
    }
    const value = Number(text)
    if (value < item.min) {
      problems.push(`${flag} 不能小于 ${item.min}，收到的是 ${value}`)
    }
  }

  return problems
}

/** 数改动文件时不算进去的目录：产物和临时状态不是「改了项目」。 */
const NOT_PROJECT_CHANGES = ['.project-flow/', '.flow-home/', 'node_modules/']

const TEMPLATE = `${JSON.stringify(
  {
    intent: '给这个项目加一个健康检查接口',
    requirements: ['访问 /health 返回 JSON，里面 status 是 ok', '现有测试全部还能跑过'],
    checks: [
      // 第 1 条是**占位**，必须自己替换。
      //
      // 0.16.1 之前这里写的是 `node -e "process.exit(0)"`——一条恒真检查。
      // 照着模板填完直接跑，第 1 条要求拿到的「过」是命令自带的，跟接口有
      // 没有做出来毫无关系。假通过比没判据更糟：没判据至少报告写着「未验证」。
      //
      // 现在是**一条必然失败的命令**：占位没换就跑，它会红，并且 `flow run`
      // 会在起子会话之前直接拦住，告诉你该换成什么。写成恒假而不是删掉，是因为
      // 删掉会退化成「这条没判据」——从「假通过」变成「未验证」是好转，但仍没
      // 告诉用户这里该填东西。
      { req: 1, check: 'node -e "throw new Error(\'ReplaceMe\')"', checkExit: 0 },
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
report 的退出码跟报告结论走：结论是「测试未通过」返回 1，其余返回 0。
`
  process.stdout.write(text)
  process.exit(code)
}

/**
 * 已知参数表。不在表里的 `--xxx` 一律报用法错误（exit 2）。
 *
 * 以前未知 flag 被静默接受：`report --nosuchflag x` 正常渲染还 exit 0——
 * 用户以为某个开关生效了，其实什么都没发生。带不带值表现还不一样。
 */
const BOOLEAN_FLAGS = new Set([
  'dry-run',
  'help',
  'force',
  'allow-unverified',
  'strict-verification',
  'no-strict-verification',
  'strict-eval',
  'no-strict-eval',
])
const VALUE_FLAGS = new Set([
  'spec',
  'cwd',
  'project',
  'model',
  'sandbox',
  'mode',
  'lang',
  'max-rework',
  'format',
  'out',
])

function parseArgs(argv) {
  const out = { _: [] }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (!token.startsWith('--')) {
      out._.push(token)
      continue
    }
    const key = token.slice(2)
    if (BOOLEAN_FLAGS.has(key)) {
      out[key] = true
      continue
    }
    if (!VALUE_FLAGS.has(key)) {
      throw new UsageError(`不认识的选项：--${key}`)
    }
    const value = argv[i + 1]
    if (value === undefined || value.startsWith('--')) {
      throw new UsageError(`--${key} 后面缺一个值`)
    }
    out[key] = value
    i += 1
  }
  return out
}

/** 用法错误（exit 2），跟运行时失败的 exit 1 分开。 */
class UsageError extends Error {
  constructor(message) {
    super(message)
    this.name = 'UsageError'
  }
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
  if (spec.requirements !== undefined && !Array.isArray(spec.requirements)) {
    throw new Error(
      `任务书里 requirements 要是数组（一条要求一个字符串），收到的是 ${typeof spec.requirements}：` +
        `${JSON.stringify(spec.requirements)}`,
    )
  }
  const requirements = Array.isArray(spec.requirements)
    ? spec.requirements.filter(line => typeof line === 'string' && line.trim() !== '')
    : []
  if (requirements.length === 0) {
    throw new Error('任务书里 requirements 是空的：一条要求都没有，验收无从谈起')
  }
  if (spec.checks !== undefined && !Array.isArray(spec.checks)) {
    throw new Error(
      `任务书里 checks 要是数组（[{ "req": 1, "check": "…" }]），收到的是 ${typeof spec.checks}。` +
        '写成对象会被静默丢掉，所以这里直接报错。',
    )
  }
  return {
    intent: spec.intent.trim(),
    requirements,
    checks: spec.checks ?? [],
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
  if (/任务书|task\.json|requirements|intent|checks/u.test(text)) {
    return {
      kind: '任务书有问题',
      next: '照上面的提示改 task.json，再跑一次 flow run --dry-run 确认。',
    }
  }
  return {
    kind: '没归类',
    next: '把上面这条报错原文贴到 issues 里，标一下系统；加 FLOW_DEBUG=1 再跑一次能拿到堆栈。',
  }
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
  const projectProblem = projectNameProblem(project)
  if (projectProblem !== '') {
    process.stderr.write(`项目名有问题：${projectProblem}\n用 --project <名字> 换一个只含单层名字的项目简称。\n`)
    process.exit(2)
  }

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
    checkStrictEval:
      args['no-strict-eval'] === true ? false : args['strict-eval'] === true ? true : spec.checkStrictEval !== false,
    strictVerification:
      args['no-strict-verification'] === true
        ? false
        : args['strict-verification'] === true
          ? true
          : spec.strictVerification !== false,
    watchdogEnabled: true,
    // 轻量模式下窗口放得比默认更松一点：codex 的流本来就密，
    // 会触发的多半是真卡住，不是渲染慢。
    snapshotEnabled: true,
    // `--lang` 必须在这里落下去（P0 第 2 条）。
    //
    // 以前只有 `cmdReport` 读了它，`run` 一个字没读——于是 `flow run --lang en`
    // 被接受、跑完给你一份中文报告，而帮助里明明写着「只影响报告与账单的措辞」。
    // 命令被接受了却什么都没发生，比报错难查得多：用户会以为「英文版长这样」。
    //
    // 只覆盖显式给过的时候。没给就留 undefined，让 settingsOf() 按配置文件
    // 或默认值来——传一个 'zh-CN' 进去会把配置文件里的 en 压成一路上都是中文。
    ...(args.lang !== undefined ? { locale: normalizeLocale(String(args.lang)) } : {}),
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

  // ── 恒真判据：起子会话之前就拦 ───────────────────────────
  //
  // 一条判据如果「无论被验的东西写成什么样都退出 0」，它带来的 PASS 是命令
  // 自带的。这种假通过比没判据更糟——没判据至少报告里写着「未验证」，假通过
  // 会被当成验过了，而用户没有任何办法从报告上把它辨认出来。
  //
  // 两处要拦，理由不同：
  //   · **占位没换**（模板里那条 `throw new Error('ReplaceMe')`）：用户照着
  //     `flow init` 的模板改了一半就跑了。这是「还没准备好」，不是「写错了」，
  //     所以要给出能照着做的一句话。
  //   · **恒真命令**（`true` / `node -e "process.exit(0)"` / `echo`）：写的时候
  //     以为自己在验，实际没验。这是真错。
  //
  // 只在 confident 时拦。判定器拿不准（`node check.mjs` 这种我们看不到内容的
  // 判据脚本）时一律放行——把「看不出来」当成「恒真」去拦，会把正常判据挡在
  // 门外，那个代价更高。
  const tautologies = []
  const placeholders = []
  for (const entry of covered) {
    if (PLACEHOLDER_MARK.test(entry.cmd) === true) {
      placeholders.push(entry)
      continue
    }
    const verdict = tautologyVerdict(entry.cmd)
    if (verdict.tautology === true && verdict.confident === true) {
      tautologies.push({ ...entry, why: verdict.why })
    }
  }

  reportBadChecks(placeholders, tautologies)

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
  const strict =
    args['no-strict-verification'] === true
      ? false
      : args['strict-verification'] === true
        ? true
        : settings.strictVerification !== false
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
  const projectProblem = projectNameProblem(picked.project)
  if (projectProblem !== '') {
    process.stderr.write(`项目名有问题：${projectProblem}\n用 --project <名字> 换一个只含单层名字的项目简称。\n`)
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
  } else {
    process.stdout.write(text)
  }
  // 报告本身的结论也映射到退出码：test_failed → 1，其余（verified / unverified）→ 0。
  // 以前 report 永远 exit 0，CI 里拿它当门禁会永远绿。
  const conclusionKey = conclusionOf(evidence, { locale: meta.locale }).key
  process.exit(conclusionKey === 'test_failed' ? 1 : 0)
}

async function main() {
  let args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`${error.message}\n\n-h 看用法\n`)
      process.exit(2)
    }
    throw error
  }
  if (args.help === true) usage(0)
  // 参数校验放在最前面：任何子命令都先过这道。
  //
  // 放这儿而不是各子命令里，是因为「静默回退」的伤害跟哪个子命令无关——
  // `--lang eng` 在 run 上是不出英文报告，在 report 上还是不出英文报告，
  // 用户两次都以为「这个功能不好使」。
  const problems = validateArgs(args)
  if (problems.length > 0) {
    process.stderr.write(`参数有问题：\n${problems.map(line => `  - ${line}`).join('\n')}\n\n-h 看用法\n`)
    process.exit(2)
  }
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
