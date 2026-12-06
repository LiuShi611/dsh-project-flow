/**
 * 配置解析：patch 值打底，JSON 覆盖文件压在上面，每次现算，改完下一个阶段就生效。
 */
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'
import { readFileSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { stripBom, writeFileAtomic } from '../shared/util.mjs'
import { DEFAULT_SNAPSHOT_EXCLUDES, FLOAT_SETTINGS } from '../shared/constants.mjs'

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

/** 当前生效的配置。apply 拿到 config 后由 configure() 填一次。 */
let base = {}

/**
 * apply 里调一次，把 patch 的值装进来。
 * 之后 settingsOf() 每次现算覆盖文件，所以改配置对下一个阶段立刻生效。
 */
export function configure(config) {
base = {
provider: pick(config.provider, 'spawn'),
intentModel: config.intentModel ?? '',
planModel: config.planModel ?? '',
buildModel: config.buildModel ?? '',
checkModel: config.checkModel ?? '',
planProvider: config.planProvider ?? '',
buildProvider: config.buildProvider ?? '',
checkProvider: config.checkProvider ?? '',
maxRework: config.maxRework ?? 2,
maxConcurrentProjects: config.maxConcurrentProjects ?? 2,
maxStageRetries: config.maxStageRetries ?? 2,
stageRetryDelayMs: config.stageRetryDelayMs ?? 3000,
stageTimeoutMs: config.stageTimeoutMs ?? 900000,
staleLockMs: config.staleLockMs ?? 1800000,
snapshotEnabled: config.snapshotEnabled === undefined ? true : config.snapshotEnabled,
snapshotExcludes: config.snapshotExcludes ?? '',
snapshotKeep: Number.isInteger(config.snapshotKeep) ? config.snapshotKeep : 40,
flowRoot: config.flowRoot ?? '',
flowGate: config.flowGate ?? 'off',
// 交付模式：safe 走完整四阶，quick 跳过规划和质检两次子会话。
// 注意默认值必须和 Config 里的一致，否则 settingsOf() 会把它读成 undefined。
deliveryMode: normalizeDeliveryMode(config.deliveryMode),
autoCreateFlowDir: config.autoCreateFlowDir === undefined ? true : config.autoCreateFlowDir,
// 意图门控强度：off（默认，只由 project_run 自查）/ enforce（注册前置拦截）。
// 少这一行的时候配置里写什么都没用——settingsOf() 会读成 undefined。
intentGate: config.intentGate ?? 'off',
desktopTools: config.desktopTools ?? 'auto',
aesthetic: config.aesthetic ?? 'auto',
aestheticImages: config.aestheticImages === undefined ? true : config.aestheticImages,
aestheticSearch: config.aestheticSearch ?? 'auto',
aestheticPatterns: config.aestheticPatterns ?? 3,
aestheticLibrary: config.aestheticLibrary ?? '',
domain: config.domain ?? 'auto',
domainsDir: config.domainsDir ?? '',
// 执行守护器和完成证据包的配置。这几个键少一个，settingsOf() 就会把它读成
// undefined，配置文件里写什么都不生效——默认值必须和 Config 里的一一对齐。
watchdogEnabled: config.watchdogEnabled === undefined ? true : config.watchdogEnabled,
maxRepeatErrors: config.maxRepeatErrors ?? 3,
silentMsPlan: config.silentMsPlan ?? 1800000,
silentMsBuild: config.silentMsBuild ?? 3600000,
silentMsCheck: config.silentMsCheck ?? 3600000,
// 单个工具（命令）最多跑多久。静默窗口量不到长命令，靠这个单独管。
busyCapMs: config.busyCapMs ?? 1800000,
budgetUsd: config.budgetUsd ?? 10,
priceTable: config.priceTable ?? '',
testCommand: config.testCommand ?? 'auto',
testTimeoutMs: config.testTimeoutMs ?? 600000,
cnyRate: config.cnyRate ?? 7,
// 断言执行器：白名单、单条超时、输出留尾的长度。
checkAllowedCommands: config.checkAllowedCommands ?? '',
checkStrictEval: config.checkStrictEval === true,
checkTimeoutMs: config.checkTimeoutMs ?? 120000,
checkStdoutTailChars: config.checkStdoutTailChars ?? 8000,
// 一条 check 都没有时，允不允许按模型的判断算 PASS。默认 false —— 不许。
// 默认值必须和 schema 里的一致，否则 settingsOf() 把这键读成 undefined，
// pipeline 里的 `=== true` 判断就永远落到「不许」，配置文件写什么都无效。
allowUnverified: config.allowUnverified === true,
// 严格验收：只认「外部测试真跑过且过」。默认 false，跟 schema 对齐。
strictVerification: config.strictVerification === true,
}
}

const overridePaths = () => {
  const home = process.env.DSH_HOME
    ?? join(homedir(), '.dsh')
  // A per-profile override next to the profile, plus one shared location.
  const candidates = [
    join(home, 'project-flow.json'),
  ]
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
    } catch {
      // A missing or malformed override simply yields no changes.
    }
  }
  return merged
}

/**
 * 交付模式只认 safe 和 quick 两个值。
 *
 * 写错（'fast'、'quickmode'、拼错一个字母）一律退回 safe。方向不能反：
 * 认不出来就当没配，宁可多跑两次子会话，也不能让人以为在完整跑、
 * 实际上质检被跳过了。
 *
 * 大写和小写、前后空格都吃掉：用户手改配置时写 'Quick' 很常见，
 * 那不该被当成 safe 悄悄降级。
 */
export function normalizeDeliveryMode(raw) {
  const text = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  return text === 'quick' ? 'quick' : 'safe'
}

export const settingsOf = () => {
  const override = readOverride()
  const merged = { ...base }
  for (const key of Object.keys(base)) {
    const value = override[key]
    if (value === undefined || value === null || value === '') continue
    if (typeof base[key] === 'number') {
      // 毫秒数、次数、美元预算只收非负整数。汇率是例外：7.2 / 0.85 这种
      // 小数要能进来，否则只能用整数汇率，折算出来的钱永远是错的。
      const accepted = FLOAT_SETTINGS.has(key)
        ? typeof value === 'number' && Number.isFinite(value) && value > 0
        : typeof value === 'number' && Number.isInteger(value) && value >= 0
      if (accepted) merged[key] = value
      continue
    }
    if (typeof base[key] === 'boolean') {
      if (typeof value === 'boolean') merged[key] = value
      continue
    }
    if (typeof value === 'string') merged[key] = value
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
  return merged
}

export const snapshotExcludesOf = settings => {
  const raw = typeof settings.snapshotExcludes === 'string' ? settings.snapshotExcludes : ''
  const extra = raw.split(/[\n,]/u).map(line => line.trim()).filter(line => line !== '')
  return extra.length === 0 ? DEFAULT_SNAPSHOT_EXCLUDES : [...DEFAULT_SNAPSHOT_EXCLUDES, ...extra]
}

export const writeOverride = async (patch, io) => {
  const target = overridePaths()[0]
  const read = io?.readFile ?? readFile
  await mkdir(dirname(target), { recursive: true })
  let previous = {}
  try {
    previous = JSON.parse(await read(target, 'utf8'))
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
    parsed = JSON.parse(back)
  } catch {
    throw bad
  }
  if (JSON.stringify(parsed) !== JSON.stringify(next)) throw bad
  return { file: target, value: next }
}

export const overrideFile = () => overridePaths()[0]

