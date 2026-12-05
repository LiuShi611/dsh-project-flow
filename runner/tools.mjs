/**
 * 十个工具的装配层。
 *
 * 每个工具的定义住在本目录下的一个文件里——改 project_run 的参数只动
 * `run.mjs`，不用在 1300 行里滚。这里只做三件事：按依赖顺序建、收进一个
 * 对象、导出去。
 *
 * 建的顺序有依赖：executeRun 先建（run 和 resume 都要调它），
 * 然后才是十个工具。
 *
 * 正文一个字都没改，都是从原 tools.mjs 里按行区间整段搬的，
 * 每个文件的开头注明了搬自哪几行。
 */
import { createExecuteRun } from './tools/execute-run.mjs'
import { create as createRun } from './tools/run.mjs'
import { create as createResume } from './tools/resume.mjs'
import { create as createDoctor } from './tools/doctor.mjs'
import { create as createSnapshots } from './tools/snapshots.mjs'
import { create as createRollback } from './tools/rollback.mjs'
import { create as createEstimate } from './tools/estimate.mjs'
import { create as createDecorateCost } from './tools/decorate-cost.mjs'
import { create as createContext } from './tools/context.mjs'
import { create as createStatus } from './tools/status.mjs'
import { create as createModels } from './tools/models.mjs'
import { create as createSet } from './tools/set.mjs'
import { settingsOf } from '../config/settings.mjs'
import { lastReadinessOf } from '../workspace/paths.mjs'
import { guardToolCall } from '../gate.mjs'

/**
 * @param ctx 宿主上下文
 * @param rt  { runPipeline, priceTableNow, unknownModelMessage } 之类跨模块的服务
 */
export function createTools(ctx, rt) {
  const executeRun = createExecuteRun(ctx, rt)
  const decorateCost = createDecorateCost(ctx, rt)

  return {
    executeRun,
    runTool: createRun(ctx, { ...rt, executeRun, decorateCost }),
    resumeTool: createResume(ctx, { ...rt, executeRun }),
    doctorTool: createDoctor(ctx, rt),
    snapshotsTool: createSnapshots(ctx, rt),
    rollbackTool: createRollback(ctx, rt),
    estimateTool: createEstimate(ctx, rt),
    contextTool: createContext(ctx, rt),
    statusTool: createStatus(ctx, rt),
    modelsTool: createModels(ctx, rt),
    setTool: createSet(ctx, rt),
  }
}

/**
 * 注册十个工具，外加可选的意图门控。
 *
 * 返回值是清理函数：宿主重载插件时会调它，十个工具一起摘掉。
 * 门控默认不注册——装上就该能用，不该先被一道门拦住；
 * 要开就在配置里写 intentGate: 'enforce'。
 */
export function registerTools(ctx, tools) {
  return ctx.effect(() => {
    const offs = [
      tools.runTool,
      tools.resumeTool,
      tools.doctorTool,
      tools.snapshotsTool,
      tools.rollbackTool,
      tools.statusTool,
      tools.contextTool,
      tools.estimateTool,
      tools.modelsTool,
      tools.setTool,
    ].map(tool => ctx.tools.register(tool))

    // 意图门控的前置拦截。
    //
    // 以前 gate.guardToolCall 写好了却从没接上来：只有 project_run 自己在
    // execute 里检查 intentConfidence，模型想绕过就换个工具（比如先
    // project_rollback 把工作区搅一遍再开跑）。接上之后任何工具调用都会先过这一关。
    const gated = settingsOf().intentGate === 'enforce'
    const offGuard = gated
      ? ctx.tools.guard(exec => {
        const verdict = guardToolCall({ toolName: exec.name, readiness: lastReadinessOf(exec) })
        if (verdict.allow) return undefined
        return { reason: verdict.message }
      })
      : undefined

    return () => {
      for (const off of offs) off()
      if (offGuard !== undefined) offGuard()
    }
  })
}
