/**
 * 磁盘上的项目状态：state.json、四份产物、contract.json、上次确认过的盲区。
 */
import { mkdir, readFile, appendFile, rename } from 'node:fs/promises'
import { join, basename, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { BUILTIN_FLOW, loadFlow } from '../flow.schema.mjs'
import { parseRequirementChecks, requirementBodyFingerprint, requirementFingerprint } from '../checks/requirement.mjs'
import { ARTIFACT, CONTEXT_FILE, CONTRACT_FILE, CONTRACT_MAX_CHARS } from '../shared/constants.mjs'
import { filled, messageOf, nowIso, sleep, stateDir, stripBom, writeFileAtomic } from '../shared/util.mjs'
import { createLogger } from '../shared/logger.mjs'
import { isMissingError, readJsonIfExists } from '../shared/fs.mjs'

const stateLog = createLogger('state')

const stateWriteQueues = new Map()

function enqueueStateWrite(key, task) {
  const prev = stateWriteQueues.get(key) ?? Promise.resolve()
  const run = prev.catch(() => {}).then(task)
  const settled = run.finally(() => {
    if (stateWriteQueues.get(key) === settled) stateWriteQueues.delete(key)
  })
  stateWriteQueues.set(key, settled)
  return run
}

export async function writeState(cwd, project, patch) {
  const dir = stateDir(cwd, project)
  return enqueueStateWrite(dir, async () => {
    await mkdir(dir, { recursive: true })
    const file = join(dir, 'state.json')
    let previous = {}
    const delays = [20, 50]
    for (let attempt = 0; attempt <= delays.length; attempt += 1) {
      try {
        // 必须 stripBom：带 BOM 的 state.json 会让 JSON.parse 抛，然后 previous 被当成
        // {} ——这一轮的 patch 覆盖上去，stage / requirements / attempts / cost 全没了。
        const parsed = JSON.parse(stripBom(await readFile(file, 'utf8')))
        previous = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
        break
      } catch (error) {
        if (error?.code === 'ENOENT') {
          previous = {}
          break
        }
        if (error instanceof SyntaxError) {
          await rename(file, `${file}.corrupt-${Date.now()}`).catch(() => {})
          previous = {}
          break
        }
        const transient = error?.code === 'EBUSY' || error?.code === 'EPERM' || error?.code === 'EACCES'
        if (transient && attempt < delays.length) {
          await sleep(delays[attempt])
          continue
        }
        throw new Error(`state.json 读不动，拒绝覆盖：${file}（${error?.code ?? error?.message ?? 'unknown'}）`)
      }
    }
    const next = { ...previous, ...patch, project, updatedAt: nowIso() }
    await writeFileAtomic(file, `${JSON.stringify(next, null, 2)}\n`)
    return next
  })
}

export async function readState(cwd, project) {
  return readJsonIfExists(join(stateDir(cwd, project), 'state.json'), {
    tolerateCorrupt: true,
    tolerateIoError: true,
  })
}

export async function saveArtifact(cwd, project, fileName, content) {
  const dir = stateDir(cwd, project)
  await mkdir(dir, { recursive: true })
  await writeFileAtomic(join(dir, fileName), `${content}\n`)
}

export async function appendArtifact(cwd, project, fileName, content) {
  const dir = stateDir(cwd, project)
  await mkdir(dir, { recursive: true })
  await appendFile(join(dir, fileName), `${content}\n`, 'utf8')
}

export async function readArtifactTolerant(cwd, project, fileName) {
  try {
    return await readFile(join(stateDir(cwd, project), fileName), 'utf8')
  } catch {
    return ''
  }
}

export async function readArtifact(cwd, project, fileName) {
  try {
    return await readFile(join(stateDir(cwd, project), fileName), 'utf8')
  } catch {
    return undefined
  }
}

export function contractSha(contract) {
  const basis = JSON.stringify({
    requirements: Array.isArray(contract?.requirements) ? contract.requirements : [],
    forbidden: Array.isArray(contract?.forbidden) ? contract.forbidden : [],
    doneWhen: Array.isArray(contract?.doneWhen) ? contract.doneWhen : [],
  })
  return createHash('sha256').update(basis, 'utf8').digest('hex')
}

export async function readContract(cwd, project) {
  const parsed = await readJsonIfExists(join(stateDir(cwd, project), CONTRACT_FILE), {
    tolerateCorrupt: true,
    tolerateIoError: true,
  })
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  return parsed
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

export function contractBlock(contract) {
  if (contract === undefined || contract === null) return ''
  const reqs = Array.isArray(contract.requirements) ? contract.requirements : []
  const forbidden = Array.isArray(contract.forbidden) ? contract.forbidden : []
  const done = Array.isArray(contract.doneWhen) ? contract.doneWhen : []
  if (reqs.length === 0 && forbidden.length === 0 && done.length === 0) return ''

  const build = (r, f, d) =>
    [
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

export function flowPath(cwd, project) {
  return join(stateDir(cwd, project), 'flow.yaml')
}

export async function resolveFlow(cwd, project) {
  const file = flowPath(cwd, project)
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (isMissingError(error)) {
      return { flow: BUILTIN_FLOW, configured: false, errors: [], warnings: [] }
    }
    stateLog.warn(`读取 flow.yaml 失败：${file}（${error?.code ?? messageOf(error)}）`)
    return {
      flow: BUILTIN_FLOW,
      configured: true,
      errors: [{ line: 0, message: `flow.yaml 读不动：${error?.code ?? messageOf(error)}` }],
      warnings: [],
    }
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

export const ARTIFACT_KEY_BY_FILE = new Map(Object.entries(ARTIFACT).map(([key, fileName]) => [fileName, key]))

export function phaseReadKeys(phase) {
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
 * 这一阶段声明的 reads 里，哪些喂不进上下文。
 *
 * RT-017：`phaseReadKeys` 只认四份产物文件的文件名，`src/**`、`package.json`
 * 这些一律被静默吞掉——用户在 flow.yaml 里写「让评审阶段读代码」，实际代码
 * 一个字都进不了上下文，而日志里没有任何一句话说它被跳过了。
 *
 * 静默丢东西比明着拒绝更糟：用户会以为那段声明生效了，于是看着评审结果
 * 百思不得其解。所以这里把被跳过的逐条交出去，由调用方写进日志。
 *
 * @returns {string[]} 喂不进上下文的那些原始条目
 */
export function phaseSkippedReads(phase) {
  if (phase === undefined || phase === null || !Array.isArray(phase.reads)) return []
  const skipped = []
  for (const entry of phase.reads) {
    if (typeof entry !== 'string') continue
    const key = ARTIFACT_KEY_BY_FILE.get(entry) ?? ARTIFACT_KEY_BY_FILE.get(basename(entry))
    if (key === undefined) skipped.push(entry)
  }
  return skipped
}

export async function readRememberedContext(cwd) {
  const parsed = await readJsonIfExists(join(cwd, '.project-flow', CONTEXT_FILE), {
    tolerateCorrupt: true,
    tolerateIoError: true,
  })
  if (parsed === null || typeof parsed !== 'object') return undefined
  return parsed
}

export async function writeRememberedContext(cwd, payload) {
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
  } catch (error) {
    stateLog.warn(`写入 context.json 失败：${messageOf(error)}`)
    return undefined
  }
}

/**
 * 判据指纹的**只读基线**放在工作区之外。
 *
 * 为什么不能只放在 `.project-flow/<项目>/requirement.sha`（红队 RT-007）：
 * `.project-flow/` 在 `DEFAULT_SNAPSHOT_EXCLUDES` 里——快照 diff 看不见它、
 * 台账不记它、越界检测也报不到它。实施段（或它跑的子脚本、测试副作用）
 * 只要把 `Requirement.md` 的 cmd 换掉、再按同一算法重算一份 `requirement.sha`
 * 写回去，第 4 阶照着**新的**判据跑，一路 PASS。红队原话：「判据与指纹都能被
 * 实施段一起改写」。
 *
 * 所以真正的基线挪到 `~/.dsh/project-flow/baselines/<项目指纹>.json`：
 *   · 不在工作区里，快照排除规则管不到它，实施段的常规改写也够不到；
 *   · 按「绝对路径 + 项目名」算文件名，两个同名项目不会互相覆盖；
 *   · 同时记 checks 指纹和**整份正文**指纹（RT-029：只算 checks 时正文可以
 *     整段替换而指纹不变）。
 *
 * 工作区里那份 `requirement.sha` 保留——它是给人看的、也兼容老项目；但第 4 阶
 * 比对时以基线为准，工作区那份丢了坏了不会动摇判定。
 */
function baselineDir() {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'project-flow', 'baselines')
}

function baselinePath(cwd, project) {
  const key = createHash('sha256')
    .update(`${resolve(cwd)}\u0000${project}`, 'utf8')
    .digest('hex')
    .slice(0, 32)
  return join(baselineDir(), `${key}.json`)
}

export async function saveRequirementFingerprint(cwd, project) {
  const text = (await readArtifact(cwd, project, ARTIFACT.requirement)) ?? ''
  const checks = requirementFingerprint(parseRequirementChecks(text))
  // 主指纹算的是**整份** Requirement.md：正文和 checks 前置块都算进去。
  // 只算 checks 时，正文可以被整段替换而指纹不动（RT-029）。
  const digest = requirementBodyFingerprint(text)
  await saveArtifact(cwd, project, ARTIFACT.requirementHash, digest)
  // checks 单独一份，只给停机说明用：是「换了考题」还是「改了要求」，
  // 这两件事该分开讲，不然人拿到报告不知道是哪种篡改。
  await saveArtifact(cwd, project, ARTIFACT.requirementChecksHash, checks)
  try {
    await mkdir(baselineDir(), { recursive: true })
    const record = {
      project,
      cwd: resolve(cwd),
      checks,
      body: digest,
      at: nowIso(),
    }
    await writeFileAtomic(baselinePath(cwd, project), `${JSON.stringify(record, null, 2)}\n`)
  } catch (error) {
    // 基线写不下去不能把活停下：工作区那份还在，只是防篡改弱一档。
    // 第 4 阶会读不到基线，那时它按「基线缺失」处理并在日志里说明。
    stateLog.warn(`判据基线写不进 ${baselineDir()}：${messageOf(error)}`)
  }
  return digest
}

export async function readRequirementFingerprint(cwd, project) {
  const text = await readArtifact(cwd, project, ARTIFACT.requirementHash)
  return typeof text === 'string' ? text.trim() : ''
}

/**
 * 读工作区之外的基线。读不到（老的、或者从未记过）返回 undefined。
 *
 * @returns {Promise<{checks: string, body: string, at?: string}|undefined>}
 */
export async function readRequirementBaseline(cwd, project) {
  const file = baselinePath(cwd, project)
  try {
    const parsed = JSON.parse(stripBom(await readFile(file, 'utf8')))
    if (parsed === null || typeof parsed !== 'object') return undefined
    const checks = typeof parsed.checks === 'string' ? parsed.checks.trim() : ''
    const body = typeof parsed.body === 'string' ? parsed.body.trim() : ''
    if (checks === '' && body === '') return undefined
    return { checks, body, at: typeof parsed.at === 'string' ? parsed.at : '' }
  } catch {
    return undefined
  }
}
