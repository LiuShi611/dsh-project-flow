/**
 * 纯引擎再导出（零外部依赖）：不依赖 `@deepseek-ai/schemastery`。
 *
 * 脱离 DSH 宿主跑 `bench`、CLI、或独立单测时直接 import 这个文件，
 * 不会因为缺可选 peer 依赖 `@deepseek-ai/schemastery` 而炸 `ERR_MODULE_NOT_FOUND`。
 *
 * @module dsh-project-flow/core
 */
export { COPYRIGHT, LICENSE_NOTICE } from './shared/constants.mjs'
export { CONFIG_DEFAULTS } from './config/defaults.mjs'
export { bindHostLogger, createLogger, isDebugEnabled } from './shared/logger.mjs'
export {
  isMissingError,
  readJsonIfExists,
  readJsonIfExistsSync,
  readJsonStrict,
  readTextIfExists,
  readTextIfExistsSync,
} from './shared/fs.mjs'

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
  tokenizeCommandStrict,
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
  detectClosureVerdict,
  detectRiskNote,
  isCosmeticStyleIssue,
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
export {
  previewImageParts,
  collectPreviewParts,
  orderPreviewNames,
  panelSnapshot,
  writePanelFile,
} from './workspace/panel.mjs'
export { steerInstruction } from './commands/steer.mjs'

// config 里的 settingsOf 对外仍叫这个名字，语义没变。
export { settingsOf, writeOverride, snapshotExcludesOf, overrideFile } from './config/settings.mjs'
