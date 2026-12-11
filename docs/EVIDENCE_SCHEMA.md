# 证据包字段说明

`Completion_Evidence.json` 是每次验收通过之后落盘的那一份机器可读记录。位置：

```
<工作目录>/.project-flow/<项目名>/Completion_Evidence.json
```

这份文档写清每个字段是什么、从哪来、什么时候是 `null`，以及跨版本改过什么。要拿它写脚本、接报表、或者做二次校验，看这里。

---

## 版本

| `schema_version` | 什么时候 | 改了什么 |
|---|---|---|
| 1 | 0.13.0 | 五个必填字段定型 |
| 2 | 0.13.7 | 新增 `execution` 段（宿主 / 版本 / 模型 / 沙箱 / 真实用量） |
| 3 | 0.14.0 | `cost_incurred` 里的金额字段改名 |

**读之前先看 `schema_version`**，别假设它一定是你见过的那个。

---

## v2 → v3：金额字段改名

### 为什么改

宿主（Codex）只报 token 数，**从来没报过它收了多少钱**。证据包里所有 `usd_*` / `cny_*` 都是 token 乘插件价目表算出来的。

v2 里那两个字段叫 `estimated_usd` 和 `actual_usd`。后者尤其误导——读的人会以为那是宿主给的账单。

### 迁移对照

| v2 | v3 |
|---|---|
| `cost_incurred.estimated_usd` | `cost_incurred.usd_from_estimated_tokens` |
| `cost_incurred.estimated_cny` | `cost_incurred.cny_from_estimated_tokens` |
| `cost_incurred.budget.estimated_usd` | `cost_incurred.budget.usd_from_estimated_tokens` |
| `cost_incurred.budget.actual_usd` | `cost_incurred.budget.usd_from_actual_tokens` |
| `cost_incurred.budget.basis` | `cost_incurred.budget.enforced_basis` |

v3 另外新增三格：

| 字段 | 值 | 意思 |
|---|---|---|
| `cost_incurred.usd_basis` | `"plugin_price_table"` | 金额是怎么来的 |
| `cost_incurred.usd_note` | 一句话 | 同上，给人看的 |
| `cost_incurred.budget.enforcement` | `"before_each_attempt"` | 这个上限在哪一步生效 |
| `cost_incurred.budget.enforcement_note` | 一句话 | 说明它管不到正在跑的那一轮 |

### 旧字段一个没留

没有做 deprecated alias。理由：留两套叫法，读的人永远分不清哪个是真的，而且不知道哪年会被删。

### 兼容读法

同时读 v2 和 v3 的最小写法：

```js
const cost = evidence.cost_incurred ?? {}
const usd = cost.usd_from_estimated_tokens ?? cost.estimated_usd ?? null
const budgetUsd = cost.budget?.usd_from_actual_tokens ?? cost.budget?.actual_usd ?? null
const basis = cost.budget?.enforced_basis ?? cost.budget?.basis ?? null
```

`flow report` 内部就是这么读的（见 `bin/report.mjs` 的 `moneyOf` / `budgetOf`），所以它能渲染任何一个历史版本。

### v1 → v2

只加不改：多了 `execution` 段。v1 的文件里没有这一格，读的时候按 `undefined` 处理即可。

---

## 顶层字段

| 字段 | 类型 | 说明 |
|---|---|---|
| `schema_version` | number | 见上面那张表 |
| `generated_at` | ISO 字符串 | 这份文件写下来的时刻 |
| `project` | string | 项目名，等于 `.project-flow/` 下的目录名 |
| `artifacts` | string | 产物目录的绝对路径 |

## `requirement_met` 与 `requirement_source`

`requirement_met` 只由外部测试的退出码决定：`ran === true && exit_code === 0` 才是 `true`。这不是模型判断。

| 字段 | 类型 | 说明 |
|---|---|---|
| `requirement_source.kind` | string | 目前恒为 `"external_test"` |
| `requirement_source.command` | string | 实际跑的那条命令 |
| `requirement_source.ran` | boolean | 到底跑起来没有。命令不存在、超时被杀都是 `false` |
| `requirement_source.exit_code` | number \| null | 没跑起来就是 `null` |
| `requirement_source.duration_ms` | number \| null | |
| `requirement_source.note` | string | 为什么没跑 / 退出码是多少 |

**`ran: false` 和 `exit_code: 0` 不是一回事。** 前者是「没验」，后者是「验过了、过了」。只有后者才算通过。

## `cost_incurred`

分三层：token、金额、预算。

| 字段 | 类型 | 说明 |
|---|---|---|
| `input_tokens` / `output_tokens` / `total_tokens` | number | **插件按字符估的**，约 2.5 字符一 token |
| `usd_from_estimated_tokens` | number | 上面那些 token 乘价目表 |
| `cny_from_estimated_tokens` | number | 同上，按 `cny_rate` 折算 |
| `cny_rate` | number | 用的汇率 |
| `method` | string | 恒为 `"estimated_from_characters"` |
| `usd_basis` | string | 恒为 `"plugin_price_table"` |
| `precision_note` | string | 宿主有没有报真账，这一格的说法不一样 |
| `budget` | object \| null | 守护器关掉时是 `null` |

估算值明显偏低。Codex 实测：估 2213 token，实报 113356，差 51 倍。大头是系统提示词、工具调用往返、每轮重发的上下文——那些不进字符统计。

### `cost_incurred.budget`

| 字段 | 类型 | 说明 |
|---|---|---|
| `limit_usd` | number | 用户设的 `budgetUsd` |
| `usd_from_estimated_tokens` | number | 估算这一侧折算出多少钱 |
| `usd_from_actual_tokens` | number \| null | 实报 token 折算出多少钱，宿主没报就是 `null` |
| `enforced_usd` | number | 熔断时真正拿来比的那个 —— 上面两个取大的 |
| `enforced_basis` | `"estimated"` \| `"actual"` | 这次卡在哪一边 |
| `exceeded` | boolean | 这一轮有没有超 |
| `enforcement` | string | 恒为 `"before_each_attempt"` |
| `enforcement_note` | string | 给人看的同一件事 |

**`before_each_attempt` 是什么**：pipeline 在 `onAttempt` 里查预算，也就是每起一次子会话、每重试一次之前都会查，不是每个阶段只查一次。

**它管不到正在跑的那一轮。** 超限之后不再起新的，但已经在执行的那一轮会跑完。所以实际花掉的钱可能比 `limit_usd` 多一点。证据包里写 `exceeded: false` 只代表「没有一次检查是超的」，不代表最终账单一定在限额内。

## `retry_count`

| 字段 | 类型 | 说明 |
|---|---|---|
| `total` | number | `stage_retries + reworks + rollbacks`，只数「多花的次数」 |
| `stage_retries` | number | 阶内重试（超时、静默熔断之后的重跑） |
| `by_stage` | object | `{ plan, build, check }` 各重试几次 |
| `reworks` | number | 质检判 FAIL 之后返工的轮数 |
| `rollbacks` | number | 回滚次数 |
| `max_rework_reached` | boolean | 返工上限有没有用完 |
| `stage_calls` | number | 一共起了几次子会话（含每阶第一次） |

一次跑通的干净流程，`total` 必须是 0。`stage_calls` 和它不是一个数，别混。

## `files_modified` 与 `files_summary`

`files_modified` 只算**这一轮快照之间真的变了什么**，不是「工作区当前有多脏」。

| 字段 | 类型 | 说明 |
|---|---|---|
| `path` | string | 相对工作目录 |
| `change` | string | `added` / `modified` / `deleted` |
| `added_lines` / `deleted_lines` | number \| null | 从 `git diff --numstat` 来 |
| `measured` | boolean | 行数是不是真的量到了，`false` 时另两个字段可能是 0 |

`files_summary.measured` 是「每个条目都量到了」才为 `true`。

## `remaining_risks` 与 `risk_sources`

质检说「知道但接受」的风险，加上第 1 阶交上来的 `assumptions`。

| 字段 | 类型 | 说明 |
|---|---|---|
| `remaining_risks` | string[] | |
| `risk_sources.from_qa_report` | number | 有几条来自 QA 报告 |
| `risk_sources.from_assumptions` | number | 有几条来自 assumptions |

## `context`

| 字段 | 类型 | 说明 |
|---|---|---|
| `intent` | string | 第 1 阶确认的意图，截断到 2000 字 |
| `requirement_count` | number | 要求几条 |
| `quality_verdict` | string | 质检的判词 |
| `quality_reasons` | string[] | 质检给出的观察，不是待办 |
| `started_at` | ISO 字符串 \| null | 这一轮什么时候开跑的 |

## `execution`

v2 起才有。这一轮在什么环境里跑出来的。

| 字段 | 类型 | 说明 |
|---|---|---|
| `host` | string | `"codex"` 或 `"dsh"` |
| `host_version` | string | 例如 `codex-cli 0.173.0-alpha.4.1`。DSH 侧是空串 |
| `model` | string | 留空表示用宿主自己的配置 |
| `sandbox` | string | `read-only` / `workspace-write` / `danger-full-access` |
| `mode` | string | `safe` / `quick` / `lite` |
| `usage` | object \| null | 宿主报的真实用量，见下 |

### `execution.usage`

| 字段 | 类型 | 说明 |
|---|---|---|
| `input_tokens` | number | |
| `output_tokens` | number | |
| `cached_tokens` | number | 缓存命中的那部分 |
| `turns` | number | 一共几个 turn |
| `source` | string | 目前恒为 `"codex.turn.completed"` |

**`null` 和 `0` 是两个意思。** `null` 是宿主没报，`0` 是报了但确实是 0。DSH 的子会话不返回用量，所以那边恒为 `null`。

---

## 读的时候注意

1. **先看 `schema_version`。** v1 没有 `execution`，v2 的金额字段是老名字。
2. **`null` 不等于 0。** `usd_from_actual_tokens: null` 是「宿主没报」，不是「没花钱」。
3. **所有金额都是折算的。** 全是 token 乘插件价目表，不是宿主编单。要真账单去看宿主自己的账页。
4. **`requirement_met` 只看外部测试。** 它和「质检说 PASS」是两件事，两个字段分开记。
5. **预算不是绝对封顶。** `enforcement: "before_each_attempt"`，正在跑的那一轮收不回来。