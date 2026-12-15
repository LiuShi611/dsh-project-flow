#!/usr/bin/env node
/**
 * 包内容校验：解开一个 .tgz，看里面该有什么、不该有什么。
 *
 * 这个脚本是 0.14.3 那次事故的防线。那次 `files` 里写的是 `bench/` 整棵目录，
 * 把 `bench/e2e/results/`（.gitignore 里的运行产物）一起收进了包——里面带着
 * 本机绝对路径，而 npm 的 `files` 白名单不看 git。
 *
 * 所以这里查两件事：
 *
 * 1. **不该在的没在**：运行产物、CI 配置、依赖目录、本地报告。
 * 2. **不该露的没露**：包内文本文件里不该出现本机路径（盘符、用户名、CI 家目录）。
 *
 * 用法：
 *   node scripts/check-pack.mjs <包.tgz>
 *   node scripts/check-pack.mjs            # 自动找当前目录最新的 .tgz
 */
import { readFileSync, readdirSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'

// ── 读 tar ────────────────────────────────────────────────────

function parsePax(buf) {
  const out = {}
  const text = buf.toString('utf8')
  let i = 0
  while (i < text.length) {
    const sp = text.indexOf(' ', i)
    if (sp < 0) break
    const len = Number.parseInt(text.slice(i, sp), 10)
    if (!Number.isFinite(len) || len <= 0) break
    const record = text.slice(sp + 1, i + len - 1)
    const eq = record.indexOf('=')
    if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1)
    i += len
  }
  return out
}

function entries(tgzPath) {
  const tar = gunzipSync(readFileSync(tgzPath))
  const out = []
  let off = 0
  let paxNext = {}
  let gnuLongName = ''
  while (off + 512 <= tar.length) {
    const header = tar.subarray(off, off + 512)
    if (header.every(b => b === 0)) break
    const typeFlag = String.fromCharCode(header[156] || 48)
    const rawName = header.subarray(0, 100).toString('utf8').replace(/\0.*$/u, '')
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/u, '')
    const size = Number.parseInt(header.subarray(124, 136).toString('utf8').replace(/\0.*$/u, '').trim(), 8) || 0
    const dataStart = off + 512
    const dataEnd = dataStart + size
    const data = tar.subarray(dataStart, dataEnd)
    off += 512 + Math.ceil(size / 512) * 512

    if (typeFlag === 'x') {
      paxNext = { ...paxNext, ...parsePax(data) }
      continue
    }
    if (typeFlag === 'L') {
      gnuLongName = data.toString('utf8').replace(/\0.*$/u, '')
      continue
    }
    if (typeFlag === 'g') continue

    const name = paxNext.path ?? (gnuLongName !== '' ? gnuLongName : prefix !== '' ? `${prefix}/${rawName}` : rawName)
    paxNext = {}
    gnuLongName = ''

    if (name !== '' && typeFlag !== '5') {
      // 无空字节的按文本扫描，覆盖 .ps1 / .sh / .ts / 无扩展名脚本等所有非二进制文件
      const isText = !data.includes(0)
      out.push({
        name,
        size,
        body: isText ? data.toString('utf8') : null,
      })
    }
  }
  return out
}

// ── 规则 ──────────────────────────────────────────────────────

/** 这些出现在包里就是错：运行产物、CI、依赖、本地报告。 */
const FORBIDDEN = [
  { pattern: /(^|\/)bench\/e2e\/results\//u, why: 'benchmark 运行产物（带本机路径，且只有最后一次跑的结果）' },
  { pattern: /(^|\/)soak-reports\//u, why: 'soak 报告（本机数字，重跑就有）' },
  { pattern: /(^|\/)\.github\//u, why: 'CI 配置（装包的人用不上）' },
  { pattern: /(^|\/)node_modules\//u, why: '依赖目录' },
  { pattern: /(^|\/)\.project-flow\//u, why: '流水运行时目录' },
  { pattern: /(^|\/)\.git\//u, why: 'git 元数据' },
  { pattern: /(^|\/)preview\//u, why: '预览图（某次任务的产物）' },
  { pattern: /\.ps1$/iu, why: '本地 PowerShell 辅助脚本（含本机路径/发版流程）' },
  { pattern: /(^|\/)docs\/moments-cards\//u, why: '营销导出图与 HTML 卡片' },
  { pattern: /(^|\/)docs\/(CHANGELOG_ARCHIVE|ARTICLE)\.md$/u, why: '已在 files 排除的长文归档' },
  { pattern: /(^|\/)test-inactive-ctx\.mjs$/u, why: '临时本地复现脚本（含本机 DSH 安装路径）' },
  { pattern: /(^|\/)_tools\//u, why: '本地重构测绘脚手架' },
  { pattern: /(^|\/)(biome\.json|tsconfig\.json|\.editorconfig)$/u, why: '本地工程门禁配置' },
  // 注意：`scripts/check-arch.mjs` 和 `scripts/check-pack.mjs` 本来在这张禁项表里
  // （「发版自检脚本本身不必入包」）。0.16.2 起拿掉了——`package.json` 一直把
  // `check:arch` / `check:pack` 写在 scripts 里，那两个脚本却不在包里，装包的人
  // 敲 `npm run check:arch` 得到「文件不存在」。要么把脚本发出去，要么把 scripts
  // 删掉；发出去是更好的那一边：两个脚本都只读、都能对任何目录跑，不是发版专属。
]

/** 少一个就装不上，或者少了读者会骂。 */
const REQUIRED = [
  'package.json',
  'index.js',
  'core.mjs',
  'bin/flow.mjs',
  'README.md',
  'LICENSE',
  'CHANGELOG.md',
  'aesthetic.mjs',
  'gate.mjs',
  'watchdog.mjs',
  'evidence.mjs',
  'prompts/rules.mjs',
  'runner/pipeline.mjs',
  'shared/constants.mjs',
]

/** 包内文本里出现这些就说明有本机路径漏进去。 */
const LEAKS = [
  { pattern: /[A-Za-z]:[\\/]工作流[\\/]dsh-project-flow/u, why: '作者本机的仓库路径' },
  { pattern: /[A-Za-z]:[\\/]deepseek[（(]dsh/u, why: '作者本机的 DSH 安装路径' },
  { pattern: /[A-Za-z]:[\\/]Users[\\/]ASUS/u, why: '作者本机的用户目录' },
  { pattern: /\/home\/runner\//u, why: 'CI 机器的家目录' },
  { pattern: /\/Users\/runner\//u, why: 'CI 机器的家目录（macOS）' },
]

// ── 跑 ────────────────────────────────────────────────────────

function pickTgz(arg) {
  if (arg !== undefined) return arg
  const hit = readdirSync('.').filter(f => f.endsWith('.tgz'))
  if (hit.length === 0) {
    console.error('当前目录没有 .tgz。先打包：npm pack，或 pnpm pack --pack-destination <目录>')
    process.exit(2)
  }
  return hit.sort().at(-1)
}

const tgz = pickTgz(process.argv[2])
const list = entries(tgz)
const names = list.map(e => e.name)

console.log(`包里 ${names.length} 个条目：${tgz}`)
console.log('')

const problems = []

// 1. 禁项
for (const rule of FORBIDDEN) {
  const bad = names.filter(n => rule.pattern.test(n))
  if (bad.length > 0) {
    problems.push(
      `不该出现：${rule.why}　→ ${bad.slice(0, 5).join(', ')}${bad.length > 5 ? ` 等 ${bad.length} 个` : ''}`,
    )
  }
}

// 2. 必备项
for (const want of REQUIRED) {
  const hit = names.some(n => n === want || n === `package/${want}`)
  if (!hit) problems.push(`缺少：${want}`)
}

// 3. 体积与数量兜底——数字突然翻倍通常意味着混进了不该进的东西
//
// 2026-12-15：上限从 260 提到 300。测试套数从 92 涨到 96（新增了成本累计、
// 成本续跑、qa-tmp、assertions-schema、vision-qa 五套），包里的条目数跟着
// 到了 264——没混进 node_modules 或运行产物，是正常增长。这个数字只管
// 「有没有突然翻倍」，不是配额，跟实际套数对齐即可。
if (names.length > 300) problems.push(`条目数异常：${names.length} 个（正常在 260 上下）`)
const totalBytes = list.reduce((s, e) => s + e.size, 0)
if (totalBytes > 4 * 1024 * 1024) problems.push(`解压后 ${Math.round(totalBytes / 1024)} KB，偏大（正常 1.5 MB 上下）`)

// 4. 本机路径泄漏
for (const e of list) {
  if (e.body === null) continue
  for (const rule of LEAKS) {
    if (rule.pattern.test(e.body)) problems.push(`漏了本机路径：${rule.why}　→ ${e.name}`)
  }
}

// 5. package.json 的版本要和 tgz 文件名对得上
const pkg = list.find(e => e.name === 'package/package.json' || e.name === 'package.json')
if (pkg?.body !== undefined) {
  try {
    const j = JSON.parse(pkg.body)
    const escapedVer = String(j.version ?? '').replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
    const verPattern = new RegExp(`-${escapedVer}(?:-[0-9A-Za-z._-]+)?\\.tgz$`, 'u')
    if (!verPattern.test(tgz)) {
      problems.push(`文件名里的版本和 package.json 对不上：${j.version} vs ${tgz}`)
    }
    if (typeof j.description === 'string' && [...j.description].length > 255) {
      problems.push(`description ${[...j.description].length} 字符，registry 只存 255，超出会被截成半句话`)
    }
  } catch (error) {
    problems.push(`package.json 解析不了：${error.message}`)
  }
}

if (problems.length === 0) {
  console.log('✅ 包内容没问题')
  console.log(`   条目 ${names.length} · 解压 ${Math.round(totalBytes / 1024)} KB`)
  process.exit(0)
}

console.log(`❌ ${problems.length} 处问题：`)
console.log('')
for (const p of problems) console.log(`  - ${p}`)
process.exit(1)
