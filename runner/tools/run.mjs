/**
 * runTool。正文原样搬自 runner/tools.mjs 32-268。
 */
import { createExecuteRun } from './execute-run.mjs'
import { FLOW_DIR_NAME, INTENT_CONFIDENCE_FLOOR } from '../../shared/constants.mjs'
import {
  assertIntentConverged,
  cwdOf,
  ensureFlowRoot,
  flowGateMessage,
  flowModeOf,
  flowRootConfigured,
  flowRootTargetOf,
  insideFlow,
  rememberReadiness,
  rememberRoot,
} from '../../workspace/paths.mjs'
import { buildResumePlan } from '../../workspace/resume.mjs'
import { defineTool } from '../../shared/tool.mjs'
import { mkdir } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { logLine } from '../../persistence/log.mjs'
import { acquireSlot } from '../../state/registry.mjs'
import { readState, writeRememberedContext } from '../../persistence/state.mjs'
import { settingsOf } from '../../config/settings.mjs'
import { stateDir } from '../../shared/util.mjs'
import { statusLine, writePanelFile } from '../../workspace/panel.mjs'
import { inspectPreRun } from '../../workspace/interview.mjs'
import { buildCheckEntries } from '../../checks/requirement.mjs'
import { allowedCommandsOf, runRequirementChecks } from '../../checks/command.mjs'

/**
 * 开跑前把判据试跑一遍，找出「现在就绿了」的那些。
 *
 * 一条判据如果在动手之前就 exit 0，它区分不了「这次改动生效了」和
 * 「本来就是这样」——那是最难发现的一种假绿灯，比没判据更糟：
 * 没判据至少报告里写着「未验证」，假绿灯会被当成验过了。
 *
 * 只警示、不拦截。有些判据本来就该是绿的（「这个文件存在」），拦下来
 * 要用户为每条判据解释一遍，成本比他换一条判据高。
 *
 * 预检本身有成本（每条判据起一个进程），所以：只在真有判据时跑，
 * 单条限时 30 秒，任何异常都当成「没检出」而不是让整轮开不了工。
 *
 * @returns {Promise<{weak:string[], line:string}>}
 */
async function preRunChecks(cwd, args, settings) {
  const entries = buildCheckEntries(args.requirements ?? [], args.checks ?? []).filter(entry => entry.cmd !== '')
  if (entries.length === 0) return { weak: [], line: '' }
  const ran = await runRequirementChecks({
    entries,
    cwd,
    allowed: allowedCommandsOf(settings),
    strictEval: settings.checkStrictEval === true,
    timeoutMs: Math.min(settings.checkTimeoutMs, 30000),
    tailChars: 200,
  }).catch(() => [])
  const verdict = inspectPreRun(ran)
  if (verdict.line !== '') await logLine(cwd, args.project, verdict.line)
  return verdict
}

export function create(ctx, rt) {
  const executeRun = createExecuteRun(ctx, rt)
  // 估价与花费那段是所有工具共用的收尾装饰，单独一个文件，
  // 由聚合层建好之后从 rt 传进来。
  const { decorateCost } = rt

  const runTool = defineTool({
    name: 'project_run',
    description:
      '跑一个项目的规划、实施、质检三段流水，返回一份压缩结果。三段各开独立子会话，彼此只传任务书不传过程，所以对话里只留这一个结果。要在和用户确认完意图、列好要求清单之后再调用。',
    parameters: {
      project: {
        type: 'string',
        required: true,
        description: '项目简称，小写加连字符；会作为 .project-flow/ 下的产物目录名。',
      },
      intent: {
        type: 'string',
        required: true,
        description: '确认过的意图，一段话，用用户自己的说法。',
      },
      requirements: {
        type: 'array',
        required: true,
        items: { type: 'string' },
        description:
          '用户的要求，一条一行，要能逐条核对。质检环节会照着这些逐项验。要带断言就在这一条里加一行 `check: <命令>`，或者改用 checks 参数。',
      },
      checks: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['req', 'check'],
          properties: {
            req: { type: 'integer', description: 'requirements 里第几条，1 起。' },
            check: { type: 'string', description: '一条命令，退出码等于 checkExit（默认 0）才算过。' },
            checkExit: { type: 'integer', description: '期望退出码，默认 0。' },
          },
        },
        description: '每条要求的可执行判据：写进 Requirement.md 的前置块，第 4 阶由插件自己跑，不看模型怎么说。',
      },
      constraints: {
        type: 'string',
        description: '边界：不能碰的文件、不要用的技术、预算或风格限制。',
      },
      forbidden: {
        type: 'array',
        items: { type: 'string' },
        description: '不许碰的路径（目录或文件，相对绝对都行）。实施段跑完会拿它比对台账，碰到就判 FAIL 并要求回滚。',
      },
      doneWhen: {
        type: 'array',
        items: { type: 'string' },
        description: '算做完的判据，一句话一条。和 requirements 一起写进 contract.json，每一阶都会重贴。',
      },
      intentConfidence: {
        type: 'integer',
        required: true,
        description: `你现在对用户真实意图的把握，0-100。低于 ${INTENT_CONFIDENCE_FLOOR} 会直接拒绝执行——继续问，别硬跑。`,
      },
      questionsAsked: {
        type: 'integer',
        required: true,
        description: '第 1 段你实际问过用户几个问题（一次一个）。0 会被拒：没问过就宣称有把握，通常是拿猜测当事实。',
      },
      blindspots: {
        type: 'object',
        required: true,
        additionalProperties: false,
        description: '《需求完备度自查表》的盲区清单。五个键都要给结论，留空一个就拒绝执行，override 也放不过去。',
        properties: {
          permissions: { type: 'string', description: '权限：谁来做、要不要授权、账号凭证归谁、有没有动不到的东西。' },
          concurrency: { type: 'string', description: '并发：同时几个人用、会不会撞车、要不要排队加锁、量级多大。' },
          edge_cases: { type: 'string', description: '异常边界：出错怎么办、空数据、超时、重试、失败能不能回滚。' },
          stack: { type: 'string', description: '技术栈：用什么语言框架、跑在哪、能不能加依赖、跟现有代码怎么接。' },
          data_flow: { type: 'string', description: '数据流向：数据从哪来到哪去、存哪儿、谁能读、要不要脱敏或留存。' },
        },
      },
      assumptions: {
        type: 'array',
        items: { type: 'string' },
        description: '你没问、但按默认值定了的地方，一条一句。这些会写进 Requirement.md，质检时逐条核。',
      },
      override: {
        type: 'boolean',
        description: `用户明确说「就按这个做、别再问了」时传 true，跳过 ${INTENT_CONFIDENCE_FLOOR} 分门槛。必须同时给 overrideReason。`,
      },
      overrideReason: {
        type: 'string',
        description: 'override 放行的依据：用户原话。没写会被拒。',
      },
      maxRework: {
        type: 'integer',
        description: '最多返工几次，超过就停机问你。不填用配置里的值。',
      },
      restart: {
        type: 'boolean',
        description:
          '默认 false：同一个项目再跑一次会自动接上未完成的那一段，已经跑过的不重做。true 才是真的推倒重来，Requirement.md 会按这次的意图重写。',
      },
      cwd: {
        type: 'string',
        description: '产物放哪个绝对目录；不填就用当前对话的工作目录。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: [
          'project',
          'outcome',
          'stage',
          'rework',
          'plan',
          'buildSummary',
          'verdict',
          'issues',
          'artifacts',
          'note',
        ],
        properties: {
          project: { type: 'string' },
          outcome: { type: 'string' },
          stage: { type: 'integer' },
          rework: { type: 'integer' },
          plan: { type: 'string' },
          buildSummary: { type: 'string' },
          verdict: { type: 'string' },
          issues: { type: 'array', items: { type: 'string' } },
          artifacts: { type: 'string' },
          note: { type: 'string' },
          evidence: { type: 'string' },
          evidenceDigest: { type: 'string' },
          // assertions 必须是「对象或 null」两态，不能只写 object。
          //
          // pipeline 的 assertionSummary 初值是 null（见 runner/pipeline.mjs 的
          // createRunState），只在第 4 阶跑完之后才有对象。那个 null 是有语义的：
          // 「还没验」和「验了零条」在报告里必须长得不一样，所以不能事先填成 {}。
          //
          // 但宿主按 output.schema 逐字段校验返回值，`type: 'object'` 接不住 null，
          // 于是**只要在第 4 阶之前停下**（用户点停止、质检之前就 block、越界停机），
          // 整次调用就被判「value.assertions must be an object」把结果丢掉——
          // 事情其实做对了、state.json 也写对了，只有交回给模型的那份结果没了。
          // 宿主这套校验器只认单 type 字符串，不接受 type 数组，所以用 oneOf 写两态。
          assertions: { oneOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }] },
          // 验收三态和改动计数也是流水自己产出的，不声明就会被宿主判成
          // 「返回了未声明的字段」，一次调用白跑：事情做完了，结果被丢掉。
          verification: { type: 'string' },
          filesChanged: { type: 'integer' },
          test: { type: 'object', additionalProperties: true },
          // 钱：开工前是预估，跑完是实际。两个都要给——用户明确要求过
          // 「执行前估算、完成后按各模型费率统计成人民币」。
          estimate: { type: 'string' },
          cost: { type: 'string' },
        },
      },
      render: (_args, value) => [
        {
          type: 'text',
          text: [
            statusLine({ project: value.project, stage: value.stage, status: value.outcome, rework: value.rework }),
            value.verdict,
            value.note,
            value.estimate === undefined || value.estimate === '' ? '' : value.estimate,
            value.cost === undefined || value.cost === '' ? '' : value.cost,
          ]
            .filter(part => part !== '')
            .join('\n'),
        },
      ],
    },
    async execute(args, exec) {
      const parent = exec.agent
      if (parent === undefined) throw new Error('project_run requires a calling agent')
      // Stage 1 gate: refuse to spend three child agents on a guessed intent.
      const confirmation = assertIntentConverged({
        confidence: args.intentConfidence,
        questionsAsked: args.questionsAsked,
        blindspots: args.blindspots,
        assumptions: args.assumptions,
        overridden: args.override,
        overrideReason: args.overrideReason,
      })
      // 存一份给前置门控用：这次过了，下一个会推进的工具就不该再被同一道门拦。
      //
      // 必须把 intent 一起带上（RT-011）：门控按 agent 存，没有失效条件的话，
      // 同一个 agent 换一个全新的任务再调工具依然被当成「已就绪」——那道门
      // 只在第一次有效。带上意图之后，换任务自然对不上，重新过门控。
      rememberReadiness(parent, {
        intent: args.intent,
        score: confirmation.confidence,
        blindspots: confirmation.blindspots,
        assumptions: confirmation.assumptions,
      })
      const settings = settingsOf()
      /**
       * 抢名额：**同步**一段，中间没有任何 await（RT-026）。
       *
       * 以前这里是 `if (pfState.running.size >= max) throw`，而那一行到后面
       * `pfState.running.set` 之间隔着建目录、读 state、门控等十几次 await。
       * 三个项目 `Promise.allSettled` 并发时，三次都读到「还没满」，全部放行——
       * 上限形同虚设。项目锁（`open('wx')`）是真锁，所以同一项目并发守得住；
       * 但「同时只跑 N 个」那道闸从来没生效过。
       */
      const slot = acquireSlot(args.project, settings.maxConcurrentProjects)
      if (slot.ok !== true) throw new Error(slot.reason)
      try {
        return await runProjectOnce()
      } finally {
        slot.release()
      }

      /**
       * 真正的开跑。拆成内层函数是为了让 `finally` 那个释放点包住所有
       * 后续路径（含自动续跑那条提前 return 的）。
       */
      async function runProjectOnce() {
        let cwd = args.cwd !== undefined && isAbsolute(args.cwd) ? args.cwd : cwdOf(ctx, parent)
        // 建不出来要留话：后面那句拒绝只说「不在工作流目录里」，看不出是权限问题。
        let createError
        let createAttempt
        // 配了绝对 flowRoot：这次就干在那儿，不拒绝。
        //
        // 以前这里是「配了就不挪，让门控拒绝并说清该去哪」。真机器上的结果是
        // 656 个会话没一个 cwd 落在工作流目录里（434 个在默认工作区、140 个在
        // 盘符根、83 个在别处），于是工作模式一次也开不起来——用户报的正是这个。
        // 用户配 flowRoot 说的是「工作流固定在这儿」，不是「我只在这棵子树里开会话」。
        //
        // 光挪不建也不行：配置指向的目录还没建出来时，cwd 指过去之后
        // insideFlow 会认（路径对得上），可后面所有写入都对着一个不存在的目录，
        // 报出来的是 ENOENT 而不是「目录还没建」。所以这里先 mkdir。
        if (flowRootConfigured(settings) && !insideFlow(cwd, settings)) {
          const target = flowRootTargetOf(cwd, settings)
          try {
            await mkdir(target, { recursive: true })
            cwd = target
          } catch (error) {
            createError = error?.message ?? String(error)
            createAttempt = target
          }
        }
        // 这道门是给人的，不是给模型的。但「建目录」这一步不该也压给人：
        // 不在工作流目录里就先替他建出来，然后把这次的工作目录指过去。
        // 边界没松——活还是在「工作流」里干——只是不用他自己去 mkdir 再切工作区。
        if (
          !flowRootConfigured(settings) &&
          settings.autoCreateFlowDir === true &&
          flowModeOf(settings) === 'strict' &&
          !insideFlow(cwd, settings)
        ) {
          const ensured = await ensureFlowRoot(cwd, settings)
          // 判 moved 而不是 created：created 只表示「这次新建的」，目录早就存在时
          // 它是 false。那样第二次从同一个普通目录开工会拿不到 root，紧接着被
          // insideFlow 拒掉，报「不在工作流目录里」——目录明明就在那儿。
          if (ensured.moved === true) cwd = ensured.root
          createError = ensured.error
          createAttempt = ensured.attempted
        }
        // 在这儿开过工就记下来：下次在别的目录打开会话，状态栏照样知道该看哪儿。
        // 不记的话，人一换目录，那边就只剩一句「未启用」——正是用户报的那个问题。
        if (insideFlow(cwd, settings)) void rememberRoot(cwd)
        if (!insideFlow(cwd, settings)) {
          return {
            project: args.project,
            outcome: 'blocked',
            stage: 0,
            rework: 0,
            plan: '',
            buildSummary: '',
            verdict: `不在「${FLOW_DIR_NAME}」目录里`,
            issues: [],
            artifacts: stateDir(cwd, args.project),
            note:
              flowGateMessage(cwd, settings) +
              (createError === undefined
                ? ''
                : `\n\n工作流目录本来该自动建出来的，但建失败了：${createAttempt}\n${createError}\n换个能写的盘，或者把 flowRoot 配成你确定有权限的绝对路径。`),
          }
        }
        // 门控过了就记下来：下次在同一个目录开工，五格能直接沿用，不用再问用户一遍。
        void writeRememberedContext(cwd, {
          project: args.project,
          intent: args.intent,
          blindspots: confirmation.blindspots,
          assumptions: confirmation.assumptions,
        })
        /**
         * 开跑前的判据预检：哪些判据**现在就已经绿了**。
         *
         * 一条判据如果在动手之前就 exit 0，它区分不了「这次改动生效了」和
         * 「本来就是这样」——那是最难发现的一种假绿灯，比没判据更糟：
         * 没判据至少报告里写着「未验证」，假绿灯会被当成验过了。
         *
         * 只警示、不拦截。有些判据本来就该是绿的（「这个文件存在」），
         * 拦下来要用户解释，成本比他换一条判据高。预检本身也有成本
         * （每条判据起一个进程），所以只在真有判据时跑，且限时。
         */
        const preRun = await preRunChecks(cwd, args, settings)
        // 跑完（不管成没成）都刷一次面板数据。
        //
        // 以前只有 /flow 和 /flow-set 这两条斜杠命令会写 panel.json，走工具这条路
        // 一次都不写——于是「已经开了工作模式，状态栏却什么都没变」。斜杠命令和工具
        // 是同一个能力的两个入口，表现不该差这么多。
        const finish = result => {
          void writePanelFile(cwd, settings).catch(() => undefined)
          // 弱判据的警示挂在这轮结果的 note 后面：它是「这条结论该打折扣」的
          // 说明，必须跟着这一轮一起交出去。只写日志的话，日志没人看。
          if (preRun.line !== '' && result !== null && typeof result === 'object') {
            return { ...result, note: [result.note, preRun.line].filter(part => part !== '').join('\n\n') }
          }
          return result
        }
        // 幂等入口：同一个项目再调一次 project_run，不该把已经跑过的段推倒重来。
        // 有未完成的 state 就自动接上去，要真正重开才传 restart: true。
        if (args.restart !== true) {
          const existing = await readState(cwd, args.project)
          const unfinished =
            existing !== undefined &&
            !(typeof existing.stage === 'number' && existing.stage >= 4 && existing.status === 'passed')
          if (unfinished) {
            const plan = await buildResumePlan(cwd, args.project, settings)
            if (plan.kind === 'plan') {
              await logLine(cwd, args.project, `project_run 命中未完成的第 ${plan.stage} 段，自动改走续跑`)
              return executeRun({
                ...plan.options,
                parent,
                signal: exec.signal,
                mode: `${plan.options.mode}（project_run 自动续跑）`,
              })
                .then(result => decorateCost(result, settings, args.requirements, cwd))
                .then(finish)
            }
          }
        }
        return executeRun({
          cwd,
          project: args.project,
          intent: args.intent,
          requirements: args.requirements,
          checks: args.checks,
          constraints: args.constraints ?? '',
          forbidden: args.forbidden,
          doneWhen: args.doneWhen,
          confirmation,
          maxRework: args.maxRework ?? settings.maxRework,
          parent,
          signal: exec.signal,
          seed: undefined,
          mode: 'run',
        })
          .then(result => decorateCost(result, settings, args.requirements, cwd))
          .then(finish)
      }
    },
  })

  return runTool
}
