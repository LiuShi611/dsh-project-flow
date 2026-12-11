/**
 * 交付模式：safe 走完整四阶，quick 跳过两次子会话，lite 再轻一档。
 *
 * 这个测试只钉一件事：模式解析不能把方向弄反。
 *
 * 写错一个字母就当 safe，是刻意的——反过来（认不出来当 quick / lite）会让用户
 * 以为自己在跑完整流程，其实质检那一步被跳过了。那种错不会报错，只会
 * 在出事那天才被发现。
 */

import { test } from 'node:test'
import { sibling } from './paths.mjs'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const sleep = () => undefined

// settingsOf 会把 %DSH_HOME%/project-flow.json 压在 patch 值上面，
// 所以每个用例都要一个干净的 DSH_HOME，否则读的是用户的真配置。
const home = await mkdtemp(join(tmpdir(), 'flow-delivery-'))
process.env.DSH_HOME = home

const { configure, settingsOf, normalizeDeliveryMode } = await import(
  pathToFileURL(sibling('config/settings.mjs')).href + `?t=${Date.now()}`
)

const overrideFile = join(home, 'project-flow.json')

async function withOverride(value, fn) {
  await writeFile(overrideFile, JSON.stringify(value), 'utf8')
  try {
    configure({})
    await fn(settingsOf())
  } finally {
    await rm(overrideFile, { force: true })
  }
}

test('默认是 safe——不配就是完整四阶', () => {
  configure({})
  assert.equal(settingsOf().deliveryMode, 'safe')
})

test('配了 quick 就是 quick', async () => {
  await withOverride({ deliveryMode: 'quick' }, settings => {
    assert.equal(settings.deliveryMode, 'quick')
    assert.equal(normalizeDeliveryMode(settings.deliveryMode), 'quick')
  })
})

test('大小写和空格都吃掉', () => {
  for (const raw of ['quick', 'QUICK', 'Quick', ' quick ', '\tquick\n']) {
    assert.equal(normalizeDeliveryMode(raw), 'quick', `${JSON.stringify(raw)} 应该认成 quick`)
  }
})

test('写错了退回 safe，而不是悄悄变 quick', () => {
  for (const raw of ['fast', 'quickmode', 'quick-', 'safe ', 'SAFE', '', '  ', undefined, null, 0, 123, true, {}, []]) {
    assert.equal(normalizeDeliveryMode(raw), 'safe', `${JSON.stringify(raw)} 必须退回 safe`)
  }
})

test('配置文件里写错值也只得到 safe——手改配置最容易出这种事', async () => {
  for (const bad of ['fast', 'Quickmode', 'on', 'true', 1, null]) {
    await withOverride({ deliveryMode: bad }, settings => {
      assert.equal(
        normalizeDeliveryMode(settings.deliveryMode),
        'safe',
        `配置写 ${JSON.stringify(bad)} 却拿到了 ${settings.deliveryMode}，方向反了`,
      )
    })
  }
})

test('配置文件里写 Quick（大写 Q）仍然认成 quick', async () => {
  await withOverride({ deliveryMode: 'Quick' }, settings => {
    // settingsOf 的字符串合并是原样透传，所以这里拿到的是 'Quick'；
    // 真正生效靠 pipeline 里再过一遍 normalizeDeliveryMode。
    assert.equal(normalizeDeliveryMode(settings.deliveryMode), 'quick')
  })
})

test('配了 safe 就是 safe', async () => {
  await withOverride({ deliveryMode: 'safe' }, settings => {
    assert.equal(normalizeDeliveryMode(settings.deliveryMode), 'safe')
  })
})

// ── lite：第三档 ────────────────────────────────────────
//
// 加这一档的理由：quick 仍然要求用户写 check，而「帮我改个错别字」这种活
// 用户是不会写判据的。lite 就是给那种活的——但它必须比 quick 更诚实地
// 说明「这次没验」，所以下面几条盯的是「认得出 lite」和「不把写错当 lite」。

test('配了 lite 就是 lite，不会被当成 quick 或 safe', async () => {
  await withOverride({ deliveryMode: 'lite' }, settings => {
    assert.equal(settings.deliveryMode, 'lite')
    assert.equal(normalizeDeliveryMode(settings.deliveryMode), 'lite')
  })
})

test('lite 的大小写和空格也吃掉', () => {
  for (const raw of ['lite', 'LITE', 'Lite', ' lite ', '\tlite\n']) {
    assert.equal(normalizeDeliveryMode(raw), 'lite', `${JSON.stringify(raw)} 应该认成 lite`)
  }
})

test('中文「轻量」也认——/flow-set 模式 轻量 会走到这里', () => {
  assert.equal(normalizeDeliveryMode('轻量'), 'lite')
  assert.equal(normalizeDeliveryMode(' 轻量 '), 'lite')
})

test('看着像「更快」但没定义的词退回 safe，不许猜成 lite', () => {
  // fast / light / 简单 / easy 这些最容易被误当成 lite。猜错方向的代价是
  // 用户以为在跑完整流程、其实质检被跳过了，所以一律退回最重的那一档。
  for (const raw of ['fast', 'light', 'simple', 'easy', '简单', 'lite-mode', 'lite2']) {
    assert.equal(normalizeDeliveryMode(raw), 'safe', `${JSON.stringify(raw)} 必须退回 safe，不能猜成 lite`)
  }
})

test('三档互不串：同一个值反复归一化结果不变', () => {
  for (const mode of ['safe', 'quick', 'lite']) {
    assert.equal(normalizeDeliveryMode(mode), mode)
    assert.equal(normalizeDeliveryMode(normalizeDeliveryMode(mode)), mode)
  }
})

// 收尾：把这个用例临时改过的环境变量还回去，别影响同进程别的测试
process.on('exit', () => {
  void rm(home, { recursive: true, force: true })
})
void sleep
