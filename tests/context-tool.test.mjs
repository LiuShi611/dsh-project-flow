/**
 * `project_context` 这个工具本身：侦察 + 沿用 + 访谈计划三件事并成一条路。
 *
 * 为什么值得单独测：它现在是第 1 阶的第一步，模型每次开新任务都会调它。
 * 它要是崩了或者返回一段没法照着做的废话，第 1 阶就退回到「凭感觉问」，
 * 而这套插件最贵的一次错误恰恰在第 1 阶——要求写错一条，后面三段全白跑。
 *
 * 用真插件、真工具注册，只有宿主那层换成假的。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { requireTarget } from './paths.mjs'

const home = await mkdtemp(join(tmpdir(), 'pf-ctx-home-'))
process.env.DSH_HOME = home

const mod = await import(pathToFileURL(requireTarget()).href + `?t=${Date.now()}`)

/** 假 ctx：接住工具注册，别的按需给空实现。 */
function fakeCtx() {
  const tools = new Map()
  const ctx = {
    tools: {
      register(tool) {
        tools.set(tool.name, tool)
        return () => tools.delete(tool.name)
      },
    },
    systemPrompt: {
      section() {
        return () => {}
      },
      getSectionOrder() {
        return 2800
      },
    },
    effect(fn) {
      fn()
    },
    inject(_names, fn) {
      fn({ get: () => undefined, effect: () => {} })
    },
    get() {
      return undefined
    },
    on() {
      return () => {}
    },
    logger: { info() {}, warn() {}, error() {} },
    root: {},
  }
  mod.apply(ctx, {})
  return tools
}

const tools = fakeCtx()

/** 造一个带 package.json 的项目目录。 */
async function project(extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'pf-ctx-'))
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'node --test' } }), 'utf8')
  for (const [name, content] of Object.entries(extra)) await writeFile(join(dir, name), content, 'utf8')
  return dir
}

async function callContext(dir, args = {}) {
  const agent = { session: { header: { cwd: dir } } }
  return tools.get('project_context').execute({ cwd: dir, ...args }, { agent, signal: undefined })
}

async function withDir(extra, fn) {
  const dir = await project(extra)
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
  }
}

test('★ 新目录：返回侦察事实，并说清五格要一个一个问', async () => {
  await withDir({}, async dir => {
    const out = await callContext(dir)
    assert.equal(out.found, false)
    assert.match(out.line, /还没有确认过的结论/u)
    // 侦察接进来了：语言与测试命令都得出现。
    assert.match(out.line, /语言：Node\.js/u)
    assert.match(out.line, /npm test/u)
    assert.equal(out.facts.languages[0], 'Node.js')
  })
})

test('★ 探到现成测试命令时，直接给出可粘贴的 check', async () => {
  // 这一步把「判据写什么」从填空题变成选择题：命令已经在眼前了。
  await withDir({}, async dir => {
    const out = await callContext(dir)
    assert.match(out.line, /check: npm test/u, `没给出可用的 check：${out.line}`)
  })
})

test('★ 访谈计划带选项和推荐，模型照着问就行', async () => {
  await withDir({}, async dir => {
    const out = await callContext(dir)
    assert.match(out.line, /访谈计划/u)
    // 最该问的第一格是 permissions，猜错代价最大。
    assert.match(out.line, /权限/u)
    assert.match(out.line, /（推荐）/u, '选项里必须有推荐项')
    // stack 已被侦察填掉，不该再出现在「还要问」的列表里。
    assert.match(out.line, /不用问、直接按默认值定/u)
  })
})

test('已有结论的格子不再问，但要求照原样沿用', async () => {
  await withDir({}, async dir => {
    await mkdir(join(dir, '.project-flow'), { recursive: true })
    await writeFile(
      join(dir, '.project-flow', 'context.json'),
      JSON.stringify({
        project: 'demo',
        blindspots: {
          permissions: '只改这个目录里的文件，不动系统配置',
          concurrency: '就我自己用，一次跑一个，不会撞车',
          edge_cases: '出错就停下交给我，不自动重试',
          data_flow: '只读写本地文件，不碰数据库',
          stack: 'Node.js ESM，零外部依赖',
        },
        assumptions: [],
        savedAt: '2026-12-01T00:00:00.000Z',
      }),
      'utf8',
    )
    const out = await callContext(dir)
    assert.equal(out.found, true)
    assert.match(out.line, /上次确认于/u)
    assert.match(out.line, /不用再问/u, '五格齐了还在劝问，那是在浪费用户时间')
    // 这次不该再出现「还要问的格子」那一段。
    assert.doesNotMatch(out.line, /还要问的格子/u)
  })
})

test('recon=false 时只给上次结论，不侦察', async () => {
  await withDir({}, async dir => {
    const out = await callContext(dir, { recon: false })
    assert.equal(out.facts, undefined)
    assert.doesNotMatch(out.line, /目录侦察/u)
  })
})

test('★ 工作区有未提交改动：侦察里必须报出来', async () => {
  // 这一轮的 diff 会把既有改动一起算进来，「改动文件」那一栏就不是这一处的。
  // 第 1 阶知道这件事，比跑完再解释便宜。
  await withDir({ 'untracked.txt': 'x' }, async dir => {
    const git = args => execFileSync('git', args, { cwd: dir, stdio: 'ignore' })
    git(['init', '-q'])
    git(['add', 'package.json'])
    git(['-c', 'user.email=a@b.c', '-c', 'user.name=t', 'commit', '-qm', 'init'])
    const out = await callContext(dir)
    assert.match(out.line, /未提交改动/u, `没报未提交改动：${out.line}`)
  })
})

test('工具描述点明「能查到的别再问用户」', () => {
  // 描述是模型决定要不要调它的唯一依据。少这句，它就会跳过这一步直接问人。
  const tool = tools.get('project_context')
  assert.match(tool.description, /能查到的别再问/u)
})

test('lite 模式下访谈只问最关键的几格', async () => {
  await withDir({}, async dir => {
    // 把模式切到 lite 再问一次。settings 从 DSH_HOME 的配置文件读。
    await writeFile(join(home, 'project-flow.json'), JSON.stringify({ deliveryMode: 'lite' }), 'utf8')
    await writeFile(join(home, 'project-flow.desktop.json'), JSON.stringify({ deliveryMode: 'lite' }), 'utf8')
    try {
      const out = await callContext(dir)
      assert.match(out.line, /lite 模式/u, `没按 lite 裁提问：${out.line}`)
    } finally {
      await rm(join(home, 'project-flow.json'), { force: true })
      await rm(join(home, 'project-flow.desktop.json'), { force: true })
    }
  })
})

test('目录读不动时不抛，如实说侦察失败', async () => {
  const missing = join(tmpdir(), `pf-ctx-missing-${Date.now()}`)
  const out = await callContext(missing)
  // 目录不存在：侦察会返回「什么都没查到」，工具本身不能抛。
  assert.equal(typeof out.line, 'string')
  assert.ok(out.line.length > 0)
})

// 收尾
process.on('exit', () => {
  void rm(home, { recursive: true, force: true })
  void readFile
})
