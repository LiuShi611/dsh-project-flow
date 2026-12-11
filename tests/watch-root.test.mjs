/**
 * 状态栏「看哪个目录」的单测。
 *
 * 用户的硬要求：他把工作区分成「工作流 / aurabot / 默认工作区」几栏，
 * **工作模式的状态只属于工作流那一栏**。在默认工作区打开会话时，
 * 状态栏绝不能冒出工作流那边的「已通过」。
 *
 * 在这之前我把它做成了「在哪都能看到工作流」，正好反了——跨栏串数据。
 * 这里锁的就是：只看自己那一栏，外加工作流内部的上溯。
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, writeFile, rm, mkdtemp, readFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { LIVE_DIR } from './paths.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const LIVE = join(LIVE_DIR, 'index.js')
const mod = await import(pathToFileURL(LIVE).href + `?t=${Date.now()}`)

const SETTINGS = {
  provider: 'spawn',
  intentModel: '',
  planModel: '',
  buildModel: '',
  checkModel: '',
  planProvider: '',
  buildProvider: '',
  checkProvider: '',
  flowGate: 'strict',
  autoCreateFlowDir: true,
  flowRoot: '',
  domain: 'auto',
  maxRework: 2,
  maxConcurrentProjects: 2,
  deliveryMode: 'safe',
}

let home
let base
let flowDir
let otherDir

before(async () => {
  home = await mkdtemp(join(tmpdir(), 'pf-watch-home-'))
  process.env.DSH_HOME = home
  base = await mkdtemp(join(tmpdir(), 'pf-watch-'))
  flowDir = join(base, '工作流')
  otherDir = join(base, '默认工作区')
  await mkdir(join(flowDir, '.project-flow', 'demo'), { recursive: true })
  await mkdir(otherDir, { recursive: true })
  await writeFile(
    join(flowDir, '.project-flow', 'demo', 'state.json'),
    JSON.stringify({
      stage: 3,
      status: '实施中',
      rework: 0,
      updatedAt: '2026-12-02T00:00:00Z',
    }),
    'utf8',
  )
})

after(async () => {
  await rm(home, { recursive: true, force: true }).catch(() => {})
  await rm(base, { recursive: true, force: true }).catch(() => {})
})

test('在工作流目录里：看的就是自己，项目都在', async () => {
  const snap = await mod.panelSnapshot(flowDir, SETTINGS)
  assert.equal(snap.inside, true)
  assert.equal(snap.watching, false)
  assert.equal(snap.root, flowDir)
  assert.equal(snap.focus, '')
  assert.equal(snap.projects.length, 1)
  assert.equal(snap.projects[0].project, 'demo')
  // 有时间戳，客户端靠它判断这份是不是自己刚触发的那次
  assert.equal(typeof snap.at, 'string')
})

test('在项目子目录里：回到工作流根去扫，并认出是哪个项目', async () => {
  // 用户在 …\工作流\csv2md 里干活是常事，项目记录在上一层的 .project-flow
  const proj = join(flowDir, 'newproj')
  await mkdir(proj, { recursive: true })
  await mkdir(join(flowDir, '.project-flow', 'newproj'), { recursive: true })
  await writeFile(
    join(flowDir, '.project-flow', 'newproj', 'state.json'),
    JSON.stringify({
      stage: 2,
      status: '规划中',
      rework: 0,
      updatedAt: '2026-12-02T00:00:00Z',
    }),
    'utf8',
  )

  const snap = await mod.panelSnapshot(proj, SETTINGS)
  assert.equal(snap.root, flowDir, '根必须是工作流目录，不是项目目录')
  assert.equal(snap.focus, 'newproj', '得认出这是哪个项目')
  assert.equal(snap.inside, true)
  assert.ok(snap.projects.length >= 2)
})

test('★ 在别的栏（默认工作区）打开：绝不显示工作流那边的项目', async () => {
  // 这条是用户报的原始问题：默认对话里状态栏显示「已通过」。
  // 工作流里明明有项目，但这里必须一个都不给。
  const snap = await mod.panelSnapshot(otherDir, SETTINGS)
  assert.equal(snap.inside, false)
  assert.equal(snap.root, otherDir, '看的是自己，不是工作流')
  assert.equal(snap.watching, false, '看的是自己，不算「看别处」')
  assert.equal(snap.projects.length, 0, '不许把工作流的项目跨栏搬过来')
})

test('★ 在父目录打开（工作流就在里面）：也不跨过去', async () => {
  // 以前这里会「往下看一层」自动抓工作流，那也是串栏。
  const snap = await mod.panelSnapshot(base, SETTINGS)
  assert.equal(snap.inside, false)
  assert.equal(snap.root, base)
  assert.equal(snap.projects.length, 0)
})

test('配了绝对 flowRoot 也不跨栏取数据', async () => {
  const snap = await mod.panelSnapshot(otherDir, { ...SETTINGS, flowRoot: flowDir })
  assert.equal(snap.root, otherDir, '门控可以认 flowRoot，但状态栏不许跑过去')
  assert.equal(snap.projects.length, 0)
})

test('自己的 .project-flow 优先：别再往上找', async () => {
  // 把工作流目录直接当工作区打开时，它自己就是完整工作区
  await mkdir(join(flowDir, '.project-flow', 'inner'), { recursive: true })
  await writeFile(
    join(flowDir, '.project-flow', 'inner', 'state.json'),
    JSON.stringify({
      stage: 1,
      status: '需求',
      rework: 0,
      updatedAt: '2026-12-02T00:00:00Z',
    }),
    'utf8',
  )
  const snap = await mod.panelSnapshot(flowDir, SETTINGS)
  assert.equal(snap.root, flowDir)
  assert.ok(snap.projects.some(item => item.project === 'inner'))
})

test('★ 工作区根本身：往下找到「工作流」子目录，显示那边的项目', async () => {
  // 用户的真实结构：工作区根 D:\新建文件夹 (4)，流程数据在它下面的「工作流」里。
  // 状态栏该显示工作流那边的项目，不是工作区根自己的 .project-flow。
  const wsRoot = join(base, 'ws')
  const flowSub = join(wsRoot, '工作流')
  await mkdir(join(flowSub, '.project-flow', 'p1'), { recursive: true })
  await writeFile(
    join(flowSub, '.project-flow', 'p1', 'state.json'),
    JSON.stringify({
      stage: 2,
      status: '规划中',
      rework: 0,
      updatedAt: '2026-12-02T00:00:00Z',
    }),
    'utf8',
  )
  // 工作区根自己也放一个项目，用来证明不会把它当成流程数据
  await mkdir(join(wsRoot, '.project-flow', 'other'), { recursive: true })
  await writeFile(
    join(wsRoot, '.project-flow', 'other', 'state.json'),
    JSON.stringify({
      stage: 1,
      status: '需求',
      rework: 0,
      updatedAt: '2026-12-01T00:00:00Z',
    }),
    'utf8',
  )

  const snap = await mod.panelSnapshot(wsRoot, { ...SETTINGS, flowRoot: wsRoot })
  assert.equal(snap.inside, true)
  assert.equal(snap.root, flowSub, '要落到「工作流」子目录')
  assert.deepEqual(
    snap.projects.map(p => p.project),
    ['p1'],
  )
})

test('★ 配了工作区根：别的栏一律不显示项目', async () => {
  const wsRoot = join(base, 'ws')
  const snap = await mod.panelSnapshot(otherDir, { ...SETTINGS, flowRoot: wsRoot })
  assert.equal(snap.inside, false, '不在这个工作区里')
  assert.equal(snap.projects.length, 0)
})

test('门控没被放松：inside 仍然只看当前目录', async () => {
  const strict = await mod.panelSnapshot(otherDir, SETTINGS)
  assert.equal(strict.inside, false)
  const off = await mod.panelSnapshot(otherDir, { ...SETTINGS, flowGate: 'off' })
  assert.equal(off.inside, true)
})

test('★ 面板写到状态栏正在看的那个目录，不写会话当前目录', async () => {
  // 原来的 bug：在用项目子目录里干活时，writePanelFile 把 panel.json 写进了
  // 那个子目录，而状态栏读的是工作流根——项目在跑、状态栏一动不动。
  const proj = join(flowDir, 'newproj')
  await mkdir(proj, { recursive: true })
  const written = await mod.writePanelFile(proj, SETTINGS)
  assert.ok(written !== undefined, '在工作流范围内就该写')

  const atRoot = await readFile(join(flowDir, '.project-flow', 'panel.json'), 'utf8')
  assert.equal(JSON.parse(atRoot).routes.plan, '继承主对话')
  // 交付模式也要落进 panel.json：状态栏浮层的三档切换器靠它高亮当前项。
  // 只写 routes / maxRework 的话，客户端拿不到当前是哪一档，只能自己猜。
  assert.equal(JSON.parse(atRoot).deliveryMode, 'safe')
  // 子目录里不许有自己的那份
  await assert.rejects(
    () => readFile(join(proj, '.project-flow', 'panel.json'), 'utf8'),
    '会话目录下不该再冒出一份 panel.json',
  )
})

test('★ 不在工作流范围内：一个字节都不写', async () => {
  // 默认工作区里改模型不该在那边点亮状态栏
  const before = await readFile(join(flowDir, '.project-flow', 'panel.json'), 'utf8')
  const out = await mod.writePanelFile(otherDir, SETTINGS)
  assert.equal(out, undefined)
  const after = await readFile(join(flowDir, '.project-flow', 'panel.json'), 'utf8')
  assert.equal(after, before, '别处调用不该改动工作流那份')
  await assert.rejects(() => readFile(join(otherDir, '.project-flow', 'panel.json'), 'utf8'), '别处也不该新建一份')
})
