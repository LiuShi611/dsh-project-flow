# 参与进来

这个项目现在主要是一个人维护。提东西之前先看这一页，能省一轮来回。

## 提之前

**搜索已有的 issue。** 尤其是 [#2 收集帖](https://github.com/LiuShi611/dsh-project-flow/issues/2)——装不上的、用着别扭的、报错看不懂的，大多已经有人说过。

**先跑 `/flow-doctor`。** 它逐项报 node / 依赖 / 目录 / 配置，只读不写，不起子会话，不花钱。一半的问题它直接能指出来。

**排错手册在 [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md)。** 装不上、跑不起来、结果不对、平台差异，四章。

**已知的限制和历史包袱在 [docs/KNOWN_ISSUES.md](docs/KNOWN_ISSUES.md)。** 里面写过的取舍不要再当 bug 报——比如「判据只能验跑得起来，验不了逻辑对不对」，这是设计，不是缺陷。

## 报 bug

用 [bug 模板](https://github.com/LiuShi611/dsh-project-flow/issues/new?template=bug.yml)。三样东西决定我能不能复现：`flow doctor` 输出、出错那一阶的 `Execution_Log.md` 尾部、`state.json` 里的 `status` 和 `verification`。

最值得报的两种，比其他所有问题加起来都重要：

- **假通过** —— 它说验收过了，其实没做完。这是整套东西的地基，有一条就够我改一版。
- **误伤** —— 它说没过，其实做对了。多来几次人就弃用了。

## 提 PR

### 先开 issue 再说代码

除了错别字和文档修正，**先开一个 issue 说你想改什么、为什么**。省得你写完三百行，我发现方向不对。

### 分层规则

下层不 import 上层。`shared/` 谁都能用，`ui/` `http/` `commands/` 在最上层。

改动落在哪个目录，就只验那个目录相关的测试；跨层的改动要说明为什么必须跨。

### 判定逻辑：必须跑 bench

**改了判定逻辑（`gate.mjs`、`checks/`、`issues/`、`prompts/rules.mjs`、`watchdog.mjs`）就必须跑 `npm run bench` 并且全过。**

那是 9 份回归语料，验的是判定有没有漂。判定逻辑的改动过了单元测试但把 bench 跑红，说明你改的是行为，不是实现——这种改动要单独说明，可能得进 CHANGELOG 的「破坏性变更」。

### 测试

```sh
npm i                       # 装 peer 依赖 @deepseek-ai/schemastery，不能省
npm test                    # 89 套，一条命令跑完
npm run bench               # 9 份回归语料
```

`npm i` 不能省。`index.js` 要从仓库里 import schemastery，缺它会有二十几套报 `ERR_MODULE_NOT_FOUND`——那个报错长得像代码坏了，实际只是没装。

只想跑某一套：

```sh
node tests/watchdog-busy.test.mjs
```

不 import `index.js` 的那几套，没装依赖也能单跑。

想验别处的副本（比如 profile 里装的那份）：

```sh
PF_LIVE_DIR=/path/to/installed/dsh-project-flow node tests/run-all.mjs
```

### 加测试的规矩

新功能配新测试，改行为要改对应测试。**不要为了让测试变绿去删断言**——那种 PR 会被退回来，而且不会解释第二遍。

测试要验「这个包本身」。涉及真实文件系统的测试用临时目录，跑完自己清理。

### 提交前自检

- [ ] `npm test` 全绿
- [ ] 改了判定逻辑的话，`npm run bench` 也全绿
- [ ] 新增的文件有没有进 `package.json` 的 `files`
- [ ] 有没有把本机路径、用户名、临时目录写死进代码或测试
- [ ] 改了行为的话，CHANGELOG 加了一条（不用改 version）

## 发版流程

维护者的事，写在这里是为了让贡献者知道节奏。

一次发版要动三处，缺一处用户看到的就是旧的：

1. **GitHub**：commit + tag + push，然后建 Release，传 `.tgz` 和 `.zip` 两个资产；
2. **npm**：`pnpm publish`，然后下载回来的 tarball 比 sha1，确认发上去的跟本地是同一份；
3. **市场条目**：`awesome-dsh-plugin` 仓库里那个 yml。改它只能靠「新增 yml 文件的 PR」，纯改字段会被自动化静默跳过。

发版前必须做的：

```sh
npm test                    # 89 套全绿
node bin/flow.mjs --help    # 冒烟
```

版本号遵循语义化版本。**判定逻辑的改动算 minor 还是 patch 看影响面**：改了结论口径（比如误伤变少、`unverified` 的判定条件变了）算 minor；只修 bug 不动口径算 patch。

**0.x 期间破坏性变更升 minor，不升 patch，并且在 CHANGELOG 顶部标 `BREAKING`。** 现在判定逻辑还在动，用 patch 号承载破坏性变更等于骗人升级——他看版本号以为是修 bug，升上去发现结论口径变了。等 1.0 之后再按标准 semver 走。

什么算破坏性变更，按这个判：

- `state.json` / `Completion_Evidence.json` 的字段被删或改了含义
- 退出码的含义变了（比如原来 `passed` 是 0，现在多一个非零）
- 配置项被删、改名、或者默认值变了
- 同样的输入，判定结论会变（这是最容易漏的一条）

新增字段、新增配置项、结论变严（原来放过现在拦住）都算**新增**，不算破坏性——前者是加，后者是修 bug。

### 多久发一次

这条是被自己坑出来的，定成硬规矩。

前 9 天发了 32 个版本，其中 12-05 一天 11 版、12-06 一天 10 版。两天占了三分之二。发版的人会觉得「我在快速修问题」，看的人看到的是「这包天天在改，不敢用」。

**所以：**

1. **一天最多一版。** 只有线上坏了才破例——数据丢失、安全问题、装了起不来。这三种之外，等一天。
2. **小修攒着。** 修完先合进 main，攒到「用户升级后能感觉到变化」再发。判断标准不是「我改了几个 commit」，是「用户能从版本号里看出什么」。三个 commit 合起来只让错误文案清楚了一点，那就不值得一个版本号。
3. **隔一夜再发。** 今天改完今天不发，留到下一个发布窗口。不拿用户当测试机，也给自己一晚上时间看有没有漏的。同一天里绝不出第二版。
4. **发之前问一句：这个版本号对用户意味着什么。** 答不上来说明这版可以先不发。

已经发出去的收不回来——npm 不允许删 72 小时以上的版本。所以规矩只能在发之前起作用。

节奏乱了之后不要靠意志力改，靠流程改：把要做的事攒成一批，写在 issue 里，凑齐了发一次。批次的边界是「用户能看见的一次变化」，不是「我干完一件事」。

## 许可

提交的代码按 [PolyForm Small Business 1.0.0](LICENSE) 授权。你保留了著作权，但同意以同一许可分发。

如果要用于超出该许可范围的场景（100 人以上、或年收入超过 100 万美元），见 [docs/COMMERCIAL.md](docs/COMMERCIAL.md)。

## 别做的事

- 不要提交 `node_modules/`、`.project-flow/`、`bench/e2e/results/`——都在 `.gitignore` 里，别 `-f` 强加
- 不要改 `LICENSE` 文本
- 不要为了让 CI 变绿去跳过测试、加 `|| true`、或者改 CI 的判断条件
- 不要在 issue 里贴含 API key、内网地址、客户代码的日志
