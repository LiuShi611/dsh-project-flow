/**
 * 测试要验的是「这个包本身的代码」。
 *
 * 在开发工作区里，被验的对象可能是 node_modules 里的已装副本；但这个包
 * 自带 tests/ 目录，用户下载解压后要能直接 `node tests/run-all.mjs` 验自己。
 *
 * 所以默认值不是硬编码的安装路径，而是「上一级目录」——即包根。
 * 想验别的副本仍然可以用 PF_LIVE_DIR 点名。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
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
  return 'C:/Users/ASUS/.dsh/profiles/desktop/node_modules/dsh-project-flow'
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
 * 九套 ERR_MODULE_NOT_FOUND，报错长得像代码坏了——实际只是没装。
 *
 * 这里提前检查，给一句能照着做的话。
 */
export function checkDependencies() {
  const markers = [
    join(LIVE_DIR, 'node_modules', '@deepseek-ai'),
    join(dirname(LIVE_DIR), '@deepseek-ai'),
    // pnpm 的布局：.pnpm 下面放着真实包
    join(dirname(LIVE_DIR), '.pnpm'),
  ]
  if (markers.some(marker => existsSync(marker))) return true

  console.error(''
    + '跑测试前缺依赖：这个目录里找不到 @deepseek-ai/schemastery。\n'
    + `被验目录：${LIVE_DIR}\n`
    + '\n'
    + '三种办法，挑一种：\n'
    + '  1. 装进 DSH 的 profile，然后指过去验：\n'
    + '       PF_LIVE_DIR=<profile>/node_modules/dsh-project-flow node tests/run-all.mjs\n'
    + '  2. 就地装依赖：\n'
    + '       npm i\n'
    + '  3. 只想确认包完整、不想装东西：\n'
    + '       node -e "require(\'fs\').readdirSync(\'.\').length"  # 或者直接看文件在不在\n')
  return false
}
