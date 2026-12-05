/**
 * Project flow: four-stage gated delivery with one status light.
 *
 * Stage 1 (requirement) runs in the main conversation, because a child agent
 * cannot reach the human. Stages 2-4 run as isolated child agents: the planner
 * writes a build ticket, the builder executes it, the checker verifies it and
 * either passes or hands back a correction ticket. Only files cross stage
 * boundaries, never transcripts, so the parent conversation grows by one tool
 * result instead of by the whole pipeline.
 *
 * @module dsh-project-flow
 */

/**
 * Copyright © 2026 刘适 (Liu Shi). All rights reserved.
 * dsh-project-flow 由刘适开发与维护。
 *
 * 许可：PolyForm Small Business License 1.0.0。小公司（100 人以下且上一财年收入低于
 * 100 万美元）与个人的商业使用无需授权；超过规模需商业授权。完整条款见包根目录 LICENSE，
 * 授权流程见 docs/COMMERCIAL.md。
 */
import { mkdir, readFile, writeFile, readdir, appendFile, rename, rm, stat } from 'node:fs/promises'
import { readFileSync, existsSync, appendFileSync, writeFileSync, rmSync } from 'node:fs'
import { join, isAbsolute, dirname, resolve, relative, basename, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir, tmpdir } from 'node:os'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import z from '@deepseek-ai/schemastery'
import { loadFlow, describeFlowProblems, BUILTIN_FLOW } from './flow.schema.mjs'
import {
  Watchdog,
  WatchdogFault,
  resolvePriceTable,
  worstPrice,
} from './watchdog.mjs'
import {
  CONFIDENCE_LABEL,
  parseOverrideTable,
  priceCatalog,
  priceFor as priceForModel,
} from './prices.mjs'
import {
  resolveAesthetic,
  planNote,
  ceilingPlanNote,
  buildRules,
  checkRules,
  AESTHETIC_MODES,
  PREVIEW_DIR,
} from './aesthetic.mjs'
import {
  loadLibrary,
  saveLibrary,
  mergePatterns,
  pickPatterns,
  feedbackPatterns,
  describePatterns,
  librarySummary,
  libraryPath,
  emptyLibrary,
} from './aesthetic-library.mjs'
import {
  resolveDomain,
  loadUserDomains,
  domainPlanNote,
  domainBuildRules,
  domainQaChecks,
  BUILTIN_DOMAINS,
  DOMAIN_IDS,
} from './domains.mjs'
import {
  shouldUseDesktop,
  desktopBuildNote,
  desktopQaNote,
} from './desktop.mjs'
import {
  runTestCommand,
  detectTestCommand,
  collectFileChanges,
  extractRisks,
  costOf,
  buildEvidence,
  writeEvidence,
  readEvidence,
  evidenceSummary,
  EVIDENCE_FILE,
} from './evidence.mjs'
import {
  evaluateReadiness,
  guardToolCall,
  extractReadiness,
  buttonState,
  blindspotGaps,
  dimensionLabel,
  DIMENSIONS,
  DIMENSION_KEYS,
  MIN_CONCLUSION_LENGTH,
  SCORE_FLOOR,
} from './gate.mjs'

/** Shown by project_models, /flow-models, and every plugin surface that reports identity. */
export const COPYRIGHT = '© 2026 刘适'

/** One line every surface shows, so the licensing terms are never out of sight. */
export const LICENSE_NOTICE = 'PolyForm Small Business 1.0.0；100 人以下且上一财年收入低于 100 万美元的公司与个人可直接商用，超过规模见 docs/COMMERCIAL.md'

export const name = 'project-flow'
/**
 * Only the four capabilities the tools cannot work without.
 *
 * `commands` is deliberately absent: cordis has no optional-injection
 * semantics, so listing a service here means the plugin stays inactive until
 * that service exists. Slash commands are a convenience layer, and they are
 * already probed at runtime with `ctx.get('commands')`, so a host without the
 * commands service still gets all eight tools and the system-prompt section.
 */
export const inject = ['tools', 'subagents', 'systemPrompt']

/**
 * Build a registry-ready tool definition without importing `@deepseek-ai/dsh-tools`.
 *
 * The Harness injects a fixed set of built-in packages into a profile plugin's
 * module scope, and `dsh-tools` is not in that set, so a bare import fails at
 * load time even though the package exists in the installation. `register()`
 * only needs a plain object, so the definition is assembled here: the parameter
 * map is compiled to the JSON Schema subset the registry validates against, and
 * the body still receives parsed arguments from the pipeline.
 */
function defineTool(options) {
  return {
    name: options.name,
    description: options.description,
    parameters: compileParameters(options.parameters ?? {}),
    output: options.output,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    async execute(args, exec) {
      return options.execute(args ?? {}, exec)
    },
  }
}

/** Compile an implicit parameter map into an object-rooted JSON Schema. */
function compileParameters(spec) {
  const properties = {}
  const required = []
  for (const [key, property] of Object.entries(spec)) {
    const { required: isRequired, description, ...schema } = property
    properties[key] = description === undefined ? schema : { ...schema, description }
    if (isRequired === true) required.push(key)
  }
  return {
    type: 'object',
    properties,
    ...(required.length === 0 ? {} : { required }),
  }
}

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
  silentMsPlan: z.natural().default(300000),
  silentMsBuild: z.natural().default(900000),
  silentMsCheck: z.natural().default(900000),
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

const STAGE_LABEL = {
  1: '需求',
  2: '规划',
  3: '实施',
  4: '质检',
}

/**
 * stageKey → 阶段号。
 *
 * 守护器按阶段号切静默窗口、记模型费率，而 stageOptions 只拿得到 stageKey。
 * 少了这张表，beginStage 就只能靠猜阶段号——03 那次就是这么错的：
 * 从来没调过 beginStage，模型一个都没登记，全部按最贵兜底价计费。
 */
const STAGE_NO_OF = {
  search: 2,
  plan: 2,
  build: 3,
  check: 4,
}

/**
 * 四阶隔离架构的产物文件名。
 *
 * 文件名是四个子会话之间唯一的传递介质：上下文不进内存，落盘。
 * 一个阶段只写一个文件，下一阶只读它该读的那几个。
 */
const ARTIFACT = {
  requirement: 'Requirement.md',
  plan: 'Plan.md',
  log: 'Execution_Log.md',
  qa: 'QA_Report.md',
  nextStep: 'Next_Step.md',
  // 判据指纹：Requirement.md 里 check 字段的 sha256。第 2 阶入口算一次，
  // 第 4 阶复算一次，对不上就停机——中途改判据等于自己给自己放水。
  requirementHash: 'requirement.sha',
}

// ── 补丁台账 ──────────────────────────────────────────────────
//
// 回滚以前靠 git 快照整棵还原。问题是 precise 模式只还原 attempts 里记的文件，
// 而 attempts 的文件清单来自实施段的自述——自述可以说假话。
//
// 台账记的是「插件自己看到的每次写入」：beforeSha / afterSha 都是插件算的，
// 不靠自述。回滚按台账走，只动 agent 真的写过的路径，不卷走用户手改的东西。

/** 台账目录：.project-flow/<project>/ledger/ */
function ledgerDir(cwd, project) {
  return join(stateDir(cwd, project), 'ledger')
}

/** 台账文件：patch-ledger.jsonl，逐行 JSON 追加写，不覆盖。 */
function ledgerPath(cwd, project) {
  return join(ledgerDir(cwd, project), 'patch-ledger.jsonl')
}

/**
 * 把路径里的反斜杠统一成正斜杠。
 *
 * Windows 上同一个文件可能以 `src\a.ts` 和 `src/a.ts` 两种面貌出现，
 * 不归一的话台账里会有两个 key，回滚只还原其中一个。
 */
export function normalizedPatchPath(path) {
  const text = typeof path === 'string' ? path : String(path ?? '')
  return text.replace(/\\/gu, '/').replace(/^\.\//u, '').trim()
}

/** 文件的 sha256，不存在返回 null。 */
async function fileSha256(path) {
  try {
    const data = await readFile(path)
    return createHash('sha256').update(data).digest('hex')
  } catch {
    return null
  }
}

/** 同步版：用于追加写时的 beforeSha（此时文件还没被改）。 */
function fileSha256Sync(path) {
  try {
    const data = readFileSync(path)
    return createHash('sha256').update(data).digest('hex')
  } catch {
    return null
  }
}

/**
 * 往台账追加一行。
 *
 * 用 appendFileSync 同步写：实施段写文件和台账追加必须原子，
 * 中间不能被中断——否则文件改了但台账没记，那条改动就丢了。
 */
export function appendLedgerEntry(cwd, project, entry) {
  const path = ledgerPath(cwd, project)
  try {
    mkdirSync(ledgerDir(cwd, project), { recursive: true })
    const line = JSON.stringify(entry) + '\n'
    appendFileSync(path, line, 'utf8')
  } catch {
    // 台账写失败不该中断实施段——但要在日志里留痕。
  }
}

/** mkdirSync 的引入（appendLedgerEntry 用）。 */
import { mkdirSync } from 'node:fs'

/**
 * 读台账，返回条目数组。坏 JSON 行不静默跳过：报错并列出行号。
 */
export function readLedger(cwd, project) {
  const path = ledgerPath(cwd, project)
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return []
  }
  const lines = text.split(/\r?\n/u).filter(line => line.trim() !== '')
  const entries = []
  const bad = []
  for (let i = 0; i < lines.length; i += 1) {
    try {
      const obj = JSON.parse(lines[i])
      if (obj !== null && typeof obj === 'object' && !Array.isArray(obj)) {
        entries.push(obj)
      } else {
        bad.push({ line: i + 1, text: lines[i].slice(0, 100) })
      }
    } catch {
      bad.push({ line: i + 1, text: lines[i].slice(0, 100) })
    }
  }
  if (bad.length > 0) {
    const msg = `台账有 ${bad.length} 行坏 JSON：` + bad.map(b => `第 ${b.line} 行（${b.text}）`).join('、')
    throw new Error(msg)
  }
  return entries
}

/**
 * 记录实施段的一次文件写入。
 *
 * 关键在 `beforeCommit`：这是实施开始前那张快照的 commit。
 *
 * 以前这里只算 beforeSha（文件内容的哈希），回滚时拿着一个哈希毫无用处——
 * 哈希不是 git object，没法 checkout，于是「回滚」只能比对「当前内容是不是
 * 和写入前一模一样」，是就报「已一致」，不是就报「已被手改，不能还原」。
 * 也就是说它从来没真正还原过任何文件，却每次都追加一条 reverted 记录。
 *
 * 现在台账记的是「这一批写入之前工作区长什么样」（commit），回滚直接
 * `git checkout <beforeCommit> -- <path>`，内容来源是快照仓库，可靠。
 *
 * @param beforeCommit 实施前那张快照的 commit；为空时回滚会明确报「没有内容来源」
 */
export async function recordFileWrite(cwd, project, filePath, batchId, stage, index, beforeCommit = '') {
  const abs = isAbsolute(filePath) ? filePath : join(cwd, filePath)
  const rel = normalizedPatchPath(isAbsolute(filePath) ? relative(cwd, filePath) : filePath)
  const beforeSha = await fileSha256(abs)
  return {
    index,
    batchId,
    stage,
    path: rel,
    beforeSha,
    beforeCommit: typeof beforeCommit === 'string' ? beforeCommit : '',
    afterSha: null,
    status: 'pending',
    ts: nowIso(),
  }
}

/** 写完文件后补上 afterSha 并追加到台账。 */
export function commitLedgerEntry(cwd, project, entry, afterSha) {
  const committed = { ...entry, afterSha, status: 'applied', ts: nowIso() }
  appendLedgerEntry(cwd, project, committed)
  return committed
}

/**
 * 按最后一批 applied 条目还原。
 *
 * 只动台账里的 path，不在台账里的文件原样保留。
 *
 * 内容来源是 `beforeCommit`（实施前那张快照）。三件事必须分清：
 *
 *   plan      这批要还原哪些文件，各自能还原到什么程度——纯计算，不动磁盘
 *   apply     真去 checkout，只有 dryRun=false 才走
 *
 * 以前这两件事揉在一起，dryRun 在 ledger 分支根本没被读，于是「先看看会动什么」
 * 和「真动」是同一条路径。现在 dryRun 走 plan，一条文件都不写。
 *
 * @param dryRun 默认 true——和 project_rollback 的工具默认值对齐。
 *   要真回滚必须显式传 false，不能靠「忘了传」触发写操作。
 */
export async function rollbackByLedger(cwd, project, { dryRun = true } = {}) {
  const entries = readLedger(cwd, project)
  if (entries.length === 0) {
    return { ok: false, reason: '台账为空，没有可回滚的条目' }
  }
  const applied = entries.filter(e => e.status === 'applied')
  if (applied.length === 0) {
    return { ok: false, reason: '台账里没有 applied 条目' }
  }
  // 按 batchId 分组，取最后那个 batch
  const batchIds = [...new Set(applied.map(e => e.batchId))]
  const lastBatch = batchIds[batchIds.length - 1]
  const batchEntries = applied.filter(e => e.batchId === lastBatch)

  // ── plan：算这一批每个文件会怎么动 ──
  //
  // 判断「要不要还原」不看 beforeSha：那个字段在实施后才写，值其实是写入后的。
  // 唯一可信的旧内容来源是 beforeCommit 那张快照。
  //
  // 比「当前 == 快照」用 git 自己的 blob 哈希（`git hash-object` 算的是同一种
  // sha1），不走 cat-file 二进制管道——那条路会被编码转换弄坏内容。
  const plans = []
  for (const entry of batchEntries) {
    const abs = join(cwd, entry.path)
    const currentSha = await fileSha256(abs).catch(() => null)
    const hasCommit = typeof entry.beforeCommit === 'string' && entry.beforeCommit !== ''

    if (!hasCommit) {
      // 老条目，没记快照：没有内容来源，明确说还原不了，不假装成功
      if (currentSha === null) {
        plans.push({ entry, action: 'unchanged', note: '文件已不在，且台账没记快照' })
      } else {
        plans.push({
          entry,
          action: 'blocked',
          note: '台账没记实施前的快照（老版本写的条目），没有内容来源，不能自动还原',
        })
      }
      continue
    }

    // 快照里有没有这个文件
    const inTree = await snapshotCommand(cwd, project, ['rev-parse', '--verify', '--quiet', `${entry.beforeCommit}:${entry.path}`])
    if (!inTree.ok) {
      // 快照里没有 = 写入前它不存在 → 还原就是删掉
      plans.push({
        entry,
        action: currentSha === null ? 'unchanged' : 'delete',
        note: currentSha === null ? '文件已不在，无需处理' : '删除（写入前不存在）',
      })
      continue
    }

    if (currentSha === null) {
      plans.push({ entry, action: 'restore', note: `文件已删，从 ${entry.beforeCommit.slice(0, 8)} 重建` })
      continue
    }

    // 当前文件内容的 git sha1，跟快照里那个 blob 直接比
    const currentGitSha = await snapshotCommand(cwd, project, ['hash-object', entry.path])
    if (currentGitSha.ok && currentGitSha.stdout.trim() === inTree.stdout.trim()) {
      plans.push({ entry, action: 'unchanged', note: '已与写入前一致' })
      continue
    }
    plans.push({ entry, action: 'restore', note: `还原到 ${entry.beforeCommit.slice(0, 8)}` })
  }

  // ── 干跑：到此为止 ──
  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      batchId: lastBatch,
      count: batchEntries.length,
      restored: plans.filter(p => p.action === 'restore' || p.action === 'delete').map(p => `${p.entry.path}（${p.note}）`),
      failed: plans.filter(p => p.action === 'blocked').map(p => `${p.entry.path}（${p.note}）`),
      plan: plans.map(p => ({ path: p.entry.path, action: p.action, note: p.note })),
    }
  }

  // ── apply：真动磁盘 ──
  const restored = []
  const failed = []
  for (const item of plans) {
    const { entry } = item
    const abs = join(cwd, entry.path)
    if (item.action === 'unchanged') {
      restored.push(`${entry.path}（已一致）`)
      continue
    }
    if (item.action === 'blocked') {
      failed.push(`${entry.path}（${item.note}）`)
      continue
    }
    try {
      if (item.action === 'delete') {
        await rm(abs, { force: true })
        restored.push(`${entry.path}（删除）`)
      } else {
        // 从实施前那张快照把这个文件 checkout 回来
        const result = await snapshotCommand(cwd, project, ['checkout', entry.beforeCommit, '--', entry.path], { timeoutMs: 300000 })
        if (!result.ok) {
          failed.push(`${entry.path}（快照里 checkout 失败：${(result.stderr || result.message || '').trim().slice(0, 80)}）`)
          continue
        }
        restored.push(`${entry.path}（还原到 ${entry.beforeCommit.slice(0, 8)}）`)
      }
      // 只有真动过文件的才记 reverted
      appendLedgerEntry(cwd, project, {
        index: entry.index,
        batchId: entry.batchId,
        stage: entry.stage,
        path: entry.path,
        beforeSha: entry.afterSha,
        afterSha: entry.beforeSha,
        beforeCommit: entry.beforeCommit,
        status: 'reverted',
        rollbackOf: entry.index,
        ts: nowIso(),
      })
    } catch (error) {
      failed.push(`${entry.path}（${messageOf(error)}）`)
    }
  }
  return {
    ok: failed.length === 0,
    dryRun: false,
    batchId: lastBatch,
    count: batchEntries.length,
    restored,
    failed,
    plan: plans.map(p => ({ path: p.entry.path, action: p.action, note: p.note })),
  }
}

/**
 * 检查 diff 里改的文件是否都在台账里。
 * 不在台账里的算「越界改动」——不是实施段写的，是别的来源改的。
 */
export function checkLedgerCoverage(cwd, project, diffPaths) {
  const entries = readLedger(cwd, project)
  const ledgerPaths = new Set(entries
    .filter(e => e.status === 'applied')
    .map(e => normalizedPatchPath(e.path)))
  const diff = Array.isArray(diffPaths) ? diffPaths : []
  const outOfBounds = diff
    .map(p => normalizedPatchPath(p))
    .filter(p => !ledgerPaths.has(p))
  return {
    total: diff.length,
    inLedger: diff.length - outOfBounds.length,
    outOfBounds,
  }
}

/**
 * 停下来时给的那段话：为什么停 / 能不能接着跑 / 不管它会怎样。
 *
 * 以前只给 status + stage + lastError，这些是状态不是建议——用户拿到手还得自己
 * 判断下一步干什么。这三句是人话，也是他自己会问的三个问题。
 */
function explainStop({ stage, verdict, reason, resumable, next }) {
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

/** 把上面那段话落一份到项目目录里，别只留在聊天记录里。 */
async function writeNextStep(cwd, project, text) {
  try {
    await writeFileAtomic(join(stateDir(cwd, project), ARTIFACT.nextStep), `# 下一步\n\n${text.trim()}\n`)
  } catch {
    // 写不进去只少了份副本，note 里还有
  }
  return text
}

/**
 * 每阶能读什么、能写什么。
 *
 * 这就是隔离本身：不在 reads 里的文件，即使躺在同一个目录里，也不给这一阶看。
 * 想给某阶加信息，改这张表，别往 prompt 里塞内存变量——那等于把墙拆了。
 *
 * 一个例外：第 4 阶另外还拿一份 `git diff`。那不是项目目录里的文件，是从快照仓库
 * 两端的提交算出来的，所以不进 ARTIFACT、也不进这张表；见 attemptDiff()。
 */
const STAGE_IO = {
  1: { role: '需求', reads: [], writes: ['requirement'] },
  2: { role: '规划', reads: ['requirement'], writes: ['plan'] },
  3: { role: '实施', reads: ['plan'], writes: ['log'] },
  4: { role: '质检', reads: ['requirement', 'plan', 'log'], writes: ['qa'] },
}

/**
 * 日志喂给下游时的截断长度。
 *
 * Execution_Log.md 是追加写的，返工几轮就越来越长。质检看的是代码，
 * 日志只是线索，留尾巴够用了——不然每多返工一轮，第 4 阶的输入就涨一截，
 * 省下来的 token 又烧回去。
 */
const LOG_TAIL_CHARS = 8000

/**
 * 预览图能喂给子会话的格式。
 *
 * 只认这三种：LLM 层的 ImageBlock 就这三个 mediaType，别的塞进去只会报错。
 * 映射按扩展名，因为导出工具不会在文件名里写 MIME。
 */
const MEDIA_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
}

/** 一份 diff 最多给质检看多少字。再长就截断，剩下的让它自己去读文件。 */
const DIFF_LIMIT_CHARS = 24000

/**
 * 从快照仓库算这一轮真实改了什么。
 *
 * 质检以前只能看实施阶的自述，自述不诚实就查不出来。这个拿的是两端提交之间的
 * 真实内容差异，是「做了什么」而不是「说做了什么」。
 *
 * @returns {{ ok: boolean, text: string }} ok 为 false 表示拿不到（没有快照仓库或者没打过快照）
 */
async function attemptDiff(cwd, project, attempts, limitChars = DIFF_LIMIT_CHARS) {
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

/**
 * 按 STAGE_IO 拼出某一阶该看到的全部上下文。
 * extraKeys 只给返工用（实施阶额外读上一轮的 QA_Report）。
 * 读不到的文件直接跳过，不报错——缺产物由调用方按各自的规则处理。
 *
 * 传了 flow 就按 flow.yaml 里声明的 reads 读；不传走内置四阶。两条路
 * 拿到的都是 ARTIFACT 的 key，下游 readArtifact 不用改。
 */
async function stageContext(cwd, project, stage, extraKeys = [], flow = undefined, contractText = undefined) {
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

/** In-memory run registry so a second call on the same project cannot interleave. */
const running = new Map()

/**
 * 数值型配置里允许小数的键。
 *
 * 其余数值都是毫秒数、次数、美元预算，只认非负整数；汇率天生是小数，
 * 硬按整数收会导致 7.2 被静默忽略、折算出的钱按 7 算。
 */
const FLOAT_SETTINGS = new Set(['cnyRate'])

/**
 * 正在跑的项目 → 插件自己的停止开关。
 *
 * 之前只有一条停下来的路：DSH 的会话取消，abort 到 `exec.signal`。
 * 状态栏上的停止按钮走不了那条路——它不持有那次工具调用的 signal，
 * 所以每个项目自己再挂一个 AbortController，两个信号合成一个往下传。
 */
const panelStops = new Map()

/**
 * 把外部信号和自己的开关合成一个。
 *
 * 用 `AbortSignal.any` 需要 Node 20.3+，这里手写一份，不赌运行时版本。
 * 监听器不摘：一轮跑完整个对象就丢了，回收没意义。
 */
function mergeSignals(...sources) {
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

/** 面板和 /flow-stop 都能用的停止请求：和真实故障分开，不当错误报。 */
class StopRequested extends Error {
  constructor(project) {
    super(`${project}：已按你的要求停止`)
    this.name = 'StopRequested'
  }
}

/** Resolve the parent conversation's working directory without a hard dependency. */
export function cwdOf(ctx, agent) {
  const candidates = []
  if (agent !== undefined) {
    // 会话自己记的 cwd 排第一：那才是用户在左边工作区里选的那个文件夹。
    //
    // workingDirectory 服务排在后面当兜底——它有时候给的是「进程启动目录」，
    // 不是会话目录。照它算，用户在左边切到 D:\我的项目，插件拿到的还是
    // C:\...\default-workspace，于是工作流建在默认工作区、状态栏也显示那儿。
    // 用户报的「只有默认工作区」就是这个。
    const recorded = agent.session?.header?.cwd
    if (typeof recorded === 'string' && isAbsolute(recorded)) candidates.push(recorded)
    const workingDirectory = ctx.get('workingDirectory')
    if (workingDirectory !== undefined) {
      try {
        candidates.push(workingDirectory.get(agent.session))
      } catch {
        // 拿不到就靠上面那个来源
      }
    }
  }
  const valid = candidates.filter(item => typeof item === 'string' && item !== '')
  // 两个来源打架时，优先选那个真在「工作流」里的——那是明确的意图信号。
  const inFlow = valid.find(item => item.split(/[\\/]+/u).includes(FLOW_DIR_NAME))
  return inFlow ?? valid[0] ?? process.cwd()
}

/**
 * 把一段指令真正交到模型手里。
 *
 * 宿主契约（@deepseek-ai/dsh-commands 的 README「Model Experience」）写得很清楚：
 * 命令的 `CommandResult.text` 只进 `command/done` 生命周期事件，由界面渲染，
 * **不会**提交成用户消息。所以 handler 里 `return { kind, text }` 只能让界面
 * 看起来执行了，模型一个字节都收不到。
 *
 * 命令要模型做事，就得自己往接收方 agent 的收件箱里塞一条 user 消息——
 * dsh-plan-mode 的 `/plan` 就是这么做的。这里照同一条路走：
 *
 *   1. 有 `agent.steer` 且能拿到宿主的 `createUserMessage`：用官方构造器；
 *   2. 有 `agent.steer` 但拿不到那个包：手搓同形状的消息（id / role / content / source
 *      四个字段就是会话校验的全部要求），不引入硬依赖；
 *   3. 老宿主两样都没有：返回 false，调用方退回纯文本，至少不崩。
 *
 * @param agent 接收这条指令的 agent（命令的 invocation.agent）。
 * @param text 要交给模型的完整指令。
 * @returns 是否真的交出去了。
 */
export async function steerInstruction(agent, text) {
  if (agent === undefined || typeof agent.steer !== 'function') return false
  if (typeof text !== 'string' || text.trim() === '') return false
  const message = await buildUserMessage(text)
  try {
    agent.steer(message)
    return true
  } catch {
    // 宿主在别的地方炸了（比如收件箱已关闭）也算没交出去，让调用方兜底。
    return false
  }
}

/**
 * 造一条 user 消息。优先用宿主自己的构造器，拿不到就按同样的形状手搓。
 *
 * 动态 import 是故意的：`@deepseek-ai/dsh-llm` 是宿主的包，不写在
 * package.json 的 dependencies 里——装了插件却解析不到它的时候，
 * 静态 import 会让整个插件起不来。动态取失败就降级，不影响加载。
 *
 * 结果缓存一次：解析失败会抛错，每次敲命令都白试一遍没必要。
 */
let creatorPromise
function buildUserMessage(text) {
  creatorPromise ??= (async () => {
    try {
      const llm = await import('@deepseek-ai/dsh-llm')
      return typeof llm.createUserMessage === 'function' ? llm.createUserMessage : null
    } catch {
      // 没装、路径变了、导出改了——都走手搓那份
      return null
    }
  })()
  return creatorPromise.then(createUserMessage => (createUserMessage === null
    ? {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    }
    : createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    })))
}

/**
 * Gate for stage 1: the intent must be converged before stages 2-4 run.
 *
 * A prompt alone does not hold this line. In an isolated control run with no
 * plugin and no memory, the model *thought* about asking and then built a
 * fictional brand anyway, so the requirement has to be enforced where the model
 * cannot talk its way past it: `project_run` refuses to start until the caller
 * reports what it asked and how confident it is.
 *
 * The threshold is deliberately strict. Stage 1 is cheap (a question costs one
 * turn); stages 2-4 are not (three child agents, three models, snapshots), and a
 * plan built on a guessed intent multiplies the guess across every stage.
 */
/**
 * 门槛只有一个数，来自 gate.mjs 的 SCORE_FLOOR。
 *
 * 以前这里另写了一个 95，两处同时改的时候总会漏一处——门控一处放行、一处拦，
 * 用户看到的是「有时候问得出来，有时候问不出来」。
 */
const INTENT_CONFIDENCE_FLOOR = SCORE_FLOOR

/**
 * 五个硬性维度，顺序即提示词和 UI 的展示顺序。
 *
 * 名字同样只有一份定义（gate.DIMENSIONS），这里只是摊平成一张查表。
 */
const BLINDSPOT_LABELS = Object.fromEntries(DIMENSIONS.map(dim => [dim.key, dim.label]))

/**
 * 盲区清单的硬门槛：五个维度都要给出够具体的结论，空一个或写一句空话就一票否决。
 *
 * 这一条排在 override 前面，是刻意的：用户说「就按这个做」放开的是
 * 「把握够不够」，不是「盲区有没有问」。两件事混在一起，override 就成了
 * 绕过一切的万能钥匙，这正是要堵的漏洞。
 *
 * 判定本身走 gate.blindspotGaps——那是全插件唯一一份五维判定。
 * 这里只负责把结果翻译成一句人话并抛出去。
 */
function assertNoEmptyBlindspots(blindspots) {
  const gap = blindspotGaps(blindspots)
  if (gap.gaps === 0) return
  const parts = []
  if (gap.empty.length > 0) parts.push(`还没结论：${gap.empty.map(dimensionLabel).join('、')}`)
  if (gap.vague.length > 0) {
    parts.push(`写得太笼统，要说具体：${gap.vague.map(key => `${dimensionLabel(key)}（「${gap.lines[key]}」）`).join('、')}`)
  }
  throw new Error(
    [
      `盲区清单没过门控——${parts.join('；')}`,
      '',
      '下一步只有两条路：',
      '· 用 ask_user_question 一个一个问掉，问一个填一条，每条写成一句真结论；',
      '· 确实问不出来、且做错也能承受的，写进 assumptions 并写清验收时怎么核。',
      'override 只管「把握够不够」，管不了「盲区有没有问」——这两件事分开判。',
    ].join('\n'),
  )
}

/**
 * 每个会话最近一次交上来的自查表。
 *
 * 前置门控（ctx.tools.guard）在工具调用前跑，拿不到 project_run 的参数，
 * 只能从这里取。按 agent 对象做 WeakMap 键：会话销毁它自己就没了，不用管清理。
 *
 * 只有 project_run 真的收到自查表时才写一条；没写过的会话读出来是 undefined，
 * evaluateReadiness 会判 missing——那是「还没开始问」，不是「问错了」。
 */
const readinessByAgent = new WeakMap()

function rememberReadiness(agent, readiness) {
  if (agent === undefined || agent === null || typeof agent !== 'object') return
  readinessByAgent.set(agent, readiness)
}

function lastReadinessOf(exec) {
  const agent = exec?.agent
  if (agent === undefined || agent === null || typeof agent !== 'object') return undefined
  return readinessByAgent.get(agent)
}

/** Reject an intent that has not converged, with a message that says what to do. */
function assertIntentConverged(confirmation) {
  if (confirmation === undefined || confirmation === null) {
    throw new Error(
      '还没问过用户就想开跑。先问清意图：用 ask_user_question 一次问一个问题，'
      + `问到有把握为止（至少问到 ${INTENT_CONFIDENCE_FLOOR} 分信心），`
      + '再把 intentConfidence、questionsAsked、assumptions 传给 project_run。',
    )
  }

  // 一票否决：五个盲区必须先全有结论，override 也放不过去。
  assertNoEmptyBlindspots(confirmation.blindspots)
  // 存一份，两个 return 分支都要带出去（写进 Requirement.md 供质检核）。
  const blindspots = confirmation.blindspots

  const confidence = confirmation.confidence
  if (confidence === undefined || confidence === null) {
    throw new Error(
      '还没有 intentConfidence：说明第 1 段还没走。先问清意图——用 ask_user_question '
      + `一次只问一个问题，问到有把握为止（至少 ${INTENT_CONFIDENCE_FLOOR} 分），`
      + '再带上 intentConfidence、questionsAsked、assumptions 调 project_run。',
    )
  }
  if (typeof confidence !== 'number' || !Number.isFinite(confidence)) {
    throw new Error('intentConfidence 要一个 0-100 的数字：你现在对用户真实意图的把握有多大。')
  }

  // The user's explicit go-ahead outranks the confidence score: when they say
  // "stop asking, build it", the honest reading is 100, not the caller's guess.
  // Checked before the floor so an override can never be blocked by it —
  // but it does NOT outrank the blindspot check above: an override releases
  // "am I sure enough", never "did I actually ask".
  const overridden = confirmation.overridden === true
  if (overridden) {
    const reason = typeof confirmation.overrideReason === 'string' ? confirmation.overrideReason.trim() : ''
    if (reason === '') {
      throw new Error('用了 override 就要在 overrideReason 里写清用户是怎么说的，比如「用户说就按这个做」。')
    }
    return {
      confidence,
      questionsAsked: typeof confirmation.questionsAsked === 'number' ? confirmation.questionsAsked : 0,
      assumptions: Array.isArray(confirmation.assumptions)
        ? confirmation.assumptions.filter(line => typeof line === 'string' && line.trim() !== '')
        : [],
      blindspots,
      overridden: true,
      overrideReason: reason,
    }
  }

  if (confidence < INTENT_CONFIDENCE_FLOOR) {
    throw new Error(
      `intentConfidence 只有 ${confidence}，没到 ${INTENT_CONFIDENCE_FLOOR}。`
      + '继续问，别接着往下跑——规划段拿到的意图越含糊，实施段跑偏得越远，返工也救不回来。'
      + '把还差的那几点问清楚，或者让用户明确说「就按这个做，别再问了」再用 override 放行。',
    )
  }

  const asked = confirmation.questionsAsked
  if (typeof asked !== 'number' || !Number.isInteger(asked) || asked < 1) {
    throw new Error(
      'questionsAsked 至少要是 1：一条都没问过就宣称有把握，通常是把猜测当成了事实。'
      + '真的一问都不用问（用户已经把要求写成了清单），把用户原话说清楚再传 1。',
    )
  }

  return {
    confidence,
    questionsAsked: asked,
    assumptions: Array.isArray(confirmation.assumptions)
      ? confirmation.assumptions.filter(line => typeof line === 'string' && line.trim() !== '')
      : [],
    blindspots,
    overridden: false,
    overrideReason: '',
  }
}

/** 面板顶栏要显示版本号。读一次就够，装好之后不会变。 */
const PKG_VERSION = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
    return typeof pkg.version === 'string' ? pkg.version : ''
  } catch {
    return ''
  }
})()

function stateDir(cwd, project) {
  return join(cwd, '.project-flow', project)
}

// ── 完成契约 ────────────────────────────────────────────────────
//
// 长任务跨压缩之后，模型容易忘掉第 1 阶确认过的要求和禁改范围，后半段
// 开始自由发挥。这里把「要做什么、不许碰什么、什么算做完」存成一份文件，
// 每一阶都重新塞进 prompt——压缩带走的是对话，带不走磁盘。
//
// 长度上限 1200 字符是硬的：这段要进每一阶的 prompt，太长就把真正的内容挤掉了。

const CONTRACT_FILE = 'contract.json'
const CONTRACT_MAX_CHARS = 1200

const filled = value => typeof value === 'string' && value.trim() !== ''

/**
 * 契约指纹。
 *
 * 只覆盖三份内容，不含创建时间之类的噪音——同内容必须同指纹，
 * 否则「契约被换了」会天天误报。
 */
export function contractSha(contract) {
  const basis = JSON.stringify({
    requirements: Array.isArray(contract?.requirements) ? contract.requirements : [],
    forbidden: Array.isArray(contract?.forbidden) ? contract.forbidden : [],
    doneWhen: Array.isArray(contract?.doneWhen) ? contract.doneWhen : [],
  })
  return createHash('sha256').update(basis, 'utf8').digest('hex')
}

export async function readContract(cwd, project) {
  try {
    const parsed = JSON.parse(await readFile(join(stateDir(cwd, project), CONTRACT_FILE), 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    return parsed
  } catch {
    return undefined
  }
}

export async function writeContract(cwd, project, input) {
  const dir = stateDir(cwd, project)
  await mkdir(dir, { recursive: true })
  const next = {
    requirements: Array.isArray(input?.requirements) ? input.requirements.filter(filled).map(item => item.trim()) : [],
    forbidden: Array.isArray(input?.forbidden) ? input.forbidden.filter(filled).map(item => item.trim()) : [],
    doneWhen: Array.isArray(input?.doneWhen) ? input.doneWhen.filter(filled).map(item => item.trim()) : [],
  }
  next.sha = contractSha(next)
  await writeFileAtomic(join(dir, CONTRACT_FILE), `${JSON.stringify(next, null, 2)}\n`)
  return next
}

/**
 * 把契约压成一段 prompt。
 *
 * 超长时的砍法有顺序：先砍「算做完」，再砍要求（从最后一条往前砍），
 * 禁改项最后砍。理由是禁改项一旦被砍掉，越界就没人拦得住——那是这份契约
 * 唯一能造成实际损失的地方，宁可少讲两条要求。
 */
export function contractBlock(contract) {
  if (contract === undefined || contract === null) return ''
  const reqs = Array.isArray(contract.requirements) ? contract.requirements : []
  const forbidden = Array.isArray(contract.forbidden) ? contract.forbidden : []
  const done = Array.isArray(contract.doneWhen) ? contract.doneWhen : []
  if (reqs.length === 0 && forbidden.length === 0 && done.length === 0) return ''

  const build = (r, f, d) => [
    '## 这次任务的约定（每阶都重贴，压缩后也还在）',
    ...(r.length === 0 ? [] : ['要求：', ...r.map((line, index) => `${index + 1}. ${line}`)]),
    ...(d.length === 0 ? [] : ['算做完：', ...d.map(line => `- ${line}`)]),
    ...(f.length === 0 ? [] : ['不许碰（碰了要回滚）：', ...f.map(line => `- ${line}`)]),
  ].join('\n')

  let text = build(reqs, forbidden, done)
  if (text.length <= CONTRACT_MAX_CHARS) return text

  text = build(reqs, forbidden, [])
  if (text.length <= CONTRACT_MAX_CHARS) return text

  let keep = reqs.length
  while (keep > 0 && build(reqs.slice(0, keep), forbidden, []).length > CONTRACT_MAX_CHARS) keep -= 1
  text = build(reqs.slice(0, keep), forbidden, [])
  if (text.length <= CONTRACT_MAX_CHARS) return text

  // 要求砍光还超，就只剩禁改项。这条再长也不砍——它是底线。
  text = ['## 这次任务的约定', '不许碰（碰了要回滚）：', ...forbidden.map(line => `- ${line}`)].join('\n')
  return text.length <= CONTRACT_MAX_CHARS ? text : text.slice(0, CONTRACT_MAX_CHARS)
}

/**
 * 判断一个路径有没有踩到禁改项。
 *
 * 比的是「规范化之后的前缀或相等」——用户写 `src/legacy`，那 `src/legacy/a.ts`
 * 也算踩。反过来写 `src/legacy/a.ts` 不该把整个目录判进来。
 * 反斜杠统一成正斜杠，不然同一个路径在 Windows 上会有两种写法。
 */
export function hitsForbidden(filePath, forbidden) {
  if (typeof filePath !== 'string' || filePath === '') return ''
  const norm = value => value.replace(/\\+/gu, '/').replace(/\/+$/u, '').toLowerCase()
  const target = norm(filePath)
  for (const entry of Array.isArray(forbidden) ? forbidden : []) {
    const rule = norm(String(entry))
    if (rule === '') continue
    if (target === rule || target.startsWith(`${rule}/`)) return String(entry)
  }
  return ''
}

// ── 声明式流程 ──────────────────────────────────────────────────
//
// 四阶以前是写死的：想加一个「安全评审」阶，或者换某一阶读哪些文件，
// 得改 index.js。现在项目目录里放一份 flow.yaml 就能改，代码只负责校验和执行。
//
// 向后兼容是硬要求：没有 flow.yaml 时走 BUILTIN_FLOW，行为和 0.8.x 逐条一致。
// 所以 STAGE_IO 留着不动——它是内置四阶的「不装 flow.yaml 时的那份」，
// 也是解析不出 flow.yaml 时的退路。

/** 项目自己的 flow.yaml。和 Requirement.md 放一起，一个项目一份。 */
function flowPath(cwd, project) {
  return join(stateDir(cwd, project), 'flow.yaml')
}

/** 产物文件名 → ARTIFACT 的 key。flow.yaml 里写文件名，内部认 key。 */
const ARTIFACT_KEY_BY_FILE = new Map(
  Object.entries(ARTIFACT).map(([key, fileName]) => [fileName, key]),
)

/**
 * 读某个项目生效的流程。
 *
 * 三种结果：
 *   - 没有 flow.yaml：返回内置四阶，`configured=false`
 *   - 有且合法：返回它，`configured=true`
 *   - 有但不合法：返回内置四阶并带上 errors——调用方决定是拒跑还是照跑。
 *     只在 project_run 入口拒，别的路径（状态栏、诊断）不该因为配置写错就整个不可用。
 */
async function resolveFlow(cwd, project) {
  const file = flowPath(cwd, project)
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch {
    return { flow: BUILTIN_FLOW, configured: false, errors: [], warnings: [] }
  }
  const result = loadFlow(text)
  if (!result.ok) {
    return { flow: BUILTIN_FLOW, configured: true, errors: result.errors, warnings: result.warnings }
  }
  return {
    flow: { process: result.doc.process, phases: result.phases },
    configured: true,
    errors: [],
    warnings: result.warnings,
  }
}

/**
 * 把 flow.yaml 里写的文件名换算成 ARTIFACT 的 key。
 *
 * 认不出来的是 glob（比如 `src/**`）——那不是产物，不参与「这一阶该读到什么」，
 * 直接跳过。跳过不是错误：flow.yaml 允许声明它读取代码目录，只是这一层喂不了。
 */
function phaseReadKeys(phase) {
  if (phase === undefined || phase === null || !Array.isArray(phase.reads)) return []
  const keys = []
  for (const entry of phase.reads) {
    if (typeof entry !== 'string') continue
    const key = ARTIFACT_KEY_BY_FILE.get(entry) ?? ARTIFACT_KEY_BY_FILE.get(basename(entry))
    if (key !== undefined) keys.push(key)
  }
  return keys
}

/**
 * 某一阶到底用哪个模型。
 *
 * 优先级：flow.yaml 里 phase 的 `model` > project-flow.json 里的 > 继承主对话。
 * 三者都空就是「跟主对话走」——空串在这个插件里一直是这个意思，不是「没设」。
 *
 * 只在调用点算，不缓存到模块变量：两个项目可以同时跑（maxConcurrentProjects=2），
 * 一个项目级的状态放在模块上就会串。
 */
export function stageModelOf(settings, flow, stageNo, fallback) {
  const phase = flow?.phases?.[stageNo - 1]
  const configured = phase !== undefined && phase !== null && typeof phase.model === 'object' && phase.model !== null
    ? phase.model
    : null
  const fromPhase = key => {
    if (configured === null) return ''
    const value = configured[key]
    return typeof value === 'string' ? value.trim() : ''
  }
  const phaseProvider = fromPhase('provider')
  const phaseModel = fromPhase('model')
  return {
    provider: settings.provider,
    llmProvider: phaseProvider !== '' ? phaseProvider : fallback.llmProvider,
    model: phaseModel !== '' ? phaseModel : fallback.model,
    // 这个模型是 flow.yaml 指定的，还是配置里来的——回退日志要说清是谁的锅。
    source: phaseModel !== '' ? 'flow.yaml' : fallback.llmProvider === '' && fallback.model === '' ? 'inherit' : 'config',
  }
}

/**
 * Reject a project name that would escape `.project-flow`.
 *
 * The name becomes a directory component, and it arrives from a model or a
 * slash command, so `../x`, an absolute path, a drive letter or a trailing dot
 * would place artifacts outside the workspace the user asked about. Returning
 * an explanation beats silently writing somewhere unexpected.
 */
function assertProjectName(project) {
  if (typeof project !== 'string' || project.trim() === '') {
    throw new Error('项目名不能为空。用一个小写加连字符的简称，比如 my-site。')
  }
  const name = project.trim()
  if (name === '.' || name === '..') {
    throw new Error(`项目名「${name}」不能是相对路径。换一个小写加连字符的简称。`)
  }
  if (name.includes('/') || name.includes('\\') || name.includes(':')) {
    throw new Error(`项目名「${name}」里不能有斜杠或冒号，它只是一个目录名。换一个，比如 my-site。`)
  }
  if (/[\u0000-\u001f]/u.test(name)) {
    throw new Error('项目名里不能有控制字符。换一个小写加连字符的简称。')
  }
  if (name !== project) {
    throw new Error(`项目名「${project}」前后不能有空白。去掉空白再试。`)
  }
  return name
}

function nowIso() {
  return new Date().toISOString()
}

/**
 * 原子写：先写同目录临时文件，再 rename 覆盖。
 *
 * state.json 和 run.lock 都是「读到一半」就会误判的东西——半截 JSON 会被当成
 * 损坏，半截锁会被当成别人的锁。进程在 writeFile 中间被杀是真实会发生的，
 * rename 是原子的，这样最坏也只是丢掉这次更新，不会留下一个坏文件让人来修。
 */
async function writeFileAtomic(path, text) {
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`
  await writeFile(tmp, text, 'utf8')
  try {
    await rename(tmp, path)
  } catch (error) {
    // Windows 上目标被别的句柄占着时 rename 会失败；退回到直接覆盖，
    // 总比这次更新整个丢掉好。
    await writeFile(path, text, 'utf8')
    await rm(tmp, { force: true }).catch(() => {})
    throw error
  }
}

/**
 * 把「各阶现在用什么模型」写到 `.project-flow/panel.json`。
 *
 * 状态栏要显示模型下拉，但它只读文件、不调命令（调命令会往会话日志里写一行）。
 * 没有项目的时候 state.json 还不存在，下拉就没数据可显示——所以单独落一份小的，
 * 谁改配置谁更新它。
 */
async function writePanelFile(cwd, settings) {
  // 只在工作流目录里落这份：否则在普通目录改一下模型，状态栏就会在那边点亮，
  // 而那个目录其实不接受工作模式。
  if (!insideFlow(cwd, settings)) return undefined
  const route = (llmProvider, model) => (model === '' ? '继承主对话' : `${llmProvider}/${model}`)
  const payload = {
    routes: {
      intent: settings.intentModel === '' ? '主对话当前模型' : settings.intentModel,
      plan: route(settings.planProvider === '' ? '默认路由' : settings.planProvider, settings.planModel),
      build: route(settings.buildProvider === '' ? '默认路由' : settings.buildProvider, settings.buildModel),
      check: route(settings.checkProvider === '' ? '默认路由' : settings.checkProvider, settings.checkModel),
    },
    maxRework: settings.maxRework,
    concurrency: settings.maxConcurrentProjects,
    updatedAt: nowIso(),
  }
  try {
    await mkdir(join(cwd, '.project-flow'), { recursive: true })
    await writeFileAtomic(join(cwd, '.project-flow', 'panel.json'), `${JSON.stringify(payload, null, 2)}\n`)
  } catch {
    // 写不进去只影响状态栏显示，不该拖累正在跑的东西
  }
  return payload
}

/** 工作模式只在叫这个名字的目录里开（只在 strict 模式下才管）。 */
const FLOW_DIR_NAME = '工作流'

/**
 * 门控模式。
 *
 * `strict`（默认）：工作模式只在「工作流」目录里开。这是产品的核心边界，不动。
 * `off`：不拦，任何目录都能开（给明确表示不想要这道门的人）。
 *
 * 和早期版本唯一的区别：**不再要求用户自己去建那个目录**。
 * 第一次在普通目录开工时，插件自己把「工作流」建出来，然后到里面干活——
 * 边界还在，但那一步手工操作没了。
 */
const FLOW_GATE_MODES = ['off', 'auto', 'strict']

export function flowModeOf(settings) {
  const raw = typeof settings?.flowGate === 'string' ? settings.flowGate.trim().toLowerCase() : ''
  return FLOW_GATE_MODES.includes(raw) ? raw : 'off'
}

/**
 * 这个路径是不是落在系统盘上。
 *
 * Windows 上系统盘就是 `%SystemDrive%`（通常 C:）。别的平台没这个概念，
 * 一律返回 false——这条规则是给 Windows 用户省系统盘用的。
 */
export function onSystemDrive(target) {
  if (process.platform !== 'win32') return false
  const system = (process.env.SystemDrive ?? 'C:').replace(/[\\/]+$/u, '').toLowerCase()
  const normalized = String(target ?? '').replace(/\\+/gu, '/').toLowerCase()
  return normalized === system.toLowerCase() || normalized.startsWith(`${system.toLowerCase()}/`)
}

/**
 * 找一个能放数据的盘。
 *
 * 从 D 往后试：C 装系统和缓存，项目数据不该放那儿。都没有就返回 undefined，
 * 调用方据此留在原地——单盘机器上没得选，报错也没用。
 */
export function pickDataDrive() {
  if (process.platform !== 'win32') return undefined
  for (const letter of ['D', 'E', 'F', 'G']) {
    try {
      if (existsSync(`${letter}:\\`)) return `${letter}:`
    } catch {
      // 这个盘符不可访问，试下一个
    }
  }
  return undefined
}

/**
 * 工作模式的地盘在哪（只有 strict 模式用它算「应该在的目录」）。
 *
 * `flowRoot` 配了绝对路径就只认那个路径及其子目录；没配就看 cwd 落在哪个盘——
 * 系统盘上不建，见下面的说明。
 */
export function flowRootOf(cwd, settings) {
  const configured = typeof settings.flowRoot === 'string' ? settings.flowRoot.trim() : ''
  if (configured !== '' && isAbsolute(configured)) return resolve(configured)
  const base = resolve(cwd)
  // 不往系统盘上建工作流。
  //
  // 用户的默认工作区就在 C 盘（DSH 装在 C，默认工作区跟着走），于是
  // 「谁的工作区就在谁下面建」等于把项目数据全塞进系统盘。他明确说了
  // 「默认不要在此盘」——那就是别在 C 盘上建。
  //
  // 有别的盘就挪过去（<盘>:\工作流），单盘机器上留在原地。
  if (onSystemDrive(base)) {
    const data = pickDataDrive()
    if (data !== undefined) return join(`${data}${sep}`, FLOW_DIR_NAME)
  }
  return join(base, configured === '' ? FLOW_DIR_NAME : configured)
}

/**
 * flowRoot 是不是被人明确写成绝对路径了。
 *
 * 这代表一句表态：「只在这个目录下用」。这种时候插件不该替他挑地方——
 * 更不能把活挪到配置根的上一层去（那会在用户工程目录旁边另起一个
 * .project-flow，项目就散了）。配了就不动，没配才替他建。
 */
function flowRootConfigured(settings) {
  const configured = typeof settings.flowRoot === 'string' ? settings.flowRoot.trim() : ''
  return configured !== '' && isAbsolute(configured)
}

/**
 * 「该去哪个目录」——比 flowRootOf 更准的那一个。
 *
 * 用户把 flowRoot 配成 D:\新建文件夹 (4)，但真正的流程数据在它下面的
 * 「工作流」子目录里（项目全在那儿）。只报 D:\新建文件夹 (4) 会让人
 * 在错误的层级开工作区，然后发现自己看不到任何项目。
 *
 * 所以：配置根下面如果真有一个「工作流」且里面已经有 .project-flow，
 * 就指到那一层；否则才用配置根本身。
 */
export function flowRootTargetOf(cwd, settings) {
  const root = flowRootOf(cwd, settings)
  try {
    const nested = join(root, FLOW_DIR_NAME)
    if (existsSync(join(nested, '.project-flow'))) return nested
  } catch {
    // 读不到就算了，退回配置根
  }
  return root
}

/**
 * 这个目录能不能开工作模式。
 *
 * 由 flowGate 一个开关说了算：
 *   off（默认）/ auto —— 任何目录都能开
 *   strict            —— 只认「工作流」目录
 *
 * 配了 flowRoot 绝对路径只影响「该去哪」这句提示和目录自动创建的位置，
 * 不再顺带把门关死。以前配了路径就等于强制 strict，于是「换个目录先试试」
 * 这件事变得做不到——用户得先去改配置才能试，这正是要去的门槛。
 */
export function insideFlow(cwd, settings) {
  if (flowModeOf(settings) !== 'strict') return true
  const configured = typeof settings.flowRoot === 'string' ? settings.flowRoot.trim() : ''
  const here = resolve(cwd)
  // strict 下配了绝对路径：只认那个子树的，别处一律不算。
  if (configured !== '' && isAbsolute(configured)) {
    const root = resolve(configured)
    const rel = relative(root, here)
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
  }
  // strict 且没配绝对路径：认路径里有没有这一段。
  // cwd 本身叫这个名字（把工作流目录直接当工作区开），或者它在某个同名目录下面。
  const name = (configured === '' ? FLOW_DIR_NAME : configured).replace(/[\\/]+$/u, '')
  return here.split(/[\\/]/u).includes(name)
}

/** 被拦住时给的那段话。只在 strict 模式下会出现。 */
function flowGateMessage(cwd, settings) {
  const target = flowRootTargetOf(cwd, settings)
  const configured = flowRootConfigured(settings)
  return [
    `这个目录不是工作流目录，工作模式只在「${FLOW_DIR_NAME}」里开。`,
    `应该在：${target}`,
    configured
      ? '（位置来自配置项 flowRoot。）'
      : `（flowGate=strict，只认当前工作区下的「${FLOW_DIR_NAME}」目录。）`,
    '',
    configured
      ? '把工作区切到上面那个目录再开。配置里写死了绝对路径，插件不会替你在别处另起一个。'
      : '不用你自己建：第一次开工时插件会把这个目录建出来，然后到里面干活。',
    '确实不想要这道边界：/flow-set 门控 off。',
  ].join('\n')
}

/**
 * 要开工了，先保证工作流目录在。
 *
 * 这是这一版唯一的改动点。以前的做法是：不在工作流目录里就拒绝，让人自己去建、自己切过去。
 * 现在改成：不在就替他把目录建出来，然后把这次的工作目录指过去。
 * 边界一点没松——活还是在「工作流」里干——但手工那一步没了。
 *
 * @returns {{ root: string, created: boolean, moved: boolean }}
 *   root 这次该用的工作目录；created 表示这次新建了目录；moved 表示 base 从 cwd 换成了 root
 */
export async function ensureFlowRoot(cwd, settings) {
  if (insideFlow(cwd, settings)) {
    return { root: cwd, created: false, moved: false }
  }
  // 用 flowRootTargetOf 而不是 flowRootOf：配了绝对路径时，真正的项目数据
  // 常常在它下面那层「工作流」里（用户配 D:\某个目录，项目在 D:\某个目录\工作流）。
  // 用外层的话，工作目录会指到没有 .project-flow 的地方，项目一个都看不见。
  const root = flowRootTargetOf(cwd, settings)
  // mkdir recursive 对已存在的目录不报错，所以「建成功了」和「这次新建了」
  // 是两件事，得分开判。以前把两者混成一个 created，于是每次调用都报
  // 「新建了」——状态栏和日志里都会说一句假话。
  const existed = existsSync(root)
  try {
    await mkdir(root, { recursive: true })
  } catch (error) {
    // 建不出来就说清是哪条路走不通。
    //
    // 以前这里静默退回，用户看到的只有一句「不在工作流目录里」——他完全
    // 不知道该干什么：是权限问题？盘只读？还是路径本身不合法？
    // 一句「建不出来」比一句「不行」有用得多。
    return { root: cwd, created: false, moved: false, error: messageOf(error), attempted: root }
  }
  return { root, created: !existed, moved: true }
}

/** 上次在这个工作流目录里确认过的盲区与假设，放在工作流根下的一个文件里。 */
const CONTEXT_FILE = 'context.json'

async function readRememberedContext(cwd) {
  try {
    const parsed = JSON.parse(await readFile(join(cwd, '.project-flow', CONTEXT_FILE), 'utf8'))
    if (parsed === null || typeof parsed !== 'object') return undefined
    return parsed
  } catch {
    return undefined
  }
}

async function writeRememberedContext(cwd, payload) {
  try {
    await mkdir(join(cwd, '.project-flow'), { recursive: true })
    const next = {
      project: payload.project,
      intent: typeof payload.intent === 'string' ? payload.intent.slice(0, 500) : '',
      blindspots: payload.blindspots ?? {},
      assumptions: Array.isArray(payload.assumptions) ? payload.assumptions : [],
      savedAt: nowIso(),
    }
    await writeFileAtomic(join(cwd, '.project-flow', CONTEXT_FILE), `${JSON.stringify(next, null, 2)}\n`)
    return next
  } catch {
    return undefined
  }
}

async function writeState(cwd, project, patch) {
  const dir = stateDir(cwd, project)
  await mkdir(dir, { recursive: true })
  const file = join(dir, 'state.json')
  let previous = {}
  try {
    previous = JSON.parse(await readFile(file, 'utf8'))
  } catch {
    previous = {}
  }
  const next = { ...previous, ...patch, project, updatedAt: nowIso() }
  await writeFileAtomic(file, `${JSON.stringify(next, null, 2)}\n`)
  return next
}

async function readState(cwd, project) {
  try {
    return JSON.parse(await readFile(join(stateDir(cwd, project), 'state.json'), 'utf8'))
  } catch {
    return undefined
  }
}

/**
 * 产物落盘。走 writeFileAtomic：进程在写一半被杀时最坏只是丢掉这次更新，
 * 不会留下半截 Requirement.md 让后面每一阶都读到坏文件。
 *
 * 以前这里是裸 writeFile。state.json 和 run.lock 早就原子化了，但真正被
 * 三个子会话反复读的那几个 .md 一直没有——「断电也不会留下要人修的东西」
 * 这句话当时说得过头了。
 */
async function saveArtifact(cwd, project, fileName, content) {
  const dir = stateDir(cwd, project)
  await mkdir(dir, { recursive: true })
  await writeFileAtomic(join(dir, fileName), `${content}\n`)
}

/**
 * 追加写。Execution_Log.md 用这个：返工几轮就有几条记录，
 * 覆盖掉的话上一轮做过什么就查不到了。
 *
 * 追加写没有「原子替换」这回事——目标文件本来就是不断变长的。
 * 能做的是两件：
 *   1. 先确保父目录在（第一次写时）
 *   2. 一次 write 写完整段，而不是分多次小写；O_APPEND 保证单次写入不交错
 *
 * 真被在写到一半杀掉时，最坏结果是最后一行不完整。读取侧用
 * `readArtifactTolerant` 兜住：解析时容忍末行截断，不让一条残行毁掉整份日志。
 */
async function appendArtifact(cwd, project, fileName, content) {
  const dir = stateDir(cwd, project)
  await mkdir(dir, { recursive: true })
  await appendFile(join(dir, fileName), `${content}\n`, 'utf8')
}

/**
 * 读产物，容忍末行被截断。
 *
 * 追加写被杀时最后一行可能只有半句。JSONL 类的文件（台账）直接跳过坏行并
 * 报行号；Markdown 类的文件没法判断「半句」是不是正常内容，所以只做一件事：
 * 文件读不出来时退回空串，并且不把异常抛给上层——一阶产物坏了不该让整个
 * 流水崩在这里，让质检去判「产物不完整」更接近事实。
 */
async function readArtifactTolerant(cwd, project, fileName) {
  try {
    return await readFile(join(stateDir(cwd, project), fileName), 'utf8')
  } catch {
    return ''
  }
}

/** Concatenate the text blocks of a settled child result. */
function textOf(output) {
  if (!Array.isArray(output)) return ''
  return output
    .filter(block => block !== null && typeof block === 'object' && block.type === 'text')
    .map(block => block.text)
    .join('\n')
    .trim()
}

/** Pull the last fenced JSON block, or parse the whole text as JSON. */
/**
 * Pull the JSON verdict out of a stage's reply.
 *
 * Taking the last fenced block is wrong: a stage often appends an example or a
 * second snippet after the real answer, and the verdict then reads as
 * `undefined` — which silently turned a passing self-check into a stop. Blocks
 * are therefore preferred by their contract fields (`pass` for the checker,
 * `buildTicket` for the planner, `summary` for the builder) and the last
 * matching one wins, so a stage may still think out loud before answering.
 */
function parseJsonBlock(text, marker) {
  const fence = /```json\s*([\s\S]*?)```/gi
  const blocks = []
  let match
  while ((match = fence.exec(text)) !== null) blocks.push(match[1].trim())

  const parse = raw => {
    if (raw === '') return undefined
    try {
      return JSON.parse(raw)
    } catch {
      const start = raw.indexOf('{')
      const end = raw.lastIndexOf('}')
      if (start === -1 || end === -1 || end <= start) return undefined
      try {
        return JSON.parse(raw.slice(start, end + 1))
      } catch {
        return undefined
      }
    }
  }

  if (blocks.length > 0) {
    if (marker !== undefined) {
      for (let index = blocks.length - 1; index >= 0; index -= 1) {
        const parsed = parse(blocks[index])
        if (parsed !== null && typeof parsed === 'object' && marker in parsed) return parsed
      }
    }
    for (let index = blocks.length - 1; index >= 0; index -= 1) {
      const parsed = parse(blocks[index])
      if (parsed !== undefined) return parsed
    }
  }
  return parse((blocks.at(-1) ?? text).trim())
}

/**
 * Resolve the subagents service even after this plugin's own fiber is gone.
 *
 * A DSH reload (profile edit, hot patch, plugin toggle) disposes the plugin fiber
 * while a stage loop is still awaiting its child. That loop keeps the `ctx` it
 * captured, so `ctx.subagents` then throws
 * `cannot get required service "subagents" in inactive context` — every retry
 * hits the same dead context, all attempts fail in seconds, and the whole
 * pipeline stops with the work half done.
 *
 * The root context outlives a plugin reload and resolves services without the
 * inject check, so it is the fallback that lets a running stage survive the
 * reload. Resolved on every attempt, so the retry right after a reload heals
 * itself instead of dying three times on the same dead reference.
 *
 * @param ctx - the context captured by `apply`, possibly already disposed.
 * @returns a live subagents service.
 * @throws when neither the plugin fiber nor the root context can resolve it.
 */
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
 * Run one isolated stage and return its text plus stop reason. The child gets its
 * own context, so nothing it reads or writes reaches the parent conversation.
 *
 * This function never throws: an abnormal end becomes `ok: false` with a
 * diagnostic, so the caller decides whether to retry, heal, or stop. A stage that
 * fails is retried up to `maxStageRetries`, each attempt under its own deadline,
 * because most failures here are a dropped upstream response, not a bad ticket.
 */
async function runStage(ctx, options) {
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

function ticketBlock(title, body) {
  return `# ${title}\n\n${body.trim()}\n`
}

// ── resilience ────────────────────────────────────────────────
//
// Three failure shapes are treated separately, because they need different
// medicine: a stage that ends abnormally is retried; a stage that hangs is put
// on a deadline; a run that dies with the process (crash, plugin reload, killed
// window) leaves artifacts and a stale lock behind, and is healed before the
// next run touches that project.

const LOG_ROTATE_BYTES = 512 * 1024

function messageOf(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * 子会话直接抛 error、又没带 diagnostic 时，补一句能照着查的话。
 *
 * 最常见的成因是这一阶指定的模型在这个 profile 里不存在或被禁用：那种情况下
 * 子会话连一句错误都吐不出来，只剩一个 'error' 落进 state.json 和 run.log，
 * 人看了完全无从下手——实测踩过一次，日志里三行「实施失败：error」，没有任何线索。
 */
function diagnoseEmptyError(stopReason, diagnostic) {
  if (typeof diagnostic === 'string' && diagnostic.trim() !== '') return diagnostic
  if (diagnostic !== undefined && diagnostic !== null && diagnostic !== '') return diagnostic
  if (stopReason !== 'error') return diagnostic
  return '子会话直接报错退出，没给原因。多半是这一阶指定的模型在这个 profile 里不存在或被禁用：'
    + '先看 project_models 当前路由，再用 project_set_model 或 /flow-set 换成列表里真有的模型'
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new Error('aborted'))
      return
    }
    const finish = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const onAbort = () => {
      finish()
      reject(new Error('aborted'))
    }
    const timer = setTimeout(() => {
      finish()
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Compose the caller's signal with a per-stage deadline. */
function stageDeadline(parent, timeoutMs) {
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

/** Append one line to the project's run log. A logging failure never breaks a run. */
async function logLine(cwd, project, message) {
  if (typeof project !== 'string' || project === '') return
  try {
    const dir = stateDir(cwd, project)
    await mkdir(dir, { recursive: true })
    const file = join(dir, 'run.log')
    let size = 0
    try {
      size = (await readFile(file, 'utf8')).length
    } catch {
      size = 0
    }
    if (size > LOG_ROTATE_BYTES) {
      try {
        await rename(file, `${file}.1`)
      } catch {
        // rotation is best effort
      }
    }
    const line = `${nowIso()} ${String(message).replace(/\r?\n/gu, ' ')}\n`
    await appendFile(join(dir, 'run.log'), line, 'utf8')
  } catch {
    // logging is diagnostics only
  }
}

function isAlive(pid) {
  if (typeof pid !== 'number' || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function lockFile(cwd, project) {
  return join(stateDir(cwd, project), 'run.lock')
}

async function readLock(cwd, project) {
  try {
    const parsed = JSON.parse(await readFile(lockFile(cwd, project), 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : undefined
  } catch {
    return undefined
  }
}

/** A live holder blocks; a dead holder's lock is evidence, then it is moved aside. */
async function acquireLock(cwd, project, settings) {
  await mkdir(stateDir(cwd, project), { recursive: true })
  const file = lockFile(cwd, project)
  const existing = await readLock(cwd, project)
  if (existing !== undefined) {
    const beat = Date.parse(existing.heartbeatAt ?? existing.startedAt ?? '')
    const age = Number.isFinite(beat) ? Date.now() - beat : Number.POSITIVE_INFINITY
    const other = existing.pid !== process.pid && isAlive(existing.pid)
    if (other && age < settings.staleLockMs) return { ok: false, holder: existing }
    try {
      await rename(file, `${file}.stale-${Date.now()}`)
    } catch {
      // if it cannot be moved, the write below still claims it
    }
  }
  await writeFileAtomic(file, `${JSON.stringify({
    pid: process.pid,
    project,
    startedAt: nowIso(),
    heartbeatAt: nowIso(),
  }, null, 2)}\n`)
  return { ok: true, file }
}

/** Refresh the heartbeat so another window can tell a slow run from a dead one. */
async function touchLock(cwd, project) {
  const holder = await readLock(cwd, project)
  if (holder === undefined || holder.pid !== process.pid) return
  try {
    await writeFile(lockFile(cwd, project), `${JSON.stringify({
      ...holder,
      heartbeatAt: nowIso(),
    }, null, 2)}\n`, 'utf8')
  } catch {
    // heartbeat is advisory
  }
}

async function releaseLock(cwd, project) {
  const holder = await readLock(cwd, project)
  if (holder !== undefined && holder.pid !== process.pid) return
  try {
    await rm(lockFile(cwd, project), { force: true })
  } catch {
    // nothing to release
  }
}

/** Infer a usable state.json from whatever artifacts survived. */
async function repairState(cwd, project) {
  const dir = stateDir(cwd, project)
  let files
  try {
    files = await readdir(dir)
  } catch {
    return undefined
  }
  const logExists = files.includes(ARTIFACT.log)
  const qaExists = files.includes(ARTIFACT.qa)
  if (!files.includes(ARTIFACT.requirement) && !logExists) return undefined
  let stage = 1
  if (files.includes(ARTIFACT.plan)) stage = 2
  if (logExists) stage = 3
  if (qaExists) stage = 4

  // 意图和要求是 resume 唯一没法重新推导的东西，从 Requirement.md 里捞回来。
  const intentArtifact = await readArtifact(cwd, project, ARTIFACT.requirement)
  const intent = withoutHeading(extractSection(intentArtifact, '## 用户要求', true))
  const requirementBlock = extractSection(intentArtifact, '## 用户要求')
  const requirements = requirementBlock
    .split(/\r?\n/u)
    .map(line => line.replace(/^\s*\d+[.)]\s*/u, '').trim())
    .filter(line => line !== '')

  if (files.includes('state.json')) {
    try {
      await rename(join(dir, 'state.json'), join(dir, `state.json.corrupt-${Date.now()}`))
    } catch {
      // keep going even when the broken file cannot be moved
    }
  }
  // 返工次数从 Execution_Log.md 的轮次标记数出来
  const logText = await readArtifact(cwd, project, ARTIFACT.log) ?? ''
  const rounds = (logText.match(/## 实施 R\d+/gu) ?? []).length
  return writeState(cwd, project, {
    stage,
    status: 'rebuilt-from-artifacts',
    rework: Math.max(0, rounds - 1),
    ...(intent === '' ? {} : { intent }),
    ...(requirements.length === 0 ? {} : { requirements }),
    rebuiltAt: nowIso(),
  })
}

/**
 * Heal a workspace before a run: clear locks whose owner is gone, quarantine a
 * corrupt state.json, and mark stages that never closed as interrupted.
 * `mutate: false` only reports.
 */
async function sweep(cwd, settings, projectFilter, mutate = true) {
  const actions = []
  let names = []
  try {
    const entries = await readdir(join(cwd, '.project-flow'), { withFileTypes: true })
    names = entries.filter(entry => entry.isDirectory()).map(entry => entry.name)
  } catch {
    return actions
  }
  for (const project of names.sort()) {
    if (projectFilter !== undefined && project !== projectFilter) continue
    const holder = await readLock(cwd, project)
    if (holder !== undefined) {
      const beat = Date.parse(holder.heartbeatAt ?? holder.startedAt ?? '')
      const age = Number.isFinite(beat) ? Date.now() - beat : Number.POSITIVE_INFINITY
      const alive = holder.pid !== process.pid && isAlive(holder.pid)
      if (!alive && age >= settings.staleLockMs) {
        actions.push(`${project}：遗留锁（pid ${holder.pid}，心跳 ${holder.heartbeatAt ?? '无'}）`)
        if (mutate) {
          try {
            await rename(lockFile(cwd, project), `${lockFile(cwd, project)}.stale-${Date.now()}`)
            actions[actions.length - 1] += '，已移开'
          } catch {
            actions[actions.length - 1] += '，移开失败'
          }
        }
      }
    }
    const state = await readState(cwd, project)
    if (state === undefined) {
      // A brand-new project has no state.json yet: `project_run` creates the
      // lock first and writes state only once the pipeline starts, so reporting
      // "corrupt" here would fire on every first run and send the user chasing
      // a problem that does not exist. Only a project with prior artifacts can
      // be genuinely broken.
      const artifacts = await readdir(stateDir(cwd, project)).catch(() => [])
      const hasPriorRun = artifacts.includes(ARTIFACT.requirement) || artifacts.includes(ARTIFACT.plan)
      if (!hasPriorRun) continue
      actions.push(`${project}：state.json 缺失或损坏`)
      if (mutate) {
        const repaired = await repairState(cwd, project)
        actions[actions.length - 1] += repaired === undefined
          ? '，产物不足，无法重建'
          : `，已按产物重建为第 ${repaired.stage} 段`
      }
      continue
    }
    const open = typeof state.status === 'string' && /^(planning|building|checking)$|^(rework-\d+|checking R\d+)$/u.test(state.status)
    if (open && state.interruptedAt === undefined && !running.has(project)) {
      actions.push(`${project}：第 ${state.stage ?? '?'} 段的「${state.status}」没有收尾`)
      if (mutate) {
        await writeState(cwd, project, {
          interruptedAt: nowIso(),
          status: `${state.status}（中断）`,
        })
        actions[actions.length - 1] += '，已标记中断，可用 project_resume 续跑'
      }
    }
  }
  return actions
}

/**
 * 证据包用的单价：从价目表里取所有模型里最贵的一档。
 * 空表或写坏了就用内置兜底价——宁可估高，别估低了让人以为很便宜。
 *
 * 注意它和 estimateCost 的分工：这个只给「不知道是哪个模型」时用；
 * 知道模型名的时候要用 resolvePriceTable 里的那一档，
 * 否则实施段（flash，$0.14/$0.28）会被按最贵的 kimi 价算，虚高四倍。
 */
function priceOf(settings) {
  return worstPrice(resolvePriceTable(settings.priceTable))
}

/**
 * 各阶的 token 用量基线（单位：token）。
 *
 * 这些数字来自实测：wugan-30s-videos 那一轮实施段 114 步、260k 输出 token，
 * 加上每步都要重发的上下文，输入侧落在 400k 量级。规划只读需求书、写一份
 * 任务书，量小得多；质检要通读三份产物再逐条核，输入大、输出小。
 *
 * 刻意写死在代码里而不是配置里：它是「基线」，用户要的是开工前心里有个数，
 * 不是精确账单。真要按自己的活调，返工次数那一条才是杠杆。
 */
const STAGE_TOKEN_BASELINE = {
  2: { input: 60000, output: 12000, label: '规划' },
  3: { input: 400000, output: 150000, label: '实施' },
  4: { input: 220000, output: 30000, label: '质检' },
}

/**
 * 开工前估算这个项目大概要花多少人民币。
 *
 * 用户反复提过这个要求：「执行任务前需要估算整个流程要消耗多少人民币」。
 * 以前只有跑完的证据包里才有钱数，等于事后才知道——预算没法控。
 *
 * 口径：
 *   - 每阶用自己的模型单价（配置里真填了哪个就用哪个；没填表示继承主对话，
 *     继承时按最贵的一档估，宁高不低）；
 *   - 基线**不含返工**：先把「一次过」的账算清楚，返工另给一行「每轮多花多少」，
 *     由人自己判断要不要留余量。把返工预埋进基线会让数字虚高，看着像这活很贵；
 *   - 需求书本身要进规划段输入，一条要求约 400 token。
 *
 * @returns {{ byStage: object[], usd: number, cny: number, perRework: object, note: string }}
 */
export function estimateCost(settings, { requirements = 0, models } = {}) {
  const rate = Number.isFinite(settings.cnyRate) && settings.cnyRate > 0 ? settings.cnyRate : 7.2
  // 价目表要把「本机实际能选的模型」都包含进来：用户换任何模型都得有数。
  // models 显式传就用它，否则用启动时探测到的那份缓存。
  const effectiveModels = Array.isArray(models) ? models : detectedModelIds
  const overrides = parseOverrideTable(settings.priceTable)
  const priceFor = model => priceForModel(model, overrides)
  // 没指定模型（继承主对话）时按最贵估：不知道主对话用的是哪一个。
  const unknownModelPrice = worstPrice(resolvePriceTable(settings.priceTable, effectiveModels))

  const route = (provider, model) => {
    if (model === '') return { model: '（继承主对话）', price: unknownModelPrice, confidence: 'fallback' }
    const priced = priceFor(model)
    return { model, price: { input: priced.input, output: priced.output }, confidence: priced.confidence }
  }

  const stages = [
    { no: 2, ...STAGE_TOKEN_BASELINE[2], ...route(settings.planProvider, settings.planModel) },
    { no: 3, ...STAGE_TOKEN_BASELINE[3], ...route(settings.buildProvider, settings.buildModel) },
    { no: 4, ...STAGE_TOKEN_BASELINE[4], ...route(settings.checkProvider, settings.checkModel) },
  ]

  // 需求书本身要进规划段的输入：按用户列了几条要求加。
  stages[0].input += Math.max(0, Number(requirements) || 0) * 400

  const rows = stages.map(stage => {
    const usd = (stage.input / 1e6) * stage.price.input + (stage.output / 1e6) * stage.price.output
    return {
      no: stage.no,
      label: stage.label,
      model: stage.model,
      confidence: stage.confidence,
      priceInput: stage.price.input,
      priceOutput: stage.price.output,
      inputTokens: stage.input,
      outputTokens: stage.output,
      usd: Number(usd.toFixed(6)),
      cny: Number((usd * rate).toFixed(4)),
    }
  })

  const usd = rows.reduce((sum, row) => sum + row.usd, 0)

  // 返工一轮 = 实施 + 质检再跑一遍。单独给出来，不预埋进基线。
  const build = rows.find(row => row.no === 3)
  const check = rows.find(row => row.no === 4)
  const reworkUsd = build.usd + check.usd

  return {
    byStage: rows,
    usd: Number(usd.toFixed(6)),
    cny: Number((usd * rate).toFixed(4)),
    perRework: {
      usd: Number(reworkUsd.toFixed(6)),
      cny: Number((reworkUsd * rate).toFixed(4)),
    },
    note: '按各阶模型的单价分别估，不是拿最贵单价套所有 token。基线不含返工；实际以 state.json 里的 cost 为准。',
  }
}

/** 所有轮次实施报过或快照比对出来的文件并集，快照不可用时拿它兜底。 */
function buildSummaryFiles(attempts) {
  const set = new Set()
  for (const item of Array.isArray(attempts) ? attempts : []) {
    for (const path of Array.isArray(item?.files) ? item.files : []) {
      if (typeof path === 'string' && path !== '') set.add(path)
    }
  }
  return [...set]
}
async function readArtifact(cwd, project, fileName) {
  try {
    return await readFile(join(stateDir(cwd, project), fileName), 'utf8')
  } catch {
    return undefined
  }
}

// ── 断言执行器 ──────────────────────────────────────────────────
//
// 质检以前只说「我核过了」。这一节让它自己跑命令：Requirement.md 的 YAML
// 前置块里，每条要求可以带一条 check，退出码就是判据。
//
// 分工定死：模型解释结果，命令产出结果。命令说不过，模型说过了也不算数；
// 要求没写 check，那一条就只能记 unverified，不能算 PASS——这是这一节存在的
// 全部理由，破了这条就等于回到原来那套。

/** 默认白名单。配置只能往上加：能删的话「判据」就又能被配置关掉了。 */
const DEFAULT_ALLOWED_COMMANDS = ['node', 'npm', 'pnpm', 'python', 'pytest', 'git', 'cargo', 'go', 'dotnet']

/** 单条 check 的默认超时，以及断言输出留多长的尾巴。 */
const DEFAULT_CHECK_TIMEOUT_MS = 120000
const DEFAULT_CHECK_TAIL_CHARS = 8000

/**
 * 「命令不存在」超过这个条数就整组退成 unverified。
 * 连着五条都 ENOENT，说明这台机器没装那套工具链，不是这次实现写错了；
 * 硬判 FAIL 会把环境问题记成代码问题，返工几轮也修不好。
 */
const CHECK_MISSING_BINARY_LIMIT = 5

/**
 * 拆文件头那段 YAML 前置块。
 *
 * 手写行解析，不引 YAML 库：这一块只放 checks，格式由我们自己定，
 * 引一个库换来的「通用」在这里没有用。
 */
function splitFrontMatter(text) {
  if (typeof text !== 'string') return { front: '', body: '' }
  const trimmed = text.replace(/^\uFEFF/u, '')
  if (!trimmed.startsWith('---')) return { front: '', body: trimmed }
  const firstBreak = trimmed.indexOf('\n')
  if (firstBreak === -1) return { front: '', body: trimmed }
  const end = trimmed.indexOf('\n---', firstBreak)
  if (end === -1) return { front: '', body: trimmed }
  return {
    front: trimmed.slice(firstBreak + 1, end),
    body: trimmed.slice(end + 4).replace(/^\n+/u, ''),
  }
}

/** YAML 标量还原：双引号走 JSON 转义，单引号按 YAML 规矩去掉一层。 */
function unquoteScalar(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    try {
      return String(JSON.parse(text))
    } catch {
      return text.slice(1, -1)
    }
  }
  if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) return text.slice(1, -1)
  return text
}

/** 写回去时的标量引法。空串写成 ''，其余一律 JSON 双引号——YAML 认这一套。 */
function quoteScalar(value) {
  const text = typeof value === 'string' ? value : String(value ?? '')
  return text === '' ? "''" : JSON.stringify(text)
}

/**
 * 把 Requirement.md 的前置块读成 [{ req, cmd, expectExit }]。
 *
 * 只认 checks: 下面那几行，别的一概不碰：前置块以后还要放别的东西，
 * 见什么认什么都收进来，迟早会把散文当成命令跑。
 */
export function parseRequirementChecks(text) {
  const { front } = splitFrontMatter(text)
  if (front === '') return []
  const entries = []
  let inChecks = false
  let current
  for (const rawLine of front.split(/\r?\n/u)) {
    const line = rawLine.replace(/\s+$/u, '')
    if (/^checks\s*:\s*$/u.test(line)) {
      inChecks = true
      continue
    }
    // 顶格的非空行意味着 checks 这一段结束了。
    if (inChecks && /^\S/u.test(line)) {
      inChecks = false
      current = undefined
    }
    if (!inChecks) continue
    const reqMatch = /^\s*-\s*req\s*:\s*(\d+)\s*$/u.exec(line)
    if (reqMatch !== null) {
      current = { req: Number(reqMatch[1]), cmd: '', expectExit: 0 }
      entries.push(current)
      continue
    }
    if (current === undefined) continue
    const cmdMatch = /^\s+cmd\s*:\s*(.*)$/u.exec(line)
    if (cmdMatch !== null) {
      current.cmd = unquoteScalar(cmdMatch[1])
      continue
    }
    const exitMatch = /^\s+exit\s*:\s*(-?\d+)\s*$/u.exec(line)
    if (exitMatch !== null) current.expectExit = Number(exitMatch[1])
  }
  return entries
}

/** 反过来：把断言表写成一段前置块。cmd 为空表示这条要求没定义判据。 */
export function renderRequirementChecks(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return ''
  const lines = ['---', 'checks:']
  for (const entry of entries) {
    lines.push(`  - req: ${entry.req}`)
    lines.push(`    cmd: ${quoteScalar(entry.cmd ?? '')}`)
    lines.push(`    exit: ${Number.isInteger(entry.expectExit) ? entry.expectExit : 0}`)
  }
  lines.push('---')
  return lines.join('\n')
}

/**
 * 判据指纹：req / 命令 / 期望退出码三样的 sha256。
 *
 * 只覆盖判据本身，不覆盖要求正文——文案改写不是作弊，改判据才是。
 * 顺序也算在内：把两条命令对调，跑起来结果就变了。
 *
 * 使用固定字段顺序的 JSON（req、cmd、expectedExit，按原顺序排列）作为输入，
 * sha256 输出小写十六进制。
 */
export function requirementFingerprint(entries) {
  const list = Array.isArray(entries) ? entries : []
  const canonical = JSON.stringify(
    list.map(entry => ({
      req: Number.isInteger(entry.req) ? entry.req : 0,
      cmd: typeof entry.cmd === 'string' ? entry.cmd : '',
      expectedExit: Number.isInteger(entry.expectExit) ? entry.expectExit : 0,
    })),
  )
  return createHash('sha256').update(canonical, 'utf8').digest('hex')
}

/** 命令名归一：取 basename、小写、去掉 Windows 的扩展名。 */
function commandNameOf(token) {
  const base = basename(String(token ?? '').trim()).toLowerCase()
  return base.replace(/\.(exe|cmd|bat|ps1)$/u, '')
}

/**
 * 解释器「按代码跑」的开关。
 *
 * 这条界线要划清楚，别把它当安全沙箱——它不是。
 *
 * 白名单能挡的是**手滑**：`rm -rf`、`curl ... | sh`、`ssh` 这种东西
 * 不该出现在一条「验证我这次改动」的判据里，看见就拦，让人回来改。
 *
 * 白名单挡不住的是**刻意**：`node -e`、`python -c` 是写轻量判据的常见写法
 * （`node -e "require('assert')..."`），一律拦掉等于把正常用法砍了。
 * 想刻意做坏事的人另有的是工具，不会特意绕经判据这条路。
 *
 * 所以默认放行 eval 类开关，`checkStrictEval: true` 时才拦。
 */
const CODE_ESCAPE_FLAGS = {
  node: ['-e', '--eval', '-p', '--print', '--experimental-loader', '--loader'],
  python: ['-c'],
  python3: ['-c'],
  // 包运行器后面跟的是另一条命令，本身就是「绕过白名单去跑别的包」
  npm: ['exec', 'x'],
  pnpm: ['exec', 'dlx'],
}

/**
 * 严格模式下才拦的那几个（默认放行）。
 *
 * 分开放是为了让 checkStrictEval 只影响这些：包运行器和 git 挂命令
 * 不管严格不严格都该拦，那是真的绕过白名单，不是正常用法。
 */
const STRICT_ONLY_FLAGS = new Set(['node', 'python', 'python3'])

/**
 * npm / pnpm 的子命令里，哪几个本质上是「再起一个任意解释器」。
 *
 * `npm exec -- node -e "..."` 和直接 `node -e` 没有区别，所以 subshell 也要看。
 */
const PACKAGE_RUNNERS = new Set(['exec', 'x', 'dlx'])

/**
 * git 的 `-c` 里，哪些键能把任意命令挂到 git 上执行。
 *
 * `git -c core.autocrlf=false status` 是日常写法，不该拦；
 * `git -c core.pager=sh` 则等于让 git 替你起 shell。只拦后者这类。
 */
const GIT_DANGEROUS_CONFIG = /^(core\.(pager|editor|hooksPath|sshCommand|askpass|fsmonitor)|diff\.(external|textconv)|credential\.helper|filter\.|.*\.command$)/iu

/**
 * 这条命令有没有借解释器开关逃出白名单。
 *
 * @param strictEval true 时连 node -e / python -c 一起拦
 * @returns {{escaped:false} | {escaped:true, reason:string}}
 */
export function checkCodeEscape(name, args, strictEval = false) {
  const direct = CODE_ESCAPE_FLAGS[name]
  if (Array.isArray(direct) && direct.length > 0) {
    // 严格模式下才管 eval 类开关；包运行器不受这个开关影响。
    const enforced = strictEval || !STRICT_ONLY_FLAGS.has(name)
    if (enforced) {
      for (const arg of args) {
        // `--eval=code` 这样的写法也要认
        const head = arg.split('=')[0]
        if (direct.includes(arg) || direct.includes(head)) {
          return {
            escaped: true,
            reason: strictEval
              ? `${name} ${head} 等于直接执行一段代码（checkStrictEval 已开启，这类调用一律拒）`
              : `${name} ${head} 会再起一个解释器，等于绕过白名单`,
          }
        }
      }
    }
  }
  // git -c key=value：只有那几个能把命令挂上去的键才拦。
  if (name === 'git') {
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] !== '-c') continue
      const assignment = args[i + 1] ?? ''
      const key = assignment.split('=')[0].trim()
      if (GIT_DANGEROUS_CONFIG.test(key)) {
        return { escaped: true, reason: `git -c ${key} 会把任意命令挂到 git 上执行，换成不带这条配置的写法` }
      }
    }
  }
  // 包运行器：npm exec / pnpm dlx 后面跟的其实是另一条命令，递归看一眼。
  if (PACKAGE_RUNNERS.has(name) && args.length > 0) {
    const sub = args.find(arg => !arg.startsWith('-'))
    if (sub !== undefined) {
      const subName = commandNameOf(sub)
      if (PACKAGE_RUNNERS.has(subName) || (CODE_ESCAPE_FLAGS[subName] ?? []).length > 0) {
        return { escaped: true, reason: `${name} ${sub} 会再起一个解释器，等于绕过白名单` }
      }
    }
  }
  return { escaped: false }
}

/** 生效的白名单 = 写死的 9 类 + 配置里加的，去掉空串和重复。 */
export function allowedCommandsOf(settings) {
  const extra = typeof settings?.checkAllowedCommands === 'string' ? settings.checkAllowedCommands : ''
  const names = [...DEFAULT_ALLOWED_COMMANDS, ...extra.split(/[,\s]+/u)]
    .map(commandNameOf)
    .filter(name => name !== '')
  return [...new Set(names)]
}

/**
 * 按 shell 的习惯切命令，但不交给 shell 执行。
 *
 * 切是为了拿首 token 去比白名单、把剩下的当参数传给 execFile。
 * execFile 不走 shell，所以 `;` `|` `&&` 都不会被解释——它们只会变成
 * 传给程序的普通字符串参数。这是「白名单」能立得住的物理前提。
 */
export function tokenizeCommand(cmd) {
  const text = typeof cmd === 'string' ? cmd : ''
  const tokens = []
  let current = ''
  let quote = ''
  let started = false
  for (const ch of text) {
    if (quote !== '') {
      if (ch === quote) {
        quote = ''
        continue
      }
      current += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      started = true
      continue
    }
    if (/\s/u.test(ch)) {
      if (started) {
        tokens.push(current)
        current = ''
        started = false
      }
      continue
    }
    current += ch
    started = true
  }
  if (started) tokens.push(current)
  return tokens
}

/**
 * 一条命令能不能跑。拒绝理由要写清楚是哪一条规则拦的，否则人只看到一句
 * 「没跑」，会以为插件坏了。
 */
export function checkDenial(cmd, allowed, options = {}) {
  const list = Array.isArray(allowed) ? allowed : DEFAULT_ALLOWED_COMMANDS
  if (typeof cmd !== 'string' || cmd.trim() === '') return { denied: true, reason: 'check 是空的' }
  const tokens = tokenizeCommand(cmd)
  const name = commandNameOf(tokens[0] ?? '')
  if (name === '') return { denied: true, reason: '认不出命令名' }
  if (!list.includes(name)) {
    return { denied: true, reason: `命令 ${name} 不在白名单里（只放行 ${list.join(' / ')}）` }
  }
  const args = tokens.slice(1)
  // 名字在白名单里还有几种绕过路子（npm exec / pnpm dlx / git -c 挂命令）。
  // eval 类开关默认放行——那是写轻量判据的正常写法，见 CODE_ESCAPE_FLAGS 的说明。
  const escape = checkCodeEscape(name, args, options.strictEval === true)
  if (escape.escaped) return { denied: true, reason: escape.reason }
  return { denied: false, name, file: tokens[0], args }
}

/** 输出只留尾巴。stdout 大的时候前面几千行是噪音，报错在最后几行。 */
function tailOf(text, limit) {
  const value = typeof text === 'string' ? text : ''
  const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : DEFAULT_CHECK_TAIL_CHARS
  return value.length <= max ? value : value.slice(value.length - max)
}

/**
 * 在 Windows 上把 `npm` / `pnpm` / `npx` 这类名字解析成能真正被 execFile 启动的东西。
 *
 * 问题：Windows 上 npm 装的是一个 `npm.cmd`（批处理垫片），没有 `npm.exe`。
 * `execFile('npm', ...)` 不会做 PATHEXT 扩展，直接 ENOENT——于是 `npm test`
 * 这种最常见的判据被记成「命令不存在」，而不是「测试没过」。这两件事在
 * 质检里的含义完全不同：一个该改代码，一个该改环境。
 *
 * 解法：`.cmd` / `.bat` 必须先经 cmd.exe 才能执行（Node 自 18.20 起出于安全
 * 默认拒绝直接 spawn 批处理）。
 *
 * **引号这条路走不通**：试过 `cmd /c "路径" "参数"`，路径里带中文或空格时
 * cmd 的引号剥离规则会把整串拆坏（实测 "D:\新建文件夹 (4)\npm.cmd" 被拆成
 * 两段报「不是内部或外部命令」）。所以改成「写一个临时 .bat，把命令原样放进去，
 * 再执行那个 bat」——批处理文件内部不经过 cmd 的命令行解析，中文路径和参数
 * 都能原样保留，跑完删掉。
 *
 * 只对 Windows 生效，别的平台原样返回。
 *
 * @returns {{file:string, args:string[], viaCmd:boolean, resolved:string, cleanup?:()=>void}}
 */
export function resolveWindowsCommand(file, args) {
  const list = Array.isArray(args) ? args : []
  if (process.platform !== 'win32') return { file, args: list, viaCmd: false, resolved: file }

  const lower = String(file).toLowerCase()
  const isBatch = lower.endsWith('.cmd') || lower.endsWith('.bat')

  let resolved = file
  if (!isBatch) {
    const found = whichSync(file)
    if (found === undefined) return { file, args: list, viaCmd: false, resolved: file }
    resolved = found
    const foundLower = found.toLowerCase()
    if (!foundLower.endsWith('.cmd') && !foundLower.endsWith('.bat')) {
      // 找到的是 .exe，直接跑，不用过 cmd
      return { file: found, args: list, viaCmd: false, resolved: found }
    }
  }

  // 写一个临时 bat：把路径和参数原样写进去。
  //
  // 编码是个坑：cmd.exe 默认按系统 ANSI 代码页（简中 Windows 是 GBK/936）读
  // 批处理，写 UTF-8 会让中文路径变成乱码，写 ascii 会丢字。这里用
  // `chcp 65001` 把控制台切到 UTF-8，再以 UTF-8 写文件——这样中文、emoji
  // 路径都不受系统代码页影响。切代码页只影响这个 bat 自己的进程，不外溢。
  let batPath
  try {
    batPath = join(tmpdir(), `pf-run-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.bat`)
    const quotedArgs = list.map(part => `"${String(part).replace(/"/gu, '""')}"`).join(' ')
    const body = [
      '@echo off',
      'chcp 65001 >nul 2>&1',
      `"${resolved}"${quotedArgs === '' ? '' : ` ${quotedArgs}`}`,
      'exit /b %ERRORLEVEL%',
    ].join('\r\n')
    writeFileSync(batPath, `${body}\r\n`, 'utf8')
  } catch {
    // 写不出临时文件就退回直连，至少 exe 类命令不受影响
    return { file: resolved, args: list, viaCmd: false, resolved }
  }

  return {
    file: process.env.ComSpec ?? 'cmd.exe',
    args: ['/d', '/s', '/c', batPath],
    viaCmd: true,
    resolved,
    cleanup: () => {
      try { rmSync(batPath, { force: true }) } catch { /* 删不掉就算了，在系统临时目录里 */ }
    },
  }
}

/**
 * 按 PATHEXT 找可执行文件。只用 node:path / node:fs，不引依赖。
 *
 * Windows 的查找顺序和 cmd 一致：当前目录 → PATH 每一项，每个目录里试
 * .COM/.EXE/.BAT/.CMD（PATHEXT 的顺序）。
 */
function whichSync(name) {
  if (typeof name !== 'string' || name === '') return undefined
  if (isAbsolute(name)) return existsSync(name) ? name : undefined

  const exts = (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(e => e !== '')
  // 名字本身已经带扩展名就只试那一个
  const hasExt = exts.some(ext => name.toLowerCase().endsWith(ext.toLowerCase()))
  const candidates = hasExt ? [name] : exts.map(ext => `${name}${ext.toLowerCase()}`)

  const dirs = [process.cwd(), ...(process.env.PATH ?? '').split(';').filter(d => d !== '')]
  for (const dir of dirs) {
    for (const candidate of candidates) {
      const full = join(dir, candidate)
      try {
        if (existsSync(full)) return full
      } catch {
        // 这个目录不可访问，试下一个
      }
    }
  }
  return undefined
}

/**
 * 真正起进程。默认实现走 execFile：不走 shell，超时用 SIGKILL 收掉，
 * 拿不到可执行文件时按 127 记（和 shell 的规矩一致）。
 *
 * Windows 上的 npm/pnpm/npx 是 .cmd 垫片，要经 cmd.exe——见 resolveWindowsCommand。
 * 那条路径仍然只执行白名单放行的那一条命令：参数在进 cmd 之前已经被逐条
 * 引号包住，而白名单在更早的 checkDenial 里已经卡过命令名。
 */
function defaultSpawnCheck({ file, args, cwd, timeoutMs, env }) {
  const resolved = resolveWindowsCommand(file, args)
  return new Promise(resolve => {
    execFile(resolved.file, resolved.args, {
      cwd,
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
      ...(env === undefined ? {} : { env }),
    }, (error, stdout, stderr) => {
      // 临时 bat 用完就删，别在系统临时目录里攒
      if (typeof resolved.cleanup === 'function') resolved.cleanup()
      const output = `${stdout ?? ''}${stderr ?? ''}`
      if (error === null || error === undefined) {
        resolve({ exit: 0, output })
        return
      }
      if (error.code === 'ENOENT') {
        // 说清「找的是哪个文件」：Windows 上常见的坑是 npm 装成了 npm.cmd，
        // 只报一句「命令不存在」会让人去重装，实际是路径没解析到。
        resolve({
          exit: 127,
          output: `${output}${error.message}`,
          missing: true,
          ...(resolved.resolved !== file ? { triedPath: resolved.resolved } : {}),
        })
        return
      }
      const timedOut = error.killed === true || (error.signal !== undefined && error.signal !== null)
      // 超时一律记 124（和 shell timeout 命令一致），不用内核信号码。
      if (timedOut) {
        resolve({ exit: 124, output, timedOut: true })
        return
      }
      if (typeof error.code === 'number') {
        resolve({ exit: error.code, output })
        return
      }
      resolve({ exit: 1, output: `${output}${error.message}` })
    })
  })
}

/**
 * 串行跑全部 check，返回 assertions[]。
 *
 * 串行是有意的：同一项目不会同时跑两轮，但这些命令可能抢同一个端口、
 * 同一份构建产物，并发跑等于自己给自己制造不确定性。
 */
export async function runRequirementChecks(options) {
  const {
    entries = [],
    cwd,
    allowed = DEFAULT_ALLOWED_COMMANDS,
    strictEval = false,
    timeoutMs = DEFAULT_CHECK_TIMEOUT_MS,
    tailChars = DEFAULT_CHECK_TAIL_CHARS,
    env,
    spawnCheck = defaultSpawnCheck,
  } = options ?? {}
  const assertions = []
  for (const entry of Array.isArray(entries) ? entries : []) {
    const req = Number.isInteger(entry?.req) ? entry.req : assertions.length + 1
    const cmd = typeof entry?.cmd === 'string' ? entry.cmd.trim() : ''
    if (cmd === '') {
      assertions.push({ req, cmd: null, exit: null, durationMs: 0, stdoutTail: '', status: 'unverified' })
      continue
    }
    const denial = checkDenial(cmd, allowed, { strictEval })
    if (denial.denied === true) {
      assertions.push({
        req,
        cmd,
        exit: 126,
        durationMs: 0,
        stdoutTail: `白名单拒绝：${denial.reason}`,
        status: 'denied',
        denied: true,
      })
      continue
    }
    const startedAt = Date.now()
    let run
    try {
      run = await spawnCheck({ file: denial.file, args: denial.args, cwd, timeoutMs, env })
    } catch (error) {
      run = { exit: 1, output: messageOf(error) }
    }
    const durationMs = Date.now() - startedAt
    const expectExit = Number.isInteger(entry?.expectExit) ? entry.expectExit : 0
    const status = run.timedOut === true
      ? 'fail'
      : run.missing === true
        ? 'missing'
        : run.exit === expectExit ? 'pass' : 'fail'
    assertions.push({
      req,
      cmd,
      exit: run.exit ?? null,
      durationMs,
      stdoutTail: tailOf(run.output ?? '', tailChars),
      status,
      ...(run.timedOut === true ? { timeout: true } : {}),
      ...(expectExit === 0 ? {} : { expectExit }),
    })
  }
  const missing = assertions.filter(item => item.status === 'missing')
  const degrade = missing.length > CHECK_MISSING_BINARY_LIMIT
  for (const item of assertions) {
    if (item.status !== 'missing') continue
    // 环境里没有这条命令：少数几条按 FAIL 记（应该是这次实现要用的工具），
    // 成片缺失按 unverified 记（更像是这台机器没装）。
    item.status = degrade ? 'unverified' : 'fail'
  }
  return assertions
}

/**
 * 判据到底有没有启用：至少有一条要求真写了 check。
 *
 * 一条都没有的时候走老路——不能因为「第 1 阶没给判据」就把每个项目都判死，
 * 那等于把流程关了。混着写（有的有 check、有的没有）才算启用，那种情况下
 * 没 check 的那几条是 unverified，不能跟着一起 PASS。
 */
export function criteriaInPlay(assertions) {
  const list = Array.isArray(assertions) ? assertions : []
  return list.some(item => item.status !== 'unverified')
}

/**
 * 把 assertions 折成一个判据结论。
 *
 * FAIL     —— 有命令跑了但没过，或者被白名单拒了。这一轮不许 PASS。
 * UNVERIFIED —— 有要求压根没有 check。也不许 PASS：判不了不等于判过了。
 * PASS     —— 每条要求都有 check 且都过了。
 */
export function gateAssertions(assertions, requirementCount) {
  const list = Array.isArray(assertions) ? assertions : []
  const failed = list.filter(item => item.status === 'fail' || item.status === 'denied')
  const unverified = list.filter(item => item.status === 'unverified')
  const passed = list.filter(item => item.status === 'pass')
  const covered = new Set(list.map(item => item.req))
  const total = Number.isInteger(requirementCount) && requirementCount > 0 ? requirementCount : covered.size
  const uncovered = []
  for (let index = 1; index <= total; index += 1) if (!covered.has(index)) uncovered.push(index)
  const verdict = failed.length > 0 ? 'FAIL' : (unverified.length > 0 || uncovered.length > 0) ? 'UNVERIFIED' : 'PASS'
  return {
    verdict,
    failed,
    unverified,
    passed,
    uncovered,
    total,
    checked: list.length,
  }
}

/** 给质检看的断言摘要：跑过什么、退出码多少、尾巴里写了什么。 */
export function describeAssertions(gate) {
  if (gate === undefined || gate === null) return ''
  const lines = [
    '## 插件自己跑过的断言（这部分不是模型判断，是命令的退出码）',
    '',
    `结论：${gate.verdict}｜共 ${gate.total} 条要求，有判据 ${gate.checked} 条，过 ${gate.passed.length} 条，`
      + `未过 ${gate.failed.length} 条，判不了 ${gate.unverified.length + gate.uncovered.length} 条`,
  ]
  if (gate.checked === 0) {
    lines.push('', '这次一条 check 都没有：所有要求都是 unverified，按规矩不能算 PASS。')
    return lines.join('\n')
  }
  for (const item of gate.failed) {
    lines.push('', `- 第 ${item.req} 条：${item.cmd}`, `  退出码 ${item.exit ?? '?'}，用时 ${item.durationMs}ms`)
    if (item.timeout === true) lines.push('  超时被收掉（timeout: true）')
    const tail = String(item.stdoutTail ?? '').trim()
    if (tail !== '') lines.push('  输出的尾巴：', '  ```', ...tail.split(/\r?\n/u).slice(-15).map(line => `  ${line}`), '  ```')
  }
  for (const item of gate.unverified) {
    lines.push('', `- 第 ${item.req} 条：没有 check，判不了（unverified）`)
  }
  return lines.join('\n')
}

/**
 * 把 assertions 写成 QA_Report.md 的前置块。
 *
 * 正文还是给人看的散文，机器要的这几个字段进前置块：
 * 报告以后要被第 3 阶、被证据包、被状态栏读，各读各的，别互相猜格式。
 */
export function renderAssertionsBlock(assertions, meta = {}) {
  const lines = ['---']
  if (typeof meta.verdict === 'string' && meta.verdict !== '') lines.push(`verdict: ${quoteScalar(meta.verdict)}`)
  if (Number.isInteger(meta.round)) lines.push(`round: ${meta.round}`)
  lines.push(...assertionFrontLines(assertions))
  lines.push('---')
  return lines.join('\n')
}

/**
 * 报告的前置块：verdict / round / issues / assertions 四段。
 *
 * issues 放前面是有意的：返工看的是它，质检报告的第一屏就该是待办。
 * assertions 是命令跑出来的事实，排在后面当证据。
 */
export function renderQaFrontMatter(meta = {}) {
  const lines = ['---']
  if (typeof meta.verdict === 'string' && meta.verdict !== '') lines.push(`verdict: ${quoteScalar(meta.verdict)}`)
  if (Number.isInteger(meta.round)) lines.push(`round: ${meta.round}`)
  const issues = Array.isArray(meta.issues) ? meta.issues : []
  if (issues.length === 0) {
    lines.push('issues: []')
  } else {
    lines.push('issues:')
    for (const issue of issues) lines.push(...issueLines(issue))
  }
  lines.push(...assertionFrontLines(meta.assertions))
  lines.push('---')
  return lines.join('\n')
}

/** 断言那一段的 YAML 行，两处写报告共用一个实现。 */
function assertionFrontLines(assertions) {
  const list = Array.isArray(assertions) ? assertions : []
  if (list.length === 0) return ['assertions: []']
  const lines = ['assertions:']
  for (const item of list) {
    lines.push(`  - req: ${Number.isInteger(item.req) ? item.req : 0}`)
    lines.push(`    cmd: ${!item.cmd && item.cmd !== 0 ? "''" : quoteScalar(String(item.cmd))}`)
    lines.push(`    exit: ${typeof item.exit === 'number' ? item.exit : 'null'}`)
    lines.push(`    durationMs: ${Number.isInteger(item.durationMs) ? item.durationMs : 0}`)
    lines.push(`    status: ${item.status ?? 'unknown'}`)
    if (item.timeout === true) lines.push('    timeout: true')
    if (item.denied === true) lines.push('    denied: true')
    const tail = String(item.stdoutTail ?? '')
    if (tail === '') {
      lines.push("    stdoutTail: ''")
    } else {
      lines.push('    stdoutTail: |')
      for (const line of tail.split(/\r?\n/u)) lines.push(`      ${line}`)
    }
  }
  return lines
}

/**
 * 从 requirements 生成断言表：一条要求一行，cmd 为空就是「没定义判据」。
 *
 * check 可以从两个地方来：
 *   1. project_run 的 checks 参数（更结构化，req 用 1 起的序号）
 *   2. 要求文本里自带的一行 `check: ...`（人或后来的模型直接改 Requirement.md）
 */
export function buildCheckEntries(requirements, checks) {
  const list = Array.isArray(requirements) ? requirements : []
  const extra = Array.isArray(checks) ? checks : []
  return list.map((line, index) => {
    const text = typeof line === 'string' ? line : String(line ?? '')
    const inline = /(?:\r?\n|\s*\|\|\s*)\s*check\s*:\s*([\s\S]+)$/u.exec(text)
    const fromList = extra.find(item => item !== null && typeof item === 'object' && Number(item.req) === index + 1)
    const listed = fromList !== undefined && typeof fromList.check === 'string' && fromList.check.trim() !== ''
      ? fromList.check.trim()
      : ''
    const cmd = listed !== '' ? listed : inline === null ? '' : inline[1].trim()
    // checks 列表中 exit 等价于 checkExit：两个字段都接收，checkExit 优先，缺省均为 0
    const rawExit = fromList !== undefined
      ? (Number.isInteger(Number(fromList.checkExit)) ? fromList.checkExit : (Number.isInteger(Number(fromList.exit)) ? fromList.exit : undefined))
      : undefined
    const expectExit = Number.isInteger(Number(rawExit)) ? Number(rawExit) : 0
    return { req: index + 1, cmd, expectExit }
  })
}

/** 要求正文里那行 `check:` 去掉，正文只留人看的话。 */
export function stripInlineCheck(line) {
  const text = typeof line === 'string' ? line : String(line ?? '')
  return text.replace(/(?:\r?\n|\s*\|\|\s*)\s*check\s*:\s*[\s\S]+$/u, '').trim()
}

/**
 * 把当前判据的指纹落盘。
 *
 * 只在第 2 阶入口调一次——写在这儿而不是第 4 阶开头，是因为这里才是
 * 「判据定稿」的那一刻：规划还没跑，实施还没动，任何人都还没机会改它。
 */
async function saveRequirementFingerprint(cwd, project) {
  const text = await readArtifact(cwd, project, ARTIFACT.requirement) ?? ''
  const digest = requirementFingerprint(parseRequirementChecks(text))
  await saveArtifact(cwd, project, ARTIFACT.requirementHash, digest)
  return digest
}

/** 读回第 2 阶记下的指纹。没有就是空串：老项目、或者第 2 阶没跑过。 */
async function readRequirementFingerprint(cwd, project) {
  const text = await readArtifact(cwd, project, ARTIFACT.requirementHash)
  return typeof text === 'string' ? text.trim() : ''
}

// ── 问题级闭环 ──────────────────────────────────────────────────
//
// 返工的旧判据是「质检判了 FAIL 就再来一轮」。它有两个毛病：一是一条模糊的
// FAIL 也能烧掉一整轮，二是第二轮没人记得第一轮那几条到底修了没有——报告
// 每轮重写，问题没有身份。
//
// 这一节给问题发编号：Q-001 一旦发出去，跨轮就是它。返工只看「还有几条没闭环」，
// 不看模型那句话是 PASS 还是 FAIL。

const SEVERITIES = ['P0', 'P1', 'P2']

/** 一轮最多认真处理这么多条。超出来的先搁着，别让一次报告把返工预算用光。 */
const ISSUE_LIMIT = 50

/** 一处空白差异不该让同一条问题换个身份。 */
function normalizeIssueText(value) {
  return String(value ?? '').replace(/\s+/gu, ' ').trim()
}

/**
 * 认「同一条问题」用的键：位置 + 说法。
 *
 * 不含严重级——模型这轮写 P1、下轮写 P0 是常事，那不该变成两个问题；
 * 也不含证据和检测方式——那些是随轮次变的描述，不是身份。
 */
export function issueKeyOf(issue) {
  const loc = normalizeIssueText(issue?.location).toLowerCase().replace(/^\.\//u, '')
  const claim = normalizeIssueText(issue?.claim).toLowerCase()
    .replace(/[，。；：、,.;:!?！？"'“”‘’（）()]/gu, '')
  return `${loc}\u0000${claim}`
}

/** 前端模型交上来的东西可能是任何形状，先规整成固定的八个字段里的六个。 */
export function normalizeIncomingIssues(raw) {
  const list = Array.isArray(raw) ? raw : []
  const out = []
  for (const item of list) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const severity = normalizeIssueText(item.severity).toUpperCase()
    const issue = {
      severity: SEVERITIES.includes(severity) ? severity : 'P1',
      location: normalizeIssueText(item.location),
      claim: normalizeIssueText(item.claim),
      evidence: normalizeIssueText(item.evidence),
      detect: normalizeIssueText(item.detect),
      pass: normalizeIssueText(item.pass),
      resolved: item.resolved === true,
    }
    if (issue.claim === '' && issue.location === '') continue
    out.push(issue)
  }
  return out
}

/**
 * 从 QA_Report.md 的前置块里把 assertions 读回来。
 *
 * 和 parseIssueBlock 一个路子：只认 assertions: 那一段，别的不碰。
 * 面板要显示「哪条命令挂了、退出码多少」，光一个 fail 计数说不出事。
 *
 * stdoutTail 是 `|` 块，可能是好几行，这里不读内容——面板只显示有没有输出、
 * 失败时给个入口让人去看原文件。把整段 stdout 塞进面板反而没法看。
 */
export function parseAssertionBlock(text) {
  const { front } = splitFrontMatter(text)
  if (front === '') return []
  const rows = []
  let inBlock = false
  let current
  for (const rawLine of front.split(/\r?\n/u)) {
    const line = rawLine.replace(/\s+$/u, '')
    if (/^assertions\s*:\s*(\[\])?\s*$/u.test(line)) {
      inBlock = true
      continue
    }
    // 顶格的非空行意味着这一段结束了。
    if (inBlock && /^[A-Za-z_]\w*\s*:/u.test(line)) {
      inBlock = false
      current = undefined
    }
    if (!inBlock) continue
    const start = /^\s*-\s*req\s*:\s*(.+)$/u.exec(line)
    if (start !== null) {
      const req = Number.parseInt(unquoteScalar(start[1]), 10)
      current = { req: Number.isInteger(req) ? req : rows.length + 1 }
      rows.push(current)
      continue
    }
    if (current === undefined) continue
    const field = /^\s+(cmd|exit|durationMs|status)\s*:\s*(.*)$/u.exec(line)
    if (field === null) continue
    const [, key, rawValue] = field
    const value = unquoteScalar(rawValue)
    if (key === 'cmd') current.cmd = value
    else if (key === 'status') current.status = value
    else {
      const num = Number.parseInt(value, 10)
      current[key] = Number.isInteger(num) ? num : null
    }
  }
  return rows
}

/**
 * 从 QA_Report.md 的前置块里把 issues 读回来。
 *
 * 读回来是为了「上一轮那条」还认得出来：跨轮的 id、closed 不许复活、
 * 同区段重开，全都建立在这份读得回来的基础上。
 */
export function parseIssueBlock(text) {
  const { front } = splitFrontMatter(text)
  if (front === '') return []
  const issues = []
  let inIssues = false
  let current
  for (const rawLine of front.split(/\r?\n/u)) {
    const line = rawLine.replace(/\s+$/u, '')
    if (/^issues\s*:\s*(\[\])?\s*$/u.test(line)) {
      inIssues = true
      continue
    }
    if (inIssues && /^[A-Za-z_]\w*\s*:/u.test(line)) {
      inIssues = false
      current = undefined
    }
    if (!inIssues) continue
    const start = /^\s*-\s*id\s*:\s*(.*)$/u.exec(line)
    if (start !== null) {
      current = { id: unquoteScalar(start[1]) }
      issues.push(current)
      continue
    }
    if (current === undefined) continue
    const field = /^\s+(severity|location|claim|evidence|detect|pass|status|note)\s*:\s*(.*)$/u.exec(line)
    if (field === null) {
      const rounds = /^\s+rounds\s*:\s*(\d+)\s*$/u.exec(line)
      if (rounds !== null && current !== undefined) current.roundsOpen = Number(rounds[1])
      continue
    }
    current[field[1]] = unquoteScalar(field[2])
  }
  return issues.filter(item => typeof item.id === 'string' && item.id !== '')
}

/** 一条 issue 写成 YAML 行。文字里的换行交给 JSON 转义，读回来还是原文。 */
function issueLines(issue) {
  const lines = [
    `  - id: ${quoteScalar(issue.id)}`,
    `    severity: ${quoteScalar(issue.severity)}`,
    `    location: ${quoteScalar(issue.location)}`,
    `    claim: ${quoteScalar(issue.claim)}`,
    `    evidence: ${quoteScalar(issue.evidence)}`,
    `    detect: ${quoteScalar(issue.detect)}`,
    `    pass: ${quoteScalar(issue.pass)}`,
    `    status: ${quoteScalar(issue.status)}`,
  ]
  if (typeof issue.note === 'string' && issue.note !== '') lines.push(`    note: ${quoteScalar(issue.note)}`)
  // 连续几轮没闭环。用来触发「别再无脑返工了」的那道闸，
  // 和 maxRework 不是一回事：maxRework 数的是整轮，这个数的是同一条问题。
  if (Number.isInteger(issue.roundsOpen) && issue.roundsOpen > 0) lines.push(`    rounds: ${issue.roundsOpen}`)
  return lines
}

/**
 * 把这一轮的模型意见并进上一轮的台账。
 *
 * 规则（每一条都对应一个具体的翻车现场）：
 *   - 认得出是同一条 → 沿用原 id，不新发号
 *   - 上一轮 closed 的，模型这轮又提，只有在 diff 真碰了同一文件同一区段时
 *     才算 reopened；否则忽略——不然「修好的」会被一句模糊重述反复翻案
 *   - 上一轮 open 的，这轮模型没提到 → 保持 open。没提到不等于修好了
 *   - detect / pass 缺一个 → invalid：这条问题没法验，整轮按 FAIL 处理
 *   - 模型明写 resolved: true → closed
 */
export function mergeIssueRounds(previous, incoming, diffText) {
  const prev = Array.isArray(previous) ? previous : []
  const next = Array.isArray(incoming) ? incoming : []
  let maxIndex = 0
  for (const item of prev) {
    const match = /^Q-(\d+)$/u.exec(String(item?.id ?? ''))
    if (match !== null) maxIndex = Math.max(maxIndex, Number(match[1]))
  }
  const byKey = new Map()
  for (const item of prev) byKey.set(issueKeyOf(item), item)
  const touched = new Set()
  const issues = []
  const reopened = []
  const invalid = []

  for (const item of next) {
    const key = issueKeyOf(item)
    const old = byKey.get(key)
    const missing = normalizeIssueText(item.detect) === '' || normalizeIssueText(item.pass) === ''
    if (old !== undefined && touched.has(old.id) !== true) {
      touched.add(old.id)
      const sameFile = diffTouches(diffText, item.location)
      if (old.status === 'closed') {
        if (item.resolved === true) continue
        if (sameFile !== true) continue
        const revived = { ...old, ...item, id: old.id, status: 'reopened', note: '上一轮判 closed，这一轮 diff 又动了同一处' }
        issues.push(revived)
        reopened.push(revived)
        continue
      }
      const status = item.resolved === true ? 'closed' : missing ? 'invalid' : 'open'
      const roundsOpen = status === 'closed' ? 0 : (Number.isInteger(old.roundsOpen) ? old.roundsOpen : 0) + 1
      const merged = {
        ...old,
        ...item,
        id: old.id,
        status,
        roundsOpen,
        ...(missing ? { note: '缺少 detect 或 pass，验不了' } : {}),
      }
      issues.push(merged)
      if (status === 'invalid') invalid.push(merged)
      continue
    }
    // 新问题：发新号。同一轮里重复描述的，认第一个。
    if ([...issues, ...prev].some(candidate => issueKeyOf(candidate) === key)) continue
    maxIndex += 1
    const id = `Q-${String(maxIndex).padStart(3, '0')}`
    const status = missing ? 'invalid' : item.resolved === true ? 'closed' : 'open'
    const created = { ...item, id, status, ...(missing ? { note: '缺少 detect 或 pass，验不了' } : {}) }
    issues.push(created)
    if (status === 'invalid') invalid.push(created)
  }

  // 模型没提到的上轮问题：原样留下。不提到不等于修好，这条是闭环能不能信的关键。
  for (const item of prev) {
    if (touched.has(item.id)) continue
    if (item.status === 'closed') continue
    issues.push({
      ...item,
      roundsOpen: (Number.isInteger(item.roundsOpen) ? item.roundsOpen : 0) + 1,
    })
  }

  // 条数超限：先保 P0/P1，其余标 deferred，不参与返工判据。
  const processed = []
  const deferred = []
  for (const item of issues) {
    const counts = item.status === 'open' || item.status === 'reopened' || item.status === 'invalid'
    if (counts && item.severity === 'P2' && issues.length > ISSUE_LIMIT) {
      deferred.push({ ...item, status: 'deferred' })
      continue
    }
    processed.push(item)
  }
  const finalList = processed.concat(deferred)
  const open = finalList.filter(item => item.status === 'open' || item.status === 'reopened')
  // 同一条问题连着三轮没闭环：再多返工也是原地打转，这道闸比 maxRework 更早响。
  const stuck = open.filter(item => (Number.isInteger(item.roundsOpen) ? item.roundsOpen : 0) >= 3)
  return {
    issues: finalList,
    open,
    openCount: open.length,
    openP0P1: open.filter(item => item.severity === 'P0' || item.severity === 'P1').length,
    reopened,
    invalid,
    deferred,
    stuck,
  }
}

/** 这一轮的 diff 有没有碰这条问题指的那处。文件对上、行号落在 hunk 里才算。 */
export function diffTouches(diffText, location) {
  const text = typeof diffText === 'string' ? diffText : ''
  const loc = normalizeIssueText(location)
  if (text === '' || loc === '') return false
  const filePart = loc.split(':')[0].trim().replace(/^\.\//u, '').replace(/^[ab]\//u, '')
  if (filePart === '') return false
  const lineMatch = /:(\d+)/u.exec(loc)
  const line = lineMatch === null ? undefined : Number(lineMatch[1])
  let currentFile = ''
  let range
  for (const rawLine of text.split(/\r?\n/u)) {
    const header = /^\+\+\+ b\/(.+)$/u.exec(rawLine)
    if (header !== null) {
      currentFile = header[1].trim()
      range = undefined
      continue
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/u.exec(rawLine)
    if (hunk !== null) {
      range = { start: Number(hunk[1]), count: hunk[2] === undefined ? 1 : Number(hunk[2]) }
      continue
    }
    if (currentFile === '' || range === undefined) continue
    if (currentFile !== filePart && currentFile.endsWith(`/${filePart}`) !== true) continue
    if (line === undefined) return true
    const end = range.start + Math.max(range.count, 1) - 1
    if (line >= range.start && line <= end) return true
  }
  return false
}

/**
 * 模型没按 JSON 回、改交了一张表时的兜底。
 *
 * 只有表头里明写严重级那一列才认；没有那一列的表格整张跳过。
 * 早期版本的规则是「第 2 格长得像 P0-P3 就当缺陷」——那不是解析，那是猜。
 */
export function parseIssueTables(text) {
  const source = typeof text === 'string' ? text : ''
  const lines = source.split(/\r?\n/u)
  const issues = []
  for (let index = 0; index < lines.length; index += 1) {
    const header = lines[index].trim()
    if (header.startsWith('|') !== true || /^\|[\s:-]+\|/u.test(header)) continue
    const cells = header.split('|').map(cell => cell.trim()).filter((cell, at, all) => at > 0 && at < all.length - 1)
    const severityAt = cells.findIndex(cell => /^(严重级|严重程度|severity|优先级|级别)$/iu.test(cell))
    if (severityAt === -1) {
      // 整张跳过：没有声明严重级的表，说什么都不算缺陷清单。
      while (index < lines.length && lines[index].trim().startsWith('|')) index += 1
      continue
    }
    const pick = names => cells.findIndex(cell => names.some(name => new RegExp(name, 'iu').test(cell)))
    const locationAt = pick(['位置', 'location', '文件'])
    const claimAt = pick(['问题', 'claim', '描述', '缺陷'])
    const evidenceAt = pick(['证据', 'evidence'])
    const detectAt = pick(['检测', 'detect', '复现', '怎么验'])
    const passAt = pick(['通过', 'pass', '验收', '标准'])
    let row = index + 1
    if (row < lines.length && /^\|[\s:|-]+\|$/u.test(lines[row].trim())) row += 1
    for (; row < lines.length; row += 1) {
      const line = lines[row].trim()
      if (line.startsWith('|') !== true) break
      const cellsOfRow = line.split('|').map(cell => cell.trim()).filter((cell, at, all) => at > 0 && at < all.length - 1)
      const severity = (cellsOfRow[severityAt] ?? '').toUpperCase()
      if (SEVERITIES.includes(severity) !== true) continue
      issues.push({
        severity,
        location: locationAt === -1 ? '' : cellsOfRow[locationAt] ?? '',
        claim: claimAt === -1 ? '' : cellsOfRow[claimAt] ?? '',
        evidence: evidenceAt === -1 ? '' : cellsOfRow[evidenceAt] ?? '',
        detect: detectAt === -1 ? '' : cellsOfRow[detectAt] ?? '',
        pass: passAt === -1 ? '' : cellsOfRow[passAt] ?? '',
      })
    }
    index = row - 1
  }
  return issues
}

/** 实施段交上来的修复清单，写成 Execution_Log.md 里那一节。 */
export function renderFixLog(fixes, round) {
  const list = Array.isArray(fixes) ? fixes : []
  if (list.length === 0) return ''
  const lines = [`## 本轮修复（R${round}）`, '']
  for (const item of list) {
    const id = normalizeIssueText(item?.id) || 'Q-???'
    const change = normalizeIssueText(item?.change) || '（没写改了什么）'
    const command = normalizeIssueText(item?.command)
    const result = normalizeIssueText(item?.result)
    lines.push(`- ${id} → ${change}${command === '' ? '' : ` → \`${command}\``} → ${result === '' ? '（没写结果）' : result}`)
  }
  return lines.join('\n')
}

/** 给质检看的上一轮台账：让它逐条回答修没修，而不是重新写一份新的。 */
export function renderKnownIssues(issues) {
  const list = Array.isArray(issues) ? issues : []
  const open = list.filter(item => item.status === 'open' || item.status === 'reopened')
  if (open.length === 0) return ''
  const lines = [
    '## 上一轮还没闭环的问题（逐条回答，别重新编号）',
    '',
  ]
  for (const item of open) {
    lines.push(`- ${item.id}｜${item.severity}｜${item.location || '（没写位置）'}｜${item.claim}`)
    if (item.pass !== '') lines.push(`  通过标准：${item.pass}`)
    if (item.detect !== '') lines.push(`  检测方式：${item.detect}`)
  }
  lines.push('', '修好了就在这一轮的 issues 里带上同一个 id 并写 "resolved": true；没修就照原样再列一遍。')
  return lines.join('\n')
}

/** Every project under `.project-flow` as a status line, sorted by name. */
async function listProjectLines(cwd) {
  let names = []
  try {
    const entries = await readdir(join(cwd, '.project-flow'), { withFileTypes: true })
    names = entries.filter(entry => entry.isDirectory()).map(entry => entry.name)
  } catch {
    return []
  }
  const lines = []
  for (const project of names.sort()) {
    const state = await readState(cwd, project)
    lines.push(state === undefined ? `${project}：state.json 缺失，可用 project_doctor 修` : statusLine(state))
  }
  return lines
}

/** Slice a saved artifact: the part after a heading, or the part before it. */
function extractSection(text, heading, prefix = false) {
  if (typeof text !== 'string' || text === '') return ''
  const index = text.indexOf(heading)
  if (index === -1) return ''
  if (prefix) return text.slice(0, index).trim()
  return text.slice(index + heading.length).trim()
}

/** Drop the `# 标题` head that saveArtifact's ticketBlock wrote. */
function withoutHeading(text) {
  if (typeof text !== 'string') return ''
  const match = /^#\s[^\n]*\n+/u.exec(text)
  return (match === null ? text : text.slice(match[0].length)).trim()
}

/** The highest-numbered `prefix-N.md` in a project directory. */
async function latestNumbered(cwd, project, prefix) {
  let files
  try {
    files = await readdir(stateDir(cwd, project))
  } catch {
    return undefined
  }
  const pattern = new RegExp(`^${prefix}-(\\d+)\\.md$`, 'u')
  const found = files
    .map(name => {
      const match = pattern.exec(name)
      return match === null ? undefined : { name, index: Number(match[1]) }
    })
    .filter(entry => entry !== undefined)
    .sort((left, right) => left.index - right.index)
  return found.length === 0 ? undefined : found[found.length - 1]
}

// ── snapshots and rollback ────────────────────────────────────
//
// Rollback needs history the workspace does not have. The project's own files
// under `.project-flow` cannot answer "what did src/a.ts look like before the
// builder broke it", and a run may not even be inside a git repository.
//
// So each project keeps a bare repository of its own:
//
//   .project-flow/<project>/snap.git     ← the object store, not in your repo
//   --work-tree=<cwd>                    ← your actual workspace
//
// Nothing is initialised in the workspace itself: no `.git`, no commits you did
// not ask for. `info/exclude` keeps the snapshot repository and the usual
// heavyweight directories out of its own index, so a snapshot never snapshots
// itself.

/**
 * Snapshot cost limits.
 *
 * A snapshot stages the whole workspace, so its cost grows with the tree, not
 * with what the run actually touched. On a real 21 GB / 37k-file workspace that
 * `git add -A` did not finish inside its timeout, was killed, and left an
 * `index.lock` that broke every later snapshot. Refusing up front with a clear
 * reason is better than a timeout that poisons the repo: the pipeline still
 * runs, it just reports that snapshots are unavailable.
 */
const SNAPSHOT_MAX_BYTES = 2 * 1024 * 1024 * 1024
const SNAPSHOT_MAX_FILES = 20000

/**
 * Measure the workspace cheaply enough to decide before staging anything.
 * Returns early once a limit is passed, so a huge tree costs one shallow walk
 * instead of a full one.
 */
async function measureWorkspace(dir, excludes) {
  const skip = new Set(excludes.map(line => line.replace(/\/$/u, '')))
  let files = 0
  let bytes = 0
  let queue = [{ path: '', depth: 0 }]
  while (queue.length > 0) {
    const next = []
    for (const current of queue) {
      let dirents
      try {
        dirents = await readdir(current.path === '' ? dir : join(dir, current.path), { withFileTypes: true })
      } catch {
        continue
      }
      for (const dirent of dirents) {
        const relative = current.path === '' ? dirent.name : `${current.path}/${dirent.name}`
        if (dirent.isDirectory()) {
          if (skip.has(dirent.name)) continue
          if (current.depth + 1 > 6) continue
          next.push({ path: relative, depth: current.depth + 1 })
          continue
        }
        if (!dirent.isFile()) continue
        files += 1
        if (files > SNAPSHOT_MAX_FILES) return { files, bytes, over: 'files' }
        try {
          bytes += (await stat(join(dir, relative))).size
        } catch {
          // A file that vanished mid-walk contributes nothing.
        }
        if (bytes > SNAPSHOT_MAX_BYTES) return { files, bytes, over: 'bytes' }
      }
    }
    queue = next
  }
  return { files, bytes, over: '' }
}

const DEFAULT_SNAPSHOT_EXCLUDES = [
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

/** Run git without a shell, never throwing; the caller reads `ok`/`stderr`. */
function git(args, options = {}) {
  const { cwd, timeoutMs = 120000 } = options
  return new Promise(resolve => {
    execFile('git', args, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
      env: {
        ...process.env,
        // A user-level git config must not hijack the snapshot repo.
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0',
        GIT_OPTIONAL_LOCKS: '0',
      },
    }, (error, stdout, stderr) => {
      resolve({
        ok: error === null || error === undefined,
        code: error?.code ?? 0,
        stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''),
        stderr: typeof stderr === 'string' ? stderr : String(stderr ?? ''),
        message: error === undefined ? '' : messageOf(error),
      })
    })
  })
}

function snapshotRepo(cwd, project) {
  return join(stateDir(cwd, project), 'snap.git')
}

/** True when git exists and answers; snapshots are optional, so this is checked once. */
let gitProbe
async function gitAvailable() {
  if (gitProbe === undefined) {
    const result = await git(['--version'], { timeoutMs: 15000 })
    gitProbe = result.ok && /git version/u.test(result.stdout)
  }
  return gitProbe
}

async function snapshotCommand(cwd, project, args, options = {}) {
  const dir = snapshotRepo(cwd, project)
  return git([`--git-dir=${dir}`, `--work-tree=${cwd}`, ...args], { cwd, ...options })
}

/**
 * Create the repository and its exclude list on first use. `core.worktree` is
 * recorded so plain git invocations against this directory also work.
 */
async function ensureSnapshotRepo(cwd, project, excludes) {
  const dir = snapshotRepo(cwd, project)
  await mkdir(dir, { recursive: true })
  const head = await git(['--git-dir', dir, 'rev-parse', '--git-dir'], { cwd })
  if (!head.ok) {
    const init = await git(['init', '--bare', '--quiet', dir], { cwd })
    if (!init.ok) return { ok: false, reason: `初始化快照仓库失败：${init.stderr.trim() || init.message}` }
    // A bare repo with core.worktree set is contradictory: git warns on every
    // command. Clearing core.bare keeps `--work-tree` working without the noise.
    await git(['--git-dir', dir, 'config', 'core.bare', 'false'], { cwd })
    await git(['--git-dir', dir, 'config', 'core.worktree', cwd], { cwd })
    await git(['--git-dir', dir, 'config', 'user.name', 'dsh-project-flow'], { cwd })
    await git(['--git-dir', dir, 'config', 'user.email', 'project-flow@localhost'], { cwd })
    await git(['--git-dir', dir, 'config', 'core.autocrlf', 'false'], { cwd })
    await git(['--git-dir', dir, 'config', 'core.safecrlf', 'false'], { cwd })
  } else {
    // The repo already exists, but it may carry an `index.lock` from a git
    // process that was killed mid-snapshot. Nothing of ours runs concurrently
    // here, so a lock at this point is always stale and would otherwise make
    // every later snapshot of this project fail forever.
    await clearStaleIndexLock(cwd, project)
  }
  const list = excludes.length === 0 ? DEFAULT_SNAPSHOT_EXCLUDES : excludes
  await mkdir(join(dir, 'info'), { recursive: true })
  await writeFile(join(dir, 'info', 'exclude'), `${list.join('\n')}\n`, 'utf8')
  return { ok: true, dir }
}

function snapshotLabel(label) {
  return String(label ?? '').replace(/\r?\n/gu, ' ').trim().slice(0, 200) || '未命名快照'
}

/**
 * Commit the whole workspace as `label`. Returns the commit id. A snapshot with
 * no changes reuses the previous commit instead of piling up empty ones.
 */
async function takeSnapshot(cwd, project, label, options = {}) {
  const { excludes = DEFAULT_SNAPSHOT_EXCLUDES, allowEmpty = false, keep } = options
  if (await gitAvailable() !== true) {
    return { ok: false, reason: '这台机器上没有可用的 git，快照与回滚不可用' }
  }
  const prepared = await ensureSnapshotRepo(cwd, project, excludes)
  if (prepared.ok !== true) return prepared

  // Refuse before staging a tree that cannot finish: a timed-out `git add` is
  // not harmless, it dies holding `index.lock` and breaks the next snapshot too.
  const size = await measureWorkspace(cwd, excludes)
  if (size.over !== '') {
    // The walk stops early once a limit is crossed, so these are lower bounds,
    // not totals; say so rather than reporting a misleadingly small count.
    const detail = size.over === 'files'
      ? `文件数已超过上限 ${SNAPSHOT_MAX_FILES}`
      : `体积已超过上限 ${Math.round(SNAPSHOT_MAX_BYTES / 1024 / 1024)} MB`
    return {
      ok: false,
      reason: `工作区${detail}（扫到 ${size.files} 个文件时已 ${(size.bytes / 1024 / 1024 / 1024).toFixed(1)} GB，未扫完），`
        + '打快照会超时并留下锁文件，因此跳过。用 snapshotExcludes 排掉大目录后可恢复回滚能力。',
    }
  }

  const add = await snapshotCommand(cwd, project, ['add', '-A'], { timeoutMs: 600000 })
  if (!add.ok) {
    // A killed process leaves `index.lock` behind, and every later snapshot of
    // this project then fails forever with "File exists". The lock is only ours
    // to clear when no git is running against this snapshot repo, so retry once
    // after removing it; the operation is idempotent, so a retry is safe.
    if (/index\.lock/iu.test(add.stderr) && await clearStaleIndexLock(cwd, project)) {
      const retried = await snapshotCommand(cwd, project, ['add', '-A'], { timeoutMs: 600000 })
      if (retried.ok) return finishSnapshot(cwd, project, label, { allowEmpty, keep })
      return { ok: false, reason: `暂存工作区失败：${retried.stderr.trim() || retried.message}` }
    }
    return { ok: false, reason: `暂存工作区失败：${add.stderr.trim() || add.message}` }
  }
  return finishSnapshot(cwd, project, label, { allowEmpty, keep })
}

/**
 * Remove a leftover `index.lock` from the project's snapshot repo.
 *
 * Only called after git itself reported the lock, which means no git process of
 * ours holds it: our own git calls are sequential. Returns whether the file is
 * gone so the caller can decide to retry.
 */
async function clearStaleIndexLock(cwd, project) {
  try {
    await rm(join(snapshotRepo(cwd, project), 'index.lock'), { force: true })
    return true
  } catch {
    return false
  }
}

/**
 * 快照保留上限：只留最近 keep 张，更老的截掉。
 *
 * snap.git 只增不删的话，跑十几轮返工的项目体积会一直涨——每次实施前后各一张，
 * 一个正常项目跑完轻松上百张。这里在每次提交后顺手截一次。
 *
 * 用的是「造一个新根，把最近 keep 个提交接上去」的办法，不走 rebase：
 * rebase 会重放每个 commit，快照仓库里几百个 commit 重放一次就是几百次写盘，
 * 而且中途失败还得回滚。commit-tree 造根是一次性的，失败了也不动 HEAD。
 *
 * 一句实话：截掉的那段历史就真的没了（用户本来也只能看最近几十张）。
 * 保留上限由 snapshotKeep 配，设 0 关掉。
 */
export async function pruneSnapshots(cwd, project, keep) {
  if (await gitAvailable() !== true) return { ok: false, reason: '没有可用的 git' }
  if (!Number.isInteger(keep) || keep <= 0) return { ok: true, pruned: 0, count: undefined }

  const total = await snapshotCommand(cwd, project, ['rev-list', '--count', 'HEAD'])
  if (!total.ok) return { ok: false, reason: '读不到快照数量' }
  const count = Number(total.stdout.trim())
  if (!Number.isFinite(count) || count <= keep) return { ok: true, pruned: 0, count }

  const head = await snapshotCommand(cwd, project, ['rev-parse', 'HEAD'])
  if (!head.ok) return { ok: false, reason: '读不到 HEAD' }

  // 第 keep 个提交（从 1 数）：它将成为新的「最早那一张」。
  const boundary = await snapshotCommand(cwd, project, ['rev-list', `--max-count=1`, `--skip=${keep - 1}`, 'HEAD'])
  if (!boundary.ok || boundary.stdout.trim() === '') return { ok: true, pruned: 0, count }
  const boundarySha = boundary.stdout.trim()

  // 用 boundary 那棵树造一个没有父提交的新根，再把边界点之后的提交接到它上面。
  const tree = await snapshotCommand(cwd, project, ['rev-parse', `${boundarySha}^{tree}`])
  if (!tree.ok) return { ok: false, reason: '读不到边界提交的树' }
  const root = await snapshotCommand(cwd, project, ['commit-tree', tree.stdout.trim(), '-m', snapshotLabel('更早的快照已截断')])
  if (!root.ok) return { ok: false, reason: '造新根失败' }

  // cherry-pick 的形态太重，这里用最朴素的办法：只保留最近 keep 个 commit 的
  // 树内容，把它们逐个接到新根上。数量不大（keep 默认 40），够用且可回退。
  const recent = await snapshotCommand(cwd, project, ['rev-list', `--max-count=${keep - 1}`, boundarySha])
  if (!recent.ok) return { ok: false, reason: '读不到要保留的提交' }
  let parent = root.stdout.trim()
  for (const sha of recent.stdout.trim().split('\n').filter(line => line !== '').reverse()) {
    const t = await snapshotCommand(cwd, project, ['rev-parse', `${sha}^{tree}`])
    if (!t.ok) continue
    const subject = await snapshotCommand(cwd, project, ['log', '-1', '--pretty=format:%s', sha])
    const next = await snapshotCommand(cwd, project, [
      'commit-tree', t.stdout.trim(), '-p', parent, '-m', subject.ok ? subject.stdout.trim() : '快照',
    ])
    if (!next.ok) continue
    parent = next.stdout.trim()
  }

  const moved = await snapshotCommand(cwd, project, ['reset', '--soft', parent])
  if (!moved.ok) {
    // 没动过 HEAD 的话这里根本不会失败；真失败了就把 HEAD 拉回原处。
    await snapshotCommand(cwd, project, ['reset', '--soft', head.stdout.trim()])
    return { ok: false, reason: '接新根失败，已回到截断前' }
  }
  await snapshotCommand(cwd, project, ['gc', '--prune=now', '--quiet'], { timeoutMs: 300000 })
  const after = await snapshotCommand(cwd, project, ['rev-list', '--count', 'HEAD'])
  return { ok: true, pruned: count - keep, count: after.ok ? Number(after.stdout.trim()) : undefined }
}

/** Commit the staged snapshot, reusing HEAD when nothing changed. */
async function finishSnapshot(cwd, project, label, options = {}) {
  const { allowEmpty = false, keep } = options
  const head = await snapshotCommand(cwd, project, ['rev-parse', 'HEAD'])
  const diff = await snapshotCommand(cwd, project, ['diff', '--cached', '--quiet'])
  const dirty = !diff.ok // `--quiet` exits 1 when there are staged changes
  if (!dirty && !allowEmpty && head.ok) {
    return { ok: true, commit: head.stdout.trim(), reused: true }
  }
  const commit = await snapshotCommand(cwd, project, ['commit', '--quiet', '--allow-empty', '-m', snapshotLabel(label)], { timeoutMs: 600000 })
  if (!commit.ok) {
    return { ok: false, reason: `建立快照失败：${commit.stderr.trim() || commit.message}` }
  }
  const after = await snapshotCommand(cwd, project, ['rev-parse', 'HEAD'])
  // 顺手压一次历史：失败不影响这次快照已经建好这件事。
  let pruned
  if (Number.isInteger(keep) && keep > 0) {
    pruned = await pruneSnapshots(cwd, project, keep).catch(() => undefined)
  }
  return { ok: true, commit: after.stdout.trim(), reused: false, ...(pruned === undefined ? {} : { pruned }) }
}

/** Every snapshot, newest first. */
async function listSnapshots(cwd, project, limit = 50) {
  if (await gitAvailable() !== true) return []
  const result = await snapshotCommand(cwd, project, [
    'log', `--max-count=${limit}`,
    '--pretty=format:%H%x09%cI%x09%s',
  ])
  if (!result.ok) return []
  return result.stdout
    .split(/\r?\n/u)
    .filter(line => line.trim() !== '')
    .map(line => {
      const [commit, at, ...rest] = line.split('\t')
      return { commit, at, label: rest.join('\t') }
    })
}

async function resolveSnapshot(cwd, project, rev) {
  if (typeof rev !== 'string' || rev.trim() === '') return undefined
  const result = await snapshotCommand(cwd, project, ['rev-parse', '--verify', `${rev.trim()}^{commit}`])
  if (!result.ok) return undefined
  return result.stdout.trim()
}

/** Files that differ between a snapshot and the current workspace. */
async function snapshotDiff(cwd, project, commit) {
  const result = await snapshotCommand(cwd, project, [
    'diff', '--name-status', '--no-renames', commit, '--',
  ], { timeoutMs: 300000 })
  if (!result.ok) return []
  const map = { A: '新增', M: '修改', D: '删除', T: '类型变化' }
  return result.stdout
    .split(/\r?\n/u)
    .filter(line => line.trim() !== '')
    .map(line => {
      const [status, ...rest] = line.split('\t')
      const path = rest.join('\t').trim()
      return { status: map[status?.[0]] ?? status, path }
    })
    .filter(entry => entry.path !== '')
}

/**
 * Restore paths to their state in `commit`. One path at a time, so a snapshot
 * that predates a file cannot abort the restore of the others.
 */
async function restorePaths(cwd, project, commit, paths) {
  const missing = []
  let restored = 0
  for (const path of paths) {
    const result = await snapshotCommand(cwd, project, ['checkout', commit, '--', path], { timeoutMs: 300000 })
    if (result.ok) restored += 1
    else missing.push(path)
  }
  return { ok: missing.length === 0, restored, missing }
}

/** Restore the whole workspace to `commit`, including files it did not have. */
async function restoreAll(cwd, project, commit) {
  // The diff has to be taken *before* the reset: afterwards the index equals the
  // target tree, so files created since the snapshot look merely untracked and
  // `git diff <commit>` stops naming them.
  const before = await snapshotDiff(cwd, project, commit)
  const read = await snapshotCommand(cwd, project, ['read-tree', '-u', '--reset', commit], { timeoutMs: 600000 })
  if (!read.ok) {
    return { ok: false, reason: `回滚失败：${read.stderr.trim() || read.message}` }
  }
  // `read-tree -u` removes what the index carried, but a file that was never
  // staged survives; anything the diff called new is deleted explicitly.
  const extra = before.filter(entry => entry.status === '新增').map(entry => entry.path)
  let removed = 0
  for (const path of extra) {
    try {
      await rm(join(cwd, path), { force: true })
      removed += 1
    } catch {
      // a file we could not delete is reported through the follow-up diff
    }
  }
  return { ok: true, removed, changes: before }
}

/** Turn a build stage's self-reported file list into workspace-relative paths. */
function normalizePaths(raw) {
  if (!Array.isArray(raw)) return []
  return raw
    .map(item => (typeof item === 'string' ? item.trim() : ''))
    .map(item => item.replace(/^\.\//u, '').replace(/\\/gu, '/'))
    .filter(item => item !== '' && !item.startsWith('/') && !/^[a-zA-Z]:/u.test(item) && !item.includes('..'))
}

const PLANNER_RULES = `你是流程里的「规划」环节。你看不到用户，也看不到上一个环节的全部过程，你只拿到这张任务书。

你的产出不是作品，而是给「实施」环节的施工任务书。它拿到的只有你写的东西，写少了它就会跑偏。

只输出一个 JSON 代码块，不要输出别的内容：
\`\`\`json
{
  "plan": "你打算怎么做的简述，给验收环节看，200 字以内",
  "buildTicket": "给实施环节的完整施工任务书：要做什么、动哪些文件、按什么顺序、每步的验收标准、边界与禁止事项。这里是主体，写详细。",
  "risks": ["你判断可能出问题的地方"]
}
\`\`\`
`

const PLANNER_PROMPT = (requirement, constraints, files) => `${PLANNER_RULES}

下面是你唯一的信息来源。你和用户之间没有对话，和上一段之间也没有——只有这份文件。

## ${ARTIFACT.requirement}

${requirement}

## 约束

${constraints === '' ? '（无）' : constraints}

## 工作目录现状

${files === '' ? '（空目录或未列出）' : files}
`

const BUILDER_RULES = rework => `你是流程里的「实施」环节。你看不到用户，也看不到规划者的思考过程。

${rework
  ? `你只有两个文件：${ARTIFACT.plan} 和 ${ARTIFACT.qa}`
  : `你只有这一个文件：${ARTIFACT.plan}`}。这是全部依据，不要自己扩大范围。

${rework ? `这次是返工。上一轮质检判了 FAIL，意见在 ${ARTIFACT.qa} 里，只改这些地方，不要顺手重写别的。` : '这是第一版实施。'}

完成后只输出一个 JSON 代码块：
\`\`\`json
{
  "summary": "你实际做了什么，逐条对应任务书",
  "files": ["改动的文件路径"],
  "fixes": [
    { "id": "Q-002", "change": "改了什么", "command": "你为这一条跑过的验证命令", "result": "通过 / 还是没过" }
  ],
  "deviations": ["与任务书不一致的地方；没有就空数组"],
  "unresolved": ["没做完或做不到的；没有就空数组"]
}
\`\`\`

\`fixes\` 只在返工时写：一条对应 ${ARTIFACT.qa} 里的一个编号，每行只说「改了什么、跑了哪条命令、结果如何」，
不要写散文，也不要漏——漏掉的那条下一轮还是 open。
`

/** 载体 id → 中文名，给采集环节的 prompt 用。认不出来的 id 原样带出。 */
function AESTHETIC_CARRIER_LABELS(carriers) {
  const labels = { ppt: 'PPT / 演示文稿', page: '网页 / 落地页', card: '图文卡片 / 封面', doc: '文档 / 报告' }
  const list = (Array.isArray(carriers) ? carriers : []).map(id => labels[id] ?? id)
  return list.length === 0 ? '通用' : list.join('、')
}

/**
 * 审美采集：开工前去网上找优秀案例，只抽骨架。
 *
 * 这一段存在的理由：大多数人说不出「要什么风格」，也没有参照物可以给。
 * 指望他自己有审美不现实，但让他去**看真实的好东西并抽出骨架**是可行的。
 *
 * 三条限制写死在规则里，因为它们直接决定这库是资产还是垃圾：
 * 只抄骨不抄皮（撞车）、必须带来源（可追溯）、骨架要能被照做（不能是形容词）。
 */
const SEARCH_RULES = (carrierLabels, want, existing) => `你是流程里的「审美采集」环节。你只做一件事：找出这次要用的版式骨架。

目标载体：${carrierLabels}
要做：交 ${want} 条骨架，让后面的实施环节照着搭结构。

## 怎么找

用你手上的联网工具（搜索 / 抓网页）去找**真实存在的优秀案例**：设计站、作品集、品牌官网、获奖作品页都行。
关键词别搜「好看的 PPT」，搜具体的东西：版式类型（编辑式、瑞士网格、图表主导）、行业、介质。

## 只抄骨，不抄皮

这是硬规矩，越界这一条就废了：

- 抄：网格怎么分、层级怎么压、留白留多少、视觉重心放哪、图文怎么排关系、节奏怎么变
- 不抄：配色、字体、文案、图片、logo、具体的装饰元素

骨架要写成一句能照做的话。反例（不要这种）：「现代简约大气」。
正例：「标题压在整幅图上，右下角一行小字注解，其余全部留白」。

## 输出

只输出一个 JSON 代码块，不要别的：
\`\`\`json
{
  "patterns": [
    {
      "carrier": "${carrierLabels.split('、')[0]}",
      "name": "给这个骨架起个短名，6 字以内",
      "structure": "一句能照着搭的话，30-60 字，必须具体到能施工",
      "why": "适合什么场合，15 字以内",
      "source": "你从哪个页面看到的，写 URL",
      "tags": ["最多三个"]
    }
  ],
  "notes": "搜索过程的一句话说明；如果联网工具不可用，在这里如实写明"
}
\`\`\`

如果没有联网工具可用，就凭你自己的判断写，并在 notes 里写明「无联网工具，凭经验」——
不要假装搜过。

${existing === '' ? '' : `## 库里已经有这些，重复的不要再交\n\n${existing}`}
`

const QA_RULES = `你是流程里的「质检」环节。你看不到用户，看不到规划和实施的过程，只拿到三个文件和一份 diff。

你的职责是挑毛病，不是确认通过。默认怀疑，逐条对照，必要时读文件核对，不要只信实施环节的自述。

**diff 是事实，自述是说法。** 有 diff 就看 diff：自述里说改了、diff 里找不到的，算没做；
diff 里改了、任务书里没要求的，算做多了。diff 拿不到的时候你只能靠自述判断，
那就把这一点当成风险写进 reasons 或 acceptable_risks，别装作核过了。

你只回答一个问题：这版能不能交。

输出必须是一个 JSON 代码块，verdict 只允许 PASS 或 FAIL 两个值：
\`\`\`json
{
  "verdict": "FAIL",
  "issues": [
    {
      "severity": "P1",
      "location": "src/a.ts:12",
      "claim": "空数组会走到 reduce 里抛 TypeError",
      "evidence": "diff 第 12 行直接 reduce，没有 length 判断",
      "detect": "node -e \\"const f=require('./src/a'); f([])\\"",
      "pass": "f([]) 返回 [] 而不是抛错",
      "resolved": false
    }
  ],
  "reasons": ["判 PASS 时写你核过哪几条；判 FAIL 时写具体哪里不达标，最多 5 条，每条要能被下一轮照着改"],
  "acceptable_risks": ["判 PASS 时列你知道但没有解决、且判断可以接受的风险；没有就空数组"]
}
\`\`\`

## 问题清单的三条硬规矩

1. **每条都要有 \`detect\` 和 \`pass\`。** \`detect\` 是一条能跑的命令、或者一步能照着做的检查；
   \`pass\` 是「做到什么算过」。缺一个，这条问题就不成立，整轮按「问题缺少可执行定义」判 FAIL
   ——没有验法的意见，下一轮改不改都说不清。
2. **\`severity\` 只认 \`P0\` \`P1\` \`P2\`。** P0 = 交不了，P1 = 明显不对，P2 = 可以留到以后。
3. **上一轮的问题要给答复。** 见了 id 就在同一份 issues 里带上那个 id：修好了写 \`"resolved": true\`，
   没修就照原样再列一遍（可以不重复描述）。不要换个说法另开一条——那会变成两个问题。

要交表格也行，但表头必须有「严重级」这一列（位置 / 问题 / 证据 / 检测 / 通过标准 也按这个顺序列）。
没有严重级那一列的表会被整张跳过，等于没写。

\`acceptable_risks\` 是给验收报告用的：这些风险会被原样写进完成证据包，
所以每条都要写成人能看懂的一句话——「没做并发测试，单机场景够用」这种，
不要写「可能存在风险」这种谁都能说的话。

判 FAIL：有一条要求没做到、做错了、或做多了，就是 FAIL。
判 PASS：每一条要求都能在代码里找到对应实现。

不要写建议、不要写评价、不要写「基本通过」。只有 PASS 和 FAIL 两个词。`

const QA_PROMPT = (requirement, plan, log, diff, known = '') => {

  const diffSection = diff?.ok === true
    ? (diff.text.trim() === ''
      ? '没有任何文件改动。如果任务书要求的是改代码，这就是 FAIL——先去核实施阶到底动没动手。'
      : diff.text)
    : '拿不到 diff（这个项目没有可用的快照仓库，或者这一轮没打过快照）。'
      + '这种情况下你只能靠 Execution_Log.md 判断，而自述不等于事实——把这点如实写进结论。'

  return `${QA_RULES}

## ${ARTIFACT.requirement}

${requirement}

## ${ARTIFACT.plan}

${plan}

## ${ARTIFACT.log}

${log}

## 改动（从快照仓库两端算出来的 git diff）

${diffSection}
${known === '' ? '' : `\n${known}\n`}`
}

/**
 * 读预览图，变成能直接喂给子会话的内容块。
 *
 * 这是抬高审美上限最实的一步：质检评的是「看到的东西」。只给代码和自述，
 * 它评的永远是想像出来的样子。`PromptContentPart` 支持 `{type:'image', mediaType, data}`，
 * 所以不需要附件服务，读字节转 base64 就行。
 *
 * 限额是必须的：一张 4K 截图几百 KB，十几张就能把上下文顶爆。所以限制张数和总字节，
 * 按文件名排序（p01/p02… 的命名约定就是给这里用的）。
 *
 * @returns {{ parts: object[], note: string }} note 说明这次喂了几张、有没有被截断
 */
export async function previewImageParts(cwd, project, limit = 8, budgetBytes = 6 * 1024 * 1024) {
  // 提示词让子会话导出到「项目目录下的 preview/」，也就是 cwd/preview。
  // 之前这里读的是 stateDir(cwd, project) —— 那是 .project-flow/<项目>/，
  // 里面只有 snap.git 和几个 md，一张图都没有。于是 40 张预览图躺在
  // cwd/preview 里没人看，质检每次都判「没有预览图」然后 FAIL、返工，
  // 白烧几轮。读的地方必须和写的地方是同一个。
  const primary = join(cwd, PREVIEW_DIR)
  const first = await collectPreviewParts(primary, limit, budgetBytes)
  if (first.parts.length > 0) return first
  // 有任务会把图放进状态目录，两种都认，先认约定的那个
  const fallback = await collectPreviewParts(join(stateDir(cwd, project), PREVIEW_DIR), limit, budgetBytes)
  return fallback.parts.length > 0 ? fallback : first
}

/**
 * 从目录里读出能喂的图片块。拆出来是为了能单测：不经过项目状态，直接给个目录就行。
 *
 * @param dir 预览图目录
 * @param limit 最多几张
 * @param budgetBytes 总字节上限（base64 之后会再涨 1/3，所以这里按原始字节算）
 */
export async function collectPreviewParts(dir, limit = 8, budgetBytes = 6 * 1024 * 1024) {
  let names = []
  try {
    names = (await readdir(dir)).filter(name => MEDIA_TYPES[name.slice(name.lastIndexOf('.')).toLowerCase()] !== undefined)
  } catch {
    return { parts: [], note: '没有预览图' }
  }
  names.sort()
  const parts = []
  let bytes = 0
  let skipped = 0
  for (const name of names) {
    if (parts.length >= limit) {
      skipped += 1
      continue
    }
    const path = join(dir, name)
    try {
      const info = await stat(path)
      if (info.size > budgetBytes - bytes) {
        skipped += 1
        continue
      }
      const data = (await readFile(path)).toString('base64')
      bytes += info.size
      parts.push({
        type: 'image',
        mediaType: MEDIA_TYPES[name.slice(name.lastIndexOf('.')).toLowerCase()],
        data,
        name,
      })
    } catch {
      skipped += 1
    }
  }
  if (parts.length === 0) return { parts: [], note: `preview/ 里有 ${names.length} 个文件但一个都读不出来` }
  const size = Math.round(bytes / 1024)
  return {
    parts,
    note: `喂了 ${parts.length} 张预览图（共 ${size}KB）${skipped === 0 ? '' : `，另有 ${skipped} 张因限额跳过`}`,
  }
}

/** Compact one-line status, used by both the runner and the status tool. */
function statusLine(state) {
  if (state === undefined) return '没有这个项目'
  const stage = state.stage === undefined ? '?' : state.stage
  if (stage === 0) return `${state.project}：还没开跑 —— ${state.status ?? '未开始'}`
  const label = STAGE_LABEL[stage] ?? '?'
  const rework = state.rework === undefined || state.rework === 0 ? '' : `，已返工 ${state.rework} 次`
  const line = `${state.project}：第 ${stage} 段「${label}」 · ${state.status}${rework}`
  const tail = []
  if (typeof state.interruptedAt === 'string' && state.interruptedAt !== '') {
    tail.push(`上次中断于 ${state.interruptedAt}，跑 project_resume 续上`)
  }
  if (typeof state.lastError === 'string' && state.lastError !== '') {
    tail.push(`最后错误：${state.lastError.slice(0, 200)}`)
  }
  return tail.length === 0 ? line : `${line}\n  └ ${tail.join('；')}`
}

/**
 * Directories never worth reading to the planner: dependency trees, VCS
 * metadata, virtualenvs and build output. Without this the listing walks a
 * user's whole workspace including node_modules, which on a real project means
 * tens of thousands of files and tens of GB before the planner even starts.
 */
const LIST_SKIP_DIRS = new Set([
  '.project-flow', '.git', '.hg', '.svn',
  'node_modules', '.pnpm', 'bower_components',
  '.venv', 'venv', 'env', '__pycache__', '.mypy_cache', '.pytest_cache',
  '.next', '.nuxt', '.svelte-kit', 'dist', 'build', 'out', 'target',
  '.cache', '.gradle', '.idea', '.vscode', 'coverage',
])

/** How deep the listing descends, and how many entries it will ever collect. */
const LIST_MAX_DEPTH = 4
const LIST_MAX_ENTRIES = 4000

/**
 * A bounded, dependency-free directory listing for the planner prompt.
 *
 * `readdir(recursive)` cannot stop early and has no filter, so it is not used:
 * this walks breadth-first with its own budget instead. A workspace with no
 * such guard makes the first stage of every run take minutes.
 */
async function listFiles(dir, limit = 60) {
  const found = []
  let entries = 0
  let queue = [{ path: '', depth: 0 }]
  try {
    while (queue.length > 0 && found.length < limit * 6 && entries < LIST_MAX_ENTRIES) {
      const next = []
      for (const current of queue) {
        if (entries >= LIST_MAX_ENTRIES) break
        let dirents
        try {
          dirents = await readdir(current.path === '' ? dir : join(dir, current.path), { withFileTypes: true })
        } catch {
          continue
        }
        for (const dirent of dirents) {
          entries += 1
          if (entries > LIST_MAX_ENTRIES) break
          const relative = current.path === '' ? dirent.name : `${current.path}/${dirent.name}`
          if (dirent.isDirectory()) {
            if (LIST_SKIP_DIRS.has(dirent.name)) continue
            if (current.depth + 1 > LIST_MAX_DEPTH) continue
            next.push({ path: relative, depth: current.depth + 1 })
            continue
          }
          if (dirent.isFile()) found.push(relative)
        }
      }
      queue = next
    }
  } catch {
    return found.slice(0, limit)
  }
  return found.slice(0, limit)
}

/**
 * 从一个项目的磁盘产物算出「从哪一阶接着跑」。
 *
 * 只有一份：工具 project_resume、命令 /flow-continue、状态栏的「继续」按钮
 * 全部走这里。上一轮的做法是三处各写一遍，改一处另外两处就对不上。
 *
 * @returns { kind: 'plan' | 'no-state' | 'no-intent' | 'already-passed' | 'no-ticket', ... }
 */
async function buildResumePlan(cwd, project, settings) {
  let state = await readState(cwd, project)
  let healed = []
  if (state === undefined) {
    // state 没了就按产物重建一次，这是自愈，不是覆盖
    healed = await sweep(cwd, settings, project, true)
    state = await readState(cwd, project)
    if (state === undefined) return { kind: 'no-state', healed }
  }

  const intent = typeof state.intent === 'string' ? state.intent : ''
  const requirements = Array.isArray(state.requirements) ? state.requirements.map(String) : []
  if (intent === '' || requirements.length === 0) return { kind: 'no-intent', state, healed }

  const planArtifact = await readArtifact(cwd, project, ARTIFACT.plan)
  const planText = withoutHeading(extractSection(planArtifact, '## 施工任务书', true))
  const currentTicket = extractSection(planArtifact, '## 施工任务书')
  // 实施自述从 Execution_Log.md 的尾巴上取，日志是追加写的
  const logText = await readArtifact(cwd, project, ARTIFACT.log)
  const buildSummary = logText === undefined ? '' : logText.slice(-3000)

  const stage = typeof state.stage === 'number' ? state.stage : 0
  if (stage >= 4 && state.status === 'passed') {
    return { kind: 'already-passed', state, healed, stage, planText, buildSummary }
  }
  // 停在规划段的时候 Plan.md 还没写出来，没有施工任务书是正常的：
  // 从第 2 阶重跑规划就行，不该拦在这里。只有已经进过实施段才真的需要任务书。
  if (stage >= 3 && currentTicket === '') return { kind: 'no-ticket', state, healed, stage }

  return {
    kind: 'plan',
    state,
    healed,
    stage,
    options: {
      cwd,
      project,
      intent,
      requirements,
      constraints: '',
      maxRework: typeof state.maxRework === 'number' ? state.maxRework : settings.maxRework,
      seed: {
        startStage: Math.max(2, Math.min(stage, 4)),
        planText,
        currentTicket,
        buildSummary,
        rework: typeof state.rework === 'number' ? state.rework : 0,
        verdict: typeof state.verdict === 'string' ? state.verdict : '',
        issues: [],
        attempts: Array.isArray(state.attempts) ? state.attempts : [],
      },
      mode: `resume-from-stage-${stage}`,
    },
  }
}

/**
 * 挑一个「停住了、可以接着跑」的项目：优先最近中断的那个。
 *
 * 状态栏的继续按钮和 /flow-continue 不带项目名时用它，
 * 免得用户还得先记住项目叫什么。
 */
async function pickResumable(cwd, settings) {
  let names = []
  try {
    const entries = await readdir(join(cwd, '.project-flow'), { withFileTypes: true })
    names = entries.filter(entry => entry.isDirectory()).map(entry => entry.name)
  } catch {
    return undefined
  }
  let best
  for (const name of names) {
    if (panelStops.has(name)) continue
    const state = await readState(cwd, name)
    if (state === undefined) continue
    const stage = typeof state.stage === 'number' ? state.stage : 0
    if (stage >= 4 && state.status === 'passed') continue
    const at = typeof state.interruptedAt === 'string' ? state.interruptedAt : ''
    const score = `${at}|${typeof state.updatedAt === 'string' ? state.updatedAt : ''}`
    if (best === undefined || score > best.score) best = { name, score }
  }
  return best?.name
}

/** 上次用过的那个工作流目录记在这儿，一行路径。 */
const LAST_ROOT_FILE = 'project-flow.last-root'

/** 临时目录里算出来的东西不算数——测试和 e2e 都在那儿跑。 */
function isScratchPath(cwd) {
  try {
    const scratch = resolve(tmpdir()).toLowerCase()
    return resolve(cwd).toLowerCase().startsWith(scratch)
  } catch {
    return false
  }
}

/**
 * 最近一次算出来的状态栏快照。
 *
 * 只留在内存里，给 /plugins/dsh-project-flow/diag 读。
 * 状态栏不显示时，光看界面分不清「宿主算错了」还是「浏览器没拿到」，
 * 摆着这个至少能一眼分清。
 */
let lastPanelReport = null

/**
 * 最近一次算出来的完整快照，给 HTTP 读。
 *
 * 为什么要多这一份：命令那条路的返回值形状在不同 DSH 版本里不一样，
 * 客户端拿到的是 ok=false（实测过，宿主这边明明算成功了）。数据本身没问题，
 * 是那个包装不可靠。所以命令只负责触发计算，数据从 HTTP 取。
 */
/**
 * 最近一次算出来的状态栏数据，**按工作流根分开存**。
 *
 * 以前是整进程一个变量。于是：会话 A（工作流栏）算完写进去，
 * 会话 B（默认工作区栏）没算就把它读走了，两栏显示同一份内容。
 * 用户说的「两个项目的状态栏显示一样」有一半出在这里。
 */
const lastPanelByRoot = new Map()
/** 兼容旧调用方：最近一次写的那个快照（诊断接口还在读）。 */
let lastPanelFull = null

/**
 * 本机检测到的模型 id（去重后）。
 *
 * 价目表要覆盖「用户实际能选的模型」，而能选哪些只有 LLM 注册表知道。
 * 每次读到注册表就把这份缓存刷新一遍，预估和分钟级记账都读它。
 * 空数组是正常状态（还没探测过，或这台机器一个模型都没有）。
 */
let detectedModelIds = []

function stateHome() {
  return process.env.DSH_HOME ?? join(homedir(), '.dsh')
}

/**
 * 从一个会话 id 问出它当时的目录——磁盘版。
 *
 * 为什么要这个兜底：状态栏只带 sid 来（浏览器那边拿不到自己的路径），
 * 活着的会话表又可能取不到（服务没注入、或者会话已经不在内存里）。
 * 这时唯一还留着线索的就是磁盘。
 *
 * 数据源是 `.dsh/storages/session_projcache/sessions/<sid>.json`：
 * 那是明文 JSON，里面 `record.identity.cwd` 就是会话的目录。
 *
 * 为什么不解析 `.dsh/sessions/<转义目录名>/<sid>/`：那个目录名把 `-` 当分隔符，
 * 而真实路径里本来就可能有 `-`（deepseek-harness、default-workspace），
 * 反解出来是不准的，宁可不用。
 */
async function cwdFromSessionStore(sid) {
  if (typeof sid !== 'string' || sid === '') return undefined
  // sid 只可能是 id，不该带路径分隔符；挡一下，别让它变成越界读文件
  if (sid.includes('/') || sid.includes('\\') || sid.includes('..')) return undefined
  const file = join(stateHome(), 'storages', 'session_projcache', 'sessions', `${sid}.json`)
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    const cwd = parsed?.record?.identity?.cwd
    return typeof cwd === 'string' && cwd !== '' && isAbsolute(cwd) ? cwd : undefined
  } catch {
    return undefined
  }
}

/**
 * 记住这次用的是哪个工作流目录。
 *
 * 只记「真的在工作流里」的路径。临时目录、测试沙箱、被删掉的目录一律不记——
 * 以前不设这道闸，跑一次自动化测试就能把这个文件写成
 * `C:\...\Temp\工作流\pf-stop-XXXX`，之后用户在别的目录开会话，
 * 状态栏就冲着那个早就没了的临时目录去认，看着像插件坏了。
 */
async function rememberRoot(cwd) {
  try {
    if (typeof cwd !== 'string' || cwd === '' || !isAbsolute(cwd)) return
    // 临时区里的东西不算「我的工作流」：测试、eval、沙箱全在那儿。
    const scratch = resolve(tmpdir())
    const here = resolve(cwd)
    if (here === scratch || here.startsWith(`${scratch}${sep}`)) return
    if (!here.split(/[\\/]+/u).includes(FLOW_DIR_NAME)) return
    const file = join(stateHome(), LAST_ROOT_FILE)
    const current = await readFile(file, 'utf8').catch(() => '')
    if (current.trim() === here) return
    await mkdir(stateHome(), { recursive: true })
    await writeFileAtomic(file, `${here}\n`)
  } catch {
    // 记不住只影响跨目录显示，不该拖累任何正常流程
  }
}

async function dirExists(path) {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

/**
 * 从 cwd 往上找第一个叫「工作流」的祖先目录，找不到返回空。
 *
 * 为什么需要它：人在 `…\工作流\csv2md` 这种**项目目录**里开会话是常事，
 * 而项目记录全在 `…\工作流\.project-flow\` 下，不在项目目录里。
 * 只看「路径里有没有工作流」就把 cwd 当成根，等于去一个空目录里翻，
 * 翻到什么都没有，然后说「就绪」——用户看到的就是这个。
 */
function flowAncestor(cwd) {
  let current = resolve(cwd)
  for (;;) {
    if (basename(current) === FLOW_DIR_NAME) return current
    const parent = dirname(current)
    if (parent === current) return ''
    current = parent
  }
}

/** cwd 落在工作流根下面的第几层，就是哪个项目；不在下面返回空。 */
function focusOf(cwd, root) {
  if (root === '') return ''
  const here = resolve(cwd)
  if (here === resolve(root)) return ''
  const rel = relative(resolve(root), here)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return ''
  return rel.split(/[\\/]+/u)[0] ?? ''
}

/**
 * 状态栏该盯着哪个目录看。
 *
 * **只看当前目录**，绝不跨目录去抓别处的项目。
 *
 * 这条是用户明确要求的：他把工作区分成了「工作流」「aurabot」「默认工作区」
 * 几栏，工作模式的状态只属于工作流那一栏。在默认工作区里打开会话时，
 * 状态栏不该冒出工作流那边的「已通过」——那既不对应他眼前的东西，也是噪音。
 *
 * 唯一的例外是**工作流内部**的子目录：在 …\工作流\csv2md 里干活时，
 * 项目记录在上一层的 .project-flow 里，得回到根上去扫。
 */
async function watchRootOf(cwd, settings) {
  if (!insideFlow(cwd, settings)) return cwd
  // 工作区根本身：流程数据通常在它下面的「工作流」子目录里。
  // 用户的工作区根是 D:\新建文件夹 (4)，流程在 D:\新建文件夹 (4)\工作流——
  // 那才是他说的「工作流这一栏」，父目录自己的 .project-flow 是另一回事。
  const nested = join(resolve(cwd), FLOW_DIR_NAME)
  if (await dirExists(join(nested, '.project-flow'))) return nested
  // cwd 自己就有 .project-flow：它本身就是一个完整工作区，别再往上找
  if (await dirExists(join(cwd, '.project-flow'))) return cwd
  // 在工作流里、但落在某个项目目录下：回到工作流根
  const root = flowAncestor(cwd)
  return root === '' ? cwd : root
}

/**
 * 状态栏要的那点东西，一次性算好。
 *
 * 客户端自己也能从 .project-flow 里读，但这个函数让模型和命令也能问
 * 「现在什么状态」，两边口径一致。
 */
/**
 * 面板要的那一小份报告摘要。
 *
 * 不返回全文：面板一屏放不下，QA_Report.md 本身是给人读的散文。
 * 只留三样——还开着的问题、断言的分类计数、挂掉的那几条命令。
 *
 * 读不到就返回空结构，不报错：没跑过质检的项目本来就没有这份报告。
 */
async function panelReportOf(watch, name) {
  let text
  try {
    text = await readArtifact(watch, name, ARTIFACT.qa)
  } catch {
    text = undefined
  }
  const empty = { issues: [], assertions: { total: 0, pass: 0, fail: 0, unverified: 0 }, failed: [] }
  if (typeof text !== 'string' || text.trim() === '') return empty

  const all = parseIssueBlock(text)
  const assertions = parseAssertionBlock(text)
  const count = status => assertions.filter(item => item.status === status).length
  return {
    issues: all
      .filter(item => item.status === 'open' || item.status === 'reopened')
      .map(item => ({
        id: typeof item.id === 'string' ? item.id : '',
        severity: typeof item.severity === 'string' ? item.severity : '',
        location: typeof item.location === 'string' ? item.location.slice(0, 120) : '',
        claim: typeof item.claim === 'string' ? item.claim.slice(0, 160) : '',
        detect: typeof item.detect === 'string' ? item.detect.slice(0, 160) : '',
        status: item.status,
      })),
    assertions: {
      total: assertions.length,
      pass: count('pass'),
      fail: count('fail'),
      unverified: count('unverified'),
    },
    // 挂掉的命令单独拎出来。面板上要显示「哪一条、退出码多少」——
    // 只说「失败 1 条」等于让人再去翻文件。
    failed: assertions
      .filter(item => item.status === 'fail' || item.status === 'timeout' || item.status === 'denied')
      .map(item => ({
        req: item.req,
        cmd: typeof item.cmd === 'string' ? item.cmd.slice(0, 160) : '',
        exit: Number.isInteger(item.exit) ? item.exit : null,
        status: item.status,
      })),
  }
}

export async function panelSnapshot(cwd, settings, onlyProject, sessionId) {
  const watch = await watchRootOf(cwd, settings)
  const inside = insideFlow(cwd, settings)
  // cwd 落在工作流根下面的哪个子目录——那就是「当前这个任务」。
  // 人在 …\工作流\csv2md 里开会话，想看的是 csv2md，不是整张表。
  const focus = focusOf(cwd, watch)
  const route = (llmProvider, model) => (model === '' ? '继承主对话' : `${llmProvider}/${model}`)
  let names = []
  if (onlyProject !== undefined) {
    names = [onlyProject]
  } else {
    try {
      const entries = await readdir(join(watch, '.project-flow'), { withFileTypes: true })
      names = entries.filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
    } catch {
      names = []
    }
  }
  const projects = []
  for (const name of names) {
    const state = await readState(watch, name)
    if (state === undefined) continue
    const stage = typeof state.stage === 'number' ? state.stage : 0
    const runningEntry = panelStops.get(name)
    projects.push({
      project: name,
      stage,
      stageLabel: STAGE_LABEL[stage] ?? '?',
      status: typeof state.status === 'string' ? state.status : '',
      rework: typeof state.rework === 'number' ? state.rework : 0,
      maxRework: typeof state.maxRework === 'number' ? state.maxRework : settings.maxRework,
      // 未闭环问题数（P0+P1 的 open+reopened 数）：阶段灯旁那个 open: N。
      // 它和 rework 是两件事——一个是「还剩几件事」，一个是「花了几轮」。
      open: typeof state.openCritical === 'number' ? state.openCritical : (typeof state.openIssues === 'number' ? state.openIssues : 0),
      running: runningEntry !== undefined,
      /**
       * 这个项目是不是「你这个会话」开的。
       *
       * 两个项目同时跑的时候，running 会有两条，客户端以前取第一个，
       * 于是两个会话的状态栏显示同一个项目——看起来就像状态栏不独立。
       * 有了 mine，每个会话先认自己开的那个。
       */
      mine: runningEntry !== undefined
        && sessionId !== undefined
        && runningEntry.sessionId === sessionId,
      /**
       * 这个项目是不是「你这个对话」碰过的——跑完之后也算。
       *
       * mine 只覆盖「正在跑」，跑完就假了；状态栏靠这一条才能一个对话一个，
       * 而不是所有对话都退回显示同一个项目。
       *
       * 三种值，缺一不可：
       *   true     归我
       *   false    不归我（这个项目有归属记录，但里面没有我这个会话）
       *   null     未知归属——升级之前跑的老项目没有 ownerSessions，
       *            不能judge成「不是我的」，否则升级当天所有老项目一起消失
       */
      owned: sessionId !== undefined && Array.isArray(state.ownerSessions)
        ? state.ownerSessions.includes(sessionId)
        : null,
      // 已花掉的钱：每阶结束都会落盘，状态栏直接读，不用再算
      cost: state.cost === undefined ? undefined : {
        cny: state.cost.spentCny,
        usd: state.cost.spentUsd,
      },
      interruptedAt: state.interruptedAt ?? null,
      updatedAt: state.updatedAt ?? null,
      // 开工时间。面板要显示「这一轮跑了多久」——只有 updatedAt 算不出时长，
      // 而 state 里本来就有这一项，不用另存。
      startedAt: state.startedAt ?? null,
      verdict: typeof state.verdict === 'string' ? state.verdict : '',
      // 面板要能看到「还差哪几条」「哪条命令没过」。光有一个 open 数字
      // 说不出事，用户还得去翻 QA_Report.md——那正是这个面板想省掉的一步。
      //
      // 读不到就返回空数组，不报错：没跑过质检的项目本来就没有这份报告。
      report: await panelReportOf(watch, name),
    })
  }
  const snapshot = {
    // 面板顶栏那一行要显示插件版本。宿主自己读 package.json，不靠客户端猜。
    version: PKG_VERSION,
    // 算出来的时间。客户端靠它判断这份是不是自己刚触发的那一次——
    // 缓存是全进程共用的，不校验时间就会读到别的栏（工作流/默认工作区）的数据。
    at: nowIso(),
    // root 是「状态栏正在看的那个目录」，不一定等于当前工作目录：
    // 人在别处开会话时，看的仍然是他那个工作流。
    root: watch,
    // 只有「当前目录不能开工、而且看的确实是另一个目录」才算在看别处。
    // 在 …\工作流\csv2md 里开会话时 root 虽然是上一层的根，但那还是自己家，
    // 不能提示「当前目录不在工作流里」；反过来，没线索时看的就是当前目录，
    // 也不算「看别处」。
    watching: inside !== true && watch !== cwd,
    // 当前会话落在工作流里的哪个项目目录下；空表示没对着具体项目
    focus,
    // inside 只回答「能不能在当前目录开工」，和上面那个是两件事。
    inside,
    // 当前会话自己的目录。用户看到状态栏写「在看 C:\…」时要能分辨
    // 那是「我现在在哪儿」，不是「我的工作流在哪」。
    cwd,
    /**
     * 你的工作流到底在哪个目录。
     *
     * 配置里写死的 flowRoot 优先，并且会往下找一层真的装着 .project-flow 的
     * 「工作流」子目录。状态栏拿它来告诉用户「该切到哪儿」，
     * 不再把会话所在的 C 盘目录当成工作流位置——那正是用户报的那个疑问：
     * 「为什么工作流的目录是在 C 盘」。
     */
    wherePath: flowRootTargetOf(cwd, settings),
    flowRootConfigured: flowRootConfigured(settings),
    gate: flowModeOf(settings),
    // 不在工作流目录、但会自动建的时候，把该建的路径告诉界面。
    // 三个条件缺一不可：不在工作流里、确实在看当前目录（正在看别处时
    // 不该劝人在当前位置再建一个）、而且那个目录真的还不存在——
    // 它已经在那儿了还写「会自动建」就是在骗人。
    willCreate: inside !== true
      && watch === cwd
      && settings.autoCreateFlowDir === true
      && flowModeOf(settings) === 'strict'
      && !await dirExists(flowRootOf(cwd, settings))
      ? flowRootOf(cwd, settings)
      : undefined,
    domain: settings.domain ?? 'auto',
    routes: {
      intent: settings.intentModel === '' ? '主对话当前模型' : settings.intentModel,
      plan: route(settings.planProvider === '' ? '默认路由' : settings.planProvider, settings.planModel),
      build: route(settings.buildProvider === '' ? '默认路由' : settings.buildProvider, settings.buildModel),
      check: route(settings.checkProvider === '' ? '默认路由' : settings.checkProvider, settings.checkModel),
    },
    concurrency: { running: panelStops.size, limit: settings.maxConcurrentProjects },
    projects,
  }
  lastPanelReport = {
    at: nowIso(),
    cwd,
    root: watch,
    focus,
    inside,
    watching: watch !== cwd,
    gate: flowModeOf(settings),
    willCreate: snapshot.willCreate ?? null,
    projects: projects.map(item => `${item.project}:第${item.stage}阶 ${item.status}`),
  }
  // 临时目录里算出来的不算数：测试、e2e 全在那儿跑。
  // 让它覆盖缓存的话，真实会话会读到一份「没有项目的就绪」——
  // 这个坑刚踩过：跑完测试，每个会话的状态栏都变成「就绪」。
  if (!isScratchPath(cwd)) {
    lastPanelByRoot.set(watch, snapshot)
    lastPanelFull = snapshot
  }
  return snapshot
}

export function apply(ctx, config) {
  const pick = (value, fallback) => (value === undefined || value === '' ? fallback : value)

  /**
   * Live settings: the patch seeds them, but a JSON override file wins so the
   * model routes can be changed at runtime without restarting DSH. Resolved on
   * every use, so an edit applies to the next stage immediately.
   */
  const base = {
    provider: pick(config.provider, 'spawn'),
    intentModel: config.intentModel ?? '',
    planModel: config.planModel ?? '',
    buildModel: config.buildModel ?? '',
    checkModel: config.checkModel ?? '',
    planProvider: config.planProvider ?? '',
    buildProvider: config.buildProvider ?? '',
    checkProvider: config.checkProvider ?? '',
    maxRework: config.maxRework ?? 2,
    maxConcurrentProjects: config.maxConcurrentProjects ?? 2,
    maxStageRetries: config.maxStageRetries ?? 2,
    stageRetryDelayMs: config.stageRetryDelayMs ?? 3000,
    stageTimeoutMs: config.stageTimeoutMs ?? 900000,
    staleLockMs: config.staleLockMs ?? 1800000,
    snapshotEnabled: config.snapshotEnabled === undefined ? true : config.snapshotEnabled,
    snapshotExcludes: config.snapshotExcludes ?? '',
    snapshotKeep: Number.isInteger(config.snapshotKeep) ? config.snapshotKeep : 40,
    flowRoot: config.flowRoot ?? '',
    flowGate: config.flowGate ?? 'off',
    autoCreateFlowDir: config.autoCreateFlowDir === undefined ? true : config.autoCreateFlowDir,
    // 意图门控强度：off（默认，只由 project_run 自查）/ enforce（注册前置拦截）。
    // 少这一行的时候配置里写什么都没用——settingsOf() 会读成 undefined。
    intentGate: config.intentGate ?? 'off',
    desktopTools: config.desktopTools ?? 'auto',
    aesthetic: config.aesthetic ?? 'auto',
    aestheticImages: config.aestheticImages === undefined ? true : config.aestheticImages,
    aestheticSearch: config.aestheticSearch ?? 'auto',
    aestheticPatterns: config.aestheticPatterns ?? 3,
    aestheticLibrary: config.aestheticLibrary ?? '',
    domain: config.domain ?? 'auto',
    domainsDir: config.domainsDir ?? '',
    // 执行守护器和完成证据包的配置。这几个键少一个，settingsOf() 就会把它读成
    // undefined，配置文件里写什么都不生效——默认值必须和 Config 里的一一对齐。
    watchdogEnabled: config.watchdogEnabled === undefined ? true : config.watchdogEnabled,
    maxRepeatErrors: config.maxRepeatErrors ?? 3,
    silentMsPlan: config.silentMsPlan ?? 300000,
    silentMsBuild: config.silentMsBuild ?? 900000,
    silentMsCheck: config.silentMsCheck ?? 900000,
    budgetUsd: config.budgetUsd ?? 10,
    priceTable: config.priceTable ?? '',
    testCommand: config.testCommand ?? 'auto',
    testTimeoutMs: config.testTimeoutMs ?? 600000,
    cnyRate: config.cnyRate ?? 7,
    // 断言执行器：白名单、单条超时、输出留尾的长度。
    checkAllowedCommands: config.checkAllowedCommands ?? '',
    checkStrictEval: config.checkStrictEval === true,
    checkTimeoutMs: config.checkTimeoutMs ?? 120000,
    checkStdoutTailChars: config.checkStdoutTailChars ?? 8000,
  }

  const overridePaths = () => {
    const home = process.env.DSH_HOME
      ?? join(homedir(), '.dsh')
    // A per-profile override next to the profile, plus one shared location.
    const candidates = [
      join(home, 'project-flow.json'),
    ]
    if (process.env.DSH_PROFILE !== undefined) {
      candidates.unshift(join(home, `project-flow.${process.env.DSH_PROFILE}.json`))
    }
    return candidates
  }

  const readOverride = () => {
    // Every candidate is merged, later files winning: a per-profile file sits
    // first only in write order, so a leftover shared file still contributes the
    // keys the profile file never set instead of being silently ignored.
    const merged = {}
    for (const file of overridePaths().slice().reverse()) {
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8'))
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          Object.assign(merged, parsed)
        }
      } catch {
        // A missing or malformed override simply yields no changes.
      }
    }
    return merged
  }

  /** The effective settings: patch values overlaid with any saved override. */
  /**
 * 把 "provider model" / "provider/model" 拆成 { provider, model }。
 *
 * 界面的模型下拉给的是带前缀的整串，而子会话要的是分开的两样东西：
 * `startActivation` 的 provider 和 `agentOptions.model`。不拆就会把整串
 * 当模型名塞进去，pi-ai 会报 `has no configured model "qwen-token-plan deepseek-v4-pro"`
 * ——实测踩过，三段全卡死，日志里只有一句「起不来」。
 */
function splitRoute(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '') return { provider: '', model: '' }
  const slash = text.indexOf('/')
  if (slash > 0) {
    return { provider: text.slice(0, slash).trim(), model: text.slice(slash + 1).trim() }
  }
  const space = text.indexOf(' ')
  if (space > 0) {
    return { provider: text.slice(0, space).trim(), model: text.slice(space + 1).trim() }
  }
  return { provider: '', model: text }
}

  const settingsOf = () => {
    const override = readOverride()
    const merged = { ...base }
    for (const key of Object.keys(base)) {
      const value = override[key]
      if (value === undefined || value === null || value === '') continue
      if (typeof base[key] === 'number') {
        // 毫秒数、次数、美元预算只收非负整数。汇率是例外：7.2 / 0.85 这种
        // 小数要能进来，否则只能用整数汇率，折算出来的钱永远是错的。
        const accepted = FLOAT_SETTINGS.has(key)
          ? typeof value === 'number' && Number.isFinite(value) && value > 0
          : typeof value === 'number' && Number.isInteger(value) && value >= 0
        if (accepted) merged[key] = value
        continue
      }
      if (typeof base[key] === 'boolean') {
        if (typeof value === 'boolean') merged[key] = value
        continue
      }
      if (typeof value === 'string') merged[key] = value
    }
    // 模型字段允许写成 "provider model" 或 "provider/model"：界面的下拉给的就是
    // 这种带前缀的串。直接把它当模型名传给子会话会失败得很难看——
    // pi-ai 会报 "has no configured model \"qwen-token-plan deepseek-v4-pro\""，
    // 整串被当成一个模型 id。这里拆开，provider 归 provider，model 归 model。
    for (const [modelKey, providerKey] of [
      ['planModel', 'planProvider'],
      ['buildModel', 'buildProvider'],
      ['checkModel', 'checkProvider'],
    ]) {
      const split = splitRoute(merged[modelKey])
      if (split.provider === '') continue
      merged[modelKey] = split.model
      if (merged[providerKey] === '') merged[providerKey] = split.provider
    }
    merged.intentModel = splitRoute(merged.intentModel).model
    // 旧的 xxxProvider 里可能写着 spawn —— 那是 subagent 后端名，不是 LLM 路由。
    // 混在一起用会得到 "no subagent provider registered for workbuddy" 这种错。
    // 这里统一：xxxProvider 只表示 LLM provider，后端名一律归空。
    const BACKEND_NAMES = new Set(['spawn', 'fork', 'in-process', 'cli', 'acp'])
    for (const key of ['planProvider', 'buildProvider', 'checkProvider']) {
      if (BACKEND_NAMES.has(merged[key])) merged[key] = ''
    }
    return merged
  }

  /** The configured exclude list, split into gitignore-style lines. */
  const snapshotExcludesOf = settings => {
    const raw = typeof settings.snapshotExcludes === 'string' ? settings.snapshotExcludes : ''
    const extra = raw.split(/[\n,]/u).map(line => line.trim()).filter(line => line !== '')
    return extra.length === 0 ? DEFAULT_SNAPSHOT_EXCLUDES : [...DEFAULT_SNAPSHOT_EXCLUDES, ...extra]
  }

  const writeOverride = async patch => {
    const target = overridePaths()[0]
    await mkdir(dirname(target), { recursive: true })
    let previous = {}
    try {
      previous = JSON.parse(await readFile(target, 'utf8'))
    } catch {
      previous = {}
    }
    const next = { ...previous, ...patch }
    await writeFile(target, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    return { file: target, value: next }
  }

  const overrideFile = () => overridePaths()[0]


  const runTool = defineTool({
    name: 'project_run',
    description: '跑一个项目的规划、实施、质检三段流水，返回一份压缩结果。三段各开独立子会话，彼此只传任务书不传过程，所以对话里只留这一个结果。要在和用户确认完意图、列好要求清单之后再调用。',
    parameters: {
      project: {
        type: 'string',
        required: true,
        description: '项目简称，小写加连字符；会作为 .project-flow/ 下的产物目录名。',
      },
      intent: {
        type: 'string',
        required: true,
        description: '确认过的意图，一段话，用用户自己的说法。',
      },
      requirements: {
        type: 'array',
        required: true,
        items: { type: 'string' },
        description: '用户的要求，一条一行，要能逐条核对。质检环节会照着这些逐项验。要带断言就在这一条里加一行 `check: <命令>`，或者改用 checks 参数。',
      },
      checks: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['req', 'check'],
          properties: {
            req: { type: 'integer', description: 'requirements 里第几条，1 起。' },
            check: { type: 'string', description: '一条命令，退出码等于 checkExit（默认 0）才算过。' },
            checkExit: { type: 'integer', description: '期望退出码，默认 0。' },
          },
        },
        description: '每条要求的可执行判据：写进 Requirement.md 的前置块，第 4 阶由插件自己跑，不看模型怎么说。',
      },
      constraints: {
        type: 'string',
        description: '边界：不能碰的文件、不要用的技术、预算或风格限制。',
      },
      forbidden: {
        type: 'array',
        items: { type: 'string' },
        description: '不许碰的路径（目录或文件，相对绝对都行）。实施段跑完会拿它比对台账，碰到就判 FAIL 并要求回滚。',
      },
      doneWhen: {
        type: 'array',
        items: { type: 'string' },
        description: '算做完的判据，一句话一条。和 requirements 一起写进 contract.json，每一阶都会重贴。',
      },
      intentConfidence: {
        type: 'integer',
        required: true,
        description: `你现在对用户真实意图的把握，0-100。低于 ${INTENT_CONFIDENCE_FLOOR} 会直接拒绝执行——继续问，别硬跑。`,
      },
      questionsAsked: {
        type: 'integer',
        required: true,
        description: '第 1 段你实际问过用户几个问题（一次一个）。0 会被拒：没问过就宣称有把握，通常是拿猜测当事实。',
      },
      blindspots: {
        type: 'object',
        required: true,
        additionalProperties: false,
        description: '《需求完备度自查表》的盲区清单。五个键都要给结论，留空一个就拒绝执行，override 也放不过去。',
        properties: {
          permissions: { type: 'string', description: '权限：谁来做、要不要授权、账号凭证归谁、有没有动不到的东西。' },
          concurrency: { type: 'string', description: '并发：同时几个人用、会不会撞车、要不要排队加锁、量级多大。' },
          edge_cases: { type: 'string', description: '异常边界：出错怎么办、空数据、超时、重试、失败能不能回滚。' },
          stack: { type: 'string', description: '技术栈：用什么语言框架、跑在哪、能不能加依赖、跟现有代码怎么接。' },
          data_flow: { type: 'string', description: '数据流向：数据从哪来到哪去、存哪儿、谁能读、要不要脱敏或留存。' },
        },
      },
      assumptions: {
        type: 'array',
        items: { type: 'string' },
        description: '你没问、但按默认值定了的地方，一条一句。这些会写进 Requirement.md，质检时逐条核。',
      },
      override: {
        type: 'boolean',
        description: `用户明确说「就按这个做、别再问了」时传 true，跳过 ${INTENT_CONFIDENCE_FLOOR} 分门槛。必须同时给 overrideReason。`,
      },
      overrideReason: {
        type: 'string',
        description: 'override 放行的依据：用户原话。没写会被拒。',
      },
      maxRework: {
        type: 'integer',
        description: '最多返工几次，超过就停机问你。不填用配置里的值。',
      },
      restart: {
        type: 'boolean',
        description: '默认 false：同一个项目再跑一次会自动接上未完成的那一段，已经跑过的不重做。true 才是真的推倒重来，Requirement.md 会按这次的意图重写。',
      },
      cwd: {
        type: 'string',
        description: '产物放哪个绝对目录；不填就用当前对话的工作目录。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['project', 'outcome', 'stage', 'rework', 'plan', 'buildSummary', 'verdict', 'issues', 'artifacts', 'note'],
        properties: {
          project: { type: 'string' },
          outcome: { type: 'string' },
          stage: { type: 'integer' },
          rework: { type: 'integer' },
          plan: { type: 'string' },
          buildSummary: { type: 'string' },
          verdict: { type: 'string' },
          issues: { type: 'array', items: { type: 'string' } },
          artifacts: { type: 'string' },
          note: { type: 'string' },
          evidence: { type: 'string' },
          evidenceDigest: { type: 'string' },
          // 钱：开工前是预估，跑完是实际。两个都要给——用户明确要求过
          // 「执行前估算、完成后按各模型费率统计成人民币」。
          estimate: { type: 'string' },
          cost: { type: 'string' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: [
          statusLine({ project: value.project, stage: value.stage, status: value.outcome, rework: value.rework }),
          value.verdict,
          value.note,
          value.estimate === undefined || value.estimate === '' ? '' : value.estimate,
          value.cost === undefined || value.cost === '' ? '' : value.cost,
        ].filter(part => part !== '').join('\n'),
      }],
    },
    async execute(args, exec) {
      const parent = exec.agent
      if (parent === undefined) throw new Error('project_run requires a calling agent')
      // Stage 1 gate: refuse to spend three child agents on a guessed intent.
      const confirmation = assertIntentConverged({
        confidence: args.intentConfidence,
        questionsAsked: args.questionsAsked,
        blindspots: args.blindspots,
        assumptions: args.assumptions,
        overridden: args.override,
        overrideReason: args.overrideReason,
      })
      // 存一份给前置门控用：这次过了，下一个会推进的工具就不该再被同一道门拦。
      rememberReadiness(parent, {
        score: confirmation.confidence,
        blindspots: confirmation.blindspots,
        assumptions: confirmation.assumptions,
      })
      const settings = settingsOf()
      if (running.has(args.project)) throw new Error(`项目 ${args.project} 正在运行，等这一轮结束`)
      if (running.size >= settings.maxConcurrentProjects) {
        throw new Error(`同时只能跑 ${settings.maxConcurrentProjects} 个项目，先等一个跑完`)
      }
      let cwd = args.cwd !== undefined && isAbsolute(args.cwd) ? args.cwd : cwdOf(ctx, parent)
      // 这道门是给人的，不是给模型的。但「建目录」这一步不该也压给人：
      // 不在工作流目录里就先替他建出来，然后把这次的工作目录指过去。
      // 边界没松——活还是在「工作流」里干——只是不用他自己去 mkdir 再切工作区。
      //
      // 但**配了绝对 flowRoot 就不许挪**：那代表用户明确表态「只在那儿用」。
      // 擅自把活挪过去，会在用户工程目录旁边另起一个 .project-flow，
      // 项目就散了——用户的原话是「默认工作区里不可以跑工作流」。
      let createError
      let createAttempt
      if (!flowRootConfigured(settings)
        && settings.autoCreateFlowDir === true
        && flowModeOf(settings) === 'strict'
        && !insideFlow(cwd, settings)) {
        const ensured = await ensureFlowRoot(cwd, settings)
        if (ensured.created === true) cwd = ensured.root
        // 建不出来要留话：后面那句拒绝只说「不在工作流目录里」，看不出是权限问题。
        createError = ensured.error
        createAttempt = ensured.attempted
      }
      // 在这儿开过工就记下来：下次在别的目录打开会话，状态栏照样知道该看哪儿。
      // 不记的话，人一换目录，那边就只剩一句「未启用」——正是用户报的那个问题。
      if (insideFlow(cwd, settings)) void rememberRoot(cwd)
      if (!insideFlow(cwd, settings)) {
        return {
          project: args.project,
          outcome: 'blocked',
          stage: 0,
          rework: 0,
          plan: '',
          buildSummary: '',
          verdict: `不在「${FLOW_DIR_NAME}」目录里`,
          issues: [],
          artifacts: stateDir(cwd, args.project),
          note: flowGateMessage(cwd, settings) + (createError === undefined ? '' : `\n\n工作流目录本来该自动建出来的，但建失败了：${createAttempt}\n${createError}\n换个能写的盘，或者把 flowRoot 配成你确定有权限的绝对路径。`),
        }
      }
      // 门控过了就记下来：下次在同一个目录开工，五格能直接沿用，不用再问用户一遍。
      void writeRememberedContext(cwd, {
        project: args.project,
        intent: args.intent,
        blindspots: confirmation.blindspots,
        assumptions: confirmation.assumptions,
      })
      // 幂等入口：同一个项目再调一次 project_run，不该把已经跑过的段推倒重来。
      // 有未完成的 state 就自动接上去，要真正重开才传 restart: true。
      if (args.restart !== true) {
        const existing = await readState(cwd, args.project)
        const unfinished = existing !== undefined
          && !(typeof existing.stage === 'number' && existing.stage >= 4 && existing.status === 'passed')
        if (unfinished) {
          const plan = await buildResumePlan(cwd, args.project, settings)
          if (plan.kind === 'plan') {
            await logLine(cwd, args.project, `project_run 命中未完成的第 ${plan.stage} 段，自动改走续跑`)
            return executeRun({
              ...plan.options,
              parent,
              signal: exec.signal,
              mode: `${plan.options.mode}（project_run 自动续跑）`,
            }).then(result => decorateCost(result, settings, args.requirements, cwd))
          }
        }
      }
      return executeRun({
        cwd,
        project: args.project,
        intent: args.intent,
        requirements: args.requirements,
        checks: args.checks,
        constraints: args.constraints ?? '',
        forbidden: args.forbidden,
        doneWhen: args.doneWhen,
        confirmation,
        maxRework: args.maxRework ?? settings.maxRework,
        parent,
        signal: exec.signal,
        seed: undefined,
        mode: 'run',
      }).then(result => decorateCost(result, settings, args.requirements, cwd))
    },
  })

  // Continue a run that died with its process: the artifacts on disk are the
  // state, so nothing is repeated that already passed its stage.
  const resumeTool = defineTool({
    name: 'project_resume',
    description: '接续一个被中断的项目（进程崩溃、插件重载、窗口被杀、某一段报错后停机）。按 .project-flow 里留下的产物重建上下文，从中断的那一段接着跑，已经通过的段不重做。',
    parameters: {
      project: {
        type: 'string',
        required: true,
        description: '要续跑的项目名，即 .project-flow/ 下那个目录名。',
      },
      cwd: {
        type: 'string',
        description: '.project-flow 所在的绝对目录；不填就用当前对话的工作目录。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['project', 'outcome', 'stage', 'rework', 'plan', 'buildSummary', 'verdict', 'issues', 'artifacts', 'note'],
        properties: {
          project: { type: 'string' },
          outcome: { type: 'string' },
          stage: { type: 'integer' },
          rework: { type: 'integer' },
          plan: { type: 'string' },
          buildSummary: { type: 'string' },
          verdict: { type: 'string' },
          issues: { type: 'array', items: { type: 'string' } },
          artifacts: { type: 'string' },
          note: { type: 'string' },
          evidence: { type: 'string' },
          evidenceDigest: { type: 'string' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `${statusLine({ project: value.project, stage: value.stage, status: value.outcome, rework: value.rework })}\n${value.verdict}\n${value.note}`,
      }],
    },
    async execute(args, exec) {
      const parent = exec.agent
      if (parent === undefined) throw new Error('project_resume requires a calling agent')
      const settings = settingsOf()
      let cwd = args.cwd !== undefined && isAbsolute(args.cwd) ? args.cwd : cwdOf(ctx, parent)
      const project = args.project
      // 续跑同一个道理：配了绝对 flowRoot 就不挪，让调用方按门控拒绝并说清该去哪。
      if (!flowRootConfigured(settings)
        && settings.autoCreateFlowDir === true
        && flowModeOf(settings) === 'strict'
        && !insideFlow(cwd, settings)) {
        const ensured = await ensureFlowRoot(cwd, settings)
        if (ensured.created === true) cwd = ensured.root
      }
      // 在这儿开过工就记下来：下次在别的目录打开会话，状态栏照样知道该看哪儿。
      // 不记的话，人一换目录，那边就只剩一句「未启用」——正是用户报的那个问题。
      if (insideFlow(cwd, settings)) void rememberRoot(cwd)
      const artifacts = stateDir(cwd, project)
      if (!insideFlow(cwd, settings)) {
        const gate = flowGateMessage(cwd, settings)
        return {
          project,
          outcome: 'blocked',
          stage: 0,
          rework: 0,
          plan: '',
          buildSummary: '',
          verdict: `不在「${FLOW_DIR_NAME}」目录里`,
          issues: [],
          artifacts,
          note: gate,
        }
      }
      const give = note => ({
        project,
        outcome: 'blocked',
        stage: 0,
        rework: 0,
        plan: '',
        buildSummary: '',
        verdict: '',
        issues: [],
        artifacts,
        note,
      })
      if (running.has(project)) throw new Error(`项目 ${project} 正在运行，等这一轮结束`)
      if (running.size >= settings.maxConcurrentProjects) {
        throw new Error(`同时只能跑 ${settings.maxConcurrentProjects} 个项目，先等一个跑完`)
      }

      const plan = await buildResumePlan(cwd, project, settings)
      if (plan.kind === 'no-state') {
        return give(`找不到 ${project} 的 state.json，按产物也重建不出来。先跑 project_doctor 看诊断，必要时重新 project_run。${plan.healed.join('；')}`)
      }
      if (plan.kind === 'no-intent') {
        return give(`state.json 里没记下当初的意图和要求。把 ${ARTIFACT.requirement} 补成一份完整任务书改掉 state.json，或者重新 project_run 一遍。`)
      }
      if (plan.kind === 'already-passed') {
        return {
          ...give(''),
          outcome: 'passed',
          stage: 4,
          rework: typeof plan.state.rework === 'number' ? plan.state.rework : 0,
          plan: plan.planText,
          buildSummary: plan.buildSummary,
          verdict: typeof plan.state.verdict === 'string' ? plan.state.verdict : '这一轮已经过了质检',
          note: `四阶已经走完，没有要续的活。产物在 ${stateDir(cwd, project)}。`,
        }
      }
      if (plan.kind === 'no-ticket') {
        return give(`没有可用的施工任务书（${ARTIFACT.plan} 缺失或格式不对），从实施段接不上。跑 project_doctor 检查产物，或重新 project_run。`)
      }

      return executeRun({ ...plan.options, parent, signal: exec.signal })
    },
  })

  // Diagnose-only by default: a self-heal that silently rewrites state is worse
  // than a stale state someone can look at.
  const doctorTool = defineTool({
    name: 'project_doctor',
    description: '检查 .project-flow 的健康状况：遗留锁、损坏的 state.json、开了头没收尾的阶段。默认只报告；fix=true 才动手，会移开死锁、按产物重建 state、把没收尾的段标成中断。',
    parameters: {
      project: {
        type: 'string',
        description: '只检查这一个项目；不填就检查工作目录下全部项目。',
      },
      fix: {
        type: 'boolean',
        description: 'true 才动手修；不填只报告，不改任何文件。',
      },
      cwd: {
        type: 'string',
        description: '.project-flow 所在的绝对目录；不填就用当前对话的工作目录。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['line', 'actions'],
        properties: {
          line: { type: 'string' },
          actions: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: [value.line, ...value.actions].join('\n'),
      }],
    },
    async execute(args, exec) {
      const settings = settingsOf()
      const cwd = args.cwd !== undefined && isAbsolute(args.cwd) ? args.cwd : cwdOf(ctx, exec.agent)
      const fix = args.fix === true
      const actions = await sweep(cwd, settings, args.project, fix)
      return {
        line: actions.length === 0
          ? '没发现问题：没有遗留锁，state.json 都在，也没有悬空没收尾的阶段。'
          : `${actions.length} 处需要处理（${fix ? '已尝试修复' : '只报告，未改动任何文件'}）：`,
        actions,
      }
    },
  })

  /**
   * Lock, heal, run, unlock. Shared by project_run and project_resume. Always
   * releases the lock in `finally`, so even a thrown error cannot leave the
   * project wedged for the next attempt.
   */
  const executeRun = async options => {
    const { cwd, project } = options
    // Every tool that writes under `.project-flow/<project>` funnels through
    // here, so one check covers them all.
    assertProjectName(project)
    const settings = settingsOf()
    // 契约落盘：要求 + 不许碰 + 算做完。
    //
    // 每一阶的 prompt 都会把这份重贴一遍，所以上下文压缩带走的东西它带不走。
    // 只写一次、每轮复用，不在这里覆盖用户的既定约定——resume 时 options 里
    // 没有 requirements，那就读回原来那份继续用。
    const contractBefore = await readContract(cwd, project)
    let contract = contractBefore
    if (Array.isArray(options.requirements) && options.requirements.length > 0) {
      contract = await writeContract(cwd, project, {
        requirements: options.requirements,
        forbidden: options.forbidden,
        doneWhen: options.doneWhen,
      })
      // 契约换了要说一声：判据被换过而没人提，比判据写错更糟。
      if (contractBefore !== undefined && contractBefore.sha !== contract.sha) {
        await logLine(
          cwd,
          project,
          `契约变了（${String(contractBefore.sha ?? '').slice(0, 8)} → ${contract.sha.slice(0, 8)}），这一轮按新的算`,
        )
      }
    }
    // flow.yaml 写错了就别开跑：跑到一半才发现配置不对，钱已经花出去了。
    // 没有 flow.yaml 时 configured=false，这一段整段跳过，行为和 0.8.x 逐条一致。
    const flowResolution = await resolveFlow(cwd, project)
    if (flowResolution.configured) {
      if (flowResolution.errors.length > 0) {
        throw new Error(`项目 ${project} 的 flow.yaml 有问题，先改好再跑：\n${describeFlowProblems(flowResolution)}`)
      }
      // 执行器的顺序语义是「按位置认」：第 1 个=需求、第 2 个=规划、第 3 个=
      // 实施、最后 1 个=质检，中间那些是插在实施和质检之间的额外阶段。
      // 少于四个就没法凑出这四件事，直接拒。
      if (flowResolution.flow.phases.length < 4) {
        throw new Error(
          `项目 ${project} 的 flow.yaml 只有 ${flowResolution.flow.phases.length} 个环节，至少要四个：`
          + '需求、规划、实施、质检。顺序按位置认，中间多出来的会插在实施和质检之间跑。',
        )
      }
    }
    const activeFlow = flowResolution.flow
    // 顺手把模型配置落一份给状态栏：它只读文件，不调命令
    void writePanelFile(cwd, settings)
    // 状态栏的停止按钮要有东西可停。这一轮自己的开关，和外面传进来的信号合成一份，
    // 任何一个 abort 都算数。
    const stop = new AbortController()
    // 连 sessionId 一起记：状态栏要回答「这个项目是不是我这个会话开的」。
    // 两个项目同时跑时，光看 running 的话每个会话都会看到同一个（排在前面的那个），
    // 于是两条状态栏显示一模一样的内容——用户报的就是这个。
    panelStops.set(project, {
      controller: stop,
      sessionId: options.parent?.id ?? options.parent?.session?.id,
    })

    // 记下「这个项目被哪些会话碰过」，落盘。
    //
    // 上面那个 panelStops 只在本轮运行期间有效——跑完就清掉，于是 mine 变假，
    // 状态栏退回「全表第一个项目」，所有对话看到的都是同一个。用户说的
    // 「所有工作区对话共用一条状态栏」就是这条退路造成的。
    // 落盘之后，跑完、重启、隔天回来都还认得出来。
    //
    // 存数组不是单个值：A 对话开的项目，B 对话可以接着 resume，两边都该看得见。
    // 只留最近 8 个，防止长年累月越攒越长。
    const panelSessionId = options.parent?.id ?? options.parent?.session?.id
    if (typeof panelSessionId === 'string' && panelSessionId !== '') {
      const before = await readState(cwd, project)
      const owners = Array.isArray(before?.ownerSessions)
        ? before.ownerSessions.filter(item => typeof item === 'string' && item !== '')
        : []
      if (!owners.includes(panelSessionId)) {
        await writeState(cwd, project, { ownerSessions: [...owners, panelSessionId].slice(-8) })
      }
    }
    const signal = mergeSignals(options.signal, stop.signal)
    const claim = await acquireLock(cwd, project, settings)
    if (claim.ok !== true) {
      const holder = claim.holder ?? {}
      throw new Error(`项目 ${project} 有另一个实例在跑（pid ${holder.pid ?? '?'}，心跳 ${holder.heartbeatAt ?? '?'}）。等它结束；确认它已经死了就跑 project_doctor fix=true 清锁。`)
    }

    const healed = await sweep(cwd, settings, project, true)
    for (const line of healed) await logLine(cwd, project, `自愈：${line}`)

    const heartbeat = setInterval(() => {
      void touchLock(cwd, project)
    }, 60000)
    heartbeat.unref?.()

    // 守护器每个项目一个。三个熔断共享同一个 AbortController，
    // 谁先触发都是 abort 掉这一整轮。
    const watchdog = settings.watchdogEnabled === false
      ? undefined
      : new Watchdog({
        cwd,
        logPath: join(stateDir(cwd, project), ARTIFACT.log),
        // 价目表带上本机检测到的模型：换任何模型都算得出钱，
        // 不会因为查不到就一律按最贵兜底。
        settings: { ...settings, priceTable: priceTableNow(settings) },
      })
    watchdog?.setWindows({
      plan: settings.silentMsPlan,
      build: settings.silentMsBuild,
      check: settings.silentMsCheck,
    })

    const task = (async () => {
      try {
        const outcome = await runPipeline({ ...options, signal, settings, healed, watchdog })
        // runStage 见到 abort 会把这一阶当成「没正常结束」退回来，不走异常，
        // 所以除了 catch，这里也要认一次：用户按了停止，就不该报成阶段失败。
        if (stop.signal.aborted === true && outcome.outcome !== 'passed') {
          const stoppedAt = typeof outcome.stage === 'number' ? outcome.stage : 2
          await logLine(cwd, project, `按你的要求停止，停在第 ${stoppedAt} 段`)
          await writeState(cwd, project, {
            status: 'stopped',
            interruptedAt: nowIso(),
            lastError: '用户手动停止',
          })
          return {
            ...outcome,
            outcome: 'stopped',
            verdict: `已停止，停在第 ${stoppedAt} 段（第${STAGE_LABEL[stoppedAt] ?? '?'}）`,
            issues: [],
            note: await writeNextStep(cwd, project, explainStop({
            stage: stoppedAt,
            verdict: '你按的停止',
            reason: '是你让它停的，不是它自己坏了，也不是判定失败。',
            resumable: true,
            next: `点状态栏的「继续」，或者直接跟我说「继续」，从第 ${stoppedAt} 阶接着跑，前面跑过的不重做。`,
          })),
          }
        }
        return outcome
      } catch (error) {
        // 面板或 /flow-stop 按的停止：不是故障。写清状态、留住进度，正常返回，
        // 这样聊天里不会多一张红色的错误卡，用户点「继续」就能接着跑。
        if (stop.signal.aborted === true && !(error instanceof WatchdogFault)) {
          const done = await readState(cwd, project)
          const stoppedAt = typeof done?.stage === 'number' ? done.stage : 2
          await logLine(cwd, project, `按你的要求停止，停在第 ${stoppedAt} 段`)
          await writeState(cwd, project, {
            status: 'stopped',
            interruptedAt: nowIso(),
            lastError: '用户手动停止',
          })
          return {
            project,
            artifacts: stateDir(cwd, project),
            outcome: 'stopped',
            stage: stoppedAt,
            rework: typeof done?.rework === 'number' ? done.rework : 0,
            plan: '',
            buildSummary: '',
            verdict: `已停止，停在第 ${stoppedAt} 段（第${STAGE_LABEL[stoppedAt] ?? '?'}）`,
            issues: [],
            evidence: '',
            evidenceDigest: '',
            note: await writeNextStep(cwd, project, explainStop({
            stage: stoppedAt,
            verdict: '你按的停止',
            reason: '是你让它停的，不是它自己坏了，也不是判定失败。',
            resumable: true,
            next: `点状态栏的「继续」，或者直接跟我说「继续」，从第 ${stoppedAt} 阶接着跑，前面跑过的不重做。`,
          })),
          }
        }
        // 熔断不是故障重试能解决的事：存好进度、停机、等人接手。
        if (error instanceof WatchdogFault) {
          await logLine(cwd, project, `执行守护器熔断：${error.detail}`)
          await writeState(cwd, project, {
            stage: 3,
            status: 'watchdog-tripped',
            interruptedAt: nowIso(),
            lastError: `[${error.code}] ${error.detail}`,
            watchdog: watchdog?.snapshot(),
          })
          return {
            project,
            artifacts: stateDir(cwd, project),
            outcome: 'stopped',
            stage: 3,
            rework: typeof options.seed?.rework === 'number' ? options.seed.rework : 0,
            plan: '',
            buildSummary: '',
            verdict: `执行守护器熔断：${error.detail}`,
            issues: [error.code],
            note: await writeNextStep(cwd, project, explainStop({
            stage: 3,
            verdict: `守护器熔断：${error.code}`,
            reason: `执行守护器把这一轮掐了——${error.detail}。累计约 $${(watchdog?.spentUsd ?? 0).toFixed(4)}。`,
            resumable: true,
            next: '「继续」会从第 3 阶接着跑。但先想一件事：触发熔断说明这活要么太散、要么在原地打转，直接把断点接上多半还会再熔一次。',
          })),
          }
        }
        await logLine(cwd, project, `异常退出：${messageOf(error)}`)
        if (signal?.aborted === true) {
          await writeState(cwd, project, { interruptedAt: nowIso(), lastError: `已取消：${messageOf(error)}` })
        } else {
          await writeState(cwd, project, { interruptedAt: nowIso(), lastError: messageOf(error) })
        }
        throw error
      } finally {
        watchdog?.dispose()
        clearInterval(heartbeat)
        panelStops.delete(project)
        await releaseLock(cwd, project)
      }
    })()

    running.set(project, task)
    try {
      return await task
    } finally {
      running.delete(project)
    }
  }

  /**
   * The actual four-stage body. `seed` continues an interrupted run: it supplies
   * the plan ticket, the current ticket, the last build summary and the rework
   * count, and says which stage to start from.
   */
  const runPipeline = async options => {
    const { cwd, project, intent, requirements, checks, constraints, confirmation, maxRework, parent, signal, seed, settings, healed, mode, watchdog } = options
    const artifacts = stateDir(cwd, project)
    const routeNotes = []
    const noteRoute = note => {
      if (typeof note === 'string' && note !== '' && !routeNotes.includes(note)) routeNotes.push(note)
    }
    const healedNote = healed.length === 0 ? '' : `自愈记录：${healed.join('；')}`
    let snapshotNote = ''
    const craft = patch => ({
      project,
      artifacts,
      issues: [],
      ...patch,
      note: [patch.note, healedNote, snapshotNote, ...routeNotes]
        .filter(part => typeof part === 'string' && part !== '')
        .join(' '),
    })

    // Snapshots are the rollback substrate: one before every build attempt, so
    // the answer to "put the workspace back the way it was" already exists by
    // the time anyone asks. A missing git downgrades to a warning, never a stop.
    const excludes = snapshotExcludesOf(settings)
    const snapshotsOn = settings.snapshotEnabled === true
    // 快照保留上限：0 表示不截断，只增不删（老行为）。
    const snapshotKeep = Number.isInteger(settings.snapshotKeep) ? settings.snapshotKeep : 40
    const snap = async label => {
      if (!snapshotsOn) return ''
      const result = await takeSnapshot(cwd, project, label, { excludes, keep: snapshotKeep })
      if (result.ok !== true) {
        if (snapshotNote === '') snapshotNote = `快照不可用：${result.reason}`
        await logLine(cwd, project, `快照失败（${label}）：${result.reason}`)
        return ''
      }
      await logLine(cwd, project, `快照 ${label} → ${result.commit.slice(0, 8)}${result.reused === true ? '（无变化，复用）' : ''}`)
      return result.commit
    }
    const stageOptions = extra => ({
      parent,
      // 三条路都得接上：用户的会话取消、状态栏的停止按钮、守护器的熔断。
      // 原先是 `watchdog === undefined ? signal : watchdog.signal`，守护器一开，
      // 外面那个信号就被整个丢掉了——子会话在飞的时候谁也停不住它，
      // 只能等这一阶自己跑完，到 cancelled() 那个检查点才停。
      signal: mergeSignals(signal, watchdog?.signal),
      cwd,
      retries: settings.maxStageRetries,
      retryDelayMs: settings.stageRetryDelayMs,
      timeoutMs: settings.stageTimeoutMs,
      onAttempt: attempt => {
        // 每次 API 调用前查一次预算；超了直接抛，runStage 不会重试。
        watchdog?.beforeAttempt(extra.prompt)
        bumpAttempt(extra.stageKey, attempt)
        if (attempt > 0) void logLine(cwd, project, `${extra.label} 第 ${attempt + 1} 次尝试`)
      },
      /**
       * 告诉守护器「这一阶用的是哪个模型」。
       *
       * 以前压根没调过 beginStage，于是：
       *   - 模型一个都没登记，计费永远用最贵的兜底价（$0.60/$2.40）套全部 token，
       *     实施那几百万 token 按 kimi 的价算，报出来的钱能虚高四五倍；
       *   - 分阶静默窗口（规划 5 分钟 / 实施 15 分钟）从未生效，
       *     全部退回构造时的 silentMsBuild。
       * 两个毛病同源：守护器不知道自己在跑哪一阶、用的是谁。
       */
      onBegin: () => watchdog?.beginStage(STAGE_NO_OF[extra.stageKey], extra.model),
      // 子会话每出一步就顶一下心跳。这一条是修「静默挂死误判」的关键：
      // 没有它，一阶跑过静默窗口（实施/质检 900 秒）就必被判死，哪怕它一直在干活。
      onHeartbeat: () => watchdog?.touch(),
      onFail: (attempt, outcome) => {
        // 每次没成都写清原因：是超时、是被取消、还是子会话自己报错。
        // 没有这一行，日志读起来就是「又跑了一遍」，看不出问题在哪。
        const why = outcome.diagnostic ?? outcome.stopReason
        void logLine(cwd, project, `${extra.label} 第 ${attempt + 1} 次没成：${why}`)
      },
      ...extra,
    })
    const cancelled = () => {
      // 守护器熔断要抛自己的错，不能被「用户取消」那个分支吞掉。
      if (watchdog?.fault !== undefined) throw watchdog.fault
      return signal?.aborted === true ? signal.reason ?? new Error('aborted') : undefined
    }
    /**
     * 每阶结束把花费落盘。
     *
     * 以前只有熔断那一支才写 watchdog 快照，正常跑到一半停住、
     * 或者用户点状态栏看「这单花了多少」，都读不到任何数字——
     * 唯一有钱的地方是 PASS 之后的证据包。中间任何一步中断就等于没有账。
     * 现在每阶结束都写一次，随时能查。
     */
    const recordCost = async () => {
      if (watchdog === undefined) return
      try {
        const snap = watchdog.snapshot()
        await writeState(cwd, project, {
          cost: {
            spentUsd: snap.spentUsd,
            spentCny: snap.spentCny,
            cnyRate: snap.cnyRate,
            totalTokens: snap.totalTokens,
            tokens: snap.tokens,
            breakdown: snap.breakdown,
            updatedAt: nowIso(),
          },
        })
      } catch {
        // 记账失败不能拖垮流水
      }
    }
    /**
     * 生成完成证据包。只在质检 PASS 之后调一次。
     *
     * 五个字段各有来源，拿不到就如实写 null —— 比赛看的是证据，不是好看。
     */
    const emitEvidence = async ({ verdict: qaVerdict, issues: qaIssues, acceptableRisks, confirmation }) => {
      try {
        // testCommand 默认 auto：先猜一条能跑的，猜不到才算没跑。
        // 猜出来的命令要连同依据一起记进日志，否则事后看不懂这条命令哪来的。
        const chosen = settings.testCommand === '' || settings.testCommand === 'auto'
          ? await detectTestCommand(cwd)
          : { command: settings.testCommand, why: '配置里写的' }
        const test = await runTestCommand(
          chosen.command,
          // 产物常落在子目录里，探测会把该在哪跑一并告诉我
          chosen.cwd === undefined || chosen.cwd === '' ? cwd : chosen.cwd,
          settings.testTimeoutMs,
        )
        await logLine(cwd, project, `外部测试（${chosen.why}）：${test.command === '' ? '' : `${test.command} → `}${test.reason}`)

        // 拿不到就用 0 顶上。这里必须写成 ?. 再兜底：watchdog 关掉时是 undefined，
        // 老版本 Watchdog 上也没有 tokens，少一层兜底整份证据包就写不出来。
        const tokens = watchdog?.tokens ?? { input: 0, output: 0 }
        const price = priceOf(settings)
        const cost = costOf({
          inputTokens: tokens.input,
          outputTokens: tokens.output,
          pricing: price,
          cnyRate: settings.cnyRate,
        })

        // 文件行数从快照仓库取；没快照就只给清单，行数 null
        const gitRun = args => snapshotCommand(cwd, project, args, { timeoutMs: 300000 })
        const files = await collectFileChanges(gitRun, attempts, buildSummaryFiles(attempts))
        // 顺手从落盘的 QA_Report.md 再抠一遍风险，防止内存里的那份被截断
        const qaText = await readArtifact(cwd, project, ARTIFACT.qa)
        const fromFile = extractRisks(qaText)
        const state = await readState(cwd, project)

        const built = await buildEvidence({
          project,
          artifacts,
          startedAt: state0StartedAt,
          intent,
          requirements,
          test,
          cost,
          counters: {
            stageRetries: counters.retries,
            stageCalls: counters.calls,
            byStage: counters.byStage,
            reworks: rework,
            // state.rollbacks 是回滚记录数组（每项带 to/mode/at），长度就是次数。
            // 别在这儿写数字进去，会把这个数组覆盖掉。
            rollbacks: Array.isArray(state?.rollbacks) ? state.rollbacks.length : 0,
            // 返工次数真用完了才算 reached；一次没返工过不算
            maxReworkReached: maxRework > 0 && rework >= maxRework,
          },
          files,
          qa: {
            verdict: qaVerdict,
            reasons: qaIssues,
            acceptableRisks: fromFile.length > 0 ? fromFile : acceptableRisks,
          },
          assumptions: confirmation?.assumptions ?? [],
        })

        const path = await writeEvidence(artifacts, built)
        await logLine(cwd, project, `完成证据包：${path}`)
        return { path, digest: evidenceSummary(built, path) }
      } catch (error) {
        // 证据包生成失败不该把已经通过的验收打回去，但必须在日志里留痕
        await logLine(cwd, project, `证据包生成失败：${messageOf(error)}`)
        return { path: '', digest: `证据包生成失败：${messageOf(error)}` }
      }
    }

    // 证据包要的计数：calls 是每阶调了几次子会话（含第一次），
    // retries 才是多试的那几次——两者混用会让一次跑通的流程报「重试 3 次」。
    const counters = { calls: 0, retries: 0, byStage: { plan: 0, build: 0, check: 0 } }
    const bumpAttempt = (stageKey, attempt) => {
      counters.calls += 1
      if (attempt > 0) {
        counters.retries += 1
        if (counters.byStage[stageKey] !== undefined) counters.byStage[stageKey] += 1
      }
    }
    // 开局时间取 state.json 里的旧值；第一次跑没有旧值，就用现在。
    // 下面 writeState 写回同一个值，否则一续跑就把原始开工时间冲掉了。
    const state0StartedAt = (await readState(cwd, project))?.startedAt ?? nowIso()
    let planText = seed?.planText ?? ''
    let currentTicket = seed?.currentTicket ?? ''
    let buildSummary = seed?.buildSummary ?? ''
    let rework = seed?.rework ?? 0
    let verdict = seed?.verdict ?? ''
    const fromStage = seed?.startStage ?? 2
    let needBuild = fromStage <= 3
    const attempts = Array.isArray(seed?.attempts) ? [...seed.attempts] : []

    // 这次有没有视觉产出，一次算准，往下一路带着走——规划、实施、质检三阶都要用。
    // 判断依据是意图加要求：那是唯一能说明「要交什么」的东西。
    const aesthetic = resolveAesthetic(settings.aesthetic, intent, requirements.join('\n'))
    // 这一轮用到的版式骨架，和库的位置。三阶都要引用，所以必须在函数级——
    // 放进 `if (fromStage <= 2)` 里面，实施和质检会抛 ReferenceError，
    // 而 node --check 查不出来（那是作用域问题，不是语法问题）。
    let patterns = []
    const libraryFile = settings.aestheticLibrary === '' ? libraryPath() : settings.aestheticLibrary
    // 这次按哪个行当的口径做。用户加在 domainsDir 里的领域也算数——
    // 这是他改这个插件最省事的一条路：不改代码，加个 JSON。
    const domainsDir = settings.domainsDir === ''
      ? join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'project-flow', 'domains')
      : settings.domainsDir
    const userDomains = await loadUserDomains(readdir, readFile, domainsDir)
    const picked = resolveDomain(settings.domain, [intent, requirements.join('\n')], userDomains.domains)
    const domain = picked.domain
    // 桌面工具要不要露面：有视觉产出、或者行当本来就要在软件里核对时才提。
    // 写后端这种活提它纯属噪音，会让模型去翻一堆跟任务无关的工具。
    const useDesktop = shouldUseDesktop(settings.desktopTools, aesthetic.enabled, domain.id)

    await logLine(cwd, project, `开工（${mode}），从第 ${fromStage} 段起`)
    await logLine(cwd, project, `行当：${domain.name}（${picked.reason}）`)
    await writeState(cwd, project, {
      domain: { id: domain.id, name: domain.name, reason: picked.reason },
      stage: Math.min(fromStage, 4),
      status: 'running',
      intent,
      requirements,
      maxRework,
      startedAt: state0StartedAt,
      interruptedAt: undefined,
      lastError: undefined,
      routes: {
        intent: settings.intentModel === '' ? '继承主对话' : settings.intentModel,
        plan: `${settings.planProvider === '' ? '默认路由' : settings.planProvider}/${settings.planModel === '' ? '继承' : settings.planModel}`,
        build: `${settings.buildProvider === '' ? '默认路由' : settings.buildProvider}/${settings.buildModel === '' ? '继承' : settings.buildModel}`,
        check: `${settings.checkProvider === '' ? '默认路由' : settings.checkProvider}/${settings.checkModel === '' ? '继承' : settings.checkModel}`,
      },
    })

    if (fromStage <= 2) {
      // Record what stage 1 actually established, not just its conclusion: the
      // acceptance step needs to see whether the intent was asked for or guessed,
      // and every assumption named here is something to verify at the end.
      const convergence = confirmation === undefined
        ? ''
        : [
          '',
          '## 意图确认',
          '',
          `- 问过用户 ${confirmation.questionsAsked} 个问题`,
          `- 开跑时的把握：${confirmation.confidence} / 100`,
          ...(confirmation.overridden
            ? [`- 低于门槛放行，依据：${confirmation.overrideReason}`]
            : []),
          '- 盲区清单（五个维度都有结论才放行）：',
          ...Object.entries(confirmation.blindspots ?? {})
            .map(([key, line]) => `  - ${BLINDSPOT_LABELS[key] ?? key}：${line}`),
          ...(confirmation.assumptions.length === 0
            ? ['- 没有未确认的假设']
            : ['- 未提问、按默认值定的地方：', ...confirmation.assumptions.map(line => `  - ${line}`)]),
        ].join('\n')
      const existingRequirement = await readArtifact(cwd, project, ARTIFACT.requirement)
      // 续跑时 confirmation 是空的：这时候 requriement 已经在磁盘上，而且带着
      // 第 1 阶的盲区清单。用内存里那点 intent/requirements 盖一遍，只会把
      // 意图确认那段弄丢，第 4 阶质检就没得核了。所以只有真开跑（有 confirmation）
      // 或者文件根本不在的时候才写。
      if (confirmation !== undefined || existingRequirement === undefined || existingRequirement.trim() === '') {
        // 判据（check）和陈旧的散文一样，是这一阶写的，不是第 2 阶现编的：
        // 它进 Requirement.md 的前置块，从这里开始就是「用户的判据」，
        // 后面谁改它，第 4 阶的指纹都会认出来。
        const checkEntries = buildCheckEntries(requirements, checks)
        const front = renderRequirementChecks(checkEntries)
        const body = ticketBlock(
          '需求',
          `${intent}\n\n## 用户要求\n\n${requirements.map((line, index) => `${index + 1}. ${stripInlineCheck(line)}`).join('\n')}${convergence}`,
        )
        await saveArtifact(cwd, project, ARTIFACT.requirement, front === '' ? body : `${front}\n\n${body}`)
      }
      // 指纹每次进第 2 阶都落一份（包括续跑）：旧项目没有这个文件的时候，
      // 第 4 阶不能因为「没有基线」就跳过比对——那样等于谁都能事后补一条 check。
      await saveRequirementFingerprint(cwd, project)
      await writeState(cwd, project, { stage: 2, status: 'planning' })
      // ── 审美采集：去网上找骨架，攒进库 ──────────────────
      //
      // 放在规划之前，因为它要影响任务书。搜不到不影响后面：库里已有的照用，
      // 库是空的就按老样子跑，只是这次没有骨架可借。
      if (aesthetic.enabled === true) {
        let library = await loadLibrary(libraryFile)
        const wantsSearch = settings.aestheticSearch === 'always'
          || (settings.aestheticSearch === 'auto' && aesthetic.enabled === true)
        if (wantsSearch) {
          const existing = library.patterns
            .filter(pattern => aesthetic.carriers.includes(pattern.carrier))
            .slice(0, 8)
            .map(pattern => `- ${pattern.name}：${pattern.structure}`)
            .join('\n')
          const carrierLabels = AESTHETIC_CARRIER_LABELS(aesthetic.carriers)
          const collected = await runStage(ctx, stageOptions({
            provider: settings.provider,
            llmProvider: settings.planProvider,
            model: settings.planModel,
            label: `${project} 审美采集`,
            stageKey: 'search',
            prompt: SEARCH_RULES(carrierLabels, Math.max(settings.aestheticPatterns + 2, 5), existing),
          }))
          noteRoute(collected.routeNote)
          const parsed = collected.ok ? parseJsonBlock(collected.text, 'patterns') : undefined
          const incoming = Array.isArray(parsed?.patterns) ? parsed.patterns : []
          if (incoming.length > 0) {
            const merged = mergePatterns(library, incoming)
            library = merged.library
            await saveLibrary(library, libraryFile)
            await logLine(cwd, project, `审美采集：新增 ${merged.added} 条骨架，合并 ${merged.merged} 条`)
          } else {
            await logLine(cwd, project, `审美采集：这次没拿到新骨架${collected.ok ? '' : `（${collected.diagnostic ?? collected.stopReason}）`}`)
          }
        }
        patterns = pickPatterns(library, aesthetic.carriers, settings.aestheticPatterns)
        if (patterns.length > 0) {
          await writeState(cwd, project, {
            aestheticPatterns: patterns.map(pattern => ({ id: pattern.id, name: pattern.name })),
          })
        }
        await logLine(cwd, project, `用上 ${patterns.length} 条骨架：${patterns.map(pattern => pattern.name).join('、') || '（库还是空的）'}`)
      }
      // 记一笔：这一轮为什么启用了审美约束、命中的是哪类载体。
      // 质检和事后复盘都要看得到，否则「为什么这次多了这些要求」会说不清。
      if (aesthetic.enabled === true) {
        await writeState(cwd, project, {
          aesthetic: { mode: aesthetic.mode, carriers: aesthetic.carriers, reason: aesthetic.reason },
        })
        await logLine(cwd, project, `审美约束：${aesthetic.reason}`)
      }
      // 规划不再从内存拿 intent 变量，而是读刚落的 Requirement.md——
      // 这样它和用户之间就只剩这一个文件。
      const requirementText = await readArtifact(cwd, project, ARTIFACT.requirement)
      // flow.yaml 里 plan 环节写了 model 就用它，没写就用配置里的。
      const planRoute = stageModelOf(settings, (await resolveFlow(cwd, project)).flow, 2, {
        llmProvider: settings.planProvider,
        model: settings.planModel,
      })
      // 契约现场读一次，不引用外层变量——规划段和写契约那段不在同一个函数作用域里，
// 之前 activeFlow 就是这么踩的：看着在同一个函数，实际不是。
      const plannerContract = contractBlock(await readContract(cwd, project))
      const planned = await runStage(ctx, stageOptions({
        provider: planRoute.provider,
        llmProvider: planRoute.llmProvider,
        model: planRoute.model,
        label: `${project} 规划`,
        stageKey: 'plan',
        prompt: `${plannerContract}${plannerContract === '' ? '' : '\n\n'}${PLANNER_PROMPT(requirementText, constraints, (await listFiles(cwd)).join('\n'))}`
          + (aesthetic.enabled === true ? `${planNote(aesthetic.carriers)}\n${ceilingPlanNote(aesthetic.carriers)}\n${describePatterns(patterns)}` : '')
          + domainPlanNote(domain),
      }))
      noteRoute(planned.routeNote)
      await watchdog?.afterStage(planned)
      await recordCost()
      cancelled()
      if (!planned.ok) {
        const why = diagnoseEmptyError(planned.stopReason, planned.diagnostic)
        await writeState(cwd, project, {
          stage: 2,
          status: `规划失败：${planned.stopReason}`,
          lastError: why,
        })
        await logLine(cwd, project, `规划失败：${planned.stopReason}｜${why}`)
        return craft({
          outcome: 'blocked',
          stage: 2,
          rework: 0,
          plan: '',
          buildSummary: '',
          verdict: `规划环节重试 ${settings.maxStageRetries} 次后仍未正常结束（${planned.stopReason}）`,
          issues: [why],
          note: await writeNextStep(cwd, project, explainStop({
            stage: 2,
            verdict: '规划没跑完',
            reason: `规划这一阶连续试了 ${settings.maxStageRetries + 1} 次都没正常结束：${why}。`,
            resumable: true,
            next: '直接「继续」会重试规划，Requirement.md 不动——前面问过你的东西不用再答一遍。',
          })),
        })
      }
      const plan = parseJsonBlock(planned.text, 'buildTicket')
      planText = typeof plan?.plan === 'string' ? plan.plan : planned.text.slice(0, 600)
      currentTicket = typeof plan?.buildTicket === 'string' && plan.buildTicket.trim() !== ''
        ? plan.buildTicket
        : planned.text
      await saveArtifact(cwd, project, ARTIFACT.plan, ticketBlock(
        '规划与施工任务书',
        `${planText}\n\n## 施工任务书\n\n${currentTicket}`,
      ))
    }

    if (currentTicket === '') {
      await writeState(cwd, project, { stage: 2, status: 'plan-ticket-missing' })
      return craft({
        outcome: 'blocked',
        stage: 2,
        rework,
        plan: planText,
        buildSummary: '',
        verdict: '没有拿到施工任务书，进不了实施',
        note: await writeNextStep(cwd, project, explainStop({
          stage: 2,
          verdict: '没拿到施工任务书',
          reason: `规划跑完了，但 ${ARTIFACT.plan} 里没有「## 施工任务书」这一节，实施阶照着做的东西不存在。`,
          resumable: true,
          next: `要么你自己把任务书补进 ${ARTIFACT.plan} 再「继续」，要么让它重跑规划。`,
        })),
      })
    }

    for (;;) {
      cancelled()
      if (needBuild) {
        await writeState(cwd, project, {
          stage: 3,
          status: rework === 0 ? 'building' : `rework-${rework}`,
          rework,
        })
        // The pre-build snapshot is what "roll this attempt back" means later.
        const before = await snap(`实施前 R${rework + 1}`)
        // 返工循环里每轮都算一次：flow.yaml 里的 model 是这一轮的真相，
        // 不在循环外缓存——中途改了配置，下一轮就该按新的来。
        const buildRoute = stageModelOf(settings, (await resolveFlow(cwd, project)).flow, 3, {
          llmProvider: settings.buildProvider,
          model: settings.buildModel,
        })
        const built = await runStage(ctx, stageOptions({
          provider: buildRoute.provider,
          llmProvider: buildRoute.llmProvider,
          model: buildRoute.model,
          // 轮次用 rework+1：rework 是「已经返工过几次」，返工 1 次说明这是第 2 轮。
          // 之前写成 R${rework}，结果快照说「实施前 R2」、日志标签说「实施 R1」，
          // 对着日志数轮次会数错。
          label: `${project} 实施${rework === 0 ? '' : ` R${rework + 1}`}`,
          stageKey: 'build',
          // 实施只读 Plan.md；返工时额外读上一轮的 QA_Report.md。
          // 读什么由 STAGE_IO 决定，不在这里手工拼内存变量。
          prompt: `${BUILDER_RULES(rework)}${aesthetic.enabled === true ? `\n${buildRules(aesthetic.carriers)}\n${describePatterns(patterns)}` : ''}${domainBuildRules(domain)}${useDesktop ? desktopBuildNote() : ''}\n\n${await stageContext(cwd, project, 3, rework > 0 ? ['qa'] : [], (await resolveFlow(cwd, project)).flow, contractBlock(await readContract(cwd, project)))}`,
        }))
        noteRoute(built.routeNote)
        await watchdog?.afterStage(built)
        await recordCost()
        cancelled()
        if (!built.ok) {
          const why = diagnoseEmptyError(built.stopReason, built.diagnostic)
          await writeState(cwd, project, {
            stage: 3,
            status: `实施失败：${built.stopReason}`,
            rework,
            lastError: why,
          })
          await logLine(cwd, project, `实施失败：${built.stopReason}｜${why}`)
          return craft({
            outcome: 'blocked',
            stage: 3,
            rework,
            plan: planText,
            buildSummary: '',
            verdict: `实施环节重试 ${settings.maxStageRetries} 次后仍未正常结束（${built.stopReason}）`,
            issues: [why],
            note: await writeNextStep(cwd, project, explainStop({
            stage: 3,
            verdict: '实施没跑完',
            reason: `实施这一阶连续试了 ${settings.maxStageRetries + 1} 次都没正常结束：${why}。`,
            resumable: true,
            next: '「继续」会重跑实施，规划那一段不重做。如果同一个错反复出现，多半是任务书写得没法照着做，先看 run.log 再决定改任务书。',
          })),
          })
        }
        const build = parseJsonBlock(built.text, 'summary')
        buildSummary = typeof build?.summary === 'string' ? build.summary : built.text.slice(0, 800)
        await appendArtifact(cwd, project, ARTIFACT.log, ticketBlock(`实施 R${rework + 1}`, buildSummary))
        // 返工的修复台账：一条一行，只写「编号 → 改了什么 → 跑了哪条命令 → 结果」。
        // 这一节存在的意义是把「这轮到底修了哪几条」固定成事实，
        // 免得下一轮质检只能靠 diff 猜。
        const fixLog = renderFixLog(build?.fixes, rework + 1)
        if (fixLog !== '') await appendArtifact(cwd, project, ARTIFACT.log, fixLog)
        // Record what this attempt touched, so a precise rollback knows which
        // files to put back without needing the builder to be honest later.
        const claimed = normalizePaths(build?.files)
        let touched = claimed
        if (touched.length === 0 && before !== '') {
          touched = (await snapshotDiff(cwd, project, before)).map(entry => entry.path)
        }
        // ── 补丁台账：记录这一轮实施段真的写了哪些文件 ──
        // attempts 的文件清单来自实施段自述，可以说假话；台账记的是
        // 插件通过快照 diff 看到的实际改动。
        //
        // 每条都带上 `beforeCommit`（实施前那张快照）：执行到这里时工作区
        // 已经被改过了，唯一的旧内容来源就是那张快照。以前这里只存 beforeSha，
        // 回滚拿着一个哈希毫无办法，只能报「已被手改」，等于回滚从来没生效过。
        const batchId = `${project}-R${rework + 1}`
        if (touched.length > 0) {
          const ledgerEntries = []
          for (let i = 0; i < touched.length; i += 1) {
            const entry = await recordFileWrite(cwd, project, touched[i], batchId, 3, i + 1, before)
            ledgerEntries.push(entry)
          }
          // 写完之后再算 afterSha：此时文件已经是实施段改过的版本
          for (const entry of ledgerEntries) {
            const abs = join(cwd, entry.path)
            const afterSha = await fileSha256(abs)
            commitLedgerEntry(cwd, project, entry, afterSha)
          }
          await logLine(cwd, project, `补丁台账：${ledgerEntries.length} 条写入（batchId=${batchId}${before === '' ? '，无快照，回滚将不可用' : `，回滚点 ${before.slice(0, 8)}`}）`)
        }
        const after = await snap(`实施后 R${rework + 1}`)
        attempts.push({
          round: rework + 1,
          before: before === '' ? undefined : before,
          after: after === '' ? undefined : after,
          files: touched,
          claimedFiles: claimed,
          summary: buildSummary.slice(0, 400),
          at: nowIso(),
        })
        await writeState(cwd, project, { attempts })

        // ── 越界检查 ──────────────────────────────────────────
        //
        // 契约里的「不许碰」在这里兑现。只能写在写完文件之后：插件没有
        // 「工具调用前」那个钩子，拦不住第一次写，但能保证它跑不掉——
        // 判 FAIL、把契约原文贴回去、让人用台账把这批改动撤掉。
        //
        // touched 来自快照 diff，不是实施段自述，所以它说不说谎都一样。
        const guard = await readContract(cwd, project)
        const violated = touched
          .map(file => ({ file, rule: hitsForbidden(file, guard?.forbidden) }))
          .filter(item => item.rule !== '')
        if (violated.length > 0) {
          const detail = violated.map(item => `${item.file}（踩到「${item.rule}」）`).join('；')
          await writeState(cwd, project, {
            stage: 3,
            status: 'forbidden-touched',
            rework,
            lastError: detail,
          })
          await logLine(cwd, project, `越界：${detail}`)
          return craft({
            outcome: 'blocked',
            stage: 3,
            rework,
            plan: planText,
            buildSummary,
            verdict: `改了不许碰的地方：${detail}`,
            issues: [
              `越界改动：${detail}`,
              ...(Array.isArray(guard?.forbidden) ? guard.forbidden.map(line => `不许碰：${line}`) : []),
            ],
            note: await writeNextStep(cwd, project, explainStop({
              stage: 3,
              verdict: '越界',
              reason: `实施段改了契约里写着不许碰的路径：${detail}。`,
              resumable: true,
              next: '先 project_rollback mode="ledger" 把这批撤掉，再让实施段重做。契约原文在 .project-flow/<项目>/contract.json。',
            })),
          })
        }
        needBuild = false
      }

      // ── 中间阶段 ──────────────────────────────────────────────
      //
      // flow.yaml 允许在实施和质检之间插阶段（任务书举的例子是安全评审）。
      // 位置语义：前三个是需求/规划/实施，最后一个是质检，中间那些才是额外阶段。
      // 所以是 slice(3, -1) 而不是 slice(2, -1)——内置四阶下它切出空数组，
      // 一个都不跑，「没有 flow.yaml 时行为完全不变」就是在这一句兑现的。
      //
      // 中间阶段用通用子会话：读它声明的文件，按 instructions 干活。四阶各有
      // 专用 prompt，但未知阶段没法预先写专用 prompt，所以只能通用。没写
      // instructions 的直接跳过并记日志，不猜它想干什么——猜错了是白花钱。
      const middleFlow = (await resolveFlow(cwd, project)).flow
      const middlePhases = middleFlow.phases.slice(3, -1)
      for (const phase of middlePhases) {
        cancelled()
        const instruction = typeof phase.instructions === 'string' ? phase.instructions.trim() : ''
        if (instruction === '') {
          await logLine(cwd, project, `中间阶段 ${phase.id} 没写 instructions，跳过`)
          continue
        }
        await writeState(cwd, project, { stage: 3, status: `extra:${phase.id}`, rework })
        const inputs = []
        for (const file of phase.reads) {
          // 只喂产物文件。src/** 这类 glob 指的是代码目录，喂不进上下文，跳过。
          const text = await readArtifact(cwd, project, basename(file))
          if (text !== undefined) inputs.push(`## ${file}\n\n${text.trim()}`)
        }
        const extra = await runStage(ctx, stageOptions({
          provider: settings.provider,
          llmProvider: settings.planProvider,
          model: settings.planModel,
          label: `${project} ${phase.id}${rework === 0 ? '' : ` R${rework + 1}`}`,
          stageKey: phase.id,
          prompt: `${instruction}${inputs.length === 0 ? '' : `\n\n${inputs.join('\n\n')}`}`,
        }))
        noteRoute(extra.routeNote)
        await watchdog?.afterStage(extra)
        await recordCost()
        cancelled()
        if (!extra.ok) {
          const why = diagnoseEmptyError(extra.stopReason, extra.diagnostic)
          await writeState(cwd, project, {
            stage: 3,
            status: `中间阶段 ${phase.id} 失败`,
            rework,
            lastError: why,
          })
          await logLine(cwd, project, `中间阶段 ${phase.id} 失败：${extra.stopReason}｜${why}`)
          return craft({
            outcome: 'blocked',
            stage: 3,
            rework,
            plan: planText,
            buildSummary,
            verdict: `中间阶段 ${phase.id} 没跑完`,
            issues: [why],
            note: await writeNextStep(cwd, project, explainStop({
              stage: 3,
              verdict: `${phase.id} 没跑完`,
              reason: `中间阶段 ${phase.id} 试了 ${settings.maxStageRetries + 1} 次都没正常结束：${why}。`,
              resumable: true,
              next: '「继续」会从这个中间阶段接着跑，前面几阶不重做。',
            })),
          })
        }
        // 门禁只认「产物在不在」。intent 要问用户、verdict 属于质检那一段的
        // 职责、assertions 要跑命令——这些在这里重复一遍就是两套判定。
        const gateOfMiddle = phase.gate !== null && typeof phase.gate === 'object' ? phase.gate : {}
        if (gateOfMiddle.kind === 'artifact_present') {
          const produced = []
          for (const file of phase.writes) {
            const text = await readArtifact(cwd, project, basename(file))
            if (text !== undefined && text.trim() !== '') produced.push(file)
          }
          if (produced.length === 0) {
            const why = `中间阶段 ${phase.id} 跑完了，但没产出它声明的任何文件（${phase.writes.join('、') || 'writes 是空的'}）`
            await writeState(cwd, project, { stage: 3, status: `extra-missing:${phase.id}`, rework, lastError: why })
            await logLine(cwd, project, why)
            return craft({
              outcome: 'blocked',
              stage: 3,
              rework,
              plan: planText,
              buildSummary,
              verdict: why,
              issues: [why],
              note: await writeNextStep(cwd, project, explainStop({
                stage: 3,
                verdict: `中间阶段 ${phase.id} 没产出`,
                reason: why,
                resumable: true,
                next: '「继续」会重跑这个中间阶段，前面几阶不重做。',
              })),
            })
          }
        }
        await appendArtifact(
          cwd,
          project,
          ARTIFACT.log,
          ticketBlock(`${phase.id} R${rework + 1}`, typeof extra.text === 'string' ? extra.text.slice(0, 800) : ''),
        )
      }

      await writeState(cwd, project, {
        stage: 4,
        status: rework === 0 ? 'checking' : `checking R${rework}`,
        rework,
      })

      // ── 判据先跑，模型后判 ──────────────────────────────────
      //
      // 顺序很重要：命令先跑完，结果原样塞进质检的输入里。模型看到的不是
      // 「请你自己判断」，而是「这些命令的退出码在这里，照着解释」。它说 PASS
      // 也翻不了命令的案。
      const requirementForQa = await readArtifact(cwd, project, ARTIFACT.requirement) ?? ''
      const storedFingerprint = await readRequirementFingerprint(cwd, project)
      const checkEntries = parseRequirementChecks(requirementForQa)
      const liveFingerprint = requirementFingerprint(checkEntries)
      const fingerprintMissing = storedFingerprint === ''
      const fingerprintInvalid = !fingerprintMissing && !/^[0-9a-fA-F]{64}$/u.test(storedFingerprint)
      const fingerprintMismatch = !fingerprintMissing && !fingerprintInvalid && liveFingerprint !== storedFingerprint
      if (fingerprintMissing || fingerprintInvalid || fingerprintMismatch) {
        // 判据被改：第 2 阶定过的 check 现在和磁盘上的不一样，或者根本就没
        // 记过指纹（requirement.sha 缺失/非法）。考题被换过的那种情况下，
        // 跑出来的任何结论都不作数。
        const detail = fingerprintMissing
          ? 'requirement.sha 缺失（第 2 阶没跑或产物被删）'
          : fingerprintInvalid
            ? `requirement.sha 内容非法：不是 64 位十六进制（${storedFingerprint.slice(0, 20)}…）`
            : `指纹 ${storedFingerprint.slice(0, 12)} → ${liveFingerprint.slice(0, 12)}`
        await writeState(cwd, project, {
          stage: 4,
          status: 'criteria-tampered',
          rework,
          lastError: `判据被改：${detail}`,
        })
        await logLine(cwd, project, `判据被改：${detail}，停机`)
        return craft({
          outcome: 'blocked',
          stage: 4,
          rework,
          plan: planText,
          buildSummary,
          verdict: '判据被改',
          issues: [
            fingerprintMissing
              ? 'requirement.sha 缺失：第 2 阶没跑或产物被删，判据指纹没有基线，这一轮不跑命令。'
              : fingerprintInvalid
                ? `requirement.sha 内容非法（${storedFingerprint.slice(0, 24)}…），不是合法指纹，这一轮不跑命令。`
                : `Requirement.md 里 check 的指纹变了：第 2 阶记的是 ${storedFingerprint.slice(0, 16)}…，现在是 ${liveFingerprint.slice(0, 16)}…`,
            '这一轮不跑任何 check、也不出结论：考题的状态不对，跑出来的结果说明不了任何事。',
          ],
          note: await writeNextStep(cwd, project, explainStop({
            stage: 4,
            verdict: '判据被改',
            reason: fingerprintMissing
              ? 'requirement.sha 不存在：第 2 阶没跑，或者这个项目的 check 从来没被定稿过。'
              : fingerprintInvalid
                ? `requirement.sha 坏了：${storedFingerprint.slice(0, 24)}… 不是 64 位十六进制。`
                : `${ARTIFACT.requirement} 的 check 字段和第 2 阶定稿时算的 sha256 对不上：中途有人改了判据。`,
            resumable: true,
            next: fingerprintMissing || fingerprintInvalid
              ? '用 project_run 重开这个项目（会重新记指纹），不要手动补一个 sha 文件。'
              : `把 check 改回第 2 阶那一版，或者用 project_run 重开这个项目（会重新定稿并记新指纹）。`,
          })),
        })
      }
      const assertions = await runRequirementChecks({
        entries: checkEntries,
        cwd,
        allowed: allowedCommandsOf(settings),
        strictEval: settings.checkStrictEval === true,
        timeoutMs: settings.checkTimeoutMs,
        tailChars: settings.checkStdoutTailChars,
      })
      const gate = gateAssertions(assertions)
      if (Array.isArray(assertions) && assertions.length > 0) {
        await logLine(cwd, project, criteriaInPlay(assertions)
          ? `断言：${gate.verdict}｜过 ${gate.passed.length} / 未过 ${gate.failed.length} / 判不了 ${gate.unverified.length + gate.uncovered.length}`
          : `断言：这次一条 check 都没有（${assertions.length} 条要求全 unverified），结论只来自模型`)
      }

      // 先把质检要看的东西准备好：三个文件 + diff，视觉类任务再加预览图。
      //
      // diff 单独拿一次：它既要喂给质检，也要用来判断「上一轮判 closed 的问题
      // 是不是又被这轮改回去了」。同一个东西读两遍会漂。
      const diffForQa = await attemptDiff(cwd, project, attempts)
      // ── 越界检测：diff 里改的文件是否都在台账里 ──
      // 不在台账里的算「越界改动」——不是实施段写的，是别的来源改的。
      // 这种情况写进日志，但不阻断流程：用户手改的文件不该挡住质检。
      let outOfBoundsNote = ''
      try {
        const diffPaths = diffForQa?.ok === true
          ? diffForQa.text.split(/\r?\n/u)
              .filter(line => /^diff --git a\//u.test(line))
              .map(line => /^diff --git a\/(.+?) b\//u.exec(line)?.[1] ?? '')
              .filter(p => p !== '')
          : []
        if (diffPaths.length > 0) {
          const coverage = checkLedgerCoverage(cwd, project, diffPaths)
          if (coverage.outOfBounds.length > 0) {
            outOfBoundsNote = `越界改动 ${coverage.outOfBounds.length} 个文件（不在台账里）：${coverage.outOfBounds.slice(0, 5).join('、')}`
            await logLine(cwd, project, outOfBoundsNote)
          }
        }
      } catch {
        // 台账读不了就跳过越界检测，不阻断质检
      }
      // 上一轮的账本在这一轮报告覆盖之前读回来，否则跨轮就断了。
      const previousReport = await readArtifact(cwd, project, ARTIFACT.qa) ?? ''
      const previousIssues = parseIssueBlock(previousReport)
      const qaText = `${contractBlock(await readContract(cwd, project))}${QA_PROMPT(
        requirementForQa,
        await readArtifact(cwd, project, ARTIFACT.plan) ?? '',
        await readArtifact(cwd, project, ARTIFACT.log) ?? '',
        diffForQa,
        renderKnownIssues(previousIssues),
      )}${describeAssertions(gate)}${aesthetic.enabled === true ? checkRules(aesthetic.carriers) : ''}${domainQaChecks(domain)}${useDesktop ? desktopQaNote() : ''}`

      // 有预览图就喂进去。喂不了（模型不支持看图）也有退路：prompt 里已经写了
      // 「没有预览图就写审美未核」，不会静默放行。
      const preview = aesthetic.enabled === true && settings.aestheticImages === true
        // 只喂 3 张、总量压到 2MB：8 张 922KB 的图 base64 之后 1.2MB，
        // 请求会被直接拒掉（0.4 秒就 error，不是超时）。质检看的是整体观感，
        // 三张代表性页面足够判断，再多只会把请求撑爆。
        ? await previewImageParts(cwd, project, 3, 2 * 1024 * 1024)
        : { parts: [], note: '没启用' }
      if (aesthetic.enabled === true) {
        await logLine(cwd, project, `质检输入：${preview.note}`)
      }

      const checkRoute = stageModelOf(settings, (await resolveFlow(cwd, project)).flow, 4, {
        llmProvider: settings.checkProvider,
        model: settings.checkModel,
      })
      const checked = await runStage(ctx, stageOptions({
        provider: checkRoute.provider,
        llmProvider: checkRoute.llmProvider,
        model: checkRoute.model,
        label: `${project} 质检${rework === 0 ? '' : ` R${rework}`}`,
        stageKey: 'check',
        // 质检只读三个文件加一份 diff，不碰内存里的 intent / planText / buildSummary。
        // 它要判断的是「落盘的东西够不够」，不是「有人在对话里说了什么」。
        // diff 从快照仓库算，是这一轮真实改了什么——自述可以说假话，diff 不会。
        // 视觉类任务还要把预览图一并塞进去：看不见就别评。
        prompt: qaText,
        promptParts: qaText === '' ? undefined : [
          { type: 'text', text: qaText },
          ...preview.parts,
        ],
      }))
      noteRoute(checked.routeNote)
      await watchdog?.afterStage(checked)
      await recordCost()
      cancelled()
      if (!checked.ok) {
        const why = diagnoseEmptyError(checked.stopReason, checked.diagnostic)
        await writeState(cwd, project, {
          stage: 4,
          status: `质检失败：${checked.stopReason}`,
          rework,
          lastError: why,
        })
        await logLine(cwd, project, `质检失败：${checked.stopReason}｜${why}`)
        return craft({
          outcome: 'blocked',
          stage: 4,
          rework,
          plan: planText,
          buildSummary,
          verdict: `质检环节重试 ${settings.maxStageRetries} 次后仍未正常结束（${checked.stopReason}）`,
          issues: [why],
          note: await writeNextStep(cwd, project, explainStop({
            stage: 4,
            verdict: '质检没跑完',
            reason: `质检这一阶连续试了 ${settings.maxStageRetries + 1} 次都没正常结束：${why}。注意这不是判了 FAIL，是这个环节本身没跑完。`,
            resumable: true,
            next: '「继续」会重跑质检，实施那一段不重做，省一次子会话。',
          })),
        })
      }

      const check = parseJsonBlock(checked.text, 'verdict')
      let rawVerdict = typeof check?.verdict === 'string' ? check.verdict.trim().toUpperCase() : ''
      // 模型偶尔不按 JSON 给结论，但判词一般是写了的。
      //
      // 实测踩过：质检老老实实跑了五分钟、把每一页都核了，最后没用 ```json 围栏，
      // 于是一句结论都解析不到，整轮被判「没给出 PASS/FAIL」白扔。
      // 这里退一步：正文里找判词，取最后出现的那个——结论通常写在末尾。
      if (rawVerdict === '') {
        const text = typeof checked.text === 'string' ? checked.text : ''
        const upper = text.toUpperCase()
        const lastFail = upper.lastIndexOf('FAIL')
        const lastPass = upper.lastIndexOf('PASS')
        if (lastFail > lastPass) rawVerdict = 'FAIL'
        else if (lastPass > -1) rawVerdict = 'PASS'
        await logLine(cwd, project, rawVerdict === ''
          ? `质检既没 JSON 也没判词，正文 ${text.length} 字：${text.slice(0, 200).replace(/\s+/gu, ' ')}`
          : `质检没按 JSON 回，从正文里认出结论 ${rawVerdict}（正文 ${text.length} 字）`)
      }
      // 命令的结论压过模型的结论。只在「这一项目真写了判据」时生效：
      // 一条 check 都没有的项目（老的、纯文档的）照老路走，否则升级之后
      // 每个项目都会被判死，那不是加判据，那是把流程关了。
      const gateActive = criteriaInPlay(assertions)
      let passed = rawVerdict === 'PASS'
      verdict = rawVerdict === '' ? '质检没给出 PASS/FAIL' : rawVerdict
      if (gateActive && gate.verdict === 'FAIL') {
        passed = false
        verdict = `FAIL（断言未过 ${gate.failed.length} 条）`
      } else if (gateActive && gate.verdict === 'UNVERIFIED' && passed) {
        // 判不了不等于判过了。
        passed = false
        verdict = 'FAIL（有要求没有 check，判不了）'
      }

      // ── 问题台账：这一轮到底还剩几条没闭环 ──────────────────
      //
      // 模型给 JSON 就走 JSON；没给 JSON 才退回解析表格（表头必须声明严重级）。
      // 两条路都不通，这一轮就没有可执行的意见，按「没法照着改」停机。
      const incomingIssues = normalizeIncomingIssues(
        Array.isArray(check?.issues) && check.issues.length > 0 ? check.issues : parseIssueTables(typeof checked.text === 'string' ? checked.text : ''),
      )
      const ledger = mergeIssueRounds(previousIssues, incomingIssues, typeof diffForQa?.text === 'string' ? diffForQa.text : '')
      if (ledger.invalid.length > 0) {
        // detect / pass 缺一条，这条问题就没法验；整轮按 FAIL，别指望返工能补。
        passed = false
        verdict = 'FAIL（问题缺少可执行定义）'
      } else if (ledger.openCount > 0) {
        // 还有没闭环的问题，就不许算过——哪怕模型说 PASS。
        // 判词直接写「几条没闭环」：返工看的是这个数，不是 PASS/FAIL 两个词。
        passed = false
        verdict = `FAIL（${ledger.openCount} 条没闭环）`
      }

      // 骨架的反馈：这一轮用过的那几条，质检过了加分，没过减分。
      // 没有这个闭环，库只会越来越多，不会越来越准。
      if (patterns.length > 0 && aesthetic.enabled === true) {
        try {
          const current = await loadLibrary(libraryFile)
          const judged = feedbackPatterns(current, patterns.map(pattern => pattern.id), passed ? 'PASS' : 'FAIL')
          if (judged.touched > 0) {
            await saveLibrary(judged.library, libraryFile)
            await logLine(cwd, project, `骨架反馈：${judged.touched} 条记为 ${passed ? 'PASS' : 'FAIL'}`)
          }
        } catch {
          // 反馈失败不该影响这一轮结论
        }
      }
      // 只收 reasons，最多 5 条。上一轮那份「修正任务书」不再存在，
      // 返工依据就是这几条意见，所以每条都得写清哪里不达标。
      const parsedIssues = Array.isArray(check?.reasons)
        ? check.reasons.filter(item => typeof item === 'string' && item.trim() !== '').slice(0, 5)
        : []
      // 没解析出 JSON、但正文里确实写了东西：把正文前一段当理由留下来。
      // 一条理由都没有的 FAIL 只能停机，那一轮质检的五分钟就白跑了。
      const rawText = typeof checked.text === 'string' ? checked.text.trim() : ''
      const issues = parsedIssues.length > 0 || rawText === ''
        ? parsedIssues
        : [`质检没按 JSON 回，以下是它的原文（前 1200 字）：\n${rawText.slice(0, 1200)}`]
      // 断言没过的条目必须进 issues：第 3 阶返工只按这份清单改，
      // 命令的退出码不写进去，它就只改模型顺嘴提的那几条。
      if (gateActive && gate.verdict !== 'PASS') {
        for (const item of gate.failed) {
          const why = item.denied === true
            ? '被白名单拒了'
            : item.timeout === true
              ? '超时被收掉'
              : `退出码 ${item.exit ?? '?'}（期望 ${item.expectExit ?? 0}）`
          const tail = String(item.stdoutTail ?? '').trim().split(/\r?\n/u).slice(-6).join(' / ')
          issues.push(`第 ${item.req} 条判据没过：${item.cmd} ${why}${tail === '' ? '' : `｜输出尾巴：${tail}`}`)
        }
        for (const item of gate.unverified) {
          issues.push(`第 ${item.req} 条没有 check，判不了：这一条不能算过，得先在 Requirement.md 里给它写一条可执行的判据`)
        }
      }
      // 质检自己说「知道但接受」的风险，进证据包的 remaining_risks
      const acceptableRisks = Array.isArray(check?.acceptable_risks)
        ? check.acceptable_risks.filter(item => typeof item === 'string' && item.trim() !== '').slice(0, 8)
        : []

      // ── 问题台账：这一轮到底还剩几条没闭环 ──────────────────
      if (ledger.open.length > 0) {
        for (const item of ledger.open) {
          issues.push(`${item.id}｜${item.severity}｜${item.location || '（没写位置）'}｜${item.claim}`)
        }
      }
      await writeState(cwd, project, {
        openIssues: ledger.openCount,
        openCritical: ledger.openP0P1,
      })
      // 报告分两半：前置块给机器读（verdict + assertions），正文给人读。
      // 以前只有正文，第 3 阶返工时得靠模型再解释一遍「哪条没过」——那一遍解释
      // 就是二手信息，现在退出码直接躺着，谁读都一样。
      const assertionLine = (item) => {
        const tail = String(item.stdoutTail ?? '').trim().split(/\r?\n/u).slice(-3).join(' / ')
        return `- 第 ${item.req} 条：${item.status}｜${item.cmd === null || item.cmd === undefined ? '（没有 check）' : item.cmd}`
          + `｜exit ${typeof item.exit === 'number' ? item.exit : '-'}｜${item.durationMs}ms`
          + `${item.timeout === true ? '｜timeout' : ''}${item.denied === true ? '｜白名单拒绝' : ''}`
          + `${tail === '' ? '' : `｜${tail}`}`
      }
      const issueLedgerLine = (item) => {
        const head = `- ${item.id}｜${item.severity}｜${item.status}｜${item.location || '（没写位置）'}｜${item.claim}`
        const more = []
        if (item.detect !== '') more.push(`  检测：\`${item.detect}\``)
        if (item.pass !== '') more.push(`  通过标准：${item.pass}`)
        if (typeof item.note === 'string' && item.note !== '') more.push(`  备注：${item.note}`)
        return [head, ...more].join('\n')
      }
      const reportFront = renderQaFrontMatter({ verdict, round: rework, issues: ledger.issues, assertions })
      await saveArtifact(cwd, project, ARTIFACT.qa, `${reportFront}\n\n${ticketBlock(
        `质检结论：${verdict}`,
        [
          verdict,
          issues.length === 0 ? '' : `## 核过 / 不达标\n\n${issues.map(line => `- ${line}`).join('\n')}`,
          `## 问题台账\n\n${ledger.issues.length === 0
            ? '（这一轮没有提出具体问题）'
            : ledger.issues.map(issueLedgerLine).join('\n')}`,
          `## 断言\n\n${assertions.length === 0
            ? '（这次没有一条 check，结论只来自模型）'
            : assertions.map(assertionLine).join('\n')}`,
          // 单列一节，格式固定，证据包按标题抠条目
          `## 可接受的风险\n\n${acceptableRisks.length === 0
            ? '（无）'
            : acceptableRisks.map(line => `- ${line}`).join('\n')}`,
        ].filter(part => part !== '').join('\n\n'),
      )}`)

      // 判据没定义导致的 FAIL，返工修不了：命令是第 1 阶定的，第 3 阶改不了考题。
      // 这种情况直接停，说清要补什么，别让它白跑一轮返工。
      if (gateActive && gate.verdict === 'UNVERIFIED' && gate.failed.length === 0) {
        await writeState(cwd, project, { stage: 4, status: 'qa-unverified', rework, verdict })
        await logLine(cwd, project, `质检：${gate.unverified.length + gate.uncovered.length} 条要求没有 check，判不了 PASS，停机等补判据`)
        return craft({
          outcome: 'blocked',
          stage: 4,
          rework,
          plan: planText,
          buildSummary,
          verdict,
          issues,
          note: await writeNextStep(cwd, project, explainStop({
            stage: 4,
            verdict: '有要求没有 check，判不了',
            reason: `第 ${gate.unverified.length + gate.uncovered.length} 条要求没写 check，没有可执行的判据，按规矩不能算 PASS。返工也补不上——判据是第 1 阶定的，第 3 阶改不了。`,
            resumable: true,
            next: `在 ${ARTIFACT.requirement} 的 checks 前置块里给这几条补上 check（或者下次 project_run 时用 checks 参数），再「继续」。`,
          })),
        })
      }

      // 问题缺少可执行定义：detect / pass 缺一条，这条意见就没法验。
      // 这不是实现的问题，返工照着一句模糊的话改只会越改越散，所以停机。
      if (ledger.invalid.length > 0) {
        await writeState(cwd, project, { stage: 4, status: 'qa-issues-undefined', rework, verdict })
        await logLine(cwd, project, `质检报告有 ${ledger.invalid.length} 条问题没写全 detect/pass，整轮 FAIL`)
        return craft({
          outcome: 'blocked',
          stage: 4,
          rework,
          plan: planText,
          buildSummary,
          verdict,
          issues,
          note: await writeNextStep(cwd, project, explainStop({
            stage: 4,
            verdict: '问题缺少可执行定义',
            reason: `${ledger.invalid.map(item => item.id).join('、')} 没有写全 detect / pass。没有验法的问题，下一轮改没改都说不清，返工也是瞎改。`,
            resumable: true,
            next: '「继续」会让质检重出一轮意见。要是每次都这样，说明任务书里那条要求本身没法验，先把要求写具体。',
          })),
        })
      }

      if (passed) {
        await writeState(cwd, project, { stage: 4, status: 'passed', rework, verdict, openIssues: 0, openCritical: 0 })
        await logLine(cwd, project, `质检通过（返工 ${rework} 次，问题全部闭环）`)

        // 验收的最后一步：跑外部测试拿 exit code，再把整轮的事实写成 JSON。
        // 质检说 PASS 只代表「按需求做的」，测试才是「能不能跑」——两件事分开记。
        // 落盘失败多半是瞬时问题（临时文件被占、git 还没写完索引），重试一次再认。
        let evidence
        for (let attempt = 0; attempt < 2; attempt += 1) {
          evidence = await emitEvidence({
            verdict,
            issues,
            acceptableRisks,
            confirmation,
          })
          if (evidence.path !== '') break
          if (attempt === 0) await logLine(cwd, project, '证据包没落盘，重试一次')
        }
        return craft({
          outcome: 'passed',
          stage: 4,
          rework,
          plan: planText,
          buildSummary,
          verdict,
          issues,
          evidence: evidence?.path ?? '',
          evidenceDigest: evidence?.digest ?? '',
          note: rework === 0
            ? `一次质检通过。产物在 ${artifacts}。\n${evidence?.digest ?? ''}`
            : `返工 ${rework} 次后通过。\n${evidence?.digest ?? ''}`
        })
      }

      // 同一条问题连着三轮没闭环：停，别再空转。report 已经写明卡在哪几条。
      if (ledger.stuck.length > 0) {
        verdict = `${ledger.stuck.length} 条问题连续 3 轮没闭环`
        await writeState(cwd, project, { stage: 4, status: 'stuck-open-issues', rework, verdict })
        await logLine(cwd, project, `连续 3 轮没闭环：${ledger.stuck.map(item => item.id).join('、')}，停机`)
        return craft({
          outcome: 'stopped',
          stage: 4,
          rework,
          plan: planText,
          buildSummary,
          verdict,
          issues,
          note: await writeNextStep(cwd, project, explainStop({
            stage: 4,
            verdict: `${ledger.stuck.length} 条问题连续 3 轮没闭环`,
            reason: `卡在这几条：${ledger.stuck.map(item => `${item.id} ${item.claim}`).join('；')}。同样的意见返第三遍还是没过，说明不是没看见，是做不到或者判据本身有问题。`,
            resumable: true,
            next: '要么你自己动手改这几处，要么把这条要求放宽（改 Requirement.md）再「继续」。原样再来一轮只会再停一次。',
          })),
        })
      }

      // 返工判据从「判了 FAIL 就返工」改成「还有没闭环的问题才返工」。
      // 一条待办都没有的 FAIL 去返工，等于让实施段自己猜哪里不对。
      //
      // 例外：判据（check）自己没过。那不是「没问题」，是有一条明确的可执行判据
      // 在报错——报告里的断言那节就是待办，照它改得动。
      const assertionActionable = gateActive && gate.verdict === 'FAIL'
      if (ledger.openCount === 0 && assertionActionable !== true) {
        await writeState(cwd, project, { stage: 4, status: 'qa-failed-no-issues', rework, openIssues: 0 })
        await logLine(cwd, project, `质检判 FAIL 但没有未闭环问题（${ledger.issues.length} 条台账）`)
        return craft({
          outcome: 'blocked',
          stage: 4,
          rework,
          plan: planText,
          buildSummary,
          verdict,
          issues,
          note: await writeNextStep(cwd, project, explainStop({
            stage: 4,
            verdict: '质检判 FAIL 但没有可返工的问题',
            reason: `${ARTIFACT.qa} 里没有一条 open 的问题，返工没有目标。`
              + `（这轮台账 ${ledger.issues.length} 条：${ledger.issues.map(item => `${item.id}=${item.status}`).join('、') || '空的'}）`,
            resumable: true,
            next: '「继续」会让它重跑质检，通常能给出一份带 detect / pass 的问题清单；老这样说明任务书里的要求太抽象，得先把要求写具体。',
          })),
        })
      }
      rework += 1
      if (rework > maxRework) {
        await writeState(cwd, project, { stage: 4, status: 'stopped-after-rework-limit', rework: rework - 1 })
        await logLine(cwd, project, `返工上限 ${maxRework} 次用完，停机；未闭环 ${ledger.openCount} 条`)
        return craft({
          outcome: 'stopped',
          stage: 4,
          rework: rework - 1,
          plan: planText,
          buildSummary,
          verdict,
          issues,
          note: await writeNextStep(cwd, project, explainStop({
            stage: 4,
            verdict: `返工 ${rework - 1} 次仍有 ${ledger.openCount} 条没闭环`,
            reason: `返工上限 ${maxRework} 次用完了，还卡在这几条：${ledger.open.slice(0, 3).map(item => `${item.id} ${item.claim}`).join('；')}`,
            resumable: true,
            next: '三条路：你自己动手改；把要求放宽（改 Requirement.md）再「继续」；或者放弃这个项目。继续循环下去只会空烧钱，所以故意停在这里。',
          })),
        })
      }
      // 修正任务书不再生成：第三阶返工时读的是 QA_Report.md 本身。
      await logLine(cwd, project, `R${rework} 返工：未闭环 ${ledger.openCount} 条（${ledger.open.map(item => item.id).join('、')}）`)
      needBuild = true
    }
  }

  const snapshotsTool = defineTool({
    name: 'project_snapshots',
    description: '列出某个项目的全部快照与每次实施动了哪些文件，供回滚选取目标。只读。',
    parameters: {
      project: {
        type: 'string',
        required: true,
        description: '项目名，即 .project-flow/ 下那个目录名。',
      },
      limit: {
        type: 'integer',
        description: '最多列几条，默认 20。',
      },
      cwd: {
        type: 'string',
        description: '.project-flow 所在的绝对目录；不填就用当前对话的工作目录。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['line', 'entries'],
        properties: {
          line: { type: 'string' },
          entries: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: [value.line, ...value.entries].join('\n'),
      }],
    },
    async execute(args, exec) {
      const cwd = args.cwd !== undefined && isAbsolute(args.cwd) ? args.cwd : cwdOf(ctx, exec.agent)
      const project = assertProjectName(args.project)
      const limit = typeof args.limit === 'number' && args.limit > 0 ? args.limit : 20
      if (await gitAvailable() !== true) {
        return { line: `项目 ${project}：这台机器上没有可用的 git，快照与回滚不可用。`, entries: [] }
      }
      const state = await readState(cwd, project)
      const attempts = Array.isArray(state?.attempts) ? state.attempts : []
      const snaps = await listSnapshots(cwd, project, limit)
      if (snaps.length === 0) {
        return {
          line: attempts.length === 0
            ? `项目 ${project}：还没有快照（第 3 段实施前才会打第一张）。`
            : `项目 ${project}：state.json 里有 ${attempts.length} 次实施记录，但快照仓库是空的（可能被删了）。`,
          entries: attempts.map(a => `第 ${a.round} 轮实施：${(a.files ?? []).length} 个文件 · ${a.summary ?? ''}`),
        }
      }
      const roundsAt = new Map()
      const tag = (commit, round) => {
        if (typeof commit !== 'string' || commit === '') return
        roundsAt.set(commit, [...(roundsAt.get(commit) ?? []), round])
      }
      for (const attempt of attempts) {
        tag(attempt.before, `第 ${attempt.round} 轮实施前`)
        tag(attempt.after, `第 ${attempt.round} 轮实施后`)
      }
      return {
        line: `项目 ${project}：${snaps.length} 张快照（新→旧），回滚时用 commit 或「第 N 轮」都行。`,
        entries: snaps.map(snap => {
          const marks = roundsAt.get(snap.commit)
          return `${snap.commit.slice(0, 8)}  ${snap.at}  ${snap.label}${marks === undefined ? '' : `　← ${marks.join(' / ')}`}`
        }),
      }
    },
  })

  const rollbackTool = defineTool({
    name: 'project_rollback',
    description: '把工作区回滚到某个快照。mode=full 整棵恢复到目标快照（连新增文件一起清掉）；mode=precise 只还原指定那次实施动过的文件，不碰你手改的其他东西；mode=ledger 按补丁台账还原最后一批写入，只动 agent 真的写过的路径。默认先干跑给 diff，dryRun=false 才真回滚；真回滚前会自动再打一张 pre-rollback 快照，回错了还能再回来。',
    parameters: {
      project: {
        type: 'string',
        required: true,
        description: '项目名。',
      },
      to: {
        type: 'string',
        description: '回滚目标：不填=最近一次实施之前；写「2」=第 2 轮实施之前；也可以写快照 commit 或标签里的关键字。',
      },
      mode: {
        type: 'string',
        description: 'full=整棵恢复（默认）；precise=只还原那一次实施动过的文件；ledger=按补丁台账还原最后一批写入。',
      },
      dryRun: {
        type: 'boolean',
        description: '默认 true，只报告将要发生什么；false 才真的改文件。',
      },
      cwd: {
        type: 'string',
        description: '.project-flow 所在的绝对目录；不填就用当前对话的工作目录。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['line', 'ok', 'dryRun', 'target', 'changes', 'details'],
        properties: {
          ok: { type: 'boolean' },
          dryRun: { type: 'boolean' },
          target: { type: 'string' },
          line: { type: 'string' },
          changes: { type: 'array', items: { type: 'string' } },
          details: { type: 'string' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: [
          value.line,
          ...value.changes.map(line => `  ${line}`),
          value.details,
        ].filter(part => part !== '').join('\n'),
      }],
    },
    async execute(args, exec) {
      const cwd = args.cwd !== undefined && isAbsolute(args.cwd) ? args.cwd : cwdOf(ctx, exec.agent)
      const project = assertProjectName(args.project)
      const dryRun = args.dryRun !== false
      // ledger 模式不走 git 快照，走台账。
      const isLedger = args.mode === 'ledger'
      const mode = isLedger ? 'ledger' : (args.mode === 'precise' ? 'precise' : 'full')
      const fail = (line, details = '') => ({
        ok: false, dryRun, target: '', line, changes: [], details,
      })

      // ── ledger 模式：按补丁台账回滚 ──
      if (isLedger) {
        // state 必须在这里读：下面写 rollbacks 记录要用它。
        // 以前它在 ledger 分支之后才声明，走这条路一律 ReferenceError，
        // 而错误被外层 catch 吞成一句「台账回滚失败」——看着像台账坏了。
        const state = await readState(cwd, project)

        // 台账不存在时报错，不静默回滚全部
        const ledgerFile = ledgerPath(cwd, project)
        if (!existsSync(ledgerFile)) {
          return fail(
            `项目 ${project}：没有补丁台账（${ledgerFile} 不存在），mode=ledger 没法回滚。`,
            '台账在实施段每次写文件时自动追加。如果这个项目是在台账功能加上之前跑的，就没有台账。',
          )
        }

        // 干跑只算差异：不打快照、不写盘、不追加台账。
        // 以前这里不读 dryRun，默认 true 一进来就直接真回滚了。
        let ledgerResult
        try {
          ledgerResult = await rollbackByLedger(cwd, project, { dryRun })
        } catch (error) {
          return fail(`台账回滚失败：${messageOf(error)}`, '台账里有坏 JSON 行，一个文件都不会动。')
        }
        if (ledgerResult.ok !== true && ledgerResult.reason !== undefined) {
          return fail(`台账回滚失败：${ledgerResult.reason}`)
        }

        const restored = ledgerResult.restored ?? []
        const failed = ledgerResult.failed ?? []

        if (dryRun) {
          return {
            ok: true,
            dryRun: true,
            target: `ledger:${ledgerResult.batchId}`,
            line: `台账回滚 · 干跑（batchId=${ledgerResult.batchId}，共 ${ledgerResult.count} 条）：会还原 ${restored.length} 个，${failed.length} 个还原不了。没动磁盘。`,
            changes: [...restored, ...failed],
            details: (ledgerResult.plan ?? []).map(p => `  ${p.action.padEnd(9)} ${p.path} — ${p.note}`).join('\n'),
          }
        }

        // 真回滚之前才打这张保险快照：干跑不在快照仓库里留垃圾。
        if (await gitAvailable() === true) {
          const guard = await takeSnapshot(cwd, project, `pre-rollback-ledger ${nowIso().slice(0, 19)}`, {
            excludes: snapshotExcludesOf(settingsOf()),
          })
          if (guard.ok === true) {
            await logLine(cwd, project, `台账回滚前快照 → ${guard.commit.slice(0, 8)}`)
          }
        }

        await logLine(cwd, project, `台账回滚：还原 ${restored.length} 个文件${failed.length > 0 ? `，${failed.length} 个失败` : ''}（batchId=${ledgerResult.batchId}）`)
        await writeState(cwd, project, {
          rollbacks: [
            ...(Array.isArray(state?.rollbacks) ? state.rollbacks : []),
            { to: 'ledger', mode, at: nowIso(), batchId: ledgerResult.batchId, remaining: failed.length },
          ],
        })
        return {
          ok: failed.length === 0,
          dryRun: false,
          target: `ledger:${ledgerResult.batchId}`,
          line: `台账回滚（batchId=${ledgerResult.batchId}）：还原 ${restored.length} 个文件${failed.length > 0 ? `，${failed.length} 个失败` : ''}。`,
          changes: [...restored, ...failed],
          details: failed.length === 0
            ? '只动了台账里记录的文件，其他文件原样保留。'
            : `失败：\n${failed.map(f => `  ${f}`).join('\n')}`,
        }
      }

      if (await gitAvailable() !== true) {
        return fail(`项目 ${project}：这台机器上没有可用的 git，回滚做不了。`)
      }
      const settings = settingsOf()
      const state = await readState(cwd, project)
      const attempts = Array.isArray(state?.attempts) ? state.attempts : []
      if (attempts.length === 0 && (args.to ?? '') === '') {
        return fail(
          `项目 ${project}：没有实施记录，不知道要回滚到哪。`,
          '用 project_snapshots 看有哪些快照，再用 to 指定 commit。',
        )
      }

      // Resolve the target: a round number, a commit, or the last attempt.
      const requested = (args.to ?? '').trim()
      let target
      let chosenAttempt
      if (requested === '' || requested === 'last' || requested === '最近') {
        chosenAttempt = attempts[attempts.length - 1]
        target = chosenAttempt?.before
      } else if (/^\d+$/u.test(requested)) {
        chosenAttempt = attempts.find(attempt => attempt.round === Number(requested))
        target = chosenAttempt?.before
        if (target === undefined) {
          return fail(`项目 ${project}：没有第 ${requested} 轮实施的记录。`, `现有轮次：${attempts.map(a => a.round).join('、')}`)
        }
      } else {
        target = await resolveSnapshot(cwd, project, requested)
        if (target === undefined) {
          const snaps = await listSnapshots(cwd, project, 20)
          return fail(
            `项目 ${project}：找不到快照「${requested}」。`,
            snaps.length === 0 ? '这个项目还没有快照。' : `可用快照：\n${snaps.map(s => `  ${s.commit.slice(0, 8)}  ${s.label}`).join('\n')}`,
          )
        }
      }

      if (typeof target !== 'string' || target === '') {
        return fail(
          `项目 ${project}：这一轮实施没有记录到快照（可能当时 git 不可用）。`,
          '用 project_snapshots 挑一个 commit 作为 to 再试。',
        )
      }

      const short = target.slice(0, 8)

      // Precise mode only touches the files that attempt reported or was seen
      // changing; full mode restores everything the snapshot knows about.
      const precisePaths = mode === 'precise'
        ? normalizePaths(chosenAttempt?.files)
        : []

      if (mode === 'precise' && precisePaths.length === 0) {
        return fail(
          `项目 ${project}：这一轮实施没有记录到改动文件清单，没法精准回滚。`,
          '改用 mode="full" 整棵恢复，或者用 project_snapshots 拿 commit 自己判断。',
        )
      }

      const changes = mode === 'precise'
        ? await snapshotDiff(cwd, project, target).then(list => list.filter(entry => precisePaths.includes(entry.path)))
        : await snapshotDiff(cwd, project, target)

      const describe = changes.map(entry => `${entry.status}  ${entry.path}`)
      const targetLine = `目标快照 ${short}${chosenAttempt === undefined ? '' : `（第 ${chosenAttempt.round} 轮实施之前）`}，模式 ${mode === 'full' ? '整棵恢复' : '只还原那一次动过的文件'}`

      if (changes.length === 0) {
        return {
          ok: true,
          dryRun,
          target,
          line: `${targetLine}：工作区已经和这个快照一致，不用回滚。`,
          changes: [],
          details: '',
        }
      }

      if (dryRun) {
        return {
          ok: true,
          dryRun: true,
          target,
          line: `${targetLine}：将要改动 ${changes.length} 个文件（干跑，未动任何文件）。`,
          changes: describe,
          details: mode === 'precise'
            ? `只动这些文件；其他内容保持原样。确认无误后用 dryRun=false 执行。`
            : `整棵恢复会把这些文件一起还原，快照里没有的文件会被删掉。确认无误后用 dryRun=false 执行。`,
        }
      }

      // Always keep an escape hatch: snapshot the current (bad) state first.
      const guard = await takeSnapshot(cwd, project, `pre-rollback ${short}`, {
        excludes: snapshotExcludesOf(settings),
      })
      const guardNote = guard.ok === true
        ? `回滚前的现场已存为快照 ${guard.commit.slice(0, 8)}，回错了还能再回去。`
        : `回滚前的现场没能存下来（${guard.reason}），这一步不可逆。`

      // Precise mode: only the files this attempt touched. Files it created do
      // not exist in the snapshot, so they are deleted rather than checked out.
      let result
      if (mode === 'precise') {
        const added = changes.filter(entry => entry.status === '新增').map(entry => entry.path)
        const existing = precisePaths.filter(path => !added.includes(path))
        const restored = await restorePaths(cwd, project, target, existing)
        let removed = 0
        const failed = [...restored.missing]
        for (const path of added) {
          try {
            await rm(join(cwd, path), { force: true })
            removed += 1
          } catch {
            failed.push(path)
          }
        }
        result = { ok: failed.length === 0, restored: restored.restored, removed, reason: failed.length === 0 ? undefined : `这些文件没能还原：${failed.join('、')}` }
      } else {
        result = await restoreAll(cwd, project, target)
      }

      if (result.ok !== true) {
        return fail(`回滚失败：${result.reason ?? '未知原因'}`, guardNote)
      }

      const left = await snapshotDiff(cwd, project, target)
      const leftPrecise = mode === 'precise'
        ? left.filter(entry => precisePaths.includes(entry.path))
        : left
      await logLine(cwd, project, `回滚到 ${short}（${mode}），剩 ${leftPrecise.length} 处差异`)
      await writeState(cwd, project, {
        rollbacks: [
          ...(Array.isArray(state?.rollbacks) ? state.rollbacks : []),
          { to: target, mode, at: nowIso(), remaining: leftPrecise.length },
        ],
      })

      return {
        ok: true,
        dryRun: false,
        target,
        line: leftPrecise.length === 0
          ? `${targetLine}：已回滚，工作区和目标快照一致。`
          : `${targetLine}：已回滚，但还有 ${leftPrecise.length} 处差异（多半是你自己的手改，或排除规则挡住了）。`,
        changes: describe,
        details: [
          result.removed === undefined ? '' : `删掉了 ${result.removed} 个快照里不存在的文件。`,
          leftPrecise.length === 0 ? '' : `剩下的差异：\n${leftPrecise.map(e => `  ${e.status}  ${e.path}`).join('\n')}`,
          guardNote,
        ].filter(part => part !== '').join('\n'),
      }
    },
  })

  /**
   * 开工前先看要花多少钱。
   *
   * 这是用户反复提的那个要求：「执行任务前需要估算整个流程要消耗多少人民币」。
   * 做成工具而不是只塞进 project_run 的返回值，是因为开工前的决定点在这里——
   * 用户看过这个数才好决定要不要跑、要不要先砍几条要求。
   */
  const estimateTool = defineTool({
    name: 'project_estimate',
    description: '开工前估算这个项目跑完四阶要花多少人民币（按各阶模型单价分别算）。回答「这活大概多少钱」用这个，别用 project_status——那个只有已经花掉的。',
    parameters: {
      requirements: {
        type: 'integer',
        description: '这次列了几条要求，影响规划段的输入量。不填按 8 条估。',
      },
      cwd: {
        type: 'string',
        description: '.project-flow 所在的绝对目录；不填就用当前对话的工作目录。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['line', 'cny', 'usd'],
        properties: {
          line: { type: 'string' },
          cny: { type: 'number' },
          usd: { type: 'number' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.line }],
    },
    async execute(args) {
      const settings = settingsOf()
      const estimate = estimateCost(settings, { requirements: args.requirements ?? 8 })
      // 每个模型都要标清楚这个价是怎么来的：估的就是估的，不能拿去对账。
      const mark = row => CONFIDENCE_LABEL[row.confidence] ?? row.confidence
      const estimatedCount = estimate.byStage.filter(row => row.confidence === 'family' || row.confidence === 'fallback').length
      const lines = [
        `开工前预估：约 ¥${estimate.cny}（$${estimate.usd}，汇率 ${settings.cnyRate}）——这是「一次过」的账，不含返工`,
        '',
        '| 阶段 | 模型 | 单价 $/M（入·出） | 输入 token | 输出 token | 估算 | 价的来源 |',
        '|---|---|---|---|---|---|---|',
        ...estimate.byStage.map(row => `| ${row.label} | ${row.model} | ${row.priceInput}·${row.priceOutput} | ${row.inputTokens.toLocaleString()} | ${row.outputTokens.toLocaleString()} | ¥${row.cny} | ${mark(row)} |`),
        '',
        `返工一轮（重跑实施+质检）约再加 ¥${estimate.perRework.cny}。配置里返工上限 ${settings.maxRework} 次，真全用满最多约 ¥${(estimate.cny + estimate.perRework.cny * settings.maxRework).toFixed(2)}。`,
        estimatedCount === 0
          ? ''
          : `其中 ${estimatedCount} 档的单价是按型号族估算的，不是厂商报价——按它算的预算要留余量；要精确就用 /flow-set 价格 模型名 输入价 输出价。`,
        '',
        estimate.note,
        '跑起来之后，每阶结束会把真实 token 和分模型账单写进 state.json 的 cost，用 project_status 或 /flow-cost 看实际数。',
      ].filter(line => line !== '')
      return { line: lines.join('\n'), cny: estimate.cny, usd: estimate.usd }
    },
  })

  /**
 * 把「开工前预估」和「跑完之后实际花了多少」两段文字挂到 project_run 的返回上。
 *
 * 用户提过两件事，都在这里兑现：
 *   1) 执行任务前要能估算整个流程要花多少人民币；
 *   2) 项目完成后要按各个模型的费率统计成人民币。
 *
 * 实际值从 state.json 的 cost 字段读——那是每阶结束落盘的，比内存里的
 * watchdog 快照可靠：进程中途重启过，内存那份就没了，磁盘那份还在。
 */
async function decorateCost(result, settings, requirements, cwd) {
  if (result === null || typeof result !== 'object') return result
  const money = value => `¥${Number(value ?? 0).toFixed(2)}`

  // 预估：开工前那一份。跑完了也留着，好跟实际比一比估得准不准。
  const estimate = estimateCost(settings, {
    requirements: Array.isArray(requirements) ? requirements.length : 0,
  })
  const estimateLine = [
    `开工前预估：约 ${money(estimate.cny)}（$${estimate.usd}，不含返工）`,
    ...estimate.byStage.map(row => `  ${row.label}（${row.model}）：${money(row.cny)} · ${CONFIDENCE_LABEL[row.confidence] ?? row.confidence}`),
    `  返工一轮约再加 ${money(estimate.perRework.cny)}`,
  ].join('\n')

  // 实际：从 state.json 读回来。
  let costLine = ''
  try {
    const state = await readState(cwd, result.project)
    const cost = state?.cost
    if (cost !== undefined && cost !== null) {
      const rows = Array.isArray(cost.breakdown) ? cost.breakdown : []
      costLine = [
        `实际花费：${money(cost.spentCny)}（$${Number(cost.spentUsd ?? 0).toFixed(4)}，汇率 ${cost.cnyRate ?? 7.2}）`,
        ...(rows.length === 0
          ? []
          : [
            `  按模型分账：`,
            ...rows.map(row => `    ${row.model}：${money(row.estimatedCny)}（输入 ${Number(row.inputTokens).toLocaleString()} / 输出 ${Number(row.outputTokens).toLocaleString()} token）`),
          ]),
      ].join('\n')
    }
  } catch {
    // 读不到就不写这一段，别让记账拖垮结果
  }

  return { ...result, estimate: estimateLine, cost: costLine }
}

// 开新项目前先看这里：同一个目录里上次确认过的五格结论，能沿用就别再问一遍。
  // 这道门控的初衷是别拿猜测当事实，不是让用户每次开工都重填一张表。
  const contextTool = defineTool({
    name: 'project_context',
    description: '取这个工作流目录上次确认过的五个盲区结论和假设。开新任务前先调它：能沿用的直接沿用、照原样交给 project_run，只问这次确实变了的那几格。',
    parameters: {
      cwd: {
        type: 'string',
        description: '.project-flow 所在的绝对目录；不填就用当前对话的工作目录。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['found', 'line'],
        properties: {
          found: { type: 'boolean' },
          line: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.line }],
    },
    async execute(args, exec) {
      const cwd = args.cwd !== undefined && isAbsolute(args.cwd) ? args.cwd : cwdOf(ctx, exec.agent)
      const remembered = await readRememberedContext(cwd)
      if (remembered === undefined) {
        return {
          found: false,
          line: [
            '这个目录还没有确认过的结论，五格要一个一个问。',
            `问完之后把它们交给 project_run，会自动记到 .project-flow/${CONTEXT_FILE}，下次就能沿用。`,
          ].join('\n'),
        }
      }
      const blindspots = remembered.blindspots ?? {}
      const assumptions = Array.isArray(remembered.assumptions) ? remembered.assumptions : []
      const labelOf = key => BLINDSPOT_LABELS[key] ?? key
      const line = [
        `上次确认于 ${remembered.savedAt ?? '未知时间'}${remembered.project === undefined ? '' : `（项目 ${remembered.project}）`}：`,
        ...DIMENSION_KEYS.map(key => `- ${labelOf(key)}：${typeof blindspots[key] === 'string' && blindspots[key] !== '' ? blindspots[key] : '（上次没结论）'}`),
        ...(assumptions.length === 0
          ? ['- 假设：无']
          : ['- 假设：', ...assumptions.map(item => `  - ${item}`)]),
        '',
        '能沿用的照原样交上去，别改字；只有这次确实变了的才重新问用户。',
        '五格仍然要全部有结论——门控看的是「有没有具体结论」，不是「是不是这次写的」。',
      ].join('\n')
      return { found: true, line }
    },
  })

  const statusTool = defineTool({
    name: 'project_status',
    description: '看一个项目现在跑到第几段，或者列出全部项目。只给状态灯，不给过程日志。',
    parameters: {
      project: {
        type: 'string',
        description: '项目名；不填就列出工作目录下所有项目。',
      },
      cwd: {
        type: 'string',
        description: '.project-flow 所在的绝对目录；不填就用当前对话的工作目录。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['line', 'projects'],
        properties: {
          line: { type: 'string' },
          projects: { type: 'array', items: { type: 'string' } },
          evidence: { type: 'string' },
          evidenceText: { type: 'string' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: [
          value.projects.length === 0 ? value.line : [value.line, ...value.projects].join('\n'),
          ...(value.evidenceText === undefined || value.evidenceText === '' ? [] : ['', value.evidenceText]),
        ].join('\n'),
      }],
    },
    async execute(args, exec) {
      const cwd = args.cwd !== undefined && isAbsolute(args.cwd) ? args.cwd : cwdOf(ctx, exec.agent)
      if (args.project !== undefined) {
        const project = assertProjectName(args.project)
        const state = await readState(cwd, project)
        // 验收过的项目顺手把证据包读回来：比赛要取数，不该让人去翻目录。
        const evidence = await readEvidence(stateDir(cwd, project))
        const path = join(stateDir(cwd, project), EVIDENCE_FILE)
        return {
          line: statusLine(state),
          projects: [],
          evidence: evidence === undefined ? '' : path,
          evidenceText: evidence === undefined
            ? '还没有完成证据包（跑通一次质检 PASS 才会生成）'
            : `${evidenceSummary(evidence, path)}\n\n${JSON.stringify(evidence, null, 2)}`,
        }
      }
      const lines = await listProjectLines(cwd)
      return { line: lines.length === 0 ? '还没有项目' : `${lines.length} 个项目：`, projects: lines }
    },
  })

  const modelsTool = defineTool({
    name: 'project_models',
    description: '看四阶各用什么模型。第 1 阶标了插件改不了，只能你在界面顶部切。只读。',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['lines'],
        properties: {
          lines: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.lines.join('\n') }],
    },
    async execute() {
      const settings = settingsOf()
      const stage = (number, label, provider, model, note) => {
        // provider 说的是「这个子会话怎么起」（spawn 是本地起一个），不是模型。
        // 模型留空时子会话直接继承主对话正在用的那个，别把 spawn 当作模型前缀显示。
        const route = model === '' ? '继承主对话模型' : `${provider}/${model}`
        return `${number} ${label}：${route}${note === '' ? '' : ` —— ${note}`}`
      }
      return {
        lines: [
          '当前各段模型：',
          stage(1, '问意图', '主对话', settings.intentModel, settings.intentModel === ''
            ? '由界面顶部的模型选择决定，插件改不了'
            : `期望 ${settings.intentModel}，但实际仍由界面顶部决定，插件改不了`),
          stage(2, '规划', settings.planProvider === '' ? '默认路由' : settings.planProvider, settings.planModel, ''),
          stage(3, '实施', settings.buildProvider === '' ? '默认路由' : settings.buildProvider, settings.buildModel, ''),
          stage(4, '质检', settings.checkProvider === '' ? '默认路由' : settings.checkProvider, settings.checkModel, ''),
          stage(5, '验收', '主对话', '', '由界面顶部的模型选择决定，插件改不了'),
          `返工上限：${settings.maxRework} 次；并发项目：${settings.maxConcurrentProjects}`,
          `自愈：单段失败重试 ${settings.maxStageRetries} 次，单段超时 ${Math.round(settings.stageTimeoutMs / 1000)} 秒，锁超过 ${Math.round(settings.staleLockMs / 60000)} 分钟无心跳算遗留`,
          '换模型：在界面顶部切主对话模型，没单独指定的段就都跟着变；只想换某一段用 project_set_model',
          `快照：${settings.snapshotEnabled === true ? '每次实施前后各打一张，可用 project_rollback 回滚' : '已关闭（snapshotEnabled=false）'}`,
          `版权：${COPYRIGHT}`,
          `许可：${LICENSE_NOTICE}`,
        ],
      }
    },
  })

  // A tool rather than a slash command: tool results render in the
  // conversation, while a command's `text` has no surface that displays it.
  const setTool = defineTool({
    name: 'project_set_model',
    description: '改某一阶段用的模型，改完立即生效不用重启。stage 取 规划/实施/质检 或 plan/build/check；model 留空表示恢复成继承当前模型。',
    parameters: {
      stage: {
        type: 'string',
        required: true,
        description: '要改的阶段：规划（第2阶）、实施（第3阶）、质检（第4阶）。',
      },
      model: {
        type: 'string',
        description: '模型 id，例如 hy4flash、deepseek-v4.1-flash、glm-5.3-flash。留空表示清空，恢复继承当前模型。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['line', 'ok'],
        properties: {
          ok: { type: 'boolean' },
          line: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.line }],
    },
    async execute(args) {
      const map = {
        规划: 'planModel', plan: 'planModel',
        实施: 'buildModel', build: 'buildModel',
        质检: 'checkModel', check: 'checkModel',
      }
      const key = map[args.stage]
      if (key === undefined) {
        return { ok: false, line: `不认识的阶段「${args.stage}」。用 规划 / 实施 / 质检。` }
      }
      const value = (args.model ?? '').trim()
      // 写错名字当场拒，别等跑起来才在回退日志里看见。
      const unknown = await unknownModelMessage(value)
      if (unknown !== undefined) return { ok: false, line: unknown }
      if (value === '' || value === '清空' || value === 'reset') {
        await writeOverride({ [key]: '' })
        return { ok: true, line: `已把「${args.stage}」恢复成继承当前模型，立即生效。` }
      }
      await writeOverride({ [key]: value })
      const settings = settingsOf()
      const now = key === 'planModel' ? settings.planModel : key === 'buildModel' ? settings.buildModel : settings.checkModel
      return {
        ok: true,
        line: `已把「${args.stage}」设成 ${now}，立即生效，不用重启。配置文件：${overrideFile()}`,
      }
    },
  })

  ctx.effect(() => {
    const offRun = ctx.tools.register(runTool)
    const offResume = ctx.tools.register(resumeTool)
    const offDoctor = ctx.tools.register(doctorTool)
    const offSnapshots = ctx.tools.register(snapshotsTool)
    const offRollback = ctx.tools.register(rollbackTool)
    const offStatus = ctx.tools.register(statusTool)
    const offContext = ctx.tools.register(contextTool)
    const offEstimate = ctx.tools.register(estimateTool)
    const offModels = ctx.tools.register(modelsTool)
    const offSet = ctx.tools.register(setTool)

    // 意图门控的前置拦截。
    //
    // 以前 gate.guardToolCall 写好了却从没接上来：只有 project_run 自己在
    // execute 里检查 intentConfidence，模型想绕过就换个工具（比如先
    // project_rollback 把工作区搅一遍再开跑）。接上 ctx.tools.guard 之后
    // 任何工具调用都会先过这一关。
    //
    // 默认不开：装上就该能用，不该先被一道门拦住。要开就在配置里写
    // intentGate: 'enforce'——那时才注册，注册了才拦。
    const gated = settingsOf().intentGate === 'enforce'
    const offGuard = gated
      ? ctx.tools.guard(exec => {
        const verdict = guardToolCall({ toolName: exec.name, readiness: lastReadinessOf(exec) })
        if (verdict.allow) return undefined
        return { reason: verdict.message }
      })
      : undefined

    return () => {
      offRun()
      offResume()
      offDoctor()
      offSnapshots()
      offRollback()
      offStatus()
      offContext()
      offEstimate()
      offModels()
      offSet()
      if (offGuard !== undefined) offGuard()
    }
  })

  // Human-facing slash commands: the fastest route from the composer,
  // with no panel to crash and no client bundle to keep in sync.
  // Deferred injection, not a one-shot probe: `ctx.get('commands')` is
  // evaluated once during apply, so a commands service that becomes available
  // later would leave every slash command permanently unregistered with no
  // error. `ctx.inject` runs this block whenever the service appears.
  // 客户端入口表在宿主这边：`ctx.clientModules.graph()` 就是页面启动时拿到的那份。
  // 面板不出现有两种可能——宿主没把这一行放进图里，或者放进去了但浏览器没加载。
  // 这两条修法完全不同，所以先把它变成一个能问出来的问题，别再靠猜。
  let clientModules
  ctx.inject(['clientModules'], modulesCtx => {
    clientModules = modulesCtx.get('clientModules')
  })

  // 浏览器那半边到底跑到哪一步了，从这边看不见。所以让它反过来打这个宿主路由：
  // apply 跑起来打一次（stage=apply），第一次渲染打一次（stage=render）。
  // 宿主记一笔，/flow-diag 读出来——不用开控制台就能分辨
  // 「bundle 没物化」和「物化了但没渲染」这两件完全不同的事。
  const clientHits = []
  // LLM 注册表：本机装了哪些 provider、每个 provider 下有哪些模型，只有它能回答。
  // 之前客户端把三个模型名写死在代码里——别人的 dsh 里可能一个都没有。
  let llm
  ctx.inject(['llm'], llmCtx => {
    llm = llmCtx.get('llm')
  })

  /**
   * 活着的会话表：用它把一个 sessionId 反查成「这个会话在哪个目录」。
   *
   * 必须走 ctx.inject 拿到，不能直接 ctx.get('agents')——Cordis 对没在 inject
   * 里声明的服务是「访问即抛」，外面再包 try/catch 也只会得到 undefined。
   * 之前就是栽在这儿：状态栏只带着 sid 来问目录，宿主这边 quietly 拿不到 agents，
   * 于是每次都回 empty，状态栏整块空着。
   */
  let agents
  ctx.inject(['agents'], agentsCtx => {
    agents = agentsCtx.get('agents')
  })

  /** 本机可用的模型，按 provider 分组。取不到的 provider 单独记下，不静默丢掉。 */
  const listModelCatalog = async () => {
    if (llm === undefined) return { providers: [], error: 'llm 服务取不到' }
    let providers = []
    try {
      providers = llm.listProviders() ?? []
    } catch (error) {
      return { providers: [], error: `listProviders 失败：${messageOf(error)}` }
    }
    const groups = []
    for (const provider of providers) {
      try {
        const models = await llm.listModels(provider.id)
        groups.push({
          id: provider.id,
          name: typeof provider.name === 'string' ? provider.name : provider.id,
          models: (models ?? []).map(model => ({
            id: model.id,
            name: typeof model.name === 'string' && model.name !== '' ? model.name : model.id,
          })),
        })
      } catch {
        // 单个 provider 挂了不该连累整张表，但要让调用方知道它存在过
        groups.push({ id: provider.id, name: provider.id, models: [], failed: true })
      }
    }
    return { providers: groups.filter(group => group.models.length > 0 || group.failed === true) }
  }

  /**
   * 模型名写错要在保存时拦住，不能等跑起来才在回退日志里看见。
   *
   * 只有真探到列表时才校验。一个都探不出来（llm 服务没起、profile 里没配模型）
   * 就放行——那种情况下拦人等于把人锁死在配置界面外面，而错名字本来也有
   * 三级回退兜着。
   *
   * 三种写法都认：`kimi`、`workbuddy/kimi`、`workbuddy kimi`。用户记不清
   * 该带不带 provider 前缀，不该因为写法差异被判「模型不存在」。
   */
  const unknownModelMessage = async model => {
    if (typeof model !== 'string' || model.trim() === '') return undefined
    const wanted = model.trim()
    const catalog = await listModelCatalog()
    const known = []
    for (const group of catalog.providers ?? []) {
      for (const item of group.models ?? []) {
        if (typeof item.id !== 'string' || item.id === '') continue
        known.push(item.id, `${group.id}/${item.id}`, `${group.id} ${item.id}`)
      }
    }
    if (known.length === 0) return undefined
    const lower = wanted.toLowerCase()
    if (known.some(id => id.toLowerCase() === lower)) return undefined
    const unique = [...new Set(known)]
    return `模型「${wanted}」不在本机可用列表里，没有写入。可用的有：\n${unique.map(id => `  ${id}`).join('\n')}`
  }

  /**
   * 刷新「本机有哪些模型」这份缓存。
   *
   * 价目表要覆盖用户真能选的模型，否则换个模型就没法估预算——
   * 这是用户明确提过的要求：「检测设备中的可用模型，都做出费率，
   * 释放选择模型的自由」。
   *
   * 探测失败不是错误：留着上一次的结果，实在没有就空着，
   * 价目表仍然按内置 + 型号族给每个模型定价。
   */
  const refreshDetectedModels = async () => {
    try {
      const catalog = await listModelCatalog()
      const ids = []
      const seen = new Set()
      for (const group of catalog.providers ?? []) {
        for (const model of group.models ?? []) {
          if (typeof model?.id !== 'string' || model.id === '' || seen.has(model.id)) continue
          seen.add(model.id)
          ids.push(model.id)
        }
      }
      // 一个都没读到时别把上一次的好数据冲掉
      if (ids.length > 0) detectedModelIds = ids
      return { ids, error: catalog.error }
    } catch (error) {
      return { ids: detectedModelIds, error: messageOf(error) }
    }
  }

  /**
   * 生效的价目表：用户配置 + 内置已知 + 本机检测到的模型逐个定价。
   * 预算熔断和开工预估都从这里取，保证同一个模型只有一种价。
   */
  const priceTableNow = settings => resolvePriceTable(settings.priceTable, detectedModelIds)

  // 插件一装好就把本机的模型探一遍：第一次估价时就有数，不用等用户点开面板。
  // 不 await——探测失败也不该拖慢插件启动。
  void refreshDetectedModels().catch(() => undefined)
  ctx.inject(['webServer'], webCtx => {
    const webServer = webCtx.get('webServer')
    if (webServer === undefined) return
    // 下面四个路由都是只读的，但原先没有任何来源检查：浏览器里随便哪个网页
    // 都能对 127.0.0.1 发一条简单请求。跨域拿不到响应体，可 ?cwd= 是请求方
    // 可控的，靠响应大小和耗时就能一位一位地问出某个路径下有没有项目。
    // 这层壳只放同源页面和地址栏直开，别的来源一律 403。
    // 宿主的准入检查。DSH 的 connection 服务自己有 Host/Origin 围栏和浏览器
    // 会话，它比下面这层更权威：它判跨站就一律拒。
    // 它回 401 只表示「这个请求没带浏览器会话」——地址栏直开、curl、桌面端
    // 都可能没有那个 cookie，本地诊断还要用，所以不拿 401 当拒绝。
    // 老版本宿主没有这个服务，就只靠下面这层自己判。
    const hostRejection = req => {
      try {
        const connection = webCtx.get('connection')
        if (connection === undefined || typeof connection.requestRejection !== 'function') return undefined
        return connection.requestRejection(req)
      } catch {
        return undefined
      }
    }

    const localOnly = handler => (req, res) => {
      const site = req.headers['sec-fetch-site']
      if (typeof site === 'string' && site !== 'same-origin' && site !== 'none') {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('cross-site blocked')
        return
      }
      // 不认 sec-fetch-site 的老客户端退回比对 Origin；Origin 也没有的
      // 是命令行（curl 之类），本地诊断还要用，照常放行。
      const origin = req.headers.origin
      if (typeof site !== 'string' && typeof origin === 'string' && origin !== '') {
        let same = false
        try {
          same = new URL(origin).host === (req.headers.host ?? '')
        } catch {
          same = false
        }
        if (!same) {
          res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
          res.end('cross-site blocked')
          return
        }
      }
      // 宿主说是跨站，就按跨站拒；401 不算拒绝，见上面 hostRejection 的说明。
      if (hostRejection(req) === 403) {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('cross-site blocked')
        return
      }
      return handler(req, res)
    }

    webCtx.effect(() => {
      const offPing = webServer.register({
        kind: 'exact',
        path: '/plugins/dsh-project-flow/ping',
        handler: localOnly((req, res) => {
          let stage = ''
          try {
            stage = new URL(req.url ?? '/', 'http://localhost').searchParams.get('stage') ?? ''
          } catch {
            stage = ''
          }
          clientHits.push({ stage, at: nowIso() })
          // 留够条数：现在客户端每一步都报，20 条装不下一次刷新
          while (clientHits.length > 80) clientHits.shift()
          // 只留在内存里给 /flow-diag 读。
          // 之前还往插件安装目录写 client-hits.jsonl，那是排查期间的自救手段——
          // 装到别人机器上，往自己的安装目录写文件是不该做的事（可能只读、也会留垃圾）。
          res.writeHead(204, { 'cache-control': 'no-store' })
          res.end()
        }),
      })

      // 模型清单：客户端下拉的选项全部来自这里，代码里不再写死模型名。
      // 别人的 dsh 里装了什么就用什么；一个都没有就如实返回空表。
      const offModels = webServer.register({
        kind: 'exact',
        path: '/plugins/dsh-project-flow/models',
        handler: localOnly((req, res) => {
          void (async () => {
            try {
              const catalog = await listModelCatalog()
              const body = JSON.stringify(catalog)
              res.writeHead(200, {
                'content-type': 'application/json; charset=utf-8',
                'cache-control': 'no-store',
              })
              res.end(body)
            } catch (error) {
              res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
              res.end(JSON.stringify({ providers: [], error: messageOf(error) }))
            }
          })()
        }),
      })

      // 状态栏不显示的时候，光盯着界面分不清三件事：
      // 宿主算错了、宿主算对了但浏览器没拿到、浏览器拿到了但没渲染。
      // 这个路由把它们一次说清——顺带报出当前真正在跑的是哪个版本。
      const offDiag = webServer.register({
        kind: 'exact',
        path: '/plugins/dsh-project-flow/diag',
        handler: localOnly((req, res) => {
          void (async () => {
            let version = ''
            try {
              const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
              version = typeof pkg.version === 'string' ? pkg.version : ''
            } catch {
              version = '读不到'
            }
            // 带 ?cwd= 就现场算那一个目录，省得为了验证一个路径去开会话：
            // 宿主的逻辑对不对，一条 URL 就能问清楚。
            // 带 ?sid= 则走「会话 → 目录」那条真正的解析链，把中间每一步报出来。
            let probe = null
            try {
              const url = new URL(req.url ?? '/', 'http://localhost')
              const cwd = url.searchParams.get('cwd')
              const sid = url.searchParams.get('sid')
              if (typeof cwd === 'string' && cwd !== '') {
                const snap = await panelSnapshot(cwd, settingsOf())
                probe = {
                  cwd,
                  root: snap.root,
                  inside: snap.inside,
                  watching: snap.watching,
                  willCreate: snap.willCreate ?? null,
                  projects: snap.projects.map(item => `${item.project}:第${item.stage}阶 ${item.status}`),
                }
              } else if (typeof sid === 'string' && sid !== '') {
                // 状态栏走的就是这条：只有 sid，没有路径。
                const liveAgent = agents?.get?.(sid)
                const fromAgent = liveAgent === undefined ? undefined : cwdOf(ctx, liveAgent)
                const fromDisk = await cwdFromSessionStore(sid)
                probe = {
                  sid,
                  agentsService: agents === undefined ? '取不到' : '有',
                  agentFound: liveAgent !== undefined,
                  cwdFromAgent: fromAgent ?? null,
                  cwdFromDisk: fromDisk ?? null,
                  resolved: (fromAgent ?? fromDisk) ?? null,
                }
              }
            } catch (error) {
              probe = { error: messageOf(error) }
            }
            const body = JSON.stringify({
              version,
              clientHits: clientHits.slice(),
              lastPanel: lastPanelReport,
              probe,
            }, null, 2)
            res.writeHead(200, {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
            })
            res.end(body)
          })()
        }),
      })

      // 状态栏的数据出口。命令那条路只用来触发计算，真数据从这儿取——
      // commands.execute 的返回值形状不可靠，实测宿主算成功了客户端却拿到 ok=false。
      // 走 HTTP 就绕开了那层包装，不依赖任何插件间的调用约定。
      //
      // 用一个会话 id 问出它的工作目录。状态栏那条 HTTP 路只有 sid，没有路径；
      // 宿主这边认得会话，可以直接问。会话不在内存里就问不出来，返回 undefined，
      // 调用方如实回 empty，而不是拿别人的数据顶上。
      const resolveSessionCwd = async sid => {
        try {
          // 优先用活着的会话表：注入了才拿得到，见上面 agents 的说明。
          const live = agents?.get?.(sid)
          if (live !== undefined) {
            const fromLive = cwdOf(ctx, live)
            if (typeof fromLive === 'string' && isAbsolute(fromLive) && fromLive !== '') return fromLive
          }
          // 会话不在内存里（冷会话、刚重启、或者 agents 没注入上）：
          // 退到磁盘上的会话记录，它的 identity.cwd 就是当时的目录。
          return await cwdFromSessionStore(sid)
        } catch {
          return undefined
        }
      }
      const offPanel = webServer.register({
        kind: 'exact',
        path: '/plugins/dsh-project-flow/panel',
        handler: localOnly((req, res) => {
          void (async () => {
            let body
            try {
              const url = new URL(req.url ?? '/', 'http://localhost')
              const cwd = url.searchParams.get('cwd')
              const sessionId = url.searchParams.get('sid')
              const sid = typeof sessionId === 'string' && sessionId !== '' ? sessionId : undefined

              // 有 cwd 就用；没有就拿 sid 去问宿主「这个会话的工作目录在哪」。
              //
              // 这一步是必须的：客户端那边的 workspaceFiles 服务在有些 profile 里
              // 根本不存在（实测本项目就是 svc-nofiles），它连自己的目录都读不到，
              // 更别说把 cwd 传上来了。状态栏因此整块空着——数据在这边明明算得出来。
              // 宿主自己认得会话，就别要求浏览器先知道路径。
              let resolved = typeof cwd === 'string' && cwd !== '' ? cwd : undefined
              if (resolved === undefined && sid !== undefined) {
                resolved = await resolveSessionCwd(sid)
              }

              const snap = resolved === undefined
                ? undefined
                : await panelSnapshot(resolved, settingsOf(), undefined, sid)
              body = JSON.stringify(snap === null || snap === undefined ? { empty: true } : snap)
            } catch (error) {
              body = JSON.stringify({ empty: true, error: messageOf(error) })
            }
            res.writeHead(200, {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
            })
            res.end(body)
          })()
        }),
      })

      return () => {
        offPing()
        offModels()
        offDiag()
        offPanel()
      }
    })
  })

  ctx.inject(['commands'], commandsCtx => {
    const commands = commandsCtx.get('commands')
    commandsCtx.effect(() => {
      const offFlow = commands.register({
        name: 'flow',
        description: '开工作模式：把当前任务按四阶跑（需求→规划→实施→质检）',
        input: { hint: '直接描述任务；留空则先问你' },
        handler: async invocation => {
          let gateCwd = cwdOf(commandsCtx, invocation.agent)
          const gateSettings = settingsOf()
          // 不在工作流目录里就先替他建出来，然后把这次的工作目录指过去。
          // 之后调 project_run 时会显式带上 cwd，所以这里改的值要一路传下去。
          //
          // 但配了绝对 flowRoot 就不挪：那代表用户明确说了「只在那儿用」。
          // 擅自换地方等于把他带到一个错的目录里开工，底下会另起一个
          // .project-flow，项目就散了。
          let created = false
          if (!flowRootConfigured(gateSettings)
            && gateSettings.autoCreateFlowDir === true
            && flowModeOf(gateSettings) === 'strict'
            && !insideFlow(gateCwd, gateSettings)) {
            const ensured = await ensureFlowRoot(gateCwd, gateSettings)
            if (ensured.created === true) {
              gateCwd = ensured.root
              created = true
            }
          }
          if (!insideFlow(gateCwd, gateSettings)) {
            return { kind: 'error', text: flowGateMessage(gateCwd, gateSettings) }
          }
          // 一旦确认在工作流目录里，就把模型配置落一份：状态栏立刻从「未启用」变成可用
          void writePanelFile(gateCwd, gateSettings)
          const text = invocation.rawInput.trim()
          const ask = text === ''
            ? '我要开工作模式跑一个任务，但我还没说是什么。请先问我一个问题，问出我要做什么。'
            : `我要开工作模式跑这个任务：${text}`
          const instruction = [
            ask,
            '',
            '从现在起按工作模式执行。第 1 段是硬门槛，不是走过场：',
            `· 用 ask_user_question 一次只问一个问题，问到你对我的真实意图有 ${INTENT_CONFIDENCE_FLOOR} 分把握为止；`,
            '· 每答一次重新评估，够了就停，别凑问题；',
            '· 我问过几个问题、你最后的把握是多少、哪些地方是你自己定的默认值，都要在调 project_run 时交上来，',
            `  低于 ${INTENT_CONFIDENCE_FLOOR} 分或一个问题都没问过，工具会直接报错、不开跑；`,
            '· 如果我说「就按这个做、别再问了」，传 override: true 并把我这句话写进 overrideReason。',
            ...(created === true
              ? [`· 调 project_run 时带上 cwd: "${gateCwd}"——工作目录已经建在这里，别再用会话默认目录。`]
              : []),
          ].join('\n')
          // 把指令真的交给模型。交不出去（老宿主）才退回原来的纯文本，
          // 让界面至少有内容，别静默什么都不发生。
          if (await steerInstruction(invocation.agent, instruction)) {
            return { kind: 'success', text: '已开工作模式，任务已交给模型。' }
          }
          // 交不出去的那个老宿主：原样把指令显示在界面上，内容和 steer 出去的完全一致。
          return { kind: 'success', text: instruction }
        },
      })
      const offStatusCmd = commands.register({
        name: 'flow-status',
        description: '看当前项目跑到第几段、返工几次',
        handler: async invocation => {
          const cwd = cwdOf(commandsCtx, invocation.agent)
          const lines = await listProjectLines(cwd)
          return {
            kind: 'success',
            text: lines.length === 0 ? '还没有项目。用 /flow 开一个。' : lines.join('\n'),
          }
        },
      })
      const offModelsCmd = commands.register({
        name: 'flow-models',
        description: '看四阶各用什么模型',
        handler: async () => {
          const settings = settingsOf()
          const route = (llmProvider, model) => (model === '' ? '继承主对话' : `${llmProvider}/${model}`)
          // 可用模型从 LLM 注册表现读，不写死。别人的 dsh 里装了什么就显示什么。
          const catalog = await listModelCatalog()
          const available = catalog.providers.length === 0
            ? [`  （没读到可用模型${catalog.error === undefined ? '' : `：${catalog.error}`}）`]
            : catalog.providers.map(group => group.failed === true
              ? `  ${group.name}（${group.id}）：读取失败`
              : `  ${group.name}（${group.id}）：${group.models.map(model => model.id).join(', ')}`)
          return {
            kind: 'success',
            text: [
              '四阶分工与模型：',
              `1 需求：${settings.intentModel === '' ? '主对话当前模型' : settings.intentModel}（问清你要什么；主对话模型，插件改不了）`,
              `2 规划：${route(settings.planProvider === '' ? '默认路由' : settings.planProvider, settings.planModel)}（出施工任务书）`,
              `3 实施：${route(settings.buildProvider === '' ? '默认路由' : settings.buildProvider, settings.buildModel)}（照任务书干活）`,
              `4 质检：${route(settings.checkProvider === '' ? '默认路由' : settings.checkProvider, settings.checkModel)}（挑毛病，不合格打回）`,
              `返工上限 ${settings.maxRework} 次，并发 ${settings.maxConcurrentProjects} 个项目`,
              `自愈：单段失败重试 ${settings.maxStageRetries} 次，单段超时 ${Math.round(settings.stageTimeoutMs / 1000)} 秒，锁超过 ${Math.round(settings.staleLockMs / 60000)} 分钟无心跳算遗留`,
              `快照：${settings.snapshotEnabled === true ? '每次实施前自动打一张，可回滚' : '已关闭（snapshotEnabled=false）'}`,
              `审美：${settings.aesthetic === 'off'
                ? '关掉了，不注入排版规矩'
                : settings.aesthetic === 'always'
                  ? '一律注入（PPT/网页/卡片/文档的硬规矩 + 中文排版）'
                  : 'auto：只在做 PPT/网页/卡片/文档时才注入'}`,
              '',
              '本机可用模型（现读的，不是写死的）：',
              ...available,
              '',
              '改模型：/flow-set 实施 hy4flash',
              '带 provider 的模型写成：/flow-set 实施 deepseek deepseek-v4.1-flash',
              `配置存于：${overrideFile()}`,
              `版权：${COPYRIGHT}　dsh-project-flow 由刘适开发与维护`,
              `许可：${LICENSE_NOTICE}`,
            ].join('\n'),
          }
        },
      })
      // Continue a project that was interrupted: crash, reload, or an abnormal stop.
      const offResumeCmd = commands.register({
        name: 'flow-resume',
        description: '接续被中断的项目：按磁盘上的产物重建上下文，从中断那段接着跑',
        input: { hint: '项目名；留空则先列出所有项目' },
        handler: async invocation => {
          const cwd = cwdOf(commandsCtx, invocation.agent)
          const project = invocation.rawInput.trim()
          if (project === '') {
            const lines = await listProjectLines(cwd)
            return {
              kind: 'success',
              text: lines.length === 0
                ? '还没有项目。用 /flow 开一个。'
                : ['要让哪个项目接着跑？用 /flow-resume 项目名', ...lines].join('\n'),
            }
          }
          const state = await readState(cwd, project)
          // 这段的每一句都是要模型去做的动作，所以整段走 steer；只留一句回执给界面。
          const instruction = [
            state === undefined
              ? `没找到项目「${project}」的 state.json。先调 project_doctor 看看 .project-flow 里剩下什么，别凭猜重建状态。`
              : `项目「${project}」现在：${statusLine(state)}`,
            '',
            state === undefined
              ? `体检结果出来后，再决定要不要调 project_resume，project="${project}"。`
              : `接下来调 project_resume，project="${project}"。它会把遗留锁、损坏的 state 处理掉，从中断的那一段接着跑，已经通过的段不重做。`,
          ].join('\n')
          if (await steerInstruction(invocation.agent, instruction)) {
            return { kind: 'success', text: `已让模型接续「${project}」。` }
          }
          return { kind: 'success', text: instruction }
        },
      })
      const offDoctorCmd = commands.register({
        name: 'flow-doctor',
        description: '体检 .project-flow：遗留锁、损坏的 state.json、没收尾的阶段',
        input: { hint: 'fix 表示顺手修；留空只报告' },
        handler: async invocation => {
          const cwd = cwdOf(commandsCtx, invocation.agent)
          const fix = invocation.rawInput.trim().toLowerCase() === 'fix'
          const actions = await sweep(cwd, settingsOf(), undefined, fix)
          return {
            kind: 'success',
            text: actions.length === 0
              ? '没发现问题：没有遗留锁，state.json 都在，也没有悬空没收尾的阶段。'
              : [actions.length + ' 处需要处理（' + (fix ? '已尝试修复' : '只报告，未改动任何文件') + '）：', ...actions].join('\n'),
          }
        },
      })
      // ── 状态栏的三个动作 ────────────────────────────────────
      // 状态栏（client.js）通过 remote.commands.execute 调这三个。
      // 它们都是用户点的，进会话日志是该有的：用户做过什么要留痕。
      const offStopCmd = commands.register({
        name: 'flow-stop',
        description: '停掉正在跑的项目：进度存盘，之后可以直接继续，已经跑过的段不重做',
        input: { hint: '项目名；留空则停掉当前所有在跑的' },
        handler: invocation => {
          if (panelStops.size === 0) {
            return { kind: 'success', text: '现在没有正在跑的项目，没有可停的。' }
          }
          const want = invocation.rawInput.trim()
          const targets = want === '' ? [...panelStops.keys()] : [want]
          const lines = []
          for (const name of targets) {
            const entry = panelStops.get(name)
            if (entry === undefined) {
              lines.push(`${name}：没在跑`)
              continue
            }
            entry.controller.abort(new StopRequested(name))
            lines.push(`${name}：已停，进度都在磁盘上。点状态栏的「继续」，或者跑 /flow-continue ${name}，从断点接着来。`)
          }
          return { kind: 'success', text: lines.join('\n') }
        },
      })

      const offContinueCmd = commands.register({
        name: 'flow-continue',
        description: '从断点继续一个停住的项目：已经跑过的段不重做',
        input: { hint: '项目名；留空则自动挑最近停住的那个' },
        handler: async invocation => {
          const cwd = cwdOf(commandsCtx, invocation.agent)
          const settings = settingsOf()
          if (!insideFlow(cwd, settings)) {
            return { kind: 'error', text: flowGateMessage(cwd, settings) }
          }
          const wanted = invocation.rawInput.trim()
          const project = wanted === '' ? await pickResumable(cwd, settings) : wanted
          if (project === undefined) {
            return { kind: 'success', text: '没有停住的项目可续。用 /flow 开一个新的。' }
          }
          if (panelStops.has(project) || running.has(project)) {
            return { kind: 'error', text: `${project} 正在跑。要重新开始就先 /flow-stop ${project}。` }
          }
          if (running.size >= settings.maxConcurrentProjects) {
            return { kind: 'error', text: `同时只能跑 ${settings.maxConcurrentProjects} 个项目，先等一个跑完。` }
          }
          const plan = await buildResumePlan(cwd, project, settings)
          if (plan.kind === 'no-state') {
            return { kind: 'error', text: `找不到 ${project} 的 state.json，按产物也重建不出来。${plan.healed.join('；')}` }
          }
          if (plan.kind === 'no-intent') {
            return { kind: 'error', text: `${project} 的 state.json 里没记下当初的意图和要求，接不上。` }
          }
          if (plan.kind === 'already-passed') {
            return { kind: 'success', text: `${project} 四阶已经走完，没有要续的活。` }
          }
          if (plan.kind === 'no-ticket') {
            return { kind: 'error', text: `${project} 没有可用的施工任务书（${ARTIFACT.plan} 缺失或格式不对），从实施段接不上。` }
          }
          // 不 await：命令要立刻返回，状态栏靠 .project-flow 的文件变化自己刷。
          // 也故意不用 invocation.signal——那个信号跟着这次命令请求走，
          // 请求一结束就把整轮续跑掐了。
          const run = executeRun({ ...plan.options, parent: invocation.agent, signal: undefined })
          run.catch(error => { void logLine(cwd, project, `续跑失败：${messageOf(error)}`) })
          return {
            kind: 'success',
            text: `${project}：从第 ${plan.stage} 段接着跑（第${STAGE_LABEL[plan.stage] ?? '?'}）。已经跑过的段不重做。`,
          }
        },
      })

      /**
       * 看钱。用户明确要求过「项目完成后按各个模型的费率统计成人民币」。
       *
       * 数据源是 state.json 里的 cost 字段（每阶结束落盘），不是证据包——
       * 证据包只有 PASS 之后才有，中途停住就查不到账，等于白记。
       */
      const offCostCmd = commands.register({
        name: 'flow-cost',
        description: '看一个项目花了多少：分模型统计的 token 与人民币',
        input: { hint: '项目名；留空则列出全部有账的项目' },
        handler: async invocation => {
          const cwd = cwdOf(commandsCtx, invocation.agent)
          const wanted = invocation.rawInput.trim()
          const money = value => `¥${Number(value ?? 0).toFixed(2)}`

          const renderOne = (name, state) => {
            const cost = state?.cost
            if (cost === undefined || cost === null) {
              // 还在跑、或者这个项目是旧版本跑的：没有分模型账单，只有熔断快照里的总数。
              const spent = state?.watchdog?.spentUsd
              return spent === undefined || spent === null
                ? `${name}：还没有花费记录（第 ${state?.stage ?? '?'} 阶）。跑到第 2 阶结束就会开始记。`
                : `${name}：约 $${Number(spent).toFixed(4)}（旧版记录，没有分模型明细）`
            }
            const rows = Array.isArray(cost.breakdown) ? cost.breakdown : []
            return [
              `${name}：${money(cost.spentCny)}（约 $${Number(cost.spentUsd ?? 0).toFixed(4)}，汇率 ${cost.cnyRate ?? 7.2}）`,
              `累计 ${Number(cost.totalTokens ?? 0).toLocaleString()} token（输入 ${Number(cost.tokens?.input ?? 0).toLocaleString()} / 输出 ${Number(cost.tokens?.output ?? 0).toLocaleString()}）`,
              ...(rows.length === 0
                ? ['（没有分模型明细）']
                : [
                  '| 模型 | 输入 | 输出 | 单价（$/M 入·出） | 估算 |',
                  '|---|---|---|---|---|',
                  ...rows.map(row => `| ${row.model} | ${Number(row.inputTokens).toLocaleString()} | ${Number(row.outputTokens).toLocaleString()} | ${row.priceInput}·${row.priceOutput} | ${money(row.estimatedCny)} |`),
                ]),
              cost.updatedAt === undefined ? '' : `更新于 ${cost.updatedAt}`,
            ].filter(line => line !== '').join('\n')
          }

          if (wanted !== '') {
            const state = await readState(cwd, wanted)
            if (state === undefined) return { kind: 'error', text: `没有「${wanted}」这个项目。` }
            return { kind: 'success', text: renderOne(wanted, state) }
          }

          const watch = await watchRootOf(cwd, settingsOf())
          let names = []
          try {
            const entries = await readdir(join(watch, '.project-flow'), { withFileTypes: true })
            names = entries.filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
          } catch {
            names = []
          }
          const blocks = []
          let totalCny = 0
          for (const name of names) {
            const state = await readState(watch, name)
            if (state === undefined) continue
            if (state.cost === undefined && state.watchdog?.spentUsd === undefined) continue
            totalCny += Number(state.cost?.spentCny ?? 0)
            blocks.push(renderOne(name, state))
          }
          if (blocks.length === 0) {
            return { kind: 'success', text: '还没有任何花费记录。跑到第 2 阶结束就会开始记。' }
          }
          return {
            kind: 'success',
            text: [...blocks, '', `合计：${money(totalCny)}`].join('\n\n'),
          }
        },
      })

      /**
       * 本机每个可选模型的费率，以及这个数是怎么来的。
       *
       * 用户的要求是「检测设备中的可用模型，都做出费率，释放选择模型的自由」。
       * 所以这里把注册表读到的模型逐个列出来，标清楚哪个是内置价、
       * 哪个是估算、哪个是兜底——估的就是估的，不能让人当成报价去算预算。
       */
      const offPricesCmd = commands.register({
        name: 'flow-prices',
        description: '看本机所有可用模型的费率：哪个是已知价、哪个是估算',
        handler: async invocation => {
          const settings = settingsOf()
          const probed = await refreshDetectedModels()
          const models = detectedModelIds
          if (models.length === 0) {
            return {
              kind: 'success',
              text: [
                '没读到本机可用模型，价目表只能用内置的那几个。',
                probed.error === undefined ? '' : `原因：${probed.error}`,
                '这只影响「估价」，不影响跑任务——模型路由是 DSH 自己管的。',
              ].filter(line => line !== '').join('\n'),
            }
          }
          const overrides = parseOverrideTable(settings.priceTable)
          const catalog = priceCatalog(models, overrides)
          const grouped = { exact: [], builtin: [], family: [], fallback: [] }
          for (const row of catalog.rows) grouped[row.confidence].push(row)

          const fmt = row => `  ${row.model}  ${row.input}/${row.output}  ${CONFIDENCE_LABEL[row.confidence]}${row.confidence === 'family' ? `（${row.label}）` : ''}`
          const lines = [
            `本机可用模型 ${models.length} 个，费率单位是「美元/百万 token」，写作 输入/输出：`,
            '',
            ...(grouped.exact.length === 0 ? [] : ['你配的：', ...grouped.exact.map(fmt)]),
            ...(grouped.builtin.length === 0 ? [] : ['内置已知价：', ...grouped.builtin.map(fmt)]),
            ...(grouped.family.length === 0 ? [] : ['按型号族估算：', ...grouped.family.map(fmt)]),
            ...(grouped.fallback.length === 0 ? [] : ['认不出型号，按最贵兜底：', ...grouped.fallback.map(fmt)]),
            '',
            `汇率 ${settings.cnyRate}（美元 → 人民币）。`,
            '要精确就写进配置的 priceTable，或者：/flow-set 价格 模型名 输入价 输出价',
            '「估算」那几档只是量级参考，不是厂商报价——按它算出来的预算要留余量。',
          ]
          return { kind: 'success', text: lines.join('\n') }
        },
      })

      /**
       * 这里原来注册过一个 `/flow-panel` 命令，专门给状态栏取数据用。
       *
       * 已经删掉，原因很重要：命令服务每执行一次都会往会话里追加
       * `command/run` 和带 text 的 `command/done`，界面把它们当消息渲染——
       * 于是「打开状态栏」这个纯查看动作，会在对话框里留下一条 JSON。
       * 用户报的「点一下对话框里就多一段看不懂的字」，根子就在这儿。
       *
       * 现在状态栏只走 HTTP 端口取数据，一次调用都不进会话。
       * 这个命令不再注册，所以就算某个旧缓存的前端还在调它，
       * 也只会得到「没有这个命令」——按宿主的规则，未知命令不写日志，
       * 对话里不会再出现任何东西。
       */

      // 一条命令回答「为什么看不见状态栏」，不用开浏览器控制台。
      const offPatternsCmd = commands.register({
        name: 'flow-patterns',
        description: '看版式库：攒了多少条骨架、哪些真被用过并过关',
        handler: async () => {
          const settings = settingsOf()
          const file = settings.aestheticLibrary === '' ? libraryPath() : settings.aestheticLibrary
          const library = await loadLibrary(file)
          const summary = librarySummary(library)
          const lines = [
            `版式库：${file}`,
            summary.total === 0
              ? '库还是空的。做一次视觉类任务就会去网上搜骨架，搜到的会存进来。'
              : `共 ${summary.total} 条（内置 ${summary.builtin} 条 + 采集 ${summary.learned} 条）`
                + ` · 按载体：${Object.entries(summary.byCarrier).map(([id, count]) => `${AESTHETIC_CARRIER_LABELS([id])} ${count}`).join('，')}`,
            summary.total === 0 ? '' : `被用过 ${summary.tried} 条，其中过关过 ${summary.proven} 条`,
            '',
            ...(summary.total === 0
              ? []
              : library.patterns
                .slice()
                .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
                .slice(0, 20)
                .map(pattern => `- [${(pattern.score ?? 0) >= 0 ? '+' : ''}${pattern.score ?? 0}] ${pattern.name}（${AESTHETIC_CARRIER_LABELS([pattern.carrier])}）用 ${pattern.used ?? 0} 次 / 过 ${pattern.wins ?? 0} 次：${pattern.structure}`)),
            '',
            `审美模式：${settings.aesthetic}；采集：${settings.aestheticSearch}；每次取 ${settings.aestheticPatterns} 条`,
          ]
          return { kind: 'success', text: lines.filter(line => line !== '').join('\n') }
        },
      })
      const offDomainCmd = commands.register({
        name: 'flow-domain',
        description: '看领域配置：内置有哪些行当、你自己加的在不在、这次会用哪个',
        handler: async () => {
          const settings = settingsOf()
          const dir = settings.domainsDir === ''
            ? join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'project-flow', 'domains')
            : settings.domainsDir
          const user = await loadUserDomains(readdir, readFile, dir)
          const lines = [
            `领域目录：${dir}`,
            `当前配置：domain=${settings.domain}`,
            '',
            `内置 ${BUILTIN_DOMAINS.length} 个：${DOMAIN_IDS.join(' / ')}`,
            ...BUILTIN_DOMAINS.map(item => `  - ${item.id}（${item.name}）：交付 ${item.deliverables.length} 项，验收 ${item.qaChecks.length} 条`),
            '',
            user.domains.length === 0
              ? '你自己加的领域：还没有。放一个 JSON 到上面那个目录就行，不用改代码。'
              : `你自己加的 ${user.domains.length} 个：${user.domains.map(item => `${item.id}（${item.name}）`).join(' / ')}`,
            ...(user.problems.length === 0 ? [] : ['', '有问题的文件：', ...user.problems.map(line => `  - ${line}`)]),
            '',
            '一个领域 JSON 长这样（最少这四个字段）：',
            '{',
            '  "id": "bakery",',
            '  "name": "烘焙",',
            '  "keywords": ["面包", "配方", "发酵"],',
            '  "deliverables": ["配方表", "工艺曲线"],',
            '  "planNote": ["写清发酵温度与时间"],',
            '  "buildRules": ["配方按烘焙百分比写"],',
            '  "qaChecks": ["含水率是否一致"]',
            '}',
            '',
            '切法：/flow-set 领域 fashion　（或 auto 让它自己认）',
          ]
          return { kind: 'success', text: lines.join('\n') }
        },
      })
      const offDiagCmd = commands.register({
        name: 'flow-diag',
        description: '状态栏自检：宿主有没有把 dsh-project-flow 的客户端入口放进启动图里',
        handler: () => {
          const lines = [`包名：dsh-project-flow（package.json 的 dsh.client 声明的客户端半边）`]
          const applyHits = clientHits.filter(hit => hit.stage === 'apply')
          const renderHits = clientHits.filter(hit => hit.stage === 'render')
          if (clientHits.length === 0) {
            lines.push('客户端回连：✗ 一次都没收到')
            lines.push('  → 浏览器根本没执行到我的 apply。问题在物化那一步，跟槽位、样式都无关。')
          } else {
            const stages = [...new Set(clientHits.map(hit => hit.stage))].join(', ')
            lines.push(`客户端回连：✓ 收到 ${clientHits.length} 次（apply ${applyHits.length} 次、render ${renderHits.length} 次，最近 ${clientHits[clientHits.length - 1].at}）`)
            lines.push(`  见过的阶段：${stages}`)
            if (applyHits.length > 0 && renderHits.length === 0) {
              lines.push('  → apply 跑了，但组件一次都没渲染。这是槽位挂载这一层的事。')
            } else if (renderHits.length > 0) {
              lines.push('  → 组件渲染过了。界面上还是没有就是样式或被裁掉。')
            }
          }
          lines.push('')
          if (clientModules === undefined) {
            lines.push('clientModules 服务：取不到。这个 profile 可能没挂 Web 客户端，或者服务还没起来。')
            return { kind: 'success', text: lines.join('\n') }
          }
          let graph
          try {
            graph = clientModules.graph()
          } catch (error) {
            lines.push(`graph() 调用失败：${messageOf(error)}`)
            return { kind: 'success', text: lines.join('\n') }
          }
          const entries = Array.isArray(graph?.entries) ? graph.entries : []
          const mine = entries.find(entry => entry?.id === 'dsh-project-flow')
          lines.push(`启动图里的客户端入口共 ${entries.length} 个`)
          if (mine === undefined) {
            lines.push('')
            lines.push('✗ 图里没有 dsh-project-flow —— 宿主没把它当成客户端插件。')
            lines.push('  这一侧要修的是包清单，跟浏览器无关。')
            lines.push(`  图里现有的 id（前 40 个）：${entries.slice(0, 40).map(entry => entry.id).join(', ')}`)
          } else {
            lines.push('')
            lines.push('✓ 图里有 dsh-project-flow —— 宿主认了，问题在浏览器那一侧。')
            lines.push(`  url：${mine.url}`)
            lines.push(`  rev：${mine.rev}`)
            lines.push(`  immediately：${mine.immediately === true}`)
            lines.push(`  inject：${JSON.stringify(mine.inject ?? [])}`)
          }
          try {
            const clientPath = clientModules.clientPath('dsh-project-flow')
            lines.push(`  clientPath：${clientPath ?? '（取不到：exports["./client"] 解析不出来）'}`)
          } catch (error) {
            lines.push(`  clientPath 取不到：${messageOf(error)}`)
          }
          // 落在哪个初始批次，决定它在页面启动的哪一步被取。bootstrap 是解析阻塞那一批，
          // 只有模块系统自己该在那儿；插件入口正常应该落在 application 里。
          const batches = Array.isArray(graph?.batches) ? graph.batches : []
          const mineBatch = batches.find(item => Array.isArray(item?.entries) && item.entries.includes('dsh-project-flow'))
          lines.push(mineBatch === undefined
            ? '  批次：不在任何初始批次里（要靠别的包带进来）'
            : `  批次：${mineBatch.phase} · 同批 ${mineBatch.entries.length} 个入口 · ${mineBatch.url}`)
          const mineWait = Array.isArray(mine.inject) ? mine.inject : []
          const missingDeps = mineWait.filter(dep => !entries.some(entry => entry?.id === dep))
          lines.push(missingDeps.length === 0
            ? `  inject 的包都在图里：${mineWait.join(', ') || '（无）'}`
            : `  ✗ inject 里这些包不在图里，它会一直等：${missingDeps.join(', ')}`)
          return { kind: 'success', text: lines.join('\n') }
        },
      })

      // Change a stage's model at runtime; no restart, no config editing.
      const offSetCmd = commands.register({
        name: 'flow-set',
        description: '改某一阶段用的模型，改完立即生效不用重启',
        input: { hint: '比如：实施 hy4flash' },
        handler: async invocation => {
          const settings = settingsOf()
          const raw = invocation.rawInput.trim()
          if (raw === '') {
            return {
              kind: 'success',
              text: [
                '当前模型：',
                `2 规划：${settings.planModel === '' ? '继承' : settings.planModel}`,
                `3 实施：${settings.buildModel === '' ? '继承' : settings.buildModel}`,
                `4 质检：${settings.checkModel === '' ? '继承' : settings.checkModel}`,
                `返工上限：${settings.maxRework} 次`,
                '',
                '改法（先写阶段，再写值）：',
                '  /flow-set 实施 deepseek-v4.1-flash   只让实施段用这个模型',
                '  /flow-set 实施 清空                  这段回到继承主对话模型',
                '  /flow-set 重试 3                     返工上限',
                '  /flow-set 门控 off                    关掉工作流目录检查',
                '',
                '模型名得是这个 profile 里真有的一个。写错了不会卡死，会自动退回主对话模型，但要多花一次调用。',
                '注意：第 1 阶需求跑在主对话，模型只能用界面顶部的选择器切，这里改不了。',
              ].join('\n'),
            }
          }
          const [stageRaw, ...rest] = raw.split(/\s+/u)
          const value = rest.join(' ').trim()
          const stageMap = {
            规划: 'planModel', plan: 'planModel',
            实施: 'buildModel', build: 'buildModel',
            质检: 'checkModel', check: 'checkModel',
            意图: 'intentModel', intent: 'intentModel',
            重试: 'maxRework', rework: 'maxRework',
            并发: 'maxConcurrentProjects', concurrent: 'maxConcurrentProjects',
            审美: 'aesthetic', aesthetic: 'aesthetic',
            领域: 'domain', domain: 'domain',
            门控: 'flowGate', gate: 'flowGate',
            价格: 'priceTable', price: 'priceTable',
          }
          const key = stageMap[stageRaw]
          if (key === undefined) {
            return { kind: 'error', text: `不认识的阶段「${stageRaw}」。用 规划 / 实施 / 质检 / 重试 / 并发 / 价格。` }
          }
          if (value === '') return { kind: 'error', text: `要给「${stageRaw}」一个值。` }

          // 价格：/flow-set 价格 模型名 输入价 输出价
          // 用自己配的真价覆盖估算——估算那几档只是量级参考，不能拿来对账。
          if (key === 'priceTable') {
            const [modelName, inputRaw, outputRaw] = value.split(/\s+/u).filter(part => part !== '')
            if (modelName === undefined || inputRaw === undefined || outputRaw === undefined) {
              return {
                kind: 'error',
                text: '写法：/flow-set 价格 模型名 输入价 输出价（单位：美元/百万 token，例如 /flow-set 价格 glm-5.3 0.69 2.76）',
              }
            }
            const input = Number(inputRaw)
            const output = Number(outputRaw)
            if (!Number.isFinite(input) || !Number.isFinite(output) || input < 0 || output < 0) {
              return { kind: 'error', text: `价格要两个非负数，你给的是「${inputRaw}」「${outputRaw}」。` }
            }
            const current = parseOverrideTable(settingsOf().priceTable)
            const next = { ...current, [modelName]: { input, output } }
            await writeOverride({ priceTable: JSON.stringify(next) })
            return {
              kind: 'success',
              text: `已把 ${modelName} 的价设成 ${input}/${output}（美元/百万 token），下一轮生效。现在配了 ${Object.keys(next).length} 个模型的价。`,
            }
          }

          if (value === '清空' || value === 'reset') {
            await writeOverride({ [key]: '' })
            await writePanelFile(cwdOf(commandsCtx, invocation.agent), settingsOf())
            return { kind: 'success', text: `已把「${stageRaw}」恢复成继承当前模型。` }
          }
          if (key === 'flowGate') {
            const mode = value.trim().toLowerCase()
            if (!FLOW_GATE_MODES.includes(mode)) {
              return {
                kind: 'error',
                text: `门控只认 ${FLOW_GATE_MODES.join(' / ')}。strict = 只在工作流目录里开（默认，目录会自动建），off = 不拦也不看名字。`,
              }
            }
            await writeOverride({ flowGate: mode })
            return {
              kind: 'success',
              text: mode === 'strict'
                ? '已开启目录门控：只在工作流目录（或配置的 flowRoot）里能开工作模式。目录还不在登记，第一次开工会自动建好。'
                : '已关掉目录门控：哪个目录都能开工作模式，产物落在当前工作区。',
            }
          }
          if (key === 'domain') {
            // auto 或者任何已存在的领域 id（含用户自己加的）
            if (value !== 'auto') {
              const dir = settingsOf().domainsDir === ''
                ? join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'project-flow', 'domains')
                : settingsOf().domainsDir
              const user = await loadUserDomains(readdir, readFile, dir)
              const known = [...user.domains.map(item => item.id), ...DOMAIN_IDS]
              if (!known.includes(value)) {
                return {
                  kind: 'error',
                  text: `没有「${value}」这个领域。内置：${DOMAIN_IDS.join(' / ')}`
                    + (user.domains.length === 0 ? '' : `；你自己加的：${user.domains.map(item => item.id).join(' / ')}`)
                    + '。也可以写 auto 让它按任务内容自己认。',
                }
              }
            }
            await writeOverride({ domain: value })
            return {
              kind: 'success',
              text: value === 'auto'
                ? '已设为 auto：每次按任务内容自己判断这活是哪一行当。'
                : `已把这个插件切到「${value}」口径，下一轮生效。`,
            }
          }
          if (key === 'aesthetic') {
            // 只收三个值。写错了直接说清楚，不要静默落成 auto 让人以为设置生效了。
            if (!AESTHETIC_MODES.includes(value)) {
              return {
                kind: 'error',
                text: `「审美」只认 ${AESTHETIC_MODES.join(' / ')}。auto = 检测到视觉载体才注入，off 关掉，always 一律注入。`,
              }
            }
            await writeOverride({ aesthetic: value })
            return {
              kind: 'success',
              text: value === 'off'
                ? '已关掉审美约束，下一轮不再注入排版规矩。'
                : value === 'always'
                  ? '已设成一律注入审美约束，纯代码任务也会带上中文排版那几条。'
                  : '已设为 auto：只有做 PPT/网页/卡片/文档这类活时才注入审美约束。',
            }
          }
          if (key === 'maxRework' || key === 'maxConcurrentProjects') {
            const number = Number(value)
            if (!Number.isInteger(number) || number < 0) {
              return { kind: 'error', text: `「${stageRaw}」要一个非负整数，你给的是「${value}」。` }
            }
            await writeOverride({ [key]: number })
            return { kind: 'success', text: `已设「${stageRaw}」= ${number}，立即生效。` }
          }
          // 模型值可以是三种写法：
          //   hy4flash                     → 沿用当前 provider
          //   deepseek/deepseek-v4.1-flash → 斜杠写法，同时改 provider
          //   deepseek deepseek-v4.1-flash → 两个词，同时改 provider
          // 客户端下拉给的是第三种（值和显示分开），斜杠写法留给手打。
          const stageKeys = { plan: 'plan', build: 'build', check: 'check' }
          const tokens = rest.filter(token => token !== '')
          let provider = ''
          let modelValue = value
          if (tokens.length >= 2) {
            provider = tokens[0]
            modelValue = tokens.slice(1).join(' ')
          } else if (tokens.length === 1 && tokens[0].includes('/')) {
            const cut = tokens[0].indexOf('/')
            provider = tokens[0].slice(0, cut)
            modelValue = tokens[0].slice(cut + 1)
          }

          if (stageKeys[key] !== undefined && provider !== '') {
            await writeOverride({ [key]: modelValue, [`${stageKeys[key]}Provider`]: provider })
            await writePanelFile(cwdOf(commandsCtx, invocation.agent), settingsOf())
            return {
              kind: 'success',
              text: `已把「${stageRaw}」设成 ${provider}/${modelValue}，立即生效，不用重启。`,
            }
          }

          await writeOverride({ [key]: value })
          await writePanelFile(cwdOf(commandsCtx, invocation.agent), settingsOf())
          return {
            kind: 'success',
            text: `已把「${stageRaw}」设成 ${value}，立即生效，不用重启。下次跑任务就用它。`,
          }
        },
      })
      const offSnapshotsCmd = commands.register({
        name: 'flow-snapshots',
        description: '列出一个项目的全部快照，回滚时挑目标用',
        input: { hint: '项目名' },
        handler: async invocation => {
          const cwd = cwdOf(commandsCtx, invocation.agent)
          const project = invocation.rawInput.trim()
          if (project === '') {
            const lines = await listProjectLines(cwd)
            return {
              kind: 'success',
              text: lines.length === 0
                ? '还没有项目。用 /flow 开一个。'
                : ['要让哪个项目的快照？用 /flow-snapshots 项目名', ...lines].join('\n'),
            }
          }
          const result = await snapshotsTool.execute({ project }, { agent: invocation.agent })
          return { kind: 'success', text: [result.line, ...result.entries].join('\n') }
        },
      })
      return () => {
        offFlow()
        offStatusCmd()
        offModelsCmd()
        offResumeCmd()
        offDoctorCmd()
        offStopCmd()
        offContinueCmd()
        offCostCmd()
        offPricesCmd()
        offDiagCmd()
      offPatternsCmd()
      offDomainCmd()
        offSnapshotsCmd()
        offSetCmd()
      }
    })
  })

  ctx.systemPrompt.section({
    name: 'project-flow:policy',
    // A renamed SECTION_ORDERS key would make this NaN and throw inside
    // section(), taking the whole plugin down; fall back to the known value.
    order: (ctx.systemPrompt.getSectionOrder('TOOL_SUBAGENT') ?? 2800) + 1,
    text: () => `## 工作模式（项目流程）

**用户的命令永远排在第一位。** 这套流程只约束「怎么把活干完」，不约束「干什么」。
用户说停就停、说改就改、说换模型就换模型，不需要先走完手里的阶段，也不需要用流程
本身去论证该不该听。流程和用户指令冲突时，永远按用户的。唯一例外是用户让你做的事
会直接弄坏他自己的东西、而你还没说清后果——那就先说清，然后照做。

**用户说「继续」，就是在给你下一个命令，不是在征求你的意见。** 这时先看
\`.project-flow/\` 里有没有停住的项目（\`state.json\` 的 \`status\` 是 \`stopped\` 或
带 \`interruptedAt\`、且 \`stage\` 没到 4）。有就直接调 \`project_resume\`，项目名从
目录名取；有多个就挑 \`interruptedAt\` 最新的那个。不要重新 \`project_run\`，
不要重问需求，不要把已经跑过的段重做一遍。

**工作模式只在「${FLOW_DIR_NAME}」目录里开。** 这是给用户的一道分界线，不是权限墙：
重要的、值得留档、要复盘的任务，把工作目录切到那里再开工；不重要的直接做，不用走这套。
不在那个目录里时 \`project_run\` 会直接拒绝并告诉用户该去哪，你不要绕过、不要换个目录重试、
也不要自己手动模拟四阶流程——照直说这一句就行：「这个放普通任务里做就行，要留档的话挪到
${FLOW_DIR_NAME} 目录」。

遇到需要产出或改动的任务，先问用户一句「这次开工作模式吗」。开了就按四阶走，没开就正常做。

**四阶隔离，靠文件串联，上下文不进内存。** 每一阶开一个独立子会话，跑完即销毁，
它只拿到上一阶落盘的文件。所以文件写得好不好，直接决定下一阶跑不跑偏。

| 阶 | 谁在跑 | 读 | 写 |
|---|---|---|---|
| 1 需求 | 主对话（子会话问不了用户） | — | \`Requirement.md\` |
| 2 规划 | 子会话 A | \`Requirement.md\` | \`Plan.md\` |
| 3 实施 | 子会话 B | \`Plan.md\`（返工时加 \`QA_Report.md\`） | \`Execution_Log.md\` + 代码 |
| 4 质检 | 子会话 C | \`Requirement.md\` \`Plan.md\` \`Execution_Log.md\`，外加一份从快照仓库算出来的 \`git diff\` | \`QA_Report.md\` |

**第 4 阶只输出 PASS 或 FAIL，不写建议、不写「基本通过」。** 判 FAIL 时 \`reasons\` 就是下一轮的修改清单，
带着 \`QA_Report.md\` 回第 3 阶重跑，最多返工 \`maxRework\` 次，超了停机交给你。

**第 1 阶不是走过场，它是硬门槛。** \`project_run\` 要求你交 \`intentConfidence\`（0-100）和 \`questionsAsked\`，低于 ${INTENT_CONFIDENCE_FLOOR} 分或一个问题都没问过会直接报错、不执行。所以：
- 用 \`ask_user_question\` **一次只问一个**，把真问题问出来，别一次甩一串。
- 每答一次就重新评估把握。到了 ${INTENT_CONFIDENCE_FLOOR} 分就停手开工，别凑问题、别为了流程而问。
- 用户说「就按这个做、别再问了」→ 传 \`override: true\` 并在 \`overrideReason\` 里写他的原话。
- 你没问但按默认定了的地方，全写进 \`assumptions\`，质检时要逐条核。

**推进前必须交《需求完备度自查表》，这不是走形式，是门控。** 输出一段 JSON：

\`\`\`json
{
  "score": 96,
  "blindspots": {
    "permissions": "谁来做、要不要授权、凭证归谁——写出实际结论",
    "concurrency": "同时几个人用、会不会撞车、量级多大——写出实际结论",
    "edge_cases": "出错怎么办、空数据、超时、重试、能不能回滚——写出实际结论",
    "stack": "用什么语言框架、跑在哪、能不能加依赖——写出实际结论",
    "data_flow": "数据从哪来到哪去、存哪儿、谁能读——写出实际结论"
  },
  "assumptions": ["没问、按默认值定了的地方，写清验收时怎么核"]
}
\`\`\`

然后调 \`project_run\`，把 \`intentConfidence\` 填成上面的 score，\`blindspots\` 和 \`assumptions\` 原样传上去。

判定规则（代码层执行，不是建议）：
- **两个条件同时满足才放行**：score 达到 ${INTENT_CONFIDENCE_FLOOR} 且五个盲区全部有结论。
- 分数够但漏一个盲区 → 拦。**分数是自评，改个数字零成本；清单要写具体结论，编不出来。两样都要。**
- 盲区全填但分数不够 → 也拦。
- 某个维度确实问不出来，就把它写进 \`assumptions\` 并说清验收时怎么核——但别把盲区留空当作「默认没问题」。
- 写「已确认」三个字骗不过检验：第 4 阶质检会拿这些结论逐条核。

**开工前先调 \`project_context\`。** 这个工作流目录上次确认过的五格结论和假设都在那儿。
能沿用的照原样交上去，只问这次确实变了的那一格——门控要的是「五格都有具体结论」，
不是「每一格都要重新问一遍」。同一件事问用户两遍，比问不清楚更让人烦。

已开启时：

1. 第 1 阶在主对话完成：一次只问一个问题，问出真实意图，并和用户确认一份逐条可核对的「要求清单」。不确认完不进入第 2 段。
2. 第 2 至 4 段调用 \`project_run\` 一次完成：规划、实施、质检都在独立子会话里跑，彼此只传任务书，不传过程。你不参与其中，也不要把中间产物搬进对话。这三段各自用哪个模型由插件配置决定；用户问起时用 \`project_models\` 查，不要凭印象回答。
3. \`project_run\` 返回 \`passed\` 就结束了，没有第 5 段。给用户的汇报你自己写：说清哪几条做到了、哪几条没做到、返工几次、残留什么风险。不要只说好话，也别把 \`QA_Report.md\` 的 PASS 当成「用户一定满意」。
4. \`project_run\` 返回 \`stopped\` 或 \`blocked\` 时应停手把情况交给用户，不要自己加循环重跑。查进度用 \`project_status\`。
5. 第 1 阶和用户对话时，如果用户指定的意图模型不是当前主对话模型，提醒他先在界面顶部切换——这一段插件切不了。
6. 插件自带自愈：单段异常会自动重试并带超时；进程崩了、插件重载、窗口被杀之后，用 \`project_resume\` 按磁盘产物从中断那段接着跑，不要从头重来。怀疑工作区有问题（遗留锁、state.json 损坏、悬空阶段）时先跑 \`project_doctor\`，默认只报告，\`fix: true\` 才动手。
7. 每次实施前后会自动打快照。用户说「改废了」「回滚」「退回刚才的样子」时，先用 \`project_snapshots\` 列出目标，再用 \`project_rollback\` 干跑给 diff，用户确认后才 \`dryRun: false\` 真回滚。\`mode: "full"\` 整棵恢复、\`mode: "precise"\` 只还原那一轮动过的文件；说不清就用 full。

**输入框上方那条状态栏**显示阶段灯、各阶模型和停止/继续两个按钮。它和你是两条独立的路：用户点停止，这一轮立刻停在原地，返回 \`outcome: "stopped"\` 而不是报错；用户点继续或说「继续」，按上面说的调 \`project_resume\`。用户点的按钮不需要你复述或解释，也不要劝他改成别的方式。

子 agent 问不了用户，所以只有你能问；把答案压成要求清单再交给流程。
（${COPYRIGHT} · dsh-project-flow · PolyForm Small Business 1.0.0，小公司和个人可直接商用）`,
  })
}
