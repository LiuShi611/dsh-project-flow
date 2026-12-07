/**
 * 三段流水本体：规划 → 实施 → 质检 → 返工。
 */
import { detectTestCommand, runTestCommand, costOf, collectFileChanges, extractRisks, buildEvidence, writeEvidence, evidenceSummary } from '../evidence.mjs'
import { resolveAesthetic, planNote, ceilingPlanNote, buildRules, checkRules } from '../aesthetic.mjs'
import { libraryPath, loadLibrary, mergePatterns, saveLibrary, pickPatterns, describePatterns, feedbackPatterns } from '../aesthetic-library.mjs'
import { join, basename } from 'node:path'
import { homedir } from 'node:os'
import { loadUserDomains, resolveDomain, domainPlanNote, domainBuildRules, domainQaChecks } from '../domains.mjs'
import { readdir, readFile } from 'node:fs/promises'
import { shouldUseDesktop, desktopBuildNote, desktopQaNote } from '../desktop.mjs'
import { criteriaInPlay, describeAssertions, gateAssertions, renderQaFrontMatter } from '../checks/assertion.mjs'
import { allowedCommandsOf, runRequirementChecks } from '../checks/command.mjs'
import { buildCheckEntries, parseRequirementChecks, renderRequirementChecks, requirementFingerprint, stripInlineCheck } from '../checks/requirement.mjs'
import { normalizeDeliveryMode, snapshotExcludesOf } from '../config/settings.mjs'
import { mergeIssueRounds, normalizeIncomingIssues, parseIssueBlock, parseIssueTables, renderFixLog, renderKnownIssues } from '../issues/issue.mjs'
import { logLine, writeNextStep } from '../persistence/log.mjs'
import { appendArtifact, contractBlock, readArtifact, readContract, readRequirementFingerprint, readState, resolveFlow, saveArtifact, saveRequirementFingerprint, writeState } from '../persistence/state.mjs'
import { priceOf } from '../pricing/estimate.mjs'
import { AESTHETIC_CARRIER_LABELS, BUILDER_RULES, PLANNER_PROMPT, QA_PROMPT, SEARCH_RULES } from '../prompts/rules.mjs'
import { checkLedgerCoverage, commitLedgerEntry, recordFileWrite } from '../rollback/ledger.mjs'
import { attemptDiff, buildSummaryFiles, diagnoseEmptyError, explainStop, mergeSignals, runStage, stageContext, ticketBlock } from './stage.mjs'
import { describeReconcile, reconcileAfterFault } from './reconcile.mjs'
import { ARTIFACT, BLINDSPOT_LABELS, STAGE_NO_OF } from '../shared/constants.mjs'
import { fileSha256, messageOf, normalizePaths, nowIso, parseJsonBlock, stateDir } from '../shared/util.mjs'
import { attemptFiles, snapshotCommand, snapshotDiff, takeSnapshot } from '../snapshot/repo.mjs'
import { listFiles, previewImageParts } from '../workspace/panel.mjs'
import { hitsForbidden, stageModelOf } from '../workspace/paths.mjs'
// 只借一个故障码常量：预算超限和别的熔断要分开处置，靠字符串比对太脆。
import { FAULT } from '../watchdog.mjs'

export function createPipeline(ctx) {

  const runPipeline = async options => {
    // 这些字段本来由 DSH 那边的调用方给。CLI 入口（bin/flow.mjs）不经过那一层，
// 少传一个就炸在 `healed.length` 上——外部入口不该被这种默认值问题挡住，
// 所以能给默认值的都给上。
    const {
      cwd, project, intent, requirements = [], checks = [], constraints,
      confirmation, maxRework, parent, signal, seed, settings,
      healed = [], mode, watchdog,
    } = options
    /**
     * 返工上限。
     *
     * 必须在这一层补默认值。DSH 那边从 settings 传进来，而 CLI 那条路
     * （bin/flow.mjs）以前压根不传——`options.maxRework` 是 undefined，
     * 判断就成了 `rework > undefined`，永远 false。后果是判据不过就一直返工，
     * 没有上限，一路烧钱，而用户看着 `--max-rework 0` 完全想不通为什么不生效。
     */
    const reworkLimit = Number.isInteger(maxRework)
      ? maxRework
      : Number.isInteger(settings?.maxRework) ? settings.maxRework : 2
    const artifacts = stateDir(cwd, project)

    /**
     * 交付模式。
     *
     *   safe（默认）—— 规划、实施、质检各开一个子会话，四阶完整走。
     *   quick        —— 跳过规划和质检这两次子会话：任务书直接用 Requirement.md
     *                   原文，质检只在「每条要求都有 check 且全过」时才免掉模型。
     *
     * quick 省的是两次子会话的钱和时间，不是省掉判断：命令的退出码照样逐条跑，
     * 有任何一条没过、或者有要求压根没写 check，立刻退回派子会话，跟 safe 一样。
     *
     * 为什么要有这个：一件「把日志级别从 info 改成 debug」的小事，也走完整四阶的话，
     * 用户会觉得还不如直接跟 agent 说。流程重不重，取决于它配不配得上这件事。
     */
    const quickMode = normalizeDeliveryMode(settings.deliveryMode) === 'quick'
    const routeNotes = []
    const noteRoute = note => {
      if (typeof note === 'string' && note !== '' && !routeNotes.includes(note)) routeNotes.push(note)
    }
    const healedNote = healed.length === 0 ? '' : `自愈记录：${healed.join('；')}`
    let snapshotNote = ''
    /**
     * 断言汇总。给外部入口（bin/flow.mjs）用：那边要打印「判据 5/5 过」，
     * 而 gate / assertions 都是第 4 阶的局部变量。
     *
     * 放在这一层由 craft 兜一下，所有返回点都带得上，不用一个个调用点去传。
     * 没跑到第 4 阶就停的时候保持 null——那是「还没验」，不是「零条验过」，
     * 两者在报告里必须长得不一样。
     */
    let assertionSummary = null
    const craft = patch => ({
      project,
      artifacts,
      issues: [],
      assertions: assertionSummary,
      ...patch,
      note: [patch.note, healedNote, snapshotNote, ...routeNotes]
        .filter(part => typeof part === 'string' && part !== '')
        .join(' '),
    })

    // Snapshots are the rollback substrate: one before every build attempt, so
    // the answer to "put the workspace back the way it was" already exists by
    // the time anyone asks. A missing git downgrades to a warning, never a stop.
    const excludes = snapshotExcludesOf(settings)
    const snapshotsOn = settings.snapshotEnabled === true
    // 快照保留上限：0 表示不截断，只增不删（老行为）。
    const snapshotKeep = Number.isInteger(settings.snapshotKeep) ? settings.snapshotKeep : 40
    const snap = async label => {
      if (!snapshotsOn) return ''
      const result = await takeSnapshot(cwd, project, label, { excludes, keep: snapshotKeep })
      if (result.ok !== true) {
        if (snapshotNote === '') snapshotNote = `快照不可用：${result.reason}`
        await logLine(cwd, project, `快照失败（${label}）：${result.reason}`)
        return ''
      }
      await logLine(cwd, project, `快照 ${label} → ${result.commit.slice(0, 8)}${result.reused === true ? '（无变化，复用）' : ''}`)
      return result.commit
    }
    const stageOptions = extra => ({
      parent,
      // 三条路都得接上：用户的会话取消、状态栏的停止按钮、守护器的熔断。
      // 原先是 `watchdog === undefined ? signal : watchdog.signal`，守护器一开，
      // 外面那个信号就被整个丢掉了——子会话在飞的时候谁也停不住它，
      // 只能等这一阶自己跑完，到 cancelled() 那个检查点才停。
      signal: mergeSignals(signal, watchdog?.signal),
      cwd,
      retries: settings.maxStageRetries,
      retryDelayMs: settings.stageRetryDelayMs,
      timeoutMs: settings.stageTimeoutMs,
      onAttempt: attempt => {
        // 先把宿主报的真实用量喂进去，再让预算器判断。
        // 顺序不能反：反了的话这次判断用的还是上一次的估算，而 Codex 那边
        // 实报能比估算大 50 倍——差一步就等于白控。
        if (typeof ctx?.usage === 'function') watchdog?.syncUsage(ctx.usage())
        // 每次 API 调用前查一次预算；超了直接抛，runStage 不会重试。
        watchdog?.beforeAttempt(extra.prompt)
        bumpAttempt(extra.stageKey, attempt)
        if (attempt > 0) void logLine(cwd, project, `${extra.label} 第 ${attempt + 1} 次尝试`)
      },
      /**
       * 告诉守护器「这一阶用的是哪个模型」。
       *
       * 以前压根没调过 beginStage，于是：
       *   - 模型一个都没登记，计费永远用最贵的兜底价（$0.60/$2.40）套全部 token，
       *     实施那几百万 token 按 kimi 的价算，报出来的钱能虚高四五倍；
       *   - 分阶静默窗口（规划 5 分钟 / 实施 15 分钟）从未生效，
       *     全部退回构造时的 silentMsBuild。
       * 两个毛病同源：守护器不知道自己在跑哪一阶、用的是谁。
       */
      onBegin: () => watchdog?.beginStage(STAGE_NO_OF[extra.stageKey], extra.model),
      // 子会话每出一步就顶一下心跳。这一条是修「静默挂死误判」的关键：
      // 没有它，一阶跑过静默窗口（实施/质检 900 秒）就必被判死，哪怕它一直在干活。
      onHeartbeat: () => watchdog?.touch(),
      // 但心跳救不了长命令：子会话调 bash 跑 ffmpeg，发出 tool/call 之后事件流
      // 就断了，命令跑多久断多久。下面三行把「有工具在跑」这段单独报给守护器，
      // 让它在渲染、编译、跑测试期间不算静默；收尾再清一次，免得上一次
      // 被打断的工具把计数漏到下一次尝试。
      onToolStart: label => watchdog?.toolStart(label),
      onToolEnd: () => watchdog?.toolEnd(),
      onToolReset: () => watchdog?.resetTools(),
      // 第二道保险：把子会话本体交给探针，它每次 tick 直接问「你还忙吗」。
      // 事件那条路在真机上跑出过 events=0（一个事件都没接到），
      // 只靠它的话整条保护会静默失效。
      onAgent: agent => watchdog?.watchAgent(agent),
      onAgentReset: () => watchdog?.clearAgent(),
      // 阶段超时也按这个走：只在「没在干活」的时候扣时间预算。
      isBusy: () => watchdog?.busy === true,
      onFail: (attempt, outcome) => {
        // 每次没成都写清原因：是超时、是被取消、还是子会话自己报错。
        // 没有这一行，日志读起来就是「又跑了一遍」，看不出问题在哪。
        const why = outcome.diagnostic ?? outcome.stopReason
        void logLine(cwd, project, `${extra.label} 第 ${attempt + 1} 次没成：${why}`)
      },
      ...extra,
    })
    const cancelled = () => {
      // 守护器熔断要抛自己的错，不能被「用户取消」那个分支吞掉。
      if (watchdog?.fault !== undefined) throw watchdog.fault
      return signal?.aborted === true ? signal.reason ?? new Error('aborted') : undefined
    }
    /**
     * 每阶结束把花费落盘。
     *
     * 以前只有熔断那一支才写 watchdog 快照，正常跑到一半停住、
     * 或者用户点状态栏看「这单花了多少」，都读不到任何数字——
     * 唯一有钱的地方是 PASS 之后的证据包。中间任何一步中断就等于没有账。
     * 现在每阶结束都写一次，随时能查。
     */
    const recordCost = async () => {
      if (watchdog === undefined) return
      try {
        const snap = watchdog.snapshot()
        await writeState(cwd, project, {
          cost: {
            spentUsd: snap.spentUsd,
            spentCny: snap.spentCny,
            cnyRate: snap.cnyRate,
            totalTokens: snap.totalTokens,
            tokens: snap.tokens,
            breakdown: snap.breakdown,
            // 预算的三个数：估的、实报的、最后拿哪个卡的。
            // 只有第一个数的时候，事后没法判断「这轮到底控住没有」。
            budget: watchdog.budget,
            updatedAt: nowIso(),
          },
        })
      } catch {
        // 记账失败不能拖垮流水
      }
    }
    /**
     * 生成完成证据包。只在质检 PASS 之后调一次。
     *
     * 五个字段各有来源，拿不到就如实写 null —— 比赛看的是证据，不是好看。
     */
    const emitEvidence = async ({ verdict: qaVerdict, issues: qaIssues, acceptableRisks, confirmation }) => {
      try {
        // testCommand 默认 auto：先猜一条能跑的，猜不到才算没跑。
        // 猜出来的命令要连同依据一起记进日志，否则事后看不懂这条命令哪来的。
        const chosen = settings.testCommand === '' || settings.testCommand === 'auto'
          // 把 flowRoot 一起带过去：探测要靠它认出「这一层是工作流根，不是项目」，
          // 否则会往下扫一层抓到邻居项目的测试，把 requirement_met 填成 true。
          ? await detectTestCommand(cwd, { flowRoot: settings.flowRoot })
          : { command: settings.testCommand, why: '配置里写的' }
        const test = await runTestCommand(
          chosen.command,
          // 产物常落在子目录里，探测会把该在哪跑一并告诉我
          chosen.cwd === undefined || chosen.cwd === '' ? cwd : chosen.cwd,
          settings.testTimeoutMs,
        )
        await logLine(cwd, project, `外部测试（${chosen.why}）：${test.command === '' ? '' : `${test.command} → `}${test.reason}`)

        // 拿不到就用 0 顶上。这里必须写成 ?. 再兜底：watchdog 关掉时是 undefined，
        // 老版本 Watchdog 上也没有 tokens，少一层兜底整份证据包就写不出来。
        const tokens = watchdog?.tokens ?? { input: 0, output: 0 }
        const price = priceOf(settings)
        const cost = costOf({
          inputTokens: tokens.input,
          outputTokens: tokens.output,
          pricing: price,
          cnyRate: settings.cnyRate,
        })

        // 文件行数从快照仓库取；没快照就只给清单，行数 null
        const gitRun = args => snapshotCommand(cwd, project, args, { timeoutMs: 300000 })
        const files = await collectFileChanges(gitRun, attempts, buildSummaryFiles(attempts))
        // 顺手从落盘的 QA_Report.md 再抠一遍风险，防止内存里的那份被截断
        const qaText = await readArtifact(cwd, project, ARTIFACT.qa)
        const fromFile = extractRisks(qaText)
        const state = await readState(cwd, project)

        const built = await buildEvidence({
          project,
          artifacts,
          startedAt: state0StartedAt,
          intent,
          requirements,
          test,
          cost,
          counters: {
            stageRetries: counters.retries,
            stageCalls: counters.calls,
            byStage: counters.byStage,
            reworks: rework,
            // state.rollbacks 是回滚记录数组（每项带 to/mode/at），长度就是次数。
            // 别在这儿写数字进去，会把这个数组覆盖掉。
            rollbacks: Array.isArray(state?.rollbacks) ? state.rollbacks.length : 0,
            // 返工次数真用完了才算 reached；一次没返工过不算
            maxReworkReached: reworkLimit > 0 && rework >= reworkLimit,
          },
          files,
          qa: {
            verdict: qaVerdict,
            reasons: qaIssues,
            acceptableRisks: fromFile.length > 0 ? fromFile : acceptableRisks,
          },
          assumptions: confirmation?.assumptions ?? [],
          // 预算这块交给证据包：限多少、估了多少、实报多少、最后拿哪个卡的。
          budget: watchdog?.budget,
          // 这一轮是在什么环境里跑出来的。只写 project 和 timestamp 不够——
          // 别人拿到证据包要能复现，就得知道宿主、版本、模型、沙箱。
          execution: {
            // 有 host 就用它（Codex 那条路会带 name/version/model/sandbox）；
            // 没有就是 DSH —— DSH 的子会话不暴露宿主信息，但「不是 codex」这件事
            // 本身是确定的，写 'dsh' 比留空更有用。
            host: ctx?.host?.name ?? 'dsh',
            host_version: ctx?.host?.version ?? '',
            model: ctx?.host?.model ?? '',
            sandbox: ctx?.host?.sandbox ?? '',
            mode: settings.deliveryMode ?? 'safe',
            // 真实 token：codex 每个 turn 结束都会报真账（turn.completed.usage）。
            // DSH 的子会话不返回用量，那边就是 null——如实留空，不拿估算值冒充。
            usage: typeof ctx?.usage === 'function' ? ctx.usage() : null,
          },
        })

        const path = await writeEvidence(artifacts, built)
        await logLine(cwd, project, `完成证据包：${path}`)
        // 三态验收的判据就在这里：质检说 PASS 只代表「按需求做了」，
        // 能不能跑由外部测试的退出码说话。三种情况分开记，绝不合并成 passed。
        const verification = test?.ran === true
          ? (test.exitCode === 0 ? 'verified' : 'test_failed')
          : 'unverified'
        await logLine(cwd, project, `验收：${verification}（外部测试 ${test?.ran === true ? `退出码 ${test.exitCode}` : '没跑起来'}）`)
        // files 一起带出去：账单要的「改动文件」用这个，别让它自己去跑 git status。
        // git status 数的是「工作区当前脏文件」，会把开跑之前就没提交的改动算进来；
        // 这个数的是「这轮快照之间真的变了什么」，跟证据包 files_modified 同源。
        return { path, digest: evidenceSummary(built, path), verification, test, files }
      } catch (error) {
        // 证据包生成失败不该把已经通过的验收打回去，但必须在日志里留痕
        await logLine(cwd, project, `证据包生成失败：${messageOf(error)}`)
        return {
          path: '',
          digest: `证据包生成失败：${messageOf(error)}`,
          // 证据都没有，就没法声称验过。
          verification: 'unverified',
          test: undefined,
          files: undefined,
        }
      }
    }

    // 证据包要的计数：calls 是每阶调了几次子会话（含第一次），
    // retries 才是多试的那几次——两者混用会让一次跑通的流程报「重试 3 次」。
    const counters = { calls: 0, retries: 0, byStage: { plan: 0, build: 0, check: 0 } }
    const bumpAttempt = (stageKey, attempt) => {
      counters.calls += 1
      if (attempt > 0) {
        counters.retries += 1
        if (counters.byStage[stageKey] !== undefined) counters.byStage[stageKey] += 1
      }
    }
    // 开局时间取 state.json 里的旧值；第一次跑没有旧值，就用现在。
    // 下面 writeState 写回同一个值，否则一续跑就把原始开工时间冲掉了。
    const state0StartedAt = (await readState(cwd, project))?.startedAt ?? nowIso()
    let planText = seed?.planText ?? ''
    let currentTicket = seed?.currentTicket ?? ''
    let buildSummary = seed?.buildSummary ?? ''
    let rework = seed?.rework ?? 0
    let verdict = seed?.verdict ?? ''
  // 「这一次有要求没写判据，结论只能算自评」。跟「判据没过」是两件事：
  // 前者是没验，后者是验了没过。混在一起会把「没验」说成「不合格」。
  let unmetCheck = false
    const fromStage = seed?.startStage ?? 2
    let needBuild = fromStage <= 3
    const attempts = Array.isArray(seed?.attempts) ? [...seed.attempts] : []

    // 这次有没有视觉产出，一次算准，往下一路带着走——规划、实施、质检三阶都要用。
    // 判断依据是意图加要求：那是唯一能说明「要交什么」的东西。
    const aesthetic = resolveAesthetic(settings.aesthetic, intent, requirements.join('\n'))
    // 这一轮用到的版式骨架，和库的位置。三阶都要引用，所以必须在函数级——
    // 放进 `if (fromStage <= 2)` 里面，实施和质检会抛 ReferenceError，
    // 而 node --check 查不出来（那是作用域问题，不是语法问题）。
    let patterns = []
    const libraryFile = settings.aestheticLibrary === '' ? libraryPath() : settings.aestheticLibrary
    // 这次按哪个行当的口径做。用户加在 domainsDir 里的领域也算数——
    // 这是他改这个插件最省事的一条路：不改代码，加个 JSON。
    const domainsDir = settings.domainsDir === ''
      ? join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'project-flow', 'domains')
      : settings.domainsDir
    const userDomains = await loadUserDomains(readdir, readFile, domainsDir)
    const picked = resolveDomain(settings.domain, [intent, requirements.join('\n')], userDomains.domains)
    const domain = picked.domain
    // 桌面工具要不要露面：有视觉产出、或者行当本来就要在软件里核对时才提。
    // 写后端这种活提它纯属噪音，会让模型去翻一堆跟任务无关的工具。
    const useDesktop = shouldUseDesktop(settings.desktopTools, aesthetic.enabled, domain.id)

    await logLine(cwd, project, `开工（${mode}），从第 ${fromStage} 段起`)
    await logLine(cwd, project, `行当：${domain.name}（${picked.reason}）`)
    await writeState(cwd, project, {
      domain: { id: domain.id, name: domain.name, reason: picked.reason },
      stage: Math.min(fromStage, 4),
      status: 'running',
      intent,
      requirements,
      maxRework: reworkLimit,
      startedAt: state0StartedAt,
      interruptedAt: undefined,
      lastError: undefined,
      routes: {
        intent: settings.intentModel === '' ? '继承主对话' : settings.intentModel,
        plan: `${settings.planProvider === '' ? '默认路由' : settings.planProvider}/${settings.planModel === '' ? '继承' : settings.planModel}`,
        build: `${settings.buildProvider === '' ? '默认路由' : settings.buildProvider}/${settings.buildModel === '' ? '继承' : settings.buildModel}`,
        check: `${settings.checkProvider === '' ? '默认路由' : settings.checkProvider}/${settings.checkModel === '' ? '继承' : settings.checkModel}`,
      },
    })

    if (fromStage <= 2) {
      // Record what stage 1 actually established, not just its conclusion: the
      // acceptance step needs to see whether the intent was asked for or guessed,
      // and every assumption named here is something to verify at the end.
      const convergence = confirmation === undefined
        ? ''
        : [
          '',
          '## 意图确认',
          '',
          `- 问过用户 ${confirmation.questionsAsked} 个问题`,
          `- 开跑时的把握：${confirmation.confidence} / 100`,
          ...(confirmation.overridden
            ? [`- 低于门槛放行，依据：${confirmation.overrideReason}`]
            : []),
          '- 盲区清单（五个维度都有结论才放行）：',
          ...Object.entries(confirmation.blindspots ?? {})
            .map(([key, line]) => `  - ${BLINDSPOT_LABELS[key] ?? key}：${line}`),
          ...(confirmation.assumptions.length === 0
            ? ['- 没有未确认的假设']
            : ['- 未提问、按默认值定的地方：', ...confirmation.assumptions.map(line => `  - ${line}`)]),
        ].join('\n')
      const existingRequirement = await readArtifact(cwd, project, ARTIFACT.requirement)
      // 续跑时 confirmation 是空的：这时候 requriement 已经在磁盘上，而且带着
      // 第 1 阶的盲区清单。用内存里那点 intent/requirements 盖一遍，只会把
      // 意图确认那段弄丢，第 4 阶质检就没得核了。所以只有真开跑（有 confirmation）
      // 或者文件根本不在的时候才写。
      if (confirmation !== undefined || existingRequirement === undefined || existingRequirement.trim() === '') {
        // 判据（check）和陈旧的散文一样，是这一阶写的，不是第 2 阶现编的：
        // 它进 Requirement.md 的前置块，从这里开始就是「用户的判据」，
        // 后面谁改它，第 4 阶的指纹都会认出来。
        const checkEntries = buildCheckEntries(requirements, checks)
        const front = renderRequirementChecks(checkEntries)
        const body = ticketBlock(
          '需求',
          `${intent}\n\n## 用户要求\n\n${requirements.map((line, index) => `${index + 1}. ${stripInlineCheck(line)}`).join('\n')}${convergence}`,
        )
        await saveArtifact(cwd, project, ARTIFACT.requirement, front === '' ? body : `${front}\n\n${body}`)
      }
      // 指纹每次进第 2 阶都落一份（包括续跑）：旧项目没有这个文件的时候，
      // 第 4 阶不能因为「没有基线」就跳过比对——那样等于谁都能事后补一条 check。
      await saveRequirementFingerprint(cwd, project)
      await writeState(cwd, project, { stage: 2, status: 'planning' })
      // ── 审美采集：去网上找骨架，攒进库 ──────────────────
      //
      // 放在规划之前，因为它要影响任务书。搜不到不影响后面：库里已有的照用，
      // 库是空的就按老样子跑，只是这次没有骨架可借。
      if (aesthetic.enabled === true) {
        let library = await loadLibrary(libraryFile)
        const wantsSearch = settings.aestheticSearch === 'always'
          || (settings.aestheticSearch === 'auto' && aesthetic.enabled === true)
        if (wantsSearch) {
          const existing = library.patterns
            .filter(pattern => aesthetic.carriers.includes(pattern.carrier))
            .slice(0, 8)
            .map(pattern => `- ${pattern.name}：${pattern.structure}`)
            .join('\n')
          const carrierLabels = AESTHETIC_CARRIER_LABELS(aesthetic.carriers)
          const collected = await runStage(ctx, stageOptions({
            provider: settings.provider,
            llmProvider: settings.planProvider,
            model: settings.planModel,
            label: `${project} 审美采集`,
            stageKey: 'search',
            prompt: SEARCH_RULES(carrierLabels, Math.max(settings.aestheticPatterns + 2, 5), existing),
          }))
          noteRoute(collected.routeNote)
          const parsed = collected.ok ? parseJsonBlock(collected.text, 'patterns') : undefined
          const incoming = Array.isArray(parsed?.patterns) ? parsed.patterns : []
          if (incoming.length > 0) {
            const merged = mergePatterns(library, incoming)
            library = merged.library
            await saveLibrary(library, libraryFile)
            await logLine(cwd, project, `审美采集：新增 ${merged.added} 条骨架，合并 ${merged.merged} 条`)
          } else {
            await logLine(cwd, project, `审美采集：这次没拿到新骨架${collected.ok ? '' : `（${collected.diagnostic ?? collected.stopReason}）`}`)
          }
        }
        patterns = pickPatterns(library, aesthetic.carriers, settings.aestheticPatterns)
        if (patterns.length > 0) {
          await writeState(cwd, project, {
            aestheticPatterns: patterns.map(pattern => ({ id: pattern.id, name: pattern.name })),
          })
        }
        await logLine(cwd, project, `用上 ${patterns.length} 条骨架：${patterns.map(pattern => pattern.name).join('、') || '（库还是空的）'}`)
      }
      // 记一笔：这一轮为什么启用了审美约束、命中的是哪类载体。
      // 质检和事后复盘都要看得到，否则「为什么这次多了这些要求」会说不清。
      if (aesthetic.enabled === true) {
        await writeState(cwd, project, {
          aesthetic: { mode: aesthetic.mode, carriers: aesthetic.carriers, reason: aesthetic.reason },
        })
        await logLine(cwd, project, `审美约束：${aesthetic.reason}`)
      }
      // 规划不再从内存拿 intent 变量，而是读刚落的 Requirement.md——
      // 这样它和用户之间就只剩这一个文件。
      const requirementText = await readArtifact(cwd, project, ARTIFACT.requirement)
      // flow.yaml 里 plan 环节写了 model 就用它，没写就用配置里的。
      const planRoute = stageModelOf(settings, (await resolveFlow(cwd, project)).flow, 2, {
        llmProvider: settings.planProvider,
        model: settings.planModel,
      })
      // 契约现场读一次，不引用外层变量——规划段和写契约那段不在同一个函数作用域里，
// 之前 activeFlow 就是这么踩的：看着在同一个函数，实际不是。
      const plannerContract = contractBlock(await readContract(cwd, project))
      // ── 快速模式：不派规划子会话 ──────────────────────────────
      //
      // 只把「派子会话」这一步换掉，后面的解析、落盘、任务书检查、实施、质检
      // 一个字都不用改。这样两条模式共用同一条流水，不会分叉出第二套行为——
      // 分叉过的代码最后一定有一边没人维护。
      //
      // 拿 Requirement.md 原文当任务书是够的：第 1 阶已经把「要什么、判据是
      // 什么」问清楚了，规划的价值主要在长任务上拆步骤，小修小改不值一次子会话。
      const planned = quickMode
        ? {
          ok: true,
          stopReason: 'completed',
          routeNote: '',
          text: JSON.stringify({
            plan: '快速模式：跳过规划。任务书直接取 Requirement.md 原文。',
            buildTicket: requirementText ?? '',
          }),
        }
        : await runStage(ctx, stageOptions({
          provider: planRoute.provider,
          llmProvider: planRoute.llmProvider,
          model: planRoute.model,
          label: `${project} 规划`,
          stageKey: 'plan',
          prompt: `${plannerContract}${plannerContract === '' ? '' : '\n\n'}${PLANNER_PROMPT(requirementText, constraints, (await listFiles(cwd)).join('\n'))}`
            + (aesthetic.enabled === true ? `${planNote(aesthetic.carriers)}\n${ceilingPlanNote(aesthetic.carriers)}\n${describePatterns(patterns)}` : '')
            + domainPlanNote(domain),
        }))
      if (quickMode) {
        await writeState(cwd, project, { stage: 2, status: 'plan-skipped' })
        await logLine(cwd, project, '快速模式：跳过规划，按 Requirement.md 直接实施')
      }
      noteRoute(planned.routeNote)
      await watchdog?.afterStage(planned)
      await recordCost()
      cancelled()
      if (!planned.ok) {
        const why = diagnoseEmptyError(planned.stopReason, planned.diagnostic)
        await writeState(cwd, project, {
          stage: 2,
          status: `规划失败：${planned.stopReason}`,
          lastError: why,
        })
        await logLine(cwd, project, `规划失败：${planned.stopReason}｜${why}`)
        return craft({
          outcome: 'blocked',
          stage: 2,
          rework: 0,
          plan: '',
          buildSummary: '',
          verdict: `规划环节重试 ${settings.maxStageRetries} 次后仍未正常结束（${planned.stopReason}）`,
          issues: [why],
          note: await writeNextStep(cwd, project, explainStop({
            stage: 2,
            verdict: '规划没跑完',
            reason: `规划这一阶连续试了 ${settings.maxStageRetries + 1} 次都没正常结束：${why}。`,
            resumable: true,
            next: '直接「继续」会重试规划，Requirement.md 不动——前面问过你的东西不用再答一遍。',
          })),
        })
      }
      const plan = parseJsonBlock(planned.text, 'buildTicket')
      planText = typeof plan?.plan === 'string' ? plan.plan : planned.text.slice(0, 600)
      currentTicket = typeof plan?.buildTicket === 'string' && plan.buildTicket.trim() !== ''
        ? plan.buildTicket
        : planned.text
      await saveArtifact(cwd, project, ARTIFACT.plan, ticketBlock(
        '规划与施工任务书',
        `${planText}\n\n## 施工任务书\n\n${currentTicket}`,
      ))
    }

    if (currentTicket === '') {
      await writeState(cwd, project, { stage: 2, status: 'plan-ticket-missing' })
      return craft({
        outcome: 'blocked',
        stage: 2,
        rework,
        plan: planText,
        buildSummary: '',
        verdict: '没有拿到施工任务书，进不了实施',
        note: await writeNextStep(cwd, project, explainStop({
          stage: 2,
          verdict: '没拿到施工任务书',
          reason: `规划跑完了，但 ${ARTIFACT.plan} 里没有「## 施工任务书」这一节，实施阶照着做的东西不存在。`,
          resumable: true,
          next: `要么你自己把任务书补进 ${ARTIFACT.plan} 再「继续」，要么让它重跑规划。`,
        })),
      })
    }

    for (;;) {
      cancelled()
      if (needBuild) {
        await writeState(cwd, project, {
          stage: 3,
          status: rework === 0 ? 'building' : `rework-${rework}`,
          rework,
        })
        // The pre-build snapshot is what "roll this attempt back" means later.
        /**
         * 这是第几次实施尝试。
         *
         * 不能用 `rework + 1`：resume 回来 rework 不变，于是四次尝试全记成 R2。
         * 2026-12-06 那次的 state.json 里 attempts 四条 round 都是 2，证据包的
         * retry_count 跟着算错——写着 build 0 次、stage_calls 2，实际跑了 4 次；
         * 回滚时「第 2 轮实施之前」指哪一个也说不清。
         *
         * attempts 从 seed 累计读回来，所以它的长度就是「已经试过几次」。
         */
        const attemptNo = attempts.length + 1
        const before = await snap(`实施前 R${attemptNo}`)
        // 返工循环里每轮都算一次：flow.yaml 里的 model 是这一轮的真相，
        // 不在循环外缓存——中途改了配置，下一轮就该按新的来。
        const buildRoute = stageModelOf(settings, (await resolveFlow(cwd, project)).flow, 3, {
          llmProvider: settings.buildProvider,
          model: settings.buildModel,
        })
        const built = await runStage(ctx, stageOptions({
          provider: buildRoute.provider,
          llmProvider: buildRoute.llmProvider,
          model: buildRoute.model,
          // 轮次用 rework+1：rework 是「已经返工过几次」，返工 1 次说明这是第 2 轮。
          // 之前写成 R${rework}，结果快照说「实施前 R2」、日志标签说「实施 R1」，
          // 对着日志数轮次会数错。
          label: `${project} 实施${attemptNo === 1 ? '' : ` R${attemptNo}`}`,
          stageKey: 'build',
          // 实施只读 Plan.md；返工时额外读上一轮的 QA_Report.md。
          // 读什么由 STAGE_IO 决定，不在这里手工拼内存变量。
          prompt: `${BUILDER_RULES(rework)}${aesthetic.enabled === true ? `\n${buildRules(aesthetic.carriers)}\n${describePatterns(patterns)}` : ''}${domainBuildRules(domain)}${useDesktop ? desktopBuildNote() : ''}\n\n${await stageContext(cwd, project, 3, rework > 0 ? ['qa'] : [], (await resolveFlow(cwd, project)).flow, contractBlock(await readContract(cwd, project)))}`,
        }))
        noteRoute(built.routeNote)
        await watchdog?.afterStage(built)
        await recordCost()

        // ── 自相矛盾要当场纠正 ──────────────────────────────────────
        // 这一阶明明成功了（子会话正常返回、产物落地），守护器却说它挂死了。
        // 这种误伤常见于「干完最后一步之后又安静了一阵」——静默判据只看
        // 「最近一次动静」，看不见「它其实已经交卷」。
        //
        // 不撤销的话后果很重：下一阶一启动就撞上已经 abort 掉的 signal，
        // 立刻报 aborted by caller，整轮作废。2026-12-05 的 wd-final 和
        // wd-final2 两次都是这样——实施段全对、断言全过，死在质检启动的那一毫秒。
        //
        // 这一段不依赖任何心跳信号，只看 built.ok。子会话都返回了，它就是活的。
        if (built.ok === true && watchdog?.fault !== undefined) {
          const code = watchdog.fault.code
          watchdog.pardon()
          await logLine(cwd, project, `守护器在收尾时熔断（${code}），但这一阶实际成功了，撤销熔断继续。`)
        }

        // 自证：把这一阶到底接到了多少事件、多少次工具调用写出来。
        //
        // 这两个数是「长命令保护有没有在工作」的唯一直接证据，而且**必须写在任何
        // throw 之前**——熔断时下面要抛 watchdog.fault，一抛就再也记不下来，
        // 而那正是最需要这两个数的时候：它们区分「保护压根没生效」和
        // 「保护生效了、这活只是在慢慢跑」。
        //
        // 第一版就栽在这里：cancelled() 挡在日志前面，插件熔断时日志一个字都没留下，
        // 只能靠文件 mtime 去反推保护有没有工作。
        if (built.heartbeat !== undefined) {
          const hb = built.heartbeat
          const st = watchdog?.agentStats ?? { seen: 0, busy: 0 }
          // 两道保险各自的成绩单：
          //   事件 —— 灵敏，但可能整条接不上（真机上出现过 events=0）
          //   agent 状态 —— 一定能读，但只能区分「闲」和「不闲」
          // 一行写出两个数，下次哪一道坏了当场看得出来，不用再靠文件时间戳反推。
          const parts = [
            `${hb.events} 个事件`,
            `${hb.tools} 次工具调用`,
            `agent 状态问了 ${st.seen} 次（不闲 ${st.busy} 次）`,
          ]
          if (hb.tools === 0 && st.busy === 0) {
            await logLine(cwd, project, `长命令保护两道保险都没工作（${parts.join('，')}）：`
              + '事件一次没接到、agent 状态一次没见到非 idle，这一阶碰上长命令会被误杀。'
              + '核对 runner/stage.mjs 的参数解析和 runner/pipeline.mjs 里的 onAgent 接线。')
          } else {
            await logLine(cwd, project, `心跳：${parts.join('，')}`)
          }
        }

        // ── 熔断、超时之后回头看，别急着判死 ──────────────────────────
        //
        // 收尾失败不等于活没干完。渲染、编译、跑测试这类长命令干活时一个事件都不发，
        // 静默熔断和阶段超时都可能半路把它掐掉，而产物其实全对了。
        // 2026-12-03 那次就是这样：五条成片 12 条要求逐条 PASS，插件报实施失败，
        // 还要人手动补质检。判失败之前先拿 check 跑一遍，全过就按完成处理。
        //
        // 这条路径以前走不到：cancelled() 挡在前面，熔断一抛就直接出函数了。
        // 复核代码写得再对也只是摆设——这就是为什么第一版真机验证时它没被触发。
        let reconcileNote = ''
        if (!built.ok) {
          const why = diagnoseEmptyError(built.stopReason, built.diagnostic)
          await logLine(cwd, project, `实施没收尾：${built.stopReason}｜${why}`)

          // 用户主动叫停的例外：那是人叫的停，自动把它「修好」再跑起来等于不听人话。
          const userStopped = signal?.aborted === true && watchdog?.fault === undefined
          // 预算超限也不复核。
          //
          // 复核问的是「活干完了没有」，预算超限问的是「还能不能再花」——两件事。
          // 产物刚好达标就按完成继续往下走，等于用「这一步做完了」回答「还能不能花」，
          // 下一阶的开销照走，上限白设。0.14.0 之前预算按字符估，几乎不可能真超，
          // 这个洞一直没暴露；实报接进来之后它会变成常态。
          const budgetStopped = watchdog?.fault?.code === FAULT.BUDGET
          // 这一轮到底写了没有。光跑 check 会漏掉「什么都没干、但旧状态就满足
          // 判据」那种情况——2026-12-06 的 hello-demo2 就是这么拿到假 PASS 的。
          // 快照关了（before 为空）就传 undefined，让它沿用老行为，别凭猜误杀。
          const touched = before === '' ? undefined : await attemptFiles(cwd, project, before, [])
          const reconciled = userStopped
            ? { ok: false, verdict: 'CANCELLED', reason: '用户取消，不做复核' }
            : budgetStopped
              ? { ok: false, verdict: 'BUDGET_EXCEEDED', reason: '预算超限，不做复核——产物就算达标，也不再花下一次' }
              : await reconcileAfterFault({
                requirementText: (await readArtifact(cwd, project, ARTIFACT.requirement)) ?? '',
                cwd,
                settings,
                changedFiles: touched,
              })

          if (reconciled.ok === true) {
            // 产物达标：按「实施已完成」继续往下走，进质检。
            // 熔断只能说明子会话没来得及收尾，不能说明活没干完——这一点必须由
            // check 的退出码说了算，不是由守护器的计时器说了算。
            reconcileNote = describeReconcile(reconciled, { faultCode: watchdog?.fault?.code ?? built.stopReason })
            await logLine(cwd, project, reconcileNote)
            // 熔断本身撤销掉，否则后面每一处 cancelled() 都会把它重新抛出来，
            // 复核就成了摆设。恢复出来的守护器继续管着段 4，别让质检卡死没人管。
            watchdog?.pardon()
          } else {
            await writeState(cwd, project, {
              stage: 3,
              status: `实施失败：${built.stopReason}`,
              rework,
              lastError: why,
            })
            await logLine(cwd, project, `实施失败：${built.stopReason}｜${why}｜复核：${reconciled.reason}`)
            // 熔断且产物也没达标：把熔断原样抛出去，外层要把它记成 watchdog-tripped。
            // 这里不能悄悄 return 一个 blocked——用户看到的状态必须跟真实原因对得上。
            if (watchdog?.fault !== undefined) throw watchdog.fault
            return craft({
              outcome: 'blocked',
              stage: 3,
              rework,
              plan: planText,
              buildSummary: '',
              verdict: `实施环节重试 ${settings.maxStageRetries} 次后仍未正常结束（${built.stopReason}）`,
              issues: [why, `熔断后复核没通过：${reconciled.reason}`],
              note: await writeNextStep(cwd, project, explainStop({
                stage: 3,
                verdict: reconciled.verdict === 'NO_CHANGE' ? '实施没动手，判据却是过的' : '实施没跑完',
              reason: `实施这一阶连续试了 ${settings.maxStageRetries + 1} 次都没正常结束：${why}。`
                  + `熔断后按 Requirement.md 里的 check 复核了一遍，也没过：${reconciled.reason}。`,
                resumable: true,
                next: reconciled.verdict === 'NO_CHANGE'
                  ? '先去看判据是不是写得太松：「文件存在且内容对」这种验的是状态，开工前就可能已经满足，'
                    + '要改成验变化（比如「这行配置从 a 改成了 b」）。判据收紧之后再「继续」，别直接重跑——'
                    + '同样的判据跑第二遍还是同样的假通过。'
                  : '「继续」会重跑实施，规划那一段不重做。如果同一个错反复出现，多半是任务书写得没法照着做，先看 run.log 再决定改任务书。',
              })),
            })
          }
        }
        const build = parseJsonBlock(built.text, 'summary')
        buildSummary = reconcileNote !== ''
          ? `${reconcileNote}\n\n（本轮没有模型自述的总结和文件清单——子会话没来得及收尾。下面的改动清单来自快照 diff，不是它自己报的。）`
          : (typeof build?.summary === 'string' ? build.summary : built.text.slice(0, 800))
        await appendArtifact(cwd, project, ARTIFACT.log, ticketBlock(`实施 R${attemptNo}`, buildSummary))
        // 返工的修复台账：一条一行，只写「编号 → 改了什么 → 跑了哪条命令 → 结果」。
        // 这一节存在的意义是把「这轮到底修了哪几条」固定成事实，
        // 免得下一轮质检只能靠 diff 猜。
        const fixLog = renderFixLog(build?.fixes, attemptNo)
        if (fixLog !== '') await appendArtifact(cwd, project, ARTIFACT.log, fixLog)
        // Record what this attempt touched, so a precise rollback knows which
        // files to put back without needing the builder to be honest later.
        // claimedFiles 还要进 attempts 留档，所以 claimed 单独留着。
        const claimed = normalizePaths(build?.files)
        // 模型没自述 files 时退回快照 diff；这段规则现在住在 repo.mjs 里，
        // 单测能直接调到，不用整条流水跑一遍才知道对不对。
        const touched = await attemptFiles(cwd, project, before, build?.files)
        // ── 补丁台账：记录这一轮实施段真的写了哪些文件 ──
        // attempts 的文件清单来自实施段自述，可以说假话；台账记的是
        // 插件通过快照 diff 看到的实际改动。
        //
        // 每条都带上 `beforeCommit`（实施前那张快照）：执行到这里时工作区
        // 已经被改过了，唯一的旧内容来源就是那张快照。以前这里只存 beforeSha，
        // 回滚拿着一个哈希毫无办法，只能报「已被手改」，等于回滚从来没生效过。
        const batchId = `${project}-R${attemptNo}`
        if (touched.length > 0) {
          const ledgerEntries = []
          for (let i = 0; i < touched.length; i += 1) {
            const entry = await recordFileWrite(cwd, project, touched[i], batchId, 3, i + 1, before)
            ledgerEntries.push(entry)
          }
          // 写完之后再算 afterSha：此时文件已经是实施段改过的版本
          for (const entry of ledgerEntries) {
            const abs = join(cwd, entry.path)
            const afterSha = await fileSha256(abs)
            commitLedgerEntry(cwd, project, entry, afterSha)
          }
          await logLine(cwd, project, `补丁台账：${ledgerEntries.length} 条写入（batchId=${batchId}${before === '' ? '，无快照，回滚将不可用' : `，回滚点 ${before.slice(0, 8)}`}）`)
        }
        const after = await snap(`实施后 R${attemptNo}`)
        attempts.push({
          round: attemptNo,
          before: before === '' ? undefined : before,
          after: after === '' ? undefined : after,
          files: touched,
          claimedFiles: claimed,
          summary: buildSummary.slice(0, 400),
          at: nowIso(),
        })
        await writeState(cwd, project, { attempts })

        // ── 越界检查 ──────────────────────────────────────────
        //
        // 契约里的「不许碰」在这里兑现。只能写在写完文件之后：插件没有
        // 「工具调用前」那个钩子，拦不住第一次写，但能保证它跑不掉——
        // 判 FAIL、把契约原文贴回去、让人用台账把这批改动撤掉。
        //
        // touched 来自快照 diff，不是实施段自述，所以它说不说谎都一样。
        const guard = await readContract(cwd, project)
        const violated = touched
          .map(file => ({ file, rule: hitsForbidden(file, guard?.forbidden) }))
          .filter(item => item.rule !== '')
        if (violated.length > 0) {
          const detail = violated.map(item => `${item.file}（踩到「${item.rule}」）`).join('；')
          await writeState(cwd, project, {
            stage: 3,
            status: 'forbidden-touched',
            rework,
            lastError: detail,
          })
          await logLine(cwd, project, `越界：${detail}`)
          return craft({
            outcome: 'blocked',
            stage: 3,
            rework,
            plan: planText,
            buildSummary,
            verdict: `改了不许碰的地方：${detail}`,
            issues: [
              `越界改动：${detail}`,
              ...(Array.isArray(guard?.forbidden) ? guard.forbidden.map(line => `不许碰：${line}`) : []),
            ],
            note: await writeNextStep(cwd, project, explainStop({
              stage: 3,
              verdict: '越界',
              reason: `实施段改了契约里写着不许碰的路径：${detail}。`,
              resumable: true,
              next: '先 project_rollback mode="ledger" 把这批撤掉，再让实施段重做。契约原文在 .project-flow/<项目>/contract.json。',
            })),
          })
        }
        needBuild = false
      }

      // ── 中间阶段 ──────────────────────────────────────────────
      //
      // flow.yaml 允许在实施和质检之间插阶段（任务书举的例子是安全评审）。
      // 位置语义：前三个是需求/规划/实施，最后一个是质检，中间那些才是额外阶段。
      // 所以是 slice(3, -1) 而不是 slice(2, -1)——内置四阶下它切出空数组，
      // 一个都不跑，「没有 flow.yaml 时行为完全不变」就是在这一句兑现的。
      //
      // 中间阶段用通用子会话：读它声明的文件，按 instructions 干活。四阶各有
      // 专用 prompt，但未知阶段没法预先写专用 prompt，所以只能通用。没写
      // instructions 的直接跳过并记日志，不猜它想干什么——猜错了是白花钱。
      const middleFlow = (await resolveFlow(cwd, project)).flow
      const middlePhases = middleFlow.phases.slice(3, -1)
      for (const phase of middlePhases) {
        cancelled()
        const instruction = typeof phase.instructions === 'string' ? phase.instructions.trim() : ''
        if (instruction === '') {
          await logLine(cwd, project, `中间阶段 ${phase.id} 没写 instructions，跳过`)
          continue
        }
        await writeState(cwd, project, { stage: 3, status: `extra:${phase.id}`, rework })
        const inputs = []
        for (const file of phase.reads) {
          // 只喂产物文件。src/** 这类 glob 指的是代码目录，喂不进上下文，跳过。
          const text = await readArtifact(cwd, project, basename(file))
          if (text !== undefined) inputs.push(`## ${file}\n\n${text.trim()}`)
        }
        const extra = await runStage(ctx, stageOptions({
          provider: settings.provider,
          llmProvider: settings.planProvider,
          model: settings.planModel,
          label: `${project} ${phase.id}${attemptNo === 1 ? '' : ` R${attemptNo}`}`,
          stageKey: phase.id,
          prompt: `${instruction}${inputs.length === 0 ? '' : `\n\n${inputs.join('\n\n')}`}`,
        }))
        noteRoute(extra.routeNote)
        await watchdog?.afterStage(extra)
        await recordCost()
        cancelled()
        if (!extra.ok) {
          const why = diagnoseEmptyError(extra.stopReason, extra.diagnostic)
          await writeState(cwd, project, {
            stage: 3,
            status: `中间阶段 ${phase.id} 失败`,
            rework,
            lastError: why,
          })
          await logLine(cwd, project, `中间阶段 ${phase.id} 失败：${extra.stopReason}｜${why}`)
          return craft({
            outcome: 'blocked',
            stage: 3,
            rework,
            plan: planText,
            buildSummary,
            verdict: `中间阶段 ${phase.id} 没跑完`,
            issues: [why],
            note: await writeNextStep(cwd, project, explainStop({
              stage: 3,
              verdict: `${phase.id} 没跑完`,
              reason: `中间阶段 ${phase.id} 试了 ${settings.maxStageRetries + 1} 次都没正常结束：${why}。`,
              resumable: true,
              next: '「继续」会从这个中间阶段接着跑，前面几阶不重做。',
            })),
          })
        }
        // 门禁只认「产物在不在」。intent 要问用户、verdict 属于质检那一段的
        // 职责、assertions 要跑命令——这些在这里重复一遍就是两套判定。
        const gateOfMiddle = phase.gate !== null && typeof phase.gate === 'object' ? phase.gate : {}
        if (gateOfMiddle.kind === 'artifact_present') {
          const produced = []
          for (const file of phase.writes) {
            const text = await readArtifact(cwd, project, basename(file))
            if (text !== undefined && text.trim() !== '') produced.push(file)
          }
          if (produced.length === 0) {
            const why = `中间阶段 ${phase.id} 跑完了，但没产出它声明的任何文件（${phase.writes.join('、') || 'writes 是空的'}）`
            await writeState(cwd, project, { stage: 3, status: `extra-missing:${phase.id}`, rework, lastError: why })
            await logLine(cwd, project, why)
            return craft({
              outcome: 'blocked',
              stage: 3,
              rework,
              plan: planText,
              buildSummary,
              verdict: why,
              issues: [why],
              note: await writeNextStep(cwd, project, explainStop({
                stage: 3,
                verdict: `中间阶段 ${phase.id} 没产出`,
                reason: why,
                resumable: true,
                next: '「继续」会重跑这个中间阶段，前面几阶不重做。',
              })),
            })
          }
        }
        await appendArtifact(
          cwd,
          project,
          ARTIFACT.log,
          ticketBlock(`${phase.id} R${attemptNo}`, typeof extra.text === 'string' ? extra.text.slice(0, 800) : ''),
        )
      }

      await writeState(cwd, project, {
        stage: 4,
        status: rework === 0 ? 'checking' : `checking R${rework}`,
        rework,
      })

      // ── 判据先跑，模型后判 ──────────────────────────────────
      //
      // 顺序很重要：命令先跑完，结果原样塞进质检的输入里。模型看到的不是
      // 「请你自己判断」，而是「这些命令的退出码在这里，照着解释」。它说 PASS
      // 也翻不了命令的案。
      const requirementForQa = await readArtifact(cwd, project, ARTIFACT.requirement) ?? ''
      const storedFingerprint = await readRequirementFingerprint(cwd, project)
      const checkEntries = parseRequirementChecks(requirementForQa)
      const liveFingerprint = requirementFingerprint(checkEntries)
      const fingerprintMissing = storedFingerprint === ''
      const fingerprintInvalid = !fingerprintMissing && !/^[0-9a-fA-F]{64}$/u.test(storedFingerprint)
      const fingerprintMismatch = !fingerprintMissing && !fingerprintInvalid && liveFingerprint !== storedFingerprint
      if (fingerprintMissing || fingerprintInvalid || fingerprintMismatch) {
        // 判据被改：第 2 阶定过的 check 现在和磁盘上的不一样，或者根本就没
        // 记过指纹（requirement.sha 缺失/非法）。考题被换过的那种情况下，
        // 跑出来的任何结论都不作数。
        const detail = fingerprintMissing
          ? 'requirement.sha 缺失（第 2 阶没跑或产物被删）'
          : fingerprintInvalid
            ? `requirement.sha 内容非法：不是 64 位十六进制（${storedFingerprint.slice(0, 20)}…）`
            : `指纹 ${storedFingerprint.slice(0, 12)} → ${liveFingerprint.slice(0, 12)}`
        await writeState(cwd, project, {
          stage: 4,
          status: 'criteria-tampered',
          rework,
          lastError: `判据被改：${detail}`,
        })
        await logLine(cwd, project, `判据被改：${detail}，停机`)
        return craft({
          outcome: 'blocked',
          stage: 4,
          rework,
          plan: planText,
          buildSummary,
          verdict: '判据被改',
          issues: [
            fingerprintMissing
              ? 'requirement.sha 缺失：第 2 阶没跑或产物被删，判据指纹没有基线，这一轮不跑命令。'
              : fingerprintInvalid
                ? `requirement.sha 内容非法（${storedFingerprint.slice(0, 24)}…），不是合法指纹，这一轮不跑命令。`
                : `Requirement.md 里 check 的指纹变了：第 2 阶记的是 ${storedFingerprint.slice(0, 16)}…，现在是 ${liveFingerprint.slice(0, 16)}…`,
            '这一轮不跑任何 check、也不出结论：考题的状态不对，跑出来的结果说明不了任何事。',
          ],
          note: await writeNextStep(cwd, project, explainStop({
            stage: 4,
            verdict: '判据被改',
            reason: fingerprintMissing
              ? 'requirement.sha 不存在：第 2 阶没跑，或者这个项目的 check 从来没被定稿过。'
              : fingerprintInvalid
                ? `requirement.sha 坏了：${storedFingerprint.slice(0, 24)}… 不是 64 位十六进制。`
                : `${ARTIFACT.requirement} 的 check 字段和第 2 阶定稿时算的 sha256 对不上：中途有人改了判据。`,
            resumable: true,
            next: fingerprintMissing || fingerprintInvalid
              ? '用 project_run 重开这个项目（会重新记指纹），不要手动补一个 sha 文件。'
              : `把 check 改回第 2 阶那一版，或者用 project_run 重开这个项目（会重新定稿并记新指纹）。`,
          })),
        })
      }
      const assertions = await runRequirementChecks({
        entries: checkEntries,
        cwd,
        allowed: allowedCommandsOf(settings),
        strictEval: settings.checkStrictEval === true,
        timeoutMs: settings.checkTimeoutMs,
        tailChars: settings.checkStdoutTailChars,
      })
      // 第二个参数必须传：不传的话 gateAssertions 只能拿「有 check 的那几条」
      // 当总数，uncovered 永远是空集——于是「4 条要求只写了 2 条 check」这种
      // 最该被拦的情况，反而算全过。这个漏一直没人发现，是因为两边都自洽。
      const gate = gateAssertions(assertions, Array.isArray(requirements) ? requirements.length : 0)
      // 一条要求可能挂好几条 check，全过才算这条过；判不了的（unverified）
      // 和根本没有 check 的（uncovered）都不算过。给外部入口一个能直接印
      // 「要求 3/3」的数字，别让它拿 check 数冒充要求数。
      const failedReqs = new Set()
      for (const item of gate.failed) failedReqs.add(item.req)
      for (const item of gate.unverified) failedReqs.add(item.req)
      for (const req of gate.uncovered) failedReqs.add(req)
      const passedReqs = new Set()
      for (const item of gate.passed) if (!failedReqs.has(item.req)) passedReqs.add(item.req)
      assertionSummary = {
        verdict: gate.verdict,
        inPlay: criteriaInPlay(assertions),
        requirements: { total: gate.total, passed: passedReqs.size },
        checks: {
          total: gate.checked,
          passed: gate.passed.length,
          failed: gate.failed.length,
          unverified: gate.unverified.length + gate.uncovered.length,
        },
      }
      if (Array.isArray(assertions) && assertions.length > 0) {
        await logLine(cwd, project, criteriaInPlay(assertions)
          ? `断言：${gate.verdict}｜过 ${gate.passed.length} / 未过 ${gate.failed.length} / 判不了 ${gate.unverified.length + gate.uncovered.length}`
          : `断言：这次一条 check 都没有（${assertions.length} 条要求全 unverified），结论只来自模型`)
      }

      // 先把质检要看的东西准备好：三个文件 + diff，视觉类任务再加预览图。
      //
      // diff 单独拿一次：它既要喂给质检，也要用来判断「上一轮判 closed 的问题
      // 是不是又被这轮改回去了」。同一个东西读两遍会漂。
      const diffForQa = await attemptDiff(cwd, project, attempts)
      // ── 越界检测：diff 里改的文件是否都在台账里 ──
      // 不在台账里的算「越界改动」——不是实施段写的，是别的来源改的。
      // 这种情况写进日志，但不阻断流程：用户手改的文件不该挡住质检。
      let outOfBoundsNote = ''
      try {
        const diffPaths = diffForQa?.ok === true
          ? diffForQa.text.split(/\r?\n/u)
              .filter(line => /^diff --git a\//u.test(line))
              .map(line => /^diff --git a\/(.+?) b\//u.exec(line)?.[1] ?? '')
              .filter(p => p !== '')
          : []
        if (diffPaths.length > 0) {
          const coverage = checkLedgerCoverage(cwd, project, diffPaths)
          if (coverage.outOfBounds.length > 0) {
            outOfBoundsNote = `越界改动 ${coverage.outOfBounds.length} 个文件（不在台账里）：${coverage.outOfBounds.slice(0, 5).join('、')}`
            await logLine(cwd, project, outOfBoundsNote)
          }
        }
      } catch {
        // 台账读不了就跳过越界检测，不阻断质检
      }
      // 上一轮的账本在这一轮报告覆盖之前读回来，否则跨轮就断了。
      const previousReport = await readArtifact(cwd, project, ARTIFACT.qa) ?? ''
      const previousIssues = parseIssueBlock(previousReport)
      const qaText = `${contractBlock(await readContract(cwd, project))}${QA_PROMPT(
        requirementForQa,
        await readArtifact(cwd, project, ARTIFACT.plan) ?? '',
        await readArtifact(cwd, project, ARTIFACT.log) ?? '',
        diffForQa,
        renderKnownIssues(previousIssues),
      )}${describeAssertions(gate)}${aesthetic.enabled === true ? checkRules(aesthetic.carriers) : ''}${domainQaChecks(domain)}${useDesktop ? desktopQaNote() : ''}`

      // 有预览图就喂进去。喂不了（模型不支持看图）也有退路：prompt 里已经写了
      // 「没有预览图就写审美未核」，不会静默放行。
      const preview = aesthetic.enabled === true && settings.aestheticImages === true
        // 只喂 3 张、总量压到 2MB：8 张 922KB 的图 base64 之后 1.2MB，
        // 请求会被直接拒掉（0.4 秒就 error，不是超时）。质检看的是整体观感，
        // 三张代表性页面足够判断，再多只会把请求撑爆。
        ? await previewImageParts(cwd, project, 3, 2 * 1024 * 1024)
        : { parts: [], note: '没启用' }
      if (aesthetic.enabled === true) {
        await logLine(cwd, project, `质检输入：${preview.note}`)
      }

      const checkRoute = stageModelOf(settings, (await resolveFlow(cwd, project)).flow, 4, {
        llmProvider: settings.checkProvider,
        model: settings.checkModel,
      })
      // ── 快速模式：判据说清了就不派质检子会话 ──────────────────────
      //
      // 只在「每条要求都有 check，而且这次全过」时才跳过。这不是放水：
      // 退出码已经逐条回答了「做到没有」，模型再来一遍只是复述。
      // 反过来说，只要有一条没过、或者有要求没写 check，就老老实实派子会话，
      // 和完整模式一模一样。
      const quickQa = quickMode && criteriaInPlay(assertions) && gate.verdict === 'PASS'
      if (quickQa) {
        await logLine(cwd, project, '快速模式：check 全过，跳过质检子会话')
      }
      const checked = quickQa
        ? {
          ok: true,
          stopReason: 'completed',
          routeNote: '',
          // 形状要和模型返回的一致，后面 parseJsonBlock 才认得出来
          text: JSON.stringify({
            verdict: 'PASS',
            issues: [],
            note: '快速模式：Requirement.md 里的 check 全过，没有派质检子会话复核',
          }),
        }
        : await runStage(ctx, stageOptions({
          provider: checkRoute.provider,
          llmProvider: checkRoute.llmProvider,
          model: checkRoute.model,
          label: `${project} 质检${rework === 0 ? '' : ` R${rework}`}`,
          stageKey: 'check',
          // 质检只读三个文件加一份 diff，不碰内存里的 intent / planText / buildSummary。
          // 它要判断的是「落盘的东西够不够」，不是「有人在对话里说了什么」。
          // diff 从快照仓库算，是这一轮真实改了什么——自述可以说假话，diff 不会。
          // 视觉类任务还要把预览图一并塞进去：看不见就别评。
          prompt: qaText,
          promptParts: qaText === '' ? undefined : [
            { type: 'text', text: qaText },
            ...preview.parts,
          ],
        }))
      noteRoute(checked.routeNote)
      await watchdog?.afterStage(checked)
      await recordCost()
      cancelled()
      if (!checked.ok) {
        const why = diagnoseEmptyError(checked.stopReason, checked.diagnostic)
        await writeState(cwd, project, {
          stage: 4,
          status: `质检失败：${checked.stopReason}`,
          rework,
          lastError: why,
        })
        await logLine(cwd, project, `质检失败：${checked.stopReason}｜${why}`)
        return craft({
          outcome: 'blocked',
          stage: 4,
          rework,
          plan: planText,
          buildSummary,
          verdict: `质检环节重试 ${settings.maxStageRetries} 次后仍未正常结束（${checked.stopReason}）`,
          issues: [why],
          note: await writeNextStep(cwd, project, explainStop({
            stage: 4,
            verdict: '质检没跑完',
            reason: `质检这一阶连续试了 ${settings.maxStageRetries + 1} 次都没正常结束：${why}。注意这不是判了 FAIL，是这个环节本身没跑完。`,
            resumable: true,
            next: '「继续」会重跑质检，实施那一段不重做，省一次子会话。',
          })),
        })
      }

      const check = parseJsonBlock(checked.text, 'verdict')
      let rawVerdict = typeof check?.verdict === 'string' ? check.verdict.trim().toUpperCase() : ''
      // 模型偶尔不按 JSON 给结论，但判词一般是写了的。
      //
      // 实测踩过：质检老老实实跑了五分钟、把每一页都核了，最后没用 ```json 围栏，
      // 于是一句结论都解析不到，整轮被判「没给出 PASS/FAIL」白扔。
      // 这里退一步：正文里找判词，取最后出现的那个——结论通常写在末尾。
      if (rawVerdict === '') {
        const text = typeof checked.text === 'string' ? checked.text : ''
        const upper = text.toUpperCase()
        const lastFail = upper.lastIndexOf('FAIL')
        const lastPass = upper.lastIndexOf('PASS')
        if (lastFail > lastPass) rawVerdict = 'FAIL'
        else if (lastPass > -1) rawVerdict = 'PASS'
        await logLine(cwd, project, rawVerdict === ''
          ? `质检既没 JSON 也没判词，正文 ${text.length} 字：${text.slice(0, 200).replace(/\s+/gu, ' ')}`
          : `质检没按 JSON 回，从正文里认出结论 ${rawVerdict}（正文 ${text.length} 字）`)
      }
      // 命令的结论压过模型的结论。
      //
      // 默认就是门控（gateActive 为 true）：一条 check 都没有的时候，
      // gate.verdict 是 UNVERIFIED，走下面那条「停机等补判据」。
      //
      // 以前这里是 `criteriaInPlay(assertions)`——没有 check 的项目
      // gateActive 为 false，于是整段门控直接不生效，退化成「模型说 PASS 就
      // PASS」。那跟 README 写的「退出码决定结论」是两套说法。真要放过这种
      // 项目，得明示：allowUnverified（配置）或 flow run --allow-unverified。
      const gateActive = criteriaInPlay(assertions) || settings.allowUnverified !== true
      let passed = rawVerdict === 'PASS'
      verdict = rawVerdict === '' ? '质检没给出 PASS/FAIL' : rawVerdict
      if (gateActive && gate.verdict === 'FAIL') {
        passed = false
        verdict = `FAIL（断言未过 ${gate.failed.length} 条）`
      } else if (gateActive && gate.verdict === 'UNVERIFIED' && passed) {
        // 判不了不等于判过了——但也不等于没做完。这两种要分开处理。
        //
        //   · 一条 check 都没有 → 放行，标「未验证」。这种活通常是
        //     「帮我修一下登录问题」，用户不会写 check，也不知道该写什么，
        //     在第一步就把人拦住，等于这个工具只服务已经懂它的人。
        //   · 一部分有、一部分没有 → 仍然判不合格。用户已经会写判据了，
        //     漏掉的那条是真漏，这时候放行就是他自己的判据被当摆设。
        //
        // 放行那条也不装：verdict 明写「未验证」，outcome 走 passed_unverified，
        // 证据包里 requirement_met 仍然是 false。三件事一起说，才不算骗人。
        if (criteriaInPlay(assertions) === false) {
          unmetCheck = true
          verdict = 'PASS（未验证：一条 check 都没写，结论来自质检自评）'
        } else {
          passed = false
          verdict = 'FAIL（有要求没有 check，判不了）'
        }
      }

      // ── 问题台账：这一轮到底还剩几条没闭环 ──────────────────
      //
      // 模型给 JSON 就走 JSON；没给 JSON 才退回解析表格（表头必须声明严重级）。
      // 两条路都不通，这一轮就没有可执行的意见，按「没法照着改」停机。
      const incomingIssues = normalizeIncomingIssues(
        Array.isArray(check?.issues) && check.issues.length > 0 ? check.issues : parseIssueTables(typeof checked.text === 'string' ? checked.text : ''),
      )
      const ledger = mergeIssueRounds(previousIssues, incomingIssues, typeof diffForQa?.text === 'string' ? diffForQa.text : '')
      if (ledger.invalid.length > 0) {
        // detect / pass 缺一条，这条问题就没法验；整轮按 FAIL，别指望返工能补。
        passed = false
        verdict = 'FAIL（问题缺少可执行定义）'
      } else if (ledger.openCount > 0) {
        // 还有没闭环的问题，就不许算过——哪怕模型说 PASS。
        // 判词直接写「几条没闭环」：返工看的是这个数，不是 PASS/FAIL 两个词。
        passed = false
        verdict = `FAIL（${ledger.openCount} 条没闭环）`
      }

      // 骨架的反馈：这一轮用过的那几条，质检过了加分，没过减分。
      // 没有这个闭环，库只会越来越多，不会越来越准。
      if (patterns.length > 0 && aesthetic.enabled === true) {
        try {
          const current = await loadLibrary(libraryFile)
          const judged = feedbackPatterns(current, patterns.map(pattern => pattern.id), passed ? 'PASS' : 'FAIL')
          if (judged.touched > 0) {
            await saveLibrary(judged.library, libraryFile)
            await logLine(cwd, project, `骨架反馈：${judged.touched} 条记为 ${passed ? 'PASS' : 'FAIL'}`)
          }
        } catch {
          // 反馈失败不该影响这一轮结论
        }
      }
      // 只收 reasons，最多 5 条。上一轮那份「修正任务书」不再存在，
      // 返工依据就是这几条意见，所以每条都得写清哪里不达标。
      const parsedIssues = Array.isArray(check?.reasons)
        ? check.reasons.filter(item => typeof item === 'string' && item.trim() !== '').slice(0, 5)
        : []
      // 没解析出 JSON、但正文里确实写了东西：把正文前一段当理由留下来。
      // 一条理由都没有的 FAIL 只能停机，那一轮质检的五分钟就白跑了。
      const rawText = typeof checked.text === 'string' ? checked.text.trim() : ''
      const issues = parsedIssues.length > 0 || rawText === ''
        ? parsedIssues
        : [`质检没按 JSON 回，以下是它的原文（前 1200 字）：\n${rawText.slice(0, 1200)}`]
      // 断言没过的条目必须进 issues：第 3 阶返工只按这份清单改，
      // 命令的退出码不写进去，它就只改模型顺嘴提的那几条。
      if (gateActive && gate.verdict !== 'PASS') {
        for (const item of gate.failed) {
          const why = item.denied === true
            ? '被白名单拒了'
            : item.timeout === true
              ? '超时被收掉'
              : `退出码 ${item.exit ?? '?'}（期望 ${item.expectExit ?? 0}）`
          const tail = String(item.stdoutTail ?? '').trim().split(/\r?\n/u).slice(-6).join(' / ')
          issues.push(`第 ${item.req} 条判据没过：${item.cmd} ${why}${tail === '' ? '' : `｜输出尾巴：${tail}`}`)
        }
        for (const item of gate.unverified) {
          issues.push(`第 ${item.req} 条没有 check，判不了：这一条不能算过，得先在 Requirement.md 里给它写一条可执行的判据`)
        }
      }
      // 质检自己说「知道但接受」的风险，进证据包的 remaining_risks
      const acceptableRisks = Array.isArray(check?.acceptable_risks)
        ? check.acceptable_risks.filter(item => typeof item === 'string' && item.trim() !== '').slice(0, 8)
        : []

      // ── 问题台账：这一轮到底还剩几条没闭环 ──────────────────
      if (ledger.open.length > 0) {
        for (const item of ledger.open) {
          issues.push(`${item.id}｜${item.severity}｜${item.location || '（没写位置）'}｜${item.claim}`)
        }
      }
      await writeState(cwd, project, {
        openIssues: ledger.openCount,
        openCritical: ledger.openP0P1,
      })
      // 报告分两半：前置块给机器读（verdict + assertions），正文给人读。
      // 以前只有正文，第 3 阶返工时得靠模型再解释一遍「哪条没过」——那一遍解释
      // 就是二手信息，现在退出码直接躺着，谁读都一样。
      const assertionLine = (item) => {
        const tail = String(item.stdoutTail ?? '').trim().split(/\r?\n/u).slice(-3).join(' / ')
        return `- 第 ${item.req} 条：${item.status}｜${item.cmd === null || item.cmd === undefined ? '（没有 check）' : item.cmd}`
          + `｜exit ${typeof item.exit === 'number' ? item.exit : '-'}｜${item.durationMs}ms`
          + `${item.timeout === true ? '｜timeout' : ''}${item.denied === true ? '｜白名单拒绝' : ''}`
          + `${tail === '' ? '' : `｜${tail}`}`
      }
      const issueLedgerLine = (item) => {
        const head = `- ${item.id}｜${item.severity}｜${item.status}｜${item.location || '（没写位置）'}｜${item.claim}`
        const more = []
        if (item.detect !== '') more.push(`  检测：\`${item.detect}\``)
        if (item.pass !== '') more.push(`  通过标准：${item.pass}`)
        if (typeof item.note === 'string' && item.note !== '') more.push(`  备注：${item.note}`)
        return [head, ...more].join('\n')
      }
      const reportFront = renderQaFrontMatter({ verdict, round: rework, issues: ledger.issues, assertions })
      await saveArtifact(cwd, project, ARTIFACT.qa, `${reportFront}\n\n${ticketBlock(
        `质检结论：${verdict}`,
        [
          verdict,
          issues.length === 0 ? '' : `## 核过 / 不达标\n\n${issues.map(line => `- ${line}`).join('\n')}`,
          `## 问题台账\n\n${ledger.issues.length === 0
            ? '（这一轮没有提出具体问题）'
            : ledger.issues.map(issueLedgerLine).join('\n')}`,
          `## 断言\n\n${assertions.length === 0
            ? '（这次没有一条 check，结论只来自模型）'
            : assertions.map(assertionLine).join('\n')}`,
          // 单列一节，格式固定，证据包按标题抠条目
          `## 可接受的风险\n\n${acceptableRisks.length === 0
            ? '（无）'
            : acceptableRisks.map(line => `- ${line}`).join('\n')}`,
        ].filter(part => part !== '').join('\n\n'),
      )}`)

      // 判据没定义导致的停机，只在「一部分有、一部分没有」时发生：
// 那种情况用户已经会写判据了，漏掉的那条是真漏，返工也修不了（命令是第 1 阶
// 定的，第 3 阶改不了考题），所以直接停、说清要补哪条。
//
// 「一条 check 都没有」不放这里——那是「帮我修一下登录问题」这种活，
// 用户不会写判据。放它走完，结论标成未验证（passed_unverified），
// 比在第一步把人拦住有用。
if (gateActive && gate.verdict === 'UNVERIFIED' && gate.failed.length === 0 && criteriaInPlay(assertions) === true) {
        await writeState(cwd, project, { stage: 4, status: 'qa-unverified', rework, verdict })
        await logLine(cwd, project, `质检：${gate.unverified.length + gate.uncovered.length} 条要求没有 check，判不了 PASS，停机等补判据`)
        return craft({
          outcome: 'blocked',
          stage: 4,
          rework,
          plan: planText,
          buildSummary,
          verdict,
          issues,
          note: await writeNextStep(cwd, project, explainStop({
            stage: 4,
            verdict: '有要求没有 check，判不了',
            reason: `第 ${gate.unverified.length + gate.uncovered.length} 条要求没写 check，没有可执行的判据，按规矩不能算 PASS。返工也补不上——判据是第 1 阶定的，第 3 阶改不了。`,
            resumable: true,
            next: `在 ${ARTIFACT.requirement} 的 checks 前置块里给这几条补上 check（或者下次 project_run 时用 checks 参数），再「继续」。`,
          })),
        })
      }

      // 问题缺少可执行定义：detect / pass 缺一条，这条意见就没法验。
      // 这不是实现的问题，返工照着一句模糊的话改只会越改越散，所以停机。
      if (ledger.invalid.length > 0) {
        await writeState(cwd, project, { stage: 4, status: 'qa-issues-undefined', rework, verdict })
        await logLine(cwd, project, `质检报告有 ${ledger.invalid.length} 条问题没写全 detect/pass，整轮 FAIL`)
        return craft({
          outcome: 'blocked',
          stage: 4,
          rework,
          plan: planText,
          buildSummary,
          verdict,
          issues,
          note: await writeNextStep(cwd, project, explainStop({
            stage: 4,
            verdict: '问题缺少可执行定义',
            reason: `${ledger.invalid.map(item => item.id).join('、')} 没有写全 detect / pass。没有验法的问题，下一轮改没改都说不清，返工也是瞎改。`,
            resumable: true,
            next: '「继续」会让质检重出一轮意见。要是每次都这样，说明任务书里那条要求本身没法验，先把要求写具体。',
          })),
        })
      }

      if (passed) {
        // 验收的最后一步：跑外部测试拿 exit code，再把整轮的事实写成 JSON。
        // 质检说 PASS 只代表「按需求做的」，测试才是「能不能跑」——两件事分开记。
        // 落盘失败多半是瞬时问题（临时文件被占、git 还没写完索引），重试一次再认。
        let evidence
        for (let attempt = 0; attempt < 2; attempt += 1) {
          evidence = await emitEvidence({
            verdict,
            issues,
            acceptableRisks,
            confirmation,
          })
          if (evidence.path !== '') break
          if (attempt === 0) await logLine(cwd, project, '证据包没落盘，重试一次')
        }

        // ── 三态验收 ──────────────────────────────────────────────
        //
        // 以前这里无条件 `outcome: 'passed'`。于是「质检过了、但项目自己的测试
        // 退出码 3」也会打 PASS，报告上同时印着「PASS」和「测试 未通过」——
        // 一个以「完成证据」和「交付控制」当卖点的工具，自己出这种自相矛盾的
        // 结论，是产品可信度问题，不是排版问题。
        //
        // 现在三种状态分开，一个都不许合并：
        //   verified        质检过 + 外部测试跑过且退出码 0
        //   test_failed     质检过 + 外部测试跑过但退出码非 0
        //   unverified      质检过 + 压根没有可执行测试
        //
        // 注意 state.json 里仍然写 status: 'passed'：那是「流水走到第 4 阶并过完」
        // 的段位标记，续跑和幂等判断都读它，不能因为验收强度不同就改这个值。
        // 三态单独记在 verification 字段上。
        const verification = evidence?.verification ?? 'unverified'
        const outcome = verification === 'test_failed'
          ? 'test_failed'
          : verification === 'unverified' ? 'passed_unverified' : 'passed'

        // 没写判据时给一条能照着用的草案。
        //
        // 不是替用户决定该验什么——是把「该验什么」从一道填空题变成一道选择题。
        // 填空题没人答，选择题有人选。探测结果只写进 note 和日志，不动 Requirement.md：
        // 那是契约文件，改它要跟判据的 sha256 打架。
        let checkHint = ''
        if (unmetCheck === true) {
          const guess = await detectTestCommand(cwd, { flowRoot: settings.flowRoot }).catch(() => null)
          if (guess !== null && typeof guess.command === 'string' && guess.command !== '') {
            checkHint = `这次没有可执行判据，结论来自质检自评。想让它可验证，下次给那条要求加 check：\`${guess.command}\`（${guess.why}）`
          } else {
            checkHint = '这次没有可执行判据，结论来自质检自评。这个目录里也没探测到现成的测试命令——判据得你写一条，写「跑什么能看到结果」就行。'
          }
          await logLine(cwd, project, checkHint)
        }
        await writeState(cwd, project, {
          stage: 4,
          status: 'passed',
          verification,
          rework,
          verdict,
          openIssues: 0,
          openCritical: 0,
        })
        await logLine(cwd, project, `质检通过（返工 ${rework} 次，问题全部闭环）｜验收 ${verification}`)
        return craft({
          outcome,
          verification,
          stage: 4,
          rework,
          plan: planText,
          buildSummary,
          verdict,
          issues,
          evidence: evidence?.path ?? '',
          evidenceDigest: evidence?.digest ?? '',
          // 账单那一行「改动文件」用这个数。undefined 表示「这轮没算出文件清单」
          // （证据包没落盘），跟「确实改了 0 个」是两件事，账单那边要分开说。
          filesChanged: Array.isArray(evidence?.files) ? evidence.files.length : undefined,
          test: evidence?.test === undefined
            ? undefined
            : {
              command: evidence.test.command ?? '',
              ran: evidence.test.ran === true,
              exitCode: evidence.test.exitCode ?? null,
              reason: evidence.test.reason ?? '',
            },
          // checkHint 单独一段拼在后面：这次没判据的话，用户最想知道的就是
          // 「下次怎么让它可验证」，那句话不能挤在产物路径后面被忽略。
          note: [
            rework === 0
              ? `一次质检通过。产物在 ${artifacts}。`
              : `返工 ${rework} 次后通过。`,
            evidence?.digest ?? '',
            checkHint,
          ].filter(part => typeof part === 'string' && part !== '').join('\n')
        })
      }

      // 同一条问题连着三轮没闭环：停，别再空转。report 已经写明卡在哪几条。
      if (ledger.stuck.length > 0) {
        verdict = `${ledger.stuck.length} 条问题连续 3 轮没闭环`
        await writeState(cwd, project, { stage: 4, status: 'stuck-open-issues', rework, verdict })
        await logLine(cwd, project, `连续 3 轮没闭环：${ledger.stuck.map(item => item.id).join('、')}，停机`)
        return craft({
          outcome: 'stopped',
          stage: 4,
          rework,
          plan: planText,
          buildSummary,
          verdict,
          issues,
          note: await writeNextStep(cwd, project, explainStop({
            stage: 4,
            verdict: `${ledger.stuck.length} 条问题连续 3 轮没闭环`,
            reason: `卡在这几条：${ledger.stuck.map(item => `${item.id} ${item.claim}`).join('；')}。同样的意见返第三遍还是没过，说明不是没看见，是做不到或者判据本身有问题。`,
            resumable: true,
            next: '要么你自己动手改这几处，要么把这条要求放宽（改 Requirement.md）再「继续」。原样再来一轮只会再停一次。',
          })),
        })
      }

      // 返工判据从「判了 FAIL 就返工」改成「还有没闭环的问题才返工」。
      // 一条待办都没有的 FAIL 去返工，等于让实施段自己猜哪里不对。
      //
      // 例外：判据（check）自己没过。那不是「没问题」，是有一条明确的可执行判据
      // 在报错——报告里的断言那节就是待办，照它改得动。
      const assertionActionable = gateActive && gate.verdict === 'FAIL'
      if (ledger.openCount === 0 && assertionActionable !== true) {
        await writeState(cwd, project, { stage: 4, status: 'qa-failed-no-issues', rework, openIssues: 0 })
        await logLine(cwd, project, `质检判 FAIL 但没有未闭环问题（${ledger.issues.length} 条台账）`)
        return craft({
          outcome: 'blocked',
          stage: 4,
          rework,
          plan: planText,
          buildSummary,
          verdict,
          issues,
          note: await writeNextStep(cwd, project, explainStop({
            stage: 4,
            verdict: '质检判 FAIL 但没有可返工的问题',
            reason: `${ARTIFACT.qa} 里没有一条 open 的问题，返工没有目标。`
              + `（这轮台账 ${ledger.issues.length} 条：${ledger.issues.map(item => `${item.id}=${item.status}`).join('、') || '空的'}）`,
            resumable: true,
            next: '「继续」会让它重跑质检，通常能给出一份带 detect / pass 的问题清单；老这样说明任务书里的要求太抽象，得先把要求写具体。',
          })),
        })
      }
      rework += 1
      if (rework > reworkLimit) {
        await writeState(cwd, project, { stage: 4, status: 'stopped-after-rework-limit', rework: rework - 1 })
        await logLine(cwd, project, `返工上限 ${reworkLimit} 次用完，停机；未闭环 ${ledger.openCount} 条`)
        return craft({
          outcome: 'stopped',
          stage: 4,
          rework: rework - 1,
          plan: planText,
          buildSummary,
          verdict,
          issues,
          note: await writeNextStep(cwd, project, explainStop({
            stage: 4,
            verdict: `返工 ${rework - 1} 次仍有 ${ledger.openCount} 条没闭环`,
            reason: `返工上限 ${reworkLimit} 次用完了，还卡在这几条：${ledger.open.slice(0, 3).map(item => `${item.id} ${item.claim}`).join('；')}`,
            resumable: true,
            next: '三条路：你自己动手改；把要求放宽（改 Requirement.md）再「继续」；或者放弃这个项目。继续循环下去只会空烧钱，所以故意停在这里。',
          })),
        })
      }
      // 修正任务书不再生成：第三阶返工时读的是 QA_Report.md 本身。
      await logLine(cwd, project, `R${rework} 返工：未闭环 ${ledger.openCount} 条（${ledger.open.map(item => item.id).join('、')}）`)
      needBuild = true
    }
  }

  return { runPipeline }
}


