/**
 * English dictionary. Its key set and placeholder names must match `zh-CN.mjs`
 * exactly — `tests/i18n-parity.test.mjs` checks every key both ways.
 *
 * Two things are deliberately NOT translated: the keys and enum values inside
 * `Completion_Evidence.json` (`passed` / `blocked` / `requirement_met` …) and
 * the front-matter fields of `QA_Report.md`. Those are read by scripts; turning
 * them into prose would break every downstream consumer.
 *
 * @type {Record<string, string>}
 */
export const EN = {
  // ── common ────────────────────────────────────────────
  'common.dash': '—',
  'common.unknownProject': '(unknown project)',
  'common.estimated': 'estimated',
  'common.actual': 'reported',
  'common.notReported': 'not reported',
  'common.none': '(none)',

  // ── conclusion ────────────────────────────────────────
  'conclusion.verified.label': 'Verified',
  'conclusion.verified.text': 'The external test actually ran and exited {exit}.',
  'conclusion.testFailed.label': 'Test failed',
  'conclusion.testFailed.text':
    'QA says the work matches the requirements, but the external test exited {exit}. Those two disagree — settle it before shipping.',
  'conclusion.unverified.label': 'Unverified',
  'conclusion.unverified.text':
    'QA and the checks passed, but no external test ran. This report does not cover whether the project still builds.',

  // ── report: overall ───────────────────────────────────
  'report.title': '# Delivery report: {project}',
  'report.conclusion': '**Verdict: {label}** — {text}',
  'report.summary': '{project}: {label} | {files} files changed | {rework} reworks | {tokens} real tokens',

  // ── report: what this is ──────────────────────────────
  'report.section.what': '## What this is',
  'report.intent.missing': '(no intent recorded in the evidence pack)',
  'report.field.generatedAt': '- Generated at: {value}',
  'report.field.startedAt': '- Started at: {value}',
  'report.field.host': '- Host: {value}',
  'report.field.hostVersioned': '- Host: {host} ({version})',
  'report.field.sandbox': '- Sandbox: {value}',
  'report.field.mode': '- Pace: {value}',
  'report.field.hostNote': '- Host note: {value}',

  // ── report: host note ─────────────────────────────────
  'report.host.dsh.estimated': 'Cost is estimated from characters; measured 4.5–9.9× under the real bill',
  'report.host.dsh.actual': 'Cost comes from what the host reported',
  'report.host.dsh.tail': 'Stage models are discovered from the local catalog; a wrong name is rejected at startup.',
  'report.host.codex.estimated':
    'Claims to be codex but no real usage arrived this run, so the cost is still estimated (4.5–9.9× under the real bill)',
  'report.host.codex.actual': 'Cost comes from the usage codex reports each turn',
  'report.host.codex.tail':
    'There is no model catalog on this path: whatever you pass to --model is used, and a wrong name only fails at that stage.',
  'report.host.unknown.estimated': 'No reported usage this run, so the cost is still estimated',
  'report.host.unknown.actual': 'This run received reported usage from the host',
  'report.host.unknown.text': 'Unrecognised host; cost and model-name handling are unconfirmed ({cost}).',

  // ── report: external test ─────────────────────────────
  'report.section.test': '## External test',
  'report.test.notRun': '**It never ran.** {note}',
  'report.test.scope':
    'This report does not cover whether the project still builds — only whether the requirements were met.',
  'report.test.noCommand': '(command was not recorded)',
  'report.test.exit': 'Exit code **{exit}**.',
  'report.test.exitWithTime': 'Exit code **{exit}**, took {ms} ms.',

  // ── report: changed files ─────────────────────────────
  'report.section.files': '## Changed files ({count})',
  'report.files.empty': '(no file changes were recorded this run)',
  'report.files.header': '| File | Change | Added | Deleted |',
  'report.files.row': '| `{path}` | {change} | {added} | {deleted} |',

  // ── report: requirements ──────────────────────────────
  'report.section.requirements': '## Requirements and checks',
  'report.requirements.count': '- {count} requirements',
  'report.requirements.verdict': '- QA verdict: {value}',
  'report.requirements.observations': 'Notes QA wrote down:',

  // ── report: spend ─────────────────────────────────────
  'report.section.spend': '## Spend',
  'report.spend.estimatedWarning':
    '> **This cost is an estimate, not a bill.** The host reported no real usage, so the amount is derived from the ' +
    'character count of the conversation body. Measured 4.5–9.9× under the real bill: it cannot see the system prompt or tool round-trips.',
  'report.spend.header': '| | tokens | converted amount |',
  'report.spend.actualRow': '| Host reported | {tokens}{cached} | host does not report money |',
  'report.spend.actualCached': ' (cache hits {cached})',
  'report.spend.estimatedRow': '| Plugin estimate | {tokens} | {usd} / {cny} |',
  'report.spend.basis':
    'The amount column is **tokens × the plugin price table**, not a bill from the host. The host reports tokens; it never reports what it charged.',
  'report.spend.ratio':
    'The estimate is only **{pct}%** of what was reported — it counts the conversation body only, not the system prompt or tool round-trips.',

  // ── report: budget ────────────────────────────────────
  'report.section.budget': '## Spend cap',
  'report.budget.text': 'The cap is {limit} and it was enforced on the {basis} side ({enforced}) — {state}.',
  'report.budget.basis.actual': 'what the host reported',
  'report.budget.basis.estimated': 'the estimate',
  'report.budget.state.exceeded': '**this run went over it**',
  'report.budget.state.within': 'it did not go over',
  'report.budget.note.default':
    'The cap trips **before** a call: once exceeded, no new subagent starts, and the one already running finishes.',
  'report.budget.none': 'The evidence pack has no budget record (the watchdog was off, or this is an older version).',

  // ── report: capabilities (markdown and HTML share these) ─
  'report.section.capabilitiesMarkdown': '## How far to trust this report (capabilities)',
  'report.section.capabilities': '## Capabilities',
  'report.capabilities.lead':
    'Which capabilities worked in this environment decides which numbers above need an asterisk:',
  'report.capabilities.row': '- **{label}**: {detail}',
  'report.capabilities.listItem': '**{label}**: {detail}',
  'report.capabilities.empty':
    'This evidence pack recorded no environment capabilities (generated before 0.14.4), so rollback and cost availability are unrecorded.',
  'report.capabilities.allReady': 'Every environment capability that was probed is available.',
  'report.capabilities.ready': 'available',
  'report.capabilities.missing': 'unavailable',
  'report.capabilities.unknown': 'unknown',

  // ── report: rework and rollback ───────────────────────
  'report.section.rework': '## Reworks and rollback',
  'report.rework.total': '- {total} retries in total (in-stage {stages}, rework {reworks}, rollback {rollbacks})',
  'report.rework.stageCalls': '- {count} subagent calls, one or more per stage',
  'report.rework.snapshots': '- Snapshot rollback: {value}',
  'report.rework.snapshotsUsed': '{count} times',
  'report.rework.snapshotsNever': 'never used',

  // ── report: risks ─────────────────────────────────────
  'report.section.risks': '## Remaining risks ({count})',
  'report.risks.empty': '(no risks recorded)',

  // ── report: HTML-only labels ──────────────────────────
  'report.html.title': 'Delivery report · {project}',
  'report.html.subtitle': 'Delivery report · {value}',
  'report.html.section.what': 'What was done',
  'report.html.section.test': 'External test',
  'report.html.section.files': 'Changed files · {count}',
  'report.html.section.requirements': 'Requirements and checks',
  'report.html.section.spend': 'Spend',
  'report.html.section.capabilities': 'How far to trust this report (capabilities)',
  'report.html.section.rework': 'Reworks and rollback',
  'report.html.section.risks': 'Remaining risks · {count}',
  'report.html.field.host': 'Host',
  'report.html.field.sandbox': 'Sandbox',
  'report.html.field.mode': 'Pace',
  'report.html.field.startedAt': 'Started at',
  'report.html.field.hostNote': 'Host note',
  'report.html.th.file': 'File',
  'report.html.th.change': 'Change',
  'report.html.th.added': 'Added',
  'report.html.th.deleted': 'Deleted',
  'report.html.th.tokens': 'tokens',
  'report.html.th.amount': 'converted amount',
  'report.html.row.hostReported': 'Host reported',
  'report.html.row.cacheHit': '  of which cache hits',
  'report.html.row.pluginEstimate': 'Plugin estimate',
  'report.html.hostNoAmount': 'host does not report money',
  'report.html.requirements': 'Requirements: <strong>{count}</strong> · QA verdict: <strong>{verdict}</strong>',
  'report.html.rework.total': 'Retries',
  'report.html.rework.stageCalls': 'Subagent calls',
  'report.html.rework.snapshots': 'Snapshot rollback',
  'report.html.rework.calls': '{count} calls',
  'report.html.copy': 'Copy result summary',
  'report.html.copied': 'Copied',
  'report.html.copyFallback': 'Selected — press Ctrl+C',
  'report.html.footer':
    'Generated by dsh-project-flow. The data comes from Completion_Evidence.json in the same directory; this page only renders it and adds no judgement.',

  // ── report: reproduce ─────────────────────────────────
  'report.section.reproduce': '## How to reproduce',
  'report.reproduce.lead':
    'This report was rendered from the evidence pack below; keep it and the numbers can be recomputed:',
  'report.reproduce.schema': '- Evidence schema version: v{version}',

  // ── receipt (the CLI closing block) ──────────────────
  'receipt.badge.passed': 'PASS',
  'receipt.badge.passedUnverified': 'PASS | external test not verified',
  'receipt.badge.passedUnverifiedStrict': 'FAIL | no external test (strict mode)',
  'receipt.badge.testFailed': 'FAIL | QA passed but the test failed',
  'receipt.badge.stage': '{badge} | stopped at stage {stage}',
  'receipt.line.requirements': '  Requirements: {passed}{total} met',
  'receipt.line.checks': '  Checks: {passed}{total} passed{failed}',
  'receipt.line.checksFailed': ' ({failed} failed, {unverified} undecidable)',
  'receipt.line.test': '  External test: {value}',
  'receipt.line.files': '  Files changed: {value}',
  'receipt.line.rework': '  Reworks: {count}',
  'receipt.line.evidence': '  Evidence: {value}',
  'receipt.line.rollback': '  Rollback: {value}',
  'receipt.line.verdict': 'Verdict: {value}',
  'receipt.line.observations': 'What QA noted:',
  'receipt.line.openIssues': 'Still unresolved:',
  'receipt.line.next': 'Next: {value}',
  'receipt.notVerified': 'not verified yet',
  'receipt.test.noRecord': 'no external test on record',
  'receipt.test.notRun': 'did not run',
  'receipt.test.notRunWhy': 'did not run ({why})',
  'receipt.test.noCommand': '(command was not recorded)',
  'receipt.test.exit': 'exit {exit} | {command}',
  'receipt.files.unknown': 'cannot be counted (working directory is not a git repo)',
  'receipt.files.thisRun': '{count} (this run)',
  'receipt.files.workspace': '{count} (current workspace; this run never reached acceptance)',
  'receipt.evidence.missing': '(not produced this run)',
  'receipt.rollback.unknown': 'unknown',

  // ── next step (by outcome) ────────────────────────────
  'receipt.next.passed':
    'You can wrap up. If something is off, change the requirement and rerun — do not hand-edit the output.',
  'receipt.next.passedUnverified':
    'QA and the checks passed, but no external test ran — that "pass" covers the requirements, not whether the project still builds. ' +
    'Set a testCommand (or let it be detected from package.json / pytest) and run once more to get the full evidence.',
  'receipt.next.testFailed':
    'QA says the work matches the requirements, but the project’s own test failed — the two disagree, so look at what the test says first. ' +
    'Either this change broke something else (fix the code), or that test was already red (fix it or exclude it). ' +
    'Do not loosen the check to make the report look good.',
  'receipt.next.stopped':
    'It stopped here because another round would not improve anything: either do it yourself, or loosen the requirement and rerun.',
  'receipt.next.other':
    'Start with the assertions above, fix the code, and run again; "continue" only reruns what failed.',

  // ── evidence summary (the lines project_run hands back) ─
  'summary.evidence': 'Evidence pack: {path}',
  'summary.test.notRun': '· Test: did not run ({why})',
  'summary.test.notRunNoCommand': 'no testCommand configured',
  'summary.test.passedChecks': '· Test: passed (every check in Requirement.md is green)',
  'summary.test.passed': '· Test: passed (exit {exit})',
  'summary.test.failedChecks': '· Test: failed (some checks in Requirement.md failed or could not be decided)',
  'summary.test.failed': '· Test: failed (exit {exit})',
  'summary.spend':
    '· Spent about {tokens} tokens ≈ ¥{cny} (estimated from characters, converted with the price table; not a host bill)',
  'summary.retry': '· Retries: {total} (in-stage {stages}, rework {reworks}, rollback {rollbacks})',
  'summary.files': '· Changed {count} files, +{added}/-{deleted} lines',
  'summary.risks': '· {count} remaining risks',
}
