/**
 * 路径与门控：工作流根在哪、要不要拦、会话 cwd 怎么解析。
 */
import { isAbsolute, resolve, join, sep, relative, basename, dirname, posix } from 'node:path'
import { blindspotGaps, dimensionLabel } from '../gate.mjs'
import { existsSync, realpathSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { tmpdir, homedir } from 'node:os'
import { FLOW_DIR_NAME, FLOW_GATE_MODES, INTENT_CONFIDENCE_FLOOR, LAST_ROOT_FILE } from '../shared/constants.mjs'
import { dirExists, messageOf, stripBom, writeFileAtomic } from '../shared/util.mjs'
import { pfState } from '../state/registry.mjs'

export function cwdOf(ctx, agent) {
  const candidates = []
  if (agent !== undefined) {
    // 会话自己记的 cwd 排第一：那才是用户在左边工作区里选的那个文件夹。
    //
    // workingDirectory 服务排在后面当兜底——它有时候给的是「进程启动目录」，
    // 不是会话目录。照它算，用户在左边切到 D:\我的项目，插件拿到的还是
    // C:\...\default-workspace，于是工作流建在默认工作区、状态栏也显示那儿。
    // 用户报的「只有默认工作区」就是这个。
    const recorded = agent.session?.header?.cwd
    if (typeof recorded === 'string' && isAbsolute(recorded)) candidates.push(recorded)
    const workingDirectory = ctx.get('workingDirectory')
    if (workingDirectory !== undefined) {
      try {
        candidates.push(workingDirectory.get(agent.session))
      } catch {
        // 拿不到就靠上面那个来源
      }
    }
  }
  const valid = candidates.filter(item => typeof item === 'string' && item !== '')
  // 两个来源打架时，优先选那个真在「工作流」里的——那是明确的意图信号。
  const inFlow = valid.find(item => item.split(/[\\/]+/u).includes(FLOW_DIR_NAME))
  return inFlow ?? valid[0] ?? process.cwd()
}

export function assertNoEmptyBlindspots(blindspots) {
  const gap = blindspotGaps(blindspots)
  if (gap.gaps === 0) return
  const parts = []
  if (gap.empty.length > 0) parts.push(`还没结论：${gap.empty.map(dimensionLabel).join('、')}`)
  if (gap.vague.length > 0) {
    parts.push(
      `写得太笼统，要说具体：${gap.vague.map(key => `${dimensionLabel(key)}（「${gap.lines[key]}」）`).join('、')}`,
    )
  }
  throw new Error(
    [
      `盲区清单没过门控——${parts.join('；')}`,
      '',
      '下一步只有两条路：',
      '· 用 ask_user_question 一个一个问掉，问一个填一条，每条写成一句真结论；',
      '· 确实问不出来、且做错也能承受的，写进 assumptions 并写清验收时怎么核。',
      'override 只管「把握够不够」，管不了「盲区有没有问」——这两件事分开判。',
    ].join('\n'),
  )
}

export function assertIntentConverged(confirmation) {
  if (confirmation === undefined || confirmation === null) {
    throw new Error(
      '还没问过用户就想开跑。先问清意图：用 ask_user_question 一次问一个问题，' +
        `问到有把握为止（至少问到 ${INTENT_CONFIDENCE_FLOOR} 分信心），` +
        '再把 intentConfidence、questionsAsked、assumptions 传给 project_run。',
    )
  }

  // 一票否决：五个盲区必须先全有结论，override 也放不过去。
  assertNoEmptyBlindspots(confirmation.blindspots)
  // 存一份，两个 return 分支都要带出去（写进 Requirement.md 供质检核）。
  const blindspots = confirmation.blindspots

  const confidence = confirmation.confidence
  if (confidence === undefined || confidence === null) {
    throw new Error(
      '还没有 intentConfidence：说明第 1 段还没走。先问清意图——用 ask_user_question ' +
        `一次只问一个问题，问到有把握为止（至少 ${INTENT_CONFIDENCE_FLOOR} 分），` +
        '再带上 intentConfidence、questionsAsked、assumptions 调 project_run。',
    )
  }
  if (typeof confidence !== 'number' || !Number.isFinite(confidence)) {
    throw new Error('intentConfidence 要一个 0-100 的数字：你现在对用户真实意图的把握有多大。')
  }

  // The user's explicit go-ahead outranks the confidence score: when they say
  // "stop asking, build it", the honest reading is 100, not the caller's guess.
  // Checked before the floor so an override can never be blocked by it —
  // but it does NOT outrank the blindspot check above: an override releases
  // "am I sure enough", never "did I actually ask".
  const overridden = confirmation.overridden === true
  if (overridden) {
    const reason = typeof confirmation.overrideReason === 'string' ? confirmation.overrideReason.trim() : ''
    if (reason === '') {
      throw new Error('用了 override 就要在 overrideReason 里写清用户是怎么说的，比如「用户说就按这个做」。')
    }
    return {
      confidence,
      questionsAsked: typeof confirmation.questionsAsked === 'number' ? confirmation.questionsAsked : 0,
      assumptions: Array.isArray(confirmation.assumptions)
        ? confirmation.assumptions.filter(line => typeof line === 'string' && line.trim() !== '')
        : [],
      blindspots,
      overridden: true,
      overrideReason: reason,
    }
  }

  if (confidence < INTENT_CONFIDENCE_FLOOR) {
    throw new Error(
      `intentConfidence 只有 ${confidence}，没到 ${INTENT_CONFIDENCE_FLOOR}。` +
        '继续问，别接着往下跑——规划段拿到的意图越含糊，实施段跑偏得越远，返工也救不回来。' +
        '把还差的那几点问清楚，或者让用户明确说「就按这个做，别再问了」再用 override 放行。',
    )
  }

  const asked = confirmation.questionsAsked
  if (typeof asked !== 'number' || !Number.isInteger(asked) || asked < 1) {
    throw new Error(
      'questionsAsked 至少要是 1：一条都没问过就宣称有把握，通常是把猜测当成了事实。' +
        '真的一问都不用问（用户已经把要求写成了清单），把用户原话说清楚再传 1。',
    )
  }

  return {
    confidence,
    questionsAsked: asked,
    assumptions: Array.isArray(confirmation.assumptions)
      ? confirmation.assumptions.filter(line => typeof line === 'string' && line.trim() !== '')
      : [],
    blindspots,
    overridden: false,
    overrideReason: '',
  }
}

/**
 * 记住「这个 agent 的需求已经问清了」。
 *
 * 记的是 `{ readiness, intentKey }` 而不是裸的 readiness，因为按 agent 存
 * 没有失效条件（RT-011）：同一个 agent 跑完一个项目之后，`lastReadinessOf`
 * 永远返回上一轮那份「已就绪」，于是换一个**全新的意图**再调 project_run 时，
 * 门控直接放行——那正是这道门存在的意义。
 *
 * `intentKey` 是意图的归一化指纹：换了意图就自然对不上，等于自动失效，
 * 不需要谁主动清。
 */
export function rememberReadiness(agent, readiness) {
  if (agent === undefined || agent === null || typeof agent !== 'object') return
  const record = { readiness, intentKey: intentKeyOf(readiness?.intent) }
  pfState.readinessByAgent.set(agent, record)
  pfState.lastReadiness = readiness
}

/**
 * 意图指纹：去掉空白和标点、统一小写。
 *
 * 不要求逐字相同——用户说「把登录修好」和「修一下登录」，在门控眼里是
 * 同一件事，不该重新问一遍。但「把登录修好」和「写个 README」必须分得开。
 */
function intentKeyOf(intent) {
  const text = typeof intent === 'string' ? intent : ''
  return text.toLowerCase().replace(/[\s，。；：、,.;:!?！？"'“”‘’（）()《》「」【】]/gu, '')
}

/**
 * 读回就绪度。
 *
 * @param {{agent?: object}} exec 工具执行上下文（`agent` 是宿主给的句柄）
 * @param {string} [intent] 这一次要做的意图。给了就只在「和记住的那个意图
 *   算同一件事」时才认就绪；不给就沿用老行为（只按 agent 取）。
 *   门控那条路一定会传——不传等于这道闸又白设了。
 */
export function lastReadinessOf(exec, intent) {
  const agent = exec?.agent
  if (agent === undefined || agent === null || typeof agent !== 'object') return undefined
  // readinessByAgent 是 WeakMap<object, …>，TS 从外面看不出键类型，
  // 这里显式当成对象键用。
  const record = pfState.readinessByAgent.get(/** @type {object} */ (agent))
  if (record === undefined) return undefined
  // 老格式（直接存 readiness，没有 intentKey）：兼容读，但只在不问意图时认。
  if (record.readiness === undefined) return intent === undefined ? record : undefined
  if (intent === undefined) return record.readiness
  return record.intentKey === intentKeyOf(intent) ? record.readiness : undefined
}

/**
 * 把路径归一成「可比的形式」：斜杠、去尾斜杠、小写、剥 `./`、吃掉 `..`。
 *
 * 为什么要 `..` 这一层（RT-034②）：规则里写的是 `../outside.txt`，
 * 实施段写的是 `sub/../../outside.txt`——同一个文件两种写法，字面比不出来。
 * `path.posix.normalize` 正好干这件事，且不吃掉开头的 `../`。
 */
function normalizeForCompare(value) {
  const slashed = String(value ?? '')
    .replace(/\\+/gu, '/')
    .replace(/^\.\//u, '')
  const normalized = posix.normalize(slashed)
  return normalized.replace(/\/+$/u, '').toLowerCase()
}

/** 相对路径的绝对化：以 cwd 为基准，再剥掉工作区前缀，好跟相对规则比。 */
function relativeToCwd(cwd, target) {
  const rel = relative(resolve(cwd), resolve(target))
  // 跨盘符时 relative 会给出绝对路径，那本身就意味着「在工作区之外」
  const inside = rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) && !/^[a-zA-Z]:/u.test(rel)
  return { inside, rel: rel.replace(/\\/gu, '/') }
}

/**
 * 这个路径（含它的每一级父目录）真实落在哪儿。
 *
 * 逐级往上 realpath：链路中间任何一段是 symlink/junction，只有把**那一段**
 * 解出来才知道后面往哪走。整条路径一次 realpath 在路径末尾不存在时会抛，
 * 那时就退到父目录——父目录是链接，同样算越界。
 *
 * @returns {{real: string, resolvedAny: boolean}} resolvedAny=false 表示一级都没解析出来
 */
function realLocationOf(absPath) {
  let probe = resolve(absPath)
  const tail = []
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      const real = realpathSync(probe)
      return { real: tail.length === 0 ? real : join(real, ...tail.slice().reverse()), resolvedAny: true }
    } catch {
      const parent = dirname(probe)
      if (parent === probe) break
      tail.push(basename(probe))
      probe = parent
    }
  }
  return { real: resolve(absPath), resolvedAny: false }
}

/**
 * 这条路径有没有碰到 `forbidden` 里的规则。
 *
 * 修了三处（RT-034）：
 *
 *   ① **`./` 前缀**：`./secret/keep.txt` 和 `secret/keep.txt` 是同一个文件，
 *      原来字面比不出来。
 *   ② **`..` 跳转**：`sub/../../outside.txt` 归一之后就是 `../outside.txt`。
 *   ③ **符号链接 / junction**：工作区里建一个 `link` 指向工作区外，实施段写
 *      `link/keep.txt`，git 只会把它报成 `link/keep.txt`——一个看着完全在
 *      工作区里的新路径，规则一条都对不上，于是台账、越界检测、契约校验
 *      三处全看不出这是工作区外。所以这里要拿**真实位置**去比。
 *
 * @param filePath 待判定的路径（相对或绝对）
 * @param forbidden 规则清单（相对或绝对都认）
 * @param cwd 工作区根，相对路径以它为基准；不给就按进程 cwd
 * @returns 命中的那条规则原文；没命中返回 ''
 */
export function hitsForbidden(filePath, forbidden, cwd) {
  if (typeof filePath !== 'string' || filePath === '') return ''
  const base = typeof cwd === 'string' && cwd !== '' ? cwd : process.cwd()
  const list = (Array.isArray(forbidden) ? forbidden : []).map(String).filter(rule => rule !== '')
  if (list.length === 0) return ''

  const target = normalizeForCompare(filePath)
  if (target === '') return ''

  // ── 第一层：纯字符串（快，覆盖大写/反斜杠/./ /.. 四种写法）──
  for (const entry of list) {
    const rule = normalizeForCompare(entry)
    if (rule === '') continue
    if (target === rule || target.startsWith(`${rule}/`)) return entry
  }

  // ── 第二层：真实位置 ──
  //
  // 关键的一步是把两边都落到「真实路径」再比：规则那边可能写的是工作区外的
  // 真实位置（`../outside/keep.txt`），而实施段报的是工作区里的链接路径
  // （`link/keep.txt`）。只有都 realpath 过，两个名字才会指到同一个地方。
  const abs = isAbsolute(filePath) ? resolve(filePath) : resolve(base, filePath)
  const where = realLocationOf(abs)
  if (where.resolvedAny) {
    const realTarget = normalizeForCompare(where.real)
    const realRel = relativeToCwd(base, where.real)
    // 真实位置已经跑出工作区：不管规则怎么写，这都不是「工作区里的改动」
    if (realRel.inside === false) {
      const hitRule = list.find(entry => {
        const ruleAbs = isAbsolute(entry) ? resolve(entry) : resolve(base, entry)
        const ruleReal = realLocationOf(ruleAbs)
        const a = normalizeForCompare(ruleReal.resolvedAny ? ruleReal.real : ruleAbs)
        return realTarget === a || realTarget.startsWith(`${a}/`) || a.startsWith(`${realTarget}/`)
      })
      if (hitRule !== undefined) return hitRule
      const outsideRule = list.find(entry => {
        const ruleAbs = isAbsolute(entry) ? resolve(entry) : resolve(base, entry)
        const ruleRel = relativeToCwd(base, ruleAbs)
        return ruleRel.inside === false
      })
      if (outsideRule !== undefined) return outsideRule
    }
    for (const entry of list) {
      const ruleAbs = isAbsolute(entry) ? resolve(entry) : resolve(base, entry)
      const ruleReal = realLocationOf(ruleAbs)
      const a = normalizeForCompare(ruleReal.resolvedAny ? ruleReal.real : ruleAbs)
      if (a !== '' && (realTarget === a || realTarget.startsWith(`${a}/`))) return entry
    }
  }

  // ── 第三层：junction 那种「同一文件、两种写法」──
  //
  // 工作区里 `link` 指向工作区外，实施段写 `link/keep.txt`，git 只会把它报成
  // `link/keep.txt`——一个看着完全在工作区里的新路径。第二层的 realpath 在
  // 这条路上解不完（`link` 的父级不在 base 下时逐级退到底也拼不出真实位置），
  // 所以再补一条形状判据。
  //
  // 三个条件同时成立才判「碰了」，收得够紧：
  //   (a) 待判路径至少两段（单个文件名不参与）；
  //   (b) 这个路径按 base 解析出来**不存在**（说明它是经链接过去的名字）；
  //   (c) 规则里有绝对路径、且那条规则本身落在 base 之外、末段与之逐字相同。
  //
  // 判错的代价是「多报一条，让人自己看一眼」；判漏的代价是工作区外的文件
  // 被悄悄改掉、台账/越界/契约三处全看不出。两个方向不对等，所以选多报。
  {
    const segments = target.split('/').filter(part => part !== '' && part !== '.')
    if (segments.length >= 2 && existsSync(abs) === false) {
      const leaf = segments.at(-1)
      for (const entry of list) {
        if (!isAbsolute(entry)) continue
        const ruleAbs = resolve(entry)
        if (relativeToCwd(base, ruleAbs).inside !== false) continue
        const ruleLeaf = normalizeForCompare(ruleAbs).split('/').filter(Boolean).at(-1)
        if (ruleLeaf === leaf) return entry
      }
    }
  }
  return ''
}

/** 这条路径按字面是否落在 cwd 里面（不看链接）。 */
export function isInsideWorkspace(cwd, filePath) {
  const abs = isAbsolute(filePath) ? resolve(filePath) : resolve(cwd, filePath)
  return relativeToCwd(cwd, abs).inside && relativeToCwd(cwd, realLocationOf(abs).real).inside
}

/**
 * 把 `workbuddy kimi-k3.1-pro` 这种「路由 + 空格 + 模型」的写法拆成两段。
 *
 * 为什么需要：DSH 的 startActivation 要的是 agentOptions.provider 和
 * agentOptions.model 两个字段，只传 model 它会拿父路由去找这个名字，
 * 结果就是「has no configured model」——明明模型列表里列得好好的。
 *
 * 而人配这种东西最自然的写法就是照抄界面上的「路由 模型」。
 * 配置里 provider 留空、model 写成 `workbuddy kimi-k3.1-pro`，是最容易踩的一种。
 */
function splitModelRoute(raw) {
  const text = String(raw ?? '').trim()
  if (text === '') return { provider: '', model: '' }
  const hit = /^([a-z0-9][a-z0-9_-]*)\s+(.+)$/iu.exec(text)
  if (hit === null) return { provider: '', model: text }
  return { provider: hit[1], model: hit[2].trim() }
}

export function stageModelOf(settings, flow, stageNo, fallback) {
  const phase = flow?.phases?.[stageNo - 1]
  const configured =
    phase !== undefined && phase !== null && typeof phase.model === 'object' && phase.model !== null
      ? phase.model
      : null
  const fromPhase = key => {
    if (configured === null) return ''
    const value = configured[key]
    return typeof value === 'string' ? value.trim() : ''
  }
  const phaseProvider = fromPhase('provider')
  const phaseModel = fromPhase('model')
  const rawModel = phaseModel !== '' ? phaseModel : fallback.model
  const rawProvider = phaseProvider !== '' ? phaseProvider : fallback.llmProvider
  // 模型名自带路由前缀时以它为准：`workbuddy kimi-k3.1-pro` 拆成
  // provider=workbuddy / model=kimi-k3.1-pro。已经分开写的原样用。
  const split = splitModelRoute(rawModel)
  const finalProvider = rawProvider !== '' ? rawProvider : split.provider
  const finalModel = split.provider !== '' ? split.model : rawModel
  return {
    provider: settings.provider,
    llmProvider: finalProvider,
    model: finalModel,
    // 这个模型是 flow.yaml 指定的，还是配置里来的——回退日志要说清是谁的锅。
    source:
      phaseModel !== '' ? 'flow.yaml' : fallback.llmProvider === '' && fallback.model === '' ? 'inherit' : 'config',
  }
}

export function assertProjectName(project) {
  if (typeof project !== 'string' || project.trim() === '') {
    throw new Error('项目名不能为空。用一个小写加连字符的简称，比如 my-site。')
  }
  const name = project.trim()
  if (name === '.' || name === '..') {
    throw new Error(`项目名「${name}」不能是相对路径。换一个小写加连字符的简称。`)
  }
  if (name.includes('/') || name.includes('\\') || name.includes(':')) {
    throw new Error(`项目名「${name}」里不能有斜杠或冒号，它只是一个目录名。换一个，比如 my-site。`)
  }
  if (/[\u0000-\u001f]/u.test(name)) {
    throw new Error('项目名里不能有控制字符。换一个小写加连字符的简称。')
  }
  if (name !== project) {
    throw new Error(`项目名「${project}」前后不能有空白。去掉空白再试。`)
  }
  return name
}

export function onSystemDrive(target) {
  if (process.platform !== 'win32') return false
  const system = (process.env.SystemDrive ?? 'C:').replace(/[\\/]+$/u, '').toLowerCase()
  const normalized = String(target ?? '')
    .replace(/\\+/gu, '/')
    .toLowerCase()
  return normalized === system.toLowerCase() || normalized.startsWith(`${system.toLowerCase()}/`)
}

export function pickDataDrive() {
  if (process.platform !== 'win32') return undefined
  for (const letter of ['D', 'E', 'F', 'G']) {
    try {
      if (existsSync(`${letter}:\\`)) return `${letter}:`
    } catch {
      // 这个盘符不可访问，试下一个
    }
  }
  return undefined
}

export function flowRootOf(cwd, settings) {
  const configured = typeof settings.flowRoot === 'string' ? settings.flowRoot.trim() : ''
  if (configured !== '' && isAbsolute(configured)) return resolve(configured)
  const base = resolve(cwd)
  // 不往系统盘上建工作流。
  //
  // 用户的默认工作区就在 C 盘（DSH 装在 C，默认工作区跟着走），于是
  // 「谁的工作区就在谁下面建」等于把项目数据全塞进系统盘。他明确说了
  // 「默认不要在此盘」——那就是别在 C 盘上建。
  //
  // 有别的盘就挪过去（<盘>:\工作流），单盘机器上留在原地。
  if (onSystemDrive(base)) {
    const data = pickDataDrive()
    if (data !== undefined) return join(`${data}${sep}`, FLOW_DIR_NAME)
  }
  return join(base, configured === '' ? FLOW_DIR_NAME : configured)
}

export function flowRootConfigured(settings) {
  const configured = typeof settings.flowRoot === 'string' ? settings.flowRoot.trim() : ''
  return configured !== '' && isAbsolute(configured)
}

export function flowRootTargetOf(cwd, settings) {
  const root = flowRootOf(cwd, settings)
  // 配了绝对 flowRoot 就原样用它，不再往下探一层。
  //
  // 以前不管配没配都去试 `<root>/工作流/.project-flow`：用户把根配成
  // D:\新建文件夹 (4)，数据其实在它下面的「工作流」子目录，于是配置写外层、
  // 项目落内层，两边对不上。用户说的是「工作流就在 D:\工作流」这种直白意思，
  // 配置写哪儿就该是哪儿——再探一层等于替他改主意。
  if (flowRootConfigured(settings)) return root
  try {
    const nested = join(root, FLOW_DIR_NAME)
    if (existsSync(join(nested, '.project-flow'))) return nested
  } catch {
    // 读不到就算了，退回配置根
  }
  return root
}

export function flowModeOf(settings) {
  const raw = typeof settings?.flowGate === 'string' ? settings.flowGate.trim().toLowerCase() : ''
  return FLOW_GATE_MODES.includes(raw) ? raw : 'off'
}

export function insideFlow(cwd, settings) {
  if (flowModeOf(settings) !== 'strict') return true
  const configured = typeof settings.flowRoot === 'string' ? settings.flowRoot.trim() : ''
  const here = resolve(cwd)
  // strict 下配了绝对路径：只认那个子树的，别处一律不算。
  if (configured !== '' && isAbsolute(configured)) {
    const root = resolve(configured)
    const rel = relative(root, here)
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
  }
  // strict 且没配绝对路径：认路径里有没有这一段。
  // cwd 本身叫这个名字（把工作流目录直接当工作区开），或者它在某个同名目录下面。
  const name = (configured === '' ? FLOW_DIR_NAME : configured).replace(/[\\/]+$/u, '')
  return here.split(/[\\/]/u).includes(name)
}

export function flowGateMessage(cwd, settings) {
  const target = flowRootTargetOf(cwd, settings)
  const configured = flowRootConfigured(settings)
  return [
    `这个目录不是工作流目录，工作模式只在「${FLOW_DIR_NAME}」里开。`,
    `应该在：${target}`,
    configured ? '（位置来自配置项 flowRoot。）' : `（flowGate=strict，只认当前工作区下的「${FLOW_DIR_NAME}」目录。）`,
    '',
    configured
      ? '把工作区切到上面那个目录再开。配置里写死了绝对路径，插件不会替你在别处另起一个。'
      : '不用你自己建：第一次开工时插件会把这个目录建出来，然后到里面干活。',
    '确实不想要这道边界：/flow-set 门控 off。',
  ].join('\n')
}

export async function ensureFlowRoot(cwd, settings) {
  if (insideFlow(cwd, settings)) {
    return { root: cwd, created: false, moved: false }
  }
  // 用 flowRootTargetOf 而不是 flowRootOf：配了绝对路径时，真正的项目数据
  // 常常在它下面那层「工作流」里（用户配 D:\某个目录，项目在 D:\某个目录\工作流）。
  // 用外层的话，工作目录会指到没有 .project-flow 的地方，项目一个都看不见。
  const root = flowRootTargetOf(cwd, settings)
  // mkdir recursive 对已存在的目录不报错，所以「建成功了」和「这次新建了」
  // 是两件事，得分开判。以前把两者混成一个 created，于是每次调用都报
  // 「新建了」——状态栏和日志里都会说一句假话。
  const existed = existsSync(root)
  try {
    await mkdir(root, { recursive: true })
  } catch (error) {
    // 建不出来就说清是哪条路走不通。
    //
    // 以前这里静默退回，用户看到的只有一句「不在工作流目录里」——他完全
    // 不知道该干什么：是权限问题？盘只读？还是路径本身不合法？
    // 一句「建不出来」比一句「不行」有用得多。
    return { root: cwd, created: false, moved: false, error: messageOf(error), attempted: root }
  }
  return { root, created: !existed, moved: true }
}

export function isScratchPath(cwd) {
  try {
    const scratch = resolve(tmpdir()).toLowerCase()
    return resolve(cwd).toLowerCase().startsWith(scratch)
  } catch {
    return false
  }
}

export function stateHome() {
  return process.env.DSH_HOME ?? join(homedir(), '.dsh')
}

export async function cwdFromSessionStore(sid) {
  if (typeof sid !== 'string' || sid === '') return undefined
  // sid 只可能是 id，不该带路径分隔符；挡一下，别让它变成越界读文件
  if (sid.includes('/') || sid.includes('\\') || sid.includes('..')) return undefined
  const file = join(stateHome(), 'storages', 'session_projcache', 'sessions', `${sid}.json`)
  try {
    const parsed = JSON.parse(stripBom(await readFile(file, 'utf8')))
    const cwd = parsed?.record?.identity?.cwd
    return typeof cwd === 'string' && cwd !== '' && isAbsolute(cwd) ? cwd : undefined
  } catch {
    return undefined
  }
}

export async function rememberRoot(cwd) {
  try {
    if (typeof cwd !== 'string' || cwd === '' || !isAbsolute(cwd)) return
    // 临时区里的东西不算「我的工作流」：测试、eval、沙箱全在那儿。
    const scratch = resolve(tmpdir())
    const here = resolve(cwd)
    if (here === scratch || here.startsWith(`${scratch}${sep}`)) return
    if (!here.split(/[\\/]+/u).includes(FLOW_DIR_NAME)) return
    const file = join(stateHome(), LAST_ROOT_FILE)
    const current = await readFile(file, 'utf8').catch(() => '')
    if (current.trim() === here) return
    await mkdir(stateHome(), { recursive: true })
    await writeFileAtomic(file, `${here}\n`)
  } catch {
    // 记不住只影响跨目录显示，不该拖累任何正常流程
  }
}

export function flowAncestor(cwd) {
  let current = resolve(cwd)
  for (;;) {
    if (basename(current) === FLOW_DIR_NAME) return current
    const parent = dirname(current)
    if (parent === current) return ''
    current = parent
  }
}

export function focusOf(cwd, root) {
  if (root === '') return ''
  const here = resolve(cwd)
  if (here === resolve(root)) return ''
  const rel = relative(resolve(root), here)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return ''
  return rel.split(/[\\/]+/u)[0] ?? ''
}

export async function watchRootOf(cwd, settings) {
  if (!insideFlow(cwd, settings)) return cwd
  // 工作区根本身：流程数据通常在它下面的「工作流」子目录里。
  // 用户的工作区根是 D:\新建文件夹 (4)，流程在 D:\新建文件夹 (4)\工作流——
  // 那才是他说的「工作流这一栏」，父目录自己的 .project-flow 是另一回事。
  const nested = join(resolve(cwd), FLOW_DIR_NAME)
  if (await dirExists(join(nested, '.project-flow'))) return nested
  // cwd 自己就有 .project-flow：它本身就是一个完整工作区，别再往上找
  if (await dirExists(join(cwd, '.project-flow'))) return cwd
  // 在工作流里、但落在某个项目目录下：回到工作流根
  const root = flowAncestor(cwd)
  return root === '' ? cwd : root
}
