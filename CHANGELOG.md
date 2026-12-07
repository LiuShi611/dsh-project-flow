# 更新日志

dsh-project-flow 的版本变更。版本号遵循语义化版本。

这里放当前主版本线（0.14.x）的完整记录。上一代往下的 28 个版本在 [docs/CHANGELOG_ARCHIVE.md](docs/CHANGELOG_ARCHIVE.md)，按版本号搜。

## 先说这一版

**0.14.4**（2026-12-07）—— 门面问题，功能没变。

npm 页面上那句 description 一直是半句话。本地 `package.json` 是 406 字符、结尾完整，tarball 里也是 406，但 registry 存的是 **255 字符**，断在 `a snapshot diff and a machine-readable c`。包没坏，是那个字段存不下。压到 115 字符。

攒在这一版里的还有：keywords 从 8 个补到 15 个、README 第一屏重排（五个徽章 + 许可上提 + 支持矩阵 + 别装错包）、六处文档跟代码对不上（静默窗口写的 15 分钟实际 60 分钟）、四份新文档三个模板、CHANGELOG 从 115 KB 拆成两份。

测试 45 套全绿。

## 怎么读

每节大致四段：**为什么**、**实锤**、**改了什么**、**测试**。实锤贴的都是当时真挂过的案例，不是设计意图——挂了才写，没挂过的不编。

**老章节里的数字和说法一律不改。** 那是当时的实话，改了就成了编历史。测试套数最明显：0.10.0 是 28 套，0.13.0 是 39，0.13.1 是 41，0.13.2 到 0.13.6 是 42，0.13.7 是 43，0.14.0 起 45。每节按当时的数字写，不追平。要看现在多少，`npm test` 自己数。

## 版本节奏，以及为什么它一度是错的

前 9 天发了 32 个版本。**12-05 一天 11 版，12-06 一天 10 版**，两天占三分之二。

这是错的，而且是两种错。

**一是信号反了。** 测试和 CI 在说「45 套全绿、四个组合都过」，版本号在说「天天出事」。看的人只会信后者——他看不到测试，只看得到版本历史。

**二是版本号的语义被稀释了。** patch 号本来该表示「修了个值得知道的问题」，被用成了「我干完一件事就 +1」。`0.13.6` 那版代码一行没改，只是文档跟上；这种完全可以攒进下一个功能版本。

已经发出去的收不回来——npm 不允许删 72 小时以上的版本。所以这段历史留着，不粉饰，也不改日期。

从 0.14.4 起按新规矩来：

- **一天最多一版**，只有线上坏了才破例（数据丢失、安全问题、装了起不来）
- **小修攒着**，攒到「用户升级后能感觉到变化」再发。判断标准不是改了几个 commit
- **隔一夜再发**，同一天里绝不出第二版。今天改完今天不发，留到下一个发布窗口

完整规则在 [CONTRIBUTING.md](CONTRIBUTING.md#多久发一次)。

## 这一代有哪几个

| 版本 | 日期 | 一句话 |
|---|---|---|
| 0.14.4 | 12-07 | description 压到 registry 存得下的长度；文档校对六处；CHANGELOG 拆两份 |
| 0.14.3 | 12-06 | benchmark 运行产物混进 npm 包；文档 token 口径跟上实报 |
| 0.14.2 | 12-06 | benchmark 抓出的误伤：判据全过、产物正确，被两条互相矛盾的问题压回去返工到上限 |
| 0.14.1 | 12-06 | CI 逼出来的三个真 bug；提示词里那对互相打架的要求 |
| 0.14.0 | 12-06 | 预算改按宿主实报控，每次调用前查；证据包 schema v3 |

---

## [0.14.4] - 2026-12-07

外部拿 0.14.3 逐条核了一遍，挑出来的是「门面」问题：包没坏，但 npm 页面上、文档里看到的东西不对。

### 一、npm 上那句 description 是半句话

本地 `package.json` 里是 406 字符，结尾完整（`...safe (four gated stages) for long jobs.`）。tarball 里也是 406。

但 registry 存的是 **255 字符**，结尾断在 `a snapshot diff and a machine-readable c`。也就是说包本身没问题，是那个元数据字段存不下——用户打开 npm 页面看到的就是这半句，从有 description 那天起一直如此。

压到 115 字符：

> Delivery control for AI agents: exit-code checks decide the verdict, exact rollback, spend capped before each call.

原来那段想说的是五件事（判据定结论、补丁台账、快照 diff、证据包、预算前置），塞进 255 个字符里必然截断。砍到三件主要的，剩下的交给 keywords 和 README 第一屏。

### 二、keywords 从 8 个补到 15 个

加了 `codex` `claude-code` `ai-agent` `verification` `rollback` `evidence` `ci`。原来八个全在 DSH 生态里，搜「agent 验证」「回滚」「CI 门禁」这类词的搜不到。

### 三、README 第一屏重排

五个徽章并排：npm 版本、下载量、CI、node、许可。

定位句下面紧跟一行「纯本地运行，不起外部请求、不上传代码或数据」加许可摘要——许可原来要翻到 440 行才看得到，现在是第一屏。

新增「别装错包」一节。npm 上有名字相近的包，写清哪个是哪个、能不能同时装。

「环境要求」改成表：Node 20/22 支持，24 没验过；Windows 是主力开发环境，Linux 有 CI 覆盖，macOS 只有一个外部数据点；git 和 Codex CLI 各是什么时候需要。

### 四、文档跟代码对不上，改了六处

逐篇核 `docs/anchors/` 和实现，不是通读印象，是对着代码里的常量和分支一条条比。抓到六处，全是 0.11.0 放宽静默窗口之后没跟上的：

| 文档 | 原来写的 | 实际 |
|---|---|---|
| `anchors/watchdog.md`、`FEATURES.md` | 静默窗口 规划 5 / 实施 15 / 质检 15 分钟 | **30 / 60 / 60** |
| `FEATURES.md` | `silentMsPlan` 默认 300000 | **1800000** |
| `FEATURES.md` | `silentMsBuild` / `silentMsCheck` 默认 900000 | **3600000** |
| `anchors/watchdog.md` | 预算「按字符估算的累计花费到线」 | **估算与宿主实报取大** |
| `anchors/diff-reconciliation.md` | diff 超长只给前 8000 字符 | **24000**（`DIFF_LIMIT_CHARS`） |

静默窗口那处错得最狠：文档写 15 分钟，实际 60 分钟，差四倍。照着文档判断「跑这么久是不是卡死了」，会判错；照着调参也会调错。

核过没问题的一并记下，省得下次再核：白名单九类命令、`checkAllowedCommands` 只能加不能减、单条超时 120000ms、尾部 8000 字符、连着 5 条找不到降级、`SCORE_FLOOR = 95`、`STAGE_IO` 四行、issue 三轮回 open 停机 / 超 50 条标 `deferred`。

### 五、四份新文档、三个模板

- `docs/TROUBLESHOOTING.md`：六章，装不上 / 跑不起来 / 结果不对 / 平台差异 / 回滚 / 卸载清理。每条都是「看到什么 → 为什么 → 现在做什么」
- `docs/KNOWN_ISSUES.md`：三类，明确的取舍、已知的洞、没验过的
- `CONTRIBUTING.md`、`SECURITY.md`
- `.github` 的 `bug.yml`、`feature.yml`、PR 模板（含「改了判定逻辑吗」「bench 过了吗」两个勾选）

排错手册里的版本号逐个查过 CHANGELOG：`/flow` steer 是 0.9.3 修的，Windows 命令名解析是 0.9.1，`%` / `!` 转义是 0.10.1。初稿写的 0.13.4 和 0.14.0 是错的，核完改的。

### 六、CHANGELOG 从 115 KB 拆成两份

1762 行、32 个版本，翻不动。

- `CHANGELOG.md`：当前主版本线（0.14.x），19.2 KB
- `docs/CHANGELOG_ARCHIVE.md`：0.13.9 及更早 28 个版本，98 KB

**正文一个字没改**，只搬位置和加索引。搬之前写了验证脚本，从 `git show HEAD:CHANGELOG.md` 取原文件按版本切段，跟新拆的两份逐版本比对——32 个版本每节内容逐字相同才算过。本文件第 19 行那句「老章节里的数字不改」对重排同样生效，重排不能变成改写。

`package.json` 的 `files` 加 `!docs/CHANGELOG_ARCHIVE.md`：历史日志装在包里没用，想查的人会上 GitHub。副作用是包反而小了，594 563 → 564 653 字节。

### 测试

45 套全绿。

跑的过程中 `stop-resume.test.mjs` 偶发失败一次（「等不到：续跑跑完」），单跑 16/16 通过，重跑全量也过。那套用 `until()` 等条件成立，对机器负载敏感，跟这次改动无关——记在这里免得下次误判。

---

## [0.14.3] - 2026-12-06

发布级问题，两处。都是「文档和包里的东西对不上」，功能没变化。

### 一、npm 包里混进了 benchmark 的运行产物

`package.json` 的 `files` 里写的是 `"bench/"`——整棵目录进包。而 `bench/e2e/results/` 是跑 benchmark 时才生成的临时目录，`.gitignore` 里明明写着要排除，git 确实没收，**但 npm 的 `files` 白名单不看 git，照收不误**。

后果两条，都是用户看得见的：

- 包里带着我本机的绝对路径（盘符 + 仓库目录 + `bench\e2e\results\work\...`），出现在 `raw.json` 的 `tail` 字段里。
- `raw.json` 只留了最后一次运行的那一条（复测时只重跑了第二个任务），而文档写的是三个任务。用户打开一看：说好的三个，怎么只有一条？

改法：`files` 里的 `"bench/"` 拆成四条精确路径——`bench/run.mjs`、`bench/corpus/`、`bench/e2e/run.mjs`、`bench/e2e/tasks/`。脚本和任务留着（别人能自己重跑），只有 `results/` 被挡在包外。手上那两份半截的 `raw.json` / `summary.json` 直接删了——机器产物，重跑就有，留着只会误导。

`docs/BENCHMARK.md` 补了一段：这个目录不入库也不入包，它只记「最近一次跑了什么」，重跑就覆盖；报告里的表才是完整一轮的数据，两边不一致是正常的。

### 二、两份文档还在说「token 只能按字符估算」

0.14.0 起 Codex 模式已经能收宿主实报的用量，预算闸也是「估算与实报取大的那个」比。文档没跟上，还在说「要真实数字得从 provider 侧拿，插件这一层做不到」。

改了四处，口径统一成一句话：

> DSH 子会话拿不到 usage，退回字符估算；Codex 模式优先用宿主实报的 token，两个数取大的那个去比上限。

- `docs/anchors/cost-accounting.md`：预算闸那条从「按估算值算，到线就停」改成每次调用前查、两侧取大，并写明只有宿主完全不报时它才真的只是估算闸。
- `docs/FEATURES.md`：「明确做不到的」第 3 条、预算闸表、证据包 `cost_incurred` 那一行。
- `README.md`：证据段补一句实报那一侧也在同一格里。

另外两份文档里给用户照抄的路径也换了占位：`README.md` 的配置路径写成 `C:\Users\<你的用户名>\.dsh\project-flow.json`（原来是我的用户名），`docs/LAUNCH.md` 里那句「源码在 D 盘的某个 clone」不再写死绝对路径。

**本文件历史章节里的本机路径也一并换成了占位。** 事实一个没动——提交次数、字节数、目录名照旧，只是把盘符和用户名去掉了，那些字符串对读者没有信息量。上一版这里写的是「不改历史」，但一条本机路径不构成本身的事实，删掉它不算编历史；改数字才算。

测试仍是 45 套，全绿。

---

## [0.14.2] - 2026-12-06

一个由 benchmark 抓出来的真 bug：**判据全过、产物正确，却被质检的主观意见压回去返工到上限。**

### 怎么现形的

端到端 benchmark 的第二个任务（见 [docs/BENCHMARK.md](docs/BENCHMARK.md)）：要求「修 add，并让 `node --test` 全绿」，但测试文件里还有一条 `multiply` 的断言，而 `multiply` 也写错了——任务书没点名它。

第 1 轮模型把两个都改了，两条判据全过。质检却提了两条互相矛盾的问题：

- Q-001「改了任务没要求修的 multiply，超出范围」→ 要求改回去
- Q-003「multiply 让测试红」→ 要求改对

照哪条改都是错。模型来回横跳，返工上限用完，28 分钟，0 token（没走到验收，证据包都没生成）。最终产物其实是对的，流程判了「未通过验收」。

### 根因是一句提示词

`prompts/rules.mjs` 里：

```
判 FAIL：有一条要求没做到、做错了、或做多了，就是 FAIL。
```

「做多了」直接判 FAIL。而要求里写着「测试全绿」，要全绿就必须改 multiply。两条要求天生冲突，模型只能二选一，然后死锁。

一半责任在任务书（`constraints` 没写清能不能改 multiply），但「矛盾要求应当早停」这件事插件确实做不到。

### 改了两处

1. **「改动超出要求」不等于 FAIL。** 判法是「去掉这处改动，判据还过不过」——过不了说明它是必要的，别提。只有去掉它判据照样全过的多余改动才算问题，而且记 P2，不当 FAIL 的理由。
2. **要求本身打架时只报一条。** 两条 pass 条件互斥的 issue 会让下一轮怎么做都过不了。应该只写一条，说清是哪两条要求冲突，让人去改任务书。

### 复测

同一个任务，同一个模型：**1 682 秒 → 542 秒，误伤 → 诚实，返工 2 次 → 0 次。**

45 套测试全过。

---

## [0.14.1] - 2026-12-06

加了 CI 之后跑出来的三个真 bug。它们都有同一个特点：**只有换个环境才现形**，本机永远不会碰到。

### 1. `flow run` 的检查顺序错了

codex 检查写在最前面。没装 codex 的机器上，任务书写错的真实原因会被「找不到 codex」盖住——用户按提示去装 codex，装完再跑，才发现真正的问题是第 3 条要求没写 check。

这跟测试无关，是路径问题：本机装着 codex，这一行永远不触发。

现在改成：

```
读任务书 → 读配置 → 查判据覆盖 → 查 codex → dry-run
```

谁的问题先说谁。任务书缺判据跟装没装 codex 无关，装 codex 也不是改任务书能解决的。

### 2. `doctor` 有 blocker 时只列问题，不给下一步

```diff
  结论：还有 1 件要处理：
    - 装 Codex CLI，或者用环境变量 CODEX_CLI_PATH 指到 codex 可执行文件。
+
+ 下一步 —— 按上面几条逐个解决，再跑一次 flow doctor 确认；只缺 codex 的话，
+ 装完 Codex CLI 或者用 CODEX_CLI_PATH 指过去就行，DSH 插件本身不依赖它。
```

只有全绿那条分支写了「下一步」，有缺项的那条反而没有。反了。

### 3. `run-all` 把失败详情滤掉了

失败片段按关键词过滤、只留 12 行，结果只剩一排 `name: 'AssertionError'`，`actual` / `expected` 全被滤掉。在 CI 里等于没有输出——看得出红，看不出为什么红。

现在先打 TAP 的 `not ok` 用例名，再给尾部 40 行上下文。

### 测试：五处 Windows 路径断言改成按平台造样本

CI 第一轮在 Linux 上红了 6 套。其中 5 套不是代码问题，是断言里的路径样本只有 Windows 上有意义——`isAbsolute('C:\\work')` 在 Linux 上是 `false`，同一份断言会走去验「相对路径」那条分支，验的东西已经变了。

| 文件 | 原来的样本 | 现在 |
|---|---|---|
| `flow-gate` | `C:\work`、`C:\Users\someone\流向` | 过一层 `P()`，盘符换根、反斜杠换正斜杠 |
| `codex-discovery` | `%LOCALAPPDATA%\OpenAI\Codex\bin` | Windows 那套；其它平台用 `~/.codex/bin` |
| `command-whitelist` | `D:/evil/node.exe`、`C:node.exe` | 加 `needWin`（这个变量早就定义了，只是三条断言一直没接上） |
| `flow-create` | `C:\我就要这里` | 按平台造，两个平台验同一件事 |
| `qa-assertions` | `C:\tools\node.exe` | Windows 用盘符路径，其它用 `/opt/evil/node` |

没有一条是靠 skip 变绿的。

`flow-cli` 的 `run()` 也改成注入假 codex（`CODEX_CLI_PATH` 指一个空文件）：CI 机器上没有 codex，所有走 `run` 的测试都会停在「找不到 codex」，那验的是环境不是代码。顺带把 `--dry-run` 那条的 `t.skip` 去掉了——以前本机没 codex 就跳过，等于这条路从来没在 Linux 上验过。

### 结果

45 套在 `ubuntu-latest` 和 `windows-latest` 上、node 20 和 22 下全过。共跑了 5 轮 CI 才全绿，前四轮每轮都揪出新的平台假设。

---

## 持续集成（2026-12-06，不属于任何版本）

`.github/workflows/test.yml`：ubuntu 和 windows 各跑 node 20 / 22，四个组合，每个都执行 `node tests/run-all.mjs`。

加它是因为 45 套测试之前**只有本机能跑**。任何人点进仓库只看到代码，看不到它跑不跑得通——「我有 45 套测试」这句话当时没法验证。现在 README 挂着徽章，绿色是公开可查的。

顺带把 `@deepseek-ai/schemastery` 加进 `devDependencies`（peer 仍然是 optional）。测试要 import `index.js`，而它走到 `config/schema.mjs`，本地 `npm i` 之后测试才能跑；装插件的人不受影响。

**Linux 那条专门验了一件事**：`bin/flow.mjs` 的行尾必须是 LF。CRLF 会让她在 Unix 上直接报 `/usr/bin/env: 'node\r': No such file or directory`，`npm publish` 也会被硬拒（`ERR_PNPM_BIN_CRLF`）。这个坑 0.13.0 引入 `bin/` 起就埋着，本机工作区永远是 LF，永远看不出来——只有真在 Linux 上 checkout 一次才验得实。

---

## 关于 0.3.0 到 0.8.0 之间的记录

这段时间的版本号确实存在过，但**没有按版本留下发布记录**，原因是过程性的：

- 仓库只在 2026-11-25 提交过 7 次，全部是 0.3.0 那天的；
- 之后 3300 多行改动一直留在工作区里没提交、没打 tag；
- 每次打包只是把 `package.json` 的 `version` 改个数字，没有同步写文档。

所以下面这份历史是**从实物还原的**：每一段都指得出依据的文件（补丁、基线、文档、包），不是凭印象补的。凡是有实物能对上的，写清楚；对不上的，标明。

---

## [0.14.0] - 2026-12-06

三件事：预算真的能卡住了，退出码能有严格模式了，证据包能渲染成人看的东西了。

前两件都是从 0.13.8 那次真跑 codex 的数据里长出来的——估 2213 token、实报 113356，差 50 倍。一个把「成本控制」写在脸上的工具，自己的预算拿那个小数字当依据，说不过去。

### 1. 预算按实报卡，而且超了不放过

以前 `BudgetBreaker` 只认按字符估的 token。现在每次起子会话之前，pipeline 先把 `ctx.usage()`（宿主报的真账）喂进预算器，判断时**估算和实报取大的那个**。

取大而不是取某一个，因为两边各有洞：

- 估算漏掉系统提示词、工具调用往返、每轮重发的上下文——实测只有实报的 2%；
- 实报是滞后的，当前这一轮还在飞时它还没更新。

顺带堵了一个更难发现的洞：**预算超限以前会被故障复核吞掉**。

`reconcileAfterFault` 只问「产物达标没有」，预算超限和静默熔断走同一条路——产物刚好达标就按「实施已完成」继续进质检，下一阶的开销照走。0.13.x 里预算按字符估，几乎不可能真超，所以从没暴露；实报接进来之后它会变成常态。

现在预算超限单独判 `BUDGET_EXCEEDED`，不做复核，直接停。

证据包 `cost_incurred.budget` 三个数分开摆：

```json
"budget": {
  "limit_usd": 10,
  "estimated_usd": 0.0022,
  "actual_usd": 0.16,
  "enforced_usd": 0.16,
  "basis": "actual",
  "exceeded": false
}
```

`basis` 说明这次卡在哪一边。只给一个数的话，事后没法判断「这一轮到底控住没有」。

### 2. `--strict-verification`

`passed_unverified`（质检过了但没跑外部测试）默认返回 0——判据层确实验过了，缺的只是项目级测试，把它算成失败会让纯文档项目永远红。

但 CI 和评审看的不是这个语境：一个 exit 0 在他们眼里就是「验证通过」。所以给一个严格模式：

| 结论 | 普通模式 | 严格模式 |
|---|---|---|
| `passed` | 0 | 0 |
| `passed_unverified` | 0 | **1** |
| `test_failed` | 1 | 1 |

抬头也跟着变：严格模式下 `PASS｜外部测试没验` 变成 `FAIL｜没有外部测试（严格模式）`——不能 exit 1 配一个 PASS 开头，CI 日志里那种组合最伤人。

配置项 `strictVerification` 等价于每次带 `--strict-verification`。

### 3. `flow report`

```sh
flow report                       # markdown
flow report --format html --out r.html
flow report --format json
```

只读证据包和 `state.json`，不改任何东西。三种格式同一份数据。

HTML 是单文件：样式内联、不引外部资源、离线可看、带「复制结果摘要」按钮，还有打印样式。页面上一眼能看到结论、做了什么、外部测试跑没跑、改了几个文件、真实 token 和估算差多少、返工几次、有没有回滚、剩余风险。

用户在意图里写的 `<script>` 会被转义——测试里专门有一条守这个。

### 测试

43 套加到 45 套：

- 新增 `tests/budget.test.mjs`（14 条）：估算/实报取大、累计值覆盖不累加、全 0 当没报、缓存半价、**「估算没超但实报超了照样熔断」**、report 三个数都在。
- 新增 `tests/report-render.test.mjs`（15 条）：三态结论、摘要行、HTML 转义（意图、文件名、风险三处塞尖括号）、老证据包和脏字段不抛、不引外部资源。
- `receipt.test.mjs` 15 条加到 18 条：严格模式退出码与抬头。
- `flow-cli.test.mjs` 11 条加到 18 条：`flow report` 的路由、多项目歧义、格式写错、`--out` 落盘。

### 4. 金额字段改名，预算说清管到哪儿

评审提了一句对的：`actual_usd` 这个名字在撒谎。

宿主（Codex）只报 token，**从来没报过它收了多少钱**。所有 usd / cny 都是 token 乘插件价目表算出来的。叫 `actual_usd`，读的人会以为那是账单。

现在一律写成带来源的名字：

| 旧 | 新 |
|---|---|
| `cost_incurred.estimated_usd` | `cost_incurred.usd_from_estimated_tokens` |
| `cost_incurred.estimated_cny` | `cost_incurred.cny_from_estimated_tokens` |
| `budget.estimated_usd` | `budget.usd_from_estimated_tokens` |
| `budget.actual_usd` | `budget.usd_from_actual_tokens` |
| `budget.basis` | `budget.enforced_basis` |

另加 `usd_basis: 'plugin_price_table'` 和一句 `usd_note`。旧字段一个不留——留着两套叫法，读者永远分不清哪个是真的。`EVIDENCE_SCHEMA_VERSION` 升到 3。

`flow report` 读旧文件时走兼容映射，输出永远是新的。

同时补了预算的边界：它是**调用前**熔断，不是绝对封顶。

```json
"budget": {
  "enforcement": "before_each_attempt",
  "enforcement_note": "调用前熔断：超限后不再起新的子会话，但正在跑的那一轮会跑完，所以实际可能略超上限。"
}
```

正在执行的那一轮收不回来。写成「绝对封顶」是不诚实的，写清楚反而更可信。

### 5. 判据没覆盖全，起子会话之前就拦

三条要求只写了一条判据，以前要等规划、实施、质检三次子会话全烧完，才在第 4 阶被告知「第 2、3 条没判据，判不了 PASS」。

现在 `flow run` 一启动就查，缺哪条、该怎么补、不想补该加什么参数，一次说清，退出码 2。`--dry-run` 也查——可以当 lint 用。

```
有 2 条要求没写 check，跑下去也判不了 PASS：
  第 2 条：状态码 200
  第 3 条：不引入依赖

两条路：
  1. 给这几条补上 check（task.json 的 checks 里加 { "req": 3, "check": "…" }，
     也可以直接写在 requirements 那一行后面：`要求文本 || check: 命令`）
  2. 确实写不出命令的活（纯文档、纯汇报），加 --allow-unverified 明说这次按模型判断算过
```

顺序也调了：配置在 `--dry-run` 之前读，这样 `allowUnverified` 写在配置文件里也认。

### 测试（补充）

`flow-cli.test.mjs` 18 条加到 22 条：判据没覆盖全时拦下来并列出缺的、`--allow-unverified` 放行但明说、写全了正常放行、判据写在 requirements 行里也算数。
`evidence.test.mjs` 48 条加到 52 条：金额字段名带来源、旧名不该存在、预算说明写明「调用前熔断」、没实报时 `usd_from_actual_tokens` 是 null。
`report-render.test.mjs` 15 条加到 18 条：报告里写明金额是折算的、预算那行带出熔断说明、v3 新字段名和旧名出同样的数。

### 6. 发布前评审的三处修正

**`before_each_stage` 这个名字不准确。** 预算实际是在 `onAttempt` 里查的——每起一次子会话、每重试一次之前都查，不是每个阶段只查一次。一阶里重试三次就是三次开销，叫 `before_each_stage` 会让人以为一次阶段只算一次。改成 `before_each_attempt`，说明里也写明「含阶内重试」。

**README 配置表还是旧说法。** 表格里 `budgetUsd` 那行还写着「按字符估」，而正文已经改成按实报取了——同一份文档里两种说法。改成「Codex 模式优先用宿主实报的 token；宿主不提供 usage 时退回字符估算。两者取大的那个去比，每次调用前查一次」。

**v3 删字段会打破外部读取者。** 内部干净了，但有人用脚本读 v2 的证据包会直接读不到字段。补了 [docs/EVIDENCE_SCHEMA.md](docs/EVIDENCE_SCHEMA.md)：每个字段是什么、从哪来、什么时候是 `null`、v2 → v3 的完整迁移对照、兼容读法的最小写法。

还是没保留 deprecated alias——留两套叫法，读的人永远分不清哪个是真的，而且不知道哪年会被删。文档比别名可靠。

**一条得说清楚的限制**：这次验证覆盖了单元、端到端、CLI、Codex 发现、doctor、dry-run、打包内容，但**没有再跑真实 Codex 长任务**。所以「连续多小时、多项目并行、反复中断续跑」这种情况下稳不稳，现在没有样本。README 的限制一节里写明了，不装。

---
