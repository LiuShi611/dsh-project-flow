/**
 * Project flow: four-stage gated delivery with one status light.
 *
 * 这个文件只做三件事：**装配**、**再导出**、**告诉宿主我是谁**。
 *
 * 上一版这里住着 8654 行：工具注册、状态机、回滚、快照、配置、HTTP 路由、
 * 价格统计、审美、领域、状态栏、恢复逻辑全挤在一个文件里。改回滚很容易
 * 碰到状态栏，改状态栏也可能碰到执行器。所以按职责拆成了这些目录：
 *
 *   shared/       常量、小工具、工具定义装配（没有业务含义）
 *   state/        跨模块共享的活对象与服务句柄
 *   config/       配置解析（patch 值 + JSON 覆盖文件）
 *   persistence/  state.json、四份产物、日志、锁、自愈
 *   snapshot/     快照仓（独立 git 树）
 *   rollback/     补丁台账与按台账回滚
 *   checks/       判据执行、断言判定
 *   issues/       问题闭环
 *   runner/       单阶执行、三段流水；runner/tools/ 下每个工具一个文件
 *   prompts/      三个子会话看到的提示词
 *   workspace/    路径门控、状态栏数据、续跑、模型目录
 *   pricing/      估价
 *   http/         给状态栏的只读路由
 *   commands/     斜杠命令、把指令送到模型
 *   ui/           注入给模型的系统提示
 *
 * 分层规则：下层不 import 上层。shared 谁都能用，ui/http/commands 在最上面。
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
import { configure } from './config/settings.mjs'
import { createTools, registerTools } from './runner/tools.mjs'
import { createPipeline } from './runner/pipeline.mjs'
import { createModels } from './workspace/models.mjs'
import { createRoutes } from './http/routes.mjs'
import { createSlash } from './commands/slash.mjs'
import { createPrompt } from './ui/prompt.mjs'

/** Shown by project_models, /flow-models, and every plugin surface that reports identity. */
// Config 单独住在 config/schema.mjs：它是唯一依赖 @deepseek-ai/schemastery
// 的地方，而 constants.mjs 被引擎大半模块 import，不该跟着一起绑这个依赖。
export { Config } from './config/schema.mjs'
export { COPYRIGHT, LICENSE_NOTICE } from './shared/constants.mjs'

export const name = 'project-flow'

/**
 * Only the three capabilities the tools cannot work without.
 *
 * `commands` is deliberately absent: cordis has no optional-injection
 * semantics, so listing a service here means the plugin stays inactive until
 * that service exists. Slash commands are a convenience layer, and they are
 * already probed at runtime with `ctx.get('commands')`, so a host without the
 * commands service still gets all ten tools and the system-prompt section.
 */
export const inject = ['tools', 'subagents', 'systemPrompt']



/**
 * 装配。
 *
 * 顺序有讲究：配置先装（后面每个工厂读 settingsOf），模型目录第二
 * （工具要用它解析模型名），流水第三（工具要用它跑三段），工具最后建
 * （它把上面几样收进来）。注册在全都建好之后——注册之前谁都不该跑。
 */
export function apply(ctx, config) {
  configure(config)

  // 建工厂的顺序 = 依赖方向：先有模型目录，才有流水和工具；
  // 有了工具，斜杠命令才能调 executeRun。
  const models = createModels(ctx)
  const pipeline = createPipeline(ctx)
  const tools = createTools(ctx, {
    ...models,
    runPipeline: pipeline.runPipeline,
  })

  // 注册。
  //
  // ctx.effect 的返回值是卸载函数，要自己留着并在最后挨个调；
  // ctx.inject 不是——它由宿主管理生命周期（服务消失时自动拆），
  // 返回 undefined。把它当清理函数调用会拿到「不是函数」，所以只调 effect 那些。
  const cleanupTools = registerTools(ctx, tools)
  createRoutes(ctx, models)
  createSlash(ctx, {
    ...models,
    executeRun: tools.executeRun,
    snapshotsTool: tools.snapshotsTool,
  })
  createPrompt(ctx)

  ctx.effect(() => () => {
    cleanupTools()
  })

  // 插件一装好就把本机模型探一遍：第一次估价时就有数，不用等用户点开面板。
  // 不 await——探测失败也不该拖慢插件启动。
  void models.refreshDetectedModels().catch(() => undefined)
}

// ── 再导出：对外接口一个字都不变 ───────────────────────────
//
// 测试和外部调用方一直是从 index.js 取这些名字的。拆分是内部的事，
// 不该让任何调用方改一行代码。下面每一个都是原来 index.js 里 export 过的。
export {
  normalizedPatchPath,
  appendLedgerEntry,
  readLedger,
  recordFileWrite,
  commitLedgerEntry,
  rollbackByLedger,
  checkLedgerCoverage,
  ledgerPath,
} from './rollback/ledger.mjs'

export {
  contractSha,
  readContract,
  writeContract,
  contractBlock,
  readState,
  writeState,
  saveArtifact,
  appendArtifact,
  readArtifact,
  resolveFlow,
  readRememberedContext,
  writeRememberedContext,
} from './persistence/state.mjs'

export {
  cwdOf,
  hitsForbidden,
  stageModelOf,
  flowModeOf,
  onSystemDrive,
  pickDataDrive,
  flowRootOf,
  flowRootTargetOf,
  insideFlow,
  ensureFlowRoot,
} from './workspace/paths.mjs'

export {
  subagentsOf,
  runStage,
  explainStop,
} from './runner/stage.mjs'

export {
  priceOf,
  estimateCost,
} from './pricing/estimate.mjs'

export {
  parseRequirementChecks,
  renderRequirementChecks,
  requirementFingerprint,
  buildCheckEntries,
  stripInlineCheck,
} from './checks/requirement.mjs'

export {
  checkCodeEscape,
  allowedCommandsOf,
  tokenizeCommand,
  checkDenial,
  resolveWindowsCommand,
  runRequirementChecks,
  whichSync,
} from './checks/command.mjs'

export {
  criteriaInPlay,
  gateAssertions,
  describeAssertions,
  renderAssertionsBlock,
  renderQaFrontMatter,
} from './checks/assertion.mjs'

export {
  issueKeyOf,
  normalizeIncomingIssues,
  parseAssertionBlock,
  parseIssueBlock,
  mergeIssueRounds,
  diffTouches,
  parseIssueTables,
  renderFixLog,
  renderKnownIssues,
} from './issues/issue.mjs'

export { writeFileAtomic } from './shared/util.mjs'
export {
  pruneSnapshots,
  snapshotDiff,
  restoreAll,
  restorePaths,
  restorePrecise,
  takeSnapshot,
  attemptFiles,
  listSnapshots,
  gitAvailable,
} from './snapshot/repo.mjs'
export { previewImageParts, collectPreviewParts, panelSnapshot, writePanelFile } from './workspace/panel.mjs'
export { steerInstruction } from './commands/steer.mjs'

// config 里的 settingsOf 对外仍叫这个名字，语义没变。
export { settingsOf, writeOverride, snapshotExcludesOf, overrideFile } from './config/settings.mjs'
