/**
 * Windows 批处理参数注入。
 *
 * `resolveWindowsCommand` 在碰上 .cmd / .bat 时会生成一个临时 bat，把
 * 目标路径和参数写进去交给 cmd.exe 解析。危险就在这里：**写进 bat 的参数
 * 是会被 cmd 当命令行解析一遍的**，而原来的 `quoteForCmd` 只做了
 * 「CRT（CommandLineToArgvW）视角的转义」——那层规则管的是「程序怎么切参数」，
 * 管不了「cmd 会不会在这里断开命令」。
 *
 * 实测基线（修之前，同一台机器同一次跑）：
 *
 *   arg = a" & echo INJECTED & "
 *   生成的 bat：  "…\probe.bat" "a\" & echo INJECTED & \""
 *   执行结果：    stdout 里出现独立一行 INJECTED，exit 1
 *
 * 原因是 `\"` 里那个 `"` 在 cmd 眼里既不是转义也不是引号边界：cmd 先在
 * 引号外看到 `&`，就把它当命令分隔符，于是 `echo INJECTED` 真的执行了。
 * 同一件事换个写法就成立：`git commit -m "a" & calc & ""`——判据命令是从
 * 需求里来的，写的人未必有恶意，但抄一行带引号的命令就能触发。
 *
 * 修法：`quoteForCmd` 把内部双引号写成 `""`。这样 cmd 始终待在引号内，
 * `& | < >` 只是参数的一部分，不会断开命令；同时按 CRT 规则把引号前的
 * 反斜杠翻一倍，交给程序的仍是原样。
 *
 * 早先试过「参数里带分隔符就拒跑」，也试过两条全转义的路，都在别的形状上
 * 翻车，记在这里别再走一遍：
 *   - 拒跑：`npm test -- --grep "a|b"` 这种正常判据会被判成「参数非法」。
 *   - caret 转义（`&` → `^&`）：caret 的个数取决于字符在不在引号内，
 *     而引号状态本身要先算一遍，两个不确定叠在一起。
 *   - `cmd /c ""bin" args"` 直接内联、不落 .bat：`/s` 会把首尾引号剥成一对，
 *     内部 `""` 于是重新变成边界，注入照样成立。必须落成批处理文件。
 *
 * 这里钉四件事：
 *   1. 注入用例走不到 cmd 的语句解析：逐字回读，没有新命令、没有重定向
 *   2. 既有各类参数逐字回读一致（不能为了堵洞把转义搞坏）
 *   3. `quoteForCmd` 的产物形状固定（同一份输入永远同一份输出）
 *   4. 换行 / 空字符仍然整体拒跑
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { sibling } from './paths.mjs'

const mod = await import(pathToFileURL(sibling('checks/command.mjs')).href + `?t=${Date.now()}`)
const { resolveWindowsCommand, quoteForCmd } = mod

const win32 = process.platform === 'win32'
const needWin = { skip: win32 ? false : '这条只在 Windows 上成立' }

/**
 * 起一次置了参数的 bat，把收到的参数回读回来。
 *
 * 接收端是「转发型」批处理：自己不重解析命令行，用 `%*` 把收到的整串交给
 * node。真实目标（npm.cmd / pnpm.cmd）就是这个形状，所以这样测才对得上。
 *
 * 注入判定看三处：stdout 里出现**独立的一行** INJECTED（不是值里含这几个
 * 字母）、重定向有没有真建出文件、以及参数有没有逐字回读回来。
 */
async function runWithArg(dir, target, arg) {
  const out = join(dir, 'out.txt')
  await rm(out, { force: true })
  await rm(join(dir, 'sentinel.txt'), { force: true })
  const resolved = resolveWindowsCommand(target, [arg])
  if (resolved.invalid === true) {
    return {
      invalid: true,
      invalidReason: resolved.invalidReason ?? '',
      got: null,
      injected: false,
      batBody: '',
      same: false,
    }
  }
  assert.equal(resolved.viaCmd, true, '走的是临时 bat')
  const batBody = await readFile(resolved.args.at(-1), 'utf8')
  const result = await new Promise(resolve => {
    execFile(resolved.file, resolved.args, { cwd: dir, windowsHide: true }, (error, stdout, stderr) => {
      if (typeof resolved.cleanup === 'function') resolved.cleanup()
      resolve({ code: error?.code ?? 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
  })
  const got = existsSync(out) ? JSON.parse(await readFile(out, 'utf8')) : null
  const injectedByEcho = result.stdout.split(/\r?\n/u).some(line => line.trim() === 'INJECTED')
  const injectedByRedirect = existsSync(join(dir, 'sentinel.txt')) || existsSync(join(dir, 'redirected.txt'))
  const same = Array.isArray(got) && got.length === 1 && got[0] === arg
  return { ...result, got, batBody, same, injected: injectedByEcho || injectedByRedirect }
}

/** 建一个转发型 .cmd：%* 原样交给 node，由 node 写回 JSON。 */
async function makeForwarder(dir) {
  const work = join(dir, '测试 目录')
  await mkdir(work, { recursive: true })
  const sink = join(work, 'sink.mjs')
  await writeFile(
    sink,
    'import { writeFileSync } from "node:fs"\n' +
      'writeFileSync(process.argv[2], JSON.stringify(process.argv.slice(3)))\n',
    'utf8',
  )
  const target = join(work, 'echo.cmd')
  await writeFile(
    target,
    [
      '@echo off',
      'setlocal DisableDelayedExpansion',
      'chcp 65001 >nul',
      `"${process.execPath}" "${sink}" "%~dp0..\\out.txt" %*`,
      'exit /b %ERRORLEVEL%',
      '',
    ].join('\r\n'),
    'utf8',
  )
  return target
}

// ── 一、注入用例 ────────────────────────────────────────────

test('参数里的 & 不能截断出新的命令（实测基线那条）', needWin, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-bat-inject-'))
  try {
    const target = await makeForwarder(dir)
    const arg = 'a" & echo INJECTED & "'
    const r = await runWithArg(dir, target, arg)
    assert.equal(r.injected, false, `INJECTED 被执行了。bat 正文：\n${r.batBody}\nstdout：${r.stdout}`)
    assert.equal(r.same, true, `参数没逐字回读，说明转义把值改坏了：${JSON.stringify(r.got)}`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('参数里的 | < > 也不能造出管道或重定向', needWin, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-bat-inject2-'))
  try {
    const target = await makeForwarder(dir)
    for (const arg of ['x" | echo INJECTED', 'x" > sentinel.txt', 'x" < nul & echo INJECTED']) {
      const r = await runWithArg(dir, target, arg)
      assert.equal(r.injected, false, `${JSON.stringify(arg)} 造出了新命令。stdout：${r.stdout}`)
      assert.equal(r.same, true, `${JSON.stringify(arg)} 没逐字回读：${JSON.stringify(r.got)}`)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('参数以引号开头时也不能让 cmd 把后面的 & 当分隔符', needWin, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-bat-inject3-'))
  try {
    const target = await makeForwarder(dir)
    for (const arg of ['" & echo INJECTED', '"" & echo INJECTED & ""', '"a b"']) {
      const r = await runWithArg(dir, target, arg)
      assert.equal(r.injected, false, `${JSON.stringify(arg)} 执行了注入。stdout：${r.stdout}`)
      assert.equal(r.same, true, `${JSON.stringify(arg)} 没逐字回读：${JSON.stringify(r.got)}`)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ── 二、正常参数必须一字不差 ────────────────────────────────

test('转义没被改坏：% / %PATH% / ! / 双引号 / 中文空格路径 逐字回读', needWin, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-bat-echo-'))
  try {
    const target = await makeForwarder(dir)
    const cases = [
      '100%',
      '%PATH%',
      '%*',
      '%0 %1',
      'a!b!c',
      'a"b',
      'a"',
      '"',
      '""',
      'D:\\临时 目录\\x.txt',
      'caret^here',
      'plain',
      'with space',
      '  lead',
      'trail  ',
      '🙂 emoji',
    ]
    for (const arg of cases) {
      const r = await runWithArg(dir, target, arg)
      assert.equal(r.same, true, `参数 ${JSON.stringify(arg)} 回读成了 ${JSON.stringify(r.got)}`)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('带反斜杠边界的值也一字不差', needWin, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-bat-slash-'))
  try {
    const target = await makeForwarder(dir)
    for (const arg of ['trailing\\', 'a\\\\"b', 'D:\\a b\\c"d\\e f']) {
      const r = await runWithArg(dir, target, arg)
      assert.equal(r.same, true, `参数 ${JSON.stringify(arg)} 回读成了 ${JSON.stringify(r.got)}`)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('参数里带 & | < > 的普通值也照常跑（不再一刀切拒跑）', needWin, async () => {
  // 这条盯的是「拒绝」那个修法留下的后遗症：`npm test -- --grep "a|b"` 是
  // 一条完全正常的判据，被判成「参数非法」等于让用户以为命令写错了。
  const dir = await mkdtemp(join(tmpdir(), 'pf-bat-meta-'))
  try {
    const target = await makeForwarder(dir)
    for (const arg of ['a&b', 'x|y', 'x>y', 'x<y', 'a & b', 'foo | bar', 'a>b']) {
      const r = await runWithArg(dir, target, arg)
      assert.equal(r.invalid, undefined, `${JSON.stringify(arg)} 被拒跑了：${r.invalidReason}`)
      assert.equal(r.same, true, `${JSON.stringify(arg)} 没逐字回读：${JSON.stringify(r.got)}`)
      assert.equal(r.injected, false, `${JSON.stringify(arg)} 造出了新命令`)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ── 三、quoteForCmd 的形状固定 ──────────────────────────────

test('quoteForCmd 的产物：外层引号、内部引号写两遍、% 翻倍、反斜杠边界翻倍', () => {
  assert.equal(quoteForCmd('plain'), '"plain"')
  // 内部引号写成 "" —— cmd 认这个；写成 \" 在 cmd 眼里不是转义
  assert.equal(quoteForCmd('a"b'), '"a""b"')
  assert.equal(quoteForCmd('a"'), '"a"""')
  assert.equal(quoteForCmd('\\'), '"\\\\"')
  assert.equal(quoteForCmd('100%'), '"100%%"')
  assert.equal(quoteForCmd(''), '""')
})

test('quoteForCmd 是纯函数：同样输入永远同样输出', () => {
  for (const arg of ['a"b', '%PATH%', '中文 路径', 'a\\b\\', 'x&y']) {
    assert.equal(quoteForCmd(arg), quoteForCmd(arg))
  }
})

test('含换行或空字符的参数仍然整体拒跑，不试图转义', needWin, () => {
  const bad = resolveWindowsCommand('C:\\safe\\tool.cmd', ['line1\nline2'])
  assert.equal(bad.invalid, true)
  assert.match(bad.invalidReason, /换行|空字符/u)
})

test('defaultSpawnCheck 遇到含换行的参数时记 exit 126 并把理由带出去', needWin, async () => {
  const { defaultSpawnCheck } = mod
  const dir = await mkdtemp(join(tmpdir(), 'pf-bat-spawn-'))
  try {
    const run = await defaultSpawnCheck({
      file: 'C:\\safe\\tool.cmd',
      args: ['line1\nline2'],
      cwd: dir,
      timeoutMs: 5000,
    })
    assert.equal(run.exit, 126)
    assert.match(run.output, /拒绝执行/u)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ── 四、.exe 目标完全不受影响 ──────────────────────────────

test('.exe 目标不走 bat，参数原样进 argv（不经 cmd 就没这一层）', needWin, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-bat-exe-'))
  try {
    const resolved = resolveWindowsCommand(process.execPath, ['-e', 'console.log(1)'])
    assert.equal(resolved.viaCmd, false, 'node.exe 不该走 cmd')
    assert.deepEqual(resolved.args, ['-e', 'console.log(1)'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
