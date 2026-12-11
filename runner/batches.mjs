/**
 * 分批实施：把「一口气改 30 个文件」拆成几个能各自验收的小批。
 *
 * 为什么要有这个
 * ──────────────
 * 一次改动铺到十几个文件时，实施段那一个子会话会同时承担三件事：记住全部改动、
 * 全部写对、再自己判断全对。任何一处错，整轮返工从第一个文件重来——上一批做对
 * 的东西也跟着被推翻。分批把「错了」的代价限制在一批之内。
 *
 * 但分批本身不是免费的：每批一次子会话、一次局部验收，调度上也更容易乱。
 * 所以只有**预计改动的文件数超过阈值**时才分，没超过就退回单批，行为与
 * 以前一模一样。这条退化路径是刻意留的，别删：小活分三批只会更慢。
 *
 * 一批长什么样
 * ────────────
 * `{ id, files, verify }`——一批改哪些文件、这批单独怎么验。
 * `verify` 是这一批自己的判据（退出码 0 才算这批过了），跟第 4 阶的全量
 * `checks` 不是一回事：它是「这批没把自己改坏」的最小确认。
 */

/** 一批最少要有一个文件，最多也就在这儿收一下——再多就是没分好。 */
const MAX_BATCHES = 12

/**
 * 把规划段给的 `batches` 收拾成能用的形状。
 *
 * 规划段是模型写的，`batches` 可能缺、可能是字符串、可能把同一个文件塞进
 * 三批。这些都不该让整轮崩掉，也不该被悄悄当成「分好了」——收拾不了就返回
 * 空数组，调用方按单批走。**宁可退化，不可硬用**：一份错的分批清单会让
 * 文件被重复实施，比不分更糟。
 */
export function planBatches(raw, options = {}) {
  const files = Array.isArray(options.files) ? options.files : []
  const threshold = Number.isInteger(options.threshold) ? options.threshold : files.length + 1
  const problems = []
  // 文件数没到阈值：不分。这一句就是「小活行为不变」的全部。
  if (files.length <= threshold) {
    return { batches: [], problems, reason: `预计改动 ${files.length} 个文件，未超过阈值 ${threshold}，按单批跑` }
  }
  if (Array.isArray(raw) !== true) {
    return {
      batches: [],
      problems: ['规划段没给出分批清单'],
      reason: `预计改动 ${files.length} 个文件，超过阈值 ${threshold}，但规划段没给分批清单，只能按单批跑`,
    }
  }
  const known = new Set(files)
  const seen = new Set()
  const batches = []
  for (const item of raw) {
    if (batches.length >= MAX_BATCHES) {
      problems.push(`分批超过 ${MAX_BATCHES} 批，后面的丢弃`)
      break
    }
    if (item === null || typeof item !== 'object') {
      problems.push('有一条分批不是对象，跳过')
      continue
    }
    const list = Array.isArray(item.files) ? item.files : []
    const picked = []
    for (const path of list) {
      const text = typeof path === 'string' ? path.trim() : ''
      if (text === '') continue
      if (seen.has(text)) {
        problems.push(`${text} 被分进了不止一批，按第一次出现算`)
        continue
      }
      if (known.has(text) !== true) {
        problems.push(`${text} 不在预计改动的文件清单里，忽略`)
        continue
      }
      seen.add(text)
      picked.push(text)
    }
    if (picked.length === 0) continue
    const verify = typeof item.verify === 'string' ? item.verify.trim() : ''
    batches.push({ id: batches.length + 1, files: picked, verify })
  }
  if (batches.length < 2) {
    return {
      batches: [],
      problems,
      reason: `规划段给的 ${Array.isArray(raw) ? raw.length : 0} 条分批里只有 ${batches.length} 条能用，按单批跑`,
    }
  }
  const covered = seen.size
  return {
    batches,
    problems,
    reason: `分 ${batches.length} 批，覆盖 ${covered}/${files.length} 个文件`,
    uncovered: files.filter(path => !seen.has(path)),
  }
}

/**
 * 这一批要给实施段看的那段话。
 *
 * 必须写清「只改这些文件」：不分批时实施段读的是整份任务书，它的注意力本来
 * 就摊在全部改动上；分批之后如果不显式收窄，它会顺手把下一批的活也干了——
 * 那一批再跑一遍就是在改自己刚改过的东西。
 */
export function batchScopeBlock(batch, total) {
  if (batch === undefined) return ''
  const lines = [
    `## 本次只做第 ${batch.id} / ${total} 批`,
    '',
    '只改下面这些文件，别的文件一个都不要动——剩下的批次会在后面的子会话里各自做。',
    '',
    ...batch.files.map(path => `- ${path}`),
  ]
  if (batch.verify !== '') {
    lines.push('', `做完先把这条跑通，退出码必须是 0：`, '', '```', batch.verify, '```')
  }
  return lines.join('\n')
}

/** 台账里的批次号。`-B{n}` 是这一轮的第几批，回滚按它精确到批。 */
export function batchIdOf(project, attemptNo, batch) {
  return batch === undefined ? `${project}-R${attemptNo}` : `${project}-R${attemptNo}-B${batch.id}`
}

/**
 * 一批太大就劈成两半。
 *
 * 只在**真的撞上上下文超限**时用（见 Batch 08）。劈法是无脑对半分文件，
 * 不做「按依赖关系切」这种聪明事：那需要读懂代码，读懂了就不用分批了。
 * 单文件还超限，说明一个文件的活就塞不进上下文，只能交人。
 */
export function splitBatch(batch) {
  if (batch === undefined || batch.files.length < 2) return undefined
  const half = Math.ceil(batch.files.length / 2)
  const base = String(batch.id).replace(/[a-z]$/u, '')
  return [
    { id: `${base}a`, files: batch.files.slice(0, half), verify: batch.verify, splitOf: batch.id },
    { id: `${base}b`, files: batch.files.slice(half), verify: batch.verify, splitOf: batch.id },
  ]
}
