/**
 * 快照仓：单独一棵 git 树，和用户的 .git 隔开；保留上限到线自动清理。
 */
import { readdir, stat, mkdir, writeFile, rm, rmdir } from 'node:fs/promises'
import { basename, dirname, join, relative } from 'node:path'
import { execFile } from 'node:child_process'
import { DEFAULT_SNAPSHOT_EXCLUDES, SNAPSHOT_MAX_BYTES, SNAPSHOT_MAX_FILES } from '../shared/constants.mjs'
import { messageOf, normalizePaths, stateDir } from '../shared/util.mjs'

export async function measureWorkspace(dir, excludes) {
  const skip = new Set(excludes.map(line => line.replace(/\/$/u, '')))
  let files = 0
  let bytes = 0
  let queue = [{ path: '', depth: 0 }]
  while (queue.length > 0) {
    const next = []
    for (const current of queue) {
      let dirents
      try {
        dirents = await readdir(current.path === '' ? dir : join(dir, current.path), { withFileTypes: true })
      } catch {
        continue
      }
      for (const dirent of dirents) {
        const relative = current.path === '' ? dirent.name : `${current.path}/${dirent.name}`
        if (dirent.isDirectory()) {
          if (skip.has(dirent.name)) continue
          if (current.depth + 1 > 6) continue
          next.push({ path: relative, depth: current.depth + 1 })
          continue
        }
        if (!dirent.isFile()) continue
        files += 1
        if (files > SNAPSHOT_MAX_FILES) return { files, bytes, over: 'files' }
        try {
          bytes += (await stat(join(dir, relative))).size
        } catch {
          // A file that vanished mid-walk contributes nothing.
        }
        if (bytes > SNAPSHOT_MAX_BYTES) return { files, bytes, over: 'bytes' }
      }
    }
    queue = next
  }
  return { files, bytes, over: '' }
}

export function git(args, options = {}) {
  const { cwd, timeoutMs = 120000 } = options
  return new Promise(resolve => {
    execFile('git', args, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
      env: {
        ...process.env,
        // A user-level git config must not hijack the snapshot repo.
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0',
        GIT_OPTIONAL_LOCKS: '0',
      },
    }, (error, stdout, stderr) => {
      resolve({
        ok: error === null || error === undefined,
        code: error?.code ?? 0,
        stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''),
        stderr: typeof stderr === 'string' ? stderr : String(stderr ?? ''),
        message: error === undefined ? '' : messageOf(error),
      })
    })
  })
}

export function snapshotRepo(cwd, project) {
  return join(stateDir(cwd, project), 'snap.git')
}

export let gitProbe

export async function gitAvailable() {
  if (gitProbe === undefined) {
    const result = await git(['--version'], { timeoutMs: 15000 })
    gitProbe = result.ok && /git version/u.test(result.stdout)
  }
  return gitProbe
}

export async function snapshotCommand(cwd, project, args, options = {}) {
  const dir = snapshotRepo(cwd, project)
  return git([`--git-dir=${dir}`, `--work-tree=${cwd}`, ...args], { cwd, ...options })
}

export async function ensureSnapshotRepo(cwd, project, excludes) {
  const dir = snapshotRepo(cwd, project)
  await mkdir(dir, { recursive: true })
  const head = await git(['--git-dir', dir, 'rev-parse', '--git-dir'], { cwd })
  if (!head.ok) {
    const init = await git(['init', '--bare', '--quiet', dir], { cwd })
    if (!init.ok) return { ok: false, reason: `初始化快照仓库失败：${init.stderr.trim() || init.message}` }
    // A bare repo with core.worktree set is contradictory: git warns on every
    // command. Clearing core.bare keeps `--work-tree` working without the noise.
    await git(['--git-dir', dir, 'config', 'core.bare', 'false'], { cwd })
    await git(['--git-dir', dir, 'config', 'core.worktree', cwd], { cwd })
    await git(['--git-dir', dir, 'config', 'user.name', 'dsh-project-flow'], { cwd })
    await git(['--git-dir', dir, 'config', 'user.email', 'project-flow@localhost'], { cwd })
    await git(['--git-dir', dir, 'config', 'core.autocrlf', 'false'], { cwd })
    await git(['--git-dir', dir, 'config', 'core.safecrlf', 'false'], { cwd })
  } else {
    // The repo already exists, but it may carry an `index.lock` from a git
    // process that was killed mid-snapshot. Nothing of ours runs concurrently
    // here, so a lock at this point is always stale and would otherwise make
    // every later snapshot of this project fail forever.
    await clearStaleIndexLock(cwd, project)
  }
  // 中文路径一律按字面输出，不转成 "\346\226\207" 那种八进制转义。
  // 放在 init 分支之外：每次调用都设一遍，因为 log / read-tree / checkout
  // 这些不经过 snapshotDiff 的调用也会碰到同一个路径。
  await git(['--git-dir', dir, 'config', 'core.quotepath', 'false'], { cwd })
  const list = excludes.length === 0 ? DEFAULT_SNAPSHOT_EXCLUDES : excludes
  await mkdir(join(dir, 'info'), { recursive: true })
  await writeFile(join(dir, 'info', 'exclude'), `${list.join('\n')}\n`, 'utf8')
  return { ok: true, dir }
}

export function snapshotLabel(label) {
  return String(label ?? '').replace(/\r?\n/gu, ' ').trim().slice(0, 200) || '未命名快照'
}

export async function takeSnapshot(cwd, project, label, options = {}) {
  const { excludes = DEFAULT_SNAPSHOT_EXCLUDES, allowEmpty = false, keep } = options
  if (await gitAvailable() !== true) {
    return { ok: false, reason: '这台机器上没有可用的 git，快照与回滚不可用' }
  }
  const prepared = await ensureSnapshotRepo(cwd, project, excludes)
  if (prepared.ok !== true) return prepared

  // Refuse before staging a tree that cannot finish: a timed-out `git add` is
  // not harmless, it dies holding `index.lock` and breaks the next snapshot too.
  const size = await measureWorkspace(cwd, excludes)
  if (size.over !== '') {
    // The walk stops early once a limit is crossed, so these are lower bounds,
    // not totals; say so rather than reporting a misleadingly small count.
    const detail = size.over === 'files'
      ? `文件数已超过上限 ${SNAPSHOT_MAX_FILES}`
      : `体积已超过上限 ${Math.round(SNAPSHOT_MAX_BYTES / 1024 / 1024)} MB`
    return {
      ok: false,
      reason: `工作区${detail}（扫到 ${size.files} 个文件时已 ${(size.bytes / 1024 / 1024 / 1024).toFixed(1)} GB，未扫完），`
        + '打快照会超时并留下锁文件，因此跳过。用 snapshotExcludes 排掉大目录后可恢复回滚能力。',
    }
  }

  const add = await snapshotCommand(cwd, project, ['add', '-A'], { timeoutMs: 600000 })
  if (!add.ok) {
    // A killed process leaves `index.lock` behind, and every later snapshot of
    // this project then fails forever with "File exists". The lock is only ours
    // to clear when no git is running against this snapshot repo, so retry once
    // after removing it; the operation is idempotent, so a retry is safe.
    if (/index\.lock/iu.test(add.stderr) && await clearStaleIndexLock(cwd, project)) {
      const retried = await snapshotCommand(cwd, project, ['add', '-A'], { timeoutMs: 600000 })
      if (retried.ok) return finishSnapshot(cwd, project, label, { allowEmpty, keep })
      return { ok: false, reason: `暂存工作区失败：${retried.stderr.trim() || retried.message}` }
    }
    return { ok: false, reason: `暂存工作区失败：${add.stderr.trim() || add.message}` }
  }
  return finishSnapshot(cwd, project, label, { allowEmpty, keep })
}

export async function clearStaleIndexLock(cwd, project) {
  try {
    await rm(join(snapshotRepo(cwd, project), 'index.lock'), { force: true })
    return true
  } catch {
    return false
  }
}

export async function pruneSnapshots(cwd, project, keep) {
  if (await gitAvailable() !== true) return { ok: false, reason: '没有可用的 git' }
  if (!Number.isInteger(keep) || keep <= 0) return { ok: true, pruned: 0, count: undefined }

  const total = await snapshotCommand(cwd, project, ['rev-list', '--count', 'HEAD'])
  if (!total.ok) return { ok: false, reason: '读不到快照数量' }
  const count = Number(total.stdout.trim())
  if (!Number.isFinite(count) || count <= keep) return { ok: true, pruned: 0, count }

  const head = await snapshotCommand(cwd, project, ['rev-parse', 'HEAD'])
  if (!head.ok) return { ok: false, reason: '读不到 HEAD' }

  // 第 keep 个提交（从 1 数）：它将成为新的「最早那一张」。
  const boundary = await snapshotCommand(cwd, project, ['rev-list', `--max-count=1`, `--skip=${keep - 1}`, 'HEAD'])
  if (!boundary.ok || boundary.stdout.trim() === '') return { ok: true, pruned: 0, count }
  const boundarySha = boundary.stdout.trim()

  // 用 boundary 那棵树造一个没有父提交的新根，再把边界点之后的提交接到它上面。
  const tree = await snapshotCommand(cwd, project, ['rev-parse', `${boundarySha}^{tree}`])
  if (!tree.ok) return { ok: false, reason: '读不到边界提交的树' }
  const root = await snapshotCommand(cwd, project, ['commit-tree', tree.stdout.trim(), '-m', snapshotLabel('更早的快照已截断')])
  if (!root.ok) return { ok: false, reason: '造新根失败' }

  // cherry-pick 的形态太重，这里用最朴素的办法：只保留最近 keep 个 commit 的
  // 树内容，把它们逐个接到新根上。数量不大（keep 默认 40），够用且可回退。
  const recent = await snapshotCommand(cwd, project, ['rev-list', `--max-count=${keep - 1}`, boundarySha])
  if (!recent.ok) return { ok: false, reason: '读不到要保留的提交' }
  let parent = root.stdout.trim()
  for (const sha of recent.stdout.trim().split('\n').filter(line => line !== '').reverse()) {
    const t = await snapshotCommand(cwd, project, ['rev-parse', `${sha}^{tree}`])
    if (!t.ok) continue
    const subject = await snapshotCommand(cwd, project, ['log', '-1', '--pretty=format:%s', sha])
    const next = await snapshotCommand(cwd, project, [
      'commit-tree', t.stdout.trim(), '-p', parent, '-m', subject.ok ? subject.stdout.trim() : '快照',
    ])
    if (!next.ok) continue
    parent = next.stdout.trim()
  }

  const moved = await snapshotCommand(cwd, project, ['reset', '--soft', parent])
  if (!moved.ok) {
    // 没动过 HEAD 的话这里根本不会失败；真失败了就把 HEAD 拉回原处。
    await snapshotCommand(cwd, project, ['reset', '--soft', head.stdout.trim()])
    return { ok: false, reason: '接新根失败，已回到截断前' }
  }
  await snapshotCommand(cwd, project, ['gc', '--prune=now', '--quiet'], { timeoutMs: 300000 })
  const after = await snapshotCommand(cwd, project, ['rev-list', '--count', 'HEAD'])
  return { ok: true, pruned: count - keep, count: after.ok ? Number(after.stdout.trim()) : undefined }
}

export async function finishSnapshot(cwd, project, label, options = {}) {
  const { allowEmpty = false, keep } = options
  const head = await snapshotCommand(cwd, project, ['rev-parse', 'HEAD'])
  const diff = await snapshotCommand(cwd, project, ['diff', '--cached', '--quiet'])
  const dirty = !diff.ok // `--quiet` exits 1 when there are staged changes
  if (!dirty && !allowEmpty && head.ok) {
    return { ok: true, commit: head.stdout.trim(), reused: true }
  }
  const commit = await snapshotCommand(cwd, project, ['commit', '--quiet', '--allow-empty', '-m', snapshotLabel(label)], { timeoutMs: 600000 })
  if (!commit.ok) {
    return { ok: false, reason: `建立快照失败：${commit.stderr.trim() || commit.message}` }
  }
  const after = await snapshotCommand(cwd, project, ['rev-parse', 'HEAD'])
  // 顺手压一次历史：失败不影响这次快照已经建好这件事。
  let pruned
  if (Number.isInteger(keep) && keep > 0) {
    pruned = await pruneSnapshots(cwd, project, keep).catch(() => undefined)
  }
  return { ok: true, commit: after.stdout.trim(), reused: false, ...(pruned === undefined ? {} : { pruned }) }
}

export async function listSnapshots(cwd, project, limit = 50) {
  if (await gitAvailable() !== true) return []
  const result = await snapshotCommand(cwd, project, [
    'log', `--max-count=${limit}`,
    '--pretty=format:%H%x09%cI%x09%s',
  ])
  if (!result.ok) return []
  return result.stdout
    .split(/\r?\n/u)
    .filter(line => line.trim() !== '')
    .map(line => {
      const [commit, at, ...rest] = line.split('\t')
      return { commit, at, label: rest.join('\t') }
    })
}

export async function resolveSnapshot(cwd, project, rev) {
  if (typeof rev !== 'string' || rev.trim() === '') return undefined
  const result = await snapshotCommand(cwd, project, ['rev-parse', '--verify', `${rev.trim()}^{commit}`])
  if (!result.ok) return undefined
  return result.stdout.trim()
}

/** git 遇到带特殊字符的路径时会整体加一对引号包起来；只去外壳，不做复杂反转义。 */
function unquoteGitPath(raw) {
  const text = String(raw ?? '')
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) return text.slice(1, -1)
  return text
}

/**
 * 工作区相对快照的差异，**含从未被跟踪过的新文件**。
 *
 * 只跑 `git diff <commit>` 是不够的：那比较的是提交和索引，一个从没 add 过的
 * 文件两边都没有，于是它既不出现、回滚时也不会被删掉——「新建的文件回滚后
 * 还在」就是这么来的。未跟踪文件靠 `ls-files --others` 单独列一遍补上。
 *
 * 两条命令都关掉 quotepath：默认 git 会把中文路径输出成 "\346\226\207"
 * 这样的八进制转义，拿这种字符串去 rm / checkout 一定找不到文件。
 */
export async function snapshotDiff(cwd, project, commit) {
  const entries = []
  const seen = new Set()
  const push = (status, path) => {
    if (path === '' || seen.has(path)) return
    seen.add(path)
    entries.push({ status, path })
  }
  const map = { A: '新增', M: '修改', D: '删除', T: '类型变化' }

  const tracked = await snapshotCommand(cwd, project, [
    '-c', 'core.quotepath=false', 'diff', '--name-status', '--no-renames', commit, '--',
  ], { timeoutMs: 300000 })
  if (tracked.ok) {
    for (const line of tracked.stdout.split(/\r?\n/u)) {
      if (line.trim() === '') continue
      const [status, ...rest] = line.split('\t')
      push(map[status?.[0]] ?? status, unquoteGitPath(rest.join('\t').trim()))
    }
  } else {
    // 主查询失败就照旧返回空表，不拿未跟踪那半截去猜「整体差异」——
    // 半份清单会被上层当成完整清单，比空表更容易让人做错决定。
    return []
  }

  // 未跟踪清单查失败时只交上面那半截：老 git、index.lock 都不该让整份 diff
  // 变空——空 diff 会被上层读成「工作区和快照一致」。
  const untracked = await snapshotCommand(cwd, project, [
    '-c', 'core.quotepath=false', 'ls-files', '--others', '--exclude-standard',
  ], { timeoutMs: 300000 })
  if (untracked.ok) {
    for (const line of untracked.stdout.split('\n')) {
      // 这里不 trim：文件名本身可能就以空格开头或结尾，而 git 不会为空格加引号。
      push('新增', unquoteGitPath(line.replace(/\r$/u, '')))
    }
  }
  return entries
}

/**
 * 这一轮实施到底动了哪些文件。
 *
 * 模型自述的 files 优先（它知道自己的意图）；没写才退回快照 diff。
 * 以前这段逻辑只活在 pipeline 里，没法单测，也没法在别处复用。
 */
export async function attemptFiles(cwd, project, before, claimed) {
  const paths = normalizePaths(claimed)
  if (paths.length > 0) return paths
  if (before === '') return []
  return (await snapshotDiff(cwd, project, before)).map(entry => entry.path)
}

export async function restorePaths(cwd, project, commit, paths) {
  const missing = []
  let restored = 0
  for (const path of paths) {
    const result = await snapshotCommand(cwd, project, ['checkout', commit, '--', path], { timeoutMs: 300000 })
    if (result.ok) restored += 1
    else missing.push(path)
  }
  return { ok: missing.length === 0, restored, missing }
}

export async function restoreAll(cwd, project, commit) {
  // The diff has to be taken *before* the reset: afterwards the index equals the
  // target tree, so files created since the snapshot look merely untracked and
  // `git diff <commit>` stops naming them.
  const before = await snapshotDiff(cwd, project, commit)
  const read = await snapshotCommand(cwd, project, ['read-tree', '-u', '--reset', commit], { timeoutMs: 600000 })
  if (!read.ok) {
    return { ok: false, reason: `回滚失败：${read.stderr.trim() || read.message}` }
  }
  // `read-tree -u` removes what the index carried, but a file that was never
  // staged survives; anything the diff called new is deleted explicitly.
  const extra = before.filter(entry => entry.status === '新增').map(entry => entry.path)
  let removed = 0
  const failed = []
  const deleted = []
  for (const path of extra) {
    try {
      await rm(join(cwd, path), { force: true })
      removed += 1
      deleted.push(path)
    } catch {
      // 删不掉的不在这里判失败：剩下的差异由调用方回滚后再跑一次 diff 复查，
      // 那才是「如实报告」的地方，这里谎报成功比失败更糟。
      failed.push(path)
    }
  }
  // 只清「因为这次删除才变空」的目录：非空目录、.git、.project-flow、cwd
  // 本身都不会被碰（见 pruneEmptyParents 的停止条件）。
  const prunedDirs = await pruneEmptyParents(cwd, deleted)
  return { ok: true, removed, changes: before, failed, prunedDirs }
}

/**
 * 删掉一批文件之后，把它们因此变空的父目录一路收上去。
 *
 * 新建的文件常常带出自己的目录（src/new/a.ts 回滚后 src/new 只剩空壳），
 * 空目录不算差异、却会被用户当成回滚没干净。停止条件四条，缺一条就可能
 * 把不该删的东西删掉：到 cwd 为止、不越出 cwd、不碰 .git / .project-flow、
 * 目录非空就停。
 */
export async function pruneEmptyParents(cwd, paths) {
  const pruned = []
  for (const path of paths) {
    let dir = dirname(join(cwd, path))
    for (let depth = 0; depth < 64; depth += 1) {
      const rel = relative(cwd, dir)
      if (rel === '' || rel.startsWith('..')) break
      const name = basename(dir)
      if (name === '.git' || name === '.project-flow') break
      try {
        if ((await readdir(dir)).length > 0) break
      } catch {
        break
      }
      try {
        await rmdir(dir)
      } catch {
        break
      }
      pruned.push(rel.replace(/\\/gu, '/'))
      dir = dirname(dir)
    }
  }
  return pruned
}

/**
 * 只回滚指定的这些路径（precise 模式）。
 *
 * 快照里不存在的（新增）删掉，其余 checkout 回来。和 restoreAll 的区别是
 * 只碰清单里的路径，用户同一时间手改的别的文件不受影响。
 */
export async function restorePrecise(cwd, project, commit, paths, changes) {
  const list = Array.isArray(changes) ? changes : await snapshotDiff(cwd, project, commit)
  const wanted = normalizePaths(paths)
  const scoped = list.filter(entry => wanted.includes(entry.path))
  const added = scoped.filter(entry => entry.status === '新增').map(entry => entry.path)
  const existing = wanted.filter(path => !added.includes(path))
  const restored = await restorePaths(cwd, project, commit, existing)
  const failed = [...restored.missing]
  let removed = 0
  for (const path of added) {
    try {
      await rm(join(cwd, path), { force: true })
      removed += 1
    } catch {
      failed.push(path)
    }
  }
  const prunedDirs = await pruneEmptyParents(cwd, added)
  return {
    ok: failed.length === 0,
    restored: restored.restored,
    removed,
    failed,
    prunedDirs,
    reason: failed.length === 0 ? undefined : `这些文件没能还原：${failed.join('、')}`,
  }
}

