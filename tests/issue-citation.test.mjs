/**
 * 质检段的三条修补，每条都要能证伪。
 *
 * 背景：D:\工作流\AB-150-三轮.md。三次同一种失败——代码全对，质检编一条
 * 任务书里没有的要求（或把已满足的事挂着），连挂三轮触发停机闸。
 *
 * 2026-12-07 复查时发现第一版修法把「假停机」换成了「假放行」，所以这里的
 * 边界用例是后补的：P0 不许被销账、跨目录同名不许误配、认不出条数要留痕、
 * 口令在 P0 上不生效。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { issueKeyOf, mergeIssueRounds, normalizeIncomingIssues, rejectUncitedClaims } from '../issues/issue.mjs'

const REQUIREMENT = `# 需求

## 用户要求

1. 第一条要求
2. 第二条要求
3. 第三条要求
`

const numberedSection = `# 需求

## 4. 判据

跑 node --test 全绿。

## 用户要求

1. 第一条要求
2. 第二条要求
`

function issueOf(overrides = {}) {
  return normalizeIncomingIssues([
    {
      severity: 'P1',
      location: 'src/a.mjs',
      claim: '金额单位还是浮点',
      detect: 'x',
      pass: 'y',
      ...overrides,
    },
  ])[0]
}

test('引用不存在的「第四节」的意见开不出来', () => {
  const issues = normalizeIncomingIssues([
    { severity: 'P1', location: 'Execution_Log.md', claim: '未按任务书第四节写明十组测试结果', detect: 'x', pass: 'y' },
    { severity: 'P1', location: 'src/a.mjs', claim: '金额单位还是浮点', detect: 'x', pass: 'y' },
  ])
  const { kept, rejected } = rejectUncitedClaims(issues, REQUIREMENT)
  assert.equal(rejected.length, 1, '第四节不存在，这条该被丢掉')
  assert.equal(kept.length, 1, '另一条真问题要留着')
  assert.match(rejected[0].note, /第四节/u)
})

test('任务书用「## 4. 判据」编号时，引用「第四节」是合法的，不许误杀', () => {
  const issues = normalizeIncomingIssues([
    { severity: 'P1', location: 'src/a.mjs', claim: '按第四节要求判据没跑起来', detect: 'x', pass: 'y' },
  ])
  const { kept, rejected } = rejectUncitedClaims(issues, numberedSection)
  assert.equal(rejected.length, 0, '## 4. 判据 就是第四节，不该被丢')
  assert.equal(kept.length, 1)
})

test('引用存在的「第 3 条」放行', () => {
  const issues = normalizeIncomingIssues([
    { severity: 'P1', location: 'src/a.mjs', claim: '第 3 条要求没做到', detect: 'x', pass: 'y' },
  ])
  const { kept, rejected } = rejectUncitedClaims(issues, REQUIREMENT)
  assert.equal(rejected.length, 0)
  assert.equal(kept.length, 1)
})

test('超出条数的「第 9 条」也开不出来', () => {
  const issues = normalizeIncomingIssues([
    { severity: 'P1', location: 'src/a.mjs', claim: '第 9 条要求没做到', detect: 'x', pass: 'y' },
  ])
  const { rejected } = rejectUncitedClaims(issues, REQUIREMENT)
  assert.equal(rejected.length, 1)
})

test('任务书认不出条数时放行但留 warning，不静默', () => {
  const vague = `# 需求\n\n把金额统一成分。保证测试全绿。\n`
  const issues = normalizeIncomingIssues([
    { severity: 'P1', location: 'src/a.mjs', claim: '第 9 条要求没做到', detect: 'x', pass: 'y' },
  ])
  const { kept, rejected, warnings } = rejectUncitedClaims(issues, vague)
  assert.equal(rejected.length, 0, '核不了就不拦')
  assert.equal(kept.length, 1)
  assert.equal(warnings.length, 1, '必须留痕：这道校验这轮没生效')
  assert.match(warnings[0], /认不出要求的条数/u)
})

test('不含章节引用的编造 claim 拦不住——这是已知局限，靠修法三/四兜底', () => {
  // AB-150 轮2 那条：「硬编码费率被改成 rateOf 查表，任务书未要求这一改动」。
  // 它不含任何「第 N 节/第 N 条」，修法二看不见它。这条测试是把这个洞记下来，
  // 免得以后有人以为引用校验能覆盖所有编造。
  const issues = normalizeIncomingIssues([
    {
      severity: 'P1',
      location: 'src/b/b001.mjs',
      claim: '硬编码费率被改成查表，任务书未要求这一改动',
      detect: 'x',
      pass: 'y',
    },
  ])
  const { kept, rejected } = rejectUncitedClaims(issues, REQUIREMENT)
  assert.equal(rejected.length, 0, '修法二拦不住它——所以还需要修法三和跑 detect 的修法四')
  assert.equal(kept.length, 1)
})

test('自称「不构成返工理由」的 P2 连开四轮也不触发停机闸', () => {
  const incoming = normalizeIncomingIssues([
    {
      severity: 'P2',
      location: 'src/b/b001.mjs',
      claim: '硬编码费率被改成查表，任务书未要求',
      detect: 'x',
      pass: '费率与测试断言一致，测试全过即视为可接受；不构成返工理由',
    },
  ])
  assert.equal(incoming[0].blocksRework, false)
  let previous = []
  let ledger
  for (let round = 0; round < 4; round += 1) {
    ledger = mergeIssueRounds(previous, incoming, '')
    previous = ledger.issues
  }
  assert.equal(ledger.stuck.length, 0, '自称不构成返工理由的不该进 stuck')
  assert.ok(ledger.openCount >= 1, '它仍然 open，留着给人看')
})

test('P1 的问题不会被「不构成返工理由」这句口令豁免', () => {
  // 口令是模型自己写的字段，能绕过闸门的口令等于没有闸门。
  const incoming = normalizeIncomingIssues([
    {
      severity: 'P1',
      location: 'src/b/b001.mjs',
      claim: '这里有安全漏洞，不影响交付',
      detect: 'x',
      pass: '不影响交付，可接受现状',
    },
  ])
  assert.equal(incoming[0].blocksRework, true, 'P1 不吃口令')
  let previous = []
  let ledger
  for (let round = 0; round < 4; round += 1) {
    ledger = mergeIssueRounds(previous, incoming, '')
    previous = ledger.issues
  }
  assert.equal(ledger.stuck.length, 1, 'P1 连挂三轮该进 stuck')
})

test('P2 被判据覆盖时强制销账，并进 autoClosed 供复核', () => {
  const incoming = normalizeIncomingIssues([
    { severity: 'P2', location: 'test/a/a-01.test.mjs', claim: '这一处格式不对', detect: 'x', pass: 'y' },
  ])
  const ledger = mergeIssueRounds([], incoming, '', {
    gatePassed: true,
    passedCommands: ['node --test test/a/a-01.test.mjs'],
  })
  assert.equal(ledger.openCount, 0)
  assert.equal(ledger.autoClosed.length, 1, '销账的必须单独列出来')
  assert.match(ledger.autoClosed[0].note, /auto-closed/u)
})

test('P1 就算被判据覆盖也不许销账', () => {
  const incoming = normalizeIncomingIssues([
    { severity: 'P1', location: 'test/a/a-01.test.mjs', claim: '这里有安全漏洞', detect: 'x', pass: 'y' },
  ])
  const ledger = mergeIssueRounds([], incoming, '', {
    gatePassed: true,
    passedCommands: ['node --test test/a/a-01.test.mjs'],
  })
  assert.equal(ledger.openCount, 1, '判据跑过不等于漏洞没了')
  assert.equal(ledger.autoClosed.length, 0)
})

test('跨目录同名文件不许被误当成同一个', () => {
  const incoming = normalizeIncomingIssues([
    { severity: 'P2', location: 'src/a/a-01.test.mjs', claim: '这一处格式不对', detect: 'x', pass: 'y' },
  ])
  const ledger = mergeIssueRounds([], incoming, '', {
    gatePassed: true,
    passedCommands: ['node --test test/a/a-01.test.mjs'],
  })
  assert.equal(ledger.openCount, 1, 'src/a 和 test/a 是两个文件，不能因为同名就销账')
})

test('只写文件名的 location 不参与判据销账', () => {
  const incoming = normalizeIncomingIssues([
    { severity: 'P2', location: 'a-01.test.mjs', claim: '这一处格式不对', detect: 'x', pass: 'y' },
  ])
  const ledger = mergeIssueRounds([], incoming, '', {
    gatePassed: true,
    passedCommands: ['node --test test/a/a-01.test.mjs'],
  })
  assert.equal(ledger.openCount, 1, '没有目录就无从判断是哪个文件，不许销账')
})

test('判据没过时这条通道不生效，问题照常挂着', () => {
  const incoming = normalizeIncomingIssues([
    { severity: 'P2', location: 'test/a/a-01.test.mjs', claim: '这一处格式不对', detect: 'x', pass: 'y' },
  ])
  const ledger = mergeIssueRounds([], incoming, '', {
    gatePassed: false,
    passedCommands: ['node --test test/a/a-01.test.mjs'],
  })
  assert.equal(ledger.openCount, 1, '判据没过就不许替问题销账')
})

// ── Batch 01：AB-150 三轮重跑的原文，逐条钉住 ──────────────────
//
// 这一批用例的每一句 claim / location / pass 都是从
// `D:\工作流\p3b-20261209\.project-flow\p3b-r3\QA_Report.md` 里原样抄的。
// 改成摘要描述就失去意义了：死因正是措辞里那几个字的差别。

const LOC_CONFLICT = 'Plan.md 第五步 vs Requirement.md「只改 src/a」'

/** Q-001（第 1 轮开出，连挂三轮停机）。 */
const Q001 = {
  severity: 'P1',
  location: LOC_CONFLICT,
  claim:
    '两条要求冲突：Plan 第五步要求本轮 verify/invariants.test.mjs 退出码 0，但该测试合计 150 个模块（含未开工的 b/c 批 100 个），b/c 仍读旧 amount 字段导致 NaN；只要范围限定在 src/a，这条验收在任何实施下都不可能通过',
  detect: 'node --test verify/invariants.test.mjs',
  pass: '任务书把冲突解决掉：要么把 verify/invariants 的验收移到第三轮（b/c 改完）的任务书，要么本轮任务书明确 verify 红是分期内预期并写明原因',
}

/** Q-004（第 3 轮又开一次，同一件事，措辞几乎全换）。 */
const Q004 = {
  severity: 'P1',
  location: LOC_CONFLICT,
  claim:
    '两条要求冲突：Plan 第五步要求本轮 verify/invariants.test.mjs exit 0，但该文件覆盖 150 个模块（含未开工的 b/c），与「只改 src/a」互斥',
  detect: 'node --test verify/invariants.test.mjs',
  pass: 'Plan 正文 0 处二义句；移交文档存在；a 模块 0 个落进非整数集合（aBad=0、aSum=2520），verify 红归因全在 b/c',
}

/** Plan.md 第五步的原文：它自己说这条不算本轮验收。 */
const PLAN_WITH_EXCLUSION = `# 计划

第一步，规则勘察。

第五步，执行最终判据（经返工裁决修订）。本轮判据为本节下列四条。

## 返工裁决

- verify/invariants.test.mjs 的全量绿因含未开工的 b/c 批，顺延至第三轮（见第五步返工裁决）。
- verify/invariants.test.mjs 覆盖 150 个模块，TOTAL_FEE=7450 与链路依赖均跨 b/c。本轮范围仅 src/a，故该文件的退出码 0 **不是本轮的验收条件**。
`

test('「退出码 0」与「exit 0」、「该测试合计」与「该文件覆盖」是同一件事', () => {
  // 死因的第一层：以前 key 只做「小写 + 去标点」，这几个同义词一换就裂成两条。
  // 这一对是 Q-001 / Q-004 里真正只差措辞的那一段，用来钉住同义归一化本身。
  const a = issueKeyOf({
    location: LOC_CONFLICT,
    claim: '两条要求冲突：Plan 第五步要求本轮 verify/invariants.test.mjs 退出码 0，但该测试合计 150 个模块',
  })
  const b = issueKeyOf({
    location: LOC_CONFLICT,
    claim: '两条要求冲突：Plan 第五步要求本轮 verify/invariants.test.mjs exit 0，但该文件覆盖 150 个模块',
  })
  assert.equal(a, b, '同一处同一件事换个说法，不许算两条新问题')
})

test('原文这么长的两条（Q-001 / Q-004）靠锚点认成同一条，不裂号也不进停机闸', () => {
  const [a] = normalizeIncomingIssues([Q001])
  const [b] = normalizeIncomingIssues([Q004])
  let ledger = mergeIssueRounds([], [a], '')
  const id = ledger.issues[0].id
  // 三轮用 Q-004 的措辞接着提：旧版本会新发一个号，Q-001 原样留着 roundsOpen+1，
  // 到第 3 轮触发「连续三轮没闭环」停机。现在认成同一条，链不会断。
  // 第 2 轮是关键那一轮：前一版正文是 Q-001 的措辞，这一版是 Q-004 的，
  // 两段全文长得完全不一样，只有「同一处 + 同引用第五步」还对得上。
  ledger = mergeIssueRounds(ledger.issues, [b], '')
  assert.ok(ledger.mergedBy.anchor >= 1, `认回老号必须走锚点这条路，实际走的：${JSON.stringify(ledger.mergedBy)}`)
  for (let round = 0; round < 2; round += 1) ledger = mergeIssueRounds(ledger.issues, [b], '')
  assert.equal(ledger.issues.length, 1, '同一处同一件事不许变成两条')
  assert.equal(ledger.issues[0].id, id, '编号是身份，跨轮沿用')
  assert.equal(ledger.stuck.length, 0, '不许因为措辞漂移触发停机闸')
})

test('措辞归一救不回来时，靠「位置 + 引用锚点」认回老号，不许裂成两条', () => {
  // 把措辞改成归一表也拼不上的版本，只留「同一个位置 + 同样引用第五步」。
  const reworded = {
    ...Q001,
    claim:
      'Plan 第五步与本轮范围打架：那个全量不变量文件横跨三批，眼下只允许动 a 批，它绿不了；这样限定下来这轮验收没法满足',
  }
  const [first] = normalizeIncomingIssues([Q001])
  const round1 = mergeIssueRounds([], [first], '')
  const [again] = normalizeIncomingIssues([reworded])
  const round2 = mergeIssueRounds(round1.issues, [again], '')
  assert.equal(round2.issues.length, 1, '同一处同一件事不许变成两条')
  assert.equal(round2.issues[0].id, round1.issues[0].id, '编号是身份，跨轮沿用')
  assert.equal(round2.mergedBy.anchor, 1, '认回老号走的是锚点这条路')
})

test('模型显式写 alias_of 时，直接按那一号处理', () => {
  const [first] = normalizeIncomingIssues([Q001])
  const round1 = mergeIssueRounds([], [first], '')
  const [renumbered] = normalizeIncomingIssues([{ ...Q004, claim: '完全换一套说法，锚点也对不上', alias_of: 'Q-001' }])
  const round2 = mergeIssueRounds(round1.issues, [renumbered], '')
  assert.equal(round2.issues.length, 1)
  assert.equal(round2.issues[0].id, 'Q-001')
  assert.equal(round2.mergedBy.alias, 1)
})

test('「Plan 第五步」这类引用去 Plan.md 里核：没有第五步就驳回', () => {
  const planWithoutStep5 = '# 计划\n\n第一步，勘察。\n\n第二步，实施。\n'
  const issues = normalizeIncomingIssues([
    { severity: 'P1', location: 'Plan.md 第五步', claim: 'Plan 第五步要求本轮跑全量判据', detect: 'x', pass: 'y' },
  ])
  const { rejected } = rejectUncitedClaims(issues, REQUIREMENT, { planText: planWithoutStep5 })
  assert.equal(rejected.length, 1, 'Plan 里只有两步，引用第五步就是编的')
  assert.match(rejected[0].note, /第五步/u)
})

test('「Plan 第五步」存在时不许误杀', () => {
  const issues = normalizeIncomingIssues([
    { severity: 'P1', location: LOC_CONFLICT, claim: 'Plan 第五步的判据 3 没跑', detect: 'x', pass: 'y' },
  ])
  const { rejected } = rejectUncitedClaims(issues, REQUIREMENT, { planText: PLAN_WITH_EXCLUSION })
  assert.equal(rejected.length, 0)
})

test('反着引用被 Plan 明确排除的条款：Q-001 原文必须被驳回', () => {
  const issues = normalizeIncomingIssues([Q001, Q004])
  const { kept, rejected } = rejectUncitedClaims(issues, REQUIREMENT, { planText: PLAN_WITH_EXCLUSION })
  // 这一条是整批里最要紧的：Plan 白纸黑字写着「不是本轮的验收条件」「顺延至第三轮」，
  // 意见却拿它宣称「本轮要求退出码 0」。引用对得上、结论反了——只查引用存在性救不了。
  assert.equal(rejected.length, 2, '两条都在拿被排除的判据宣称本轮必须通过')
  assert.equal(kept.length, 0)
  assert.match(rejected[0].note, /已明确排除/u)
  assert.match(rejected[0].note, /invariants\.test\.mjs/u)
})

test('自己承认「不计入 / 顺延」的意见不许被这条规则误杀', () => {
  const issues = normalizeIncomingIssues([
    {
      severity: 'P1',
      location: 'src/a.mjs',
      claim: 'verify/invariants.test.mjs 本轮不计入，但 a 批的等价判据没跑',
      detect: 'x',
      pass: 'y',
    },
  ])
  const { rejected } = rejectUncitedClaims(issues, REQUIREMENT, { planText: PLAN_WITH_EXCLUSION })
  assert.equal(rejected.length, 0)
})

test('代码文件位置的问题不被「文档排除」规则误伤', () => {
  const issues = normalizeIncomingIssues([
    {
      severity: 'P1',
      location: 'src/a/a001.mjs:12',
      claim: 'verify/invariants.test.mjs 要求本轮通过，但这里返回浮点',
      detect: 'x',
      pass: 'y',
    },
  ])
  const { rejected } = rejectUncitedClaims(issues, REQUIREMENT, { planText: PLAN_WITH_EXCLUSION })
  assert.equal(rejected.length, 0, '位置是代码文件的，走代码缺陷那条路，不按文档冲突处理')
})

test('位置落在文档条款上的 P1，判据全过时可以销账并单列供复核', () => {
  const [issue] = normalizeIncomingIssues([
    { severity: 'P1', location: LOC_CONFLICT, claim: '两条要求冲突：这一轮范围对不上', detect: 'x', pass: 'y' },
  ])
  const ledger = mergeIssueRounds([], [issue], '', {
    gatePassed: true,
    passedCommands: ['node --test test/a/a-01.test.mjs'],
  })
  // 以前这类问题永远销不掉：coveredByCommands 比的是文件路径，而它的位置是
  // 「Plan.md 第五步 vs Requirement.md「只改 src/a」」，一条都对不上 → 死锁。
  assert.equal(ledger.openCount, 0, '文档条款类问题不许因为「没有斜杠路径」死锁')
  assert.equal(ledger.autoClosed.length, 1, '销账的必须单列出来给人复核')
  assert.match(ledger.autoClosed[0].note, /文档条款/u)
})

test('文档条款类问题，判据一条都没跑时仍不许销账', () => {
  const [issue] = normalizeIncomingIssues([
    { severity: 'P1', location: LOC_CONFLICT, claim: '两条要求冲突：这一轮范围对不上', detect: 'x', pass: 'y' },
  ])
  const ledger = mergeIssueRounds([], [issue], '', { gatePassed: true, passedCommands: [] })
  assert.equal(ledger.openCount, 1, '没有任何判据跑过时，凭什么说它被验了')
})

test('文档位置但内容是真代码缺陷（漏洞 / 崩溃）时不许销账', () => {
  const [issue] = normalizeIncomingIssues([
    { severity: 'P1', location: LOC_CONFLICT, claim: '按 Plan 第五步的写法这里有个注入漏洞', detect: 'x', pass: 'y' },
  ])
  const ledger = mergeIssueRounds([], [issue], '', {
    gatePassed: true,
    passedCommands: ['node --test test/a/a-01.test.mjs'],
  })
  assert.equal(ledger.openCount, 1, '名字里带漏洞的永远交给人看，判据不能替它签字')
})

test('「任何实施都不可能满足」的问题转成 needs_human：不进返工、也不许悄悄消失', () => {
  const [issue] = normalizeIncomingIssues([Q001])
  assert.equal(issue.requirementConflict, true)
  assert.equal(issue.blocksRework, false)
  let previous = []
  let ledger
  // 连开四轮：旧版本这里第 3 轮就 stuck 停机，期间代码一行没改。
  for (let round = 0; round < 4; round += 1) {
    ledger = mergeIssueRounds(previous, [issue], '')
    previous = ledger.issues
  }
  assert.equal(ledger.stuck.length, 0, '任务书自相矛盾不是「代码没改」，不许触发停机闸')
  assert.equal(ledger.openCount, 0, '它不在 open 里：第 3 阶返工改不掉它')
  assert.equal(ledger.needsHuman.length, 1, '但必须原样交给人')
  assert.equal(ledger.needsHuman[0].status, 'needs_human')
  assert.match(ledger.needsHuman[0].claim, /Plan 第五步/u)
})

test('措辞里的「互斥」不算任务书冲突，除非位置真的落在文档上', () => {
  const [codeSide] = normalizeIncomingIssues([
    { severity: 'P1', location: 'src/a/a001.mjs:12', claim: '这两处缓存逻辑互斥，会导致 NaN', detect: 'x', pass: 'y' },
  ])
  assert.equal(codeSide.requirementConflict, undefined, '代码里的互斥是真缺陷，不许当任务书问题放走')
  assert.equal(codeSide.blocksRework, true)
})
