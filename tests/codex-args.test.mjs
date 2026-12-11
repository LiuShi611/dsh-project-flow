/**
 * 宿主调用路径不得把参数交给 shell 解释。
 *
 * 基线（修之前，同一台机器）：
 *
 *   spawn(fakeCmd, ['exec', '-m', 'a&echo INJECTED>sentinel.txt', '-'], {shell:true})
 *   → stdout 里只剩 `"a"`，而 sentinel.txt 真的被建了出来
 *
 * 原因是 `host/codex.mjs:275` 用了 `shell: needsShell(bin)`。Windows 上 PATH
 * 里的 codex 通常是 `.cmd` 包装，不带 shell 起不来（EINVAL），所以那一行看着
 * 必要；但 `shell: true` 时 Node 会把 args **拼成一行命令行**交给 cmd
 * （DEP0190 那条 deprecation 警告说的就是这件事），参数里的 `&` 于是成了命令
 * 分隔符。`flow run --model 'a&calc'` 走的就是这条路。
 *
 * 修法：不再用 `shell: true`。`.cmd` / `.bat` 目标自己落一个 bat，参数逐条
 * 按批处理语义封好（内部引号写 `""`、`%` 翻倍、反斜杠边界翻倍），再用
 * `cmd /d /s /c <bat>` + `windowsVerbatimArguments` 原样交出去；`.exe` 直接
 * spawn，参数进 argv，连 cmd 都不碰。
 *
 * 这一套钉五件事：
 *   1. 参数里的 `&` 不能断出新命令（基线那条）
 *   2. `|` `<` `>` 也不能造出管道或重定向
 *   3. 正常参数（含 `%PATH%`、`%*`、中文空格路径、emoji、引号）逐字回读
 *   4. `.exe` 一律不走 cmd
 *   5. `createCodexCtx` 真的把 --model 等参数送到子进程 argv 里（端到端）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { sibling } from './paths.mjs'

const mod = await import(pathToFileURL(sibling('host/codex.mjs')).href + `?t=${Date.now()}`)
const { launchSpecOf, quoteForBatch, createCodexCtx } = mod

const win32 = process.platform === 'win32'
const needWin = { skip: win32 ? false : '这条只在 Windows 上成立' }

/**
 * 造一个假的 `codex.cmd`：把收到的 argv 原样写进 argv.json，不解释任何东西。
 *
 * 形状照着真包装来（`codex.cmd` 也是把参数转交给真正的可执行文件），
 * 这样「参数在路上有没有被改」才测得准。
 */
async function makeFakeCodex(dir) {
  const sink = join(dir, 'sink.mjs')
  await writeFile(
    sink,
    'import { writeFileSync } from "node:fs"\n' +
      'const out = process.argv[2]\n' +
      'writeFileSync(out, JSON.stringify(process.argv.slice(3)))\n',
    'utf8',
  )
  const target = join(dir, 'fake codex.cmd')
  await writeFile(
    target,
    [
      '@echo off',
      'setlocal DisableDelayedExpansion',
      'chcp 65001 >nul',
      `"${process.execPath}" "${sink}" "%~dp0argv.json" %*`,
      'exit /b %ERRORLEVEL%',
      '',
    ].join('\r\n'),
    'utf8',
  )
  return target
}

/** 用 launchSpecOf 起一次，回读子进程收到的 argv。 */
async function argvOf(dir, bin, args) {
  await rm(join(dir, 'argv.json'), { force: true })
  await rm(join(dir, 'sentinel.txt'), { force: true })
  const launch = launchSpecOf(bin, args)
  const run = await new Promise(resolve => {
    execFile(
      launch.file,
      launch.args,
      { cwd: dir, windowsHide: true, windowsVerbatimArguments: launch.verbatim },
      (error, stdout, stderr) => {
        launch.cleanup?.()
        resolve({ code: error?.code ?? 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
      },
    )
  })
  const raw = existsSync(join(dir, 'argv.json')) ? await readFile(join(dir, 'argv.json'), 'utf8') : null
  return {
    ...run,
    argv: raw === null ? null : JSON.parse(raw),
    injectedEcho: run.stdout.split(/\r?\n/u).some(line => line.trim() === 'INJECTED'),
    injectedRedirect: existsSync(join(dir, 'sentinel.txt')),
  }
}

// ── 一、注入用例 ────────────────────────────────────────────

test('--model 里的 & 不能把命令断开（基线：会真的执行 echo 并建文件）', needWin, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-codex-args-'))
  try {
    const target = await makeFakeCodex(dir)
    const model = 'a&echo INJECTED>sentinel.txt'
    const r = await argvOf(dir, target, ['exec', '--json', '-m', model, '-'])
    assert.equal(r.injectedEcho, false, `参数把命令断开了。stdout：${r.stdout}`)
    assert.equal(r.injectedRedirect, false, '参数造出了重定向，sentinel.txt 被建了出来')
    assert.deepEqual(r.argv, ['exec', '--json', '-m', model, '-'], `argv 没原样到达：${JSON.stringify(r.argv)}`)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 })
  }
})

test('--model 里的 | < > 也不能造出管道或重定向', needWin, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-codex-args2-'))
  try {
    const target = await makeFakeCodex(dir)
    for (const model of ['a|echo INJECTED', 'a>sentinel.txt', 'a<sentinel.txt', 'a" & echo INJECTED & "']) {
      const r = await argvOf(dir, target, ['exec', '-m', model, '-'])
      assert.equal(r.injectedEcho, false, `${JSON.stringify(model)} 造出了新命令。stdout：${r.stdout}`)
      assert.equal(r.injectedRedirect, false, `${JSON.stringify(model)} 造出了重定向`)
      assert.deepEqual(r.argv, ['exec', '-m', model, '-'], `${JSON.stringify(model)} 没逐字到达`)
    }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 })
  }
})

// ── 二、正常参数一字不差 ────────────────────────────────────

test('正常参数逐字回读：%PATH% / %* / 100% / 引号 / 中文空格路径 / emoji', needWin, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-codex-args3-'))
  try {
    const target = await makeFakeCodex(dir)
    const cases = [
      'plain',
      'fake-model',
      '100%',
      '%PATH%',
      '%*',
      'a"b',
      'a"',
      'trailing\\',
      'D:\\临时 目录\\x.txt',
      '🙂 emoji',
      'with space',
      'caret^here',
      'a!b!c',
    ]
    for (const model of cases) {
      const r = await argvOf(dir, target, ['exec', '-m', model, '-'])
      assert.deepEqual(
        r.argv,
        ['exec', '-m', model, '-'],
        `参数 ${JSON.stringify(model)} 回读成了 ${JSON.stringify(r.argv)}`,
      )
    }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 })
  }
})

// ── 三、.exe 一律不碰 cmd ──────────────────────────────────

test('.exe 目标直接 spawn：参数进 argv，不经过 cmd', () => {
  const launch = launchSpecOf(process.execPath, ['--version'])
  assert.equal(launch.file, process.execPath, 'exe 不该被换成 cmd.exe')
  assert.equal(launch.verbatim, false, 'exe 不需要 verbatim 那套')
  assert.deepEqual(launch.args, ['--version'])
})

test('非 Windows 平台一律直连，不落 bat', () => {
  if (process.platform === 'win32') {
    // Windows 上这条测的是「批处理才落 bat」的反面：.exe 不落
    const launch = launchSpecOf('C:\\some\\codex.exe', ['exec'])
    assert.deepEqual(launch.args, ['exec'])
    return
  }
  const launch = launchSpecOf('/usr/local/bin/codex', ['exec'])
  assert.equal(launch.file, '/usr/local/bin/codex')
  assert.deepEqual(launch.args, ['exec'])
})

test('launchSpecOf 不再返回 shell 字段——那正是漏洞本身', () => {
  const launch = launchSpecOf(process.execPath, ['x'])
  assert.equal('shell' in launch, false, 'shell 字段一回来，参数就又会被拼进命令行')
})

// ── 四、端到端：createCodexCtx 真的把 --model 送到 argv ─────

test('createCodexCtx 传的 --model 原样到达子进程 argv（含 & 的也不炸）', needWin, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-codex-e2e-'))
  try {
    const target = await makeFakeCodex(dir)
    // 用假 codex 当 bin：它会把自己的 argv 写进 argv.json，不吐事件流。
    // 这一条只验「参数怎么过去」，事件解析由 codex-adapter.test.mjs 管。
    const ctx = createCodexCtx({ bin: target, cwd: dir, model: 'a&echo INJECTED>sentinel.txt', sandbox: 'read-only' })
    const activation = await ctx.subagents.startActivation({ label: '测试', prompt: '跑一下', cwd: dir })
    await activation.result
    const argv = JSON.parse(await readFile(join(dir, 'argv.json'), 'utf8'))
    assert.equal(existsSync(join(dir, 'sentinel.txt')), false, '--model 里的 & 把命令断开了')
    // 位置参数：exec --json --skip-git-repo-check -C <workdir> -m <model> -s <sandbox> -
    const at = argv.indexOf('-m')
    assert.ok(at >= 0, `argv 里没有 -m：${JSON.stringify(argv)}`)
    assert.equal(argv[at + 1], 'a&echo INJECTED>sentinel.txt', `--model 没原样到达：${JSON.stringify(argv[at + 1])}`)
    assert.equal(argv.at(-1), '-', 'prompt 应该走 stdin，最后一个参数是 -')
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 })
  }
})

// ── 五、quoteForBatch 的形状固定 ───────────────────────────

test('quoteForBatch：外层引号、内部引号写两遍、% 翻倍、反斜杠边界翻倍', () => {
  assert.equal(quoteForBatch('plain'), '"plain"')
  assert.equal(quoteForBatch('a"b'), '"a""b"')
  assert.equal(quoteForBatch('a"'), '"a"""')
  assert.equal(quoteForBatch('\\'), '"\\\\"')
  assert.equal(quoteForBatch('100%'), '"100%%"')
  assert.equal(quoteForBatch(''), '""')
})

test('quoteForBatch 是纯函数：同样输入永远同样输出', () => {
  for (const arg of ['a"b', '%PATH%', '中文 路径', 'a\\b\\', 'x&y', '🙂']) {
    assert.equal(quoteForBatch(arg), quoteForBatch(arg))
  }
})

test('批处理目标会落临时 bat，清理函数能把它删掉', needWin, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-codex-bat-'))
  try {
    const target = await makeFakeCodex(dir)
    const launch = launchSpecOf(target, ['exec', '-'])
    assert.equal(launch.verbatim, true)
    const batPath = launch.args.at(-1)
    assert.equal(existsSync(batPath), true, 'bat 应该已经写出来了')
    const body = await readFile(batPath, 'utf8')
    assert.match(body, /DisableDelayedExpansion/u, '不关延迟展开的话参数里的 ! 会被吃掉')
    launch.cleanup?.()
    assert.equal(existsSync(batPath), false, 'cleanup 之后 bat 应该不在了')
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 })
  }
})
