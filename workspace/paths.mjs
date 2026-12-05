/**
 * 路径与门控：工作流根在哪、要不要拦、会话 cwd 怎么解析。
 */
import { isAbsolute, resolve, join, sep, relative, basename, dirname } from 'node:path'
import { blindspotGaps, dimensionLabel } from '../gate.mjs'
import { existsSync } from 'node:fs'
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
    parts.push(`写得太笼统，要说具体：${gap.vague.map(key => `${dimensionLabel(key)}（「${gap.lines[key]}」）`).join('、')}`)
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
      '还没问过用户就想开跑。先问清意图：用 ask_user_question 一次问一个问题，'
      + `问到有把握为止（至少问到 ${INTENT_CONFIDENCE_FLOOR} 分信心），`
      + '再把 intentConfidence、questionsAsked、assumptions 传给 project_run。',
    )
  }

  // 一票否决：五个盲区必须先全有结论，override 也放不过去。
  assertNoEmptyBlindspots(confirmation.blindspots)
  // 存一份，两个 return 分支都要带出去（写进 Requirement.md 供质检核）。
  const blindspots = confirmation.blindspots

  const confidence = confirmation.confidence
  if (confidence === undefined || confidence === null) {
    throw new Error(
      '还没有 intentConfidence：说明第 1 段还没走。先问清意图——用 ask_user_question '
      + `一次只问一个问题，问到有把握为止（至少 ${INTENT_CONFIDENCE_FLOOR} 分），`
      + '再带上 intentConfidence、questionsAsked、assumptions 调 project_run。',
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
      `intentConfidence 只有 ${confidence}，没到 ${INTENT_CONFIDENCE_FLOOR}。`
      + '继续问，别接着往下跑——规划段拿到的意图越含糊，实施段跑偏得越远，返工也救不回来。'
      + '把还差的那几点问清楚，或者让用户明确说「就按这个做，别再问了」再用 override 放行。',
    )
  }

  const asked = confirmation.questionsAsked
  if (typeof asked !== 'number' || !Number.isInteger(asked) || asked < 1) {
    throw new Error(
      'questionsAsked 至少要是 1：一条都没问过就宣称有把握，通常是把猜测当成了事实。'
      + '真的一问都不用问（用户已经把要求写成了清单），把用户原话说清楚再传 1。',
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

export function rememberReadiness(agent, readiness) {
  if (agent === undefined || agent === null || typeof agent !== 'object') return
  pfState.readinessByAgent.set(agent, readiness)
}

export function lastReadinessOf(exec) {
  const agent = exec?.agent
  if (agent === undefined || agent === null || typeof agent !== 'object') return undefined
  return pfState.readinessByAgent.get(agent)
}

export function hitsForbidden(filePath, forbidden) {
  if (typeof filePath !== 'string' || filePath === '') return ''
  const norm = value => value.replace(/\\+/gu, '/').replace(/\/+$/u, '').toLowerCase()
  const target = norm(filePath)
  for (const entry of Array.isArray(forbidden) ? forbidden : []) {
    const rule = norm(String(entry))
    if (rule === '') continue
    if (target === rule || target.startsWith(`${rule}/`)) return String(entry)
  }
  return ''
}

export function stageModelOf(settings, flow, stageNo, fallback) {
  const phase = flow?.phases?.[stageNo - 1]
  const configured = phase !== undefined && phase !== null && typeof phase.model === 'object' && phase.model !== null
    ? phase.model
    : null
  const fromPhase = key => {
    if (configured === null) return ''
    const value = configured[key]
    return typeof value === 'string' ? value.trim() : ''
  }
  const phaseProvider = fromPhase('provider')
  const phaseModel = fromPhase('model')
  return {
    provider: settings.provider,
    llmProvider: phaseProvider !== '' ? phaseProvider : fallback.llmProvider,
    model: phaseModel !== '' ? phaseModel : fallback.model,
    // 这个模型是 flow.yaml 指定的，还是配置里来的——回退日志要说清是谁的锅。
    source: phaseModel !== '' ? 'flow.yaml' : fallback.llmProvider === '' && fallback.model === '' ? 'inherit' : 'config',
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
  const normalized = String(target ?? '').replace(/\\+/gu, '/').toLowerCase()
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
    configured
      ? '（位置来自配置项 flowRoot。）'
      : `（flowGate=strict，只认当前工作区下的「${FLOW_DIR_NAME}」目录。）`,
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

