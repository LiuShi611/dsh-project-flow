#!/usr/bin/env node
/**
 * `npm run typecheck` 的自洽实现。
 *
 * 问题：`types/` 和 `tsconfig.json` 不进发布包（它们在 `files` 里没有，
 * 而且 `tsconfig.json` 还是 scripts/check-pack.mjs 的禁项），但 package.json
 * 里的 `typecheck` 脚本随包一起发布。装上这个包的人跑 `npm run typecheck`
 * 只会得到 `tsc` 不存在或者一堆莫名奇妙的类型错误——**门禁在发布之后必然失败**，
 * 而失败的原因跟他的代码无关。
 *
 * 两种修法：把 types/ 打进包，或者承认「typecheck 是源码仓库的门禁」。
 * 选后者——理由不是省事：
 *
 *   · `types/` 里是两个手写的 `.d.ts`（client 的 react 存根、domain 的形状），
 *     它们的读者是 `tsc --noEmit`，不是装包的人。包对外只暴露 `index.js`、
 *     `core.mjs`、`client.js` 三个入口，没有一个走 `.d.ts`。
 *   · 把 `tsconfig.json` 打进包还会撞上 check-pack 的禁项——那份禁项是有理由的：
 *     工程门禁配置对装包的人没用，留在包里只会让人以为要跑它。
 *
 * 所以这个脚本做一件简单的事：**先看自己在哪**。
 *   源码仓库（有 tsconfig.json + types/ + 装了 typescript）→ 真跑 tsc。
 *   装好的包（缺任何一样）→ 说清为什么没有可查的东西，退出 0。
 *
 * 退出 0 不算「放水」：没有东西可查不等于查了没过。真正要拦的是源码仓库里
 * tsc 报错，那一条照旧 exit 1。
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

function missing(rel) {
  return !existsSync(join(ROOT, rel))
}

const absent = [
  ['tsconfig.json', missing('tsconfig.json')],
  ['types/', missing('types')],
  ['node_modules/typescript', missing(join('node_modules', 'typescript'))],
].filter(([, gone]) => gone)

if (absent.length > 0) {
  console.log('typecheck 是源码仓库的门禁，这次不在源码仓库里：')
  for (const [name] of absent) console.log(`  缺 ${name}`)
  console.log('')
  console.log('`types/` 和 `tsconfig.json` 不进发布包（tsconfig.json 还是 check-pack 的禁项），')
  console.log('所以装好的包里没有可查的对象——这不是失败。要跑类型检查请克隆源码仓库：')
  console.log('  git clone https://github.com/LiuShi611/dsh-project-flow && cd dsh-project-flow')
  console.log('  npm i && npm run typecheck')
  process.exit(0)
}

const result = spawnSync(process.execPath, [join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'), '--noEmit'], {
  cwd: ROOT,
  stdio: 'inherit',
  windowsHide: true,
})

if (result.error !== undefined) {
  console.error(`跑不起 tsc：${result.error.message}`)
  process.exit(1)
}

process.exit(result.status ?? 1)
