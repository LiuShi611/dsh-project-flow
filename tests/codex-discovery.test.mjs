/**
 * codex 可执行文件的自动发现。
 *
 * 这块错起来特别安静：找到的是旧那个 build，功能就是没生效，没有任何报错。
 * 早先是 `found[found.length - 1]`——把目录枚举顺序当版本顺序用，Windows 上
 * 那个顺序既不是字母序也不是时间序，纯看文件系统心情。
 *
 * 这里用假目录树把每一层都钉死，不碰真机上的 codex。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { sibling } from './paths.mjs'

const { findCodexBinary, newestCandidate } = await import(
  pathToFileURL(sibling('host/codex.mjs')).href + `?t=${Date.now()}`
)

const BIN_NAME = process.platform === 'win32' ? 'codex.exe' : 'codex'

async function scratch(fn) {
  const root = await mkdtemp(join(tmpdir(), 'pf-codex-find-'))
  try {
    await fn(root)
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 })
  }
}

/** 造一个假 codex，mtime 往前挪 seconds 秒，用来排出「谁更新」。 */
async function touch(path, ageSeconds) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, '')
  const when = new Date(Date.now() - ageSeconds * 1000)
  await utimes(path, when, when)
  return path
}

/**
 * 干净的 env。
 *
 * PATH 一定要清空：本机真装着 codex，留着 PATH 的话每一条都会先命中它，
 * 测试就变成「验证本机装没装 codex」，跟被测逻辑没关系了。
 */
function envOf(root, extra = {}) {
  return {
    USERPROFILE: root,
    HOME: root,
    LOCALAPPDATA: join(root, 'AppData', 'Local'),
    PATH: '',
    ...extra,
  }
}

/**
 * 「已知安装目录」在哪个位置。
 *
 * 两套布局，验的是同一件事（在这类目录下怎么挑）：
 *   Windows 桌面版  %LOCALAPPDATA%\OpenAI\Codex\bin\<build>\codex.exe
 *   macOS / Linux   ~/.codex/bin
 *
 * 以前这里写死 Windows 那套，于是 Linux 上这几条必然找不到——不是代码表里
 * 不认，是样本放错了地方。
 */
function desktopBase(root) {
  return process.platform === 'win32'
    ? join(root, 'AppData', 'Local', 'OpenAI', 'Codex', 'bin')
    : join(root, '.codex', 'bin')
}

test('已知目录里有多个 build：取 mtime 最新的那个', async () => {
  await scratch(async root => {
    const base = desktopBase(root)
    await touch(join(base, 'oldbuild', BIN_NAME), 3600)
    const newest = await touch(join(base, 'newbuild', BIN_NAME), 60)
    assert.equal(findCodexBinary(envOf(root)), newest)
  })
})

test('目录名带版本号时按版本号比，不是按字符串也不是按时间', async () => {
  await scratch(async root => {
    const base = desktopBase(root)
    // 1.9.0 更新（mtime 更近），但 1.10.0 版本更高。
    // 按字符串比 '1.9.0' > '1.10.0'，按时间比也是 1.9.0 赢——两条错路都在这儿。
    await touch(join(base, '1.9.0', BIN_NAME), 10)
    const higher = await touch(join(base, '1.10.0', BIN_NAME), 3600)
    assert.equal(findCodexBinary(envOf(root)), higher)
  })
})

test('CODEX_CLI_PATH 指哪打哪，压过 PATH 和 AppData', async () => {
  await scratch(async root => {
    const explicit = await touch(join(root, 'my-codex', BIN_NAME), 7200)
    await touch(join(desktopBase(root), '9.9.9', BIN_NAME), 0)
    await touch(join(root, 'npm-bin', BIN_NAME), 0)
    const env = envOf(root, { CODEX_CLI_PATH: explicit, PATH: join(root, 'npm-bin') })
    assert.equal(findCodexBinary(env), explicit)
  })
})

test('CODEX_CLI_PATH 指到不存在的文件，当没配，继续往下找', async () => {
  await scratch(async root => {
    const fallback = await touch(join(desktopBase(root), '2.0.0', BIN_NAME), 0)
    const env = envOf(root, { CODEX_CLI_PATH: join(root, 'nope', BIN_NAME) })
    assert.equal(findCodexBinary(env), fallback)
  })
})

test('PATH 上的 codex 优先于 AppData 里那份', async () => {
  await scratch(async root => {
    const onPath = await touch(join(root, 'npm-bin', BIN_NAME), 7200)
    await touch(join(desktopBase(root), '9.9.9', BIN_NAME), 0)
    const env = envOf(root, {
      PATH: [join(root, 'somewhere'), join(root, 'npm-bin')].join(process.platform === 'win32' ? ';' : ':'),
    })
    assert.equal(findCodexBinary(env), onPath)
  })
})

test('哪儿都没有就给空串，不抛', async () => {
  await scratch(async root => {
    assert.equal(findCodexBinary(envOf(root)), '')
  })
})

// ── 排序本身 ────────────────────────────────────────────

test('newestCandidate：空数组给空串', () => {
  assert.equal(newestCandidate([]), '')
})

test('newestCandidate：有版本号的压过没版本号的', () => {
  // build 目录是 hash 的时候 mtime 才可信；一旦有一个能读出真实版本，
  // 那个版本是明确信息，比时间可靠。
  const picked = newestCandidate([
    { path: 'hash', name: '45e749ac65b97f3a', mtimeMs: 9e12 },
    { path: 'versioned', name: '1.0.0', mtimeMs: 1 },
  ])
  assert.equal(picked, 'versioned')
})

test('newestCandidate：都没有版本号时按 mtime 降序', () => {
  const picked = newestCandidate([
    { path: 'a', name: 'alpha', mtimeMs: 100 },
    { path: 'b', name: 'beta', mtimeMs: 300 },
    { path: 'c', name: 'gamma', mtimeMs: 200 },
  ])
  assert.equal(picked, 'b')
})

test('newestCandidate：版本号相同再看 mtime', () => {
  const picked = newestCandidate([
    { path: 'a', name: '2.0.0', mtimeMs: 100 },
    { path: 'b', name: '2.0.0', mtimeMs: 900 },
  ])
  assert.equal(picked, 'b')
})
