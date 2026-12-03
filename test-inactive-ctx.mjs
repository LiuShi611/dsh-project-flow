/**
 * 复现并验证 2026-11-25 那次「cannot get required service "subagents" in inactive context」。
 *
 * 场景：插件自己的 fiber 被宿主重载销毁，但阶段循环还握着旧的 ctx。
 * 断言：
 *   1. 死的 ctx 读 subagents 会抛 inactive（复现原故障）
 *   2. 同一个 ctx 走 root 能拿到服务
 *   3. subagentsOf() 真的返回可用服务，而不是抛错
 */
import { Context } from 'file:///D:/deepseek（dsh）/resources/app/dsh/node_modules/@deepseek-ai/cordis/lib/index.js'
import { subagentsOf } from './index.js'

const service = { startActivation: () => { throw new Error('fake service should not be started here') } }

const app = new Context()
app.provide('subagents', service)

let captured
const probe = (ctx) => { captured = ctx }
probe.inject = ['subagents']

const fiber = app.plugin(probe)
await fiber
if (captured === undefined) throw new Error('探针插件没有激活，测试前提不成立')

const results = []

// 1. 正常状态：拿得到
results.push(['fiber 活着时 ctx.subagents', (() => {
  try { return captured.subagents === service ? 'ok' : 'ok-but-different-object' } catch (error) { return `抛错：${error.message}` }
})()])

// 2. 卸载插件，模拟宿主重载
await fiber.dispose()

results.push(['fiber 销毁后 ctx.subagents', (() => {
  try { return captured.subagents?.startActivation === undefined ? '拿到但不是服务' : '仍可用（前提变了）' } catch (error) { return `抛错：${error.message}` }
})()])

// 3. root 兜底
results.push(['fiber 销毁后 ctx.root.subagents', (() => {
  try { return captured.root?.subagents?.startActivation === undefined ? '拿到但不是服务' : 'ok' } catch (error) { return `抛错：${error.message}` }
})()])

// 4. 真代码
results.push(['subagentsOf(死 ctx)', (() => {
  try { return subagentsOf(captured) === service ? 'ok（返回服务）' : '返回了别的对象' } catch (error) { return `抛错：${error.message}` }
})()])

// 5. 完全没有 ctx
results.push(['subagentsOf(undefined)', (() => {
  try { return `没抛错：${typeof subagentsOf(undefined)}` } catch (error) { return `抛错：${error.message}` }
})()])

for (const [name, verdict] of results) console.log(`${verdict}\t${name}`)

const reproduced = results[1][1].startsWith('抛错')
const healed = results[3][1].startsWith('ok')
console.log(`\n原故障复现：${reproduced ? '是' : '否'}／修复生效：${healed ? '是' : '否'}`)
process.exitCode = reproduced && healed ? 0 : 1