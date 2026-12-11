/**
 * 中文词典。和 `en.mjs` 的键集合必须 100% 对称，占位符变量也必须一致——
 * `tests/i18n-parity.test.mjs` 会逐键核对，少一个键或变量名写错都会红。
 *
 * 写法约定：
 *   · 占位符用 `{name}`，只做字符串替换，不做表达式（零依赖，也不给注入留口）。
 *   · 键名按「谁用」分组：`report.*` 是 `bin/report.mjs`，`receipt.*` 是账单，
 *     `common.*` 是两个都用得上的。
 *   · **不要本地化机读的东西**：`Completion_Evidence.json` 的键名、
 *     `QA_Report.md` 的 front-matter 字段、`passed` / `blocked` 这些枚举值，
 *     一个字都不能翻译。这里只放给人看的文案。
 */

/** @type {Record<string, string>} */
export const ZH_CN = {
  // ── 通用 ──────────────────────────────────────────────
  'common.dash': '—',
  'common.unknownProject': '（未知项目）',
  'common.estimated': '估算',
  'common.actual': '实报',
  'common.notReported': '未报',
  'common.none': '（无）',

  // ── 结论三态 ──────────────────────────────────────────
  'conclusion.verified.label': '已验证',
  'conclusion.verified.text': '外部测试真跑过，退出码 {exit}。',
  'conclusion.testFailed.label': '测试未通过',
  'conclusion.testFailed.text': '质检说按需求做完了，但外部测试退出码 {exit}——两边对不上，交付前得先看这件事。',
  'conclusion.unverified.label': '未验证',
  'conclusion.unverified.text': '质检和判据都过了，但没有可执行的外部测试——这份报告不覆盖「项目还能不能跑」。',

  // ── 报告：整体 ────────────────────────────────────────
  'report.title': '# 交付报告：{project}',
  'report.conclusion': '**结论：{label}** — {text}',
  'report.summary': '{project}：{label}｜改动 {files} 个文件｜返工 {rework} 次｜真实 token {tokens}',

  // ── 报告：这是什么 ────────────────────────────────────
  'report.section.what': '## 这是什么',
  'report.intent.missing': '（证据包里没记意图）',
  'report.field.generatedAt': '- 生成时间：{value}',
  'report.field.startedAt': '- 开工时间：{value}',
  'report.field.host': '- 宿主：{value}',
  'report.field.hostVersioned': '- 宿主：{host}（{version}）',
  'report.field.sandbox': '- 沙箱：{value}',
  'report.field.mode': '- 节奏：{value}',
  'report.field.hostNote': '- 宿主说明：{value}',

  // ── 报告：宿主说明 ────────────────────────────────────
  'report.host.dsh.estimated': '成本是估算的（按字符折算，实测低估 4.5–9.9 倍）',
  'report.host.dsh.actual': '成本按宿主实报统计',
  'report.host.dsh.tail': '四阶模型从本机目录里探，名字写错会被拦在启动时。',
  'report.host.codex.estimated': '说是 codex，但这一轮没收到真账，成本仍是估算（实测低估 4.5–9.9 倍）',
  'report.host.codex.actual': '成本来自 codex 每轮报的真账',
  'report.host.codex.tail': '这条路上没有模型目录，--model 写什么就是什么，写错要到那一段才报错。',
  'report.host.unknown.estimated': '这一轮没有实报用量，成本仍是估算',
  'report.host.unknown.actual': '这一轮收到了宿主实报用量',
  'report.host.unknown.text': '不认识这个宿主，成本和模型名的情况未确认（{cost}）。',

  // ── 报告：外部测试 ────────────────────────────────────
  'report.section.test': '## 外部测试',
  'report.test.notRun': '**没有跑起来。** {note}',
  'report.test.scope': '这一份报告不覆盖「项目还能不能跑」，只看要求做到了没有。',
  'report.test.noCommand': '（命令没记下来）',
  'report.test.exit': '退出码 **{exit}**。',
  'report.test.exitWithTime': '退出码 **{exit}**，用时 {ms} ms。',

  // ── 报告：改动的文件 ──────────────────────────────────
  'report.section.files': '## 改动的文件（{count} 个）',
  'report.files.empty': '（这一轮没记到文件改动）',
  'report.files.header': '| 文件 | 变化 | 增 | 删 |',
  'report.files.row': '| `{path}` | {change} | {added} | {deleted} |',

  // ── 报告：要求与判据 ──────────────────────────────────
  'report.section.requirements': '## 要求与判据',
  'report.requirements.count': '- 要求 {count} 条',
  'report.requirements.verdict': '- 质检结论：{value}',
  'report.requirements.observations': '质检的几条观察：',

  // ── 报告：消耗 ────────────────────────────────────────
  'report.section.spend': '## 消耗',
  'report.spend.estimatedWarning':
    '> **本次成本为估算，不可当账单。** 宿主没报真实用量，金额是按会话正文的字数折算的，' +
    '实测会低估 4.5–9.9 倍（它数不到系统提示词和每一轮工具往返）。',
  'report.spend.header': '| | token | 折算金额 |',
  'report.spend.actualRow': '| 宿主实报 | {tokens}{cached} | 宿主不报金额 |',
  'report.spend.actualCached': '（缓存命中 {cached}）',
  'report.spend.estimatedRow': '| 插件估算 | {tokens} | {usd} / {cny} |',
  'report.spend.basis':
    '金额一栏是 **token × 插件价目表** 折算出来的，不是宿主给的账单。宿主只报 token 数，收了多少钱它不报。',
  'report.spend.ratio': '估算值只相当于实报的 **{pct}%**——它只数会话正文，不含系统提示词和工具往返。',

  // ── 报告：预算 ────────────────────────────────────────
  'report.section.budget': '## 花费上限',
  'report.budget.text': '预算上限 {limit}，熔断时用的是{basis}那一侧（{enforced}），{state}。',
  'report.budget.basis.actual': '宿主实报',
  'report.budget.basis.estimated': '插件估算',
  'report.budget.state.exceeded': '**这一轮超了**',
  'report.budget.state.within': '没超',
  'report.budget.note.default': '这个上限是**调用前**熔断：超了不再起新的子会话，正在跑的那一轮会跑完。',
  'report.budget.none': '证据包里没有预算记录（这一轮没开守护器，或者用的是旧版）。',

  // ── 报告：能力清单（markdown 与 HTML 共用）──────────────
  'report.section.capabilitiesMarkdown': '## 这份报告能信到什么程度（能力清单）',
  'report.section.capabilities': '## 能力清单',
  'report.capabilities.lead': '这些能力在这次环境里能不能用，直接决定上面哪几个数字要打折：',
  'report.capabilities.row': '- **{label}**：{detail}',
  'report.capabilities.listItem': '**{label}**：{detail}',
  'report.capabilities.empty': '这份证据包没记环境能力（0.14.4 之前生成的），回滚与成本的可用情况未记录。',
  'report.capabilities.allReady': '已探测的环境能力全部可用。',
  'report.capabilities.ready': '可用',
  'report.capabilities.missing': '不可用',
  'report.capabilities.unknown': '未知',

  // ── 报告：返工与回滚 ──────────────────────────────────
  'report.section.rework': '## 返工与回滚',
  'report.rework.total': '- 重试合计 {total} 次（阶内 {stages}，返工 {reworks}，回滚 {rollbacks}）',
  'report.rework.stageCalls': '- 每阶调用 {count} 次子会话',
  'report.rework.snapshots': '- 快照回滚：{value}',
  'report.rework.snapshotsUsed': '{count} 次',
  'report.rework.snapshotsNever': '没有用过',

  // ── 报告：风险 ────────────────────────────────────────
  'report.section.risks': '## 剩余风险（{count} 条）',
  'report.risks.empty': '（没有记录到风险）',

  // ── 报告：HTML 专用标签 ───────────────────────────────
  'report.html.title': '交付报告 · {project}',
  'report.html.subtitle': '交付报告 · {value}',
  'report.html.section.what': '做了什么',
  'report.html.section.test': '外部测试',
  'report.html.section.files': '改动的文件 · {count} 个',
  'report.html.section.requirements': '要求与判据',
  'report.html.section.spend': '消耗',
  'report.html.section.capabilities': '这份报告能信到什么程度（能力清单）',
  'report.html.section.rework': '返工与回滚',
  'report.html.section.risks': '剩余风险 · {count} 条',
  'report.html.field.host': '宿主',
  'report.html.field.sandbox': '沙箱',
  'report.html.field.mode': '节奏',
  'report.html.field.startedAt': '开工时间',
  'report.html.field.hostNote': '宿主说明',
  'report.html.th.file': '文件',
  'report.html.th.change': '变化',
  'report.html.th.added': '增',
  'report.html.th.deleted': '删',
  'report.html.th.tokens': 'token',
  'report.html.th.amount': '折算金额',
  'report.html.row.hostReported': '宿主实报',
  'report.html.row.cacheHit': '　其中缓存命中',
  'report.html.row.pluginEstimate': '插件估算',
  'report.html.hostNoAmount': '宿主不报金额',
  'report.html.requirements': '要求 <strong>{count}</strong> 条　·　质检结论 <strong>{verdict}</strong>',
  'report.html.rework.total': '重试合计',
  'report.html.rework.stageCalls': '子会话',
  'report.html.rework.snapshots': '快照回滚',
  'report.html.rework.calls': '{count} 次调用',
  'report.html.copy': '复制结果摘要',
  'report.html.copied': '已复制',
  'report.html.copyFallback': '已选中，按 Ctrl+C',
  'report.html.footer':
    '由 dsh-project-flow 生成。数据来自同一目录下的 Completion_Evidence.json，页面只是渲染，不含额外判断。',

  // ── 报告：复现 ────────────────────────────────────────
  'report.section.reproduce': '## 怎么复现',
  'report.reproduce.lead': '这份报告是从下面这份证据包渲染出来的，原样留着就能重算：',
  'report.reproduce.schema': '- 证据格式版本：v{version}',

  // ── 账单（CLI 终点那段）──────────────────────────────
  'receipt.badge.passed': 'PASS',
  'receipt.badge.passedUnverified': 'PASS｜外部测试没验',
  'receipt.badge.passedUnverifiedStrict': 'FAIL｜没有外部测试（严格模式）',
  'receipt.badge.testFailed': 'FAIL｜质检过了但测试没过',
  'receipt.badge.stage': '{badge}｜停在第 {stage} 阶',
  'receipt.line.requirements': '  要求：{passed}{total} 条过',
  'receipt.line.checks': '  判据：{passed}{total} 条过{failed}',
  'receipt.line.checksFailed': '（未过 {failed}，判不了 {unverified}）',
  'receipt.line.test': '  外部测试：{value}',
  'receipt.line.files': '  改动文件：{value}',
  'receipt.line.rework': '  返工：{count} 次',
  'receipt.line.evidence': '  证据：{value}',
  'receipt.line.rollback': '  回滚：{value}',
  'receipt.line.verdict': '判词：{value}',
  'receipt.line.observations': '质检记下的几点：',
  'receipt.line.openIssues': '还没解决的几条：',
  'receipt.line.next': '下一步：{value}',
  'receipt.notVerified': '还没验',
  'receipt.test.noRecord': '没有外部测试的记录',
  'receipt.test.notRun': '没跑起来',
  'receipt.test.notRunWhy': '没跑起来（{why}）',
  'receipt.test.noCommand': '（命令没记下来）',
  'receipt.test.exit': '退出码 {exit}｜{command}',
  'receipt.files.unknown': '数不出来（工作目录不是 git 仓库）',
  'receipt.files.thisRun': '{count} 个（这轮）',
  'receipt.files.workspace': '{count} 个（工作区当前，这轮没跑到验收）',
  'receipt.evidence.missing': '（这一轮没生成）',
  'receipt.rollback.unknown': '不知道',

  // ── 下一步（按 outcome 分支）────────────────────────
  'receipt.next.passed': '可以收工了。不满意的地方改要求重跑，别手改产物。',
  'receipt.next.passedUnverified':
    '质检和判据都过了，但没有跑外部测试——这个「过了」只覆盖要求，不覆盖「项目还能不能跑」。' +
    '配一条 testCommand（或者让它在 package.json / pytest 里能自动认出来）再跑一次，才拿得到完整证据。',
  'receipt.next.testFailed':
    '质检说按需求做完了，但项目自己的测试没过——两边对不上，先看测试报的是什么。' +
    '要么是这次改动弄坏了别的（改代码），要么这条测试本来就红（修测试或先把它排除）。' +
    '别为了让报告好看去改判据。',
  'receipt.next.stopped': '停在这儿是因为再跑也不会变好：要么自己动手，要么把要求放宽再跑。',
  'receipt.next.other': '看上面那几条断言，先改代码再跑一次；「继续」只重跑没过的部分。',

  // ── 证据摘要（project_run 返回给模型的那几行）────────
  'summary.evidence': '完成证据包：{path}',
  'summary.test.notRun': '· 测试 未跑（原因：{why}）',
  'summary.test.notRunNoCommand': '没有配置 testCommand',
  'summary.test.passedChecks': '· 测试 通过（Requirement.md 的判据全过）',
  'summary.test.passed': '· 测试 通过（exit {exit}）',
  'summary.test.failedChecks': '· 测试 未通过（Requirement.md 的判据有没过 / 判不了的）',
  'summary.test.failed': '· 测试 未通过（exit {exit}）',
  'summary.spend': '· 消耗约 {tokens} token ≈ ¥{cny}（插件按字符估算，金额按价目表折算；不是宿主账单）',
  'summary.retry': '· 重试 {total} 次（阶内 {stages}，返工 {reworks}，回滚 {rollbacks}）',
  'summary.files': '· 改动 {count} 个文件 +{added}/-{deleted} 行',
  'summary.risks': '· 残留风险 {count} 条',
}
