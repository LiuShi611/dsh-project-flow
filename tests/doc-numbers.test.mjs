/**
 * 文档里的数字和实际对不上，是这类项目最常见、也最丢人的一种错。
 *
 * 0.14.4 之前 README 里「限制」一节写 45 套、「自己验一遍」一节写 43 套，
 * 两个数并存了好几个版本没人发现——因为没有任何东西盯着它。
 *
 * 这条测试就是那个盯梢的：README 里凡是「N 套」的地方，都必须等于
 * tests/run-all.mjs 里 SUITES 的实际条数。
 *
 * 加了一套测试却忘了改 README，这里会红。改 README 把数字改错，也会红。
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { LIVE_DIR } from './paths.mjs'

const results = []
const check = (label, fn) => results.push({ label, fn })

/** 从 run-all.mjs 源码里数 SUITES 有几项。 */
function countSuites(source) {
  const start = source.indexOf('const SUITES = [')
  if (start < 0) return null
  // 从 '[' 开始按括号配对找结尾，避免被字符串里的 ']' 骗到
  let depth = 0
  let i = source.indexOf('[', start)
  const from = i
  for (; i < source.length; i += 1) {
    const ch = source[i]
    if (ch === '[') depth += 1
    else if (ch === ']') {
      depth -= 1
      if (depth === 0) break
    }
  }
  const block = source.slice(from, i + 1)
  // 每一项形如 ['标签', 'file.mjs']，数开头的方括号
  return (block.match(/\[\s*'/gu) ?? []).length
}

const runAll = await readFile(join(LIVE_DIR, 'tests', 'run-all.mjs'), 'utf8')
const actual = countSuites(runAll)

check('能从 run-all.mjs 里数出套数', () => ({
  ok: Number.isInteger(actual) && actual > 0,
  detail: String(actual),
}))

const readme = await readFile(join(LIVE_DIR, 'README.md'), 'utf8')

check('README 里所有「N 套」都等于实际套数', () => {
  const hits = [...readme.matchAll(/(\d+)\s*套/gu)].map((m) => Number(m[1]))
  const wrong = hits.filter((n) => n !== actual)
  return {
    ok: wrong.length === 0,
    detail: wrong.length === 0 ? `${hits.length} 处，都是 ${actual}` : `实际 ${actual}，README 里写的是 ${wrong.join('、')}`,
  }
})

check('README 至少提到一次套数（否则这条测试形同虚设）', () => ({
  ok: /\d+\s*套/u.test(readme),
}))

check('CONTRIBUTING 里的套数也对得上', async () => {
  const text = await readFile(join(LIVE_DIR, 'CONTRIBUTING.md'), 'utf8')
  const hits = [...text.matchAll(/(\d+)\s*套/gu)].map((m) => Number(m[1]))
  const wrong = hits.filter((n) => n !== actual)
  return { ok: wrong.length === 0, detail: wrong.length ? `写的是 ${wrong.join('、')}` : `${hits.length} 处都对` }
})

check('KNOWN_ISSUES 里的套数也对得上', async () => {
  const text = await readFile(join(LIVE_DIR, 'docs', 'KNOWN_ISSUES.md'), 'utf8')
  const hits = [...text.matchAll(/(\d+)\s*套/gu)].map((m) => Number(m[1]))
  const wrong = hits.filter((n) => n !== actual)
  return { ok: wrong.length === 0, detail: wrong.length ? `写的是 ${wrong.join('、')}` : `${hits.length} 处都对` }
})

// CLI 输出里那个数字也得是同一个来源，不能另写一份
check('run-all.mjs 的收尾语用 SUITES.length，不是写死的数字', () => ({
  ok: /SUITES\.length\s*\}\s*套/u.test(runAll) && !/全部\s*\d+\s*套/u.test(runAll),
}))

for (const item of results) {
  let ok = false
  let detail = ''
  try {
    const out = await item.fn()
    ok = out === true || (out && out.ok === true)
    detail = out && out.detail ? String(out.detail) : ''
  } catch (error) {
    ok = false
    detail = error.message
  }
  item.ok = ok
  item.detail = detail
  console.log(`${ok ? '✔' : '✖'} ${item.label}${ok || detail === '' ? '' : `\n   → ${detail}`}`)
}

const failed = results.filter((r) => r.ok !== true).length
console.log(`\n${results.length - failed}/${results.length} 通过`)
process.exit(failed === 0 ? 0 : 1)