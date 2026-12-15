/**
 * 状态栏数据：一行摘要、整张表、面板缓存、预览图。
 */
import { readdir, stat, readFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { PREVIEW_DIR } from '../aesthetic.mjs'
import { buttonState } from '../gate.mjs'
import { parseAssertionBlock, parseIssueBlock } from '../issues/issue.mjs'
import { readArtifact, readState } from '../persistence/state.mjs'
import {
  ARTIFACT,
  LIST_MAX_DEPTH,
  LIST_MAX_ENTRIES,
  LIST_SKIP_DIRS,
  MEDIA_TYPES,
  STAGE_LABEL,
} from '../shared/constants.mjs'
import { PKG_VERSION, dirExists, messageOf, nowIso, stateDir, writeFileAtomic } from '../shared/util.mjs'
import { createLogger } from '../shared/logger.mjs'
import { isMissingError } from '../shared/fs.mjs'
import { normalizeDeliveryMode } from '../config/settings.mjs'
import { normalizeLocale } from '../shared/i18n/index.mjs'
import {
  flowModeOf,
  flowRootConfigured,
  flowRootOf,
  flowRootTargetOf,
  focusOf,
  insideFlow,
  isScratchPath,
  watchRootOf,
} from './paths.mjs'
import { pfState } from '../state/registry.mjs'

const panelLog = createLogger('panel')

export function statusLine(state) {
  if (state === undefined) return '没有这个项目'
  const stage = state.stage === undefined ? '?' : state.stage
  if (stage === 0) return `${state.project}：还没开跑 —— ${state.status ?? '未开始'}`
  const label = STAGE_LABEL[stage] ?? '?'
  const rework = state.rework === undefined || state.rework === 0 ? '' : `，已返工 ${state.rework} 次`
  const line = `${state.project}：第 ${stage} 段「${label}」 · ${state.status}${rework}`
  const tail = []
  /**
   * 验收强度必须写在状态行上（RT-022）。
   *
   * `status: 'passed'` 是「流水走到第 4 阶并过完」的段位标记，三态验收记在
   * `verification` 上。但状态栏原来只显示 status——于是「质检过了但项目测试红了」
   * 和「真的验过了」在面板上一模一样，用户看不出区别。
   *
   * 这是产品可信度问题：状态栏是他唯一一眼能看到结论的地方。
   */
  const verificationNote = verificationLineOf(state)
  if (verificationNote !== '') tail.push(verificationNote)
  if (typeof state.interruptedAt === 'string' && state.interruptedAt !== '') {
    tail.push(`上次中断于 ${state.interruptedAt}，跑 project_resume 续上`)
  }
  if (typeof state.lastError === 'string' && state.lastError !== '') {
    tail.push(`最后错误：${state.lastError.slice(0, 200)}`)
  }
  return tail.length === 0 ? line : `${line}\n  └ ${tail.join('；')}`
}

/**
 * 把 verification 翻成一句人话。三态各一句，`verified` 不写
 * （验过了就是默认预期，不需要额外解释一行）。
 *
 * @returns {string} 不需要提示时返回空串
 */
function verificationLineOf(state) {
  const verification = typeof state?.verification === 'string' ? state.verification : ''
  if (verification === 'test_failed') return '项目自己的测试没过（test_failed），这个 PASS 只到质检为止'
  if (verification === 'unverified') {
    // 无快照是「验不了」的一种具体原因，说清楚比笼统写「未验证」有用。
    return state?.contractUnverifiable === true
      ? '没有快照，契约校验不可用（未验证）'
      : '没有可执行判据，未验证（passed_unverified 不是「验过了」）'
  }
  return ''
}

export async function listProjectLines(cwd) {
  let names = []
  try {
    const entries = await readdir(join(cwd, '.project-flow'), { withFileTypes: true })
    names = entries.filter(entry => entry.isDirectory()).map(entry => entry.name)
  } catch (error) {
    if (!isMissingError(error)) panelLog.warn(`读取项目列表失败：${messageOf(error)}`)
    return []
  }
  const lines = []
  for (const project of names.sort()) {
    const state = await readState(cwd, project)
    lines.push(state === undefined ? `${project}：state.json 缺失，可用 project_doctor 修` : statusLine(state))
  }
  return lines
}

export async function listFiles(dir, limit = 60) {
  const found = []
  let entries = 0
  let queue = [{ path: '', depth: 0 }]
  try {
    while (queue.length > 0 && found.length < limit * 6 && entries < LIST_MAX_ENTRIES) {
      const next = []
      for (const current of queue) {
        if (entries >= LIST_MAX_ENTRIES) break
        let dirents
        try {
          dirents = await readdir(current.path === '' ? dir : join(dir, current.path), { withFileTypes: true })
        } catch {
          continue
        }
        for (const dirent of dirents) {
          entries += 1
          if (entries > LIST_MAX_ENTRIES) break
          const relative = current.path === '' ? dirent.name : `${current.path}/${dirent.name}`
          if (dirent.isDirectory()) {
            if (LIST_SKIP_DIRS.has(dirent.name)) continue
            if (current.depth + 1 > LIST_MAX_DEPTH) continue
            next.push({ path: relative, depth: current.depth + 1 })
            continue
          }
          if (dirent.isFile()) found.push(relative)
        }
      }
      queue = next
    }
  } catch {
    return found.slice(0, limit)
  }
  return found.slice(0, limit)
}

/**
 * 预览图里优先喂哪一张。
 *
 * 只喂 3 张是硬约束（8 张 922KB 的图 base64 之后 1.2MB，请求会被直接拒掉），
 * 21 页的项目按文件名序前 3 张全是开头那几页——封面、目录、第一幕，
 * 而中段裁断、末页占位符根本看不到。
 *
 * 所以先找总览拼图：`contact_sheet.*` 那种一张里排了全部页面的图。
 * 一张就把 21 页都带进来了，剩下两张名额留给首尾，覆盖面最大。
 * 找不到就按原顺序——不能因为没拼图就少喂。
 *
 * @param {string[]} names 目录里的媒体文件名（已排序）
 * @returns {string[]} 重排后的顺序
 */
export function orderPreviewNames(names) {
  const list = Array.isArray(names) ? names.filter(name => typeof name === 'string') : []
  const sheet = list.filter(name => /^contact[-_ ]?sheet\./iu.test(name))
  if (sheet.length === 0) return list
  const rest = list.filter(name => !sheet.includes(name))
  // 首尾各一张：末页通常放署名和验收清单，最容易被「预览没看」漏掉。
  const tail = rest.length <= 1 ? [] : [rest[rest.length - 1]]
  const head = rest.slice(0, Math.max(0, 1))
  const ordered = [...sheet, ...head, ...tail]
  return [...new Set(ordered)]
}

export async function previewImageParts(cwd, project, limit = 8, budgetBytes = 6 * 1024 * 1024) {
  // 提示词让子会话导出到「项目目录下的 preview/」，也就是 cwd/preview。
  // 之前这里读的是 stateDir(cwd, project) —— 那是 .project-flow/<项目>/，
  // 里面只有 snap.git 和几个 md，一张图都没有。于是 40 张预览图躺在
  // cwd/preview 里没人看，质检每次都判「没有预览图」然后 FAIL、返工，
  // 白烧几轮。读的地方必须和写的地方是同一个。
  const primary = join(cwd, PREVIEW_DIR)
  const first = await collectPreviewParts(primary, limit, budgetBytes)
  if (first.parts.length > 0) return first
  // 有任务会把图放进状态目录，两种都认，先认约定的那个
  const fallback = await collectPreviewParts(join(stateDir(cwd, project), PREVIEW_DIR), limit, budgetBytes)
  return fallback.parts.length > 0 ? fallback : first
}

export async function collectPreviewParts(dir, limit = 8, budgetBytes = 6 * 1024 * 1024) {
  let names = []
  try {
    names = (await readdir(dir)).filter(
      name => MEDIA_TYPES[name.slice(name.lastIndexOf('.')).toLowerCase()] !== undefined,
    )
  } catch {
    return { parts: [], note: '没有预览图' }
  }
  names.sort()
  // 总览拼图排第一（见 orderPreviewNames 的注释）：它一张覆盖全部页面。
  names = orderPreviewNames(names)
  const parts = []
  let bytes = 0
  let skipped = 0
  for (const name of names) {
    if (parts.length >= limit) {
      skipped += 1
      continue
    }
    const path = join(dir, name)
    try {
      const info = await stat(path)
      if (info.size > budgetBytes - bytes) {
        skipped += 1
        continue
      }
      const data = (await readFile(path)).toString('base64')
      bytes += info.size
      parts.push({
        type: 'image',
        mediaType: MEDIA_TYPES[name.slice(name.lastIndexOf('.')).toLowerCase()],
        data,
        name,
      })
    } catch {
      skipped += 1
    }
  }
  if (parts.length === 0) return { parts: [], note: `preview/ 里有 ${names.length} 个文件但一个都读不出来` }
  const size = Math.round(bytes / 1024)
  return {
    parts,
    note: `喂了 ${parts.length} 张预览图（共 ${size}KB）${skipped === 0 ? '' : `，另有 ${skipped} 张因限额跳过`}`,
  }
}

export async function writePanelFile(cwd, settings) {
  // 只在工作流目录里落这份：否则在普通目录改一下模型，状态栏就会在那边点亮，
  // 而那个目录其实不接受工作模式。
  if (!insideFlow(cwd, settings)) return undefined
  // 写到「状态栏正在看的那个目录」，不是会话当前目录。
  //
  // 以前是 join(cwd, '.project-flow', 'panel.json')，于是同一个工作流会长出两份
  // 面板数据：在外层壳目录开一次工落在壳里，项目却在它下面的「工作流」子目录里。
  // 状态栏读一份、项目在另一份，界面上就是「项目在跑但状态栏没动」。
  //
  // 这里必须用 watchRootOf 而不是 flowRootTargetOf：读和写要用同一个解析函数，
  // 否则「读哪儿」和「写哪儿」各算一套，错位比原来更难查。两者在配了绝对
  // flowRoot 时结果相同，在没配时 flowRootTargetOf 会算出 cwd/工作流 这个
  // 根本不存在的路径，而 watchRootOf 会正确回到 cwd 或找到祖先里那层「工作流」。
  const root = await watchRootOf(cwd, settings)
  const route = (llmProvider, model) => (model === '' ? '继承主对话' : `${llmProvider}/${model}`)
  const payload = {
    routes: {
      intent: settings.intentModel === '' ? '主对话当前模型' : settings.intentModel,
      plan: route(settings.planProvider === '' ? '默认路由' : settings.planProvider, settings.planModel),
      build: route(settings.buildProvider === '' ? '默认路由' : settings.buildProvider, settings.buildModel),
      check: route(settings.checkProvider === '' ? '默认路由' : settings.checkProvider, settings.checkModel),
    },
    maxRework: settings.maxRework,
    concurrency: settings.maxConcurrentProjects,
    // 交付模式也写进去：状态栏的浮层要显示当前是哪一档、还要能一键切换。
    // 不落这份的话，客户端只能靠猜或者再发一次请求问宿主。
    deliveryMode: normalizeDeliveryMode(settings.deliveryMode),
    // 语言也落一份：状态栏要显示当前中/英，浮层的切换键还得知道该显示
    // 「EN」还是「中文」。
    locale: normalizeLocale(settings.locale),
    updatedAt: nowIso(),
  }
  try {
    await mkdir(join(root, '.project-flow'), { recursive: true })
    await writeFileAtomic(join(root, '.project-flow', 'panel.json'), `${JSON.stringify(payload, null, 2)}\n`)
  } catch (error) {
    panelLog.debug(`写 panel.json 失败（不影响运行）：${messageOf(error)}`)
  }
  return payload
}

/** 断言计数口径：一份 assertions 数组 → 面板要的几个数。 */
function tallyAssertions(assertions) {
  const list = Array.isArray(assertions) ? assertions : []
  const count = status => list.filter(item => item.status === status).length
  return {
    total: list.length,
    pass: count('pass'),
    fail: count('fail'),
    unverified: count('unverified'),
    // denied 是「被白名单拒了」，既不是过也不是没过——但它是第四种状态，
    // 不数就会让 pass+fail+unverified 加起来对不上 total（RT-021）。
    denied: count('denied'),
  }
}

/** 挂掉的命令单独拎出来。过滤条件要和计数用同一套口径，否则又会对不上。 */
function failedOf(assertions) {
  const list = Array.isArray(assertions) ? assertions : []
  return list
    .filter(item => item.status === 'fail' || item.status === 'denied' || item.timeout === true)
    .map(item => ({
      req: item.req,
      cmd: typeof item.cmd === 'string' ? item.cmd.slice(0, 160) : '',
      exit: Number.isInteger(item.exit) ? item.exit : null,
      status: item.timeout === true ? 'timeout' : item.status,
    }))
}

export async function panelReportOf(watch, name) {
  /**
   * ★ 断言统计只认**插件自己跑出来的**那份（RT-049②）。
   *
   * `QA_Report.md` 住在 `.project-flow/` 里——快照排除目录，台账不记、越界
   * 检测报不到。往它的 front matter 里塞四条 `status: pass` 的假断言，面板
   * 就会显示「4 条全过」，而真实退出码可能一条都没跑过。
   *
   * 权威来源改成 `state.json` 里那份 `qaAssertions`：它由质检收尾时从
   * `runRequirementChecks` 的返回直接算出并落盘，实施段够不到（够到了也会
   * 被下一轮 diff 看出文件被动过）。
   *
   * 报告文件仍然读，但只用它的 issues 和正文，不再拿它的 assertions 当数。
   */
  const state = await readState(watch, name)
  const authoritative = state?.qaAssertions
  let text
  try {
    text = await readArtifact(watch, name, ARTIFACT.qa)
  } catch {
    text = undefined
  }
  const empty = { issues: [], assertions: { total: 0, pass: 0, fail: 0, unverified: 0 }, failed: [] }
  const haveReport = typeof text === 'string' && text.trim() !== ''
  // state.json 里没有权威记录（老项目、或者还没跑过质检）时才退回读报告。
  const haveAuthority =
    authoritative !== null &&
    typeof authoritative === 'object' &&
    Number.isInteger(authoritative.total) &&
    typeof authoritative.source === 'string'
  if (!haveReport && !haveAuthority) return empty

  const all = haveReport ? parseIssueBlock(text) : []
  const fromFile = haveReport ? parseAssertionBlock(text) : []
  return {
    issues: all
      .filter(item => item.status === 'open' || item.status === 'reopened')
      .map(item => ({
        id: typeof item.id === 'string' ? item.id : '',
        severity: typeof item.severity === 'string' ? item.severity : '',
        location: typeof item.location === 'string' ? item.location.slice(0, 120) : '',
        claim: typeof item.claim === 'string' ? item.claim.slice(0, 160) : '',
        detect: typeof item.detect === 'string' ? item.detect.slice(0, 160) : '',
        status: item.status,
      })),
    assertions: haveAuthority
      ? {
          total: authoritative.total,
          pass: authoritative.pass ?? 0,
          fail: authoritative.fail ?? 0,
          unverified: authoritative.unverified ?? 0,
          denied: authoritative.denied ?? 0,
        }
      : tallyAssertions(fromFile),
    // 挂掉的命令：权威记录里带了明细就用它，否则退回从报告里读。
    failed:
      haveAuthority && Array.isArray(authoritative.failed) ? authoritative.failed.slice(0, 40) : failedOf(fromFile),
    // 面板要能区分「这份数是命令跑出来的」还是「从报告里读回来的」。
    source: haveAuthority ? 'state.json（插件跑的退出码）' : 'QA_Report.md（报告里写的）',
  }
}

export async function panelSnapshot(cwd, settings, onlyProject, sessionId) {
  const watch = await watchRootOf(cwd, settings)
  const inside = insideFlow(cwd, settings)
  // cwd 落在工作流根下面的哪个子目录——那就是「当前这个任务」。
  // 人在 …\工作流\csv2md 里开会话，想看的是 csv2md，不是整张表。
  const focus = focusOf(cwd, watch)
  const route = (llmProvider, model) => (model === '' ? '继承主对话' : `${llmProvider}/${model}`)
  let names = []
  if (onlyProject !== undefined) {
    names = [onlyProject]
  } else {
    try {
      const entries = await readdir(join(watch, '.project-flow'), { withFileTypes: true })
      names = entries
        .filter(entry => entry.isDirectory())
        .map(entry => entry.name)
        .sort()
    } catch (error) {
      if (!isMissingError(error)) panelLog.debug(`扫描状态栏项目失败：${messageOf(error)}`)
      names = []
    }
  }
  const projects = []
  for (const name of names) {
    const state = await readState(watch, name)
    if (state === undefined) continue
    const stage = typeof state.stage === 'number' ? state.stage : 0
    const runningEntry = pfState.panelStops.get(name)
    projects.push({
      project: name,
      stage,
      stageLabel: STAGE_LABEL[stage] ?? '?',
      status: typeof state.status === 'string' ? state.status : '',
      /**
       * 验收强度三态（verified / test_failed / unverified / 空）。
       *
       * 面板原来只透传 `status`，而 `status: 'passed'` 只表示「流水走完第 4 阶」，
       * 不表示「验过了」。于是「质检过、项目测试红」和「真的全绿」在面板上
       * 长得一模一样（RT-022）。前端要能分开画，这个字段就必须在数据里。
       */
      verification: typeof state.verification === 'string' ? state.verification : '',
      // 无快照时契约校验不可用——这条降级原因单独传出去，前端能据此显示
      // 「验不了」而不是笼统的「未验证」。
      contractUnverifiable: state.contractUnverifiable === true,
      rework: typeof state.rework === 'number' ? state.rework : 0,
      maxRework: typeof state.maxRework === 'number' ? state.maxRework : settings.maxRework,
      // 未闭环问题数（P0+P1 的 open+reopened 数）：阶段灯旁那个 open: N。
      // 它和 rework 是两件事——一个是「还剩几件事」，一个是「花了几轮」。
      open:
        typeof state.openCritical === 'number'
          ? state.openCritical
          : typeof state.openIssues === 'number'
            ? state.openIssues
            : 0,
      running: runningEntry !== undefined,
      /**
       * 这个项目是不是「你这个会话」开的。
       *
       * 两个项目同时跑的时候，running 会有两条，客户端以前取第一个，
       * 于是两个会话的状态栏显示同一个项目——看起来就像状态栏不独立。
       * 有了 mine，每个会话先认自己开的那个。
       */
      mine: runningEntry !== undefined && sessionId !== undefined && runningEntry.sessionId === sessionId,
      /**
       * 这个项目是不是「你这个对话」碰过的——跑完之后也算。
       *
       * mine 只覆盖「正在跑」，跑完就假了；状态栏靠这一条才能一个对话一个，
       * 而不是所有对话都退回显示同一个项目。
       *
       * 三种值，缺一不可：
       *   true     归我
       *   false    不归我（这个项目有归属记录，但里面没有我这个会话）
       *   null     未知归属——升级之前跑的老项目没有 ownerSessions，
       *            不能judge成「不是我的」，否则升级当天所有老项目一起消失
       */
      // biome-ignore format: tests/panel-independence.test.mjs asserts literal substring
      owned: sessionId !== undefined && Array.isArray(state.ownerSessions) ? state.ownerSessions.includes(sessionId) : null,
      // 已花掉的钱：每阶结束都会落盘，状态栏直接读，不用再算
      cost:
        state.cost === undefined
          ? undefined
          : {
              cny: state.cost.spentCny,
              usd: state.cost.spentUsd,
            },
      interruptedAt: state.interruptedAt ?? null,
      updatedAt: state.updatedAt ?? null,
      // 开工时间。面板要显示「这一轮跑了多久」——只有 updatedAt 算不出时长，
      // 而 state 里本来就有这一项，不用另存。
      startedAt: state.startedAt ?? null,
      verdict: typeof state.verdict === 'string' ? state.verdict : '',
      // 面板要能看到「还差哪几条」「哪条命令没过」。光有一个 open 数字
      // 说不出事，用户还得去翻 QA_Report.md——那正是这个面板想省掉的一步。
      //
      // 读不到就返回空数组，不报错：没跑过质检的项目本来就没有这份报告。
      report: await panelReportOf(watch, name),
    })
  }
  const snapshot = {
    // 面板顶栏那一行要显示插件版本。宿主自己读 package.json，不靠客户端猜。
    version: PKG_VERSION,
    // 算出来的时间。客户端靠它判断这份是不是自己刚触发的那一次——
    // 缓存是全进程共用的，不校验时间就会读到别的栏（工作流/默认工作区）的数据。
    at: nowIso(),
    // root 是「状态栏正在看的那个目录」，不一定等于当前工作目录：
    // 人在别处开会话时，看的仍然是他那个工作流。
    root: watch,
    // 只有「当前目录不能开工、而且看的确实是另一个目录」才算在看别处。
    // 在 …\工作流\csv2md 里开会话时 root 虽然是上一层的根，但那还是自己家，
    // 不能提示「当前目录不在工作流里」；反过来，没线索时看的就是当前目录，
    // 也不算「看别处」。
    watching: inside !== true && watch !== cwd,
    // 当前会话落在工作流里的哪个项目目录下；空表示没对着具体项目
    focus,
    // inside 只回答「能不能在当前目录开工」，和上面那个是两件事。
    inside,
    // 当前会话自己的目录。用户看到状态栏写「在看 C:\…」时要能分辨
    // 那是「我现在在哪儿」，不是「我的工作流在哪」。
    cwd,
    /**
     * 你的工作流到底在哪个目录。
     *
     * 配置里写死的 flowRoot 优先，并且会往下找一层真的装着 .project-flow 的
     * 「工作流」子目录。状态栏拿它来告诉用户「该切到哪儿」，
     * 不再把会话所在的 C 盘目录当成工作流位置——那正是用户报的那个疑问：
     * 「为什么工作流的目录是在 C 盘」。
     */
    wherePath: flowRootTargetOf(cwd, settings),
    flowRootConfigured: flowRootConfigured(settings),
    gate: flowModeOf(settings),
    // 不在工作流目录、但会自动建的时候，把该建的路径告诉界面。
    // 三个条件缺一不可：不在工作流里、确实在看当前目录（正在看别处时
    // 不该劝人在当前位置再建一个）、而且那个目录真的还不存在——
    // 它已经在那儿了还写「会自动建」就是在骗人。
    willCreate:
      inside !== true &&
      watch === cwd &&
      settings.autoCreateFlowDir === true &&
      flowModeOf(settings) === 'strict' &&
      !(await dirExists(flowRootOf(cwd, settings)))
        ? flowRootOf(cwd, settings)
        : undefined,
    domain: settings.domain ?? 'auto',
    // 当前用哪一档交付模式。浮层顶部的三档切换器靠它高亮当前项——
    // 客户端不许自己再算一遍（它拿到的 settings 可能是旧的或被合并过的）。
    deliveryMode: normalizeDeliveryMode(settings.deliveryMode),
    // 当前界面语言。客户端自带一份轻量词典，靠这个值决定用哪一套。
    locale: normalizeLocale(settings.locale),
    routes: {
      intent: settings.intentModel === '' ? '主对话当前模型' : settings.intentModel,
      plan: route(settings.planProvider === '' ? '默认路由' : settings.planProvider, settings.planModel),
      build: route(settings.buildProvider === '' ? '默认路由' : settings.buildProvider, settings.buildModel),
      check: route(settings.checkProvider === '' ? '默认路由' : settings.checkProvider, settings.checkModel),
    },
    concurrency: { running: pfState.panelStops.size, limit: settings.maxConcurrentProjects },
    ...(settings?.intentGate === 'enforce' ? { readiness: buttonState(pfState.lastReadiness) } : {}),
    projects,
  }
  pfState.lastPanelReport = {
    at: nowIso(),
    cwd,
    root: watch,
    focus,
    inside,
    watching: watch !== cwd,
    gate: flowModeOf(settings),
    willCreate: snapshot.willCreate ?? null,
    projects: projects.map(item => `${item.project}:第${item.stage}阶 ${item.status}`),
  }
  // 临时目录里算出来的不算数：测试、e2e 全在那儿跑。
  // 让它覆盖缓存的话，真实会话会读到一份「没有项目的就绪」——
  // 这个坑刚踩过：跑完测试，每个会话的状态栏都变成「就绪」。
  if (!isScratchPath(cwd)) {
    pfState.lastPanelByRoot.set(watch, snapshot)
    pfState.lastPanelFull = snapshot
  }
  return snapshot
}
