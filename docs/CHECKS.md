# 断言：让第 4 阶自己跑命令

以前质检只有一个声音：模型说「我核过了」。这一版多了一个声音，而且它说了算——命令的退出码。

## 怎么写

`Requirement.md` 开头有一段前置块，一条要求一行判据：

```md
---
checks:
  - req: 1
    cmd: "node check-health.mjs"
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

命令走 `execFile`，不经过 shell。所以 `;`、`|`、`&&` 不会被解释；0.18.5 起，
**引号外出现 `; | & > < \` $( * ?` 时直接记 `denied`**——以前它们只是被当成普通
参数静默传下去，`node ok.mjs && node fail.mjs` 只跑了前半段却记 PASS（假绿灯）。
要验多件事就拆成多条 check，或写进 `package.json` scripts。
白名单比的是命令首 token 的 basename（`C:\tools\node.exe` 认成 `node`）。

### 非 strict 模式下 `node -e` 等于任意代码执行

这一条必须单独说，因为它不是一个「稍微宽一点」的默认值，而是一个明确的取舍：

**0.16.3 起默认收紧（`checkStrictEval: true`）；若显式设为非 strict（`checkStrictEval: false`），`node -e` / `node --eval` / `node -p` /
`python -c` / `npm exec` / `pnpm dlx` 这些「直接执行一段代码」的入口，
`node -e` 和 `python -c` 这两种是放行的。**

也就是说：**写进判据的那条命令可以执行任意代码。** 它不是「挡手滑」，它是
「不挡刻意」——判据命令本来就是你（或模型替你）写的，写
`node -e "require('fs').rmSync(…)"` 和写 `node build.mjs` 在这条路上没有区别，
插件不替你做这个判断。

0.16.3 之前的默认是放行，理由很实际：写轻量判据时 `node -e "process.exit(0)"` 是最省事的写法，
一刀切会把插件自己的基本用法搞掉。**但那个默认放过了头**——`process.exit(0)` 这种恒真判据
也跟着过，于是「判据跑过了」和「判据什么也没验」长得一模一样。所以默认改成了收紧：
现在要写单行 `node -e`，得自己把它设回 `false`，而那时你已经知道自己在放宽什么。

**`checkStrictEval` 是唯一的一个收紧开关。** 打开之后上面这些入口一律拒，
记 `denied`。除此之外没有第二档，也没有「只拦某种写法」的中间状态——要么
接受判据能跑任意代码，要么关掉这一整类写法。

```yml
checkStrictEval: true    # 0.16.3 起默认 true。拒掉 node -e / python -c / npm exec 等任意代码执行入口
```

以下几类**不受这个开关影响**，任何模式下都拒（它们连脚本入口都不经过，
直接注入代码）：

- `node -r` / `--require` / `--import` / `--loader` / `--experimental-loader`
- `python -m` 的高危模块：`runpy` `code` `pty` `webbrowser` `http.server` `pip` `ensurepip` `ctypes`
- `git -c <危险键>` 和 `git config <危险键> <值>`：`core.pager` `core.hooksPath`
  `core.fsmonitor` `core.sshCommand` `core.askpass` `diff.external` `credential.helper`
  `filter.*` `alias.*`。这两种写法改的是同一份配置，能挂到同一个外部命令上，
  所以拦就一起拦。
- `git --upload-pack` / `--receive-pack` / `--exec`

### 严格模式下 git 只认只读子命令

`checkStrictEval: true` 时，git 还有一道额外的白名单——只放行这九个：

```
status  log  diff  show  ls-files  rev-parse  hash-object  cat-file  version
```

其余子命令一概拒。为什么不再用黑名单：能执行外部命令的 git 子命令不是一个能
穷举的集合。补了 `-c` 和 `config` 之后实测还漏着这些——

```
git rebase -x "node evil.js" HEAD~2     每条提交跑一遍
git bisect run node evil.js             每个候选提交跑一遍
git submodule foreach "node evil.js"    每个子模块跑一遍
git difftool --extcmd=node              用 node 当对比工具
```

而且 `git rebase -x` 的短写法放行、长写法 `--exec` 却被拦——同一件事两种写法
一条拦一条放，这个不一致本身就说明黑名单走不到头。改成白名单之后这四条和以后
再冒出来的同类子命令一起关掉。

非严格档（`checkStrictEval: false`，0.16.3 之前是默认）不套这道白名单：那一档 `node -e`
都是放行的，单独卡 git 只是让人写不成判据。0.16.3 起默认是严格档，这道白名单跟着生效。

Windows 上判据命令如果落到 `.cmd` / `.bat`（`npm`、`pnpm` 在 Windows 上就是），
插件会生成一个临时批处理来跑它。参数在写进那个批处理之前会按批处理语义逐条封好：

- 内部双引号写成 `""`（cmd 认这个；`\"` 在 cmd 眼里既不是转义也不是边界，
  引号状态一乱，参数里的 `&` 就成了命令分隔符）；
- `%` → `%%`，`!` 靠 `setlocal DisableDelayedExpansion` 保住；
- 双引号前和参数末尾的反斜杠翻一倍（否则会跟收尾引号配成一对转义）。

封好之后 `& | < >` 只是参数的一部分，不会断出新命令。实测（真 `.bat` + `%*` 转发
+ node 回读 argv）：`a" & echo INJECTED & "`、`x" | echo INJECTED`、`x" > f.txt`、
`x" < nul & echo INJECTED`、`a&b`、`foo | bar` 全部逐字回读；`%PATH%`、`%*`、
`100%`、中文空格路径、emoji、引号边界也都一字不差。

换行和空字符仍然整体拒（exit 126）——那两个在批处理里没法表示，写进去就是改文件结构。

`.exe` 类命令不走这条路，参数直接进 argv，连 cmd 都不碰。

## 配置

```yml
checkAllowedCommands: ''        # 额外放行的命令，逗号或空格分隔
checkStrictEval: true           # 默认 true = 拒掉 node -e / python -c / npm exec 这类代码执行入口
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