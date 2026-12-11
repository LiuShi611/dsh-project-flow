/**
 * 把插件的回归语料（bench/run.mjs）接进这一套。
 *
 * 为什么不在 run-all 里直接跑 bench/run.mjs：那个脚本在插件目录里，
 * 而这套测试的 cwd 是 gate 目录。包一层，顺手把它的输出整段带出来——
 * 挂了的时候要看见是哪条语料变了，不是一个光秃秃的退出码。
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { LIVE_DIR } from './paths.mjs'

const bench = join(LIVE_DIR, 'bench', 'run.mjs')
if (!existsSync(bench)) {
  console.log(`找不到 ${bench}`)
  console.log('回归语料要在插件目录里：bench/run.mjs + bench/corpus/')
  process.exit(1)
}

const child = spawn(process.execPath, [bench], {
  cwd: LIVE_DIR,
  stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, PF_LIVE_DIR: LIVE_DIR },
})

let text = ''
child.stdout.on('data', chunk => {
  text += chunk
})
child.stderr.on('data', chunk => {
  text += chunk
})
child.on('close', code => {
  console.log(text.trimEnd())
  process.exit(code === 0 ? 0 : 1)
})
