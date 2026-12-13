/**
 * 0.16.3 全量缺陷修复与第二/三批增强回归测试。
 *
 * 覆盖：
 *   1. checks/command.mjs: git -cx=1 config 贴写参数绕过阻断
 *   2. config/defaults.mjs + config/settings.mjs: 严格模式默认开启 + 枚举校验回落
 *   3. bin/receipt.mjs: passed_unverified 默认退出码 1
 *   4. http/routes.mjs: /act 回环 Host + 401 + 跨站防护
 *   5. persistence/lock.mjs: 0 字节新建锁窗口保护 + .stale-* 及时清理
 *   6. state/registry.mjs: resetHostHandles 重置宿主句柄
 *   7. aesthetic-library.mjs: 视觉模式采集证据链（sourceUrl + capturedAt + sourceSha256）
 *   8. snapshot/repo.mjs: verifySnapshotHashes 精确哈希校验
 *   9. bench/e2e/tasks/t04-multifile-refactor: 多文件长任务基准完整性
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, readdir, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { LIVE_DIR, sibling } from './paths.mjs'

const load = rel => import(pathToFileURL(sibling(rel)).href + `?t=${Date.now()}`)

// ── 1. git -c 贴写绕过 ─────────────────────────────────────

test('git -cx=1 config core.pager evil 在 strictEval 下被拦', async () => {
  const { checkDenial, allowedCommandsOf } = await load('checks/command.mjs')
  const allowed = allowedCommandsOf({})
  const denied1 = checkDenial('git -cx=1 config core.pager evil', allowed, { strictEval: true })
  assert.ok(denied1 !== null, 'git -cx=1 config 未被拦截')
  const denied2 = checkDenial('git -cuser.name=a config --global user.name b', allowed, { strictEval: true })
  assert.ok(denied2 !== null, 'git -c<kv> config 未被拦截')
})

// ── 2. 默认严格模式与配置枚举校验 ──────────────────────────

test('checkStrictEval 与 strictVerification 默认均为 true', async () => {
  const { CONFIG_DEFAULTS } = await load('config/defaults.mjs')
  assert.equal(CONFIG_DEFAULTS.checkStrictEval, true)
  assert.equal(CONFIG_DEFAULTS.strictVerification, true)
})

test('非法枚举配置值自动回落到默认值，合法值保留', async () => {
  const { configure, settingsOf } = await load('config/settings.mjs')
  // settingsOf() 会把 %DSH_HOME%/project-flow.json 压在 configure 传进来的值上面。
  // 本机真实的 ~/.dsh/project-flow.json 里写着 flowGate: "strict"，不隔离的话这条
  // 断言会被用户自己的配置顶掉——本机绿、别人机器红（或者反过来）。所以临时指一个
  // 空目录当 DSH_HOME，跑完还原，绝不碰用户真实的那份。
  const prevHome = process.env.DSH_HOME
  const home = await mkdtemp(join(tmpdir(), 'pf-enum-home-'))
  process.env.DSH_HOME = home
  try {
    configure({
      flowGate: 'invalid-mode',
      intentGate: 'bogus',
      desktopTools: 'always-hack',
      aesthetic: 'super-on',
      aestheticSearch: 'everywhere',
      deliveryMode: 'turbo-invalid',
      locale: 'fr',
    })
    const s = settingsOf()
    assert.equal(s.flowGate, 'off')
    assert.equal(s.intentGate, 'off')
    assert.equal(s.desktopTools, 'auto')
    assert.equal(s.aesthetic, 'auto')
    assert.equal(s.aestheticSearch, 'auto')
    assert.equal(s.deliveryMode, 'safe')
    assert.equal(s.locale, 'zh-CN')

    configure({ flowGate: 'strict', deliveryMode: 'quick', locale: 'en-US' })
    const s2 = settingsOf()
    assert.equal(s2.flowGate, 'strict')
    assert.equal(s2.deliveryMode, 'quick')
    assert.equal(s2.locale, 'en')
    configure({})
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    await rm(home, { recursive: true, force: true })
  }
})

// ── 3. passed_unverified 默认退出码为 1 ────────────────────

test('passed_unverified 默认退出码为 1，显式 strict:false 才为 0', async () => {
  const { exitCodeOf } = await load('bin/receipt.mjs')
  assert.equal(exitCodeOf({ outcome: 'passed_unverified' }), 1)
  assert.equal(exitCodeOf({ outcome: 'passed_unverified' }, { strict: true }), 1)
  assert.equal(exitCodeOf({ outcome: 'passed_unverified' }, { strict: false }), 0)
  assert.equal(exitCodeOf({ outcome: 'passed' }), 0)
})

// ── 4. /act 写接口回环 Host / 401 防护 ─────────────────────

test('createGuard({ mutating: true }) 拒绝非回环 Host 与宿主 401，放行合法回环请求', async () => {
  const { createGuard } = await load('http/routes.mjs')
  const makeRes = () => {
    const out = { status: 0, body: '' }
    return {
      out,
      writeHead(code) {
        out.status = code
        return this
      },
      end(b = '') {
        out.body = String(b)
        return this
      },
      status(code) {
        out.status = code
        return this
      },
      type() {
        return this
      },
      setHeader() {
        return this
      },
      send(b) {
        out.body = String(b)
        return this
      },
      json(obj) {
        out.body = JSON.stringify(obj)
        return this
      },
    }
  }
  let hits = 0
  const wrapped = createGuard(
    {},
    { mutating: true },
  )((_req, res) => {
    hits += 1
    res.status(200).send('ok')
  })

  // 1) 非回环 Host (DNS Rebinding) -> 403
  const r1 = makeRes()
  await wrapped(
    { headers: { host: 'attacker.com', 'sec-fetch-site': 'same-origin' }, socket: { remoteAddress: '127.0.0.1' } },
    r1,
  )
  assert.equal(r1.out.status, 403)
  assert.equal(hits, 0)

  // 2) 宿主鉴权返回 401（缺少浏览器会话）-> 写路由拒 401
  const webCtx401 = { get: k => (k === 'connection' ? { requestRejection: () => 401 } : undefined) }
  const wrapped401 = createGuard(webCtx401, { mutating: true })((_req, res) => {
    hits += 1
    res.status(200).send('ok')
  })
  const r2 = makeRes()
  await wrapped401(
    { headers: { host: '127.0.0.1:3000', 'sec-fetch-site': 'same-origin' }, socket: { remoteAddress: '127.0.0.1' } },
    r2,
  )
  assert.equal(r2.out.status, 401)
  assert.equal(hits, 0)

  // 3) 正常回环 + same-origin -> 放行到 handler
  const r3 = makeRes()
  await wrapped(
    { headers: { host: '127.0.0.1:3000', 'sec-fetch-site': 'same-origin' }, socket: { remoteAddress: '127.0.0.1' } },
    r3,
  )
  assert.equal(r3.out.status, 200)
  assert.equal(hits, 1)
})

// ── 5. 并发锁 0 字节窗口保护 + .stale-* 清理 ───────────────

test('acquireLock 不误删刚创建的 0 字节锁文件，且陈旧锁回收后不遗留 .stale-*', async () => {
  const { acquireLock, lockFile, releaseLock } = await load('persistence/lock.mjs')
  const dir = await mkdtemp(join(tmpdir(), 'pf-lock-v0163-'))
  try {
    const lp = lockFile(dir, 'demo')
    const first = await acquireLock(dir, 'demo', { lockStaleMs: 60000 })
    assert.equal(first.ok, true)
    await releaseLock(dir, 'demo', first.token)

    // 模拟另一进程刚 open('wx') 完还没落盘（0 字节且 mtime 为当前）
    await writeFile(lp, '', 'utf8')
    const second = await acquireLock(dir, 'demo', { lockStaleMs: 60000 })
    assert.equal(second.ok, false, '0 字节新建锁被误判为陈旧锁抢占了')

    // 写入死 PID 触发陈旧锁回收，验证 .stale-* 已被删净
    await writeFile(
      lp,
      JSON.stringify({
        pid: 99999999,
        startedAt: '2020-01-01T00:00:00Z',
        updatedAt: '2020-01-01T00:00:00Z',
        token: 'dead',
      }),
      'utf8',
    )
    const third = await acquireLock(dir, 'demo', { lockStaleMs: 1000 })
    assert.equal(third.ok, true)
    const files = await readdir(join(dir, '.project-flow', 'demo'))
    assert.equal(
      files.some(f => f.includes('.stale-')),
      false,
      `残留 .stale-* 文件: ${files.join(', ')}`,
    )
    await releaseLock(dir, 'demo', third.token)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ── 6. 宿主句柄卸载重置 ────────────────────────────────────

test('resetHostHandles 清空 pfState 宿主引用与面板缓存', async () => {
  const { pfState, resetHostHandles } = await load('state/registry.mjs')
  pfState.llm = { fake: true }
  pfState.agents = { fake: true }
  pfState.lastPanelByRoot.set('/tmp/x', { ok: true })
  resetHostHandles()
  assert.equal(pfState.llm, undefined)
  assert.equal(pfState.agents, undefined)
  assert.equal(pfState.lastPanelByRoot.size, 0)
})

// ── 7. 视觉采集证据链 ──────────────────────────────────────

test('buildPatternEvidenceChain 为视觉模式生成含 SHA-256 的证据链', async () => {
  const { buildPatternEvidenceChain } = await load('aesthetic-library.mjs')
  const chain = buildPatternEvidenceChain('web', 'https://example.com/design-system', 'high-contrast editorial grid')
  assert.equal(chain.sourceUrl, 'https://example.com/design-system')
  assert.match(chain.capturedAt, /^\d{4}-\d{2}-\d{2}T/u)
  assert.match(chain.sourceSha256, /^[0-9a-f]{64}$/u)
})

// ── 8. 快照哈希校验 ────────────────────────────────────────

test('verifySnapshotHashes 检测被篡改的工作区文件并放行一致文件', async () => {
  const { ensureSnapshotRepo, takeSnapshot, verifySnapshotHashes } = await load('snapshot/repo.mjs')
  const dir = await mkdtemp(join(tmpdir(), 'pf-snap-hash-'))
  try {
    await writeFile(join(dir, 'a.txt'), 'hello-v1\n', 'utf8')
    const okInit = await ensureSnapshotRepo(dir, 'snapdemo', [])
    if (!okInit) return
    const snap = await takeSnapshot(dir, 'snapdemo', 'before')
    assert.ok(snap.ok)

    const ok1 = await verifySnapshotHashes(dir, 'snapdemo', snap.commit, ['a.txt'])
    assert.equal(ok1.hashes.length, 1)
    assert.equal(ok1.mismatched.length, 0)

    await writeFile(join(dir, 'a.txt'), 'tampered\n', 'utf8')
    const ok2 = await verifySnapshotHashes(dir, 'snapdemo', snap.commit, ['a.txt'])
    assert.equal(ok2.hashes.length, 1)
    assert.deepEqual(ok2.mismatched, ['a.txt'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ── 9. 多文件长任务基准完整可读 ────────────────────────────

test('bench/e2e/tasks/t04-multifile-refactor 具备完整 5 模块与严格判据配置', async () => {
  const dir = join(LIVE_DIR, 'bench', 'e2e', 'tasks', 't04-multifile-refactor')
  const task = JSON.parse(await readFile(join(dir, 'task.json'), 'utf8'))
  const cfg = JSON.parse(await readFile(join(dir, 'flow-config.json'), 'utf8'))
  assert.equal(cfg.checkStrictEval, true)
  assert.equal(cfg.strictVerification, true)
  assert.ok(task.checks.every(c => !c.check.includes('node -e')))
  const setupFiles = await readdir(join(dir, 'setup'))
  for (const f of ['ledger.mjs', 'discount.mjs', 'tax.mjs', 'invoice.mjs', 'format.mjs', 'invoice.test.mjs']) {
    assert.ok(setupFiles.includes(f), `缺少 setup/${f}`)
  }
})
