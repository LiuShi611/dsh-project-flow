/**
 * CHANGELOG 的格式门禁。
 *
 * 这个文件是项目里唯一「写给未来的自己看」的东西，也是最容易走形的东西：
 * 一节一节往下写，写着写着就变成「我改了什么」的清单，而不是「为什么改、
 * 什么证据、别人能怎么验」。
 *
 * CHANGELOG 开头自己定了规矩（「怎么读」那段）：
 *
 *   每节大致四段：为什么、实锤、改了什么、测试。
 *   实锤贴的都是当时真挂过的案例，不是设计意图。
 *   老章节里的数字和说法一律不改。
 *
 * 这一套就是替那三句话站岗的。它只查**最新那一节**——有「未发版」就查它，
 * 已经发版了就查最上面那个版本节（发版时 `[未发版]` 会被改写成
 * `[0.15.0] - 日期`，同一个内容换个标题，规矩不变）。老章节按规矩不动。
 *
 * 五件事：
 *   1. 最新那一节存在，且四个小节都有
 *   2. 「实锤」里带真输出（命令、返回值、报错片段），不是「经测试」「已修复」
 *   3. 每个小节都写了「测试」——修复没有回归测试等于没修
 *   4. 老章节的套数没被这次改动追平（那是编历史）
 *   5. docs/CHANGELOG_ARCHIVE.md 一个字没动
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { LIVE_DIR } from './paths.mjs'

const changelog = readFileSync(join(LIVE_DIR, 'CHANGELOG.md'), 'utf8')
const lines = changelog.split(/\r?\n/u)

/** 按 `## ` 切节，返回 [{ title, start, end, body }]（行号 1 起、end 不含）。 */
function sections() {
  const heads = []
  lines.forEach((line, index) => {
    if (/^##\s/u.test(line)) heads.push({ title: line.replace(/^##\s*/u, '').trim(), index })
  })
  return heads.map((head, order) => ({
    title: head.title,
    start: head.index + 1,
    end: order + 1 < heads.length ? heads[order + 1].index + 1 : lines.length + 1,
    body: lines.slice(head.index, order + 1 < heads.length ? heads[order + 1].index : lines.length).join('\n'),
  }))
}

const all = sections()
/**
 * 这次要验的那一节。
 *
 * 优先「未发版」——攒着改动还没发的时候，新写的内容在那里。已经发版时那个
 * 标题会被改成 `[0.15.0] - 2026-12-11`，内容一个字不动；这时验最上面那个
 * 版本节，规矩完全一样。只认「最新」这一条，是因为老章节的写法本来就该
 * 保持它当年的样子，不该被后来的门禁回头改。
 */
const target =
  all.find(section => /^\[未发版\]/u.test(section.title)) ??
  all.find(section => /^\[0\.\d+\.\d+\]/u.test(section.title))

test('CHANGELOG 里有一节可查（未发版，或最新那个版本节）', () => {
  assert.ok(
    target !== undefined,
    `既没有「## [未发版] …」也没有「## [0.x.y] …」。现有标题：${all.map(s => s.title).join(' | ')}`,
  )
})

/** 最新那一节里的三级小节。 */
function subsections() {
  assert.ok(target !== undefined)
  const out = []
  const bodyLines = target.body.split(/\r?\n/u)
  bodyLines.forEach((line, index) => {
    const matched = /^###\s+(.+)$/u.exec(line)
    if (matched !== null) out.push({ title: matched[1].trim(), index })
  })
  return out.map((item, order) => ({
    title: item.title,
    body: bodyLines.slice(item.index + 1, order + 1 < out.length ? out[order + 1].index : bodyLines.length).join('\n'),
  }))
}

const subs = subsections()

/** 逐条检查只针对「改了什么」那些小节；末尾那块汇总是收口清单，不是一条改动。 */
const entries = subs.filter(sub => !/^测试$/u.test(sub.title))

/**
 * 这一节是补丁版还是功能版。
 *
 * 「至少 10 个小节」那条门槛原本是硬编码的，因为写它的时候 0.16.0 是个
 * 攒了十一条的大版本。但补丁版本（x.y.Z，Z > 0）按定义就是小改动——
 * 0.16.1 只有一条修，硬按 10 条卡，唯一出路是注水凑数，那比不写更糟。
 *
 * 所以门槛按版本位分档：功能版（Z = 0）守 10 条，补丁版守 1 条。
 * 四个小节都得有、实锤都得带真输出、都得点真存在的测试——这些一条不放松。
 */
const version = target === undefined ? null : /^\[(\d+)\.(\d+)\.(\d+)\]/u.exec(target.title)
const isPatch = version !== null && Number(version[3]) > 0
const floor = isPatch ? 1 : 10

test(`最新那一节的小节数够（${isPatch ? '补丁版至少 1 条' : '功能版至少 10 条'}）`, () => {
  assert.ok(target !== undefined)
  assert.ok(
    entries.length >= floor,
    `只有 ${entries.length} 条改动小节，门槛是 ${floor}：${entries.map(s => s.title).join(' | ')}`,
  )
})

test('每个小节都有「为什么」和「改了什么」', () => {
  assert.ok(target !== undefined)
  const missing = []
  for (const sub of entries) {
    if (!/\*\*为什么\*\*/u.test(sub.body)) missing.push(`${sub.title}（缺为什么）`)
    if (!/\*\*改了什么\*\*/u.test(sub.body)) missing.push(`${sub.title}（缺改了什么）`)
  }
  assert.deepEqual(missing, [], `这些小节不完整：\n${missing.join('\n')}`)
})

test('每个小节都有「实锤」，且带真输出而不是一句「已验证」', () => {
  assert.ok(target !== undefined)
  const problems = []
  for (const sub of entries) {
    if (!/\*\*实锤\*\*/u.test(sub.body)) {
      problems.push(`${sub.title}（缺实锤）`)
      continue
    }
    // 实锤里必须出现「能贴出来的东西」：代码块、箭头、反引号里的表达式或数字
    const after = sub.body.split(/\*\*实锤\*\*/u)[1] ?? ''
    const section = after.split(/\*\*改了什么\*\*/u)[0] ?? ''
    const hasEvidence =
      /```/u.test(section) ||
      /→/u.test(section) ||
      /\d+\.\d+\.\d+/u.test(section) ||
      /`[^`]*(\(|\)|=|:|\/)[^`]*`/u.test(section)
    if (!hasEvidence) problems.push(`${sub.title}（实锤里没有可复现的输出）`)
  }
  assert.deepEqual(problems, [], `这些小节写的是结论不是证据：\n${problems.join('\n')}`)
})

test('每个小节都提到了「测试」', () => {
  assert.ok(target !== undefined)
  const missing = entries
    .filter(sub => !/\*\*测试\*\*/u.test(sub.body) && !/tests\//u.test(sub.body))
    .map(sub => sub.title)
  assert.deepEqual(missing, [], `这些小节没说怎么验：\n${missing.join('\n')}`)
})

test('每个小节点到的测试文件都真的存在', () => {
  assert.ok(target !== undefined)
  const named = new Set()
  for (const matched of target.body.matchAll(/tests\/([A-Za-z0-9_.-]+\.mjs)/gu)) named.add(matched[1])
  // 补丁版只改一处，点一两个测试文件就够了；要求十个会逼人硬凑引用。
  const minNamed = isPatch ? 1 : 10
  assert.ok(
    named.size >= minNamed,
    `未发版那一节只提到 ${named.size} 个测试文件（门槛 ${minNamed}），太少了：${[...named].join('、')}`,
  )
  const missing = []
  for (const file of named) {
    try {
      readFileSync(join(LIVE_DIR, 'tests', file))
    } catch {
      missing.push(file)
    }
  }
  assert.deepEqual(missing, [], `CHANGELOG 点了不存在的测试：${missing.join('、')}`)
})

test('老章节里的套数没有被这次改动追平（那是编历史）', () => {
  assert.ok(target !== undefined)
  const old = all.filter(section => section !== target && /^\[0\./u.test(section.title))
  assert.ok(old.length >= 3, `老版本小节只有 ${old.length} 个`)
  // 0.14.4 那一节写的是 45；要是被改成 61，说明有人追平了历史
  const v0144 = old.find(section => section.title.startsWith('[0.14.4]'))
  assert.ok(v0144 !== undefined, '找不到 [0.14.4] 那一节')
  assert.match(v0144.body, /45 套/u, '0.14.4 那节当时写的是 45 套，不该被改成现在的数字')
  assert.equal(/61 套/u.test(v0144.body), false, '0.14.4 那节被追平成了 61 套——那是编历史')
})

test('docs/CHANGELOG_ARCHIVE.md 一个字没动', () => {
  // 项目自己定的规矩：老章节里的数字和说法一律不改。
  // 这里对着 git 验——归档文件不属于这次的改动范围。
  let status = ''
  try {
    status = execFileSync('git', ['status', '--porcelain', '--', 'docs/CHANGELOG_ARCHIVE.md'], {
      cwd: LIVE_DIR,
      encoding: 'utf8',
      windowsHide: true,
    })
  } catch {
    // 不是 git 仓库（比如从 tgz 解压出来的），这一条没法验，跳过
    assert.ok(true, '不是 git 仓库，跳过')
    return
  }
  assert.equal(status.trim(), '', `docs/CHANGELOG_ARCHIVE.md 被改动了：${status.trim()}`)
})

test('开头那段「怎么读」还写着四段式规矩（自己的规矩不能先丢）', () => {
  assert.match(changelog, /为什么.{0,4}实锤.{0,4}改了什么.{0,4}测试|四段/u, '「怎么读」那段的四段式规矩不见了')
})

test('每个版本小节的日期格式统一（YYYY-MM-DD）；「未发版」那一节不编日期', () => {
  assert.ok(target !== undefined)
  // 只有「未发版」那一节不该带日期——它还没发，编一个日期就是假信息。
  // 已经发版的那一节必须带回溯得出的日期（下面那个循环统一验）。
  const isUnreleased = /^\[未发版\]/u.test(target.title)
  if (isUnreleased) {
    assert.equal(
      /\d{4}-\d{2}-\d{2}/u.test(target.title) || /\d{4}-\d{2}-\d{2}/u.test(target.body.split('\n')[0]),
      false,
      '未发版那一节不该编一个日期',
    )
  }
  for (const section of all) {
    if (!/^\[0\.\d+\.\d+\]/u.test(section.title)) continue
    assert.match(section.title, /\[0\.\d+\.\d+\] - \d{4}-\d{2}-\d{2}/u, `这节标题少了规范日期：${section.title}`)
  }
})
