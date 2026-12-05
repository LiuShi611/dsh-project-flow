/**
 * 项目锁：活着的持有者挡住，死掉的持有者把锁挪到一边当证据。
 */
import { join } from 'node:path'
import { readFile, mkdir, rename, writeFile, rm } from 'node:fs/promises'
import { isAlive, nowIso, stateDir, stripBom, writeFileAtomic } from '../shared/util.mjs'

export function lockFile(cwd, project) {
  return join(stateDir(cwd, project), 'run.lock')
}

export async function readLock(cwd, project) {
  try {
    const parsed = JSON.parse(stripBom(await readFile(lockFile(cwd, project), 'utf8')))
    return parsed !== null && typeof parsed === 'object' ? parsed : undefined
  } catch {
    return undefined
  }
}

export async function acquireLock(cwd, project, settings) {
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

export async function touchLock(cwd, project) {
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

export async function releaseLock(cwd, project) {
  const holder = await readLock(cwd, project)
  if (holder !== undefined && holder.pid !== process.pid) return
  try {
    await rm(lockFile(cwd, project), { force: true })
  } catch {
    // nothing to release
  }
}

