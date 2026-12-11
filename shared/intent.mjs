/**
 * 意图门控的共享常量：分数门槛、五个盲区维度。
 *
 * 住在这里而不是 gate.mjs，是因为分层规则：`shared/` 谁都能用，但 shared 自己
 * 不依赖任何上层模块。原先 `shared/constants.mjs` 反过来 import 了 `../gate.mjs`
 * 拿这两个值——于是最底层依赖了上层，index.js 开头那段「上层依赖下层、
 * shared/ 谁都不依赖」的声明当场不成立。
 *
 * 现在方向倒过来：常量住 shared，`gate.mjs`（上层）来取它。
 * 数值和文案一个字都没变——它们本来就是「谁都能用的那几个数」。
 */

/** 分数门槛，和插件里原有的 INTENT_CONFIDENCE_FLOOR 对齐。 */
export const SCORE_FLOOR = 95

/**
 * 一条结论最少要几个字（去掉标点空白后算）。
 *
 * 这是为了拦住把「已确认」「OK」「无问题」写进去凑数的——代码判不了
 * 文字有没有营养，但能判它够不够长。6 个字已经是很松的下限，
 * 认真写一句结论随手就超过。
 */
export const MIN_CONCLUSION_LENGTH = 6

/**
 * 「一句空话」的样子：写了字、也够长，但什么信息都没有。
 *
 * 只靠长度卡不住：`已确认没问题` 六个字，正好越过门槛；五个维度全填这一句
 * 就能过门控（红队 RT-011 实测）。而这句结论不带任何关于**这个项目**的信息——
 * 权限归谁、会不会撞车、出错怎么办，一个字都没有。
 *
 * 判据是「除掉了这些套话之后还剩不剩内容」：把「已确认 / 没问题 / 都不需要 /
 * 按常规来」这类词删掉，剩下的字不够 MIN_CONCLUSION_LENGTH 就算空话。
 *
 * 刻意只收最典型的几种套话，不追求穷举：误杀一句真结论（比如「权限：不需要
 * 授权」——那是有信息量的）比漏掉一句空话更让人火大。所以下面这些词只在
 * **整句几乎只由它们构成**时才判空。
 */
const FILLER_PHRASES = [
  /已确认/gu,
  /确认过/gu,
  /已经确认/gu,
  /没问题/gu,
  /都可以/gu,
  /都行/gu,
  /随便/gu,
  /看着办/gu,
  /按常规/gu,
  /按默认/gu,
  /不需要/gu,
  /没有特殊要求/gu,
  /没有遗留问题/gu,
  /都已经/gu,
  /全部确认/gu,
  /这个维度/gu,
  /这一维度/gu,
  /这部分/gu,
  /暂无/gu,
  /无特殊/gu,
  /正常/gu,
  /ok/giu,
  /fine/giu,
  /n\/a/giu,
  /todo/giu,
  /tbd/giu,
]

/**
 * 这句结论除了套话之外还剩不剩内容。
 *
 * @param {string} line
 * @param {{dimensionLabel?: string}} [options] 这一维度的中文名（「权限」「并发」…）。
 *   给了就能判「照抄维度名」那种填充：「权限相关的事情都已经确认过了」。
 * @returns {boolean} true 表示「基本只由套话构成」
 */
export function isFillerConclusion(line, options = {}) {
  const text = typeof line === 'string' ? line : ''
  const stripped = text.replace(/[\s\p{P}]/gu, '')
  if (stripped === '') return true

  // ① 重复字符填充：`aaaaaaaaaaaa`、`。。。。。。`（标点已在上一步剥掉）
  //    判据是「不同字符不超过 2 种」——真结论里不会只有两种字符。
  if (new Set(stripped).size <= 2) return true

  // ② 同一句复制五遍：整句由同一个短句重复构成。
  //    只要有任意一段（>=4 字）在整句里出现了 3 次以上，就判空——
  //    「这个维度我已经全部确认过了没有遗留问题」正是把「我已经全部确认过了」
  //    这类话反复堆出来的，它不是一句结论，是把一句话说了很多遍。
  if (hasRepeatedClause(stripped)) return true

  // ③ 套话与维度名照抄：删掉套话之后，如果剩下的只是那一维的名字，
  //    等于什么都没说。「权限相关的事情都已经确认过了」就是这一类。
  let rest = stripped
  for (const pattern of FILLER_PHRASES) rest = rest.replace(pattern, '')
  const dimension = typeof options.dimensionLabel === 'string' ? options.dimensionLabel : ''
  if (dimension !== '') {
    rest = rest.split(dimension).join('')
    // 「相关」「的事情」「方面」这些是围着维度名打转的填充词
    rest = rest.replace(/相关|的事情|方面|这块|这一块|那方面/gu, '')
  }
  // 剩下的要是只剩人称代词和虚词，那还是空话——「我已经全部了」正好卡在
  // 六字门槛上，可它一个字的信息都没有。
  rest = rest.replace(/[我你他她它们咱们已经全部都是的了呢啊吧呀哦嘛就还也都很比较再又]/gu, '')
  return rest.length < MIN_CONCLUSION_LENGTH
}

/**
 * 这段文字里有没有一段子串重复出现很多次（≥3 次、长度 ≥4）。
 *
 * 用来抓「同一句话复制五遍」这类填充：它不是结论，是把同一句空话说了很多遍。
 * 阈值定在这里是因为真结论里几乎不会出现四字以上片段连着出现三次。
 */
function hasRepeatedClause(text) {
  const source = typeof text === 'string' ? text : ''
  if (source.length < 12) return false
  const counts = new Map()
  for (let size = 4; size <= Math.min(12, Math.floor(source.length / 3)); size += 1) {
    for (let i = 0; i + size <= source.length; i += 1) {
      const piece = source.slice(i, i + size)
      const next = (counts.get(piece) ?? 0) + 1
      if (next >= 3) return true
      counts.set(piece, next)
    }
  }
  return false
}

/**
 * 五个核心维度。顺序即输出顺序，UI 和提示词都按这个来。
 * key 用英文，方便模型稳定输出；给人看的中文名放 label。
 */
export const DIMENSIONS = [
  { key: 'permissions', label: '权限', hint: '谁来做、要不要授权、账号和凭证归谁、有没有动不到的东西' },
  { key: 'concurrency', label: '并发', hint: '同时几个人用、会不会撞车、要不要排队或加锁、量级多大' },
  { key: 'edge_cases', label: '异常边界', hint: '出错怎么办、空数据、超时、重试、失败能不能回滚' },
  { key: 'stack', label: '技术栈', hint: '用什么语言框架、跑在哪、能不能加依赖、跟现有代码怎么接' },
  { key: 'data_flow', label: '数据流向', hint: '数据从哪来到哪去、存哪儿、谁能读、要不要脱敏或留存' },
]

export const DIMENSION_KEYS = DIMENSIONS.map(d => d.key)
