# 排错手册

按症状查，不按模块查。每一条都给「看到什么 → 为什么 → 现在做什么」。

先跑一次 `/flow-doctor`。它逐项报 node / 依赖 / 目录 / 配置，只读不写，不起子会话，不花钱。下面一半的问题它直接能指出来。

---

## 一、装不上

### `npm i` 报 `ERR_MODULE_NOT_FOUND`，二十几套测试一起红

**看到**：`npm test` 输出一屏 `ERR_MODULE_NOT_FOUND: Cannot find package '@deepseek-ai/schemastery'`。

**为什么**：`index.js` 从仓库里 import schemastery，它是 peer 依赖，不随包发。缺了它，引到 `index.js` 的测试全挂。

**现在做什么**：

```sh
npm i     # 在包目录里跑，不是全局
```

`tests/run-all.mjs` 开头会先按 Node 的解析规则试解析一次，缺就直接说「缺 peer 依赖，跑 npm i」，不用等二十几套各报一遍。如果你看到的是那一句，说明版本还不老，照做就行。

### pnpm 装完提示 `Ignored build scripts: dsh-project-flow`

**看到**：pnpm 8+ 装完打印一段「Ignored build scripts: dsh-project-flow」。

**为什么**：pnpm 默认不跑依赖的 install 脚本。**这个包没有任何 install 脚本**——没有 `prepare`、没有 `postinstall`，所以这条提示可以直接忽略，不用放行。

（0.16.1 之前这里写着「它的 `prepare` 会把 `bin/flow.mjs` 的权限和换行修一下」。那个脚本从来没存在过：`package.json` 里一直没有 `prepare`。文档点名了一个不存在的东西，照着做出错也找不到原因。）

**现在做什么**：什么都不用做。`bin/flow.mjs` 的执行位由 npm 的 `bin` 字段负责（`"bin": { "flow": "./bin/flow.mjs" }`），装的时候会自动处理；Windows 上 `flow` 会生成一个 `.cmd` 垫片，也不依赖执行位。

万一 `flow` 命令真的不可用，直接用 `node <包目录>/bin/flow.mjs` 就能跑，不依赖权限位。

### DSH 里 `dsh plugin add` 报找不到包

**看到**：`404 Not Found - GET https://registry.npmjs.org/dsh-project-flow`。

**为什么**：三种可能——网络到不了 registry、包名打错（少了连字符）、或者用的是内网镜像还没同步。

**现在做什么**：

```sh
npm view dsh-project-flow version    # 能返回版本号说明 registry 通
```

返回了版本号、`dsh plugin add` 还是失败，检查你的 profile 是不是用了别的 registry。包名是 `dsh-project-flow`，中间有连字符——第三方目录里写成 `dsh-projectflow` 的是笔误，npm 上没这个包。

---

## 二、跑不起来

### 输入 `/flow` 之后没反应

**看到**：命令发出去了，模型那边什么都没收到，像没执行。

**为什么**：这是 DSH 早期版本的限制——`CommandResult.text` 不会被当成用户消息提交给模型。插件把话写进了返回值，宿主没转交，于是界面上看起来就是"什么都没发生"。

**现在做什么**：先升级 DSH。插件从 0.9.3 起改成走 `/flow-steer` 那条链路，绕开了这个限制。如果你在 0.9.3 之前的版本上，升级插件即可。

升级后还是没反应，看两处：`/flow-doctor` 有没有报错；DSH 日志里 `dsh-project-flow` 这个服务名有没有挂上。

### 提示「不在工作流目录里」

**看到**：`拒绝：当前目录不在工作流目录下。` 后面跟着试过的路径。

**为什么**：四阶流水只在这个目录里开，是为了让产物有固定的落点。默认目录是桌面下的「工作流」。

**现在做什么**：两种都行——

1. 把工作目录切到工作流目录再跑；
2. 改 `flowRoot` 指向你想要的目录（绝对路径）：

```json
// ~/.dsh/project-flow.json
{ "flowRoot": "D:\\工作流" }
```

目录不存在时插件会自己建。建不出来会带上错误原因和试过的路径——看到「权限」「只读盘」这类字眼，换个能写的盘。

### `flow run` 报找不到 codex

**看到**：`找不到 codex 可执行文件`。

**为什么**：CLI 模式要调 `codex exec`，机器上没装、或者装在了 PATH 之外。

**现在做什么**：装 Codex CLI，或者用 `CODEX_CLI_PATH` 直接指过去：

```sh
CODEX_CLI_PATH="C:\Users\you\AppData\Local\OpenAI\Codex\bin\...\codex.exe" flow run
```

顺带说一句：0.14.2 起 `flow run` 的检查顺序改了——先读任务书、再查配置、再预检判据，最后才找 codex。以前顺序反了，任务书写错的时候会被「找不到 codex」盖住，你装完 codex 再跑才发现真正的问题是第 3 条要求没写 check。

### 跑到一半停了，日志里是 `FAULT_SILENT_HANG`

**看到**：`status: "watchdog-tripped"`，判词 `FAULT_SILENT_HANG`，附一句「X 秒没有动静」。

**为什么**：守护器的静默闸到了。默认窗口是规划 5 分钟、实施 10 分钟、质检 10 分钟。这段时间里既没有写文件、也没有 API 返回，而且**读不到子会话状态或它说自己 idle**。

如果判词里写的是「读不到子会话的状态（这一阶可能用的是 spawn 后端）」，说明宿主没把 `agent.status` 交出来，静默窗口是唯一能用的判据。如果写的是「子会话状态是 idle」，那是模型真的停下来了。

长任务本来不该被这个窗口卡住：它说自己在 running 的时候压根不看这个数。真撞上基本只有两种情形——后端不提供状态，或者模型真的停了。

**现在做什么**：先看是不是真空转了——日志里最后几条在干什么。确实在干活就把窗口调大：

```json
// ~/.dsh/project-flow.json
{ "silentMsPlan": 600000, "silentMsBuild": 1200000, "silentMsCheck": 1200000 }
```

调完用 `project_resume` 接着跑，不用从头来。

### 熔断了，但那一阶其实跑成功了

这是历史 bug，0.14.0 之前会撞。现在的行为是：一阶成功返回时如果守护器已经熔断，自动 `pardon()` 撤销并继续。升级即可。

---

## 三、结果不对

### 判据说「没写 check」，但我的要求里明明有

**看到**：结论是 `unverified` 或 `passed_unverified`，理由写「这条要求没有可执行判据」。

**为什么**：`check` 要写在**要求那一条里**，不是写在任务书别的地方。格式是这样的：

```json
{
  "requirements": [
    {
      "text": "add 函数对负数不再抛错",
      "check": "node --test"
    }
  ]
}
```

**现在做什么**：把 `check` 挪进对应的 requirement 对象里。一条要求可以挂多条 check，全过才算这条过。

### 判据跑了，结论是「命令不在白名单」

**看到**：`denied`，附命令名。

**为什么**：判据只放行九类命令：`node` `npm` `pnpm` `python` `pytest` `git` `cargo` `go` `dotnet`。`rm`、`curl`、`ssh` 这类一律拒。

**现在做什么**：

1. 换成上面九类里能办到同样事的写法（比如用 `node -e` 代替 `rm`）；
2. 或者往白名单里加——**只能加不能减**：

```json
{ "checkAllowedCommands": ["ruby", "make"] }
```

能减的话，把默认那九条删光就等于把判据又交回模型嘴里了，所以这条限制是刻意的。

`node -e "<代码>"` 0.16.3 起默认拒（`checkStrictEval: true`）。要写这种单行判据，把 `checkStrictEval` 设成 `false` 显式放宽，或者改成 `node check.mjs` 这种判据脚本。

### 判据超时

**看到**：`timeout`，附「120 秒」。

**为什么**：单条判据超时 120 秒，是这个数不是总和。

**现在做什么**：长跑的命令（完整测试套件、构建）容易超。要么拆开，要么把判据写成「只跑受影响的那几个文件」。改超时上限的配置项目前没有对外开放——这是刻意的，判据跑两分钟还没结果，通常说明它测的范围不对。

### 一条 check 都没有，结论是 PASS，这算数吗

不算。走的是老路，结论只来自模型自评，日志里会写一句「这次一条 check 都没有」。

想要硬结论就给要求配上 check。没有判据的时候，`project_run` 默认会拒绝（`allowUnverified` 没开时），这是 0.13 起的行为。

### 产物是对的，但判了「未通过验收」

这是**误伤**，最值得报的一种。0.14.2 修掉了一个已知的成因：质检提了两条互相矛盾的问题，照哪条改都过不了，模型来回横跳直到返工上限。

现在质检被要求「要求本身打架时只报一条」，并且「改动超出要求」不再直接判 FAIL。还在遇到就是新的成因，请按下面的模板报。

---

## 四、平台差异

### Windows：判据报「命令不存在」，但命令明明装了

**看到**：`exit 127`，或者「找不到 pnpm / npm」。

**为什么**：Windows 上 `pnpm` 的真实文件是 `pnpm.cmd`，Node 的 `execFile` 不做 `PATHEXT` 扩展，直接 ENOENT。插件已经加了 Windows 命令名解析（认 `.cmd` / `.bat` / `.exe`），0.9.1 起修好。

**现在做什么**：升级。还在遇到就用完整路径写进 check。

### Windows：中文路径、`%`、`!` 把参数吃掉了

**为什么**：早期版本用批处理拼参数，`%PATH%` 会被展开、`100%` 会变成 `100`、`!` 在延迟展开下会被吃。现在是先转义再按 Windows 的规则拼引号，0.10.1 起修好，有测试逐字回读。

**现在做什么**：升级。路径里带空格和中文都能跑，不用给路径加额外引号。

### Windows：长路径报 `ENAMETOOLONG`

快照仓库在 `.project-flow/<项目>/snapshots/` 下，路径层级本来就深。改 `flowRoot` 到一个短一点的盘根目录能缓解：

```json
{ "flowRoot": "D:\\wf" }
```

### macOS / Linux：`flow` 命令不能执行

**看到**：`Permission denied`。

**现在做什么**：

```sh
chmod +x node_modules/dsh-project-flow/bin/flow.mjs
```

用 pnpm 装的时候执行位一般是对的（npm 的 `bin` 字段会处理），不对就手动补一句。**没有 `prepare` 会替你补**——这个包没有任何 install 脚本。

### macOS：外部用户报过 `/flow` steer 卡住

issue #1（LinLL，macOS + DSH 0.2.2-rc.3）。0.9.3 修好并确认。遇到先升级，还在就报 issue 并附 `flow doctor` 输出。

---

## 五、回滚

### 回滚说「快照不可用」

**为什么**：回滚依赖 git。没有 git 时流水照跑，只是每次结论里写「快照不可用」，回滚自然也没有。

**现在做什么**：在项目目录里 `git init` 一次。不需要远程，不需要提交历史干净，只要能存 blob 就行。

### 回滚了，但文件没变回去

三种模式的区别：

| 模式 | 动什么 |
|---|---|
| `full` | 整棵恢复到目标快照，连新增文件一起清掉 |
| `precise` | 只还原那一次实施动过的文件 |
| `ledger` | 按补丁台账还原最后一批写入，只动 agent 真的写过的路径 |

`precise` 依赖实施段自述诚实——它漏报的文件不会被清。要彻底干净用 `full`。

先干跑看 diff 再动手：

```
project_rollback({ project: "x", to: "2", mode: "precise", dryRun: true })
```

真回滚前会自动再打一张 `pre-rollback` 快照，回错了还能再回来。

### 台账有坏行，回滚拒绝执行

**看到**：报错列出坏行号。

**为什么**：`patch-ledger.jsonl` 是逐行 JSON，某一行坏了说明文件被手改过或者写的时候断电了。

**现在做什么**：按报的行号打开看，那一行要么补成合法 JSON、要么整行删掉。**不要让它静默跳过**——静默跳过意味着你以为回滚成功了，实际有一批文件没动。

---

## 六、卸载与清理

插件本身用 `dsh plugin remove` 卸，剩下的都在你自己的工作目录里，不卸也会留着。

**按顺序删这三样**：

1. **工作流目录里的项目产物** —— `<工作流目录>/<项目名>/.project-flow/`。这里面有状态、日志、快照、台账、证据包。删了整个项目就没了，想留证据先拷 `Completion_Evidence.json`。
2. **工作流目录本身**（如果就是为它建的）—— 默认是桌面下的「工作流」。
3. **配置** —— `~/.dsh/project-flow.json`（Windows 是 `C:\Users\<你>\.dsh\project-flow.json`）。不删的话下次装回来还是老配置。

**快照仓库在哪**：`.project-flow/<项目名>/snapshots/` 是个 git 仓库，体积会长。`project_rollback` 不动快照——它只读。要瘦身就在那个目录里手动 `git gc --prune=now`，或者把 `snapshotKeep` 调小让它自己截断。

**遗留锁**：`.project-flow/<项目名>/` 下有锁文件。进程被杀之后锁可能留着，表现为「项目已在运行」。用 `project_doctor` 看一眼，`fix: true` 会移开死锁、按产物重建 `state.json`、把没收尾的阶段标成中断。

**`docs/moments-cards/output/`** 是朋友圈卡片的导出图，不想要可以直接删，HTML 还在就能重新导。

**卸载不会自动清的东西**：git 仓库里那些快照 commit 留在了项目自己的 `.git` 里（如果用的是项目工作区的 git）；`node_modules` 里如果装过 `file:` 版本，删掉那个目录。

---

## 报 issue 之前

贴这三样，比描述症状有用得多：

1. `/flow-doctor` 的完整输出；
2. 出错那一阶的 `Execution_Log.md` 尾部（最后几十行就够）；
3. `state.json` 里的 `status` 和 `verification`。

如果涉及判定结论不对，再附一份 `Completion_Evidence.json`——脱敏后贴，里面没有代码内容，只有路径、退出码和计数。
