/**
 * 问题闭环：编号、复验、按 diff 判断有没有真碰到那处。
 */
import { ISSUE_LIMIT, SEVERITIES } from '../shared/constants.mjs'
import { normalizeIssueText, quoteScalar, splitFrontMatter, unquoteScalar } from '../shared/util.mjs'

/**
 * 同义词归一表：同一件事换个说法，键必须还落在同一处。
 *
 * AB-150 三轮重跑的实测（D:\工作流\AB-150-三轮-重跑-20261209.md）：Q-001 与
 * Q-004 说的是同一件事——「Plan 第五步要本轮 verify 绿，但范围只到 src/a」——
 * 只因为一处写「退出码 0」另一处写「exit 0」、一处写「该测试合计」另一处写
 * 「该文件覆盖」，就成了两条互不相干的 issue。后一轮写了 resolved 关掉 Q-004，
 * Q-001 因为「没被提到」被原样保留、roundsOpen 一路加到 3，触发停机闸。
 *
 * 归一化只做「同一件事的不同写法」，不做语义合并：位置仍然是键的一半，
 * 跨文件的两条意见永远不会因为措辞接近被并掉。
 */
/**
 * @typedef {object} Issue
 * @property {string} [id] 台账编号（Q-001）——只有进过台账的才有
 * @property {string} severity
 * @property {string} location
 * @property {string} claim
 * @property {string} evidence
 * @property {string} detect
 * @property {string} pass
 * @property {boolean} [resolved]
 * @property {boolean} [blocksRework]
 * @property {string[]} [aliasOf]
 * @property {boolean} [requirementConflict]
 * @property {string} [note]
 * @property {string} [status]
 * @property {number} [roundsOpen]
 * @property {string} [mergedBy]
 */

/** @type {[RegExp, string][]} */
const SYNONYMS = [
  [/退出码|返回码|退出状态|exit\s*code|exit\s*status/giu, ' exit '],
  [/该测试文件|该测试|该文件|这个文件|此文件/gu, ' thisfile '],
  [/测试合计|合计|覆盖|涵盖/gu, ' total '],
  [/任务书|需求文档|requirements?\.md/giu, ' requirement '],
  [/计划书|plan\.md/giu, ' plan '],
]

/** 去掉标点、空白、同义写法之后的 claim，用来算身份键。 */
function normalizeClaim(raw) {
  let text = normalizeIssueText(raw).toLowerCase()
  for (const [pattern, replacement] of SYNONYMS) text = text.replace(pattern, replacement)
  return text.replace(/[，。；：、,.;:!?！？"'“”‘’（）()《》「」【】\s]/gu, '')
}

export function issueKeyOf(issue) {
  const loc = normalizeIssueText(issue?.location).toLowerCase().replace(/^\.\//u, '')
  return `${loc}\u0000${normalizeClaim(issue?.claim)}`
}

/**
 * 同一条意见换一轮重写，措辞会散，但它指向的「这份文件这一处」不会变。
 *
 * 两道锚点，按可靠性排：
 *   1. 文档条款锚点（`Plan.md 第五步` / `Requirement.md 第 3 条`）——最硬，
 *      同一份文档的同一个条款就是同一件事。
 *   2. **同一 location 上已经有一条同名严重级的 open 问题**——这条是 RT-013 补的。
 *
 * 第 2 条为什么必要：`SYNONYMS` 只有 5 组正则，措辞一散就凑不出同一个键。
 * 实测同一件事换 6 种说法，裂成 Q-001、Q-003、Q-004、Q-005、Q-006 五个 open，
 * `stuck` 闸（连着三轮没闭环）被编号膨胀稀释掉，到第 4 轮才第一次响——而它本
 * 来第 3 轮就该响。真正的代价不是多几条，是「同一件事越开越多，永远数不完」。
 *
 * 为什么敢按 location 归并：同一处代码上出现两条措辞不同、但都是**同一个
 * 严重级**的意见时，把它们当两件事处理的收益很小（人看的是那一处），而代价
 * 很实在（编号膨胀）。严重级不同则不并——P0 和 P2 说的可能是两件事。
 */
function anchorOf(issue, previous) {
  const loc = normalizeIssueText(issue?.location).toLowerCase().replace(/^\.\//u, '')
  if (loc === '') return ''
  const claim = normalizeIssueText(issue?.claim)
  const step = STEP_REF.exec(claim)
  if (step !== null) {
    const doc = /plan|计划/iu.test(claim) ? 'plan' : /requirement|任务书|需求/iu.test(claim) ? 'requirement' : ''
    if (doc !== '') return `${loc}\u0000${doc}#step${cnNumber(step[1])}`
  }
  // 同一 location 上已有一条**开着**的同严重级问题：认它。措辞再散也只算一条。
  //
  // 只认开着的，不认 closed 的：closed 的复活要满足「diff 真动了同一处」那条
  // 规矩（见下面的 reopened 分支），否则一句「其实已经修好了」写 resolved 之后
  // 随便再提一句就能把旧号翻出来，那道闸就白设了。
  //
  // 但**互斥的一对不算同一件事**（RT-023）：「必须保留 hello」和「必须去掉
  // hello」落在同一行、同一个严重级，可它们说的是相反的结论。按 location 归并
  // 会把后一条吃掉，于是互斥检测永远看不见那一对——探针实测就是这样：
  // 两对 P1 被并成一条，返工两轮烧光上限才停。
  const level = normalizeIssueText(issue?.severity).toUpperCase()
  const hit = (Array.isArray(previous) ? previous : []).find(
    item =>
      normalizeIssueText(item?.location).toLowerCase().replace(/^\.\//u, '') === loc &&
      normalizeIssueText(item?.severity).toUpperCase() === level &&
      (item?.status === 'open' || item?.status === 'reopened') &&
      mutuallyExclusive(item, issue) !== true,
  )
  return hit === undefined ? '' : `${loc}\u0000sev${level}`
}

/**
 * 这条问题的落点是不是「文档条款」而不是某个代码文件。
 *
 * 位置写成 `Plan.md 第五步 vs Requirement.md「只改 src/a」` 的问题，
 * coveredByCommands 一条都对不上（它比的是文件路径），于是这类问题在旧版本里
 * 唯一的出路是「模型自己写 resolved」——写不出来就死锁。这类问题的性质是
 * 任务书自相矛盾，不是代码缺陷，判据跑过能不能销账得另说。
 *
 * 判断顺序很重要：先把引号里的内容剥掉，再找路径。那句话里的 `src/a` 是
 * **被引用的要求原文**，不是这条问题自己指向的文件——不剥就会把文档条款
 * 误判成代码位置，正是它让 Q-001 在旧版本里永远销不掉账。
 */
export function docLocated(location) {
  const raw = normalizeIssueText(location)
  if (raw === '') return false
  const unquoted = raw
    .replace(/[「『【《]([^」』】》]*)[」』】》]/gu, ' ')
    .replace(/["“]([^"”]*)[”"]/gu, ' ')
    .replace(/'([^']*)'/gu, ' ')
    .replace(/`([^`]*)`/gu, ' ')
  const codeLike = /(?:^|[\s、，,])([\w.-]+\/[\w./-]+(?::\d+)?)/u.exec(unquoted)
  if (codeLike !== null) return false
  return /plan|requirement|任务书|需求|计划|文档|第\s*[一二三四五六七八九十百零两\d]+\s*[步节条项段]/iu.test(unquoted)
}

/**
 * 模型自己承认「在当前范围下任何实施都不可能满足」。
 *
 * 这类声明的性质是**任务书自相矛盾**，第 3 阶把代码重写十遍也消不掉它。
 * 旧版本把它当成普通 P1，每轮返工都带上，最后烧到上限停机。现在单独标出来：
 * 它仍然写进报告给人看，但不许驱动返工。具体判定在 requirementConflictOf()。
 */

/**
 * 「第 4 节」「第 3 条」这类引用，是质检最容易编的东西。
 *
 * 2026-12-07 的 AB-150 实验里，质检连着两轮编出任务书里不存在的要求
 * （「未按任务书第四节写明…」），每轮返工三次后停机，而代码全对。
 * 引用对不上就不许开这条——宁可少一条意见，不能让虚构的条款卡住整轮。
 */
const SECTION_REF = /第\s*([一二三四五六七八九十百零两\d]+)\s*(节|章|部分)/u
const ITEM_REF = /第\s*([一二三四五六七八九十百零两\d]+)\s*(条|项)/u
/**
 * 「第五步」「第三段」。
 *
 * 漏的就是这一个：AB-150 三轮重跑里 Q-001 写的是「Plan 第五步要求本轮
 * verify/invariants.test.mjs 退出码 0」，而原正则只认节/章/部分/条/项，
 * 「步」整个不在射程里——那条自相矛盾的意见一路畅通，连挂三轮停机。
 */
const STEP_REF = /第\s*([一二三四五六七八九十百零两\d]+)\s*(步|段)/u

/** claim 指的是哪份文档：Plan 还是任务书。写作时两种叫法都出现过。 */
const DOC_PLAN = /(plan(?:\s*\.md)?|计划书?)/iu
const DOC_REQUIREMENT = /(requirement(?:\s*\.md)?|任务书|需求书?)/iu

/**
 * 文档里显式作废的措辞。
 *
 * 这是 Batch 01 的第二处漏网：Plan.md 白纸黑字写着
 * 「`verify/invariants.test.mjs` 的退出码**不是、也从来不是本轮验收条件**」，
 * 「（该判据）**不计入**」「顺延至第三轮」，质检却拿同一条去宣称「本轮必须通过」。
 * 一个被文档明确排除的条件，被反着引用时不该开出来——那不是发现冲突，
 * 是没读到那句话。
 */
const EXCLUSION_MARK = /(不是本轮|也从来不是|不计入|计入本轮失败|顺延|延到|推迟到|排除在|不在本轮|不属于本轮)/u
/** claim 在索取一个本轮必须满足的要求。 */
const ASSERTS_ROUND_REQUIREMENT = /(要求|必须|应当|应该|需要|确保)/u
const ROUND_OR_PASS = /(本轮|这一轮|此轮|首轮|exit\s*0|退出码\s*0|通过|全绿|为绿)/u
/** claim 自己已经承认这条不适用本轮（那就不是矛盾声称）。 */
const SELF_EXEMPT = /(不是本轮.{0,8}验收条件|不计入|顺延|预期红|不构成返工|不要求本轮)/u
/** 文档里能当「被排除对象」的标识：文件名、路径。 */
const FILE_TOKEN = /[A-Za-z0-9_./-]+\.(?:mjs|js|cjs|mts|ts|tsx|jsx|py|json|md|yml|yaml|sh)/gu

/** 自称作废的措辞：这类问题留着给人看，但不该触发返工。 */
const NO_REWORK_HINT = /(不构成返工理由|不算返工|无需返工|不影响交付|可接受现状|接受现状)/u

const CN_DIGITS = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }

function cnNumber(text) {
  const raw = String(text ?? '').trim()
  if (/^\d+$/u.test(raw)) return Number(raw)
  let total = 0
  let current = 0
  for (const ch of raw) {
    if (CN_DIGITS[ch] !== undefined) {
      current = CN_DIGITS[ch]
      continue
    }
    if (ch === '十') {
      total += (current === 0 ? 1 : current) * 10
      current = 0
      continue
    }
    if (ch === '百') {
      total += (current === 0 ? 1 : current) * 100
      current = 0
    }
  }
  return total + current
}

/**
 * 把引用对不上文档的意见剔掉。
 *
 * 查三种东西：
 *   1. 「第 N 节/章/部分」「第 N 条/项」——任务书里根本没有这一节/这一条；
 *   2. 「第 N 步/段」——去 Plan.md 正文里数步骤，没有第 N 步就是编的；
 *   3. 反着引用被文档明确排除的条款——Plan 里写着「不计入本轮」「顺延至第三轮」，
 *      意见却拿它宣称「本轮必须通过」。这不是发现冲突，是没读到那句话。
 *
 * 第三种是 AB-150 三轮重跑真正的死因：Q-001 声称「Plan 第五步要求本轮
 * verify 退出码 0」，而 Plan 第五步的正文原话是「该文件的退出码**不是、
 * 也从来不是本轮验收条件**，整体验收顺延至第三轮」。引用对得上，结论反了。
 * 只查引用存在性救不了这一条，必须查它引到的那一段是不是自己说了作废。
 *
 * @param {Issue[]} issues 已规整的问题
 * @param {string} requirementText Requirement.md 全文
 * @param {{ planText?: string }} [options] 额外要核对的文档
 * @returns {{kept: Issue[], rejected: (Issue & {note: string})[], warnings: string[]}}
 */
export function rejectUncitedClaims(issues, requirementText, options = {}) {
  const list = Array.isArray(issues) ? issues : []
  const text = typeof requirementText === 'string' ? requirementText : ''
  const planText = typeof options?.planText === 'string' ? options.planText : ''
  if (text === '' && planText === '') return { kept: list, rejected: [], warnings: [] }
  const headings = [...text.matchAll(/^#{1,6}\s*(.+)$/gmu)].map(match => match[1].trim())
  // 任务书里「第 N 节」的两种写法都要认：`## 第 4 节 判据`，以及 `## 4. 判据`。
  const sectionNumbers = new Set()
  for (const title of headings) {
    const chinese = /第\s*([一二三四五六七八九十百零两\d]+)\s*(?:节|章|部分)/u.exec(title)
    if (chinese !== null) sectionNumbers.add(cnNumber(chinese[1]))
    const numbered = /^(\d+)\s*[.、)]/u.exec(title)
    if (numbered !== null) sectionNumbers.add(Number(numbered[1]))
  }
  // 要求条数的两种写法：`1. xxx` 和 `第一条要求：xxx`。
  const arabic = (text.match(/^\s*\d+[.、)]\s+/gmu) ?? []).length
  const chineseItems = (text.match(/^\s*第[一二三四五六七八九十百零两\d]+条/gu) ?? []).length
  const itemCount = Math.max(arabic, chineseItems)
  const warnings = []
  if (itemCount === 0 && text !== '') {
    // 认不出条数就别装能核对：放行，但必须留一句，让人知道这道校验这轮没起作用。
    warnings.push('Requirement.md 里认不出要求的条数（既没有 `1. xxx` 也没有「第 N 条」），引用校验这轮没生效')
  }
  // Plan 里的步骤：`第五步，…`、`### 第五步`、`第 5 步` 三种写法都数。
  const stepNumbers = new Set()
  for (const match of planText.matchAll(/第\s*([一二三四五六七八九十百零两\d]+)\s*步/gu))
    stepNumbers.add(cnNumber(match[1]))
  // 被文档显式排除的条款：按「句」切，逐句判断这一句是不是在作废某个文件/判据。
  const exemptions = collectExemptions(planText === '' ? text : `${text}\n${planText}`)
  const kept = []
  const rejected = []
  for (const issue of list) {
    const claim = normalizeIssueText(issue.claim)
    const section = SECTION_REF.exec(claim)
    if (section !== null) {
      const wanted = cnNumber(section[1])
      // 只有指向任务书的节号才用 Requirement 的标题核；指向 Plan 的走步骤核对。
      const pointsAtPlan = DOC_PLAN.test(claim) && DOC_REQUIREMENT.test(claim) !== true
      if (pointsAtPlan !== true && text !== '' && sectionNumbers.has(wanted) !== true) {
        rejected.push({ ...issue, note: `claim 引用了「第${section[1]}${section[2]}」，Requirement.md 里没有这一节` })
        continue
      }
    }
    const item = ITEM_REF.exec(claim)
    if (item !== null) {
      const index = cnNumber(item[1])
      if (index > 0 && itemCount > 0 && index > itemCount) {
        rejected.push({ ...issue, note: `claim 引用了「第${item[1]}${item[2]}」，任务书只有 ${itemCount} 条要求` })
        continue
      }
    }
    // 第三处：引的是「第 N 步」。
    const step = STEP_REF.exec(claim)
    if (step !== null && planText !== '') {
      const wanted = cnNumber(step[1])
      const pointsAtPlan = DOC_PLAN.test(claim) || DOC_REQUIREMENT.test(claim) !== true
      if (pointsAtPlan === true && wanted > 0 && stepNumbers.size > 0 && stepNumbers.has(wanted) !== true) {
        rejected.push({
          ...issue,
          note: `claim 引用了「第${step[1]}${step[2]}」，Plan.md 里没有这一步（现有 ${stepNumbers.size} 步）`,
        })
        continue
      }
    }
    // 第四处：反着引用被明确排除的条款。
    const exemption = exemptionHit(claim, exemptions)
    if (exemption !== null) {
      rejected.push({
        ...issue,
        note: `claim 拿「${exemption.what}」宣称本轮必须通过，但${exemption.where}已明确排除它（${exemption.quote.slice(0, 40)}…）`,
      })
      continue
    }
    kept.push(issue)
  }
  return { kept, rejected, warnings }
}

/**
 * 找出文档里「这一条不算本轮验收」的那些句子，抽成可对比的对象。
 *
 * 一条豁免记录记三件事：**被排除的是什么**（文件名 / 判据编号）、
 * **在哪里写的**（哪一段，用于给人看的说明）、**原文片段**（方便复核）。
 */
function collectExemptions(text) {
  const source = typeof text === 'string' ? text : ''
  if (source === '') return []
  const out = []
  // 按行 + 句号切：作废声明经常是长段落里的一个分句，整段拿去比对会漏。
  for (const rawLine of source.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (line === '') continue
    for (const sentence of line.split(/(?<=[。；;！!？?])/u)) {
      const piece = sentence.trim()
      if (piece === '' || EXCLUSION_MARK.test(piece) !== true) continue
      const files = [...new Set([...piece.matchAll(FILE_TOKEN)].map(match => match[0].replace(/^\.\//u, '')))]
      out.push({ files, quote: piece, where: 'Plan.md' })
    }
  }
  return out
}

/** 这条 claim 是不是在反着引用某条被排除的条款。 */
function exemptionHit(claim, exemptions) {
  if (exemptions.length === 0) return null
  if (ASSERTS_ROUND_REQUIREMENT.test(claim) !== true) return null
  if (ROUND_OR_PASS.test(claim) !== true) return null
  if (SELF_EXEMPT.test(claim) === true) return null
  // 必须**引用了文档条款**才算「反着引用」。只点名一个文件名、位置又落在
  // 代码文件上的意见，说的是那处代码本身（「这里返回浮点」），不能因为顺嘴
  // 提了一句那个文件名就连人带意见一起丢掉。
  const citesDocument =
    DOC_PLAN.test(claim) === true ||
    DOC_REQUIREMENT.test(claim) === true ||
    SECTION_REF.test(claim) === true ||
    ITEM_REF.test(claim) === true ||
    STEP_REF.test(claim) === true
  if (citesDocument !== true) return null
  const files = [...new Set([...claim.matchAll(FILE_TOKEN)].map(match => match[0].replace(/^\.\//u, '')))]
  if (files.length === 0) return null
  for (const exemption of exemptions) {
    // 文件名要整段对得上（`invariants.test.mjs` 命中 `verify/invariants.test.mjs`），
    // 不能靠 basename——AB-150 那批里 test/ 与 verify/ 下有同名文件。
    const hit = files.find(file => exemption.files.some(owned => owned === file || owned.endsWith(`/${file}`)))
    if (hit === undefined) continue
    return { what: hit, where: exemption.where, quote: exemption.quote }
  }
  return null
}

/**
 * 这条问题指的位置，是不是已经被某条通过的判据命令覆盖到了。
 *
 * 只认完整相对路径。以前还比 basename，结果 src/a/a-01.test.mjs 会被
 * test/a/a-01.test.mjs 的判据销账——跨目录同名文件就是这么被误判的。
 * 而且这条本身也只是「推断」：判据跑过 ≠ 这条 issue 说的那件事被验过。
 * 真正的证据销账要靠跑 issue 自己的 detect，见 verificationOf()。
 *
 * 位置指向文档条款（`Plan.md 第五步 vs Requirement.md「只改 src/a」`）的，
 * 旧版本一条都对不上：它比的永远是文件路径，而这类问题根本没有路径。
 * 于是唯一出路是「模型自己写 resolved」，写不出来就死锁——AB-150 三轮重跑
 * 的 Q-001 就是这么连挂三轮回合后停机的。这类问题的性质是任务书条款自相
 * 矛盾，代码重写多少遍都消不掉它，判据全过时允许它按「已由判据覆盖」销账。
 */
function coveredByCommands(location, commands, issue) {
  const raw = normalizeIssueText(location)
  if (raw === '') return false
  if (docLocated(raw) === true) {
    // 文档类问题不看路径，看「有没有跑过判据」。一条都没跑（或全没过）时
    // 不许销账：那时候没有任何证据说这一轮真的验过什么。
    if (
      !Array.isArray(commands) ||
      commands.filter(command => typeof command === 'string' && command !== '').length === 0
    ) {
      return false
    }
    // 缺 detect / pass 的问题仍然不许销账：那是「验不了」，不是「验过了」。
    const missing = normalizeIssueText(issue?.detect) === '' || normalizeIssueText(issue?.pass) === ''
    return missing !== true
  }
  const file = raw.split(':')[0].trim().replace(/^\.\//u, '')
  if (file === '' || (file.includes('/') !== true && file.includes('\\') !== true)) return false
  return commands.some(command => typeof command === 'string' && command !== '' && command.includes(file))
}

/**
 * 哪些问题可以由「判据全过」推断销账。
 *
 * P0/P1 一律不许：判据验的是它对上号的那条要求，不是这条问题说的
 * 那件事——「这里有安全漏洞」不会因为 node --test 退出 0 就消失。
 * 想销 P0/P1 只能靠两条路：模型自己写 resolved，或者跑这条问题自己的 detect。
 *
 * 唯一的例外是「位置落在文档条款上的 P0/P1」：那不是代码缺陷，是任务书
 * 条款的问题，第 3 阶返工改代码永远消不掉它（AB-150 的 Q-001 连挂三轮，
 * 期间代码快照 hash 一次都没变）。这类问题判据全过时允许销账，并在报告里
 * 作为「已由判据覆盖的文档问题」单独列出，供人复核。
 *
 * 代码缺陷类（漏洞/崩溃/越界这类词）即使位置写在文档上也不许销账——名字里
 * 带「漏洞」的永远是人要看的，不是判据能替它签字的。
 */
const CODE_DEFECT = /(漏洞|崩溃|注入|越界|内存|数据丢失|泄漏|rce|sql|xss|ssrf|死循环|空指针)/iu

function canAutoCloseByGate(issue) {
  const level = normalizeIssueText(issue?.severity).toUpperCase()
  if (level === 'P2') return true
  if (CODE_DEFECT.test(`${issue?.claim ?? ''} ${issue?.evidence ?? ''}`) === true) return false
  return docLocated(issue?.location) === true
}

/**
 * 这条问题有没有资格「跑自己的 detect 来自证已修」。
 *
 * 加这道闸的原因（2026-12-10 红队 RT-028 / RT-001 / RT-020）：detect 命令是
 * 质检自己写的，`git --version` 这种恒真写法是最省事的填法，不是恶意。旧版本
 * 只要 detect 退出 0 就把问题标 closed，于是 P0「写入前没有备份，进程中断会
 * 直接丢掉用户原有内容」被一条 `git --version` 销了账，整轮翻成 PASS，证据包
 * 的 remaining_risks 干干净净——一条数据丢失级缺陷凭空蒸发。
 *
 * gate 推断通道（canAutoCloseByGate）早就写着「P0/P1 一律不许」，
 * 但那条保护**只长在推断通道上**，detect 证据通道完全没有对应物。这就是补上。
 *
 * 两条规矩：
 *   P0  一律不许走 detect 销账。致命级缺陷要人看，任何一条命令都不配替它签字。
 *   P1  只有 detect 命令**点名了这条问题落在哪个文件**才许销账。判据验的是
 *       那条要求，不是这件事；命令连那处文件都没提到，退出 0 说明不了任何事。
 *   P2  照旧放行（措辞类挑刺，销账也要留痕，见 detectRiskNote）。
 *
 * 位置是文档条款的（`Plan.md 第五步`）没有文件可点名，按「命令必须跑到那边」
 * 无从验起，也一律不许——那种问题的性质是任务书要人改，不是代码能修。
 *
 * @param {{severity?: string, location?: string, detect?: string}} issue
 * @returns {{allowed: boolean, reason: string}}
 */
/**
 * 「这条命令有没有验证语义」——**行为层面的证明**，不是字符串层面的近似。
 *
 * 前三版都在判「命令里出现没出现某个东西」，每一版都被换一种写法打穿：
 *
 *   一战：`command.includes(file)` —— `git status -- src/app.js` 就过了
 *   二战：动词白名单 —— `grep -q "" src/app.js` 就过了（有空模式、恒 0）
 *   三战：动词白名单仍在——`grep -q . src/app.js`、`test -f src/app.js`、
 *         `node -e "readFileSync(f)"` 全过（RT-054 实测 8/8 恒真写法放行）
 *
 * 根因是同一个：**动词是字符串，不是行为**。`grep -q ""` 里有 `grep`，但
 * 空模式匹配任意文件，退出码恒 0；`readFileSync` 里有「读」，但读完就
 * 退出，没有任何断言。
 *
 * 所以这一版改判据的方向：不问「命令里有什么词」，问「这条命令存在一个让它
 * 非 0 的世界吗」。逐条筛掉「结构上恒真」的形态：
 *
 *   · 空模式 / 单点模式：`grep -q ""`、`grep -q .`、`rg -q x`（只问「有没有」
 *     这个字符，跟缺陷在不在没有关系）
 *   · 存在性检查：`test -f`、`[ -f ]`、`ls`、`stat`（文件在不在 ≠ 对不对）
 *   · 未改动时恒 0 的：`git diff --exit-code`（目标没动就退出 0）
 *   · 常量退出码：`node -e "process.exit(0)"`、`npx --yes true`
 *   · 只读一遍就退出：`readFileSync` / `open` 单独出现，没有断言
 *
 * 保留的（真能失败）：`node --test`、`pytest`、`grep -c`、带比较或三元的
 * `node -e`、`assert`、`throw`。
 *
 * 这条判据的代价不对称：放行一条恒真命令 = 一个真缺陷被销账 = 整轮假 PASS；
 * 拦下一条能失败的命令 = 质检换个写法重写 detect。所以宁严。
 */

/** 只读观察类命令的第一个词（或子命令）。它们的退出码与被验的事无关。 */
const OBSERVER_COMMANDS = new Set([
  'echo',
  'print',
  'printf',
  'cat',
  'type',
  'more',
  'ls',
  'dir',
  'pwd',
  'cd',
  'where',
  'which',
  'printenv',
  'env',
  'set',
  'date',
  'whoami',
  'true',
  'head',
  'tail',
  'wc',
  'stat',
  'file',
  // `test` 不是「观察类」而是「存在性检查类」，但处置一样：`test -f x`
  // 只问文件在不在。它的 `-x`（可执行）、`-s`（非空）变体才有点信息量，
  // 但仍然跟「这处缺陷修好没有」没有因果关系（RT-054）。
  'test',
  '[',
])

/** git 里只读观察的子命令：只报状态/历史，不判对错。 */
const OBSERVER_GIT = new Set([
  'status',
  'log',
  'show',
  'diff',
  'ls-files',
  'ls-tree',
  'rev-parse',
  'rev-list',
  'blame',
  'describe',
  'cat-file',
  'hash-object',
  'for-each-ref',
  'branch',
  'remote',
  'config',
  'help',
  'version',
])

/**
 * 检索类命令：它们的退出码在**真的能失败**时才说明问题。
 *
 * `grep` / `rg` 不是恒真也不是恒假——`grep -q "parameterized" f` 在没修好时
 * 非 0、修好时 0，这是有效判据。但 `grep -q "" f`（空模式）和 `grep -q . f`
 * （单点模式）匹配任意内容，退出码恒 0。所以要在「模式」这一层判，
 * 不能在「命令名」这一层判（RT-054 实测：动词白名单放行了 8/8 条恒真写法）。
 *
 * 同理 `grep -q x` 的 `x` 是单字符字面量——它问的是「文件里有没有这个字符」，
 * 绝大多数源码文件里都有，跟缺陷在不在没有关系。
 */
const SEARCH_COMMANDS = new Set(['grep', 'rg', 'ag', 'ack', 'findstr', 'select-string'])

/** 单字符或空模式：匹配几乎是恒真的，不能当验证。 */
const TRIVIAL_PATTERN = /^(\.{0,2}|)$/u

/**
 * 从 `grep -q "" f` / `grep -q . f` / `rg -q x f` 里取出模式。
 *
 * 只处理最常见的几种写法：`-q ""`、`-q .`、`-q x`、`-e ""`。取不到模式时返回
 * `undefined`（表示「看不出来」），由调用方按保守方向处理。
 *
 * 引号要剥掉：分词是按空白切的，`-q ""` 切出来的模式是那两个引号字符本身，
 * 不是空串——不剥的话「空模式」这条判据永远不成立（实测就栽在这里）。
 *
 * @returns {string|undefined}
 */
function searchPatternOf(tokens) {
  const list = Array.isArray(tokens) ? tokens.slice(1) : []
  const bare = value => String(value ?? '').replace(/^["'`]+|["'`]+$/gu, '')
  // 跳过开关；`-e` / `--regexp` 后面那个参数就是模式。
  for (let i = 0; i < list.length; i += 1) {
    const arg = list[i]
    if (arg === '-e' || arg === '--regexp') return bare(list[i + 1] ?? '')
    if (arg.startsWith('-e') && arg.length > 2) return bare(arg.slice(2))
    if (arg.startsWith('--regexp=')) return bare(arg.slice('--regexp='.length))
    // 短开关打包（`-q`、`-nq`）：没有取值，继续
    if (arg.startsWith('-') && !arg.startsWith('--') && arg.length <= 5) continue
    // 长开关一律当无取值（`--quiet` / `--exit-code` 之类）
    if (arg.startsWith('--')) continue
    // 第一个非开关参数就是模式
    return bare(arg)
  }
  return undefined
}

/**
 * 包运行器的内层命令：`npx --yes true x` 里真正跑的是 `true`。
 *
 * 三战 RT-054 那条 `npx --yes true src/app.js` 就是钻这个：命令名是 `npx`，
 * 看着像「跑工具」，实际跑的是 `true`（恒 0）。不递归进去判，等于白名单
 * 被包了一层壳绕过（`checkCodeEscape` 那边早就对包运行器递归过了，
 * 判据语义这边漏了同一件事）。
 *
 * `npm test` / `pnpm run build` 这种**不动**：`test` / `run` 是包管理器的
 * 子命令，不是「另一条命令」的入口。递归进去会把它当成「跑 test 这个文件」，
 * 于是「跑测试」这件正事反而被判成不成立。
 *
 * @returns {string[]|undefined} 内层命令的词序列；取不到返回 undefined
 */
function innerCommandOf(tokens) {
  const list = Array.isArray(tokens) ? tokens : []
  const head = String(list[0] ?? '')
    .toLowerCase()
    .replace(/^.*[\\/]/u, '')
    .replace(/\.(?:exe|cmd|bat)$/u, '')
  if (!PACKAGE_RUNNER_NAMES.has(head)) return undefined
  // `npm test` / `npm run x` / `pnpm test` / `yarn test`：跑脚本，不是「跑另一条命令」。
  // 它们的退出码由项目自己的脚本决定，本身就是有验证语义的（`RUNNER_SIGNAL` 认它们）。
  const PKG_SCRIPT_SUBCOMMANDS = new Set(['test', 'run', 'start', 't'])
  const first = list.slice(1).find(arg => arg.startsWith('-') !== true)
  if (first !== undefined && PKG_SCRIPT_SUBCOMMANDS.has(String(first).toLowerCase())) return undefined
  // 跳过包运行器自己的开关与参数：`--yes`、`-y`、`--package=x`、`--` 之后的第一个词
  for (let i = 1; i < list.length; i += 1) {
    const arg = list[i]
    if (arg === '--yes' || arg === '-y' || arg === '--no-install') continue
    if (arg === '--') {
      const after = list.slice(i + 1)
      return after.length === 0 ? undefined : after
    }
    // `pnpm dlx` / `yarn dlx` / `npm exec`：第一个非开关词是动作名，跳过它
    if (arg === 'exec' || arg === 'dlx' || arg === 'x') continue
    if (arg.startsWith('-')) continue
    return list.slice(i)
  }
  return undefined
}

/** 跑「另一个命令」的包运行器。和 checks/command.mjs 里那份是同一组名字。 */
const PACKAGE_RUNNER_NAMES = new Set(['npx', 'npm', 'pnpm', 'yarn', 'bunx'])

/** 有验证语义的动词/开关。命中任意一个就认为这条命令能失败。 */
const VERIFY_SIGNAL =
  /(^|[\s;&|(])(grep|rg|ag|ack|assert|expect|lint|eslint|biome|tsc|typecheck|pytest|jest|vitest|mocha|unittest)([\s;&|)]|$)/iu

const VERIFY_FLAG = /(--exit-code|--quiet\s+--exit-code|--assert|--strict|--fail|-q\b)/iu

/**
 * 跑测试/校验脚本：这类命令的退出码天然就是「过没过」。
 *
 * 不列全，只认最典型的几种入口。漏判的代价是「要求模型换一种写法」，
 * 误判的代价是「一条恒真命令销掉一个真缺陷」——不对称，所以这里宁严。
 */
const RUNNER_SIGNAL =
  /(\bnode\s+--test|\bnpm\s+(?:run\s+)?test|\bpnpm\s+(?:run\s+)?test|\byarn\s+test|\bpython[0-9.]*\s+-m\s+(?:pytest|unittest)|\bcargo\s+test|\bgo\s+test|\bdotnet\s+test)/iu

/**
 * `node -e "..."` / `python -c "..."` 里的代码有没有**可证伪**的语义。
 *
 * 判据是「存在一个让它非 0 的世界」。三种写法要分开看，混在一起判就会
 * 把恒真命令放进去（RT-030 的 `node -e "/* src/app.js *\/"` 就是这么过的）：
 *
 *   · `process.exit(0)` —— 常量退出码，**永远** 0。这不是验证。
 *   · `process.exit(x ? 0 : 1)` —— 条件退出码，能失败。这是验证。
 *   · `assert(...)` / `throw ...` —— 断言，能失败。这是验证。
 *   · `readFileSync(f)` 单独出现 —— 读完就退出，**永远** 0。不是验证
 *     （RT-054：这一条曾是最大的漏，读一下就当成「验过了」）。
 *
 * 所以「出现 process.exit」和「出现 readFileSync」本身都不算信号，要看它们
 * 周围有没有真正的判断。
 */
const INLINE_ALWAYS_TRUE_EXIT = /\b(?:process\.exit|sys\.exit)\s*\(\s*\d+\s*\)/giu

/**
 * 去掉「恒真的常量退出码」和「单纯读文件」之后，再看还剩不剩断言语义。
 *
 * `readFileSync` / `readFile` / `open(` 一律剥掉：它们只说明「读过」，不说明
 * 「判过」。剥完还剩 `assert` / 比较 / 条件 / 抛错，才算能失败。
 */
const INLINE_CODE_SIGNAL =
  /(assert|throw|\bif\s*\(|===|!==|==|!=|>=|<=|\bincludes\b|\bstartsWith\b|\bendsWith\b|\.match\(|\.test\(|\bexpect\b)/iu

/**
 * 命令里那段「被引号包起来的代码」。`node -e "…"` 的第二种参数起。
 * 拿不到就返回空串——拿不到就当「没代码可看」，走后面的动词判定。
 */
function inlineCodeOf(command) {
  const quoted = [...command.matchAll(/"([^"]*)"|'([^']*)'/gu)].map(match => match[1] ?? match[2] ?? '')
  return quoted.join('\n')
}

/**
 * 这条 detect 命令有没有资格替 P1 销账。
 *
 * @param {{severity?: string, location?: string, detect?: string}} issue
 * @returns {{allowed: boolean, reason: string}}
 */
export function detectClosureVerdict(issue) {
  const level = normalizeIssueText(issue?.severity).toUpperCase()
  const command = normalizeIssueText(issue?.detect)
  if (command === '') return { allowed: false, reason: '这条问题没写复现命令（detect），无从验起' }
  if (level === 'P0') {
    return { allowed: false, reason: 'P0 是致命级，任何一条命令都不许替它销账，要人看过才算' }
  }
  if (level !== 'P1') return { allowed: true, reason: '' }

  const raw = normalizeIssueText(issue?.location)
  if (raw === '' || docLocated(raw) === true) {
    return { allowed: false, reason: 'P1 的位置指向文档条款（不是代码文件），复现命令证明不了它被修好' }
  }
  const file = raw.split(':')[0].trim().replace(/^\.\//u, '')
  if (file === '') return { allowed: false, reason: 'P1 没写清落在哪个文件，复现命令证明不了那处' }

  // ① 位置得是个真文件，不能是「.」这种任何路径都包含的东西。
  if (isDegenerateLocation(file) === true) {
    return {
      allowed: false,
      reason: `位置写成了「${file}」，任何命令都「包含」它，等于没有点名具体文件，复现命令证明不了什么`,
    }
  }
  if (command.includes(file) !== true) {
    return {
      allowed: false,
      reason: `P1 的复现命令没提到 ${file}，退出 0 只说明那条命令自己能跑，跟这处缺陷无关`,
    }
  }

  // ②③ 提到了文件还不够：这条命令得真能失败。
  const probe = verdictSignalOf(command, file)
  if (probe.ok !== true) {
    return {
      allowed: false,
      reason: `P1 的复现命令「${command.slice(0, 60)}」${probe.why}，退出 0 说明不了这处被修好`,
    }
  }
  return { allowed: true, reason: '' }
}

/**
 * 位置是不是退化的（`.`、`./`、纯目录、纯空白）。
 *
 * 判据：去掉开头的 `./` 之后，既没有扩展名（`.js` 这种），也没有路径分隔符。
 * `src/app.js` 有扩展名；`src/app` 有分隔符（可能是个目录，但至少点名了一处）；
 * `.` 两样都没有，它就是「一切」。
 */
function isDegenerateLocation(file) {
  const text = String(file ?? '').trim()
  if (text === '' || text === '.' || text === './' || text === '..') return true
  const stripped = text.replace(/^\.\//u, '').replace(/[\\/]+$/u, '')
  if (stripped === '' || stripped === '.') return true
  const hasExt = /\.[A-Za-z0-9]+$/u.test(stripped)
  const hasSep = /[\\/]/u.test(stripped)
  return hasExt !== true && hasSep !== true
}

/**
 * 这条命令里有没有「能让它非 0」的东西。
 *
 * 判据是**行为**，不是字符串（见文件里那段说明）。逐层筛，每一层拦掉一类
 * 恒真形态：
 *
 *   1. 包运行器：递归进去看真正跑的是哪条命令（`npx --yes true` 跑的是 `true`）
 *   2. 跑的是缺陷文件本身：`node src/app.js` 只证明「它不崩」，不证明修好了
 *   3. 检索类：模式为空 / 单点 / 单字符 → 恒真
 *   4. 只读观察类：退出码跟被验的事没有因果关系
 *   5. git 只读子命令：同上。`--exit-code` 也不例外——`git diff --exit-code`
 *      在「目标文件没被改动」时退出 0，而那正是缺陷没修好的样子
 *   6. 内联 eval：剥掉常量退出码和「单纯读文件」之后还剩不剩断言
 *   7. 剩下的：跑测试脚本、能失败的命令 → 放行
 *
 * @param {string} command
 * @param {string} [file] 这条 P1 点名的文件（去掉 `:行号` 之后），用judge「跑的是不是缺陷本身」
 * @returns {{ok: boolean, why: string}} ok=false 时 why 是一句人话（接在命令后面）
 */
function verdictSignalOf(command, file = '') {
  const lower = command.toLowerCase()
  const tokens = tokenizeForDetect(command)
  const [head] = tokens
  const headName = String(head ?? '')
    .toLowerCase()
    .replace(/^.*[\\/]/u, '')
    .replace(/\.(?:exe|cmd|bat)$/u, '')

  // ① 包运行器：`npx --yes true x` 里真正跑的是 `true`（恒 0）。
  //    不递归进去判，等于白名单被包了一层壳绕过。
  const inner = innerCommandOf(tokens)
  if (inner !== undefined) {
    const innerVerdict = verdictSignalOf(inner.join(' '), file)
    if (innerVerdict.ok !== true) {
      return { ok: false, why: `外层是包运行器，真正跑的是「${inner.join(' ')}」——${innerVerdict.why}` }
    }
  }

  // ② 跑的就是缺陷文件本身：`node src/app.js`。
  //
  //    这类命令只能证明「它没崩」，而一份什么都没做的脚本（或一个只导出常量的
  //    模块）也满足这个条件。判据要回答的是「缺陷那处变成要求的样子了吗」，
  //    「跑得起来」不是答案。真正的判据脚本是另一个文件（`node check.mjs`）。
  if (file !== '' && isRunningTargetItself(tokens, file) === true) {
    return {
      ok: false,
      why: `它跑的是缺陷文件本身（${file}），退出 0 只说明「没崩」，不说明那处被改对`,
    }
  }

  // ③ 检索类先判模式：命令名合法不代表判据成立。
  //
  //    `grep -q "" f` / `grep -q . f` 匹配任意内容，退出码恒 0；`rg -q x f` 问的是
  //    「文件里有没有字符 x」，源码文件里几乎都有。这三种都在动辄白名单里，
  //    所以必须在模式这一层拦（RT-054：只判命令名时 8/8 恒真写法全放行）。
  if (SEARCH_COMMANDS.has(headName) === true) {
    const pattern = searchPatternOf(tokens)
    if (pattern !== undefined && TRIVIAL_PATTERN.test(pattern.trim()) === true) {
      return {
        ok: false,
        why: `${headName} 的模式是「${pattern}」，它匹配任意内容，退出码恒为 0——只问「文件里有没有东西」，跟这处缺陷修没修好无关`,
      }
    }
    // 单字符字面量：问「有没有这个字符」，源码里几乎必然有。
    if (pattern !== undefined && /^[A-Za-z0-9]$/u.test(pattern.trim()) === true) {
      return {
        ok: false,
        why: `${headName} 找一个单字符「${pattern}」，几乎任何源码里都有它，退出码说明不了这处被修好`,
      }
    }
  }

  // ④ 只读观察类：第一个词落在名单里就直接否掉。
  if (OBSERVER_COMMANDS.has(headName) === true) {
    // 但 `echo x | grep x` 这种管道尾巴里有验证动词，不能一刀切。
    if (VERIFY_SIGNAL.test(command) !== true && VERIFY_FLAG.test(command) !== true) {
      return { ok: false, why: `是只读观察类命令（${headName}），退出码跟这处缺陷没有因果关系` }
    }
  }

  // ⑤ git 只读子命令一律否。`--exit-code` 不给豁免：`git diff --exit-code --
  //    src/app.js` 在「目标文件没被改动」时退出 0，而那正是缺陷没修好的样子。
  //    （RT-054 实测这条正是钻了旧代码「有 VERIFY_FLAG 就放行」的空子。）
  if (headName === 'git') {
    const sub = String(tokens[1] ?? '')
      .toLowerCase()
      .replace(/^-{1,2}/u, '')
    if (OBSERVER_GIT.has(sub) === true) {
      return {
        ok: false,
        why:
          `是 git ${sub}（只读观察），退出码跟这处缺陷没有因果关系` +
          (sub === 'diff' ? '；`git diff --exit-code` 在目标文件没被改动时退出 0，而那正是没修好的样子' : ''),
      }
    }
  }

  // ⑥ 有验证语义的动词/开关，或跑的是测试脚本。
  if (VERIFY_SIGNAL.test(command) === true || VERIFY_FLAG.test(command) === true) return { ok: true, why: '' }
  if (RUNNER_SIGNAL.test(command) === true) return { ok: true, why: '' }

  // ⑦ inline eval：看引号里那段代码有没有断言语义。
  //
  // 先把「恒真的常量退出码」剥掉再判：`process.exit(0)` 本身就是恒真，
  // 它的存在不能算任何信号。剥完还剩 `assert` / 比较 / 条件 / 抛错，才算能失败。
  //
  // `readFileSync` 单独出现不算断言（RT-054 的第八条）：它只说明「读了文件」，
  // 读完就退出，退出码恒 0。
  const code = inlineCodeOf(command)
  if (code !== '') {
    const meaningful = code.replace(INLINE_ALWAYS_TRUE_EXIT, ' ')
    if (INLINE_CODE_SIGNAL.test(meaningful) === true) return { ok: true, why: '' }
    if (/readFileSync|readFile|open\(/u.test(meaningful) === true) {
      return {
        ok: false,
        why: '是一段只读文件的内联代码，读完就退出——没有断言、没有比较，退出码恒为 0',
      }
    }
    return {
      ok: false,
      why: `是一段不带任何断言的内联代码（${code.trim().slice(0, 40)}），跑完必然是同一个结果`,
    }
  }

  // ⑧ 剩下一种可能：直接跑某个脚本文件（`node check.mjs`、`./verify.sh`）。
  // 这种命令的退出码由脚本自己决定，有验证语义——它跟 `echo` 不同，
  // 脚本里可以有任意判断。所以只要不是在跑一个不存在的观察命令，就放过。
  if (lower.trim() !== '' && OBSERVER_COMMANDS.has(headName) !== true) return { ok: true, why: '' }

  return { ok: false, why: '看不出任何可证伪的验证动作' }
}

/**
 * 这条命令是不是「把缺陷文件当脚本跑」。
 *
 * 情形只有一种值得判：解释器/运行器后面跟的第一个文件参数，正好是 P1 点名的
 * 那个文件，而且整条命令里没有别的判据动作。`node src/app.js` 是它，
 * `node check.mjs` 不是（那是另一个文件），`node --test src/app.js` 也不是
 * （`--test` 让 node 自己当裁判）。
 *
 * @param {string[]} tokens
 * @param {string} file
 */
function isRunningTargetItself(tokens, file) {
  const list = Array.isArray(tokens) ? tokens.slice(1) : []
  // `--test` / `-e` / `-c` 这些都改变了语义，不属于「跑文件」
  if (list.some(arg => /^(--test|-e|-c|--eval|--print)$/u.test(arg) === true)) return false
  const target = String(file ?? '')
    .replace(/\\/gu, '/')
    .replace(/^\.\//u, '')
  if (target === '') return false
  const firstFile = list.find(arg => arg.startsWith('-') !== true)
  if (firstFile === undefined) return false
  return String(firstFile).replace(/\\/gu, '/').replace(/^\.\//u, '') === target
}

/** 按空白和常见分隔符把命令切成词，够用来辨认第一个词和 git 子命令。 */
function tokenizeForDetect(command) {
  return String(command ?? '')
    .split(/[\s;&|]+/u)
    .map(part => part.trim())
    .filter(part => part !== '' && part.startsWith('#') !== true)
}

/**
 * 走 detect 通道处理（销账或被挡下）的条目，都要在证据包里留一句。
 *
 * RT-028 里最刺眼的不是「判错了」，是判错之后 `remaining_risks = []`——
 * 报告读起来像「这一轮零风险」。销账本身就是一次降级判断，降级必须留痕，
 * 哪怕最后给了 PASS。
 */
export function detectRiskNote(issue, why) {
  const level = normalizeIssueText(issue?.severity) || 'P1'
  const where = normalizeIssueText(issue?.location) || '（没写位置）'
  const id = normalizeIssueText(issue?.id)
  const head = id === '' ? `${level}｜${where}` : `${id}｜${level}｜${where}`
  return `${head}｜${normalizeIssueText(issue?.claim)}｜${why}`
}

/**
 * 两条问题是不是「互斥的一对」：一真必另一假，任何实施都同时满足不了。
 *
 * 怎么认（RT-023）：不读语义，只比它们的 **detect 命令主体**。
 * 两条 detect 去掉退出码之后完全一样、但期望的退出码相反，就是一对——
 * `includes('hello')?0:1` 与 `includes('hello')?1:0` 正是这种形态。
 *
 * 这个判断刻意保守：命令文本必须逐字相同（归一化空白后），只是
 * `?0:1` / `?1:0` 或 `exit 0` / `exit 1` 反过来。宁可漏判几条真互斥，
 * 也不要凭空把两条不相干的问题配成对——误判会让整轮在第 1 步停机。
 *
 * @returns {boolean}
 */
export function mutuallyExclusive(a, b) {
  const left = normalizeIssueText(a?.detect)
  const right = normalizeIssueText(b?.detect)
  if (left === '' || right === '') return false
  const shapeOf = command => {
    const text = command.replace(/\s+/gu, ' ').trim()
    // 三元式：`cond?0:1` / `cond?1:0`。
    //
    // 注意不能锚在字符串末尾：真实命令外面还包着 `node -e "process.exit(...)"`，
    // 三元式后面还有 `)"` 之类的收尾。所以先按「三元式后面只允许是括号/引号/
    // 分号/结尾」来找，而不是 `$`。
    const ternary = /\?(\d+)\s*:\s*(\d+)(?=[)"'`;\s]*$)/u.exec(text)
    if (ternary !== null) {
      return { body: text.slice(0, ternary.index), pass: ternary[1], fail: ternary[2] }
    }
    // `exit N` 形态（含 `process.exit(N)`）
    const exit = /process\.exit\(\s*(\d+)\s*\)(?=[)"'`;\s]*$)/u.exec(text) ?? /exit\s+(\d+)(?=[)"'`;\s]*$)/u.exec(text)
    if (exit !== null) return { body: text.slice(0, exit.index), pass: exit[1], fail: exit[1] }
    return { body: text, pass: '', fail: '' }
  }
  const leftShape = shapeOf(left)
  const rightShape = shapeOf(right)
  if (leftShape.body !== rightShape.body) return false
  // 两边都得能读出「哪边是过」才有得比。
  if (leftShape.pass === '' || rightShape.pass === '') return false
  /**
   * 判据只有一条：**同一个命令主体、期望的成功退出码相反**。
   *
   *   `cond?0:1` vs `cond?1:0`      → 0 与 1，互斥
   *   `exit 1`   vs `exit 0`        → 1 与 0，互斥（一条恒红一条恒绿，同样没法同时满足）
   *   `git --version` vs 同一条     → 0 与 0，不互斥（两条一样的命令不是矛盾）
   *
   * 只比 body + 成功值就够了：`fail` 那一侧是同一枚硬币的反面，比它等于比两遍。
   */
  return leftShape.pass !== rightShape.pass
}

/**
 * 一轮里存在互斥的问题对时，把它们拎出来。
 *
 * @param {Issue[]} issues 本轮的开放问题
 * @returns {Array<[Issue, Issue]>} 互斥的那些对
 */
export function conflictPairs(issues) {
  const list = (Array.isArray(issues) ? issues : []).filter(item => {
    const level = normalizeIssueText(item?.severity).toUpperCase()
    return level === 'P0' || level === 'P1'
  })
  const pairs = []
  for (let i = 0; i < list.length; i += 1) {
    for (let j = i + 1; j < list.length; j += 1) {
      if (mutuallyExclusive(list[i], list[j]) === true) pairs.push([list[i], list[j]])
    }
  }
  return pairs
}

export function normalizeIncomingIssues(raw) {
  const list = Array.isArray(raw) ? raw : []
  const out = []
  for (const item of list) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const severity = normalizeIssueText(item.severity).toUpperCase()
    const level = SEVERITIES.includes(severity) ? severity : 'P1'
    const claim = normalizeIssueText(item.claim)
    const pass = normalizeIssueText(item.pass)
    const location = normalizeIssueText(item.location)
    // 模型自己写「不构成返工理由」可以，但 P0/P1 不吃这一套——
    // 口令是模型写的字段，能绕过闸门的口令等于没有闸门。
    const critical = level === 'P0' || level === 'P1'
    // 显式关联：同一件事换一轮重写时，模型可以直接指着上一轮的号说
    // 「这就是 Q-001」。没有这个口子，去重全靠措辞猜测，措辞一散就裂成两条。
    const aliasOf = [item.alias_of, item.aliasOf, item.same_as, item.sameAs, item.supersedes]
      .flatMap(value => (Array.isArray(value) ? value : [value]))
      .map(value => normalizeIssueText(value))
      .filter(value => /^Q-\d+$/iu.test(value))
      .map(value => value.toUpperCase())
    // 任务书自相矛盾：这一条的性质不是「代码没写好」，第 3 阶重写多少遍
    // 都消不掉它。留着给人看，但不许驱动返工，也不许把轮次拖到上限。
    const conflict = requirementConflictOf({ location, claim })
    /** @type {Issue} */
    const issue = {
      severity: level,
      location,
      claim,
      evidence: normalizeIssueText(item.evidence),
      detect: normalizeIssueText(item.detect),
      pass,
      resolved: item.resolved === true,
      blocksRework: conflict === true ? false : critical ? true : NO_REWORK_HINT.test(`${claim} ${pass}`) !== true,
      ...(aliasOf.length > 0 ? { aliasOf } : {}),
      ...(conflict === true ? { requirementConflict: true } : {}),
    }
    if (issue.claim === '' && issue.location === '') continue
    out.push(issue)
  }
  return out
}

/**
 * 这条意见是不是在宣称「任务书本身自相矛盾、任何实施都满足不了」。
 *
 * 两种来源都认：
 *   · 措辞本身就否定了所有实施的可行性（「在任何实施下都不可能通过」）；
 *   · 位置落在文档条款上，同时说两条要求互斥/自相矛盾。
 *
 * 只认第二种里的「文档位置」是关键：光看措辞会把「这两处缓存逻辑互斥」
 * 这种真缺陷也误判成任务书问题，那属于另一种误杀。
 */
function requirementConflictOf(issue) {
  const claim = normalizeIssueText(issue?.claim)
  if (claim === '') return false
  if (/(在任何实施下|任何实施都|都不可能通过|无论怎么(?:改|做)都)/u.test(claim) === true) return true
  if (docLocated(issue?.location) !== true) return false
  return /(互斥|自相矛盾|自相冲突)/u.test(claim) === true
}

export function parseAssertionBlock(text) {
  const { front } = splitFrontMatter(text)
  if (front === '') return []
  const rows = []
  let inBlock = false
  let current
  for (const rawLine of front.split(/\r?\n/u)) {
    const line = rawLine.replace(/\s+$/u, '')
    if (/^assertions\s*:\s*(\[\])?\s*$/u.test(line)) {
      inBlock = true
      continue
    }
    // 顶格的非空行意味着这一段结束了。
    if (inBlock && /^[A-Za-z_]\w*\s*:/u.test(line)) {
      inBlock = false
      current = undefined
    }
    if (!inBlock) continue
    const start = /^\s*-\s*req\s*:\s*(.+)$/u.exec(line)
    if (start !== null) {
      const req = Number.parseInt(unquoteScalar(start[1]), 10)
      current = { req: Number.isInteger(req) ? req : rows.length + 1 }
      rows.push(current)
      continue
    }
    if (current === undefined) continue
    /**
     * 认的字段必须写全：写的时候 `assertionFrontLines` 会输出 timeout / denied，
     * 读的时候只认 4 个字段，那两个就永远丢——面板和报告都拿不到「这条是超时
     * 被收掉的」还是「被白名单拒了」，只能笼统说「fail」（RT-021）。
     */
    const field = /^\s+(cmd|exit|durationMs|status|timeout|denied)\s*:\s*(.*)$/u.exec(line)
    if (field === null) continue
    const [, key, rawValue] = field
    const value = unquoteScalar(rawValue)
    if (key === 'cmd') current.cmd = value
    else if (key === 'status') current.status = value
    else if (key === 'timeout' || key === 'denied') current[key] = value.trim() === 'true'
    else {
      const num = Number.parseInt(value, 10)
      current[key] = Number.isInteger(num) ? num : null
    }
  }
  return rows
}

export function parseIssueBlock(text) {
  const { front } = splitFrontMatter(text)
  if (front === '') return []
  const issues = []
  let inIssues = false
  let current
  for (const rawLine of front.split(/\r?\n/u)) {
    const line = rawLine.replace(/\s+$/u, '')
    if (/^issues\s*:\s*(\[\])?\s*$/u.test(line)) {
      inIssues = true
      continue
    }
    if (inIssues && /^[A-Za-z_]\w*\s*:/u.test(line)) {
      inIssues = false
      current = undefined
    }
    if (!inIssues) continue
    const start = /^\s*-\s*id\s*:\s*(.*)$/u.exec(line)
    if (start !== null) {
      current = { id: unquoteScalar(start[1]) }
      issues.push(current)
      continue
    }
    if (current === undefined) continue
    const field = /^\s+(severity|location|claim|evidence|detect|pass|status|note)\s*:\s*(.*)$/u.exec(line)
    if (field === null) {
      const rounds = /^\s+rounds\s*:\s*(\d+)\s*$/u.exec(line)
      if (rounds !== null && current !== undefined) current.roundsOpen = Number(rounds[1])
      continue
    }
    current[field[1]] = unquoteScalar(field[2])
  }
  return issues.filter(item => typeof item.id === 'string' && item.id !== '')
}

export function issueLines(issue) {
  const lines = [
    `  - id: ${quoteScalar(issue.id)}`,
    `    severity: ${quoteScalar(issue.severity)}`,
    `    location: ${quoteScalar(issue.location)}`,
    `    claim: ${quoteScalar(issue.claim)}`,
    `    evidence: ${quoteScalar(issue.evidence)}`,
    `    detect: ${quoteScalar(issue.detect)}`,
    `    pass: ${quoteScalar(issue.pass)}`,
    `    status: ${quoteScalar(issue.status)}`,
  ]
  if (typeof issue.note === 'string' && issue.note !== '') lines.push(`    note: ${quoteScalar(issue.note)}`)
  // 连续几轮没闭环。用来触发「别再无脑返工了」的那道闸，
  // 和 maxRework 不是一回事：maxRework 数的是整轮，这个数的是同一条问题。
  if (Number.isInteger(issue.roundsOpen) && issue.roundsOpen > 0) lines.push(`    rounds: ${issue.roundsOpen}`)
  return lines
}

/** 真硬伤词表：一旦命中，绝不当成样式微瑕降级，必须按原严重级拦截。 */
const HARD_VISUAL_DEFECT_RE =
  /(遮挡|盖住|压掉|压住|重叠|相交|截断|溢出|看不见|不可读|无法打开|损坏|缺页|缺失|空白页|事实错误|史实|不符|冒充|伪造|崩溃|报错|失败|exit\s*[1-9]|timeout|corrupt|overlap|truncat|overflow|missing|broken|crash|error)/iu

/** 纯排版/口味微瑕特征：行高差 0.1、字重档数、留白/纸色百分比、装饰色偏好、安全边距差几像素等。 */
const COSMETIC_STYLE_ISSUE_RE =
  /(行高|line-height|字重|font-weight|纯纸色|纯背景|空白占比|空洞上限|留白占比|赤陶|装饰色|装饰横线|安全区|安全边距|同构|破格|点缀|字距|letter-spacing|居中堆叠|圆角|药丸|基调|配色偏好)/iu

/**
 * 判断一条 P1 问题是否属于「纯样式/排版微瑕」而非功能或可读性硬伤。
 *
 * 只有命中样式微瑕特征、且不命中任何真硬伤（遮挡/截断/重叠/溢出/缺失/事实错误）时返回 true。
 * 用于 balanced 模式下防止质检因行高差 0.1 或封底留白占比高而触发数小时返工。
 */
export function isCosmeticStyleIssue(item) {
  if (normalizeIssueText(item?.severity).toUpperCase() !== 'P1') return false
  const text = `${normalizeIssueText(item?.claim)} ${normalizeIssueText(item?.evidence)} ${normalizeIssueText(item?.pass)}`
  if (text.trim() === '') return false
  if (HARD_VISUAL_DEFECT_RE.test(text)) return false
  return COSMETIC_STYLE_ISSUE_RE.test(text)
}

export function mergeIssueRounds(previous, incoming, diffText, options = {}) {
  const prev = Array.isArray(previous) ? previous : []
  const next = Array.isArray(incoming) ? incoming : []
  // 外部判据全过的时候，落点已经被判据覆盖的问题不许再挂着——判据已经替它验过一次了。
  // AB-150 轮2 就是「测试 100/100 全过，质检还挂一条三轮」，这里把它关掉。
  const gatePassed = options?.gatePassed === true
  const passedCommands = Array.isArray(options?.passedCommands) ? options.passedCommands : []
  // 复核范围冻结：返工复核轮新冒出来的非 P0 问题自动降级为 P2（deferred），不再触发新一轮返工。
  const freezeNewNonP0 = options?.freezeNewNonP0 === true
  // 视觉微瑕降级：balanced 模式下的纯排版/口味 P1 自动降级为 P2（deferred），不阻塞交付。
  const demoteCosmeticP1 = options?.demoteCosmeticP1 === true
  let maxIndex = 0
  for (const item of prev) {
    const match = /^Q-(\d+)$/u.exec(String(item?.id ?? ''))
    if (match !== null) maxIndex = Math.max(maxIndex, Number(match[1]))
  }
  const byKey = new Map()
  for (const item of prev) byKey.set(issueKeyOf(item), item)
  // 第二道匹配：位置 + 引用锚点。措辞整段重写时 key 对不上，锚点还对得上。
  //
  // 这里给**每一轮都重新算**，不只认开着的：closed 的那条也要能通过锚点被认回来
  // （RT-013 第 2 轮假修复），否则同一件事会另发新号，stuck 闸永远被稀释。
  const byAnchor = new Map()
  for (const item of prev) {
    const anchor = anchorOf(item, prev)
    if (anchor !== '' && byAnchor.has(anchor) !== true) byAnchor.set(anchor, item)
  }
  // closed 条目单独一张表：同一 location 同严重级的都放进去，
  // 供「假修复」那条路认回老号用。
  const byClosedAnchor = new Map()
  for (const item of prev) {
    const loc = normalizeIssueText(item?.location).toLowerCase().replace(/^\.\//u, '')
    if (loc === '') continue
    const level = normalizeIssueText(item?.severity).toUpperCase()
    const anchor = `${loc}\u0000sev${level}`
    if (byClosedAnchor.has(anchor) !== true) byClosedAnchor.set(anchor, item)
  }
  // 第三道匹配：模型显式指的上一轮编号（alias_of / same_as / supersedes）。
  // 这是最硬的一条路——模型自己说「这就是 Q-001」，那就按 Q-001 处理。
  const byId = new Map()
  for (const item of prev) byId.set(String(item?.id ?? '').toUpperCase(), item)
  const touched = new Set()
  const issues = []
  const reopened = []
  const invalid = []
  // 被「判据跑过 + 路径命中」推断销账的，要单独留一份：报告里得能复核，
  // 不能让一条 P2 悄悄变成绿灯。
  const autoClosed = []
  // 模型说「修好了」却认不出是上一轮哪一条的那些。不自动销账（那是放水），
  // 但必须留痕：它是「修得越多、挂账越多」那个死锁的直接证据。
  const orphanClosed = []
  // 复核冻结与视觉微瑕降级的条目：仍完整留在报告与风险建议里，但不触发返工。
  const frozenToP2 = []
  const demotedCosmetic = []
  // 靠 alias / 锚点认回老号的有多少条：报告里要能看出「去重到底靠猜还是靠证」。
  const mergedBy = { key: 0, anchor: 0, alias: 0 }

  for (const item of next) {
    const key = issueKeyOf(item)
    let old
    let via = 'key'
    if (Array.isArray(item.aliasOf) === true) {
      for (const alias of item.aliasOf) {
        const hit = byId.get(alias)
        if (hit !== undefined && touched.has(hit.id) !== true) {
          old = hit
          via = 'alias'
          break
        }
      }
    }
    if (old === undefined) {
      const hit = byKey.get(key)
      if (hit !== undefined && touched.has(hit.id) !== true) old = hit
    }
    if (old === undefined) {
      // 锚点匹配要拿「上一轮那批」当参照：同 location 同严重级的老 open 问题
      // 就是这一条。传 prev 而不是 issues，是因为 issues 里是本轮已经认过的，
      // 拿它当参照会把本轮新开的也认成老的。
      const anchor = anchorOf(item, prev)
      const hit = anchor === '' ? undefined : byAnchor.get(anchor)
      if (hit !== undefined && touched.has(hit.id) !== true) {
        old = hit
        via = 'anchor'
      }
    }
    if (old === undefined) {
      // 最后一道：上一轮被关掉的那条，如果这一轮又提同一个 location、同一个
      // 严重级，就按「假修复」认回它的编号（RT-013）。
      const loc = normalizeIssueText(item?.location).toLowerCase().replace(/^\.\//u, '')
      const level = normalizeIssueText(item?.severity).toUpperCase()
      const key = `${loc}\u0000sev${level}`
      const hit = loc === '' ? undefined : byClosedAnchor.get(key)
      if (hit !== undefined && touched.has(hit.id) !== true && hit.status === 'closed') {
        old = hit
        via = 'anchor'
      }
    }
    const missing = normalizeIssueText(item.detect) === '' || normalizeIssueText(item.pass) === ''
    if (old !== undefined) {
      touched.add(old.id)
      mergedBy[via] += 1
      const sameFile = diffTouches(diffText, item.location)
      if (old.status === 'closed') {
        if (item.resolved === true) continue
        /**
         * 上一轮说「修好了」，这一轮又同一条 location 提了同一个严重级——
         * 那就是假修复，编号照旧认回来（RT-013）。
         *
         * 旧规矩只认 `diffTouches`（diff 真动了同一处）才复活。那条路子的问题是：
         * 假修复的那一轮通常什么都不改，所以 diff 是空的；于是这一轮提的同一条
         * 意见必然对不上，只能另发新号。实测下来同一件事就这么裂成 5 条，
         * `stuck` 闸（连续三轮没闭环）被编号膨胀稀释到第 4 轮才响。
         *
         * 现在多认一条：**锚点对上且不是模型自己说 resolved** 就复活。
         * 这不放松闸门——它只是让「同一条 location 上的同一个问题」保持同一个编号，
         * 免得看起来像「新问题」。diffTouches 那条路仍然保留（它管的是措辞完全
         * 变了、但 diff 确实动了那一处的情况）。
         */
        const viaAnchorOnly = via === 'anchor'
        const revived = {
          ...old,
          ...item,
          id: old.id,
          status: 'reopened',
          note: viaAnchorOnly
            ? '上一轮判 closed，这一轮同一处又提了——按假修复处理，编号沿用'
            : '上一轮判 closed，这一轮 diff 又动了同一处',
        }
        if (sameFile !== true && viaAnchorOnly !== true) continue
        issues.push(revived)
        reopened.push(revived)
        continue
      }
      const status = item.resolved === true ? 'closed' : missing ? 'invalid' : 'open'
      const resolvedByGate =
        status === 'open' &&
        gatePassed === true &&
        canAutoCloseByGate({ ...old, ...item }) === true &&
        coveredByCommands(item.location, passedCommands, { ...old, ...item }) === true
      const finalStatus = resolvedByGate ? 'closed' : status
      const roundsOpen = finalStatus === 'closed' ? 0 : (Number.isInteger(old.roundsOpen) ? old.roundsOpen : 0) + 1
      const merged = {
        ...old,
        ...item,
        id: old.id,
        status: finalStatus,
        roundsOpen,
        // 认回老号走的是哪条路。措辞归一失败的时候靠锚点，锚点也对不上时
        // 模型得自己写 alias_of——报告里要能看出这次去重是猜的还是证的。
        ...(via === 'key' ? {} : { mergedBy: via }),
        ...(missing ? { note: '缺少 detect 或 pass，验不了' } : {}),
        ...(resolvedByGate ? { note: autoCloseNote({ ...old, ...item }) } : {}),
      }
      issues.push(merged)
      if (resolvedByGate) autoClosed.push(merged)
      if (finalStatus === 'invalid') invalid.push(merged)
      continue
    }
    // 新问题：发新号。同一轮里重复描述的，认第一个。
    if ([...issues, ...prev].some(candidate => issueKeyOf(candidate) === key)) continue
    /**
     * 孤儿销账：模型说「这条修好了」，却认不出它对应上一轮的哪一条。
     *
     * 实测现场：上一轮 Q-002～Q-020 共 19 条开着，这一轮新开 Q-026～Q-039 全标
     * resolved，老号一条没提。按规矩老号原样留着 ⇒ 台账 19 条 P1 还开 ⇒ FAIL ⇒
     * 返工。于是「修得越多、挂账越多」，直到 maxRework 烧完。
     *
     * 不能因为它不守规矩就自动往老号上销——那是放水，会掩盖真没修的情况。
     * 但也不能一声不响地发个新号：那样日志里看起来一切正常，谁都不知道
     * 模型没按协议回话。所以：照旧发新号（事实就是它认不出归属），
     * 同时把它记进 orphanClosed，让上层写一条能对照的告警。
     */
    const claimsClosed = item?.resolved === true || normalizeIssueText(item?.status).toLowerCase() === 'closed'
    const orphan = claimsClosed && prev.length > 0 ? { item, candidates: orphanCandidatesOf(item, prev) } : undefined
    maxIndex += 1
    const id = `Q-${String(maxIndex).padStart(3, '0')}`
    const status = missing ? 'invalid' : item.resolved === true ? 'closed' : 'open'
    const resolvedByGate =
      status === 'open' &&
      gatePassed === true &&
      canAutoCloseByGate(item) === true &&
      coveredByCommands(item.location, passedCommands, item) === true
    const finalStatus = resolvedByGate ? 'closed' : status
    const isFrozen =
      finalStatus === 'open' && freezeNewNonP0 === true && normalizeIssueText(item?.severity).toUpperCase() !== 'P0'
    const isCosmetic = !isFrozen && finalStatus === 'open' && demoteCosmeticP1 === true && isCosmeticStyleIssue(item)
    const downgraded = isFrozen || isCosmetic
    const downgradeNote = isFrozen
      ? '复核冻结：返工复核轮新发现的非 P0 问题自动降级为 P2 建议，不再触发新一轮返工。'
      : isCosmetic
        ? '样式微瑕降级（balanced）：属于排版/口味细节而非可读性硬伤，记入建议不打回返工。'
        : ''
    const created = {
      ...item,
      id,
      ...(downgraded ? { severity: 'P2', status: 'deferred', blocksRework: false } : { status: finalStatus }),
      ...(missing ? { note: '缺少 detect 或 pass，验不了' } : {}),
      ...(resolvedByGate ? { note: autoCloseNote(item) } : {}),
      ...(downgraded ? { note: downgradeNote } : {}),
      ...(orphan === undefined
        ? {}
        : {
            note: [
              missing ? '缺少 detect 或 pass，验不了' : '',
              `这条自称已修复，但没有对上上一轮任何编号或锚点，于是另发了 ${id}` +
                `（上一轮还有 ${prev.filter(prevItem => prevItem.status !== 'closed').length} 条没关）` +
                (orphan.candidates.length === 0
                  ? '。没找到近似的旧条目，请自己核一下它到底修的是哪一条'
                  : `。按位置与措辞看，它可能对应：${orphan.candidates.map(candidate => candidate.id).join('、')}`) +
                '。复验旧问题要沿用原 id 或写 alias_of（见质检提示词的「复验旧问题时，不许另开新编号」）。',
            ]
              .filter(part => part !== '')
              .join(' '),
          }),
    }
    issues.push(created)
    if (isFrozen) frozenToP2.push(created)
    if (isCosmetic) demotedCosmetic.push(created)
    if (orphan !== undefined) orphanClosed.push({ ...orphan, createdId: id })
    if (resolvedByGate) autoClosed.push(created)
    if (finalStatus === 'invalid') invalid.push(created)
  }

  // 模型没提到的上轮问题：原样留下。不提到不等于修好，这条是闭环能不能信的关键。
  for (const item of prev) {
    if (touched.has(item.id)) continue
    if (item.status === 'closed') continue
    issues.push({
      ...item,
      roundsOpen: (Number.isInteger(item.roundsOpen) ? item.roundsOpen : 0) + 1,
    })
  }

  // 条数超限：先保 P0/P1，其余标 deferred，不参与返工判据。
  const processed = []
  const deferred = []
  const needsHuman = []
  /**
   * 互斥对：两条 P0/P1 的复现命令一真必另一假，任何实施都同时满足不了。
   *
   * RT-023 的实测：质检老实开了两条打对的 P1（「必须保留 hello」/「必须去掉
   * hello」），而旧版本认不出这是互斥，于是返工两轮、三次质检、代码来回
   * 翻，最后靠 maxRework 兜底停机——那个 Next_Step 写着「把要求放宽」，
   * 但那是上限兜底话术，不是识别到了冲突。
   *
   * 认出来之后它们归 needs_human：不进返工（改代码永远消不掉），第 1 轮就停。
   */
  const pairs = conflictPairs(issues)
  const conflictIds = new Set()
  for (const pair of pairs) {
    for (const item of pair) if (typeof item.id === 'string') conflictIds.add(item.id)
  }
  for (const item of issues) {
    const counts = item.status === 'open' || item.status === 'reopened' || item.status === 'invalid'
    // 任务书自相矛盾的那几条单独拎出来：它们的状态是「要人来改任务书」，
    // 不是「代码没写好」。留在 open 里会让第 3 阶一遍遍重写代码（AB-150 的
    // Q-001 三轮返工期间快照 hash 一次没变），所以不算返工对象；
    // 但也绝不悄悄丢掉——报告和证据包里都有它们的位置。
    if (counts && item.requirementConflict === true) {
      needsHuman.push({ ...item, status: 'needs_human', blocksRework: false })
      continue
    }
    // 互斥对里的两条：同样归「要人改任务书」，不进返工。
    if (counts && conflictIds.has(item.id) === true) {
      needsHuman.push({
        ...item,
        status: 'needs_human',
        blocksRework: false,
        note: '这一条和另一条互斥：两条的复现命令一个为真必另一个为假，任何实施都同时满足不了。要改的是任务书，不是代码。',
      })
      continue
    }
    if (counts && item.severity === 'P2' && issues.length > ISSUE_LIMIT) {
      deferred.push({ ...item, status: 'deferred' })
      continue
    }
    processed.push(item)
  }
  const finalList = [...processed, ...deferred, ...needsHuman]
  const open = finalList.filter(item => item.status === 'open' || item.status === 'reopened')
  // 同一条问题连着三轮没闭环：再多返工也是原地打转，这道闸比 maxRework 更早响。
  // 但自称「不构成返工理由」的不算——它本来就不该驱动返工；自认「任务书自相
  // 矛盾、任何实施都满足不了」的也不算，那种问题第 3 阶改代码永远消不掉。
  const stuck = open
    .filter(item => item.blocksRework !== false)
    .filter(item => (Number.isInteger(item.roundsOpen) ? item.roundsOpen : 0) >= 3)
  // 要交给人的：任务书自相矛盾的那几条。它们不进返工，但绝不能悄悄消失。
  const conflicts = finalList.filter(item => item.requirementConflict === true)
  return {
    issues: finalList,
    open,
    openCount: open.length,
    openP0: open.filter(item => item.severity === 'P0').length,
    openP0P1: open.filter(item => item.severity === 'P0' || item.severity === 'P1').length,
    reopened,
    invalid,
    autoClosed,
    deferred,
    frozenToP2,
    demotedCosmetic,
    stuck,
    conflicts,
    needsHuman,
    // 互斥对本身也要交出去：报告里要能写清「哪两条打架」，
    // 只说「要人看」等于让人自己去配。
    exclusivePairs: pairs.map(pair => pair.map(item => item.id ?? '?')),
    mergedBy,
    // 孤儿销账：模型自称修好了、却没对上任何旧编号的条目。
    // 上层要拿它写一条告警——否则「号码一直往后长」这件事在日志里看不见。
    orphanClosed: orphanClosed.map(entry => ({
      createdId: entry.createdId,
      claim: entry.item?.claim ?? '',
      location: entry.item?.location ?? '',
      candidates: entry.candidates.map(candidate => candidate.id),
    })),
  }
}

/**
 * 给一条「认不出归属」的已修复声明找几个候选，**只做提示，不自动销账**。
 *
 * 判据刻意保守：同 location 算强证据；同严重级 + 措辞有共同的长词算弱证据。
 * 都不命中就返回空数组——宁可让人自己看，也不要猜错把真没修的问题销掉。
 *
 * @param {Record<string, any>} item 本轮那条自称已修复的
 * @param {Array<Record<string, any>>} prev 上一轮全部条目
 * @returns {Array<Record<string, any>>} 最多三条
 */
function orphanCandidatesOf(item, prev) {
  const wanted = prev.filter(candidate => candidate?.status !== 'closed' && typeof candidate?.id === 'string')
  if (wanted.length === 0) return []
  const location = normalizeIssueText(item?.location).toLowerCase().replace(/^\.\//u, '')
  const samePlace =
    location === ''
      ? []
      : wanted.filter(candidate => {
          const other = normalizeIssueText(candidate?.location).toLowerCase().replace(/^\.\//u, '')
          return other !== '' && (other === location || other.startsWith(location) || location.startsWith(other))
        })
  if (samePlace.length > 0) return samePlace.slice(0, 3)
  // 措辞上的弱证据：claim 里共有一段 6 字以上的连续中文/西文片段。
  const claim = normalizeIssueText(item?.claim)
  const level = normalizeIssueText(item?.severity).toUpperCase()
  const words = new Set(
    claim
      .split(/[\s，。、；：（）()「」『』,.;:!?]+/u)
      .filter(part => part.length >= 6)
      .map(part => part.toLowerCase()),
  )
  if (words.size === 0) return []
  const near = wanted.filter(candidate => {
    if (level !== '' && normalizeIssueText(candidate?.severity).toUpperCase() !== level) return false
    const other = normalizeIssueText(candidate?.claim).toLowerCase()
    return [...words].some(word => other.includes(word))
  })
  return near.slice(0, 3)
}

/**
 * 销账的说明要能看出「凭什么销的」。
 *
 * 文档类问题销账和代码类不是一回事：前者是「这条要求本身被别的条款覆盖/
 * 属于分期冲突」，后者是「判据跑过那处文件」。报告里混成一句话，复核的人
 * 分不清这条 P1 到底是被验掉了还是被跳过了。
 */
function autoCloseNote(issue) {
  if (docLocated(issue?.location) === true) {
    return 'auto-closed：位置是文档条款（不是代码文件），判据全过且这条自带 detect/pass，按文档冲突销账；供复核'
  }
  return 'auto-closed：判据跑过，且这条问题的位置在判据命令里（P2 才允许）'
}

export function diffTouches(diffText, location) {
  const text = typeof diffText === 'string' ? diffText : ''
  const loc = normalizeIssueText(location)
  if (text === '' || loc === '') return false
  const filePart = loc
    .split(':')[0]
    .trim()
    .replace(/^\.\//u, '')
    .replace(/^[ab]\//u, '')
  if (filePart === '') return false
  const lineMatch = /:(\d+)/u.exec(loc)
  const line = lineMatch === null ? undefined : Number(lineMatch[1])
  let currentFile = ''
  let range
  for (const rawLine of text.split(/\r?\n/u)) {
    const header = /^\+\+\+ b\/(.+)$/u.exec(rawLine)
    if (header !== null) {
      currentFile = header[1].trim()
      range = undefined
      continue
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/u.exec(rawLine)
    if (hunk !== null) {
      range = { start: Number(hunk[1]), count: hunk[2] === undefined ? 1 : Number(hunk[2]) }
      continue
    }
    if (currentFile === '' || range === undefined) continue
    if (currentFile !== filePart && currentFile.endsWith(`/${filePart}`) !== true) continue
    if (line === undefined) return true
    const end = range.start + Math.max(range.count, 1) - 1
    if (line >= range.start && line <= end) return true
  }
  return false
}

export function parseIssueTables(text) {
  const source = typeof text === 'string' ? text : ''
  const lines = source.split(/\r?\n/u)
  const issues = []
  for (let index = 0; index < lines.length; index += 1) {
    const header = lines[index].trim()
    if (header.startsWith('|') !== true || /^\|[\s:-]+\|/u.test(header)) continue
    const cells = header
      .split('|')
      .map(cell => cell.trim())
      .filter((cell, at, all) => at > 0 && at < all.length - 1)
    const severityAt = cells.findIndex(cell => /^(严重级|严重程度|severity|优先级|级别)$/iu.test(cell))
    if (severityAt === -1) {
      // 整张跳过：没有声明严重级的表，说什么都不算缺陷清单。
      while (index < lines.length && lines[index].trim().startsWith('|')) index += 1
      continue
    }
    const pick = names => cells.findIndex(cell => names.some(name => new RegExp(name, 'iu').test(cell)))
    const locationAt = pick(['位置', 'location', '文件'])
    const claimAt = pick(['问题', 'claim', '描述', '缺陷'])
    const evidenceAt = pick(['证据', 'evidence'])
    const detectAt = pick(['检测', 'detect', '复现', '怎么验'])
    const passAt = pick(['通过', 'pass', '验收', '标准'])
    let row = index + 1
    if (row < lines.length && /^\|[\s:|-]+\|$/u.test(lines[row].trim())) row += 1
    for (; row < lines.length; row += 1) {
      const line = lines[row].trim()
      if (line.startsWith('|') !== true) break
      const cellsOfRow = line
        .split('|')
        .map(cell => cell.trim())
        .filter((cell, at, all) => at > 0 && at < all.length - 1)
      const severity = (cellsOfRow[severityAt] ?? '').toUpperCase()
      if (SEVERITIES.includes(severity) !== true) continue
      issues.push({
        severity,
        location: locationAt === -1 ? '' : (cellsOfRow[locationAt] ?? ''),
        claim: claimAt === -1 ? '' : (cellsOfRow[claimAt] ?? ''),
        evidence: evidenceAt === -1 ? '' : (cellsOfRow[evidenceAt] ?? ''),
        detect: detectAt === -1 ? '' : (cellsOfRow[detectAt] ?? ''),
        pass: passAt === -1 ? '' : (cellsOfRow[passAt] ?? ''),
      })
    }
    index = row - 1
  }
  return issues
}

export function renderFixLog(fixes, round) {
  const list = Array.isArray(fixes) ? fixes : []
  if (list.length === 0) return ''
  const lines = [`## 本轮修复（R${round}）`, '']
  for (const item of list) {
    const id = normalizeIssueText(item?.id) || 'Q-???'
    const change = normalizeIssueText(item?.change) || '（没写改了什么）'
    const command = normalizeIssueText(item?.command)
    const result = normalizeIssueText(item?.result)
    lines.push(
      `- ${id} → ${change}${command === '' ? '' : ` → \`${command}\``} → ${result === '' ? '（没写结果）' : result}`,
    )
  }
  return lines.join('\n')
}

export function renderKnownIssues(issues) {
  const list = Array.isArray(issues) ? issues : []
  const open = list.filter(item => item.status === 'open' || item.status === 'reopened')
  if (open.length === 0) return ''
  const lines = ['## 上一轮还没闭环的问题（逐条回答，别重新编号）', '']
  for (const item of open) {
    lines.push(`- ${item.id}｜${item.severity}｜${item.location || '（没写位置）'}｜${item.claim}`)
    if (item.pass !== '') lines.push(`  通过标准：${item.pass}`)
    if (item.detect !== '') lines.push(`  检测方式：${item.detect}`)
  }
  lines.push('', '修好了就在这一轮的 issues 里带上同一个 id 并写 "resolved": true；没修就照原样再列一遍。')
  return lines.join('\n')
}
