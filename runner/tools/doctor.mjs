/**
 * doctorTool。正文原样搬自 runner/tools.mjs 385-430。
 */
import { cwdOf } from '../../workspace/paths.mjs'
import { defineTool } from '../../shared/tool.mjs'
import { isAbsolute } from 'node:path'
import { settingsOf } from '../../config/settings.mjs'
import { sweep } from '../../persistence/recovery.mjs'

export function create(ctx, rt) {
  const doctorTool = defineTool({
    name: 'project_doctor',
    description:
      '检查 .project-flow 的健康状况：遗留锁、损坏的 state.json、开了头没收尾的阶段。默认只报告；fix=true 才动手，会移开死锁、按产物重建 state、把没收尾的段标成中断。',
    parameters: {
      project: {
        type: 'string',
        description: '只检查这一个项目；不填就检查工作目录下全部项目。',
      },
      fix: {
        type: 'boolean',
        description: 'true 才动手修；不填只报告，不改任何文件。',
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
        required: ['line', 'actions'],
        properties: {
          line: { type: 'string' },
          actions: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (_args, value) => [
        {
          type: 'text',
          text: [value.line, ...value.actions].join('\n'),
        },
      ],
    },
    async execute(args, exec) {
      const settings = settingsOf()
      const cwd = args.cwd !== undefined && isAbsolute(args.cwd) ? args.cwd : cwdOf(ctx, exec.agent)
      const fix = args.fix === true
      const actions = await sweep(cwd, settings, args.project, fix)
      return {
        line:
          actions.length === 0
            ? '没发现问题：没有遗留锁，state.json 都在，也没有悬空没收尾的阶段。'
            : `${actions.length} 处需要处理（${fix ? '已尝试修复' : '只报告，未改动任何文件'}）：`,
        actions,
      }
    },
  })

  return doctorTool
}
