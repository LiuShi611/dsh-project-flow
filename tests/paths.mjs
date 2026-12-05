/**
 * 测试要验的是「这个包本身的代码」。
 *
 * 在开发工作区里，被验的对象可能是 node_modules 里的已装副本；但这个包
 * 自带 tests/ 目录，用户下载解压后要能直接 `node tests/run-all.mjs` 验自己。
 *
 * 所以默认值不是硬编码的安装路径，而是「上一级目录」——即包根。
 * 想验别的副本仍然可以用 PF_LIVE_DIR 点名。
 */
import { existsSync } from 'node:fs'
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
