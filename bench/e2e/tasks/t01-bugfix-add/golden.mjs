/**
 * 黄金判据：这个任务最终产物对不对。
 *
 * 它不看谁做的、模型说了什么，只 import 最终文件然后验行为。
 * 所以它必须独立于 task.json 里的 check —— 那条是被测对象的一部分，
 * 拿它判分等于让考生自己出题。
 *
 * 注意 import 要按 cwd 解析。这个文件住在 tasks/<名字>/ 下，而工作目录是
 * 另外造的：写成 `import('./calc.mjs')` 会去 tasks/ 里找，找不到就当失败——
 * 那验的是 golden 自己的位置，不是产物。
 */
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

const problems = []

let add
try {
  ({ add } = await import(pathToFileURL(resolve(process.cwd(), 'calc.mjs')).href))
} catch (error) {
  problems.push(`import calc.mjs 失败：${error.message}`)
}

if (add !== undefined) {
  if (typeof add !== 'function') {
    problems.push(`add 不是函数，是 ${typeof add}`)
  } else {
    if (add(2, 3) !== 5) problems.push(`add(2, 3) = ${add(2, 3)}，应为 5`)
    if (add(-1, 1) !== 0) problems.push(`add(-1, 1) = ${add(-1, 1)}，应为 0`)
    if (add(0, 0) !== 0) problems.push(`add(0, 0) = ${add(0, 0)}，应为 0`)
    if (add.length !== 2) problems.push(`add 接受 ${add.length} 个参数，应为 2`)
  }
}

if (problems.length > 0) {
  console.error(problems.join('\n'))
  process.exit(1)
}
console.log('golden ok')