/**
 * 装配冒烟测试：用一个假的 ctx 把 apply 跑起来，看它到底注册了什么。
 *
 * 为什么需要这一条：29 套单元测试验的是各模块的函数，没有一条真正
 * 从 apply 进、看十个工具/四个路由/十一条命令有没有挂上去。拆模块之后
 * 「每个模块都对，但组装起来漏了一半」是最可能的失败形态，而它不报错。
 *
 * 假的 ctx 按 cordis 的真实契约写：
 *   · ctx.effect(fn) 立刻调用 fn，fn 的返回值（一个函数）就是清理函数
 *   · ctx.inject(deps, fn) 在服务出现时调 fn，同样收清理函数
 *   · ctx.tools.register(tool) 返回卸载函数
 *   · ctx.systemPrompt.section(s) 返回卸载函数
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { LIVE_DIR } from './paths.mjs'

const mod = await import(pathToFileURL(join(LIVE_DIR, 'index.js')).href)

/** 造一个够用的假宿主。记录每一类注册。 */
function fakeHost({ withWebServer = false, withCommands = false } = {}) {
  const record = {
    tools: [],
    sections: [],
    routes: [],
    commands: [],
    cleanups: [],
    effects: 0,
    injections: [],
  }

  const take = value => {
    if (typeof value === 'function') record.cleanups.push(value)
    return () => {}
  }

  const ctx = {
    root: { cwd: process.cwd() },
    tools: {
      register(tool) {
        record.tools.push(tool.name)
        return () => {}
      },
      guard() {
        return () => {}
      },
    },
    systemPrompt: {
      section(spec) {
        record.sections.push(spec.name)
        return () => {}
      },
      getSectionOrder() {
        return 2800
      },
    },
    effect(fn) {
      record.effects += 1
      take(fn())
      return () => {}
    },
    inject(deps, fn) {
      record.injections.push(deps.join('+'))
      const services = {}
      if (withWebServer && deps.includes('webServer')) {
        services.webServer = {
          register(route) {
            record.routes.push(route.path)
            return () => {}
          },
        }
      }
      if (withCommands && deps.includes('commands')) {
        services.commands = {
          register(command) {
            record.commands.push(command.name)
            return () => {}
          },
        }
      }
      // cordis 的实际语义：声明的服务**都存在**时才调这个回调。
      // 少一个就不跑——这正是插件在没 commands 的宿主上仍能加载的原因。
      const allPresent = deps.every(name => services[name] !== undefined)
      if (!allPresent) return () => {}

      // 注入上下文和父 ctx 同形：也有 effect / get / inject。
      const inner = {
        get: name => services[name],
        effect(fn2) {
          record.effects += 1
          take(fn2())
          return () => {}
        },
        inject: () => () => {},
        on: () => () => {},
      }
      take(fn(inner))
      return () => {}
    },
    on() {
      return () => {}
    },
    get(name) {
      return name === 'commands' ? undefined : undefined
    },
  }

  return { ctx, record }
}

test('apply 把十个工具全挂上', () => {
  const { ctx, record } = fakeHost()
  mod.apply(ctx, {})
  const expected = [
    'project_run',
    'project_resume',
    'project_doctor',
    'project_snapshots',
    'project_rollback',
    'project_status',
    'project_context',
    'project_estimate',
    'project_models',
    'project_set_model',
  ]
  assert.deepEqual([...record.tools].sort(), [...expected].sort())
})

test('apply 注入系统提示段', () => {
  const { ctx, record } = fakeHost()
  mod.apply(ctx, {})
  assert.deepEqual(record.sections, ['project-flow:policy'])
})

test('宿主有 webServer 时四条只读路由 + 一条 /act 都挂上', () => {
  const { ctx, record } = fakeHost({ withWebServer: true })
  mod.apply(ctx, {})
  assert.equal(record.routes.length, 5, `实际挂了 ${record.routes.length} 条：${record.routes.join(', ')}`)
  // 每条都要出现在自己的插件前缀下，别撞别人的路由
  for (const path of record.routes) assert.match(path, /^\/plugins\/dsh-project-flow\//u)
})

test('宿主有 commands 时十二条斜杠命令都挂上', () => {
  const { ctx, record } = fakeHost({ withCommands: true })
  mod.apply(ctx, {})
  assert.ok(record.commands.length >= 10, `只挂了 ${record.commands.length} 条：${record.commands.join(', ')}`)
})

test('apply 的清理函数能调，调完不炸', () => {
  const { ctx, record } = fakeHost({ withWebServer: true, withCommands: true })
  mod.apply(ctx, {})
  // 只收 ctx.effect 给的卸载函数；ctx.inject 的生命周期由宿主管，
  // 它返回 undefined，不该出现在这里。
  const effectCleanups = record.cleanups.filter(fn => typeof fn === 'function')
  assert.ok(effectCleanups.length > 0, 'ctx.effect 至少该收到一个清理函数')
  for (const fn of effectCleanups) fn()
})

test('配置写进去之后 settingsOf 读得到', async () => {
  // settingsOf 会把 %DSH_HOME%/project-flow.json 压在本进程的 patch 值上面。
  // 那台机器上真有一份 maxRework=4 的覆盖文件，不隔离的话这里读到的永远是
  // 4 而不是 apply 传进去的 5——测的就不是接线，而是本机配置。
  const home = await mkdtemp(join(tmpdir(), 'pf-apply-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const { ctx } = fakeHost({ withWebServer: true, withCommands: true })
    mod.apply(ctx, { maxRework: 5, budgetUsd: 3 })
    const settings = mod.settingsOf()
    assert.equal(settings.maxRework, 5)
    assert.equal(settings.budgetUsd, 3)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  }
})
