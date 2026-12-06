/**
 * 常量：文件名、门槛数值、白名单、默认值。改一处，全局生效。
 */
import { SCORE_FLOOR, DIMENSIONS } from '../gate.mjs'

export const COPYRIGHT = '© 2026 刘适'

export const LICENSE_NOTICE = 'PolyForm Small Business 1.0.0；100 人以下且上一财年收入低于 100 万美元的公司与个人可直接商用，超过规模见 docs/COMMERCIAL.md'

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

