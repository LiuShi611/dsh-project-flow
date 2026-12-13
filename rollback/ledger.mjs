/**
 * 补丁台账：逐行 JSON 追加写；回滚按台账精确还原，只动 agent 真写过的路径。
 */
import { join, isAbsolute, relative, resolve } from 'node:path'
import { mkdirSync, appendFileSync, readFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { fileSha256, messageOf, nowIso, stateDir, stripBom } from '../shared/util.mjs'
import {
  anySignedEntry,
  sealMark,
  sealMarkExists,
  sealMarkPath,
  signLedgerEntry,
  verifyLedgerEntry,
} from '../shared/ledger-sign.mjs'
import { createLogger } from '../shared/logger.mjs'
import { isMissingError } from '../shared/fs.mjs'
import { pruneEmptyParents, readSnapshotExcludes, snapshotCommand } from '../snapshot/repo.mjs'

const ledgerLog = createLogger('ledger')

function isInsideCwd(cwd, target) {
  const rel = relative(resolve(cwd), resolve(target))
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) && !/^[a-zA-Z]:/u.test(rel)
}

export function ledgerDir(cwd, project) {
  return join(stateDir(cwd, project), 'ledger')
}

export function ledgerPath(cwd, project) {
  return join(ledgerDir(cwd, project), 'patch-ledger.jsonl')
}

export function normalizedPatchPath(path) {
  const text = typeof path === 'string' ? path : String(path ?? '')
  return text.replace(/\\/gu, '/').replace(/^\.\//u, '').trim()
}

/**
 * 追加一条台账。
 *
 * 落盘前先盖签名（见 shared/ledger-sign.mjs）：越界检测拿台账当「这文件是
 * 我们自己写的」的证据，那条证据必须带凭据，否则谁写一行都算数（RT-033①）。
 *
 * 拿不到密钥时（DSH_HOME 读不动之类）不加签名——这一轮就不能用签名验真，
 * 退回形状校验；详细口径见 ledgerTrust。
 */
export function appendLedgerEntry(cwd, project, entry) {
  const path = ledgerPath(cwd, project)
  try {
    mkdirSync(ledgerDir(cwd, project), { recursive: true })
    const sig = signLedgerEntry(entry)
    const sealed = sig === '' ? entry : { ...entry, sig }
    const line = JSON.stringify(sealed) + '\n'
    appendFileSync(path, line, 'utf8')
    // 盖过章的台账留一个哨兵。它只回答一个问题：**这个项目的台账曾经是签过名的**。
    // 有了它，「把整份台账删掉再写一行伪造的」就不能靠「没有签名 → 当老格式放行」
    // 混过去——见 checkLedgerCoverage 里那条判断。
    if (sig !== '') sealMark(cwd, project)
  } catch (error) {
    // 台账写失败不该中断实施段——但要在日志里留痕。
    ledgerLog.warn(`补丁台账追加失败：${path}（${messageOf(error)}）`)
  }
}

/**
 * 哨兵路径。
 *
 * 三战之前它住在 `.project-flow/<项目>/ledger/patch-ledger.sealed`——工作区里，
 * 和台账同一个目录。那等于把锁和钥匙放在同一个抽屉里：删掉哨兵、再把台账
 * 整份重写，`sealed` 就变成 false，签名层整体退化成无签名兼容模式（RT-061③）。
 *
 * 现在它跟着密钥走 `DSH_HOME`（见 shared/ledger-sign.mjs 的 sealMarkPath）。
 * 这个函数留着只是为了给测试和老调用点一个稳定的名字。
 */
export function ledgerSealMarkPath(cwd, project) {
  return sealMarkPath(cwd, project)
}

export function readLedger(cwd, project) {
  const path = ledgerPath(cwd, project)
  let text
  try {
    text = stripBom(readFileSync(path, 'utf8'))
  } catch (error) {
    if (isMissingError(error)) return []
    throw new Error(`台账读不动：${path}（${error?.code ?? messageOf(error)}）`)
  }
  const lines = text.split(/\r?\n/u).filter(line => line.trim() !== '')
  const entries = []
  const bad = []
  for (let i = 0; i < lines.length; i += 1) {
    try {
      const obj = JSON.parse(lines[i])
      if (obj !== null && typeof obj === 'object' && !Array.isArray(obj)) {
        entries.push(obj)
      } else {
        bad.push({ line: i + 1, text: lines[i].slice(0, 100) })
      }
    } catch {
      bad.push({ line: i + 1, text: lines[i].slice(0, 100) })
    }
  }
  if (bad.length > 0) {
    const msg = `台账有 ${bad.length} 行坏 JSON：` + bad.map(b => `第 ${b.line} 行（${b.text}）`).join('、')
    throw new Error(msg)
  }
  return entries
}

/**
 * 记一条台账。
 *
 * `existedBefore` 由调用方按**快照 diff 的改动类型**给出：diff 说「新增」才是
 * false，说「修改/删除」就是 true，没有 diff（无快照）时必须传 undefined。
 *
 * 这里不做「文件现在在不在」的实测：调用发生在写入之后，磁盘上永远是「在」，
 * 拿它推「之前也在」是错的，拿它推「之前不在」更是灾难（RT-033②）。
 */
export async function recordFileWrite(cwd, project, filePath, batchId, stage, index, beforeCommit = '', options = {}) {
  const abs = isAbsolute(filePath) ? filePath : join(cwd, filePath)
  const rel = normalizedPatchPath(isAbsolute(filePath) ? relative(cwd, filePath) : filePath)
  const beforeSha = await fileSha256(abs)
  const entry = {
    index,
    batchId,
    stage,
    path: rel,
    beforeSha,
    beforeCommit: typeof beforeCommit === 'string' ? beforeCommit : '',
    afterSha: null,
    status: 'pending',
    ts: nowIso(),
  }
  // 只有明确知道才写这个字段。不知道就不写——回滚见到 undefined 会 blocked，
  // 那是正确结局：宁可回滚不成，也不能删掉用户的文件。
  if (options.existedBefore === true || options.existedBefore === false) {
    entry.existedBefore = options.existedBefore
  }
  return entry
}

/**
 * 把一条 pending 变成 applied 并落盘。
 *
 * 返回值带上签名——它就是落盘的那一条。以前返回的是没签名的版本，调用方手里
 * 的条目和文件里的对不上，想「验一遍自己刚写的东西」都验不了。
 */
export function commitLedgerEntry(cwd, project, entry, afterSha) {
  const committed = { ...entry, afterSha, status: 'applied', ts: nowIso() }
  const sig = signLedgerEntry(committed)
  const sealed = sig === '' ? committed : { ...committed, sig }
  appendLedgerEntry(cwd, project, committed)
  return sealed
}

/**
 * 「台账说这个文件在写入前不存在」到底能不能信。
 *
 * 这是整个回滚里最危险的一处判断：判错的后果是**删掉用户的文件**。
 *
 * 旧实现只凭一件事——`rev-parse --verify ${beforeCommit}:${path}` 查不到——
 * 就认定「写入前它不存在」并执行删除。而查不到有三条完全正常的成因，
 * 没有一条意味着「之前不存在」：
 *
 *   1. **路径在快照排除目录里**（dist/、build/、node_modules/…）。这些目录
 *      从来不进任何快照，所以「快照里没有」是**配置的必然**，跟写入前有没有
 *      这个文件毫无关系。用户自己构建出来的 dist/成果就躺在那儿（RT-033②）。
 *   2. **快照被截断**（pruneSnapshots 按保留上限裁历史，git gc --prune=now
 *      再把不可达对象清掉）。老条目指向的 commit 于是解析不出来，每个老条目
 *      都会走到删除那一支（RT-039③）。
 *   3. **commit 记错了**（换了机器、快照仓被删重建、台账被伪造）。
 *
 * 所以删除必须同时满足四条，缺一条都不许删：
 *   · 台账明确标记 `existedBefore === false`（由写入当时实测磁盘得出）
 *   · `beforeCommit` 可解析
 *   · 路径不在快照排除目录里
 *   · 文件当前确实存在
 *
 * 判断不出「之前有没有」时一律 `blocked`，把话交回给人——回滚没做成可以再试，
 * 文件被删掉是补不回来的。
 *
 * @returns {{action: 'delete'|'unchanged'|'blocked', note: string}}
 */
function deleteVerdict({ entry, currentSha, inTree, commitResolved, excluded, why }) {
  if (currentSha === null) return { action: 'unchanged', note: '文件已不在，无需处理' }

  // 排除目录优先判：这不是「快照里恰好没有」，是「快照按规则永远不看这里」。
  if (excluded) {
    return {
      action: 'blocked',
      note:
        `路径在快照排除目录内（${why}），快照里永远不会有它，` + '不能据此推断「写入前不存在」；要删请自己确认后手删',
    }
  }
  if (!commitResolved) {
    return {
      action: 'blocked',
      note:
        `实施前的快照 ${String(entry.beforeCommit).slice(0, 8)} 已经查不到（被保留上限截断或被 gc 清掉了），` +
        '拿不到「写入前是什么样」，不能推断「写入前不存在」；要删请自己确认后手删',
    }
  }
  if (entry.existedBefore !== false) {
    return {
      action: 'blocked',
      note:
        entry.existedBefore === true
          ? '台账记着写入前这个文件就存在，不是新增，不能按删除回滚'
          : '台账没有记录「写入前是否存在」（老版本写的条目），不敢推断它该被删掉',
    }
  }
  return { action: 'delete', note: '删除（台账记录写入前不存在，快照也确认了新写入）' }
}

/**
 * 这个路径是不是落在快照排除规则里。
 *
 * 排除项有三种写法，都要认：`dist/`（目录）、`.DS_Store`（文件名）、
 * `node_modules/`（任意层级）。git 的 exclude 是按名字模式匹配的，所以这里
 * 也按段匹配，不做整路径前缀比较——`a/b/dist/x.js` 里的 `dist` 同样被排掉。
 *
 * @returns {{excluded: boolean, why: string}}
 */
export function snapshotExcludeHit(path, excludes) {
  const list = Array.isArray(excludes) ? excludes : []
  const normalized = normalizedPatchPath(path)
  if (normalized === '') return { excluded: false, why: '' }
  const segments = normalized.split('/').filter(part => part !== '')
  for (const raw of list) {
    const rule = String(raw ?? '').trim()
    if (rule === '') continue
    const isDir = rule.endsWith('/')
    const name = rule.replace(/\/+$/u, '')
    if (name === '') continue
    // 目录规则：任意一段等于它就算命中；文件规则：最后一段等于它。
    if (isDir ? segments.includes(name) : segments.at(-1) === name) {
      return { excluded: true, why: rule }
    }
  }
  return { excluded: false, why: '' }
}

export async function rollbackByLedger(cwd, project, { dryRun = true, batchId = '' } = {}) {
  const entries = readLedger(cwd, project)
  if (entries.length === 0) {
    return { ok: false, reason: '台账为空，没有可回滚的条目' }
  }
  const applied = entries.filter(e => e.status === 'applied')
  if (applied.length === 0) {
    return { ok: false, reason: '台账里没有 applied 条目' }
  }
  const revertedBatches = new Set(entries.filter(e => e.status === 'reverted').map(e => e.batchId))
  const pendingApplied = applied.filter(e => !revertedBatches.has(e.batchId))
  if (pendingApplied.length === 0) {
    return { ok: false, reason: '台账里没有可回滚的条目（已全部回滚）' }
  }
  // 按 batchId 分组，取最后那个尚未回滚的 batch。
  //
  // 指定 batchId 时只回那一批：分批实施里「这一批写坏了」不该连带撤掉
  // 前面已经验过的批——那等于把整轮的活白干，而且下一批再跑时会撞上
  // 已经被撤掉的文件。
  const batchIds = [...new Set(pendingApplied.map(e => e.batchId))]
  const wanted = typeof batchId === 'string' ? batchId.trim() : ''
  const lastBatch = wanted === '' ? batchIds[batchIds.length - 1] : wanted
  const batchEntries = pendingApplied.filter(e => e.batchId === lastBatch)
  if (batchEntries.length === 0) {
    return { ok: false, reason: `台账里没有 batchId=${lastBatch} 的可回滚条目（现有：${batchIds.join('、')}）` }
  }

  // ── plan：算这一批每个文件会怎么动 ──
  //
  // 判断「要不要还原」不看 beforeSha：那个字段在实施后才写，值其实是写入后的。
  // 唯一可信的旧内容来源是 beforeCommit 那张快照。
  //
  // 比「当前 == 快照」用 git 自己的 blob 哈希（`git hash-object` 算的是同一种
  // sha1），不走 cat-file 二进制管道——那条路会被编码转换弄坏内容。
  //
  // excludes 现读一次：回滚判断「写入前是否存在」要靠它把「快照按规则不看这里」
  // 和「快照里确实没有」分开。读不到时退回默认清单（见 readSnapshotExcludes）。
  const excludes = await readSnapshotExcludes(cwd, project)
  // 这一批的条目得先过签名。
  //
  // 三战 S0-E：`checkLedgerCoverage` 那边一直在验签，而删文件这条路
  // （就是这里）一次都没调过。于是同一条伪造行在越界检测那边被拒、在回滚
  // 这边照样生效——而回滚这边的后果是**删掉用户的文件**。
  //
  // 不可信的条目一律 `blocked`，不是「跳过」也不是「删掉再继续」：
  // 回滚没做成可以再试一次，文件被删掉是补不回来的。这条方向和
  // deleteVerdict 里那四条与门是同一个原则——判不出来就不动手。
  const sealed = sealMarkExists(cwd, project) || anySignedEntry(applied)
  const plans = []
  for (const entry of batchEntries) {
    const trust = rollbackEntryTrusted(entry, { sealed })
    if (trust.ok !== true) {
      plans.push({
        entry,
        action: 'blocked',
        note: `台账条目不可信（${trust.reason}），拒绝按它删改文件。要回滚请先修台账，或自己确认后手删`,
      })
      continue
    }
    const abs = join(cwd, entry.path)
    if (!isInsideCwd(cwd, abs)) {
      plans.push({ entry, action: 'blocked', note: '台账路径越出工作区，拒绝操作' })
      continue
    }
    const currentSha = await fileSha256(abs).catch(() => null)
    const hasCommit = typeof entry.beforeCommit === 'string' && entry.beforeCommit !== ''

    if (!hasCommit) {
      // 老条目，没记快照：没有内容来源，明确说还原不了，不假装成功
      if (currentSha === null) {
        plans.push({ entry, action: 'unchanged', note: '文件已不在，且台账没记快照' })
      } else {
        plans.push({
          entry,
          action: 'blocked',
          note: '台账没记实施前的快照（老版本写的条目），没有内容来源，不能自动还原',
        })
      }
      continue
    }

    // 快照里有没有这个文件
    const inTree = await snapshotCommand(cwd, project, [
      'rev-parse',
      '--verify',
      '--quiet',
      `${entry.beforeCommit}:${entry.path}`,
    ])
    if (!inTree.ok) {
      // 「快照里没有」不等于「写入前不存在」。四种情况必须分得开，判错的
      // 后果是删掉用户的文件。详细理由见 deleteVerdict。
      //
      // commit 能不能解析要单独验一次：查 ${commit}:${path} 失败有两种含义，
      // 一种是路径不在树里（commit 好的），一种是 commit 本身没了（截断/伪造）。
      // 这两件事的处置完全不同——前者可能是新增，后者无从判断。
      const commitProbe = await snapshotCommand(cwd, project, [
        'rev-parse',
        '--verify',
        '--quiet',
        `${entry.beforeCommit}^{commit}`,
      ])
      const commitResolved = commitProbe.ok
      const excludeHit = snapshotExcludeHit(entry.path, excludes)
      const verdict = deleteVerdict({
        entry,
        currentSha,
        inTree,
        commitResolved,
        excluded: excludeHit.excluded,
        why: excludeHit.why,
      })
      plans.push({ entry, action: verdict.action, note: verdict.note })
      continue
    }

    if (currentSha === null) {
      plans.push({
        entry,
        action: 'restore',
        expectedGitSha: inTree.stdout.trim(),
        note: `文件已删，从 ${entry.beforeCommit.slice(0, 8)} 重建`,
      })
      continue
    }

    // 当前文件内容的 git sha1，跟快照里那个 blob 直接比
    const currentGitSha = await snapshotCommand(cwd, project, ['hash-object', entry.path])
    if (currentGitSha.ok && currentGitSha.stdout.trim() === inTree.stdout.trim()) {
      plans.push({ entry, action: 'unchanged', note: '已与写入前一致' })
      continue
    }
    plans.push({
      entry,
      action: 'restore',
      expectedGitSha: inTree.stdout.trim(),
      note: `还原到 ${entry.beforeCommit.slice(0, 8)}`,
    })
  }

  // ── 干跑：到此为止 ──
  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      batchId: lastBatch,
      count: batchEntries.length,
      restored: plans
        .filter(p => p.action === 'restore' || p.action === 'delete')
        .map(p => `${p.entry.path}（${p.note}）`),
      failed: plans.filter(p => p.action === 'blocked').map(p => `${p.entry.path}（${p.note}）`),
      plan: plans.map(p => ({ path: p.entry.path, action: p.action, note: p.note })),
    }
  }

  // ── apply：真动磁盘 ──
  const restored = []
  const failed = []
  const deletedPaths = []
  for (const item of plans) {
    const { entry } = item
    const abs = join(cwd, entry.path)
    if (item.action === 'unchanged') {
      restored.push(`${entry.path}（已一致）`)
      continue
    }
    if (item.action === 'blocked') {
      failed.push(`${entry.path}（${item.note}）`)
      continue
    }
    try {
      if (item.action === 'delete') {
        await rm(abs, { force: true })
        deletedPaths.push(entry.path)
        restored.push(`${entry.path}（删除）`)
      } else {
        // 从实施前那张快照把这个文件 checkout 回来
        const result = await snapshotCommand(cwd, project, ['checkout', entry.beforeCommit, '--', entry.path], {
          timeoutMs: 300000,
        })
        if (!result.ok) {
          failed.push(
            `${entry.path}（快照里 checkout 失败：${(result.stderr || result.message || '').trim().slice(0, 80)}）`,
          )
          continue
        }
        if (typeof item.expectedGitSha === 'string' && item.expectedGitSha !== '') {
          const checkSha = await snapshotCommand(cwd, project, ['hash-object', entry.path])
          if (!checkSha.ok || checkSha.stdout.trim() !== item.expectedGitSha) {
            failed.push(`${entry.path}（还原后快照哈希校验不一致）`)
            continue
          }
        }
        restored.push(`${entry.path}（还原到 ${entry.beforeCommit.slice(0, 8)}，哈希已核）`)
      }
      // 只有真动过文件的才记 reverted
      appendLedgerEntry(cwd, project, {
        index: entry.index,
        batchId: entry.batchId,
        stage: entry.stage,
        path: entry.path,
        beforeSha: entry.afterSha,
        afterSha: entry.beforeSha,
        beforeCommit: entry.beforeCommit,
        status: 'reverted',
        rollbackOf: entry.index,
        ts: nowIso(),
      })
    } catch (error) {
      failed.push(`${entry.path}（${messageOf(error)}）`)
    }
  }
  if (deletedPaths.length > 0) {
    await pruneEmptyParents(cwd, deletedPaths)
  }
  return {
    ok: failed.length === 0,
    dryRun: false,
    batchId: lastBatch,
    count: batchEntries.length,
    restored,
    failed,
    plan: plans.map(p => ({ path: p.entry.path, action: p.action, note: p.note })),
  }
}

/**
 * 这条台账条目能不能当作「这个路径是我们自己写的」的证据。
 *
 * 两道，缺一不可：
 *
 *   1. **形状**（entryShapeOk）：`commitLedgerEntry` 落盘时一定写齐
 *      index / batchId / stage / ts。缺一个就当它不是我们写的。
 *   2. **签名**（verifyLedgerEntry）：内容用工作区外的密钥算 HMAC。
 *
 * 为什么两道都要（RT-033① 二阶）：形状校验只能挡住「顺手写一行」——
 * 知道要填哪五个字段的人照样伪造得出来，实测追加
 * `{"status":"applied","batchId":"x","index":1,"stage":3,"path":"secret/keep.txt","ts":"2026-01-01"}`
 * 就能让越界文件消失。签名补的是这一层：密钥在 DSH_HOME，不在工作区里。
 *
 * **这个函数是给越界检测用的**（`checkLedgerCoverage`）：它要回答「这个文件
 * 是不是我们写的」，所以形状那道必须在——你写着「这条记录像我们写的」，
 * 就得先长得像。回滚那条路用的是 `rollbackEntryTrusted`，理由见那里。
 *
 * 「没有签名」怎么算——这是整套里最需要想清的一处，因为两种成因性质相反：
 *
 *   · 老版本写的条目（升级前就有台账）：那时根本没签名机制，不能因此判停机，
 *     否则升级后每个老项目一跑就炸。
 *   · 刚刚被伪造的条目：把签名一删就想混成「老格式」。
 *
 * 区分办法是封存标记（见 shared/ledger-sign.mjs 的 sealMarkPath）：只要这个
 * 项目**曾经**落过一条带签名的条目，标记就在；此后任何无签名条目一律判不可信。
 * 老项目在第一次写新条目之前没有标记，仍然按老格式处理——升级路径不受影响。
 *
 * 拿不到密钥时（DSH_HOME 读不动）：验不了签名，退回只看形状，并在返回里
 * 标 `signed:false`，让调用方把这件事写进日志——不静默降级。
 *
 * @param {Record<string, unknown>} entry
 * @param {{sealed?: boolean}} [ctx] sealed=true 表示这个台账有过签名条目
 * @returns {{ok: boolean, reason: string}}
 */
export function ledgerEntryTrusted(entry, ctx = {}) {
  if (!entryShapeOk(entry)) return { ok: false, reason: '缺必需字段（不是我们写的条目）' }
  return signatureVerdict(entry, ctx)
}

/**
 * 回滚那条路用的判定：**只看签名，不看形状**。
 *
 * 三战 S0-E 给 `rollbackByLedger` 接上验签时，第一版直接复用了
 * `ledgerEntryTrusted`，结果 RT-039 从 4/4 掉到 2/4——那是回归，不是修复。
 *
 * 原因是两条路问的不是同一个问题：
 *
 *   · 越界检测问「这个文件是不是我们写的」。答错一次，一个真越界文件就从
 *     报告里消失，所以形状那道必须在——你声称手里的记录是我们写的，那就
 *     得先长得像我们的记录。
 *   · 回滚问「这条记录可不可信，能不能按它删改文件」。答错一次，用户的文件
 *     被删掉，所以**签名**那道必须在。而形状呢？老条目（0.14.x 及以前）本来
 *     就缺 `ts` 之类后来才加的字段——它们是真实的历史数据，不是伪造的。
 *     拿形状拒掉它们，等于「升级之后老项目的回滚全部失效」。
 *
 * 所以这里只判签名：签名对 → 可信；没签名但封过章 → 伪造；没签名也没封过章
 * → 老格式，可信。伪造者想混成老格式，就必须让整个项目从来没签过名——
 * 而封存标记在工作区外，它删不掉（RT-061③）。
 *
 * @param {Record<string, unknown>} entry
 * @param {{sealed?: boolean}} [ctx]
 * @returns {{ok: boolean, reason: string}}
 */
export function rollbackEntryTrusted(entry, ctx = {}) {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
    return { ok: false, reason: '这一行不是对象，读不成条目' }
  }
  // 连 path 都没有就无从操作——这不是形状洁癖，是连「要动哪个文件」都不知道。
  if (typeof entry.path !== 'string' || normalizedPatchPath(entry.path) === '') {
    return { ok: false, reason: '这条没有记录路径，不知道该动哪个文件' }
  }
  return signatureVerdict(entry, ctx)
}

/** 两道判定共用的签名部分。 */
function signatureVerdict(entry, ctx) {
  const verdict = verifyLedgerEntry(entry)
  if (verdict.ok) return { ok: true, reason: '' }
  const sig = typeof entry?.sig === 'string' ? entry.sig.trim() : ''
  if (sig === '') {
    if (ctx.sealed === true) {
      return { ok: false, reason: '这个项目的台账一直是签过名的，这条却没有签名（被删掉或伪造）' }
    }
    return { ok: true, reason: '' }
  }
  return { ok: false, reason: verdict.reason }
}

export function checkLedgerCoverage(cwd, project, diffPaths) {
  const entries = readLedger(cwd, project)
  const applied = entries.filter(e => e.status === 'applied')
  /**
   * 「台账里记过这个路径」这件事必须由**我们自己写的条目**来说，不能谁写一行
   * 都算数。
   *
   * RT-033①：台账是工作区里一个普通 JSONL，任何进程都能追加一行
   * `{"status":"applied","path":"secret/keep.txt"}`。旧实现只看 status 和 path，
   * 于是越界文件被这一行「覆盖」，越界检测一声不响地绿了。
   *
   * 现在过两道：形状 + 签名（见 ledgerEntryTrusted）。
   *
   * 还有一件事必须在这里做：**遇到不可信条目就停机**。
   * 静默过滤看起来更温和，但它把「有人往台账里写东西」这件事藏起来了——
   * 而写台账的人可能同时改了工作区里的文件。所以拒绝的条数要报出来，
   * 调用方据此停机（见 pipeline 的 ledgerTamperedStop）。
   */
  const sealed = sealMarkExists(cwd, project) || anySignedEntry(applied)
  const trusted = []
  const rejected = []
  for (const entry of applied) {
    const verdict = ledgerEntryTrusted(entry, { sealed })
    if (verdict.ok) trusted.push(entry)
    else rejected.push({ path: normalizedPatchPath(entry?.path), reason: verdict.reason })
  }
  const ledgerPaths = new Set(trusted.map(e => normalizedPatchPath(e.path)))
  const diff = Array.isArray(diffPaths) ? diffPaths : []
  const outOfBounds = diff.map(p => normalizedPatchPath(p)).filter(p => !ledgerPaths.has(p))
  return {
    total: diff.length,
    inLedger: diff.length - outOfBounds.length,
    outOfBounds,
    // 被丢弃的伪条目要能看见：静默过滤和静默放行一样糟。
    ignored: applied.length - trusted.length,
    // 不可信的条目明细，给停机那句话用
    rejected,
    // 这个项目有没有启用过签名。false 时签名那一层没生效，只剩形状校验。
    signed: sealed,
  }
}

/**
 * 这条台账条目是不是 `commitLedgerEntry` 那种形状。
 *
 * 只认我们自己落盘时一定写全的那几个字段。缺一个就当它不是我们写的：
 * 越界检测拿它做覆盖证据是不成立的。
 */
export function entryShapeOk(entry) {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return false
  if (typeof entry.path !== 'string' || normalizedPatchPath(entry.path) === '') return false
  if (typeof entry.batchId !== 'string' || entry.batchId.trim() === '') return false
  if (!Number.isInteger(entry.index) || entry.index <= 0) return false
  if (typeof entry.ts !== 'string' || entry.ts.trim() === '') return false
  return true
}
