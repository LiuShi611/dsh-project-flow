/**
 * 测试要验的是「这个包本身的代码」。
 *
 * 在开发工作区里，被验的对象可能是 node_modules 里的已装副本；但这个包
 * 自带 tests/ 目录，用户下载解压后要能直接 `node tests/run-all.mjs` 验自己。
 *
 * 所以默认值不是硬编码的安装路径，而是「上一级目录」——即包根。
 * 想验别的副本仍然可以用 PF_LIVE_DIR 点名。
 */
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, dirname } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

export const HERE = dirname(fileURLToPath(import.meta.url))

/**
 * 被验的插件目录。
 *
 * 优先级：
 *   1. PF_LIVE_DIR 环境变量（指到别处，比如已装的副本）
 *   2. tests/ 的上一级 —— 也就是这个包自己
 *   3. 本机默认安装位置（万一有人把 tests 单独拷出去跑）
 */
export const LIVE_DIR = (() => {
  const explicit = process.env.PF_LIVE_DIR
  if (explicit !== undefined && explicit.trim() !== '') return explicit.trim()
  const parent = dirname(HERE)
  // 包根里应该有 index.js；有就认它
  if (existsSync(join(parent, 'index.js'))) return parent
  // 兜底：本机 DSH profile 里装的那份。用 homedir() 拼，不要写死用户名——
  // 别人 fork 下来跑测试时那个路径一定不存在，而报错会指向一个莫名其妙的
  // 文件夹，看不出是「没指 PF_LIVE_DIR」。
  return join(homedir(), '.dsh', 'profiles', 'desktop', 'node_modules', 'dsh-project-flow')
})()

/**
 * 插件源码的全部分子，拼成一段。
 *
 * 有几种测试验的不是「函数怎么算」，而是「代码里确实写了这行」——
 * 比如「project_run 要收 forbidden 参数」「实施段要贴契约」。
 * 以前这些断言直接扫 index.js。
 *
 * 拆分之后这些代码分散到 runner/tools.mjs、runner/pipeline.mjs 等文件里，
 * 只扫 index.js 必然找不到。所以改成扫整棵树：断言想验的是「这件事在代码里
 * 做了」，至于做在哪个文件里，不该是断言的一部分。
 *
 * 只收 .mjs / .js，排除 tests、_tools、node_modules、bench——那些不是产品代码。
 */
export function sourceText() {
  return Object.values(sourceFiles()).join('\n')
}

/**
 * 按文件分开的源码：文件名 → 内容。
 *
 * 有些断言验的是「A 出现在 B 之前」——比如「审美判定在函数级、写在那个
 * if 分支之前」。这种顺序在同一个文件里是有意义的；把所有文件拼成一段
 * 之后，文件之间的先后就成了拼接顺序，断言测到的是拼接器怎么写，
 * 不是代码怎么写。
 *
 * 所以位置类断言要按文件分组跑：在哪个文件里成立就算成立。
 */
export function sourceFiles() {
  const skip = new Set(['tests', '_tools', 'node_modules', 'bench', 'docs', 'assets', 'locale', '_trial'])
  const out = {}
  const walk = dir => {
    let items
    try {
      items = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const item of items) {
      if (item.name.startsWith('.')) continue
      const full = join(dir, item.name)
      if (item.isDirectory()) {
        if (skip.has(item.name)) continue
        walk(full)
        continue
      }
      if (!/\.(mjs|js)$/u.test(item.name)) continue
      // client.js 是浏览器半边，和 Host 逻辑不是一回事
      if (item.name === 'client.js') continue
      out[full.slice(LIVE_DIR.length + 1).replace(/\\/gu, '/')] = readFileSync(full, 'utf8')
    }
  }
  walk(LIVE_DIR)
  return out
}

/**
 * 位置类断言：在某个文件里「a 在 b 之前」就算成立。
 *
 * 三个都不存在也返回 false——那说明这行代码没了，不是顺序问题。
 */
export function orderHolds(files, before, after) {
  for (const text of Object.values(files)) {
    const a = text.indexOf(before)
    const b = text.indexOf(after)
    if (a !== -1 && b !== -1 && a < b) return true
  }
  return false
}

/**
 * 临时产物目录。放跑测试时的中间文件，不放被验的对象。
 *
 * 以前是 join(HERE, '_trial')——建在 tests/ 里，而 tests/ 随包发布，
 * 跑一次测试就在包目录里留下 _trial/。改成系统临时目录。
 */
export const TRIAL = join(tmpdir(), 'pf-trial')

/**
 * 测试自己在系统临时目录里建的目录，跑完要清干净。
 *
 * 为什么要有这一层：53 个测试文件里用了 163 处 `mkdtemp`，而 `rm(` 只有 140 处。
 * 差额不是抽象的「可能漏」——2026-12-14 查过一次，`%TEMP%` 下堆了 2651 个
 * `pf-*` 目录（约 5.7 MB），最早的可追溯到 12-11。跑一次全量就多几十个，
 * 谁也不会天天去翻临时目录，于是它只会一直涨。
 *
 * 为什么放在这里而不是逐个补 `finally`：补 `finally` 靠人盯着，今天补完
 * 明天加一套新测试照样漏；而且有些断言是「中途 return」的写法（`checkAsync`
 * 里直接 return 结果），`finally` 根本挂不上去。兜底层加一次就永久生效。
 *
 * 认这些目录的办法是前缀：本项目所有测试建的临时目录都以 `pf-` 开头
 * （`pf-aesflow-home-xxx`、`pf-domains-xxx` …），并且带一个随机后缀。
 * 只删**这一套新冒出来的**那批，不删别人（并发跑的另一套、上一套没来得及清的）
 * ——按快照做差集，不做「一把扫掉 `%TEMP%` 下所有 `pf-*`」这种会误伤的清理。
 *
 * 有个例外要尊重：少数测试是**故意留脏现场**验自愈的（工作区里的残留锁、
 * 半截 state.json）。那种残留不在系统临时目录里，而在它自己的 mkdtemp 目录
 * 里，属于这一层该清的东西——验完自愈结论已经拿到了，留着没有意义。
 */
export function tmpDirNames() {
  try {
    return new Set(readdirSync(tmpdir()))
  } catch {
    return new Set()
  }
}

/**
 * 删掉 `before` 之后新冒出来的临时目录，返回删了几个。
 *
 * 失败一律吞掉：清理是收尾动作，不能因为它把一套本来通过的测试弄红。
 * （Windows 上偶发 EBUSY——测试进程刚退出、文件句柄还没释放。）
 */
export function sweepTmpDirs(before) {
  const seen = before ?? new Set()
  let removed = 0
  let names
  try {
    names = readdirSync(tmpdir())
  } catch {
    return 0
  }
  for (const name of names) {
    if (seen.has(name)) continue
    if (!name.startsWith('pf-')) continue
    const full = join(tmpdir(), name)
    try {
      rmSync(full, { recursive: true, force: true })
      removed += 1
    } catch {
      // 见上：清不掉不是测试失败
    }
  }
  return removed
}

/** 被验的 index.js 绝对路径。 */
export function targetIndex() {
  const explicit = process.env.PF_TARGET
  if (explicit !== undefined && explicit.trim() !== '') return explicit
  return join(LIVE_DIR, 'index.js')
}

/** 被验的 index.js 所在目录，同目录的模块也从这里找。 */
export function targetDir() {
  return dirname(targetIndex())
}

/** 同名模块在「被验目录」里的路径。 */
export function sibling(name) {
  return join(targetDir(), name)
}

/** 找不到就直接报清楚，别让后面的断言跑在不存在的对象上。 */
export function requireTarget() {
  const path = targetIndex()
  if (!existsSync(path)) {
    console.error(`找不到被验的 index.js：${path}`)
    console.error('用 PF_LIVE_DIR 指定插件目录，或先确认包解压完整。')
    process.exit(1)
  }
  return path
}

/**
 * 跑测试之前先确认依赖装好了。
 *
 * 解压一个 tgz 不等于装好了：`index.js` 会 import `@deepseek-ai/schemastery`，
 * 那是 peer 依赖，由宿主（DSH）或 `npm i` 提供。直接解压后跑测试会得到
 * 一堆 ERR_MODULE_NOT_FOUND，报错长得像代码坏了——实际只是没装。
 *
 * 早先这里是看 `node_modules/@deepseek-ai` 目录在不在。那是个近似：
 * 父目录里有别的包、或者 pnpm 的软链拓扑不一样，都会被误判成「装了」，
 * 然后真正的报错还是在二十套测试里各炸一次。现在直接按 Node 的解析规则
 * 试着 resolve 一次——能解析出来才算装了。
 */
export function dependencyPath() {
  try {
    const require = createRequire(join(LIVE_DIR, 'index.js'))
    return require.resolve('@deepseek-ai/schemastery')
  } catch {
    return ''
  }
}

export function checkDependencies() {
  if (dependencyPath() !== '') return true

  console.error(
    '' +
      '跑测试前缺依赖：从被验目录解析不到 @deepseek-ai/schemastery。\n' +
      `被验目录：${LIVE_DIR}\n` +
      '\n' +
      '三种办法，挑一种：\n' +
      '  1. 就地装依赖（在包根，也就是 package.json 所在那一层）：\n' +
      '       npm i\n' +
      '  2. 已经装进 DSH 的 profile 了，就指过去验：\n' +
      '       PF_LIVE_DIR=<profile>/node_modules/dsh-project-flow node tests/run-all.mjs\n' +
      '  3. 只想确认包没缺文件，不想装东西：\n' +
      "       node -e \"console.log(require('fs').readdirSync('.').join(' '))\"\n",
  )
  return false
}

/**
 * 这一套验的是不是「源码仓库」而不是「发布包」。
 *
 * 有些门禁对象**只存在于源码仓库**，从来不发到包里：
 *
 *   - `tsconfig.json` / `types/`：`check-pack.mjs` 明确禁止它们进包（工程门禁
 *     配置对装包的人没意义），所以包里没有；
 *   - `scripts/check-arch.mjs`：`files` 里只收 `typecheck.mjs` 和 `soak.mjs`，
 *     架构扫描脚本不进包；
 *   - `docs/KNOWN_ISSUES.md` 的大函数表：它记的是源码仓库里的函数体量。
 *
 * 这些断言在包里必然失败——不是代码坏了，是**验的对象不在这儿**。
 * 但包又是自带 `tests/` 的，用户解压后应该能 `node tests/run-all.mjs` 验自己，
 * 所以不能靠「包里不跑这几套」来回避，那样 README 说的「包里和仓库里
 * 跑出来是同一份」就成了空话。
 *
 * 判据不能是 `existsSync('tsconfig.json')` 这种单点——换个缺文件就漏了。
 * 这里看的是「源码仓库专属的那组东西」在不在齐：齐了才算源码仓库。
 *
 * 注意这不是「跳过验证」：判断本身是断言的一部分，两套走哪条路都要有明确
 * 交代（见 `tests/pack-types.test.mjs` 里那条「包里这几套会自己降级而不是红」）。
 */
export function isSourceCheckout() {
  const sourceOnly = ['tsconfig.json', join('types', 'host.d.ts'), join('docs', 'KNOWN_ISSUES.md')]
  return sourceOnly.every(rel => existsSync(join(LIVE_DIR, rel)))
}
