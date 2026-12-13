/**
 * 账单：把 pipeline 的返回值压成终端上那一段，以及由它决定退出码。
 *
 * 为什么单独一个文件
 * ──────────────────
 * 这两件事以前写在 `bin/flow.mjs` 里，而那个文件是个脚本——import 一次就把
 * `main()` 跑了，测试根本碰不到。于是「测试退出码 3 到底该不该让命令返回 1」
 * 这种最该被钉死的行为，只能靠肉眼读代码确认。
 *
 * 0.13.7 把验收拆成三态（verified / test_failed / unverified），
 * 「哪个状态算成功」从一件显然的事变成一条要守的规矩，就得有测试守着。
 * 抽成模块之后，测试直接 import 它们。
 *
 * 这个文件只做纯计算，不碰文件系统、不起子进程。
 *
 * 双语：只翻给人看的措辞。`outcome` 的取值、退出码、`verification` 三态
 * 一个字都不动——那些是机读的，翻译了 CI 就瞎了。所有函数多收一个 `options.locale`。
 */
import { normalizeLocale, t } from '../shared/i18n/index.mjs'

/** 三阶就停 vs 四阶判完才停，下一步完全不同，报告里要分开说。 */
export function nextStepOf(outcome, options = {}) {
  const locale = normalizeLocale(options.locale)
  if (outcome === 'passed') return t(locale, 'receipt.next.passed')
  if (outcome === 'passed_unverified') return t(locale, 'receipt.next.passedUnverified')
  if (outcome === 'test_failed') return t(locale, 'receipt.next.testFailed')
  if (outcome === 'stopped') return t(locale, 'receipt.next.stopped')
  return t(locale, 'receipt.next.other')
}

/**
 * 外部测试那一行。
 *
 * 三态验收之后，光看 PASS/FAIL 已经不够了：得让人一眼看到测试到底跑没跑、
 * 跑出来是几。没跑就说没跑，别用「过了」把没验的部分盖住。
 */
export function verificationLine(result, options = {}) {
  const locale = normalizeLocale(options.locale)
  const test = result?.test
  if (test === undefined || test === null) return t(locale, 'receipt.test.noRecord')
  if (test.ran !== true) {
    return test.reason === '' || test.reason === undefined
      ? t(locale, 'receipt.test.notRun')
      : t(locale, 'receipt.test.notRunWhy', { why: test.reason })
  }
  return t(locale, 'receipt.test.exit', {
    exit: test.exitCode,
    command: test.command === '' || test.command === undefined ? t(locale, 'receipt.test.noCommand') : test.command,
  })
}

/**
 * 结论抬头。
 *
 * 原来只有 PASS 和「其他一律 toUpperCase」两档，于是「质检过了但测试挂了」
 * 会被印成一个 PASS，报告里同时写着「测试 未通过」——同一个屏幕两种说法。
 */
export function badgeOf(outcome, options = {}) {
  const locale = normalizeLocale(options.locale)
  const text = String(outcome ?? '?')
  if (text === 'passed') return t(locale, 'receipt.badge.passed')
  // 严格模式下「没验外部测试」不再是「过但没验」，就是没过。
  // 抬头也得跟着变，否则退出码 1 配一个 PASS 开头，CI 日志里更糊涂。
  if (text === 'passed_unverified') {
    return t(
      locale,
      options.strict !== false ? 'receipt.badge.passedUnverifiedStrict' : 'receipt.badge.passedUnverified',
    )
  }
  if (text === 'test_failed') return t(locale, 'receipt.badge.testFailed')
  return text.toUpperCase()
}

/**
 * 退出码。
 *
 * 只有「测试真跑过且挂了」算失败。`passed_unverified` 默认给 0：判据层确实
 * 验过了（能走到 PASS 说明没有 unverified 的断言），缺的只是项目级测试——
 * 那是证据不完整，不是这次改动有问题。把它也算成 1，纯文档项目就永远返回失败。
 *
 * 但 CI 和评审看的不是这个语境：一个 exit 0 在他们眼里就是「验证通过」。
 * 所以给一个严格模式（`--strict-verification` / `strictVerification` 配置），
 * 只认「外部测试真跑过且过」，其余一律 1。普通模式不受影响。
 */
export function exitCodeOf(result, options = {}) {
  const outcome = result?.outcome
  if (outcome === 'passed') return 0
  if (outcome === 'passed_unverified') return options.strict === false ? 0 : 1
  return 1
}

/**
 * 「改动文件」那一行。
 *
 * 两个口径不能混：
 *
 *   filesFromRun  跑到第 4 阶了，数的是「这轮快照之间真的变了什么」，
 *                 跟证据包 files_modified 同源。跑之前就没提交的改动不算。
 *   extras.files  没跑到验收，只能数工作区当前脏文件——那个数包含开跑前
 *                 就存在的改动，得在报告里说清楚，别让人以为是这轮改的。
 *
 * 都不是（不是 git 仓库）就说数不出来，不印 0 假装没改。
 */
export function filesLine(extras = {}, options = {}) {
  const locale = normalizeLocale(options.locale)
  const count = extras.files
  if (count === undefined || count === null) return t(locale, 'receipt.files.unknown')
  if (extras.filesFromRun === true) return t(locale, 'receipt.files.thisRun', { count })
  return t(locale, 'receipt.files.workspace', { count })
}

/** 把 pipeline 返回的东西压成给人看的一段。 */
export function report(result, extras = {}) {
  const locale = normalizeLocale(extras.locale)
  const lines = []
  const outcome = String(result.outcome ?? '?')
  const badge = badgeOf(outcome, { strict: extras.strict !== false, locale })
  lines.push('')
  lines.push(t(locale, 'receipt.badge.stage', { badge, stage: result.stage ?? '?' }))

  const assertions = result.assertions ?? {}
  const req = assertions.requirements ?? {}
  const checks = assertions.checks ?? {}
  const dash = t(locale, 'receipt.notVerified')
  lines.push(
    t(locale, 'receipt.line.requirements', {
      passed: req.passed ?? dash,
      total: req.total === undefined ? '' : `/${req.total}`,
    }),
  )
  lines.push(
    t(locale, 'receipt.line.checks', {
      passed: checks.passed ?? dash,
      total: checks.total === undefined ? '' : `/${checks.total}`,
      failed:
        checks.failed === undefined
          ? ''
          : t(locale, 'receipt.line.checksFailed', { failed: checks.failed, unverified: checks.unverified ?? 0 }),
    }),
  )
  lines.push(t(locale, 'receipt.line.test', { value: verificationLine(result, { locale }) }))
  lines.push(t(locale, 'receipt.line.files', { value: filesLine(extras, { locale }) }))
  lines.push(t(locale, 'receipt.line.rework', { count: result.rework ?? 0 }))
  lines.push(
    t(locale, 'receipt.line.evidence', {
      value:
        result.evidence === '' || result.evidence === undefined
          ? t(locale, 'receipt.evidence.missing')
          : result.evidence,
    }),
  )
  lines.push(
    t(locale, 'receipt.line.rollback', {
      value: extras.rollback?.detail ?? t(locale, 'receipt.rollback.unknown'),
    }),
  )

  if (typeof result.verdict === 'string' && result.verdict !== '') {
    lines.push('')
    lines.push(t(locale, 'receipt.line.verdict', { value: result.verdict }))
  }
  // 这些是质检给出的观察，不是「没闭环的问题」——只有返工那轮才算闭环与否。
  // 一次就过的时候把它们叫成「没闭环」，读起来像这活还有毛病没修。
  if (Array.isArray(result.issues) && result.issues.length > 0) {
    lines.push('')
    lines.push(
      t(
        locale,
        outcome === 'passed' || outcome === 'passed_unverified'
          ? 'receipt.line.observations'
          : 'receipt.line.openIssues',
      ),
    )
    for (const issue of result.issues.slice(0, 10)) lines.push(`  - ${issue}`)
  }
  if (typeof result.note === 'string' && result.note.trim() !== '') {
    lines.push('')
    lines.push(result.note.trim())
  }
  lines.push('')
  lines.push(t(locale, 'receipt.line.next', { value: nextStepOf(outcome, { locale }) }))
  return lines.join('\n')
}
