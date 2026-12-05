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
import { messageOf, nowIso, stateDir } from '../../shared/util.mjs'
import { pfState } from '../../state/registry.mjs'
import { readContract, readState, resolveFlow, writeContract, writeState } from '../../persistence/state.mjs'
import { settingsOf } from '../../config/settings.mjs'
import { sweep } from '../../persistence/recovery.mjs'
import { writePanelFile } from '../../workspace/panel.mjs'

/**
 * @param ctx 宿主上下文（日志与信号用）
 * @param rt  { priceTableNow, runPipeline }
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
    contract = await writeContract(cwd, project, {
      requirements: options.requirements,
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
        `项目 ${project} 的 flow.yaml 只有 ${flowResolution.flow.phases.length} 个环节，至少要四个：`
        + '需求、规划、实施、质检。顺序按位置认，中间多出来的会插在实施和质检之间跑。',
      )
    }
  }
  const activeFlow = flowResolution.flow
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
    throw new Error(`项目 ${project} 有另一个实例在跑（pid ${holder.pid ?? '?'}，心跳 ${holder.heartbeatAt ?? '?'}）。等它结束；确认它已经死了就跑 project_doctor fix=true 清锁。`)
  }

  const healed = await sweep(cwd, settings, project, true)
  for (const line of healed) await logLine(cwd, project, `自愈：${line}`)

  const heartbeat = setInterval(() => {
    void touchLock(cwd, project)
  }, 60000)
  heartbeat.unref?.()

  // 守护器每个项目一个。三个熔断共享同一个 AbortController，
  // 谁先触发都是 abort 掉这一整轮。
  const watchdog = settings.watchdogEnabled === false
    ? undefined
    : new Watchdog({
      cwd,
      logPath: join(stateDir(cwd, project), ARTIFACT.log),
      // 价目表带上本机检测到的模型：换任何模型都算得出钱，
      // 不会因为查不到就一律按最贵兜底。
      settings: { ...settings, priceTable: priceTableNow(settings) },
    })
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
          note: await writeNextStep(cwd, project, explainStop({
          stage: stoppedAt,
          verdict: '你按的停止',
          reason: '是你让它停的，不是它自己坏了，也不是判定失败。',
          resumable: true,
          next: `点状态栏的「继续」，或者直接跟我说「继续」，从第 ${stoppedAt} 阶接着跑，前面跑过的不重做。`,
        })),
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
          note: await writeNextStep(cwd, project, explainStop({
          stage: stoppedAt,
          verdict: '你按的停止',
          reason: '是你让它停的，不是它自己坏了，也不是判定失败。',
          resumable: true,
          next: `点状态栏的「继续」，或者直接跟我说「继续」，从第 ${stoppedAt} 阶接着跑，前面跑过的不重做。`,
        })),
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
          note: await writeNextStep(cwd, project, explainStop({
          stage: 3,
          verdict: `守护器熔断：${error.code}`,
          reason: `执行守护器把这一轮掐了——${error.detail}。累计约 $${(watchdog?.spentUsd ?? 0).toFixed(4)}。`,
          resumable: true,
          next: '「继续」会从第 3 阶接着跑。但先想一件事：触发熔断说明这活要么太散、要么在原地打转，直接把断点接上多半还会再熔一次。',
        })),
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
      await releaseLock(cwd, project)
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
