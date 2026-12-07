/**
 * 一条命令跑完全部套件。
 *
 * 这个文件随包发布：下载解压后 `node tests/run-all.mjs` 就能验这个包本身，
 * 不用先装到别处。以前它在开发工作区里、不进包，于是 README 写「33 套全过」
 * 而用户拿到的压缩包里根本没有能跑的东西——那句数字对用户来说无从复核。
 *
 * 顺序按「越快、越可能出错先跑」：单测 → 接线 → 部署一致性 → 端到端。
 * 任何一套非零退出就整体失败，不跳过后面（后面几套的信息也有用）。
 */
import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkDependencies, LIVE_DIR } from './paths.mjs'

const here = dirname(fileURLToPath(import.meta.url))

// 依赖没装好时先给一句能照着做的话，而不是让九套测试各报一次 ERRODE。
if (!checkDependencies()) process.exit(1)

const SUITES = [
  ['证据模块单测', 'evidence.test.mjs'],
  ['门控单测', 'gate.test.mjs'],
  ['守护器单测', 'watchdog.test.mjs'],
  ['守护器心跳回归', '_heartbeat-regression.test.mjs'],
  ['长命令不被误判挂死', 'watchdog-busy.test.mjs'],
  ['会话事件签名', 'tool-events.test.mjs'],
  ['工具事件接线', 'stage-heartbeat-wiring.test.mjs'],
  ['熔断后复核产物', 'reconcile.test.mjs'],
  ['token 计数单测', 'watchdog-tokens.test.mjs'],
  ['装配冒烟：apply 到底挂上了什么', 'apply-wiring.test.mjs'],
  ['停止与继续', 'stop-resume.test.mjs'],
  ['命令把话送到模型', 'steer-command.test.mjs'],
  ['工作流目录门控', 'flow-gate.test.mjs'],
  ['交付模式', 'delivery-mode.test.mjs'],
  ['Codex 适配器', 'codex-adapter.test.mjs'],
  ['codex 自动发现', 'codex-discovery.test.mjs'],
  ['CLI 入口：doctor / init / run', 'flow-cli.test.mjs'],
  ['账单与退出码', 'receipt.test.mjs'],
  ['预算熔断（估算 + 实报）', 'budget.test.mjs'],
  ['报告渲染', 'report-render.test.mjs'],
  ['summary 与返工上限', 'pipeline-summary.test.mjs'],
  ['状态栏看哪个目录', 'watch-root.test.mjs'],
  ['质检读预览图的路径', 'preview-path.test.mjs'],
  ['diff / 停机说明 / 盲区记忆', 'feedback.test.mjs'],
  ['状态栏 bundle 与进度条', 'client-bundle.test.mjs'],
  ['审美约束', 'aesthetic.test.mjs'],
  ['领域配置', 'domains.test.mjs'],
  ['桌面工具接线', 'desktop.test.mjs'],
  ['端到端流水', 'e2e.mjs'],
  ['断言执行器', 'qa-assertions.test.mjs'],
  ['断言端到端', 'assertions-e2e.mjs'],
  ['问题闭环', 'issue-loop.test.mjs'],
  ['问题闭环端到端', 'issues-e2e.mjs'],
  ['补丁台账', 'patch-ledger.test.mjs'],
  ['原子写', 'atomic-write.test.mjs'],
  ['命令白名单', 'command-whitelist.test.mjs'],
  // 快照核心要真起 git、打十几张快照，比别的单测慢，放在单测段末尾
  ['快照核心', 'snapshot-core.test.mjs'],
  ['声明式流程', 'flow-schema.test.mjs'],
  ['中间阶段', 'extra-phase.test.mjs'],
  ['阶段级模型', 'stage-model.test.mjs'],
  ['面板数据', 'panel-report.test.mjs'],
  ['状态栏独立性', 'panel-independence.test.mjs'],
  ['完成契约', 'contract.test.mjs'],
  ['回归语料', 'bench-check.mjs'],
  ['工作流目录自动创建', 'flow-create.test.mjs'],
  // 「不写判据也能跑」那半边门：一条 check 都没有时放行但降级，
  // 一部分有、一部分没有时仍然拦。两种情形分开验。
  ['不写判据也能跑', 'no-check-run.test.mjs'],
  // 单价识别：带 provider 前缀的模型名不能认错档。真实配置里就是这么写的
  // （`workbuddy glm-5.3`），认错会同时污染预估和预算熔断。
  ['单价识别', 'price-prefix.test.mjs'],
  // 放在最后：它读 README / CONTRIBUTING / KNOWN_ISSUES 里的套数，
  // 必须拿上面这一整份清单算出来的数字去比，所以自己也得在清单里
  // ——读自己的时候顺手把「我加进来了」也算上。
  ['文档数字自洽', 'doc-numbers.test.mjs'],
]

function run(file) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [join(here, file)], {
      cwd: here,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let text = ''
    child.stdout.on('data', chunk => { text += chunk })
    child.stderr.on('data', chunk => { text += chunk })
    child.on('close', code => resolve({ code, text }))
  })
}

const bad = []
for (const [label, file] of SUITES) {
  const { code, text } = await run(file)
  const pass = /^✅ pass (\d+)/mu.exec(text)
  const fail = /^❌ fail (\d+)/mu.exec(text)
  const total = /(\d+)\/(\d+) 通过/u.exec(text)
  const tally = pass !== null
    ? `${pass[1]} 通过${fail === null ? '' : ` / ${fail[1]} 失败`}`
    : total !== null
      ? `${total[1]}/${total[2]}`
      : code === 0 ? 'ok' : '失败'
  console.log(`${code === 0 ? '✔' : '✖'} ${label.padEnd(16)} ${file.padEnd(24)} ${tally}`)
  if (code !== 0) bad.push({ label, file, text })
}

if (bad.length > 0) {
  console.log('')
  for (const item of bad) {
    console.log(`── ${item.label}（${item.file}）失败片段 ──`)
    // 以前这里按关键词过滤、只留 12 行，结果只剩一排 `name: 'AssertionError'`——
    // 真正有用的 actual / expected 全被滤掉了，在 CI 里等于没输出。
    //
    // 现在先抓 TAP 里失败用例的名字（CI 上不是 TTY，node --test 输出 TAP），
    // 再给尾部 40 行的上下文。
    const lines = item.text.split(/\r?\n/u)
    const notOk = lines.filter(line => /^\s*not ok /u.test(line))
    if (notOk.length > 0) {
      console.log('失败的用例：')
      for (const line of notOk) console.log(` ${line.trim()}`)
      console.log('')
    }
    console.log(lines.slice(-40).join('\n'))
    console.log('')
  }
}

console.log(bad.length === 0 ? `\n全部 ${SUITES.length} 套通过` : `\n${bad.length} 套失败`)
process.exit(bad.length === 0 ? 0 : 1)
