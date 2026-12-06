# 更新日志

dsh-project-flow 的版本变更。版本号遵循语义化版本。

测试套数以每节末尾那个数字为准，那是当时的实测值：0.10.0 是 28 套，之后逐级加到 0.13.0 的 39 套，0.13.1 是 41 套，0.13.2 是 42 套（0.13.3 到 0.13.6 仍是 42，加的是套内条目），0.13.7 是 43 套（新增账单与退出码那一套），0.14.0 是 45 套。老章节里的数字不改——那是当时的实话，改了就成了编历史。要看现在有多少，往下翻到最新一节，或者 `npm test` 自己数。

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

## [0.13.9] - 未单独发布（并入 0.14.0）

账单上的「改动文件」以前跟证据包对不上。

`bin/flow.mjs` 自己跑 `git status --porcelain` 数工作区脏文件，而证据包的 `files_modified` 是从这轮快照 diff 算的。项目里只要有一个开跑之前就没提交的文件，两个数就会差——2026-12-06 真跑 codex 那次，账单印「2 个」，证据包写「1 个」，多出来的是 `task.json`（在流水分叉之前就写好的，一直没跟踪）。

README 里那句「对不上时以证据包为准」是在替这个缺陷打圆场。

现在改成同源：`emitEvidence` 把 `collectFileChanges` 的结果一起返回，pipeline 在返回值里带上 `filesChanged`，账单直接用这个数。

两个口径也不藏着：

```
改动文件：1 个（这轮）                          ← 跑到验收了，数的是这轮快照之间
改动文件：3 个（工作区当前，这轮没跑到验收）      ← 停在第 2/3 阶，只能数工作区
改动文件：数不出来（工作目录不是 git 仓库）       ← 不印 0 假装没改
```

`receipt.mjs` 新增 `filesLine()`，三种情况分开写。

测试：`receipt.test.mjs` 12 条加到 15 条（三种口径各一条，含「不能让人以为这 3 个都是这轮改的」这条反向断言）；`e2e.mjs` 加一条验 `filesChanged` 真的从 pipeline 带出来。

全套仍是 43 套。

---

## [0.13.8] - 2026-12-06

0.13.7 发完之后拿真 codex 跑了一遍——不是假子会话，是三阶真调模型。三态里最要紧的两条都走通了，也跑出一条文案在撒谎。

### 真跑数据

一个最小任务：`calc.mjs` 的 `add` 写成减法，判据是 `add(2, 3) === 5`。两次各三阶（规划 / 实施 / 质检）。

**第一次 —— 故意让项目里留一条本来就会失败的测试**（`legacy-test.mjs`，`exit 1`），验 `test_failed`：

```
FAIL｜质检过了但测试没过｜停在第 4 阶
  要求：1/1 条过
  判据：1/1 条过（未过 0，判不了 0）
  外部测试：退出码 1｜node legacy-test.mjs
  改动文件：2 个
  返工：0 次
  回滚：可用，2 张快照

判词：PASS
```

退出码 1。判据确实全过、质检也确实说 PASS——这三件事同时成立，而结论不叫通过。0.13.7 之前这里印的是 `PASS` 加一行「测试 未通过」。

**第二次 —— 外部测试换成会过的命令**，验 `verified`：抬头 `PASS`，外部测试退出码 0，退出码 0。

两次的 `execution` 段都记下了真账：

```json
"execution": {
  "host": "codex",
  "host_version": "codex-cli 0.173.0-alpha.4.1",
  "model": "",
  "sandbox": "workspace-write",
  "mode": "safe",
  "usage": { "input_tokens": 111456, "output_tokens": 1900, "cached_tokens": 68736, "turns": 3, "source": "codex.turn.completed" }
}
```

### `precision_note` 在 Codex 宿主上是假的

证据包里 `cost_incurred.precision_note` 原来一律写「子会话只返回文本、不返回 token 用量，这里按约 2.5 字符一 token 估算」。这句话在 DSH 上成立，在 Codex 上不成立——codex 每个 turn 结束都在 `turn.completed` 里报真账。

于是同一份 JSON 里，`execution.usage` 摆着 113356，隔壁却写着「拿不到用量」。评审一眼就会问那个数哪来的。

现在分成两种口径：宿主没报用量时照旧写「按字符估」；报了真账时改成对照写法——「实报 113356 token，这里是按字符估的 2213（约合实报的 2%）」。

### 顺带记一笔：那个估算值差得有多离谱

两次真跑的对比：

| | 插件按字符估 | codex 实报 | 比例 |
|---|---|---|---|
| 第一次 | 2 213 token | 113 356 token | 2% |
| 第二次 | 2 139 token | 126 865 token | 1.7% |

差 50 倍上下。大头是系统提示词、工具调用往返、每轮重发的上下文——那些不进我们数的字符里。

这不是 bug，是量具本身的局限，但得说清楚：**`budgetUsd` 那个上限拿估算值算的，实际花得比它显示的快得多**。真要控成本得看 codex 自己报的数。README 里补了这段。

### 测试

`tests/evidence.test.mjs` 43 条加到 48 条：DSH 侧写 `null` 不写 0、真账原样记下并标来源、有真账时 note 换成对照口径并算出比例、`input` / `input_tokens` 两种字段名都认、用量全 0 时当没数据。

全套仍是 43 套（加的是套内条目）。

---

## [0.13.7] - 2026-12-06

外部把 0.13.5 当参赛候选版本逐条核了一遍，挑出两个「产品可信度」级别的问题——都是同一类：**报告上印的结论，跟它自己记下来的事实对不上**。

### 1. 外部测试失败，仍然打 PASS

流水在质检通过之后才跑外部测试，测试的退出码只写进 `Completion_Evidence.json`，不影响最终结论。`if (passed)` 里无条件 `return craft({ outcome: 'passed' })`。

于是会出现这种自相矛盾的输出：

```
PASS
测试 未通过（exit 3）
```

一个把「完成证据」和「交付控制」当卖点的工具，自己出这种结论，比任何功能缺失都致命。

更糟的是端到端测试把这个行为固定成了正确行为——`tests/e2e.mjs` 场景 2 写着「测试失败不改写质检结论（仍 passed）」。测试守住了一个错误。

现在分成三态，一个都不许合并：

| 结论 | 含义 | CLI 退出码 |
|---|---|---|
| `passed` | 质检过 + 外部测试跑过且退出码 0 | 0 |
| `passed_unverified` | 质检过 + 没有可跑的外部测试 | 0 |
| `test_failed` | 质检过 + 外部测试退出码非 0 | 1 |

`state.json` 里的 `status` 仍然是 `passed`——那是「流水走到第 4 阶并过完」的段位标记，续跑和幂等判断都读它，不能因为验收强度不同就改这个值。三态单独记在新增的 `verification` 字段里。

报告抬头也拆了：`PASS` / `PASS｜外部测试没验` / `FAIL｜质检过了但测试没过`，并多印一行「外部测试：退出码 N｜命令」。

### 2. 没有 check 的任务，仍可能被模型判成 PASS

`criteriaInPlay()` 只在存在非 unverified 的断言时才返回 true，而 `gateActive` 直接等于它。所以一条 check 都没有的项目，整段门控根本不生效，退回「模型说 PASS 就 PASS」。

那跟 README 写的「每个要求都有可执行检查，退出码决定结论」是两套说法。

现在默认就是门控：没有可执行判据 = 全部 unverified = 不判 PASS，停机并说明该在哪几条要求上补 check。纯文档、纯汇报这类确实写不出命令的活，用 `allowUnverified: true`（配置）或 `flow run --allow-unverified` 明示放行——例外要说出来才算例外。

顺带堵了一个更小的口子：`gateAssertions()` 在 `assertions` 为空**且** `requirementCount` 为 0 时，`failed` / `unverified` / `uncovered` 三个条件全不成立，空集直接判 PASS。加了 `list.length === 0 → UNVERIFIED`。

### 3. 证据包缺「这一轮在什么环境里跑的」

原来只写 project 和时间戳。别人拿到它无法回答最基本的三个问题：哪个宿主、哪个版本、真实花了多少 token。

现在多了 `execution` 段：

```json
"execution": {
  "host": "codex",
  "host_version": "codex-cli 0.44.0",
  "model": "",
  "sandbox": "workspace-write",
  "mode": "safe",
  "usage": { "input_tokens": 0, "output_tokens": 0, "cached_tokens": 0, "turns": 0, "source": "codex.turn.completed" }
}
```

`ctx.host` 和 `ctx.usage()` 本来就存在（Codex 每个 turn 结束都报真账），只是从来没往证据包里接。DSH 侧拿不到用量时写 `null`，不是 0——0 会被读成「跑了但一个 token 没花」。

`EVIDENCE_SCHEMA_VERSION` 升到 2（只加字段，不改旧字段）。

### 4. Codex 模式不再依赖 DeepSeek 的 schema 库

`shared/constants.mjs` 里 `import z from '@deepseek-ai/schemastery'`，而 constants 被 pipeline、判据、快照、持久化十几处 import——结果是「跑一次 `flow run`」也要先装好 DSH 的 schema 库，哪怕 codex 这条路一个字段都用不上它。

`Config` 搬到 `config/schema.mjs`，constants 里已经没有 `z`。`package.json` 里 schemastery 从 `dependencies` 降为可选 peer。`flow doctor` 查依赖那一项也从「能不能 import schemastery」改成「能不能 import 引擎」。

### 5. 文档里的「Five-stage」

`docs/LAUNCH.md` 的英文描述从 0.3.0 起一直写着 Five-stage，而那套五段 0.4.0 就合并成四段了——中文描述早就是四阶。市场条目评审会拿描述逐句核代码，这一条会被当场抓住。改成 four-stage，并补上三态验收的对照行。

### 测试

新增第 43 套 `tests/receipt.test.mjs`（12 条）：把「结论 → 抬头 → 退出码」这条映射单独钉住。它以前住在 `bin/flow.mjs` 里，而那是脚本，import 一次就把 `main()` 跑了——所以最该被守的行为（测试挂了一定返回 1）从来没被测过。现在账单逻辑搬进 `bin/receipt.mjs`，纯计算、可 import。

`tests/e2e.mjs` 从 26 条加到 36 条：三态各验一遍、`state.json` 的 status/verification 分离、`execution` 段落盘、以及两个新场景——「没有 check 时不判 PASS」（期望 `blocked`）和「`allowUnverified` 明示打开后才允许过」。

`tests/qa-assertions.test.mjs` 加了 3 条守空集：`gateAssertions([], 0)` 必须 UNVERIFIED；4 条要求只写 2 条 check 时 `uncovered` 要算出 `[3, 4]`。

原有的 7 个 e2e 场景补上了真判据（`git --version`）。它们以前一条 check 都不传，靠宽松默认跑通；宽松默认关掉之后全部停在第 4 阶——那正是新行为该有的样子。`issues-e2e` 和 `stop-resume` 同理。

全套 43 套。

---

## [0.13.6] - 2026-12-06

文档跟上代码。代码一行没改。

0.13.2 到 0.13.5 连着发了四个补丁，CHANGELOG 每版都写了，README 停在 0.13.1——「跑完给你什么」这一整块没写：七行账单是什么、证据包在哪、两边对不上时信谁。第一次用的人只能从终端输出里自己猜。

现在补了 `## 跑完给你什么`：

- 七行账单的样例，以及要求数和判据数为什么分开算（一条要求挂几条 check 时全过才算过，没写 check 的算判不了）
- 证据包五个字段各自的数据来源
- `Next_Step.md` 什么时候才出现
- **账单和证据包对不上时，以证据包为准**——它逐字段写下来，账单只是摘要；而摘要出过错（没跑测试被印成「未通过」、零改动却打 PASS），证据包那侧一直是对的

市场条目也一起更新了：补上 `flow doctor` / `flow init`、七行账单、以及「复核拒绝零改动假通过」。

全套仍然 42 套。

---

## [0.13.5] - 2026-12-06

两个都是 12/6 上午那次 live 运行（`flow-bill-fix`）里现形的：一次误熔断白烧十几分钟，一份账把轮次算错了。

### 熔断把「配置里的 URL」当成错，攒够三次判死循环

`RepeatBreaker` 从 Execution_Log 里抽错误指纹。当时 `http://127.0.0.1:15721` 会先被「文件:行号」规则当成 `127.0.0.1:15721`，再被「去尾部标识符」啃成 `//127.0.0.1`——同一个 base_url 出现三次，就判定死循环。

那次第三次熔断就是这么来的：日志里反复出现的是模型配置，不是错。代价是一轮 `resume-from-stage-3` 加十三遍判据重跑。

现在两处收口：

- 匹配前先把整段 URL 摘掉。摘掉不影响真错误——`ECONNREFUSED http://…` 剩下的错误码还在
- 「文件:行号」那条规则要求带已知扩展名（`.mjs` / `.py` / `.ts` 这类）。`127.0.0.1:15721` 不再被当成源码位置

### 四次实施尝试全记成 round 2

`round: rework + 1`。`resume` 回来 `rework` 不变，于是每轮都记成 2。那次 `state.json` 里四条 `attempts` 的 round 全是 2，证据包 `retry_count` 跟着算错（写着 build 0 次、stage_calls 2，实际跑了 4 次）；回滚时「第 2 轮实施之前」指哪一个也说不清。

改成 `attempts.length + 1`——`attempts` 从 seed 累计读回来，长度就是「已经试过几次」。快照标签、日志标签、`batchId`、`appendArtifact` 的标题一并换过去，不再两套编号各说各的。

### 测试

`watchdog` 19 条变 23 条：URL 不产生指纹、IP:端口不当文件行号、URL 后面跟真错误仍认得出来。`pipeline-summary` 7 条变 8 条：resume 回来 round 要往上数。

全套还是 42 套。

---

## [0.13.4] - 2026-12-06

这一版收的是 12/6 上午那次 live 运行（`flow-bill-fix`）暴露出来的东西。那次活本身干得不错，问题出在两处：一次改动没落到源码，一个证据字段被别的项目污染了。

### 账单文案：没跑就说没跑，别和 PASS 摆在一起

`evidenceSummary` 的测试行原来只有两支，判的是 `requirement_met`。这个字段为 false 有两种完全不同的来由——「跑了没过」和「压根没跑」，两支写法把后者也印成「未通过」。结果是同一份摘要上半句 PASS、下半句未通过，自己打自己。

现在按 `requirement_source.ran` 先分流：

- 没跑 → `测试 未跑（原因：没有配置 testCommand）`
- 跑了且达标 → `测试 通过（exit 0）`
- 跑了没过 → `测试 未通过（exit N）`

消耗行也补了口径。「消耗约 N token ≈ ¥X」是插件按字符估的，它拿不到子会话的 token 用量；codex 会另起一行实报。两个数并排出现、量级差很远，不说明就会被当成同一份账单。现在这行带「（插件侧按字符估算，不含子会话上下文，非实报账单）」。

### 判据里的 node 找不到，不该记成「活没干完」

宿主的 PATH 快照里没有 node（DSH 是 Electron，不往 PATH 放 node）。判据写 `node xxx.test.mjs` 时 `whichSync` 按名字解析失败，spawn 直接 ENOENT、记成 exit 127——判据明明能跑，结论却是环境错。

`whichSync` 加了一层兜底：cwd 和 PATH 优先，都找不到才退到 `~/.dsh/dsh-runtimes/*/dependencies/node/bin`。顺序不能反，用户自己装了 node 就该用他的。

### 工作流根目录不再往下扫，免得把邻居项目的测试算到自己头上

`detectTestCommand` 在根目录找不到测试时会往下扫一层——这本来是给「脚本和测试都落在子目录里」准备的。但工作流根目录的子目录是**别的项目**：`D:\工作流` 底下扫到了 `csv2md/test_csv2md.py`，十二天前另一个项目的东西，跑通 exit 0，于是证据包里 `requirement_met` 被填成 true。那和本次任务毫无关系。

一条「测试通过」挂在错误的对象上，比没有这一栏更糟：它让人以为需求被外部测试验过了。

现在两条判据，任一成立就不往下扫：

1. `cwd` 就是配置里的 `flowRoot`（由调用方传进来，最准）
2. 目录名就叫「工作流」

故意不拿「底下有 `.project-flow`」当信号：任何一个跑过 flow 的项目目录底下都有它，拿它当判据会把正常项目的产物目录一起挡住。第一版就是这么写的，结果 `D:\flow-codex-test` 被判成工作流根，它自己的子目录再也不被扫——测出来了，改成现在这样。

### 顺手

`tests/evidence.test.mjs` 的临时目录从 `tests/_ev_sandbox` 挪到系统临时目录。`tests/` 随包发布，跑一次测试就在包里留一个目录；`after` 会删，但测试中途崩了就留在那儿了——和当初 `_trial` 是同一个毛病。

### 测试

`evidence` 40 条变 43 条（新增工作流根不往下扫、普通项目目录仍然往下扫、名字叫「工作流」也挡住）。全套还是 42 套。

---

## [0.13.3] - 2026-12-06

### 什么都没干，也能拿到 PASS

这是 0.11.0 那个「熔断后复核」的另一面。

复核的本意是救一种误伤：活确实干完了，只是收尾时安静了一阵被守护器掐掉。判法只有一条——拿 `Requirement.md` 里的 check 跑一遍，全过就算完成。

问题在于 check 验的是**现在的状态**，不是**这一轮做了什么**。12/6 那次：

- codex 连不上（`workspace routing discovery timed out`），三次全部失败，一个字节没写，12 分钟白跑
- 判据是「`hello.txt` 存在且 trim 后等于 ok」，而那个文件两小时前就在
- check 一跑就过 → 复核判定「活是真的干完了」→ quick 模式跳过质检 → 账单打 `PASS｜要求 1/1`

而 `Completion_Evidence.json` 里明明白白写着 `requirement_met: false`、`files_modified: []`。证据是诚实的，账单不诚实。

现在复核多问一句：这一轮快照 diff 出来有几个文件？

- **零改动** → 判 `NO_CHANGE`，不放行。理由直说「判据是拿现有状态过的，证明不了这次做了什么」，并提示判据可能写得太松——该验变化，不是验状态。`Next_Step.md` 也改成先让人去收紧判据，而不是直接「继续」再跑一遍同样的假通过。
- **有改动** → 照旧放行。
- **量不出来**（快照关了）→ 沿用老行为。`changedFiles` 传 `undefined` 代表「不知道」，传 `[]` 代表「确定没写」，两者不能混——宁可放过，也不凭猜误杀。

### 测试

`reconcile` 5 条变 9 条，`pipeline-summary` 6 条变 7 条。新增的那条完整复现 12/6：实施段失败 + 判据全过 + 零改动 → 现在返回 `blocked`、`assertions` 是 `null`；以前返回 `passed`。

全套还是 42 套（加的是套内条目，没有新套）。

---

## [0.13.2] - 2026-12-05

### 返工上限在 CLI 上根本不生效

`--max-rework 0` 传进去，判据不过，它就一直返工。实测跑到 R439 还没停，是被 90 秒硬超时掐掉的。

原因是一行解构：

```js
const { …, maxRework, … } = options
```

DSH 那边从 settings 里取了传进来，CLI 那条路（0.13.0 加的 `bin/flow.mjs`）压根没传。于是判断成了 `rework > undefined`——永远 false。它不报错、不停、也不说自己在干什么，就是一轮一轮烧钱，而用户看着 `--max-rework 0` 完全想不通为什么不生效。

现在这一层自己补默认值，三段兜底：`options.maxRework` → `settings.maxRework` → 2。CLI 那边也改成明着传 `maxRework`，两边不再靠各自兜底碰巧对得上。

这个 bug 只在「判据 FAIL 且断言可执行」时触发——也就是有 check 而且真的没过的那种，恰恰是最该停下来的场景。判据全过时走不到那段代码，所以之前几轮真机验证都没撞见。

### 顺手把 summary 钉进测试

`result.assertions`（七行账单的数据源）在 0.13.1 里只是我手跑过一次，没有测试守着。现在 6 条测试把它钉住：

- 判据全过 → 要求 1/1、判据 1/1
- 判据不过 → 要求 0/1、判据未过 1，而且模型说 PASS 也翻不了案
- 没跑到第 4 阶 → `null`，不是 0（「还没验」和「零条验过」必须长得不一样）
- 返工上限三种传法：显式 0、不传（走 settings）、显式 1

最后那条「不传」是防回归的核心——CLI 就是不传，以前会变成 `rework > undefined`。

全套 41 套变 42 套。

---

## [0.13.1] - 2026-12-05

这一版没有新能力，全是「别人拿过去用的时候会卡住」的地方。0.13.0 把宿主换成了 Codex，换过去之后五处立刻露馅：文档里的测试数字是老的、干净目录下装不上依赖、自动找 codex 可能挑到旧的、图片被悄悄丢掉、`codex` 被当成 `ChatGPT`。

### 文档里四套测试数字同时在跑

`README` 写着「28 套」，同一页又写「包内 28 套和开发仓库的 35 套有区别」，`CHANGELOG` 写 38 变 39。实际只有一份 `tests/run-all.mjs`，跑出来是 39 套——README 描述的那个「第二份入口」和那 5 套补丁脚手架早就删了，描述留在了原处。

现在统一成 **41 套**（39 + 这次新增的 2 套），并删掉那段不存在的「两份 run-all」说明。

### 干净目录里装不上，而且不是「缺个依赖」那么简单

两个毛病叠在一起。

**一、`npm i` 会去装一个装不上的包。** `package.json` 把 `@deepseek-ai/dsh-client-ui-conversation` 声明成了 peer。那是 DSH 内部的客户端 UI 包，它自己的 peer 里挂着一长串 `dsh-compact`、`dsh-agent`、`dsh-tools`、`cordis`、`react`——那些只存在于 DSH 的私有 registry 里。pnpm 默认 `auto-install-peers=true`，于是 `pnpm install` 直接 404：

```
[ERR_PNPM_FETCH_404] GET https://registry.npmjs.org/@deepseek-ai%2Fdsh-compact: Not Found
```

npm 因为这条标了 `optional` 会跳过，所以只在 pnpm 上炸——两种工具、两种坏法，都会让人以为包本身坏了。

查了一遍 DSH 运行时：它不读 `peerDependencies`（整个安装目录里没有消费点），认的是 `dsh.client.inject` 那个字段。所以这条 peer 声明是冗余的，删掉。删完 `pnpm install` 不带任何 flag 就过。

**二、缺 `@deepseek-ai/schemastery` 的时候提示不到位。** `index.js` 从仓库里 import 它，解压一个 tgz 直接 `node tests/run-all.mjs` 会得到一堆 `ERR_MODULE_NOT_FOUND`——报错长得像代码坏了，实际只是没装。而 `checkDependencies` 只看 `node_modules/@deepseek-ai` 目录在不在，父目录里有个别的包就误判成「装了」，然后真正的报错在二十几套里各炸一次。

现在：`checkDependencies` 按 Node 的解析规则真解析一次（`createRequire(...).resolve()`），解析得出来才算装了；README 把 `npm i` 写成第一步。

验证方式是把源码树复制到一个空目录（不带 `node_modules`、不带锁文件），`pnpm install` 不带 flag，41 套全过。

### 新增 `flow doctor`

```
$ flow doctor
  ✓ Node：24.21.0
  ✓ codex：C:\...\codex.exe｜codex-cli 0.173.0-alpha.4.1
  ✓ 依赖：能加载 @deepseek-ai/schemastery
  ✓ 工作目录可写：D:\某项目
  ✓ sandbox 可选值：read-only / workspace-write / danger-full-access
  ! sandbox 现状：能不能写只有真跑一次才知道
  ✓ DSH 配置：C:\Users\...\.dsh\project-flow.json（15 个键，能解析）
  ✓ git：是 git 仓库，快照和回滚都可用

结论：能跑。下一步 —— flow init 写任务书，然后 flow run --dry-run 确认一遍再真跑。
```

七项逐个报，有阻断项就列出来并给下一步，不是把堆栈丢给用户。

### 新增 `flow init`

写一份能直接跑的 `task.json`。另外 `flow run` 不给 `--spec` 时会自己找 `task.json`——`init` 完接着 `run` 是最自然的顺序，不该因为少记一个参数就报错。

### codex 自动发现：重排优先级，修版本排序

`findCodexBinary` 原来是 `found[found.length - 1]`，把目录枚举顺序当版本顺序用。Windows 上那个顺序既不是字母序也不是时间序——升级一次可能挑到旧 build，症状是「新功能没生效」，最难查的一种。

现在四层，前一层命中就不往下猜：

1. `CODEX_CLI_PATH`（人明确指的）
2. `PATH` 上的 `codex`——npm / brew 装的都在这儿，之前漏了
3. `%LOCALAPPDATA%\OpenAI\Codex\bin\<build>\codex.exe`
4. macOS / Linux 的常见位置（`~/.codex/bin`、`~/.local/bin`、`/opt/homebrew/bin`、`/usr/local/bin`）

同一层有多个 build 时按「有版本号的优先 → 版本号降序 → mtime 降序」排。build 目录名是 hash，读不出版本，那就看时间——升级一定换新目录，新的 mtime 一定更近。

顺带一条：`PATH` 上找到的 `.cmd` / `.bat` 用 `shell: true` 起，`.exe` 不加——加了之后参数里的引号会被 cmd 再解释一遍，中文路径和判据命令都会碎。

### 图片不再被悄悄丢掉

早先 `promptTextOf` 只取 `type: 'text'` 的块，图片块直接丢。文本任务看不出毛病，一到「看截图说哪里错位了」就整段能力消失，而且**没有任何提示**——模型只会说「我没看到图」，人会以为是模型不行。

现在图片落盘成临时文件、用 `-i` 交给 codex（它只吃真实路径，没有 base64 入口），跑完整棵删掉。三种块形状都认：data URL 字符串、`source.type === 'base64'`、`data` + `mediaType`。实在抠不出来的计入 `skipped`，stderr 明说有几张没传过去。

### `codex` 和 `ChatGPT` 不是一回事

`bin/flow.mjs` 的文件头和 README 的章节都写明了：调的是本机 `codex` 可执行文件（`codex exec --json`）。ChatGPT 网页对话、连接器、MCP 客户端都走不到这条路上——那些没有本地文件系统权限，也跑不了判据命令。

### 报告改成七行账单

用户最后就想知道七件事：过没过、要求几条过、判据几条过、改了几个文件、返工几次、证据在哪、能不能回滚。以前这些散在日志里。

```
PASS｜停在第 4 阶
  要求：2/2 条过
  判据：2/2 条过（未过 0，判不了 0）
  改动文件：3 个
  返工：1 次
  证据：…/Completion_Evidence.json
  回滚：可用，4 张快照
```

为了这个，`runPipeline` 的返回多了一个 `assertions`。要求数按「有 check 且全过」算，不拿 check 数冒充要求数；没跑到第 4 阶时是 `null`，报告里写「还没验」——跟「零条验过」必须长得不一样。

### 错误翻成人话

`classifyError` 分五类：缺东西、权限不足、依赖没装、任务书读不了、命令跑挂了。每类给一句下一步。堆栈默认不打印，`FLOW_DEBUG=1` 才打。

### 测试

新增 2 套 21 条：

- `tests/codex-discovery.test.mjs`（10 条）：已知目录多 build 取最新、版本号按数字比（`1.10.0` > `1.9.0`，字符串比和时间比都会输）、`CODEX_CLI_PATH` 压过一切、指到不存在的文件当没配、`PATH` 优先、都没有给空串、`newestCandidate` 三条排序规则。
- `tests/flow-cli.test.mjs`（11 条）：无子命令报用法、不认识的子命令、`init` 生成的模板能直接喂 `run`、`init` 不覆盖除非 `--force`、缺任务书、坏 JSON、缺 `intent`、空 `requirements`、`--dry-run` 不花钱、`doctor` 七项都在、`doctor` 给下一步。

顺手清了几处硬编码的本机路径：`paths.mjs` 的兜底改成用 `homedir()` 拼（别人 fork 下来跑测试时，写死 `C:/Users/<用户名>/...` 会指向一个不存在的地方，报错看不出是「没指 `PF_LIVE_DIR`」）；`client-bundle` 里状态栏文案的 fixture 从 `<旧目录>\工作流`（早就改名的旧目录）换成中性路径；`flow-gate` / `flow-create` / `e2e` 里的真实用户名一并换掉。

全套 39 套变 41 套。

---

## [0.13.0] - 2026-12-05

### 换宿主不需要重写流水，只需要换一处

一直以为跨宿主是「把核心拆出来、写一堆适配器」的大工程。动手查了一遍才发现不是：

```js
// pipeline.mjs 里 ctx 的全部用法
export function createPipeline(ctx) { … }
const collected = await runStage(ctx, stageOptions({ … }))
const planned   = await runStage(ctx, stageOptions({ … }))
const built     = await runStage(ctx, stageOptions({ … }))
const extra     = await runStage(ctx, stageOptions({ … }))
const checked   = await runStage(ctx, stageOptions({ … }))
```

**ctx 只是路过的。** 真正用它的是 `runStage` 里那一句 `subagentsOf(ctx).startActivation(…)`。

所以只要造一个假 ctx，实现 `startActivation` 的返回契约，整条四阶流水一行都不用改——快照、补丁台账、判据、问题闭环、返工、证据包全都白拿。

分叉出第二套流水是这里最该避免的事：两边各有各的 bug，修一边漏一边，三个月后没人说得清哪个才是真的。

### Codex 能拿来当子会话

`codex exec --json` 的输出比 DSH 的外部后端强一截：

```
{"type":"item.started","item":{"id":"item_2","type":"command_execution",…,"status":"in_progress"}}
{"type":"item.completed","item":{"id":"item_2","type":"command_execution",…,"exit_code":0}}
{"type":"item.completed","item":{"id":"item_3","type":"agent_message","text":"…"}}
{"type":"turn.completed","usage":{"input_tokens":24504,…}}
```

`item.started` 和 `item.completed` 成对出现、带 id，工具边界是**明确的观测**，不是猜。DSH 的外部后端连 agent 对象都没有，只能靠工作区文件 mtime 兜底——这一条正好补上那个洞。

新增 `host/codex.mjs`：`createCodexCtx()` 把 `codex exec` 包成假 ctx。要点三个：

- **prompt 走 stdin**（`-`）。中文、换行、引号全不用转义，命令行长度也不用管。
- **output 必须是内容块数组** `[{type:'text',text}]`。`shared/util` 的 `textOf` 只认这个形状，给字符串会静默返回空串，**而且不报错**——这是个安静的错误。
- **abort 走的是 `error` 事件不是 `close`**（消息是 "The operation was aborted"）。不单独认一次的话，用户按了停止却看到「codex 进程出错」。收尾还要等一小会儿再补一刀 `SIGKILL`：留在后台的 codex 会继续烧钱。

### CLI 入口

新增 `bin/flow.mjs`，在 DSH 之外跑同一套流水：

```sh
flow run --spec task.json --cwd ./某项目 --mode quick
```

`task.json` 里放 `intent` / `requirements` / `checks`，跟 `project_run` 的入参一样。

两件小事但是真会挡路：

- **把 node 目录顶到 PATH 最前面**。判据里写 `node -e "…"` 是常态，但很多机器 PATH 上没有 node（本机就是，node 是 DSH 自带的）。
- **任务书读进来先剥 BOM**。记事本、PowerShell 的 `Set-Content -Encoding UTF8` 都会加 BOM，而 `JSON.parse` 见到它直接报「Unexpected token」，用户看到的是「我的 JSON 明明是对的」。

另外 `runPipeline` 的入参给几个字段补了默认值（`requirements = []`、`healed = []`）。这些在 DSH 那边一定有，CLI 不经过那一层，少传一个就炸在 `healed.length` 上——外部入口不该被默认值问题挡住。

### 真机验证

在 `D:\flow-codex-test` 上跑了一个「创建 hello.txt 写 ok」的任务：

```
起子会话：hello-demo 规划（prompt 701 字）
起子会话：hello-demo 实施（prompt 959 字）
起子会话：hello-demo 质检（prompt 2537 字）

结论：PASS（停在第 4 阶）
完成证据包：…/Completion_Evidence.json
```

三个 codex 子会话、四阶走完、证据包生成、退出码 0。pipeline 一行没改。

### 测试

新增 `tests/codex-adapter.test.mjs`（8 条），配 `tests/fixtures/fake-codex.mjs` 假 codex，不花钱不联网：正常一轮拿文本和 usage、命令执行的前后报成工具开始/结束、没跑到 `turn.completed` 判失败、退出码非零带出 stderr、取消能收掉子进程、空 prompt 不起会话、`findCodexBinary` 找不到给空串、缺 bin 当场报错。

全套 38 套变 39 套。

---

## [0.12.0] - 2026-12-05

### 一件小事也走完整四阶，用户会觉得不如直接跟 agent 说话

这是 0.11.0 之后最该补的一块。`safe` 那一套没错，错在它没有对手——「把日志级别从 info 改成 debug」这种活，也派三个子会话、跑一小时，那流程就不是保障，是负担。

新增 `deliveryMode`，两个值：

| | 开几个子会话 | 适合 |
|---|---|---|
| `safe`（默认） | 规划、实施、质检各一个 | 长任务、要交出去的东西 |
| `quick` | 只开实施一个 | 改一行配置、修个错别字 |

实现上只改「派子会话」这一步，后面的解析、落盘、任务书检查、实施、质检一个字都没动。两条模式共用同一条流水——分叉出第二套行为的代码，最后一定有一边没人维护。

`quick` 具体省掉哪两次：

- **规划**：任务书直接取 `Requirement.md` 原文。第 1 阶已经把「要什么、判据是什么」问清楚了，规划的价值主要在长任务上拆步骤。
- **质检**：只在「每条要求都有 check，而且这次全过」时免掉模型复核。退出码已经逐条回答了「做到没有」，模型再来一遍只是复述。

**它不省判断。** 只要有一条没过、或者有要求压根没写 check，立刻退回派子会话，跟 `safe` 完全一样。

模式解析写了 `normalizeDeliveryMode`：大小写和前后空格都吃掉（手改配置写 `Quick` 很常见），认不出来的一律退回 `safe`。方向不能反——认不出来当 `quick` 的话，用户会以为自己在跑完整流程，其实质检那一步被跳过了，那种错不会报错，只会在出事那天才被发现。

### 定位换了

README 开头从「把一件事拆成需求、规划、实施、质检四段」换成「给 AI Agent 加一层交付控制：让长任务可验证、可审计、可回滚」。

差别不在措辞，在于说清了它到底解决什么：多数 agent 干完只说一句「好了」，你没法知道它改了哪些文件、有没有漏需求、能不能退回去。四阶是手段，那三件事才是产品。

`package.json` 的 description 和市场清单的描述同步改了，只写已经做到的：退出码判据、补丁台账、快照 diff、花费上限、完成证据包、两种节奏。跨宿主那件事还没做，所以一个字都没提。

### 测试

新增 `tests/delivery-mode.test.mjs`（7 条）：默认 safe、配了 quick 就是 quick、大小写空格都吃掉、写错了退回 safe、配置文件里写错也只得到 safe、写 `Quick` 仍然认、配了 safe 就是 safe。

全套 37 套变 38 套。

---

## [0.11.0] - 2026-12-05

### 活干对了，插件却判自己失败

这是最伤信任的一个毛病，也是这一版唯一的主线。

现场在 `wugan-30s-videos`：五个源文件夹的素材，各剪一条 30 秒竖屏成片。实施子会话把 12 条要求全做到了——五条成片 `duration=30.000000`、1080×1920、30fps、段间 0.5 秒交叉溶解、源素材一个字节没动、`ffprobe` 逐项自检无错。它唯一没做的是**及时收尾**：五条竖屏渲染花了九分钟，那九分钟里它不吐 token、不写文件、没有一次 API 往返。

三条心跳信号全断，守护器判定 `FAULT_SILENT_HANG`，把这一阶掐了。插件于是写下 `status: watchdog-tripped`，`Next_Step.md` 里还写着「直接把断点接上多半还会再熔一次」。用户看到的是：**活明明干完了，它说我失败，还要我自己补质检。**

成本 $0.0065。钱不是问题，问题是这类误判出现一次，后面所有快照、台账、QA 报告都会被怀疑。

### 长命令不是挂死

`LivenessProbe` 加了第四条信号：**有工具还没返回**。`tool/call` 到 `tool/result` 之间，不管中间多少分钟没动静，都算活着。

配套改了三处：

- `runner/stage.mjs` 的 `attachHeartbeat` 以前把 `session/event` 回调的第二个参数（event）整个丢掉了，只能盲打心跳。现在按 `(subject, event)` 解，认得出 `tool/call` 与 `tool/result`。单参数调用也吃得下，不硬套第一个。
- `Watchdog` 加了 `toolStart` / `toolEnd` / `resetTools`。每阶开始和结束都清零计数——被取消的命令永远不会有 result，计数留着会让下一阶一开场就在「在干活」状态，那个阶段的静默熔断等于没有。
- 只认 `tool/call`，不认名字里带 `dispatch` 的那两个。它们跟 `tool/result` 不一定一对一，三个都记会泄漏计数；漏记只是回到修之前的状态，泄漏会让熔断失效一整阶。宁可少记。

一个工具最多跑多久由新配置 `busyCapMs` 管（默认 30 分钟）。超了照样判，但控制码是 `FAULT_TOOL_STALLED`，跟静默挂死分开——挂死值得重试，卡住的命令重试只会再卡一次。

### 阶段超时改成「闲了多久」

以前是 `setTimeout` 一刀切：墙上过去 15 分钟就断，不管这段时间在不在干活。对渲染、编译、跑测试这类活，这是必挨的。

现在每 250 毫秒结一次账，只扣「没有工具在跑」的那部分时间。精度从 1 毫秒放宽到 250 毫秒，对分钟级的超时没有影响。

### 判失败之前先跑一遍 check

新增 `runner/reconcile.mjs`。子会话没收尾时（熔断、超时、中途被掐），先拿 `Requirement.md` 里的 check 跑一遍，全过就按「实施已完成」继续进质检。

判据和第四阶完全一样，只认退出码，不看模型自我报告、不看「文件存在」、不看「日志里写了完成」。一条 check 都没写或者有要求判不了，一律不算通过——空过的 PASS 救不了人，只会把真没干完的活放行。

用户主动叫停的不复核：那是人叫的停，自动把它「修好」再跑起来等于不听人话。

复核通过时，`Execution_Log.md` 里会写清是「凭什么」过的（「N 条 check 全过」），不是一句空口的「已完成」。同时注明本轮没有模型自述的文件清单，改动清单来自快照 diff。

### 事件接不上时会自己说出来

`runStage` 现在把这一阶收到的事件数和工具调用次数带出来。实施段结束后如果 `events === 0`，往 `run.log` 写一行警告。

这是防「静默失效」：宿主换了签名或事件名时，代码是对的、测试是绿的、线上照样误杀，只有看数字才发现。正常情况下这一行永远不会出现。

### 真机验证：240 秒的等待扛过去了，但复核没被触发

2026-12-05 19:40，真机跑 `wd-verify-pass`：先把时间戳写进 `start.txt`，然后一条 240 秒的纯 `Start-Sleep`（这四分钟一个字都不写），最后写 `ok.txt`。静默窗口压到 90 秒。

```
19:40:52  start.txt
19:44:58  ok.txt        ← 中间 246 秒没有一次文件写入
19:46:33  熔断
```

246 秒既没写文件也没吐 token，插件一次都没掐。**长命令保护确实在工作**——按老逻辑 19:42:22 那儿就该死了。

但 19:46:33 还是停了，理由是 `FAULT_SILENT_HANG`。查下来不是保护失效，是 `cancelled()` 挡在复核逻辑前面：熔断一抛就直接出了函数，复核代码写得再对也执行不到，心跳日志同样一个字都没留下。

在那之前的三轮验证也全白跑了，原因完全不同：任务每 10 秒往 `ticks.log` 追加一行，文件心跳一直新鲜，90 秒窗口根本碰不到。测的是「一直在写文件的活不会被误杀」——那本来就是老逻辑能过的场景。**要复现这类 bug，任务必须是纯等待、一个字都不写。**

修了两处：

- 心跳自证日志挪到任何 `throw` 之前。熔断时最需要这两个数（接到多少事件、多少次工具调用），偏偏那时候最先被抛掉。
- 熔断之后先复核：达标就走正常路径继续进质检，没达标才把熔断原样抛出去记 `watchdog-tripped`。

新增 `Watchdog.pardon()`：撤销熔断、重建 `AbortController` 和探针。重建 controller 是必须的——`abort` 过的 signal 永远是 `aborted`，复用等于让下一阶一进去就被取消；不重建探针则段 4 完全没有静默保护，质检卡死也没人管。

### 第二次真机验证：事件通道从来就没通过

修完上一节再跑 `wd-final`，结果更意外：

```
20:08:03  快照 实施前
20:12:35  子会话事件一个都没接到（心跳 events=0）
20:12:36  补丁台账：2 条写入        ← 实施段成功了
20:12:38  断言：PASS｜过 3 / 未过 0 / 判不了 0
20:12:38  质检第 1 次没成：aborted by caller
```

`start.txt` 20:08:10 写、`ok.txt` 20:12:16 写，中间 246 秒。三条 check 全过。**活干完了，实施段成功了。**

但日志里那句 `events=0` 说明：`session/event` 一个事件都没接到。也就是说 `attachHeartbeat` 从来没真正工作过——包括修之前的所有版本。wugan 那次的熔断完全是文件 mtime 判的，跟心跳无关。这次能活下来也不是保护的功劳，是那两个文件的写入救了它。

按 `dsh-subagent` 里的官方用法（`child.ctx.on("session/event", (session, event) => ...)`，`session === child.session` 过滤），路径和签名都对得上，所以问题不在这两处，多半出在 `activation.handle.agent.ctx` 这个位置本身。不再往下猜了。

**换一条不依赖通道的路：直接读 `agent.status`。**

宿主的 agent 自己有状态机（`idle` / `running`），跑工具、想事情都不是 `idle`。读一个字段不需要任何通道，也就没有「接不上」这回事。

`LivenessProbe` 现在有两道保险：

- `tool/call` 到 `tool/result` 之间 —— 灵敏，但可能整条接不上
- `agent.status !== 'idle'` —— 粗，但一定能读

两道都断才真的没救。心跳日志也改成一行报两个数：

```
心跳：47 个事件，12 次工具调用｜agent 状态问了 18 次（不闲 16 次）
```

下次哪一道坏了当场看得出来，不用再靠文件时间戳反推。两道都断时直接写明「这一阶碰上长命令会被误杀」以及该核对哪两个文件。

`agent.status` 连续非 `idle` 超过 `busyCapMs` 照样判，控制码是 `FAULT_TOOL_STALLED`，理由写成 `agent.status=running`——忙不是免死金牌。

### 第三次真机验证：外部后端根本拿不到活跃信号

再跑 `wd-final2`，日志把两条路一起判死了：

```
心跳：0 个事件，0 次工具调用｜agent 状态问了 0 次（不闲 0 次）
```

事件没有，`agent.status` 也没读到。查 `dsh-subagent` 的分派代码（L3025-3034）才明白：

```js
const prepare = provider.prepareContinuable?.bind(provider);
if (prepare !== void 0) return manager.startLocal(...);   // 有 agent、session、status
return manager.startExternal(...);                        // 没有本地子会话
```

**只有带 `prepareContinuable` 的 provider 才走 local。** 插件跑的是 external backend，`activation` 上根本没有 `handle.agent`——所以事件、session、status 全都无从谈起。

这意味着：在外部后端下，**插件没有任何可靠的「它还活着」信号**。静默判据本质上只能靠「工作区里有没有文件在动」，是个启发式，不是观测。

两条路都断了，那就别再指望信号。改了两处确定性的东西：

**一、成功就撤销熔断**

```js
if (built.ok === true && watchdog?.fault !== undefined) {
  watchdog.pardon()
  await logLine(cwd, project, `守护器在收尾时熔断（${code}），但这一阶实际成功了，撤销熔断继续。`)
}
```

子会话都正常返回了，它就是活的，这条不需要任何信号。没有它的话后果很重：下一阶一启动就撞上已经 `abort` 掉的 signal，立刻报 `aborted by caller`，整轮作废。`wd-final` 和 `wd-final2` 两次都是这样死的——实施段全对、断言全过（`过 3 / 未过 0`），死在质检启动的那一毫秒。

**二、默认窗口放宽到「兜底」的量级**

规划 5 分钟 → 30 分钟，实施和质检 15 分钟 → 60 分钟。

理由不是「怕误杀所以放水」，而是这个判据本来就不该当主闸：它看不见渲染、看不见编译、看不见跑测试，也拿不到外部后端的任何信号。真正管住烧钱的是 `budgetUsd`，那个是硬数。静默熔断留着当兜底，拦那种真的连文件都不写的死循环。

### 测试

新增两套，全套从 33 套变 37 套：

- `tests/watchdog-busy.test.mjs`（10 条）：工具在跑时不判死、返回后重新计时、跑太久判 `FAULT_TOOL_STALLED`、`resetBusy` 生效、计数不变负、进新阶自动清零、熔断后事件不能洗白、`pardon()` 撤销熔断并换新 signal、撤销之后还能再熔断、没熔断时 `pardon()` 返回 false。
- `tests/reconcile.test.mjs`（5 条）：check 全过判完成、有没过判失败、一条都没写不算通过、只有部分要求有 check 也不算通过、文案要说清凭什么。
- `tests/tool-events.test.mjs`（8 条）：`(subject, event)` 签名、单参数兼容、别人的 session 事件要过滤、`tool/call` 与 `tool/result` 的边界、带 `dispatch` 的不算开始。
- `tests/stage-heartbeat-wiring.test.mjs`（5 条）：假 activation 跑完整 `runStage`，证明事件真的接到了守护器上，不花一分钱。

---

### 配了 flowRoot 反而一个会话都用不了

用户配了绝对 `flowRoot`（工作流固定在某一个目录），结果工作模式一次都开不起来。

原因在两道门都写着「配了绝对 flowRoot 就不许挪，直接拒绝」。设计时的想法是：配置写死了目录，说明用户明确表态只在那儿用，插件不该自作主张把他带过去。这条规则的假设是「用户会在那个目录里开会话」——但实际不是。

真机数据：656 个会话的 cwd 分布是 434 个 C 盘默认工作区、140 个盘符根、83 个另一个目录，**没有一个落在工作流目录里**。于是 `/flow`、`project_run`、`project_resume` 三条路全被拒。用户看到的就是「插件坏了，只有某一个对话能用」——而那个对话只能用，是因为我手动 `cd` 进去过。

现在配了绝对 `flowRoot` 时，直接把这次的工作目录指到那个目录，不拒绝。三处都改了：`runner/tools/run.mjs`、`runner/tools/resume.mjs`、`commands/slash.mjs`。

配置写 `flowRoot` 的意思是「工作流固定在这儿」，不是「我会自觉把会话切过去」。

### flowRootTargetOf 不再往下探一层

以前不管配没配，都去试 `<root>/工作流/.project-flow`。于是用户把根配成外层目录，数据落进它下面的「工作流」子目录——配置写一层、项目在另一层，两边对不上，`D:\` 底下长出了六个 `.project-flow`。

现在配了就是配了，`flowRootTargetOf` 原样返回配置的目录；只有没配时才继续按老规则往下探。

### 测试

`tests/flow-gate.test.mjs` 从 24 条加到 27 条：任何目录（C 盘默认工作区、盘符根、随便一个目录、根本身）都算出同一个目标；配了绝对路径不再往下探；没配时那条往下探的规则没被顺手改坏。

## [0.10.3] - 2026-12-05

### 带 BOM 的 state.json 让项目从面板上消失

真机上 9 个项目只显示 8 个。少的是 `opc-deck-v4`：它的 `state.json` 开头带 `EF BB BF`（UTF-8 BOM），`JSON.parse` 见到直接抛，`readState` 返回 `undefined`，面板那边 `if (state === undefined) continue` 就把它跳过了——一声不响。

Windows 上这玩意儿到处都是：记事本另存、某些 PowerShell 写法、从别的机器拷文件，都会带。以前只有 `splitFrontMatter`（Markdown 那条路）处理过 BOM，JSON 这条路没管。

现在 `shared/util.mjs` 加了 `stripBom`，用在所有 JSON 读取点：`readState`、`writeState`、`readContract`、`readRememberedContext`、`readOverride`、`readLedger`、锁文件、`readEvidence`、以及从会话存储里取 cwd 那一处。

### writeState 里藏着同一个坑

`writeState` 读旧 state 失败时 `previous = {}`，然后 `{ ...{}, ...patch }` 写回去——`stage`、`requirements`、`attempts`、`cost` 全没了，只剩这一次的 patch。带 BOM 的 state.json 正好会走到这条路上。

这和 0.10.1 修的 `writeOverride` 是同一个病。那边丢的是配置，这边丢的是运行时状态，更难发现——文件还在、还能解析，只是内容变成了刚写的那几个键。

### 测试

`tests/panel-report.test.mjs` 从 9 条加到 10 条：手工拼一个带 BOM 的 `state.json` 丢给 `panelSnapshot`，断言那个项目还在、阶段读得出来。

## [0.10.2] - 2026-12-05

修「工作模式开起来了，状态栏却什么都没变」。三条独立的原因，叠在一起。

### 面板数据写到了错的地方

`writePanelFile` 落盘用的是 `join(cwd, '.project-flow', 'panel.json')`——会话在哪个目录，面板数据就写哪儿。而状态栏读的是 `watchRootOf(cwd)` 算出来的目录。两个函数各算一套，于是同一个工作流长出好几份 `panel.json`：外层壳目录一份、项目子目录一份、真正的根目录一份，状态栏读其中一份，看着就是「项目在跑、状态栏没动」。

现在写的时候调的就是 `watchRootOf`——**读哪儿写哪儿，用同一个解析函数**。这一点不能换成 `flowRootTargetOf`：没配绝对 `flowRoot` 时它会算出 `cwd/工作流` 这个根本不存在的路径，而 `watchRootOf` 会正确回到 `cwd` 或找到祖先里那层「工作流」。

真机上清出来的现场：`D:\` 底下一共六个 `.project-flow`，`D:\新建文件夹 (4)` 外层和它下面的 `工作流` 各一份，另外四个散在 `D:\dsh-project-flow`、`D:\工作流`、`D:\C盘去重回收区` 和插件源码目录里。

### 工具路径根本不写面板

`writePanelFile` 只被 `/flow` 和 `/flow-set` 两条斜杠命令调用过。`project_run` / `project_resume` 走的是另一条完全独立的代码路径，一次都不写。于是「用斜杠命令开」状态栏会动，「让模型直接调工具开」就不会动——同一个能力的两个入口，表现差这么多。

现在两个工具收尾时都刷一次，不管结果成没成。

### 两套测试在读用户的真实配置

`feedback.test.mjs` 和 `stop-resume.test.mjs` 直接 `import` 插件，没隔离 `DSH_HOME`。用户一把 `flowGate` 调成 `strict`（只在自己的工作流目录里开工），测试目录立刻不在允许范围内，16 条断言挂 14 条——看着像代码坏了，其实是配置在起作用。

现在两套都先把 `DSH_HOME` 指到临时目录。同类问题之前 `apply-wiring` 也踩过一次。

### 测试

`tests/watch-root.test.mjs` 从 9 条加到 11 条，锁两件事：在用项目子目录里干活时，面板写进工作流根而不是子目录；在别的栏（默认工作区）调用时，一个字节都不写。

## [0.10.1] - 2026-12-05

修 0.10.0 留下的几处真故障。都是「看起来在工作、实际没生效」那一类，所以每条都补了能单独跑的测试，不再只靠 30 套里的端到端用例兜。

### 快照 diff 看不见未跟踪文件

`snapshotDiff` 只跑 `git diff --name-status <commit> --`，比较的是提交和索引。实施段新建、又没被 `git add` 过的文件两边都没有，于是它不进 diff、回滚时也不会被删——用户看到的是「回滚了，新文件还在」。现在补一条 `git ls-files --others --exclude-standard`，未跟踪文件统一记作「新增」，同一路径去重。失败语义分开写：`ls-files` 那半截失败时仍保留 `git diff` 的结果（老 git、`index.lock` 不该让整份 diff 变空）；反过来 `git diff` 那半截失败时仍按老行为返回空表，不拿半份清单硬猜。两条命令都加 `-c core.quotepath=false`，中文路径输出字面而不是 `\346\226\207`；`ensureSnapshotRepo` 里也把这条件写进仓库配置，`log` / `checkout` 这些不经过 diff 的调用同样受益。

一个根、五处下游一起改：`pipeline.mjs` 的台账改走新抽出的 `attemptFiles`（模型没写 `files` 也记全）、`rollback.mjs` 的 precise 分支改走 `restorePrecise`、`restoreAll` 删新增文件、回滚前那段「无差异」提前返回不再误判、回滚后复查如实报告剩余差异。

### 回滚留下空目录

删掉新增文件之后，它带出来的目录成了空壳。`restoreAll` 现在会把这些因此变空的目录一路收上去（到工作区根为止，`.git` / `.project-flow` / 非空目录都不碰）。

### 原子写把成功的写入报成失败

`writeFileAtomic` 在 rename 失败后退回直接覆盖，覆盖成功却又把 rename 的错误抛出去——文件已经是新内容，调用方却以为没写成。现在只有覆盖也失败才抛，且抛的是覆盖那个错。

### 配置落盘没有回读

`writeOverride` 改用 `writeFileAtomic`，写完读回来 `JSON.parse` 一次并与手里的对象比对；对不上就报「写后回读校验失败」。以前落盘是半截 JSON 也会当成功，下一次 `settingsOf()` 悄悄退回默认值，没人知道配置没生效。

### 读不动配置时把别的设置删了

上面那件事的真身比「半截 JSON」更常见。`writeOverride` 老写法是 `try { JSON.parse(readFile()) } catch { previous = {} }`，两种完全不同的失败被并成一条：JSON 真坏了（SyntaxError，没有 `code`），和文件这一刻读不到（EACCES / EPERM / EBUSY，带 `code`）。后者时代码把 `{}` 当底再 `{ ...{}, ...patch }` 写回去，等于把用户别的设置整份清空，只留刚写的这一项，而且不留痕迹。

这不是推演。这一轮改插件的过程中它就发作了一次：一份 12 个键的配置被写回成 3 个键，`stageTimeoutMs`、`maxRework`、`flowRoot`、`flowGate` 全没了——从备份里捞回来的。

现在两者分开处理：`code` 是 `ENOENT` 或压根没有 `code`（JSON 坏）才降级重建，其余一律抛「配置文件读不动，拒绝覆盖」。`io.readFile` 可注入，用来验这条路径。

### 白名单只看名字

`checkDenial` 按命令名放行，而 `D:\evil\node.exe` 的名字也叫 `node`。现在命令里带路径分隔符时，要把路径解析成真实路径再判：落在 PATH 目录或 `process.execPath` 所在目录内才放行，解析不到（不存在、没权限）直接拒，不退化成按名字放行。

### .bat 参数被吃掉

临时批处理用 `"${arg.replace(/"/g, '""')}"` 拼参数，那是给 cmd 内建命令的写法：`100%` 变成 `100`，`%PATH%` 展开成整条路径，双引号交给程序解析时也是坏的。现在先做 `%` → `%%`，再按 `CommandLineToArgvW` 的规则处理反斜杠与双引号，批处理里加 `setlocal DisableDelayedExpansion` 让 `!` 保持字面。中文路径仍走 UTF-8 + `chcp 65001`。

### 测试

新增三套，`node tests/run-all.mjs` 现在是 33 套：

- `tests/snapshot-core.test.mjs`——未跟踪文件进 diff、full / precise 回滚删新增、模型不写 `files` 台账仍记录、用户手建与模型改动可区分、`snapshotExcludes` 排除的文件不被误删、`pruneSnapshots` 截断数量、`snapshotKeep` 生效。
- `tests/atomic-write.test.mjs`——半截 JSON 能被整体覆盖、rename 失败不误报、写完回读校验、读不动时拒绝覆盖且一个字不动、`ENOENT` 仍按首次写入处理。
- `tests/command-whitelist.test.mjs`——带路径命令被拒、PATH 内真实路径放行、`%` / `!` / 双引号 / 中文路径四类参数真起 `.cmd` 逐字回读。

另外修掉 `tests/apply-wiring.test.mjs` 的一条环境泄漏：那条「配置写进去之后 settingsOf 读得到」会读到本机 `~/.dsh/project-flow.json` 里的 `maxRework`，现在把 `DSH_HOME` 指到临时目录再跑。

### 文档

CHANGELOG 里混进了两个控制字符（一个 0x0B、一个 0x08），把它们吃掉的字母补回去了，并加了零控制字符的自检。

## [0.10.0] - 2026-12-05

拆包。`index.js` 从 8654 行降到 210 行，其余按职责分进 15 个目录、28 个模块。

### 为什么要拆

不是为了好看。0.9.3 的 `index.js` 一个文件里同时住着：工具注册、状态机、回滚、
快照、配置、HTTP 路由、价格统计、审美、领域、状态栏、恢复逻辑。后果是改一处
必须读完整个文件才知道有没有碰到别的——改回滚很容易碰坏状态栏，改状态栏也可能
碰坏执行器。这类改动每次都得靠 30 套测试兜底，而测试是事后才知道。

### 拆成什么样

```
shared/       常量、小工具、工具定义装配（没有业务含义）
state/        跨模块共享的活对象与服务句柄
config/       配置解析（patch 值 + JSON 覆盖文件）
persistence/  state.json、四份产物、日志、锁、自愈
snapshot/     快照仓（独立 git 树）
rollback/     补丁台账与按台账回滚
checks/       判据执行、断言判定
issues/       问题闭环
runner/       单阶执行、三段流水、十个工具
prompts/      三个子会话看到的提示词
workspace/    路径门控、状态栏数据、续跑、模型目录
pricing/      估价
http/         给状态栏的只读路由
commands/     斜杠命令、把指令送到模型
ui/           注入给模型的系统提示
```

分层规则：下层不 import 上层。`shared` 谁都能用，`ui` / `http` / `commands` 在最上面。
`index.js` 现在只剩装配和再导出，改哪个方向的东西就去哪个目录，不用再通读全文。

### 搬家的纪律

**函数体一个字节都没改。** 所有代码按 AST 算出的精确行区间整段搬进模块，只做三件事：

1. 需要跨模块共享的加 `export`；
2. 共享的活对象改成读 `pfState.xxx`；
3. 相对路径按新位置重算。

没有顺手重排、没有改名、没有「既然搬了就顺便优化一下」。搬家是搬家，不是重新装修。

### 两个必须绕开的坑

**`pfState` 不叫 `state`。** 原文里大量函数参数就叫 `state`（`function statusLine(state)`、
`const state = await readState()`）。共享状态对象如果也叫 `state`，函数体里读到的
永远是被参数遮蔽的局部那份——那种 bug 不报错，只表现为「按钮点了没反应」。

**活对象只能有一份。** `running` / `panelStops` / `detectedModelIds` 是 Map 和数组，
复制一份出去就各写各的：面板看不见运行、停止按钮停不掉。所以它们住在
`state/registry.mjs` 里一个对象的属性上，各模块 import 那个对象本身。

顺带修掉一个老问题：`export let x` 在被导入方赋值、导入方读到的还是旧值（ES 模块的
导入绑定是单向快照）。`llm` / `agents` / `clientModules` 这种异步挂上的句柄如果写成
`export let`，别的模块永远读到 undefined。放进对象属性就只有一处可写。

### 对外接口一个字都没变

原来 `index.js` 导出 59 个名字，现在 74 个（多出来的是原本内部使用、现在需要跨模块
共享的）。**没有任何一个名字消失**，测试和外部调用方一行代码都不用改。

### 测试

30 套全过（原 29 套 + 新增 1 套）。

新增 `tests/apply-wiring.test.mjs`：用假 ctx 把 `apply` 真跑一遍，验十个工具、
四条路由、十二条斜杠命令、一个系统提示段有没有真的挂上去。这条补的是原来没有的
一层——29 套单元测试验的都是各模块的函数，没有一条从 `apply` 进、看组装结果。
拆模块之后「每个模块都对，但组装起来漏了一半」是最可能的失败形态，而它不报错。

同时修掉三类被这次拆分暴露出来的测试依赖：

- `flow-gate.test.mjs` 以前用正则从 `index.js` 里切函数文本出来跑，拆开后切不到了。
  改成直接从 `workspace/paths.mjs` import 真身——这才是拆分后该走的路，比切文本更稳。
- 六个套件（`e2e` / `issues-e2e` / `assertions-e2e` / `feedback` / `preview-path` /
  `watch-root`）把安装路径写死成 `C:/Users/<用户名>/.dsh/profiles/desktop/node_modules/...`。
  别人下载这个包，或在开发目录里跑，都会悄悄验到「已经装好的旧副本」——看起来全过，
  其实验的不是手上这份代码。现在统一走 `paths.mjs` 的 `LIVE_DIR`。
- 三个套件（`aesthetic` / `domains` / `contract`）扫 `index.js` 文本做「这行代码在不在」
  的断言。拆开后这些行分散到了各模块，改扫全树（`sourceText()`）；其中「A 在 B 之前」
  这类顺序断言改成按文件分组判断（`orderHolds()`）——把所有文件拼成一段之后，
  文件之间的先后就成了拼接顺序，测到的是拼接器怎么写，不是代码怎么写。

### 同步脚本

`sync.ps1` 加上了 15 个模块目录，并且验文件数：漏同步一个目录，插件会在 import
那一行直接起不来，报「找不到模块」，看着像装坏了，其实是没拷过去。

### 追加：工具层再拆一层（同一版本内）

上面那段发出去之后又拆了一轮，runner/tools.mjs 从 1346 行降到 92 行：

`
runner/tools/         十二个文件，每个工具一个
  execute-run.mjs     唯一被多个工具共用的执行体（run 和 resume 都调它）
  run.mjs  resume.mjs  doctor.mjs  snapshots.mjs  rollback.mjs
  estimate.mjs  context.mjs  status.mjs  models.mjs  set.mjs
  decorate-cost.mjs   估价与花费那段收尾装饰
`

能这么切是因为依赖是纯单向的：十个工具之间零互相引用，executeRun 也不反向
引用任何工具。脚本先验过这个前提才动的手。

同一轮还删掉了 index.js 里四行编出来的 void：

`js
void pfState          // 注释写的是「先绑住免得被当成死代码」
void sweep            // 那句注释是错的——代码里没有这种机制
void buildResumePlan
void pickResumable
`

这四样东西和 index.js 一点关系都没有，它们分别在 	ools.mjs、slash.mjs、
resume.mjs 里各用各的。当时为了压住「导入了却没用」的警告硬写进去的，
理由还是编的。连 import 一起删了。

### 没做的那两件

**client.js（1265 行）没拆。** 宿主对每个插件只给一个 client.js 入口，
启动时快照一次、注册一个工厂（window.__ModuleLoader__.load({...})）。要拆成
多文件就得加构建步骤或套一层模块注册，而这一步做错是**静默**的：状态栏直接
不出现，控制台也不一定报。这个文件开头的注释就是上一轮踩坑之后写的：
「多写一个名字写错，整个插件不激活，连渲染都没有、错误还看不见」。

代价是明摆着的：改浮层还是要滚完 1265 行。但取舍是「读起来累」对「用户看不见
状态栏」——后者不可接受。要拆得先有构建链和浏览器里的实机验证，那是独立一件事。

**runner/pipeline.mjs（1190 行）没拆。** runPipeline 是一个 1100 行的连续
函数体，里面 20 多个闭包（snap / craft / stageOptions / recordCost /
emitEvidence / bumpAttempt …）互相引用同一个作用域。要拆只能把这些闭包
提成参数传进去——那不是搬家，是重写。重写的风险远高于它现在带来的阅读负担。


---

## [0.9.3] - 2026-12-05

修 `/flow` 与 `/flow-resume` 的「界面看起来执行了，模型什么都没收到」。感谢 @LinLL 的报告（issue #1）——
这个 bug 从 0.8.3 一路带到 0.9.1，光靠自己测几乎发现不了：它不报错、不写日志，界面上还渲染出了完整的指令块。

### 病根

宿主的契约写在 `@deepseek-ai/dsh-commands` 的 README「Model Experience → What the model sees」：

> The registry itself submits nothing. Known slash commands execute in the UI command plane, and their
> `CommandResult` text is not submitted as a user message.

也就是说 `commands.register({ handler: () => ({ kind: 'success', text: '…' }) })` 里的 `text`
只进 `command/done` 生命周期事件，由界面渲染，**不进模型上下文**。而 `/flow` 和 `/flow-resume`
当时把「让模型去做什么」整段写在了这段 text 里，于是：

- 界面正常显示「从现在起按工作模式执行……」；
- 模型收到零字节，不会提问、不会调 `project_run`；
- 用户对着一个没反应的对话框等。

### 改法

照 `@deepseek-ai/dsh-plan-mode` 的 `/plan` 走同一条路——命令自己用接收方的 `Agent` 提交消息：

- 新增 `steerInstruction(agent, text)`：有 `agent.steer` 时把指令作为 user 消息送进收件箱；
  消息优先用宿主动态取到的 `createUserMessage` 构造，取不到就按会话校验要求的四个字段
  （`id` / `role` / `content` / `source`）手搓同形状的一份，不给插件加硬依赖。
- `/flow`：ask + 四阶门槛说明 + `created` 时的 cwd 提示，整段走 steer；返回值只留
  「已开工作模式，任务已交给模型。」这句回执。
- `/flow-resume`：给了项目名时，把「接下来调 project_resume……」整段走 steer；
  没给项目名时是列清单，属于纯展示，仍走 `return text`（不替用户决定续哪个）。
- 老宿主两样都没有（`createUserMessage` 拿不到且 `agent.steer` 不存在）时退回原来的纯 text：
  至少界面上还能看见指令，不会静默。
- `/flow-continue` 不受影响：它自己调 `executeRun`，不需要模型参与——已核。

### 顺带核对过的命令

`/flow-status` `/flow-models` `/flow-cost` `/flow-prices` `/flow-snapshots` `/flow-patterns`
`/flow-domain` `/flow-doctor` `/flow-set` 都是纯展示或直接改配置，不 steer，保持 text。
这一条钉进了测试：`tests/steer-command.test.mjs` 会逐个确认它们一条消息都不发。

### 测试

新增 `tests/steer-command.test.mjs`（8 项）：真插件、真命令处理器，只有 agent 是假的。
验的是「指令真的进了收件箱且形状过得了会话校验」，不是「函数长得对不对」；另外钉住
返回值不再谎报整段指令、老宿主退回调、以及纯展示命令一律不 steer。

### 文档

CHANGELOG 里 0.9.1 那段混进过控制字符（`\t` `\b` 这类被当成字面量写进文件），
把 `tests/`、`beforeSha`、`flowGate` 这些词切坏了，还有几处首字母被吃掉
（`resolveWindowsCommand` → `esolveWindowsCommand`、`run-all.mjs` → `un-all.mjs`）。
这次一并修正。

---

## [0.9.2] - 2026-12-05

发 0.9.1 时发现包里混进了两个测试残留文件（`tests/_wd_sandbox/.project-flow/demo/run.log`、
`tests/_wd_sandbox/a.txt`）。0.9.1 已经上到 npm，这个版本把它们清掉。

- watchdog.test.mjs / watchdog-tokens.test.mjs 的沙箱从 join(here, '_wd_sandbox') 改到系统临时目录。`tests/paths.mjs` 的 TRIAL 同样搬走。以前跑一次测试就在包目录里留下 .project-flow/demo/run.log 这类东西，下次 publish 一起发出去。
- package.json 的 `files` 从 `tests/` 收紧成 `tests/*.mjs`：只收测试源码，任何目录都不会被整棵带进包。
- 验证方式也补了：从 registry 下载 tarball，比对包内文件清单与本地源码。
## [0.9.1] - 2026-12-04

修掉上一版评测里挑出来的问题。功能没加，都是把「说的」和「做的」对齐。

### 任务书第二轮修的问题

- **ledger 回滚从来没真正生效过**。三处叠在一起：dryRun 在 ledger 分支根本没被读（默认值 true，进来就真回滚）；state 在后面才声明，走这条路一律 ReferenceError，还被外层 catch 吞成「台账回滚失败」；最关键的是台账只记 `beforeSha`（而且是写入后才算的，值等于 afterSha），拿着一个哈希没法 checkout——于是"还原"永远只报「已一致」或「已被手改」。现在台账记 `beforeCommit`（实施前那张快照），回滚走 git checkout <commit> -- <path>，真的还原内容。`rollbackByLedger` 默认 dryRun，干跑只算 plan 不碰磁盘。
- **Windows 上 npm/pnpm 判据误报「命令不存在」**。execFile('pnpm') 在 Windows 上 ENOENT（真实文件是 pnpm.cmd，Node 不做 PATHEXT 扩展）。加了 resolveWindowsCommand：按 PATHEXT 找到 .cmd，写一个临时 bat（chcp 65001 切 UTF-8），经 cmd.exe 执行，跑完删掉。试过直接 cmd /c "路径" "参数"，中文路径会被引号剥离规则拆坏——这条路实测不通，所以走临时文件。
- **flow.yaml 的能力以前比文档说的少**。writes 不会自动存模型输出；gate.kind 的四个值只有 `artifact_present` 真接进了执行器；on_success / on_gate_fail 从头到尾没被读过。现在把 schema 缩到真实支持的范围：不认识的键、没实现的 gate.kind、跳转字段一律报错并说清该去哪配。顺带修了 BUILTIN_FLOW 自己过不了自己校验的问题（它写着 intent/verdict/assertions_exit_zero）。
- **产物写入不再裸奔**。saveArtifact 和 writeEvidence 改成临时文件 + rename。Execution_Log.md 是追加写，被中途杀掉时最后一行可能不完整——读取侧容忍，文档里"断电不会留下要人修的东西"改成明确的边界说明。
- **flow.yaml 语义错误带真实行号**。以前一律 line: 0，文档承诺的"报错带行号"只对语法错成立。解析时用 Symbol 把行号挂在节点上（不进 JSON、不影响深比较），校验时读出来。
- **测试随包发布**。`tests/` 进 `files`，
npm test 就能跑 28 套。paths.mjs 默认把被验对象指向包根，用户解压后可直接验证自己手上这份。开发仓库的 run-all.mjs 另有 35 套（多 7 套补丁链一致性，只在有基线的仓库里有意义）。
### 门控：一份实现，真正接上

- **删掉重复实现**：gate.mjs 里那四个导出（evaluateReadiness / guardToolCall / extractReadiness / `buttonState`）在 index.js 里只被 import、从没调用过，真正跑的是另抄的一份 `assertNoEmptyBlindspots`。现在五维判定收进 gate.blindspotGaps，两边都调它；SCORE_FLOOR 和维度名也只有一份定义。
- **前置拦截接上了**：ctx.tools.guard() 以前没注册过，模型想绕过第 1 阶只要换个工具就行。现在 intentGate: 'enforce' 时会注册，project_run / project_resume / project_rollback 一律拦，只读工具和提问照常放行。默认 off——装上即用，不预置门槛。

### 目录门控：默认不再拦

- `flowGate` 默认从 strict 改成 off。原注释写着「auto 默认不拦」，代码却是 strict，两句互相矛盾；auto 这一档甚至不在合法值里，写了会被悄悄归一成 strict。
- 新增 auto 档，三种值都认。
- `flowRoot` 配了绝对路径不再顺带把门关死：它只决定「该去哪」，拦不拦由 `flowGate` 说了算。

### 判据白名单：划清界线

- 补上 git -c core.pager=sh、
npm exec -- node ...、pnpm dlx 这类「绕过白名单去起别的进程」的漏洞，一律拒。
- 
node -e / python -c **默认放行**：那是写轻量判据的常见写法（
node -e "require('assert')..."），一刀切等于把正常用法砍了。要更紧就开 checkStrictEval。
- README 的限制一节改成实话：白名单挡的是手滑，不是刻意。

### 配置与打包

- cordis.patch.yml 清空四个模型名和 `flowRoot`。原来包里写着本机的 kimi-k3.1-pro / hy4flash / D:\新建文件夹 (4)——别人装上第一件事就是手工改这几处。
- `budgetUsd` 从 z.natural() 改成 z.number().min(0)，可以填小数了。之前想设 2.5 会被 schema 直接拒掉。
- 新增 snapshotKeep（默认 40）：快照以前只增不删，跑十几轮返工能堆上百张。现在每次提交后截到最近 40 张，，0 表示不删。

### flow.yaml 解析

- 支持块标量 | 和 >（含 |- / |+ 变体）。以前 instructions: | 会被读成一个字面量 "|" 再报缩进错——README 自己举的多行指令例子读不了。
- 支持 `reads:` 下面 - a.md 这种纯标量列表项。以前会变成 [{}, {}] 加一句「看不懂」。

### 文档

- 「五段」统一成「四阶」（当前行为描述改完；CHANGELOG 和 RELEASE-0.3.0 里的历史记录保留原文，「五段补丁脚本」指的是脚本数量也不动）。
- 测试套数统一成 run-all.mjs 实际跑的数字；_heartbeat-regression.test.mjs 以前谁的 runner 都不跑，现在进了 SUITES。
- locale/*.json 补齐：10 个工具、14 个命令都有文案（原来只有 7 个工具、6 个命令）。
- 清掉已装副本里三个 .bak（228KB + 14KB + 51KB），.gitignore 补上 *.mjs.bak-*；顺手去掉 domains.mjs 的 BOM。

**测试**：35 套全过（新增心跳回归），回归语料 9/9。
---

## [0.9.0] - 2026-12-04

九个包一起落地：问题闭环、补丁台账、断言执行器、声明式流程、面板、阶段级模型、完成契约、回归语料、文档制度。

### T3 · 断言执行器

- **第 4 阶多了一个说了算的声音**：`Requirement.md` 前置块里的 `checks` 会被插件自己跑，退出码不对就判 FAIL，模型说 PASS 也不算。详见 `docs/CHECKS.md`。
- 判不了不等于判过了：要求没写 `cmd` 的记 `unverified`，不会跟着别的命令一起 PASS。
- 防篡改：判据那段的 sha256 在第 2 阶入口落盘，第 4 阶复算，对不上停机报「判据被改」。只覆盖判据，不覆盖要求正文——改文案不算作弊，改考题才是。
- 白名单默认 9 类构建测试命令，`rm`/`curl`/`ssh`/`powershell -enc` 一律拒。配置只能往上加，加不了也删不掉默认那几条。
- 命令走 `execFile` 不过 shell，`;`、`|`、`&&` 只是普通参数。

### T1 · 问题闭环

- **返工不再是整轮重跑**：质检判 FAIL 时产出带编号的问题清单（`Q-001` 起），第 3 阶只按没闭环的修。详见 `docs/ISSUES.md`。
- 跨轮沿用原编号；上轮 closed 的不许复活，除非本轮 diff 碰了同一文件同一区段，那时标 `reopened`。
- 问题缺 `detect` 或 `pass` 判「缺少可执行定义」，整轮 FAIL——没有检测命令的缺陷定义等于没定义。

### T2 · 补丁台账

- **回滚只动 agent 真的写过的路径**：第 3 阶每次写文件都追加一行到 `.project-flow/<project>/ledger/patch-ledger.jsonl`，回滚新增 `mode="ledger"` 按台账还原。详见 `docs/LEDGER.md`。
- `beforeSha`/`afterSha` 都是插件自己算的，不靠实施段自述。
- 台账有坏行时报行号并拒绝回滚，不静默跳过。

### T4 · 声明式流程

- **每阶读哪些文件可以配了**：项目目录下放一份 `flow.yaml`，`phases[].reads` / `writes` 写什么就读什么，代码不再写死。新增 `flow.schema.mjs`，手写 YAML 子集解析，不引依赖。
- 校验分两档：`errors` 让 `project_run` 直接拒跑，`warnings` 只写日志。**每条错误都带行号**——不给行号的配置错误，用户拿着只能从头数。
- `on_fail` / `on_success` 只能指向前面出现过的环节。指向后面会成环，`max_rework` 管的是同一个环节返工几次，管不了跨环节来回跳。
- **中间阶段能插了**：`flow.yaml` 里实施和质检之间的环节会被逐个跑起来，每个起一个通用子会话，读它声明的文件、按 `instructions` 干活，产物缺失就停机。任务书举的安全评审就属于这一类。
- 顺序按位置认：前三个是需求/规划/实施，最后一个是质检，中间的都是额外阶段。少于四个环节直接拒。
- 没有 `flow.yaml` 时走内置四阶，`slice(3, -1)` 切出空数组，一个额外阶段都不跑——行为和 0.8.x 逐条一致，由 `run-all.mjs` 那 28 套守着。
- 额外环节没写 `instructions` 会给一条提醒，跑起来则跳过并记日志，不拿空 prompt 硬起子会话。

### T6 · 阶段级模型路由

- **每一阶可以单独配模型了**：`flow.yaml` 的 phase 上写 `model: { provider, model }`，这一阶就用它。优先级 phase 配置 > `project-flow.json` > 继承主对话；三个都空还是「跟主对话走」，空串的语义没变。
- 接入点是规划、实施、质检三处。实施段在返工循环里每轮重新算一次——中途改了配置，下一轮就按新的来。
- 审美采集（`stageKey: 'search'`）不吃这个覆盖：它不是四阶里的任何一阶。
- **回退日志改成每级都记**：`tried=<哪一级> reason=<为什么>｜fellBackTo=<落到哪>。以前只留第一个错误，「配置那个起不来」会把「继承主对话也起不来」吞掉，日志上看着像一次成功回退。
- **模型名写错当场拒**：`project_set_model` 保存前查本机模型目录，不在就拒绝并列出可用的，不再等跑起来才在回退日志里看见。三种写法都认（`kimi`、`workbuddy/kimi`、`workbuddy kimi`）；一个模型都探不到时放行——那时候拦人等于把人锁在配置外面。
- **没做**：`/flow-set 模型 <phase> <model>` 写 `flow.yaml` 的入口。现在 `/flow-set` 改的仍是 `project-flow.json`。

### 状态栏独立

- **一个对话一条状态栏**，不再所有对话共用一条。根因是两处叠加：`mine` 只在这一轮正在跑时为真、跑完就假；客户端拿「全表第一个项目」兜底。两个凑在一起，每个对话看到的都是同一个项目。
- 项目现在记 `ownerSessions`（落盘，只留最近 8 个）：哪些会话碰过它。跑完、重启、隔天回来都还认得出来。存数组是因为 A 对话开的项目，B 对话可以接着 resume，两边都该看得见。
- `owned` 有三个值：`true` 归我、`false` 明确不归我、`null` 归属未知。老项目（升级前跑的、state 里没有 `ownerSessions`）是 `null`——不能judge成「不是我的」，否则升级当天历史项目会一起从栏里消失。
- 显示优先级：自己正在跑的 → 自己碰过的里最近更新的 → 当前目录对着的 → 归属未知的老项目。**明确不归我的永远不顶上来**，那正是共用的来源。
- 没有自己的项目时显示空态「这个对话还没开工 · 另有 N 个」，不借别人的结论。以前 `target` 为空会拿全表算，还是别人的数据。
- 停止按钮也只停自己的：栏里不显示别人的项目，就不该给一个能停别人的按钮。

### T5 · 面板（数据层）

- `/panel` 每个项目多带一个 `report`：还开着的问题清单（`id`/`severity`/`location`/`claim`/`detect`）、断言的分类计数（pass/fail/unverified）、挂掉的那几条命令（带退出码）。
- 新增 `parseAssertionBlock()`，从 `QA_Report.md` 前置块读断言，和 `parseIssueBlock()` 同一个路子。`stdoutTail` 只判有无，不读内容——整段 stdout 塞进面板没法看。
- 读不到报告返回空结构，不抛：没跑过质检的项目本来就没有这份文件。
- **界面还没动**。DSH 客户端只暴露 `conversation.session.header.actions` 一个插槽，没有侧栏位；面板内容打算扩展现有的弹出层，不新增路由。

### T5 · 面板

- **点开状态栏看到的变了**：顶部一条 `v0.8.3 · 第 2 轮 · open 3 · 5 分 · ¥0.42`，下面一张四列表——阶段 / 状态 / 门禁 / 问题。
- 两个折叠块：**本轮没闭环 N 条**（展开见编号、严重级、claim 和检测命令）、**没过的命令 N 条**（展开见退出码和命令原文）。两块同时只开一个，都展开会比浮层本身还长。
- 没有问题就不画折叠块，不占地方。
- 浮层宽度 320 → 420，窄屏按 `innerWidth` 封顶。
- `/panel` 每个项目多带 `report`（issues / assertions 计数 / failed 命令）和 `startedAt`，顶栏多带 `version`。
- **耗时·token 没按阶拆**：state 里只有整轮的 `startedAt`/`updatedAt` 和总账，分阶那笔数在 watchdog 内存里、跑完就没了。硬摊到每一行是编数字，所以这两样放在顶部汇总，四列那一格换成「这一阶卡了几条问题」。
- 面板不起新路由，复用状态栏那条现有的 `/plugins/dsh-project-flow/panel`。

### T7 · 完成契约

- **要求、禁改项、判据存成 `contract.json`**，带 sha 指纹。每一阶的 prompt 都会重贴一遍——压缩带走的是对话，带不走磁盘。
- 贴的顺序在最前面：上下文被截断时，截掉的是后面的产物，不是约定。
- 压缩到 1200 字符是有顺序的：先砍「算做完」，再砍要求（从最后一条往前），**禁改项最后砍**。砍了它就是越界没人拦，比不写契约更糟。
- **越界会被发现**：实施段跑完拿快照 diff 出来的实际写入路径比禁改项，踩线就判 FAIL、把契约原文贴回 issues、并告诉人用 `project_rollback mode="ledger"` 撤掉。
- `hitsForbidden` 比的是规范化后的前缀或相等：`src/legacy` 盖住 `src/legacy/a.ts`，但不盖 `src/legacy2/a.ts`；反斜杠和大小写都归一。
- **做不到「调用前拦截」**：DSH 没给插件这个钩子。所以是「写完立刻查」，不是「没写就拦」——晚一步，但跑不掉。

### T8 · 回归语料

- `bench/corpus/` 9 份语料，**文件名就是断言**：`qa-pass.md`、`qa-fail-3-issues.md`、`qa-reverify-partial.md`、`qa-fail-missing-detect.md`、`reverify-table-not-defects.md`、`requirement-with-check.md`、`requirement-no-check.md`、`qa-fail-assertion.md`、`qa-unverified-only.md`。
- `bench/run.mjs` 跑一遍给 `{case, expected, actual, pass}`，任何一条不过就非零退出。可以带参数只跑一类：`node bench/run.mjs qa-`。
- `npm run bench` 一条命令。也接进了 `run-all.mjs`（`bench-check.mjs` 包一层），改判定逻辑会当场发现哪条语料变了。
- `reverify-table-not-defects.md` 是防回归的关键一条：一张复验对照表，**必须判成「没有问题」**——表格不是缺陷清单。

### T9 · 文档制度

- **`docs/anchors/` 八篇**：意图门控、文件白名单、diff 对账、问题闭环、断言执行、补丁台账、守护器、按模型分账。每篇四段：一句话不变量 → 为什么 → 实锤 → 门禁细节。实锤贴的都是这个仓库真挂过的案例（静默挂死误判、`beginStage` 从未调用、`/max/` 把 MiniMax 判成顶配、汇率两处不一致、复验对照表被当缺陷清单）。
- **`docs/adr/` 五篇**：四阶隔离、传文件不传对话、用 diff 判断改动、按问题返工、断言优先于描述。
- **README 从 31,171 字节压到 8,746 字节**（8.5KB），只讲怎么用；原理全部指向 anchors 和 ADR。结尾有一张「想知道的 → 看这里」的对照表。
- 没有 `THIRD_PARTY_NOTICES.md`：全程只借想法，代码一行没搬，注释里点过名的来源也删了。

### 工作流目录自动创建

- **建不出来现在会说清楚**：`mkdir` 失败时带上错误原因和试过的路径，拒绝信息里写明「换个能写的盘，或者把 flowRoot 配成你确定有权限的绝对路径」。以前这里静默退回，用户只看到一句「不在工作流目录里」，完全不知道是权限、只读盘还是路径不合法。
- **`created` 语义修正**：`mkdir` 对已存在的目录不报错，所以「建成功了」和「这次真的新建了」是两件事。以前混成一个字段，重复调用总报「新建了」——状态栏和日志里都会说一句假话。
- 补了 12 个测试，覆盖：默认 strict + 自动建、普通目录会建出「工作流」、建完 `insideFlow` 认得出、已在里面不重复建、配了绝对 `flowRoot` 就用它、建不出来带错误原因。这条路径以前一次测试都没有。

### 测试

`run-all.mjs` 从 21 套涨到 **34 套**，全部通过；其中回归语料 9/9。`client-bundle.test.mjs` 从 52 项涨到 **59 项**，新增七条渲染检查（四列表格、表头、版本号、两个折叠块、无 report 不崩、空 report 不画、耗时算不出来就不显示）。

---

## [0.8.3] - 2026-12-04

四个 HTTP 路由再接一层宿主自己的准入检查。界面和功能不变。

### 修复

**0.8.2 那层只看浏览器自愿交代的来源**

- 0.8.2 靠 `Sec-Fetch-Site` 和 `Origin` 判来源。这两个头由浏览器自己填，DNS rebinding 的时候 Host 指攻击者域名、socket 打到 127.0.0.1，这两条都可能缺席。
- 现在四个 handler 先问宿主：`connection.requestRejection(req)`。宿主判跨站（403）就直接拒；宿主回 401 只表示这个请求没带浏览器会话——地址栏直开、curl、桌面端都可能没有那个 cookie，本地诊断还要用，所以照旧放行。宿主没有 `connection` 服务（老版本）时跳过这一步，退回 0.8.2 那层。

### 说明

- 市场那条收录描述里写了一句「它的 HTTP 路由没有 DSH 的访问检查」，说的是 0.8.2 之前的状态。接上宿主准入之后这句不成立了，已另外提一个 PR 摘掉。

## [0.8.2] - 2026-12-04

给插件自己的四个 HTTP 路由加来源检查。界面和功能没动。

### 修复

**路由没有来源检查**

- **任意网页都能打**：`/plugins/dsh-project-flow/` 下面四个路由（`ping`、`models`、`diag`、`panel`）都只读，但注册时没校验来源。浏览器里随便哪个页面都能对 `127.0.0.1` 发一条简单请求。跨域读不到响应体，可 `?cwd=` 是请求方说了算的，靠响应大小和耗时就能一位一位问出某个路径下有没有项目。
- **现在的做法**：四个 handler 统一过一层 `localOnly`。`Sec-Fetch-Site` 只放 `same-origin` 和 `none`（地址栏直开），`cross-site` 一律 403；老客户端不认这个头，退回比对 `Origin` 和 `Host`；连 `Origin` 都没有的是命令行，本地诊断还要用，照常放行。

### 说明

- 这一版没有功能改动，装上去看到的界面和 0.8.0 一模一样。
- **版本号跳过了 `0.8.1`**。npm 上那个 `0.8.1` 是 0.8.0 那次发布撞上暂存占位后留下的空壳：内容就是 0.8.0 的代码，只是版本号写成了 0.8.1，装上去和 0.8.0 没区别。本来想用同号盖掉，但发布的 token 没有 unpublish 权限，摘不掉，只好发 0.8.2 跳过它。那个号已经标成弃用，别装。

## [0.8.0] - 2026-12-03

修状态栏、修账、修目录门控。全部是实测出来的。

### 修复

**状态栏**

- **按钮点了报「命令没送到宿主」**：宿主 `commands.execute` 的返回值外面套了几层包装，客户端写死了其中一种形状，换一层就全错。现在一层层剥到出现 `kind` 为止；认不出形状时把实际的键报出来。
- **点状态栏，对话框里多一条看不懂的字**：状态栏原来每次刷新都先调一次 `/flow-panel` 命令「触发计算」，而命令服务每执行一次都会往会话里追加 `command/run` 和带 text 的 `command/done`，界面把它当消息渲染。现在状态栏只走 HTTP，一次命令都不调，`/flow-panel` 命令本身也已下线。
- **状态栏整块空白**：`workspaceFiles` 服务在有些 profile 里不存在，客户端读不到自己的工作目录。现在 HTTP 面板接口接受 `sid`，宿主自己反查。
- **`sid` 反查一直拿不到目录**：`agents` 没走 `ctx.inject` 声明，而 Cordis 对未声明的服务是「访问即抛」，包 try 也只会得到 `undefined`。改成声明注入，并加了不依赖任何服务的磁盘兜底（读 `session_projcache` 里的 `record.identity.cwd`，本机实测 40/40 可解）。
- **两条状态栏显示一样**：面板数据不区分「哪个项目是哪个会话开的」。现在按会话标记 `mine`。
- **状态栏串栏**：`lastPanelFull` 是整进程一份，谁最后算谁覆盖。改为按工作流根分开存。
- **停止按钮停错项目**：两个项目同时跑时取的是「第一个在跑的」。现在优先停自己这个会话发起的。
- **提示条残留**：清理只挂在「点切换按钮收起」一条路上，点 ×、按 Esc、点外面都不清。现在一开一收都清，未启用状态下干脆不渲染。

**账与费率**

- **静默挂死误判**：心跳只在「每阶结束」记一次，一阶跑过 900 秒就被判 `FAULT_SILENT_HANG`——哪怕子会话一直在吐 token。现在接到子会话的 `session/event` 上。
- **计费按最贵单价套总数**：`beginStage()` 从未被调用，守护器不知道每阶用什么模型，一律拿最贵兜底价乘全部 token，虚高数倍。改为按模型分账。
- **换模型就没法估预算**：原来只内置 3 个模型的价。新增 `prices.mjs`，装好即探测本机所有可用模型，四级定价。
- **价目表两处各算一套**、**汇率两处各写一个数**：统一到 `resolvePriceTable()` 和 `cnyRate`。
- **型号族规则误判**：`max` 命中「Mini**Max**-M2.5」，中档模型被估成顶配价。改成卡词边界。
- **上次工作目录被写脏**：`project-flow.last-root` 跑一次测试就写成临时目录。现在只记真的在「工作流」里、且不在临时区的路径；删掉了没人读的 `lastRoot()`。

**目录门控**

- **在默认工作区也能跑工作流**：配了绝对 `flowRoot` 时，在别处调 `project_run` / `project_resume` / `/flow` 会自动把工作目录挪过去，等于在用户工程目录旁边另起一个 `.project-flow`。现在一律拒绝并指出该去哪个目录；没配 `flowRoot` 的仍自动建目录。

### 新增

- `prices.mjs`：四级定价（你配的 → 内置已知 → 型号族估算 → 最贵兜底），每档带 `confidence`。
- `project_estimate` 工具：开工前估整个流程要花多少人民币，返工增量单列。
- `/flow-cost`：看实际花了多少，带分模型表格。状态栏有「花费」按钮。
- `/flow-prices`：列出本机每个可用模型的费率与来源。状态栏有「费率」按钮。
- `/flow-set 价格 模型名 输入价 输出价`：用真实报价覆盖估算。
- 花费每阶落盘：`state.json` 新增 `cost` 字段。

### 改进

- 状态栏报「工作流在哪」（`wherePath`），不再报会话目录。配置的 `flowRoot` 下面如果还有一层装着 `.project-flow` 的「工作流」，就指到那一层。
- 按钮成功后只显示一句「已执行 · 结果见会话日志」，正文留在会话日志。
- 去掉「面板」按键（返回 JSON，对用户没意义）。

### 测试

从 121 条增加到 150 条。新增 `prices.test.mjs`、`panel-buttons.test.mjs`、`concurrency-limit.test.mjs`、`session-cwd.test.mjs`、`flow-root.test.mjs`、`three-fixes.test.mjs`。修掉了 `project-flow-gate/watchdog.mjs` 是过期副本、20 条 watchdog 测试一直在验旧代码的问题。

### 发布记录

这一版是**第一次真正发到 npm**。之前 0.3.0 只打了 tgz、走 GitHub 分发，注册表上查不到；`npm view dsh-project-flow` 一直是 404。过程中撞了三件事，记下来免得以后重踩：

**一、首次发布被 npm 转成暂存（staged publish）**

新包名的第一次发布会先建一个 `0.0.0-stage` 占位，真实版本进暂存区等审批。所以 `pnpm publish` 报成功、registry 上却查不到 0.8.0，只有那个占位版本。等了一会儿它自己转正了，不用手动 approve。

**二、为了绕过暂存临时改过 0.8.1，又撤了**

改版本号重发时撞上：

```
409 Cannot publish over previously staged version "0.8.0"
```

同时那次 0.8.0 已经转正。所以 `npm unpublish dsh-project-flow@0.8.1 --force` 撤掉了 0.8.1，版本号改回 0.8.0，与 git tag 和本条日志对齐。

> 残留：registry 的版本列表里可能还挂着 `0.8.1` 的元数据，`latest` 指向 0.8.0，装到的就是 0.8.0。`0.0.0-stage` 是包名占位，**不要删**。

**三、`latest` 被占位版本占着**

占位版本抢了 `latest` 标签，别人装会装到它。手动改：

```
PUT /-/package/dsh-project-flow/dist-tags/latest  →  204
```

之后 `npm view dsh-project-flow version` 返回 `0.8.0`。

**发布凭据**：`~/.npmrc` 里现在存着 publish token（`bypass_2fa: true` 的细粒度令牌）。npm 正在逐步取消「绕过 2FA 的代币」，2027-01 后可能失效，到时要么换 Classic Automation，要么开 2FA 走 `--otp`。

### 上架插件市场

投稿到 `awesome-dsh-plugin/awesome-dsh-plugin`，PR **#20891**。

市场目录**不是扫 npm 自动收的**，而是读那个仓库的 `data/plugins/*.yml` 构建：一个插件一个 YAML 文件，两个 README 都是生成的，手改 README 会被拒。提交的文件是 `data/plugins/LiuShi611__dsh-project-flow.yml`，`category: workflow`。

提交前把 GitHub 仓库描述改对了——原来写着「Five-stage」，那是 0.3.0 的说法，0.4.0 就合并成四段了。官方明确写着描述会跟代码核对，夸大是头号退回原因。

另外核对过官方门槛：`dsh.bundle.patch` 已声明、`cordis.patch.yml` 在仓库根、仓库创建满 1 天、有 `dsh-plugin` topic、代码真实可用。

---

## [0.7.9] - 2026-12-03

> 依据：`package.json` 里的 `version`、`project-flow-gate/index.js.baseline`（233,970 字节，2026-12-03 10:35）。

0.6.0 之后的累计改动：相对 `index.js.chain.baseline` 增加 2106 行。实际内容按新增的顶层函数可还原为四块：

**目录门控**（`FLOW_DIR_NAME` / `FLOW_GATE_MODES` / `flowModeOf` / `flowRootOf` / `insideFlow` / `flowGateMessage` / `ensureFlowRoot` / `flowAncestor`）
只在「工作流」目录里开工作模式；`flowRoot` 可配绝对路径；`flowGate` 可关。

**状态栏**（`panelStops` / `panelSnapshot` / `writePanelFile` / `watchRootOf` / `focusOf` / `mergeSignals`）
会话标题栏里一格 chip，点开是浮层：四段全貌、三阶模型下拉、停止/继续按钮。

**自愈与续跑**（`buildResumePlan` / `pickResumable` / `explainStop` / `writeNextStep` / `diagnoseEmptyError` / `writeFileAtomic`）
崩溃、重载、被杀之后按磁盘产物从中断那段接着跑，已经通过的段不重做。

**输入准备**（`CONTEXT_FILE` / `readRememberedContext` / `writeRememberedContext` / `splitRoute` / `PREVIEW_DIR` 相关）
盲区结论跨会话记住；模型路由字符串拆成 provider + model；质检能看渲染图。

同一天还修了 `verify-v4.mjs`（07:55）与 `client.js`（10:36）。

---

## [0.7.x] - 2026-12-02

> 依据：新增模块的文件时间戳，全部落在 2026-12-02。
> **版本号未确认**：这一天装到 0.7.9 之前的哪个中间版本号上，没有实物能对上，所以不写具体数字。

这是加「外部能力」的一天，四个新模块：

| 文件 | 时间 | 作用 |
|---|---|---|
| `aesthetic.mjs` | 10:46 | 审美约束：按载体（PPT/网页/卡片/文档）注入排版规矩 |
| `aesthetic-seeds.mjs` | 11:07 | 内置版式骨架种子 |
| `aesthetic-library.mjs` | 11:08 | 版式库：采集、打分、按用过/过关排序 |
| `domains.mjs` | 11:24 | 行当包：按任务关键词识别领域，给该行当的交付物与验收项 |
| `desktop.mjs` | 11:56 | 桌面工具接入 |
| `evidence.mjs` | 19:44 | 证据包扩充（相对 11-30 版本） |
| `README.md` | 20:13 | 文档重写到 0.7 口径 |

配套：`/flow-patterns`、`/flow-domain` 两条命令，`/flow-set 审美`、`/flow-set 领域` 两个开关。

---

## [0.6.0] - 2026-11-30

> 依据：`project-flow-gate/package.json.baseline` 里 `"version": "0.6.0"`（21:51）；`docs/FEATURES.md` 页首写着「版本 0.6.0」；`project-flow-gate/功能全清单.md`（21:34）同名标注 0.6.0。

这是核心功能定型的一版。0.6.0 的功能清单章节就是当时的实况：

```
零、工作流目录        一、流水线          二、状态机
三、九个工具          四、十个命令        五、状态栏
六、产物              七、完成证据包      八、三道闸（执行守护器）
九、自愈              十、第 1 阶的门控   十一、配置
```

也就是说：**证据包、执行守护器、自愈、意图门控在 0.6.0 就已经齐了**，后面的 0.7 是在这上面加审美、领域和目录门控。

同一天早些时候（08:06–08:53）做的三件事，都记在 `问题清单.md` 里：

1. **证据包线上是坏的**：`watchdog.tokens` 取值器只加在工作区副本、没同步到装好的插件，`evidence` 字段永远是空字符串；24 条单测全绿是因为它们 import 的是副本。→ 修成 `watchdog-tokens.test.mjs`，并把测试改成验装好的那份。
2. **同一错反复出现要熔断**：`RepeatBreaker` 按 `Execution_Log.md` 新增行计数，同一指纹 3 次即判死循环。
3. **重建检查**：`rebuild-check.mjs`，确认打包产物能跑。

---

## [0.4.0] - 2026-11-26 至 11-30

> 依据：`apply-fixes.mjs` 第 500 行写着 `pkg.version = '0.4.0'`；`verify-deploy.mjs` 第 149 行有检查项「版本号跟着功能走（不低于 0.4.0）」。

这一版做了两件结构性的事，都留下了完整补丁：

**一、五段改成四段**（`patch-v4.diff`，11-27 13:58）

```
1: '问意图' → '需求'
4: '自检'   → '质检'
5: '验收'   → 删除
```

原来第 1 段问意图、第 5 段出验收报告都在主对话；改成四段之后，第 1 段仍是主对话（子会话问不了用户），但没有独立的第 5 段验收，验收压进证据包。配套 `migrate-v4.mjs` 迁移旧的 `state.json`。

**二、意图门控**（`patch.diff`，11-26 20:06）

引入 `gate.mjs`：`evaluateReadiness`、`guardToolCall`、`extractReadiness`、`buttonState`、`DIMENSION_KEYS`、`MIN_CONCLUSION_LENGTH`。就是现在那套「五格盲区必须有具体结论、写『已确认』三个字过不了检验」的硬门槛。

**三、执行守护器**（`patch-watchdog.diff`，11-27 15:14）

引入 `Watchdog`：三道闸——次数熔断（同一错 3 次）、活性巡检（一段时间既没写文件也没 API 返回）、预算熔断（累计花费上限）。

---

## [0.3.0] - 2026-11-25

> 依据：git 提交 `7ad11c1`「初始提交：五段工作流插件 dsh-project-flow v0.3.0」；`_release/dsh-project-flow-0.3.0.tgz`（122,112 字节）与同名 `.zip`；`docs/RELEASE-0.3.0.md`。

首次公开版本，**五段**工作流：问意图 → 规划 → 实施 → 自检 → 验收。中间三段各开独立子会话，只传任务书不传过程。

当天还有 6 个后续提交，都是发布相关的修补：

- 给 PowerShell 脚本补 UTF-8 BOM（5.1 读无 BOM 会按 GBK 解码，中文全乱）
- `push.ps1` 覆盖四种占位符写法
- 填入仓库地址 `LiuShi611/dsh-project-flow`
- 修掉三个「下载即跑」的缺陷，许可改为 PolyForm Small Business 1.0.0
- 打包只收 `docs/*.md` 与 `assets/*.png`
- 补 v0.3.0 发布说明

---

## 版本号对不上的地方

**0.5.0 没有任何实物。** 全盘搜过：gate 目录、插件目录、npm 缓存、pnpm store、git 全部引用，只有 0.3.0、0.4.0、0.6.0、0.7.9 四个字样。

从时间上看，0.4.0 是 11-30 08:24 由 `apply-fixes.mjs` 写进去的，0.6.0 是同日 21:51 的 `package.json.baseline`。中间那半天做了证据包（08:06）、重建检查（08:53）、守护器重写（19:07）——如果 0.5.0 存在过，就在这个窗口里，但没留下任何痕迹，所以不能替它编内容。

---

## 从这一版起的规矩

0.8.0 起，每个版本必须在 `CHANGELOG.md` 里有条目，且 `package.json` 的 `version` 与条目对应。发版前跑一遍测试套件（`project-flow-gate/run-all.mjs`）。

仓库那边建议同时打 tag，这样历史是自带的、不靠人记。要我现在把当前状态提交并打 `v0.8.0` 吗？