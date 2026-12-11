/**
 * 单价识别：模型名带 provider 前缀时不能认错档。
 *
 * 这个 bug 是 2026-12-07 从用户真实配置里发现的，不是构造出来的：
 * 他配的是 `workbuddy kimi-k3.1-pro`、`workbuddy deepseek-v4.1-flash`、
 * `workbuddy glm-5.3`，三个都带 `workbuddy ` 前缀。
 *
 * 后果不是「估不准」，是「估错档」：
 *
 *   · `workbuddy kimi-k3.1-pro` 被 `-pro` 结尾的档位规则抓走，算成通用 pro 档
 *     0.51/1.02，而 kimi 的真实价是 0.60/2.40——低估 2.4 倍
 *   · `workbuddy glm-5.3` 一条族规则都不匹配（族规则的锚点是 ^glm），落到最贵
 *     兜底 0.60/2.40，而 GLM 族是 0.69/2.76
 *
 * 估低的价会同时污染预估和预算熔断。后者是真金白银：按低估的数卡上限，
 * 等发现的时候已经超支了。
 */
import { pathToFileURL } from 'node:url'
import { sibling } from './paths.mjs'

const { priceFor, bareModelId, BUILTIN_PRICE, FALLBACK_PRICE } = await import(
  pathToFileURL(sibling('prices.mjs')).href + `?t=${Date.now()}`
)

const results = []
const check = (label, fn) => results.push({ label, fn })

// ── 剥前缀 ────────────────────────────────────────────────

check('空格分隔的 provider 前缀剥得掉', () => ({
  ok: bareModelId('workbuddy kimi-k3.1-pro') === 'kimi-k3.1-pro',
  detail: bareModelId('workbuddy kimi-k3.1-pro'),
}))

check('斜杠和冒号写法也剥得掉', () => {
  const a = bareModelId('openai/gpt-4o')
  const b = bareModelId('spawn:kimi-k3.1-pro')
  return { ok: a === 'gpt-4o' && b === 'kimi-k3.1-pro', detail: `${a} / ${b}` }
})

check('没有前缀的不动它', () => {
  const cases = ['kimi-k3.1-pro', 'glm-5.3', 'deepseek-v4.1-flash', 'hy4flash']
  const bad = cases.filter(m => bareModelId(m) !== m)
  return { ok: bad.length === 0, detail: bad.join(',') }
})

// ── 带前缀的定价必须和不带前缀的一致 ──────────────────────

check('workbuddy kimi-k3.1-pro 拿到 kimi 的价，不是通用 pro 档', () => {
  const p = priceFor('workbuddy kimi-k3.1-pro')
  return {
    ok: p.input === 0.6 && p.output === 2.4,
    detail: `${p.input}/${p.output}（${p.label}）`,
  }
})

check('workbuddy glm-5.3 认得 GLM 族，不掉进最贵兜底', () => {
  const p = priceFor('workbuddy glm-5.3')
  return {
    ok: p.input === 0.69 && p.output === 2.76,
    detail: `${p.input}/${p.output}（${p.label}）`,
  }
})

check('workbuddy deepseek-v4.1-flash 认得出 flash 档', () => {
  const p = priceFor('workbuddy deepseek-v4.1-flash')
  return { ok: p.input === 0.14 && p.output === 0.28, detail: `${p.input}/${p.output}` }
})

check('带前缀和不带前缀，同一个模型价必须一样', () => {
  const pairs = [
    ['kimi-k3.1-pro', 'workbuddy kimi-k3.1-pro'],
    ['glm-5.3', 'workbuddy glm-5.3'],
    ['deepseek-v4.1-flash', 'workbuddy deepseek-v4.1-flash'],
  ]
  const bad = []
  for (const [plain, prefixed] of pairs) {
    const a = priceFor(plain)
    const b = priceFor(prefixed)
    if (a.input !== b.input || a.output !== b.output)
      bad.push(`${plain}: ${a.input}/${a.output} vs ${b.input}/${b.output}`)
  }
  return { ok: bad.length === 0, detail: bad.join('; ') }
})

// ── 别为了修这个把原来的判断弄坏 ───────────────────────────

check('MiniMax-M2.5 没被当成 max 级', () => {
  const p = priceFor('minimax/MiniMax-M2.5')
  return { ok: p.input === 0.3, detail: `${p.input}/${p.output}（${p.label}）` }
})

check('真的 max 级仍然按 max 级算', () => {
  const p = priceFor('some-max-model')
  return { ok: p.input === 2.0 && p.output === 8.0, detail: `${p.input}/${p.output}（${p.label}）` }
})

check('内置价表里的模型走 builtin，不被族规则盖掉', () => {
  const bad = Object.keys(BUILTIN_PRICE).filter(id => priceFor(id).confidence !== 'builtin')
  return { ok: bad.length === 0, detail: bad.join(',') }
})

check('完全认不出的型号仍然按最贵兜底（宁可估高）', () => {
  const p = priceFor('some-unknown-model-xyz')
  return { ok: p.input === FALLBACK_PRICE.input && p.confidence === 'fallback', detail: `${p.input}/${p.confidence}` }
})

check('配置里的 explicit 覆盖优先于一切', () => {
  const p = priceFor('workbuddy kimi-k3.1-pro', { 'workbuddy kimi-k3.1-pro': { input: 9, output: 9 } })
  return { ok: p.input === 9 && p.confidence === 'exact', detail: `${p.input}/${p.confidence}` }
})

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
  console.log(`${ok ? '✔' : '✖'} ${item.label}${ok || detail === '' ? '' : `\n   → ${detail}`}`)
}

const failed = results.filter(r => r.ok !== true).length
console.log(`\n${results.length - failed}/${results.length} 通过`)
process.exit(failed === 0 ? 0 : 1)
