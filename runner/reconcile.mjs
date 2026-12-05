/**
 * 熔断之后回头看：这一阶的活到底干完没有。
 *
 * 为什么要有这一步
 * ────────────────
 * 2026-12-03 那个「五个 30 秒成片」的项目，实施子会话把 12 条要求全做到了：
 * 五条成片 duration=30.000000、1080×1920、30fps、音频交叉淡化、源素材一个字节
 * 没动、ffprobe 逐项自检无错。它唯一没做的是「及时收尾」——五条竖屏渲染花了
 * 九分钟，期间不吐 token、不写文件、没有 API 往返，守护器当场判定静默挂死。
 *
 * 插件于是把它记成「实施失败」，还写了一句「直接把断点接上多半还会再熔一次」。
 * 用户看到的是「活明明干完了，它说我失败，还要我自己补质检」。这种体验比
 * 慢十倍更伤人：它伤的是信任。
 *
 * 所以判失败之前先问一句：产物达标了吗？
 *
 * 怎么判才算硬
 * ────────────
 * 只看 Requirement.md 里写的 check 命令的退出码，和第四阶用的是同一套判据。
 * 不看模型自我报告，不看「文件存在」，不看「日志里写了完成」——那些都能对而
 * 产物是错的。「有个文件」和「文件做对了」不是一回事。
 *
 * 一条 check 都没有时不算通过。全 unverified 的 PASS 是空过，救不了人，
 * 只会把真的没干完的活放行。
 */

import { gateAssertions } from '../checks/assertion.mjs'
import { allowedCommandsOf, runRequirementChecks } from '../checks/command.mjs'
import { parseRequirementChecks } from '../checks/requirement.mjs'

/**
 * @returns {{ ok: boolean, verdict: string, reason: string, gate?: object }}
 *   ok      —— 产物是否达标（true 才允许把熔断降级成「完成」）
 *   verdict —— PASS / FAIL / UNVERIFIED，写进日志给人看
 *   reason  —— 一句话说清凭什么这么判
 */
export async function reconcileAfterFault({ requirementText, cwd, settings }) {
  const entries = parseRequirementChecks(requirementText)
  const withCmd = (Array.isArray(entries) ? entries : [])
    .filter(entry => typeof entry?.cmd === 'string' && entry.cmd.trim() !== '')

  if (withCmd.length === 0) {
    return {
      ok: false,
      verdict: 'UNVERIFIED',
      reason: (Array.isArray(entries) ? entries.length : 0) === 0
        ? 'Requirement.md 里解析不出任何要求，没法客观核验'
        : `Requirement.md 里 ${entries.length} 条要求一条 check 都没写，没法客观核验这一阶干完没有`,
    }
  }

  let assertions
  try {
    assertions = await runRequirementChecks({
      entries,
      cwd,
      allowed: allowedCommandsOf(settings),
      strictEval: settings?.checkStrictEval === true,
      timeoutMs: settings?.checkTimeoutMs,
      tailChars: settings?.checkStdoutTailChars,
    })
  } catch (error) {
    return {
      ok: false,
      verdict: 'UNVERIFIED',
      reason: `复核时 check 跑不起来：${error?.message ?? error}`,
    }
  }

  const gate = gateAssertions(assertions, entries.length)
  const summary = `过 ${gate.passed.length} / 未过 ${gate.failed.length} / 判不了 ${gate.unverified.length + gate.uncovered.length}`
  if (gate.verdict === 'PASS') {
    return {
      ok: true,
      verdict: 'PASS',
      gate,
      reason: `${withCmd.length} 条 check 全过（${summary}）`,
    }
  }
  return {
    ok: false,
    verdict: gate.verdict,
    gate,
    reason: gate.verdict === 'FAIL'
      ? `check 没过（${summary}）`
      : `有要求判不了（${summary}），不能算完成`,
  }
}

/**
 * 把复核结论写成给人看的一行。
 *
 * 「通过了」必须写清是怎么过的：如果不说「check 全过」，用户下次看到「熔断但
 * 判定完成」只会更慌——他会以为插件为了让流程跑下去开始糊弄了。
 */
export function describeReconcile(result, { faultCode } = {}) {
  if (result?.ok === true) {
    return `守护器熔断（${faultCode ?? '未知'}）后复核：产物已达标——${result.reason}。`
      + '按「实施已完成」处理，继续进质检；子会话没来得及收尾而已，活是真的干完了。'
  }
  return `守护器熔断（${faultCode ?? '未知'}）后复核：产物没达标——${result?.reason ?? '原因不明'}。`
    + '按实施失败处理。'
}