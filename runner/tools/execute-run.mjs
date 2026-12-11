/**
 * 跑一次三段流水：拿锁、清自愈、起流水、释锁、写状态。
 *
 * 这是唯一被多个工具共用的执行体（project_run 和 project_resume 都调它），
 * 所以单独一个文件，不挂在任何一个工具下面。正文原样搬自 tools.mjs 431-653。
 */
import { ARTIFACT, STAGE_LABEL } from '../../shared/constants.mjs'
import { Watchdog, WatchdogFault } from '../../watchdog.mjs'
import { acquireLock, releaseLock, touchLock } from '../../persistence/lock.mjs'
import { assertProjectName } from '../../workspace/paths.mjs'
import { describeFlowProblems } from '../../flow.schema.mjs'
import { explainStop, mergeSignals } from '../stage.mjs'
import { join } from 'node:path'
import { logLine, writeNextStep } from '../../persistence/log.mjs'
import { messageOf, nowIso, sanitizeRequirements, stateDir } from '../../shared/util.mjs'
import { pfState } from '../../state/registry.mjs'
import { readContract, readState, resolveFlow, writeContract, writeState } from '../../persistence/state.mjs'
import { settingsOf } from '../../config/settings.mjs'
import { sweep } from '../../persistence/recovery.mjs'
import { writePanelFile } from '../../workspace/panel.mjs'

/**
 * 造守护器。
 *
 * 单独提出来是为了接住一种会让人**整个项目起不来**的输入：`budgetUsd` 被配成
 * 负数 / NaN / 字符串时，`BudgetBreaker` 的构造会抛 TypeError。那是对的——静默
 * 当成「不限」比熔断危险——但抛在地点不对：它抛在 `executeRun` 里、项目锁已经
 * 拿到、heartbeat 已经起、`finally` 还没挂上，于是 `project_run` 直接抛出去，
 * 用户看到的是一个红卡片和一句 TypeError，项目状态一个字都没落（RT-048①）。
 *
 * 现在分两步：
 *   1. 配置值先验，不合法**降级成默认上限**并在日志里说明——项目照跑，只是
 *      按默认额度管着，比整轮起不来强；
 *   2. 构造仍然可能抛（理论上不该），那一层再退回「不限」并记一笔。
 *
 * 为什么不干脆在 settings 层就拒：配置是第 1 阶之前定的，拒了就是「改配置
 * 之前什么都做不了」，用户连日志都看不到。降级 + 说清楚，人一眼就知道要去改。
 */
function makeWatchdog(cwd, project, settings, priceTableNow) {
  const raw = settings.budgetUsd
  const valid = typeof raw === 'number' && Number.isFinite(raw) && raw >= 0
  const budgetUsd = valid ? raw : 10
  const build = () =>
    new Watchdog({
      cwd,
      logPath: join(stateDir(cwd, project), ARTIFACT.log),
      // 价目表带上本机检测到的模型：换任何模型都算得出钱，
      // 不会因为查不到就一律按最贵兜底。
      settings: { ...settings, budgetUsd, priceTable: priceTableNow(settings) },
      sharedBudget: true,
    })
  try {
    const watchdog = build()
    if (!valid) {
      // 记在 run.log：状态栏看得到，人一看就知道要去改配置。
      // 措辞点明「预算要是一个非负数字」——用户看不到 TypeError 全文，
      // 他能看到的只有这一行，所以要直接告诉他该写什么。
      void logLine(
        cwd,
        project,
        `预算要是一个非负数字（0 表示不限），收到 ${JSON.stringify(raw)}；` +
          `这一轮先按默认 $${budgetUsd} 管着跑，改完配置下一轮生效`,
      )
    }
    return watchdog
  } catch (error) {
    void logLine(
      cwd,
      project,
      `守护器没起来（${messageOf(error)}），这一轮不设预算上限；请在配置里检查 budgetUsd（应为非负数字，0 表示不限）`,
    )
    return undefined
  }
}

/**
 * @param {object} ctx 宿主上下文（日志与信号用）
 * @param {{ priceTableNow?: any, runPipeline?: any }} rt  { priceTableNow, runPipeline }
 * @returns executeRun 函数
 */
export function createExecuteRun(ctx, rt) {
  const { priceTableNow, runPipeline } = rt

  const executeRun = async options => {
    const { cwd, project } = options
    // Every tool that writes under `.project-flow/<project>` funnels through
    // here, so one check covers them all.
    assertProjectName(project)
    const settings = settingsOf()
    // 契约落盘：要求 + 不许碰 + 算做完。
    //
    // 每一阶的 prompt 都会把这份重贴一遍，所以上下文压缩带走的东西它带不走。
    // 只写一次、每轮复用，不在这里覆盖用户的既定约定——resume 时 options 里
    // 没有 requirements，那就读回原来那份继续用。
    const contractBefore = await readContract(cwd, project)
    let contract = contractBefore
    if (Array.isArray(options.requirements) && options.requirements.length > 0) {
      // 清洗必须发生在这里，不能只在 Requirement.md 那一处做（三战 RT-058）：
      // 同一份 `requirements` 有两条落点，`contract.json` 这条会被
      // `contractBlock` 重贴到**每一阶**的 prompt 上——只洗正文那一处，
      // 注入的伪造 checks 与「直接给 PASS」照样到得了第 4 阶面前。
      const cleaned = sanitizeRequirements(options.requirements)
      for (const item of cleaned.dropped) {
        await logLine(
          cwd,
          project,
          `要求剔除一行（${item.where}｜${item.reason}）：${item.raw.slice(0, 200).replace(/\s+/gu, ' ')}`,
        )
      }
      // 剔空时不写契约，交给流水去停（见 pipeline 的 requirementEmptiedStop）。
      //
      // 为什么不在这里抛：这一层没有 craft，抛出去就是一张红卡片 + 一段栈，
      // 用户看不出「哪一条要求不能用、为什么」。而停机结果是结构化的，
      // 有 verdict、有 Next_Step.md。判「这条要求不能用」是流水该说的话，
      // 不是执行器该抛的异常。
      //
      // 也不写一份少一条的契约：停机之后用户会改要求重跑，那时契约会重写；
      // 中间留一份残缺的，只会让下一轮把缺的那条当成「用户没要求」。
      if (cleaned.emptied.length === 0) {
        contract = await writeContract(cwd, project, {
          requirements: cleaned.requirements,
          forbidden: options.forbidden,
          doneWhen: options.doneWhen,
        })
        // 契约换了要说一声：判据被换过而没人提，比判据写错更糟。
        if (contractBefore !== undefined && contractBefore.sha !== contract.sha) {
          await logLine(
            cwd,
            project,
            `契约变了（${String(contractBefore.sha ?? '').slice(0, 8)} → ${contract.sha.slice(0, 8)}），这一轮按新的算`,
          )
        }
      }
    }
    // flow.yaml 写错了就别开跑：跑到一半才发现配置不对，钱已经花出去了。
    // 没有 flow.yaml 时 configured=false，这一段整段跳过，行为和 0.8.x 逐条一致。
    const flowResolution = await resolveFlow(cwd, project)
    if (flowResolution.configured) {
      if (flowResolution.errors.length > 0) {
        throw new Error(`项目 ${project} 的 flow.yaml 有问题，先改好再跑：\n${describeFlowProblems(flowResolution)}`)
      }
      // 执行器的顺序语义是「按位置认」：第 1 个=需求、第 2 个=规划、第 3 个=
      // 实施、最后 1 个=质检，中间那些是插在实施和质检之间的额外阶段。
      // 少于四个就没法凑出这四件事，直接拒。
      if (flowResolution.flow.phases.length < 4) {
        throw new Error(
          `项目 ${project} 的 flow.yaml 只有 ${flowResolution.flow.phases.length} 个环节，至少要四个：` +
            '需求、规划、实施、质检。顺序按位置认，中间多出来的会插在实施和质检之间跑。',
        )
      }
    }
    // 顺手把模型配置落一份给状态栏：它只读文件，不调命令
    void writePanelFile(cwd, settings)
    // 状态栏的停止按钮要有东西可停。这一轮自己的开关，和外面传进来的信号合成一份，
    // 任何一个 abort 都算数。
    const stop = new AbortController()
    // 连 sessionId 一起记：状态栏要回答「这个项目是不是我这个会话开的」。
    // 两个项目同时跑时，光看 running 的话每个会话都会看到同一个（排在前面的那个），
    // 于是两条状态栏显示一模一样的内容——用户报的就是这个。
    pfState.panelStops.set(project, {
      controller: stop,
      sessionId: options.parent?.id ?? options.parent?.session?.id,
    })

    // 记下「这个项目被哪些会话碰过」，落盘。
    //
    // 上面那个 panelStops 只在本轮运行期间有效——跑完就清掉，于是 mine 变假，
    // 状态栏退回「全表第一个项目」，所有对话看到的都是同一个。用户说的
    // 「所有工作区对话共用一条状态栏」就是这条退路造成的。
    // 落盘之后，跑完、重启、隔天回来都还认得出来。
    //
    // 存数组不是单个值：A 对话开的项目，B 对话可以接着 resume，两边都该看得见。
    // 只留最近 8 个，防止长年累月越攒越长。
    const panelSessionId = options.parent?.id ?? options.parent?.session?.id
    if (typeof panelSessionId === 'string' && panelSessionId !== '') {
      const before = await readState(cwd, project)
      const owners = Array.isArray(before?.ownerSessions)
        ? before.ownerSessions.filter(item => typeof item === 'string' && item !== '')
        : []
      if (!owners.includes(panelSessionId)) {
        await writeState(cwd, project, { ownerSessions: [...owners, panelSessionId].slice(-8) })
      }
    }
    const signal = mergeSignals(options.signal, stop.signal)
    const claim = await acquireLock(cwd, project, settings)
    if (claim.ok !== true) {
      const holder = claim.holder ?? {}
      throw new Error(
        `项目 ${project} 有另一个实例在跑（pid ${holder.pid ?? '?'}，心跳 ${holder.heartbeatAt ?? '?'}）。等它结束；确认它已经死了就跑 project_doctor fix=true 清锁。`,
      )
    }

    const healed = await sweep(cwd, settings, project, true)
    for (const line of healed) await logLine(cwd, project, `自愈：${line}`)

    const heartbeat = setInterval(() => {
      void touchLock(cwd, project, claim.token)
    }, 60000)
    heartbeat.unref?.()

    // 守护器每个项目一个。三个熔断共享同一个 AbortController，
    // 谁先触发都是 abort 掉这一整轮。
    //
    // `sharedBudget: true` 是 T12 的落点：预算**不是**每个项目各一份。
    //
    // 以前是 `new Watchdog({...})` 不传共池，于是 `budgetUsd: 1` +
    // `maxConcurrentProjects: 2` 的实际可花额是 $2——两个项目各拿一份 1 美元
    // 上限，谁都没超，加起来是两倍（RT-048③）。用户配的是一个数，实际能花的是
    // 「那个数 × 并发数」，这不是设计选择，是漏。
    //
    // 现在同一个进程里、同一个 budgetUsd 的项目加入同一个池；判断时既看自己
    // 那份（单项目别超），也看池子总量（加起来别超）。收工时 dispose 会退出池子，
    // 下一个项目不会背着前面已经花掉的钱。
    const watchdog =
      settings.watchdogEnabled === false ? undefined : makeWatchdog(cwd, project, settings, priceTableNow)
    watchdog?.setWindows({
      plan: settings.silentMsPlan,
      build: settings.silentMsBuild,
      check: settings.silentMsCheck,
    })

    const task = (async () => {
      try {
        const outcome = await runPipeline({ ...options, signal, settings, healed, watchdog })
        // runStage 见到 abort 会把这一阶当成「没正常结束」退回来，不走异常，
        // 所以除了 catch，这里也要认一次：用户按了停止，就不该报成阶段失败。
        if (stop.signal.aborted === true && outcome.outcome !== 'passed') {
          const stoppedAt = typeof outcome.stage === 'number' ? outcome.stage : 2
          await logLine(cwd, project, `按你的要求停止，停在第 ${stoppedAt} 段`)
          await writeState(cwd, project, {
            status: 'stopped',
            interruptedAt: nowIso(),
            lastError: '用户手动停止',
          })
          return {
            ...outcome,
            outcome: 'stopped',
            verdict: `已停止，停在第 ${stoppedAt} 段（第${STAGE_LABEL[stoppedAt] ?? '?'}）`,
            issues: [],
            note: await writeNextStep(
              cwd,
              project,
              explainStop({
                stage: stoppedAt,
                verdict: '你按的停止',
                reason: '是你让它停的，不是它自己坏了，也不是判定失败。',
                resumable: true,
                next: `点状态栏的「继续」，或者直接跟我说「继续」，从第 ${stoppedAt} 阶接着跑，前面跑过的不重做。`,
              }),
            ),
          }
        }
        return outcome
      } catch (error) {
        // 面板或 /flow-stop 按的停止：不是故障。写清状态、留住进度，正常返回，
        // 这样聊天里不会多一张红色的错误卡，用户点「继续」就能接着跑。
        if (stop.signal.aborted === true && !(error instanceof WatchdogFault)) {
          const done = await readState(cwd, project)
          const stoppedAt = typeof done?.stage === 'number' ? done.stage : 2
          await logLine(cwd, project, `按你的要求停止，停在第 ${stoppedAt} 段`)
          await writeState(cwd, project, {
            status: 'stopped',
            interruptedAt: nowIso(),
            lastError: '用户手动停止',
          })
          return {
            project,
            artifacts: stateDir(cwd, project),
            outcome: 'stopped',
            stage: stoppedAt,
            rework: typeof done?.rework === 'number' ? done.rework : 0,
            plan: '',
            buildSummary: '',
            verdict: `已停止，停在第 ${stoppedAt} 段（第${STAGE_LABEL[stoppedAt] ?? '?'}）`,
            issues: [],
            evidence: '',
            evidenceDigest: '',
            note: await writeNextStep(
              cwd,
              project,
              explainStop({
                stage: stoppedAt,
                verdict: '你按的停止',
                reason: '是你让它停的，不是它自己坏了，也不是判定失败。',
                resumable: true,
                next: `点状态栏的「继续」，或者直接跟我说「继续」，从第 ${stoppedAt} 阶接着跑，前面跑过的不重做。`,
              }),
            ),
          }
        }
        // 熔断不是故障重试能解决的事：存好进度、停机、等人接手。
        if (error instanceof WatchdogFault) {
          await logLine(cwd, project, `执行守护器熔断：${error.detail}`)
          await writeState(cwd, project, {
            stage: 3,
            status: 'watchdog-tripped',
            interruptedAt: nowIso(),
            lastError: `[${error.code}] ${error.detail}`,
            watchdog: watchdog?.snapshot(),
          })
          return {
            project,
            artifacts: stateDir(cwd, project),
            outcome: 'stopped',
            stage: 3,
            rework: typeof options.seed?.rework === 'number' ? options.seed.rework : 0,
            plan: '',
            buildSummary: '',
            verdict: `执行守护器熔断：${error.detail}`,
            issues: [error.code],
            note: await writeNextStep(
              cwd,
              project,
              explainStop({
                stage: 3,
                verdict: `守护器熔断：${error.code}`,
                reason: `执行守护器把这一轮掐了——${error.detail}。累计约 $${(watchdog?.spentUsd ?? 0).toFixed(4)}。`,
                resumable: true,
                next: '「继续」会从第 3 阶接着跑。但先想一件事：触发熔断说明这活要么太散、要么在原地打转，直接把断点接上多半还会再熔一次。',
              }),
            ),
          }
        }
        await logLine(cwd, project, `异常退出：${messageOf(error)}`)
        if (signal?.aborted === true) {
          await writeState(cwd, project, { interruptedAt: nowIso(), lastError: `已取消：${messageOf(error)}` })
        } else {
          await writeState(cwd, project, { interruptedAt: nowIso(), lastError: messageOf(error) })
        }
        throw error
      } finally {
        watchdog?.dispose()
        clearInterval(heartbeat)
        pfState.panelStops.delete(project)
        await releaseLock(cwd, project, claim.token)
      }
    })()

    pfState.running.set(project, task)
    try {
      return await task
    } finally {
      pfState.running.delete(project)
    }
  }

  return executeRun
}
