/**
 * 插件配置的单一默认值来源（零外部依赖）。
 *
 * `config/settings.mjs` 与 `config/schema.mjs` 共用这份表，
 * 避免两端各自手写默认值产生漂移。
 */
export const CONFIG_DEFAULTS = Object.freeze({
  provider: 'spawn',
  intentModel: '',
  planModel: '',
  buildModel: '',
  checkModel: '',
  planProvider: '',
  buildProvider: '',
  checkProvider: '',
  maxRework: 2,
  maxConcurrentProjects: 2,
  maxStageRetries: 2,
  stageRetryDelayMs: 3000,
  // 按墙钟的硬止损。0 = 不限（默认）。
  // 心跳才是判活的唯一依据；这一项只在「子会话连 abort 都不响应」这种
  // 心跳完全失效的场景下才有意义，默认关掉。
  stageTimeoutMs: 0,
  // 单阶硬墙钟止损（毫秒）。0 = 不限（默认）；与 stageTimeoutMs 不同，无论工具是否在跑都会扣减，防死循环磨洋工。
  stageHardTimeoutMs: 0,
  // 返工策略：balanced（默认，复核冻结 + 视觉微瑕降级 P2 不打回）/ strict（P0+P1 严格逐轮拦截）
  reworkPolicy: 'balanced',
  // 整轮流水的总时长预算（分钟）。0 = 不限；默认 60 分钟，到点且硬判据过、无 P0 时体面收口交付。
  maxTotalMinutes: 60,
  // 返工累计耗时相对初版实施耗时的上限比例。0 = 不限；默认 0.5（返工不超过初版 50%），防止质检内耗倒挂。
  maxReworkTimeRatio: 0.5,
  staleLockMs: 1800000,
  snapshotEnabled: true,
  snapshotExcludes: '',
  snapshotKeep: 40,
  flowRoot: '',
  flowGate: 'off',
  deliveryMode: 'safe',
  autoCreateFlowDir: true,
  intentGate: 'off',
  desktopTools: 'auto',
  aesthetic: 'auto',
  aestheticImages: true,
  aestheticSearch: 'auto',
  aestheticPatterns: 3,
  aestheticLibrary: '',
  domain: 'auto',
  domainsDir: '',
  watchdogEnabled: true,
  maxRepeatErrors: 3,
  silentMsPlan: 300000,
  silentMsBuild: 600000,
  silentMsCheck: 600000,
  toolStallCapMs: 1800000,
  budgetUsd: 10,
  priceTable: '',
  testCommand: 'auto',
  testTimeoutMs: 600000,
  cnyRate: 7,
  checkAllowedCommands: '',
  checkStrictEval: true,
  checkTimeoutMs: 120000,
  checkStdoutTailChars: 8000,
  allowUnverified: false,
  strictVerification: true,
  locale: 'zh-CN',
})
