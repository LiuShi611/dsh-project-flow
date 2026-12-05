/**
 * 跨模块共享的可变状态。三样东西必须住在这里：
 *
 *  1. 活对象（running / panelStops / ...）——复制一份出去就各写各的：
 *     面板看不见运行、停止按钮停不掉。
 *  2. ctx.inject 异步挂上的服务句柄（llm / agents / clientModules）——
 *     值在 apply 之后才有。
 *  3. 本机探测到的模型 id——估价和模型列表都读它。
 *
 * 为什么统一放在一个对象的属性上，而不是各导各的：ES 模块的导入绑定
 * 是单向快照，`export let x` 在被导入方赋值，导入方读到的还是旧值。
 * 放在对象属性上就只有一处可写，读写天然一致。
 *
 * 为什么叫 pfState：原文里大量函数参数就叫 state（`function statusLine(state)`），
 * 同名会被参数遮蔽，读到的永远是局部那份——那种 bug 不报错，
 * 只表现为「按钮点了没反应」。
 */
export const pfState = {
  /** 正在跑的项目：project → task。并发的门就这一道。 */
  running: new Map(),
  /** 面板发出的停止请求：project → { at, by }。和真实故障分开，不当错误报。 */
  panelStops: new Map(),
  /** 每个工作区根最近一次的面板数据。 */
  lastPanelByRoot: new Map(),
  /** 最近一次全量面板快照。 */
  lastPanelReport: null,
  /** 全量快照（面板内部用）。 */
  lastPanelFull: null,
  /** 本机探测到的模型 id。 */
  detectedModelIds: [],
  /** 意图门控读的就绪度，按 agent 分开。WeakMap 不拖住 agent。 */
  readinessByAgent: new WeakMap(),
  /** 浏览器那半边回连的记录，最多留 80 条。 */
  clientHits: [],
  /** ctx.inject 之后才有值的服务句柄。 */
  llm: undefined,
  agents: undefined,
  clientModules: undefined,
}

