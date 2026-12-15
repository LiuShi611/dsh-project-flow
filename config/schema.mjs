/**
 * 配置 schema —— 只有这个文件依赖 @deepseek-ai/schemastery。
 *
 * 为什么单独拆出来
 * ────────────────
 * 依赖图原来是一根直肠子：`shared/constants.mjs` 里写了 `import z from
 * '@deepseek-ai/schemastery'`，而 constants 被 pipeline、checks、persistence、
 * snapshot 十几处 import。结果是「跑一次 flow run」也要先装好 DSH 的 schema 库，
 * 哪怕 codex 那条路一个字段都用不上它。
 *
 * 现在 schema 单独住这里，只有 DSH 那一侧（index.js 导出给 cordis 校验配置）
 * 才会走到。引擎本身——pipeline / 判据 / 快照 / 证据包——只 import
 * shared/constants.mjs，那里面已经没有 z 了。
 *
 * 所以 package.json 里 schemastery 从 dependencies 降成可选 peer：
 * 用 DSH 就得有（DSH 自带），只用 codex CLI 不必单独装。
 */
import z from '@deepseek-ai/schemastery'
import { CONFIG_DEFAULTS as D } from './defaults.mjs'

export const Config = z.object({
  provider: z.string().default(D.provider),
  // 模型一律默认留空：留空就是「不覆盖父路由」，子会话直接继承主对话正在用的
  // 模型。写死一个模型名看着省事，但换台电脑、换个 profile 就可能根本没有它，
  // 整条流水会卡死在一句没有原因的 error 上——默认值必须是能跑的那个。
  intentModel: z.string().default(D.intentModel),
  planModel: z.string().default(D.planModel),
  buildModel: z.string().default(D.buildModel),
  checkModel: z.string().default(D.checkModel),
  planProvider: z.string().default(D.planProvider),
  buildProvider: z.string().default(D.buildProvider),
  checkProvider: z.string().default(D.checkProvider),
  maxRework: z.natural().default(D.maxRework),
  maxConcurrentProjects: z.natural().default(D.maxConcurrentProjects),
  // Self-healing knobs: retry a stage that ended abnormally, put a deadline on
  // it, and treat a lock file older than staleLockMs as leftover from a crash.
  maxStageRetries: z.natural().default(D.maxStageRetries),
  stageRetryDelayMs: z.natural().default(D.stageRetryDelayMs),
  /** 按墙钟的硬止损（毫秒）。默认 0 = 不限；心跳才是判活的唯一依据，只在子会话连 abort 都不响应时才需开启。 */
  stageTimeoutMs: z.natural().default(D.stageTimeoutMs),
  /** 单阶硬墙钟止损（毫秒）。默认 0 = 不限；无论工具是否在跑都计时，用于拦截持续跑脚本磨洋工。 */
  stageHardTimeoutMs: z.natural().default(D.stageHardTimeoutMs),
  /** 返工策略：balanced（默认，复核冻结 + 视觉微瑕降级 P2 不打回）/ strict（P0+P1 严格打回）。 */
  reworkPolicy: z.string().default(D.reworkPolicy),
  /** 单任务总时长预算（分钟），0 = 不限。到点且硬判据过、无未闭环 P0 时自动体面收口交付。 */
  maxTotalMinutes: z.number().min(0).default(D.maxTotalMinutes),
  /** 返工总耗时占初版实施耗时的比例上限（0 = 不限）。默认 0.5，防止质检返工耗时反超初版产出。 */
  maxReworkTimeRatio: z.number().min(0).default(D.maxReworkTimeRatio),
  staleLockMs: z.natural().default(D.staleLockMs),
  // Snapshot / rollback knobs. Snapshots need git; without it the pipeline still
  // runs and simply reports that rollback is unavailable.
  snapshotEnabled: z.boolean().default(D.snapshotEnabled),
  snapshotExcludes: z.string().default(D.snapshotExcludes),
  /**
   * 快照保留张数。每次实施前后各打一张，跑十几轮返工就上百张，只增不删会一直涨。
   * 默认留最近 40 张，更老的截掉。设 0 = 不截断（老行为）。
   */
  snapshotKeep: z.natural().default(D.snapshotKeep),
  // 工作模式只在这个目录里开。留空就认「当前工作区下的 工作流 目录」，
  // 填绝对路径就把整台机器的工作流固定到一个地方。
  flowRoot: z.string().default(D.flowRoot),
  /**
   * 目录门控。三种值：
   *
   *   off（默认）—— 不拦，装完就能用，在哪个目录都能开工作模式。这是默认值：
   *                 一个要装了就用的工具，不该先让人去建目录再切工作区。
   *   auto       —— 能识别「工作流」目录就认它，识别不出来也不拦（与 off 的
   *                 区别只在「该去哪」这句提示上）。
   *   strict     —— 只认「工作流」目录，别处直接拒绝。想让目录边界硬一点再开。
   */
  flowGate: z.string().default(D.flowGate),
  /**
   * 交付模式。
   *
   *   safe  —— 规划、实施、质检各开一个子会话，四阶完整走。默认。
   *   quick —— 跳过规划和质检这两次子会话：任务书直接取 Requirement.md 原文，
   *            质检在「每条要求都有 check 且全过」时免掉模型复核。
   *   lite  —— 比 quick 再轻一档：规划同样跳过，质检一律不派。验收口径交给
   *            Requirement.md 里的 check；一条都没写就探一条现成的测试命令，
   *            退出码说了算。都探不到就按「未验证」放行，不编一个 PASS。
   *
   * quick 不省判断，只省两次子会话：命令的退出码照样逐条跑，任何一条没过、
   * 或者有要求没写 check，就退回派子会话，跟 safe 一样。
   *
   * 这是给「改一行配置」「修个错别字」这类活准备的。同一套流程硬套在它们
   * 身上，用户会觉得还不如直接跟 agent 说话——流程重不重，得配得上这件事。
   */
  deliveryMode: z.string().default(D.deliveryMode),
  /**
   * 第一次在普通目录开工时，自动把「工作流」目录建出来。
   * 只有 flowGate 为 strict 时才起作用：off / auto 下根本不会走到这一步。
   */
  autoCreateFlowDir: z.boolean().default(D.autoCreateFlowDir),
  /**
   * 意图门控的前置拦截强度。
   *
   *   off（默认）—— 只由 project_run 自己检查，别处不拦。装上即可用。
   *   enforce    —— 注册 ctx.tools.guard，任何推进类工具在自查表没过之前一律拦。
   *                 模型想靠换个工具绕开第 1 阶，靠这个堵。
   */
  intentGate: z.string().default(D.intentGate),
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
  aestheticImages: z.boolean().default(D.aestheticImages),
  /**
   * 开工前要不要上网搜优秀案例、把骨架攒进版式库。
   * auto = 视觉类任务才搜；always = 一律搜；off = 不搜，只用库里已有的。
   */
  aestheticSearch: z.string().default(D.aestheticSearch),
  /** 每次给实施环节看几条骨架。太多会变成「都想要」。 */
  aestheticPatterns: z.natural().min(1).max(8).default(D.aestheticPatterns),
  /** 库文件位置。留空走 DSH home 下的默认位置。 */
  aestheticLibrary: z.string().default(D.aestheticLibrary),
  /**
   * 这次按哪个行当的做法跑。auto = 按任务内容识别；也可以直接写 software /
   * frontend / fashion / industrial / generic，或者你自己加在 domainsDir 里的 id。
   */
  domain: z.string().default(D.domain),
  /**
   * 自定义领域的目录，一个 JSON 一个领域。留空走 DSH home 下的默认位置。
   * 这是给用户改插件用的入口：不用改代码，加个文件就是一套新行当的做法。
   */
  domainsDir: z.string().default(D.domainsDir),
  // Watchdog: three independent brakes on a run that is burning without
  // producing. Each one aborts the stage, saves progress, and hands back.
  watchdogEnabled: z.boolean().default(D.watchdogEnabled),
  maxRepeatErrors: z.natural().default(D.maxRepeatErrors),
  silentMsPlan: z.natural().default(D.silentMsPlan),
  silentMsBuild: z.natural().default(D.silentMsBuild),
  silentMsCheck: z.natural().default(D.silentMsCheck),
  /**
   * 读不到 agent 状态、同时有工具在跑时，最多容忍多久（毫秒），超了才算卡住。
   *
   * 三重失效兜底：只在事件通道断、拿不到 agent 状态、只剩工具计数时生效。
   * 正常状态下只要 agent.status !== 'idle' 就不受此上限约束。默认 30 分钟。
   */
  toolStallCapMs: z.natural().default(D.toolStallCapMs),
  // 预算上限。用 z.number 而不是 z.natural：z.natural 只收整数，
  // 想设 2.5 美元会被 schema 挡掉并报 "expected number multiple of 1"——
  // 一个按字符估的花费上限，粒度卡在 1 美元太粗了。
  budgetUsd: z.number().min(0).default(D.budgetUsd),
  // 价目表：JSON 字符串，键是模型名，值是 { input, output } 的每百万 token 美元价。
  priceTable: z.string().default(D.priceTable),
  // 完成证据包：外部测试命令的 exit code 决定 requirement_met，
  // 汇率只用来把估算的美元换成人民币。
  // 默认 auto：按目录里的 package.json / pytest 配置 / 测试文件自己猜一条，
  // 猜不到才如实写「没跑」——留空会让每个项目的证据包都显示「要求未满足」。
  testCommand: z.string().default(D.testCommand),
  testTimeoutMs: z.natural().default(D.testTimeoutMs),
  cnyRate: z.number().min(0.0001).default(D.cnyRate),
  // ── 断言执行器 ──────────────────────────────────────────────
  /**
   * 额外放行的命令，逗号或空格分隔。默认那 9 类写死在代码里，这一项只能往上加：
   * 白名单一旦可以被配置删空，「判据」就又回到模型嘴里了。
   */
  checkAllowedCommands: z.string().default(D.checkAllowedCommands),
  /**
   * 严格判据模式：连 `node -e` / `python -c` 这类「把代码当参数」的调用也拒。
   *
   * 0.16.3 起默认 true。以前是 false，理由是「单行判据是常见写法」；但那个默认
   * 把 `node -e "process.exit(0)"` 这种恒真判据也一起放过了，于是「判据跑过」
   * 和「判据什么也没验」长得一样。现在要写单行判据得自己关掉它。
   * 注意：开了之后那些判据会记成 denied 而不是 pass。
   */
  checkStrictEval: z.boolean().default(D.checkStrictEval),
  /** 单条 check 的超时。不是一轮总和：一轮里每条各自计时。 */
  checkTimeoutMs: z.natural().default(D.checkTimeoutMs),
  /** stdout / stderr 留多少字符的尾巴。超长只留尾部——报错基本写在最后几行。 */
  checkStdoutTailChars: z.natural().default(D.checkStdoutTailChars),
  /**
   * 没有一条可执行判据时，允不允许按模型的判断算 PASS。
   *
   * 默认 false，也就是**不许**：一条 check 都没有 = 全部 unverified = 不判 PASS，
   * 停机等补判据。这是 0.13.7 改的默认值，理由是原来那套在这种项目上会退化成
   * 「模型说过了就过了」，跟 README 写的「退出码决定结论」直接打架。
   *
   * 纯文档、纯汇报这类确实写不出命令的活，把这个开关打开（或者 flow run 加
   * --allow-unverified）就回到老行为。但那是明示的例外，不是默认的宽松。
   */
  allowUnverified: z.boolean().default(D.allowUnverified),
  /**
   * 严格验收：只认「外部测试真跑过且过」。
   *
   * 默认 false —— 没跑外部测试时退出码给 0，报告上写明「外部测试没验」。
   * 打开之后那种情况退出码 1，抬头也从 PASS 变成 FAIL。
   *
   * 给两种场合用：CI 里拿退出码当门禁，或者评审要把结论当合同看的时候。
   * 平时开着它会让纯文档项目永远红，所以默认关。
   */
  strictVerification: z.boolean().default(D.strictVerification),
  /**
   * 界面与报告的语言。
   *
   *   zh-CN（默认）—— 报告、账单、状态栏都用中文。
   *   en           —— 同一批文案的英文版。
   *
   * **只翻给人看的措辞。** `Completion_Evidence.json` 的键名、
   * `QA_Report.md` 的 front-matter 字段、`passed` / `blocked` 这些枚举值，
   * 一个字都不动——那些是契约，翻译了所有下游脚本一起坏。
   *
   * 写错的值退回中文而不是英文：这个插件的用户绝大多数是中文用户，
   * 认不出来时给中文，大概率才是他本来想要的。
   */
  locale: z.string().default(D.locale),
})
