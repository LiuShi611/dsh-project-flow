export interface AssertionResult {
  req: number
  cmd: string | null
  exit: number | null
  durationMs: number
  stdoutTail: string
  status: 'pass' | 'fail' | 'unverified' | 'denied' | 'missing'
  timeout?: boolean
  denied?: boolean
  expectExit?: number
}

export interface IssueEntry {
  id?: string
  severity: 'P0' | 'P1' | 'P2'
  location: string
  claim: string
  evidence?: string
  detect: string
  pass: string
  status?: 'open' | 'closed' | 'reopened' | 'invalid'
  note?: string
  resolved?: boolean
  roundsOpen?: number
  blocksRework?: boolean
}

export interface ProjectState {
  project: string
  stage?: number
  status?: string
  rework?: number
  verification?: 'verified' | 'test_failed' | 'unverified'
  verdict?: string
  intent?: string
  requirements?: string[]
  attempts?: Array<{ round: number; files?: string[]; at?: string }>
  openIssues?: number
  openCritical?: number
  ownerSessions?: string[]
  interruptedAt?: string
  lastError?: string
  updatedAt?: string
  [key: string]: unknown
}

export interface PluginSettings {
  provider: string
  intentModel: string
  planModel: string
  buildModel: string
  checkModel: string
  planProvider: string
  buildProvider: string
  checkProvider: string
  maxRework: number
  maxConcurrentProjects: number
  maxStageRetries: number
  stageRetryDelayMs: number
  stageTimeoutMs: number
  staleLockMs: number
  snapshotEnabled: boolean
  snapshotExcludes: string
  snapshotKeep: number
  flowRoot: string
  flowGate: string
  deliveryMode: 'safe' | 'quick' | 'lite'
  autoCreateFlowDir: boolean
  intentGate: string
  desktopTools: string
  aesthetic: string
  aestheticImages: boolean
  aestheticSearch: string
  aestheticPatterns: number
  aestheticLibrary: string
  domain: string
  domainsDir: string
  watchdogEnabled: boolean
  maxRepeatErrors: number
  silentMsPlan: number
  silentMsBuild: number
  silentMsCheck: number
  busyCapMs: number
  budgetUsd: number
  priceTable: string
  testCommand: string
  testTimeoutMs: number
  cnyRate: number
  checkAllowedCommands: string
  checkStrictEval: boolean
  checkTimeoutMs: number
  checkStdoutTailChars: number
  allowUnverified: boolean
  strictVerification: boolean
  locale: 'zh-CN' | 'en'
}

export interface EvidenceV3 {
  schema_version: string
  project: string
  outcome?: string
  verdict?: string
  verification?: string
  requirement_met?: boolean
  files_modified?: string[]
  assertions?: AssertionResult[]
  cost_incurred?: Record<string, unknown>
  capabilities?: Record<string, { available: boolean | 'unknown'; consequence: string }>
  [key: string]: unknown
}
