/**
 * 常量：文件名、门槛数值、白名单、默认值。改一处，全局生效。
 *
 * 注意分层：这一层谁都能用，但**自己不依赖任何上层模块**。以前这里反过来
 * import 了 `../gate.mjs` 拿 SCORE_FLOOR 与 DIMENSIONS，于是 index.js 开头
 * 那句「上层依赖下层、shared/ 谁都不依赖」的声明当场就不成立了。
 * 那两个值现在住在 `shared/intent.mjs`，`gate.mjs`（上层）反过来取它们。
 * `scripts/check-arch.mjs` 会盯着这条规则，别再退回去。
 */
import { DIMENSIONS, SCORE_FLOOR } from './intent.mjs'

export const COPYRIGHT = '© 2026 刘适'

export const LICENSE_NOTICE =
  'PolyForm Small Business 1.0.0；100 人以下且上一财年收入低于 100 万美元的公司与个人可直接商用，超过规模见 docs/COMMERCIAL.md'

export const STAGE_LABEL = {
  1: '需求',
  2: '规划',
  3: '实施',
  4: '质检',
}

const STAGE_NO_BASE = {
  search: 2,
  plan: 2,
  build: 3,
  check: 4,
}

/**
 * 自定义中间阶段该归哪个「静默窗口」。
 *
 * `runStage` 拿 stageKey 去查这张表决定用哪个超时/静默阈值。flow.yaml 里插一个
 * 叫「安全评审」的阶段，那个键查不到，于是 `beginStage(undefined)`——静默窗口
 * 根本切不过来，用的是上一阶的。上一阶是「实施」（阈值最宽），所以一个本该
 * 10 分钟收掉的评审阶段会按实施的标准一直挂着，反过来也一样。
 *
 * 按「离它最近的那个已知阶段」取：中间阶段都夹在实施和质检之间，所以默认给
 * 实施那一档（3）；名字里明显是质检/评审类的给 4，规划类的给 2。
 */
export function stageNoOf(key) {
  const direct = STAGE_NO_BASE[key]
  if (direct !== undefined) return direct
  const text = typeof key === 'string' ? key : ''
  if (text === '') return 3
  if (/质检|评审|检查|verify|review|check/iu.test(text)) return 4
  if (/规划|计划|plan/iu.test(text)) return 2
  return 3
}

/**
 * 阶段名 → 段号。查不到的键不返回 undefined，落到 `stageNoOf` 的推断上。
 *
 * 为什么用 Proxy 而不是让调用方都改用 `stageNoOf`：这张表是公开常量
 * （`shared/constants.mjs` 导出、探针和第三方脚本都在读），把语义从
 * 「查表」改成「调用函数」是一次破坏性改动；而 Proxy 让 `table[key]`
 * 这个写法原地获得 fallback，两边都不用改。
 */
export const STAGE_NO_OF = new Proxy(STAGE_NO_BASE, {
  get(target, key, receiver) {
    const direct = Reflect.get(target, key, receiver)
    if (direct !== undefined) return direct
    // Symbol（比如 Symbol.toStringTag）和内置属性原样返回，不做推断。
    if (typeof key !== 'string') return direct
    return stageNoOf(key)
  },
  has(target, key) {
    if (Reflect.has(target, key)) return true
    return typeof key === 'string' && key !== ''
  },
})

export const ARTIFACT = {
  requirement: 'Requirement.md',
  plan: 'Plan.md',
  log: 'Execution_Log.md',
  qa: 'QA_Report.md',
  nextStep: 'Next_Step.md',
  // 判据指纹：**整份** Requirement.md 的 sha256（含 checks 前置块和正文）。
  //
  // 为什么不再是「只算 checks」（红队 RT-029）：只算 checks 时，把正文里
  // 「1. 改成 hello world」换成「1. 随便改点什么都行」，指纹一个字节都不变，
  // 而第 4 阶质检照着改过的正文逐条核——考题被换了，判卷的人不知道。
  // 一份用来防篡改的指纹，就不能只覆盖文件的一部分。
  requirementHash: 'requirement.sha',
  // checks 单独一份，只给诊断用：正文变了还是判据变了，停机说明要能分开讲。
  requirementChecksHash: 'requirement.checks.sha',
}

export const STAGE_IO = {
  1: { role: '需求', reads: [], writes: ['requirement'] },
  2: { role: '规划', reads: ['requirement'], writes: ['plan'] },
  3: { role: '实施', reads: ['plan'], writes: ['log'] },
  4: { role: '质检', reads: ['requirement', 'plan', 'log'], writes: ['qa'] },
}

export const LOG_TAIL_CHARS = 8000

export const MEDIA_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
}

export const DIFF_LIMIT_CHARS = 24000

export const INTENT_CONFIDENCE_FLOOR = SCORE_FLOOR

export const BLINDSPOT_LABELS = Object.fromEntries(DIMENSIONS.map(dim => [dim.key, dim.label]))

export const FLOW_DIR_NAME = '工作流'

export const FLOW_GATE_MODES = ['off', 'auto', 'strict']

/**
 * 交付模式。
 *
 *   safe  —— 四阶完整走，默认。
 *   quick —— 跳过规划与（判据全过时的）质检两次子会话，前提是用户写了 check。
 *   lite  —— 跳过规划；没写 check 时自己探一条现成的测试命令当验收口径。
 *
 * 顺序就是「从重到轻」。写错值一律退回第一个：认不出来当 safe，
 * 方向不能反——以为在完整跑、实际质检被跳过，那种错只在出事那天才现形。
 */
export const DELIVERY_MODES = ['safe', 'quick', 'lite']

/**
 * lite 模式的升级护栏阈值。
 *
 * lite 的卖点是「不用写判据也能跑」，代价是审得浅。改动铺到这么多文件时，
 * 浅审已经不配了——账单和 Next_Step.md 里会劝一句切回 safe。只劝不拦，
 * 拦下来等于把它又变成一个「有门槛」的模式。
 */
export const LITE_UPGRADE_FILE_LIMIT = 5

/**
 * 分批实施的文件数门槛。
 *
 * 预计改动的文件超过这个数，第 2 阶就得给出「第 N 批改哪几个文件」的清单，
 * 第 3 阶一批一批地做。低于门槛不分：小活分三批只是把一次子会话变成三次。
 *
 * 15 这个数是按实测挑的：一次改动十几个文件时，实施段开始出现「改了后面
 * 忘了前面」的模式，而十来处的改动一把做完仍然可控。
 */
export const BATCH_FILE_THRESHOLD = 15

export const LOG_ROTATE_BYTES = 512 * 1024

export const CONTRACT_FILE = 'contract.json'

export const CONTRACT_MAX_CHARS = 1200

export const LAST_ROOT_FILE = 'project-flow.last-root'

export const CONTEXT_FILE = 'context.json'

export const LIST_SKIP_DIRS = new Set([
  '.project-flow',
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  '.pnpm',
  'bower_components',
  '.venv',
  'venv',
  'env',
  '__pycache__',
  '.mypy_cache',
  '.pytest_cache',
  '.next',
  '.nuxt',
  '.svelte-kit',
  'dist',
  'build',
  'out',
  'target',
  '.cache',
  '.gradle',
  '.idea',
  '.vscode',
  'coverage',
])

export const LIST_MAX_DEPTH = 4

export const LIST_MAX_ENTRIES = 4000

export const SNAPSHOT_MAX_BYTES = 2 * 1024 * 1024 * 1024

export const SNAPSHOT_MAX_FILES = 20000

export const DEFAULT_SNAPSHOT_EXCLUDES = [
  '.project-flow/',
  '.git/',
  'node_modules/',
  '.venv/',
  'venv/',
  '__pycache__/',
  '.mypy_cache/',
  '.pytest_cache/',
  '.next/',
  '.nuxt/',
  'dist/',
  'build/',
  '.cache/',
  '.DS_Store',
  'Thumbs.db',
]

export const SEVERITIES = ['P0', 'P1', 'P2']

export const ISSUE_LIMIT = 50

export const DEFAULT_CHECK_TIMEOUT_MS = 120000

export const DEFAULT_CHECK_TAIL_CHARS = 8000

export const CHECK_MISSING_BINARY_LIMIT = 5

export const CODE_ESCAPE_FLAGS = {
  node: ['-e', '--eval', '-p', '--print', '--experimental-loader', '--loader', '-r', '--require', '--import'],
  python: ['-c'],
  python3: ['-c'],
  // 包运行器后面跟的是另一条命令，本身就是「绕过白名单去跑别的包」
  npm: ['exec', 'x'],
  pnpm: ['exec', 'dlx'],
}

/**
 * 这些开关能写成「紧贴取值」的形式，比对时要连前缀一起认。
 *
 * `python -cprint(1)` 和 `python -c "print(1)"` 是同一件事，但前者是一个
 * 参数、走 head 比对认不出来（head 是 `-cprint(1)`）。以前只认空格分开的
 * 写法，紧贴写法就漏了——而这恰好是最省事的写法，真实使用里很常见。
 *
 * `-e` / `-p` 是 node 的短开关，同样能紧贴：`node -e"..."`、`node -p"1+1"`。
 * 它们原来没登记，于是同一件事在 python 上被拒、在 node 上被放行
 * （RT-006）。判据白名单里一条规则只在一种写法上成立，等于没有这条规则。
 *
 * 注意这里只管「认得出这是代码执行入口」，不管命令能不能真跑起来：
 * `node -eprocess.exit(0)` 在部分 node 版本上报 bad option，但
 * `node -e"process.exit(0)"` 是真会执行的——按「能不能执行」来登记，
 * 就得跟着 node 版本改，那不是一条能守住的规则。
 */
export const ATTACHED_VALUE_FLAGS = {
  node: ['-e', '-p', '--eval', '--print'],
  python: ['-c'],
  python3: ['-c'],
}

// 这些开关哪怕在 checkStrictEval=false 下也不能放行：它们绕开脚本入口直接注入代码。
export const ALWAYS_BLOCKED_ESCAPE_FLAGS = {
  node: ['-r', '--require', '--import', '--loader', '--experimental-loader'],
}

export const PYTHON_DANGEROUS_MODULES = new Set([
  'runpy',
  'code',
  'pty',
  'webbrowser',
  'http.server',
  'pip',
  'ensurepip',
  'ctypes',
])

export const STRICT_ONLY_FLAGS = new Set(['node', 'python', 'python3'])

export const PACKAGE_RUNNERS = new Set(['exec', 'x', 'dlx'])

export const GIT_DANGEROUS_CONFIG =
  /^(core\.(pager|editor|hooksPath|sshCommand|askpass|fsmonitor)|diff\.(external|textconv)|credential\.helper|alias\.|filter\.|.*\.command$)/iu

export const GIT_ESCAPE_FLAGS = ['--upload-pack', '--receive-pack', '--exec']

/**
 * `checkStrictEval` 下 git 只认这几种**只读**子命令。
 *
 * 为什么不再用黑名单：git 能执行外部命令的子命令不是一个能被穷举的集合。
 * 一战补了 `-c key=value` 和 `config <key>`；二战实测 `git rebase -x "node evil.js"`
 * 从缝里穿过去了——它执行了任意 node 代码（探针 rt035 实锤），而 `-x` 的
 * 长写法 `--exec` 反而被拦着。同一件事两种写法一条拦一条放，这个不一致本身
 * 就说明黑名单这条路走不到头：`bisect run`、`submodule foreach`、`difftool
 * --extcmd` 全是同一类，补不完。
 *
 * 所以严格模式改成白名单：只放行确实只读、确实拿不到执行入口的那几个。
 * 非严格模式维持原样（那是写轻量判据的默认档，见 docs/CHECKS.md）。
 */
export const GIT_READONLY_SUBCOMMANDS = [
  'status',
  'log',
  'diff',
  'show',
  'ls-files',
  'rev-parse',
  'hash-object',
  'cat-file',
  'version',
]

/**
 * 严格模式下 git 全局选项里带取值的那几个：查子命令时要连值一起跳过，
 * 否则 `git -C sub status` 会被读成子命令 `sub`。
 */
export const GIT_GLOBAL_VALUE_FLAGS = ['-C', '--git-dir', '--work-tree', '--namespace', '--super-prefix']

export const STAGE_TOKEN_BASELINE = {
  2: { input: 60000, output: 12000, label: '规划' },
  3: { input: 400000, output: 150000, label: '实施' },
  4: { input: 220000, output: 30000, label: '质检' },
}

export const FLOAT_SETTINGS = new Set(['cnyRate'])

export const NON_NEGATIVE_FLOAT_SETTINGS = new Set(['budgetUsd', 'maxTotalMinutes', 'maxReworkTimeRatio'])

export const DEFAULT_ALLOWED_COMMANDS = ['node', 'npm', 'pnpm', 'python', 'pytest', 'git', 'cargo', 'go', 'dotnet']
