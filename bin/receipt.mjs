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
 */

/** 三阶就停 vs 四阶判完才停，下一步完全不同，报告里要分开说。 */
export function nextStepOf(outcome) {
  if (outcome === 'passed') return '可以收工了。不满意的地方改要求重跑，别手改产物。'
  if (outcome === 'passed_unverified') {
    return '质检和判据都过了，但没有跑外部测试——这个「过了」只覆盖要求，不覆盖「项目还能不能跑」。'
      + '配一条 testCommand（或者让它在 package.json / pytest 里能自动认出来）再跑一次，才拿得到完整证据。'
  }
  if (outcome === 'test_failed') {
    return '质检说按需求做完了，但项目自己的测试没过——两边对不上，先看测试报的是什么。'
      + '要么是这次改动弄坏了别的（改代码），要么这条测试本来就红（修测试或先把它排除）。'
      + '别为了让报告好看去改判据。'
  }
  if (outcome === 'stopped') return '停在这儿是因为再跑也不会变好：要么自己动手，要么把要求放宽再跑。'
  return '看上面那几条断言，先改代码再跑一次；「继续」只重跑没过的部分。'
}

/**
 * 外部测试那一行。
 *
 * 三态验收之后，光看 PASS/FAIL 已经不够了：得让人一眼看到测试到底跑没跑、
 * 跑出来是几。没跑就说没跑，别用「过了」把没验的部分盖住。
 */
export function verificationLine(result) {
  const test = result?.test
  if (test === undefined || test === null) return '没有外部测试的记录'
  if (test.ran !== true) {
    return `没跑起来${test.reason === '' || test.reason === undefined ? '' : `（${test.reason}）`}`
  }
  const cmd = test.command === '' || test.command === undefined ? '（命令没记下来）' : test.command
  return `退出码 ${test.exitCode}｜${cmd}`
}

/**
 * 结论抬头。
 *
 * 原来只有 PASS 和「其他一律 toUpperCase」两档，于是「质检过了但测试挂了」
 * 会被印成一个 PASS，报告里同时写着「测试 未通过」——同一个屏幕两种说法。
 */
export function badgeOf(outcome, options = {}) {
  const text = String(outcome ?? '?')
  if (text === 'passed') return 'PASS'
  // 严格模式下「没验外部测试」不再是「过但没验」，就是没过。
  // 抬头也得跟着变，否则退出码 1 配一个 PASS 开头，CI 日志里更糊涂。
  if (text === 'passed_unverified') {
    return options.strict === true ? 'FAIL｜没有外部测试（严格模式）' : 'PASS｜外部测试没验'
  }
  if (text === 'test_failed') return 'FAIL｜质检过了但测试没过'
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
  if (outcome === 'passed_unverified') return options.strict === true ? 1 : 0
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
export function filesLine(extras = {}) {
  const count = extras.files
  if (count === undefined || count === null) return '数不出来（工作目录不是 git 仓库）'
  if (extras.filesFromRun === true) return `${count} 个（这轮）`
  return `${count} 个（工作区当前，这轮没跑到验收）`
}

/** 把 pipeline 返回的东西压成给人看的一段。 */
export function report(result, extras = {}) {
  const lines = []
  const outcome = String(result.outcome ?? '?')
  const badge = badgeOf(outcome, { strict: extras.strict === true })
  lines.push('')
  lines.push(`${badge}｜停在第 ${result.stage ?? '?'} 阶`)

  const assertions = result.assertions ?? {}
  const req = assertions.requirements ?? {}
  const checks = assertions.checks ?? {}
  const dash = '还没验'
  lines.push(`  要求：${req.passed ?? dash}${req.total === undefined ? '' : `/${req.total}`} 条过`)
  lines.push(`  判据：${checks.passed ?? dash}${checks.total === undefined ? '' : `/${checks.total}`} 条过`
    + (checks.failed === undefined ? '' : `（未过 ${checks.failed}，判不了 ${checks.unverified ?? 0}）`))
  lines.push(`  外部测试：${verificationLine(result)}`)
  lines.push(`  改动文件：${filesLine(extras)}`)
  lines.push(`  返工：${result.rework ?? 0} 次`)
  lines.push(`  证据：${result.evidence === '' || result.evidence === undefined ? '（这一轮没生成）' : result.evidence}`)
  lines.push(`  回滚：${extras.rollback?.detail ?? '不知道'}`)

  if (typeof result.verdict === 'string' && result.verdict !== '') {
    lines.push('')
    lines.push(`判词：${result.verdict}`)
  }
  // 这些是质检给出的观察，不是「没闭环的问题」——只有返工那轮才算闭环与否。
  // 一次就过的时候把它们叫成「没闭环」，读起来像这活还有毛病没修。
  if (Array.isArray(result.issues) && result.issues.length > 0) {
    lines.push('')
    lines.push(outcome === 'passed' || outcome === 'passed_unverified' ? '质检记下的几点：' : '还没解决的几条：')
    for (const issue of result.issues.slice(0, 10)) lines.push(`  - ${issue}`)
  }
  if (typeof result.note === 'string' && result.note.trim() !== '') {
    lines.push('')
    lines.push(result.note.trim())
  }
  lines.push('')
  lines.push(`下一步：${nextStepOf(outcome)}`)
  return lines.join('\n')
}