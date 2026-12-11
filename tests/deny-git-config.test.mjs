/**
 * 判据白名单：git config 子命令形式的危险配置必须和 `git -c` 同等对待。
 *
 * 为什么要单独一套：
 *
 * 白名单只认命令名（`git`），所以真正的门在 `checkCodeEscape` 里——它盯着
 * 「有没有把外部命令挂到 git 上」这件事。可它只认 `-c key=value`、
 * `--config-env`、`--upload-pack` 三种写法，`git config <key> <value>` 这个
 * 子命令形式完全没管。
 *
 * 实测基线（修之前，同一台机器同一次跑）：
 *
 *   git config --global core.pager "x"        → denied:false
 *   git config --global core.hooksPath evil   → denied:false
 *   git config core.fsmonitor evil            → denied:false
 *   git config --global alias.x "!evil"       → denied:false
 *   git -ccore.pager=x log                    → denied:true
 *
 * 子命令那四条和 `-c` 那条改的是同一份配置、能达到同一个效果（`core.pager`
 * 指向一个程序，git 一打日志就执行它；`core.hooksPath` 更直接——改掉钩子
 * 目录之后，下一次 `git commit` 就会跑攻击者放进去的钩子脚本）。
 * 一条拦一条放，这个不一致本身就是洞。
 *
 * 这里钉的是「形式一致」，不是某几个键的清单：凡是 `git -c` 会拦的键，
 * 换成 `git config` 写法也必须拦。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { sibling } from './paths.mjs'

const mod = await import(pathToFileURL(sibling('checks/command.mjs')).href + `?t=${Date.now()}`)
const { checkDenial, allowedCommandsOf } = mod

const allowed = allowedCommandsOf({})

/** 判断一条命令有没有被拒。 */
const denied = cmd => checkDenial(cmd, allowed).denied === true

// ── 一、危险键：子命令写法必须和 -c 写法一样被拒 ──────────────

test('git config 子命令：core.pager / core.hooksPath / core.fsmonitor / core.sshCommand 都要拒', () => {
  for (const key of ['core.pager', 'core.hooksPath', 'core.fsmonitor', 'core.sshCommand', 'core.askpass']) {
    const viaFlag = `git -c ${key}=evil log`
    assert.equal(denied(viaFlag), true, `对照组失效：${viaFlag} 居然没被拒`)
    const viaSubcommand = `git config --global ${key} evil`
    assert.equal(denied(viaSubcommand), true, `${viaSubcommand} 没被拒——它和 ${viaFlag} 改的是同一份配置`)
  }
})

test('git config 子命令：alias.* 也要拒（alias 能挂 shell 命令）', () => {
  assert.equal(denied('git config --global alias.x "!evil"'), true)
  assert.equal(denied('git config alias.st status'), true)
})

test('git config 子命令：diff.external / credential.helper / filter.* 也要拒', () => {
  for (const cmd of [
    'git config diff.external evil',
    'git config credential.helper evil',
    'git config filter.lfs.clean evil',
    'git config --local core.pager evil',
    'git config --system core.hooksPath evil',
  ]) {
    assert.equal(denied(cmd), true, `${cmd} 没被拒`)
  }
})

// ── 二、写法变体：键值拆成两个参数、key=value、带选项 ──────────

test('git config 子命令：各种写法都要认出来', () => {
  for (const cmd of [
    'git config core.pager evil',
    'git config core.pager=evil',
    'git config --global core.pager evil',
    'git config --global core.pager=evil',
    'git config --replace-all core.pager evil',
  ]) {
    assert.equal(denied(cmd), true, `${cmd} 没被拒`)
  }
})

// ── 三、正常用法不受影响（不能为了堵洞把所有 git config 都杀了）──

test('git config 子命令：无害的键照旧放行', () => {
  for (const cmd of [
    'git config --global user.name "someone"',
    'git config --global user.email a@b.c',
    'git config --list',
    'git config --get user.name',
    'git config core.autocrlf false',
    'git config --global color.ui auto',
  ]) {
    const verdict = checkDenial(cmd, allowed)
    assert.equal(verdict.denied, false, `${cmd} 被误伤了：${verdict.reason}`)
  }
})

test('git 的非 config 子命令不受影响', () => {
  for (const cmd of ['git status', 'git log --oneline -3', 'git diff HEAD', 'git rev-parse HEAD']) {
    assert.equal(checkDenial(cmd, allowed).denied, false, `${cmd} 被误伤`)
  }
})

// ── 四、没有子命令参数的裸 config 也是读，别误伤 ──────────────

test('git config 不带键名（只列全部）时放行', () => {
  assert.equal(checkDenial('git config', allowed).denied, false)
  assert.equal(checkDenial('git config --global --list', allowed).denied, false)
})

// ── 五、理由要写清是哪种写法被拒 ────────────────────────────

test('拒的理由里要能看出是 config 键的问题，不是笼统的「不允许」', () => {
  const denial = checkDenial('git config --global core.pager evil', allowed)
  assert.equal(denial.denied, true)
  assert.match(denial.reason, /core\.pager/u, `理由没点名是哪个键：${denial.reason}`)
})
