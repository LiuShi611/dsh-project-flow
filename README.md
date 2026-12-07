# dsh-project-flow

[![npm version](https://img.shields.io/npm/v/dsh-project-flow)](https://www.npmjs.com/package/dsh-project-flow)
[![npm downloads](https://img.shields.io/npm/dm/dsh-project-flow)](https://www.npmjs.com/package/dsh-project-flow)
[![tests](https://github.com/LiuShi611/dsh-project-flow/actions/workflows/test.yml/badge.svg)](https://github.com/LiuShi611/dsh-project-flow/actions/workflows/test.yml)
[![node](https://img.shields.io/badge/node-%3E%3D20-brightgreen)](https://nodejs.org)
[![license](https://img.shields.io/badge/license-PolyForm%20Small%20Business%201.0.0-blue)](LICENSE)

给 AI Agent 加一层交付控制：**让长任务可验证、可审计、可回滚**。

纯本地运行，不起外部请求、不上传代码或数据。许可：100 人以下且上一财年收入低于 100 万美元的公司与个人可免费商用，超出见 [docs/COMMERCIAL.md](docs/COMMERCIAL.md)。

多数 agent 干完活只说一句「好了」。你没法知道它改了哪些文件、有没有漏掉你提的要求、
出事了能不能退回去。这个插件把这些变成硬事实：

- **可验证** —— 每条要求配一条能跑的 check 命令，退出码说话，不是模型自评
- **可审计** —— 每次写文件进补丁台账，每轮的改动有快照 diff，最后出一份机器可读的完成证据包
- **可回滚** —— 按台账精准还原（只动那一轮写过的文件），或者按快照整棵退回去
- **有上限** —— 每次 API 调用前查账，花超了硬停

## 30 秒装上，先看它能不能跑

```sh
dsh plugin --profile <你的 profile> add dsh-project-flow
```

装完重启 dsh，输入 `/flow-doctor`。它逐项报 node / 依赖 / 目录 / 配置，只读不写，不起子会话，不花钱。

跑通了再往下看。跑不通就把那段输出贴到 [#2 收集帖](https://github.com/LiuShi611/dsh-project-flow/issues/2)——贴输出比描述症状有用得多。

## 别装错包

npm 和几个第三方目录里有名字相近的东西，不是同一个：

| 包名 | 是什么 |
|---|---|
| `dsh-project-flow` | 这个。四阶交付控制：判据定结论、补丁台账、快照回滚、预算熔断 |
| `@yitian951012/dsh-project-dev-flow` | 另一个人的包，证据驱动的项目开发流程，DSH bundle + agent preset |

两个都能挂进 DSH，管的事不一样：那个偏「开发流程怎么组织」，这个偏「活干完了怎么证明、出事了怎么退回去」。可以同时装，撞不上。

第三方目录里如果看到 `dsh-projectflow`（没有连字符）——npm 上没有这个包名，按 `dsh-project-flow` 装。

## 两种节奏

一件事该走多重的流程，取决于它有多重。

| | 开几个子会话 | 适合 |
|---|---|---|
| `safe`（默认） | 规划、实施、质检各一个 | 长任务、要交出去的东西 |
| `quick` | 只开实施一个 | 改一行配置、修个错别字 |

`quick` 省的是两次子会话的时间和钱，不是省掉判断：check 照样逐条跑，只要有一条没过、
或者有要求压根没写 check，立刻退回派子会话，跟 `safe` 一样。

**第一次拿它跑东西，先设成 `quick` 试一次**——只看它能不能在你这台机器上从头走到尾，别一上来就上完整四阶。

```json
{ "deliveryMode": "quick" }
```

路径：`C:\Users\<你的用户名>\.dsh\project-flow.json`（Windows）。也可以用 `/flow-set deliveryMode=quick`。

## 四个阶段

**第 1 阶 · 需求** —— 在主对话里问清楚：你要什么、五个盲区各是什么结论、能写成命令的判据有哪些。没问够就拒绝开跑，详情见 [anchors/intent-gate.md](docs/anchors/intent-gate.md)。

**第 2 阶 · 规划** —— 独立子会话，只读 `Requirement.md`，产出 `Plan.md`。`quick` 模式下这一步跳过，任务书直接取 `Requirement.md` 原文。

**第 3 阶 · 实施** —— 独立子会话，只读 `Plan.md`（返工时加读上一轮 `QA_Report.md`），写代码 + `Execution_Log.md`。每次写文件都进补丁台账。

**第 4 阶 · 质检** —— 独立子会话，先由插件自己跑 `Requirement.md` 里的 `check` 命令看退出码，再让模型读 diff 判。判 FAIL 时产出带编号的问题清单，第 3 阶只修没闭环的那几条。`quick` 模式下，如果每条要求都有 check 且全过，这一步不派子会话，直接按退出码判。

阶与阶之间靠磁盘上的文件交接，所以进程崩了、插件重载了都能 `project_resume` 原地接着跑。

为什么这么拆、每段的门禁细节、踩过哪些坑，都在 `docs/anchors/` 和 `docs/adr/` 里。

## 跑完给你什么

一次跑完（或者中途停住）之后，你要看的只有三样：

```
PASS｜停在第 4 阶
  要求：2/2 条过
  判据：2/2 条过（未过 0，判不了 0）
  外部测试：退出码 0｜npm test
  改动文件：3 个（这轮）
  返工：1 次
  证据：<工作目录>/.project-flow/某项目/Completion_Evidence.json
  回滚：可用，4 张快照
```

- **八行账单** —— 终端最后那一段。要求数和判据数分开算：一条要求挂几条 check 时，全过才算这条过；没写 check 的算判不了，不算过。「外部测试」那行是 0.13.7 新加的，因为验收改成三态之后，光看 PASS/FAIL 已经看不出测试到底跑没跑。
- **`Completion_Evidence.json`** —— 机器可读的那份，五个字段各有来源：`requirement_met` 来自外部测试的退出码，`cost_incurred` 是插件按字符估的（会标明不含子会话上下文；宿主报了真账时同一格里还有实报那一侧），`retry_count` 拆成阶内重试 / 返工 / 回滚，`files_modified` 来自快照 diff，`remaining_risks` 来自 QA 报告。另有 `execution` 段记下宿主、宿主版本、模型、沙箱，以及宿主自己报的真实 token 用量（Codex 每个 turn 结束都会报；DSH 子会话不返回用量，那一格是 `null`，不是 0）。宿主报了真账时，`cost_incurred.precision_note` 会换成对照口径，写明估算值只相当于实报的百分之几——实测差得不少，见下面那条。
- **`Next_Step.md`** —— 只在没跑通时出现，写清停在哪、为什么停、能不能接着跑、下一步干什么。

**验收是三态，不合并成一个 PASS：**

| 结论 | 什么意思 | CLI 退出码 |
|---|---|---|
| `passed` | 质检过了，外部测试真跑过且退出码 0 | 0 |
| `passed_unverified` | 质检和判据都过了，但没有可跑的外部测试 | 0 |
| `test_failed` | 质检说做完了，但项目自己的测试退出码非 0 | 1 |
| `blocked` | 有要求没写 check，判不了，停机等补判据 | 1 |

以前只有「PASS / 不是 PASS」两档，于是「质检过了、测试退出码 3」也会打一个 PASS，报告上同时印着「PASS」和「测试未通过」——一个卖「完成证据」的工具自己出这种矛盾结论，是产品问题不是排版问题。现在测试挂了一定叫 `test_failed`，绝不会被印成通过。

**没有一条 check 的项目不再默认放过。** 原来 `criteriaInPlay()` 在断言为空时返回 false，整段门控不生效，退化成「模型说 PASS 就 PASS」。现在默认就是门控：没有可执行判据 = 全部 unverified = 不判 PASS，停机并告诉你该在哪几条上补 check。纯文档、纯汇报这类确实写不出命令的活，用 `allowUnverified: true`（配置）或 `flow run --allow-unverified` 明示放行——那是例外，不是默认。

**账单和证据包现在是同一份数据。** 「改动文件」那行以前是 CLI 自己跑 `git status` 数出来的，跟证据包的快照 diff 不同源——项目里有个开跑前就没提交的文件，两个数就会差。0.13.9 起这个数从 pipeline 直传，两边一定一致；没跑到验收才退回数工作区，那时候报告里会写明「工作区当前」。

**字段级别的说明看 [docs/EVIDENCE_SCHEMA.md](docs/EVIDENCE_SCHEMA.md)** —— 每个字段是什么、从哪来、什么时候是 `null`、v2 → v3 改了什么、兼容读法怎么写。要拿证据包写脚本、接报表，或者核对历史版本，看那份。

## 环境要求

Node 20+、DSH 0.2.0+。本机开发用 `file:` 装的要注意：pnpm 落地时是**复制**不是软链，改完源码得同步到 `node_modules` 副本再重载插件。

| | 状态 |
|---|---|
| Node 20 / 22 | 支持，CI 在 Windows 和 Linux 上都跑 48 套测试 |
| Node 24 | 没验过 |
| DSH 0.2.0+ | 支持 |
| Windows | 主力开发环境，中文路径 / 长路径 / 盘符 / 尾随分隔符都有回归 |
| Linux | CI 覆盖 |
| macOS | 只有一个外部数据点（issue #1，已修），没做完整实测 |
| git | 回滚需要；没有也能跑，只是结论里写「快照不可用」 |
| Codex CLI | 只在用 `flow` 命令时需要（DSH 插件模式不用） |

## 在 DSH 之外跑（Codex CLI）

四阶、快照、台账、判据、证据包跟「跑在哪个宿主上」没关系，绑定的是**怎么起一个子会话**这一件事。这件事现在可以换成 `codex exec`：

```sh
flow doctor     # 先看环境：node / codex / 依赖 / 目录 / 配置，逐项报
flow init       # 写一份能直接跑的任务书
flow run        # 就跑它
```

从 npm 装的话 `flow` 直接可用（`npm i -g dsh-project-flow`）；从仓库里跑用 `node bin/flow.mjs` 代替。

**这里是 Codex CLI，不是 ChatGPT。** 调的是本机那个 `codex` 可执行文件（`codex exec --json`）。ChatGPT 网页对话、ChatGPT 的连接器、MCP 客户端都走不到这条路上——那些没有本地文件系统权限，也跑不了你的判据命令。把它理解成「插件接进了 ChatGPT」是错的。

`task.json`：

```json
{
  "intent": "把日志级别从 info 改成 debug",
  "requirements": ["config.json 里的 log.level 是 debug"],
  "checks": [{ "req": 1, "check": "node -e \"…\"", "checkExit": 0 }]
}
```

`flow init` 生成的那份可以直接改成自己的。跑完是这样一张账单：

```
PASS｜停在第 4 阶
  要求：2/2 条过
  判据：2/2 条过（未过 0，判不了 0）
  改动文件：3 个
  返工：1 次
  证据：<工作目录>/.project-flow/某项目/Completion_Evidence.json
  回滚：可用，4 张快照
```

常用参数：`--model`（留空用 codex 自己的配置）、`--sandbox read-only|workspace-write|danger-full-access`（默认 workspace-write）、`--mode safe|quick`、`--max-rework`、`--strict-verification`、`--allow-unverified`。

`--dry-run` 只检查环境，不起子会话、不花钱。

**判据没写全，起子会话之前就拦。** `flow run`（含 `--dry-run`）先查每条要求有没有 check，缺哪条、怎么补、不想补该加什么参数，一次说清，退出码 2。以前这个检查只在第 4 阶做——三条要求只写一条判据，要等三次子会话全烧完才被告知，那时钱已经花了。

图片能传：prompt 里的 image 块会落盘成临时文件、用 `-i` 交给 codex。认不出来的块（比如只有 mime 没有数据）会被跳过，并在 stderr 明说「有几张没传过去」——不会安静地丢。

退出码：0 = 验收通过，1 = 没过或出错，2 = 用法错误。加 `--strict-verification` 之后「没有外部测试」也返回 1。

codex 自己会报真实 token 用量，跟插件的字符估算一起打印出来——两个数分开看，估算值不是账单。

**这两个数差多少**：一个三阶任务（规划 + 实施 + 质检），插件按字符估出约 2200 token，codex 实报 11 万到 12 万，**差 50 倍上下**。大头是系统提示词、工具调用往返和每轮重发的上下文——那些不进我们数的字符里。

### 预算按哪个数卡

0.14.0 起 `budgetUsd` 真的按实报控了。**每次调用前**（`onAttempt`，含阶内重试）插件先把宿主报的用量喂进预算器，再把估算和实报**取大的那个**去和上限比。

取大而不是取某一个，因为两边各有洞：估算漏掉系统提示词和工具往返，明显偏低；实报是滞后的，当前这一轮还在飞的时候它还没更新。

**这个上限是调用前熔断，不是绝对封顶。** 超了之后不再起新的子会话，但正在跑的那一轮会跑完——所以实际花掉的钱可能比上限多一点。写成「封顶」是不诚实的。

超限之后**不做故障复核**：复核问的是「活干完了没有」，预算超限问的是「还能不能再花」，产物刚好达标也照样停。这一轮已经写下的东西留着，回滚或继续由你决定。

证据包里 `cost_incurred.budget` 四个数分开摆：

```json
"budget": {
  "limit_usd": 10,
  "usd_from_estimated_tokens": 0.0022,
  "usd_from_actual_tokens": 0.16,
  "enforced_usd": 0.16,
  "enforced_basis": "actual",
  "exceeded": false,
  "enforcement": "before_each_attempt",
  "enforcement_note": "调用前熔断：超限后不再起新的子会话，但正在跑的那一轮会跑完，所以实际可能略超上限。"
}
```

`enforced_basis` 说明这次卡在哪一边。只给一个数的话，事后没法判断「这一轮到底控住没有」。

### 金额是怎么来的

宿主只报 token 数，**不报钱**。证据包里所有 `usd_*` / `cny_*` 都是 token 乘插件价目表（内置的，或者你配的 `priceTable`）算出来的。

所以字段名一律写成 `usd_from_estimated_tokens` / `usd_from_actual_tokens`，并带一格 `usd_basis: "plugin_price_table"`。叫 `actual_usd` 会让人以为那是宿主编单——它不是。

### 看报告

```sh
flow report                       # markdown，打到终端
flow report --format html --out r.html
flow report --format json         # 原样吐证据包
```

只读 `Completion_Evidence.json` 和 `state.json`，不改任何东西。HTML 是单文件、样式内联、不引外部资源，双击就开，离线也能看，带一个「复制结果摘要」按钮。适合贴进 PR、发给评审、或者现场打开。

## 用法

### 工具

| 工具 | 作用 |
|---|---|
| `project_run` | 跑第 2–4 阶 |
| `project_resume` | 接续被中断的项目，已过的段不重做 |
| `project_status` | 看跑到第几阶；不带项目名就列全部 |
| `project_context` | 取这个目录上次确认过的五格结论，开新任务前先看，能沿用就别再问 |
| `project_doctor` | 体检遗留锁、坏状态；`fix: true` 才动手 |
| `project_snapshots` | 列快照与每轮动了哪些文件 |
| `project_rollback` | 回滚。`full` 整棵 / `precise` 那轮动过的 / `ledger` 按台账只撤自己写过的 |
| `project_models` | 看四阶各用什么模型、自愈与快照参数 |
| `project_set_model` | 改某阶模型，立即生效 |

### 斜杠命令

| 命令 | 作用 |
|---|---|
| `/flow 你的任务` | 开工作模式 |
| `/flow-status` | 跑到第几阶、返工几次、上次断在哪 |
| `/flow-stop [项目]` | 停，进度存盘 |
| `/flow-continue [项目]` | 从断点接着跑 |
| `/flow-resume 项目` | 接续被中断的项目 |
| `/flow-doctor [fix]` | 体检，加 `fix` 才动手 |
| `/flow-snapshots 项目` | 有哪些快照可回滚 |
| `/flow-set 阶段 模型` | 改某阶模型，不重启 |
| `/flow-models` | 看模型分工与参数 |
| `/flow-cost` | 看这个项目按模型分账的花费 |

## 目录门控

默认 `off`：在哪个目录都能开工作模式，装完就能用，不用先建目录再切工作区。

`flowGate` 和 `intentGate` 默认都是 `off`，这是**低门槛优先**的取舍：装完就能用，不拿门控挡路。它们管的是「会不会在你不想动的目录、没问清的意图上动手」，**不是安全隔离**——不做身份校验，也不当权限边界，白名单和 `.project-flow` 下的产物都不是。想硬一点就往 `strict` / `enforce` 调，但那仍然只是多一道确认；真正的安全边界要靠宿主自己的权限设置。

想让目录边界硬一点就设 `flowGate: strict`——那时只认「工作流」目录，不在那儿会拒绝并告诉你去哪。也可以用 `flowRoot` 填绝对路径把工作流固定到一个地方；`flowRoot` 只影响「该去哪」，不拦别处。

| `flowGate` | 行为 |
|---|---|
| `off`（默认） | 不拦，任何目录都能开 |
| `auto` | 认得出「工作流」目录就用它，认不出也不拦 |
| `strict` | 只认「工作流」目录，别处拒绝 |

## 每阶用什么模型

默认**全部继承主对话**——你在界面顶部切哪个，四阶就跟着用哪个。这是刻意的：写死模型名会让没装那个模型的机器卡死在实施段。

要单独指定就用 `project_set_model` 或 `/flow-set`，或者写进 `flow.yaml` 的 phase：

```yaml
- id: qa
  model: { provider: workbuddy, model: deepseek-v4-pro }
```

优先级：`flow.yaml` > `project-flow.json` > 继承主对话。填错模型名会被拒并列出可用的；真跑起来不可用会逐级回退，每条退路都记一行日志。

## 自定义流程

项目目录下放一份 `.project-flow/<项目>/flow.yaml` 就能改每阶读什么、写什么、中间插几个阶段：

```yaml
process: { name: with-security, version: 1 }
phases:
  - id: requirement
    reads: []
    writes: [Requirement.md]
  - id: plan
    reads: [Requirement.md]
    writes: [Plan.md]
  - id: build
    reads: [Plan.md]
    writes: [Execution_Log.md]
  - id: security
    reads: [Plan.md]
    writes: [Security_Report.md]
    gate: { kind: artifact_present }
    instructions: |
      检查这次改动有没有安全隐患，
      写进 Security_Report.md，附上具体行号。
  - id: qa
    reads: [Requirement.md, Plan.md, Execution_Log.md]
    writes: [QA_Report.md]
    gate: { kind: artifact_present, on_fail: build }
```

顺序按位置认：前三个是需求/规划/实施，最后一个是质检，中间都是插在实施和质检之间的额外阶段。

### 现在真正支持什么

说清楚比说漂亮重要。`flow.yaml` 能改的是**每阶读哪些文件、写哪些文件、中间插几个阶段**，别的都不在里面：

| 键 | 真实行为 |
|---|---|
| `reads` / `writes` | 决定这一阶的 prompt 里列哪些文件、产物该叫什么名。**不会**自动把模型输出存成 `writes` 里写的文件——那是模型自己写 |
| `instructions` | 中间阶段的活怎么干，原文进 prompt |
| `model` | 这一阶用哪个模型 |
| `gate.kind` | **只实现了 `artifact_present`**（跑完检查 `writes` 里的文件在不在）。写别的直接报错 |
| `gate.on_fail` | 质检判 FAIL 后回到哪个环节 |
| `gate.max_rework` | 这一阶最多返工几次 |

不支持、写了会报错的：`on_success`、`on_gate_fail`（执行器没有跨环节跳转）、`gate.kind: intent / assertions_exit_zero / verdict`（分别在 `project_run` 参数、`Requirement.md` 的 check、质检返工流程里，不在 flow.yaml）。

配置写错直接拒跑，报错带行号。没有 `flow.yaml` 时行为和不配时一模一样。

## 不许碰的路径

`project_run` 可以带 `forbidden: ["src/legacy"]`。实施段跑完会拿快照 diff 出来的实际写入路径比对，踩线就判 FAIL、把契约原文贴回去、并告诉你用 `project_rollback mode="ledger"` 撤掉。

只能在写完之后查——插件没有「工具调用前」那个钩子。晚一步，但跑不掉。

细节见 [anchors/patch-ledger.md](docs/anchors/patch-ledger.md)。

## 配置

在 `cordis.patch.yml` 里改，或者运行时用 `/flow-set`。

| 键 | 默认 | 作用 |
|---|---|---|
| `provider` | `spawn` | 默认子会话后端 |
| `planModel` / `buildModel` / `checkModel` | 空 | 四阶模型。**留空继承主对话** |
| `planProvider` / `buildProvider` / `checkProvider` | 空 | 各阶后端，留空用上面的 `provider` |
| `maxRework` | `2` | 最多返工几次 |
| `maxConcurrentProjects` | `2` | 同时跑几个项目 |
| `maxStageRetries` | `2` | 单阶异常后额外重试几次 |
| `stageRetryDelayMs` | `3000` | 重试基础间隔，第 n 次等 n 倍 |
| `stageTimeoutMs` | `900000` | 单阶截止，毫秒，0 不限 |
| `staleLockMs` | `1800000` | 锁心跳多久没更新算崩溃遗留 |
| `snapshotEnabled` | `true` | 关掉就没有回滚 |
| `snapshotExcludes` | 空 | 额外排除规则，逗号或换行分隔 |
| `snapshotKeep` | `40` | 只留最近几张快照，更老的截掉。`0` = 不截断 |
| `flowRoot` | 空 | 工作流放哪。空 = 当前工作区下的 `工作流`（系统盘上会自动挪到别的盘） |
| `flowGate` | `off` | 目录门控：`off` / `auto` / `strict` |
| `autoCreateFlowDir` | `true` | `strict` 下第一次开工自动建「工作流」目录 |
| `intentGate` | `off` | 意图门控前置拦截：`off` / `enforce`。`enforce` 时自查表没过，推进类工具一律拦 |
| `watchdogEnabled` | `true` | 守护器总开关 |
| `maxRepeatErrors` | `3` | 同一个错出现几次判死循环 |
| `silentMsPlan` / `silentMsBuild` / `silentMsCheck` | `300000` / `900000` / `900000` | 各阶静默多久判挂死 |
| `budgetUsd` | `10` | 累计花费上限（美元，可填小数）。Codex 模式优先用宿主实报的 token；宿主不提供 usage 时退回字符估算。两者取大的那个去比，**每次调用前**查一次 |
| `priceTable` | 空 | 价目表 JSON，`{"模型":{"input":0.14,"output":0.28}}` |
| `checkAllowedCommands` | 空 | 额外放行的判据命令，**只能加不能减** |
| `checkStrictEval` | `false` | 连 `node -e` / `python -c` 也拒。默认放行——那是写轻量判据的常见写法 |
| `checkTimeoutMs` | `120000` | 单条判据超时 |
| `testCommand` | `auto` | 证据包里那条外部测试命令 |
| `testTimeoutMs` | `600000` | 测试命令超时 |
| `allowUnverified` | `false` | 没有一条 check 时按模型判断算过。默认关，纯文档类项目才打开 |
| `cnyRate` | `7` | 汇率，可填小数 |

注意：包里的 `cordis.patch.yml` 只放「换台机器也成立」的默认值，模型名和路径一律留空。你自己的设置写进 `~/.dsh/project-flow.json`（优先级更高），或者用 `/flow-set`——别改包里那份，升级会覆盖。

## 限制

下面是最常被问到的几条。**完整清单——明确的取舍、已知的洞、没验过的——见 [docs/KNOWN_ISSUES.md](docs/KNOWN_ISSUES.md)。**

- **没有长期运行样本。** 有 48 套测试（单元、端到端、CLI、打包内容），也在真 Codex 上跑通过两条完整的四阶流水；但没跑过连续多小时、多项目并行、反复中断续跑那种生产级样本。长时间跑下来会不会在锁、状态文件、快照仓上出问题，现在没法打包票。碰到就报 issue，附 `flow doctor` 的输出。
- 回滚需要 git。没有 git 时流水照跑，只是每次结论里写「快照不可用」。
- 自愈只管「没跑完」，管不了「跑完了但做错了」。后者是回滚和质检的事。
- 判据只能验「跑得起来」，验不了「逻辑对不对」。测试本身写错的那种拦不住。
- **判据验的是「现在的状态」，不是「这一轮做了什么」——这是最容易踩的一条。** 如果你的 check 写成「某文件存在且内容等于 X」，而那个文件在开跑之前就已经是这样，那么即使实施段什么都没干、甚至根本没连上模型，check 照样会过。想验「这轮真改了」，判据要对着这轮新产生的东西写（新文件、`files_modified` 里出现的路径、改动后的时间戳），或者干脆比对前后差异。0.13.3 起插件会额外看一眼快照 diff：实施失败但判据全过、且这一轮零改动时，不给 PASS，返回 `NO_CHANGE` 并提示判据可能写得太松。
- 「不许碰」是事后查，不是事前拦。
- **判据白名单挡的是手滑，不是刻意。** 它只放行 9 类命令名，`rm`/`curl`/`ssh` 一律拒；但 `node -e "<代码>"` 默认放行（写轻量判据的常用写法）。真要做坏事的人不会绕经判据这条路。要更紧就开 `checkStrictEval`。
- 快照截断会真的丢掉更老的历史（保留最近 `snapshotKeep` 张）。

## 一条判据都没写，会怎样

会跑完，但结论降级。

以前这种情况直接判不合格、停下来等你补判据。那条规则对「帮我修一下登录问题」这种活是致命的——你不会写 check，也不知道该写什么，工具在第一步就拦住了你，只服务已经懂它的人。

现在分两种情况：

| 情况 | 结果 |
|---|---|
| 一条 check 都没有 | 跑完，`outcome` 是 `passed_unverified`，判词明写「未验证」，证据包里 `requirement_met` 仍是 `false` |
| 一部分有、一部分没有 | 仍然不合格。你已经在写判据了，漏掉的那条是真漏 |
| 全部有且都过 | 正常走 `passed` |

降级之后它会在跑的结尾告诉你能补什么：探测一下这个目录里有没有现成的测试命令（`npm test`、`pytest`、`go test` 这些），有就把命令直接写给你。

**这不等于「没判据也能算过」。** 结论那一栏永远看得出这是自评还是验证过的——`passed` 和 `passed_unverified` 是两个词，报告里不会混。

## 往哪走

现在 0.14.x。发 1.0 不看功能多少，看能不能承诺「口径不再随便改」。

三条同时满足才发：

1. **判定逻辑连续 4 周无回归**——没有新的「假通过」或「误伤」报告。修 bug 不算回归，改口径算。
2. **soak test 通过**——`npm run soak` 连续 8 小时、2 项目并行、中断率 25%，锁残留 0、`state.json` 损坏 0。脚本已经有了，还没人真跑过一次完整的 8 小时。
3. **文档口径冻结**——`docs/anchors/` 八篇和实现对得上，连续两个版本不用改文档追代码。

第 3 条难在「不用改」：0.14.4 刚改了六处文档和实现对不上，说明前面没对齐。从这一版起算。

维护边界、什么情况下会停更，写在 [docs/MAINTAINERS.md](docs/MAINTAINERS.md)。

## 自己验一遍

测试随包发布，解压后两步：

```sh
npm i        # 装 peer 依赖 @deepseek-ai/schemastery（公共 registry 有，约 1 MB）
npm test     # 48 套，一条命令跑完
```

`npm i` 不能省。`index.js` 要从仓库里 import schemastery，缺它会有二十几套报 `ERR_MODULE_NOT_FOUND`——那个报错长得像代码坏了，实际只是没装。`tests/run-all.mjs` 开头会先按 Node 的解析规则试着解析一次，缺就直接告诉你下一步，不用等二十套各报一遍。

只想看某一处：`node tests/watchdog-busy.test.mjs`。不 import `index.js` 的那几套，没装依赖也能单跑。

`npm run bench` 是 9 份回归语料，验的是判定逻辑有没有漂。

**`npm run soak` 是长时间压力测试**，专门补「没有长期运行样本」这个缺口：连续跑几小时、两个项目并行、按概率把流水打断再续跑，看锁会不会残留、`state.json` 会不会坏、内存会不会爬。子会话由脚本回放，不调模型、不花钱，但一轮要七八秒（时间都花在快照上）。

```sh
npm run soak                                  # 默认 8 小时、2 项目、25% 中断
node scripts/soak.mjs --hours 0.05            # 3 分钟试跑，先确认这机器上跑得起来
node scripts/soak.mjs --interrupt-rate 1      # 每轮都打断，专门压 stop → resume 那条路
```

报告写成 markdown + JSON 落在 `soak-reports/`，不入库。最后会打印「锁残留几次、状态文件坏几次」，有硬问题就非零退出。

并行数默认 2 是插件的上限（`maxConcurrentProjects`），传 3 会被拒——那是设计，脚本里单独记成 `throttled`，不算失败。

测试验的是「这个包本身」——`tests/paths.mjs` 默认把被验对象指向包根。想验别处的副本用 `PF_LIVE_DIR` 点名：

```sh
PF_LIVE_DIR=D:\path\to\installed\dsh-project-flow node tests/run-all.mjs
```

**48 套只有一个来源。** 早先包内一份、开发仓库根又一份（多几套验补丁链一致性的），那套补丁脚手架已经删了，现在只有 `tests/run-all.mjs` 这个入口——包里和仓库里跑出来的是同一份。

## 改代码时怎么验

源码是分模块的，`index.js` 只剩装配（210 行）；工具、流水、快照、回滚各在
自己的目录里，改动落在哪个目录就去验那个目录。

```
shared/       常量、小工具、工具定义装配
state/        跨模块共享的活对象与服务句柄
config/       配置解析（patch 值 + JSON 覆盖文件）
persistence/  state.json、四份产物、日志、锁、自愈
snapshot/     快照仓（独立 git 树）
rollback/     补丁台账与按台账回滚
checks/       判据执行、断言判定
issues/       问题闭环
runner/       单阶执行、三段流水；runner/tools/ 下每个工具一个文件
prompts/      三个子会话看到的提示词
workspace/    路径门控、状态栏数据、续跑、模型目录
pricing/      估价
http/         给状态栏的只读路由
commands/     斜杠命令、把指令送到模型
ui/           注入给模型的系统提示
```

分层规则：下层不 import 上层。`shared` 谁都能用，`ui` / `http` / `commands` 在最上面。

改判定逻辑之后 `npm run bench` 应该告诉你哪条语料变了——那是这套东西存在的理由。

## 细节去哪看

| 想知道的 | 看这里 |
|---|---|
| 为什么四阶要隔离 | [adr/0001](docs/adr/0001-four-stage-isolation.md) |
| 为什么传文件不传对话 | [adr/0002](docs/adr/0002-file-handoff-not-context.md) |
| 意图门控怎么算的 | [anchors/intent-gate.md](docs/anchors/intent-gate.md) |
| 每阶读什么、为什么 | [anchors/file-whitelist.md](docs/anchors/file-whitelist.md) |
| 为什么不信模型自述 | [adr/0003](docs/adr/0003-diff-over-self-report.md) |
| 问题清单怎么开关单 | [anchors/issue-loop.md](docs/anchors/issue-loop.md) |
| 断言、白名单、防篡改 | [anchors/assertion-exec.md](docs/anchors/assertion-exec.md) |
| 补丁台账与回滚 | [anchors/patch-ledger.md](docs/anchors/patch-ledger.md) |
| 守护器三道闸 | [anchors/watchdog.md](docs/anchors/watchdog.md) |
| 钱怎么算的 | [anchors/cost-accounting.md](docs/anchors/cost-accounting.md) |
| 分档到底省多少（三组数字） | [docs/COST.md](docs/COST.md) |
| 审美体系、桌面工具、换行当 | [docs/FEATURES.md](docs/FEATURES.md) |
| 完整用法 | [docs/USAGE.md](docs/USAGE.md) |
| 原生 Codex 与这套流程的对比实验 | [docs/BENCHMARK.md](docs/BENCHMARK.md) |
| 装不上 / 跑不起来 / 结果不对 | [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) |
| 有哪些已知的洞和取舍 | [docs/KNOWN_ISSUES.md](docs/KNOWN_ISSUES.md) |
| 想提 issue 或 PR | [CONTRIBUTING.md](CONTRIBUTING.md) |
| 能投入多少、什么条件下会停更 | [docs/MAINTAINERS.md](docs/MAINTAINERS.md) |
| 第三方目录的提交文案 | [docs/LISTINGS.md](docs/LISTINGS.md) |
| 发现安全问题 | [SECURITY.md](SECURITY.md) |

## 用过之后

如果你真的拿它跑过活，有两件事对这个项目帮助很大：

**1. 说说哪里不对劲。** 尤其这两种：

- **假通过** —— 它说验收过了，其实没做完。这是整套东西的地基，有一条就够我改一版
- **误伤** —— 它说没过，其实做对了。多来几次人就弃用了

装的时候卡住、要求写得别扭、等太久、报告太啰嗦，都算。填在[这份反馈表](https://github.com/LiuShi611/dsh-project-flow/issues/new?template=survey.yml)里，一两句话就行。

不想用 GitHub 账号的话，[docs/SURVEY.md](docs/SURVEY.md) 有中英两版正文，照着填完发 2479465655@qq.com。

**2. 点个 star。** 这个项目的曝光全靠那一个数字，没有别的渠道路径。

不想点也没关系，上面那些反馈本身就已经很有用了。

## 许可

PolyForm Small Business 1.0.0：100 人以下且上一财年收入低于 100 万美元的公司与个人可直接商用。超过规模见 [docs/COMMERCIAL.md](docs/COMMERCIAL.md)。

© 2026 刘适