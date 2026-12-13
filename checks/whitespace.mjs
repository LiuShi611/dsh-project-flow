/**
 * 零依赖 PNG 空间留白分析器。
 *
 * 截图能看出「空不空」，但说不清空在哪、空了多少——模型给的永远是「版面偏空」
 * 这种没法执行的形容词。而最常见的毛病是**头重脚轻**：内容全堆在上半张，
 * 底部一大片死白，缩略图上看像被裁断了。这个模块自己解 PNG，把留白变成数字：
 * 整体占比、上/中/下三段、左/中/右三栏、内容包围盒距四边各多少像素。
 *
 * 为什么自己解而不是装 sharp / pngjs：「零运行时依赖」是这个包用测试盯着的一条
 * （`tests/pack-types.test.mjs` 里 `dependencies` 必须为空）。PNG 解码本身不复杂：
 * zlib 解压 + 五种逐行反滤波 + 颜色类型转换，全是 Node 内置能力。
 *
 * 判定分档（不是所有偏离都算事故）：
 *   - 拥挤（整体留白 < 25%）与空洞（> 78%）是「报」，写进质检上下文让人判。
 *   - 头重脚轻（底部 35% 空置 > 92% 且上半部空置 < 35%）是硬 FAIL，给精确数字。
 *   - 背景不是纯色（主色占比 < 25%）时只出数字不判档——渐变背景会把留白率算低，
 *     照判就是误杀。
 */
import { readdir, readFile, stat } from 'node:fs/promises'
import { extname, join, relative, resolve } from 'node:path'
import { inflateSync } from 'node:zlib'

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }
const MAX_BYTES = 16 * 1024 * 1024
const MAX_PIXELS = 12_000_000
const SAMPLE_BUDGET = 120_000
const SKIP_DIRS = new Set(['node_modules', '.git', '.project-flow', 'dist', 'build', 'coverage'])

/** 判定档位。改这些数字等于改判定口径，测试里逐条对着它断言。 */
export const WHITESPACE_LIMITS = {
  crowdedBelow: 0.25,
  hollowAbove: 0.78,
  bottomBandStart: 0.65,
  bottomVoidAbove: 0.92,
  topHalfBusyBelow: 0.35,
  safeMarginRatio: 0.04,
  edgeInkAbove: 0.02,
  // 「这张图有没有一块清楚的底」。判据是**边界圈里主色的占比**：
  // 一页的底就是贴着画布边的那圈颜色，它在那一圈里得占过半，才算「有底」。
  //
  // 不用「整图主色占比」当门槛：真挤满的时候底色天然被内容压得很低，
  // 用整图占比卡会把最该报拥挤的那张排除掉（实测过：留白 7.8% 被判「不判」）。
  // 也不用「颜色种类数」：真实截图里抗锯齿会造出几百到几千种颜色，
  // 纯白 PPT 页面也能数出 300 种，按种类卡等于把所有真实产出都排除。
  flatEdgeShare: 0.5,
  tolerance: 18,
}

const SEVERITY = { CROWDED: 'P1', HOLLOW: 'P2', BOTTOM_VOID: 'P1', EDGE_INTRUSION: 'P2' }

/** PNG 的 Paeth 预测器。 */
function paeth(a, b, c) {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  if (pb <= pc) return b
  return c
}

/** 逐行反滤波。filter 0–4 是 PNG 规范里的五种预测，没有第六种。 */
function unfilter(raw, width, height, bpp) {
  const stride = width * bpp
  const out = Buffer.alloc(stride * height)
  let pos = 0
  for (let y = 0; y < height; y += 1) {
    const filter = raw[pos]
    pos += 1
    const line = raw.subarray(pos, pos + stride)
    pos += stride
    const base = y * stride
    const prevBase = base - stride
    for (let x = 0; x < stride; x += 1) {
      const a = x >= bpp ? out[base + x - bpp] : 0
      const b = y === 0 ? 0 : out[prevBase + x]
      const c = y === 0 || x < bpp ? 0 : out[prevBase + x - bpp]
      let v = line[x]
      if (filter === 1) v += a
      else if (filter === 2) v += b
      else if (filter === 3) v += (a + b) >> 1
      else if (filter === 4) v += paeth(a, b, c)
      out[base + x] = v & 0xff
    }
  }
  return out
}

/**
 * 解码一张 PNG 成 RGBA 像素。
 *
 * 支持 8/16 位、颜色类型 0/2/3/4/6、非隔行（截图工具导出的都是非隔行）。
 * 隔行与 1/2/4 位返回 `{ ok: false, reason }`，调用方跳过这张而不是猜。
 *
 * @param {Buffer | Uint8Array} buffer
 * @returns {{ ok: true, width: number, height: number, rgba: Uint8Array } | { ok: false, reason: string }}
 */
export function decodePng(buffer) {
  if (!(buffer instanceof Uint8Array)) {
    return { ok: false, reason: '输入不是字节流' }
  }
  const bytes = Buffer.from(buffer)
  if (bytes.length < 8 || bytes.subarray(0, 8).compare(PNG_SIGNATURE) !== 0) {
    return { ok: false, reason: '签名不对，不是 PNG' }
  }
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  let interlace = 0
  let palette = null
  const idat = []
  let offset = 8
  while (offset + 8 <= bytes.length) {
    const length = bytes.readUInt32BE(offset)
    const type = bytes.subarray(offset + 4, offset + 8).toString('latin1')
    const body = bytes.subarray(offset + 8, offset + 8 + length)
    if (body.length < length) return { ok: false, reason: `${type} 块长度越界` }
    if (type === 'IHDR') {
      width = body.readUInt32BE(0)
      height = body.readUInt32BE(4)
      bitDepth = body[8]
      colorType = body[9]
      interlace = body[12]
    } else if (type === 'PLTE') {
      palette = body
    } else if (type === 'IDAT') {
      idat.push(body)
    } else if (type === 'IEND') {
      break
    }
    offset += 12 + length
  }
  const channels = CHANNELS[colorType]
  if (channels === undefined) return { ok: false, reason: `不支持的颜色类型 ${colorType}` }
  if (interlace !== 0) return { ok: false, reason: '隔行（Adam7）PNG 不支持' }
  if (bitDepth !== 8 && bitDepth !== 16) return { ok: false, reason: `不支持的位深 ${bitDepth}` }
  if (colorType === 3 && (bitDepth !== 8 || palette === null)) {
    return { ok: false, reason: '调色板 PNG 需要 8 位且有 PLTE' }
  }
  if (width <= 0 || height <= 0) return { ok: false, reason: '宽高为 0' }
  if (width * height > MAX_PIXELS) {
    return { ok: false, reason: `${width}×${height} 像素太多，跳过以免吃内存` }
  }
  if (idat.length === 0) return { ok: false, reason: '没有 IDAT 数据' }
  const sampleBytes = bitDepth / 8
  const bpp = channels * sampleBytes
  const stride = width * bpp
  let raw
  try {
    raw = inflateSync(Buffer.concat(idat))
  } catch (error) {
    return { ok: false, reason: `zlib 解压失败：${error.message}` }
  }
  if (raw.length < (stride + 1) * height) {
    return { ok: false, reason: `解压后像素数据不足（${raw.length} < ${(stride + 1) * height}）` }
  }
  const planes = unfilter(raw, width, height, bpp)
  const rgba = new Uint8Array(width * height * 4)
  const total = width * height
  for (let i = 0; i < total; i += 1) {
    const p = i * bpp
    const o = i * 4
    if (colorType === 0) {
      const g = planes[p]
      rgba[o] = g
      rgba[o + 1] = g
      rgba[o + 2] = g
      rgba[o + 3] = 255
    } else if (colorType === 2) {
      rgba[o] = planes[p]
      rgba[o + 1] = planes[p + sampleBytes]
      rgba[o + 2] = planes[p + 2 * sampleBytes]
      rgba[o + 3] = 255
    } else if (colorType === 3) {
      const idx = planes[p] * 3
      rgba[o] = palette[idx]
      rgba[o + 1] = palette[idx + 1]
      rgba[o + 2] = palette[idx + 2]
      rgba[o + 3] = 255
    } else if (colorType === 4) {
      const g = planes[p]
      rgba[o] = g
      rgba[o + 1] = g
      rgba[o + 2] = g
      rgba[o + 3] = planes[p + sampleBytes]
    } else {
      rgba[o] = planes[p]
      rgba[o + 1] = planes[p + sampleBytes]
      rgba[o + 2] = planes[p + 2 * sampleBytes]
      rgba[o + 3] = planes[p + 3 * sampleBytes]
    }
  }
  return { ok: true, width, height, rgba }
}

/** 十六进制颜色。 */
export function toHex(r, g, b) {
  const part = n => n.toString(16).padStart(2, '0').toUpperCase()
  return `#${part(r)}${part(g)}${part(b)}`
}

/**
 * 采样统计一区域的配色分布。
 *
 * 颜色先量化（每通道右移 3 位，压到 32 级）再计数。不量化的话根本数不出底色：
 * 真实截图里文字和图形都有抗锯齿，纯白页面上「精确 (255,255,255)」的像素可能
 * 只占六成，其余散成几千种灰阶——按精确值统计，底色的占比永远接近 0，
 * 每个页面都会被判成「没有清楚的底」。量化之后同一个色族归进一桶，
 * 占比才是「这块颜色占了多大面积」。
 *
 * @param {Uint8Array} rgba
 * @param {number} width
 * @param {number} height
 * @param {(x: number, y: number, offset: number) => boolean} accept 只统计返回 true 的像素
 */
function colorCounts(rgba, width, height, accept) {
  const total = width * height
  const step = Math.max(1, Math.floor(Math.sqrt(total / SAMPLE_BUDGET)))
  const counts = new Map()
  for (let y = 0; y < height; y += step) {
    for (let x = 0; x < width; x += step) {
      const o = (y * width + x) * 4
      if (rgba[o + 3] < 16) continue
      if (!accept(x, y, o)) continue
      const r = rgba[o] >> 3
      const g = rgba[o + 1] >> 3
      const b = rgba[o + 2] >> 3
      const key = `${r},${g},${b}`
      const slot = counts.get(key)
      if (slot === undefined) counts.set(key, { count: 1, sample: [rgba[o], rgba[o + 1], rgba[o + 2]] })
      else slot.count += 1
    }
  }
  return counts
}

/** 众数。返回桶的键、样本色（未量化，报告里要能直接对上设计稿）与计数。 */
function modeOf(counts) {
  let bestKey = ''
  let bestSlot
  let bestCount = 0
  for (const [key, slot] of counts) {
    if (slot.count > bestCount) {
      bestKey = key
      bestSlot = slot
      bestCount = slot.count
    }
  }
  return { key: bestKey, slot: bestSlot, count: bestCount }
}

/**
 * 找背景色。
 *
 * 不看整张图的众数，看**画布最外一圈**的众数：一页的「底」是贴着边界的那块颜色，
 * 不是面积最大的那块。整图众数在密集版面上会翻车——内容色块比底色大时，
 * 它会被当成背景，于是「留白 92%」这种反话就出来了（实测过：白底 + 满版深色
 * 内容，整图众数是深色，报「空洞」）。
 *
 * 边界圈只有对外层一圈，版面中央的大色块动不了它，正好是「底色」的定义。
 */
function backgroundOf(rgba, width, height) {
  const pad = Math.max(1, Math.round(Math.min(width, height) * 0.02))
  const ring = colorCounts(rgba, width, height, (x, y) => x < pad || x >= width - pad || y < pad || y >= height - pad)
  const all = colorCounts(rgba, width, height, () => true)
  const picked = ring.size > 0 ? modeOf(ring) : modeOf(all)
  if (picked.slot === undefined) return { color: [255, 255, 255], share: 1, edgeShare: 1, distinct: 0 }
  // 占比与颜色种类按整张图算：报告里说的是「这块颜色占了画面多少」，
  // 不是「边界圈里它占多少」。
  let sampled = 0
  for (const slot of all.values()) sampled += slot.count
  const whole = all.get(picked.key)?.count ?? 0
  // edgeShare 另算：判「有没有底」看的是边界圈，不是整张图。
  let ringSampled = 0
  for (const slot of ring.values()) ringSampled += slot.count
  const edgeShare = ringSampled === 0 ? 0 : picked.count / ringSampled
  return {
    color: picked.slot.sample,
    share: sampled === 0 ? 0 : whole / sampled,
    edgeShare,
    distinct: all.size,
  }
}

/** 像素是不是「空」——透明，或与背景色足够接近。 */
function isEmptyPixel(rgba, offset, bg, tolerance) {
  if (rgba[offset + 3] < 16) return true
  return (
    Math.abs(rgba[offset] - bg[0]) <= tolerance &&
    Math.abs(rgba[offset + 1] - bg[1]) <= tolerance &&
    Math.abs(rgba[offset + 2] - bg[2]) <= tolerance
  )
}

/**
 * 分析一张解码后的图。
 *
 * @param {{ width: number, height: number, rgba: Uint8Array }} image
 * @param {{ tolerance?: number, strict?: boolean }} [options]
 */
export function analyzeWhitespace(image, options = {}) {
  const { width, height, rgba } = image
  const tolerance = Number.isFinite(options.tolerance) ? options.tolerance : WHITESPACE_LIMITS.tolerance
  const { color: bg, share: backgroundShare, edgeShare, distinct } = backgroundOf(rgba, width, height)
  // 底色算不算清楚：看边界圈里主色有没有占过半。
  const flat = edgeShare >= WHITESPACE_LIMITS.flatEdgeShare

  const bands = [0, 0, 0]
  const bandTotal = [0, 0, 0]
  const columns = [0, 0, 0]
  const columnTotal = [0, 0, 0]
  const grid = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ]
  const gridTotal = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ]
  let empty = 0
  let topEmpty = 0
  let topTotal = 0
  let bottomEmpty = 0
  let bottomTotal = 0
  let x0 = width
  let y0 = height
  let x1 = -1
  let y1 = -1
  const bandEdges = [height * 0.35, height * 0.65]
  const colEdges = [width / 3, (width * 2) / 3]
  const bottomStart = Math.floor(height * WHITESPACE_LIMITS.bottomBandStart)
  const half = Math.floor(height / 2)
  // 四象限：规划阶段要求任务书写清「留白聚在哪个象限」，质检就得能查这一句。
  const quadrants = [0, 0, 0, 0]
  const quadrantTotal = [0, 0, 0, 0]
  // 安全边距带：只看这圈里有没有非背景内容压着。按包围盒判会把满幅出血的
  // 正常版式全报成贴边，那是误杀。
  const pad = Math.round(Math.min(width, height) * WHITESPACE_LIMITS.safeMarginRatio)
  let edgeInk = 0
  let edgeTotal = 0
  // 四条边各自记一份：报告要能说清是哪一边贴了，不然「有内容压边」照样没法修。
  const edgeSides = { left: 0, top: 0, right: 0, bottom: 0 }
  const edgeSideTotal = { left: 0, top: 0, right: 0, bottom: 0 }

  for (let y = 0; y < height; y += 1) {
    const band = y < bandEdges[0] ? 0 : y < bandEdges[1] ? 1 : 2
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4
      const blank = isEmptyPixel(rgba, offset, bg, tolerance)
      const col = x < colEdges[0] ? 0 : x < colEdges[1] ? 1 : 2
      const quadrant = (y < half ? 0 : 2) + (x < width / 2 ? 0 : 1)
      bandTotal[band] += 1
      columnTotal[col] += 1
      gridTotal[band][col] += 1
      quadrantTotal[quadrant] += 1
      if (x < pad || y < pad || x >= width - pad || y >= height - pad) {
        edgeTotal += 1
        const sides = []
        if (x < pad) sides.push('left')
        if (x >= width - pad) sides.push('right')
        if (y < pad) sides.push('top')
        if (y >= height - pad) sides.push('bottom')
        for (const side of sides) {
          edgeSideTotal[side] += 1
          if (!blank) edgeSides[side] += 1
        }
        if (!blank) edgeInk += 1
      }
      if (blank) {
        empty += 1
        bands[band] += 1
        columns[col] += 1
        grid[band][col] += 1
        quadrants[quadrant] += 1
        if (y < half) topEmpty += 1
        if (y >= bottomStart) bottomEmpty += 1
      }

      if (!blank) {
        if (x < x0) x0 = x
        if (x > x1) x1 = x
        if (y < y0) y0 = y
        if (y > y1) y1 = y
      }
      if (y < half) topTotal += 1
      if (y >= bottomStart) bottomTotal += 1
    }
  }

  const ratio = (hit, total) => (total === 0 ? 0 : Math.round((hit / total) * 1000) / 1000)
  const contentBox =
    x1 < 0
      ? { x0: 0, y0: 0, x1: 0, y1: 0, width: 0, height: 0 }
      : { x0, y0, x1, y1, width: x1 - x0 + 1, height: y1 - y0 + 1 }
  const margins =
    x1 < 0
      ? { left: width, top: height, right: width, bottom: height }
      : { left: x0, top: y0, right: width - 1 - x1, bottom: height - 1 - y1 }
  const shortSide = Math.min(width, height)
  const safeMarginRatio = Math.round((Math.min(...Object.values(margins)) / shortSide) * 1000) / 1000
  const edgeInkRatio = ratio(edgeInk, edgeTotal)
  const whitespace = ratio(empty, width * height)
  const bandRatios = bands.map((hit, index) => ratio(hit, bandTotal[index]))
  const columnRatios = columns.map((hit, index) => ratio(hit, columnTotal[index]))
  const quadrantRatios = quadrants.map((hit, index) => ratio(hit, quadrantTotal[index]))
  const topHalf = ratio(topEmpty, topTotal)
  const bottomBand = ratio(bottomEmpty, bottomTotal)

  const issues = []
  // 三条判定都要 flat 保护：留白率本身是从「背景主色占多少」推出来的，
  // 底色本身不成立（照片、渐变、满屏小色块）时这个数没有意义，
  // 拿它说「挤满」或「空洞」都是误杀。
  if (flat && whitespace < WHITESPACE_LIMITS.crowdedBelow) {
    issues.push({
      code: 'CROWDED',
      severity: SEVERITY.CROWDED,
      message: `整体留白 ${(whitespace * 100).toFixed(1)}%，低于下限 ${WHITESPACE_LIMITS.crowdedBelow * 100}%——版面挤满，先删内容再缩字号`,
    })
  }
  if (flat && whitespace > WHITESPACE_LIMITS.hollowAbove) {
    issues.push({
      code: 'HOLLOW',
      severity: SEVERITY.HOLLOW,
      message: `整体留白 ${(whitespace * 100).toFixed(1)}%，高于上限 ${WHITESPACE_LIMITS.hollowAbove * 100}%——版面空洞，补内容或放大主视觉`,
    })
  }
  if (flat && bottomBand > WHITESPACE_LIMITS.bottomVoidAbove && topHalf < WHITESPACE_LIMITS.topHalfBusyBelow) {
    issues.push({
      code: 'BOTTOM_VOID',
      severity: SEVERITY.BOTTOM_VOID,
      message:
        `头重脚轻：底部 35%（y ≥ ${bottomStart}，共 ${bottomTotal} px）空置 ${(bottomBand * 100).toFixed(1)}%，` +
        `上半部仅 ${(topHalf * 100).toFixed(1)}%——内容 ${contentBox.height}px 高却落在 y=${contentBox.y0}–${contentBox.y1}，` +
        `画布 ${height}px，底部空出 ${margins.bottom}px。多半是容器写死了过高高度，把内容顶到上面去了`,
    })
  }
  // 贴边只在「严格档」判：满幅出血（底色铺满画布）是正常版式，按包围盒判会把
  // 每一张整页图都报成贴边。真正的贴边事故是文字/图形压进安全边距带，所以
  // 只看边缘带里的非背景像素占比。
  if (options.strict !== false && flat && edgeInkRatio > WHITESPACE_LIMITS.edgeInkAbove) {
    const sides = ['left', 'top', 'right', 'bottom']
      .map(side => ({ side, hit: ratio(edgeSides[side], edgeSideTotal[side]) }))
      .filter(item => item.hit > 0)
      .sort((a, b) => b.hit - a.hit)
      .map(item => `${item.side} ${(item.hit * 100).toFixed(1)}%`)
    issues.push({
      code: 'EDGE_INTRUSION',
      severity: SEVERITY.EDGE_INTRUSION,
      message:
        `贴边：安全边距带（${pad}px，占短边 ${WHITESPACE_LIMITS.safeMarginRatio * 100}%）里有 ` +
        `${(edgeInkRatio * 100).toFixed(1)}% 是非背景内容（${sides.join('、')}）——文字与边界要保持安全内边距`,
    })
  }

  return {
    width,
    height,
    background: toHex(bg[0], bg[1], bg[2]),
    backgroundShare: Math.round(backgroundShare * 1000) / 1000,
    edgeShare: Math.round(edgeShare * 1000) / 1000,
    distinctColors: distinct,
    flat,
    whitespace,
    bands: { top: bandRatios[0], middle: bandRatios[1], bottom: bandRatios[2] },
    columns: { left: columnRatios[0], center: columnRatios[1], right: columnRatios[2] },
    quadrants: {
      左上: quadrantRatios[0],
      右上: quadrantRatios[1],
      左下: quadrantRatios[2],
      右下: quadrantRatios[3],
    },
    grid,
    topHalf,
    bottomBand,
    edgeInkRatio,
    contentBox,
    margins,
    safeMarginRatio,
    issues,
  }
}

/** 留白最集中的那个象限——任务书要求写清「留白聚在哪个象限」，这里给出同一个量。 */
export function emptyQuadrant(report) {
  const entries = Object.entries(report.quadrants ?? {})
  if (entries.length === 0) return null
  const [name, value] = entries.reduce((best, item) => (item[1] > best[1] ? item : best), entries[0])
  return { name, value }
}

/** 递归找 PNG，限数量与深度。 */
async function collectPngs(dir, maxFiles, depth, found) {
  if (found.length >= maxFiles || depth < 0) return found
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return found
  }
  const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of sorted) {
    if (found.length >= maxFiles) break
    if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      await collectPngs(full, maxFiles, depth - 1, found)
      continue
    }
    if (extname(entry.name).toLowerCase() === '.png') found.push(full)
  }
  return found
}

/** 去重用的键：解析成绝对路径再比，Windows 上还要忽略大小写。 */
function dedupeKey(full) {
  const absolute = resolve(full)
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}

/**
 * 扫项目里的渲染图，逐张算留白。
 *
 * @param {string} cwd
 * @param {{ dirs?: string[], maxFiles?: number, tolerance?: number }} [options]
 * @returns {Promise<{ checked: number, images: Array<Record<string, any>>, failures: string[], skipped: Array<Record<string, any>>, summary: string }>}
 */
export async function scanProjectWhitespace(cwd, options = {}) {
  if (typeof cwd !== 'string' || cwd.trim() === '') {
    return { checked: 0, images: [], failures: [], skipped: [], summary: '未提供工作目录，跳过留白分析' }
  }
  const maxFiles = Number.isFinite(options.maxFiles) ? options.maxFiles : 12
  const candidates = Array.isArray(options.dirs) && options.dirs.length > 0 ? options.dirs : [cwd]
  // 候选目录之间可能是父子关系（常见的是 `[cwd/preview, cwd]`），父目录那次
  // 递归收图时会把子目录里已经收过的图再收一遍：同一张图进 files 两次，
  // 报告里就打印两行，checked 也跟着虚高。按绝对路径去重。
  const files = []
  const seen = new Set()
  for (const dir of candidates) {
    if (files.length >= maxFiles) break
    const batch = await collectPngs(dir, maxFiles - files.length, 2, [])
    for (const full of batch) {
      if (files.length >= maxFiles) break
      const key = dedupeKey(full)
      if (seen.has(key)) continue
      seen.add(key)
      files.push(full)
    }
  }
  const skipped = []
  const images = []
  for (const full of files) {
    const info = await stat(full).catch(() => null)
    if (info === null || info.size > MAX_BYTES) {
      skipped.push({ file: relative(cwd, full).replace(/\\/gu, '/'), reason: '文件太大或读不到' })
      continue
    }
    const buffer = await readFile(full).catch(() => null)
    if (buffer === null) {
      skipped.push({ file: relative(cwd, full).replace(/\\/gu, '/'), reason: '读不出来' })
      continue
    }
    const decoded = decodePng(buffer)
    if (decoded.ok !== true) {
      skipped.push({ file: relative(cwd, full).replace(/\\/gu, '/'), reason: decoded.reason })
      continue
    }
    const report = analyzeWhitespace(decoded, { tolerance: options.tolerance })
    images.push({ file: relative(cwd, full).replace(/\\/gu, '/'), ...report })
  }
  const failures = []
  for (const item of images) {
    for (const issue of item.issues) {
      if (issue.code === 'BOTTOM_VOID') failures.push(`${item.file}：${issue.message}`)
    }
  }
  const summary =
    images.length === 0
      ? `没找到可解的 PNG（候选目录 ${candidates.length} 个，跳过 ${skipped.length} 个）`
      : failures.length === 0
        ? `共核 ${images.length} 张渲染图，没有头重脚轻`
        : `共核 ${images.length} 张，${failures.length} 张头重脚轻（底部 35% 几乎全空）`
  return { checked: images.length, images, failures, skipped, summary }
}

/** 一张图一行表格。 */
function rowOf(item) {
  const pct = value => `${(value * 100).toFixed(1)}%`
  const codes = item.issues.map(issue => `${issue.severity} ${issue.code}`).join('、')
  const flatNote = item.flat === true ? '' : '（背景非纯色，仅供参考）'
  const spot = emptyQuadrant(item)
  return (
    `| \`${item.file}\` | ${item.width}×${item.height} | ${item.background} | ${pct(item.whitespace)}${flatNote} |` +
    ` ${pct(item.bands.top)} / ${pct(item.bands.middle)} / ${pct(item.bands.bottom)} | ${pct(item.topHalf)} |` +
    ` ${pct(item.bottomBand)} | ${spot === null ? '—' : `${spot.name} ${pct(spot.value)}`} |` +
    ` ${codes === '' ? '—' : codes} |`
  )
}

/**
 * 把留白分析结果格式化成喂给质检的 Markdown 段落。
 *
 * @param {{ checked: number, images: Array<Record<string, any>>, failures: string[], skipped: Array<Record<string, any>>, summary: string }} result
 * @returns {string}
 */
export function formatWhitespaceReport(result) {
  if (!result || result.checked === 0) return ''
  const lines = [
    '',
    '## 自动留白硬算结果（PNG 像素统计，非目测）',
    `- ${result.summary}`,
    '',
    '| 图 | 尺寸 | 背景主色 | 整体留白 | 上/中/下 | 上半部 | 底部 35% | 留白聚在 | 判定 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ]
  for (const item of result.images.slice(0, 12)) lines.push(rowOf(item))
  const hit = result.images.filter(item => item.issues.length > 0)
  if (hit.length > 0) {
    lines.push('', '命中的逐条说明（数字可直接引用，不要改写成形容词）：')
    for (const item of hit) {
      for (const issue of item.issues) {
        const verdict = issue.code === 'BOTTOM_VOID' ? '（命中即 FAIL）' : ''
        lines.push(`- **${issue.severity} ${issue.code}**\`${item.file}\`${verdict}：${issue.message}`)
      }
    }
  }
  const clean = result.images.filter(item => item.issues.length === 0)
  if (clean.length > 0) {
    lines.push(
      '',
      `另有 ${clean.length} 张没命中任何档位：${clean
        .map(item => `\`${item.file}\``)
        .join('、')}。留白率在区间内不等于好看，别拿它当放行理由。`,
    )
  }
  if (result.skipped.length > 0) {
    lines.push('', `跳过 ${result.skipped.length} 个文件（解不了或太大）——这些图的留白没有被核过，别写成「已核」。`)
    for (const item of result.skipped.slice(0, 5)) lines.push(`- \`${item.file}\`：${item.reason}`)
  }
  return lines.join('\n')
}
