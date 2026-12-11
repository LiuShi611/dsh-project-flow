/**
 * 判据白名单：strictEval 下代码执行入口一律拒。
 *
 * 现状（修之前实测）：
 *
 *   node -e "process.exit(0)"     non-strict=放行  strict=拒
 *   node -p 1                     non-strict=放行  strict=拒
 *   python -c "print(1)"          non-strict=放行  strict=拒
 *   npm exec evil                 non-strict=拒    strict=拒
 *   pnpm dlx evil                 non-strict=拒    strict=拒
 *
 * 也就是说 `node -e` / `python -c` 这类「直接执行一段代码」的入口，
 * 在非 strict 下是放行的。这是**故意的**：写轻量判据时
 * `node -e "process.exit(0)"` 是最省事的写法，一刀切会把这个插件的基本
 * 用法搞掉。
 *
 * 问题不在「放行」这个决定，在于**说不清**。文档只写了一句
 * 「挡的是手滑不是刻意」，读者会以为这条路只是「没那么严」，
 * 意识不到它等于「用户写的判据命令可以执行任意代码」。
 *
 * 这一套钉两件事：
 *   1. 行为不变：non-strict 放行、strict 拒绝，两种模式分得开
 *   2. 语义说清：`docs/CHECKS.md` 里必须写明「非 strict 下 node -e 等于任意
 *      代码执行，checkStrictEval 是唯一收紧开关」，不能再留那句「挡手滑」
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { LIVE_DIR, sibling } from './paths.mjs'

const mod = await import(pathToFileURL(sibling('checks/command.mjs')).href + `?t=${Date.now()}`)
const { checkDenial, allowedCommandsOf } = mod

const allowed = allowedCommandsOf({})

/** 这条命令在指定模式下会不会被拒。 */
const verdictOf = (cmd, strictEval) => checkDenial(cmd, allowed, { strictEval })

// ── 一、strict 模式下代码执行入口全拒 ──────────────────────

test('strict：node -e / --eval / -p / --print 全部拒', () => {
  for (const cmd of [
    'node -e "process.exit(0)"',
    'node --eval "process.exit(0)"',
    'node -p "1+1"',
    'node --print "1+1"',
    'node --eval=process.exit(0)',
    "node -e 'process.exit(0)'",
  ]) {
    const v = verdictOf(cmd, true)
    assert.equal(v.denied, true, `strict 下 ${cmd} 没被拒`)
  }
})

test('strict：python -c 拒', () => {
  for (const cmd of ['python -c "print(1)"', 'python3 -c "print(1)"', 'python -cprint(1)']) {
    assert.equal(verdictOf(cmd, true).denied, true, `strict 下 ${cmd} 没被拒`)
  }
})

test('strict：包运行器的子命令入口也拒', () => {
  for (const cmd of ['npm exec evil', 'npm x evil', 'pnpm exec evil', 'pnpm dlx evil']) {
    assert.equal(verdictOf(cmd, true).denied, true, `strict 下 ${cmd} 没被拒`)
  }
})

test('strict：loader / require / import 这类注入入口一直拒（不靠开关）', () => {
  for (const cmd of [
    'node -r ./evil.js -v',
    'node --require=./evil.js app.js',
    'node --import=data:text/javascript,1 app.js',
  ]) {
    assert.equal(verdictOf(cmd, false).denied, true, `非 strict 下 ${cmd} 也该拒`)
    assert.equal(verdictOf(cmd, true).denied, true, `strict 下 ${cmd} 也该拒`)
  }
})

// ── 二、非 strict 的模式划分没变（行为不能因为这次改动跑偏）──

test('非 strict：node -e / python -c 照旧放行（写轻量判据的常用写法）', () => {
  for (const cmd of ['node -e "process.exit(0)"', 'node -p "1"', 'python -c "print(1)"']) {
    const v = verdictOf(cmd, false)
    assert.equal(v.denied, false, `非 strict 下 ${cmd} 被误伤了：${v.reason}`)
  }
})

test('非 strict：包运行器照样拒（它们不受 strictEval 管辖）', () => {
  for (const cmd of ['npm exec evil', 'pnpm dlx evil']) {
    const v = verdictOf(cmd, false)
    assert.equal(v.denied, true, `非 strict 下 ${cmd} 居然放行了`)
    assert.match(v.reason, /(再起|解释器|绕过)/u, `理由没说清为什么拒：${v.reason}`)
  }
})

test('两种模式的拒绝理由能区分开：strict 说「严格模式下不允许」', () => {
  const loose = verdictOf('node -e "1"', false)
  const strict = verdictOf('node -e "1"', true)
  assert.equal(loose.denied, false)
  assert.equal(strict.denied, true)
  assert.match(strict.reason, /checkStrictEval/u, `strict 的理由该点名那个开关：${strict.reason}`)
})

// ── 三、文档必须说清这件事 ──────────────────────────────────

test('docs/CHECKS.md 写明「非 strict 下 node -e 等于任意代码执行」', async () => {
  const text = await readFile(join(LIVE_DIR, 'docs', 'CHECKS.md'), 'utf8')
  // 三件事都要说到：这是任意代码执行、checkStrictEval 是唯一开关、非 strict 是默认
  assert.match(text, /任意代码执行/u, 'CHECKS.md 没写「任意代码执行」这件事')
  assert.match(text, /checkStrictEval/u, 'CHECKS.md 没点名 checkStrictEval 是收紧开关')
  assert.match(text, /(默认|非 strict|不开)/u, 'CHECKS.md 没说默认状态是什么')
})

test('docs/CHECKS.md 不再只有「挡的是手滑不是刻意」这种说法', async () => {
  const text = await readFile(join(LIVE_DIR, 'docs', 'CHECKS.md'), 'utf8')
  // 老说法可以留着解释设计取向，但不能是唯一的一句结论
  const hasOldPhrase = /挡的是手滑/u.test(text)
  const hasNewPhrase = /任意代码执行/u.test(text)
  assert.equal(
    hasOldPhrase && !hasNewPhrase,
    false,
    'CHECKS.md 还停在「挡手滑」那套说法上，没写清非 strict 等于任意代码执行',
  )
})

test('docs/KNOWN_ISSUES.md 里那条也说清楚（它现在是唯一提到的地方）', async () => {
  const text = await readFile(join(LIVE_DIR, 'docs', 'KNOWN_ISSUES.md'), 'utf8')
  // 那一条是跨行写的，按段落找而不是按行
  const para = text.split(/\r?\n\s*\r?\n/u).find(p => /判据白名单/u.test(p))
  assert.ok(para !== undefined, 'KNOWN_ISSUES 里那条被删了？')
  assert.match(para, /(任意代码|node -e)/u, `KNOWN_ISSUES 那段还是没说后果：${para}`)
  assert.match(para, /checkStrictEval/u, `KNOWN_ISSUES 那段没点名收紧开关：${para}`)
})
