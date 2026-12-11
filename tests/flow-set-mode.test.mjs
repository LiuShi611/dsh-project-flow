/**
 * `/flow-set 模式 <值>` 这条命令。
 *
 * 它只有一件容易做错的事：**认不出来的值必须报错，不许静默落成 safe。**
 *
 * 这条命令的写法是「先写阶段、再写值」，而交付模式的合法值恰好和
 * 「认不出来就退回 safe」的容错方向相反——用户写错一个字母，宁可看到一句
 * 报错，也不要下次以为自己在跑 lite、其实跑的是完整四阶（或者反过来）。
 * settings 那一层的 `normalizeDeliveryMode` 是给配置文件用的，
 * 它必须容错；这里是交互命令，必须严格。两者不能混用同一个判据。
 *
 * 用真插件、真命令处理器，只把宿主那层换成假的。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { requireTarget } from './paths.mjs'

// 不读用户自己的真配置：他在界面上设了哪一档是他的事。
const home = await mkdtemp(join(tmpdir(), 'pf-setmode-home-'))
process.env.DSH_HOME = home

const mod = await import(pathToFileURL(requireTarget()).href + `?t=${Date.now()}`)
// 写下去的那份到底叫什么，别自己拼。本机 `DSH_PROFILE=desktop`，
// 于是 overridePaths()[0] 是 `project-flow.desktop.json` 而不是
// `project-flow.json`——自己拼路径的测试会读到一个永远不存在的文件，
// 表现成「命令没写配置」，其实是测试找错了地方。
const { overrideFile: resolveOverrideFile } = await import(
  pathToFileURL(join(requireTarget(), '..', 'config', 'settings.mjs')).href
)

/** 假 ctx：只接住命令注册，别的按需给空实现。 */
function fakeCtx() {
  const commands = new Map()
  const ctx = {
    tools: {
      register() {
        return () => {}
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
    inject(names, fn) {
      if (!names.includes('commands')) return
      fn({
        get: key =>
          key === 'commands'
            ? {
                register(definition) {
                  commands.set(definition.name, definition)
                  return () => commands.delete(definition.name)
                },
              }
            : undefined,
        effect: inner => inner(),
      })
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
  return commands
}

const commands = fakeCtx()
const cwd = await mkdtemp(join(tmpdir(), 'pf-setmode-'))
const agent = { session: { header: { cwd } } }

const overrideFile = overrideFileOf()

/** 当前 profile 下真正会被写的那份配置文件。 */
function overrideFileOf() {
  return resolveOverrideFile()
}

/** 跑一次 /flow-set，返回 { kind, text } 和磁盘上写下去的配置。 */
async function setMode(raw) {
  const result = await commands.get('flow-set').handler({ rawInput: raw, agent, signal: undefined })
  let written
  try {
    written = JSON.parse((await readFile(overrideFileOf(), 'utf8')).replace(/^\uFEFF/, ''))
  } catch {
    written = undefined
  }
  return { result, written }
}

/** 每条用例开始时把配置文件清干净，免得上一条的值渗进来。 */
async function clean() {
  await rm(overrideFileOf(), { force: true })
}

test('/flow-set 模式 lite 会写进配置文件', async () => {
  await clean()
  const { result, written } = await setMode('模式 lite')
  assert.equal(result.kind, 'success', `设置失败：${result.text}`)
  assert.equal(written?.deliveryMode, 'lite')
  // 回执要说出这一档到底省了什么——用户改模式就是为了省钱，得知道省在哪。
  assert.match(result.text, /轻量|lite/u)
  assert.match(result.text, /未验证/u, '必须提前说清：没写判据时结论只标未验证')
})

test('/flow-set 模式 quick 会写进配置文件', async () => {
  await clean()
  const { result, written } = await setMode('模式 quick')
  assert.equal(result.kind, 'success')
  assert.equal(written?.deliveryMode, 'quick')
})

test('/flow-set 模式 safe 会写进配置文件', async () => {
  await clean()
  const { result, written } = await setMode('模式 safe')
  assert.equal(result.kind, 'success')
  assert.equal(written?.deliveryMode, 'safe')
})

test('英文键名 mode 也认', async () => {
  await clean()
  const { result, written } = await setMode('mode lite')
  assert.equal(result.kind, 'success')
  assert.equal(written?.deliveryMode, 'lite')
})

test('中文值「轻量」也认', async () => {
  await clean()
  const { result, written } = await setMode('模式 轻量')
  assert.equal(result.kind, 'success', `「轻量」没被认成 lite：${result.text}`)
  assert.equal(written?.deliveryMode, 'lite')
})

test('大小写都吃掉：LITE / Lite 都是 lite', async () => {
  for (const raw of ['模式 LITE', '模式 Lite']) {
    await clean()
    const { result, written } = await setMode(raw)
    assert.equal(result.kind, 'success', `${raw} 没被认出来：${result.text}`)
    assert.equal(written?.deliveryMode, 'lite')
  }
})

test('★ 认不出来的值必须报错，不许静默落成 safe', async () => {
  // 这是这条命令唯一会静默害人的地方：normalizeDeliveryMode 把不认识的都
  // 返回 safe，直接拿它的返回值写配置，用户写错一个字母会以为切成功了。
  await clean()
  for (const bad of ['模式 fast', '模式 lightmode', '模式 lites', '模式 随便写点什么', '模式 safe2']) {
    const { result, written } = await setMode(bad)
    assert.equal(result.kind, 'error', `${bad} 该报错，实际返回 ${result.kind}：${result.text}`)
    assert.equal(written, undefined, `${bad} 报错了却还是写了配置：${JSON.stringify(written)}`)
  }
})

test('报错信息列全三档，别只列两档', async () => {
  await clean()
  const { result } = await setMode('模式 瞎写')
  assert.equal(result.kind, 'error')
  for (const mode of ['safe', 'quick', 'lite']) {
    assert.match(result.text, new RegExp(mode), `报错里没提 ${mode}：${result.text}`)
  }
})

test('/flow-set 不带参数时列出当前模式和改法', async () => {
  await clean()
  const { result } = await setMode('')
  assert.equal(result.kind, 'success')
  assert.match(result.text, /交付模式/u, '总览里要显示当前交付模式')
  assert.match(result.text, /\/flow-set 模式/u, '总览里要给出模式这一条的改法')
})

test('/flow-set 空值仍然报错（不许把模式设成空）', async () => {
  await clean()
  const { result } = await setMode('模式')
  assert.equal(result.kind, 'error')
})

// ── 语言：同一条命令的第二个分支 ────────────────────────
//
// 和模式一样严格：认不出来的值必须报错。静默落成中文比报错更糟——
// 用户以为切成了英文，报告里还是中文，他只会以为这个功能没做。

/** 跑一次 /flow-set，返回 { kind, text } 和磁盘上写下去的配置。 */
async function setLang(raw) {
  const result = await commands.get('flow-set').handler({ rawInput: raw, agent, signal: undefined })
  let written
  try {
    written = JSON.parse((await readFile(overrideFileOf(), 'utf8')).replace(/^\uFEFF/, ''))
  } catch {
    written = undefined
  }
  return { result, written }
}

test('/flow-set 语言 en 会写进配置文件', async () => {
  await clean()
  const { result, written } = await setLang('语言 en')
  assert.equal(result.kind, 'success', `设置失败：${result.text}`)
  assert.equal(written?.locale, 'en')
  // 回执要说清「翻的只是措辞」——用户会关心脚本还读不读得懂。
  assert.match(result.text, /机读|不翻译/u, `回执没交代机读字段不受影响：${result.text}`)
})

test('/flow-set 语言 zh-CN 能切回来', async () => {
  await clean()
  const { result, written } = await setLang('语言 zh-CN')
  assert.equal(result.kind, 'success')
  assert.equal(written?.locale, 'zh-CN')
})

test('语言的常见写法都收：中文 / 英文 / zh / en-US', async () => {
  const cases = { 中文: 'zh-CN', 英文: 'en', zh: 'zh-CN', en: 'en', 'en-US': 'en', 'ZH-CN': 'zh-CN' }
  for (const [input, expected] of Object.entries(cases)) {
    await clean()
    const { result, written } = await setLang(`语言 ${input}`)
    assert.equal(result.kind, 'success', `「${input}」没被认出来：${result.text}`)
    assert.equal(written?.locale, expected, `「${input}」应归一化成 ${expected}`)
  }
})

test('英文键名 lang / locale 也认', async () => {
  for (const key of ['lang', 'locale']) {
    await clean()
    const { result, written } = await setLang(`${key} en`)
    assert.equal(result.kind, 'success', `${key} 没被认出来：${result.text}`)
    assert.equal(written?.locale, 'en')
  }
})

test('★ 认不出来的语言必须报错，不许静默落成中文', async () => {
  await clean()
  for (const bad of ['语言 fr', '语言 日文', '语言 klingon', '语言 zh-CN-en']) {
    const { result, written } = await setLang(bad)
    assert.equal(result.kind, 'error', `${bad} 该报错，实际 ${result.kind}：${result.text}`)
    assert.equal(written, undefined, `${bad} 报错了却还是写了配置：${JSON.stringify(written)}`)
  }
})

test('语言报错信息给出两种合法写法', async () => {
  await clean()
  const { result } = await setLang('语言 瞎写')
  assert.equal(result.kind, 'error')
  assert.match(result.text, /zh-CN/u)
  assert.match(result.text, /en/u)
})

test('/flow-set 总览里带上当前语言和改法', async () => {
  await clean()
  const { result } = await setMode('')
  assert.match(result.text, /语言/u, '总览里要显示当前语言')
  assert.match(result.text, /\/flow-set 语言/u, '总览里要给出语言这一条的改法')
})

// 收尾：临时目录删掉，别留在系统临时目录里
process.on('exit', () => {
  void rm(home, { recursive: true, force: true })
  void rm(cwd, { recursive: true, force: true })
  void writeFile
})
