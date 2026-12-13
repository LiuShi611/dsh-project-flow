/**
 * Project flow: four-stage gated delivery with one status light.
 *
 * 这个文件只做三件事：**装配**、**再导出**、**告诉宿主我是谁**。
 *
 * 上一版这里住着 8654 行：工具注册、状态机、回滚、快照、配置、HTTP 路由、
 * 价格统计、审美、领域、状态栏、恢复逻辑全挤在一个文件里。改回滚很容易
 * 碰到状态栏，改状态栏也可能碰到执行器。所以按职责拆成了这些目录：
 *
 *   shared/       常量、小工具、工具定义装配（没有业务含义）
 *   state/        跨模块共享的活对象与服务句柄
 *   config/       配置解析（patch 值 + JSON 覆盖文件）
 *   persistence/  state.json、四份产物、日志、锁、自愈
 *   snapshot/     快照仓（独立 git 树）
 *   rollback/     补丁台账与按台账回滚
 *   checks/       判据执行、断言判定
 *   issues/       问题闭环
 *   runner/       单阶执行、三段流水；runner/tools/ 下每个工具一个文件
 *   prompts/      三个子会话看到的提示词
 *   workspace/    路径门控、状态栏数据、续跑、模型目录
 *   pricing/      估价
 *   http/         给状态栏的只读路由
 *   commands/     斜杠命令、把指令送到模型
 *   ui/           注入给模型的系统提示
 *
 * 分层规则：下层不 import 上层。shared 谁都能用，ui/http/commands 在最上面。
 *
 * @module dsh-project-flow
 */

/**
 * Copyright © 2026 刘适 (Liu Shi). All rights reserved.
 * dsh-project-flow 由刘适开发与维护。
 *
 * 许可：PolyForm Small Business License 1.0.0。小公司（100 人以下且上一财年收入低于
 * 100 万美元）与个人的商业使用无需授权；超过规模需商业授权。完整条款见包根目录 LICENSE，
 * 授权流程见 docs/COMMERCIAL.md。
 */
import { configure, settingsOf } from './config/settings.mjs'
import { createTools, registerTools } from './runner/tools.mjs'
import { createPipeline } from './runner/pipeline.mjs'
import { createModels } from './workspace/models.mjs'
import { createRoutes } from './http/routes.mjs'
import { createActions } from './http/actions.mjs'
import { createSlash } from './commands/slash.mjs'
import { createPrompt } from './ui/prompt.mjs'
import { bindHostLogger, createLogger } from './shared/logger.mjs'
import { resetHostHandles } from './state/registry.mjs'

const pluginLog = createLogger('plugin')

/** Shown by project_models, /flow-models, and every plugin surface that reports identity. */
// Config 单独住在 config/schema.mjs：它是唯一依赖 @deepseek-ai/schemastery
// 的地方。按可选 peer 语义条件加载：装了 DSH/schemastery 时照常导出，
// 没装时只保留 Config 为 undefined，不把整颗纯引擎拉崩。
let Config
try {
  ;({ Config } = await import('./config/schema.mjs'))
} catch (error) {
  const missingOptionalPeer =
    error?.code === 'ERR_MODULE_NOT_FOUND' && String(error?.message ?? '').includes('@deepseek-ai/schemastery')
  if (!missingOptionalPeer) throw error
}
export { Config }
export { COPYRIGHT, LICENSE_NOTICE } from './shared/constants.mjs'

export const name = 'project-flow'

/**
 * Only the three capabilities the tools cannot work without.
 *
 * `commands` is deliberately absent: cordis has no optional-injection
 * semantics, so listing a service here means the plugin stays inactive until
 * that service exists. Slash commands are a convenience layer, and they are
 * already probed at runtime with `ctx.get('commands')`, so a host without the
 * commands service still gets all ten tools and the system-prompt section.
 */
export const inject = ['tools', 'subagents', 'systemPrompt']

/**
 * 装配。
 *
 * 顺序有讲究：配置先装（后面每个工厂读 settingsOf），模型目录第二
 * （工具要用它解析模型名），流水第三（工具要用它跑三段），工具最后建
 * （它把上面几样收进来）。注册在全都建好之后——注册之前谁都不该跑。
 */
export function apply(ctx, config) {
  bindHostLogger(typeof ctx?.get === 'function' ? ctx.get('logger') : undefined)
  configure(config)

  // 建工厂的顺序 = 依赖方向：先有模型目录，才有流水和工具；
  // 有了工具，斜杠命令才能调 executeRun。
  const models = createModels(ctx)
  const pipeline = createPipeline(ctx)
  const tools = createTools(ctx, {
    ...models,
    runPipeline: pipeline.runPipeline,
  })

  // 注册。
  //
  // ctx.effect 的返回值是卸载函数，要自己留着并在最后挨个调；
  // ctx.inject 不是——它由宿主管理生命周期（服务消失时自动拆），
  // 返回 undefined。把它当清理函数调用会拿到「不是函数」，所以只调 effect 那些。
  const cleanupTools = registerTools(ctx, tools)
  createRoutes(ctx, models)
  // 面板按钮的静默通道。必须排在 createSlash 之后：它要读 pfState.commands，
  // 那个句柄在 createSlash 里装上。顺序反了不报错，只是每次点击都退回
  // 命令服务那条路——也就是又往对话里写一行，问题原样回来。
  createSlash(ctx, {
    ...models,
    executeRun: tools.executeRun,
    snapshotsTool: tools.snapshotsTool,
  })
  createActions(ctx)
  createPrompt(ctx)

  ctx.effect(() => () => {
    cleanupTools()
    resetHostHandles()
  })

  // 插件一装好就把本机模型探一遍：第一次估价时就有数，不用等用户点开面板。
  // 不 await——探测失败也不该拖慢插件启动。
  // 探完顺手核一遍配置里的三阶模型：名字写了本机没有，别等到实施段才炸。
  void models
    .refreshDetectedModels()
    .then(() => warnMissingStageModels(ctx, models))
    .catch(() => undefined)
}

/**
 * 启动时核一遍四阶模型名。
 *
 * 以前是试错式：配置的模型不存在 → 规划段报错 → 回退继承主对话 → 再不存在才
 * 跑到实施段炸。用户换台机器、三个模型一个都没有，得连撞三次才知道。
 * 这里一次报全，并写清后果：不会卡死，但行为和配的不一样。
 */
async function warnMissingStageModels(ctx, models) {
  const settings = settingsOf()
  const wanted = [
    ['规划', settings.planModel],
    ['实施', settings.buildModel],
    ['质检', settings.checkModel],
  ]
  const problems = []
  for (const [stage, name] of wanted) {
    if (typeof name !== 'string' || name.trim() === '') continue
    let why
    try {
      why = await models.unknownModelMessage(name)
    } catch {
      why = undefined
    }
    if (why !== undefined) problems.push(`${stage} ${name}：${why}`)
  }
  if (problems.length === 0) return
  const text = [
    '配置里的模型本机对不上。跑起来会逐阶回退（配置 → 继承主对话 → 内置 spawn），不会卡死，',
    '但三个阶段用的可能都不是你配的那个：',
    ...problems.map(item => `- ${item}`),
  ].join('\n')
  const logger = typeof ctx?.get === 'function' ? ctx.get('logger') : undefined
  if (typeof logger?.warn === 'function') logger.warn(text)
  else pluginLog.warn(text)
}

// ── 再导出：纯引擎导出统一收口到 core.mjs，对外接口一个字都不变 ──
export * from './core.mjs'
