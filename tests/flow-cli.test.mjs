/**
 * CLI 入口本身：doctor / init / run 的隔空行为。
 *
 * 不 import bin/flow.mjs——那是个脚本，import 一次就把 main() 跑了。
 * 全部用子进程调，看它吐什么、退出码是多少。这也更接近用户实际用法：
 * 用户遇到的每一个问题都是「命令跑完，屏幕上那几行是什么」。
 *
 * 这一套不调模型、不花钱。run 只测到 --dry-run 为止。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sibling } from './paths.mjs'

const CLI = sibling('bin/flow.mjs')

/**
 * 造一个假 codex 塞进 CODEX_CLI_PATH。
 *
 * CI 机器上没有 codex，但 `flow run` 会先找它。不给一个的话，所有走 run 的
 * 测试都会停在「找不到 codex」——那验的是环境，不是代码。
 *
 * `findCodexBinary` 只要求路径是个文件，dry-run 也不会执行它，所以空文件就够。
 * 名字特意不叫 `codex`，免得被 PATH 搜索之类的逻辑误认。
 */
function stubCodex(dir) {
  const name = process.platform === 'win32' ? 'codex-stub.cmd' : 'codex-stub'
  const path = join(dir, name)
  writeFileSync(path, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\nexit 0\n', 'utf8')
  return path
}

function run(args, cwd, env = {}) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 120000,
    windowsHide: true,
    env: { ...process.env, CODEX_CLI_PATH: stubCodex(cwd), ...env },
  })
  return {
    code: result.status,
    out: String(result.stdout ?? ''),
    err: String(result.stderr ?? ''),
    all: `${result.stdout ?? ''}${result.stderr ?? ''}`,
  }
}

function scratch(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'pf-cli-'))
  try {
    return fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 })
  }
}

function writeJson(dir, name, value) {
  const path = join(dir, name)
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  return path
}

// ── 用法与分发 ──────────────────────────────────────────

test('没有子命令：报用法，退出码 2', () => {
  scratch(dir => {
    const result = run([], dir)
    assert.equal(result.code, 2)
    // 三件事都得能看见，不然用户不知道从哪开始
    assert.match(result.out, /flow doctor/u)
    assert.match(result.out, /flow init/u)
    assert.match(result.out, /flow run/u)
  })
})

test('不认识的子命令：说清不认识，并列出可用的', () => {
  scratch(dir => {
    const result = run(['frobnicate'], dir)
    assert.equal(result.code, 2)
    assert.match(result.err, /不认识的子命令/u)
    assert.match(result.err, /doctor/u)
  })
})

// ── init ────────────────────────────────────────────────

test('init 写出来的任务书是合法 JSON，字段能直接喂给 run', () => {
  scratch(dir => {
    const result = run(['init'], dir)
    assert.equal(result.code, 0)
    const path = join(dir, 'task.json')
    assert.equal(existsSync(path), true)
    const spec = JSON.parse(readFileSync(path, 'utf8'))
    assert.equal(typeof spec.intent, 'string')
    assert.ok(Array.isArray(spec.requirements) && spec.requirements.length > 0)
    assert.ok(Array.isArray(spec.checks) && spec.checks.length > 0)
    // 每一条 check 都得指向一条真实存在的要求，否则模板本身就交不了差
    for (const item of spec.checks) {
      assert.ok(Number.isInteger(item.req))
      assert.ok(item.req >= 1 && item.req <= spec.requirements.length)
      assert.equal(typeof item.check, 'string')
    }
  })
})

test('init 不覆盖已有文件，除非加 --force', () => {
  scratch(dir => {
    writeFileSync(join(dir, 'task.json'), '{"intent":"我自己写的"}', 'utf8')
    const blocked = run(['init'], dir)
    assert.equal(blocked.code, 2)
    assert.match(blocked.err, /--force/u)
    // 原文件必须一个字都没动
    assert.match(readFileSync(join(dir, 'task.json'), 'utf8'), /我自己写的/u)

    const forced = run(['init', '--force'], dir)
    assert.equal(forced.code, 0)
    assert.doesNotMatch(readFileSync(join(dir, 'task.json'), 'utf8'), /我自己写的/u)
  })
})

// ── run 的前置检查 ──────────────────────────────────────

test('没有任务书时说清缺什么、下一步干什么', () => {
  scratch(dir => {
    const result = run(['run'], dir)
    assert.equal(result.code, 2)
    assert.match(result.err, /找不到任务书/u)
    assert.match(result.err, /flow init/u)
  })
})

test('任务书不是合法 JSON：翻成一句人话，还带下一步', () => {
  scratch(dir => {
    writeFileSync(join(dir, 'task.json'), '{ 这不是 JSON ', 'utf8')
    const result = run(['run'], dir)
    assert.equal(result.code, 1)
    assert.match(result.err, /不是合法 JSON/u)
    assert.match(result.err, /下一步/u)
    // 堆栈不该糊在默认输出里
    assert.doesNotMatch(result.err, /\n\s+at .+:\d+:\d+/u)
  })
})

test('任务书缺 intent：指出缺哪个字段', () => {
  scratch(dir => {
    writeJson(dir, 'task.json', { requirements: ['一条'], checks: [] })
    const result = run(['run'], dir)
    assert.equal(result.code, 1)
    assert.match(result.err, /缺 intent/u)
  })
})

test('requirements 是空的：说清为什么验收无从谈起', () => {
  scratch(dir => {
    writeJson(dir, 'task.json', { intent: '做点什么', requirements: [], checks: [] })
    const result = run(['run'], dir)
    assert.equal(result.code, 1)
    assert.match(result.err, /requirements 是空的/u)
  })
})

// 不再按「本机有没有 codex」跳过：run() 会注入一个假 codex。
// 以前这条在 CI 里 skip，等于「--dry-run 这条路从没在 Linux 上验过」。
test('--dry-run 只检查环境：不花钱、不起会话', () => {
  scratch(dir => {
    const result = run(['init'], dir)
    assert.equal(result.code, 0)
    // 0.16.2 起模板里那条是恒假占位（`throw new Error('ReplaceMe')`），
    // 直接 --dry-run 会被拦。要走到「环境没问题」，得先把占位换掉——这正是
    // 模板想要的引导。这里换一条同样必然通过、但**可证伪**的判据。
    const taskPath = join(dir, 'task.json')
    const task = JSON.parse(readFileSync(taskPath, 'utf8'))
    task.checks = [{ req: 1, check: 'node --test x.mjs', checkExit: 0 }, task.checks[1]]
    writeFileSync(taskPath, JSON.stringify(task, null, 2), 'utf8')

    const dry = run(['run', '--dry-run'], dir)
    assert.equal(dry.code, 0, dry.err)
    assert.match(dry.out, /没花钱/u)
    assert.match(dry.out, /要求 \d+ 条，有判据 \d+ 条/u)
  })
})

test('占位没换就 --dry-run：拦下来并说清该换成什么', () => {
  // 模板刚生成的状态。这条守的是「照着模板改一半就跑」那个最常见的失败，
  // 也是 0.16.1 之前最隐蔽的假通过入口。
  scratch(dir => {
    const result = run(['init'], dir)
    assert.equal(result.code, 0)
    const dry = run(['run', '--dry-run'], dir)
    assert.equal(dry.code, 2, '占位没换应该以用法错误退出')
    assert.match(dry.err, /占位/u)
    assert.match(dry.err, /换成/u, '要给出替换示例，不能只说一句「不行」')
  })
})

// ── doctor ──────────────────────────────────────────────

test('doctor 把每一项都报出来，缺什么指什么', () => {
  scratch(dir => {
    const result = run(['doctor', '--cwd', dir], dir)
    // 环境齐全给 0，有阻断项给 1；两种都算正常输出
    assert.ok(result.code === 0 || result.code === 1, `退出码 ${result.code}`)
    for (const label of ['Node', 'codex', '依赖', '工作目录可写', 'sandbox', 'DSH 配置']) {
      assert.match(result.out, new RegExp(label, 'u'))
    }
    assert.match(result.out, /结论：/u)
  })
})

test('doctor 在结论里给出下一步，而不是只列问题', () => {
  scratch(dir => {
    const result = run(['doctor', '--cwd', dir], dir)
    assert.match(result.out, /下一步/u)
  })
})

// ── report ──────────────────────────────────────────────
//
// 渲染逻辑本身在 report-render.test.mjs 里验；这里验的是「命令这条路」：
// 找不到项目说什么、格式写错怎么办、--out 真的落盘。

const EV = {
  schema_version: 2,
  project: 'demo',
  generated_at: '2026-12-06T00:00:00.000Z',
  requirement_met: false,
  requirement_source: { kind: 'external_test', ran: true, command: 'npm test', exit_code: 1, duration_ms: 10 },
  cost_incurred: { total_tokens: 100, estimated_usd: 0.001, estimated_cny: 0.007 },
  retry_count: { total: 0, reworks: 0 },
  files_modified: [],
  remaining_risks: [],
  context: { intent: '改一下', requirement_count: 1 },
  execution: { host: 'codex', mode: 'safe', usage: null },
}

function writeEvidence(dir, project, evidence) {
  const projectDir = join(dir, '.project-flow', project)
  mkdirSync(projectDir, { recursive: true })
  writeFileSync(join(projectDir, 'Completion_Evidence.json'), JSON.stringify(evidence, null, 2), 'utf8')
}

test('report：没有 .project-flow 时说清要指定哪个项目', () => {
  scratch(dir => {
    const result = run(['report'], dir)
    assert.equal(result.code, 2)
    assert.match(result.err, /--project/u)
  })
})

test('report：默认输出 markdown，结论在第一行（test_failed → 退出码 1）', () => {
  scratch(dir => {
    writeEvidence(dir, 'demo', EV)
    const result = run(['report', '--project', 'demo'], dir)
    // EV 是 test_failed：0.18.5 起 report 按结论给退出码（A8），不再恒 0
    assert.equal(result.code, 1)
    assert.match(result.out, /^# 交付报告：demo/mu)
    assert.match(result.out, /测试未通过/u)
  })
})

test('report --format json 吐的就是证据包本身（test_failed → 退出码 1）', () => {
  scratch(dir => {
    writeEvidence(dir, 'demo', EV)
    const result = run(['report', '--project', 'demo', '--format', 'json'], dir)
    assert.equal(result.code, 1)
    const parsed = JSON.parse(result.out)
    assert.equal(parsed.project, 'demo')
    assert.equal(parsed.requirement_met, false)
  })
})

test('report --format html --out 真的落盘（test_failed → 退出码 1）', () => {
  scratch(dir => {
    writeEvidence(dir, 'demo', EV)
    const result = run(['report', '--project', 'demo', '--format', 'html', '--out', 'r.html'], dir)
    assert.equal(result.code, 1)
    const html = readFileSync(join(dir, 'r.html'), 'utf8')
    assert.match(html, /^<!doctype html>/u)
    assert.match(result.out, /写好了/u)
  })
})

test('report：结论 verified 时退出码 0（不是一律 1）', () => {
  scratch(dir => {
    writeEvidence(dir, 'demo', {
      ...EV,
      requirement_met: true,
      requirement_source: { ...EV.requirement_source, exit_code: 0 },
    })
    const result = run(['report', '--project', 'demo'], dir)
    assert.equal(result.code, 0, `verified 的 report 该 exit 0：${result.err}`)
  })
})

test('report：有多个项目又没指定时报错，并把名字列出来', () => {
  scratch(dir => {
    writeEvidence(dir, 'aaa', EV)
    writeEvidence(dir, 'bbb', EV)
    const result = run(['report'], dir)
    assert.equal(result.code, 2)
    assert.match(result.err, /aaa/u)
    assert.match(result.err, /bbb/u)
  })
})

test('report：项目还没证据包时说清证据包什么时候才生成', () => {
  scratch(dir => {
    mkdirSync(join(dir, '.project-flow', 'empty'), { recursive: true })
    const result = run(['report', '--project', 'empty'], dir)
    assert.equal(result.code, 2)
    assert.match(result.err, /质检通过之后/u)
  })
})

test('report：不认识的格式当场拒，别默默输出别的', () => {
  scratch(dir => {
    writeEvidence(dir, 'demo', EV)
    const result = run(['report', '--project', 'demo', '--format', 'pdf'], dir)
    assert.equal(result.code, 2)
    // 0.16.2 起格式校验统一走 validateArgs，措辞变成「--format 只认 …」。
    // 断言只认「点到了 --format」和「列出了可用值」这两件事，不绑死整句——
    // 那两句换个顺序或加个词就让测试红，而红的原因跟行为无关。
    assert.match(result.err, /--format/u)
    assert.match(result.err, /md|html|json/iu)
  })
})

// ── 判据覆盖预检 ────────────────────────────────────────
//
// 三条要求只写一条判据，以前要跑到第 4 阶才说「第 3 条判不了」——那时前三阶
// 的钱已经花了。现在起子会话之前就拦。

test('判据没覆盖全：起子会话之前就拒，并把缺的列出来', () => {
  scratch(dir => {
    writeJson(dir, 'task.json', {
      intent: '改个接口',
      requirements: ['返回 JSON', '状态码 200', '不引入依赖'],
      checks: [{ req: 1, check: 'git --version', checkExit: 0 }],
    })
    const result = run(['run', '--dry-run'], dir)
    assert.equal(result.code, 2)
    assert.match(result.err, /第 2 条：状态码 200/u)
    assert.match(result.err, /第 3 条：不引入依赖/u)
    // 得给出路，不能只说不行
    assert.match(result.err, /--allow-unverified/u)
    assert.match(result.err, /check: 命令/u)
  })
})

// 0.14.4 起「一条 check 都没有」本身就放行了，`--allow-unverified` 不再是放行的
// 前提条件，只是把这件事说得更明确。所以这里验的是「话必须说清楚」，不是「必须
// 加参数才让跑」——加不加都跑，但都得告诉用户这次没验。
test('一条判据都没有就放行，但必须明说这次没验', () => {
  scratch(dir => {
    writeJson(dir, 'task.json', {
      intent: '写份文档',
      requirements: ['文档读得通', '没有错别字'],
      checks: [],
    })
    const result = run(['run', '--dry-run', '--allow-unverified'], dir)
    assert.equal(result.code, 0)
    assert.match(result.out, /一条 check 都没写|没写 check/u)
    assert.match(result.out, /未验证|没验/u)
    assert.match(result.out, /passed_unverified/u)
  })
})

test('判据写全了就正常放行', () => {
  scratch(dir => {
    writeJson(dir, 'task.json', {
      intent: '改个接口',
      requirements: ['返回 JSON', '状态码 200'],
      checks: [
        { req: 1, check: 'git --version', checkExit: 0 },
        { req: 2, check: 'git --version', checkExit: 0 },
      ],
    })
    const result = run(['run', '--dry-run'], dir)
    assert.equal(result.code, 0)
    assert.match(result.out, /有判据 2 条/u)
  })
})

test('判据写在 requirements 行里也算数', () => {
  scratch(dir => {
    writeJson(dir, 'task.json', {
      intent: '改个接口',
      requirements: ['返回 JSON || check: git --version'],
      checks: [],
    })
    const result = run(['run', '--dry-run'], dir)
    assert.equal(result.code, 0, result.err)
    assert.match(result.out, /有判据 1 条/u)
  })
})
