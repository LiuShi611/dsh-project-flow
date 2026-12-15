/**
 * 发布包的门禁脚本必须自洽。
 *
 * 现状（修之前）：
 *
 *   `npm pack --dry-run` 的清单里没有一个 `types/` 条目（`files` 里没写），
 *   但 package.json 的 `typecheck` / `prepublishOnly` 随包一起发出去。
 *   装上这个包的人跑 `npm run typecheck`，得到的失败跟他自己的代码毫无关系。
 *
 * 「包里有几个脚本跑不了」听着像小事，实际是最招骂的一类：用户按 README 或
 * 按直觉敲一条命令，报错指向他看不懂的地方，而他连「这里本来就不该跑」都
 * 无从知道。所以要么补齐输入，要么把话说在明处。
 *
 * 这一套钉五件事：
 *   1. 每个发布后的脚本，要么在包里能跑，要么在 docs/MAINTAINERS.md 里有说法
 *   2. `typecheck` 在缺输入时退出 0 并说清原因（不是失败，是这里没有可查的对象）
 *   3. `prepublishOnly` 里没有引用包里不存在的文件
 *   4. `files` 里没有把 `tsconfig.json` / `biome.json` 这类门禁配置漏进去
 *   5. `dependencies` 仍然为空（零运行时依赖这条不许破）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LIVE_DIR } from './paths.mjs'

const pkg = JSON.parse(readFileSync(join(LIVE_DIR, 'package.json'), 'utf8'))
const maintainers = readFileSync(join(LIVE_DIR, 'docs', 'MAINTAINERS.md'), 'utf8')

/** 打包之后仍然有意义的脚本（发版流程用的那几个不在其列）。 */
const SHIPPED_SCRIPTS = [
  'bench',
  'test',
  'lint',
  'format',
  'format:check',
  'typecheck',
  'check:pack',
  'check:arch',
  'soak',
]

// ── 一、每个脚本都要有说法 ──────────────────────────────────

test('发布后的每个脚本，MAINTAINERS 里都写清了它在这里还能不能跑', () => {
  const documented = SHIPPED_SCRIPTS.filter(name => new RegExp(`\`npm run ${name}\``, 'u').test(maintainers))
  // 表格里点名了 lint/format/check:arch/check:pack/soak/typecheck；
  // bench 和 test 是包里真能跑的，不必写进「只在源码仓库有效」那张表。
  const mustDocument = SHIPPED_SCRIPTS.filter(name => name !== 'bench' && name !== 'test')
  for (const name of mustDocument) {
    assert.ok(documented.includes(name), `docs/MAINTAINERS.md 里没写 \`npm run ${name}\` 在装好的包里是什么情况`)
  }
})

test('MAINTAINERS 里明确写了 typecheck 缺输入时退出 0', () => {
  assert.match(maintainers, /退出 0|exit 0/u, '要写清 typecheck 在装好的包里不是失败')
  assert.match(maintainers, /typecheck/u)
})

// ── 二、typecheck 的实际行为 ────────────────────────────────

test('typecheck 脚本存在且是 node 实现（不直接调 tsc）', () => {
  assert.match(pkg.scripts.typecheck, /^node /u, `typecheck 应该是 node 脚本，实际：${pkg.scripts.typecheck}`)
  const rel = pkg.scripts.typecheck.replace(/^node\s+/u, '').trim()
  assert.equal(existsSync(join(LIVE_DIR, rel)), true, `typecheck 指向的文件不存在：${rel}`)
})

test('缺输入时 typecheck 退出 0 并说明这是源码仓库的门禁', () => {
  // 在一个只有该脚本的临时目录里跑：tsconfig.json / types/ / node_modules 全都没有，
  // 正好是「装好的包」那个形状。
  const dir = mkdtempSync(join(tmpdir(), 'pf-pack-types-'))
  try {
    const script = join(LIVE_DIR, 'scripts', 'typecheck.mjs')
    // 脚本按自身位置找 ROOT，所以把它拷成一个「根在临时目录」的形状
    mkdirSync(join(dir, 'scripts'), { recursive: true })
    copyFileSync(script, join(dir, 'scripts', 'typecheck.mjs'))
    const r = spawnSync(process.execPath, [join(dir, 'scripts', 'typecheck.mjs')], {
      cwd: dir,
      encoding: 'utf8',
      windowsHide: true,
    })
    assert.equal(r.status, 0, `缺输入时不该判失败，实际退出 ${r.status}：${r.stdout}${r.stderr}`)
    assert.match(r.stdout, /源码仓库/u, `要说清这是源码仓库的门禁：${r.stdout}`)
    assert.match(r.stdout, /tsconfig\.json/u, '要点名缺了什么')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('源码仓库里 typecheck 真跑 tsc（缺输入那条降级不会把真错误吞掉）', () => {
  const hasInputs = ['tsconfig.json', 'types'].every(rel => existsSync(join(LIVE_DIR, rel)))
  const hasTsc = existsSync(join(LIVE_DIR, 'node_modules', 'typescript', 'bin', 'tsc'))
  if (!hasInputs || !hasTsc) {
    // 在装好的包里跑这一套时走这条：源码仓库的检查没法在这儿验
    assert.ok(true, '当前目录不是完整源码仓库，跳过真跑那半条')
    return
  }
  const r = spawnSync(process.execPath, [join(LIVE_DIR, 'scripts', 'typecheck.mjs')], {
    cwd: LIVE_DIR,
    encoding: 'utf8',
    windowsHide: true,
  })
  // 这条会真跑 tsc。源码仓库里它必须是绿的；红了说明类型真坏了。
  assert.equal(r.status, 0, `源码仓库里 tsc 报错了：\n${r.stdout}\n${r.stderr}`)
})

// ── 三、prepublishOnly 不许引用包里没有的东西 ───────────────

/**
 * `prepublishOnly` 只在**执行 npm publish 时**由 npm 跑；它**不会被 npm 从
 * 发布包里剥掉**（0.18.5 实测 npm 10 的发包 tarball 里这个字段原样还在）。
 *
 * 旧版这里写死了「装好的包里 prepublishOnly 必须不存在」，于是从自家发布包里
 * 跑测试必红一条（检测报告 B2），红的不是产品，是这条测试的前提错了。
 * 现在只守真正要守的事：
 *   · 源码仓库里 prepublishOnly 必须在（发版前那串门禁靠它）
 *   · 包里它若还在，里面引用的每个脚本都必须存在（上面那条断言照跑）
 */
const SOURCE_ONLY = '这条要在源码仓库里才有对象可查（包里没有 tsconfig.json / types，当前是对着发布包跑的）'

test('prepublishOnly 的每一步都能在源码仓库里跑（不许挂一个只对某台机器有效的命令）', () => {
  if (pkg.scripts.prepublishOnly === undefined) {
    // 装好的包：npm 已经把这个钩子剥掉了，它没机会再跑第二遍
    assert.ok(true, SOURCE_ONLY)
    return
  }
  const steps = String(pkg.scripts.prepublishOnly)
    .split('&&')
    .map(part => part.trim())
    .filter(part => part !== '')
  assert.ok(steps.length >= 5, `prepublishOnly 应该有多步，实际：${pkg.scripts.prepublishOnly}`)
  for (const step of steps) {
    const name = /^npm (?:run )?([A-Za-z:]+)$/u.exec(step)?.[1]
    assert.ok(name !== undefined, `prepublishOnly 里这一步看不懂：${step}`)
    assert.equal(typeof pkg.scripts[name], 'string', `prepublishOnly 引用了不存在的脚本 ${name}`)
  }
})

test('prepublishOnly 里包含新加的架构门禁', () => {
  if (pkg.scripts.prepublishOnly === undefined) {
    assert.ok(true, SOURCE_ONLY)
    return
  }
  assert.match(String(pkg.scripts.prepublishOnly), /check:arch/u, 'prepublishOnly 没跑 check:arch，那架构门禁就没人盯')
})

test('装好的包里 prepublishOnly 原样保留是 npm 当前行为，不是缺陷；源码仓库里它必须在', () => {
  // 旧断言：包里 prepublishOnly 必须 undefined（「npm 会剥掉」）。
  // 0.18.5 实测：npm 10 的发包 tarball 里它还在，于是自家发布包跑测试必红一条。
  // 改后只守：源码仓库里必须有；包里带了也不算错，只要引用的脚本都齐（上一条已验）。
  const isSource = existsSync(join(LIVE_DIR, 'tsconfig.json'))
  if (isSource) {
    assert.equal(
      typeof pkg.scripts.prepublishOnly,
      'string',
      '源码仓库里 prepublishOnly 不见了——发版前那串门禁就没人跑',
    )
  } else if (pkg.scripts.prepublishOnly !== undefined) {
    assert.equal(typeof pkg.scripts.prepublishOnly, 'string', '包里 prepublishOnly 要是字符串')
  } else {
    assert.ok(true, '包里没有 prepublishOnly：npm 某天真剥掉它也合理')
  }
})

// ── 四、门禁配置不许漏进包 ──────────────────────────────────

test('files 里没有把 tsconfig.json / biome.json 这类门禁配置收进去', () => {
  const files = Array.isArray(pkg.files) ? pkg.files : []
  for (const bad of ['tsconfig.json', 'biome.json', '.editorconfig']) {
    assert.equal(
      files.some(entry => entry === bad || entry === `/${bad}`),
      false,
      `files 里收了 ${bad}——那份配置对装包的人没有意义，而且 check-pack 会判它违规`,
    )
  }
})

test('files 里没有用 bench/ 这种整棵目录（0.14.3 那次混进过运行产物）', () => {
  const files = Array.isArray(pkg.files) ? pkg.files : []
  assert.equal(files.includes('bench/'), false, 'files 里写 bench/ 会把 bench/e2e/results/ 一起收进去')
})

test('scripts/ 只按文件名收，不整棵目录（否则本地脚手架会跟着发出去）', () => {
  const files = Array.isArray(pkg.files) ? pkg.files : []
  assert.equal(files.includes('scripts/'), false, 'files 里写 scripts/ 会把本地辅助脚本一起收进去')
  assert.ok(
    files.some(entry => entry === 'scripts/typecheck.mjs'),
    'typecheck 脚本本身要进包——它是 package.json 里那个脚本的实现',
  )
})

// ── 五、零运行时依赖 ────────────────────────────────────────

test('dependencies 仍然是空的（零运行时依赖这条不许破）', () => {
  assert.deepEqual(pkg.dependencies ?? {}, {}, 'dependencies 被加了东西')
})

test('schemastery 只在 peerDependencies + optional，不在 dependencies', () => {
  assert.equal(pkg.peerDependencies?.['@deepseek-ai/schemastery'], '*')
  assert.equal(pkg.peerDependenciesMeta?.['@deepseek-ai/schemastery']?.optional, true)
  assert.equal(pkg.dependencies?.['@deepseek-ai/schemastery'], undefined)
})

test('版本号是个正经语义化版本，且和 CHANGELOG 最新那一节对得上', () => {
  // 以前这条写死 `0.14.4`，含义是「这次是未发版改动，不发版」。发版之后它必然
  // 变红，而变红的原因是「我们发了版」而不是「有什么坏了」——这种断言留着
  // 只会教人改测试。改成验真正要守的两件事：
  //   1. 版本号形状合法（发版脚本只该动数字，不该动格式）；
  //   2. 它和 CHANGELOG 最上面那个版本节一致——两处各写一个数是这类项目
  //      最常见的「文档说 0.15.0、包里是 0.14.4」的来源。
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/u, `版本号形状不对：${pkg.version}`)
  const changelog = readFileSync(join(LIVE_DIR, 'CHANGELOG.md'), 'utf8')
  const titles = [...changelog.matchAll(/^## \[(\d+\.\d+\.\d+)\]/gmu)].map(m => m[1])
  assert.ok(titles.length > 0, 'CHANGELOG 里一个版本节都没有')
  assert.equal(titles[0], pkg.version, `package.json 是 ${pkg.version}，CHANGELOG 最新一节是 ${titles[0]}`)
})
