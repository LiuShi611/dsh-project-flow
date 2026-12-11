/**
 * 可选宿主服务：读不到就该当「没有」，不能把整轮跑崩。
 *
 * 2026-12-09 的 AB-150 三轮实验第一轮跑到规划段就没了，日志只留一行
 * `异常退出：cannot get property "usage" without inject`。根因是 pipeline 里
 * 用 `ctx?.usage` 探「宿主报没报真账」——`ctx` 是 Cordis 的代理，没在 inject
 * 里声明过的服务名一取就抛，`?.` 挡不住。
 *
 * 这套测试钉两件事：
 *  1. 真的代理上取一次就能抛，`?.` 确实拦不住（证明这类 bug 会复发）
 *  2. `optionalOf` 在这种代理上返回 undefined，不抛
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { sibling } from './paths.mjs'

const { optionalOf } = await import(pathToFileURL(sibling('runner/pipeline.mjs')).href + `?t=${Date.now()}`)

/** Cordis 代理的最小复现：取没声明过的服务名就抛，和 @deepseek-ai/cordis 一致。 */
function proxyLikeCordis(declared) {
  return new Proxy(
    {},
    {
      get: (target, prop) => {
        if (typeof prop === 'symbol') return target[prop]
        if (!declared.has(prop)) throw new Error(`cannot get property "${String(prop)}" without inject`)
        return target[prop]
      },
    },
  )
}

test('代理上直接取可选服务会抛，`?.` 也挡不住', () => {
  const ctx = proxyLikeCordis(new Set(['tools']))
  assert.throws(() => ctx?.usage, /without inject/u, '这条是背景：真代理就是这么抛的')
})

test('optionalOf 在会抛的代理上返回 undefined，不抛', () => {
  const ctx = proxyLikeCordis(new Set(['tools']))
  assert.equal(optionalOf(ctx, 'usage'), undefined)
  assert.equal(optionalOf(ctx, 'host'), undefined)
})

test('服务真存在时 optionalOf 原样返回，不吞掉它', () => {
  const usage = () => ({ turns: 3 })
  const ctx = proxyLikeCordis(new Set(['usage']))
  ctx.usage = usage
  assert.equal(optionalOf(ctx, 'usage'), usage)
})

test('ctx 是 null / undefined 时 optionalOf 也不抛', () => {
  assert.equal(optionalOf(null, 'usage'), undefined)
  assert.equal(optionalOf(undefined, 'host'), undefined)
})

test('普通对象上有没有这个字段都对', () => {
  // Codex CLI 那条路给的是普通对象，不是代理
  const ctx = { host: { name: 'codex' }, usage: () => ({ turns: 1 }) }
  assert.equal(optionalOf(ctx, 'host').name, 'codex')
  assert.equal(typeof optionalOf(ctx, 'usage'), 'function')
  assert.equal(optionalOf(ctx, 'nothing'), undefined)
})

test('pipeline 里不再有 `ctx?.usage` / `ctx?.host` 这种探法', async () => {
  // 源码文本断言：这条 bug 修回来一次就够了，别再写回去。
  const { readFile } = await import('node:fs/promises')
  const text = await readFile(new URL('../runner/pipeline.mjs', import.meta.url), 'utf8')
  assert.equal(/ctx\?\.usage/u.test(text), false, "`ctx?.usage` 会抛，改用 optionalOf(ctx, 'usage')")
  assert.equal(/ctx\?\.host/u.test(text), false, "`ctx?.host` 会抛，改用 optionalOf(ctx, 'host')")
})
