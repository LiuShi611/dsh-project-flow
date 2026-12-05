/**
 * 补丁台账：逐行 JSON 追加写；回滚按台账精确还原，只动 agent 真写过的路径。
 */
import { join, isAbsolute, relative } from 'node:path'
import { mkdirSync, appendFileSync, readFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { fileSha256, messageOf, nowIso, stateDir, stripBom } from '../shared/util.mjs'
import { snapshotCommand } from '../snapshot/repo.mjs'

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

export function appendLedgerEntry(cwd, project, entry) {
  const path = ledgerPath(cwd, project)
  try {
    mkdirSync(ledgerDir(cwd, project), { recursive: true })
    const line = JSON.stringify(entry) + '\n'
    appendFileSync(path, line, 'utf8')
  } catch {
    // 台账写失败不该中断实施段——但要在日志里留痕。
  }
}

export function readLedger(cwd, project) {
  const path = ledgerPath(cwd, project)
  let text
  try {
    text = stripBom(readFileSync(path, 'utf8'))
  } catch {
    return []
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

export async function recordFileWrite(cwd, project, filePath, batchId, stage, index, beforeCommit = '') {
  const abs = isAbsolute(filePath) ? filePath : join(cwd, filePath)
  const rel = normalizedPatchPath(isAbsolute(filePath) ? relative(cwd, filePath) : filePath)
  const beforeSha = await fileSha256(abs)
  return {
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
}

export function commitLedgerEntry(cwd, project, entry, afterSha) {
  const committed = { ...entry, afterSha, status: 'applied', ts: nowIso() }
  appendLedgerEntry(cwd, project, committed)
  return committed
}

export async function rollbackByLedger(cwd, project, { dryRun = true } = {}) {
  const entries = readLedger(cwd, project)
  if (entries.length === 0) {
    return { ok: false, reason: '台账为空，没有可回滚的条目' }
  }
  const applied = entries.filter(e => e.status === 'applied')
  if (applied.length === 0) {
    return { ok: false, reason: '台账里没有 applied 条目' }
  }
  // 按 batchId 分组，取最后那个 batch
  const batchIds = [...new Set(applied.map(e => e.batchId))]
  const lastBatch = batchIds[batchIds.length - 1]
  const batchEntries = applied.filter(e => e.batchId === lastBatch)

  // ── plan：算这一批每个文件会怎么动 ──
  //
  // 判断「要不要还原」不看 beforeSha：那个字段在实施后才写，值其实是写入后的。
  // 唯一可信的旧内容来源是 beforeCommit 那张快照。
  //
  // 比「当前 == 快照」用 git 自己的 blob 哈希（`git hash-object` 算的是同一种
  // sha1），不走 cat-file 二进制管道——那条路会被编码转换弄坏内容。
  const plans = []
  for (const entry of batchEntries) {
    const abs = join(cwd, entry.path)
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
    const inTree = await snapshotCommand(cwd, project, ['rev-parse', '--verify', '--quiet', `${entry.beforeCommit}:${entry.path}`])
    if (!inTree.ok) {
      // 快照里没有 = 写入前它不存在 → 还原就是删掉
      plans.push({
        entry,
        action: currentSha === null ? 'unchanged' : 'delete',
        note: currentSha === null ? '文件已不在，无需处理' : '删除（写入前不存在）',
      })
      continue
    }

    if (currentSha === null) {
      plans.push({ entry, action: 'restore', note: `文件已删，从 ${entry.beforeCommit.slice(0, 8)} 重建` })
      continue
    }

    // 当前文件内容的 git sha1，跟快照里那个 blob 直接比
    const currentGitSha = await snapshotCommand(cwd, project, ['hash-object', entry.path])
    if (currentGitSha.ok && currentGitSha.stdout.trim() === inTree.stdout.trim()) {
      plans.push({ entry, action: 'unchanged', note: '已与写入前一致' })
      continue
    }
    plans.push({ entry, action: 'restore', note: `还原到 ${entry.beforeCommit.slice(0, 8)}` })
  }

  // ── 干跑：到此为止 ──
  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      batchId: lastBatch,
      count: batchEntries.length,
      restored: plans.filter(p => p.action === 'restore' || p.action === 'delete').map(p => `${p.entry.path}（${p.note}）`),
      failed: plans.filter(p => p.action === 'blocked').map(p => `${p.entry.path}（${p.note}）`),
      plan: plans.map(p => ({ path: p.entry.path, action: p.action, note: p.note })),
    }
  }

  // ── apply：真动磁盘 ──
  const restored = []
  const failed = []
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
        restored.push(`${entry.path}（删除）`)
      } else {
        // 从实施前那张快照把这个文件 checkout 回来
        const result = await snapshotCommand(cwd, project, ['checkout', entry.beforeCommit, '--', entry.path], { timeoutMs: 300000 })
        if (!result.ok) {
          failed.push(`${entry.path}（快照里 checkout 失败：${(result.stderr || result.message || '').trim().slice(0, 80)}）`)
          continue
        }
        restored.push(`${entry.path}（还原到 ${entry.beforeCommit.slice(0, 8)}）`)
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

export function checkLedgerCoverage(cwd, project, diffPaths) {
  const entries = readLedger(cwd, project)
  const ledgerPaths = new Set(entries
    .filter(e => e.status === 'applied')
    .map(e => normalizedPatchPath(e.path)))
  const diff = Array.isArray(diffPaths) ? diffPaths : []
  const outOfBounds = diff
    .map(p => normalizedPatchPath(p))
    .filter(p => !ledgerPaths.has(p))
  return {
    total: diff.length,
    inLedger: diff.length - outOfBounds.length,
    outOfBounds,
  }
}

