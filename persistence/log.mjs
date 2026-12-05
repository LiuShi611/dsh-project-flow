/**
 * 运行日志与下一步提示。日志自己写失败不能拖垮一次运行。
 */
import { mkdir, readFile, rename, appendFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ARTIFACT, LOG_ROTATE_BYTES } from '../shared/constants.mjs'
import { nowIso, stateDir, writeFileAtomic } from '../shared/util.mjs'

export async function logLine(cwd, project, message) {
  if (typeof project !== 'string' || project === '') return
  try {
    const dir = stateDir(cwd, project)
    await mkdir(dir, { recursive: true })
    const file = join(dir, 'run.log')
    let size = 0
    try {
      size = (await readFile(file, 'utf8')).length
    } catch {
      size = 0
    }
    if (size > LOG_ROTATE_BYTES) {
      try {
        await rename(file, `${file}.1`)
      } catch {
        // rotation is best effort
      }
    }
    const line = `${nowIso()} ${String(message).replace(/\r?\n/gu, ' ')}\n`
    await appendFile(join(dir, 'run.log'), line, 'utf8')
  } catch {
    // logging is diagnostics only
  }
}

export async function writeNextStep(cwd, project, text) {
  try {
    await writeFileAtomic(join(stateDir(cwd, project), ARTIFACT.nextStep), `# 下一步\n\n${text.trim()}\n`)
  } catch {
    // 写不进去只少了份副本，note 里还有
  }
  return text
}

