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
import { checkDependencies, sweepTmpDirs, tmpDirNames } from './paths.mjs'

const here = dirname(fileURLToPath(import.meta.url))

// 依赖没装好时先给一句能照着做的话，而不是让九套测试各报一次 ERRODE。
if (!checkDependencies()) process.exit(1)

const SUITES = [
  ['证据模块单测', 'evidence.test.mjs'],
  ['门控单测', 'gate.test.mjs'],
  ['门控接线与白名单', 'readiness-wiring.test.mjs'],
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
  // lite 是第三档，2026-12-10 的 M2 Batch 04 加的。它盯的不是「省了两次子会话」
  // 本身，而是省完之后结论还诚不诚实：没写判据就必须标未验证。
  ['轻量模式', 'lite-mode.test.mjs'],
  ['/flow-set 切模式', 'flow-set-mode.test.mjs'],
  // 第 1 阶的提问协议：先侦察、再按决策树一次问一个。这两套盯的是
  // 「能查到的别问」和「问题要带选项」——它们是话术，不是门禁，所以单独测。
  ['仓库自侦察', 'recon.test.mjs'],
  ['访谈协议与弱判据', 'interview.test.mjs'],
  ['project_context 工具', 'context-tool.test.mjs'],
  // 双语：第一套管词典对称性（漏一个键、变量名对不上都会红），
  // 第二套管「换了语言之后数字和机读字段一个都不许变」。
  ['中英词典对称', 'i18n-parity.test.mjs'],
  ['报告与账单双语', 'i18n-render.test.mjs'],
  ['Codex 适配器', 'codex-adapter.test.mjs'],
  ['codex 自动发现', 'codex-discovery.test.mjs'],
  ['CLI 入口：doctor / init / run', 'flow-cli.test.mjs'],
  ['账单与退出码', 'receipt.test.mjs'],
  ['预算熔断（估算 + 实报）', 'budget.test.mjs'],
  ['报告渲染', 'report-render.test.mjs'],
  ['报告能力清单', 'report-capabilities.test.mjs'],
  ['报告宿主对照', 'host-split.test.mjs'],
  ['summary 与返工上限', 'pipeline-summary.test.mjs'],
  ['状态栏看哪个目录', 'watch-root.test.mjs'],
  ['质检读预览图的路径', 'preview-path.test.mjs'],
  ['diff / 停机说明 / 盲区记忆', 'feedback.test.mjs'],
  ['状态栏 bundle 与进度条', 'client-bundle.test.mjs'],
  ['状态栏按钮的静默通道', 'panel-actions.test.mjs'],
  ['审美约束', 'aesthetic.test.mjs'],
  ['领域配置', 'domains.test.mjs'],
  ['桌面工具接线', 'desktop.test.mjs'],
  ['端到端流水', 'e2e.mjs'],
  ['断言执行器', 'qa-assertions.test.mjs'],
  ['断言端到端', 'assertions-e2e.mjs'],
  ['问题闭环', 'issue-loop.test.mjs'],
  ['问题引用校验', 'issue-citation.test.mjs'],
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
  // ── 2026-12-09 补的那批（要求 1-7 的回归）──────────────────
  // 都是先写红再改绿的：每条前面都贴着实测基线，修完转绿。
  ['判据：git config 子命令', 'deny-git-config.test.mjs'],
  ['判据：批处理参数注入', 'bat-quoting.test.mjs'],
  ['判据：strictEval 代码执行入口', 'deny-eval.test.mjs'],
  ['质检判词按词边界解析', 'verdict-parse.test.mjs'],
  ['台账以快照 diff 为准', 'ledger-truth.test.mjs'],
  ['越界改动判 FAIL 停机', 'out-of-bounds.test.mjs'],
  ['预算 0 表示不限', 'budget-zero.test.mjs'],
  // ── 2026-12-09 第二批（要求 8-16 的回归）──────────────────
  ['原子写只留一份实现', 'atomic-write-single.test.mjs'],
  ['文档说到的行为真存在', 'doc-claims.test.mjs'],
  ['发布包的门禁自洽', 'pack-types.test.mjs'],
  ['架构扫描与大函数表', 'arch-scan.test.mjs'],
  ['宿主不把参数交给 shell', 'codex-args.test.mjs'],
  // 可选宿主服务读不到时不能把整轮跑崩。2026-12-09 的 AB-150 重跑第一轮就是
  // 在规划段刚起步时被 `ctx.usage` 抛死的，判据一条都没跑到。
  ['可选宿主服务不崩', 'optional-ctx.test.mjs'],
  // 上下文超限不是普通失败：原 prompt 撞三次墙只是把同一份钱花三遍。
  // 2026-12-10 的 M1 Batch 03 补的，含各家措辞识别与「只精简一次」的行为。
  ['上下文超限只精简重试一次', 'context-overflow.test.mjs'],
  // ── 2026-12-10 M3 Batch 07 / 08：分批实施 ──────────────────
  // 第一套是纯函数：什么情况下分批、批次边界怎么进 prompt、台账坐标怎么带批号。
  ['分批清单与台账坐标', 'build-batch.test.mjs'],
  // 第二套真跑流水：小活不许被拆、大活真的分批、某一批超限就劈成两半。
  // 这三条都是行为断言，不是源码正则。
  ['分批实施跑真流水', 'batch-flow.test.mjs'],
  // ── 2026-12-10 审美修复（扩展计划书 A1 / A2）──────────────
  // 上一套验的是纯函数：归一、配额、锚点过滤。这一套真跑四阶，
  // 验「采集结果到底进没进库、没看图的轮次到底记没记战绩」。
  // 两条都得有：纯函数全是绿的而流水里没接上，是这轮修的那个断链的同款。
  ['审美采集跑真流水', 'aesthetic-flow.test.mjs'],
  // ── 2026-12-11 二战 Batch R2-1：七条 S0 的回归 ─────────────
  // 一组盯一条：解析翻盘（RT-037）、恒真 detect（RT-030）、回滚删文件
  // （RT-033/039）、伪造台账（RT-033①）、意图段注入（RT-031）、
  // 上一轮清单被清空（RT-052）。这批的共同点是「判错了会让用户丢东西」，
  // 所以每条测试前面都写着修之前实测到的是什么。
  ['二战 S0 六处根修', 'red2-guards.test.mjs'],
  ['三战 S1 安全收口', 'red3-guards.test.mjs'],
  ['三战封板 S0 收口', 'red4-guards.test.mjs'],
  // 0.16.1 补的：0.15.0 / 0.16.0 两版 CI 静态门禁一直是红的，本机一直是绿的。
  // 根因是 `commands/steer.mjs` 动态 import 了一个既不在 package.json、
  // 也没在 types/ 里声明的宿主模块——本机 node_modules 里碰巧有，CI 没有。
  // 这条测的不是「tsc 过不过」（那要看环境），是「依赖有没有靠环境凑」。
  ['依赖必须能装上或声明', 'host-module-types.test.mjs'],
  // ── 0.16.2 的四条 P0 ─────────────────────────────────────
  // 「命令被接受了，后果在很远的地方才现形」那一类：
  //   ① flow init 生成恒真判据，用户照着填完得到假通过
  //   ② --sandbox / --lang / --max-rework 列了允许值却从不校验
  //   ③ README 说「不上传代码或数据」，而子会话把文件内容发给模型服务
  //   ④ check:arch / check:pack 写在 scripts 里，包里没有那两个脚本
  // 每套都用行为断言（跑真的 CLI、读真的 package.json），不用源码正则。
  ['四条 P0 的回归', 'p0-fixes.test.mjs'],
  // 恒真判据在**流水入口**也被拦：project_run 才是主入口，CLI 那道闸
  // 不在那条路上。这一套验「一个子会话都不起就停」。
  ['恒真判据在流水入口被拦', 'tautology-flow.test.mjs'],
  ['0.16.3 全量缺陷与增强回归', 'v0163-fixes.test.mjs'],
  ['0.17.0 心跳权威状态机', 'heartbeat-authority.test.mjs'],
  ['0.17.1 对比度与工艺护栏', 'contrast-and-craft.test.mjs'],
  ['0.17.2 留白像素分析', 'whitespace.test.mjs'],
  // ── 2026-12-15 账单：跨断点累计 + 按阶段分账 ──────────────
  // 用户报的现象：跑完再问花了多少，只报最后一段。根因是每次续跑都 new 一个
  // 从 0 起步的 watchdog，`recordCost` 一覆盖就把旧账冲掉了。另一处缺口是
  // 从来没有「每段流水」的账——按模型分账说明谁贵，按阶段分账说明哪段该砍。
  ['账单：跨断点累计与按阶段分账', 'cost-accumulate.test.mjs'],
  ['账单：续跑后 state 里的 cost 是累计值', 'cost-resume-e2e.test.mjs'],
  // ── 0.18.0：效率与质检闭环 ───────────────────────────────
  // 这一版全部来自 ancient-lamps-deck 的真实长任务（总跨度 10.63 小时，
  // 有效初版产出只有 126 分钟，其余都烧在质检内耗上）。四套各对一处：
  //   · assertions 的 schema 接不住 null —— 在第 4 阶之前停下时整份结果被丢掉
  //   · 质检写临时脚本被判越界 —— 连停四次，每轮成果作废
  //   · 修得越多挂账越多 —— 19 条老问题一条没销，新开 14 条说已修
  //   · 喂图必失败 —— 0.4 秒 error，盲目重试三次，整阶崩溃
  ['0.18.0 assertions 允许 null', 'assertions-schema.test.mjs'],
  ['0.18.0 质检受控探测区', 'qa-tmp.test.mjs'],
  ['0.18.0 视觉质检与审美锚点', 'vision-qa.test.mjs'],
  ['0.18.5 检测报告核实问题', 'v0185-fixes.test.mjs'],
  ['1.0.0 运行修复与效率止损', 'v100-efficiency-and-guards.test.mjs'],
  // 测试自己不能留垃圾。这套盯的是「跑完 %TEMP% 里还剩不剩 pf-*」——
  // 2026-12-14 查到堆了 2651 个（约 5.7 MB，最早到 12-11），而它没有任何症状：
  // 测试全绿、退出码 0，只是临时目录一直涨。
  ['临时目录不留垃圾', 'tmp-cleanup.test.mjs'],
  ['配置默认值与 cordis.patch.yml 一致', 'config-defaults.test.mjs'],
  // 放在最后：它读 README / CONTRIBUTING / KNOWN_ISSUES 里的套数，
  // 必须拿上面这一整份清单算出来的数字去比，所以自己也得在清单里
  // ——读自己的时候顺手把「我加进来了」也算上。
  ['文档数字自洽', 'doc-numbers.test.mjs'],
  ['CHANGELOG 四段式', 'changelog-format.test.mjs'],
]

/**
 * 跑一套，顺手把它在系统临时目录里留下的东西清掉。
 *
 * 清理放这一层而不是逐个 `finally`：53 个测试文件、163 处 `mkdtemp`、
 * `rm(` 只有 140 处，差额是实测漏出来的（2026-12-14 查过一次，`%TEMP%`
 * 下堆了 2651 个 `pf-*` 目录，最早到 12-11）。逐个补靠人盯，加新测试照样漏；
 * 兜底加一次就永久生效。
 *
 * 按快照做差集，只删这一套新冒出来的那批——不碰并发跑的另一套、
 * 也不碰用户自己放在 `%TEMP%` 里的同名目录。
 */
function run(file) {
  return new Promise(resolve => {
    const before = tmpDirNames()
    const child = spawn(process.execPath, [join(here, file)], {
      cwd: here,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let text = ''
    child.stdout.on('data', chunk => {
      text += chunk
    })
    child.stderr.on('data', chunk => {
      text += chunk
    })
    child.on('close', code => {
      // 给子进程的文件句柄一点时间释放，Windows 上紧接着删容易 EBUSY
      setTimeout(() => resolve({ code, text, swept: sweepTmpDirs(before) }), 60)
    })
  })
}

const bad = []
for (const [label, file] of SUITES) {
  const { code, text } = await run(file)
  const pass = /^✅ pass (\d+)/mu.exec(text)
  const fail = /^❌ fail (\d+)/mu.exec(text)
  const total = /(\d+)\/(\d+) 通过/u.exec(text)
  const tally =
    pass !== null
      ? `${pass[1]} 通过${fail === null ? '' : ` / ${fail[1]} 失败`}`
      : total !== null
        ? `${total[1]}/${total[2]}`
        : code === 0
          ? 'ok'
          : '失败'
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
