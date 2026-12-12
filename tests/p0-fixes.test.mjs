/**
 * 0.16.2 的四条 P0 回归。
 *
 * 这四条的共同点是「命令被接受了，后果在很远的地方才现形」：
 *
 *   ① `flow init` 生成一条恒真判据（`node -e "process.exit(0)"`），
 *      用户照着填完跑一轮，第 1 条要求拿到的 PASS 是命令自带的。
 *   ② 四个命令行参数列了允许值却从不校验：`--sandbox banana` 原样递给 codex、
 *      `--max-rework -1` 让返工上限变成负数、`--lang en` 在 run 上完全没被读。
 *   ③ README / SECURITY 说「不起外部请求、不上传代码」，而子会话把文件内容
 *      发给模型服务、aestheticSearch 会提示模型用 web_search。
 *   ④ package.json 暴露 check:arch / check:pack，包里却没有这两个脚本；
 *      文档提到 `prepare`，package.json 里从来没有过。
 *
 * 每条都用「行为断言」而不是「源码里有这句话」：跑真的 CLI、读真的
 * package.json、对真的包内容。源码正则那种断言改个变量名就失效，而失效之后
 * 测试还是绿的——那是最糟的一种。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LIVE_DIR } from './paths.mjs'
import { tautologyVerdict } from '../checks/tautology.mjs'

const CLI = join(LIVE_DIR, 'bin', 'flow.mjs')

function runCli(args, cwd) {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', windowsHide: true })
  return { code: r.status ?? -1, out: r.stdout ?? '', err: r.stderr ?? '' }
}

/** 一次性临时目录。 */
function tmpDir(tag) {
  return mkdtempSync(join(tmpdir(), `pf-p0-${tag}-`))
}

// ── ① flow init 不许生成恒真判据 ────────────────────────────

test('flow init 写出来的每条判据都不是恒真的', () => {
  const dir = tmpDir('init')
  try {
    const r = runCli(['init', '--out', 'task.json'], dir)
    assert.equal(r.code, 0, `init 失败了：${r.err}`)
    const spec = JSON.parse(readFileSync(join(dir, 'task.json'), 'utf8'))
    assert.ok(Array.isArray(spec.checks) && spec.checks.length > 0, '模板里应该带判据')
    for (const item of spec.checks) {
      const verdict = tautologyVerdict(item.check)
      assert.equal(
        verdict.tautology,
        false,
        `模板里的第 ${item.req} 条是恒真判据（${item.check}）：${verdict.why}——` +
          '用户照着填完直接跑，这条要求拿到的 PASS 是命令自带的',
      )
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('模板里的占位判据是恒假的（跑起来一定非 0），不是恒真', () => {
  // 占位写成「必然失败」而不是删掉：删掉会退化成「这条没判据」，
  // 从「假通过」变成「未验证」是好转，但没告诉用户这里该填东西。
  const dir = tmpDir('initfail')
  try {
    runCli(['init', '--out', 'task.json'], dir)
    const spec = JSON.parse(readFileSync(join(dir, 'task.json'), 'utf8'))
    const first = spec.checks[0]
    const r = spawnSync(process.execPath, ['-e', /"(.*)"/u.exec(first.check)?.[1] ?? ''], {
      cwd: dir,
      encoding: 'utf8',
      windowsHide: true,
    })
    assert.notEqual(r.status, 0, `占位判据应该必然失败，实际退出 ${r.status}：${first.check}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('占位没换就 run，起子会话之前就被拦下并说清该换成什么', () => {
  const dir = tmpDir('placeholder')
  try {
    runCli(['init', '--out', 'task.json'], dir)
    const r = runCli(['run', '--dry-run'], dir)
    assert.equal(r.code, 2, `应该以用法错误退出，实际 ${r.code}`)
    assert.match(r.err, /占位/u, '要说清这是占位没换')
    // 光拦不够，得给一条能照着做的路
    assert.match(r.err, /curl|node -e|npm test/u, '要给出替换示例')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('自己写了恒真判据，run 也拦（`true` / `node -e "process.exit(0)"`）', () => {
  const cases = ['true', 'node -e "process.exit(0)"', 'echo ok', 'npx --yes true']
  for (const check of cases) {
    const dir = tmpDir('taut')
    try {
      writeFileSync(
        join(dir, 'task.json'),
        JSON.stringify({ intent: '随便做点什么', requirements: ['某件事做成了'], checks: [{ req: 1, check }] }),
      )
      const r = runCli(['run', '--dry-run'], dir)
      assert.equal(r.code, 2, `「${check}」是恒真判据，应该被拦，实际退出 ${r.code}`)
      assert.match(r.err, /恒真|说明不了/u, `「${check}」被拦时要说明原因：${r.err}`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('真判据不会被误拦（拿不准的脚本、真测试、真断言）', () => {
  const cases = ['npm test', 'node --test x.mjs', 'node check.mjs', 'grep -q ok out.txt']
  for (const check of cases) {
    const dir = tmpDir('ok')
    try {
      writeFileSync(
        join(dir, 'task.json'),
        JSON.stringify({ intent: '随便做点什么', requirements: ['某件事做成了'], checks: [{ req: 1, check }] }),
      )
      const r = runCli(['run', '--dry-run'], dir)
      // 拦不拦是这道闸的事；这一条只验「不是被恒真那道闸拦的」
      const blockedByTautology = /恒真/u.test(r.err)
      assert.equal(blockedByTautology, false, `「${check}」是真判据，被恒真闸误拦了：${r.err}`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('恒假判据不算恒真——一定失败的命令不会骗人', () => {
  // 这条边界踩过：第一版把 `node -e "process.exit(1)"` 也判成恒真，
  // 于是「先写一条一定失败的判据占位」这个正当写法被禁掉了。
  //
  // 两者的区别对用户是有意义的：
  //   恒真（退 0）→ 给出假通过，要拦；
  //   恒假（退非 0）→ 一定红，用户看得见，不会骗人。
  for (const check of ['node -e "process.exit(1)"', 'exit 1', 'node -e "process.exit(1)"']) {
    const dir = tmpDir('falsey')
    try {
      writeFileSync(
        join(dir, 'task.json'),
        JSON.stringify({ intent: '随便做点什么', requirements: ['某件事做成了'], checks: [{ req: 1, check }] }),
      )
      const r = runCli(['run', '--dry-run'], dir)
      assert.equal(/恒真/u.test(r.err), false, `「${check}」是恒假不是恒真，不该被这道闸拦：${r.err}`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('`if (x) process.exit(1)` 这类条件退出码是真判据', () => {
  // 判定器先剥 process.exit(N) 再看剩下什么。剩下 `if (...)` 和比较，
  // 说明它有退 1 的世界——那是判据，不是恒真。
  const cmd = "node -e \"const r=require('./out.json'); if(r.status!=='ok') process.exit(1)\""
  const verdict = tautologyVerdict(cmd)
  assert.equal(verdict.tautology, false, `条件退出码被判成恒真了：${verdict.why}`)
})

test('可执行文件路径带引号时，别把路径当内联代码', () => {
  // 真实命令长这样：`"C:\…\node.exe" -e "process.exit(1)"`。
  // 第一版把所有引号段都拼起来当「内联代码」，于是 node 的路径成了「代码」，
  // 被判成「没有任何断言」→ 恒真。整条合法判据被拦，理由还读不通
  // （引号里那段明明是文件路径）。只收 `-e` 后面那一组才对。
  const withPath = `"${process.execPath}" -e "process.exit(1)"`
  assert.equal(tautologyVerdict(withPath).tautology, false, '带引号路径的 exit(1) 被误判成恒真')

  const withPathTrue = `"${process.execPath}" -e "process.exit(0)"`
  assert.equal(tautologyVerdict(withPathTrue).tautology, true, '带引号路径的 exit(0) 应该仍判恒真')

  // 真读文件再判断的判据，也一样不该被路径干扰
  const real = `"${process.execPath}" -e "const t=require('fs').readFileSync('src.txt','utf8'); if(!t.includes('world')) process.exit(1)"`
  assert.equal(tautologyVerdict(real).tautology, false, '带路径的真判据被误判成恒真')
})

// ── ② 命令行参数：枚举和数字直接报错，不静默回退 ────────────

test('--sandbox 只认三个值，乱给当场报错', () => {
  const dir = tmpDir('sandbox')
  try {
    const bad = runCli(['run', '--sandbox', 'banana'], dir)
    assert.equal(bad.code, 2, `--sandbox banana 应该被拒，实际 ${bad.code}`)
    assert.match(bad.err, /--sandbox/u)
    assert.match(bad.err, /read-only|workspace-write|danger-full-access/u, '要说清允许哪些值')

    // 三个合法值不该被参数校验拦掉（会因为没有 task.json 停，但那不是参数错）
    for (const ok of ['read-only', 'workspace-write', 'danger-full-access']) {
      const r = runCli(['run', '--sandbox', ok, '--dry-run'], dir)
      assert.equal(/参数有问题/u.test(r.err), false, `合法值 ${ok} 被参数校验拦了：${r.err}`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('--max-rework 负数和非数字都拒', () => {
  const dir = tmpDir('rework')
  try {
    for (const bad of ['-1', 'abc', '1.5']) {
      const r = runCli(['run', '--max-rework', bad, '--dry-run'], dir)
      assert.equal(r.code, 2, `--max-rework ${bad} 应该被拒，实际 ${r.code}`)
      assert.match(r.err, /--max-rework/u)
    }
    // 0 是合法的（表示不限/不返工，由别处解释），不该在参数层被拒
    const zero = runCli(['run', '--max-rework', '0', '--dry-run'], dir)
    assert.equal(/参数有问题/u.test(zero.err), false, `--max-rework 0 被参数校验拦了：${zero.err}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('--lang 只认 zh-CN / en，写错当场报错（不是静默退回中文）', () => {
  const dir = tmpDir('lang')
  try {
    for (const bad of ['eng', 'zh', 'fr', 'EN-US']) {
      const r = runCli(['report', '--lang', bad], dir)
      assert.equal(r.code, 2, `--lang ${bad} 应该被拒，实际 ${r.code}`)
      assert.match(r.err, /--lang/u)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('--lang 在 report 上真的生效：默认中文，en 出英文', () => {
  const dir = tmpDir('langok')
  try {
    const proj = join(dir, '.project-flow', 'demo')
    mkdirSync(proj, { recursive: true })
    writeFileSync(
      join(proj, 'Completion_Evidence.json'),
      JSON.stringify({ schema_version: 'v3', project: 'demo', outcome: 'passed_unverified', requirement_met: true }),
    )
    writeFileSync(join(proj, 'state.json'), '{}')

    const zh = runCli(['report', '--project', 'demo'], dir)
    const en = runCli(['report', '--project', 'demo', '--lang', 'en'], dir)
    assert.equal(zh.code, 0, `中文报告失败：${zh.err}`)
    assert.equal(en.code, 0, `英文报告失败：${en.err}`)
    assert.match(zh.out, /交付报告/u, '默认应该是中文')
    assert.match(en.out, /Delivery report/iu, '--lang en 应该出英文')
    assert.equal(/交付报告/u.test(en.out), false, '--lang en 还带中文标题')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('--lang 在 run 上也落进了配置（不是只有 report 读它）', () => {
  // 这条验的是接线：`flow run --lang en` 以前被接受但一个字没读，
  // 报告永远按配置文件的语言出。判据是「参数被拒绝或被执行」，不能是
  // 「被接受但没发生任何事」。
  const dir = tmpDir('langeq')
  try {
    const r = runCli(['run', '--lang', 'eng', '--dry-run'], dir)
    assert.equal(r.code, 2, '--lang eng 应该被参数校验拒掉——它曾经被静默接受')
    assert.match(r.err, /--lang/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('--mode 和 --format 同样在解析期校验', () => {
  const dir = tmpDir('modes')
  try {
    const mode = runCli(['run', '--mode', 'turbo'], dir)
    assert.equal(mode.code, 2)
    assert.match(mode.err, /--mode/u)

    const fmt = runCli(['report', '--format', 'pdf'], dir)
    assert.equal(fmt.code, 2)
    assert.match(fmt.err, /--format/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── ③ 隐私说明跟实际行为对齐 ────────────────────────────────

test('README 不再声称「不起外部请求、不上传代码或数据」', () => {
  const readme = readFileSync(join(LIVE_DIR, 'README.md'), 'utf8')
  // 这两句在 0.16.1 之前是「纯本地运行，不起外部请求、不上传代码或数据」。
  // 它不是谎话——插件自己确实不联网——但它把「子会话把文件内容发给模型服务」
  // 这件事盖住了，读者会理解成「我的代码不出本机」。
  assert.equal(/不上传代码或数据/u.test(readme), false, 'README 还在说「不上传代码或数据」')
  assert.equal(/不起外部请求/u.test(readme), false, 'README 还在说「不起外部请求」')
})

test('README 说清了「插件不发请求，但模型调用会」', () => {
  const readme = readFileSync(join(LIVE_DIR, 'README.md'), 'utf8')
  assert.match(readme, /模型/u, '要提到模型调用')
  assert.match(readme, /(发送|发给|上传|传到)/u, '要说清数据会发到哪')
  assert.match(readme, /遥测|telemetry/iu, '要明确说没有遥测——这是真的，别把真话也删了')
})

test('SECURITY 里那条「子会话拿到的上下文」说明还在，且和 README 口径一致', () => {
  const security = readFileSync(join(LIVE_DIR, 'SECURITY.md'), 'utf8')
  // 这条本来就有（写得很准），别在改 README 时把它删掉
  assert.match(security, /子会话/u, 'SECURITY 里那条「子会话拿到的上下文里有你的文件内容」不能删')
  assert.match(security, /模型服务|模型/u)
  // 但「它不发外部请求」那句话说满了，要收窄成「插件自己不发」
  const claim = /它不发外部请求/u.test(security)
  if (claim) assert.match(security, /插件|本身/u, '「不发外部请求」要限定到插件本身')
})

test('aestheticSearch 这条可选联网要说清楚（它会让模型去搜）', () => {
  const readme = readFileSync(join(LIVE_DIR, 'README.md'), 'utf8')
  // aestheticSearch 的默认值是 auto，开了审美就会提示模型用 web_search / web_fetch。
  // 那是可选功能，但「可选」不等于「不用提」——用户有权知道开了它会出去。
  const mentionsSearch = /审美|aesthetic/iu.test(readme)
  assert.equal(mentionsSearch, true, 'README 该提到审美采集这件事')
  assert.match(readme, /联网|web_search|搜索/u, '审美采集会让模型联网搜，得说')
})

// ── ④ 发布脚本契约 ──────────────────────────────────────────

test('package.json 暴露的每个 check:* 脚本，要嘛在包里，要嘛明确只对源码仓库有效', () => {
  const pkg = JSON.parse(readFileSync(join(LIVE_DIR, 'package.json'), 'utf8'))
  const checks = Object.keys(pkg.scripts).filter(name => name.startsWith('check:'))
  assert.ok(checks.length > 0, '应该还有 check:* 脚本')

  const files = Array.isArray(pkg.files) ? pkg.files : []
  const packed = new Set(
    files
      .filter(entry => entry.startsWith('scripts/') && entry.endsWith('.mjs'))
      .map(entry => entry.replace(/^scripts\//u, '')),
  )

  const maintainers = readFileSync(join(LIVE_DIR, 'docs', 'MAINTAINERS.md'), 'utf8')
  const missing = []
  for (const name of checks) {
    const cmd = String(pkg.scripts[name])
    const rel = /^node\s+scripts\/(\S+\.mjs)/u.exec(cmd)?.[1]
    if (rel === undefined) continue
    // 两种合格：脚本进包了，或者 MAINTAINERS 里点名说了它只在源码仓库有效
    if (packed.has(rel)) continue
    if (maintainers.includes(`npm run ${name}`)) continue
    missing.push(`${name} → scripts/${rel}（既不在 files 里，MAINTAINERS 也没提）`)
  }
  assert.deepEqual(missing, [], `这些脚本对装包的人是个空承诺：\n${missing.join('\n')}`)
})

test('文档里提到的 npm 脚本都真的存在（prepare 这类幽灵要清掉）', () => {
  const pkg = JSON.parse(readFileSync(join(LIVE_DIR, 'package.json'), 'utf8'))
  const declared = new Set(Object.keys(pkg.scripts))

  // 只查「把它当成这个包的一个能力在讲」的写法——`npm run xxx` 或
  // 「`xxx` 脚本会做某事」。
  //
  // 「说明它不存在」的那种句子不算：0.16.2 的 SECURITY.md 里有一句
  // 「没有 `prepare`、没有 `postinstall`」，那是**在澄清**，不是声称有。
  // 判据得能区分这两件事，否则修完文档明明是对的、测试还红。
  const HOOKS = ['prepare', 'prepublishOnly', 'postinstall', 'preinstall', 'prepack', 'postpack']
  const docs = ['README.md', 'SECURITY.md', 'docs/TROUBLESHOOTING.md', 'docs/MAINTAINERS.md', 'CONTRIBUTING.md']
  const ghosts = []
  for (const file of docs) {
    let text
    try {
      text = readFileSync(join(LIVE_DIR, file), 'utf8')
    } catch {
      continue
    }
    for (const hook of HOOKS) {
      if (declared.has(hook)) continue
      // 「在讲它有」的两种写法
      const claims = [
        new RegExp(`npm (?:run )?${hook}\\b`, 'u'),
        new RegExp('`' + hook + '`\\s*脚本', 'u'),
        new RegExp('脚本\\s*`' + hook + '`', 'u'),
      ]
      const hits = claims.some(pattern => pattern.test(text))
      if (hits !== true) continue
      // 但整句是在说「没有这个」，那是澄清，放过
      const denying = new RegExp(
        `(?:没有|不带|从没|从来没|不存在|去掉|删掉)[^。\\n]{0,30}` +
          hook +
          '|' +
          hook +
          '[^。\\n]{0,30}(?:从来没|不存在|不存在过)',
        'u',
      )
      if (denying.test(text)) continue
      ghosts.push(`${file} 提到 ${hook}，但 package.json 里没有`)
    }
  }
  assert.deepEqual(ghosts, [], `文档说了不存在的东西：\n${ghosts.join('\n')}`)
})

test('package.json 里没有 prepare，文档也不该声称有', () => {
  const pkg = JSON.parse(readFileSync(join(LIVE_DIR, 'package.json'), 'utf8'))
  assert.equal(pkg.scripts.prepare, undefined, 'package.json 里本来就没有 prepare')

  // 逐句看：只有「说它会做某事」才算声称。澄清它不存在不算。
  for (const file of ['SECURITY.md', 'docs/TROUBLESHOOTING.md']) {
    let text
    try {
      text = readFileSync(join(LIVE_DIR, file), 'utf8')
    } catch {
      continue
    }
    const sentences = text.split(/[。\n]/u)
    const claiming = sentences.filter(
      line =>
        /prepare/u.test(line) === true &&
        /(?:会|自动|只做|负责|用于|执行)[^。]{0,20}(?:改|修|做|跑)/u.test(line) === true &&
        /(?:没有|不带|从来没|不存在)/u.test(line) !== true,
    )
    assert.deepEqual(
      claiming.map(line => line.trim().slice(0, 80)),
      [],
      `${file} 里有句子在声称 prepare 会做事，但它不存在：\n${claiming.join('\n')}`,
    )
  }
})
