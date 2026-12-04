/**
 * 桌面工具（agent-desktop）接线的测试。
 *
 * 重点是「取舍」：需要了才提，不需要就一个字都不提。
 * 提多了会让模型去翻一堆与任务无关的工具；提错了会引导它去调不存在的工具。
 */
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { sibling } from './paths.mjs'
import { join } from 'node:path'
import { LIVE_DIR } from './paths.mjs'
const {
  DESKTOP_TOOL_HINTS,
  shouldUseDesktop,
  desktopBuildNote,
  desktopQaNote,
} = await import(pathToFileURL(sibling('desktop.mjs')).href + `?t=${Date.now()}`)

const results = []
const check = (label, fn) => {
  let ok = false
  let detail = ''
  try {
    const out = fn()
    ok = out === true || (out && out.ok === true)
    detail = out && out.detail ? String(out.detail) : ''
  } catch (error) {
    ok = false
    detail = error.message
  }
  results.push({ label, ok, detail })
}

// ── 取舍 ────────────────────────────────────────────────

check('off 一律不提，哪怕这次就是做前端', () => ({
  ok: shouldUseDesktop('off', true, 'frontend') === false,
}))

check('on 一律提', () => ({
  ok: shouldUseDesktop('on', false, 'software') === true,
}))

check('auto：有视觉产出就提', () => ({
  ok: shouldUseDesktop('auto', true, 'software') === true,
}))

check('auto：服装/工业/前端这类要在软件里核对的，就算没视觉产出也提', () => ({
  ok: ['fashion', 'industrial', 'frontend'].every(id => shouldUseDesktop('auto', false, id) === true),
}))

check('auto：纯后端不提——写个爬虫不需要操作桌面', () => ({
  ok: shouldUseDesktop('auto', false, 'software') === false,
}))

check('配置写错时按 auto 处理，不会误开', () => ({
  ok: shouldUseDesktop('瞎写', false, 'software') === false && shouldUseDesktop('瞎写', true, 'software') === true,
}))

// ── 注入的文字 ──────────────────────────────────────────

check('两段话都写了「没有就忽略」，不会硬要它去调不存在的工具', () => ({
  ok: desktopBuildNote().includes('没有就忽略') && desktopQaNote().includes('没有就忽略'),
}))

check('告诉它怎么认：工具列表里见到这些名字才算有', () => {
  const text = desktopBuildNote()
  return {
    ok: DESKTOP_TOOL_HINTS.some(hint => text.includes(hint)) && text.includes('工具列表'),
    detail: DESKTOP_TOOL_HINTS.filter(hint => text.includes(hint)).join(','),
  }
})

check('实施阶要求把看到的样子存进 preview/', () => ({
  ok: desktopBuildNote().includes('preview/') && desktopBuildNote().includes('自己打开看一眼'),
}))

check('质检阶要求自己截图，别等人导出', () => {
  const text = desktopQaNote()
  return {
    ok: text.includes('别等别人给你图') && text.includes('看到的就是用户会看到的'),
    detail: text.slice(0, 120),
  }
})

check('截图不可用要如实说，并退回看 preview/ ——不能因为看不了就放行', () => ({
  ok: desktopQaNote().includes('桌面截图不可用') && desktopQaNote().includes('preview/'),
}))

check('明确禁止用桌面工具碰产物以外的东西', () => ({
  ok: desktopBuildNote().includes('不要用桌面工具去改用户机器上别的东西'),
}))

// ── 接进流水了没有 ──────────────────────────────────────

const host = await readFile(join(LIVE_DIR, 'index.js'), 'utf8').catch(() => '')
const pkg = JSON.parse(await readFile(join(LIVE_DIR, 'package.json'), 'utf8').catch(() => '{}'))

check('两阶 prompt 都按 useDesktop 开关注入', () => ({
  ok: host.includes('${useDesktop ? desktopBuildNote() : \'\'}')
    && host.includes('${useDesktop ? desktopQaNote() : \'\'}'),
}))

check('useDesktop 在函数级、且在 aesthetic 与 domain 之后算', () => {
  const aesthetic = host.indexOf('const aesthetic = resolveAesthetic(')
  const domain = host.indexOf('const picked = resolveDomain(')
  const desktop = host.indexOf('const useDesktop = shouldUseDesktop(')
  return { ok: aesthetic < domain && domain < desktop, detail: `${aesthetic}/${domain}/${desktop}` }
})

check('配置项默认 auto', () => ({
  ok: /desktopTools: z\.string\(\)\.default\('auto'\)/u.test(host),
}))

check('没有硬依赖：插件本身不 import 任何桌面相关的包', () => ({
  ok: !/@deepseek-ai\/dsh-mcp|agent-desktop'|from 'agent-desktop'/u.test(host),
}))

check('打包清单带上了这个模块', () => ({
  ok: Array.isArray(pkg.files) && pkg.files.includes('desktop.mjs'),
  detail: JSON.stringify(pkg.files),
}))

let failed = 0
for (const r of results) {
  console.log(`${r.ok ? '✔' : '✖'} ${r.label}${r.ok || r.detail === '' ? '' : `\n   → ${r.detail}`}`)
  if (!r.ok) failed += 1
}
console.log(`\n${results.length - failed}/${results.length} 通过`)
process.exit(failed === 0 ? 0 : 1)