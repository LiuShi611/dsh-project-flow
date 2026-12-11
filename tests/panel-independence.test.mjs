/**
 * 状态栏独立性。
 *
 * 用户报的原话：「所有的工作区对话像是共用着这一个状态栏」。
 *
 * 根因是两处叠加：
 *   1. `mine` 只在这一轮正在跑时为真，跑完就假了；
 *   2. 客户端拿 `panel.projects[0]` 兜底——全表第一个项目。
 * 于是每个对话看到的都是同一个。
 *
 * 这一套只做一件事：把这条退路盯死。它是最容易被后人「顺手加回来」的那种补丁，
 * 因为加回一行代码就能让空态变得「好看」，代价是所有人又共用了。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import { LIVE_DIR, sourceText } from './paths.mjs'

const host = sourceText()
const client = await readFile(join(LIVE_DIR, 'client.js'), 'utf8')

test('target 的四档：自己的在跑的 → 自己碰过的 → 当前目录 → 归属未知的老项目', () => {
  assert.ok(
    client.includes('const target = mine ?? owned[0] ?? focused ?? legacy[0]'),
    'target 应该是这四档；明确不归我的（owned === false）永远不该被顶上来',
  )
})

test('「归属未知」和「不归我」是两件事', () => {
  assert.ok(
    client.includes(
      'const legacy = panel.projects.filter(project => project.owned !== true && project.owned !== false)',
    ),
    '老项目是「不知道归谁」，不能跟「明确不是我的」混成一个桶',
  )
})

test('owned 按最近更新排序，不是拿到哪个算哪个', () => {
  assert.ok(client.includes('project.owned === true'), '要按 owned 过滤')
  assert.ok(client.includes('localeCompare(String(left.updatedAt'), '同一个对话开过多个项目时，要显示最近更新的那个')
})

test('宿主把 ownerSessions 落盘，不是只留在内存里', () => {
  assert.ok(host.includes('ownerSessions'), '要落盘')
  assert.ok(host.includes('panelSessionId'), '要拿到当前会话 id')
  assert.ok(
    host.includes('await writeState(cwd, project, { ownerSessions'),
    '写进 state.json——只放 panelStops 里的话，跑完就没了',
  )
})

test('ownerSessions 只留最近 8 个，不无限长', () => {
  assert.ok(host.includes('.slice(-8)'), '长年累月跑下去，这个数组不能一直涨')
})

test('面板数据带 owned 字段', () => {
  assert.ok(host.includes('owned: sessionId !== undefined'), 'owned 要按会话算')
  assert.ok(host.includes('state.ownerSessions.includes(sessionId)'), '认的是数组里有没有这个会话')
})

test('老项目归属未知，不能一刀切成「不是我的」', () => {
  assert.ok(
    host.includes(': null,'),
    '没有 ownerSessions 的老项目要输出 null，不能输出 false——否则升级当天历史项目全消失',
  )
  assert.ok(client.includes('project.owned !== true && project.owned !== false'), '客户端要单独把「归属未知」挑出来')
})

test('没有自己的项目时显示空态，不借别人的结论', () => {
  assert.ok(
    client.includes("const verdict = target === undefined ? '' : verdictOf([target], chipLocale)"),
    '以前是 verdictOf(panel.projects)——target 为空时拿全表算，还是别人的数据',
  )
  // 空态那句话走词典（`chip.otherProjects`），英文界面下不能写中文。
  assert.ok(client.includes("tr(chipLocale, 'chip.otherProjects'"), '空态要有明确说法')
})

test('停止按钮：自己 → 自己碰过在跑的 → 归属未知在跑的', () => {
  assert.ok(client.includes('const stoppable = mine'), '第一档是自己正在跑的那个')
  assert.ok(client.includes('?? owned.find(project => project.running === true)'), '第二档是自己碰过且在跑的')
  assert.ok(client.includes('?? legacy.find(project => project.running === true)'), '第三档才轮到归属未知的')
})
