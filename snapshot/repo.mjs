/**
 * 快照仓：单独一棵 git 树，和用户的 .git 隔开；保留上限到线自动清理。
 */
import { readdir, readFile, stat, mkdir, writeFile, rm, rmdir } from 'node:fs/promises'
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
    execFile(
      'git',
      args,
      {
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
      },
      (error, stdout, stderr) => {
        resolve({
          ok: error === null || error === undefined,
          code: error?.code ?? 0,
          stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''),
          stderr: typeof stderr === 'string' ? stderr : String(stderr ?? ''),
          message: error === undefined ? '' : messageOf(error),
        })
      },
    )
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
  return (
    String(label ?? '')
      .replace(/\r?\n/gu, ' ')
      .trim()
      .slice(0, 200) || '未命名快照'
  )
}

/**
 * @returns {Promise<{ok: boolean, commit?: string, reused?: boolean, pruned?: unknown, reason?: string}>}
 */
export async function takeSnapshot(cwd, project, label, options = {}) {
  const { excludes = DEFAULT_SNAPSHOT_EXCLUDES, allowEmpty = false, keep } = options
  if ((await gitAvailable()) !== true) {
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
    const detail =
      size.over === 'files'
        ? `文件数已超过上限 ${SNAPSHOT_MAX_FILES}`
        : `体积已超过上限 ${Math.round(SNAPSHOT_MAX_BYTES / 1024 / 1024)} MB`
    return {
      ok: false,
      reason:
        `工作区${detail}（扫到 ${size.files} 个文件时已 ${(size.bytes / 1024 / 1024 / 1024).toFixed(1)} GB，未扫完），` +
        '打快照会超时并留下锁文件，因此跳过。用 snapshotExcludes 排掉大目录后可恢复回滚能力。',
    }
  }

  const add = await snapshotCommand(cwd, project, ['add', '-A'], { timeoutMs: 600000 })
  if (!add.ok) {
    // A killed process leaves `index.lock` behind, and every later snapshot of
    // this project then fails forever with "File exists". The lock is only ours
    // to clear when no git is running against this snapshot repo, so retry once
    // after removing it; the operation is idempotent, so a retry is safe.
    if (/index\.lock/iu.test(add.stderr) && (await clearStaleIndexLock(cwd, project))) {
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

/**
 * 这个项目的快照仓**实际**在排除哪些路径。
 *
 * 回滚判断「写入前这个文件存不存在」时必须知道这件事：排除目录里的文件
 * 从来不进快照，所以「快照里查不到」在那里是配置的必然，不是证据。
 * 拿不到 exclude 文件（老项目、仓被删）时退回默认清单——宁愿多排除几项，
 * 也不能把「不知道」当成「不存在」。
 */
export async function readSnapshotExcludes(cwd, project) {
  const file = join(snapshotRepo(cwd, project), 'info', 'exclude')
  try {
    const text = await readFile(file, 'utf8')
    const list = text
      .split(/\r?\n/u)
      .map(line => line.trim())
      .filter(line => line !== '' && line.startsWith('#') !== true)
    return list.length > 0 ? list : DEFAULT_SNAPSHOT_EXCLUDES
  } catch {
    return DEFAULT_SNAPSHOT_EXCLUDES
  }
}

/**
 * 把台账要用的快照 commit 钉住，不让 gc 把它当垃圾清掉。
 *
 * 这一条是 RT-039③ 的根修。原来的链路是：
 *
 *   1. `pruneSnapshots` 按保留上限重建历史，用 `gc --prune=now` 收掉旧对象；
 *   2. 台账里的 `beforeCommit` 指向的那些老 commit 就此**不可达**；
 *   3. 回滚时 `rev-parse` 查不到 → 旧实现认定「写入前不存在」→ 删用户文件。
 *
 * 第 3 步已经改成明确失败（不再删），但「回滚本该成功却只能失败」本身也是
 * 缺陷：项目活过几十轮之后，所有老批次都回滚不了，那这个功能等于没有。
 *
 * 修法用 git 自己的机制：给被引用的 commit 挂一个 ref。gc 只回收**不可达**
 * 的对象，ref 指向的东西一律保留——不需要改 prune 的算法，也不会让 HEAD
 * 的历史变长（钉住的是对象，不是提交链）。
 *
 * ref 名按 sha 走，同一个 commit 被多批引用只钉一次。
 */
export async function pinSnapshotCommit(cwd, project, commit) {
  const sha = typeof commit === 'string' ? commit.trim() : ''
  if (!/^[0-9a-f]{7,40}$/iu.test(sha)) return { ok: false, reason: 'commit 不是合法 sha' }
  const resolved = await resolveSnapshot(cwd, project, sha)
  if (resolved === undefined) return { ok: false, reason: '这个 commit 已经查不到了' }
  const result = await snapshotCommand(cwd, project, ['update-ref', pinRefName(resolved), resolved])
  return result.ok === true ? { ok: true, sha: resolved } : { ok: false, reason: result.stderr.trim() }
}

function pinRefName(sha) {
  return `refs/pf-pins/${sha}`
}

/**
 * 台账里还在引用的那些「实施前快照」。
 *
 * 直接读那个 JSONL，不 import rollback/ledger.mjs：本层是下层，ledger 反过来
 * import 本层，真引进来就成环了。台账的路径是固定的（stateDir + ledger），
 * 格式是一行一个 JSON，这里读得出来，也读得出「哪些行坏了就跳过」——
 * 坏行不该让整份清单变成空表，那等于把所有钉子一起放掉。
 */
async function ledgerReferencedCommits(cwd, project) {
  const file = join(stateDir(cwd, project), 'ledger', 'patch-ledger.jsonl')
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch {
    return []
  }
  const commits = new Set()
  for (const line of text.split(/\r?\n/u)) {
    if (line.trim() === '') continue
    let entry
    try {
      entry = JSON.parse(line)
    } catch {
      continue
    }
    const sha = typeof entry?.beforeCommit === 'string' ? entry.beforeCommit.trim() : ''
    if (/^[0-9a-f]{7,40}$/iu.test(sha)) commits.add(sha.toLowerCase())
  }
  return [...commits]
}

/**
 * 把台账引用的快照 commit 全部钉住。
 *
 * 由 pruneSnapshots 在 gc 之前自己调一次：这个动作**不能指望调用方传参**——
 * 探针、旧调用点、别的宿主路径都可能直接调 prune，漏传一次就是一次删库风险。
 * 钉住由 git 自己保证：ref 指向的对象一律不回收，不用改 prune 的算法。
 */
export async function pinLedgerCommits(cwd, project) {
  const list = await ledgerReferencedCommits(cwd, project)
  const pinned = []
  for (const sha of list) {
    if ((await pinSnapshotCommit(cwd, project, sha)).ok === true) pinned.push(sha)
  }
  return pinned
}

/**
 * 放开那些已经没人引用的钉子。
 *
 * 不放开的话钉住的树会一直涨（每批一个 commit 的整棵树）。回滚把一批撤完之后
 * 调一次：台账里已经没有任何条目指向的 commit，对应的 ref 就该删掉。
 *
 * `keep` 由调用方从台账算出来：所有 applied/reverted 条目的 beforeCommit 集合。
 */
export async function releaseUnusedPins(cwd, project, keep) {
  const wanted = new Set(
    (Array.isArray(keep) ? keep : []).map(sha =>
      String(sha ?? '')
        .trim()
        .toLowerCase(),
    ),
  )
  const listed = await snapshotCommand(cwd, project, ['for-each-ref', '--format=%(refname)', 'refs/pf-pins/'])
  if (!listed.ok) return { ok: false, released: 0 }
  let released = 0
  for (const ref of listed.stdout
    .split(/\r?\n/u)
    .map(line => line.trim())
    .filter(line => line !== '')) {
    const sha = ref.replace(/^refs\/pf-pins\//u, '').toLowerCase()
    if (wanted.has(sha)) continue
    const removed = await snapshotCommand(cwd, project, ['update-ref', '-d', ref])
    if (removed.ok) released += 1
  }
  return { ok: true, released }
}

export async function pruneSnapshots(cwd, project, keep) {
  if ((await gitAvailable()) !== true) return { ok: false, reason: '没有可用的 git' }
  if (!Number.isInteger(keep) || keep <= 0) return { ok: true, pruned: 0, count: undefined }

  const total = await snapshotCommand(cwd, project, ['rev-list', '--count', 'HEAD'])
  if (!total.ok) return { ok: false, reason: '读不到快照数量' }
  const count = Number(total.stdout.trim())
  if (!Number.isFinite(count) || count <= keep) return { ok: true, pruned: 0, count }

  const head = await snapshotCommand(cwd, project, ['rev-parse', 'HEAD'])
  if (!head.ok) return { ok: false, reason: '读不到 HEAD' }

  // gc 之前先钉住台账还在引用的 commit：下面的 `gc --prune=now` 会回收一切
  // 不可达对象，而台账里的 beforeCommit 正是一堆不再被 HEAD 引用的老提交。
  // 不钉就是「截断一次，所有老批次再也回滚不了」（RT-039③）。
  await pinLedgerCommits(cwd, project)

  // 第 keep 个提交（从 1 数）：它将成为新的「最早那一张」。
  const boundary = await snapshotCommand(cwd, project, ['rev-list', `--max-count=1`, `--skip=${keep - 1}`, 'HEAD'])
  if (!boundary.ok || boundary.stdout.trim() === '') return { ok: true, pruned: 0, count }
  const boundarySha = boundary.stdout.trim()

  // 用 boundary 那棵树造一个没有父提交的新根，再把边界点之后的提交接到它上面。
  const tree = await snapshotCommand(cwd, project, ['rev-parse', `${boundarySha}^{tree}`])
  if (!tree.ok) return { ok: false, reason: '读不到边界提交的树' }
  const root = await snapshotCommand(cwd, project, [
    'commit-tree',
    tree.stdout.trim(),
    '-m',
    snapshotLabel('更早的快照已截断'),
  ])
  if (!root.ok) return { ok: false, reason: '造新根失败' }

  // cherry-pick 的形态太重，这里用最朴素的办法：只保留边界点之后（即比 boundarySha 新的）
  // 提交，把它们逐个接到新根上。数量不大（keep 默认 40），够用且可回退。
  const recent = await snapshotCommand(cwd, project, ['rev-list', '--reverse', `${boundarySha}..HEAD`])
  if (!recent.ok) return { ok: false, reason: '读不到要保留的提交' }
  let parent = root.stdout.trim()
  for (const sha of recent.stdout
    .trim()
    .split(/\r?\n/u)
    .filter(line => line !== '')) {
    const t = await snapshotCommand(cwd, project, ['rev-parse', `${sha}^{tree}`])
    if (!t.ok) continue
    const subject = await snapshotCommand(cwd, project, ['log', '-1', '--pretty=format:%s', sha])
    const next = await snapshotCommand(cwd, project, [
      'commit-tree',
      t.stdout.trim(),
      '-p',
      parent,
      '-m',
      subject.ok ? subject.stdout.trim() : '快照',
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
  const { allowEmpty = false, keep, pins } = options
  const head = await snapshotCommand(cwd, project, ['rev-parse', 'HEAD'])
  const diff = await snapshotCommand(cwd, project, ['diff', '--cached', '--quiet'])
  const dirty = !diff.ok // `--quiet` exits 1 when there are staged changes
  if (!dirty && !allowEmpty && head.ok) {
    return { ok: true, commit: head.stdout.trim(), reused: true }
  }
  const commit = await snapshotCommand(
    cwd,
    project,
    ['commit', '--quiet', '--allow-empty', '-m', snapshotLabel(label)],
    { timeoutMs: 600000 },
  )
  if (!commit.ok) {
    return { ok: false, reason: `建立快照失败：${commit.stderr.trim() || commit.message}` }
  }
  const after = await snapshotCommand(cwd, project, ['rev-parse', 'HEAD'])
  // 顺手压一次历史：失败不影响这次快照已经建好这件事。
  //
  // pins 是「台账还在引用的 commit」清单，由调用方算好传进来（本层不能 import
  // rollback/，那是上层）。传了就先钉住再 gc——否则这一压会把回滚要用的
  // 那几个 commit 一起清掉，老批次从此再也回滚不了（RT-039③ 的根）。
  let pruned
  if (Number.isInteger(keep) && keep > 0) {
    for (const sha of Array.isArray(pins) ? pins : []) await pinSnapshotCommit(cwd, project, sha)
    pruned = await pruneSnapshots(cwd, project, keep).catch(() => undefined)
  }
  return { ok: true, commit: after.stdout.trim(), reused: false, ...(pruned === undefined ? {} : { pruned }) }
}

export async function listSnapshots(cwd, project, limit = 50) {
  if ((await gitAvailable()) !== true) return []
  const result = await snapshotCommand(cwd, project, ['log', `--max-count=${limit}`, '--pretty=format:%H%x09%cI%x09%s'])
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
 *
 * `ignoreWhitespace: true` 时用 `-w`，只报「语义真的变了」的文件。
 * 三战 S0-C：目标范围闸原来比的是「文件名集合有没有交集」，于是给目标文件
 * 末尾加一个空格也算「改了」。判据要回答的是「那处有没有被改成要求的样子」，
 * 因此「动了但等于没动」必须被挡掉——而 `git diff -w` 正好就是这个判据。
 */
export async function snapshotDiff(cwd, project, commit, { ignoreWhitespace = false } = {}) {
  const entries = []
  const seen = new Set()
  const push = (status, path) => {
    if (path === '' || seen.has(path)) return
    seen.add(path)
    entries.push({ status, path })
  }
  const map = { A: '新增', M: '修改', D: '删除', T: '类型变化' }

  const diffArgs = ['-c', 'core.quotepath=false', 'diff', '--name-status', '--no-renames']
  if (ignoreWhitespace) diffArgs.push('-w')
  diffArgs.push(commit, '--')
  const tracked = await snapshotCommand(cwd, project, diffArgs, { timeoutMs: 300000 })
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
  const untracked = await snapshotCommand(
    cwd,
    project,
    ['-c', 'core.quotepath=false', 'ls-files', '--others', '--exclude-standard'],
    { timeoutMs: 300000 },
  )
  if (untracked.ok) {
    for (const line of untracked.stdout.split('\n')) {
      // 这里不 trim：文件名本身可能就以空格开头或结尾，而 git 不会为空格加引号。
      push('新增', unquoteGitPath(line.replace(/\r$/u, '')))
    }
  }
  return entries
}

/**
 * 这一轮实施到底动了哪些文件——**以快照 diff 为准**。
 *
 * 以前是「模型自述的 files 优先，没写才退回 diff」。那一条把三件事同时
 * 交给了模型的一句话：
 *
 *   1. 补丁台账记的是「它说改了哪些」，回滚按台账走，漏报的文件永远撤不掉；
 *   2. 越界检查拿的也是这份清单，它说没碰 `src/legacy`，检查就看不见真的碰了；
 *   3. 证据包的 files_modified 跟着错。
 *
 * 而 README 写的是「台账记的是插件通过快照 diff 看到的实际改动」。
 * 修之前实测 `attemptFiles(cwd, p, 'deadbeef', ['a.ts'])` 直接返回 `['a.ts']`，
 * diff 一次都没算——那句话是不成立的。
 *
 * 现在：有快照就以 diff 为准；没有快照（老项目、快照关掉）才退回自述，
 * 因为那时确实没有别的来源。自述一律单独留在 claimedFiles 里。
 */
export async function attemptFiles(cwd, project, before, claimed) {
  return (await attemptLedger(cwd, project, before, claimed)).files
}

/**
 * 台账要的那份清单，连同「它自己说的」一起交出来。
 *
 * @param before  实施前那张快照的 commit；空串表示没有快照
 * @param claimed 模型自述的文件列表（可以是 undefined / 空数组）
 * @returns {Promise<{
 *   files: string[], claimedFiles: string[], source: 'diff'|'claimed'|'none',
 *   agrees: boolean, violations: string[], created: string[]
 * }>}
 *   files       真实改动（有 diff 时来自 diff）
 *   claimedFiles 自述，原样保留，不参与判断
 *   source      files 的来源，报告里要能看出来
 *   agrees      两者是否一致；没有自述时算一致（不该因为「没说」记违规）
 *   violations  不一致的具体内容，调用方负责落日志
 *   created     这一轮新建出来的文件（diff 状态为「新增」）；没有 diff 时是空表
 */
export async function attemptLedger(cwd, project, before, claimed) {
  const claimedFiles = normalizePaths(claimed)
  if (before === '' || before === undefined || before === null) {
    // 没有快照就没有 diff 可算。此时自述是唯一来源，但要标明，不能让它
    // 看起来跟「验过的真实改动」一样。
    return {
      files: claimedFiles,
      claimedFiles,
      source: claimedFiles.length > 0 ? 'claimed' : 'none',
      agrees: true,
      violations: [],
      // 没有 diff 就没有「哪些是文件新建出来的」这份知识。留空表，调用方
      // 一律按「不知道」处理——不知道绝不能当成「之前不存在」。
      created: [],
    }
  }
  const changes = await snapshotDiff(cwd, project, before)
  const files = changes.map(entry => entry.path)
  // 哪些文件是这一轮**新建**出来的（diff 里状态是「新增」）。
  //
  // 这份知识只能从 diff 拿：写台账的时候文件已经落盘了，从磁盘上看永远是
  // 「存在」，事后推断「写入前不存在」就是 RT-033② / RT-039③ 那两次删库。
  const created = changes.filter(entry => entry.status === '新增').map(entry => entry.path)
  if (claimedFiles.length === 0) {
    // 什么都没自述：不算说谎，只是没说。清单照旧以 diff 为准。
    return { files, claimedFiles, source: 'diff', agrees: true, violations: [], created }
  }
  const actual = new Set(files)
  const said = new Set(claimedFiles)
  const ghosts = claimedFiles.filter(path => !actual.has(path))
  const missed = files.filter(path => !said.has(path))
  const violations = []
  if (ghosts.length > 0) {
    violations.push(`自述说改了 ${ghosts.length} 个实际没变的文件：${ghosts.slice(0, 5).join('、')}`)
  }
  if (missed.length > 0) {
    violations.push(`漏报了 ${missed.length} 个实际改过的文件：${missed.slice(0, 5).join('、')}`)
  }
  return { files, claimedFiles, source: 'diff', agrees: violations.length === 0, violations, created }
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
 * 校验还原后的磁盘文件与目标快照 commit 里的 git blob 哈希逐一匹配。
 *
 * 为什么还原完还要再核一遍：`git checkout <commit> -- <path>` 的退出码只说明
 * 「这条命令没报错」。磁盘满、文件被别的进程占着、行尾被 .gitattributes 改写，
 * 都会让它「成功但内容不对」。哈希是唯一能证明「落盘的字节就是快照里那份」的东西。
 *
 * @returns {Promise<{hashes: Array<{path: string, expected: string, actual: string, verified: boolean}>, mismatched: string[]}>}
 */
export async function verifySnapshotHashes(cwd, project, commit, paths) {
  const hashes = []
  const mismatched = []
  for (const path of normalizePaths(paths)) {
    const expectedRes = await snapshotCommand(cwd, project, ['rev-parse', '--verify', '--quiet', `${commit}:${path}`])
    const expected = expectedRes.ok ? expectedRes.stdout.trim() : ''
    if (expected === '') continue
    const actualRes = await snapshotCommand(cwd, project, ['hash-object', path])
    const actual = actualRes.ok ? actualRes.stdout.trim() : ''
    const verified = actual !== '' && actual === expected
    hashes.push({ path, expected, actual, verified })
    if (!verified) mismatched.push(path)
  }
  return { hashes, mismatched }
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
  const verifiedExisting = existing.filter(path => !restored.missing.includes(path))
  const hashCheck = await verifySnapshotHashes(cwd, project, commit, verifiedExisting)
  for (const path of hashCheck.mismatched) {
    if (!failed.includes(path)) failed.push(path)
  }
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
    hashes: hashCheck.hashes,
    reason: failed.length === 0 ? undefined : `这些文件没能还原或哈希校验不一致：${failed.join('、')}`,
  }
}
