/**
 * 自愈：从残留产物反推 state.json，把死锁和悬空阶段收拾干净。
 */
import { readdir, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { lockFile, readLock } from './lock.mjs'
import { readArtifact, readState, writeState } from './state.mjs'
import { ARTIFACT } from '../shared/constants.mjs'
import { extractSection, isAlive, messageOf, nowIso, stateDir, withoutHeading } from '../shared/util.mjs'
import { createLogger } from '../shared/logger.mjs'
import { isMissingError } from '../shared/fs.mjs'
import { pfState } from '../state/registry.mjs'

const recoveryLog = createLogger('recovery')

export async function repairState(cwd, project) {
  const dir = stateDir(cwd, project)
  let files
  try {
    files = await readdir(dir)
  } catch (error) {
    if (!isMissingError(error)) recoveryLog.warn(`扫描项目目录失败：${dir}（${messageOf(error)}）`)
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
  const logText = (await readArtifact(cwd, project, ARTIFACT.log)) ?? ''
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

export async function sweep(cwd, settings, projectFilter, mutate = true) {
  const actions = []
  let names = []
  try {
    const entries = await readdir(join(cwd, '.project-flow'), { withFileTypes: true })
    names = entries.filter(entry => entry.isDirectory()).map(entry => entry.name)
  } catch (error) {
    if (!isMissingError(error)) recoveryLog.warn(`扫描 .project-flow 失败：${messageOf(error)}`)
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
        actions[actions.length - 1] +=
          repaired === undefined ? '，产物不足，无法重建' : `，已按产物重建为第 ${repaired.stage} 段`
      }
      continue
    }
    const open =
      typeof state.status === 'string' &&
      /^(planning|building|checking)$|^(rework-\d+|checking R\d+)$/u.test(state.status)
    if (open && state.interruptedAt === undefined && !pfState.running.has(project)) {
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
