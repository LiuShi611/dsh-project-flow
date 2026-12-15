/**
 * 续跑：从中断那一段接上，已经通过的不重做。
 */
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { sweep } from '../persistence/recovery.mjs'
import { readArtifact, readState } from '../persistence/state.mjs'
import { ARTIFACT } from '../shared/constants.mjs'
import { extractSection, stateDir, withoutHeading } from '../shared/util.mjs'
import { pfState } from '../state/registry.mjs'

export async function buildResumePlan(cwd, project, settings) {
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
      constraints: typeof state.constraints === 'string' ? state.constraints : '',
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
        batches: Array.isArray(state.batches) ? state.batches : [],
        completedBatchIds: Array.isArray(state.completedBatchIds) ? state.completedBatchIds : [],
      },
      mode: `resume-from-stage-${stage}`,
    },
  }
}

export async function pickResumable(cwd, settings) {
  let names = []
  try {
    const entries = await readdir(join(cwd, '.project-flow'), { withFileTypes: true })
    names = entries.filter(entry => entry.isDirectory()).map(entry => entry.name)
  } catch {
    return undefined
  }
  let best
  for (const name of names) {
    if (pfState.panelStops.has(name)) continue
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

export async function latestNumbered(cwd, project, prefix) {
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
