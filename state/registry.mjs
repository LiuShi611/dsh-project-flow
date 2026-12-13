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
  /**
   * 并发名额的占位表：project → 占位 token。
   *
   * 为什么 `running` 之外还要一张表：`running` 是「这一轮真的在跑」，
   * 而它只在 `executeRun` 把 task 立起来之后才有值。从「检查上限」到
   * 「往 running 里塞」之间隔着十几次 await（建目录、读 state、门控），
   * 三步并发就能三次都读到「还没满」然后全部放行。
   *
   * 这张表的读写**没有任何 await**：占名额是同步的一段，放名额在 finally。
   * 于是它才是真闸；`running` 仍然是「在跑」这个事实的来源，两者不合并——
   * 合并会逼着把 task 的创建挪进临界区，而 task 是异步的，挪不进去。
   */
  slots: new Map(),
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
  /** 最近一次写入的就绪度（供无 agent 句柄的面板快照读取）。 */
  lastReadiness: undefined,
  /** 浏览器那半边回连的记录，最多留 80 条。 */
  clientHits: [],
  /** ctx.inject 之后才有值的服务句柄。 */
  llm: undefined,
  agents: undefined,
  clientModules: undefined,
  /**
   * 命令服务句柄。
   *
   * 只给 `/act` 那条静默通道用：面板按钮不该走 `remote.commands.execute`，
   * 那条路每点一次都会往会话日志里追加 `command/run` + `command/done`，
   * 聊天界面把它们当消息渲染出来。这里拿到句柄，直接调命令定义自己的 handler。
   */
  commands: undefined,
}

/**
 * 抢一个并发名额。**同步**，中间没有任何 await。
 *
 * 返回 `{ ok: true, token, release }` 或 `{ ok: false, reason }`。
 * 调用方必须把 `release` 放进 finally——漏了这一个名额就永远回不来。
 *
 * 为什么不用 `running.size` 判上限（RT-026）：那个检查和后面的
 * `running.set` 之间隔着建目录、读 state、门控等十几次 await，
 * 三个项目并发时三次都能读到「未满」，于是上限形同虚设。实测就是这么穿的。
 *
 * 为什么顺带查项目重名：同一个项目跑两路由文件锁管得住（那是真锁），
 * 但两道门都在这儿，一起判反而少一次往返。
 *
 * @param {string} project
 * @param {number} limit 上限，<=0 表示不限
 */
export function acquireSlot(project, limit) {
  if (pfState.slots.has(project) || pfState.running.has(project)) {
    return { ok: false, reason: `项目 ${project} 正在运行，等这一轮结束` }
  }
  const max = Number.isInteger(limit) && limit > 0 ? limit : 0
  if (max > 0 && pfState.slots.size >= max) {
    return { ok: false, reason: `同时只能跑 ${max} 个项目，先等一个跑完` }
  }
  const token = Symbol(project)
  pfState.slots.set(project, token)
  return {
    ok: true,
    token,
    release: () => {
      // 只放自己占的那个：同一项目被别的实例接手时不误删。
      if (pfState.slots.get(project) === token) pfState.slots.delete(project)
    },
  }
}

/**
 * 卸载或重载插件时清理宿主服务句柄与瞬时缓存，避免多实例/热重载串台。
 */
export function resetHostHandles() {
  pfState.llm = undefined
  pfState.agents = undefined
  pfState.clientModules = undefined
  pfState.commands = undefined
  pfState.lastPanelReport = null
  pfState.lastPanelFull = null
  pfState.lastPanelByRoot.clear()
  pfState.clientHits.length = 0
}
