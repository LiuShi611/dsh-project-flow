/**
 * statusTool。正文原样搬自 runner/tools.mjs 1147-1201。
 */
import { assertProjectName, cwdOf } from '../../workspace/paths.mjs'
import { defineTool } from '../../shared/tool.mjs'
import { isAbsolute, join } from 'node:path'
import { listProjectLines, statusLine } from '../../workspace/panel.mjs'
import { readEvidence, EVIDENCE_FILE, evidenceSummary } from '../../evidence.mjs'
import { readState } from '../../persistence/state.mjs'
import { stateDir } from '../../shared/util.mjs'

export function create(ctx, rt) {
  const statusTool = defineTool({
    name: 'project_status',
    description: '看一个项目现在跑到第几段，或者列出全部项目。只给状态灯，不给过程日志。',
    parameters: {
      project: {
        type: 'string',
        description: '项目名；不填就列出工作目录下所有项目。',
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
        required: ['line', 'projects'],
        properties: {
          line: { type: 'string' },
          projects: { type: 'array', items: { type: 'string' } },
          evidence: { type: 'string' },
          evidenceText: { type: 'string' },
        },
      },
      render: (_args, value) => [
        {
          type: 'text',
          text: [
            value.projects.length === 0 ? value.line : [value.line, ...value.projects].join('\n'),
            ...(value.evidenceText === undefined || value.evidenceText === '' ? [] : ['', value.evidenceText]),
          ].join('\n'),
        },
      ],
    },
    async execute(args, exec) {
      const cwd = args.cwd !== undefined && isAbsolute(args.cwd) ? args.cwd : cwdOf(ctx, exec.agent)
      if (args.project !== undefined) {
        const project = assertProjectName(args.project)
        const state = await readState(cwd, project)
        // 验收过的项目顺手把证据包读回来：比赛要取数，不该让人去翻目录。
        const evidence = await readEvidence(stateDir(cwd, project))
        const path = join(stateDir(cwd, project), EVIDENCE_FILE)
        return {
          line: statusLine(state),
          projects: [],
          evidence: evidence === undefined ? '' : path,
          evidenceText:
            evidence === undefined
              ? '还没有完成证据包（跑通一次质检 PASS 才会生成）'
              : `${evidenceSummary(evidence, path)}\n\n${JSON.stringify(evidence, null, 2)}`,
        }
      }
      const lines = await listProjectLines(cwd)
      return { line: lines.length === 0 ? '还没有项目' : `${lines.length} 个项目：`, projects: lines }
    },
  })

  return statusTool
}
