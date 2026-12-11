# 第三方目录提交文案

给几个收录站用的现成文案。中英两版，按字数分档，直接复制。

更新前先看那条的现状——`dshfind` 上现在还写着「作者尚未发布到 npm」和 0.3.0，那是错的。

## 一句话版（30 字内，多数站点的简介框）

**中文**

> 给 AI coding agent 加一层交付控制：判据退出码定结论，写入进台账可精准回滚，每轮出证据包。

**English**

> Delivery control for AI coding agents: exit-code checks decide the verdict, exact rollback, spend capped before each call.

## 中等版（100 字内，站点描述栏）

**中文**

> 把一件事拆成需求、规划、实施、质检四段，每段开独立子会话、只传文件不传对话。要求配可执行的判据命令，退出码说了算；每次写文件进补丁台账，回滚只动真写过的路径；每轮留快照 diff，最后出机器可读的完成证据包。三档节奏：lite 连判据都不用写（没验就标未验证，不装通过）、quick 只开一个子会话、safe 走完整四阶。也能在 DSH 之外用 Codex CLI 跑。

**English**

> Runs a task through four gated stages — requirement, plan, build, QA — each in its own subagent session that hands over files instead of conversation. Requirements carry runnable checks whose exit code decides the verdict. Every write lands in a patch ledger, so rollback touches only what the agent actually wrote. Each run ends with a snapshot diff and a machine-readable evidence pack.

## 长版（250 字内，需要详细说明时）

**中文**

> 多数 agent 干完活只说一句「好了」，你没法知道它改了哪些文件、有没有漏掉要求、出事了能不能退回去。这个插件把这些变成硬事实：每条要求配一条能跑的 check，退出码说话而不是模型自评，没写判据的算「判不了」、不算通过；每次写文件进补丁台账，回滚按台账精准还原，只动 agent 真写过的那几个文件；每轮留快照 diff，最后出一份机器可读的完成证据包，记着宿主、模型、退出码、改动行数和真实用量。
>
> 四阶隔离靠文件交接，不靠上下文继承——上一阶的猜测不会被下一阶当成事实。要求本身打架时质检只报一条，不然下一轮怎么做都过不了。
>
> 三档节奏：lite 连判据都不用写，它自己去探一条现成的测试命令，探不到就标「未验证」而不是装通过；quick 只开一个子会话，适合改一行配置；safe 走完整四阶，每个阶段单独把关。也能在 DSH 之外用 Codex CLI 跑同一套流水。

**English**

> An agent finishing a long task usually says "done". You cannot tell which files it touched, whether it missed a requirement, or whether you can undo it. This plugin turns those into hard facts: every requirement carries a runnable check whose exit code decides the verdict — a job with nothing to run is unverified, never a pass. Every write lands in a patch ledger, so rollback restores exactly what the agent wrote and nothing else. Each run leaves a snapshot diff and a machine-readable evidence pack recording host, model, exit codes, changed lines and real usage.
>
> Stages are isolated by file handoff, not context inheritance — a guess made in one stage is not inherited as a fact by the next. When two requirements contradict each other, QA reports one issue instead of producing a pair that cannot both be satisfied.
>
> Three paces: lite skips planning and QA entirely and falls back to whatever test command it can find — if there is none, the result is marked unverified instead of faked as a pass. quick runs a single subagent for small edits. safe runs four gated stages. It also runs outside DSH on top of the Codex CLI.

## 通用元信息

| 字段 | 值 |
|---|---|
| 名称 | dsh-project-flow |
| 仓库 | https://github.com/LiuShi611/dsh-project-flow |
| npm | https://www.npmjs.com/package/dsh-project-flow |
| 当前版本 | 0.15.0 |
| 分类 | workflow / 工作流 |
| 许可 | PolyForm Small Business 1.0.0（100 人以下且年收入 < 100 万美元可免费商用） |
| 安装 | `dsh plugin --profile <你的 profile> add dsh-project-flow` |
| 宿主 | DSH 0.2.0+；另有 Codex CLI 模式 |
| 图标 | https://raw.githubusercontent.com/LiuShi611/dsh-project-flow/main/assets/icon-180.png （180×180 PNG；多数目录只收位图，别给 icon.svg） |

## 各站点

### dshfind

现状是错的：写着「作者尚未发布到 npm」、版本 0.3.0、0 star。三样都不对——npm 上是 0.15.0，star 数是 0 但那不是「未发布」的意思。

要改的三处：

1. 状态从「未发布」改成「已发布」；
2. 版本 `0.3.0` → 当前 npm 版本；
3. 描述换成上面「中等版」，现在那段讲的是 0.3.0 时期的四阶和 flow.yaml，早就补了判据、台账、证据包。

如果站点只能提 issue 让维护者改，就用下面这段：

> 这个条目的信息过时了：插件早在 2026-11-25 就发布到 npm（包名 `dsh-project-flow`，当前 0.15.0），页面上的「作者尚未发布到 npm」和版本 0.3.0 都需要更新。描述也可以换成现在的能力（判据退出码定结论、补丁台账精准回滚、机器可读证据包）。仓库：https://github.com/LiuShi611/dsh-project-flow

### dsh.so / dpharness

同 dshfind，换文案就行。注意看它们各自要求的字段长度，短的就用一句话版。

### DSH 官方插件市场

如果有官方提交通道，走 `dsh plugin` 那条线，不需要单独文案——npm 上的 description 和 README 就是展示内容。这也是为什么 0.14.4 要把 description 压到 registry 存得下的长度。

## 提交时注意

- **别用 marketing 腔**。「革命性」「颠覆」「重新定义」这类词在这几个目录里普遍，但用了反而显得没内容。就事说事。
- **别写数字承诺**。「提升 10 倍效率」这种没有依据，被追问就尴尬。
- **版本号要写对**。现在写 0.15.0，发新版后记得回来改，或者写「见 npm」。
- **同一个描述别投太多家**。几个目录的内容一样会被搜索引擎判重复，挑重点的两三家更新就行。