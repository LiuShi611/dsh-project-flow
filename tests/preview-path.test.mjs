/**
 * 质检读预览图的路径，必须和提示词让子会话写入的路径是同一个。
 *
 * 真踩过：提示词说「导出到 preview/」，子会话照做，40 张图躺在程序目录下；
 * 而 previewImageParts 读的是 .project-flow/<项目>/ —— 那里只有 snap.git。
 * 结果质检每次都判「没有预览图」→ FAIL → 返工，白烧好几轮。
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, writeFile, rm, mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'

process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'pf-preview-home-'))
const LIVE = 'C:/Users/ASUS/.dsh/profiles/desktop/node_modules/dsh-project-flow/index.js'
const mod = await import(pathToFileURL(LIVE).href + `?t=${Date.now()}`)

// 读图只看扩展名，不校验内容，所以给个合法 PNG 头就够了
const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6300010000050001' +
  '0d0a2db40000000049454e44ae426082',
  'hex',
)

let cwd

before(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'pf-preview-'))
})

after(async () => {
  await rm(cwd, { recursive: true, force: true }).catch(() => {})
})

test('★ 读的是 cwd/preview —— 提示词让子会话写的地方', async () => {
  await mkdir(join(cwd, 'preview'), { recursive: true })
  await writeFile(join(cwd, 'preview', 'p01.png'), PNG)
  await writeFile(join(cwd, 'preview', 'p02.png'), PNG)
  // 状态目录也造一个空壳，证明不会误读那边
  await mkdir(join(cwd, '.project-flow', 'demo'), { recursive: true })

  const got = await mod.previewImageParts(cwd, 'demo')
  assert.equal(got.parts.length, 2, `应该读到 2 张，实际：${got.note}`)
  assert.ok(got.note.includes('喂了 2 张'), got.note)
})

test('两种位置都认：图放在状态目录下也能读到', async () => {
  const other = await mkdtemp(join(tmpdir(), 'pf-preview2-'))
  try {
    await mkdir(join(other, '.project-flow', 'demo', 'preview'), { recursive: true })
    await writeFile(join(other, '.project-flow', 'demo', 'preview', 'p01.png'), PNG)
    const got = await mod.previewImageParts(other, 'demo')
    assert.equal(got.parts.length, 1, got.note)
  } finally {
    await rm(other, { recursive: true, force: true }).catch(() => {})
  }
})

test('真没有图时如实说，不编', async () => {
  const empty = await mkdtemp(join(tmpdir(), 'pf-preview3-'))
  try {
    const got = await mod.previewImageParts(empty, 'demo')
    assert.equal(got.parts.length, 0)
    assert.equal(got.note, '没有预览图')
  } finally {
    await rm(empty, { recursive: true, force: true }).catch(() => {})
  }
})