/**
 * snapshotsTool。正文原样搬自 runner/tools.mjs 654-723。
 */
import { assertProjectName, cwdOf } from '../../workspace/paths.mjs'
import { defineTool } from '../../shared/tool.mjs'
import { gitAvailable, listSnapshots } from '../../snapshot/repo.mjs'
import { isAbsolute } from 'node:path'
import { readState } from '../../persistence/state.mjs'

export function create(ctx, rt) {
  const snapshotsTool = defineTool({
    name: 'project_snapshots',
    description: '列出某个项目的全部快照与每次实施动了哪些文件，供回滚选取目标。只读。',
    parameters: {
      project: {
        type: 'string',
        required: true,
        description: '项目名，即 .project-flow/ 下那个目录名。',
      },
      limit: {
        type: 'integer',
        description: '最多列几条，默认 20。',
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
        required: ['line', 'entries'],
        properties: {
          line: { type: 'string' },
          entries: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (_args, value) => [
        {
          type: 'text',
          text: [value.line, ...value.entries].join('\n'),
        },
      ],
    },
    async execute(args, exec) {
      const cwd = args.cwd !== undefined && isAbsolute(args.cwd) ? args.cwd : cwdOf(ctx, exec.agent)
      const project = assertProjectName(args.project)
      const limit = typeof args.limit === 'number' && args.limit > 0 ? args.limit : 20
      if ((await gitAvailable()) !== true) {
        return { line: `项目 ${project}：这台机器上没有可用的 git，快照与回滚不可用。`, entries: [] }
      }
      const state = await readState(cwd, project)
      const attempts = Array.isArray(state?.attempts) ? state.attempts : []
      const snaps = await listSnapshots(cwd, project, limit)
      if (snaps.length === 0) {
        return {
          line:
            attempts.length === 0
              ? `项目 ${project}：还没有快照（第 3 段实施前才会打第一张）。`
              : `项目 ${project}：state.json 里有 ${attempts.length} 次实施记录，但快照仓库是空的（可能被删了）。`,
          entries: attempts.map(a => `第 ${a.round} 轮实施：${(a.files ?? []).length} 个文件 · ${a.summary ?? ''}`),
        }
      }
      const roundsAt = new Map()
      const tag = (commit, round) => {
        if (typeof commit !== 'string' || commit === '') return
        roundsAt.set(commit, [...(roundsAt.get(commit) ?? []), round])
      }
      for (const attempt of attempts) {
        tag(attempt.before, `第 ${attempt.round} 轮实施前`)
        tag(attempt.after, `第 ${attempt.round} 轮实施后`)
      }
      return {
        line: `项目 ${project}：${snaps.length} 张快照（新→旧），回滚时用 commit 或「第 N 轮」都行。`,
        entries: snaps.map(snap => {
          const marks = roundsAt.get(snap.commit)
          return `${snap.commit.slice(0, 8)}  ${snap.at}  ${snap.label}${marks === undefined ? '' : `　← ${marks.join(' / ')}`}`
        }),
      }
    },
  })

  return snapshotsTool
}
