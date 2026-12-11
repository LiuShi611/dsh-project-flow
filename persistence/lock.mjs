/**
 * 项目锁：open('wx') 独占建锁 + 实例 token 防同进程重入抢锁。
 */
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { mkdir, rename, rm, open } from 'node:fs/promises'
import { isAlive, messageOf, nowIso, stateDir, writeFileAtomic } from '../shared/util.mjs'
import { createLogger } from '../shared/logger.mjs'
import { readJsonIfExists } from '../shared/fs.mjs'

const lockLog = createLogger('lock')
const activeTokens = new Set()

export function lockFile(cwd, project) {
  return join(stateDir(cwd, project), 'run.lock')
}

export async function readLock(cwd, project) {
  const parsed = await readJsonIfExists(lockFile(cwd, project), {
    tolerateCorrupt: true,
    tolerateIoError: true,
  })
  return parsed !== null && typeof parsed === 'object' ? parsed : undefined
}

export async function acquireLock(cwd, project, settings) {
  await mkdir(stateDir(cwd, project), { recursive: true })
  const file = lockFile(cwd, project)
  const token = randomUUID()
  const staleMs = Number.isFinite(settings?.staleLockMs) && settings.staleLockMs > 0 ? settings.staleLockMs : 1800000

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const payload = {
      pid: process.pid,
      token,
      project,
      startedAt: nowIso(),
      heartbeatAt: nowIso(),
    }
    try {
      const fh = await open(file, 'wx')
      try {
        await fh.writeFile(`${JSON.stringify(payload, null, 2)}\n`, 'utf8')
      } finally {
        await fh.close()
      }
      activeTokens.add(token)
      return { ok: true, file, token }
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
    }

    const existing = await readLock(cwd, project)
    if (existing !== undefined) {
      const beat = Date.parse(existing.heartbeatAt ?? existing.startedAt ?? '')
      const age = Number.isFinite(beat) ? Date.now() - beat : Number.POSITIVE_INFINITY
      const heldByOtherProcess = existing.pid !== process.pid && isAlive(existing.pid)
      const heldBySameProcess =
        existing.pid === process.pid && (typeof existing.token === 'string' ? activeTokens.has(existing.token) : true)
      if ((heldByOtherProcess || heldBySameProcess) && age < staleMs) {
        return { ok: false, holder: existing }
      }
    }
    try {
      await rename(file, `${file}.stale-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
    } catch {
      await rm(file, { force: true }).catch(() => {})
    }
  }
  return { ok: false, holder: await readLock(cwd, project) }
}

export async function touchLock(cwd, project, token) {
  const holder = await readLock(cwd, project)
  if (holder === undefined || holder.pid !== process.pid) return
  if (token !== undefined && holder.token !== undefined && holder.token !== token) return
  try {
    await writeFileAtomic(
      lockFile(cwd, project),
      `${JSON.stringify(
        {
          ...holder,
          heartbeatAt: nowIso(),
        },
        null,
        2,
      )}\n`,
    )
  } catch (error) {
    lockLog.debug(`更新锁心跳失败（可忽略）：${messageOf(error)}`)
  }
}

export async function releaseLock(cwd, project, token) {
  const holder = await readLock(cwd, project)
  if (holder !== undefined && holder.pid !== process.pid) return
  if (holder !== undefined && token !== undefined && holder.token !== undefined && holder.token !== token) return
  if (typeof token === 'string') activeTokens.delete(token)
  if (typeof holder?.token === 'string') activeTokens.delete(holder.token)
  try {
    await rm(lockFile(cwd, project), { force: true })
  } catch {
    // nothing to release
  }
}
