/**
 * 工作流目录的自动创建。
 *
 * 用户报的两件事都在这里钉住：
 *   1. 「装上之后没法自动建工作流」——建不出来时以前静默退回，什么都不说；
 *   2. 「默认不要在此盘」——默认工作区在 C 盘，工作流不该建在系统盘上。
 *
 * 凡是会真建目录的用例，都用显式 flowRoot 指到临时目录，绝不按平台规则
 * 往真实磁盘上写东西。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { LIVE_DIR } from './paths.mjs'

const mod = await import(pathToFileURL(join(LIVE_DIR, 'index.js')).href + `?t=${Date.now()}`)
const { ensureFlowRoot, flowRootOf, insideFlow, flowModeOf, onSystemDrive, pickDataDrive } = mod

const settingsOf = over => ({
  flowRoot: '',
  // 和插件默认值对齐：不写 flowGate 就是 off。
  flowGate: 'off',
  autoCreateFlowDir: true,
  ...over,
})

/** 指到临时目录里，避免测试按平台规则往真实盘上写。strict 下才有「建了再进」。 */
const sandbox = dir => settingsOf({ flowRoot: join(dir, '工作流'), flowGate: 'strict' })

const withTemp = async fn => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-flow-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('默认是 off 门控 + 自动建目录', () => {
  assert.equal(flowModeOf({}), 'off', 'flowGate 不写就是 off，装上即可用')
  assert.equal(flowModeOf({ flowGate: 'off' }), 'off')
  assert.equal(flowModeOf({ flowGate: 'auto' }), 'auto', 'auto 是合法值，不该被归一掉')
  assert.equal(flowModeOf({ flowGate: 'strict' }), 'strict')
  assert.equal(flowModeOf({ flowGate: '瞎写' }), 'off', '认不出来的一律按 off，别悄悄把门关上')
})

test('默认 off：普通目录也能开，且不凭空建目录', () =>
  withTemp(async dir => {
    assert.equal(insideFlow(dir, settingsOf()), true, '默认不设目录边界')
    const ensured = await ensureFlowRoot(dir, settingsOf())
    assert.equal(ensured.created, false, '默认模式不该凭空造目录')
    assert.equal(ensured.root, dir, '工作目录就是当前目录')
  }))

test('strict 下普通目录不在工作流里', () =>
  withTemp(async dir => {
    assert.equal(insideFlow(dir, settingsOf({ flowGate: 'strict' })), false)
  }))

test('strict 下名字叫「工作流」的目录算在里面', () =>
  withTemp(async dir => {
    const flow = join(dir, '工作流')
    await mkdir(flow, { recursive: true })
    assert.equal(insideFlow(flow, settingsOf({ flowGate: 'strict' })), true)
  }))

test('strict 下工作流下面的子目录也算在里面', () =>
  withTemp(async dir => {
    const sub = join(dir, '工作流', '某个项目')
    await mkdir(sub, { recursive: true })
    assert.equal(insideFlow(sub, settingsOf({ flowGate: 'strict' })), true)
  }))

test('门控 off 时哪儿都能开，也不建目录', () =>
  withTemp(async dir => {
    const off = settingsOf({ flowGate: 'off' })
    assert.equal(insideFlow(dir, off), true, 'off 模式不设边界')
    const ensured = await ensureFlowRoot(dir, off)
    assert.equal(ensured.created, false, 'off 模式不该凭空造目录')
  }))

test('普通的目录里开工，会把「工作流」建出来', () =>
  withTemp(async dir => {
    assert.equal(existsSync(join(dir, '工作流')), false)
    const ensured = await ensureFlowRoot(dir, sandbox(dir))
    assert.equal(ensured.created, true, '应该建了')
    assert.equal(ensured.root, join(dir, '工作流'))
    assert.equal(ensured.moved, true)
    assert.equal(existsSync(join(dir, '工作流')), true, '目录真的在磁盘上')
  }))

test('建完之后 insideFlow 认这个新目录', () =>
  withTemp(async dir => {
    // 只在 strict 下才有「建出来再进门」这回事：off 不设边界，建不建都放行。
    const ensured = await ensureFlowRoot(dir, { ...sandbox(dir), flowGate: 'strict' })
    assert.equal(
      insideFlow(ensured.root, { flowGate: 'strict' }),
      true,
      '建完还认不出来的话，接下来的门控会立刻把刚建的目录拒掉',
    )
  }))

test('已经在工作流里就不再建，也不挪', () =>
  withTemp(async dir => {
    const flow = join(dir, '工作流')
    await mkdir(flow, { recursive: true })
    const ensured = await ensureFlowRoot(flow, { ...sandbox(dir), flowGate: 'strict' })
    assert.equal(ensured.created, false)
    assert.equal(ensured.moved, false)
    assert.equal(ensured.root, flow)
  }))

test('重复调用不会建出第二层', () =>
  withTemp(async dir => {
    await ensureFlowRoot(dir, sandbox(dir))
    const again = await ensureFlowRoot(dir, sandbox(dir))
    assert.equal(again.created, false, '第二次不该再报「新建了」')
    assert.equal(existsSync(join(dir, '工作流', '工作流')), false, '不该套娃')
  }))

test('建不出来要说清，不能静默退回', () =>
  withTemp(async dir => {
    // 拿一个已经存在的「文件」当目录用，mkdir 必失败。
    const blocker = join(dir, '被占住的名字')
    await writeFile(blocker, 'x', 'utf8')

    // 必须 strict 才会走到「建」这一步：off 压根不建目录，也就无从失败。
    const ensured = await ensureFlowRoot(dir, {
      flowRoot: join(blocker, '工作流'),
      flowGate: 'strict',
      autoCreateFlowDir: true,
    })

    assert.equal(ensured.created, false)
    assert.equal(ensured.root, dir, '失败时退回原目录')
    assert.ok(
      typeof ensured.error === 'string' && ensured.error !== '',
      '必须带上错误原因——以前这里什么都不说，用户只看到「不在工作流目录里」',
    )
    assert.equal(ensured.attempted, join(blocker, '工作流'), '还要说清试的是哪个路径')
  }))

// ── 默认不往系统盘上建 ──────────────────────────────────

test('系统盘判定：C 盘算，D 盘不算', () => {
  if (process.platform !== 'win32') return
  assert.equal(onSystemDrive('C:\\Users\\x'), true)
  assert.equal(onSystemDrive('c:/users/x'), true, '大小写和斜杠都要归一')
  assert.equal(onSystemDrive('D:\\work'), false)
})

test('cwd 在系统盘上时，根挪到别的盘', () => {
  if (process.platform !== 'win32') return
  const data = pickDataDrive()
  if (data === undefined) return // 单盘机器，没得挪，跳过
  const root = flowRootOf('C:\\Users\\someone\\default-workspace', settingsOf())
  assert.equal(onSystemDrive(root), false, `根不该落在系统盘上，实际 ${root}`)
  assert.ok(root.startsWith(data), `应该挪到 ${data}，实际 ${root}`)
})

test('cwd 本来就在别的盘上，就在它下面建', () => {
  if (process.platform !== 'win32') return
  const data = pickDataDrive()
  if (data === undefined) return
  const root = flowRootOf(`${data}\\myproj`, settingsOf())
  assert.equal(root, join(`${data}\\myproj`, '工作流'))
})

test('配了 flowRoot 就听配置的，不管在哪个盘', () => {
  // 「哪个盘」是 Windows 的说法；Linux 上对应的是「和 cwd 不在同一棵树」。
  // 验的语义一样：配了绝对路径就以它为准，不再按 cwd 推算。
  const cwd = process.platform === 'win32' ? 'C:\\whatever' : '/srv/whatever'
  const root = process.platform === 'win32' ? 'C:\\我就要这里' : '/srv/我就要这里'
  assert.equal(flowRootOf(cwd, settingsOf({ flowRoot: root })), join(root))
})

test('flowRootOf 不配且不是系统盘，就是 cwd 下的「工作流」', () => {
  if (process.platform !== 'win32') return
  const data = pickDataDrive()
  if (data === undefined) return
  assert.equal(flowRootOf(`${data}\\demo`, settingsOf()), join(`${data}\\demo`, '工作流'))
})
