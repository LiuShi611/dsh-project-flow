# 断言：让第 4 阶自己跑命令

以前质检只有一个声音：模型说「我核过了」。这一版多了一个声音，而且它说了算——命令的退出码。

## 怎么写

`Requirement.md` 开头有一段前置块，一条要求一行判据：

```md
---
checks:
  - req: 1
    cmd: "node -e \"process.exit(0)\""
    exit: 0
  - req: 2
    cmd: "npm run test:ci"
    exit: 0
---

# 需求
...
```

- `req` 是 `## 用户要求` 里第几条，从 1 开始。
- `cmd` 是一条命令。空着（`cmd: ''`）就等于「这条没判据」，会记 `unverified`。
- `exit` 是期望退出码，默认 0，不写就是 0。

不想手改文件的话，调 `project_run` 时直接给：

```json
checks: [
  { "req": 1, "check": "npm run test:ci", "checkExit": 0 }
]
```

或者在要求那一行里跟一句，效果一样：

```json
requirements: ["改完要能跑测试\ncheck: npm run test:ci"]
```

## 怎么判

- 一条命令退出码不等于期望值 → 这条要求 FAIL，整轮不许 PASS，**模型说 PASS 也不算**。
- 要求没写 `cmd` → 记 `unverified`。判不了不等于判过了：只要这一轮里还有别的命令在跑，
  这一条就不会跟着一起 PASS。
- 一条 `cmd` 都没有的项目 → 判据没启用，走老路（结论只来自模型）。日志里会写一句
  「这次一条 check 都没有」，报告里的 `assertions` 也全是 `unverified`，这不假装它验过了。
- 命令没装（ENOENT）→ 按 127 记 FAIL；但连着 5 条以上都找不到，整组退成 `unverified`
  ——那是这台机器没装工具链，不是这次实现写错了。

## 防篡改

第 2 阶入口把 `checks` 这一段的 sha256 记进 `.project-flow/<project>/requirement.sha`。
第 4 阶跑之前复算一次，对不上就停机，判词「判据被改」，一条命令都不跑。

只覆盖判据，不覆盖要求正文：改文案不算作弊，改考题才是。

## 白名单

默认放行：`node` `npm` `pnpm` `python` `pytest` `git` `cargo` `go` `dotnet`。

`rm`、`curl`、`ssh`、`powershell -enc` 这类一律拒掉，记 `denied`，也算 FAIL。
想加就配 `checkAllowedCommands: 'tsc, eslint'`——只能加，不能减：能减的话，
把默认那 9 条删光就等于把判据又交回给模型了。

命令走 `execFile`，不经过 shell。所以 `;`、`|`、`&&` 不会被解释，它们只是普通参数。
白名单比的是命令首 token 的 basename（`C:\tools\node.exe` 认成 `node`）。

## 配置

```yml
checkAllowedCommands: ''        # 额外放行的命令，逗号或空格分隔
checkTimeoutMs: 120000          # 单条超时，不是一轮总和；超时记 timeout: true 并判 FAIL
checkStdoutTailChars: 8000      # stdout+stderr 只留尾部这么多字符
```

## 报告长什么样

`QA_Report.md` 开头是前置块，正文还是给人看的：

```md
---
verdict: "FAIL（断言未过 1 条）"
round: 0
assertions:
  - req: 1
    cmd: "node -e \"process.exit(1)\""
    exit: 1
    durationMs: 63
    status: fail
    stdoutTail: |
      MISMATCH: 没有 world
---

# 质检结论：FAIL（断言未过 1 条）
...
```

`status` 只有四种：`pass` / `fail` / `denied` / `unverified`。