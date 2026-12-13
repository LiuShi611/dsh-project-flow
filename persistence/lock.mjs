/**
 * 项目锁：open('wx') 独占建锁 + 实例 token 防同进程重入抢锁。
 */
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { mkdir, rename, rm, open, stat } from 'node:fs/promises'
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
    } else {
      // 建锁竞态防护：另一进程刚 open('wx') 还没 writeFile 完时，文件是 0 字节。
      // 新建不足 5 秒的空/半写锁不能直接当陈旧锁删掉，短暂退避后重试。
      try {
        const info = await stat(file)
        if (Date.now() - info.mtimeMs < 5000) {
          await new Promise(r => setTimeout(r, 50))
          continue
        }
      } catch {
        // 文件已经消失，直接进入下一轮抢锁
        continue
      }
    }
    const stalePath = `${file}.stale-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    try {
      await rename(file, stalePath)
      await rm(stalePath, { force: true }).catch(() => {})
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
