/**
 * 版式库：让插件越用越有审美。
 *
 * 思路很简单，但差别很大：
 *
 * - 规矩（aesthetic.mjs）压的是下限：不许蓝紫渐变、不许卡片装一切。写完就这些，不会长。
 * - 这个库长的是上限：每次开工前去网上找几个优秀案例，**只抄骨不抄皮**——
 *   网格怎么分、层级怎么压、留白留多少、视觉重心放哪。抄完入库，下次直接能用。
 *
 * 三条硬约束，不然会变成抄作业：
 *
 * 1. **只存结构，不存像素**。库里是「大标题压图 + 右侧三栏数据」这种句子，
 *    不存图片、不存配色、不存文案。抄皮的东西一律不入库。
 * 2. **每次只取几条，而且带随机**。永远取第一名，做十份东西十份一个样——
 *    那是另一种模板味。
 * 3. **要有反馈**。被采用且质检通过的结构加分，被判 FAIL 的减分。分低自然淘汰，
 *    库会自己收敛到「这套活里真的好用的」那几条。
 *
 * 库文件放在 DSH home 下，不放在项目里：审美是跨项目的手艺，
 * 每换一个工作区就归零，等于永远从零开始学。
 */
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { createHash } from 'node:crypto'
import { withSeeds } from './aesthetic-seeds.mjs'

/** 库文件位置。DSH_HOME 优先，跟 profile 走。 */
export function libraryPath(home = process.env.DSH_HOME ?? join(homedir(), '.dsh')) {
  return join(home, 'project-flow', 'aesthetic-library.json')
}

/** 空的库。 */
export function emptyLibrary() {
  return { version: 1, updatedAt: new Date().toISOString(), patterns: [] }
}

/**
 * 读库。
 *
 * 返回的永远是「内置 40 条 + 采集到的」：内置那批随插件发布，是地基。
 * 空库也有 40 条可用，不然第一次做东西就没有任何骨架，等于全靠模型自由发挥。
 *
 * 文件不在、坏了、字段不对，一律当成「只有内置」——不能因为库读不出来就把流水停了。
 */
export async function loadLibrary(path = libraryPath()) {
  let stored = []
  try {
    const text = await readFile(path, 'utf8')
    const data = JSON.parse(text.replace(/^\uFEFF/u, ''))
    stored = Array.isArray(data?.patterns) ? data.patterns.filter(isPattern) : []
  } catch {
    stored = []
  }
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    patterns: withSeeds(stored),
  }
}

/**
 * 写库。
 *
 * 只落两种：采集来的，以及有战绩的内置条目。内置条目没被用过就不必写盘——
 * 文字永远以插件里那份为准，写下来只是白占地方，还会让改了措辞的更新推不下去。
 */
export async function saveLibrary(library, path = libraryPath()) {
  const all = Array.isArray(library?.patterns) ? library.patterns.filter(isPattern) : []
  const patterns = all.filter(pattern => pattern.builtin !== true
    || (pattern.used ?? 0) > 0
    || (pattern.wins ?? 0) > 0
    || (pattern.score ?? 0) !== 0)
  const payload = {
    version: 1,
    updatedAt: new Date().toISOString(),
    patterns,
  }
  await mkdir(dirname(path), { recursive: true })
  const temp = `${path}.tmp`
  await writeFile(temp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  await rename(temp, path)
  return payload
}

/** 一条结构至少要有这些，缺了就是脏数据。 */
function isPattern(item) {
  return item !== null
    && typeof item === 'object'
    && typeof item.id === 'string' && item.id !== ''
    && typeof item.carrier === 'string' && item.carrier !== ''
    && typeof item.name === 'string' && item.name !== ''
    && typeof item.structure === 'string' && item.structure.length >= 8
}

/**
 * 一条结构的指纹。
 *
 * 用载体 + 归一化后的结构描述算，这样同一个骨架从两个网站各搜到一次不会重复入库。
 * 只比结构文本，不比来源——来源不同但骨架一样，那就是同一个骨架。
 */
export function fingerprint(carrier, structure) {
  const normalized = `${carrier}:${structure}`
    .toLowerCase()
    .replace(/[\s，。、；：""''（）()【】\[\]—\-·.]+/gu, '')
  return createHash('sha1').update(normalized).digest('hex').slice(0, 12)
}

/**
 * 把搜到的一批结构并入库。
 *
 * 已有同指纹的：保留原分数，只更新来源和描述（描述可能更准确）。
 * 新指纹：以 0 分入库，等被采用之后靠反馈往上走。
 *
 * @returns {{ library: object, added: number, merged: number }}
 */
export function mergePatterns(library, incoming, now = new Date().toISOString()) {
  const patterns = Array.isArray(library?.patterns) ? [...library.patterns] : []
  const byId = new Map(patterns.map(pattern => [pattern.id, pattern]))
  let added = 0
  let merged = 0

  for (const raw of Array.isArray(incoming) ? incoming : []) {
    if (raw === null || typeof raw !== 'object') continue
    const carrier = typeof raw.carrier === 'string' ? raw.carrier.trim() : ''
    const structure = typeof raw.structure === 'string' ? raw.structure.trim() : ''
    const name = typeof raw.name === 'string' ? raw.name.trim() : ''
    if (carrier === '' || structure.length < 8) continue

    const id = fingerprint(carrier, structure)
    const existing = byId.get(id)
    if (existing !== undefined) {
      existing.structure = structure
      if (name !== '') existing.name = name
      if (typeof raw.why === 'string' && raw.why !== '') existing.why = raw.why
      if (typeof raw.source === 'string' && raw.source !== '') existing.source = raw.source
      existing.updatedAt = now
      merged += 1
      continue
    }

    const pattern = {
      id,
      carrier,
      name: name === '' ? structure.slice(0, 16) : name,
      structure,
      ...(typeof raw.why === 'string' && raw.why !== '' ? { why: raw.why } : {}),
      ...(typeof raw.source === 'string' && raw.source !== '' ? { source: raw.source } : {}),
      tags: Array.isArray(raw.tags) ? raw.tags.filter(tag => typeof tag === 'string').slice(0, 6) : [],
      score: 0,
      used: 0,
      wins: 0,
      createdAt: now,
      updatedAt: now,
    }
    patterns.push(pattern)
    byId.set(id, pattern)
    added += 1
  }

  return { library: { version: 1, updatedAt: now, patterns }, added, merged }
}

/**
 * 挑这次要用的结构。
 *
 * 不按分数硬排第一——那样做十份东西十份一个样，只是换了一种模板味。
 * 做法是：按分数分层，高分的进池子，池子里随机抽；分数相同的时候机会一样。
 *
 * @param carriers 这次命中的载体，只从这些载体里挑
 * @param count 最多给几条
 * @param random 注入随机源，测试用
 */
export function pickPatterns(library, carriers, count = 4, random = Math.random) {
  const wanted = new Set(Array.isArray(carriers) ? carriers : [])
  const pool = (Array.isArray(library?.patterns) ? library.patterns : [])
    .filter(pattern => wanted.has(pattern.carrier))

  if (pool.length === 0) return []

  // 分三层：用过的且赢过的、没用过的、被否过的。前两层优先，第三层兜底。
  const rank = pattern => {
    const wins = typeof pattern.wins === 'number' ? pattern.wins : 0
    const used = typeof pattern.used === 'number' ? pattern.used : 0
    const score = typeof pattern.score === 'number' ? pattern.score : 0
    if (score < 0) return 0
    if (used === 0) return 2
    return wins > 0 ? 3 : 1
  }

  const buckets = new Map()
  for (const pattern of pool) {
    const key = rank(pattern)
    if (!buckets.has(key)) buckets.set(key, [])
    buckets.get(key).push(pattern)
  }

  const picked = []
  for (const key of [3, 2, 1, 0]) {
    const bucket = buckets.get(key)
    if (bucket === undefined || bucket.length === 0) continue
    const shuffled = [...bucket]
    for (let index = shuffled.length - 1; index > 0; index -= 1) {
      const swap = Math.floor(random() * (index + 1))
      const hold = shuffled[index]
      shuffled[index] = shuffled[swap]
      shuffled[swap] = hold
    }
    picked.push(...shuffled)
    if (picked.length >= count) break
  }
  return picked.slice(0, count)
}

/**
 * 反馈：这一轮用到的结构，质检过了加分，没过分减分。
 *
 * `used` 记被用过几次，`wins` 记其中几次过关。分数夹在 -5 到 +10：
 * 加到 10 就不再涨（一条结构不该永远压制别的），减到 -5 后基本不会被选中。
 *
 * @param verdict 'PASS' / 'FAIL'
 */
export function feedbackPatterns(library, ids, verdict, now = new Date().toISOString()) {
  const wanted = new Set(Array.isArray(ids) ? ids : [])
  const good = verdict === 'PASS'
  let touched = 0
  const patterns = (Array.isArray(library?.patterns) ? library.patterns : []).map(pattern => {
    if (!wanted.has(pattern.id)) return pattern
    touched += 1
    const used = (typeof pattern.used === 'number' ? pattern.used : 0) + 1
    const wins = (typeof pattern.wins === 'number' ? pattern.wins : 0) + (good ? 1 : 0)
    const raw = (typeof pattern.score === 'number' ? pattern.score : 0) + (good ? 1 : -1)
    return {
      ...pattern,
      used,
      wins,
      score: Math.max(-5, Math.min(10, raw)),
      lastVerdict: good ? 'PASS' : 'FAIL',
      lastUsedAt: now,
    }
  })
  return { library: { ...library, patterns, updatedAt: now }, touched }
}

/** 库的现状，给命令和状态看。 */
export function librarySummary(library) {
  const patterns = Array.isArray(library?.patterns) ? library.patterns : []
  const byCarrier = new Map()
  for (const pattern of patterns) {
    byCarrier.set(pattern.carrier, (byCarrier.get(pattern.carrier) ?? 0) + 1)
  }
  return {
    total: patterns.length,
    byCarrier: Object.fromEntries(byCarrier),
    builtin: patterns.filter(pattern => pattern.builtin === true).length,
    learned: patterns.filter(pattern => pattern.builtin !== true).length,
    tried: patterns.filter(pattern => (pattern.used ?? 0) > 0).length,
    proven: patterns.filter(pattern => (pattern.wins ?? 0) > 0).length,
  }
}

/**
 * 把挑出来的结构写成能给模型看的一段话。
 *
 * 只说骨架。不说「配色参考这张图」——那是抄皮，抄完四不像，还会撞车。
 */
export function describePatterns(patterns) {
  const list = Array.isArray(patterns) ? patterns : []
  if (list.length === 0) return ''
  const lines = [
    '',
    '## 从网上案例里提炼的版式骨架（只借结构，不借皮）',
    '',
    '这些是从真实优秀案例里抽出来的骨架。**只照结构做，不要照搬配色、文案、图片。**',
    '抄皮会撞车，抄骨才长本事。',
    '',
  ]
  for (const pattern of list) {
    const marks = []
    if ((pattern.wins ?? 0) > 0) marks.push(`用过 ${pattern.used ?? 0} 次，过关 ${pattern.wins ?? 0} 次`)
    else if ((pattern.used ?? 0) > 0) marks.push(`用过 ${pattern.used ?? 0} 次`)
    lines.push(`- **${pattern.name}**：${pattern.structure}`)
    if (typeof pattern.why === 'string' && pattern.why !== '') lines.push(`  - 适合：${pattern.why}`)
    if (marks.length > 0) lines.push(`  - 战绩：${marks.join('，')}`)
  }
  lines.push('', '选一到两条作为这次的主骨架。骨架定了再谈细节，别一开始就抠颜色。')
  return lines.join('\n')
}