/**
 * `cordis.patch.yml` 里的默认值必须等于代码里的默认值。
 *
 * 0.17.0 把心跳改成「agent 说自己在跑就不设上限」，`CONFIG_DEFAULTS` 改了，
 * `cordis.patch.yml` 没跟着改。而安装时 DSH 读的是这个文件里的 config，
 * 它的优先级高于代码默认值——于是代码里的改造被一份旧配置整个盖回去：
 * 15 分钟墙钟硬杀、60 分钟静默窗口照样生效，用户看到的表现和没改一样。
 *
 * 这种错没有任何东西会发现：代码测试跑的是 `CONFIG_DEFAULTS`，配置文件的
 * 内容没人读。所以这里把两份摆在一起对，一处不一致就红。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { LIVE_DIR } from './paths.mjs'
import { CONFIG_DEFAULTS } from '../config/defaults.mjs'

const yml = readFileSync(join(LIVE_DIR, 'cordis.patch.yml'), 'utf8')

/**
 * 从 yml 的 `config:` 块里取出 `键: 值`。
 *
 * 只认缩进 8 个空格那一层——那正好是 `config:` 下的直接子项。
 * 不引 YAML 库：这个包零运行时依赖，测试里也不该为了读一个扁平映射去装东西。
 */
function configEntries() {
  const entries = new Map()
  for (const match of yml.matchAll(/^ {8}([A-Za-z][A-Za-z0-9]*):[ \t]*(.*)$/gmu)) {
    entries.set(match[1], match[2].trim())
  }
  return entries
}

/** 把 yml 里的字面量转成 JS 值。空串是 `""`，布尔是 true/false，其余按数字试一次。 */
function literalOf(raw) {
  if (raw === '""' || raw === "''") return ''
  if (raw === 'true') return true
  if (raw === 'false') return false
  if (/^-?\d+(?:\.\d+)?$/u.test(raw)) return Number(raw)
  return raw
}

const entries = configEntries()

test('能从 cordis.patch.yml 里读出 config 项（否则这套什么都没验）', () => {
  assert.ok(entries.size >= 20, `只读到 ${entries.size} 项，缩进规则可能变了`)
  assert.ok(entries.has('flowRoot'), 'flowRoot 应该在里面')
})

test('cordis.patch.yml 里的每一项都等于代码默认值', () => {
  const wrong = []
  for (const [key, raw] of entries) {
    if (!(key in CONFIG_DEFAULTS)) {
      wrong.push(`${key}：yml 里有，代码里没有这个配置项（${raw}）`)
      continue
    }
    const mine = literalOf(raw)
    const code = CONFIG_DEFAULTS[key]
    if (String(mine) !== String(code)) wrong.push(`${key}：yml=${mine}，代码默认=${code}`)
  }
  assert.deepEqual(wrong, [], `下面这些两边不一致——装上之后生效的是 yml 那份：\n${wrong.join('\n')}`)
})

test('0.17.0 那三条心跳默认值没被旧配置盖回去', () => {
  // 逐条点名，是因为这四条正是「代码改了、配置没改」出过事的地方。
  // 泛化的上一条已经能拦住，但这一条给出的是人话解释。
  assert.equal(CONFIG_DEFAULTS.stageTimeoutMs, 0, '代码里 stageTimeoutMs 默认应该是不限')
  assert.equal(entries.get('stageTimeoutMs'), '0', 'cordis.patch.yml 里 stageTimeoutMs 还写着旧值，会盖掉「不限」')
  for (const [key, want] of [
    ['silentMsPlan', 300000],
    ['silentMsBuild', 600000],
    ['silentMsCheck', 600000],
    ['toolStallCapMs', 1800000],
  ]) {
    assert.equal(entries.get(key), String(want), `cordis.patch.yml 的 ${key} 应该是 ${want}`)
  }
  assert.equal(entries.has('busyCapMs'), false, '旧键 busyCapMs 已经改名 toolStallCapMs，新配置别再用旧名')
})
