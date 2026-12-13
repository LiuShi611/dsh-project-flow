# 跨平台 CI 矩阵与真模型并发压测方案

`scripts/check-pack.mjs` 明确禁止把 `.github/` 打进 npm 发布包（装包用户用不到 CI 配置）。本文件提供可直接复制到源码仓库 `.github/workflows/ci.yml` 的三平台矩阵配置，以及真模型并发压测的操作手册。

## 一、GitHub Actions 跨平台矩阵模板

将其保存到源码仓库的 `.github/workflows/ci.yml`：

```yaml
name: CI Matrix

on:
  push:
    branches: [main]
  pull_request:

jobs:
  verify:
    strategy:
      fail-fast: false
      matrix:
        os: [ubuntu-latest, windows-latest, macos-latest]
        node-version: [20, 22]
    runs-on: ${{ matrix.os }}
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: ${{ matrix.node-version }}
      - run: npm ci || npm install
      - run: npm run check:arch
      - run: npm test
      - run: npm pack && npm run check:pack
```

### 各平台重点回归项

| 平台 | 重点覆盖的测试 |
| --- | --- |
| `ubuntu-latest` | 完整测试集、`check-arch`、`check-pack`、POSIX 权限与符号链接 |
| `windows-latest` | 盘符路径大小写、`%` / `!` 转义、NTFS junction 检测、CRLF 行尾 |
| `macos-latest` | `/var` -> `/private/var` 符号链接路径规范化、APFS 大小写不敏感路径 |

## 二、真模型并发压测协议（需真实 API Key）

离线单测与回放 soak 无法替代真实模型接口的并发抖动、速率限制与锁竞争测试。在配置好真实模型 Provider 后，按以下步骤执行：

1. **多项目并发隔离**：在同一工作区下并行启动 3 个不同 `--project` 的 `project-flow run`，验证：
   - `.project-flow/<project>/run.lock` 互不干扰；
   - 进程级预算账本（`budget.mjs`）并发扣减无竞态超支。
2. **同项目锁争抢**：对同一 `--project` 同时发起 2 个 `project-flow run`，验证第二个进程立刻收到锁冲突拒绝，且不误删第一个进程刚创建的 `run.lock`（0 字节写入窗口由 5 秒 mtime 保护）。
3. **长任务基准对比**：使用 `bench/e2e/tasks/t04-multifile-refactor/`（5 模块联合修复 + `ledger.mjs` 禁止路径 + `checkStrictEval: true`）跑通完整四阶流程并校验 `golden.mjs` 退出码为 0。
4. **面板并发动作**：在流水运行期间并发向 `/act` 发送 `status` / `stop` 请求，验证非回环 `Host` 被 403 拦截、超长 body 返回 413、坏 JSON 返回 400。
