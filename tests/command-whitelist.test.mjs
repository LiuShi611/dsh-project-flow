/**
 * 命令白名单与 .bat 参数转义。
 *
 * 三件事，各自独立跑：
 *   1. 带路径的命令不能只凭名字放行（PATH 外的同名二进制一律拒）
 *   2. PATH 里真实存在的那份、以及 process.execPath，必须照旧放行
 *   3. Windows 上真起一个 .cmd，四种难缠参数逐字回读——只断言 bat 文本里
 *      有某个符号不算数，那验的是字符串拼接，不是程序真收到了什么
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { LIVE_DIR } from './paths.mjs'

const mod = await import(pathToFileURL(join(LIVE_DIR, 'index.js')).href)
const { checkDenial, allowedCommandsOf, whichSync, resolveWindowsCommand } = mod

const allowed = allowedCommandsOf({})
const win32 = process.platform === 'win32'
const needWin = { skip: win32 ? false : '这条只在 Windows 上成立' }

// ── a 带路径的命令 ───────────────────────────────────────────

// 这三条验的是 Windows 的路径语法：盘符、`.\`、`..\`。放进白名单之前要先认出
// 「这不是一条命令名，是一段路径」——而「什么叫路径」两个平台不一样。
// Linux 上 `D:/evil/node.exe` 根本不是绝对路径，硬跑验的是另一条分支。
// needWin 早就定义在这里，只是这三条一直没接上去。
test('带路径的命令：PATH 外的写法一律拒，理由里说清是路径问题', needWin, () => {
  for (const cmd of ['D:/evil/node.exe -v', '.\\node.exe -v', '..\\node.exe -v']) {
    const denial = checkDenial(cmd, allowed)
    assert.equal(denial.denied, true, `${cmd} 该被拒`)
    assert.match(denial.reason, /路径/u, `${cmd} 的理由没说路径：${denial.reason}`)
  }
})

test('带路径的命令：盘符相对写法 C:node.exe 也算路径，不按名字放行', needWin, () => {
  // `C:node.exe` 一个分隔符都没有，跑起来是 C 盘当前目录下的同名二进制，
  // 不是 PATH 里那份 node。按名字放行就等于在上面那条规则上又开了个口子。
  const denial = checkDenial('C:node.exe -v', allowed)
  assert.equal(denial.denied, true, '盘符相对写法该被拒')
  assert.match(denial.reason, /路径/u, `理由没说路径：${denial.reason}`)
})

test('带路径的命令：理由区分「找不到」和「不在 PATH 里」，都不退化成按名字放行', needWin, () => {
  const missing = checkDenial('D:\\nope\\node.exe -v', allowed)
  assert.equal(missing.denied, true)
  assert.match(missing.reason, /找不到/u)
  // node 就在 PATH 外但属于 execPath 目录的情况见下一条；这里验的是
  // 「解析不出来就拒」，而不是悄悄回退。
  assert.notEqual(missing.denied, false)
})

// ── b PATH 内真实路径放行 ───────────────────────────────────

test('PATH 内真实路径：which 找到的那份放行，名字还是命令名', t => {
  const abs = whichSync('git')
  if (abs === undefined) {
    t.skip('这台机器的 PATH 里没有 git')
    return
  }
  const ok = checkDenial(`${JSON.stringify(abs)} --version`, allowed)
  assert.equal(ok.denied, false, `PATH 里的 git 被拒了：${ok.reason}`)
  assert.equal(ok.name, 'git')
})

test('PATH 内真实路径：process.execPath 放行，名字是 node', () => {
  const ok = checkDenial(`${JSON.stringify(process.execPath)} -v`, allowed)
  assert.equal(ok.denied, false, `execPath 被拒了：${ok.reason}`)
  assert.equal(ok.name, 'node')
})

// ── c .bat 四类转义 ─────────────────────────────────────────

/**
 * 真起一次 .cmd，把收到的第一个参数回读回来。
 *
 * 接收端是一个「转发型」批处理：自己不重解析命令行，直接 `%*` 交给 node。
 * 为什么必须这么搭：cmd 的批处理参数解析里没有「转义双引号」这回事，
 * `%~1` phase 拿到的是被 cmd 自己的规则处理过一遍的结果，`"` 在那一层
 * 是不可表示的——用它当接收端，测到的是 cmd 的残缺，不是我们的转义。
 * 真实目标（npm.cmd / pnpm.cmd）本来就是「批处理转发给 node」这个形状。
 */
async function roundTrip(dir, target, arg) {
  const out = join(dir, 'out.txt')
  await rm(out, { force: true })
  const resolved = resolveWindowsCommand(target, [arg])
  assert.equal(resolved.viaCmd, true, '走的是临时 bat')
  await new Promise((resolve, reject) => {
    execFile(resolved.file, resolved.args, { cwd: dir, windowsHide: true }, error => {
      if (typeof resolved.cleanup === 'function') resolved.cleanup()
      if (error === null || error === undefined) resolve()
      else reject(error)
    })
  })
  assert.equal(existsSync(out), true, `目标命令没跑起来，out.txt 没生成（参数 ${JSON.stringify(arg)}）`)
  return JSON.parse(await readFile(out, 'utf8'))
}

test('bat 转义：% / ! / 双引号 / 中文路径 四类参数逐字回读一致', needWin, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-cmd-'))
  try {
    const work = join(dir, '测试 目录')
    await mkdir(work, { recursive: true })
    // 收集端：把收到的参数列表写成 JSON
    const sink = join(work, 'sink.mjs')
    await writeFile(
      sink,
      'import { writeFileSync } from "node:fs"\n' +
        'writeFileSync(process.argv[2], JSON.stringify(process.argv.slice(3)))\n',
      'utf8',
    )
    // 接收端：转发给 node，命令行由 node 的 CRT 规则解析
    const target = join(work, 'echo.cmd')
    await writeFile(
      target,
      [
        '@echo off',
        'setlocal DisableDelayedExpansion',
        'chcp 65001 >nul',
        `"${process.execPath}" "${sink}" "%~dp0out.txt" %*`,
        'exit /b %ERRORLEVEL%',
        '',
      ].join('\r\n'),
      'utf8',
    )

    const cases = ['100%', '%PATH%', 'a!b!c', 'a"b"c', 'D:\\临时 目录\\x.txt', 'plain']
    for (const arg of cases) {
      const got = await roundTrip(work, target, arg)
      assert.deepEqual(got, [arg], `参数 ${JSON.stringify(arg)} 回读成了 ${JSON.stringify(got)}`)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ── d CWD 劫持与逃逸开关加固 ──────────────────────────────────

test('whichSync 不搜 process.cwd()，防止工作区同名二进制劫持', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-cwd-hijack-'))
  const prevCwd = process.cwd()
  try {
    const decoyName = process.platform === 'win32' ? 'pf-fake-tool.cmd' : 'pf-fake-tool'
    await writeFile(join(dir, decoyName), '@echo hijacked\r\n', 'utf8')
    process.chdir(dir)
    assert.equal(whichSync('pf-fake-tool'), undefined, '工作区里的同名文件绝不能被 whichSync 搜到')
  } finally {
    process.chdir(prevCwd)
    await rm(dir, { recursive: true, force: true })
  }
})

test('代码逃逸与未闭合引号与换行注入一律拒绝', () => {
  for (const bad of [
    'node -r ./evil.js -v',
    'node --require=./evil.js app.js',
    'node --import=data:text/javascript,alert(1) app.js',
    'python -m http.server 8000',
    'python -m runpy evil.py',
    'git -ccore.pager=evil log',
    'git --config-env=core.fsmonitor=EVIL status',
    'git --upload-pack=evil clone . out',
    'git -c alias.x=!evil x',
    'node -e "unclosed',
    'node -v\nrm -rf /',
  ]) {
    const denial = checkDenial(bad, allowed)
    assert.equal(denial.denied, true, `${bad} 必须被拒`)
  }
  assert.equal(checkDenial('python -m pytest tests/', allowed).denied, false)
})

test('resolveWindowsCommand 转义目标路径中的 % 并拦截含换行的参数', needWin, () => {
  const res = resolveWindowsCommand('C:\\100%safe\\tool.cmd', ['ok'])
  assert.equal(res.viaCmd, true)
  if (typeof res.cleanup === 'function') res.cleanup()
  const bad = resolveWindowsCommand('C:\\safe\\tool.cmd', ['line1\nline2'])
  assert.equal(bad.invalid, true)
})
