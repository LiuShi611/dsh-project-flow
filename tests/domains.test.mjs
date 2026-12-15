/**
 * 领域配置的测试。
 *
 * 这是「可塑」的地基：用户不改一行代码，靠一个 JSON 就能把这套流水改成
 * 自己行业的样子。所以测试盯的是三件事：
 *
 * 1. 内置的五个行当认得出，别串味（写页面的活不该被判成写后端）
 * 2. 用户自己加的领域真的能参与检测——否则他配了也白配
 * 3. 坏文件不会让插件起不来，但要被指名报出来
 */
import { readFile, readdir, writeFile, mkdtemp } from 'node:fs/promises'
import { sweepTmpDirs, tmpDirNames } from './paths.mjs'

// 这一套建了 3 个临时目录（正常库、坏文件、特殊字符）。以前一个没删，
// 跑一次就在 %TEMP% 下留 3 个。收尾统一清掉。
const tmpBefore = tmpDirNames()
import { pathToFileURL } from 'node:url'
import { sibling } from './paths.mjs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { LIVE_DIR, sourceText, sourceFiles, orderHolds } from './paths.mjs'
const {
  BUILTIN_DOMAINS,
  DOMAIN_IDS,
  detectDomain,
  detectDomainIn,
  resolveDomain,
  loadUserDomains,
  domainPlanNote,
  domainBuildRules,
  domainQaChecks,
} = await import(pathToFileURL(sibling('domains.mjs')).href + `?t=${Date.now()}`)

const results = []
const pending = []
const check = (label, fn) => {
  pending.push({ label, fn })
}

// ── 识别 ────────────────────────────────────────────────

check('内置五个行当，id 不重复', () => ({
  ok: BUILTIN_DOMAINS.length === 5 && new Set(DOMAIN_IDS).size === 5,
  detail: DOMAIN_IDS.join(', '),
}))

check('服装的活认得出', () => ({
  ok: detectDomain('做一季女装系列，出打版和工艺单，含尺码表') === 'fashion',
}))

check('工业的活认得出', () => ({
  ok: detectDomain('设计一个铝型材支架零件，出装配图和 BOM，标注公差') === 'industrial',
}))

check('写页面的活不会被判成写后端', () => {
  // frontend 和 software 关键词有重叠，frontend 必须排前面
  return { ok: detectDomain('做一个响应式落地页组件，带交互动画') === 'frontend' }
})

check('纯后端的活还是 software', () => ({
  ok: detectDomain('写个爬虫抓取数据存数据库，加测试用例') === 'software',
}))

check('什么都认不出来时给 generic，不瞎猜', () => ({
  ok: detectDomain('帮我整理一份资料') === 'generic',
}))

// ── 解析优先级 ──────────────────────────────────────────

check('配置指名就听配置的', () => ({
  ok: resolveDomain('fashion', '写个爬虫').domain.id === 'fashion',
}))

check('配置写 auto 才去检测', () => ({
  ok: resolveDomain('auto', '做一个面包配方').domain.id === 'generic',
}))

check('配置写了个不存在的领域，要降级并说清，不静默变 software', () => {
  const resolved = resolveDomain('不存在的领域', '写个爬虫')
  return {
    ok: resolved.domain.id === 'software' && resolved.reason.includes('不存在'),
    detail: resolved.reason,
  }
})

check('字符串和数组两种入参都吃', () => {
  // 曾经这里把字符串展开成了单个字符，关键词永远匹配不上，还一路落到 generic
  const one = resolveDomain('auto', '做一季女装系列，出打版和工艺单')
  const many = resolveDomain('auto', ['做一季女装系列', '出打版和工艺单'])
  return {
    ok: one.domain.id === 'fashion' && many.domain.id === 'fashion',
    detail: `${one.domain.id} / ${many.domain.id}`,
  }
})

// ── 三阶注入 ────────────────────────────────────────────

check('规划阶给交付物清单，服装是版工料码', () => {
  const text = domainPlanNote(BUILTIN_DOMAINS.find(item => item.id === 'fashion'))
  return {
    ok: ['版片', '工艺单', '尺码表', '面料'].every(word => text.includes(word)),
    detail: text.slice(0, 160),
  }
})

check('规划阶带术语对照，别拿软件行话套版片', () => {
  const text = domainPlanNote(BUILTIN_DOMAINS.find(item => item.id === 'fashion'))
  return { ok: text.includes('「代码」→「版片 / 纸样」'), detail: text.slice(-160) }
})

check('实施阶给施工规矩，工业要给公差', () => {
  const text = domainBuildRules(BUILTIN_DOMAINS.find(item => item.id === 'industrial'))
  return {
    ok: text.includes('公差') && text.includes('可制造性') === false ? true : text.includes('公差'),
    detail: text.slice(0, 120),
  }
})

check('质检阶给专业验收项，工业要查可制造性', () => {
  const text = domainQaChecks(BUILTIN_DOMAINS.find(item => item.id === 'industrial'))
  return { ok: text.includes('可制造性') && text.includes('公差'), detail: text.slice(0, 160) }
})

check('每个内置领域都至少两条验收项——没有验收项等于没定义', () => ({
  ok: BUILTIN_DOMAINS.every(domain => domain.qaChecks.length >= 2 && domain.deliverables.length >= 1),
}))

// ── 用户自己加 ──────────────────────────────────────────

check('用户写的 JSON 能读进来并参与检测', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-domains-'))
  await writeFile(
    join(dir, 'bakery.json'),
    JSON.stringify({
      id: 'bakery',
      name: '烘焙',
      keywords: ['面包', '配方', '发酵'],
      deliverables: ['配方表', '工艺曲线'],
      planNote: ['写清发酵温度与时间'],
      buildRules: ['配方按烘焙百分比写'],
      qaChecks: ['含水率是否一致', '发酵时间与环境温度是否匹配'],
    }),
  )
  const loaded = await loadUserDomains(readdir, readFile, dir)
  const resolved = resolveDomain('auto', '做一个面包配方', loaded.domains)
  return {
    ok:
      loaded.domains.length === 1 &&
      resolved.domain.id === 'bakery' &&
      domainPlanNote(resolved.domain).includes('配方表'),
    detail: `${loaded.domains.length} 个 / 命中 ${resolved.domain.id}`,
  }
})

check('一个坏文件不会让插件起不来，但会被指名报出来', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-domains-bad-'))
  await writeFile(join(dir, 'broken.json'), '{ 这不是 JSON')
  await writeFile(join(dir, 'nofields.json'), JSON.stringify({ id: 'x' }))
  const loaded = await loadUserDomains(readdir, readFile, dir)
  return {
    ok: loaded.domains.length === 0 && loaded.problems.length === 2,
    detail: loaded.problems.join(' | '),
  }
})

check('用户领域的关键词按字面匹配，不当正则解析', async () => {
  // 用户写 `设计[稿图]` 这种不合法正则，不能被当成正则塞进 new RegExp 崩掉
  const dir = await mkdtemp(join(tmpdir(), 'pf-domains-re-'))
  await writeFile(
    join(dir, 'risky.json'),
    JSON.stringify({
      id: 'risky',
      name: '带特殊字符',
      keywords: ['设计[稿图', 'a+b(c'],
      deliverables: ['稿子'],
    }),
  )
  const loaded = await loadUserDomains(readdir, readFile, dir)
  const resolved = resolveDomain('auto', '给我设计[稿图 一份', loaded.domains)
  return { ok: loaded.problems.length === 0 && resolved.domain.id === 'risky', detail: resolved.domain.id }
})

check('没配目录时安静返回空，不报错', async () => {
  const loaded = await loadUserDomains(readdir, readFile, '')
  return { ok: loaded.domains.length === 0 && loaded.problems.length === 0 }
})

// ── 接进插件了没有 ──────────────────────────────────────

const host = sourceText()
const files = sourceFiles()
const pkg = JSON.parse(await readFile(join(LIVE_DIR, 'package.json'), 'utf8').catch(() => '{}'))

check('三阶 prompt 都接上了领域', () => ({
  ok: ['domainPlanNote(domain)', 'domainBuildRules(domain)', 'domainQaChecks(domain)'].every(token =>
    host.includes(token),
  ),
}))

check('领域在函数级，三阶都够得着', () => {
  // 这个坑在 aesthetic 那轮踩过：写进 if (fromStage <= 2) 里就抛 ReferenceError。
  // 拆分后这段在 runner/pipeline.mjs，顺序关系仍要在同一个文件里成立。
  return {
    ok:
      orderHolds(files, 'const domain = picked.domain', 'if (fromStage <= 2) {') &&
      orderHolds(files, 'const domain = picked.domain', 'domainQaChecks(domain)'),
    detail: '声明要早于分支与使用',
  }
})

check('行当记进了 state 与日志', () => ({
  ok:
    host.includes('domain: { id: domain.id, name: domain.name, reason: picked.reason }') &&
    host.includes('行当：${domain.name}'),
}))

check('能查、能切', () => ({
  ok: host.includes("name: 'flow-domain'") && host.includes("领域: 'domain', domain: 'domain'"),
}))

check('打包清单带上了领域模块', () => ({
  ok: Array.isArray(pkg.files) && pkg.files.includes('domains.mjs'),
  detail: JSON.stringify(pkg.files),
}))

for (const item of pending) {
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
  results.push({ label: item.label, ok, detail })
}

let failed = 0
for (const r of results) {
  console.log(`${r.ok ? '✔' : '✖'} ${r.label}${r.ok || r.detail === '' ? '' : `\n   → ${r.detail}`}`)
  if (!r.ok) failed += 1
}
console.log(`\n${results.length - failed}/${results.length} 通过`)
// 单跑这个文件时 run-all 的兜底不在，自己把这一套建的临时目录清掉。
sweepTmpDirs(tmpBefore)
process.exit(failed === 0 ? 0 : 1)
