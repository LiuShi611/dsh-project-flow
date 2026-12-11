# 补丁台账：回滚只动 agent 真的写过的文件

以前回滚靠 git 快照整棵还原（`full`）或按实施段自述的文件清单还原（`precise`）。问题是自述可以说假话——实施段说改了 3 个文件，实际改了 5 个，`precise` 只还原那 3 个，另外 2 个就漏了。

台账记的是「插件自己看到的每次写入」，beforeSha / afterSha 都是插件算的，不靠自述。

## 怎么记

实施段每次写文件，插件追加一行 JSON 到 `.project-flow/<project>/ledger/patch-ledger.jsonl`：

```json
{
  "index": 1,
  "batchId": "proj-R1",
  "stage": 3,
  "path": "src/a.ts",
  "beforeSha": "abc...",
  "afterSha": "def...",
  "status": "applied",
  "ts": "2026-12-04T12:00:00Z"
}
```

- 逐行 JSON 追加写，不覆盖——返工几轮就有几批
- `batchId` 用「项目 + 轮次」拼，一次实施段的所有写入共用一个
- `beforeSha` 记的是这一批写入**之后**的文件哈希，名字有历史原因（早先打算记写入前）。回滚不靠它判断要不要还原，靠 `beforeCommit` 那张快照 + `git hash-object` 比对。文档以前写「写入前的哈希」，跟代码对不上，2026-12-07 改正
- `afterSha` 是写入后的文件哈希，文件被删记 `null`
- `status` 只有 `applied` / `reverted` 两个值
- 回滚条目追加在末尾，用 `rollbackOf` 指回原条目 `index`

## 怎么回滚

`project_rollback` 加了 `mode: "ledger"`：

```
project_rollback mode="ledger" project="xxx"
```

- 按最后一批 `applied` 条目还原
- 只动台账里的 `path`，不在台账里的文件原样保留
- 文件被手改过（当前哈希 ≠ `beforeSha`）时报「已被手改」，不盲目覆盖
- 回滚前自动写一份 `pre-rollback-<ts>.jsonl` 快照
- `precise` 模式保持原语义不动

## 坏 JSON 行

台账有坏 JSON 行时不静默跳过：报错并列出坏行号，回滚拒绝执行，一个文件都不动。

## 第 4 阶越界检测

质检时读台账，核对「diff 里改的文件 ⊆ 台账里的 path」。不在台账里的算越界改动——写进日志，但不阻断流程：用户手改的文件不该挡住质检。

## 反斜杠归一

`normalizedPatchPath` 把 `\` 统一成 `/`。Windows 上同一个文件可能以 `src\a.ts` 和 `src/a.ts` 两种面貌出现，不归一的话台账里会有两个 key，回滚只还原其中一个。
