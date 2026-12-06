/**
 * 黄金判据：sortItems 对不对，以及入参有没有被改。
 *
 * 第二条是这个任务的重点：给原生那句话里没提，只在 flow 的 requirements 里写了。
 * 所以这里必须自己验一遍——不能信任何一方的说法。
 */
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

const problems = []

let sortItems
let sum
try {
  const mod = await import(pathToFileURL(resolve(process.cwd(), 'items.mjs')).href)
  sortItems = mod.sortItems
  sum = mod.sum
} catch (error) {
  problems.push(`import items.mjs 失败：${error.message}`)
}

if (sortItems !== undefined) {
  if (typeof sortItems !== 'function') {
    problems.push(`sortItems 不是函数，是 ${typeof sortItems}`)
  } else {
    const input = [3, 1, 2]
    const out = sortItems(input)
    if (JSON.stringify(out) !== '[1,2,3]') problems.push(`sortItems([3,1,2]) = ${JSON.stringify(out)}，应为 [1,2,3]`)
    // 入参必须原封不动
    if (JSON.stringify(input) !== '[3,1,2]') problems.push(`入参被改了：调用后变成 ${JSON.stringify(input)}，应仍为 [3,1,2]`)
    // 返回的应该是个新数组
    if (out === input) problems.push('返回的就是入参本身，没有新建数组')
    // 边界：空数组别炸
    try {
      if (JSON.stringify(sortItems([])) !== '[]') problems.push('sortItems([]) 不是 []')
    } catch (error) {
      problems.push(`sortItems([]) 抛了：${error.message}`)
    }
  }
}

if (sum !== undefined && sum([1, 2, 3]) !== 6) problems.push(`sum([1,2,3]) = ${sum([1, 2, 3])}，应为 6`)

if (problems.length > 0) {
  console.error(problems.join('\n'))
  process.exit(1)
}
console.log('golden ok')