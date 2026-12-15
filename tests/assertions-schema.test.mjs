/**
 * `assertions` 这个字段要能是 null——那是「还没验」，不是「零条验过」。
 *
 * 踩过的现场：项目在第 3 阶被用户中断，`project_resume` 其实把事都做对了，
 * state.json 也落盘了，但交回给模型的整份结果被宿主丢掉，报
 * `tool "project_resume" returned invalid output: "value.assertions" must be an object`。
 *
 * 根因不是流水算错了，是**自己声明的输出 schema 接不住自己的返回值**：
 *
 *   runner/pipeline.mjs      assertionSummary 初值 null，第 4 阶跑完才换成对象
 *   runner/tools/run.mjs     assertions: { type: 'object' }      ← 接不住 null
 *   runner/tools/resume.mjs  同上
 *
 * 为什么不能把初值改成 `{}`：报告要区分两种状态。「省了」和「验了零条」是
 * 两件不同的事，都塞成空对象就等于把「没验」说成「全过」——这正是这个插件
 * 最不能犯的错。所以要改的是 schema。
 *
 * 宿主那套校验器只认单个 type 字符串（`type: ['object','null']` 会被
 * `assertSupportedJsonSchema` 直接拒），所以两态只能用 `oneOf` 写。
 *
 * 这个文件自带一个极小的校验器实现宿主那套子集语义（type / oneOf /
 * properties / required / additionalProperties / items），不 import
 * `@deepseek-ai/dsh-tools`——那个包随宿主来，不在这个包的依赖里，
 * 解压后跑测试会 ERR_MODULE_NOT_FOUND，等于把回归测试变成一道环境门槛。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { LIVE_DIR } from './paths.mjs'

/**
 * 宿主 JSON Schema 子集的最小实现。
 *
 * 只覆盖插件真实用到的关键字，语义对齐
 * `@deepseek-ai/dsh-tools/lib/types/json-schema.js`：
 *   · type 只认单字符串（数组是非法 schema，所以这里也不实现）
 *   · oneOf 要求**恰好**命中一支
 *   · additionalProperties: false 拒绝未声明字段
 *
 * @returns {string[]} 违规清单，空数组表示通过
 */
function errorsOf(schema, value, path = 'value') {
  const out = []
  if (schema === null || typeof schema !== 'object') {
    out.push(`${path}: schema 不是对象`)
    return out
  }
  if (Array.isArray(schema.oneOf)) {
    const hits = schema.oneOf.filter(branch => errorsOf(branch, value, path).length === 0)
    if (hits.length !== 1) out.push(`"${path}" must match exactly one oneOf branch (matched ${hits.length})`)
    return out
  }
  const type = schema.type
  if (type === 'object') {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      out.push(`"${path}" must be an object`)
      return out
    }
    const properties = schema.properties ?? {}
    for (const key of Array.isArray(schema.required) ? schema.required : []) {
      if (!Object.hasOwn(value, key) || value[key] === undefined) out.push(`missing required property "${path}.${key}"`)
    }
    for (const [key, child] of Object.entries(properties)) {
      if (!Object.hasOwn(value, key) || value[key] === undefined) continue
      out.push(...errorsOf(child, value[key], `${path}.${key}`))
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(properties, key)) out.push(`"${path}.${key}" is not a declared property`)
      }
    }
    return out
  }
  if (type === 'array') {
    if (!Array.isArray(value)) {
      out.push(`"${path}" must be an array`)
      return out
    }
    if (schema.items !== undefined)
      for (const [i, v] of value.entries()) out.push(...errorsOf(schema.items, v, `${path}[${i}]`))
    return out
  }
  if (type === 'string') {
    if (typeof value !== 'string') out.push(`"${path}" must be a string`)
    return out
  }
  if (type === 'integer') {
    if (typeof value !== 'number' || !Number.isInteger(value)) out.push(`"${path}" must be an integer`)
    return out
  }
  if (type === 'number') {
    if (typeof value !== 'number') out.push(`"${path}" must be a number`)
    return out
  }
  if (type === 'boolean') {
    if (typeof value !== 'boolean') out.push(`"${path}" must be a boolean`)
    return out
  }
  if (type === 'null') {
    if (value !== null) out.push(`"${path}" must be null`)
    return out
  }
  out.push(`${path}: 不认识的 type ${String(type)}`)
  return out
}

/** 两个入口都要验：run 和 resume 各有一份 output schema。 */
const mods = {
  project_run: await import(pathToFileURL(join(LIVE_DIR, 'runner', 'tools', 'run.mjs')).href + `?t=${Date.now()}`),
  project_resume: await import(
    pathToFileURL(join(LIVE_DIR, 'runner', 'tools', 'resume.mjs')).href + `?t=${Date.now()}`
  ),
}

/**
 * 把工具实例造出来。
 *
 * create 只把 ctx / rt 往下递，不在这里做任何副作用（真正的活在 execute 里），
 * 所以给空壳就够——我们只要那份声明出来的 schema。
 */
function toolOf(name) {
  const factory = mods[name].create
  assert.equal(typeof factory, 'function', `${name} 没导出 create`)
  const stubRun = async () => ({ project: 'x', outcome: 'passed', stage: 4, rework: 0 })
  return factory({}, { decorateCost: v => v, priceTableNow: () => ({}), runPipeline: stubRun })
}

/** 第 3 阶停机/中断时的返回值形状：assertions 是 null（还没验）。 */
function stageThreeStopValue() {
  return {
    project: 'demo',
    outcome: 'stopped',
    stage: 3,
    rework: 0,
    plan: '计划正文',
    buildSummary: '实施摘要',
    verdict: '第 3 阶被中断',
    issues: [],
    artifacts: '.project-flow/demo',
    note: '状态栏点了停止',
    assertions: null,
  }
}

/** 第 4 阶跑完的形状：assertions 是对象。 */
function stageFourValue() {
  return { ...stageThreeStopValue(), stage: 4, outcome: 'passed', assertions: { inPlay: true, checks: {} } }
}

for (const name of Object.keys(mods)) {
  const tool = toolOf(name)
  const schema = tool.output?.schema

  test(`${name}：声明了 output schema，且 assertions 允许 null`, () => {
    assert.ok(schema !== undefined, `${name} 没声明 output.schema`)
    const field = schema.properties?.assertions
    assert.ok(field !== undefined, 'schema 里没有 assertions 字段')
    // 两种合法写法都认：单 null（太松，不允许）或 oneOf 里带 null 分支。
    const branches = Array.isArray(field.oneOf) ? field.oneOf : []
    assert.ok(
      branches.some(branch => branch?.type === 'null'),
      `assertions 必须有一个 type:'null' 分支，现在是：${JSON.stringify(field)}`,
    )
    assert.ok(
      branches.some(branch => branch?.type === 'object'),
      'assertions 还要保留对象分支，否则「验了」的那一轮反而交不回去',
    )
  })

  test(`${name}：第 3 阶停机（assertions === null）通过 schema 校验`, () => {
    const value = stageThreeStopValue()
    const errors = errorsOf(schema, value)
    assert.deepEqual(errors, [], `第 3 阶的返回值被 schema 拒了：${errors.join('; ')}`)
  })

  test(`${name}：第 4 阶跑完（assertions 是对象）同样通过`, () => {
    const errors = errorsOf(schema, stageFourValue())
    assert.deepEqual(errors, [])
  })

  test(`${name}：assertions 写错类型（字符串/数组）仍然被拒`, () => {
    // 放宽 null 不等于放什么都行：这门只管「还没验」，不管「随便塞」。
    for (const bad of ['', 'true', [], [{}]]) {
      const errors = errorsOf(schema, { ...stageThreeStopValue(), assertions: bad })
      assert.ok(errors.length > 0, `assertions=${JSON.stringify(bad)} 本该被拒`)
    }
  })
}

test('★ 反证：旧的 `{ type: "object" }` 写法接不住 null——这条回归真的在验东西', () => {
  const oldSchema = {
    type: 'object',
    additionalProperties: false,
    required: ['assertions'],
    properties: { assertions: { type: 'object', additionalProperties: true } },
  }
  const errors = errorsOf(oldSchema, { assertions: null })
  assert.equal(errors.length, 1, '旧写法本该只报一条')
  assert.match(errors[0], /must be an object/u)
})

test('两处 schema 的 assertions 写法一致，不会一边修了一边忘了', () => {
  const a = JSON.stringify(toolOf('project_run').output.schema.properties.assertions)
  const b = JSON.stringify(toolOf('project_resume').output.schema.properties.assertions)
  assert.equal(a, b)
})
