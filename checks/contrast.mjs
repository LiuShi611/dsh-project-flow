/**
 * 零依赖 WCAG 2.1 文字对比度校验器。
 *
 * 截图只能看布局和文案，对比度必须从真实 hex 色值计算，不能靠眼估。
 * 质检阶段遇到网页 / HTML / CSS 产出时，扫描工作区里的样式表与页面，
 * 把成对的前景色 / 背景色算出精确对比度，低于阈值直接列成可核数字给质检。
 */
import { readdir, readFile, stat } from 'node:fs/promises'
import { extname, join, relative } from 'node:path'

const SKIP_DIRS = new Set(['node_modules', '.git', '.project-flow', 'preview', 'dist', 'build', 'coverage'])
const MAX_FILE_BYTES = 256 * 1024
const NORMAL_THRESHOLD = 4.5
const LARGE_THRESHOLD = 3.0

/**
 * 解析 #RGB 或 #RRGGBB 为 { r, g, b }（0–255）。不合法返回 null。
 *
 * @param {string} raw
 * @returns {{ r: number, g: number, b: number } | null}
 */
export function parseHex(raw) {
  if (typeof raw !== 'string') return null
  const text = raw.trim()
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/iu.exec(text)
  if (short !== null) {
    return {
      r: Number.parseInt(short[1] + short[1], 16),
      g: Number.parseInt(short[2] + short[2], 16),
      b: Number.parseInt(short[3] + short[3], 16),
    }
  }
  const full = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/iu.exec(text)
  if (full !== null) {
    return {
      r: Number.parseInt(full[1], 16),
      g: Number.parseInt(full[2], 16),
      b: Number.parseInt(full[3], 16),
    }
  }
  return null
}

/** 规范化 3 位或 6 位 hex 为大写 #RRGGBB。 */
function normalizeHex(raw) {
  const rgb = parseHex(raw)
  if (rgb === null) return null
  const toHex = n => n.toString(16).padStart(2, '0').toUpperCase()
  return `#${toHex(rgb.r)}${toHex(rgb.g)}${toHex(rgb.b)}`
}

/**
 * WCAG 2.1 相对亮度（0–1）。
 *
 * @param {{ r: number, g: number, b: number }} rgb
 * @returns {number}
 */
export function relativeLuminance({ r, g, b }) {
  const channel = v => {
    const s = v / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
}

/**
 * 计算两个 hex 颜色的 WCAG 2.1 对比度（保留两位小数），任一无效返回 null。
 *
 * @param {string} fgHex
 * @param {string} bgHex
 * @returns {number | null}
 */
export function contrastRatio(fgHex, bgHex) {
  const fg = parseHex(fgHex)
  const bg = parseHex(bgHex)
  if (fg === null || bg === null) return null
  const l1 = relativeLuminance(fg)
  const l2 = relativeLuminance(bg)
  const lighter = Math.max(l1, l2)
  const darker = Math.min(l1, l2)
  return Math.round(((lighter + 0.05) / (darker + 0.05)) * 100) / 100
}

/** 从一段 CSS 中收集 `--name: #hex` 自定义属性映射。 */
function collectCssVars(css) {
  const vars = new Map()
  for (const match of css.matchAll(/(--[A-Za-z0-9_-]+)\s*:\s*(#[0-9a-fA-F]{3,6})\b/gu)) {
    const hex = normalizeHex(match[2])
    if (hex !== null) vars.set(match[1], hex)
  }
  return vars
}

/** 从 CSS 声明值里解析出第一个 hex（支持直接 hex 或 var(--token)）。 */
function resolveColorValue(value, vars) {
  if (typeof value !== 'string') return null
  const direct = /(#[0-9a-fA-F]{6}|#[0-9a-fA-F]{3})\b/u.exec(value)
  if (direct !== null) return normalizeHex(direct[1])
  const varRef = /var\(\s*(--[A-Za-z0-9_-]+)\s*(?:,\s*([^)]+))?\)/u.exec(value)
  if (varRef !== null) {
    if (vars.has(varRef[1])) return vars.get(varRef[1])
    if (typeof varRef[2] === 'string') return resolveColorValue(varRef[2], vars)
  }
  return null
}

/** 判断同一声明块里是否属于 WCAG 定义的大号文字（>=24px，或 >=18.66px 且粗体）。 */
function thresholdOfBlock(declarations) {
  const sizeMatch = /\bfont-size\s*:\s*(\d+(?:\.\d+)?)\s*px\b/iu.exec(declarations)
  if (sizeMatch === null) return NORMAL_THRESHOLD
  const px = Number(sizeMatch[1])
  if (px >= 24) return LARGE_THRESHOLD
  const weightMatch = /\bfont-weight\s*:\s*(bold|[7-9]00)\b/iu.exec(declarations)
  if (px >= 18.66 && weightMatch !== null) return LARGE_THRESHOLD
  return NORMAL_THRESHOLD
}

/** 解析单块声明文本中的前景/背景色对。 */
function extractPairFromDeclarations(declarations, vars) {
  const colorMatch = /(?:^|[;\s])color\s*:\s*([^;]+)/iu.exec(declarations)
  const bgMatch = /(?:^|[;\s])background(?:-color)?\s*:\s*([^;]+)/iu.exec(declarations)
  if (colorMatch === null || bgMatch === null) return null
  // 渐变背景无法靠单一 hex 精确判定，跳过以免误报
  if (/gradient\s*\(/iu.test(bgMatch[1])) return null
  const fg = resolveColorValue(colorMatch[1], vars)
  const bg = resolveColorValue(bgMatch[1], vars)
  if (fg === null || bg === null) return null
  return { fg, bg, threshold: thresholdOfBlock(declarations) }
}

/**
 * 从 CSS 文本提取成对的前景/背景色。
 *
 * @param {string} cssText
 * @returns {Array<{ selector: string, fg: string, bg: string, threshold: number, ratio: number }>}
 */
export function extractColorPairsFromCss(cssText) {
  if (typeof cssText !== 'string' || cssText.trim() === '') return []
  const cleaned = cssText.replace(/\/\*[\s\S]*?\*\//gu, '')
  const vars = collectCssVars(cleaned)
  const pairs = []
  // 只匹配叶子声明块（不含嵌套大括号），天然跳过 @media 外壳，保留内部选择器
  for (const match of cleaned.matchAll(/([^{}@;][^{}]*?)\{([^{}]+)\}/gu)) {
    const selector = match[1].trim().replace(/\s+/gu, ' ')
    const body = match[2]
    if (selector === '' || selector.startsWith('@')) continue
    const pair = extractPairFromDeclarations(body, vars)
    if (pair === null) continue
    const ratio = contrastRatio(pair.fg, pair.bg)
    if (ratio === null) continue
    pairs.push({ selector, ...pair, ratio })
  }
  return pairs
}

/**
 * 从 HTML 文本提取 `<style>` 块与内联 `style="..."` 中的前景/背景色对。
 *
 * @param {string} htmlText
 * @returns {Array<{ selector: string, fg: string, bg: string, threshold: number, ratio: number }>}
 */
export function extractColorPairsFromHtml(htmlText) {
  if (typeof htmlText !== 'string' || htmlText.trim() === '') return []
  const pairs = []
  const vars = new Map()
  for (const styleMatch of htmlText.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/giu)) {
    const css = styleMatch[1]
    for (const [k, v] of collectCssVars(css)) vars.set(k, v)
    pairs.push(...extractColorPairsFromCss(css))
  }
  for (const inlineMatch of htmlText.matchAll(/<([a-zA-Z0-9-]+)\b[^>]*\bstyle\s*=\s*["']([^"']+)["']/giu)) {
    const tag = inlineMatch[1].toLowerCase()
    const pair = extractPairFromDeclarations(inlineMatch[2], vars)
    if (pair === null) continue
    const ratio = contrastRatio(pair.fg, pair.bg)
    if (ratio === null) continue
    pairs.push({ selector: `<${tag} style>`, ...pair, ratio })
  }
  return pairs
}

/** 递归收集工作区下的 .css / .html / .htm 文件。 */
async function collectStyleFiles(dir, maxFiles, found = []) {
  if (found.length >= maxFiles) return found
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return found
  }
  for (const entry of entries) {
    if (found.length >= maxFiles) break
    if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      await collectStyleFiles(full, maxFiles, found)
      continue
    }
    const ext = extname(entry.name).toLowerCase()
    if (ext === '.css' || ext === '.html' || ext === '.htm') {
      found.push(full)
    }
  }
  return found
}

/**
 * 扫描项目中的 CSS / HTML 文件，计算所有成对前景/背景色对比度。
 *
 * @param {string} cwd
 * @param {{ maxFiles?: number }} [options]
 * @returns {Promise<{ checked: number, passed: number, failed: Array<{ file: string, selector: string, fg: string, bg: string, ratio: number, threshold: number }>, summary: string }>}
 */
export async function scanProjectContrast(cwd, { maxFiles = 30 } = {}) {
  if (typeof cwd !== 'string' || cwd.trim() === '') {
    return { checked: 0, passed: 0, failed: [], summary: '未提供工作目录，跳过对比度计算' }
  }
  const files = await collectStyleFiles(cwd, maxFiles)
  const failed = []
  let checked = 0
  for (const full of files) {
    const info = await stat(full).catch(() => null)
    if (info === null || info.size > MAX_FILE_BYTES) continue
    const text = await readFile(full, 'utf8').catch(() => '')
    const ext = extname(full).toLowerCase()
    const pairs = ext === '.css' ? extractColorPairsFromCss(text) : extractColorPairsFromHtml(text)
    const rel = relative(cwd, full).replace(/\\/gu, '/')
    for (const item of pairs) {
      checked += 1
      if (item.ratio < item.threshold) {
        failed.push({
          file: rel,
          selector: item.selector,
          fg: item.fg,
          bg: item.bg,
          ratio: item.ratio,
          threshold: item.threshold,
        })
      }
    }
  }
  const passed = checked - failed.length
  const summary =
    checked === 0
      ? '未检出成对的前景/背景 hex 色值（可能是外链样式、变量未定义或非网页产出）'
      : failed.length === 0
        ? `共核 ${checked} 组色对，全部达到 WCAG AA 标准`
        : `共核 ${checked} 组色对，${failed.length} 组低于 WCAG AA 阈值`
  return { checked, passed, failed, summary }
}

/**
 * 把对比度扫描结果格式化为喂给质检的 Markdown 段落。
 *
 * @param {{ checked: number, passed: number, failed: Array<{ file: string, selector: string, fg: string, bg: string, ratio: number, threshold: number }>, summary: string }} result
 * @returns {string}
 */
export function formatContrastReport(result) {
  if (!result || result.checked === 0) return ''
  const lines = ['', '## 自动对比度硬算结果（真实 hex 计算，非眼估）', `- ${result.summary}`]
  for (const item of result.failed.slice(0, 12)) {
    lines.push(
      `- **不达标**：\`${item.file}\`（\`${item.selector}\`）：\`${item.fg}\` 贴 \`${item.bg}\` = **${item.ratio}:1**（低于 ${item.threshold}:1，按 P0/P1 处理）`,
    )
  }
  if (result.failed.length > 12) {
    lines.push(`- 另有 ${result.failed.length - 12} 组不达标色对未展开，请先修完以上条目后复测`)
  }
  return lines.join('\n')
}
