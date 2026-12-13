/**
 * 轻量模式（`lite`）：比 quick 再轻一档，但轻的是「审」，不是「验」。
 *
 * 这一套盯的是三件事，每一件都对应一条会被误读成「通过」的缝：
 *
 *   1. **规划与质检的子会话真的没派。** lite 省的就是这两次。要是悄悄多派了
 *      一次，用户花的钱和 safe 一样多，账单上却写着「轻量」。
 *   2. **写了判据时，结论来自退出码，不是自评。** 判据不过就是不过——
 *      lite 没有质检子会话可以翻案，也不该有。
 *   3. **一条判据都没写时，结论是 passed_unverified，不是 passed。**
 *      这是整个模式的诚实底线：没验就说没验。证据包里 requirement_met
 *      必须是 false，账单抬头不能是干净的 PASS。
 *
 * 另外两步是不让 lite 变成「万能免检」的护栏：改动超过五个文件、或者项目
 * 自己的测试挂了，都要劝一句切回 safe。只劝不拦——拦下来等于又给这个模式
 * 加了一道它本来要去掉的门槛。
 *
 * 子会话是假的，判据真起进程跑，快照关掉。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { sibling } from './paths.mjs'

process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'pf-lite-home-'))

const { configure, settingsOf } = await import(pathToFileURL(sibling('config/settings.mjs')).href)
const { createPipeline } = await import(pathToFileURL(sibling('runner/pipeline.mjs')).href)

const NODE = JSON.stringify(process.execPath)
/**
 * 外部测试命令用**脚本文件**，不在命令行里塞带引号的 -e。
 *
 * 踩过两次，都记在这儿省得再走：
 *   · `JSON.stringify` 出来的路径带双份反斜杠（`C:\\Users\\…`），cmd 认不出；
 *   · 就算写成 `"C:\…\node.exe" -e "…"`，命令经
 *     `execFile('cmd.exe', ['/c', cmd])` 传下去时内层引号会被再转义一层，
 *     实测 cmd 收到的是一串带反斜杠的引号，报「不是内部或外部命令」；
 *     裸路径能过，但 `-e` 后面的脚本被切坏了——退出码 0、文件却没写出来。
 *
 * 这些都是命令拼接的坑，和 lite 模式的判断逻辑无关。用 .mjs 文件当外部测试
 * 命令，一个引号都不用，测的就是「显式 testCommand 有没有被跑」这一件事。
 */
const NODE_SHELL = process.execPath
const wrap = obj => ['```json', JSON.stringify(obj), '```'].join('\n')
const PLAN = wrap({ plan: '把 src.txt 改成 hello world', buildTicket: '改 src.txt' })
const BUILD = wrap({ summary: '改了 src.txt', files: ['src.txt'] })
const QA = wrap({ verdict: 'PASS', reasons: ['都做到了'], acceptable_risks: [] })

/**
 * 跑一次流水。
 *
 * @param checkCmd     第 1 条要求的判据（null 表示这条要求不写 check）
 * @param extraChecks  额外的要求条目
 * @param filesToWrite 实施段写几个文件（造「改动规模超阈值」）
 * @param testScript   开工前在工作目录里落一个脚本文件（给外部命令当目标）
 * @param testCommand  显式指定的外部测试命令；不传就用 auto
 * @param testCommandOf 同上，但要拿到目录才能拼绝对路径时用这个
 * @param probe        收工前从工作目录读回来的文件名（验外部命令真的跑过）
 */
async function run({
  deliveryMode = 'lite',
  checkCmd = null,
  requirements,
  filesToWrite = 1,
  testScript,
  testCommand,
  testCommandOf,
  probe,
} = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'pf-lite-'))
  await writeFile(join(dir, 'src.txt'), 'hello\n', 'utf8')
  // 外部测试命令要跑的那个脚本，开工前就摆好——它属于「环境」，不属于本轮改动。
  // 内容写成 ESM：扩展名是 .mjs，里面用 require 会直接 ReferenceError，
  // 命令退出码非 0、文件当然也不会出现——那会让你以为是 lite 没跑它。
  if (testScript !== undefined) {
    await writeFile(
      join(dir, testScript),
      ["import { writeFileSync } from 'node:fs'", "writeFileSync('probe.txt', 'ok')", ''].join('\n'),
      'utf8',
    )
  }
  const git = args => execFileSync('git', args, { cwd: dir, stdio: 'ignore' })
  git(['init', '-q'])
  git(['add', '-A'])
  git(['-c', 'user.email=a@b.c', '-c', 'user.name=t', 'commit', '-qm', 'init'])

  const seen = []
  const ctx = {
    subagents: {
      startActivation(options) {
        const label = String(options.label ?? '')
        seen.push(label)
        const isBuild = label.includes('实施')
        return {
          result: (async () => {
            if (isBuild) {
              for (let i = 0; i < filesToWrite; i += 1) {
                await writeFile(join(dir, `f${i}.txt`), `第 ${i} 个\n`, 'utf8')
              }
              await writeFile(join(dir, 'src.txt'), 'hello\nworld\n', 'utf8')
            }
            const text = label.includes('规划') ? PLAN : isBuild ? BUILD : QA
            return { stopReason: 'completed', output: [{ type: 'text', text }] }
          })(),
          dispose: async () => {},
        }
      },
    },
  }

  configure({ deliveryMode, maxRework: 0, watchdogEnabled: false, checkStrictEval: false, snapshotEnabled: true })
  const settings = settingsOf()
  if (testCommand !== undefined) settings.testCommand = testCommand
  if (typeof testCommandOf === 'function') settings.testCommand = testCommandOf(dir)
  const options = {
    cwd: dir,
    project: 'lite',
    intent: '把 src.txt 改成 hello world',
    requirements: requirements ?? [
      checkCmd === null ? 'src.txt 里要有 world' : `src.txt 里要有 world\ncheck: ${NODE} -e "${checkCmd}"`,
    ],
    checks: [],
    settings,
    mode: 'run',
  }

  const stateDir = join(dir, '.project-flow', 'lite')
  try {
    const result = await createPipeline(ctx).runPipeline(options)
    const state = JSON.parse((await readFile(join(stateDir, 'state.json'), 'utf8')).replace(/^\uFEFF/, ''))
    const evidencePath = join(stateDir, 'Completion_Evidence.json')
    const evidence = existsSync(evidencePath)
      ? JSON.parse((await readFile(evidencePath, 'utf8')).replace(/^\uFEFF/, ''))
      : undefined
    let nextStep = ''
    try {
      nextStep = await readFile(join(stateDir, 'Next_Step.md'), 'utf8')
    } catch {
      nextStep = ''
    }
    // 外部测试命令要是真跑过，它会在这个目录里留下痕迹。
    const probeText = probe === undefined ? '' : await readFile(join(dir, probe), 'utf8').catch(() => '')
    return { result, state, evidence, seen, nextStep, probeText }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 })
  }
}

// ── 一、省掉哪两次子会话 ────────────────────────────────

test(
  'lite 不派规划、不派质检：只起实施一个子会话',
  async () => {
    const { seen } = await run({
      checkCmd: "const t=require('fs').readFileSync('src.txt','utf8'); if(!t.includes('world')) process.exit(1)",
    })
    assert.equal(seen.length, 1, `lite 只该起一次子会话，实际起了 ${seen.length} 次：${seen.join(' / ')}`)
    assert.match(seen[0], /实施/u)
  },
  { timeout: 40000 },
)

test(
  '对照：safe 起三次子会话（规划 / 实施 / 质检）',
  async () => {
    // 这条不是多余——没有它，上面那条「只起一次」可能只是因为整条流水没跑起来。
    const { seen } = await run({
      deliveryMode: 'safe',
      checkCmd: "const t=require('fs').readFileSync('src.txt','utf8'); if(!t.includes('world')) process.exit(1)",
    })
    assert.equal(seen.length, 3, `safe 该起三次，实际 ${seen.length} 次：${seen.join(' / ')}`)
    assert.ok(
      seen.some(label => /规划/u.test(label)),
      'safe 必须有规划',
    )
    assert.ok(
      seen.some(label => /质检/u.test(label)),
      'safe 必须有质检',
    )
  },
  { timeout: 40000 },
)

// ── 二、写了判据：结论来自退出码 ────────────────────────

test(
  'lite + 判据全过：outcome 是 passed，证据包口径是 requirement_checks',
  async () => {
    const { result, evidence } = await run({
      checkCmd: "const t=require('fs').readFileSync('src.txt','utf8'); if(!t.includes('world')) process.exit(1)",
    })
    assert.equal(result.outcome, 'passed')
    assert.equal(result.verification, 'verified')
    assert.equal(evidence.requirement_met, true)
    assert.equal(evidence.requirement_source.kind, 'requirement_checks')
  },
  { timeout: 40000 },
)

test(
  'lite + 判据没过：不许放行，判词要指向断言',
  async () => {
    // lite 没有质检子会话可以「看着挺好就给 PASS」，这正是不该出现假通过的地方。
    const { result } = await run({ checkCmd: 'process.exit(1)' })
    assert.notEqual(result.outcome, 'passed', `判据红了还判 passed：${result.outcome}｜${result.verdict}`)
    assert.match(String(result.verdict), /断言未过/u)
  },
  { timeout: 40000 },
)

// ── 三、一条判据都没写：只能算未验证 ────────────────────

test(
  'lite + 一条 check 都没写：放行，但 outcome 是 passed_unverified',
  async () => {
    // 这是整个模式的诚实底线。改之前 lite 不走这条，会直接停在
    // 「有要求没有 check，判不了」——那等于这个模式对它的目标用户不可用。
    const { result } = await run({ checkCmd: null })
    assert.equal(result.outcome, 'passed_unverified', `outcome=${result.outcome}｜verdict=${result.verdict}`)
  },
  { timeout: 40000 },
)

test(
  'lite + 没写判据：verdict 明写「未验证」，不许含糊成干净的 PASS',
  async () => {
    const { result } = await run({ checkCmd: null })
    assert.match(String(result.verdict), /未验证/u, `判词里没有「未验证」：${result.verdict}`)
    // 而且要说出「轻量模式没派质检」这件事——用户看到的必须是
    //「没人看过」，不是「看过了说没问题」。
    assert.match(String(result.verdict), /轻量模式|没派质检/u, `判词没交代这次没人复核：${result.verdict}`)
  },
  { timeout: 40000 },
)

test(
  'lite + 没写判据：证据包 requirement_met 必须是 false',
  async () => {
    const { evidence } = await run({ checkCmd: null })
    assert.equal(evidence.requirement_met, false, '没验就是没验，证据包里不许填 true')
  },
  { timeout: 40000 },
)

test(
  'lite + 没写判据：state.json 里 status 仍是 passed（段位），但 verification 是 unverified',
  async () => {
    // 两个字段不许混：status 说的是「流水走完第 4 阶」，verification 说的是
    // 「验到什么程度」。混成一个，续跑和幂等判断就会错。
    const { state, result } = await run({ checkCmd: null })
    assert.equal(state.status, 'passed')
    assert.equal(state.verification, 'unverified')
    assert.equal(result.verification, 'unverified')
  },
  { timeout: 40000 },
)

// ── 四、升级护栏：只劝不拦 ──────────────────────────────

test(
  'lite + 改动超过 5 个文件：劝一句切回 safe，但仍然照常收尾',
  async () => {
    const { result, nextStep } = await run({
      checkCmd: "const t=require('fs').readFileSync('src.txt','utf8'); if(!t.includes('world')) process.exit(1)",
      filesToWrite: 7,
    })
    assert.match(String(result.note), /切回 safe|建议.*safe/u, `note 里没有升级提示：${result.note}`)
    assert.match(nextStep, /safe/u, 'Next_Step.md 里也要留一句——那是唯一收工后还留着的东西')
    // 只劝不拦：这条活本身判据全过，不该因为文件多就被拦下。
    assert.equal(result.outcome, 'passed', `劝一句不该变成拦截，实际 ${result.outcome}`)
  },
  { timeout: 40000 },
)

test(
  'lite + 改动没超阈值：不许无端劝人升级（提示太吵等于没有提示）',
  async () => {
    const { result } = await run({
      checkCmd: "const t=require('fs').readFileSync('src.txt','utf8'); if(!t.includes('world')) process.exit(1)",
      filesToWrite: 1,
    })
    assert.doesNotMatch(String(result.note), /切回 safe/u, `只改一个文件也在劝升级：${result.note}`)
  },
  { timeout: 40000 },
)

test(
  'safe 模式不出现 lite 的升级提示（那句话只属于轻量模式）',
  async () => {
    const { result } = await run({
      deliveryMode: 'safe',
      checkCmd: "const t=require('fs').readFileSync('src.txt','utf8'); if(!t.includes('world')) process.exit(1)",
      filesToWrite: 7,
    })
    assert.doesNotMatch(String(result.note), /轻量模式提示/u, `safe 也冒出了 lite 的提示：${result.note}`)
  },
  { timeout: 40000 },
)

// ── 五、quick 没被改坏 ──────────────────────────────────

test(
  'quick 仍然只跳过规划，判据全过时也跳过质检',
  async () => {
    // 加 lite 的时候最容易做的事就是把 quick 的 if 顺手改成「quick 或 lite」，
    // 那会让 quick 在判据没过时也不再派质检。这条钉住它。
    const { seen } = await run({
      deliveryMode: 'quick',
      checkCmd: "const t=require('fs').readFileSync('src.txt','utf8'); if(!t.includes('world')) process.exit(1)",
    })
    assert.equal(seen.length, 1, `quick + 判据全过该只起实施一个，实际 ${seen.length} 个`)
  },
  { timeout: 40000 },
)

test(
  'quick + 判据没过时照旧派质检（这条和 lite 的关键区别）',
  async () => {
    const { seen } = await run({ deliveryMode: 'quick', checkCmd: 'process.exit(1)' })
    assert.ok(
      seen.some(label => /质检/u.test(label)),
      `quick 判据没过必须派质检复核，实际只起了：${seen.join(' / ')}`,
    )
  },
  { timeout: 40000 },
)

// ── 六、外部测试命令这条路还通 ──────────────────────────

test(
  '显式配了 testCommand 时，lite 也照它跑（不被判据汇总顶掉）',
  async () => {
    // 用户明说跑什么，就该跑什么。这条和「判据优先」不冲突：
    // 判据优先只发生在 testCommand 是 auto/空的时候。
    //
    // 命令走脚本文件，不带任何引号——理由见 NODE_SHELL 上面那段。
    const { evidence, probeText } = await run({
      checkCmd: "const t=require('fs').readFileSync('src.txt','utf8'); if(!t.includes('world')) process.exit(1)",
      testScript: 'probe.mjs',
      testCommandOf: dir => `${NODE_SHELL} ${join(dir, 'probe.mjs')}`,
      probe: 'probe.txt',
    })
    assert.equal(probeText.trim(), 'ok', '显式配的 testCommand 根本没跑')
    assert.equal(evidence.requirement_source.kind, 'external_test', '跑了外部命令，口径就该记成 external_test')
  },
  { timeout: 40000 },
)

// 收尾：临时 DSH_HOME 用完删掉，别留在系统临时目录里
process.on('exit', () => {
  void rm(process.env.DSH_HOME ?? '', { recursive: true, force: true })
  void mkdir
})
