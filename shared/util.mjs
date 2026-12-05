/**
 * 小工具：时间、原子写、错误取信、YAML 标量、段落切片。没有业务含义。
 */
import { writeFile, rename, rm, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { DEFAULT_CHECK_TAIL_CHARS } from './constants.mjs'

export function nowIso() {
  return new Date().toISOString()
}

/**
 * 原子写：先写 tmp 再 rename。
 *
 * rename 在 Windows 上会因为目标被别的句柄占着而失败，这时退回到直接覆盖：
 * 覆盖成功就是成功了，不再把原来的 rename 错误抛出去——文件已经是新内容，
 * 却告诉调用方「没写成」，上层只会白重试一遍，重试时还可能读到半截状态。
 * 只有覆盖也失败，才抛覆盖那个错误。
 *
 * io 只给测试注入用；生产调用不传。
 */
export async function writeFileAtomic(path, text, io = {}) {
  const write = io.writeFile ?? writeFile
  const move = io.rename ?? rename
  const remove = io.rm ?? rm
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`
  await write(tmp, text, 'utf8')
  try {
    await move(tmp, path)
    return
  } catch {
    try {
      await write(path, text, 'utf8')
    } catch (writeError) {
      await remove(tmp, { force: true }).catch(() => {})
      throw writeError
    }
    await remove(tmp, { force: true }).catch(() => {})
  }
}

export function messageOf(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new Error('aborted'))
      return
    }
    const finish = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const onAbort = () => {
      finish()
      reject(new Error('aborted'))
    }
    const timer = setTimeout(() => {
      finish()
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export function isAlive(pid) {
  if (typeof pid !== 'number' || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

export function textOf(output) {
  if (!Array.isArray(output)) return ''
  return output
    .filter(block => block !== null && typeof block === 'object' && block.type === 'text')
    .map(block => block.text)
    .join('\n')
    .trim()
}

export function parseJsonBlock(text, marker) {
  const fence = /```json\s*([\s\S]*?)```/gi
  const blocks = []
  let match
  while ((match = fence.exec(text)) !== null) blocks.push(match[1].trim())

  const parse = raw => {
    if (raw === '') return undefined
    try {
      return JSON.parse(raw)
    } catch {
      const start = raw.indexOf('{')
      const end = raw.lastIndexOf('}')
      if (start === -1 || end === -1 || end <= start) return undefined
      try {
        return JSON.parse(raw.slice(start, end + 1))
      } catch {
        return undefined
      }
    }
  }

  if (blocks.length > 0) {
    if (marker !== undefined) {
      for (let index = blocks.length - 1; index >= 0; index -= 1) {
        const parsed = parse(blocks[index])
        if (parsed !== null && typeof parsed === 'object' && marker in parsed) return parsed
      }
    }
    for (let index = blocks.length - 1; index >= 0; index -= 1) {
      const parsed = parse(blocks[index])
      if (parsed !== undefined) return parsed
    }
  }
  return parse((blocks.at(-1) ?? text).trim())
}

export const filled = value => typeof value === 'string' && value.trim() !== ''

/**
 * 去掉 UTF-8 BOM。
 *
 * Windows 上这东西到处都是：记事本另存、某些 PowerShell 写法、从别的机器拷过来
 * 的文件，开头都可能带一个 0xFEFF。而 `JSON.parse` 见到它直接抛，报的是
 * 「Unexpected token」，从错误信息里根本看不出是 BOM 惹的。
 *
 * `state.json` 尤其容易中招——它不是插件自己写的，用户编辑过、脚本生成过、
 * 老版本留下过，都可能带。以前 `splitFrontMatter` 里单独处理过一次（Markdown
 * 那条路），JSON 这条路没管：于是带 BOM 的 state.json 读出来是 undefined，
 * 面板上那个项目直接消失，一声不响。
 */
export function stripBom(text) {
  return typeof text === 'string' && text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text
}

export function splitFrontMatter(text) {
  if (typeof text !== 'string') return { front: '', body: '' }
  const trimmed = stripBom(text)
  if (!trimmed.startsWith('---')) return { front: '', body: trimmed }
  const firstBreak = trimmed.indexOf('\n')
  if (firstBreak === -1) return { front: '', body: trimmed }
  const end = trimmed.indexOf('\n---', firstBreak)
  if (end === -1) return { front: '', body: trimmed }
  return {
    front: trimmed.slice(firstBreak + 1, end),
    body: trimmed.slice(end + 4).replace(/^\n+/u, ''),
  }
}

export function unquoteScalar(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    try {
      return String(JSON.parse(text))
    } catch {
      return text.slice(1, -1)
    }
  }
  if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) return text.slice(1, -1)
  return text
}

export function quoteScalar(value) {
  const text = typeof value === 'string' ? value : String(value ?? '')
  return text === '' ? "''" : JSON.stringify(text)
}

export function extractSection(text, heading, prefix = false) {
  if (typeof text !== 'string' || text === '') return ''
  const index = text.indexOf(heading)
  if (index === -1) return ''
  if (prefix) return text.slice(0, index).trim()
  return text.slice(index + heading.length).trim()
}

export function withoutHeading(text) {
  if (typeof text !== 'string') return ''
  const match = /^#\s[^\n]*\n+/u.exec(text)
  return (match === null ? text : text.slice(match[0].length)).trim()
}

export function tailOf(text, limit) {
  const value = typeof text === 'string' ? text : ''
  const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : DEFAULT_CHECK_TAIL_CHARS
  return value.length <= max ? value : value.slice(value.length - max)
}

export function normalizePaths(raw) {
  if (!Array.isArray(raw)) return []
  return raw
    .map(item => (typeof item === 'string' ? item.trim() : ''))
    .map(item => item.replace(/^\.\//u, '').replace(/\\/gu, '/'))
    .filter(item => item !== '' && !item.startsWith('/') && !/^[a-zA-Z]:/u.test(item) && !item.includes('..'))
}

export function normalizeIssueText(value) {
  return String(value ?? '').replace(/\s+/gu, ' ').trim()
}

export function stateDir(cwd, project) {
  return join(cwd, '.project-flow', project)
}

export async function fileSha256(path) {
  try {
    const data = await readFile(path)
    return createHash('sha256').update(data).digest('hex')
  } catch {
    return null
  }
}

export function fileSha256Sync(path) {
  try {
    const data = readFileSync(path)
    return createHash('sha256').update(data).digest('hex')
  } catch {
    return null
  }
}

export async function dirExists(path) {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

export const PKG_VERSION = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
    return typeof pkg.version === 'string' ? pkg.version : ''
  } catch {
    return ''
  }
})()

