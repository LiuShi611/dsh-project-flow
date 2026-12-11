/**
 * 本机模型目录：装了哪些 provider、每个下面有哪些模型。只有 LLM 注册表能回答。
 */
import { resolvePriceTable } from '../watchdog.mjs'
import { messageOf } from '../shared/util.mjs'
import { pfState } from '../state/registry.mjs'

export function createModels(ctx) {
  ctx.inject(['clientModules'], modulesCtx => {
    pfState.clientModules = modulesCtx.get('clientModules')
  })

  // 浏览器那半边到底跑到哪一步了，从这边看不见。所以让它反过来打这个宿主路由：
  // apply 跑起来打一次（stage=apply），第一次渲染打一次（stage=render）。
  // 宿主记一笔，/flow-diag 读出来——不用开控制台就能分辨
  // 「bundle 没物化」和「物化了但没渲染」这两件完全不同的事。
  // LLM 注册表：本机装了哪些 provider、每个 provider 下有哪些模型，只有它能回答。
  // 之前客户端把三个模型名写死在代码里——别人的 dsh 里可能一个都没有。
  ctx.inject(['llm'], llmCtx => {
    pfState.llm = llmCtx.get('llm')
  })

  /**
   * 活着的会话表：用它把一个 sessionId 反查成「这个会话在哪个目录」。
   *
   * 必须走 ctx.inject 拿到，不能直接 ctx.get('agents')——Cordis 对没在 inject
   * 里声明的服务是「访问即抛」，外面再包 try/catch 也只会得到 undefined。
   * 之前就是栽在这儿：状态栏只带着 sid 来问目录，宿主这边 quietly 拿不到 agents，
   * 于是每次都回 empty，状态栏整块空着。
   */
  ctx.inject(['agents'], agentsCtx => {
    pfState.agents = agentsCtx.get('agents')
  })

  const listModelCatalog = async () => {
    if (pfState.llm === undefined) return { providers: [], error: 'llm 服务取不到' }
    let providers = []
    try {
      providers = pfState.llm.listProviders() ?? []
    } catch (error) {
      return { providers: [], error: `listProviders 失败：${messageOf(error)}` }
    }
    const groups = []
    for (const provider of providers) {
      try {
        const models = await pfState.llm.listModels(provider.id)
        groups.push({
          id: provider.id,
          name: typeof provider.name === 'string' ? provider.name : provider.id,
          models: (models ?? []).map(model => ({
            id: model.id,
            name: typeof model.name === 'string' && model.name !== '' ? model.name : model.id,
          })),
        })
      } catch {
        // 单个 provider 挂了不该连累整张表，但要让调用方知道它存在过
        groups.push({ id: provider.id, name: provider.id, models: [], failed: true })
      }
    }
    return { providers: groups.filter(group => group.models.length > 0 || group.failed === true) }
  }

  const unknownModelMessage = async model => {
    if (typeof model !== 'string' || model.trim() === '') return undefined
    const wanted = model.trim()
    const catalog = await listModelCatalog()
    const known = []
    for (const group of catalog.providers ?? []) {
      for (const item of group.models ?? []) {
        if (typeof item.id !== 'string' || item.id === '') continue
        known.push(item.id, `${group.id}/${item.id}`, `${group.id} ${item.id}`)
      }
    }
    if (known.length === 0) return undefined
    const lower = wanted.toLowerCase()
    if (known.some(id => id.toLowerCase() === lower)) return undefined
    const unique = [...new Set(known)]
    return `模型「${wanted}」不在本机可用列表里，没有写入。可用的有：\n${unique.map(id => `  ${id}`).join('\n')}`
  }

  const refreshDetectedModels = async () => {
    try {
      const catalog = await listModelCatalog()
      const ids = []
      const seen = new Set()
      for (const group of catalog.providers ?? []) {
        for (const model of group.models ?? []) {
          if (typeof model?.id !== 'string' || model.id === '' || seen.has(model.id)) continue
          seen.add(model.id)
          ids.push(model.id)
        }
      }
      // 一个都没读到时别把上一次的好数据冲掉
      if (ids.length > 0) pfState.detectedModelIds = ids
      return { ids, error: catalog.error }
    } catch (error) {
      return { ids: pfState.detectedModelIds, error: messageOf(error) }
    }
  }

  const priceTableNow = settings => resolvePriceTable(settings.priceTable, pfState.detectedModelIds)

  return { listModelCatalog, unknownModelMessage, refreshDetectedModels, priceTableNow }
}
