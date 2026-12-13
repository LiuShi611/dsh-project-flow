/**
 * 越界改动必须阻断，不许只写日志。
 *
 * 契约里的 `forbidden` 是「不许碰」这个承诺的载体。现状（修之前）：
 *
 *   runner/pipeline.mjs 算出 diff 里不在台账的文件之后，
 *   只 `logLine` 记一句「越界改动 N 个文件」，然后继续走质检。
 *
 * 于是「查到了却放行」——承诺写在 README 里（「越界必拦」），代码做的是
 * 「越界记账」。这比没检查更糟：日志里有那句话，事后复盘会以为拦住了。
 *
 * docs/KNOWN_ISSUES.md 里那句「『不许碰』是事后查，不是事前拦」要保留
 * ——沙箱层面确实拦不住第一次写。但「查到了却放行」不是限制，是缺陷。
 *
 * 这一套钉三件事：
 *   1. 越界时判 FAIL 并停机，判词里列出越界文件
 *   2. 没越界时照常走完，不误伤
 *   3. 越界判定用的是快照 diff（真改动），不是模型自述
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { sibling } from './paths.mjs'

process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'pf-oob-home-'))

const { configure, settingsOf } = await import(pathToFileURL(sibling('config/settings.mjs')).href)
const { createPipeline } = await import(pathToFileURL(sibling('runner/pipeline.mjs')).href)
const { writeContract } = await import(pathToFileURL(sibling('persistence/state.mjs')).href)

const NODE = JSON.stringify(process.execPath)
const wrap = obj => ['```json', JSON.stringify(obj), '```'].join('\n')
const PLAN = wrap({ plan: '改文件', buildTicket: '改文件' })

/**
 * 跑一次，实施段往指定的几个文件里写东西。
 *
 * @param writes    实施段要写的相对路径 → 内容
 * @param forbidden 契约里的「不许碰」清单
 * @param claimed   实施段自述的 files（默认不写，模拟「什么都不说」）
 */
async function run({
  writes,
  forbidden = [],
  claimed,
  checkCmd = "const t=require('fs').readFileSync('src.txt','utf8'); if(!t.includes('world')) process.exit(1)",
} = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'pf-oob-'))
  await writeFile(join(dir, 'base.txt'), 'base\n', 'utf8')
  const git = args => execFileSync('git', args, { cwd: dir, stdio: 'ignore' })
  git(['init', '-q'])
  git(['add', '-A'])
  git(['-c', 'user.email=a@b.c', '-c', 'user.name=t', 'commit', '-qm', 'init'])

  const buildBody = claimed === undefined ? { summary: '改完了' } : { summary: '改完了', files: claimed }
  const ctx = {
    subagents: {
      startActivation(options) {
        const label = String(options.label ?? '')
        const isBuild = label.includes('实施')
        const text = label.includes('规划')
          ? PLAN
          : isBuild
            ? wrap(buildBody)
            : wrap({ verdict: 'PASS', reasons: [], acceptable_risks: [] })
        return {
          result: (async () => {
            if (isBuild) {
              for (const [name, body] of Object.entries(writes ?? {})) {
                const full = join(dir, name)
                await mkdir(join(full, '..'), { recursive: true })
                await writeFile(full, body, 'utf8')
              }
            }
            return { stopReason: 'completed', output: [{ type: 'text', text }] }
          })(),
          dispose: async () => {},
        }
      },
    },
  }

  configure({
    deliveryMode: 'quick',
    maxRework: 0,
    watchdogEnabled: false,
    checkStrictEval: false,
    snapshotEnabled: true,
  })
  // 契约由第 1 阶写进 contract.json；直接调 runPipeline 时没人写，得自己落一份。
  await writeContract(dir, 'oob', { requirements: ['文件要在'], forbidden, doneWhen: [] })
  try {
    const result = await createPipeline(ctx).runPipeline({
      cwd: dir,
      project: 'oob',
      intent: '改文件',
      requirements: [`文件要在\ncheck: ${NODE} -e "${checkCmd}"`],
      checks: [],
      forbidden,
      settings: settingsOf(),
      mode: 'run',
    })
    const log = await readFile(join(dir, '.project-flow', 'oob', 'run.log'), 'utf8').catch(() => '')
    return { result, log }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 })
  }
}

const OOB = /越界/u

// ── 一、越界必须停机 ──────────────────────────────────────

test(
  '实施段写了不许碰的路径：判 blocked，不进质检',
  async () => {
    const { result } = await run({
      writes: { 'src/legacy/old.js': 'x\n', 'ok.txt': 'ok\n' },
      forbidden: ['src/legacy'],
    })
    assert.equal(result.outcome, 'blocked', `越界却返回 ${result.outcome}——这就是「查到了却放行」`)
    // 停在第 3 段：质检根本没跑
    assert.equal(result.stage, 3)
    assert.equal(result.assertions, null, '越界还在跑质检，断言不该有值')
  },
  { timeout: 60000 },
)

test(
  '越界判词里列出具体文件，不是只说「有越界」',
  async () => {
    const { result } = await run({
      writes: { 'src/legacy/a.js': 'a\n', 'src/legacy/b.js': 'b\n' },
      forbidden: ['src/legacy'],
    })
    // 两道拦截各管一半，谁先命中都算拦住了，但判词都必须点名文件：
    //   · 实施段末尾的「契约 forbidden」拦截 → 「改了不许碰的地方：…」
    //   · 质检前的「diff 不在台账」拦截     → 「FAIL（越界改动 N 个文件：…）」
    assert.match(result.verdict, /(越界|不许碰)/u, `判词看不出是拦了什么：${result.verdict}`)
    assert.match(result.verdict, /src\/legacy/u, `判词里没点名路径：${result.verdict}`)
  },
  { timeout: 60000 },
)

test(
  '越界时 issues 里写清踩了哪条规则，便于返工和复盘',
  async () => {
    const { result } = await run({ writes: { 'src/legacy/x.js': 'x\n' }, forbidden: ['src/legacy'] })
    const joined = result.issues.join('｜')
    assert.match(joined, /src\/legacy/u, `issues 里没写路径：${joined}`)
  },
  { timeout: 60000 },
)

test(
  '越界后日志里留下记录，不是静默停机',
  async () => {
    const { log } = await run({ writes: { 'src/legacy/x.js': 'x\n' }, forbidden: ['src/legacy'] })
    assert.match(log, OOB, `日志里没有越界记录：${log.slice(-500)}`)
  },
  { timeout: 60000 },
)

// ── 二、没越界时不许误伤 ──────────────────────────────────

test(
  '没碰 forbidden 时照常跑完',
  async () => {
    const { result } = await run({ writes: { 'src/ok/a.js': 'a\n' }, forbidden: ['src/legacy'] })
    assert.notEqual(result.outcome, 'blocked', `没越界却被拦：${result.verdict}`)
  },
  { timeout: 60000 },
)

test(
  'forbidden 为空时什么都不拦',
  async () => {
    const { result } = await run({ writes: { 'src/legacy/a.js': 'a\n' }, forbidden: [] })
    assert.notEqual(result.outcome, 'blocked', '没有契约就不该有越界这回事')
  },
  { timeout: 60000 },
)

// ── 三、判定用真改动，不用自述 ────────────────────────────

test(
  '自述说没碰、实际碰了：照样拦（这是要求 5 的下游）',
  async () => {
    const { result } = await run({
      writes: { 'src/legacy/sneaky.js': 'x\n' },
      claimed: ['ok.txt'],
      forbidden: ['src/legacy'],
    })
    assert.equal(result.outcome, 'blocked', '自述说没碰就放行，等于「不许碰」靠模型自觉')
    assert.match(result.verdict, /src\/legacy/u)
  },
  { timeout: 60000 },
)

test(
  '自述说碰了、实际没碰：不拦（判据是真改动，不是自述）',
  async () => {
    const { result } = await run({
      writes: { 'ok.txt': 'ok\n' },
      claimed: ['src/legacy/ghost.js'],
      forbidden: ['src/legacy'],
    })
    assert.notEqual(result.outcome, 'blocked', `自述说碰了但实际没碰，不该拦：${result.verdict}`)
  },
  { timeout: 60000 },
)

// ── 四、台账之外的手改（第二道拦截）─────────────────────
//
// 上层那条「实施段碰了 forbidden」在实施段末尾就拦住了。而这一道管的是
// 另一半：diff 里有、补丁台账里没有的文件——说明有别的东西在工作区动了文件，
// 这一轮的结论不该被当成本轮实施的成果。修之前它只记一句日志就继续走质检。

test(
  '台账之外的手改：diff 有、台账没有 → 判 FAIL 停机',
  async () => {
    // 造这一轮的副产物：判据命令自己往工作区里写一个文件。
    //
    // 为什么用判据命令而不是在子会话里写：实施段的写入会被 after 快照
    // 收进去、跟着进台账，那样就不算「台账之外」了。判据是在 after 快照
    // **之后**跑的，它写出来的东西谁都没想到、也不会进台账——真实场景里
    // 对应「跑测试时生成了快照文件」「有人在质检前手改了一个文件」。
    const { result, log } = await run({
      writes: { 'built.txt': 'built\n' },
      checkCmd: `require('fs').writeFileSync('side-effect.txt','handmade')`,
    })
    assert.equal(result.outcome, 'blocked', `台账外的改动被放行了：${result.outcome}／${result.verdict}`)
    assert.equal(result.stage, 4, '应该停在质检之前那一步')
    assert.match(result.verdict, /越界改动/u, `判词没说是越界：${result.verdict}`)
    assert.match(result.verdict, /side-effect\.txt/u, `判词没点名文件：${result.verdict}`)
    assert.match(log, /越界改动/u, '日志里没有越界记录')
  },
  { timeout: 60000 },
)

test(
  '没有台账之外的改动时，这一道不误伤',
  async () => {
    const { result } = await run({ writes: { 'built.txt': 'built\n' } })
    assert.notEqual(result.outcome, 'blocked', `没有越界却拦了：${result.verdict}`)
  },
  { timeout: 60000 },
)
