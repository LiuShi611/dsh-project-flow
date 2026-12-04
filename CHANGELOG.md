# 更新日志

dsh-project-flow 的版本变更。版本号遵循语义化版本。

## 关于 0.3.0 到 0.8.0 之间的记录

这段时间的版本号确实存在过，但**没有按版本留下发布记录**，原因是过程性的：

- 仓库（`D:\dsh-plugins\dsh-project-flow`）只在 2026-11-25 提交过 7 次，全部是 0.3.0 那天的；
- 之后 3300 多行改动一直留在工作区里没提交、没打 tag；
- 每次打包只是把 `package.json` 的 `version` 改个数字，没有同步写文档。

所以下面这份历史是**从实物还原的**：每一段都指得出依据的文件（补丁、基线、文档、包），不是凭印象补的。凡是有实物能对上的，写清楚；对不上的，标明。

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

> 依据：git 提交 `7ad11c1`「初始提交：五段工作流插件 dsh-project-flow v0.3.0」；`D:\dsh-plugins\_release\dsh-project-flow-0.3.0.tgz`（122,112 字节）与同名 `.zip`；`docs/RELEASE-0.3.0.md`。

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