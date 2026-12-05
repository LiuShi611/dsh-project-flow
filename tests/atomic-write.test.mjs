/**
 * 原子写与配置落盘。
 *
 * 这一套盯三件事：
 *   1. 目标文件里是半截 JSON 时，写入能把它整个覆盖成合法内容
 *   2. rename 失败、退化成直接写并且写成功了，不该再把 rename 的错误抛出来
 *   3. 写完必须回读并 JSON.parse 校验——落盘的不是手里的那份就要报
 *
 * 全程在临时目录里跑，DSH_HOME 指到那儿；绝不碰用户真实的 ~/.dsh。
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { LIVE_DIR } from './paths.mjs'

const home = await mkdtemp(join(tmpdir(), 'pf-atomic-'))
const previousHome = process.env.DSH_HOME
process.env.DSH_HOME = home
after(async () => {
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  await rm(home, { recursive: true, force: true })
})

const mod = await import(pathToFileURL(join(LIVE_DIR, 'index.js')).href)
const { writeFileAtomic, writeOverride, overrideFile } = mod

test('半截 JSON：目标文件是坏的也能整体覆盖成合法内容', async () => {
  await writeOverride({ maxRework: 3 })
  const target = overrideFile()
  assert.ok(target.startsWith(home), `配置没写进临时 home：${target}`)
  // 造一个写了一半的现场：左花括号 + 没闭合的键
  await writeFile(target, '{\n  "maxRework": ', 'utf8')
  await writeOverride({ maxRework: 3 })
  const parsed = JSON.parse(await readFile(target, 'utf8'))
  assert.deepEqual(parsed, { maxRework: 3 })
})

test('rename 失败但不误报：退化写成功就不再抛错，也不留 tmp', async () => {
  const dir = await mkdtemp(join(home, 'rename-'))
  const target = join(dir, 'x.json')
  const deny = async () => {
    const error = new Error('EPERM: operation not permitted, rename')
    error.code = 'EPERM'
    throw error
  }
  await writeFileAtomic(target, 'abc', { rename: deny })
  assert.equal(await readFile(target, 'utf8'), 'abc')
  const left = (await readdir(dir)).filter(name => name.includes('.tmp-'))
  assert.deepEqual(left, [], `留下了临时文件：${left.join(', ')}`)
})

test('rename 与退化写都失败时，抛的是退化的那个错', async () => {
  const dir = await mkdtemp(join(home, 'both-'))
  const target = join(dir, 'y.json')
  const renameBoom = async () => { throw new Error('RENAME_BOOM') }
  // tmp 那一步必须真的写成：失败的是「改名」和「直接覆盖目标」这两步
  const writeBoom = async (path, text, encoding) => {
    if (String(path).includes('.tmp-')) return writeFile(path, text, encoding)
    throw new Error('WRITE_BOOM')
  }
  await assert.rejects(
    () => writeFileAtomic(target, 'abc', { rename: renameBoom, writeFile: writeBoom }),
    /WRITE_BOOM/u,
  )
  const left = (await readdir(dir)).filter(name => name.includes('.tmp-'))
  assert.deepEqual(left, [], `留下了临时文件：${left.join(', ')}`)
})

test('写完回读：正常写入后读回来就是刚落盘的那份', async () => {
  await writeOverride({ aestheticPatterns: 2 })
  const parsed = JSON.parse(await readFile(overrideFile(), 'utf8'))
  assert.equal(parsed.aestheticPatterns, 2)
})

test('写完回读：落盘内容是截断的就必须报，不许假装成功', async () => {
  const target = overrideFile()
  // 注入一个只写前 5 个字符的 writeFile：rename 会成功，但落盘的是半截 JSON
  const truncating = async (path, text) => writeFile(path, String(text).slice(0, 5), 'utf8')
  await assert.rejects(
    () => writeOverride({ maxRework: 7 }, { writeFile: truncating }),
    /回读校验/u,
  )
  // 落盘的确实是被截断的那份，报错不是空穴来风
  assert.equal((await readFile(target, 'utf8')).length, 5)
})

test('读不动就拒绝覆盖：既有配置不能因为读失败被清空', async () => {
  // 先落一份有内容的配置
  await writeOverride({ maxRework: 4, stageTimeoutMs: 3600000 })
  const target = overrideFile()
  const before = await readFile(target, 'utf8')

  // 真去锁文件在 Windows 上不稳，直接注入一个 EACCES 的读：语义一样——
  // 「文件在，但这一刻读不到」。
  const denyRead = async () => {
    const error = new Error('EACCES: permission denied, open')
    error.code = 'EACCES'
    throw error
  }
  await assert.rejects(
    () => writeOverride({ maxRework: 9 }, { readFile: denyRead }),
    /拒绝覆盖/u,
  )
  // 关键断言：一个字都没动。以前这里会变成 {"maxRework":9}，别的键全没
  assert.equal(await readFile(target, 'utf8'), before)
})

test('文件还没建出来（ENOENT）是正常情况，不该被当成读不动', async () => {
  // 第一次写配置时文件本来就不存在。那条降级路径必须还留着，
  // 否则装上插件后第一次 /flow-set 就会报「拒绝覆盖」。
  // 这里只让第一次读抛 ENOENT，回读那一步走真的 readFile。
  let calls = 0
  const firstMissing = async (path, encoding) => {
    calls += 1
    if (calls === 1) {
      const error = new Error('ENOENT: no such file or directory')
      error.code = 'ENOENT'
      throw error
    }
    return readFile(path, encoding)
  }
  const written = await writeOverride({ maxRework: 2 }, { readFile: firstMissing })
  assert.deepEqual(written.value, { maxRework: 2 })
  assert.deepEqual(JSON.parse(await readFile(overrideFile(), 'utf8')), { maxRework: 2 })
})