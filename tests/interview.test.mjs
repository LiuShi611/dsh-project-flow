/**
 * 第 1 阶的提问协议：决策树、带推荐的选项、弱判据预检。
 *
 * 门控（`gate.mjs`）管「问完没有」，这一套管「怎么问」。分开测，因为
 * 门控是硬判据不能松，提问方式是话术、可以不断调——混在一起，调话术的
 * 时候会不小心把门控调松。
 *
 * 盯四件事：
 *
 *   1. 一次只问一个：`ask` 是一串有顺序的维度，不是一次甩完。
 *   2. 每个维度都有 2-3 个具体选项，且恰好一个标了「推荐」。
 *   3. 能查到的（栈、已有结论）不问。
 *   4. 弱判据——动手之前就已经绿的——必须报出来，因为那种判据证明不了
 *      「这一轮的改动生效了」。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { sibling } from './paths.mjs'

const interview = await import(pathToFileURL(sibling('workspace/interview.mjs')).href)
const { ASK_ORDER, ASK_OPTIONS, looksAnswered, planInterview, inspectPreRun, defaultConclusionOf } = interview

const FULL = {
  permissions: '只改这个目录里的文件，不动系统配置',
  concurrency: '就我自己用，一次跑一个，不会撞车',
  edge_cases: '出错就停下交给我，不自动重试',
  data_flow: '只读写本地文件，不碰数据库',
  stack: 'Node.js ESM，零外部依赖',
}

// ── 一、选项表本身要立得住 ──────────────────────────────

test('五个维度每个都有 2-3 个选项', () => {
  for (const key of ASK_ORDER) {
    const options = ASK_OPTIONS[key]
    assert.ok(Array.isArray(options), `${key} 没有选项表`)
    assert.ok(options.length >= 2 && options.length <= 3, `${key} 有 ${options.length} 个选项，超出 2-3`)
  }
})

test('每个维度恰好一个「推荐」', () => {
  // 两个推荐等于没推荐；零个推荐，用户只能瞎挑。
  for (const key of ASK_ORDER) {
    const count = ASK_OPTIONS[key].filter(item => item.recommended === true).length
    assert.equal(count, 1, `${key} 有 ${count} 个推荐，应该恰好 1 个`)
  }
})

test('每个选项都写了取舍，不是只有一个标签', () => {
  for (const key of ASK_ORDER) {
    for (const item of ASK_OPTIONS[key]) {
      assert.ok(typeof item.label === 'string' && item.label !== '', `${key} 有空标签`)
      assert.ok(
        typeof item.detail === 'string' && item.detail.length >= 8,
        `${key} 的「${item.label}」没写取舍，用户只能挑字面顺眼的`,
      )
    }
  }
})

test('推荐的永远是最保守的那个', () => {
  // 用户懒得想的时候给一个「不会出事」的默认值，不是给一个「最优」的。
  assert.ok(ASK_OPTIONS.permissions[0].recommended, 'permissions 的推荐应该是「只改这个目录」')
  assert.ok(ASK_OPTIONS.edge_cases[0].recommended, 'edge_cases 的推荐应该是「出错就停下」')
  assert.ok(ASK_OPTIONS.data_flow[0].recommended, 'data_flow 的推荐应该是「只读写本地文件」')
  assert.ok(ASK_OPTIONS.concurrency[0].recommended, 'concurrency 的推荐应该是「单次串行」')
})

test('ASK_ORDER 覆盖全部五个维度且没有重复', () => {
  assert.deepEqual([...ASK_ORDER].sort(), Object.keys(ASK_OPTIONS).sort())
})

// ── 二、「算不算真答了」 ────────────────────────────────

test('敷衍的话不算答了', () => {
  for (const filler of ['已确认', '没问题', '都可以', '你看着办', '按推荐', 'ok', '好的。', '随便']) {
    assert.equal(looksAnswered(filler), false, `「${filler}」被当成具体结论了`)
  }
})

test('空串、非字符串、太短的都不算', () => {
  for (const bad of ['', '   ', null, undefined, 123, {}, [], '就这样']) {
    assert.equal(looksAnswered(bad), false, `${JSON.stringify(bad)} 被当成具体结论了`)
  }
})

test('有具体内容的算', () => {
  for (const good of Object.values(FULL)) {
    assert.equal(looksAnswered(good), true, `「${good}」没被认成具体结论`)
  }
})

// ── 三、该问哪几格 ──────────────────────────────────────

test('什么都没确认过：五格都要问，按代价排序', () => {
  const plan = planInterview({})
  assert.deepEqual(plan.ask, ASK_ORDER, '顺序应该就是 ASK_ORDER：猜错代价从大到小')
  assert.equal(plan.ask.length, 5)
})

test('已经有结论的格子不问，照原样沿用', () => {
  const plan = planInterview({ known: FULL })
  assert.deepEqual(plan.ask, [], '五格都答过了还要问，就是在浪费用户时间')
  assert.equal(plan.skip.permissions, FULL.permissions)
})

test('部分答过：只问剩下的', () => {
  const plan = planInterview({ known: { permissions: FULL.permissions, stack: FULL.stack } })
  assert.ok(!plan.ask.includes('permissions'))
  assert.ok(!plan.ask.includes('stack'))
  assert.ok(plan.ask.includes('edge_cases'))
})

test('上次写的敷衍结论不算数，还要重问', () => {
  const plan = planInterview({ known: { permissions: '已确认' } })
  assert.ok(plan.ask.includes('permissions'), '「已确认」不该让它跳过这一格')
})

// ── 四、侦察省掉的那一格 ────────────────────────────────

test('★ 侦察认出技术栈时，stack 那格不问，直接填', () => {
  const facts = {
    ok: true,
    languages: ['Node.js'],
    frameworks: ['React'],
    packageManager: 'pnpm',
    testCommand: 'npm test',
  }
  const plan = planInterview({ facts })
  assert.ok(!plan.ask.includes('stack'), `有侦察结果还在问技术栈：${plan.ask.join('、')}`)
  assert.match(plan.fill.stack, /Node\.js/u)
  assert.match(plan.fill.stack, /React/u)
  assert.match(plan.fill.stack, /pnpm/u)
})

test('侦察认不出语言时，stack 仍然要问', () => {
  const plan = planInterview({ facts: { ok: true, languages: [], frameworks: [] } })
  assert.ok(plan.ask.includes('stack'), '认不出技术栈还不问，那这一格就空着')
})

test('侦察整体失败时不当成「查到了」', () => {
  const plan = planInterview({ facts: { ok: false, why: '读不动' } })
  assert.ok(plan.ask.includes('stack'))
  assert.equal(plan.fill.stack, undefined)
})

// ── 五、lite 模式只问最关键的 ───────────────────────────

test('★ lite + 低风险：只问两格，其余按推荐值落进 assumptions', () => {
  const plan = planInterview({ mode: 'lite', lowRisk: true })
  assert.equal(plan.ask.length, 2, `lite 应该只问 2 格，实际 ${plan.ask.length}：${plan.ask.join('、')}`)
  // 剩下的三格必须有具体结论，不能空着——门控要的是「五格都有结论」。
  assert.equal(Object.keys(plan.fill).length, 3)
  for (const [key, line] of Object.entries(plan.fill)) {
    assert.equal(looksAnswered(line), true, `lite 自动填的 ${key} 不是具体结论：「${line}」`)
  }
})

test('lite + 有风险：问三格', () => {
  const plan = planInterview({ mode: 'lite', lowRisk: false })
  assert.equal(plan.ask.length, 3)
})

test('lite 也遵守「能查到的别问」：侦察出了栈就不占那三格名额', () => {
  const facts = { ok: true, languages: ['Go'], frameworks: [], packageManager: 'go' }
  const plan = planInterview({ mode: 'lite', facts, lowRisk: false })
  assert.ok(!plan.ask.includes('stack'))
  assert.equal(plan.ask.length, 3, '栈被侦察填掉之后，三名额该让给别的维度')
})

test('lite 问的仍然是最靠前的那几格', () => {
  const plan = planInterview({ mode: 'lite', lowRisk: true })
  assert.deepEqual(plan.ask, ASK_ORDER.slice(0, 2), 'lite 也要按代价从大到小问')
})

test('safe 模式不受 lite 的裁剪影响', () => {
  const plan = planInterview({ mode: 'safe' })
  assert.equal(plan.ask.length, 5, 'safe 必须问满五格')
})

test('五格齐了：ask 为空，why 说清不用再问', () => {
  const plan = planInterview({ known: FULL })
  assert.equal(plan.ask.length, 0)
  assert.match(plan.why, /不用再问/u)
})

test('默认结论每一格都能过「算不算答了」', () => {
  // lite 拿这些结论填 assumptions，质检时会被逐条核。
  // 「就我自己用」这种短语过不了，所以必须写成一句具体的话。
  for (const key of ASK_ORDER) {
    const line = defaultConclusionOf(key)
    assert.ok(line !== '', `${key} 没有默认结论`)
    assert.equal(looksAnswered(line), true, `${key} 的默认结论太短或太虚：「${line}」`)
  }
})

// ── 六、弱判据预检 ──────────────────────────────────────

test('★ 开跑前就绿的判据必须报出来', () => {
  // 这种判据区分不了「这次改动生效了」和「本来就是这样」。
  // 比没判据更糟：没判据至少写着未验证，假绿灯会被当成验过了。
  const out = inspectPreRun([
    { cmd: 'test -f README.md', status: 'pass' },
    { cmd: 'node -e "process.exit(1)"', status: 'fail' },
  ])
  assert.deepEqual(out.weak, ['test -f README.md'])
  assert.match(out.line, /动手之前就已经通过/u)
  assert.match(out.line, /证明不了/u)
})

test('全都不过（还没实现）：没有弱判据，不给噪音', () => {
  const out = inspectPreRun([{ cmd: 'node -e "process.exit(1)"', status: 'fail' }])
  assert.deepEqual(out.weak, [])
  assert.equal(out.line, '')
})

test('判不了的（unverified）不算弱判据', () => {
  const out = inspectPreRun([{ cmd: '', status: 'unverified' }])
  assert.deepEqual(out.weak, [])
})

test('空输入不炸', () => {
  for (const bad of [[], null, undefined, 'x', 123]) {
    const out = inspectPreRun(bad)
    assert.deepEqual(out.weak, [])
    assert.equal(out.line, '')
  }
})

test('弱判据超过三条时只点名前三条，但数量说实话', () => {
  const many = Array.from({ length: 5 }, (_, i) => ({ cmd: `cmd-${i}`, status: 'pass' }))
  const out = inspectPreRun(many)
  assert.equal(out.weak.length, 5, '得把全部列出来，模型要能挨个处理')
  assert.match(out.line, /等 5 条/u)
})

test('弱判据的警示是「打折扣」级别的，不是「停跑」级别的', () => {
  // 有些判据本来就该是绿的（「这个文件存在」）。把它当拦截条件，
  // 用户得为每条判据解释一遍，成本比他换一条判据高得多。
  const out = inspectPreRun([{ cmd: 'test -f a', status: 'pass' }])
  assert.doesNotMatch(out.line, /停机|拒绝|不许继续/u)
  assert.match(out.line, /打个折/u)
})
