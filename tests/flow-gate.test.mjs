/**
 * 工作流目录这道门：判据对不对。
 *
 * 这不是权限，是给用户的一道分界线——重要的活丢进「工作流」，普通的照常做。
 * 所以判错的两种后果都要防：
 *   1. 该放的放不进去（工作流里开不了工）→ 这道门变成墙
 *   2. 不该放的地方放进去（普通目录也能跑）→ 这道门形同虚设
 *
 * 从落盘的 index.js 里切出流式函数跑，不验复刻版。
 */
import { readFile, writeFile, unlink, mkdtemp, stat, mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { TRIAL, requireTarget } from './paths.mjs'

const src = await readFile(requireTarget(), 'utf8')
const lines = src.split(/\r?\n/u)

function sliceTopLevel(startLine) {
  const out = []
  for (let i = startLine; i < lines.length; i += 1) {
    out.push(lines[i])
    if (i > startLine && /^\}/u.test(lines[i])) break
  }
  return out.join('\n')
}

function findLine(re) {
  const i = lines.findIndex(line => re.test(line))
  if (i === -1) throw new Error(`找不到 ${re}`)
  return i
}

const mod = [
  "import { join, isAbsolute, resolve, relative, sep } from 'node:path'",
  "import { mkdir } from 'node:fs/promises'",
  "import { existsSync } from 'node:fs'",
  lines[findLine(/^const FLOW_DIR_NAME = /u)],
  lines[findLine(/^const FLOW_GATE_MODES = /u)],
  // flowRootOf 现在依赖这两个：一个判「是不是系统盘」，一个挑「该挪到哪个盘」。
  // 不切进来就是 ReferenceError。
  sliceTopLevel(findLine(/^(?:export )?function onSystemDrive\(/u)),
  sliceTopLevel(findLine(/^(?:export )?function pickDataDrive\(/u)),
  sliceTopLevel(findLine(/^(?:export )?function flowModeOf\(/u)),
  sliceTopLevel(findLine(/^(?:export )?function flowRootOf\(/u)),
  // flowGateMessage 现在依赖这两个：一个判断「配置里写死了没」，
  // 一个算出「真正该去的那一层」。不切进来就是 ReferenceError。
  sliceTopLevel(findLine(/^(?:export )?function flowRootConfigured\(/u)),
  sliceTopLevel(findLine(/^(?:export )?function flowRootTargetOf\(/u)),
  sliceTopLevel(findLine(/^(?:export )?function insideFlow\(/u)),
  sliceTopLevel(findLine(/^(?:export )?function flowGateMessage\(/u)),
  sliceTopLevel(findLine(/^(?:export )?async function ensureFlowRoot\(/u)),
  'export { FLOW_DIR_NAME, FLOW_GATE_MODES, flowModeOf, flowRootOf, flowRootConfigured, flowRootTargetOf, insideFlow, flowGateMessage, ensureFlowRoot }',
].join('\n\n')
  // 切出来的函数有些带 `export` 前缀（它们要导出给别的测试用），再统一导出
  // 一次就会撞成 Duplicate export。先剥掉函数上的那种，`export {` 那行留着当地唯一出口。
  .replace(/^export (?!\{)/gmu, '')

const tmp = join(TRIAL, '_gate_extracted.mjs')
// 这个目录在一次干净的包里还不存在（开发工作区里是跑别的套件时建出来的）。
// 依赖「上一个测试顺手建了它」是最容易在别人机器上崩的一类写法。
await mkdir(TRIAL, { recursive: true })
await writeFile(tmp, mod, 'utf8')
const { insideFlow, flowRootOf, flowGateMessage, flowModeOf, ensureFlowRoot, FLOW_DIR_NAME } = await import(pathToFileURL(tmp).href)

const results = []
const pending = []
const check = (label, fn) => { pending.push({ label, fn }) }

const runChecks = async () => {
  for (const item of pending) {
    let ok = false
    let detail = ''
    try {
      const out = await item.fn()
      ok = out === true || (out && out.ok === true)
      detail = out && out.detail ? String(out.detail) : ''
    } catch (error) {
      ok = false
      detail = error.message
    }
    results.push({ label: item.label, ok, detail })
  }
}

const NONE = {}
/** 默认就是 off：装上即用，不在目录上设门槛。 */
const OFF = { flowGate: 'off' }
/** strict：主动要那道边界时才有。 */
const STRICT = { flowGate: 'strict' }

// ── 默认（off）：不设目录门槛 ───────────────────────────

check('默认就是 off：普通目录也放行', () => (
  flowModeOf({}) === 'off' && insideFlow('C:\\work', NONE) === true
))
check('默认 off 下，任何别的地方都能开', () => (
  insideFlow('C:\\随便一个地方', NONE) === true
))
check('auto 是合法值，同样不拦', () => (
  flowModeOf({ flowGate: 'auto' }) === 'auto' && insideFlow('C:\\work', { flowGate: 'auto' }) === true
))

// ── strict：只认工作流目录 ──────────────────────────────

check('strict：普通目录不放行', () => (
  insideFlow('C:\\work', STRICT) === false
))
check('strict：工作流目录本身可以开', () => (
  insideFlow(`C:\\work\\${FLOW_DIR_NAME}`, STRICT) === true
))
check('strict：工作流下面的子目录也可以', () => (
  insideFlow(`C:\\work\\${FLOW_DIR_NAME}\\api`, STRICT) === true
))
check('strict：名字只是前缀的一部分不算（工作流备份 不是 工作流）', () => (
  insideFlow(`C:\\work\\${FLOW_DIR_NAME}备份`, STRICT) === false
))
check('strict：路径里任何一层叫工作流都算', () => (
  insideFlow(`C:/work/${FLOW_DIR_NAME}/很深的/子目录`, STRICT) === true
))
check('strict：正斜杠反斜杠都认', () => (
  insideFlow(`C:/work/${FLOW_DIR_NAME}`, STRICT) === true
  && insideFlow(`C:\\work\\${FLOW_DIR_NAME}`, STRICT) === true
))

// ── off：明确表示不要这道门 ─────────────────────────────

check('off 模式任何目录都能开', () => (
  insideFlow('C:\\随便一个地方', OFF) === true
))
check('写错的模式值退到 off，不会意外把门关上', () => (
  flowModeOf({ flowGate: '瞎写' }) === 'off' && insideFlow('C:\\work', { flowGate: '瞎写' }) === true
))

// ── 自动建目录：这一版新增的那一步 ──────────────────────

check('已在工作流目录里时不建、也不改目录', async () => {
  const ensured = await ensureFlowRoot(`C:\\work\\${FLOW_DIR_NAME}`, NONE)
  return { ok: ensured.created === false && ensured.moved === false, detail: JSON.stringify(ensured) }
})

check('普通目录里会自动把工作流建出来，并把工作目录指过去', async () => {
  const base = await mkdtemp(join(tmpdir(), 'pf-ensure-'))
  // 显式把 flowRoot 指到临时目录里：不配的话，cwd 落在系统盘时根会被挪到
  // 别的盘（那是有意的），这条断言就跟平台无关了。
  const ensured = await ensureFlowRoot(base, { flowRoot: join(base, FLOW_DIR_NAME), flowGate: 'strict' })
  const exists = await stat(ensured.root).then(info => info.isDirectory()).catch(() => false)
  return {
    ok: ensured.created === true
      && ensured.moved === true
      && ensured.root === join(base, FLOW_DIR_NAME)
      && exists,
    detail: `${ensured.root} created=${ensured.created}`,
  }
})

check('建过一次之后不会重复报「新建」', async () => {
  const base = await mkdtemp(join(tmpdir(), 'pf-ensure2-'))
  const settings = { flowRoot: join(base, FLOW_DIR_NAME), flowGate: 'strict' }
  await ensureFlowRoot(base, settings)
  // 第二次从同一个 base 出发：目录已存在，但 base 本身仍不在工作流里，
  // 所以还是会把它指过去——只是这一步不该再算「新建」
  const again = await ensureFlowRoot(base, settings)
  return {
    ok: again.root === join(base, FLOW_DIR_NAME) && again.created === false,
    detail: JSON.stringify(again),
  }
})

check('配了绝对 flowRoot 时按配置建，不看名字', async () => {
  const base = await mkdtemp(join(tmpdir(), 'pf-ensure3-'))
  const target = join(base, '我的活')
  const ensured = await ensureFlowRoot(base, { flowRoot: target, flowGate: 'strict' })
  return { ok: ensured.root === target && ensured.created === true, detail: ensured.root }
})

// ── 配了绝对路径：只在 strict 下认子树 ──────────────────

const ROOT = 'C:\\Users\\ASUS\\流向'
check('strict + flowRoot 绝对路径：根可以开', () =>
  insideFlow(ROOT, { flowRoot: ROOT, flowGate: 'strict' }) === true)
check('strict + flowRoot 绝对路径：子目录可以开', () =>
  insideFlow(`${ROOT}\\proj`, { flowRoot: ROOT, flowGate: 'strict' }) === true)
check('strict + flowRoot 绝对路径：外面不行', () =>
  insideFlow('C:\\Users\\ASUS\\别处', { flowRoot: ROOT, flowGate: 'strict' }) === false)
check('strict + flowRoot 绝对路径：不再看名字（叫工作流也不认）', () =>
  insideFlow(`C:\\work\\${FLOW_DIR_NAME}`, { flowRoot: ROOT, flowGate: 'strict' }) === false)
check('flowRoot 尾随反斜杠不影响', () =>
  insideFlow(`${ROOT}\\proj`, { flowRoot: `${ROOT}\\`, flowGate: 'strict' }) === true)
// 配了绝对路径不再顺带把门关死：默认 off 时，别处也能先试试。
check('默认 off 时配了 flowRoot 也不拦别处', () =>
  insideFlow('C:\\别的目录', { flowRoot: ROOT }) === true)

// ── 配了个名字：还是认名字 ──────────────────────────────

check('flowRoot 填名字：strict 下按名字认', () => (
  insideFlow('C:\\work\\我的活\\a', { flowRoot: '我的活', flowGate: 'strict' }) === true
  && insideFlow(`C:\\work\\${FLOW_DIR_NAME}`, { flowRoot: '我的活', flowGate: 'strict' }) === false
))

// ── 提示语要给对的地方 ──────────────────────────────────

check('被拦住时给出该去的目录，并说明目录会自动建', () => {
  const text = flowGateMessage('C:\\work', STRICT)
  // 目标目录不再固定是 `<cwd>\工作流`：cwd 落在系统盘时会被挪到别的盘。
  // 所以拿 flowRootOf 算出来的那个来比，别写死。
  const target = flowRootOf('C:\\work', STRICT)
  return {
    ok: text.includes(target)
      && /不用你自己建/u.test(text)
      && /自动建|会把这个目录建出来/u.test(text)
      && /flow-set 门控 off/u.test(text),
    detail: text.slice(0, 260),
  }
})

check('配了 flowRoot 时提示语指向配置的位置', () => {
  const text = flowGateMessage('C:\\work', { flowRoot: ROOT, flowGate: 'strict' })
  return { ok: text.includes(ROOT), detail: text.slice(0, 160) }
})

await runChecks()

let failed = 0
for (const r of results) {
  console.log(`${r.ok ? '✔' : '✖'} ${r.label}${r.ok || r.detail === '' ? '' : `\n   → ${r.detail}`}`)
  if (!r.ok) failed += 1
}
console.log(`\n${results.length - failed}/${results.length} 通过`)
await unlink(tmp).catch(() => {})
process.exit(failed === 0 ? 0 : 1)