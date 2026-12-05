/**
 * 常量：文件名、门槛数值、白名单、默认值。改一处，全局生效。
 */
import z from '@deepseek-ai/schemastery'
import { SCORE_FLOOR, DIMENSIONS } from '../gate.mjs'

export const COPYRIGHT = '© 2026 刘适'

export const LICENSE_NOTICE = 'PolyForm Small Business 1.0.0；100 人以下且上一财年收入低于 100 万美元的公司与个人可直接商用，超过规模见 docs/COMMERCIAL.md'

export const Config = z.object({
  provider: z.string().default('spawn'),
  // 模型一律默认留空：留空就是「不覆盖父路由」，子会话直接继承主对话正在用的
  // 模型。写死一个模型名看着省事，但换台电脑、换个 profile 就可能根本没有它，
  // 整条流水会卡死在一句没有原因的 error 上——默认值必须是能跑的那个。
  intentModel: z.string().default(''),
  planModel: z.string().default(''),
  buildModel: z.string().default(''),
  checkModel: z.string().default(''),
  planProvider: z.string().default(''),
  buildProvider: z.string().default(''),
  checkProvider: z.string().default(''),
  maxRework: z.natural().default(2),
  maxConcurrentProjects: z.natural().default(2),
  // Self-healing knobs: retry a stage that ended abnormally, put a deadline on
  // it, and treat a lock file older than staleLockMs as leftover from a crash.
  maxStageRetries: z.natural().default(2),
  stageRetryDelayMs: z.natural().default(3000),
  stageTimeoutMs: z.natural().default(900000),
  staleLockMs: z.natural().default(1800000),
  // Snapshot / rollback knobs. Snapshots need git; without it the pipeline still
  // runs and simply reports that rollback is unavailable.
  snapshotEnabled: z.boolean().default(true),
  snapshotExcludes: z.string().default(''),
  /**
   * 快照保留张数。每次实施前后各打一张，跑十几轮返工就上百张，只增不删会一直涨。
   * 默认留最近 40 张，更老的截掉。设 0 = 不截断（老行为）。
   */
  snapshotKeep: z.natural().default(40),
  // 工作模式只在这个目录里开。留空就认「当前工作区下的 工作流 目录」，
  // 填绝对路径就把整台机器的工作流固定到一个地方。
  flowRoot: z.string().default(''),
    /**
     * 目录门控。三种值：
     *
     *   off（默认）—— 不拦，装完就能用，在哪个目录都能开工作模式。这是默认值：
     *                 一个要装了就用的工具，不该先让人去建目录再切工作区。
     *   auto       —— 能识别「工作流」目录就认它，识别不出来也不拦（与 off 的
     *                 区别只在「该去哪」这句提示上）。
     *   strict     —— 只认「工作流」目录，别处直接拒绝。想让目录边界硬一点再开。
     *
     * 以前默认值是 strict 而注释写着「auto 默认不拦」，两句话互相矛盾；
     * 'auto' 这一档甚至不在合法值里，写了会被悄悄归一成 strict。
     */
    flowGate: z.string().default('off'),
    /**
     * 交付模式。
     *
     *   safe  —— 规划、实施、质检各开一个子会话，四阶完整走。默认。
     *   quick —— 跳过规划和质检这两次子会话：任务书直接取 Requirement.md 原文，
     *            质检在「每条要求都有 check 且全过」时免掉模型复核。
     *
     * quick 不省判断，只省两次子会话：命令的退出码照样逐条跑，任何一条没过、
     * 或者有要求没写 check，就退回派子会话，跟 safe 一样。
     *
     * 这是给「改一行配置」「修个错别字」这类活准备的。同一套流程硬套在它们
     * 身上，用户会觉得还不如直接跟 agent 说话——流程重不重，得配得上这件事。
     */
    deliveryMode: z.string().default('safe'),
    /**
     * 第一次在普通目录开工时，自动把「工作流」目录建出来。
     * 只有 flowGate 为 strict 时才起作用：off / auto 下根本不会走到这一步。
     */
    autoCreateFlowDir: z.boolean().default(true),
    /**
     * 意图门控的前置拦截强度。
     *
     *   off（默认）—— 只由 project_run 自己检查，别处不拦。装上即可用。
     *   enforce    —— 注册 ctx.tools.guard，任何推进类工具在自查表没过之前一律拦。
     *                 模型想靠换个工具绕开第 1 阶，靠这个堵。
     */
    intentGate: z.string().default('off'),
    /**
     * 桌面工具（agent-desktop 那类插件提供的 desktop_* 工具）怎么用。
     * auto：有视觉产出、或者行当本来就要在软件里核对时才提；on：一律提；off：不提。
     * 没装那类插件时，写进 prompt 的也只是「没有就忽略」的条件句，不会硬要它去调。
     */
    desktopTools: z.string().default('auto'),
    /**
     * 审美约束：auto 只在检测到视觉载体（PPT/网页/卡片/文档）时注入，
     * always 一律注入，off 关掉。纯代码任务用 auto 就不会被塞一堆排版规矩。
     */
    aesthetic: z.string().default('auto'),
    /**
     * 质检时把 preview/ 里的渲染图一并喂给子会话。
     * 关掉只在「模型看不了图」的情况下有意义：那种时候喂图会直接报错。
     */
    aestheticImages: z.boolean().default(true),
    /**
     * 开工前要不要上网搜优秀案例、把骨架攒进版式库。
     * auto = 视觉类任务才搜；always = 一律搜；off = 不搜，只用库里已有的。
     */
    aestheticSearch: z.string().default('auto'),
    /** 每次给实施环节看几条骨架。太多会变成「都想要」。 */
    aestheticPatterns: z.natural().min(1).max(8).default(3),
    /** 库文件位置。留空走 DSH home 下的默认位置。 */
    aestheticLibrary: z.string().default(''),
    /**
     * 这次按哪个行当的做法跑。auto = 按任务内容识别；也可以直接写 software /
     * frontend / fashion / industrial / generic，或者你自己加在 domainsDir 里的 id。
     */
    domain: z.string().default('auto'),
    /**
     * 自定义领域的目录，一个 JSON 一个领域。留空走 DSH home 下的默认位置。
     * 这是给用户改插件用的入口：不用改代码，加个文件就是一套新行当的做法。
     */
    domainsDir: z.string().default(''),
  // Watchdog: three independent brakes on a run that is burning without
  // producing. Each one aborts the stage, saves progress, and hands back.
  watchdogEnabled: z.boolean().default(true),
  maxRepeatErrors: z.natural().default(3),
  silentMsPlan: z.natural().default(1800000),
  silentMsBuild: z.natural().default(3600000),
  silentMsCheck: z.natural().default(3600000),
  /**
   * 一个工具最多允许跑多久（毫秒），超了才算卡住。
   *
   * 静默窗口衡量的是「有没有动静」，量不到长命令——子会话调 bash 渲视频，
   * 九分钟一个事件都没有，跟挂死一模一样。所以工具在跑的这段时间单独按这个
   * 上限管：默认 30 分钟，够渲一部长片；要跑更久的活就把它调大。
   */
  busyCapMs: z.natural().default(1800000),
  // 预算上限。用 z.number 而不是 z.natural：z.natural 只收整数，
  // 想设 2.5 美元会被 schema 挡掉并报 "expected number multiple of 1"——
  // 一个按字符估的花费上限，粒度卡在 1 美元太粗了。
  budgetUsd: z.number().min(0).default(10),
  // 价目表：JSON 字符串，键是模型名，值是 { input, output } 的每百万 token 美元价。
  priceTable: z.string().default(''),
  // 完成证据包：外部测试命令的 exit code 决定 requirement_met，
  // 汇率只用来把估算的美元换成人民币。
  // 默认 auto：按目录里的 package.json / pytest 配置 / 测试文件自己猜一条，
  // 猜不到才如实写「没跑」——留空会让每个项目的证据包都显示「要求未满足」。
  testCommand: z.string().default('auto'),
  testTimeoutMs: z.natural().default(600000),
  cnyRate: z.number().min(0.0001).default(7),
  // ── 断言执行器 ──────────────────────────────────────────────
  /**
   * 额外放行的命令，逗号或空格分隔。默认那 9 类写死在代码里，这一项只能往上加：
   * 白名单一旦可以被配置删空，「判据」就又回到模型嘴里了。
   */
  checkAllowedCommands: z.string().default(''),
  /**
   * 严格判据模式：连 `node -e` / `python -c` 这类「把代码当参数」的调用也拒。
   *
   * 默认 false。这几个开关是写轻量判据的常见写法（`node -e "require('assert')..."`），
   * 默认拦住等于把正常用法砍了。它挡的是手滑，不是刻意；想再紧一点再开。
   * 注意：开了之后那些判据会记成 denied 而不是 pass，别一装上就开。
   */
  checkStrictEval: z.boolean().default(false),
  /** 单条 check 的超时。不是一轮总和：一轮里每条各自计时。 */
  checkTimeoutMs: z.natural().default(120000),
  /** stdout / stderr 留多少字符的尾巴。超长只留尾部——报错基本写在最后几行。 */
  checkStdoutTailChars: z.natural().default(8000),
})

export const STAGE_LABEL = {
  1: '需求',
  2: '规划',
  3: '实施',
  4: '质检',
}

export const STAGE_NO_OF = {
  search: 2,
  plan: 2,
  build: 3,
  check: 4,
}

export const ARTIFACT = {
  requirement: 'Requirement.md',
  plan: 'Plan.md',
  log: 'Execution_Log.md',
  qa: 'QA_Report.md',
  nextStep: 'Next_Step.md',
  // 判据指纹：Requirement.md 里 check 字段的 sha256。第 2 阶入口算一次，
  // 第 4 阶复算一次，对不上就停机——中途改判据等于自己给自己放水。
  requirementHash: 'requirement.sha',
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

export const LOG_ROTATE_BYTES = 512 * 1024

export const CONTRACT_FILE = 'contract.json'

export const CONTRACT_MAX_CHARS = 1200

export const LAST_ROOT_FILE = 'project-flow.last-root'

export const CONTEXT_FILE = 'context.json'

export const LIST_SKIP_DIRS = new Set([
  '.project-flow', '.git', '.hg', '.svn',
  'node_modules', '.pnpm', 'bower_components',
  '.venv', 'venv', 'env', '__pycache__', '.mypy_cache', '.pytest_cache',
  '.next', '.nuxt', '.svelte-kit', 'dist', 'build', 'out', 'target',
  '.cache', '.gradle', '.idea', '.vscode', 'coverage',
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
  node: ['-e', '--eval', '-p', '--print', '--experimental-loader', '--loader'],
  python: ['-c'],
  python3: ['-c'],
  // 包运行器后面跟的是另一条命令，本身就是「绕过白名单去跑别的包」
  npm: ['exec', 'x'],
  pnpm: ['exec', 'dlx'],
}

export const STRICT_ONLY_FLAGS = new Set(['node', 'python', 'python3'])

export const PACKAGE_RUNNERS = new Set(['exec', 'x', 'dlx'])

export const GIT_DANGEROUS_CONFIG = /^(core\.(pager|editor|hooksPath|sshCommand|askpass|fsmonitor)|diff\.(external|textconv)|credential\.helper|filter\.|.*\.command$)/iu

export const STAGE_TOKEN_BASELINE = {
  2: { input: 60000, output: 12000, label: '规划' },
  3: { input: 400000, output: 150000, label: '实施' },
  4: { input: 220000, output: 30000, label: '质检' },
}

export const FLOAT_SETTINGS = new Set(['cnyRate'])

export const DEFAULT_ALLOWED_COMMANDS = ['node', 'npm', 'pnpm', 'python', 'pytest', 'git', 'cargo', 'go', 'dotnet']

