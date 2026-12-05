/**
 * 磁盘上的项目状态：state.json、四份产物、contract.json、上次确认过的盲区。
 */
import { mkdir, readFile, appendFile } from 'node:fs/promises'
import { join, basename } from 'node:path'
import { createHash } from 'node:crypto'
import { BUILTIN_FLOW, loadFlow } from '../flow.schema.mjs'
import { parseRequirementChecks, requirementFingerprint } from '../checks/requirement.mjs'
import { ARTIFACT, CONTEXT_FILE, CONTRACT_FILE, CONTRACT_MAX_CHARS } from '../shared/constants.mjs'
import { filled, nowIso, stateDir, stripBom, writeFileAtomic } from '../shared/util.mjs'

export async function writeState(cwd, project, patch) {
  const dir = stateDir(cwd, project)
  await mkdir(dir, { recursive: true })
  const file = join(dir, 'state.json')
  let previous = {}
  try {
    // 必须 stripBom：带 BOM 的 state.json 会让 JSON.parse 抛，然后 previous 被当成
    // {} ——这一轮的 patch 覆盖上去，stage / requirements / attempts / cost 全没了。
    // 这跟 writeOverride 里那个「读失败静默降级成空对象」是同一个坑，只是这边
    // 丢的是运行时状态，比配置更难发现。
    previous = JSON.parse(stripBom(await readFile(file, 'utf8')))
  } catch {
    previous = {}
  }
  const next = { ...previous, ...patch, project, updatedAt: nowIso() }
  await writeFileAtomic(file, `${JSON.stringify(next, null, 2)}\n`)
  return next
}

export async function readState(cwd, project) {
  try {
    return JSON.parse(stripBom(await readFile(join(stateDir(cwd, project), 'state.json'), 'utf8')))
  } catch {
    return undefined
  }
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
  try {
    const parsed = JSON.parse(stripBom(await readFile(join(stateDir(cwd, project), CONTRACT_FILE), 'utf8')))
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

export function flowPath(cwd, project) {
  return join(stateDir(cwd, project), 'flow.yaml')
}

export async function resolveFlow(cwd, project) {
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

export const ARTIFACT_KEY_BY_FILE = new Map(
  Object.entries(ARTIFACT).map(([key, fileName]) => [fileName, key]),
)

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

export async function readRememberedContext(cwd) {
  try {
    const parsed = JSON.parse(stripBom(await readFile(join(cwd, '.project-flow', CONTEXT_FILE), 'utf8')))
    if (parsed === null || typeof parsed !== 'object') return undefined
    return parsed
  } catch {
    return undefined
  }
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
  } catch {
    return undefined
  }
}

export async function saveRequirementFingerprint(cwd, project) {
  const text = await readArtifact(cwd, project, ARTIFACT.requirement) ?? ''
  const digest = requirementFingerprint(parseRequirementChecks(text))
  await saveArtifact(cwd, project, ARTIFACT.requirementHash, digest)
  return digest
}

export async function readRequirementFingerprint(cwd, project) {
  const text = await readArtifact(cwd, project, ARTIFACT.requirementHash)
  return typeof text === 'string' ? text.trim() : ''
}

