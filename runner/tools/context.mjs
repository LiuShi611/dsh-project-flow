/**
 * contextTool。正文原样搬自 runner/tools.mjs 1097-1146。
 */
import { BLINDSPOT_LABELS, CONTEXT_FILE } from '../../shared/constants.mjs'
import { DIMENSION_KEYS } from '../../gate.mjs'
import { cwdOf } from '../../workspace/paths.mjs'
import { defineTool } from '../../shared/tool.mjs'
import { isAbsolute } from 'node:path'
import { readRememberedContext } from '../../persistence/state.mjs'

export function create(ctx, rt) {
const contextTool = defineTool({
  name: 'project_context',
  description: '取这个工作流目录上次确认过的五个盲区结论和假设。开新任务前先调它：能沿用的直接沿用、照原样交给 project_run，只问这次确实变了的那几格。',
  parameters: {
    cwd: {
      type: 'string',
      description: '.project-flow 所在的绝对目录；不填就用当前对话的工作目录。',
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
      },
    },
    render: (_args, value) => [{ type: 'text', text: value.line }],
  },
  async execute(args, exec) {
    const cwd = args.cwd !== undefined && isAbsolute(args.cwd) ? args.cwd : cwdOf(ctx, exec.agent)
    const remembered = await readRememberedContext(cwd)
    if (remembered === undefined) {
      return {
        found: false,
        line: [
          '这个目录还没有确认过的结论，五格要一个一个问。',
          `问完之后把它们交给 project_run，会自动记到 .project-flow/${CONTEXT_FILE}，下次就能沿用。`,
        ].join('\n'),
      }
    }
    const blindspots = remembered.blindspots ?? {}
    const assumptions = Array.isArray(remembered.assumptions) ? remembered.assumptions : []
    const labelOf = key => BLINDSPOT_LABELS[key] ?? key
    const line = [
      `上次确认于 ${remembered.savedAt ?? '未知时间'}${remembered.project === undefined ? '' : `（项目 ${remembered.project}）`}：`,
      ...DIMENSION_KEYS.map(key => `- ${labelOf(key)}：${typeof blindspots[key] === 'string' && blindspots[key] !== '' ? blindspots[key] : '（上次没结论）'}`),
      ...(assumptions.length === 0
        ? ['- 假设：无']
        : ['- 假设：', ...assumptions.map(item => `  - ${item}`)]),
      '',
      '能沿用的照原样交上去，别改字；只有这次确实变了的才重新问用户。',
      '五格仍然要全部有结论——门控看的是「有没有具体结论」，不是「是不是这次写的」。',
    ].join('\n')
    return { found: true, line }
  },
})


  return contextTool
}
