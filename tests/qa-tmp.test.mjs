/**
 * 质检探测区：给质检子会话一块写临时脚本的地方，别让它被自己的越界检测判死。
 *
 * 踩过的现场（ancient-lamps-deck 实测，一趟活白烧两小时）：
 *
 * 质检要核「这一页的字有没有溢出」「这块色对不对」，就得写临时脚本、导局部
 * 放大图。它落在项目目录的 `_build/`、`_probe/` 下——而 `oobAfterQaPart` 会把
 * 「质检阶段新冒出来、台账里又没有」的文件一律判越界并停机。实测连停四次
 * （22 / 78 / 62 / 22 个文件），每轮质检的成果作废，返工重来。
 *
 * 质检本身没做错什么，它只是没被指定「临时文件该放哪」。
 *
 * 这一套钉四件事：
 *   1. 提示词真的把探测区路径写进去了，并写清「只许写这里」
 *   2. 探测区里的文件不进越界判定（路径判断本身，直接钉函数）
 *   3. **工作区里的业务文件照旧拦** —— 修这个病灶不能顺手把防篡改放松了
 *   4. `.project-flow/` 但不在 qa-tmp 里的写入也不算放过
 *
 * 关于「怎么验第 2/3 条」的一个坑：一开始我是跑真的一轮、让质检段往指定路径
 * 写东西，再看会不会 blocked。**那个测法永远是绿的、什么都没验到**——因为
 * 整个 `.project-flow/` 都在快照排除清单上，`collectDiffPaths` 根本看不见
 * 那些写入。真正需要 disprove 的是「配置覆盖了排除清单」那种情况，所以这里
 * 直接对 `insideQaTmp` 断言，再加一条真跑一轮确认不误伤。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { sibling } from './paths.mjs'

process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'pf-qa-tmp-home-'))

const { QA_PROMPT } = await import(pathToFileURL(sibling('prompts/rules.mjs')).href)
const { qaTmpDir, stateDir, insideQaTmp } = await import(pathToFileURL(sibling('shared/util.mjs')).href)
const { DEFAULT_SNAPSHOT_EXCLUDES } = await import(pathToFileURL(sibling('shared/constants.mjs')).href)

// 跨平台：不能写死 Windows 绝对路径——CI 在 Linux 上跑时，`D:\...` 不是绝对路径，
// `resolve(cwd, ...)` 会把它拼成奇怪的 Unix 路径，与 `join(CWD, ...)` 对不上。
const CWD = resolve('demo-workflow-root')
const PROBE = qaTmpDir(CWD, 'demo')

// ── 一、探测区的位置与它为什么安全 ──────────────────────────

test('探测区在 .project-flow/<项目>/qa-tmp 下，不在工作区里', () => {
  assert.equal(PROBE, join(stateDir(CWD, 'demo'), 'qa-tmp'))
  assert.ok(PROBE.includes('.project-flow'), `探测区必须在 .project-flow 下：${PROBE}`)
})

test('★ .project-flow 在快照排除清单上 —— 这就是「写了也不进 diff」的依据', () => {
  // 这条断言是整套设计的地基：如果哪一天 .project-flow/ 被从排除清单里删了，
  // 探测区里的每个临时文件都会漏进 diff，然后被判越界。测试要跟着红。
  assert.ok(
    DEFAULT_SNAPSHOT_EXCLUDES.some(entry => entry.replace(/\/$/u, '') === '.project-flow'),
    `.project-flow 必须在默认排除清单里，现在是：${DEFAULT_SNAPSHOT_EXCLUDES.join(' ')}`,
  )
})

// ── 二、提示词 ──────────────────────────────────────────────

test('★ 质检提示词里点了这个目录，并写明「只许写这里」', () => {
  const prompt = QA_PROMPT('需求', '计划', '日志', { ok: true, text: 'diff' }, '', PROBE)
  assert.ok(prompt.includes(PROBE), '提示词里没有探测区路径：它会把脚本写回 _build/')
  assert.match(prompt, /只许写在这里|全部写到上面那个目录/u)
  assert.match(prompt, /严禁/u)
  // 要点名那几个它最容易顺手写进去的目录，否则「严禁」等于没写
  for (const bad of ['_build/', '_probe/', 'output/']) {
    assert.ok(prompt.includes(bad), `要点名 ${bad}`)
  }
})

test('提示词说清了「为什么」——不然下次改文案的人会把它当噪音删掉', () => {
  const prompt = QA_PROMPT('需求', '计划', '日志', { ok: true, text: 'diff' }, '', PROBE)
  assert.match(prompt, /不进快照|不进 diff|不进补丁台账/u)
  assert.match(prompt, /作废|越界/u, '要说清后果是什么')
})

test('检测命令的示例指向探测区里的脚本文件，不是内联代码', () => {
  const prompt = QA_PROMPT('需求', '计划', '日志', { ok: true, text: 'diff' }, '', PROBE)
  // 断言要钉「示例长什么样」，不能钉「文案里不许出现 python -c」——
  // 「禁止 python -c」这句话本身就得写出它，那样写出来的断言必然自相矛盾。
  assert.match(prompt, /就这么写/u, '要有一段教它怎么写 detect')
  assert.match(prompt, /python[^\n]*check_Q-003\.py/u, '示例必须是一个脚本文件路径')
  assert.match(prompt, /禁止内联代码|一律被拒/u, '要明说内联代码会被拒')
})

test('不传探测区参数时不输出这一节（旧调用点不会被塞进半截文案）', () => {
  const prompt = QA_PROMPT('需求', '计划', '日志', { ok: true, text: 'diff' }, '')
  assert.ok(!prompt.includes('只许写在这里'))
  assert.ok(!prompt.includes('qa-tmp'))
})

// ── 三、路径判断本身（这才是越界那一关真正依赖的东西）────────

test('★ 探测区里的文件判在里面', () => {
  for (const path of [
    join('.project-flow', 'demo', 'qa-tmp', 'check_Q-003.py'),
    join('.project-flow', 'demo', 'qa-tmp', 'crop_p07.png'),
    join('.project-flow', 'demo', 'qa-tmp', 'deep', 'nested', 'x.txt'),
    `.${sep}${join('.project-flow', 'demo', 'qa-tmp', 'a.py')}`,
    join(CWD, '.project-flow', 'demo', 'qa-tmp', 'abs.py'),
  ]) {
    assert.equal(insideQaTmp(CWD, 'demo', path), true, `该判在探测区里：${path}`)
  }
})

test('★ 工作区里的业务文件判在外面（防篡改没被放松）', () => {
  for (const path of [
    join('src', 'sneaked.js'),
    join('_build', 'verify.py'),
    join('_probe', 'cb_05.png'),
    join('output', 'pages', 'page_01.png'),
    'index.html',
    join('.project-flow', 'demo', 'Requirement.md'),
    join('.project-flow', 'demo', 'QA_Report.md'),
    join('.project-flow', 'demo', 'qa-tmpish', 'x.py'),
    join('.project-flow', 'other-project', 'qa-tmp', 'x.py'),
  ]) {
    assert.equal(insideQaTmp(CWD, 'demo', path), false, `不该判在探测区里：${path}`)
  }
})

test('「qa-tmp」只认整段目录名，不认前缀相同的兄弟目录', () => {
  // 这条防的是 startsWith 写错：`qa-tmpish` / `qa-tmp2` 都不是探测区。
  assert.equal(insideQaTmp(CWD, 'demo', join('.project-flow', 'demo', 'qa-tmp2', 'x.py')), false)
  assert.equal(insideQaTmp(CWD, 'demo', join('.project-flow', 'demo', 'my-qa-tmp', 'x.py')), false)
  // 但探测区**内部**任意深度都在里面
  assert.equal(insideQaTmp(CWD, 'demo', join('.project-flow', 'demo', 'qa-tmp', 'a', 'b', 'c.py')), true)
})

test('空值、非字符串不炸，一律判在外面', () => {
  for (const bad of ['', '   ', undefined, null, 0, {}]) {
    assert.equal(insideQaTmp(CWD, 'demo', bad), false)
  }
})

test('Windows 路径大小写不敏感：同一路径换大小写仍认得出', () => {
  if (process.platform !== 'win32') return
  const root = resolve('CaseRoot')
  const variant = process.platform === 'win32' ? root.toUpperCase() : root
  const literal = join(root, '.project-flow', 'demo', 'QA-TMP', 'x.py')
  // Linux 上目录名大小写是敏感的，搜不到就不强求——这条主要是验 Windows 那边的小写折叠。
  if (process.platform !== 'win32') {
    assert.equal(insideQaTmp(variant, 'demo', literal), true)
    return
  }
  assert.equal(insideQaTmp(variant, 'demo', literal), true)
})

// ── 四、真跑一轮：探测区的写法不误伤 ────────────────────────

const { execFileSync } = await import('node:child_process')
const { configure, settingsOf } = await import(pathToFileURL(sibling('config/settings.mjs')).href)
const { createPipeline } = await import(pathToFileURL(sibling('runner/pipeline.mjs')).href)
const { writeContract } = await import(pathToFileURL(sibling('persistence/state.mjs')).href)

const NODE = JSON.stringify(process.execPath)
const wrap = obj => ['```json', JSON.stringify(obj), '```'].join('\n')
const PLAN = wrap({ plan: '改文件', buildTicket: '改文件' })

/**
 * 跑一轮，**质检段**（不是实施段）往指定路径写东西。
 *
 * 三条坑（都是实测踩出来的，少一条就走不到质检）：
 *   · quick 模式在 check 全过时会跳过质检子会话 ⇒ 必须 safe；
 *   · 判据恒真会被拦在开工之前（`process.exit(0)` 不行）；
 *   · 实施段零改动时流水短路（「判据验的是现在状态对不对」）⇒ 实施段必须真写。
 *
 * @param qaWrites 质检段要写的相对路径（相对 cwd）→ 内容
 */
async function runWithQaWrites(qaWrites) {
  const dir = await mkdtemp(join(tmpdir(), 'pf-qatmp-'))
  await writeFile(join(dir, 'base.txt'), 'base\n', 'utf8')
  const git = args => execFileSync('git', args, { cwd: dir, stdio: 'ignore' })
  git(['init', '-q'])
  git(['add', '-A'])
  git(['-c', 'user.email=a@b.c', '-c', 'user.name=t', 'commit', '-qm', 'init'])

  const ctx = {
    subagents: {
      startActivation(options) {
        const label = String(options.label ?? '')
        const isBuild = label.includes('实施')
        const isQa = label.includes('质检')
        const text = label.includes('规划')
          ? PLAN
          : isBuild
            ? wrap({ summary: '改完了', files: ['built.txt'] })
            : wrap({ verdict: 'PASS', reasons: ['核过了'], acceptable_risks: [] })
        return {
          result: (async () => {
            if (isBuild) await writeFile(join(dir, 'built.txt'), 'built\n', 'utf8')
            if (isQa) {
              for (const [name, body] of Object.entries(qaWrites ?? {})) {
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
    deliveryMode: 'safe',
    maxRework: 0,
    watchdogEnabled: false,
    checkStrictEval: false,
    snapshotEnabled: true,
  })
  await writeContract(dir, 'qat', { requirements: ['文件要在'], forbidden: [], doneWhen: [] })
  const checkCmd = "const t=require('fs').readFileSync('built.txt','utf8'); if(!t.includes('built')) process.exit(1)"
  try {
    const result = await createPipeline(ctx).runPipeline({
      cwd: dir,
      project: 'qat',
      intent: '改文件',
      requirements: [`文件要在\ncheck: ${NODE} -e "${checkCmd}"`],
      checks: [],
      forbidden: [],
      settings: settingsOf(),
      mode: 'run',
    })
    const log = await readFile(join(dir, '.project-flow', 'qat', 'run.log'), 'utf8').catch(() => '')
    return { result, log }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 })
  }
}

test(
  '★ 质检往探测区里写脚本和裁剪图：整轮照常走完，不判越界',
  async () => {
    const probeRel = ['.project-flow', 'qat', 'qa-tmp']
    const { result, log } = await runWithQaWrites({
      [join(...probeRel, 'check_Q-001.py')]: 'import sys; sys.exit(0)\n',
      [join(...probeRel, 'crop_p07.png')]: 'not-a-real-png',
    })
    assert.doesNotMatch(result.verdict, /越界改动/u, `判词里不该出现越界：${result.verdict}`)
    assert.doesNotMatch(log, /越界改动/u, '日志里不该记越界')
  },
  { timeout: 90000 },
)

test(
  '质检什么都没多写：不误伤',
  async () => {
    const { result } = await runWithQaWrites({})
    assert.doesNotMatch(result.verdict, /越界改动/u, `什么都没写却拦了：${result.verdict}`)
  },
  { timeout: 90000 },
)
