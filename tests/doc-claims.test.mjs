/**
 * 文档里写的行为，代码里得真有。
 *
 * 这一套盯的不是「文档有没有写」，而是「写了的那句话能不能验」。
 *
 * 来由：README 的 flow.yaml 字段表曾经把 `gate.on_fail` 和 `gate.max_rework`
 * 列在「现在真正支持什么」下面，而 `runner/` 对这两个字段零引用——只有
 * `flow.schema.mjs` 在解析和校验它们。用户改了配置、看着过了校验、以为生效，
 * 实际一次都没用上。这比没有这个旋钮更糟：他事后复盘会以为是自己写错了。
 *
 * 现在这两行都兑现了：
 *   · `gate.max_rework` 在 `createRunState` 里读出来，盖过配置里的 maxRework
 *   · `gate.on_fail` 只接受指回第 3 个环节，别的取值在校验期就拒跑
 *
 * 这里钉四件事：
 *   1. README 表里出现的键，代码里都能找到消费点
 *   2. README 说「只接受指回实施段」，那写成别的就真的报错
 *   3. README 说「写了就盖过配置」，那它真的盖过
 *   4. 文档里提到 `limits.max_total_tokens` 会报错，那它真的报错
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { LIVE_DIR, sourceFiles } from './paths.mjs'

const files = sourceFiles()
const readme = await readFile(join(LIVE_DIR, 'README.md'), 'utf8')

/** README 里 flow.yaml 那张表解析成 { 键: 说明 }。 */
function flowTableRows() {
  const rows = []
  for (const line of readme.split(/\r?\n/u)) {
    const matched = /^\|\s*`([^`]+)`[^|]*\|([^|]*)\|/u.exec(line)
    if (matched === null) continue
    rows.push({ key: matched[1].trim(), meaning: matched[2].trim() })
  }
  return rows
}

// ── 一、表里的每个键都要有消费点 ────────────────────────────

test('README 的 flow.yaml 表里每个键，代码里都有人读', () => {
  const rows = flowTableRows()
  assert.ok(rows.length >= 4, `没解析出那张表，只找到 ${rows.length} 行`)
  const keys = rows.map(row => row.key)

  // 点名的这四个必须有真实消费点。`reads` / `writes` / `instructions` / `model`
  // 也在表里，但它们通过 stageContext / stageModelOf 生效，不在这里逐个扫。
  assert.ok(
    keys.some(key => key.includes('gate.max_rework')),
    `表里应该有 gate.max_rework，实际：${keys.join(' / ')}`,
  )
  assert.ok(
    keys.some(key => key.includes('gate.on_fail')),
    `表里应该有 gate.on_fail，实际：${keys.join(' / ')}`,
  )

  const pipelineText = files['runner/pipeline.mjs']
  assert.ok(pipelineText !== undefined, '没找到 runner/pipeline.mjs')
  assert.match(pipelineText, /max_rework/u, 'gate.max_rework 必须在 runner/ 里被读——只在校验里解析等于没生效')

  const schemaText = files['flow.schema.mjs']
  assert.ok(schemaText !== undefined, '没找到 flow.schema.mjs')
  // on_fail 的兑现方式是「校验期拒掉不支持的取值」，所以要在 schema 里找
  assert.match(schemaText, /on_fail/u, 'flow.schema.mjs 里应该有 on_fail 的校验')
})

test('README 的表格里不再出现「质检判 FAIL 后回到哪个环节」这种没兑现的说法', () => {
  // 那句话读起来像「可以随便指」，而执行器只有一条返工路径。
  // 只看表格行：正文里解释「以前那句话为什么不对」是应该的，不该被这条拦住。
  const rows = flowTableRows().filter(row => row.key.includes('gate.on_fail'))
  assert.equal(rows.length, 1, `表里 gate.on_fail 应该正好一行，实际 ${rows.length} 行`)
  assert.equal(/回到哪个环节/u.test(rows[0].meaning), false, `表里那行又写回了「回到哪个环节」：${rows[0].meaning}`)
  // 取而代之的是明确的能力边界
  assert.match(
    rows[0].meaning,
    /只接受指向第\s*3\s*个环节|只有.*回实施/u,
    `表里要写清 on_fail 只接受指回实施段，实际：${rows[0].meaning}`,
  )
})

// ── 二、on_fail 的边界是真拦还是空话 ────────────────────────

const schema = await import(pathToFileURL(join(LIVE_DIR, 'flow.schema.mjs')).href + `?t=${Date.now()}`)
const { loadFlow, describeFlowProblems } = schema

test('质检环节的 on_fail 指回第 3 个环节：能过', () => {
  const r = loadFlow(`process: { name: x }
phases:
  - id: requirement
  - id: plan
  - id: build
  - id: qa
    gate: { kind: artifact_present, on_fail: build }
`)
  assert.equal(r.ok, true, describeFlowProblems(r))
})

test('质检环节的 on_fail 指到第 1 个环节：报错，并说清执行器只会回实施段', () => {
  const r = loadFlow(`process: { name: x }
phases:
  - id: requirement
  - id: plan
  - id: build
  - id: qa
    gate: { kind: artifact_present, on_fail: requirement }
`)
  assert.equal(r.ok, false, '指到别处却放行，等于 README 那句话是空头承诺')
  const text = describeFlowProblems(r)
  assert.match(text, /on_fail/u, `报错没点名字段：${text}`)
  assert.match(text, /第 3 个环节|实施段/u, `报错要说清能做什么：${text}`)
})

test('质检环节的 on_fail 指到第 2 个环节（规划）：也报错', () => {
  const r = loadFlow(`process: { name: x }
phases:
  - id: requirement
  - id: plan
  - id: build
  - id: qa
    gate: { kind: artifact_present, on_fail: plan }
`)
  assert.equal(r.ok, false)
})

test('内置四阶自己仍然过校验（它的 on_fail 就是 build）', () => {
  const r = schema.validateFlow(JSON.parse(JSON.stringify(schema.BUILTIN_FLOW)))
  assert.equal(r.ok, true, describeFlowProblems(r))
})

test('中间环节写 on_fail 不受这条限制（它本来就没有返工语义）', () => {
  // 中间阶段只做 artifact_present 门禁，没有「FAIL 后返工」这回事。
  // 这条限制只管最后一个环节，别把别的写法误伤。
  const r = loadFlow(`process: { name: x }
phases:
  - id: requirement
  - id: plan
  - id: build
  - id: security
    reads: [Plan.md]
    instructions: 看一眼
    gate: { kind: artifact_present, on_fail: build }
  - id: qa
    gate: { kind: artifact_present, on_fail: build }
`)
  assert.equal(r.ok, true, describeFlowProblems(r))
})

// ── 三、max_rework 真的盖过配置 ────────────────────────────

test('flow.yaml 里的 gate.max_rework 盖过 settings.maxRework', async () => {
  const { configure, settingsOf } = await import(pathToFileURL(join(LIVE_DIR, 'config/settings.mjs')).href)
  const { createPipeline } = await import(pathToFileURL(join(LIVE_DIR, 'runner/pipeline.mjs')).href)

  const dir = await mkdtemp(join(tmpdir(), 'pf-claims-'))
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'pf-claims-home-'))
  try {
    await writeFile(join(dir, 'src.txt'), 'hello\n', 'utf8')
    await mkdir(join(dir, '.project-flow', 'claims'), { recursive: true })
    // flow.yaml 写 max_rework: 0，配置里写 3。谁生效，看停机时的 rework 值。
    await writeFile(
      join(dir, '.project-flow', 'claims', 'flow.yaml'),
      `process: { name: claims }
phases:
  - id: requirement
  - id: plan
  - id: build
  - id: qa
    gate: { kind: artifact_present, on_fail: build, max_rework: 0 }
`,
      'utf8',
    )

    const wrap = obj => ['```json', JSON.stringify(obj), '```'].join('\n')
    let buildCalls = 0
    const ctx = {
      subagents: {
        startActivation(options) {
          const label = String(options.label ?? '')
          const text = label.includes('规划')
            ? wrap({ plan: '改', buildTicket: '改' })
            : label.includes('实施')
              ? wrap({ summary: '改了', files: ['src.txt'] })
              : wrap({ verdict: 'PASS', reasons: [], acceptable_risks: [] })
          return {
            result: (async () => {
              if (label.includes('实施')) {
                buildCalls += 1
                await writeFile(join(dir, 'src.txt'), 'hello\nworld\n', 'utf8')
              }
              return { stopReason: 'completed', output: [{ type: 'text', text }] }
            })(),
            dispose: async () => {},
          }
        },
      },
    }

    configure({ deliveryMode: 'quick', maxRework: 3, watchdogEnabled: false, snapshotEnabled: false })
    const result = await createPipeline(ctx).runPipeline({
      cwd: dir,
      project: 'claims',
      intent: '把 src.txt 改成带 world 的',
      // 判据故意不过，逼它进返工判断
      requirements: [`src.txt 里要有 world\ncheck: ${JSON.stringify(process.execPath)} -e "process.exit(1)"`],
      checks: [],
      settings: settingsOf(),
      mode: 'run',
      // 不传 maxRework：这一步就是要验 flow.yaml 能不能盖过 settings
    })

    assert.equal(result.outcome, 'stopped', `判据不过却没停：${result.outcome}`)
    assert.equal(buildCalls, 1, `flow.yaml 写了 max_rework: 0，实施段却跑了 ${buildCalls} 次——那个字段没生效`)
    assert.equal(result.rework, 0)
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 })
  }
})

test('显式传的 maxRework 仍然压过 flow.yaml（这一次的开关优先）', async () => {
  const { configure, settingsOf } = await import(pathToFileURL(join(LIVE_DIR, 'config/settings.mjs')).href)
  const { createPipeline } = await import(pathToFileURL(join(LIVE_DIR, 'runner/pipeline.mjs')).href)

  const dir = await mkdtemp(join(tmpdir(), 'pf-claims2-'))
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'pf-claims-home2-'))
  try {
    await writeFile(join(dir, 'src.txt'), 'hello\n', 'utf8')
    await mkdir(join(dir, '.project-flow', 'claims2'), { recursive: true })
    await writeFile(
      join(dir, '.project-flow', 'claims2', 'flow.yaml'),
      `process: { name: claims2 }
phases:
  - id: requirement
  - id: plan
  - id: build
  - id: qa
    gate: { kind: artifact_present, on_fail: build, max_rework: 5 }
`,
      'utf8',
    )
    const wrap = obj => ['```json', JSON.stringify(obj), '```'].join('\n')
    const ctx = {
      subagents: {
        startActivation(options) {
          const label = String(options.label ?? '')
          const text = label.includes('规划')
            ? wrap({ plan: '改', buildTicket: '改' })
            : label.includes('实施')
              ? wrap({ summary: '改了', files: ['src.txt'] })
              : wrap({ verdict: 'PASS', reasons: [], acceptable_risks: [] })
          return {
            result: (async () => {
              if (label.includes('实施')) await writeFile(join(dir, 'src.txt'), 'hello\nworld\n', 'utf8')
              return { stopReason: 'completed', output: [{ type: 'text', text }] }
            })(),
            dispose: async () => {},
          }
        },
      },
    }
    configure({ deliveryMode: 'quick', maxRework: 3, watchdogEnabled: false, snapshotEnabled: false })
    const result = await createPipeline(ctx).runPipeline({
      cwd: dir,
      project: 'claims2',
      intent: 'x',
      requirements: [`y\ncheck: ${JSON.stringify(process.execPath)} -e "process.exit(1)"`],
      checks: [],
      settings: settingsOf(),
      mode: 'run',
      maxRework: 0,
    })
    assert.equal(result.rework, 0, `显式传的 maxRework: 0 被 flow.yaml 的 5 盖掉了，rework=${result.rework}`)
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 })
  }
})

// ── 四、文档说会报错的，真的报错 ────────────────────────────

test('limits.max_total_tokens 报错，README 里说的那条对得上', () => {
  const r = loadFlow(`process: { name: x }
limits: { max_total_tokens: 400000 }
phases:
  - id: requirement
  - id: plan
  - id: build
  - id: qa
`)
  assert.equal(r.ok, false, '没实现的预算闸不该悄悄放行')
  assert.ok(
    r.errors.some(item => /max_total_tokens/u.test(item.message)),
    JSON.stringify(r.errors),
  )
  assert.match(readme, /max_total_tokens/u, 'README 要提到这个字段会报错')
})

test('gate.kind 写了没实现的取值：报错并指出去哪配', () => {
  const r = loadFlow(`process: { name: x }
phases:
  - id: requirement
  - id: plan
  - id: build
  - id: qa
    gate: { kind: verdict }
`)
  assert.equal(r.ok, false)
  const text = describeFlowProblems(r)
  assert.match(text, /verdict/u)
  // 「你应该去哪」比「不支持」有用得多
  assert.match(text, /on_fail|质检|第 4 阶/u, `报错要给出替代位置：${text}`)
})

test('README 写「分批」的那一段必须明确写「没有」或「不」，不把限制写成能力', () => {
  const paragraphs = readme.split(/\r?\n\r?\n/u)
  const hits = paragraphs.filter(p => p.includes('分批'))
  assert.ok(hits.length > 0, 'README 里应说明单次实施没有分批')
  for (const para of hits) {
    assert.match(para, /没有|不/u, `提到「分批」的段落必须否定表述：${para}`)
  }
})
