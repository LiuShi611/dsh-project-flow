/**
 * 质检判词的解析：从模型输出里认出 PASS / FAIL，再和命令的退出码合起来定结论。
 *
 * 单独一个模块，因为这段逻辑以前埋在 pipeline 的 1947 行闭包里，
 * 只能靠整条流水跑一遍才知道对不对，而它恰恰是最容易被小改动搞坏的一块。
 *
 * 两条规矩：
 *
 *   1. **判词要按词边界认。** 以前是 `upper.lastIndexOf('PASS')`，于是
 *      BYPASS / PASSED / PASSPORT 全算 PASS，FAILURE 算 FAIL。误判成 PASS
 *      就是假通过，代价比误判成 FAIL 大得多。
 *
 *   2. **gate 说 FAIL 时，正文里的判词不能翻盘。** 命令的退出码是硬结论；
 *      模型在正文里写一遍 PASS 不该把它盖掉——那正是「退出码决定结论」
 *      这个承诺的落点。
 *
 *   3. **格式示例不投票。** 结论说完再贴一段「按这个格式写」的示例是常态，
 *      取最后一个判词正好取到示例里那个，真 FAIL 会被翻成 PASS（RT-037）。
 */
import { maskExampleJsonBlocks } from '../shared/util.mjs'

/**
 * 正文里的一个判词。
 *
 * 词边界用「不是字母数字下划线」来判，而不是 `\b`：`\b` 在中文旁边不成立
 * （中文是 \W，`：PASS。` 里 PASS 两侧都是 \W，`\bPASS\b` 反而能过，但
 * `PASS吧` 这种中文紧贴就切不开）。判据里出现中文是常态，所以自己判：
 * 前后都不能是 [A-Za-z0-9_]。
 */
const WORD_EDGE = '[A-Za-z0-9_]'

/** PASS / FAIL 各自的完整词正则（全局，用来找全部出现位置）。 */
const PASS_RE = new RegExp(`(?<!${WORD_EDGE})PASS(?!${WORD_EDGE})`, 'gu')
const FAIL_RE = new RegExp(`(?<!${WORD_EDGE})FAIL(?!${WORD_EDGE})`, 'gu')

/**
 * 围栏代码块的识别。
 *
 * 只在 `maskExampleJsonBlocks` 里按块挑示例，不再整段抹掉：结论块里的判词
 * 正是要找的东西，抹掉它等于把唯一的证据也扔了（第一版就这么写错了一次，
 * 「示例写成 JSON 一行」那个构型当场变成 undefined）。
 */

/** 一条文本里最后一个完整判词的位置；没有返回 -1。 */
function lastIndexOfWord(regex, text) {
  let last = -1
  for (const match of text.matchAll(regex)) last = match.index
  return last
}

/**
 * 从一段自由文本里认出判词。
 *
 * 取**最后出现**的那个：模型习惯把结论写在末尾，「先写了 PASS，复核之后
 * 改成 FAIL」这种句子里，末尾那个才是真结论。
 *
 * 但「末尾」只在**同一段叙述**里成立。真模型常干的事是：结论说完，末尾再贴
 * 一段「下次按这个格式写」的示例块——那里面的 PASS 不是本轮的结论，读它就
 * 等于让格式说明投票（红队 RT-037）。所以先挖掉带引导语的示例 json 围栏块，
 * 只挖示例，不挖结论块：结论块里那个判词正是要找的东西。
 *
 * @returns {'PASS'|'FAIL'|undefined} 认不出来就 undefined，不猜。
 */
export function parseVerdict(text) {
  if (typeof text !== 'string' || text.trim() === '') return undefined
  const upper = maskExampleJsonBlocks(text).toUpperCase()
  const lastPass = lastIndexOfWord(PASS_RE, upper)
  const lastFail = lastIndexOfWord(FAIL_RE, upper)
  if (lastFail === -1 && lastPass === -1) return undefined
  return lastFail > lastPass ? 'FAIL' : 'PASS'
}

/**
 * 把「模型说的」「命令跑出来的」合成一个结论。
 *
 * @param {object} input
 * @param {string} input.raw          JSON 里给的那个判词（已 trim + 大写），没有就 ''
 * @param {string} input.text         模型输出的正文（找判词用）
 * @param {'PASS'|'FAIL'|'UNVERIFIED'} input.gateVerdict  断言门控的结论
 * @param {boolean} input.gateActive  门控这次生不生效
 * @param {number} input.failedCount  未过的判据条数（写判词用）
 * @returns {{passed:boolean, raw:string, verdict:string, source:'json'|'text'|'none', unmetCheck:boolean}}
 */
export function resolveVerdict({
  raw = '',
  text = '',
  gateVerdict = 'UNVERIFIED',
  gateActive = false,
  failedCount = 0,
}) {
  const fromJson = typeof raw === 'string' && raw !== '' ? raw : ''
  const rawVerdict = fromJson !== '' ? fromJson : (parseVerdict(text) ?? '')
  const source = fromJson !== '' ? 'json' : rawVerdict !== '' ? 'text' : 'none'

  let passed = rawVerdict === 'PASS'
  let verdict = rawVerdict === '' ? '质检没给出判词' : rawVerdict
  // 「这一轮有没有判据」由调用方最后决定：解析器只负责说清「结论来自自评」，
  // 放不放行要看「一条 check 都没写」还是「一部分写了、一部分漏了」。
  const unmetCheck = false

  if (gateActive && gateVerdict === 'FAIL') {
    // 命令没过就是没过。正文里写什么都改不了这一条。
    passed = false
    verdict = `FAIL（断言未过 ${failedCount} 条）`
  } else if (gateActive && gateVerdict === 'UNVERIFIED' && passed) {
    // 判不了不等于判过了。这一支的放行/停机由调用方按「有没有任何 check」
    // 再分一次，这里只把结论标成「未验证」。
    verdict = 'PASS（未验证：一条 check 都没写，结论来自质检自评）'
  }

  return { passed, raw: rawVerdict, verdict, source, unmetCheck }
}
