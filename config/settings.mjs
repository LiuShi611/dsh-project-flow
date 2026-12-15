/**
 * 配置解析：patch 值打底，JSON 覆盖文件压在上面，每次现算，改完下一个阶段就生效。
 */
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'
import { readFileSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { stripBom, writeFileAtomic } from '../shared/util.mjs'
import { DEFAULT_SNAPSHOT_EXCLUDES, FLOAT_SETTINGS, NON_NEGATIVE_FLOAT_SETTINGS } from '../shared/constants.mjs'
import { CONFIG_DEFAULTS } from './defaults.mjs'
import { createLogger } from '../shared/logger.mjs'
import { isMissingError } from '../shared/fs.mjs'
import { normalizeLocale } from '../shared/i18n/index.mjs'

const log = createLogger('config')
const STRICT_TRUE_DEFAULTS = new Set(['allowUnverified'])

/** 枚举类配置项的合法值表。非法值一律安全退回默认值并记告警，不静默透传。 */
export const CONFIG_ENUMS = Object.freeze({
  flowGate: ['off', 'auto', 'strict'],
  intentGate: ['off', 'auto', 'strict'],
  desktopTools: ['auto', 'on', 'off'],
  aesthetic: ['auto', 'on', 'off'],
  aestheticSearch: ['auto', 'always', 'off'],
  reworkPolicy: ['balanced', 'strict'],
})

export function normalizeEnumSetting(key, raw, fallback) {
  const allowed = CONFIG_ENUMS[key]
  if (!Array.isArray(allowed)) return raw
  const text = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (allowed.includes(text)) return text
  if (raw !== undefined && raw !== '') {
    log.warn(`配置项 ${key} 的值「${String(raw)}」不在合法枚举（${allowed.join(' / ')}）内，已退回默认值 ${fallback}`)
  }
  return fallback
}

const pick = (value, fallback) => (value === undefined || value === '' ? fallback : value)

function splitRoute(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '') return { provider: '', model: '' }
  const slash = text.indexOf('/')
  if (slash > 0) {
    return { provider: text.slice(0, slash).trim(), model: text.slice(slash + 1).trim() }
  }
  const space = text.indexOf(' ')
  if (space > 0) {
    return { provider: text.slice(0, space).trim(), model: text.slice(space + 1).trim() }
  }
  return { provider: '', model: text }
}

/** @type {import('../types/domain.d.ts').PluginSettings} */
let base = { ...CONFIG_DEFAULTS }

/**
 * apply 里调一次，把 patch 的值装进来。
 * 之后 settingsOf() 每次现算覆盖文件，所以改配置对下一个阶段立刻生效。
 *
 * @param {Partial<import('../types/domain.d.ts').PluginSettings>} [config]
 */
export function configure(config = {}) {
  const input = config && typeof config === 'object' ? config : {}
  /** @type {import('../types/domain.d.ts').PluginSettings} */
  const next = { ...CONFIG_DEFAULTS }
  for (const key of Object.keys(CONFIG_DEFAULTS)) {
    if (key === 'provider') {
      next.provider = pick(input.provider, CONFIG_DEFAULTS.provider)
    } else if (key === 'deliveryMode') {
      next.deliveryMode = normalizeDeliveryMode(input.deliveryMode ?? CONFIG_DEFAULTS.deliveryMode)
    } else if (key === 'locale') {
      next.locale = normalizeLocale(input.locale ?? CONFIG_DEFAULTS.locale)
    } else if (key === 'snapshotKeep') {
      next.snapshotKeep = Number.isInteger(input.snapshotKeep) ? input.snapshotKeep : CONFIG_DEFAULTS.snapshotKeep
    } else if (key in CONFIG_ENUMS) {
      next[key] = normalizeEnumSetting(key, input[key], CONFIG_DEFAULTS[key])
    } else if (STRICT_TRUE_DEFAULTS.has(key)) {
      next[key] = input[key] === true
    } else if (typeof CONFIG_DEFAULTS[key] === 'boolean') {
      next[key] = typeof input[key] === 'boolean' ? input[key] : CONFIG_DEFAULTS[key]
    } else if (input[key] !== undefined) {
      next[key] = input[key]
    }
  }
  if (
    input.toolStallCapMs === undefined &&
    typeof input.busyCapMs === 'number' &&
    Number.isInteger(input.busyCapMs) &&
    input.busyCapMs >= 0
  ) {
    next.toolStallCapMs = input.busyCapMs
  }
  base = next
}

const overridePaths = () => {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  // A per-profile override next to the profile, plus one shared location.
  const candidates = [join(home, 'project-flow.json')]
  if (process.env.DSH_PROFILE !== undefined) {
    candidates.unshift(join(home, `project-flow.${process.env.DSH_PROFILE}.json`))
  }
  return candidates
}

const readOverride = () => {
  // Every candidate is merged, later files winning: a per-profile file sits
  // first only in write order, so a leftover shared file still contributes the
  // keys the profile file never set instead of being silently ignored.
  const merged = {}
  for (const file of overridePaths().slice().reverse()) {
    try {
      const parsed = JSON.parse(stripBom(readFileSync(file, 'utf8')))
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        Object.assign(merged, parsed)
      }
    } catch (error) {
      if (!isMissingError(error)) {
        log.warn(`读取配置覆盖文件失败，已跳过：${file}（${error?.code ?? error?.message ?? 'unknown'}）`)
      }
    }
  }
  return merged
}

/**
 * 交付模式只认 safe / quick / lite。
 *
 * 写错（'fast'、'quickmode'、拼错一个字母）一律退回 safe。方向不能反：
 * 认不出来就当没配，宁可多跑两次子会话，也不能让人以为在完整跑、
 * 实际上质检被跳过了。
 *
 * 大写和小写、前后空格都吃掉：用户手改配置时写 'Quick' 很常见，
 * 那不该被当成 safe 悄悄降级。
 *
 * 别名只收「轻量」这一个中文写法（`/flow-set 模式 轻量` 是面板和命令行
 * 都会出现的输入）。别的猜测一律不收：`fast`、`light` 这些看着像「更快」
 * 的词退回 safe，宁可多花两次子会话，也不让人误以为自己在跑完整流程。
 */
export function normalizeDeliveryMode(raw) {
  const text = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (text === 'quick') return 'quick'
  if (text === 'lite' || text === '轻量') return 'lite'
  return 'safe'
}

/** @returns {import('../types/domain.d.ts').PluginSettings} */
export const settingsOf = () => {
  const override = readOverride()
  /** @type {import('../types/domain.d.ts').PluginSettings} */
  const merged = { ...base }
  for (const key of Object.keys(base)) {
    const value = override[key]
    if (value === undefined || value === null || value === '') continue
    if (typeof base[key] === 'number') {
      // 毫秒数、次数只收非负整数。cnyRate（正浮点）与 budgetUsd（非负浮点）
      // 支持小数（如 7.2 / 2.5），否则小数预算会被静默丢回默认值 10。
      const accepted = FLOAT_SETTINGS.has(key)
        ? typeof value === 'number' && Number.isFinite(value) && value > 0
        : NON_NEGATIVE_FLOAT_SETTINGS.has(key)
          ? typeof value === 'number' && Number.isFinite(value) && value >= 0
          : typeof value === 'number' && Number.isInteger(value) && value >= 0
      if (accepted) merged[key] = value
      continue
    }
    if (typeof base[key] === 'boolean') {
      if (typeof value === 'boolean') merged[key] = value
      continue
    }
    if (typeof value === 'string') {
      if (key === 'deliveryMode') {
        merged[key] = normalizeDeliveryMode(value)
      } else if (key === 'locale') {
        merged[key] = normalizeLocale(value)
      } else if (key in CONFIG_ENUMS) {
        merged[key] = normalizeEnumSetting(key, value, merged[key])
      } else {
        merged[key] = value
      }
    }
  }
  // 模型字段允许写成 "provider model" 或 "provider/model"：界面的下拉给的就是
  // 这种带前缀的串。直接把它当模型名传给子会话会失败得很难看——
  // pi-ai 会报 "has no configured model \"qwen-token-plan deepseek-v4-pro\""，
  // 整串被当成一个模型 id。这里拆开，provider 归 provider，model 归 model。
  for (const [modelKey, providerKey] of [
    ['planModel', 'planProvider'],
    ['buildModel', 'buildProvider'],
    ['checkModel', 'checkProvider'],
  ]) {
    const split = splitRoute(merged[modelKey])
    if (split.provider === '') continue
    merged[modelKey] = split.model
    if (merged[providerKey] === '') merged[providerKey] = split.provider
  }
  merged.intentModel = splitRoute(merged.intentModel).model
  // 旧的 xxxProvider 里可能写着 spawn —— 那是 subagent 后端名，不是 LLM 路由。
  // 混在一起用会得到 "no subagent provider registered for workbuddy" 这种错。
  // 这里统一：xxxProvider 只表示 LLM provider，后端名一律归空。
  const BACKEND_NAMES = new Set(['spawn', 'fork', 'in-process', 'cli', 'acp'])
  for (const key of ['planProvider', 'buildProvider', 'checkProvider']) {
    if (BACKEND_NAMES.has(merged[key])) merged[key] = ''
  }
  // 老配置里叫 busyCapMs。改名之后如果不认这个名字，用户配置里那一条会被
  // 静默忽略，然后他会发现「我明明调过上限，怎么还是按默认值判」。
  // 别名读：新名字没写、老名字写了，就用老名字的值顶上。
  //
  // 这里以前还多一条 `merged.toolStallCapMs === CONFIG_DEFAULTS.toolStallCapMs`，
  // 意思是「只有当值还是默认的时候才认老键」。那是错的：插件入口
  // （cordis.patch.yml 或 configure()）把值调成非默认之后，用户在本机
  // project-flow.json 里写的旧键就再也读不到了，而且没有任何提示——
  // 他调过的上限静默失效。判断「该不该读老键」只看新键写没写，与当前值
  // 是不是默认值无关。
  if (
    override.toolStallCapMs === undefined &&
    typeof override.busyCapMs === 'number' &&
    Number.isInteger(override.busyCapMs) &&
    override.busyCapMs >= 0
  ) {
    merged.toolStallCapMs = override.busyCapMs
  }
  return merged
}

export const snapshotExcludesOf = settings => {
  const raw = typeof settings.snapshotExcludes === 'string' ? settings.snapshotExcludes : ''
  const extra = raw
    .split(/[\n,]/u)
    .map(line => line.trim())
    .filter(line => line !== '')
  return extra.length === 0 ? DEFAULT_SNAPSHOT_EXCLUDES : [...DEFAULT_SNAPSHOT_EXCLUDES, ...extra]
}

export const writeOverride = async (patch, io) => {
  const target = overridePaths()[0]
  const read = io?.readFile ?? readFile
  await mkdir(dirname(target), { recursive: true })
  let previous = {}
  try {
    previous = JSON.parse(stripBom(await read(target, 'utf8')))
  } catch (error) {
    // 两种「读不到」要分开对待，混在一起就是丢配置。
    //
    //   JSON 坏了（SyntaxError，没有 code）：文件本身已经是坏的，用这一次的
    //   patch 重建，丢掉的是坏数据，没问题。
    //
    //   读不动（EACCES / EPERM / EBUSY，带 code）：里面的配置还在、还是好的，
    //   只是这一刻读不到。此时把 { ...{}, ...patch } 写回去，等于把用户别的
    //   设置整份删掉——而且不留痕迹，下次打开只剩刚写的这一项。宁可这次不写。
    const unreadable = typeof error?.code === 'string' && error.code !== 'ENOENT'
    if (unreadable) {
      throw new Error(`配置文件读不动，拒绝覆盖：${target}（${error.code}）`)
    }
    previous = {}
  }
  if (previous === null || typeof previous !== 'object' || Array.isArray(previous)) previous = {}
  const next = { ...previous, ...patch }
  const text = `${JSON.stringify(next, null, 2)}\n`
  await writeFileAtomic(target, text, io)
  // 写完立刻回读。调用方拿到的是内存里的 next，磁盘上却可能不是它：
  // 原子写的退化路径、磁盘满、编码问题都会让两者分家。与其让下一次
  // settingsOf() 读到半截 JSON 再悄悄退回默认值，不如在这里报出来。
  const bad = new Error(`写后回读校验失败：${target} 的内容不是刚落盘的 JSON`)
  let back
  try {
    back = await read(target, 'utf8')
  } catch {
    throw bad
  }
  let parsed
  try {
    parsed = JSON.parse(stripBom(back))
  } catch {
    throw bad
  }
  if (JSON.stringify(parsed) !== JSON.stringify(next)) throw bad
  return { file: target, value: next }
}

export const overrideFile = () => overridePaths()[0]
