/**
 * 面板数据（T5 数据层）的测试。
 *
 * 面板要显示的东西里，issues 和 assertions 得从 QA_Report.md 读回来。
 * 这一套只盯解析和接线，不管界面长什么样——界面那块测不了。
 *
 * 关键一条：读不到报告要返回空结构，不能抛。没跑过质检的项目本来就没有
 * 这份文件，面板不该因为它白屏。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { mkdir, writeFile, rm, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { LIVE_DIR, sourceText } from './paths.mjs'

const mod = await import(pathToFileURL(join(LIVE_DIR, 'index.js')).href + `?t=${Date.now()}`)
const { parseAssertionBlock, parseIssueBlock } = mod

const source = sourceText()

const REPORT = `---
verdict: "FAIL（断言未过 1 条）"
round: 1
assertions:
  - req: 1
    cmd: "node -e \\"process.exit(1)\\""
    exit: 1
    durationMs: 63
    status: fail
  - req: 2
    cmd: "npm run test:ci"
    exit: 0
    durationMs: 1840
    status: pass
  - req: 3
    cmd: ""
    exit: null
    durationMs: 0
    status: unverified
issues:
  - id: Q-001
    severity: P0
    location: src/foo.ts:88
    claim: 任务书要求 X，实际未实现
    detect: npm test -- foo.test.ts
    pass: 全部 12 条通过
    status: open
  - id: Q-002
    severity: P1
    claim: 另一条
    status: closed
---

# 质检结论：FAIL

正文随便写点什么。
`

test('断言块能读回来：req / cmd / exit / status', () => {
  const rows = parseAssertionBlock(REPORT)
  assert.equal(rows.length, 3)
  assert.equal(rows[0].req, 1)
  assert.equal(rows[0].cmd, 'node -e "process.exit(1)"')
  assert.equal(rows[0].exit, 1)
  assert.equal(rows[0].status, 'fail')
  assert.equal(rows[1].status, 'pass')
  assert.equal(rows[1].durationMs, 1840)
})

test('没写 exit 的记 null，不记 0——「没跑」和「跑过了是 0」是两件事', () => {
  const rows = parseAssertionBlock(REPORT)
  assert.equal(rows[2].status, 'unverified')
  assert.equal(rows[2].exit, null)
})

test('issues 段不会被当成 assertions 读进去', () => {
  const rows = parseAssertionBlock(REPORT)
  assert.equal(rows.length, 3, 'issues 下面那两条不该混进断言')
})

test('没有前置块就返回空数组', () => {
  assert.deepEqual(parseAssertionBlock('# 只有正文\n\n没有前置块'), [])
  assert.deepEqual(parseAssertionBlock(''), [])
  assert.deepEqual(parseAssertionBlock(undefined), [])
})

test('issues 和 assertions 能同时读，互不串味', () => {
  const issues = parseIssueBlock(REPORT)
  assert.equal(issues.length, 2)
  assert.equal(issues[0].id, 'Q-001')
  assert.equal(issues[0].severity, 'P0')
  assert.equal(issues[0].status, 'open')
  assert.equal(issues[1].status, 'closed')
})

test('panelSnapshot 把报告摘要带出去了', () => {
  assert.ok(source.includes('report: await panelReportOf(watch, name)'), '项目对象里要带 report 字段')
  assert.ok(source.includes('async function panelReportOf(watch, name)'), '要有那个摘要函数')
})

test('读不到报告返回空结构，不抛', () => {
  const at = source.indexOf('async function panelReportOf(watch, name)')
  assert.ok(at > 0)
  const window = source.slice(at, at + 1400)
  assert.ok(window.includes('const empty = {'), '要有空结构兜底')
  assert.ok(window.includes('return empty'), '读不到就返回空结构')
  assert.ok(window.includes('} catch {'), '读文件失败要吞掉，不往外抛')
})

test('只留还开着的问题，closed 的不进面板', () => {
  const at = source.indexOf('async function panelReportOf(watch, name)')
  const window = source.slice(at, at + 1400)
  assert.ok(window.includes("item.status === 'open' || item.status === 'reopened'"), '面板只该显示 open 和 reopened')
})

test('挂掉的命令单独拎出来，带退出码', () => {
  const at = source.indexOf('function failedOf')
  assert.ok(at > 0, '要有那个「把挂掉的命令拎出来」的函数')
  const window = source.slice(at, at + 900)
  assert.ok(window.includes("item.status === 'fail'"), 'fail 要进 failed')
  assert.ok(window.includes('exit: Number.isInteger(item.exit)'), '退出码要带上')
})

test('★ 断言统计读 state.json 里的权威记录，不采信报告 front matter', () => {
  // RT-049②：QA_Report.md 在快照排除目录里，实施段能随手改。往 front matter
  // 塞四条 status: pass 的假断言，面板原来就显示「4 条全过」。
  const at = source.indexOf('async function panelReportOf')
  assert.ok(at > 0)
  const window = source.slice(at, at + 2600)
  assert.ok(window.includes('qaAssertions'), '要读 state.json 里的 qaAssertions')
  assert.ok(window.includes('source:'), '要标出这份数是命令跑的还是从报告里读的')
})

test('★ 带 BOM 的 state.json 也读得出来，项目不会从面板上消失', async () => {
  // 真机踩到过：opc-deck-v4 的 state.json 开头带 0xEF 0xBB 0xBF（记事本另存、
  // PowerShell 写法、从别的机器拷，都会带）。JSON.parse 见到 BOM 直接抛，
  // readState 返回 undefined，面板就把它跳过了——9 个项目只显示 8 个，
  // 而且一声不响。
  const home = await mkdtemp(join(tmpdir(), 'pf-bom-'))
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const root = join(home, '工作流')
    const dir = join(root, '.project-flow', 'bomproj')
    await mkdir(dir, { recursive: true })
    const body = JSON.stringify({ stage: 4, status: 'passed', rework: 1 }, null, 2)
    // 手工拼 BOM：0xEF 0xBB 0xBF
    await writeFile(
      join(dir, 'state.json'),
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(body + '\n', 'utf8')]),
    )
    const settings = {
      flowGate: 'strict',
      flowRoot: '',
      maxRework: 2,
      maxConcurrentProjects: 2,
      provider: 'spawn',
      intentModel: '',
      planModel: '',
      buildModel: '',
      checkModel: '',
      planProvider: '',
      buildProvider: '',
      checkProvider: '',
      domain: 'auto',
      autoCreateFlowDir: true,
    }
    const snap = await mod.panelSnapshot(root, settings)
    assert.equal(snap.projects.length, 1, '带 BOM 的项目必须还在')
    assert.equal(snap.projects[0].project, 'bomproj')
    assert.equal(snap.projects[0].stage, 4)
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    await rm(home, { recursive: true, force: true }).catch(() => {})
  }
})
