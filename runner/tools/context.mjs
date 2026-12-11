/**
 * contextTool。
 *
 * 两件事合在一个工具里：取上次确认过的五格结论，和侦察当前目录的事实。
 *
 * 为什么侦察要并进来而不是另开一个工具：第 1 阶的动作顺序是「先看看有什么、
 * 再决定问什么」。拆成两个工具，模型很可能只调了取缓存那个、忘了侦察，
 * 于是把查得到的东西又问了一遍用户。一条路走完，少一个可以漏掉的步骤。
 */
import { BLINDSPOT_LABELS, CONTEXT_FILE } from '../../shared/constants.mjs'
import { DIMENSION_KEYS } from '../../gate.mjs'
import { cwdOf } from '../../workspace/paths.mjs'
import { defineTool } from '../../shared/tool.mjs'
import { isAbsolute } from 'node:path'
import { readRememberedContext } from '../../persistence/state.mjs'
import { describeRecon, reconProject } from '../../workspace/recon.mjs'
import { ASK_OPTIONS, planInterview } from '../../workspace/interview.mjs'
import { normalizeDeliveryMode, settingsOf } from '../../config/settings.mjs'

export function create(ctx, rt) {
  const contextTool = defineTool({
    name: 'project_context',
    description:
      '第 1 阶开工前先调它：返回这个目录的事实（语言/框架/包管理器/现成测试命令/git 状态）和上次确认过的五个盲区结论。能查到的别再问用户，能沿用的照原样交上去。',
    parameters: {
      cwd: {
        type: 'string',
        description: '.project-flow 所在的绝对目录；不填就用当前对话的工作目录。',
      },
      recon: {
        type: 'boolean',
        description: '要不要侦察目录事实，默认 true。只想看上次结论时传 false。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['found', 'line'],
        properties: {
          found: { type: 'boolean' },
          line: { type: 'string' },
          facts: {
            type: 'object',
            additionalProperties: true,
            description: '侦察到的事实，机读用；人看的是 line。',
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.line }],
    },
    async execute(args, exec) {
      const cwd = args.cwd !== undefined && isAbsolute(args.cwd) ? args.cwd : cwdOf(ctx, exec.agent)
      const wantRecon = args.recon !== false
      const settings = settingsOf()
      const facts = wantRecon ? await reconProject(cwd, { flowRoot: settings.flowRoot }) : undefined
      const remembered = await readRememberedContext(cwd)
      // 交付模式决定问几格：lite 只问最关键的 2-3 格，其余按推荐值定。
      const mode = normalizeDeliveryMode(settings.deliveryMode)

      const blocks = []
      if (facts !== undefined) {
        blocks.push(describeRecon(facts))
        // 探到现成测试命令时顺手提一句：它不是白拿的，判据可以直接用它。
        const reconTest = facts.ok === true && typeof facts.testCommand === 'string' ? facts.testCommand : ''
        if (reconTest !== '') {
          blocks.push(
            `这条命令可以直接当判据用：把 \`check: ${reconTest}\` 加进对应那条要求。` +
              '带上它，第 4 阶就有退出码可看，不用靠模型自评。',
          )
        }
      }

      if (remembered === undefined) {
        blocks.push(
          [
            '这个目录还没有确认过的结论，五格要一个一个问。',
            `问完之后把它们交给 project_run，会自动记到 .project-flow/${CONTEXT_FILE}，下次就能沿用。`,
          ].join('\n'),
        )
        blocks.push(interviewScript(planInterview({ facts, mode })))
        return { found: false, line: blocks.join('\n\n'), ...(facts === undefined ? {} : { facts }) }
      }

      const blindspots = remembered.blindspots ?? {}
      const assumptions = Array.isArray(remembered.assumptions) ? remembered.assumptions : []
      const labelOf = key => BLINDSPOT_LABELS[key] ?? key
      blocks.push(
        [
          `上次确认于 ${remembered.savedAt ?? '未知时间'}${remembered.project === undefined ? '' : `（项目 ${remembered.project}）`}：`,
          ...DIMENSION_KEYS.map(
            key =>
              `- ${labelOf(key)}：${typeof blindspots[key] === 'string' && blindspots[key] !== '' ? blindspots[key] : '（上次没结论）'}`,
          ),
          ...(assumptions.length === 0 ? ['- 假设：无'] : ['- 假设：', ...assumptions.map(item => `  - ${item}`)]),
          '',
          '能沿用的照原样交上去，别改字；只有这次确实变了的才重新问用户。',
          '五格仍然要全部有结论——门控看的是「有没有具体结论」，不是「是不是这次写的」。',
        ].join('\n'),
      )
      const plan = planInterview({ known: blindspots, facts, mode })
      blocks.push(interviewScript(plan))
      return { found: true, line: blocks.join('\n\n'), ...(facts === undefined ? {} : { facts }) }
    },
  })

  return contextTool
}

/**
 * 把访谈计划写成能直接照着问的一段话。
 *
 * 为什么连选项一起给：模型要现场编 2-3 个带取舍的选项，编出来的质量参差；
 * 而这套选项是「按用户处境写的」——用户答「崩了重跑就行」比答「单线程」
 * 自然得多。写死在插件里，比每次让模型临场发挥稳。
 *
 * @param {{ask:string[], skip:Record<string,string>, fill:Record<string,string>, why:string}} plan
 */
function interviewScript(plan) {
  const LABELS = { ...BLINDSPOT_LABELS }
  const lines = [`访谈计划：${plan.why}。`]
  if (plan.ask.length > 0) {
    lines.push('', '还要问的格子（一次只问一个，按这个顺序）：')
    for (const key of plan.ask) {
      lines.push(`- ${LABELS[key] ?? key}`)
      for (const [index, option] of (ASK_OPTIONS[key] ?? []).entries()) {
        lines.push(`  ${index + 1}) ${option.label}${option.recommended === true ? '（推荐）' : ''}——${option.detail}`)
      }
    }
  }
  if (Object.keys(plan.fill).length > 0) {
    lines.push('', '不用问、直接按默认值定的格子（要写进 assumptions，验收时逐条核）：')
    for (const [key, line] of Object.entries(plan.fill)) lines.push(`- ${LABELS[key] ?? key}：${line}`)
  }
  if (Object.keys(plan.skip).length > 0) {
    lines.push(
      '',
      `上次已确认、这次照原样沿用的：${Object.keys(plan.skip)
        .map(key => LABELS[key] ?? key)
        .join('、')}`,
    )
  }
  return lines.join('\n')
}
