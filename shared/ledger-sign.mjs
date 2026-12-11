/**
 * 补丁台账的防伪签名。
 *
 * 为什么需要（RT-033①）：台账是 `.project-flow/<项目>/ledger/patch-ledger.jsonl`，
 * 一个工作区里的普通文件，任何进程都能往它追加一行。越界检测拿它做「这个路径
 * 是我们自己写的」的证据——于是追加一行
 *
 *   {"status":"applied","path":"secret/keep.txt"}
 *
 * 就能让越界文件从检测结果里消失，整条越界检测一声不响地绿掉。
 *
 * 上一轮加了「形状校验」（index / batchId / stage / ts 五个字段齐不齐），
 * 那只能挡住「顺手写一行」。知道要填哪五个字段的人照样伪造得出来。
 *
 * 这一层补的是真凭据：每条我们自己写的台账带一个基于**工作区外密钥**的
 * HMAC。密钥在 `DSH_HOME/project-flow/ledger-key`，不在工作区里，实施段
 * 够不到（它能写的是工作区）。没有密钥就伪造不出签名。
 *
 * 这是「提高门槛」不是「不可伪造」：能读 DSH_HOME 的进程仍然能拿到密钥。
 * 但工作区里跑的格式化脚本、测试副作用、别的插件，拿不到——而它们才是
 * 「一行顺手写进去」的真实来源。
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** 签名长度（hex）。16 字节足够：伪造 2^-128，且台账行不会太长。 */
const SIG_BYTES = 16

/** 签名算法版本前缀。换算法时旧条目仍然认得出来（我们只按 sig 是否存在判）。 */
const SIG_VERSION = 'v1'

/** 进程内缓存：同一进程反复读密钥不必走磁盘。 */
let cachedKey = ''

/**
 * 密钥文件的位置。
 *
 * 跟 DSH_HOME 走，和审美库同一个目录（那里本来就是「跨项目的东西放这儿」）。
 * 环境变量每次都现读：测试里换 DSH_HOME 要能立刻生效。
 */
export function ledgerKeyPath() {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'project-flow', 'ledger-key')
}

/**
 * 取密钥。第一次调用时生成并落盘；读不到又不是缺文件就返回 ''（降级）。
 *
 * `create: false` 只读不建——验签那条路用它，因为「验一条伪造的台账」不该
 * 顺手在用户机器上落一个新密钥文件。
 *
 * @param {{create?: boolean}} [options]
 * @returns {string} 32 字节的 hex；'' 表示这个环境里用不了签名
 */
export function ledgerKey({ create = true } = {}) {
  if (cachedKey !== '') return cachedKey
  const file = ledgerKeyPath()
  try {
    const text = readFileSync(file, 'utf8').trim()
    if (/^[0-9a-f]{16,}$/iu.test(text)) {
      cachedKey = text
      return cachedKey
    }
  } catch (error) {
    // 只有「文件不存在」才生成；读不动（权限、编码）说明环境有问题，
    // 这时生成新密钥会让旧台账全部失效——宁可这一轮不启用签名。
    if (error?.code !== 'ENOENT') return ''
  }
  if (create === false) return ''
  try {
    const fresh = randomBytes(32).toString('hex')
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, `${fresh}\n`, { encoding: 'utf8', mode: 0o600 })
    cachedKey = fresh
    return cachedKey
  } catch {
    return ''
  }
}

/** 测试用：清掉缓存，让下一次读取重新落到磁盘。 */
export function forgetLedgerKey() {
  cachedKey = ''
}

/** 密钥在不在（决定这一轮要不要启用防伪）。 */
export function ledgerKeyAvailable() {
  return ledgerKey() !== ''
}

/**
 * 参与签名的字段集合。
 *
 * 只签「判断依据」那几个：谁写的（batchId）、写的哪个文件（path）、
 * 第几批第几条（index）、什么时候（ts）、最后是什么状态（status）。
 * `beforeSha` / `afterSha` / `existedBefore` 不签——它们由实施结果决定，
 * 在签名那一刻可能还没算出来（recordFileWrite 先出条目、写入后再 commit），
 * 把它们拉进来会让正常流程也签不出来。
 *
 * @param {Record<string, unknown>} entry
 */
function canonicalOf(entry) {
  const pick = ['batchId', 'index', 'path', 'stage', 'status', 'ts']
  return pick.map(key => `${key}=${String(entry?.[key] ?? '')}`).join('\u0001')
}

/**
 * 给一条台账算签名。
 *
 * @param {Record<string, unknown>} entry
 * @returns {string} `v1:<hex>`；没有密钥时返回 ''
 */
export function signLedgerEntry(entry) {
  const key = ledgerKey()
  if (key === '') return ''
  return macOf(entry, key)
}

/** 用给定密钥算签名。验签那条路要靠它避免「顺手建密钥」。 */
function macOf(entry, key) {
  const mac = createHmac('sha256', key)
    .update(canonicalOf(entry))
    .digest('hex')
    .slice(0, SIG_BYTES * 2)
  return `${SIG_VERSION}:${mac}`
}

/**
 * 验一条台账的签名。
 *
 * @returns {{ok: boolean, reason: string}} ok=false 时 reason 说清是哪一种
 */
export function verifyLedgerEntry(entry) {
  // create:false —— 验签不该在用户机器上顺手落一个新密钥文件
  const key = ledgerKey({ create: false })
  if (key === '') return { ok: false, reason: '这个环境里没有台账密钥，验不了签名' }
  const sig = typeof entry?.sig === 'string' ? entry.sig.trim() : ''
  if (sig === '') return { ok: false, reason: '这条没有签名' }
  const expected = macOf(entry, key)
  const a = Buffer.from(sig, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length) return { ok: false, reason: '签名不匹配（长度都不对，说明是手写的）' }
  if (!timingSafeEqual(a, b)) return { ok: false, reason: '签名不匹配（内容被改过，或者这条是伪造的）' }
  return { ok: true, reason: '' }
}

/** 这个工作区里有没有已经签过名的条目——决定「无签名」算不算篡改。 */
export function anySignedEntry(entries) {
  const list = Array.isArray(entries) ? entries : []
  return list.some(entry => typeof entry?.sig === 'string' && entry.sig.trim() !== '')
}

/** 密钥文件存不存在（跟 ledgerKeyAvailable 不同：它不创建）。 */
export function ledgerKeyExists() {
  try {
    return existsSync(ledgerKeyPath())
  } catch {
    return false
  }
}
