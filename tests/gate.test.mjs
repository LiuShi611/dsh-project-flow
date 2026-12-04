import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { sibling } from './paths.mjs'
import assert from 'node:assert/strict'
const {
  DIMENSION_KEYS,
  evaluateReadiness,
  guardToolCall,
  extractReadiness,
  interceptAdvanceClaim,
  buttonState,
} = await import(pathToFileURL(sibling('gate.mjs')).href + `?t=${Date.now()}`)

/** 五个维度全填满的样板。 */
const FULL = {
  permissions: '动的是项目目录，不碰系统配置；执行人是我，不需要额外授权',
  concurrency: '单机单人跑，不并发；同一项目不允许重复启动',
  edge_cases: '失败就打快照回滚，不留半成品',
  stack: 'Node ESM，不引入新依赖',
  data_flow: '只读源码目录，产物写进 .project-flow',
}

const sheet = (over = {}) => ({ score: 96, blindspots: { ...FULL }, assumptions: [], ...over })

// ── 双条件：两个都要满足 ──────────────────────────────

test('分数够 + 盲区全填 → 放行', () => {
  const r = evaluateReadiness(sheet())
  assert.equal(r.ready, true)
  assert.equal(r.uiState, 'ready')
  assert.deepEqual(r.emptyBlindspots, [])
  assert.equal(guardToolCall({ toolName: 'project_run', readiness: r }).allow, true)
})

test('分数够但有一个盲区空着 → 拦（一票否决）', () => {
  const r = evaluateReadiness(sheet({
    score: 100,
    blindspots: { ...FULL, concurrency: '' },
  }))
  assert.equal(r.ready, false)
  assert.equal(r.uiState, 'blocked')
  assert.deepEqual(r.emptyBlindspots, ['concurrency'])
  assert.deepEqual(r.emptyLabels, ['并发'])
  assert.match(r.reason, /并发/u)
  assert.equal(guardToolCall({ toolName: 'project_run', readiness: r }).allow, false)
})

test('盲区全填但分数不够 → 也拦', () => {
  const r = evaluateReadiness(sheet({ score: 80 }))
  assert.equal(r.ready, false)
  assert.deepEqual(r.emptyBlindspots, [], '盲区是满的')
  assert.match(r.reason, /80/u)
  assert.match(r.reason, /95/u)
})

test('一个盲区空 + 分数低 → 两处都报出来', () => {
  const r = evaluateReadiness(sheet({ score: 60, blindspots: { ...FULL, stack: '' } }))
  assert.equal(r.ready, false)
  assert.equal(r.unmet.length, 2)
  assert.match(r.reason, /技术栈/u)
  assert.match(r.reason, /60/u)
})

test('分数刚好 95 → 放行（边界值）', () => {
  assert.equal(evaluateReadiness(sheet({ score: 95 })).ready, true)
  assert.equal(evaluateReadiness(sheet({ score: 94 })).ready, false)
})

// ── 缺口清理的判定细节 ────────────────────────────────

test('五个盲区全空 = 全挂', () => {
  const r = evaluateReadiness({
    score: 99,
    blindspots: Object.fromEntries(DIMENSION_KEYS.map(k => [k, ''])),
    assumptions: [],
  })
  assert.equal(r.ready, false)
  assert.equal(r.emptyBlindspots.length, 5)
})

test('纯空白和只有空格的条目视为没填', () => {
  const r = evaluateReadiness(sheet({ blindspots: { ...FULL, edge_cases: '   ' } }))
  assert.deepEqual(r.emptyBlindspots, ['edge_cases'])
})

test('少给维度（没这个键）也当没填', () => {
  const partial = { ...FULL }
  delete partial.permissions
  const r = evaluateReadiness(sheet({ blindspots: partial }))
  assert.equal(r.ready, false)
  assert.deepEqual(r.emptyBlindspots, ['permissions'])
})

test('写「已确认」这种空话 → 拦（长度下限）', () => {
  const r = evaluateReadiness(sheet({ blindspots: { ...FULL, stack: '已确认' } }))
  assert.equal(r.ready, false, '三个字凑数不能算结论')
  assert.deepEqual(r.vagueBlindspots, ['stack'])
  assert.match(r.reason, /太笼统/u)
})

test('英文短结论也按同一条规矩判', () => {
  assert.equal(evaluateReadiness(sheet({ blindspots: { ...FULL, stack: 'yes' } })).ready, false)
  assert.equal(evaluateReadiness(sheet({ blindspots: { ...FULL, stack: 'uses SQLite' } })).ready, true)
})

test('标点不算长度，「好，行，可以。」骗不过去', () => {
  const r = evaluateReadiness(sheet({ blindspots: { ...FULL, permissions: '好，行，可以。' } }))
  assert.equal(r.ready, false)
  assert.deepEqual(r.vagueBlindspots, ['permissions'])
})

test('空着和太笼统分开报，别混成一句', () => {
  const r = evaluateReadiness(sheet({
    blindspots: { ...FULL, permissions: '', stack: '已确认' },
  }))
  assert.deepEqual(r.emptyBlindspots, ['permissions'])
  assert.deepEqual(r.vagueBlindspots, ['stack'])
  assert.match(r.reason, /还没有结论/u)
  assert.match(r.reason, /太笼统/u)
})

// ── 结构错：绝不默认放行 ──────────────────────────────

test('没交自查表 → missing', () => {
  assert.equal(evaluateReadiness(undefined).uiState, 'missing')
  assert.equal(evaluateReadiness(null).uiState, 'missing')
  assert.equal(buttonState(undefined).disabled, true)
  assert.equal(buttonState(undefined).visible, false)
})

test('score 缺失或不是数字 → malformed', () => {
  for (const bad of [{ blindspots: FULL }, { score: '96', blindspots: FULL }, { score: Number.NaN, blindspots: FULL }]) {
    const r = evaluateReadiness({ assumptions: [], ...bad })
    assert.equal(r.uiState, 'malformed', JSON.stringify(bad))
    assert.equal(r.ready, false)
  }
})

test('blindspots 是数组或字符串 → malformed，不能当空的放行', () => {
  assert.equal(evaluateReadiness({ score: 99, blindspots: [], assumptions: [] }).uiState, 'malformed')
  assert.equal(evaluateReadiness({ score: 99, blindspots: '全填了', assumptions: [] }).uiState, 'malformed')
})

// ── assumptions 与放行无关 ────────────────────────────

test('假设妥协不参与放行判定，但会带进验收', () => {
  const r = evaluateReadiness(sheet({ assumptions: ['字体用系统默认', '不写单测'] }))
  assert.equal(r.ready, true)
  assert.equal(buttonState(r).assumptions.length, 2)
  assert.match(r.reason, /验收/u)
})

test('假设里有空串也不拖累放行', () => {
  const r = evaluateReadiness(sheet({ assumptions: ['  ', ''] }))
  assert.equal(r.ready, true)
  assert.deepEqual(r.assumptions, [])
})

// ── 拦截器 ───────────────────────────────────────────

test('三个推进工具都拦，问问题和只读工具放行', () => {
  const r = evaluateReadiness(sheet({ blindspots: { ...FULL, data_flow: '' } }))
  for (const name of ['project_run', 'project_resume', 'project_rollback']) {
    assert.equal(guardToolCall({ toolName: name, readiness: r }).allow, false, name)
  }
  for (const name of ['ask_user_question', 'project_readiness', 'project_status', 'read']) {
    assert.equal(guardToolCall({ toolName: name, readiness: r }).allow, true, name)
  }
})

test('未知工具默认拦（白名单策略）', () => {
  const r = evaluateReadiness(sheet({ score: 50 }))
  assert.equal(guardToolCall({ toolName: 'some_new_tool', readiness: r }).allow, false)
})

test('没交表时连读文件都按白名单走，不会被误拦', () => {
  assert.equal(guardToolCall({ toolName: 'read', readiness: undefined }).allow, true)
  assert.equal(guardToolCall({ toolName: 'project_run', readiness: undefined }).allow, false)
})

test('拦截消息点明缺哪个维度', () => {
  const r = evaluateReadiness(sheet({ blindspots: { ...FULL, permissions: '' } }))
  const g = guardToolCall({ toolName: 'project_run', readiness: r })
  assert.match(g.message, /权限/u)
  assert.match(g.message, /分数是自评/u)
})

// ── 幂等：verdict 能再喂回去 ─────────────────────────

test('verdict 再喂一次结果不变', () => {
  const first = evaluateReadiness(sheet({ blindspots: { ...FULL, stack: '' } }))
  const second = evaluateReadiness(first)
  assert.deepEqual(second, first)
  // 喂给 UI 再喂给拦截器，两边结论一致
  assert.equal(guardToolCall({ toolName: 'project_run', readiness: second }).allow, false)
})

// ── JSON 抽取 ────────────────────────────────────────

test('从围栏 JSON 里抽取自查表', () => {
  const text = '我想了想……\n```json\n'
    + JSON.stringify({ score: 92, blindspots: FULL, assumptions: ['用 SQLite'] })
    + '\n```\n请回答下面几个问题。'
  const parsed = extractReadiness(text)
  const r = evaluateReadiness(parsed)
  assert.equal(r.ready, false)
  assert.equal(r.score, 92)
  assert.deepEqual(r.assumptions, ['用 SQLite'])
})

test('夹带解释文字也能抽出来', () => {
  const parsed = extractReadiness('评估如下 ' + JSON.stringify(sheet()) + ' 完毕')
  assert.equal(evaluateReadiness(parsed).ready, true)
})

test('抽不出来返回 undefined，走 missing 分支', () => {
  assert.equal(extractReadiness('我就直接开始做了'), undefined)
  assert.equal(extractReadiness(''), undefined)
  assert.equal(extractReadiness(undefined), undefined)
})

// ── 文本层兜底 ───────────────────────────────────────

test('门控没过时拦「我这就开始规划」，问句不误伤', () => {
  const r = evaluateReadiness(sheet({ score: 90 }))
  assert.equal(interceptAdvanceClaim({ text: '好的，我这就开始规划阶段。', readiness: r }).block, true)
  assert.equal(interceptAdvanceClaim({ text: '能告诉我目标吗？', readiness: r }).block, false)
})

test('门控过了就不再拦文本', () => {
  const r = evaluateReadiness(sheet())
  assert.equal(interceptAdvanceClaim({ text: '我这就开始规划。', readiness: r }).block, false)
})

// ── 按钮 ────────────────────────────────────────────

test('按钮四态', () => {
  assert.equal(buttonState(undefined).label, '待评估')
  assert.equal(buttonState(sheet({ score: 10 })).label, '还有盲区没结论')
  assert.equal(buttonState({ score: 'x', blindspots: FULL }).label, '评估格式有误')
  const ok = buttonState(sheet())
  assert.equal(ok.label, '规划阶段就绪')
  assert.equal(ok.highlighted, true)
  assert.equal(ok.disabled, false)
  assert.equal(ok.score, 96)
})
