/**
 * 问题级闭环（T1）的单测。
 *
 * 盯四件事：
 *   1. 编号是身份：跨轮沿用，不新发号
 *   2. closed 不许复活，除非 diff 真动了同一处
 *   3. detect / pass 缺一个，这条问题就不成立
 *   4. 没有声明严重级的表格整张跳过，不许猜
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { LIVE_DIR } from './paths.mjs'

const mod = await import(pathToFileURL(join(LIVE_DIR, 'index.js')).href + `?t=${Date.now()}`)
const {
  issueKeyOf,
  normalizeIncomingIssues,
  parseIssueBlock,
  mergeIssueRounds,
  diffTouches,
  parseIssueTables,
  renderFixLog,
  renderKnownIssues,
  renderQaFrontMatter,
} = mod

const issue = over => ({
  severity: 'P1',
  location: 'src/a.ts:12',
  claim: '空数组会抛错',
  evidence: 'diff 第 12 行没有 length 判断',
  detect: 'node -e "require(\'./a\')([])"',
  pass: '返回 [] 而不是抛错',
  ...over,
})

const DIFF = [
  'diff --git a/src/a.ts b/src/a.ts',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -8,6 +8,9 @@',
  ' const x = 1',
  '+if (list.length === 0) return []',
  '+const y = 2',
  ' }',
  '--- a/src/b.ts',
  '+++ b/src/b.ts',
  '@@ -100,3 +100,3 @@',
  '-old',
  '+new',
].join('\n')

// ── 身份 ──────────────────────────────────────────────────────

test('同一条问题：空白、大小写、标点变了，还是同一个键', () => {
  const a = issueKeyOf(issue({ claim: '空数组会抛错。', location: './src/a.ts:12' }))
  const b = issueKeyOf(issue({ claim: '  空数组会抛错 ', location: 'SRC/a.ts:12' }))
  assert.equal(a, b)
})

test('严重级换了不算换问题（那是同一处的同一个毛病，只是这轮判得更重）', () => {
  assert.equal(issueKeyOf(issue({ severity: 'P0' })), issueKeyOf(issue({ severity: 'P2' })))
})

test('位置或说法变了就是另一条', () => {
  assert.notEqual(issueKeyOf(issue()), issueKeyOf(issue({ location: 'src/c.ts:12' })))
  assert.notEqual(issueKeyOf(issue()), issueKeyOf(issue({ claim: '返回类型不对' })))
})

// ── 规整 ──────────────────────────────────────────────────────

test('模型给的 severity 不合法时按 P1 收着，空问题直接丢掉', () => {
  const list = normalizeIncomingIssues([
    { severity: 'blocker', location: 'x', claim: 'y', detect: 'd', pass: 'p' },
    { severity: 'P0', location: '', claim: '', detect: 'd', pass: 'p' },
    'not an object',
    null,
  ])
  assert.equal(list.length, 1)
  assert.equal(list[0].severity, 'P1')
})

// ── 台账写读 ──────────────────────────────────────────────────

test('台账写进报告前置块再读回来，八条字段一个不少', () => {
  const issues = [
    {
      id: 'Q-001',
      severity: 'P0',
      location: 'src/a.ts:12',
      claim: '空数组会抛错',
      evidence: 'diff 12',
      detect: 'node -e 1',
      pass: '返回 []',
      status: 'open',
      roundsOpen: 1,
    },
    {
      id: 'Q-002',
      severity: 'P2',
      location: 'src/b.ts',
      claim: '命名不好',
      evidence: '自述',
      detect: '人工看',
      pass: '名字能读懂',
      status: 'closed',
    },
  ]
  const block = renderQaFrontMatter({ verdict: 'FAIL', round: 1, issues, assertions: [] })
  const back = parseIssueBlock(block)
  assert.equal(back.length, 2)
  for (const key of ['id', 'severity', 'location', 'claim', 'evidence', 'detect', 'pass', 'status']) {
    assert.ok(back[0][key] !== undefined, `缺字段 ${key}`)
  }
  assert.equal(back[0].id, 'Q-001')
  assert.equal(back[0].claim, '空数组会抛错')
  assert.equal(back[0].roundsOpen, 1)
  assert.equal(back[1].status, 'closed')
})

test('没有 issues 的报告也能读，读出来是空表', () => {
  assert.deepEqual(parseIssueBlock(renderQaFrontMatter({ verdict: 'PASS', round: 0, issues: [], assertions: [] })), [])
  assert.deepEqual(parseIssueBlock(''), [])
})

// ── 跨轮合并 ──────────────────────────────────────────────────

test('第一轮：三条新问题依次发号 Q-001 / Q-002 / Q-003', () => {
  const ledger = mergeIssueRounds(
    [],
    [
      issue({ claim: '第一条' }),
      issue({ claim: '第二条', location: 'src/b.ts:3' }),
      issue({ claim: '第三条', location: 'src/c.ts:7' }),
    ],
    DIFF,
  )
  assert.deepEqual(
    ledger.issues.map(item => item.id),
    ['Q-001', 'Q-002', 'Q-003'],
  )
  assert.equal(ledger.openCount, 3)
})

test('第二轮只提 Q-002 修好：它的编号不变并 closed，另外两条仍是原来的号且 open', () => {
  const round1 = mergeIssueRounds(
    [],
    [
      issue({ claim: '第一条' }),
      issue({ claim: '第二条', location: 'src/b.ts:3' }),
      issue({ claim: '第三条', location: 'src/c.ts:7' }),
    ],
    DIFF,
  )
  const round2 = mergeIssueRounds(
    round1.issues,
    [issue({ claim: '第二条', location: 'src/b.ts:3', resolved: true })],
    DIFF,
  )
  const byId = new Map(round2.issues.map(item => [item.id, item]))
  assert.equal(byId.get('Q-002').status, 'closed')
  assert.equal(byId.get('Q-001').status, 'open')
  assert.equal(byId.get('Q-003').status, 'open')
  assert.equal(round2.openCount, 2)
})

test('模型没提的老问题不会自己消失（没提到不等于修好了）', () => {
  const round1 = mergeIssueRounds([], [issue({ claim: '第一条' })], DIFF)
  const round2 = mergeIssueRounds(round1.issues, [], DIFF)
  assert.equal(round2.issues.length, 1)
  assert.equal(round2.issues[0].status, 'open')
  assert.equal(round2.issues[0].roundsOpen, 1)
})

test('closed 的不许复活：diff 没碰那一处时，这轮又提也不认', () => {
  const closed = [{ ...issue({ location: 'src/z.ts:1', claim: '第一条' }), id: 'Q-001', status: 'closed' }]
  const ledger = mergeIssueRounds(closed, [issue({ location: 'src/z.ts:1', claim: '第一条' })], DIFF)
  assert.equal(ledger.issues.length, 0)
  assert.equal(ledger.openCount, 0)
})

test('closed 的复活要有条件：diff 真改了同一文件同一区段才算 reopened', () => {
  const closed = [{ ...issue(), id: 'Q-001', status: 'closed' }]
  const revived = mergeIssueRounds(closed, [issue()], DIFF)
  assert.equal(revived.issues.length, 1)
  assert.equal(revived.issues[0].status, 'reopened')
  assert.match(revived.issues[0].note, /同一处/u)

  const closedElsewhere = [{ ...issue({ location: 'src/z.ts:1' }), id: 'Q-002', status: 'closed' }]
  const untouched = mergeIssueRounds(closedElsewhere, [issue({ location: 'src/z.ts:1' })], DIFF)
  assert.equal(untouched.issues.length, 0)
})

test('缺 detect 或 pass → invalid，整轮不许算过', () => {
  const ledger = mergeIssueRounds([], [issue({ detect: '' })], DIFF)
  assert.equal(ledger.issues[0].status, 'invalid')
  assert.equal(ledger.invalid.length, 1)
  const ledger2 = mergeIssueRounds([], [issue({ pass: '   ' })], DIFF)
  assert.equal(ledger2.invalid.length, 1)
})

test('同一条问题连着三轮没闭环会被点名（stuck）', () => {
  let ledger = mergeIssueRounds([], [issue()], DIFF)
  for (let round = 0; round < 3; round += 1) {
    ledger = mergeIssueRounds(ledger.issues, [], DIFF)
  }
  assert.equal(ledger.issues[0].roundsOpen, 3)
  assert.equal(ledger.stuck.length, 1)
})

test('新问题不跟老问题抢号：接着最大号往后发', () => {
  const previous = [{ ...issue({ claim: 'a' }), id: 'Q-007', status: 'open' }]
  const ledger = mergeIssueRounds(previous, [issue({ claim: 'b', location: 'src/b.ts:1' })], DIFF)
  assert.deepEqual(ledger.issues.map(item => item.id).sort(), ['Q-007', 'Q-008'])
})

// ── diff 命中 ─────────────────────────────────────────────────

test('diff 命中：文件对上且行号落在 hunk 里', () => {
  assert.equal(diffTouches(DIFF, 'src/a.ts:12'), true)
  assert.equal(diffTouches(DIFF, 'src/a.ts'), true)
  assert.equal(diffTouches(DIFF, 'src/b.ts:101'), true)
})

test('diff 没命中：行号在外、文件不同、没有 diff', () => {
  assert.equal(diffTouches(DIFF, 'src/a.ts:500'), false)
  assert.equal(diffTouches(DIFF, 'src/nope.ts:12'), false)
  assert.equal(diffTouches('', 'src/a.ts:12'), false)
})

// ── 表格兜底 ──────────────────────────────────────────────────

test('表头声明了严重级的表才认，逐行变成问题', () => {
  const text = [
    '| 严重级 | 位置 | 问题 | 证据 | 检测 | 通过标准 |',
    '| --- | --- | --- | --- | --- | --- |',
    '| P1 | src/a.ts:12 | 空数组抛错 | diff 12 行 | node -e 1 | 返回 [] |',
    '| P2 | src/b.ts | 命名难读 | 自述 | 人工 | 能读懂 |',
  ].join('\n')
  const issues = parseIssueTables(text)
  assert.equal(issues.length, 2)
  assert.equal(issues[0].severity, 'P1')
  assert.equal(issues[0].detect, 'node -e 1')
})

test('没有严重级列的表整张跳过，不许凭「第二格像 P0」猜', () => {
  const text = [
    '| 编号 | 位置 | 问题 |',
    '| --- | --- | --- |',
    '| P1 | src/a.ts | 空数组抛错 |',
    '| P0 | src/b.ts | 死循环 |',
  ].join('\n')
  assert.deepEqual(parseIssueTables(text), [])
})

// ── 两份给人看的东西 ──────────────────────────────────────────

test('修复台账一行一条：编号 → 改了什么 → 命令 → 结果', () => {
  const text = renderFixLog(
    [
      { id: 'Q-002', change: '补了空数组判断', command: 'npm test -- a', result: '通过' },
      { id: 'Q-001', change: '改了类型', command: 'npx tsc --noEmit', result: '还是 2 个错' },
    ],
    2,
  )
  assert.match(text, /^## 本轮修复（R2）/u)
  assert.match(text, /Q-002 → 补了空数组判断 → `npm test -- a` → 通过/u)
  assert.match(text, /Q-001 → 改了类型 → `npx tsc --noEmit` → 还是 2 个错/u)
  assert.equal(text.split('\n').filter(line => line.startsWith('- ')).length, 2)
})

test('修复台账：没写命令也不编，留个空档', () => {
  const text = renderFixLog([{ id: 'Q-003', change: '改了点东西', result: '应该好了' }], 1)
  assert.match(text, /Q-003 → 改了点东西 → 应该好了/u)
})

test('给质检看的上一轮台账只列还没闭环的', () => {
  const text = renderKnownIssues([
    { ...issue({ claim: '还开着' }), id: 'Q-001', status: 'open' },
    { ...issue({ claim: '修好了' }), id: 'Q-002', status: 'closed' },
  ])
  assert.match(text, /Q-001/u)
  assert.equal(text.includes('Q-002'), false)
  assert.match(text, /resolved/u)
})
