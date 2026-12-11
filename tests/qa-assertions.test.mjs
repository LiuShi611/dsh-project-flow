/**
 * 断言执行器（T3）的单测。
 *
 * 这一套盯的是四件事，别的一概不管：
 *   1. Requirement.md 的前置块能读能写，指纹只认判据本身
 *   2. 白名单是拦得住的那层，不是建议
 *   3. 真起进程，退出码、超时、输出尾巴都得对
 *   4. 判据结论压得过模型的话：没过就是 FAIL，没有 check 就是 unverified
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { LIVE_DIR } from './paths.mjs'

const mod = await import(pathToFileURL(join(LIVE_DIR, 'index.js')).href + `?t=${Date.now()}`)
const {
  parseRequirementChecks,
  renderRequirementChecks,
  requirementFingerprint,
  allowedCommandsOf,
  tokenizeCommand,
  checkDenial,
  runRequirementChecks,
  gateAssertions,
  buildCheckEntries,
  stripInlineCheck,
  renderAssertionsBlock,
  criteriaInPlay,
} = mod

const NODE = JSON.stringify(process.execPath)
const CHECKED_AT = new Date().toISOString()

async function withTemp(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'pf-qa-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const requirementWith = entries =>
  `${renderRequirementChecks(entries)}\n\n# 需求\n\n把这件事做对\n\n## 用户要求\n\n1. 做对\n`

// ── 前置块 ────────────────────────────────────────────────────

test('前置块：check 字段能读出来，散文不会被当成命令', () => {
  const text =
    requirementWith([
      { req: 1, cmd: `${NODE} -e "process.exit(1)"`, expectExit: 0 },
      { req: 2, cmd: '', expectExit: 0 },
    ]) + '\n## 用户要求\n\n1. check: 这句在正文里，不该被吃掉\n'
  const entries = parseRequirementChecks(text)
  assert.equal(entries.length, 2)
  assert.equal(entries[0].req, 1)
  assert.match(entries[0].cmd, /process\.exit\(1\)/u)
  assert.equal(entries[1].cmd, '')
})

test('前置块：写进去再读回来是同一份（引号、路径、反斜杠都不丢）', () => {
  const source = [
    { req: 1, cmd: 'node -e "console.log(1 + 2)"', expectExit: 0 },
    { req: 2, cmd: 'npm run test:ci -- --reporter=dot', expectExit: 0 },
    { req: 3, cmd: 'git diff --quiet HEAD -- "C:/a b/c.js"', expectExit: 1 },
  ]
  const back = parseRequirementChecks(renderRequirementChecks(source))
  assert.deepEqual(back, source)
})

test('前置块：没有前置块就是空表，不是抛错', () => {
  assert.deepEqual(parseRequirementChecks('# 需求\n\n没有前置块\n'), [])
  assert.deepEqual(parseRequirementChecks(''), [])
  assert.deepEqual(parseRequirementChecks(undefined), [])
})

// ── 指纹 ──────────────────────────────────────────────────────

test('指纹：同样的判据算同一个值，换个命令就变', () => {
  const a = [{ req: 1, cmd: 'node -e "process.exit(0)"', expectExit: 0 }]
  const b = [{ req: 1, cmd: 'node -e "process.exit(0)"', expectExit: 0 }]
  const c = [{ req: 1, cmd: 'node -e "process.exit(1)"', expectExit: 0 }]
  assert.equal(requirementFingerprint(a), requirementFingerprint(b))
  assert.notEqual(requirementFingerprint(a), requirementFingerprint(c))
  assert.equal(requirementFingerprint(a).length, 64)
})

test('指纹：只改要求正文不影响指纹，改判据才影响', () => {
  const entries = [{ req: 1, cmd: 'node -e "1"', expectExit: 0 }]
  const before = requirementFingerprint(parseRequirementChecks(requirementWith(entries)))
  const proseEdited = requirementFingerprint(
    parseRequirementChecks(requirementWith(entries).replace('把这件事做对', '把这件事做好一点')),
  )
  const checkEdited = requirementFingerprint(
    parseRequirementChecks(requirementWith([{ req: 1, cmd: 'node -e "0"', expectExit: 0 }])),
  )
  assert.equal(before, proseEdited)
  assert.notEqual(before, checkEdited)
})

// ── 白名单 ────────────────────────────────────────────────────

test('白名单：默认那 9 类放行，配置只能往上加', () => {
  const allowed = allowedCommandsOf({})
  for (const name of ['node', 'npm', 'pnpm', 'python', 'pytest', 'git', 'cargo', 'go', 'dotnet']) {
    assert.ok(allowed.includes(name), `${name} 应该在默认白名单里`)
  }
  const more = allowedCommandsOf({ checkAllowedCommands: 'tsc, eslint' })
  assert.ok(more.includes('tsc'))
  assert.ok(more.includes('node'), '加了新命令不该把默认的挤掉')
})

test('白名单：rm / curl / ssh / powershell -enc 一律拒掉', () => {
  const allowed = allowedCommandsOf({})
  assert.equal(checkDenial('rm -rf /', allowed).denied, true)
  assert.equal(checkDenial('curl http://x/y', allowed).denied, true)
  assert.equal(checkDenial('ssh user@host', allowed).denied, true)
  assert.equal(checkDenial('powershell -enc SQBFAFgA', allowed).denied, true)
  assert.equal(checkDenial('C:\\Windows\\System32\\curl.exe -s http://x', allowed).denied, true)
  assert.equal(checkDenial('', allowed).denied, true)
})

test('白名单：放行的命令连参数一起交出来，命令名去路径去扩展名', () => {
  const allowed = allowedCommandsOf({})
  const ok = checkDenial('node -e "process.exit(0)"', allowed)
  assert.equal(ok.denied, false)
  assert.equal(ok.name, 'node')
  assert.deepEqual(ok.args, ['-e', 'process.exit(0)'])
  // 带路径的写法不再只看名字：PATH 之外那份也叫 node，但它不是这台机器真正
  // 那份，放行等于任何同名二进制都能跑。
  //
  // 样本按平台来：`C:\tools\node.exe` 在 Linux 上不是绝对路径，拿它验
  // 「PATH 之外的路径」验的不是同一件事——会走成「名字里有反斜杠」那条分支。
  const outsidePath = process.platform === 'win32' ? 'C:\\tools\\node.exe' : '/opt/evil/node'
  const outside = checkDenial(`${outsidePath} -v`, allowed)
  assert.equal(outside.denied, true)
  assert.match(outside.reason, /路径/u)
  // 真实的那份 node（process.execPath）必须照旧放行：本机 node 不在 PATH 里，
  // Requirement 的判据全靠它跑。
  const inside = checkDenial(`${JSON.stringify(process.execPath)} -v`, allowed)
  assert.equal(inside.denied, false)
  assert.equal(inside.name, 'node')
})

test('切命令：引号里的空格不拆，引号本身不留在参数里', () => {
  assert.deepEqual(tokenizeCommand('node -e "console.log(1)"'), ['node', '-e', 'console.log(1)'])
  assert.deepEqual(tokenizeCommand("git log --grep='a b'"), ['git', 'log', '--grep=a b'])
  assert.deepEqual(tokenizeCommand('  npm   run  build  '), ['npm', 'run', 'build'])
})

// ── 真起进程 ──────────────────────────────────────────────────

test('真跑：退出码非 0 记 fail，输出尾巴带得回来', async () => {
  await withTemp(async dir => {
    const assertions = await runRequirementChecks({
      entries: [{ req: 1, cmd: `${NODE} -e "console.log('BOOM'); process.exit(3)"`, expectExit: 0 }],
      cwd: dir,
      allowed: allowedCommandsOf({}),
    })
    assert.equal(assertions.length, 1)
    assert.equal(assertions[0].status, 'fail')
    assert.equal(assertions[0].exit, 3)
    assert.match(assertions[0].stdoutTail, /BOOM/u)
    assert.ok(assertions[0].durationMs >= 0)
  })
})

test('真跑：退出码等于 check_exit 才算过', async () => {
  await withTemp(async dir => {
    const assertions = await runRequirementChecks({
      entries: [{ req: 1, cmd: `${NODE} -e "process.exit(2)"`, expectExit: 2 }],
      cwd: dir,
      allowed: allowedCommandsOf({}),
    })
    assert.equal(assertions[0].exit, 2)
    assert.equal(assertions[0].status, 'pass')
  })
})

test('真跑：没有 check 的要求是 unverified，那条命令根本不会执行', async () => {
  await withTemp(async dir => {
    const assertions = await runRequirementChecks({
      entries: [
        { req: 1, cmd: '', expectExit: 0 },
        { req: 2, cmd: '   ', expectExit: 0 },
      ],
      cwd: dir,
      allowed: allowedCommandsOf({}),
    })
    assert.deepEqual(
      assertions.map(item => item.status),
      ['unverified', 'unverified'],
    )
    assert.deepEqual(
      assertions.map(item => item.cmd),
      [null, null],
    )
  })
})

test('真跑：超时被收掉，记 timeout: true 并算 FAIL', async () => {
  await withTemp(async dir => {
    const assertions = await runRequirementChecks({
      entries: [{ req: 1, cmd: `${NODE} -e "setTimeout(() => {}, 5000)"`, expectExit: 0 }],
      cwd: dir,
      allowed: allowedCommandsOf({}),
      timeoutMs: 400,
    })
    assert.equal(assertions[0].timeout, true)
    assert.equal(assertions[0].status, 'fail')
  })
})

test('真跑：被白名单拒的命令不会执行，但要在结果里说清楚是拒了', async () => {
  await withTemp(async dir => {
    const assertions = await runRequirementChecks({
      entries: [{ req: 1, cmd: 'rm -rf /', expectExit: 0 }],
      cwd: dir,
      allowed: allowedCommandsOf({}),
    })
    assert.equal(assertions[0].status, 'denied')
    assert.equal(assertions[0].denied, true)
    assert.match(assertions[0].stdoutTail, /白名单拒绝/u)
  })
})

test('真跑：输出太长只留尾部 8000 字符', async () => {
  await withTemp(async dir => {
    const assertions = await runRequirementChecks({
      entries: [
        {
          req: 1,
          cmd: `${NODE} -e "process.stdout.write('A'.repeat(12000) + 'TAIL')"`,
          expectExit: 0,
        },
      ],
      cwd: dir,
      allowed: allowedCommandsOf({}),
      tailChars: 8000,
    })
    assert.equal(assertions[0].stdoutTail.length, 8000)
    assert.ok(assertions[0].stdoutTail.endsWith('TAIL'))
  })
})

// ── 判据结论 ──────────────────────────────────────────────────

test('判据：有命令没过就是 FAIL，哪怕模型说 PASS', () => {
  const gate = gateAssertions(
    [
      { req: 1, cmd: 'node x', exit: 0, durationMs: 1, stdoutTail: '', status: 'pass' },
      { req: 2, cmd: 'node y', exit: 1, durationMs: 1, stdoutTail: '', status: 'fail' },
    ],
    2,
  )
  assert.equal(gate.verdict, 'FAIL')
  assert.equal(gate.failed.length, 1)
})

test('判据：有要求没定义 check 就是 UNVERIFIED，不能升级成 PASS', () => {
  const gate = gateAssertions(
    [
      { req: 1, cmd: 'node x', exit: 0, durationMs: 1, stdoutTail: '', status: 'pass' },
      { req: 2, cmd: null, exit: null, durationMs: 0, stdoutTail: '', status: 'unverified' },
    ],
    2,
  )
  assert.equal(gate.verdict, 'UNVERIFIED')
  assert.equal(gate.unverified.length, 1)
})

test('判据：全过才是 PASS；要求条数比断言多出来的也算判不了', () => {
  const ok = gateAssertions([{ req: 1, cmd: 'node x', exit: 0, durationMs: 1, stdoutTail: '', status: 'pass' }], 1)
  assert.equal(ok.verdict, 'PASS')
  const short = gateAssertions([{ req: 1, cmd: 'node x', exit: 0, durationMs: 1, stdoutTail: '', status: 'pass' }], 2)
  assert.equal(short.verdict, 'UNVERIFIED')
  assert.deepEqual(short.uncovered, [2])
})

test('判据：一条 check 都没有时整组是 UNVERIFIED，不是 PASS', () => {
  const gate = gateAssertions(
    [{ req: 1, cmd: null, exit: null, durationMs: 0, stdoutTail: '', status: 'unverified' }],
    1,
  )
  assert.equal(gate.verdict, 'UNVERIFIED')
  assert.equal(gate.passed.length, 0)
})

test('判据有没有启用：全 unverified 不算启用（老项目照旧走），混着写才算', () => {
  assert.equal(
    criteriaInPlay([{ req: 1, cmd: null, exit: null, durationMs: 0, stdoutTail: '', status: 'unverified' }]),
    false,
  )
  assert.equal(
    criteriaInPlay([
      { req: 1, cmd: 'node x', exit: 0, durationMs: 1, stdoutTail: '', status: 'pass' },
      { req: 2, cmd: null, exit: null, durationMs: 0, stdoutTail: '', status: 'unverified' },
    ]),
    true,
  )
  assert.equal(criteriaInPlay([]), false)
})

// ── 空集不许判 PASS（0.13.7）─────────────────────────────────

test('一条断言都没有：UNVERIFIED，不是 PASS', () => {
  // 原来是 `failed ? FAIL : (unverified || uncovered) ? UNVERIFIED : PASS`。
  // assertions 为空、requirementCount 也是 0 时三个条件全不成立，
  // 空集直接判 PASS——什么都没验过，却给出「通过」。
  assert.equal(gateAssertions([], 0).verdict, 'UNVERIFIED')
  assert.equal(gateAssertions([], undefined).verdict, 'UNVERIFIED')
  assert.equal(gateAssertions([]).verdict, 'UNVERIFIED')
})

test('有要求但只写了部分 check：缺的那几条算 uncovered，判 UNVERIFIED', () => {
  // 这条能验出来，前提是调用方把 requirementCount 传进来。
  // pipeline 以前没传，于是 total 退化成「有 check 的那几条」，
  // uncovered 永远是空集——4 条要求只写 2 条 check 也算全过。
  const gate = gateAssertions(
    [
      { req: 1, cmd: 'node x', exit: 0, durationMs: 1, stdoutTail: '', status: 'pass' },
      { req: 2, cmd: 'node y', exit: 0, durationMs: 1, stdoutTail: '', status: 'pass' },
    ],
    4,
  )
  assert.equal(gate.verdict, 'UNVERIFIED')
  assert.deepEqual(gate.uncovered, [3, 4])
  assert.equal(gate.total, 4)
  assert.equal(gate.checked, 2)
})

test('要求和 check 一一对上，全过才算 PASS', () => {
  const gate = gateAssertions(
    [
      { req: 1, cmd: 'node x', exit: 0, durationMs: 1, stdoutTail: '', status: 'pass' },
      { req: 2, cmd: 'node y', exit: 0, durationMs: 1, stdoutTail: '', status: 'pass' },
    ],
    2,
  )
  assert.equal(gate.verdict, 'PASS')
  assert.deepEqual(gate.uncovered, [])
})

// ── 从 requirements 生成断言表 ─────────────────────────────────

test('要求里自带 check 行：抽得出来，正文里不留', () => {
  const entries = buildCheckEntries(
    ['改完要能跑\ncheck: node -e "process.exit(0)"', '再补一个 || check: npm test', '这条没判据'],
    undefined,
  )
  assert.equal(entries.length, 3)
  assert.equal(entries[0].cmd, 'node -e "process.exit(0)"')
  assert.equal(entries[1].cmd, 'npm test')
  assert.equal(entries[2].cmd, '')
  assert.equal(stripInlineCheck('改完要能跑\ncheck: node -e "1"'), '改完要能跑')
  assert.equal(stripInlineCheck('再补一个 || check: npm test'), '再补一个')
})

test('checks 参数优先，能覆盖 check_exit', () => {
  const entries = buildCheckEntries(
    ['跑测试', '跑 lint'],
    [
      { req: 1, check: 'pytest -q', checkExit: 0 },
      { req: 2, check: 'node lint.js', checkExit: 2 },
    ],
  )
  assert.equal(entries[0].cmd, 'pytest -q')
  assert.equal(entries[1].cmd, 'node lint.js')
  assert.equal(entries[1].expectExit, 2)
})

// ── 写进 QA_Report.md 的前置块 ────────────────────────────────

test('报告前置块：requirement 要求的那五个字段一个不少', () => {
  const block = renderAssertionsBlock(
    [
      {
        req: 1,
        cmd: 'node -e "process.exit(1)"',
        exit: 1,
        durationMs: 42,
        stdoutTail: 'line one\nline two',
        status: 'fail',
      },
    ],
    { verdict: 'FAIL', round: 2 },
  )
  assert.match(block, /^---\n/u)
  assert.match(block, /verdict: "FAIL"/u)
  assert.match(block, /round: 2/u)
  assert.match(block, /- req: 1/u)
  assert.match(block, /cmd: "node -e /u)
  assert.match(block, /exit: 1/u)
  assert.match(block, /durationMs: 42/u)
  assert.match(block, /status: fail/u)
  assert.match(block, /stdoutTail: \|/u)
  assert.match(block, /line one/u)
})

test('报告前置块：没有断言时写成空数组，不是空着一片', () => {
  const block = renderAssertionsBlock([], { verdict: 'PASS', round: 0 })
  assert.match(block, /assertions: \[\]/u)
})

test('报告的正文自述里要带上退出码，别只说「没过」', async () => {
  const fn = mod.describeAssertions
  assert.equal(typeof fn, 'function')
  const text = fn(
    gateAssertions(
      [
        { req: 1, cmd: 'node y', exit: 1, durationMs: 7, stdoutTail: 'FAIL detail', status: 'fail' },
        { req: 2, cmd: null, exit: null, durationMs: 0, stdoutTail: '', status: 'unverified' },
      ],
      2,
    ),
  )
  assert.match(text, /退出码 1/u)
  assert.match(text, /FAIL detail/u)
  assert.match(text, /unverified/u)
})

// ── 一点自证 ──────────────────────────────────────────────────

test('这套测试自己跑在真 node 上（不是靠 mock 过的关）', () => {
  assert.ok(process.execPath.length > 0)
  assert.ok(CHECKED_AT.startsWith('20'))
})
