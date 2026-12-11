/**
 * 把指令真正交到模型手里。宿主的 CommandResult.text 只进界面，不进收件箱。
 */
import { randomUUID } from 'node:crypto'

export async function steerInstruction(agent, text) {
  if (agent === undefined || typeof agent.steer !== 'function') return false
  if (typeof text !== 'string' || text.trim() === '') return false
  const message = await buildUserMessage(text)
  try {
    agent.steer(message)
    return true
  } catch {
    // 宿主在别的地方炸了（比如收件箱已关闭）也算没交出去，让调用方兜底。
    return false
  }
}

export function buildUserMessage(text) {
  creatorPromise ??= (async () => {
    try {
      const llm = await import('@deepseek-ai/dsh-llm')
      return typeof llm?.createUserMessage === 'function' ? llm.createUserMessage : null
    } catch {
      // 没装、路径变了、导出改了——都走手搓那份
      return null
    }
  })()
  return creatorPromise.then(createUserMessage =>
    createUserMessage === null
      ? {
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text }],
          source: { kind: 'user' },
        }
      : createUserMessage({
          content: [{ type: 'text', text }],
          source: { kind: 'user' },
        }),
  )
}

export let creatorPromise
