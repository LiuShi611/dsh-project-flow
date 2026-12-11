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
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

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

/**
 * 台账封存标记的位置：**工作区之外**。
 *
 * 旧版把哨兵放在 `.project-flow/<项目>/ledger/patch-ledger.sealed`——工作区里，
 * 和台账同目录。那等于把锁和钥匙放在同一个抽屉里：删掉哨兵、再把台账整份
 * 重写成一行伪造条目，`sealed` 就是 false，`ledgerEntryTrusted` 会把无签名
 * 条目当「老格式」放行，整个签名层一声不响地失效（三战 RT-061③）。
 *
 * 现在挪到 `DSH_HOME/project-flow/ledger-sealed/<sha256(cwd\0project)>.json`：
 * 跟密钥同一个根，跟判据基线同一个思路（那里已经是「防篡改的东西不放在
 * 工作区里」）。工作区里的脚本、测试副作用、实施段都够不到它。
 *
 * 文件里记的是「第一次签名的时间」，不是空文件——空文件分不出「写过」和
 * 「碰巧存在」。
 */
export function sealMarkPath(cwd, project) {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const key = createHash('sha256')
    .update(`${resolve(String(cwd ?? ''))}\u0000${String(project ?? '')}`, 'utf8')
    .digest('hex')
    .slice(0, 32)
  return join(home, 'project-flow', 'ledger-sealed', `${key}.json`)
}

/** 这个项目的台账封过章没有。读不到一律当「没有」（老项目）。 */
export function sealMarkExists(cwd, project) {
  try {
    // 两个位置都认：
    //   · 新位置（DSH_HOME，工作区外）—— 0.16.0 起写这里；
    //   · 旧位置（工作区里 `.project-flow/<项目>/ledger/`）—— 0.15.x 及以前
    //     写的那些项目。升级之后它们不会补写新位置的标记，而它们的台账**确实**
    //     是签过名的；只认新位置会让所有老项目在升级后门洞大开。
    //
    // 两边只要有一个在就算封过章。这不会削弱防线：攻击者能删的只有工作区里
    // 那一个，删了新位置的还在；而能删 DSH_HOME 的进程已经能直接拿到密钥本身，
    // 那不在这个机制的威胁模型里（见文件头）。
    return existsSync(sealMarkPath(cwd, project)) || existsSync(legacySealMarkPath(cwd, project))
  } catch {
    return false
  }
}

/**
 * 旧位置：工作区里 `.project-flow/<项目>/ledger/patch-ledger.sealed`。
 *
 * 0.15.x 及以前写在这里。留着这个函数有两个用处：升级后的老项目仍然认得出来，
 * 以及测试里能照着真实威胁模型构造（实施段只能删工作区里的东西）。
 *
 * **不再往这里写**：写回去等于把锁和钥匙重新放进同一个抽屉。
 */
export function legacySealMarkPath(cwd, project) {
  return join(String(cwd ?? ''), '.project-flow', String(project ?? ''), 'ledger', 'patch-ledger.sealed')
}

/**
 * 给这个项目落一个封存标记。
 *
 * 只写一次（已存在就返回）：时间戳记的是「第一次签名」，覆盖写会让它变成
 * 「最后一次」，那正好把「这个台账签过名」这件事说成「刚才才签的」。
 */
export function sealMark(cwd, project) {
  const file = sealMarkPath(cwd, project)
  try {
    if (existsSync(file)) return
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, `${JSON.stringify({ project: String(project ?? ''), at: new Date().toISOString() })}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    })
  } catch {
    // 哨兵写不出来不影响台账本身：这一条已经带着签名落盘了，
    // 下一轮 `anySignedEntry` 仍然认得出「这个项目签过名」。
  }
}
