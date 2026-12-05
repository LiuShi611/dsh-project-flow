/**
 * 状态栏数据：一行摘要、整张表、面板缓存、预览图。
 */
import { readdir, stat, readFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { PREVIEW_DIR } from '../aesthetic.mjs'
import { parseAssertionBlock, parseIssueBlock } from '../issues/issue.mjs'
import { readArtifact, readState } from '../persistence/state.mjs'
import { ARTIFACT, LIST_MAX_DEPTH, LIST_MAX_ENTRIES, LIST_SKIP_DIRS, MEDIA_TYPES, STAGE_LABEL } from '../shared/constants.mjs'
import { PKG_VERSION, dirExists, nowIso, stateDir, writeFileAtomic } from '../shared/util.mjs'
import { flowModeOf, flowRootConfigured, flowRootOf, flowRootTargetOf, focusOf, insideFlow, isScratchPath, watchRootOf } from './paths.mjs'
import { pfState } from '../state/registry.mjs'

export function statusLine(state) {
  if (state === undefined) return '没有这个项目'
  const stage = state.stage === undefined ? '?' : state.stage
  if (stage === 0) return `${state.project}：还没开跑 —— ${state.status ?? '未开始'}`
  const label = STAGE_LABEL[stage] ?? '?'
  const rework = state.rework === undefined || state.rework === 0 ? '' : `，已返工 ${state.rework} 次`
  const line = `${state.project}：第 ${stage} 段「${label}」 · ${state.status}${rework}`
  const tail = []
  if (typeof state.interruptedAt === 'string' && state.interruptedAt !== '') {
    tail.push(`上次中断于 ${state.interruptedAt}，跑 project_resume 续上`)
  }
  if (typeof state.lastError === 'string' && state.lastError !== '') {
    tail.push(`最后错误：${state.lastError.slice(0, 200)}`)
  }
  return tail.length === 0 ? line : `${line}\n  └ ${tail.join('；')}`
}

export async function listProjectLines(cwd) {
  let names = []
  try {
    const entries = await readdir(join(cwd, '.project-flow'), { withFileTypes: true })
    names = entries.filter(entry => entry.isDirectory()).map(entry => entry.name)
  } catch {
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
    names = (await readdir(dir)).filter(name => MEDIA_TYPES[name.slice(name.lastIndexOf('.')).toLowerCase()] !== undefined)
  } catch {
    return { parts: [], note: '没有预览图' }
  }
  names.sort()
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
    updatedAt: nowIso(),
  }
  try {
    await mkdir(join(root, '.project-flow'), { recursive: true })
    await writeFileAtomic(join(root, '.project-flow', 'panel.json'), `${JSON.stringify(payload, null, 2)}\n`)
  } catch {
    // 写不进去只影响状态栏显示，不该拖累正在跑的东西
  }
  return payload
}

export async function panelReportOf(watch, name) {
  let text
  try {
    text = await readArtifact(watch, name, ARTIFACT.qa)
  } catch {
    text = undefined
  }
  const empty = { issues: [], assertions: { total: 0, pass: 0, fail: 0, unverified: 0 }, failed: [] }
  if (typeof text !== 'string' || text.trim() === '') return empty

  const all = parseIssueBlock(text)
  const assertions = parseAssertionBlock(text)
  const count = status => assertions.filter(item => item.status === status).length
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
    assertions: {
      total: assertions.length,
      pass: count('pass'),
      fail: count('fail'),
      unverified: count('unverified'),
    },
    // 挂掉的命令单独拎出来。面板上要显示「哪一条、退出码多少」——
    // 只说「失败 1 条」等于让人再去翻文件。
    failed: assertions
      .filter(item => item.status === 'fail' || item.status === 'timeout' || item.status === 'denied')
      .map(item => ({
        req: item.req,
        cmd: typeof item.cmd === 'string' ? item.cmd.slice(0, 160) : '',
        exit: Number.isInteger(item.exit) ? item.exit : null,
        status: item.status,
      })),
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
      names = entries.filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
    } catch {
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
      rework: typeof state.rework === 'number' ? state.rework : 0,
      maxRework: typeof state.maxRework === 'number' ? state.maxRework : settings.maxRework,
      // 未闭环问题数（P0+P1 的 open+reopened 数）：阶段灯旁那个 open: N。
      // 它和 rework 是两件事——一个是「还剩几件事」，一个是「花了几轮」。
      open: typeof state.openCritical === 'number' ? state.openCritical : (typeof state.openIssues === 'number' ? state.openIssues : 0),
      running: runningEntry !== undefined,
      /**
       * 这个项目是不是「你这个会话」开的。
       *
       * 两个项目同时跑的时候，running 会有两条，客户端以前取第一个，
       * 于是两个会话的状态栏显示同一个项目——看起来就像状态栏不独立。
       * 有了 mine，每个会话先认自己开的那个。
       */
      mine: runningEntry !== undefined
        && sessionId !== undefined
        && runningEntry.sessionId === sessionId,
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
      owned: sessionId !== undefined && Array.isArray(state.ownerSessions)
        ? state.ownerSessions.includes(sessionId)
        : null,
      // 已花掉的钱：每阶结束都会落盘，状态栏直接读，不用再算
      cost: state.cost === undefined ? undefined : {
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
    willCreate: inside !== true
      && watch === cwd
      && settings.autoCreateFlowDir === true
      && flowModeOf(settings) === 'strict'
      && !await dirExists(flowRootOf(cwd, settings))
      ? flowRootOf(cwd, settings)
      : undefined,
    domain: settings.domain ?? 'auto',
    routes: {
      intent: settings.intentModel === '' ? '主对话当前模型' : settings.intentModel,
      plan: route(settings.planProvider === '' ? '默认路由' : settings.planProvider, settings.planModel),
      build: route(settings.buildProvider === '' ? '默认路由' : settings.buildProvider, settings.buildModel),
      check: route(settings.checkProvider === '' ? '默认路由' : settings.checkProvider, settings.checkModel),
    },
    concurrency: { running: pfState.panelStops.size, limit: settings.maxConcurrentProjects },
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

