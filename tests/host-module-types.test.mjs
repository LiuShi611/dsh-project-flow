/**
 * 源码里 import 的第三方包，必须有地方能解析到它。
 *
 * 这一套是 0.16.1 补的，起因是一次「本机全绿、CI 全红」：
 *
 *   `commands/steer.mjs` 里 `await import('@deepseek-ai/dsh-llm')` 是运行时
 *   可选依赖——宿主有就用宿主的，没有就手搓一份兜底，代码完全正确。
 *   但它从来没进 package.json 的任何一个字段，也从来没在 `types/` 里声明。
 *
 *   本机 `node_modules/@deepseek-ai/` 底下碰巧有一整套（DSH profile 铺进来的），
 *   `tsc --noEmit` 顺着 allowJs 摸到 `lib/index.js` 就过了；
 *   CI 干净克隆只有 package.json 写的那四个 devDependency，
 *   同一个 import 就变成 TS2307「Cannot find module」。
 *
 *   于是 0.15.0 和 0.16.0 两版的 CI 静态门禁一直是红的，而本机每次都是绿的。
 *
 * 这条踩的是「绿灯靠环境凑出来」——最难自查的一类，因为本地跑什么都对。
 * 所以判据不能是「tsc 过不过」（那要看环境），得是**静态可见的事实**：
 *
 *   源码 import 的每个包 → 要么能在 package.json 里装上，
 *   要么能在 types/ 里找到一条 declare module。
 *   两者都占不到，就是依赖环境凑，换台机器就红。
 *
 * 顺带盯反向：types/ 里声明了却没人 import 的，是发霉的声明，删掉。
 *
 * 扫描器自身有个坑先踩过了：注释和模板字符串里也常写 `from 'xxx'`，
 * 那是给人看的描述，不是代码。第一版没剥就扫，`scripts/check-arch.mjs`
 * 报错模板里的 `import from '${spec}'` 和 `node -e "require('assert')"`
 * 注释全成了「未声明依赖」。所以下面先把注释与模板字符串剥掉再匹配。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isSourceCheckout } from './paths.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const LIVE_DIR = join(HERE, '..')

/**
 * 这一套验的是「源码仓库里的依赖声明齐不齐」。
 *
 * `tsconfig.json` 和 `types/` 按设计不进发布包（`check-pack.mjs` 明确禁止），
 * 所以包里没有可查的对象。跟 `scripts/typecheck.mjs` 在包里时的口径一致：
 * 没有可查的对象不是失败，但要说明白，而不是悄悄跳过。
 */
const SOURCE_ONLY = '这条要在源码仓库里才有对象可查（包里没有 tsconfig.json / types/），当前是对着发布包跑的'

/** 不参与扫描的目录：第三方、测试、跑测试时留下的产物。 */
const SKIP_DIRS = new Set(['node_modules', '.git', 'soak-reports', 'coverage', 'results'])

/** 只扫源码目录，不扫 tests / bench/e2e 的任务夹具——那里面的 import 是样例。 */
const SOURCE_DIRS = [
  'shared',
  'state',
  'config',
  'persistence',
  'snapshot',
  'rollback',
  'checks',
  'issues',
  'runner',
  'prompts',
  'workspace',
  'pricing',
  'http',
  'commands',
  'ui',
  'host',
  'bin',
  'scripts',
]

function walk(dir, out) {
  let entries
  try {
    entries = readdirSync(dir)
  } catch {
    return
  }
  for (const name of entries) {
    if (SKIP_DIRS.has(name)) continue
    const full = join(dir, name)
    let st
    try {
      st = statSync(full)
    } catch {
      continue
    }
    if (st.isDirectory()) walk(full, out)
    else if (name.endsWith('.mjs') || name.endsWith('.js')) out.push(full)
  }
}

/**
 * 剥掉注释与模板字符串，只留真代码。
 *
 * 顺序有讲究：先剥块注释，再剥行注释，最后剥模板字符串。
 * 反过来会把 `//` 注释里的引号当成字符串开头，一路吃到底。
 * 剥模板字符串时留一对空的反引号，避免把相邻两段粘起来。
 */
function codeOnly(source) {
  let out = ''
  let i = 0
  const n = source.length
  while (i < n) {
    const ch = source[i]
    const next = source[i + 1]
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2)
      i = end === -1 ? n : end + 2
      continue
    }
    if (ch === '/' && next === '/') {
      const end = source.indexOf('\n', i + 2)
      i = end === -1 ? n : end
      continue
    }
    if (ch === '`') {
      // 模板字符串：整段丢掉（里面的 ${...} 也丢——那不是 import 的位置）
      let j = i + 1
      while (j < n && source[j] !== '`') {
        if (source[j] === '\\') j += 2
        else j += 1
      }
      i = j + 1
      out += '``'
      continue
    }
    out += ch
    i += 1
  }
  return out
}

/**
 * 从一份源码里挖出所有裸包名。
 *
 * 三种写法都要认，因为动态 import 恰恰是最容易漏的那种：
 *   import z from '@deepseek-ai/schemastery'
 *   const m = await import('@deepseek-ai/dsh-llm')
 *   const m = require('@deepseek-ai/dsh-llm')
 *
 * 相对路径（./ ../）、URL 协议（file: data: https:）、node: 内置都跳过。
 */
function specifiersOf(source) {
  const code = codeOnly(source)
  const found = new Set()
  const patterns = [
    /\bfrom\s+['"]([^'"]+)['"]/gu,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/gu,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/gu,
  ]
  for (const re of patterns) {
    for (const m of code.matchAll(re)) {
      const spec = m[1]
      if (spec.includes(':')) continue
      if (spec.startsWith('.') || spec.startsWith('/')) continue
      // 取包名：@scope/name 取两段，普通包取第一段
      const parts = spec.split('/')
      found.add(spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0])
    }
  }
  return found
}

/**
 * tsconfig 的 exclude 里那些文件——本机调试用的、不参与门禁的。
 *
 * 包里没有 tsconfig.json（`check-pack.mjs` 明确禁它），这时返回空集：
 * 「一个文件都不排除」。排除清单只影响扫不扫本机调试脚本，不影响判据
 * 本身——少排一个文件最多多扫出一行 import，不会把真问题放过去。
 */
function tsconfigExcludes() {
  let raw
  try {
    raw = readFileSync(join(LIVE_DIR, 'tsconfig.json'), 'utf8')
  } catch {
    return new Set()
  }
  const json = JSON.parse(
    raw
      .split('\n')
      .filter(line => !line.trim().startsWith('//'))
      .join('\n'),
  )
  const set = new Set()
  for (const entry of json.exclude ?? []) {
    if (entry.includes('*')) continue
    set.add(entry.split(sep).join('/'))
  }
  return set
}

/** 源码里真正 import 到的包集合。 */
function importedPackages() {
  const files = []
  for (const dir of SOURCE_DIRS) walk(join(LIVE_DIR, dir), files)
  const excluded = tsconfigExcludes()
  for (const name of readdirSync(LIVE_DIR)) {
    if (!name.endsWith('.mjs') && !name.endsWith('.js')) continue
    if (excluded.has(name)) continue
    files.push(join(LIVE_DIR, name))
  }
  const map = new Map()
  for (const file of files) {
    const source = readFileSync(file, 'utf8')
    for (const spec of specifiersOf(source)) {
      if (!map.has(spec)) map.set(spec, [])
      map.get(spec).push(relative(LIVE_DIR, file).split(sep).join('/'))
    }
  }
  return map
}

/** package.json 里声明过的包——装上就有的那些。 */
function declaredPackages() {
  const pkg = JSON.parse(readFileSync(join(LIVE_DIR, 'package.json'), 'utf8'))
  const set = new Set()
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    for (const name of Object.keys(pkg[field] ?? {})) set.add(name)
  }
  return set
}

/** types/*.d.ts 里 declare module 出来的包——宿主在运行时提供的那些。 */
function declaredModules() {
  const dir = join(LIVE_DIR, 'types')
  const set = new Set()
  let names
  try {
    names = readdirSync(dir)
  } catch {
    return set
  }
  for (const name of names) {
    if (!name.endsWith('.d.ts')) continue
    const source = readFileSync(join(dir, name), 'utf8')
    for (const m of source.matchAll(/declare\s+module\s+['"]([^'"]+)['"]/gu)) set.add(m[1])
  }
  return set
}

test('源码 import 的每个包，要么能装上，要么在 types/ 里声明过', () => {
  // 判据的右半边是「types/ 里有没有声明」。包里压根没有 types/（按设计
  // 不进包），那就没有可对照的声明表——无从判断，说明白而不是判红。
  //
  // 注意这里只放过「整张表都不在」这一种情形。types/ 在、某一条缺，仍然判红。
  if (declaredModules().size === 0 && !existsSync(join(LIVE_DIR, 'types'))) {
    assert.ok(true, SOURCE_ONLY)
    return
  }

  const imported = importedPackages()
  const declared = declaredPackages()
  const modules = declaredModules()

  const orphans = []
  for (const [spec, users] of imported) {
    if (declared.has(spec)) continue
    if (modules.has(spec)) continue
    orphans.push(`${spec}  ← ${users.slice(0, 3).join(', ')}${users.length > 3 ? ` 等 ${users.length} 处` : ''}`)
  }

  assert.deepEqual(
    orphans,
    [],
    [
      '这些包源码里 import 了，但 package.json 没写、types/ 也没声明：',
      ...orphans.map(o => `  ${o}`),
      '',
      '本机过是因为 node_modules 里碰巧有，干净克隆（CI）会 TS2307。',
      '两种改法：真需要就写进 package.json；宿主运行时才有的就在 types/ 里 declare module。',
    ].join('\n'),
  )
})

test('types/ 里没有发霉的声明（声明了却没人 import）', () => {
  // 同上：包里没有 types/，「一条声明都没有」和「声明表不存在」得分开看。
  if (!existsSync(join(LIVE_DIR, 'types'))) {
    assert.ok(true, SOURCE_ONLY)
    return
  }
  const imported = importedPackages()
  const modules = declaredModules()
  const stale = [...modules].filter(name => !imported.has(name))
  assert.deepEqual(stale, [], `types/ 里这些声明没人 import，删掉：${stale.join(', ')}`)
})

test('宿主模块的声明写在 types/host.d.ts 里，跟 react 那份分开', () => {
  if (!isSourceCheckout()) {
    assert.ok(true, SOURCE_ONLY)
    return
  }
  // 分开放的理由是给读的人看：client.d.ts 是浏览器端、host.d.ts 是宿主进程端。
  // 两者混在一起，下次找「这个宿主模块在哪声明」得从头翻。
  const modules = declaredModules()
  const hostSource = readFileSync(join(LIVE_DIR, 'types', 'host.d.ts'), 'utf8')
  const hostDeclared = new Set([...hostSource.matchAll(/declare\s+module\s+['"]([^'"]+)['"]/gu)].map(m => m[1]))

  const hostScoped = [...modules].filter(name => name.startsWith('@deepseek-ai/'))
  for (const name of hostScoped) {
    assert.ok(hostDeclared.has(name), `${name} 声明在别的文件里了，宿主模块统一放 types/host.d.ts`)
  }
})

test('typecheck 的 include 覆盖 types/（否则声明了 tsc 也看不见）', () => {
  if (!isSourceCheckout()) {
    assert.ok(true, SOURCE_ONLY)
    return
  }
  const tsconfig = JSON.parse(
    readFileSync(join(LIVE_DIR, 'tsconfig.json'), 'utf8')
      .split('\n')
      .filter(line => !line.trim().startsWith('//'))
      .join('\n'),
  )
  assert.ok(
    (tsconfig.include ?? []).includes('types/**/*.d.ts'),
    'tsconfig.json 的 include 里没有 types/**/*.d.ts，声明文件白写',
  )
})

test('动态 import 的宿主模块也认得出（这条最容易漏）', () => {
  // 单看这一条：steer.mjs 用的是 await import(...)，不是静态 from。
  // 只扫静态 from 的检查会把它当成「没 import 任何东西」而放过。
  const source = readFileSync(join(LIVE_DIR, 'commands', 'steer.mjs'), 'utf8')
  const specs = specifiersOf(source)
  assert.ok(specs.has('@deepseek-ai/dsh-llm'), '动态 import 没被识别出来，说明扫描器只认静态 from')
})

test('注释和模板字符串里的 from 不算 import（扫描器别被自己的说明文字骗了）', () => {
  const tricky = [
    "/** 比如 import { SCORE_FLOOR } from '../gate.mjs' */",
    "// require('assert') 是常见写法",
    "problems.push(`反向依赖：import from '${spec}'`)",
    "/* 长注释里 from 'left-pad' */",
  ].join('\n')
  const specs = specifiersOf(tricky)
  assert.deepEqual([...specs], [], `这些都不是真 import，却被扫出来了：${[...specs].join(', ')}`)
})
