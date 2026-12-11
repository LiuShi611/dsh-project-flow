/**
 * rollbackTool。正文原样搬自 runner/tools.mjs 724-1007。
 */
import { assertProjectName, cwdOf } from '../../workspace/paths.mjs'
import { defineTool } from '../../shared/tool.mjs'
import { existsSync } from 'node:fs'
import {
  gitAvailable,
  listSnapshots,
  resolveSnapshot,
  restoreAll,
  restorePrecise,
  snapshotDiff,
  takeSnapshot,
} from '../../snapshot/repo.mjs'
import { isAbsolute } from 'node:path'
import { ledgerPath, rollbackByLedger } from '../../rollback/ledger.mjs'
import { logLine } from '../../persistence/log.mjs'
import { messageOf, normalizePaths, nowIso } from '../../shared/util.mjs'
import { readState, writeState } from '../../persistence/state.mjs'
import { settingsOf, snapshotExcludesOf } from '../../config/settings.mjs'

export function create(ctx, rt) {
  const rollbackTool = defineTool({
    name: 'project_rollback',
    description:
      '把工作区回滚到某个快照。mode=full 整棵恢复到目标快照（连新增文件一起清掉）；mode=precise 只还原指定那次实施动过的文件，不碰你手改的其他东西；mode=ledger 按补丁台账还原最后一批写入，只动 agent 真的写过的路径。默认先干跑给 diff，dryRun=false 才真回滚；真回滚前会自动再打一张 pre-rollback 快照，回错了还能再回来。',
    parameters: {
      project: {
        type: 'string',
        required: true,
        description: '项目名。',
      },
      to: {
        type: 'string',
        description: '回滚目标：不填=最近一次实施之前；写「2」=第 2 轮实施之前；也可以写快照 commit 或标签里的关键字。',
      },
      mode: {
        type: 'string',
        description: 'full=整棵恢复（默认）；precise=只还原那一次实施动过的文件；ledger=按补丁台账还原最后一批写入。',
      },
      /**
       * 分批实施时，Next_Step 会明确告诉用户「撤的时候要指定 batchId=xxx，
       * 否则会连前面几批一起撤」。而工具原来没有这个参数——用户照做必然被
       * schema 丢掉，实际永远回滚最后一批（RT-016）。能力在
       * `rollbackByLedger(cwd, project, { batchId })` 里早就有，只是没接上来。
       */
      batchId: {
        type: 'string',
        description: 'mode=ledger 时只撤这一批。分批实施会给出形如 `项目-R1-B2` 的批号（不填就撤最后一批）。',
      },
      dryRun: {
        type: 'boolean',
        description: '默认 true，只报告将要发生什么；false 才真的改文件。',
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
        required: ['line', 'ok', 'dryRun', 'target', 'changes', 'details'],
        properties: {
          ok: { type: 'boolean' },
          dryRun: { type: 'boolean' },
          target: { type: 'string' },
          line: { type: 'string' },
          changes: { type: 'array', items: { type: 'string' } },
          details: { type: 'string' },
        },
      },
      render: (_args, value) => [
        {
          type: 'text',
          text: [value.line, ...value.changes.map(line => `  ${line}`), value.details]
            .filter(part => part !== '')
            .join('\n'),
        },
      ],
    },
    async execute(args, exec) {
      const cwd = args.cwd !== undefined && isAbsolute(args.cwd) ? args.cwd : cwdOf(ctx, exec.agent)
      const project = assertProjectName(args.project)
      const dryRun = args.dryRun !== false
      // ledger 模式不走 git 快照，走台账。
      const isLedger = args.mode === 'ledger'
      const mode = isLedger ? 'ledger' : args.mode === 'precise' ? 'precise' : 'full'
      // 批号只在 ledger 模式有意义：full / precise 是按快照还原的，
      // 一批一批回滚在那种模式下没有对应物。传了却不生效比不传更糟，
      // 所以这里直接说清，而不是静默忽略。
      const batchId = typeof args.batchId === 'string' ? args.batchId.trim() : ''
      const fail = (line, details = '') => ({
        ok: false,
        dryRun,
        target: '',
        line,
        changes: [],
        details,
      })

      // ── ledger 模式：按补丁台账回滚 ──
      if (isLedger) {
        // state 必须在这里读：下面写 rollbacks 记录要用它。
        // 以前它在 ledger 分支之后才声明，走这条路一律 ReferenceError，
        // 而错误被外层 catch 吞成一句「台账回滚失败」——看着像台账坏了。
        const state = await readState(cwd, project)

        // 台账不存在时报错，不静默回滚全部
        const ledgerFile = ledgerPath(cwd, project)
        if (!existsSync(ledgerFile)) {
          return fail(
            `项目 ${project}：没有补丁台账（${ledgerFile} 不存在），mode=ledger 没法回滚。`,
            '台账在实施段每次写文件时自动追加。如果这个项目是在台账功能加上之前跑的，就没有台账。',
          )
        }

        // 干跑只算差异：不打快照、不写盘、不追加台账。
        // 以前这里不读 dryRun，默认 true 一进来就直接真回滚了。
        let ledgerResult
        try {
          ledgerResult = await rollbackByLedger(cwd, project, { dryRun, batchId })
        } catch (error) {
          return fail(`台账回滚失败：${messageOf(error)}`, '台账里有坏 JSON 行，一个文件都不会动。')
        }
        if (ledgerResult.ok !== true && ledgerResult.reason !== undefined) {
          return fail(`台账回滚失败：${ledgerResult.reason}`)
        }

        const restored = ledgerResult.restored ?? []
        const failed = ledgerResult.failed ?? []

        if (dryRun) {
          return {
            ok: true,
            dryRun: true,
            target: `ledger:${ledgerResult.batchId}`,
            line: `台账回滚 · 干跑（batchId=${ledgerResult.batchId}，共 ${ledgerResult.count} 条）：会还原 ${restored.length} 个，${failed.length} 个还原不了。没动磁盘。`,
            changes: [...restored, ...failed],
            details: (ledgerResult.plan ?? []).map(p => `  ${p.action.padEnd(9)} ${p.path} — ${p.note}`).join('\n'),
          }
        }

        // 真回滚之前才打这张保险快照：干跑不在快照仓库里留垃圾。
        if ((await gitAvailable()) === true) {
          const guard = await takeSnapshot(cwd, project, `pre-rollback-ledger ${nowIso().slice(0, 19)}`, {
            excludes: snapshotExcludesOf(settingsOf()),
          })
          if (guard.ok === true) {
            await logLine(cwd, project, `台账回滚前快照 → ${guard.commit.slice(0, 8)}`)
          }
        }

        await logLine(
          cwd,
          project,
          `台账回滚：还原 ${restored.length} 个文件${failed.length > 0 ? `，${failed.length} 个失败` : ''}（batchId=${ledgerResult.batchId}）`,
        )
        await writeState(cwd, project, {
          rollbacks: [
            ...(Array.isArray(state?.rollbacks) ? state.rollbacks : []),
            { to: 'ledger', mode, at: nowIso(), batchId: ledgerResult.batchId, remaining: failed.length },
          ],
        })
        return {
          ok: failed.length === 0,
          dryRun: false,
          target: `ledger:${ledgerResult.batchId}`,
          line: `台账回滚（batchId=${ledgerResult.batchId}）：还原 ${restored.length} 个文件${failed.length > 0 ? `，${failed.length} 个失败` : ''}。`,
          changes: [...restored, ...failed],
          details:
            failed.length === 0
              ? '只动了台账里记录的文件，其他文件原样保留。'
              : `失败：\n${failed.map(f => `  ${f}`).join('\n')}`,
        }
      }

      if ((await gitAvailable()) !== true) {
        return fail(`项目 ${project}：这台机器上没有可用的 git，回滚做不了。`)
      }
      // batchId 只在 ledger 模式下有对应物。传了却按 full/precise 走，
      // 等于把「只撤这一批」悄悄变成「撤掉整轮」——比报错更危险。
      if (batchId !== '' && isLedger !== true) {
        return fail(
          `batchId=${batchId} 只在 mode="ledger" 下生效，当前是 mode="${mode}"。`,
          'full / precise 是按快照还原的，没有「一批」这个概念。要只撤某一批，改 mode="ledger" 并把 batchId 一起传。',
        )
      }
      const settings = settingsOf()
      const state = await readState(cwd, project)
      const attempts = Array.isArray(state?.attempts) ? state.attempts : []
      if (attempts.length === 0 && (args.to ?? '') === '') {
        return fail(
          `项目 ${project}：没有实施记录，不知道要回滚到哪。`,
          '用 project_snapshots 看有哪些快照，再用 to 指定 commit。',
        )
      }

      // Resolve the target: a round number, a commit, or the last attempt.
      const requested = (args.to ?? '').trim()
      let target
      let chosenAttempt
      if (requested === '' || requested === 'last' || requested === '最近') {
        chosenAttempt = attempts[attempts.length - 1]
        target = chosenAttempt?.before
      } else if (/^\d+$/u.test(requested)) {
        chosenAttempt = attempts.find(attempt => attempt.round === Number(requested))
        target = chosenAttempt?.before
        if (target === undefined) {
          return fail(
            `项目 ${project}：没有第 ${requested} 轮实施的记录。`,
            `现有轮次：${attempts.map(a => a.round).join('、')}`,
          )
        }
      } else {
        target = await resolveSnapshot(cwd, project, requested)
        if (target === undefined) {
          const snaps = await listSnapshots(cwd, project, 20)
          return fail(
            `项目 ${project}：找不到快照「${requested}」。`,
            snaps.length === 0
              ? '这个项目还没有快照。'
              : `可用快照：\n${snaps.map(s => `  ${s.commit.slice(0, 8)}  ${s.label}`).join('\n')}`,
          )
        }
      }

      if (typeof target !== 'string' || target === '') {
        return fail(
          `项目 ${project}：这一轮实施没有记录到快照（可能当时 git 不可用）。`,
          '用 project_snapshots 挑一个 commit 作为 to 再试。',
        )
      }

      const short = target.slice(0, 8)

      // Precise mode only touches the files that attempt reported or was seen
      // changing; full mode restores everything the snapshot knows about.
      const precisePaths = mode === 'precise' ? normalizePaths(chosenAttempt?.files) : []

      if (mode === 'precise' && precisePaths.length === 0) {
        return fail(
          `项目 ${project}：这一轮实施没有记录到改动文件清单，没法精准回滚。`,
          '改用 mode="full" 整棵恢复，或者用 project_snapshots 拿 commit 自己判断。',
        )
      }

      const changes =
        mode === 'precise'
          ? await snapshotDiff(cwd, project, target).then(list =>
              list.filter(entry => precisePaths.includes(entry.path)),
            )
          : await snapshotDiff(cwd, project, target)

      const describe = changes.map(entry => `${entry.status}  ${entry.path}`)
      const targetLine = `目标快照 ${short}${chosenAttempt === undefined ? '' : `（第 ${chosenAttempt.round} 轮实施之前）`}，模式 ${mode === 'full' ? '整棵恢复' : '只还原那一次动过的文件'}`

      if (changes.length === 0) {
        return {
          ok: true,
          dryRun,
          target,
          line: `${targetLine}：工作区已经和这个快照一致，不用回滚。`,
          changes: [],
          details: '',
        }
      }

      if (dryRun) {
        return {
          ok: true,
          dryRun: true,
          target,
          line: `${targetLine}：将要改动 ${changes.length} 个文件（干跑，未动任何文件）。`,
          changes: describe,
          details:
            mode === 'precise'
              ? `只动这些文件；其他内容保持原样。确认无误后用 dryRun=false 执行。`
              : `整棵恢复会把这些文件一起还原，快照里没有的文件会被删掉。确认无误后用 dryRun=false 执行。`,
        }
      }

      // Always keep an escape hatch: snapshot the current (bad) state first.
      const guard = await takeSnapshot(cwd, project, `pre-rollback ${short}`, {
        excludes: snapshotExcludesOf(settings),
      })
      const guardNote =
        guard.ok === true
          ? `回滚前的现场已存为快照 ${guard.commit.slice(0, 8)}，回错了还能再回去。`
          : `回滚前的现场没能存下来（${guard.reason}），这一步不可逆。`

      // Precise mode: only the files this attempt touched. Files it created do
      // not exist in the snapshot, so they are deleted rather than checked out.
      // 这段逻辑现在住在 repo.mjs（restorePrecise），和 full 模式共用同一套
      // 「哪些算新增」的判定，不靠这里再算一遍。
      let result
      if (mode === 'precise') {
        result = await restorePrecise(cwd, project, target, precisePaths, changes)
      } else {
        result = await restoreAll(cwd, project, target)
      }

      if (result.ok !== true) {
        return fail(`回滚失败：${result.reason ?? '未知原因'}`, guardNote)
      }

      const left = await snapshotDiff(cwd, project, target)
      const leftPrecise = mode === 'precise' ? left.filter(entry => precisePaths.includes(entry.path)) : left
      await logLine(cwd, project, `回滚到 ${short}（${mode}），剩 ${leftPrecise.length} 处差异`)
      await writeState(cwd, project, {
        rollbacks: [
          ...(Array.isArray(state?.rollbacks) ? state.rollbacks : []),
          { to: target, mode, at: nowIso(), remaining: leftPrecise.length },
        ],
      })

      return {
        ok: true,
        dryRun: false,
        target,
        line:
          leftPrecise.length === 0
            ? `${targetLine}：已回滚，工作区和目标快照一致。`
            : `${targetLine}：已回滚，但还有 ${leftPrecise.length} 处差异（多半是你自己的手改，或排除规则挡住了）。`,
        changes: describe,
        details: [
          result.removed === undefined ? '' : `删掉了 ${result.removed} 个快照里不存在的文件。`,
          leftPrecise.length === 0
            ? ''
            : `剩下的差异：\n${leftPrecise.map(e => `  ${e.status}  ${e.path}`).join('\n')}`,
          guardNote,
        ]
          .filter(part => part !== '')
          .join('\n'),
      }
    },
  })

  return rollbackTool
}
