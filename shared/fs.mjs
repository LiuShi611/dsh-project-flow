/**
 * 文件读取辅助：明确区分「文件不存在（ENOENT）」与「权限/占用/JSON 损坏」。
 *
 * 这个文件只负责**读**。写盘、尤其是「不能写半截」的写盘，统一走
 * `shared/util.mjs` 的 `writeFileAtomic`——原子写全仓库只有那一份实现。
 * 别在这里补一个 writeFileAtomic：两份的退避和报错口径一分开，
 * 「证据包会不会写坏」和「state.json 会不会写坏」就成了两条独立演化的路径。
 */
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createLogger } from './logger.mjs'
import { messageOf, stripBom } from './util.mjs'

const fsLog = createLogger('fs')

export function isMissingError(error) {
  return error?.code === 'ENOENT' || error?.code === 'ENOTDIR'
}

export async function readTextIfExists(path) {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if (isMissingError(error)) return undefined
    throw error
  }
}

export function readTextIfExistsSync(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    if (isMissingError(error)) return undefined
    throw error
  }
}

export async function readJsonIfExists(path, options = {}) {
  const { tolerateCorrupt = true, tolerateIoError = false } = options
  let raw
  try {
    raw = await readFile(path, 'utf8')
  } catch (error) {
    if (isMissingError(error)) return undefined
    if (tolerateIoError) {
      fsLog.warn(`读取 JSON 失败，已降级为空：${path}（${error?.code ?? messageOf(error)}）`)
      return undefined
    }
    throw error
  }
  try {
    return JSON.parse(stripBom(raw))
  } catch (error) {
    if (tolerateCorrupt) {
      fsLog.warn(`解析 JSON 损坏，已忽略：${path}（${messageOf(error)}）`)
      return undefined
    }
    throw error
  }
}

export function readJsonIfExistsSync(path, options = {}) {
  const { tolerateCorrupt = true, tolerateIoError = false } = options
  let raw
  try {
    raw = readFileSync(path, 'utf8')
  } catch (error) {
    if (isMissingError(error)) return undefined
    if (tolerateIoError) {
      fsLog.warn(`读取 JSON 失败，已降级为空：${path}（${error?.code ?? messageOf(error)}）`)
      return undefined
    }
    throw error
  }
  try {
    return JSON.parse(stripBom(raw))
  } catch (error) {
    if (tolerateCorrupt) {
      fsLog.warn(`解析 JSON 损坏，已忽略：${path}（${messageOf(error)}）`)
      return undefined
    }
    throw error
  }
}

export async function readJsonStrict(path) {
  return JSON.parse(stripBom(await readFile(path, 'utf8')))
}
