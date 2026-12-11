/**
 * 回归语料跑一遍。
 *
 * 目的只有一个：改四阶逻辑之后，知道哪些判定变了。以前靠手动造场景，
 * 改一处不知道碰坏别处——现在一条命令给结论。
 *
 * 用法：
 *   node bench/run.mjs            跑全部
 *   node bench/run.mjs qa-        只跑文件名含 qa- 的
 *
 * 任何一条不过就非零退出。输出是 {case, expected, actual, pass} 一行一条。
 */
import { readFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const CORPUS = join(HERE, 'corpus')
const PLUGIN = process.env.PF_LIVE_DIR ?? join(HERE, '..')

const mod = await import(pathToFileURL(join(PLUGIN, 'core.mjs')).href + `?t=${Date.now()}`)
const { parseIssueBlock, parseRequirementChecks, parseAssertionBlock, gateAssertions } = mod

const openOf = issues => issues.filter(item => item.status === 'open' || item.status === 'reopened')
const closedOf = issues => issues.filter(item => item.status === 'closed')

/**
 * 每个语料喂给哪个判定、期望什么。
 *
 * 名字就是断言——看文件名叫得出这条在防什么。加语料只要往这儿补一行，
 * 不用改判定逻辑：判定逻辑改了，这一跑就告诉你哪条变了。
 */
const CASES = [
  // ── PASS/FAIL 判定 ──
  {
    file: 'qa-pass.md',
    why: '一份干净的 PASS 报告，不该读出任何问题',
    judge: text => ({ open: openOf(parseIssueBlock(text)).length }),
    expect: { open: 0 },
  },
  {
    file: 'qa-fail-3-issues.md',
    why: '判 FAIL 且正好三条问题，编号要连号',
    judge: text => {
      const open = openOf(parseIssueBlock(text))
      return { open: open.length, ids: open.map(item => item.id).join(',') }
    },
    expect: { open: 3, ids: 'Q-001,Q-002,Q-003' },
  },
  {
    file: 'qa-reverify-partial.md',
    why: '复验轮：一条关单两条还开着，编号不能重排',
    judge: text => {
      const all = parseIssueBlock(text)
      return {
        open: openOf(all).length,
        closed: closedOf(all).length,
        ids: openOf(all)
          .map(i => i.id)
          .join(','),
      }
    },
    expect: { open: 2, closed: 1, ids: 'Q-001,Q-003' },
  },

  // ── 问题开关单 ──
  {
    file: 'qa-fail-missing-detect.md',
    why: '有一条问题缺 detect，必须数出来——没有检测命令的缺陷等于没定义',
    judge: text => {
      const open = openOf(parseIssueBlock(text))
      return { missingDetect: open.filter(item => typeof item.detect !== 'string' || item.detect.trim() === '').length }
    },
    expect: { missingDetect: 1 },
  },
  {
    file: 'reverify-table-not-defects.md',
    why: '复验对照表只是表格，不是缺陷清单——整表必须判成「没有问题」',
    judge: text => ({ open: openOf(parseIssueBlock(text)).length }),
    expect: { open: 0 },
  },

  // ── 断言执行 ──
  {
    file: 'requirement-with-check.md',
    why: '两条要求各带一条判据，都要读出来',
    judge: text => {
      const checks = parseRequirementChecks(text)
      return { count: checks.length, reqs: checks.map(item => item.req).join(',') }
    },
    expect: { count: 2, reqs: '1,2' },
  },
  {
    file: 'requirement-no-check.md',
    why: '一条判据都没有，判据没启用，走老路',
    judge: text => ({ count: parseRequirementChecks(text).length }),
    expect: { count: 0 },
  },
  {
    file: 'qa-fail-assertion.md',
    why: '断言挂了，结论必须是 FAIL 而不是 PASS',
    judge: text => {
      const assertions = parseAssertionBlock(text)
      // gateAssertions 返回的是对象（还带 failed/unverified 明细），不是一句话。
      return {
        verdict: gateAssertions(assertions, 2).verdict,
        fail: assertions.filter(item => item.status === 'fail').length,
      }
    },
    expect: { verdict: 'FAIL', fail: 1 },
  },
  {
    file: 'qa-unverified-only.md',
    why: '判不了不等于判过了：全是 unverified 时不许给 PASS',
    judge: text => {
      const assertions = parseAssertionBlock(text)
      return { verdict: gateAssertions(assertions, 1).verdict }
    },
    expect: { verdict: 'UNVERIFIED' },
  },
]

const filter = process.argv[2] ?? ''
const only = CASES.filter(item => filter === '' || item.file.includes(filter))

let failed = 0
for (const item of only) {
  let text
  try {
    text = await readFile(join(CORPUS, item.file), 'utf8')
  } catch {
    console.log(`✖ ${item.file}  语料文件不存在`)
    failed += 1
    continue
  }
  let actual
  try {
    actual = item.judge(text)
  } catch (error) {
    actual = { error: error.message }
  }
  const ok = Object.entries(item.expect).every(([key, want]) => actual[key] === want)
  if (!ok) failed += 1
  console.log(`${ok ? '✔' : '✖'} ${item.file}`)
  console.log(`  期望 ${JSON.stringify(item.expect)}`)
  console.log(`  实得 ${JSON.stringify(actual)}`)
  if (!ok) console.log(`  这条防的是：${item.why}`)
}

console.log(`\n${only.length - failed}/${only.length} 通过`)
process.exit(failed === 0 ? 0 : 1)
