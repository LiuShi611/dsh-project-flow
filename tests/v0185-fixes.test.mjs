/**
 * 0.18.5：0.18.0 检测报告里核实属实的缺陷。
 *
 * 这一套盯三件最要紧的事：
 *   1. 复合命令只跑了前半段却记 PASS（A1）
 *   2. 项目名能写出 .project-flow 之外（A2）
 *   3. task.json 的 checks 写错被静默吞掉 / req 越界被吞（A3、A4）
 * 外加判词误伤（A5）、CLI 用法错误与退出码（A6–A8）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { sibling } from './paths.mjs'

const stamp = `?t=${Date.now()}`
const commandMod = await import(pathToFileURL(sibling('checks/command.mjs')).href + stamp)
const requirementMod = await import(pathToFileURL(sibling('checks/requirement.mjs')).href + stamp)
const utilMod = await import(pathToFileURL(sibling('shared/util.mjs')).href + stamp)
const verdictMod = await import(pathToFileURL(sibling('runner/verdict.mjs')).href + stamp)
const { checkDenial } = commandMod
const { buildCheckEntries } = requirementMod
const { stateDir, parseJsonBlock } = utilMod
const { parseVerdict } = verdictMod

const CLI = sibling('bin/flow.mjs')
const allowed = ['node', 'npm', 'pnpm', 'python', 'pytest', 'git', 'cargo', 'go', 'dotnet']

function runCli(args, cwd) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
    env: { ...process.env, CODEX_CLI_PATH: process.platform === 'win32' ? 'codex-stub.cmd' : 'codex-stub' },
  })
  return {
    code: result.status,
    out: String(result.stdout ?? ''),
    err: String(result.stderr ?? ''),
  }
}

function scratch(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'pf-185-'))
  try {
    return fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 })
  }
}

// ── A1 复合命令 ─────────────────────────────────────────────

test('A1 ★ 复合命令 / 重定向 / 命令替换一律拒绝，不再只看前半段', () => {
  for (const cmd of [
    'node ok.mjs && node fail.mjs',
    'node ok.mjs || node fail.mjs',
    'node ok.mjs | node fail.mjs',
    'node ok.mjs; node fail.mjs',
    'node ok.mjs > out.txt',
    'node ok.mjs < in.txt',
    'node $(whoami)',
    'node `whoami`',
    'node ok.mjs & node fail.mjs',
  ]) {
    const denial = checkDenial(cmd, allowed)
    assert.equal(denial.denied, true, `「${cmd}」还放行着：后半段不会执行，却可能记 PASS`)
    assert.match(denial.reason, /复合命令|重定向|命令替换/u, `理由没说清原因：${denial.reason}`)
  }
})

test('A1 引号内的 && | ; 是参数内容，不误伤', () => {
  const inside = checkDenial('node -e "console.log(1 && 2); process.exit(0)"', allowed)
  assert.equal(inside.denied, false, `引号里的元字符被误伤：${inside.reason}`)
  assert.equal(checkDenial('git log --format="a|b"', allowed).denied, false)
})

test('A1 普通命令照旧放行', () => {
  assert.equal(checkDenial('git --version', allowed).denied, false)
  assert.equal(checkDenial('node check.mjs', allowed).denied, false)
  assert.equal(checkDenial('npm test', allowed).denied, false)
})

// ── A2 项目名越界 ────────────────────────────────────────────

test('A2 ★ stateDir 拒绝目录穿越和带路径分隔符的项目名', () => {
  for (const bad of ['../../escaped', '..', '.', 'a/b', 'a\\b', 'C:evil', 'line\nbreak']) {
    assert.throws(() => stateDir('/tmp/pfprobe', bad), `「${bad}」该被拒`)
  }
  assert.equal(stateDir('/tmp/pfprobe', 'demo'), join('/tmp/pfprobe', '.project-flow', 'demo'))
})

test('A2 CLI：--project 带目录穿越时直接报用法错误，不写任何东西', () => {
  scratch(dir => {
    writeFileSync(join(dir, 'task.json'), JSON.stringify({ intent: 'x', requirements: ['r1'], checks: [] }), 'utf8')
    const r = runCli(['run', '--dry-run', '--project', '../../escaped'], dir)
    assert.equal(r.code, 2, `该 exit 2，实际 ${r.code}：${r.err}`)
    assert.match(r.err, /项目名/u)
  })
})

test('A2 CLI：report --project 带目录穿越也拒', () => {
  scratch(dir => {
    mkdirSync(join(dir, '.project-flow', 'demo'), { recursive: true })
    const r = runCli(['report', '--project', '../../escaped'], dir)
    assert.equal(r.code, 2, `该 exit 2，实际 ${r.code}：${r.err}`)
    assert.match(r.err, /项目名/u)
  })
})

// ── A3 / A4 checks 结构校验 ─────────────────────────────────

test('A3 ★ checks 写成对象（不是数组）直接报错，不再静默变成 0 条', () => {
  assert.throws(
    () => buildCheckEntries(['r1'], { req: 1, check: 'node a.mjs' }),
    /checks/u,
    'checks 不是数组却静默放过了',
  )
})

test('A4 ★ req 越界 / 不是正整数 / 重复 / check 空，一律报错', () => {
  for (const [label, bad] of [
    ['req: 0', [{ req: 0, check: 'node a.mjs' }]],
    ['req: 9', [{ req: 9, check: 'node a.mjs' }]],
    ['req: 1.5', [{ req: 1.5, check: 'node a.mjs' }]],
    ['req: "x"', [{ req: 'x', check: 'node a.mjs' }]],
    [
      '重复 req',
      [
        { req: 1, check: 'node a.mjs' },
        { req: 1, check: 'node b.mjs' },
      ],
    ],
    ['check 是空串', [{ req: 1, check: '   ' }]],
    ['check 不是字符串', [{ req: 1, check: 123 }]],
    ['项不是对象', ['node a.mjs']],
  ]) {
    assert.throws(() => buildCheckEntries(['r1', 'r2'], bad), `${label} 该报错`)
  }
  assert.equal(buildCheckEntries(['r1'], [{ req: 1, check: 'node a.mjs' }])[0].cmd, 'node a.mjs')
  assert.equal(buildCheckEntries(['r1'], undefined)[0].cmd, '')
})

test('A3 CLI：task.json 的 checks 写成对象时 dry-run 报错，不再 exit 0', () => {
  scratch(dir => {
    writeFileSync(
      join(dir, 'task.json'),
      JSON.stringify({ intent: 'x', requirements: ['r1'], checks: { req: 1, check: 'node a.mjs' } }),
      'utf8',
    )
    const r = runCli(['run', '--dry-run'], dir)
    assert.notEqual(r.code, 0, 'checks 写错还 exit 0')
    assert.match(r.err, /checks/u)
  })
})

test('A3 requirements 类型写错时点明类型，而不是说成「空的」', () => {
  scratch(dir => {
    writeFileSync(join(dir, 'task.json'), JSON.stringify({ intent: 'x', requirements: 'r1' }), 'utf8')
    const r = runCli(['run', '--dry-run'], dir)
    assert.equal(r.code, 1)
    assert.match(r.err, /requirements/u)
    assert.match(r.err, /数组/u)
    assert.doesNotMatch(r.err, /requirements 是空的/u)
  })
})

// ── A5 示例块误伤 ───────────────────────────────────────────

test('A5 ★ 结论块前面只是普通正文（带「模板」「Format check」）时不被当成示例丢掉', () => {
  const cases = [
    '检查项：命名、注释、模板一致性。全部通过。\n```json\n{"verdict":"PASS"}\n```',
    'Format check: biome reformatted 3 files.\n```json\n{"verdict":"PASS"}\n```',
  ]
  for (const text of cases) {
    assert.equal(parseVerdict(text), 'PASS', `真结论被当成示例丢掉了：${text}`)
    assert.equal(parseJsonBlock(text, 'verdict')?.verdict, 'PASS')
  }
})

test('A5 真正的示例块仍然不投票', () => {
  const example = ['输出格式参考：', '', '```json', JSON.stringify({ verdict: 'PASS' }), '```'].join('\n')
  assert.equal(parseJsonBlock(example, 'verdict'), undefined)
  const tailExample = [
    '核完了：FAIL。',
    '',
    '```json',
    JSON.stringify({ verdict: 'FAIL', reasons: ['真的没改'] }),
    '```',
    '',
    '下次输出按这个格式来：',
    '',
    '```json',
    JSON.stringify({ verdict: 'PASS', reasons: ['示例'] }),
    '```',
  ].join('\n')
  assert.equal(parseVerdict(tailExample), 'FAIL')
})

// ── A6 / A7 CLI 用法与分类 ──────────────────────────────────

test('A7 ★ 未知 flag 直接报用法错误 exit 2，带不带值都一样', () => {
  scratch(dir => {
    const withValue = runCli(['report', '--nosuchflag', 'x'], dir)
    assert.equal(withValue.code, 2, `该 exit 2，实际 ${withValue.code}：${withValue.err}`)
    assert.match(withValue.err, /不认识的选项|不认识的参数|未知/u)
    assert.match(withValue.err, /--nosuchflag/u)

    const noValue = runCli(['report', '--nosuchflag'], dir)
    assert.equal(noValue.code, 2, `该 exit 2，实际 ${noValue.code}：${noValue.err}`)

    const missingValue = runCli(['report', '--project'], dir)
    assert.equal(missingValue.code, 2, `--project 缺值该 exit 2，实际 ${missingValue.code}：${missingValue.err}`)
  })
})

test('A6 CLI：缺 intent 归到「任务书有问题」，并给下一步', () => {
  scratch(dir => {
    writeFileSync(join(dir, 'task.json'), JSON.stringify({ requirements: ['一条'] }), 'utf8')
    const r = runCli(['run', '--dry-run'], dir)
    assert.equal(r.code, 1)
    assert.match(r.err, /缺 intent/u)
    assert.match(r.err, /任务书/u)
    assert.match(r.err, /下一步/u)
  })
})

test('A6 兜底文案和默认输出一致：默认不打堆栈，就别说「把下面这段堆栈贴出来」', () => {
  scratch(dir => {
    // 任务书合法、依赖也能加载，但 cwd 不存在 → 走「工作目录不存在」的 exit 2；
    // 要走到 main 的 catch 兜底，用一个不存在的 --spec 触发? 那是显式处理分支。
    // 这里用 --json 当成未知选项会被 parseArgs 拦（exit 2）；要构造运行时兜底，
    // 直接断言 classifyError 的兜底文案本身不含「下面这段堆栈」。
    const source = readFileSync(new URL('../bin/flow.mjs', import.meta.url), 'utf8')
    assert.doesNotMatch(source, /把下面这段堆栈贴到 issues/u, '默认不打堆栈，提示里却让人贴「下面这段堆栈」')
    assert.match(source, /FLOW_DEBUG=1/u, '要告诉用户怎么拿到堆栈')
  })
})

// ── A8 report 退出码 ────────────────────────────────────────

function writeEvidence(dir, project, evidence) {
  const projectDir = join(dir, '.project-flow', project)
  mkdirSync(projectDir, { recursive: true })
  writeFileSync(join(projectDir, 'Completion_Evidence.json'), JSON.stringify(evidence), 'utf8')
}

test('A8 ★ report 在 test_failed 时退出码是 1，verified 时是 0', () => {
  scratch(dir => {
    writeEvidence(dir, 'failed', {
      project: 'failed',
      requirement_met: false,
      requirement_source: { ran: true, exit_code: 1, command: 'npm test' },
    })
    const failed = runCli(['report', '--project', 'failed'], dir)
    assert.equal(failed.code, 1, `test_failed 的 report 还 exit ${failed.code}`)
    assert.match(failed.out, /测试未通过/u)

    writeEvidence(dir, 'ok', {
      project: 'ok',
      requirement_met: true,
      requirement_source: { ran: true, exit_code: 0, command: 'npm test' },
    })
    const ok = runCli(['report', '--project', 'ok'], dir)
    assert.equal(ok.code, 0, `verified 的 report 该 exit 0，实际 ${ok.code}`)
  })
})
