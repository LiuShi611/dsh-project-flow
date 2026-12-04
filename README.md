# dsh-project-flow

把一件事拆成需求、规划、实施、质检四段，每段开一个独立子会话，**只传文件不传对话**。

为什么这么拆、每段的门禁细节、踩过哪些坑，都在 `docs/anchors/` 和 `docs/adr/` 里。这份 README 只讲怎么用。

## 装上

```sh
dsh plugin --profile <你的 profile> add dsh-project-flow
```

需要 Node 20+、DSH 0.2.0+。装完重启 dsh。本机开发用 `file:` 装的要注意：pnpm 落地时是**复制**不是软链，改完源码得同步到 `node_modules` 副本再重载插件。

## 四个阶段

**第 1 阶 · 需求** —— 在主对话里问清楚：你要什么、五个盲区各是什么结论、能写成命令的判据有哪些。没问够就拒绝开跑，详情见 [anchors/intent-gate.md](docs/anchors/intent-gate.md)。

**第 2 阶 · 规划** —— 独立子会话，只读 `Requirement.md`，产出 `Plan.md`。

**第 3 阶 · 实施** —— 独立子会话，只读 `Plan.md`（返工时加读上一轮 `QA_Report.md`），写代码 + `Execution_Log.md`。每次写文件都进补丁台账。

**第 4 阶 · 质检** —— 独立子会话，先由插件自己跑 `Requirement.md` 里的 `check` 命令看退出码，再让模型读 diff 判。判 FAIL 时产出带编号的问题清单，第 3 阶只修没闭环的那几条。

阶与阶之间靠磁盘上的文件交接，所以进程崩了、插件重载了都能 `project_resume` 原地接着跑。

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

工作模式只在「工作流」目录里开。不在那儿会拒绝并告诉你去哪——不会替你在别处另建一个。

想固定到某个位置就配 `flowRoot` 填绝对路径。不想要这道边界：`/flow-set 门控 off`。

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
    gate: { kind: intent, min_score: 95 }
  - id: plan
    reads: [Requirement.md]
    writes: [Plan.md]
  - id: build
    reads: [Plan.md]
    writes: [Execution_Log.md]
  - id: security
    reads: [Plan.md]
    writes: [Security_Report.md]
    instructions: 检查这次改动有没有安全隐患，写进 Security_Report.md
  - id: qa
    reads: [Requirement.md, Plan.md, Execution_Log.md]
    writes: [QA_Report.md]
    gate: { kind: verdict, on_fail: build }
```

顺序按位置认：前三个是需求/规划/实施，最后一个是质检，中间都是插在实施和质检之间的额外阶段。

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
| `flowRoot` | 空 | 只在这个目录里开。空 = 当前工作区下的 `工作流` |
| `watchdogEnabled` | `true` | 守护器总开关 |
| `maxRepeatErrors` | `3` | 同一个错出现几次判死循环 |
| `silentMsPlan` / `silentMsBuild` / `silentMsCheck` | `300000` / `900000` / `900000` | 各阶静默多久判挂死 |
| `budgetUsd` | `10` | 累计花费上限，美元，按字符估 |
| `priceTable` | 空 | 价目表 JSON，`{"模型":{"input":0.14,"output":0.28}}` |
| `checkAllowedCommands` | 空 | 额外放行的判据命令，**只能加不能减** |
| `checkTimeoutMs` | `120000` | 单条判据超时 |
| `testCommand` | `auto` | 证据包里那条外部测试命令 |
| `testTimeoutMs` | `600000` | 测试命令超时 |
| `cnyRate` | `7` | 汇率，可填小数 |

## 限制

- 回滚需要 git。没有 git 时流水照跑，只是每次结论里写「快照不可用」。
- 自愈只管「没跑完」，管不了「跑完了但做错了」。后者是回滚和质检的事。
- 判据只能验「跑得起来」，验不了「逻辑对不对」。测试本身写错的那种拦不住。
- 「不许碰」是事后查，不是事前拦。

## 自己改代码时怎么验

```sh
node run-all.mjs        # 33 套，一条命令跑完
npm run bench           # 9 份回归语料
```

`run-all.mjs` 在开发工作区里，不进 npm 包。它会验装好的插件本身而不是工作区副本；要换目标用 `PF_LIVE_DIR` 点名。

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
| 审美体系、桌面工具、换行当 | [docs/FEATURES.md](docs/FEATURES.md) |
| 完整用法 | [docs/USAGE.md](docs/USAGE.md) |

## 许可

PolyForm Small Business 1.0.0：100 人以下且上一财年收入低于 100 万美元的公司与个人可直接商用。超过规模见 [docs/COMMERCIAL.md](docs/COMMERCIAL.md)。

© 2026 刘适