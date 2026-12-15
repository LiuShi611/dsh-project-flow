/**
 * 斜杠命令：从输入框出发最快的一条路，不用面板、不用同步客户端。
 */
import { readdir, readFile, unlink, writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { gitAvailable } from '../snapshot/repo.mjs'
import { parseOverrideTable, priceCatalog, CONFIDENCE_LABEL } from '../prices.mjs'
import { libraryPath, loadLibrary, librarySummary } from '../aesthetic-library.mjs'
import { homedir } from 'node:os'
import { loadUserDomains, BUILTIN_DOMAINS, DOMAIN_IDS } from '../domains.mjs'
import { AESTHETIC_MODES } from '../aesthetic.mjs'
import { steerInstruction } from './steer.mjs'
import { buttonState, evaluateReadiness, extractReadiness } from '../gate.mjs'
import { normalizeDeliveryMode, overrideFile, settingsOf, writeOverride } from '../config/settings.mjs'
import { normalizeLocale } from '../shared/i18n/index.mjs'
import { logLine } from '../persistence/log.mjs'
import { sweep } from '../persistence/recovery.mjs'
import { readState } from '../persistence/state.mjs'
import { AESTHETIC_CARRIER_LABELS } from '../prompts/rules.mjs'
import { StopRequested } from '../runner/stage.mjs'
import {
  ARTIFACT,
  COPYRIGHT,
  DELIVERY_MODES,
  FLOW_GATE_MODES,
  INTENT_CONFIDENCE_FLOOR,
  LICENSE_NOTICE,
  STAGE_LABEL,
} from '../shared/constants.mjs'
import { messageOf, textOf } from '../shared/util.mjs'
import { listProjectLines, statusLine, writePanelFile } from '../workspace/panel.mjs'
import {
  cwdOf,
  ensureFlowRoot,
  flowGateMessage,
  flowModeOf,
  flowRootConfigured,
  flowRootTargetOf,
  insideFlow,
  watchRootOf,
} from '../workspace/paths.mjs'
import { buildResumePlan, pickResumable } from '../workspace/resume.mjs'
import { pfState } from '../state/registry.mjs'

/**
 * 环境那一段：装完到底能不能跑，一眼看出来。
 *
 * 以前 /flow-doctor 只查 .project-flow 里的状态文件，新用户跑完看到一句
 * 「没发现问题」——绿灯，而他真正会卡的环境问题（Node 版本、没有 git、
 * 目录不可写、模型名一个都不存在）一个字都没查。`flow doctor` 在 CLI 里查了，
 * 但 DSH 用户摸不到那条路。
 */
async function environmentLines(cwd, models) {
  const lines = ['', '环境：']
  const major = Number(String(process.versions.node).split('.')[0])
  lines.push(`- Node ${process.versions.node}${major >= 20 ? '（够用）' : '（要 20 以上，先升级再跑）'}`)
  let gitOk = false
  try {
    gitOk = await gitAvailable()
  } catch {
    gitOk = false
  }
  lines.push(`- git ${gitOk ? '可用：快照、回滚、diff 都能工作' : '不可用：快照和回滚会整体降级，只剩补丁台账'}`)
  let writable = true
  try {
    await writeFile(join(cwd, '.flow-write-test'), 'ok')
    await unlink(join(cwd, '.flow-write-test'))
  } catch {
    writable = false
  }
  lines.push(`- 工作目录 ${writable ? '可写' : `不可写：${cwd}`}`)
  try {
    const catalog = await models()
    const list = Array.isArray(catalog) ? catalog : []
    lines.push(`- 模型目录：${list.length === 0 ? '一个都没探到（四阶模型名得自己写全）' : `${list.length} 个可用`}`)
  } catch {
    lines.push('- 模型目录：读不到（模型名得自己写全）')
  }
  return lines
}

/** 从消息对象里取出纯文本。 */
function messageTextOf(msg) {
  if (msg === null || msg === undefined || typeof msg !== 'object') return ''
  if (typeof msg.content === 'string') return msg.content
  if (Array.isArray(msg.content)) return textOf(msg.content)
  if (typeof msg.text === 'string') return msg.text
  return ''
}

/** 找最近一条 assistant 消息的正文。 */
function latestAssistantText(agent) {
  const sources = [
    agent?.session?.messages,
    agent?.messages,
    agent?.session?.history,
    agent?.session?.entries,
    typeof agent?.session?.getMessages === 'function' ? agent.session.getMessages() : undefined,
  ]
  for (const list of sources) {
    if (!Array.isArray(list)) continue
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const entry = list[i]
      const msg = entry?.message ?? entry
      if (msg?.role !== 'assistant') continue
      const text = messageTextOf(msg)
      if (text.trim() !== '') return text
    }
  }
  return ''
}

/** /flow-gate：从回复里抠自查表 JSON，给出可读的门控裁决。 */
function runFlowGate(invocation) {
  const input = typeof invocation?.rawInput === 'string' ? invocation.rawInput.trim() : ''
  const text = input !== '' ? input : latestAssistantText(invocation?.agent)
  const parsed = extractReadiness(text)
  if (parsed === undefined) {
    return {
      kind: 'success',
      text: '没找到自查表（需要包含 score 和 blindspots 的 JSON，或用 /flow-gate <JSON> 直接检查）。',
    }
  }
  const verdict = evaluateReadiness(parsed)
  const state = buttonState(verdict)
  const lines = [
    `${state.label}（${verdict.ready ? '可放行' : '未解锁'}）`,
    `分数：${verdict.score ?? '缺失'} / ${verdict.floor}`,
    verdict.unmet.length === 0 ? '盲区：五个维度全部达标' : `缺口：${verdict.unmet.join('；')}`,
    verdict.assumptions.length === 0
      ? '假设：0 条'
      : `假设：${verdict.assumptions.length} 条（${verdict.assumptions.join('；')}）`,
    `结论：${verdict.reason}`,
  ]
  return { kind: 'success', text: lines.join('\n') }
}

/**
 * 返回卸载函数，交给调用方挂到 ctx.effect 上。
 * 整段就是一条 ctx.inject：宿主有那个服务时才跑，服务晚到也能补上。
 */
export function createSlash(ctx, rt) {
  const { executeRun, listModelCatalog, refreshDetectedModels, snapshotsTool } = rt
  ctx.inject(['commands'], commandsCtx => {
    const commands = commandsCtx.get('commands')
    // 给 /act 那条静默通道留个句柄：面板按钮要直接调 handler，
    // 绕开 commands.execute 往会话日志里写 command/run 的那一层。
    pfState.commands = commands
    commandsCtx.effect(() => {
      const offFlow = commands.register({
        name: 'flow',
        description: '开工作模式：把当前任务按四阶跑（需求→规划→实施→质检）',
        input: { hint: '直接描述任务；留空则先问你' },
        handler: async invocation => {
          let gateCwd = cwdOf(commandsCtx, invocation.agent)
          const gateSettings = settingsOf()
          // 不在工作流目录里就先替他建出来，然后把这次的工作目录指过去。
          // 之后调 project_run 时会显式带上 cwd，所以这里改的值要一路传下去。
          //
          // 配了绝对 flowRoot 时，直接干在配置的那个目录里，不拒绝。
          // 以前这里是「配了绝对路径就不挪，让人自己切过去」——真机器上 656 个
          // 会话没一个 cwd 落在工作流目录里，于是 /flow 一次也没开起来过。
          // 配置写 flowRoot 的意思是「工作流固定在这儿」，不是「我会自觉切过去」。
          let created = false
          if (flowRootConfigured(gateSettings) && !insideFlow(gateCwd, gateSettings)) {
            const target = flowRootTargetOf(gateCwd, gateSettings)
            // 光挪不建：配置指向的目录不存在时，模型拿到的是一个不存在的 cwd，
            // 后面每一步写入都报 ENOENT，而且看不出来是目录没建。
            try {
              await mkdir(target, { recursive: true })
              gateCwd = target
              created = true
            } catch (error) {
              return {
                kind: 'error',
                text: `工作流目录建不出来：${target}\n${error?.message ?? String(error)}\n换个能写的盘，或者把 flowRoot 配成你确定有权限的绝对路径。`,
              }
            }
          }
          if (
            !flowRootConfigured(gateSettings) &&
            gateSettings.autoCreateFlowDir === true &&
            flowModeOf(gateSettings) === 'strict' &&
            !insideFlow(gateCwd, gateSettings)
          ) {
            const ensured = await ensureFlowRoot(gateCwd, gateSettings)
            // 判 moved 而不是 created：目录已经存在时 created 是 false，那样
            // 这次就不会把 cwd 告诉模型，project_run 退回会话默认目录，接着
            // 被门控拒掉——目录明明已经建好了。
            if (ensured.moved === true) {
              gateCwd = ensured.root
              created = true
            }
          }
          if (!insideFlow(gateCwd, gateSettings)) {
            return { kind: 'error', text: flowGateMessage(gateCwd, gateSettings) }
          }
          // 一旦确认在工作流目录里，就把模型配置落一份：状态栏立刻从「未启用」变成可用
          void writePanelFile(gateCwd, gateSettings)
          const text = invocation.rawInput.trim()
          const ask =
            text === ''
              ? '我要开工作模式跑一个任务，但我还没说是什么。请先问我一个问题，问出我要做什么。'
              : `我要开工作模式跑这个任务：${text}`
          const instruction = [
            ask,
            '',
            '从现在起按工作模式执行。第 1 段是硬门槛，不是走过场：',
            `· 用 ask_user_question 一次只问一个问题，问到你对我的真实意图有 ${INTENT_CONFIDENCE_FLOOR} 分把握为止；`,
            '· 每答一次重新评估，够了就停，别凑问题；',
            '· 我问过几个问题、你最后的把握是多少、哪些地方是你自己定的默认值，都要在调 project_run 时交上来，',
            `  低于 ${INTENT_CONFIDENCE_FLOOR} 分或一个问题都没问过，工具会直接报错、不开跑；`,
            '· 如果我说「就按这个做、别再问了」，传 override: true 并把我这句话写进 overrideReason。',
            ...(created === true
              ? [`· 调 project_run 时带上 cwd: "${gateCwd}"——工作目录已经建在这里，别再用会话默认目录。`]
              : []),
          ].join('\n')
          // 把指令真的交给模型。交不出去（老宿主）才退回原来的纯文本，
          // 让界面至少有内容，别静默什么都不发生。
          if (await steerInstruction(invocation.agent, instruction)) {
            return { kind: 'success', text: '已开工作模式，任务已交给模型。' }
          }
          // 交不出去的那个老宿主：原样把指令显示在界面上，内容和 steer 出去的完全一致。
          return { kind: 'success', text: instruction }
        },
      })
      const offStatusCmd = commands.register({
        name: 'flow-status',
        description: '看当前项目跑到第几段、返工几次',
        handler: async invocation => {
          const cwd = cwdOf(commandsCtx, invocation.agent)
          const lines = await listProjectLines(cwd)
          return {
            kind: 'success',
            text: lines.length === 0 ? '还没有项目。用 /flow 开一个。' : lines.join('\n'),
          }
        },
      })
      const offModelsCmd = commands.register({
        name: 'flow-models',
        description: '看四阶各用什么模型',
        handler: async () => {
          const settings = settingsOf()
          const route = (llmProvider, model) => (model === '' ? '继承主对话' : `${llmProvider}/${model}`)
          // 可用模型从 LLM 注册表现读，不写死。别人的 dsh 里装了什么就显示什么。
          const catalog = await listModelCatalog()
          const available =
            catalog.providers.length === 0
              ? [`  （没读到可用模型${catalog.error === undefined ? '' : `：${catalog.error}`}）`]
              : catalog.providers.map(group =>
                  group.failed === true
                    ? `  ${group.name}（${group.id}）：读取失败`
                    : `  ${group.name}（${group.id}）：${group.models.map(model => model.id).join(', ')}`,
                )
          return {
            kind: 'success',
            text: [
              '四阶分工与模型：',
              `1 需求：${settings.intentModel === '' ? '主对话当前模型' : settings.intentModel}（问清你要什么；主对话模型，插件改不了）`,
              `2 规划：${route(settings.planProvider === '' ? '默认路由' : settings.planProvider, settings.planModel)}（出施工任务书）`,
              `3 实施：${route(settings.buildProvider === '' ? '默认路由' : settings.buildProvider, settings.buildModel)}（照任务书干活）`,
              `4 质检：${route(settings.checkProvider === '' ? '默认路由' : settings.checkProvider, settings.checkModel)}（挑毛病，不合格打回）`,
              `返工上限 ${settings.maxRework} 次，并发 ${settings.maxConcurrentProjects} 个项目`,
              `自愈：单段失败重试 ${settings.maxStageRetries} 次，单段超时 ${settings.stageTimeoutMs > 0 ? `${Math.round(settings.stageTimeoutMs / 1000)} 秒` : '不限'}，锁超过 ${Math.round(settings.staleLockMs / 60000)} 分钟无心跳算遗留`,
              `快照：${settings.snapshotEnabled === true ? '每次实施前自动打一张，可回滚' : '已关闭（snapshotEnabled=false）'}`,
              `审美：${
                settings.aesthetic === 'off'
                  ? '关掉了，不注入排版规矩'
                  : settings.aesthetic === 'always'
                    ? '一律注入（PPT/网页/卡片/文档的硬规矩 + 中文排版）'
                    : 'auto：只在做 PPT/网页/卡片/文档时才注入'
              }`,
              '',
              '本机可用模型（现读的，不是写死的）：',
              ...available,
              '',
              '改模型：/flow-set 实施 hy4flash',
              '带 provider 的模型写成：/flow-set 实施 deepseek deepseek-v4.1-flash',
              `配置存于：${overrideFile()}`,
              `版权：${COPYRIGHT}　dsh-project-flow 由刘适开发与维护`,
              `许可：${LICENSE_NOTICE}`,
            ].join('\n'),
          }
        },
      })
      // Continue a project that was interrupted: crash, reload, or an abnormal stop.
      const offResumeCmd = commands.register({
        name: 'flow-resume',
        description: '接续被中断的项目：按磁盘上的产物重建上下文，从中断那段接着跑',
        input: { hint: '项目名；留空则先列出所有项目' },
        handler: async invocation => {
          const cwd = cwdOf(commandsCtx, invocation.agent)
          const project = invocation.rawInput.trim()
          if (project === '') {
            const lines = await listProjectLines(cwd)
            return {
              kind: 'success',
              text:
                lines.length === 0
                  ? '还没有项目。用 /flow 开一个。'
                  : ['要让哪个项目接着跑？用 /flow-resume 项目名', ...lines].join('\n'),
            }
          }
          const state = await readState(cwd, project)
          // 这段的每一句都是要模型去做的动作，所以整段走 steer；只留一句回执给界面。
          const instruction = [
            state === undefined
              ? `没找到项目「${project}」的 state.json。先调 project_doctor 看看 .project-flow 里剩下什么，别凭猜重建状态。`
              : `项目「${project}」现在：${statusLine(state)}`,
            '',
            state === undefined
              ? `体检结果出来后，再决定要不要调 project_resume，project="${project}"。`
              : `接下来调 project_resume，project="${project}"。它会把遗留锁、损坏的 state 处理掉，从中断的那一段接着跑，已经通过的段不重做。`,
          ].join('\n')
          if (await steerInstruction(invocation.agent, instruction)) {
            return { kind: 'success', text: `已让模型接续「${project}」。` }
          }
          return { kind: 'success', text: instruction }
        },
      })
      const offDoctorCmd = commands.register({
        name: 'flow-doctor',
        description: '体检 .project-flow 和运行环境：遗留锁、损坏的 state.json、Node/git/目录可写/模型目录',
        input: { hint: 'fix 表示顺手修状态文件；留空只报告' },
        handler: async invocation => {
          const cwd = cwdOf(commandsCtx, invocation.agent)
          const fix = invocation.rawInput.trim().toLowerCase() === 'fix'
          const actions = await sweep(cwd, settingsOf(), undefined, fix)
          const env = await environmentLines(cwd, () => listModelCatalog())
          const head =
            actions.length === 0
              ? '状态文件：没发现问题（没有遗留锁，state.json 都在，也没有悬空没收尾的阶段）。'
              : [
                  actions.length + ' 处需要处理（' + (fix ? '已尝试修复' : '只报告，未改动任何文件') + '）：',
                  ...actions,
                ].join('\n')
          return { kind: 'success', text: [head, ...env].join('\n') }
        },
      })
      // ── 状态栏的三个动作 ────────────────────────────────────
      // 状态栏（client.js）通过 remote.commands.execute 调这三个。
      // 它们都是用户点的，进会话日志是该有的：用户做过什么要留痕。
      const offStopCmd = commands.register({
        name: 'flow-stop',
        description: '停掉正在跑的项目：进度存盘，之后可以直接继续，已经跑过的段不重做',
        input: { hint: '项目名；留空则停掉当前所有在跑的' },
        handler: invocation => {
          if (pfState.panelStops.size === 0) {
            return { kind: 'success', text: '现在没有正在跑的项目，没有可停的。' }
          }
          const want = invocation.rawInput.trim()
          const targets = want === '' ? [...pfState.panelStops.keys()] : [want]
          const lines = []
          for (const name of targets) {
            const entry = pfState.panelStops.get(name)
            if (entry === undefined) {
              lines.push(`${name}：没在跑`)
              continue
            }
            entry.controller.abort(new StopRequested(name))
            lines.push(
              `${name}：已停，进度都在磁盘上。点状态栏的「继续」，或者跑 /flow-continue ${name}，从断点接着来。`,
            )
          }
          return { kind: 'success', text: lines.join('\n') }
        },
      })

      const offContinueCmd = commands.register({
        name: 'flow-continue',
        description: '从断点继续一个停住的项目：已经跑过的段不重做',
        input: { hint: '项目名；留空则自动挑最近停住的那个' },
        handler: async invocation => {
          const cwd = cwdOf(commandsCtx, invocation.agent)
          const settings = settingsOf()
          if (!insideFlow(cwd, settings)) {
            return { kind: 'error', text: flowGateMessage(cwd, settings) }
          }
          const wanted = invocation.rawInput.trim()
          const project = wanted === '' ? await pickResumable(cwd, settings) : wanted
          if (project === undefined) {
            return { kind: 'success', text: '没有停住的项目可续。用 /flow 开一个新的。' }
          }
          if (pfState.panelStops.has(project) || pfState.running.has(project)) {
            return { kind: 'error', text: `${project} 正在跑。要重新开始就先 /flow-stop ${project}。` }
          }
          if (pfState.running.size >= settings.maxConcurrentProjects) {
            return { kind: 'error', text: `同时只能跑 ${settings.maxConcurrentProjects} 个项目，先等一个跑完。` }
          }
          const plan = await buildResumePlan(cwd, project, settings)
          if (plan.kind === 'no-state') {
            return {
              kind: 'error',
              text: `找不到 ${project} 的 state.json，按产物也重建不出来。${plan.healed.join('；')}`,
            }
          }
          if (plan.kind === 'no-intent') {
            return { kind: 'error', text: `${project} 的 state.json 里没记下当初的意图和要求，接不上。` }
          }
          if (plan.kind === 'already-passed') {
            return { kind: 'success', text: `${project} 四阶已经走完，没有要续的活。` }
          }
          if (plan.kind === 'no-ticket') {
            return {
              kind: 'error',
              text: `${project} 没有可用的施工任务书（${ARTIFACT.plan} 缺失或格式不对），从实施段接不上。`,
            }
          }
          // 不 await：命令要立刻返回，状态栏靠 .project-flow 的文件变化自己刷。
          // 也故意不用 invocation.signal——那个信号跟着这次命令请求走，
          // 请求一结束就把整轮续跑掐了。
          const run = executeRun({ ...plan.options, parent: invocation.agent, signal: undefined })
          run.catch(error => {
            void logLine(cwd, project, `续跑失败：${messageOf(error)}`)
          })
          return {
            kind: 'success',
            text: `${project}：从第 ${plan.stage} 段接着跑（第${STAGE_LABEL[plan.stage] ?? '?'}）。已经跑过的段不重做。`,
          }
        },
      })

      /**
       * 看钱。用户明确要求过「项目完成后按各个模型的费率统计成人民币」。
       *
       * 数据源是 state.json 里的 cost 字段（每阶结束落盘），不是证据包——
       * 证据包只有 PASS 之后才有，中途停住就查不到账，等于白记。
       */
      const offCostCmd = commands.register({
        name: 'flow-cost',
        description: '看一个项目花了多少：分模型统计的 token 与人民币',
        input: { hint: '项目名；留空则列出全部有账的项目' },
        handler: async invocation => {
          const cwd = cwdOf(commandsCtx, invocation.agent)
          const wanted = invocation.rawInput.trim()
          const money = value => `¥${Number(value ?? 0).toFixed(2)}`

          const renderOne = (name, state) => {
            const cost = state?.cost
            if (cost === undefined || cost === null) {
              // 还在跑、或者这个项目是旧版本跑的：没有分模型账单，只有熔断快照里的总数。
              const spent = state?.watchdog?.spentUsd
              return spent === undefined || spent === null
                ? `${name}：还没有花费记录（第 ${state?.stage ?? '?'} 阶）。跑到第 2 阶结束就会开始记。`
                : `${name}：约 $${Number(spent).toFixed(4)}（旧版记录，没有分模型明细）`
            }
            const rows = Array.isArray(cost.breakdown) ? cost.breakdown : []
            const stages = Array.isArray(cost.byStage) ? cost.byStage : []
            const STAGE_NAME = { plan: '规划', search: '审美采集', build: '实施', check: '质检' }
            return [
              `${name}：${money(cost.spentCny)}（约 $${Number(cost.spentUsd ?? 0).toFixed(4)}，汇率 ${cost.cnyRate ?? 7.2}）`,
              `累计 ${Number(cost.totalTokens ?? 0).toLocaleString()} token（输入 ${Number(cost.tokens?.input ?? 0).toLocaleString()} / 输出 ${Number(cost.tokens?.output ?? 0).toLocaleString()}）`,
              ...(stages.length === 0
                ? []
                : [
                    '| 阶段 | 输入 | 输出 | 估算 |',
                    '|---|---|---|---|',
                    ...stages.map(
                      row =>
                        `| ${STAGE_NAME[row.stage] ?? row.stage} | ${Number(row.inputTokens ?? 0).toLocaleString()} | ${Number(row.outputTokens ?? 0).toLocaleString()} | ${money(row.estimatedCny)} |`,
                    ),
                  ]),
              ...(rows.length === 0
                ? ['（没有分模型明细）']
                : [
                    '| 模型 | 输入 | 输出 | 单价（$/M 入·出） | 估算 |',
                    '|---|---|---|---|---|',
                    ...rows.map(
                      row =>
                        `| ${row.model} | ${Number(row.inputTokens).toLocaleString()} | ${Number(row.outputTokens).toLocaleString()} | ${row.priceInput}·${row.priceOutput} | ${money(row.estimatedCny)} |`,
                    ),
                  ]),
              cost.updatedAt === undefined ? '' : `更新于 ${cost.updatedAt}`,
            ]
              .filter(line => line !== '')
              .join('\n')
          }

          if (wanted !== '') {
            const state = await readState(cwd, wanted)
            if (state === undefined) return { kind: 'error', text: `没有「${wanted}」这个项目。` }
            return { kind: 'success', text: renderOne(wanted, state) }
          }

          const watch = await watchRootOf(cwd, settingsOf())
          let names = []
          try {
            const entries = await readdir(join(watch, '.project-flow'), { withFileTypes: true })
            names = entries
              .filter(entry => entry.isDirectory())
              .map(entry => entry.name)
              .sort()
          } catch {
            names = []
          }
          const blocks = []
          let totalCny = 0
          for (const name of names) {
            const state = await readState(watch, name)
            if (state === undefined) continue
            if (state.cost === undefined && state.watchdog?.spentUsd === undefined) continue
            totalCny += Number(state.cost?.spentCny ?? 0)
            blocks.push(renderOne(name, state))
          }
          if (blocks.length === 0) {
            return { kind: 'success', text: '还没有任何花费记录。跑到第 2 阶结束就会开始记。' }
          }
          return {
            kind: 'success',
            text: [...blocks, '', `合计：${money(totalCny)}`].join('\n\n'),
          }
        },
      })

      /**
       * 本机每个可选模型的费率，以及这个数是怎么来的。
       *
       * 用户的要求是「检测设备中的可用模型，都做出费率，释放选择模型的自由」。
       * 所以这里把注册表读到的模型逐个列出来，标清楚哪个是内置价、
       * 哪个是估算、哪个是兜底——估的就是估的，不能让人当成报价去算预算。
       */
      const offPricesCmd = commands.register({
        name: 'flow-prices',
        description: '看本机所有可用模型的费率：哪个是已知价、哪个是估算',
        handler: async () => {
          const settings = settingsOf()
          const probed = await refreshDetectedModels()
          const models = pfState.detectedModelIds
          if (models.length === 0) {
            return {
              kind: 'success',
              text: [
                '没读到本机可用模型，价目表只能用内置的那几个。',
                probed.error === undefined ? '' : `原因：${probed.error}`,
                '这只影响「估价」，不影响跑任务——模型路由是 DSH 自己管的。',
              ]
                .filter(line => line !== '')
                .join('\n'),
            }
          }
          const overrides = parseOverrideTable(settings.priceTable)
          const catalog = priceCatalog(models, overrides)
          const grouped = { exact: [], builtin: [], family: [], fallback: [] }
          for (const row of catalog.rows) grouped[row.confidence].push(row)

          const fmt = row =>
            `  ${row.model}  ${row.input}/${row.output}  ${CONFIDENCE_LABEL[row.confidence]}${row.confidence === 'family' ? `（${row.label}）` : ''}`
          const lines = [
            `本机可用模型 ${models.length} 个，费率单位是「美元/百万 token」，写作 输入/输出：`,
            '',
            ...(grouped.exact.length === 0 ? [] : ['你配的：', ...grouped.exact.map(fmt)]),
            ...(grouped.builtin.length === 0 ? [] : ['内置已知价：', ...grouped.builtin.map(fmt)]),
            ...(grouped.family.length === 0 ? [] : ['按型号族估算：', ...grouped.family.map(fmt)]),
            ...(grouped.fallback.length === 0 ? [] : ['认不出型号，按最贵兜底：', ...grouped.fallback.map(fmt)]),
            '',
            `汇率 ${settings.cnyRate}（美元 → 人民币）。`,
            '要精确就写进配置的 priceTable，或者：/flow-set 价格 模型名 输入价 输出价',
            '「估算」那几档只是量级参考，不是厂商报价——按它算出来的预算要留余量。',
          ]
          return { kind: 'success', text: lines.join('\n') }
        },
      })

      /**
       * 这里原来注册过一个 `/flow-panel` 命令，专门给状态栏取数据用。
       *
       * 已经删掉，原因很重要：命令服务每执行一次都会往会话里追加
       * `command/run` 和带 text 的 `command/done`，界面把它们当消息渲染——
       * 于是「打开状态栏」这个纯查看动作，会在对话框里留下一条 JSON。
       * 用户报的「点一下对话框里就多一段看不懂的字」，根子就在这儿。
       *
       * 现在状态栏只走 HTTP 端口取数据，一次调用都不进会话。
       * 这个命令不再注册，所以就算某个旧缓存的前端还在调它，
       * 也只会得到「没有这个命令」——按宿主的规则，未知命令不写日志，
       * 对话里不会再出现任何东西。
       */

      // 一条命令回答「为什么看不见状态栏」，不用开浏览器控制台。
      const offPatternsCmd = commands.register({
        name: 'flow-patterns',
        description: '看版式库：攒了多少条骨架、哪些真被用过并过关',
        handler: async () => {
          const settings = settingsOf()
          const file = settings.aestheticLibrary === '' ? libraryPath() : settings.aestheticLibrary
          const library = await loadLibrary(file)
          const summary = librarySummary(library)
          const lines = [
            `版式库：${file}`,
            summary.total === 0
              ? '库还是空的。做一次视觉类任务就会去网上搜骨架，搜到的会存进来。'
              : `共 ${summary.total} 条（内置 ${summary.builtin} 条 + 采集 ${summary.learned} 条）` +
                ` · 按载体：${Object.entries(summary.byCarrier)
                  .map(([id, count]) => `${AESTHETIC_CARRIER_LABELS([id])} ${count}`)
                  .join('，')}`,
            summary.total === 0 ? '' : `被用过 ${summary.tried} 条，其中过关过 ${summary.proven} 条`,
            '',
            ...(summary.total === 0
              ? []
              : library.patterns
                  .slice()
                  .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
                  .slice(0, 20)
                  .map(
                    pattern =>
                      `- [${(pattern.score ?? 0) >= 0 ? '+' : ''}${pattern.score ?? 0}] ${pattern.name}（${AESTHETIC_CARRIER_LABELS([pattern.carrier])}）用 ${pattern.used ?? 0} 次 / 过 ${pattern.wins ?? 0} 次：${pattern.structure}`,
                  )),
            '',
            `审美模式：${settings.aesthetic}；采集：${settings.aestheticSearch}；每次取 ${settings.aestheticPatterns} 条`,
          ]
          return { kind: 'success', text: lines.filter(line => line !== '').join('\n') }
        },
      })
      const offDomainCmd = commands.register({
        name: 'flow-domain',
        description: '看领域配置：内置有哪些行当、你自己加的在不在、这次会用哪个',
        handler: async () => {
          const settings = settingsOf()
          const dir =
            settings.domainsDir === ''
              ? join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'project-flow', 'domains')
              : settings.domainsDir
          const user = await loadUserDomains(readdir, readFile, dir)
          const lines = [
            `领域目录：${dir}`,
            `当前配置：domain=${settings.domain}`,
            '',
            `内置 ${BUILTIN_DOMAINS.length} 个：${DOMAIN_IDS.join(' / ')}`,
            ...BUILTIN_DOMAINS.map(
              item =>
                `  - ${item.id}（${item.name}）：交付 ${item.deliverables.length} 项，验收 ${item.qaChecks.length} 条`,
            ),
            '',
            user.domains.length === 0
              ? '你自己加的领域：还没有。放一个 JSON 到上面那个目录就行，不用改代码。'
              : `你自己加的 ${user.domains.length} 个：${user.domains.map(item => `${item.id}（${item.name}）`).join(' / ')}`,
            ...(user.problems.length === 0 ? [] : ['', '有问题的文件：', ...user.problems.map(line => `  - ${line}`)]),
            '',
            '一个领域 JSON 长这样（最少这四个字段）：',
            '{',
            '  "id": "bakery",',
            '  "name": "烘焙",',
            '  "keywords": ["面包", "配方", "发酵"],',
            '  "deliverables": ["配方表", "工艺曲线"],',
            '  "planNote": ["写清发酵温度与时间"],',
            '  "buildRules": ["配方按烘焙百分比写"],',
            '  "qaChecks": ["含水率是否一致"]',
            '}',
            '',
            '切法：/flow-set 领域 fashion　（或 auto 让它自己认）',
          ]
          return { kind: 'success', text: lines.join('\n') }
        },
      })
      const offDiagCmd = commands.register({
        name: 'flow-diag',
        description: '状态栏自检：宿主有没有把 dsh-project-flow 的客户端入口放进启动图里',
        handler: () => {
          const lines = [`包名：dsh-project-flow（package.json 的 dsh.client 声明的客户端半边）`]
          const applyHits = pfState.clientHits.filter(hit => hit.stage === 'apply')
          const renderHits = pfState.clientHits.filter(hit => hit.stage === 'render')
          if (pfState.clientHits.length === 0) {
            lines.push('客户端回连：✗ 一次都没收到')
            lines.push('  → 浏览器根本没执行到我的 apply。问题在物化那一步，跟槽位、样式都无关。')
          } else {
            const stages = [...new Set(pfState.clientHits.map(hit => hit.stage))].join(', ')
            lines.push(
              `客户端回连：✓ 收到 ${pfState.clientHits.length} 次（apply ${applyHits.length} 次、render ${renderHits.length} 次，最近 ${pfState.clientHits[pfState.clientHits.length - 1].at}）`,
            )
            lines.push(`  见过的阶段：${stages}`)
            if (applyHits.length > 0 && renderHits.length === 0) {
              lines.push('  → apply 跑了，但组件一次都没渲染。这是槽位挂载这一层的事。')
            } else if (renderHits.length > 0) {
              lines.push('  → 组件渲染过了。界面上还是没有就是样式或被裁掉。')
            }
          }
          lines.push('')
          if (pfState.clientModules === undefined) {
            lines.push('clientModules 服务：取不到。这个 profile 可能没挂 Web 客户端，或者服务还没起来。')
            return { kind: 'success', text: lines.join('\n') }
          }
          let graph
          try {
            graph = pfState.clientModules.graph()
          } catch (error) {
            lines.push(`graph() 调用失败：${messageOf(error)}`)
            return { kind: 'success', text: lines.join('\n') }
          }
          const entries = Array.isArray(graph?.entries) ? graph.entries : []
          const mine = entries.find(entry => entry?.id === 'dsh-project-flow')
          lines.push(`启动图里的客户端入口共 ${entries.length} 个`)
          if (mine === undefined) {
            lines.push('')
            lines.push('✗ 图里没有 dsh-project-flow —— 宿主没把它当成客户端插件。')
            lines.push('  这一侧要修的是包清单，跟浏览器无关。')
            lines.push(
              `  图里现有的 id（前 40 个）：${entries
                .slice(0, 40)
                .map(entry => entry.id)
                .join(', ')}`,
            )
          } else {
            lines.push('')
            lines.push('✓ 图里有 dsh-project-flow —— 宿主认了，问题在浏览器那一侧。')
            lines.push(`  url：${mine.url}`)
            lines.push(`  rev：${mine.rev}`)
            lines.push(`  immediately：${mine.immediately === true}`)
            lines.push(`  inject：${JSON.stringify(mine.inject ?? [])}`)
          }
          try {
            const clientPath = pfState.clientModules.clientPath('dsh-project-flow')
            lines.push(`  clientPath：${clientPath ?? '（取不到：exports["./client"] 解析不出来）'}`)
          } catch (error) {
            lines.push(`  clientPath 取不到：${messageOf(error)}`)
          }
          // 落在哪个初始批次，决定它在页面启动的哪一步被取。bootstrap 是解析阻塞那一批，
          // 只有模块系统自己该在那儿；插件入口正常应该落在 application 里。
          const batches = Array.isArray(graph?.batches) ? graph.batches : []
          const mineBatch = batches.find(
            item => Array.isArray(item?.entries) && item.entries.includes('dsh-project-flow'),
          )
          lines.push(
            mineBatch === undefined
              ? '  批次：不在任何初始批次里（要靠别的包带进来）'
              : `  批次：${mineBatch.phase} · 同批 ${mineBatch.entries.length} 个入口 · ${mineBatch.url}`,
          )
          const mineWait = Array.isArray(mine.inject) ? mine.inject : []
          const missingDeps = mineWait.filter(dep => !entries.some(entry => entry?.id === dep))
          lines.push(
            missingDeps.length === 0
              ? `  inject 的包都在图里：${mineWait.join(', ') || '（无）'}`
              : `  ✗ inject 里这些包不在图里，它会一直等：${missingDeps.join(', ')}`,
          )
          return { kind: 'success', text: lines.join('\n') }
        },
      })

      // Change a stage's model at runtime; no restart, no config editing.
      const offSetCmd = commands.register({
        name: 'flow-set',
        description: '改某一阶段用的模型，改完立即生效不用重启',
        input: { hint: '比如：实施 hy4flash' },
        handler: async invocation => {
          const settings = settingsOf()
          const raw = invocation.rawInput.trim()
          if (raw === '') {
            return {
              kind: 'success',
              text: [
                '当前模型：',
                `2 规划：${settings.planModel === '' ? '继承' : settings.planModel}`,
                `3 实施：${settings.buildModel === '' ? '继承' : settings.buildModel}`,
                `4 质检：${settings.checkModel === '' ? '继承' : settings.checkModel}`,
                `返工上限：${settings.maxRework} 次`,
                `交付模式：${settings.deliveryMode}`,
                `语言：${settings.locale}`,
                '',
                '改法（先写阶段，再写值）：',
                '  /flow-set 实施 deepseek-v4.1-flash   只让实施段用这个模型',
                '  /flow-set 实施 清空                  这段回到继承主对话模型',
                '  /flow-set 重试 3                     返工上限',
                '  /flow-set 模式 lite                   交付模式：safe / quick / lite',
                '  /flow-set 语言 en                     界面与报告语言：zh-CN / en',
                '  /flow-set 门控 off                    关掉工作流目录检查',
                '',
                '模型名得是这个 profile 里真有的一个。写错了不会卡死，会自动退回主对话模型，但要多花一次调用。',
                '注意：第 1 阶需求跑在主对话，模型只能用界面顶部的选择器切，这里改不了。',
              ].join('\n'),
            }
          }
          const [stageRaw, ...rest] = raw.split(/\s+/u)
          const value = rest.join(' ').trim()
          // biome-ignore format: keep key pair on one line for domains.test sourceText check
          const stageMap = {
            规划: 'planModel',
            plan: 'planModel',
            实施: 'buildModel',
            build: 'buildModel',
            质检: 'checkModel',
            check: 'checkModel',
            意图: 'intentModel',
            intent: 'intentModel',
            重试: 'maxRework',
            rework: 'maxRework',
            并发: 'maxConcurrentProjects',
            concurrent: 'maxConcurrentProjects',
            审美: 'aesthetic',
            aesthetic: 'aesthetic',
            领域: 'domain', domain: 'domain',
            模式: 'deliveryMode',
            mode: 'deliveryMode',
            语言: 'locale',
            lang: 'locale',
            locale: 'locale',
            门控: 'flowGate',
            gate: 'flowGate',
            价格: 'priceTable',
            price: 'priceTable',
          }
          const key = stageMap[stageRaw]
          if (key === undefined) {
            return {
              kind: 'error',
              text: `不认识的阶段「${stageRaw}」。用 规划 / 实施 / 质检 / 重试 / 并发 / 价格 / 模式。`,
            }
          }
          if (value === '') return { kind: 'error', text: `要给「${stageRaw}」一个值。` }

          // 价格：/flow-set 价格 模型名 输入价 输出价
          // 用自己配的真价覆盖估算——估算那几档只是量级参考，不能拿来对账。
          if (key === 'priceTable') {
            const [modelName, inputRaw, outputRaw] = value.split(/\s+/u).filter(part => part !== '')
            if (modelName === undefined || inputRaw === undefined || outputRaw === undefined) {
              return {
                kind: 'error',
                text: '写法：/flow-set 价格 模型名 输入价 输出价（单位：美元/百万 token，例如 /flow-set 价格 glm-5.3 0.69 2.76）',
              }
            }
            const input = Number(inputRaw)
            const output = Number(outputRaw)
            if (!Number.isFinite(input) || !Number.isFinite(output) || input < 0 || output < 0) {
              return { kind: 'error', text: `价格要两个非负数，你给的是「${inputRaw}」「${outputRaw}」。` }
            }
            const current = parseOverrideTable(settingsOf().priceTable)
            const next = { ...current, [modelName]: { input, output } }
            await writeOverride({ priceTable: JSON.stringify(next) })
            return {
              kind: 'success',
              text: `已把 ${modelName} 的价设成 ${input}/${output}（美元/百万 token），下一轮生效。现在配了 ${Object.keys(next).length} 个模型的价。`,
            }
          }

          if (value === '清空' || value === 'reset') {
            await writeOverride({ [key]: '' })
            await writePanelFile(cwdOf(commandsCtx, invocation.agent), settingsOf())
            return { kind: 'success', text: `已把「${stageRaw}」恢复成继承当前模型。` }
          }
          if (key === 'deliveryMode') {
            // 只收三档。写错直接说清楚，不静默落成 safe 让人以为设置生效了。
            const mode = value.trim().toLowerCase()
            const normalized = normalizeDeliveryMode(mode)
            // 认得出是 lite 的别名，或者本来就是某个正式值，才算有效输入。
            // 光看 normalizeDeliveryMode 不行：它把不认识的都返回 safe，
            // 于是 `/flow-set 模式 随便写` 会被静默设成 safe。
            const known = DELIVERY_MODES.includes(mode) || normalizeDeliveryMode(mode) !== 'safe' || mode === 'safe'
            if (!known) {
              return {
                kind: 'error',
                text:
                  `「模式」只认 ${DELIVERY_MODES.join(' / ')}。` +
                  'safe = 四阶完整走；quick = 跳过规划和（判据全过时的）质检；' +
                  'lite = 更轻，没写判据也能跑，但结论只标未验证。',
              }
            }
            await writeOverride({ deliveryMode: normalized })
            await writePanelFile(cwdOf(commandsCtx, invocation.agent), settingsOf())
            return {
              kind: 'success',
              text:
                normalized === 'lite'
                  ? '已切到 lite（轻量）：跳过规划和质检两次子会话，验收交给判据或探测到的测试命令。一条判据都没写时结论只标「未验证」，不会写 PASS。'
                  : normalized === 'quick'
                    ? '已切到 quick（快速）：跳过规划；判据全过时也跳过质检，有任一条没过或有要求没写判据就照旧派子会话。'
                    : '已切回 safe（完整四阶）：规划、实施、质检各开一个子会话。',
            }
          }
          if (key === 'locale') {
            // 只认 zh-CN / en。写别的直接报错，不静默落成中文——
            // 用户以为切成了英文、实际还是中文，比报错更让人恼火。
            const raw = value.trim().toLowerCase()
            const known = [
              'zh',
              'zh-cn',
              'zh_cn',
              'cn',
              'chinese',
              '中文',
              '简体中文',
              'en',
              'en-us',
              'en_us',
              'english',
              '英文',
            ]
            if (!known.includes(raw)) {
              return {
                kind: 'error',
                text: `「语言」只认 zh-CN / en（也收 zh / 中文 / en / 英文）。你给的是「${value}」。`,
              }
            }
            const next = normalizeLocale(raw)
            await writeOverride({ locale: next })
            await writePanelFile(cwdOf(commandsCtx, invocation.agent), settingsOf())
            return {
              kind: 'success',
              text:
                next === 'en'
                  ? '已切到 English：报告、账单、状态栏的文案都用英文。机读字段（证据包键名、QA 报告前置块）不翻译，脚本照旧能读。'
                  : '已切回中文：报告、账单、状态栏的文案都用中文。',
            }
          }
          if (key === 'flowGate') {
            const mode = value.trim().toLowerCase()
            if (!FLOW_GATE_MODES.includes(mode)) {
              return {
                kind: 'error',
                text: `门控只认 ${FLOW_GATE_MODES.join(' / ')}。strict = 只在工作流目录里开（默认，目录会自动建），off = 不拦也不看名字。`,
              }
            }
            await writeOverride({ flowGate: mode })
            return {
              kind: 'success',
              text:
                mode === 'strict'
                  ? '已开启目录门控：只在工作流目录（或配置的 flowRoot）里能开工作模式。目录还不在登记，第一次开工会自动建好。'
                  : '已关掉目录门控：哪个目录都能开工作模式，产物落在当前工作区。',
            }
          }
          if (key === 'domain') {
            // auto 或者任何已存在的领域 id（含用户自己加的）
            if (value !== 'auto') {
              const dir =
                settingsOf().domainsDir === ''
                  ? join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'project-flow', 'domains')
                  : settingsOf().domainsDir
              const user = await loadUserDomains(readdir, readFile, dir)
              const known = [...user.domains.map(item => item.id), ...DOMAIN_IDS]
              if (!known.includes(value)) {
                return {
                  kind: 'error',
                  text:
                    `没有「${value}」这个领域。内置：${DOMAIN_IDS.join(' / ')}` +
                    (user.domains.length === 0
                      ? ''
                      : `；你自己加的：${user.domains.map(item => item.id).join(' / ')}`) +
                    '。也可以写 auto 让它按任务内容自己认。',
                }
              }
            }
            await writeOverride({ domain: value })
            return {
              kind: 'success',
              text:
                value === 'auto'
                  ? '已设为 auto：每次按任务内容自己判断这活是哪一行当。'
                  : `已把这个插件切到「${value}」口径，下一轮生效。`,
            }
          }
          if (key === 'aesthetic') {
            // 只收三个值。写错了直接说清楚，不要静默落成 auto 让人以为设置生效了。
            if (!AESTHETIC_MODES.includes(value)) {
              return {
                kind: 'error',
                text: `「审美」只认 ${AESTHETIC_MODES.join(' / ')}。auto = 检测到视觉载体才注入，off 关掉，always 一律注入。`,
              }
            }
            await writeOverride({ aesthetic: value })
            return {
              kind: 'success',
              text:
                value === 'off'
                  ? '已关掉审美约束，下一轮不再注入排版规矩。'
                  : value === 'always'
                    ? '已设成一律注入审美约束，纯代码任务也会带上中文排版那几条。'
                    : '已设为 auto：只有做 PPT/网页/卡片/文档这类活时才注入审美约束。',
            }
          }
          if (key === 'maxRework' || key === 'maxConcurrentProjects') {
            const number = Number(value)
            if (!Number.isInteger(number) || number < 0) {
              return { kind: 'error', text: `「${stageRaw}」要一个非负整数，你给的是「${value}」。` }
            }
            await writeOverride({ [key]: number })
            return { kind: 'success', text: `已设「${stageRaw}」= ${number}，立即生效。` }
          }
          // 模型值可以是三种写法：
          //   hy4flash                     → 沿用当前 provider
          //   deepseek/deepseek-v4.1-flash → 斜杠写法，同时改 provider
          //   deepseek deepseek-v4.1-flash → 两个词，同时改 provider
          // 客户端下拉给的是第三种（值和显示分开），斜杠写法留给手打。
          const stageKeys = { plan: 'plan', build: 'build', check: 'check' }
          const tokens = rest.filter(token => token !== '')
          let provider = ''
          let modelValue = value
          if (tokens.length >= 2) {
            provider = tokens[0]
            modelValue = tokens.slice(1).join(' ')
          } else if (tokens.length === 1 && tokens[0].includes('/')) {
            const cut = tokens[0].indexOf('/')
            provider = tokens[0].slice(0, cut)
            modelValue = tokens[0].slice(cut + 1)
          }

          if (stageKeys[key] !== undefined && provider !== '') {
            await writeOverride({ [key]: modelValue, [`${stageKeys[key]}Provider`]: provider })
            await writePanelFile(cwdOf(commandsCtx, invocation.agent), settingsOf())
            return {
              kind: 'success',
              text: `已把「${stageRaw}」设成 ${provider}/${modelValue}，立即生效，不用重启。`,
            }
          }

          await writeOverride({ [key]: value })
          await writePanelFile(cwdOf(commandsCtx, invocation.agent), settingsOf())
          return {
            kind: 'success',
            text: `已把「${stageRaw}」设成 ${value}，立即生效，不用重启。下次跑任务就用它。`,
          }
        },
      })
      const offSnapshotsCmd = commands.register({
        name: 'flow-snapshots',
        description: '列出一个项目的全部快照，回滚时挑目标用',
        input: { hint: '项目名' },
        handler: async invocation => {
          const cwd = cwdOf(commandsCtx, invocation.agent)
          const project = invocation.rawInput.trim()
          if (project === '') {
            const lines = await listProjectLines(cwd)
            return {
              kind: 'success',
              text:
                lines.length === 0
                  ? '还没有项目。用 /flow 开一个。'
                  : ['要让哪个项目的快照？用 /flow-snapshots 项目名', ...lines].join('\n'),
            }
          }
          const result = await snapshotsTool.execute({ project }, { agent: invocation.agent })
          return { kind: 'success', text: [result.line, ...result.entries].join('\n') }
        },
      })
      const offGateCmd = commands.register({
        name: 'flow-gate',
        description: '检查最近一条回复里的需求完备度自查表是否过门控',
        input: { hint: '可选：直接粘贴包含自查表 JSON 的文本' },
        handler: invocation => runFlowGate(invocation),
      })
      return () => {
        offFlow()
        offStatusCmd()
        offModelsCmd()
        offResumeCmd()
        offDoctorCmd()
        offStopCmd()
        offContinueCmd()
        offCostCmd()
        offPricesCmd()
        offDiagCmd()
        offPatternsCmd()
        offDomainCmd()
        offSnapshotsCmd()
        offSetCmd()
        offGateCmd()
      }
    })
  })
}
