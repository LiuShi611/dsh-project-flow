/**
 * resumeTool。正文原样搬自 runner/tools.mjs 269-384。
 */
import { createExecuteRun } from './execute-run.mjs'
import { ARTIFACT, FLOW_DIR_NAME } from '../../shared/constants.mjs'
import { buildResumePlan } from '../../workspace/resume.mjs'
import {
  cwdOf,
  ensureFlowRoot,
  flowGateMessage,
  flowModeOf,
  flowRootConfigured,
  flowRootTargetOf,
  insideFlow,
  rememberRoot,
} from '../../workspace/paths.mjs'
import { defineTool } from '../../shared/tool.mjs'
import { mkdir } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { pfState } from '../../state/registry.mjs'
import { settingsOf } from '../../config/settings.mjs'
import { stateDir } from '../../shared/util.mjs'
import { statusLine, writePanelFile } from '../../workspace/panel.mjs'

export function create(ctx, rt) {
  const executeRun = createExecuteRun(ctx, rt)

  const resumeTool = defineTool({
    name: 'project_resume',
    description:
      '接续一个被中断的项目（进程崩溃、插件重载、窗口被杀、某一段报错后停机）。按 .project-flow 里留下的产物重建上下文，从中断的那一段接着跑，已经通过的段不重做。',
    parameters: {
      project: {
        type: 'string',
        required: true,
        description: '要续跑的项目名，即 .project-flow/ 下那个目录名。',
      },
      cwd: {
        type: 'string',
        description: '.project-flow 所在的绝对目录；不填就用当前对话的工作目录。',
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
          // 同上（见 run.mjs 里同一字段的长注释）：assertionSummary 在第 4 阶跑完
          // 之前是 null，那是「还没验」的语义，不是空对象。宿主只认单 type 字符串，
          // 所以这里也只能用 oneOf 写两态，否则在第 4 阶之前停下时整次续跑的结果
          // 会被 schema 校验丢掉。
          assertions: { oneOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }] },
          // 流水会带出验收三态、改动计数和外部测试明细，不声明就会被宿主
          // 判成「返回了未声明的字段」，整次续跑的结果被丢掉。
          verification: { type: 'string' },
          filesChanged: { type: 'integer' },
          test: { type: 'object', additionalProperties: true },
        },
      },
      render: (_args, value) => [
        {
          type: 'text',
          text: `${statusLine({ project: value.project, stage: value.stage, status: value.outcome, rework: value.rework })}\n${value.verdict}\n${value.note}`,
        },
      ],
    },
    async execute(args, exec) {
      const parent = exec.agent
      if (parent === undefined) throw new Error('project_resume requires a calling agent')
      const settings = settingsOf()
      let cwd = args.cwd !== undefined && isAbsolute(args.cwd) ? args.cwd : cwdOf(ctx, parent)
      const project = args.project
      // 建不出来要留话：后面那句拒绝只说「不在工作流目录里」，看不出是权限问题。
      let createError
      let createAttempt
      // 配了绝对 flowRoot：这次就干在那儿，不拒绝。
      //
      // 以前这里是「配了就不挪，让门控拒绝并说清该去哪」。真机器上的结果是
      // 656 个会话没一个 cwd 落在工作流目录里，续跑一次也起不来。用户配
      // flowRoot 说的是「工作流固定在这儿」，不是「我只在这棵子树里开会话」。
      //
      // 挪过去之前先 mkdir：配置指向的目录还没建时，cwd 指过去之后门控认，
      // 但读 state.json 会得到 ENOENT，用户看到的是「找不到项目」而不是
      // 「目录还没建」。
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
      if (
        !flowRootConfigured(settings) &&
        settings.autoCreateFlowDir === true &&
        flowModeOf(settings) === 'strict' &&
        !insideFlow(cwd, settings)
      ) {
        const ensured = await ensureFlowRoot(cwd, settings)
        // 判 moved 而不是 created：目录早就存在时 created 是 false，
        // 那样续跑会拿不到 root，紧接着被门控拒掉。
        if (ensured.moved === true) cwd = ensured.root
        createError = ensured.error
        createAttempt = ensured.attempted
      }
      // 在这儿开过工就记下来：下次在别的目录打开会话，状态栏照样知道该看哪儿。
      // 不记的话，人一换目录，那边就只剩一句「未启用」——正是用户报的那个问题。
      if (insideFlow(cwd, settings)) void rememberRoot(cwd)
      const artifacts = stateDir(cwd, project)
      if (!insideFlow(cwd, settings)) {
        const gate = flowGateMessage(cwd, settings)
        // 建目录失败要说清是哪条路走不通，不能让用户对着「不在工作流目录里」猜。
        const failNote =
          createError === undefined
            ? ''
            : `\n\n工作流目录本来该自动建出来的，但建失败了：${createAttempt}\n${createError}\n换个能写的盘，或者把 flowRoot 配成你确定有权限的绝对路径。`
        return {
          project,
          outcome: 'blocked',
          stage: 0,
          rework: 0,
          plan: '',
          buildSummary: '',
          verdict: `不在「${FLOW_DIR_NAME}」目录里`,
          issues: [],
          artifacts,
          note: gate + failNote,
        }
      }
      const give = note => ({
        project,
        outcome: 'blocked',
        stage: 0,
        rework: 0,
        plan: '',
        buildSummary: '',
        verdict: '',
        issues: [],
        artifacts,
        note,
      })
      if (pfState.running.has(project)) throw new Error(`项目 ${project} 正在运行，等这一轮结束`)
      if (pfState.running.size >= settings.maxConcurrentProjects) {
        throw new Error(`同时只能跑 ${settings.maxConcurrentProjects} 个项目，先等一个跑完`)
      }

      const plan = await buildResumePlan(cwd, project, settings)
      if (plan.kind === 'no-state') {
        return give(
          `找不到 ${project} 的 state.json，按产物也重建不出来。先跑 project_doctor 看诊断，必要时重新 project_run。${plan.healed.join('；')}`,
        )
      }
      if (plan.kind === 'no-intent') {
        return give(
          `state.json 里没记下当初的意图和要求。把 ${ARTIFACT.requirement} 补成一份完整任务书改掉 state.json，或者重新 project_run 一遍。`,
        )
      }
      if (plan.kind === 'already-passed') {
        return {
          ...give(''),
          outcome: 'passed',
          stage: 4,
          rework: typeof plan.state.rework === 'number' ? plan.state.rework : 0,
          plan: plan.planText,
          buildSummary: plan.buildSummary,
          verdict: typeof plan.state.verdict === 'string' ? plan.state.verdict : '这一轮已经过了质检',
          note: `四阶已经走完，没有要续的活。产物在 ${stateDir(cwd, project)}。`,
        }
      }
      if (plan.kind === 'no-ticket') {
        return give(
          `没有可用的施工任务书（${ARTIFACT.plan} 缺失或格式不对），从实施段接不上。跑 project_doctor 检查产物，或重新 project_run。`,
        )
      }

      // 续跑收尾也刷一次面板：project_resume 和 /flow-resume 是同一件事的
      // 两个入口，状态栏不该只认其中一个。
      return executeRun({ ...plan.options, parent, signal: exec.signal }).then(result => {
        void writePanelFile(cwd, settings).catch(() => undefined)
        return result
      })
    },
  })

  return resumeTool
}
