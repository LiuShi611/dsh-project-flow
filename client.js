/**
 * project-flow 的状态栏（Client 半边）。
 *
 * 挂在 `conversation.session.header.actions`：会话标题栏里那组 chip
 * （「标准模式」「N 个子智能体」就在那儿），和它们并排。
 *
 * 默认是紧凑一格：小进度条 + `2/4` + 状态。点它展开一个浮层，看全貌、
 * 改三阶模型、停当前这一阶、或者从断点继续。收起状态不占地方。
 *
 * 那个槽位的契约写明「overflow is clipped and faded before the utilities」，
 * 所以浮层必须 portal 到 document.body——留在原地会被裁掉。
 *
 * 两条硬约束：
 *
 * 1. **不轮询命令。** 每次命令执行都会往会话日志写一条 `command/run`，
 *    一秒一次等于刷聊天记录。读状态走 `remote.workspaceFiles`，
 *    宿主自己的只读文件服务，带 `changes()` 推送。只有用户点按钮才走命令。
 * 2. **依赖压到最少。** `inject` 只写 `slots` 和 `remote`；多写一个名字写错，
 *    整个插件不激活，连渲染都没有、错误还看不见。
 */

window.__ModuleLoader__.load({
  id: 'dsh-project-flow',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React
    let createPortal
    try {
      createPortal = require('react-dom').createPortal
    } catch {
      createPortal = undefined
    }

    const STAGES = [
      { no: 1, label: '需求', key: 'intent' },
      { no: 2, label: '规划', key: 'plan' },
      { no: 3, label: '实施', key: 'build' },
      { no: 4, label: '质检', key: 'check' },
    ]

    /** 能改模型的只有 2/3/4 阶；第 1 阶跑在主对话，插件改不了。 */
    const SWITCHABLE = [2, 3, 4]

    /**
     * 每一阶的门禁是什么。
     *
     * 写死在这里是因为它和 STAGES 一样属于「内置四阶」的定义——真从 flow.yaml
     * 读要再走一趟请求，而这一段只是给人看的摘要，不值当。用户自定义的阶段
     * 现在也进不到这张表里（面板只画四阶），所以不存在「配了却不显示」的落差。
     */
    const GATE_TEXT = { 1: '意图 95 分', 2: '产物在', 3: '断言退出码', 4: '判词 + 问题' }

    /** 把毫秒说成人话。算不出来就返回空串，调用方据此不显示。 */
    function durationText(ms, locale) {
      if (!Number.isFinite(ms) || ms <= 0) return ''
      const sec = Math.round(ms / 1000)
      if (sec < 60) return tr(locale, 'dur.sec', { n: sec })
      const min = Math.floor(sec / 60)
      const rest = sec % 60
      if (min < 60)
        return rest === 0 ? tr(locale, 'dur.min', { n: min }) : tr(locale, 'dur.minSec', { m: min, s: rest })
      return tr(locale, 'dur.hour', { h: Math.floor(min / 60), m: min % 60 })
    }

    /** 内置名字只为下拉好点；不在表里的照样能用 /flow-set 换。 */
    /**
     * 本机可用模型，从宿主现读，不写死。
     *
     * 别人的 dsh 里可能只有 deepseek 一家，也可能装了别的 provider。写死三个名字的
     * 结果就是那些人的下拉里全是选不了的选项。取不到就返回空表，界面上如实说「没检测到」。
     */
    async function readModels() {
      try {
        if (typeof fetch !== 'function') return []
        const response = await fetch('plugins/dsh-project-flow/models', { cache: 'no-store' })
        if (response.ok !== true) return []
        const body = await response.json()
        const groups = Array.isArray(body?.providers) ? body.providers : []
        return groups
          .filter(group => Array.isArray(group?.models) && group.models.length > 0)
          .map(group => ({
            id: typeof group.id === 'string' ? group.id : '',
            name: typeof group.name === 'string' && group.name !== '' ? group.name : group.id,
            models: group.models
              .filter(model => typeof model?.id === 'string' && model.id !== '')
              .map(model => ({
                id: model.id,
                name: typeof model.name === 'string' && model.name !== '' ? model.name : model.id,
              })),
          }))
      } catch {
        return []
      }
    }

    const INHERIT = '__inherit__'
    const UNKNOWN = '__unknown__'

    /** 和宿主那边的 FLOW_DIR_NAME 必须是同一个名字，有测试盯着。 */
    const FLOW_DIR_NAME = '工作流'

    /**
     * 能一键跑的命令，都摆在浮层里，省得回去打斜杠。
     *
     * 只放**不需要额外参数**的。
     * `/flow` 要一段任务描述、`/flow-set` 要两个参数、`/flow-continue` 和
     * `/flow-stop` 已经有按钮了——这些不重复列。
     *
     * `key` 是词典前缀，`line` 是真正发出去的命令。两者必须分开：
     * 命令名是契约，翻成英文就发不出去了。
     */
    const COMMANDS = [
      { key: 'status', line: '/flow-status' },
      { key: 'models', line: '/flow-models' },
      { key: 'cost', line: '/flow-cost' },
      { key: 'prices', line: '/flow-prices' },
      { key: 'doctor', line: '/flow-doctor' },
      { key: 'snapshots', line: '/flow-snapshots' },
      { key: 'resume', line: '/flow-resume' },
      { key: 'diag', line: '/flow-diag' },
    ]

    /**
     * 只挂这一个：会话标题栏里那组 chip（`标准模式`、`N 个子智能体` 所在）。
     *
     * 之前为了排查，把输入框上面和下面那两个 dock 也一起挂了，结果同样的东西
     * 出现三份。功能完全一样，留一个就够。
     */
    const SLOT_CANDIDATES = ['conversation.session.header.actions']

    /**
     * 回打宿主一次，告诉它我跑到哪一步了。
     *
     * 浏览器这半边出问题在宿主那边完全看不见——控制台里有一行、但没人会去翻。
     * 所以 apply 跑起来打一次、第一次渲染打一次，宿主记下来，
     * `/flow-diag` 里就能读出「没物化」还是「物化了没渲染」。
     * 打不通就算了，绝对不影响面板本身。
     */
    let beaconsSent = false
    /**
     * 从宿主返回里把「命令真正的返回值」剥出来。
     *
     * 这层包装在不同 DSH 版本上不一样，实测见过的形状：
     *   { kind, text }                        ← 直接给
     *   { commandId, result: { kind, text } }  ← 命令服务的票据 + 结果
     *   { ok, value: { commandId, result } }   ← 远程层再套一层
     *
     * 以前写死了某一种，换一层就全错——状态栏所有按钮点了都报
     * 「命令没送到宿主」，可宿主那边明明算成功了。所以别赌层数：
     * 一层层往下剥，剥到出现 kind 为止。
     */
    function unwrapCommandValue(result) {
      let cursor = result
      for (let depth = 0; depth < 5; depth += 1) {
        if (cursor === null || cursor === undefined || typeof cursor !== 'object') return undefined
        if (typeof cursor.kind === 'string') return cursor
        if (cursor.value !== undefined) {
          cursor = cursor.value
          continue
        }
        if (cursor.result !== undefined) {
          cursor = cursor.result
          continue
        }
        return undefined
      }
      return undefined
    }

    function beacon(stage) {
      try {
        if (typeof fetch !== 'function') return
        const target = `plugins/dsh-project-flow/ping?stage=${encodeURIComponent(stage)}`
        fetch(target, { cache: 'no-store', keepalive: true }).catch(() => {})
      } catch {
        // 静默：探针不该成为新的故障点
      }
    }

    /**
     * 从一个不声明依赖的 ctx 上取服务。
     *
     * `ctx.get(name)` 是 Cordis 的查询入口；老版本或沙箱化的上下文上可能只有
     * 属性访问，所以两条路都试。取不到返回 undefined，由调用方决定说什么。
     */
    function pick(ctx, name) {
      try {
        const viaGet = typeof ctx?.get === 'function' ? ctx.get(name) : undefined
        if (viaGet !== undefined) return viaGet
      } catch {
        // ctx.get 在某些代理上下文上会抛，退到属性访问
      }
      try {
        return ctx?.[name]
      } catch {
        return undefined
      }
    }

    /**
     * 状态值 → 词典键。
     *
     * 原来这里是一张写死中文的表。`en` 界面里于是只剩外壳是英文，
     * 状态栏上照样写「已通过」、浮层里照样写「四阶已经走完」——
     * 截图给外国人看，他认识的字只有 `Pace` 和 `Safe`。
     *
     * 现在表里只存键，文案在下面的 `I18N` 里。判断逻辑一个字没动。
     */
    const STATUS_KEY = {
      planning: 'status.planning',
      building: 'status.building',
      checking: 'status.checking',
      passed: 'status.passed',
      stopped: 'status.stopped',
      'watchdog-tripped': 'status.tripped',
    }

    /** 一整栏的状态，几个判词：已通过 / 未通过 / 出错了 / 已停止 / 进行中。 */
    function verdictOf(projects, locale) {
      if (projects.length === 0) return ''
      if (projects.some(project => project.running === true)) return tr(locale, 'verdict.running')
      const statusOf = project => String(project.status ?? '')
      // 「出错了」和「未通过」是两件事，不能混：
      //   出错了 = 这一阶根本没跑完（子会话报错、超时、模型起不来）
      //   未通过 = 跑完了，但质检判了 FAIL
      // 之前两个都显示「未通过」，看着像流程坏了，其实很多时候只是质检意见没过。
      if (projects.some(project => /error|出错|没跑完|失败：/iu.test(statusOf(project))))
        return tr(locale, 'verdict.error')
      if (projects.some(project => /失败|failed|blocked/iu.test(statusOf(project)))) return tr(locale, 'verdict.failed')
      // 停下来的不算「进行中」：它不动了，一直显示在跑会让人以为还在烧钱。
      if (projects.some(project => /stopped|中断|停止/iu.test(statusOf(project)))) return tr(locale, 'verdict.stopped')
      const done = project => project.stage >= 4 && /passed/iu.test(statusOf(project))
      if (projects.every(done)) return tr(locale, 'verdict.passed')
      return tr(locale, 'verdict.running')
    }

    /** chip 上只放得下两个字，用短名；浮层里再展开说。 */
    function shortStatus(project, locale) {
      if (project === undefined) return ''
      if (project.running === true) return tr(locale, 'status.running')
      const known = STATUS_KEY[project.status]
      if (known !== undefined) return tr(locale, known)
      const raw = typeof project.status === 'string' ? project.status : ''
      // 这些前缀是宿主写进 state.json 的中文原文，属于数据不是文案，
      // 所以只拿它判断分支，显示一律走词典。
      if (raw.startsWith('规划失败')) return tr(locale, 'status.planFailed')
      if (raw.startsWith('实施失败')) return tr(locale, 'status.buildFailed')
      if (raw.startsWith('质检失败')) return tr(locale, 'status.checkFailed')
      if (raw.startsWith('checking')) return tr(locale, 'status.checking')
      if (raw.startsWith('rework')) return tr(locale, 'status.rework')
      return raw === '' ? tr(locale, 'status.idle') : raw
    }

    /** 停住了还能接着跑：阶段没走完，而且不在跑。 */
    function resumable(project) {
      return project !== undefined && project.running !== true && !(project.stage >= 4 && project.status === 'passed')
    }

    function entryName(entry) {
      if (typeof entry === 'string') return entry
      if (entry !== null && typeof entry === 'object') {
        const name = entry.name ?? entry.path ?? entry.fileName
        if (typeof name === 'string') return name.replace(/\/+$/u, '')
      }
      return ''
    }

    async function readJson(files, sessionId, path) {
      try {
        const page = await files.read(sessionId, path, { offset: 0, limit: 600 }, undefined)
        const text = page?.text ?? ''
        return text === '' ? undefined : JSON.parse(text)
      } catch {
        return undefined
      }
    }

    /**
     * 一阶在长条里占什么状态。
     * 只说自己确知的：跑完满格、没到空着、当前在动、停住静止。
     * 阶段内部的步数拿不到，不编百分比。
     */
    function segStateOf(entry, stage, project) {
      if (project === undefined) return 'idle'
      if (stage > entry.no) return 'done'
      if (stage === 4 && project.status === 'passed') return 'done'
      if (stage === entry.no) {
        if (project.status === 'passed') return 'done'
        if (project.running === true || /planning|building|checking|rework/u.test(project.status)) return 'active'
        return 'halted'
      }
      return 'idle'
    }

    const SEG_LABEL = { done: '已过', active: '进行中', halted: '停在这一阶', idle: '还没到' }

    /**
     * 客户端自带的轻量词典。
     *
     * 为什么不复用 `shared/i18n/`：这个文件是通过 `window.__ModuleLoader__`
     * 单独加载的浏览器 bundle，**不能 import 仓内的 .mjs**。那是宿主加载器的
     * 约束，不是懒——引一次整个客户端就起不来。
     *
     * 所以这里留一份只覆盖界面用到的键。两件事必须同时成立：
     *   1. `zh-CN` 与 `en` 的键集合完全对称（`tests/client-bundle.test.mjs` 会查）；
     *   2. 键名与服务端词典同名同义，改一处能对照着找另一处。
     *
     * 只翻译界面文案。阶段 key（`intent` / `plan` / `build` / `check`）、
     * 命令名、枚举值一个字都不动——那些是契约。
     */
    const I18N = {
      'zh-CN': {
        'common.dash': '—',
        'chip.pending': '工作模式',
        'chip.otherProjects': '这个对话还没开工 · 另有 {count} 个',
        'chip.notInFlow': '工作模式 · 不在工作流',
        'chip.blind': '工作模式 · 未接上',
        'chip.autoCreate': '工作模式 · 自动建目录',
        'chip.ready': '工作模式 · 就绪',
        'chip.withVerdict': '工作模式 · {verdict}',
        'chip.projectVerdict': '{project} · {verdict}',
        'chip.tipBlind': '接不上宿主的工作区文件服务，读不到项目状态。这跟目录对不对无关。',
        'chip.tipWhere': '　（工作流在：{path}）',
        'chip.tipGate': '　（意图门控：{label}）',
        'chip.tipNotInFlow': '这个工作区不在工作流里，工作模式没启用。点开看该切到哪。{where}',
        'chip.tipNormal': '点开看四阶全貌、改模型、停当前这一阶{where}{gate}',
        'stage.intent': '需求',
        'stage.plan': '规划',
        'stage.build': '实施',
        'stage.check': '质检',
        'gate.intent': '意图 95 分',
        'gate.plan': '产物在',
        'gate.build': '断言退出码',
        'gate.check': '判词 + 问题',
        'seg.done': '已过',
        'seg.active': '进行中',
        'seg.halted': '停在这一阶',
        'seg.idle': '还没到',
        'seg.tip': '第 {no} 阶：{label} · {state}',
        'grid.stage': '阶段',
        'grid.state': '状态',
        'grid.gate': '门禁',
        'grid.issues': '问题',
        'status.planning': '规划中',
        'status.building': '实施中',
        'status.checking': '质检中',
        'status.passed': '已通过',
        'status.stopped': '已停止',
        'status.tripped': '熔断停了',
        'status.running': '在跑',
        'status.planFailed': '规划失败',
        'status.buildFailed': '实施失败',
        'status.checkFailed': '质检失败',
        'status.rework': '返工中',
        'status.idle': '待跑',
        'verdict.running': '进行中',
        'verdict.error': '出错了',
        'verdict.failed': '未通过',
        'verdict.stopped': '已停止',
        'verdict.passed': '已通过',
        'dur.sec': '{n} 秒',
        'dur.min': '{n} 分',
        'dur.minSec': '{m} 分 {s} 秒',
        'dur.hour': '{h} 时 {m} 分',
        'cmd.status': '状态',
        'cmd.statusTitle': '看当前项目跑到第几段、返工几次',
        'cmd.models': '模型',
        'cmd.modelsTitle': '看四阶各用什么模型',
        'cmd.cost': '花费',
        'cmd.costTitle': '看这个项目花了多少：按模型 + 按阶段分账（跳断点累计）',
        'cmd.prices': '费率',
        'cmd.pricesTitle': '本机每个可用模型的费率，以及哪个是估算',
        'cmd.doctor': '体检',
        'cmd.doctorTitle': '体检 .project-flow：遗留锁、损坏的 state.json、没收尾的阶段',
        'cmd.snapshots': '快照',
        'cmd.snapshotsTitle': '列出项目的全部快照，回滚时挑目标',
        'cmd.resume': '接续',
        'cmd.resumeTitle': '接续被中断的项目：留空先列出所有项目',
        'cmd.diag': '自检',
        'cmd.diagTitle': '状态栏自检：宿主有没有把客户端入口放进启动图里',
        'mode.label': '节奏',
        'mode.safe': '安全',
        'mode.quick': '快速',
        'mode.lite': '轻量',
        'mode.safeTitle': '四阶完整走：规划、实施、质检各开一个子会话',
        'mode.quickTitle': '跳过规划；判据全过时也跳过质检',
        'mode.liteTitle': '跳过规划与质检，验收交给判据或探测到的测试命令',
        'mode.running': '任务运行中，改模式要等这一轮结束',
        'lang.switchTo': 'EN',
        'lang.title': '切换界面语言',
        close: '关闭',
        'popup.aria': '工作模式状态',
        'popup.title': '工作模式',
        'popup.blind': '接不上宿主的工作区文件服务，读不到项目状态。',
        'popup.blindNote': '这跟「目录对不对」是两件事：目录可能完全正确，只是这一层连接没建立。',
        'popup.notInFlowWillCreate': '工作模式在「工作流」目录里跑，这个目录还没有——第一次开工会自动建好。',
        'popup.notInFlow': '这个工作区不在工作流目录里，工作模式没启用。',
        'popup.where': '工作流在：{path}',
        'popup.willCreate': '会自动建：{path}',
        'popup.switchHint': '把工作区切到上面那个目录再开，插件不会替你换地方。',
        'popup.usage': '重要、值得留档、要复盘的任务放进去做；不重要的直接做，不用走这套。',
        'sum.round': '第 {n} 轮',
        'fold.issues': '本轮没闭环 {n} 条',
        'fold.failed': '没过的命令 {n} 条',
        'issue.noClaim': '（没有说明）',
        'fail.noCmd': '（空命令）',
        'line.noProject': '没有进行中的项目',
        'line.rework': '返工 {n}/{max}',
        'line.stages': '{done}/4 阶',
        'model.current': '{value}（当前，未在可用列表里）',
        'model.none': '没检测到可用模型',
        'model.unknown': '未知',
        'model.inherit': '继承',
        'action.stopping': '停止中…',
        'action.stop': '停止第 {n} 阶',
        'action.resuming': '正在接…',
        'action.resume': '从第 {n} 阶继续',
        'action.noProject': '还没有项目',
        'action.done': '四阶已经走完',
        'action.hint': '停住后进度不丢，可接着跑',
        'notice.noCommands': '宿主那边没接上命令服务',
        'notice.failed': '命令没执行成功',
        'notice.done': '完成',
        'notice.threw': '命令出错：{message}',
        'err.execFailed': '命令执行失败：{message}',
        'err.noSuch': '没有这个命令：{line}',
        'err.shape': '命令返回的形状认不出来（{shape}）：{line}',
      },
      en: {
        'common.dash': '—',
        'chip.pending': 'Work mode',
        'chip.otherProjects': 'Nothing started here yet · {count} elsewhere',
        'chip.notInFlow': 'Work mode · not in a flow dir',
        'chip.blind': 'Work mode · disconnected',
        'chip.autoCreate': 'Work mode · dir will be created',
        'chip.ready': 'Work mode · ready',
        'chip.withVerdict': 'Work mode · {verdict}',
        'chip.projectVerdict': '{project} · {verdict}',
        'chip.tipBlind':
          'Cannot reach the host workspace file service, so project state is unreadable. This says nothing about the directory.',
        'chip.tipWhere': ' (flow lives in: {path})',
        'chip.tipGate': ' (intent gate: {label})',
        'chip.tipNotInFlow':
          'This workspace is not inside a flow dir, so work mode is off. Open to see where to switch. {where}',
        'chip.tipNormal': 'Open for the four stages, model routing and stopping the current stage{where}{gate}',
        'stage.intent': 'Intent',
        'stage.plan': 'Plan',
        'stage.build': 'Build',
        'stage.check': 'QA',
        'gate.intent': 'intent ≥ 95',
        'gate.plan': 'artifact exists',
        'gate.build': 'assertion exit code',
        'gate.check': 'verdict + issues',
        'seg.done': 'done',
        'seg.active': 'running',
        'seg.halted': 'stopped here',
        'seg.idle': 'not yet',
        'seg.tip': 'Stage {no}: {label} · {state}',
        'grid.stage': 'Stage',
        'grid.state': 'State',
        'grid.gate': 'Gate',
        'grid.issues': 'Issues',
        'status.planning': 'planning',
        'status.building': 'building',
        'status.checking': 'QA',
        'status.passed': 'passed',
        'status.stopped': 'stopped',
        'status.tripped': 'tripped',
        'status.running': 'running',
        'status.planFailed': 'plan failed',
        'status.buildFailed': 'build failed',
        'status.checkFailed': 'QA failed',
        'status.rework': 'rework',
        'status.idle': 'not started',
        'verdict.running': 'in progress',
        'verdict.error': 'errored',
        'verdict.failed': 'not passed',
        'verdict.stopped': 'stopped',
        'verdict.passed': 'passed',
        'dur.sec': '{n}s',
        'dur.min': '{n}m',
        'dur.minSec': '{m}m {s}s',
        'dur.hour': '{h}h {m}m',
        'cmd.status': 'Status',
        'cmd.statusTitle': 'Which stage the current project is at, and how many reworks',
        'cmd.models': 'Models',
        'cmd.modelsTitle': 'Which model each of the four stages uses',
        'cmd.cost': 'Cost',
        'cmd.costTitle': 'What this project spent: tokens and CNY by model, and by stage',
        'cmd.prices': 'Rates',
        'cmd.pricesTitle': 'Rate table for every local model, and which ones are estimates',
        'cmd.doctor': 'Checkup',
        'cmd.doctorTitle': 'Inspect .project-flow: stale locks, corrupt state.json, unfinished stages',
        'cmd.snapshots': 'Snapshots',
        'cmd.snapshotsTitle': 'List every snapshot of a project, to pick a rollback target',
        'cmd.resume': 'Resume',
        'cmd.resumeTitle': 'Resume an interrupted project; leave empty to list all projects',
        'cmd.diag': 'Diagnose',
        'cmd.diagTitle': 'Status-bar self-check: did the host put the client entry into the boot graph',
        'mode.label': 'Pace',
        'mode.safe': 'Safe',
        'mode.quick': 'Quick',
        'mode.lite': 'Lite',
        'mode.safeTitle': 'Four full stages: plan, build and QA each get their own subagent',
        'mode.quickTitle': 'Skips planning; skips QA too when every check passes',
        'mode.liteTitle': 'Skips planning and QA; acceptance falls back to checks or a detected test command',
        'mode.running': 'A task is running — change the pace after this round finishes',
        'lang.switchTo': '中文',
        'lang.title': 'Switch interface language',
        close: 'Close',
        'popup.aria': 'Work mode status',
        'popup.title': 'Work mode',
        'popup.blind': 'Cannot reach the host workspace file service, so project state is unreadable.',
        'popup.blindNote':
          'That is a different problem from a wrong directory: the directory may be perfectly fine, this one connection just is not up.',
        'popup.notInFlowWillCreate':
          'Work mode runs inside a "工作流" directory, and this one does not exist yet — the first run creates it.',
        'popup.notInFlow': 'This workspace is not inside a flow directory, so work mode is off.',
        'popup.where': 'Flow lives in: {path}',
        'popup.willCreate': 'Will be created: {path}',
        'popup.switchHint':
          'Switch the workspace to that directory and start again; the plugin will not move it for you.',
        'popup.usage': 'Keep important, worth-archiving, review-later work here; everything else can be done directly.',
        'sum.round': 'round {n}',
        'fold.issues': 'Open this round: {n}',
        'fold.failed': 'Failed commands: {n}',
        'issue.noClaim': '(no description)',
        'fail.noCmd': '(empty command)',
        'line.noProject': 'No project in progress',
        'line.rework': 'rework {n}/{max}',
        'line.stages': '{done}/4 stages',
        'model.current': '{value} (current, not in the available list)',
        'model.none': 'No model detected',
        'model.unknown': 'unknown',
        'model.inherit': 'inherit',
        'action.stopping': 'Stopping…',
        'action.stop': 'Stop stage {n}',
        'action.resuming': 'Resuming…',
        'action.resume': 'Resume from stage {n}',
        'action.noProject': 'No project yet',
        'action.done': 'All four stages are done',
        'action.hint': 'Stopping keeps the progress on disk; resume any time',
        'notice.noCommands': 'The host did not wire up the command service',
        'notice.failed': 'The command did not succeed',
        'notice.done': 'Done',
        'notice.threw': 'Command failed: {message}',
        'err.execFailed': 'Command execution failed: {message}',
        'err.noSuch': 'No such command: {line}',
        'err.shape': 'Unrecognized command result shape ({shape}): {line}',
      },
    }

    /**
     * 查一条界面文案。查不到就返回键名本身——界面上看到
     * `mode.lite` 一眼能看出漏了翻译，比空白好排查。
     */
    function tr(locale, key, vars) {
      const dict = I18N[locale] ?? I18N['zh-CN']
      const template = dict[key]
      if (typeof template !== 'string') return String(key)
      if (vars === undefined || vars === null) return template
      return template.replace(/\{(\w+)\}/gu, (whole, name) =>
        vars[name] === undefined || vars[name] === null ? whole : String(vars[name]),
      )
    }

    /**
     * 界面上显示用的阶段名与门禁说明。
     *
     * **不要直接把 STAGES.label 翻译掉。** 那个 label 同时也是 `/flow-set`
     * 的命令参数（`/flow-set 实施 deepseek xxx`），翻译了命令就发不出去——
     * 界面上看着好好的，点了没反应，报错还是「不认识的阶段」。
     *
     * 所以：命令参数永远用 STAGES[].label（中文），显示走这两个函数。
     */
    function stageLabelOf(locale, entry) {
      const byKey = `stage.${entry.key}`
      const text = tr(locale, byKey)
      return text === byKey ? entry.label : text
    }

    function gateTextOf(locale, entry) {
      const byKey = `gate.${entry.key}`
      const text = tr(locale, byKey)
      return text === byKey ? (GATE_TEXT[entry.no] ?? '') : text
    }

    function segLabelOf(locale, state) {
      const byKey = `seg.${state}`
      const text = tr(locale, byKey)
      return text === byKey ? (SEG_LABEL[state] ?? state) : text
    }

    async function readPanel(files, sessionId) {
      const dir = await files.list(sessionId, '.project-flow', undefined).catch(() => undefined)
      const entries = Array.isArray(dir?.entries) ? dir.entries.map(entryName) : []
      const names = entries.filter(name => name !== '' && !name.endsWith('.json') && !name.endsWith('.lock'))

      const projects = []
      for (const name of names.slice(0, 40)) {
        const state = await readJson(files, sessionId, `.project-flow/${name}/state.json`)
        if (state === undefined) continue
        projects.push({
          project: name,
          stage: typeof state.stage === 'number' ? state.stage : 0,
          status: typeof state.status === 'string' ? state.status : '',
          rework: typeof state.rework === 'number' ? state.rework : 0,
          maxRework: typeof state.maxRework === 'number' ? state.maxRework : 2,
          // 未闭环问题数（P0+P1 的 open+reopened 数）。阶段灯旁边显示的就是它：
          // 「返工 2/4」说的是花了几轮，「open: 3」说的是还剩几件事没干完。
          open:
            typeof state.openCritical === 'number'
              ? state.openCritical
              : typeof state.openIssues === 'number'
                ? state.openIssues
                : 0,
          routes: state.routes ?? undefined,
          updatedAt: typeof state.updatedAt === 'string' ? state.updatedAt : null,
          running: false,
        })
      }
      // 锁文件是「在跑」最及时的信号：state.json 的 status 要等阶段切换才写
      for (const project of projects) {
        if (entries.includes(`${project.project}/run.lock`)) project.running = true
      }
      projects.sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
      const panelFile = await readJson(files, sessionId, '.project-flow/panel.json')

      // 工作区到底在哪。
      //
      // 之前判断「是不是工作流目录」只看 `.project-flow` 存不存在——那等于要求
      // 这里**已经跑过一次**项目，才承认它是工作流目录。新建的、或者还没跑过项目的
      // 工作流目录永远是「未启用」，而且不告诉人该去哪儿。
      //
      // stat('.') 会带 absolutePath，于是这里能按和宿主同一套规则判断：
      // 路径里有没有「工作流」这一段。
      let rootPath
      try {
        const info = await files.stat(sessionId, '.', undefined)
        rootPath = typeof info?.absolutePath === 'string' ? info.absolutePath : undefined
      } catch {
        rootPath = undefined
      }

      const segments = typeof rootPath === 'string' ? rootPath.split(/[\\/]+/u).filter(Boolean) : []
      const nameMatch = segments.includes(FLOW_DIR_NAME)
      const separator = typeof rootPath === 'string' && rootPath.includes('\\') ? '\\' : '/'
      const suggestPath =
        typeof rootPath !== 'string'
          ? undefined
          : nameMatch
            ? rootPath
            : `${rootPath}${rootPath.endsWith(separator) ? '' : separator}${FLOW_DIR_NAME}`

      return {
        projects,
        routes: panelFile?.routes,
        // 文件服务这条路读不到宿主的权威判断，只能按路径说个大概：
        // 有「工作流」这一段才算在里面。准确口径走 /flow-panel。
        inside: nameMatch === true,
        watching: false,
        ranBefore: dir !== undefined,
        rootPath,
        nameMatch,
        suggestPath,
      }
    }

    /**
     * 把一条提示渲染成当前语言的文字。
     *
     * 提示存的是「要说什么」而不是「已经说好的话」，就是这个函数存在的理由：
     * 点「EN」那一瞬间 act 闭包里还是中文，如果那时就把文案定死，
     * 中文界面会显示 `Done`、英文界面显示「完成」——正是用户报的那个。
     *
     * 三种形状：
     *   ''                              空，不渲染
     *   { key, vars }                   走词典，跟着语言翻
     *   { text }                        宿主给的原文（整段门控说明之类），翻不了，原样显示
     *
     * @param {string | { key?: string, vars?: Record<string, string>, text?: string }} notice
     * @param {'zh-CN'|'en'} locale
     * @returns {string}
     */
    function noticeTextOf(notice, locale) {
      if (notice === '' || notice === null || notice === undefined) return ''
      if (typeof notice === 'string') return notice
      if (typeof notice.key === 'string') return tr(locale, notice.key, notice.vars)
      if (typeof notice.text === 'string') return notice.text
      return ''
    }

    function FlowChip({ sessionId, files, runCommand }) {
      if (beaconsSent !== true) {
        beaconsSent = true
        beacon('render')
      }
      /** @type {[Record<string, any>, (next: any) => void]} */
      const [panel, setPanel] = useState({ projects: [], routes: undefined, inside: undefined })
      const [open, setOpen] = useState(false)
      const [busy, setBusy] = useState(false)
      /**
       * 提示条。存的是「要说什么」，不是「已经说好的话」——
       * 存文案会卡在点击那一刻的语言：中文界面显示 `Done`、英文界面显示「完成」。
       *
       * @type {[string | { key?: string, vars?: Record<string, string>, text?: string },
       *   (next: any) => void]}
       */
      const [notice, setNotice] = useState('')
      const [catalog, setCatalog] = useState([])
      // 抽屉：点开的是「本轮问题」还是「未过的命令」，null 表示都收着。
      // 只允许同时开一个——两块内容加起来比浮层还长，全开着等于没做折叠。
      const [drawer, setDrawer] = useState(null)

      const anchorRef = useRef(null)
      const popRef = useRef(null)
      const alive = useRef(true)
      useEffect(() => {
        alive.current = true
        return () => {
          alive.current = false
        }
      }, [])

      /**
       * 拿不到工作区文件服务时的退路：走一条命令。
       *
       * `remote.workspaceFiles` 在这个构建里取不到（`remote.commands` 却能取到），
       * 而 `/flow-panel` 本来就返回同构的 JSON。走命令的代价是每次调用会在会话里
       * 留一条 command/run——所以只在**没有文件服务**时用，而且只在挂载和展开时各调一次，
       * 不做轮询。
       */
      /** 把宿主给的那份数据落成面板状态。命令和 HTTP 两条来源共用。 */
      const commitPanel = data => {
        const rootPath = typeof data?.root === 'string' ? data.root : undefined
        const segments = rootPath === undefined ? [] : rootPath.split(/[\\/]+/u).filter(Boolean)
        const nameMatch = segments.includes(FLOW_DIR_NAME)
        const separator = rootPath !== undefined && rootPath.includes('\\') ? '\\' : '/'
        const suggestPath =
          rootPath === undefined
            ? undefined
            : nameMatch
              ? rootPath
              : `${rootPath}${rootPath.endsWith(separator) ? '' : separator}${FLOW_DIR_NAME}`
        const projects = Array.isArray(data?.projects) ? data.projects : []
        if (alive.current !== true) {
          beacon('rc-dead')
          return
        }
        setPanel({
          projects,
          routes: data?.routes,
          readiness: data?.readiness,
          inside: data?.inside !== false,
          watching: data?.watching === true,
          // 当前会话对着哪个项目：宿主按 cwd 算出来的，别在这儿再猜一遍
          focus: typeof data?.focus === 'string' && data.focus !== '' ? data.focus : undefined,
          gate: typeof data?.gate === 'string' ? data.gate : 'strict',
          willCreate: typeof data?.willCreate === 'string' ? data.willCreate : undefined,
          ranBefore: projects.length > 0,
          rootPath,
          nameMatch,
          suggestPath,
          // 这两项决定浮层顶部怎么画：语言决定用哪套词典，模式决定
          // 三档切换器高亮哪一格。都由宿主给，客户端不猜。
          locale: data?.locale === 'en' ? 'en' : 'zh-CN',
          deliveryMode: typeof data?.deliveryMode === 'string' ? data.deliveryMode : 'safe',
        })
        beacon(`rc-set-${projects.length}`)
      }

      /**
       * 拿状态栏数据——**只走 HTTP，绝不调命令**。
       *
       * 这是用户反复报的那个「点一下，对话框里就多一段看不懂的字」的真正原因：
       * 命令服务每一次执行都会往会话里追加两条生命周期事件
       * （`command/run` 和带 text 的 `command/done`），界面把它们当消息渲染出来。
       * 而这里以前是「每次打开面板就调一次 /flow-panel 触发计算，再回头用 HTTP 取数据」，
       * 于是每点一次状态栏，对话框里就多一条 `/flow-panel` 的结果——那是一条 JSON。
       *
       * 所以：取数据这件事和命令彻底分开。命令只留给用户主动点的动作，
       * 那些结果本来就该出现在对话里；自动刷新不许在对话里留任何痕迹。
       */
      const refreshPanel = useCallback(async () => {
        if (sessionId === undefined) {
          beacon('rc-no-session')
          return false
        }
        // 关键是把 sid 带上：宿主拿它就能问出这个会话的工作目录，
        // 不需要浏览器先知道路径（workspaceFiles 在有些 profile 里根本不存在）。
        try {
          const params = new URLSearchParams()
          params.set('sid', String(sessionId))
          // 顺手也带上 cwd：能给就给，宿主优先用它，省一次会话查找。
          if (files !== undefined && files !== null) {
            try {
              const info = await files.stat(sessionId, '.', undefined)
              if (typeof info?.absolutePath === 'string' && info.absolutePath !== '') {
                params.set('cwd', info.absolutePath)
              }
            } catch {
              // 取不到就靠 sid，宿主自己会问
            }
          }
          const query = params.toString() === '' ? '' : `?${params.toString()}`
          const res = await fetch(`plugins/dsh-project-flow/panel${query}`, { cache: 'no-store' })
          beacon(`rc-http-${res.status}`)
          if (res.ok !== true) return false
          const data = await res.json()
          if (data === null || typeof data !== 'object' || data.empty === true) {
            beacon('rc-http-empty')
            return false
          }
          beacon('rc-src-http')
          commitPanel(data)
          return true
        } catch {
          beacon('rc-http-threw')
          return false
        }
      }, [sessionId, files])

      const refresh = useCallback(async () => {
        if (sessionId === undefined) return
        // 先走 HTTP：宿主按 sid 认会话、自己算这一份，带得出 mine 和 cost。
        // 这条路不产生任何会话事件，所以打开面板不会在对话里留下东西。
        const committed = await refreshPanel()
        if (committed === true) return
        if (files !== undefined && files !== null) {
          try {
            const next = await readPanel(files, sessionId)
            if (alive.current) setPanel(next)
          } catch {
            // 读不到就当没有项目，chip 不消失
          }
        }
      }, [files, sessionId, refreshPanel])

      useEffect(() => {
        void refresh()
      }, [refresh])

      // 模型清单：挂载时读一次，展开浮层时再读一次（装新模型不用重启页面）。
      // 这是本机注册表的一次查询，不写会话日志。
      useEffect(() => {
        /** @type {boolean} */
        let cancelled = false
        void (async () => {
          const groups = await readModels()
          if (!cancelled) setCatalog(groups)
        })()
        return () => {
          cancelled = true
        }
      }, [open])

      // 跟着文件变化刷，不轮询。chip 收起时也要跟——不然 `2/4` 会停在旧值
      useEffect(() => {
        if (files === undefined || sessionId === undefined) return undefined
        const controller = typeof AbortController === 'function' ? new AbortController() : undefined
        let cancelled = false
        let timer
        const start = async () => {
          try {
            const stream = await files.changes(sessionId, '.project-flow', controller?.signal)
            if (cancelled) return
            for await (const _frame of stream) {
              clearTimeout(timer)
              timer = setTimeout(() => {
                void refresh()
              }, 120)
            }
          } catch {
            // 监听失败就只靠打开时刷一次
          }
        }
        void start()
        return () => {
          cancelled = true
          clearTimeout(timer)
          controller?.abort()
        }
      }, [files, sessionId, refresh])

      // 浮层打开时：刷一次，并且按 Esc / 点外面关掉
      useEffect(() => {
        if (open !== true) return undefined
        void refresh()
        const onKey = event => {
          if (event.key === 'Escape') setOpen(false)
        }
        const onDown = event => {
          const target = event.target
          if (popRef.current?.contains?.(target) === true) return
          if (anchorRef.current?.contains?.(target) === true) return
          setOpen(false)
        }
        document.addEventListener('keydown', onKey)
        document.addEventListener('pointerdown', onDown, true)
        return () => {
          document.removeEventListener('keydown', onKey)
          document.removeEventListener('pointerdown', onDown, true)
        }
      }, [open, refresh])

      /**
       * 界面语言。宿主给什么就是什么，客户端不猜。
       *
       * 提到 act() 之前：提示条那几句话也要跟着语言走，而 act 闭包在渲染
       * 更早的地方就已经建立。用一个变量传下去，别再各处重算一遍。
       */
      const panelLocale = panel.locale === 'en' ? 'en' : 'zh-CN'

      const act = useCallback(
        async line => {
          if (runCommand === undefined) {
            setNotice({ key: 'notice.noCommands' })
            return
          }
          setBusy(true)
          setNotice('')
          try {
            const result = await runCommand(line)
            /**
             * 成功时**不**往面板下方贴结果文字。
             *
             * 那些命令的完整输出已经进了会话日志（宿主每次执行都会落一条
             * command/done，带 text），界面上再贴一遍既重复又难读——
             * 一段 1200 字的多行中文塞进 11px 的小框里，用户的原话是「看不懂」。
             *
             * 只有失败才留一句话：不然点了没反应，用户分不清是没生效还是真没变化。
             */
            if (result.ok !== true) {
              /**
               * 存的是「要说什么」，不是「已经说好的话」。
               *
               * 以前这里存渲染好的字符串，于是切语言之后那句提示停在旧语言：
               * 点「EN」那一瞬间 act 闭包里的还是 zh-CN，写出「完成」；
               * 刷新后面板已经是英文了，那两个字却不会跟着变。
               * 反过来点「中文」就显示 `Done`——中文界面英文、英文界面中文，
               * 正是用户报的那个。
               *
               * 现在存键 + 变量，渲染时才查词典，提示条跟着语言一起翻。
               */
              const reason =
                typeof result.errorKey === 'string'
                  ? { key: result.errorKey, vars: result.errorVars }
                  : typeof result.error === 'string' && result.error !== ''
                    ? // 宿主给的原文（比如整段门控说明）翻不了，只留第一行。
                      { text: result.error.split('\n')[0].slice(0, 160) }
                    : { key: 'notice.failed' }
              setNotice(reason)
            } else {
              // 成功只给一句确认，不贴正文。
              //
              // 正文（状态表、花费表、体检清单）已经完整进了会话日志，
              // 界面上再塞一遍又多又难读。留这一句是为了让人知道「点到了」——
              // 完全没有反馈的按钮，用起来像坏的。
              setNotice({ key: 'notice.done' })
            }
            await refresh()
          } catch (error) {
            setNotice({ key: 'notice.threw', vars: { message: error?.message ?? error } })
          } finally {
            if (alive.current) setBusy(false)
          }
        },
        // panelLocale 不在依赖里：act 已经不再读它了（提示存键，渲染时才查词典）。
        // 留在依赖里会让每次切语言都重建 act，按钮闭包跟着换一遍，没必要。
        [runCommand, refresh],
      )

      const _running = panel.projects.find(project => project.running === true)
      // 优先级：我这个对话开的那个 → 我碰过的里最近的 → 当前目录对着的。
      //
      // 两个字段分工不同，缺一不可：
      //   mine  只在这一轮正在跑时为真，跑完就假了；
      //   owned 是这个会话碰过的全部项目，落盘的，跑完、重启都还在。
      // 以前只有 mine，跑完就退回「全表第一个项目」——于是每个对话都显示
      // 同一个项目，用户说的「所有对话共用一条状态栏」就是它。
      const mine = panel.projects.find(project => project.mine === true)
      // owned 有三种值，缺一不可：
      //   true  归我
      //   false 不归我（有归属记录，但没有我这个会话）
      //   null  未知归属——升级前跑的老项目没有 ownerSessions
      //
      // 老项目不能judge成「不是我的」，否则升级当天所有历史项目一起从栏里消失。
      // 但也不能拿「未知」当「我的」去顶掉别人的——所以它排在自己的项目后面。
      const owned = panel.projects
        .filter(project => project.owned === true)
        .sort((left, right) => String(right.updatedAt ?? '').localeCompare(String(left.updatedAt ?? '')))
      const legacy = panel.projects.filter(project => project.owned !== true && project.owned !== false)
      const focused =
        panel.focus === undefined ? undefined : panel.projects.find(project => project.project === panel.focus)
      // 自己的项目优先；没有就退到「归属未知」的老项目；再没有就是空态。
      // 明确不归我的（false）永远不顶上来——那正是「共用一条状态栏」的来源。
      const target = mine ?? owned[0] ?? focused ?? legacy[0]
      // 停止按钮：自己的优先，其次自己碰过且在跑的，最后才轮到归属未知的。
      // biome-ignore format: tests/panel-independence.test.mjs asserts literal substring
      const stoppable = mine ?? owned.find(project => project.running === true) ?? legacy.find(project => project.running === true)
      const routes = panel.routes ?? target?.routes ?? undefined
      const stage = target === undefined ? 0 : target.stage
      const doneCount =
        target === undefined
          ? 0
          : target.stage >= 4 && target.status === 'passed'
            ? 4
            : Math.max(0, Math.min(target.stage - 1, 4))

      const openPop = () => {
        setOpen(!open)
      }

      /**
       * 浮层一开一收都把提示清掉。
       *
       * 以前只在切换按钮那一条路上清，而且只在收起时清：
       *   - 点 ×、按 Esc、点外面这另外三条关闭路径都不清，旧提示会留到下次打开；
       *   - 打开时也不清，于是「什么都没点，它就自己冒一段字」。
       * 现在 open 一变就清，两头都干净。
       *
       * 注意它不会误清 act() 刚写的那句：act 不改变 open，
       * 所以这个 effect 不会因为点按键而重跑。
       */
      useEffect(() => {
        setNotice('')
      }, [open])

      // 当前值统一成 `provider/model`，和下拉选项同一个形状。
      // 这样选一下就能同时定 provider 和 model，不会出现「换了个 provider 家的模型、
      // 却还在用原来 provider」的错配。
      const modelOf = key => {
        const raw = typeof routes?.[key] === 'string' ? routes[key] : ''
        if (raw === '') return INHERIT
        if (raw === '继承') return INHERIT
        return raw
      }

      const setRoute = (no, key, value) => {
        const label = STAGES.find(entry => entry.no === no).label
        if (value === INHERIT) {
          void act(`/flow-set ${label} 清空`)
          return
        }
        const cut = value.indexOf('/')
        // 带 provider 的写法：/flow-set 实施 deepseek xxx
        void act(
          cut === -1
            ? `/flow-set ${label} ${value}`
            : `/flow-set ${label} ${value.slice(0, cut)} ${value.slice(cut + 1)}`,
        )
      }

      // ── 收起态：一格 chip ──────────────────────────────
      // 「接不上」只有在这两条路都断的时候才成立：
      // 既没有工作区文件服务，也没有命令服务。只要有一条能走，就别说接不上。
      const blind = (files === undefined || files === null) && runCommand === undefined
      // 状态栏显示的是「我那个工作流里跑到哪了」，不是「当前目录能不能开工」。
      // 所以在别处打开会话时，只要那边有项目，照样把进度显示出来——
      // 之前先判 inside，于是人在别处永远只看到「未启用」，工作流里明明跑着活。
      // 收起态那个标签。整句都走词典，一个中文字都不留——
      // 以前只翻了三句骨架、状态词还是中文，英文界面上照样写着「已通过」，
      // 外国人看到的就是半截英文夹着中文。
      const chipLocale = panelLocale
      const chipLabel = blind
        ? tr(chipLocale, 'chip.blind')
        : // 数据还没到：别先喊「未启用」再改成别的，那一闪看着像出错
          panel.inside === undefined
          ? tr(chipLocale, 'chip.pending')
          : (() => {
              // 只报状态词：已通过 / 未通过 / 进行中。
              // 之前报「4/4」和「3 个项目」，既不像状态，也容易被读成
              // 「当前这个活干完了」——用户要的是判词，不是计数。
              const verdict = target === undefined ? '' : verdictOf([target], chipLocale)
              if (verdict === '') {
                // 这个对话自己没有项目，但工作流里躺着别人的——明说，别拿别人的
                // 结论充数，也别让人以为数据丢了。
                if (target === undefined && panel.projects.length > 0) {
                  return tr(chipLocale, 'chip.otherProjects', { count: panel.projects.length })
                }
                return panel.inside !== true
                  ? typeof panel.willCreate === 'string'
                    ? tr(chipLocale, 'chip.autoCreate')
                    : tr(chipLocale, 'chip.notInFlow')
                  : tr(chipLocale, 'chip.ready')
              }
              return panel.focus !== undefined && target !== undefined
                ? tr(chipLocale, 'chip.projectVerdict', { project: target.project, verdict })
                : tr(chipLocale, 'chip.withVerdict', { verdict })
            })()

      // 那行字就是全部结论，也报一次——界面到底显示了什么，
      // 从宿主那边就能读到，不用再让人复述或截图。
      useEffect(() => {
        beacon(`chip-${chipLabel}`)
      }, [chipLabel])

      const chip = h(
        'button',
        {
          ref: anchorRef,
          type: 'button',
          className:
            'pfchip' +
            (open ? ' is-open' : '') +
            (blind || (panel.inside === false && panel.projects.length === 0) ? ' is-off' : ''),
          'aria-expanded': open,
          'aria-haspopup': 'dialog',
          title: blind
            ? tr(chipLocale, 'chip.tipBlind')
            : (() => {
                // 把「工作流到底在哪个目录」写进悬停提示。
                //
                // 用 wherePath（宿主编的、配置里的真实位置），不是会话目录：
                // 以前这里显示 C 盘的会话目录，用户会以为工作流被建到 C 盘去了。
                const where =
                  typeof panel.wherePath === 'string' && panel.wherePath !== ''
                    ? tr(chipLocale, 'chip.tipWhere', { path: panel.wherePath })
                    : ''
                const gateTip =
                  typeof panel.readiness?.label === 'string' && panel.readiness.label !== ''
                    ? tr(chipLocale, 'chip.tipGate', { label: panel.readiness.label })
                    : ''
                return panel.inside !== true && target === undefined
                  ? tr(chipLocale, 'chip.tipNotInFlow', { where })
                  : tr(chipLocale, 'chip.tipNormal', { where, gate: gateTip })
              })(),
          onClick: openPop,
        },
        h(
          'span',
          { className: 'pfchip-mini' },
          STAGES.map(entry =>
            h('span', {
              key: entry.no,
              className: `pfchip-seg is-${segStateOf(entry, stage, target)}`,
            }),
          ),
        ),
        target !== undefined && target.open > 0 ? h('span', { className: 'pfchip-open' }, `open:${target.open}`) : null,
        h('span', { className: 'pfchip-text' }, chipLabel),
      )

      // 收起时也要带上样式表。
      // 之前只有展开的浮层里带 <style>，收起状态下整份 CSS 根本没加载，
      // 于是 <button> 露出浏览器默认的灰底加边框——看着像我没改样式。
      if (open !== true) return h(React.Fragment, null, h('style', null, CSS), chip)

      // ── 展开态：浮层 ──────────────────────────────────
      const rect = anchorRef.current?.getBoundingClientRect?.() ?? { left: 0, bottom: 0, right: 0, top: 0 }
      // 四列比原来那三行挤得多，宽度从 320 提到 420。窄屏还得收着，
      // 所以按视口宽度封顶，不允许溢出屏幕。
      //
      // 视口尺寸要带 finite 兜底：宿主把它挂在 iframe 里、或者某次渲染时
      // 读出来是 0/undefined 的时候，`innerWidth - 16` 会算出 NaN，
      // 于是 style 里写着 `width: NaNpx`——浮层直接不见。这不是没渲染，
      // 是渲染成了一个没有尺寸的盒子，比报错更难查。
      const viewportW = typeof window !== 'undefined' && Number.isFinite(window.innerWidth) ? window.innerWidth : 420
      const viewportH = typeof window !== 'undefined' && Number.isFinite(window.innerHeight) ? window.innerHeight : 800
      const width = Math.min(420, Math.max(240, viewportW - 16))
      const left = Math.max(8, Math.min(rect.right - width, viewportW - width - 8))

      /**
       * 气泡往哪边开、能有多高。
       *
       * 以前只有 `top = rect.bottom + 6`，没有上限：状态栏贴着窗口底部时，
       * 浮层整块落到视口外面——四阶全貌、模型下拉、停止按钮统统看不见，
       * 而 DOM 里它们好好地在那儿（这是最难查的一类 UI 故障：不是没渲染，
       * 是渲染到了屏幕外面）。
       *
       * 现在按上下剩余空间选边，并给一个 maxHeight：下面放不下就翻上去，
       * 两边都放不下就选空间大的那边并允许内部滚动。滚动条留在浮层自己身上，
       * 不把整页撑出去。
       */
      const GAP = 6
      const EDGE = 8
      // 240 是「浮层能露出个大概」的下限：低于这个高度翻上去反而更糟。
      const spaceBelow = viewportH - (rect.bottom ?? 0) - GAP - EDGE
      const spaceAbove = (rect.top ?? 0) - GAP - EDGE
      const openUp = spaceBelow < 240 && spaceAbove > spaceBelow
      const available = Math.max(120, openUp ? spaceAbove : spaceBelow)
      const top = openUp ? undefined : (rect.bottom ?? 0) + GAP
      const bottom = openUp ? Math.max(EDGE, viewportH - (rect.top ?? 0) + GAP) : undefined
      const maxHeight = Math.min(available, viewportH - 2 * EDGE)

      // 面板要用的三样，先算出来，渲染时不再重复取值。
      // 界面语言也从面板数据里读：宿主给什么就是什么，客户端不猜、也不新增
      // `useState`——这个组件的钩子顺序被测试盯着，多一个就会错位。
      const locale = panelLocale
      const report = target?.report ?? {
        issues: [],
        assertions: { total: 0, pass: 0, fail: 0, unverified: 0 },
        failed: [],
      }
      const startedMs = target?.startedAt ? Date.parse(target.startedAt) : Number.NaN
      const updatedMs = target?.updatedAt ? Date.parse(target.updatedAt) : Number.NaN
      const elapsed = Number.isFinite(startedMs) && Number.isFinite(updatedMs) ? updatedMs - startedMs : Number.NaN
      const round = target === undefined ? 0 : (typeof target.rework === 'number' ? target.rework : 0) + 1
      const spentCny = target?.cost?.cny

      const panelBody = h(
        'div',
        {
          ref: popRef,
          className: 'pfpop',
          role: 'dialog',
          'aria-label': tr(locale, 'popup.aria'),
          style: {
            position: 'fixed',
            ...(top === undefined ? { bottom: `${bottom}px` } : { top: `${top}px` }),
            left: `${left}px`,
            width: `${width}px`,
            maxHeight: `${maxHeight}px`,
            overflowY: 'auto',
          },
        },
        h('style', null, CSS),

        h(
          'div',
          { className: 'pfpop-head' },
          h('span', { className: 'pfpop-title' }, target === undefined ? tr(locale, 'popup.title') : target.project),
          /**
           * 语言切换键：中文态显示 `EN`，英文态显示 `中文`。
           *
           * 放在关闭键左边——那里是「次要动作」的位置，符合顶栏的阅读顺序：
           * 标题 → 工具 → 关闭。
           *
           * 走 act() 发一条 `/flow-set 语言 …`，和用户手打命令是同一条路：
           * 不另开一条只在这个按钮上生效的通道，免得两边的行为慢慢分家。
           */
          h(
            'button',
            {
              type: 'button',
              className: 'pfpop-x pfpop-lang',
              title: tr(locale, 'lang.title'),
              'aria-label': tr(locale, 'lang.title'),
              onClick: () => act(locale === 'en' ? '/flow-set 语言 zh-CN' : '/flow-set 语言 en'),
            },
            tr(locale, 'lang.switchTo'),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'pfpop-x',
              'aria-label': tr(locale, 'close'),
              onClick: () => setOpen(false),
            },
            '×',
          ),
        ),

        /**
         * 三档模式切换器。
         *
         * 高亮读 `panel.deliveryMode`（宿主给的那个），不自己算——客户端拿到的
         * 可能是合并过的旧数据，自己算就多一个真相来源。
         *
         * 任务运行中禁用：这一轮已经按当前模式起好了子会话，中途换掉只会让
         * 报告里的「节奏」和实际跑法对不上。禁用时给一句 title 说明原因，
         * 不做成灰掉就完事——灰掉不说为什么，用户只会以为坏了。
         */
        (() => {
          const running = panel.projects.some(item => item.running === true)
          const current = typeof panel.deliveryMode === 'string' ? panel.deliveryMode : 'safe'
          const modes = ['safe', 'quick', 'lite']
          return h(
            'div',
            { className: 'pfpop-modes', title: running ? tr(locale, 'mode.running') : undefined },
            h('span', { className: 'pfpop-modes-label' }, tr(locale, 'mode.label')),
            ...modes.map(mode =>
              h(
                'button',
                {
                  key: mode,
                  type: 'button',
                  className: `pfpop-mode${mode === current ? ' is-on' : ''}`,
                  title: tr(locale, `mode.${mode}Title`),
                  // 已经是这一档就别再发一次命令：那只会多一条无意义的输出。
                  disabled: running || mode === current,
                  onClick: () => act(`/flow-set 模式 ${mode}`),
                },
                tr(locale, `mode.${mode}`),
              ),
            ),
          )
        })(),

        blind
          ? h(
              'div',
              { className: 'pfpop-body' },
              h('p', { className: 'pfpop-p' }, tr(locale, 'popup.blind')),
              h('p', { className: 'pfpop-p pfpop-dim' }, tr(locale, 'popup.blindNote')),
            )
          : panel.inside === false && panel.projects.length === 0
            ? h(
                'div',
                { className: 'pfpop-body' },
                h(
                  'p',
                  { className: 'pfpop-p' },
                  typeof panel.willCreate === 'string'
                    ? tr(locale, 'popup.notInFlowWillCreate')
                    : tr(locale, 'popup.notInFlow'),
                ),
                /**
                 * 工作流到底在哪。
                 *
                 * 以前这里显示的是 `panel.rootPath`，也就是「当前会话目录」——
                 * 人在默认工作区（C 盘）打开时会写成「当前工作区：C:\…」，
                 * 看着就像工作流被建到 C 盘去了。用户当场就问「我的工作流不是在 D 盘吗」。
                 *
                 * 现在优先用宿主算出来的 wherePath（配置的 flowRoot 里真正装着
                 * .project-flow 的那一层），实在没有才退回会话目录。
                 */
                (() => {
                  const where =
                    typeof panel.wherePath === 'string' && panel.wherePath !== ''
                      ? panel.wherePath
                      : typeof panel.rootPath === 'string' && panel.rootPath !== ''
                        ? panel.rootPath
                        : undefined
                  if (where === undefined) return null
                  return h('p', { className: 'pfpop-p' }, tr(locale, 'popup.where', { path: where }))
                })(),
                typeof panel.willCreate === 'string'
                  ? h('p', { className: 'pfpop-p' }, tr(locale, 'popup.willCreate', { path: panel.willCreate }))
                  : typeof panel.wherePath === 'string' && panel.wherePath !== ''
                    ? h('p', { className: 'pfpop-p pfpop-dim' }, tr(locale, 'popup.switchHint'))
                    : null,
                h('p', { className: 'pfpop-p pfpop-dim' }, tr(locale, 'popup.usage')),
              )
            : h(
                'div',
                { className: 'pfpop-body' },
                // ── 顶部一条：版本 · 轮次 · 未闭环 · 耗时 · 花费 ──
                //
                // 一行把「这是哪个版本、跑到第几轮、还剩几件事、花了多久多少钱」
                // 说完。这五个数原来要翻三个地方：/flow-cost、QA_Report.md、state.json。
                h(
                  'div',
                  { className: 'pfsum' },
                  typeof panel.version === 'string' && panel.version !== ''
                    ? h('span', { className: 'pfsum-v' }, `v${panel.version}`)
                    : null,
                  h(
                    'span',
                    null,
                    target === undefined ? tr(locale, 'common.dash') : tr(locale, 'sum.round', { n: round }),
                  ),
                  target !== undefined && target.open > 0
                    ? h('span', { className: 'pfpop-open' }, `open ${target.open}`)
                    : null,
                  durationText(elapsed, locale) !== ''
                    ? h('span', { className: 'pfpop-dim' }, durationText(elapsed, locale))
                    : null,
                  Number.isFinite(spentCny) && spentCny > 0
                    ? h('span', { className: 'pfpop-dim' }, `¥${Number(spentCny).toFixed(2)}`)
                    : null,
                ),

                // ── 四列：阶段 / 状态 / 门禁 / 问题 ──
                //
                // 任务书原本要「阶段/状态/耗时·token/门禁」四列。耗时和 token 没法
                // 按阶拆——state 里只记了整轮的 startedAt/updatedAt 和总账，分阶的
                // 那笔数在 watchdog 内存里，跑完就没了。硬摊到每一行是编数字，
                // 所以把这两样挪到上面那条汇总里，这一列换成「这一阶卡了几条问题」。
                h(
                  'div',
                  { className: 'pfgrid' },
                  h('span', { className: 'pfgrid-h' }, tr(locale, 'grid.stage')),
                  h('span', { className: 'pfgrid-h' }, tr(locale, 'grid.state')),
                  h('span', { className: 'pfgrid-h' }, tr(locale, 'grid.gate')),
                  h('span', { className: 'pfgrid-h pfright' }, tr(locale, 'grid.issues')),
                  ...STAGES.flatMap(entry => {
                    const segState = segStateOf(entry, stage, target)
                    const issuesHere = entry.no === 4 && report.issues.length > 0 ? String(report.issues.length) : ''
                    return [
                      h('span', { key: `g-n-${entry.no}`, className: 'pfgrid-c' }, stageLabelOf(locale, entry)),
                      h(
                        'span',
                        { key: `g-s-${entry.no}`, className: `pfgrid-c is-${segState}` },
                        segLabelOf(locale, segState),
                      ),
                      h('span', { key: `g-t-${entry.no}`, className: 'pfgrid-c pfpop-dim' }, gateTextOf(locale, entry)),
                      h('span', { key: `g-i-${entry.no}`, className: 'pfgrid-c pfright' }, issuesHere),
                    ]
                  }),
                ),

                // ── 两个折叠块：问题清单、未过的命令 ──
                //
                // 只显示「还开着的」和「挂掉的」。过了的那些看完就忘，占地方。
                // 同时只允许开一个：两块都展开会比浮层本身还长。
                report.issues.length > 0
                  ? h(
                      'div',
                      { className: 'pffold' },
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'pffold-btn',
                          'aria-expanded': drawer === 'issues',
                          onClick: () => setDrawer(drawer === 'issues' ? null : 'issues'),
                        },
                        `${drawer === 'issues' ? '▾' : '▸'} ${tr(locale, 'fold.issues', { n: report.issues.length })}`,
                      ),
                      drawer === 'issues'
                        ? h(
                            'div',
                            { className: 'pfdrawer' },
                            ...report.issues.map((item, index) =>
                              h(
                                'div',
                                { key: `is-${item.id || index}`, className: 'pfissue' },
                                h('span', { className: 'pfsev' }, item.severity || tr(locale, 'common.dash')),
                                h('span', { className: 'pfissue-id' }, item.id || ''),
                                h(
                                  'span',
                                  { className: 'pfissue-claim', title: item.claim || '' },
                                  item.claim || tr(locale, 'issue.noClaim'),
                                ),
                              ),
                            ),
                            ...report.issues
                              .filter(item => typeof item.detect === 'string' && item.detect !== '')
                              .map((item, index) =>
                                h(
                                  'div',
                                  { key: `de-${item.id || index}`, className: 'pfdetect', title: item.detect },
                                  h('span', { className: 'pfissue-id' }, item.id || ''),
                                  h('span', null, item.detect),
                                ),
                              ),
                          )
                        : null,
                    )
                  : null,

                report.failed !== undefined && report.failed.length > 0
                  ? h(
                      'div',
                      { className: 'pffold' },
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'pffold-btn',
                          'aria-expanded': drawer === 'failed',
                          onClick: () => setDrawer(drawer === 'failed' ? null : 'failed'),
                        },
                        `${drawer === 'failed' ? '▾' : '▸'} ${tr(locale, 'fold.failed', { n: report.failed.length })}`,
                      ),
                      drawer === 'failed'
                        ? h(
                            'div',
                            { className: 'pfdrawer' },
                            ...report.failed.map((item, index) =>
                              h(
                                'div',
                                { key: `f-${index}`, className: 'pfdetect' },
                                h(
                                  'span',
                                  { className: 'pfexit' },
                                  item.exit === null ? tr(locale, 'common.dash') : String(item.exit),
                                ),
                                h('span', { className: 'pfissue-id' }, `#${item.req}`),
                                h('span', { title: item.cmd }, item.cmd || tr(locale, 'fail.noCmd')),
                              ),
                            ),
                          )
                        : null,
                    )
                  : null,

                // 四段全貌
                h(
                  'div',
                  { className: 'pftrack' },
                  STAGES.map(entry => {
                    const state = segStateOf(entry, stage, target)
                    const shown = stageLabelOf(locale, entry)
                    return h(
                      'span',
                      {
                        key: entry.no,
                        className: `pfseg is-${state}`,
                        title: tr(locale, 'seg.tip', {
                          no: entry.no,
                          label: shown,
                          state: segLabelOf(locale, state),
                        }),
                      },
                      h('span', { className: 'pfseg-label' }, shown),
                      h('span', { className: 'pfseg-state' }, segLabelOf(locale, state)),
                    )
                  }),
                ),

                h(
                  'div',
                  { className: 'pfpop-line' },
                  h('span', null, target === undefined ? tr(locale, 'line.noProject') : shortStatus(target, locale)),
                  target !== undefined && target.rework > 0
                    ? h(
                        'span',
                        { className: 'pfpop-dim' },
                        tr(locale, 'line.rework', { n: target.rework, max: target.maxRework }),
                      )
                    : null,
                  target !== undefined && target.open > 0
                    ? h('span', { className: 'pfpop-open' }, `open: ${target.open}`)
                    : null,
                  h('span', { className: 'pfpop-grow' }),
                  target !== undefined
                    ? h('span', { className: 'pfpop-dim' }, tr(locale, 'line.stages', { done: doneCount }))
                    : null,
                ),

                // 三阶模型
                h(
                  'div',
                  { className: 'pfpop-models' },
                  SWITCHABLE.map(no => {
                    const key = STAGES.find(entry => entry.no === no).key
                    const value = modelOf(key)
                    // 选项全部来自本机注册表。当前值如果不在表里（比如配置里写了个
                    // 已经卸载的模型），照样留在列表最前面，免得下拉显示成空白。
                    const seen = new Set()
                    const options = []
                    for (const group of catalog) {
                      for (const model of group.models) {
                        const item = `${group.id}/${model.id}`
                        if (seen.has(item)) continue
                        seen.add(item)
                        options.push({
                          value: item,
                          label: model.name === model.id ? model.id : `${model.name} · ${group.name}`,
                        })
                      }
                    }
                    if (value !== INHERIT && value !== UNKNOWN && seen.has(value) !== true) {
                      options.unshift({ value, label: tr(locale, 'model.current', { value }) })
                    }
                    // 一个都没检测到时，直接把这件事写在下拉里。
                    // 空下拉会让人以为界面坏了，而不是「这台机器上确实没有别的模型」。
                    if (catalog.length === 0) {
                      options.push({ value: '', label: tr(locale, 'model.none'), disabled: true })
                    }
                    return h(
                      'label',
                      { key, className: 'pfpop-model' },
                      h(
                        'span',
                        null,
                        stageLabelOf(
                          locale,
                          STAGES.find(entry => entry.no === no),
                        ),
                      ),
                      h(
                        'select',
                        {
                          value,
                          disabled: busy,
                          onChange: event => {
                            setRoute(no, key, event.target.value)
                          },
                        },
                        value === UNKNOWN ? h('option', { value: UNKNOWN }, tr(locale, 'model.unknown')) : null,
                        h('option', { value: INHERIT }, tr(locale, 'model.inherit')),
                        options.length === 0
                          ? h('option', { value: '', disabled: true }, tr(locale, 'model.none'))
                          : options.map(item =>
                              h(
                                'option',
                                {
                                  key: item.value,
                                  value: item.value,
                                  disabled: item.disabled === true,
                                },
                                item.label,
                              ),
                            ),
                      ),
                    )
                  }),
                ),

                // 命令：不用回输入框打斜杠了
                h(
                  'div',
                  { className: 'pfpop-cmds' },
                  COMMANDS.map(item =>
                    h(
                      'button',
                      {
                        key: item.line,
                        type: 'button',
                        className: 'pfcmd',
                        disabled: busy,
                        title: `${item.line} —— ${tr(locale, `cmd.${item.key}Title`)}`,
                        onClick: () => {
                          void act(item.line)
                        },
                      },
                      tr(locale, `cmd.${item.key}`),
                    ),
                  ),
                ),

                // 动作
                //
                // 停哪个：优先停「我自己开的那个」。
                // 以前一律用 running——两个项目同时跑时 running 取的是排在前面的那个，
                // 于是点自己这条状态栏的停止，停掉的可能是别人的项目。
                h(
                  'div',
                  { className: 'pfpop-foot' },
                  stoppable !== undefined
                    ? h(
                        'button',
                        {
                          type: 'button',
                          className: 'pfbtn is-stop',
                          disabled: busy,
                          onClick: () => {
                            void act(`/flow-stop ${stoppable.project}`)
                          },
                        },
                        busy ? tr(locale, 'action.stopping') : tr(locale, 'action.stop', { n: stoppable.stage }),
                      )
                    : resumable(target)
                      ? h(
                          'button',
                          {
                            type: 'button',
                            className: 'pfbtn',
                            disabled: busy,
                            onClick: () => {
                              void act(`/flow-continue ${target.project}`)
                            },
                          },
                          busy ? tr(locale, 'action.resuming') : tr(locale, 'action.resume', { n: target.stage }),
                        )
                      : h(
                          'button',
                          { type: 'button', className: 'pfbtn', disabled: true },
                          target === undefined ? tr(locale, 'action.noProject') : tr(locale, 'action.done'),
                        ),
                  h('span', { className: 'pfpop-grow' }),
                  h('span', { className: 'pfpop-dim' }, tr(locale, 'action.hint')),
                ),
              ),

        // 提示条只在「这里真能点东西」时才渲染。
        //
        // 工作模式没启用（不在工作流目录、也没有任何项目）时，浮层里只有
        // 一段说明，一个能点的按钮都没有——这种状态下冒出一条提示，
        // 用户既不知道它从哪来，也没法据此做任何事。干脆不渲染。
        // 这一条是硬保证：不管别处留下什么，这个状态都不会出现提示条。
        noticeTextOf(notice, locale) === '' || blind || (panel.inside === false && panel.projects.length === 0)
          ? null
          : h('div', { className: 'pfpop-notice' }, noticeTextOf(notice, locale)),
      )

      return h(
        React.Fragment,
        null,
        chip,
        createPortal === undefined ? panelBody : createPortal(panelBody, document.body),
      )
    }

    // 只用 currentColor 和系统色，不赌 --dsw-alias-* 的具体名字：
    // 名字改了最多难看，不会崩。浮层盖在内容上，必须有实底。
    const CSS = [
      // chip
      // 底纹一律透明：常驻的东西不该在标题栏里多出一块色块，
      // 和旁边「标准模式」「N 个子智能体」站在一起要像同一排。
      // 边框也留透明，只在鼠标移上去和展开时才现出来——需要时看得见，
      // 不需要时不占视觉。
      // 字体完全不自己定，整套继承下来：字族、字号、字重、行高、字距。
      // 它和「标准模式」「N 个子智能体」站在同一排，看起来必须是同一行字，
      // 而不是插进去的一个小控件。透明度也不压，否则比旁边的字淡一档。
      '.pfchip{display:inline-flex;align-items:center;gap:5px;height:20px;padding:0 2px;font-family:inherit;font-size:inherit;font-weight:inherit;font-style:inherit;line-height:inherit;letter-spacing:inherit;color:inherit;background:transparent;background-image:none;border:1px solid transparent;border-radius:6px;cursor:pointer;opacity:1;white-space:nowrap;max-width:15em;overflow:hidden;appearance:none;-webkit-appearance:none;box-shadow:none;outline:none;vertical-align:middle}',
      '.pfchip:hover{opacity:1;border-color:currentColor}',
      '.pfchip.is-open{opacity:1;border-color:currentColor;background:transparent}',
      '.pfchip.is-off{opacity:.7}',
      '.pfchip-mini{display:inline-flex;gap:1.5px;flex:0 0 auto}',
      '.pfchip-seg{display:inline-block;width:6px;height:8px;border-radius:1.5px;border:1px solid currentColor;opacity:.28}',
      '.pfchip-seg.is-done{opacity:.85}',
      '.pfchip-seg.is-active{opacity:1}',
      '.pfchip-seg.is-halted{opacity:.6}',
      '.pfchip-text{overflow:hidden;text-overflow:ellipsis}',
      '.pfchip-open{font-variant-numeric:tabular-nums;letter-spacing:.01em;opacity:.9;flex:0 0 auto}',

      // 浮层
      '.pfpop{z-index:9999;display:flex;flex-direction:column;gap:8px;padding:10px;font-size:12px;line-height:1.5;color:CanvasText;background:Canvas;border:1px solid rgba(128,128,128,.38);border-radius:10px;box-shadow:0 10px 30px rgba(0,0,0,.28)}',
      '.pfpop-head{display:flex;align-items:center;gap:8px}',
      '.pfpop-title{font-weight:600;flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.pfpop-x{font:inherit;font-size:14px;line-height:1;color:inherit;background:transparent;border:0;cursor:pointer;opacity:.6;padding:0 2px}',
      '.pfpop-x:hover{opacity:1}',
      // 语言切换键比关闭键长（「中文」两个字），需要一点横向余量，
      // 但视觉重量不能压过关闭键——它是次要动作。
      '.pfpop-lang{font:inherit;font-size:11px;letter-spacing:.02em;opacity:.55;padding:0 4px}',
      '.pfpop-lang:hover{opacity:1}',
      // 三档模式切换器。做成一行紧凑的分段控件，不用三个独立按钮：
      // 独立按钮在一行里会互相抢注意力，而这里要的是「当前是哪一档」。
      '.pfpop-modes{display:flex;align-items:center;gap:6px;font-size:11px}',
      '.pfpop-modes-label{opacity:.55;flex:0 0 auto}',
      '.pfpop-mode{font:inherit;font-size:11px;line-height:1;color:inherit;background:transparent;border:1px solid rgba(128,128,128,.34);border-radius:6px;padding:3px 8px;cursor:pointer;opacity:.7}',
      '.pfpop-mode:hover:not(:disabled){opacity:1;background:rgba(128,128,128,.12)}',
      '.pfpop-mode.is-on{opacity:1;font-weight:600;border-color:currentColor}',
      '.pfpop-mode:disabled{cursor:default;opacity:.42}',
      '.pfpop-mode.is-on:disabled{opacity:.75}',
      '.pfpop-body{display:flex;flex-direction:column;gap:8px}',
      '.pfpop-p{margin:0}',
      '.pfpop-dim{opacity:.6}',
      // 未闭环数是待办，不是装饰：给点重量，别和「返工 2/4」混成一片灰。
      '.pfpop-open{opacity:.95;font-variant-numeric:tabular-nums;letter-spacing:.01em}',
      '.pfpop-line{display:flex;align-items:center;gap:8px}',
      '.pfpop-grow{flex:1 1 auto}',

      // 四段全貌
      '.pftrack{display:flex;gap:3px;width:100%}',
      '.pfseg{position:relative;flex:1 1 0;min-width:0;display:flex;flex-direction:column;gap:1px;align-items:flex-start;padding:4px 6px;border:1px solid rgba(128,128,128,.38);border-radius:6px;font-size:10px;overflow:hidden}',
      '.pfseg::before{content:"";position:absolute;inset:0;background-color:currentColor;opacity:0}',
      '.pfseg.is-done::before{opacity:.16}',
      '.pfseg.is-active{border-color:currentColor;opacity:1;font-weight:600}',
      '.pfseg.is-active::before{opacity:.14;background-color:transparent;background-image:repeating-linear-gradient(115deg,currentColor 0 5px,transparent 5px 11px);background-size:22px 100%;animation:pfflow 1.1s linear infinite}',
      '.pfseg.is-halted::before{opacity:.07}',
      '.pfseg.is-idle{opacity:.45}',
      '.pfseg-label{position:relative;z-index:1}',
      '.pfseg-state{position:relative;z-index:1;opacity:.65;font-size:9px}',
      '@keyframes pfflow{from{background-position:0 0}to{background-position:22px 0}}',
      '@media (prefers-reduced-motion: reduce){.pfseg.is-active::before{animation:none}}',

      // 模型与动作
      '.pfpop-models{display:flex;flex-wrap:wrap;gap:6px}',
      '.pfpop-model{display:inline-flex;align-items:center;gap:4px;font-size:11px;opacity:.85}',
      '.pfpop-model select{font:inherit;font-size:11px;color:inherit;background:Canvas;border:1px solid rgba(128,128,128,.45);border-radius:5px;padding:1px 3px;max-width:10em}',
      '.pfpop-foot{display:flex;align-items:center;gap:8px;padding-top:2px;border-top:1px solid rgba(128,128,128,.22)}',
      '.pfbtn{font:inherit;font-size:11px;color:inherit;background:transparent;border:1px solid currentColor;border-radius:6px;padding:2px 10px;cursor:pointer;opacity:.9;white-space:nowrap}',
      '.pfbtn:hover:not(:disabled){opacity:1}',
      '.pfbtn:disabled{opacity:.35;cursor:default}',
      '.pfbtn.is-stop{border-color:rgba(128,128,128,.7)}',
      '.pfpop-cmds{display:flex;flex-wrap:wrap;gap:4px}',
      '.pfcmd{font:inherit;font-size:11px;color:inherit;background:transparent;border:1px solid rgba(128,128,128,.38);border-radius:6px;padding:1px 8px;cursor:pointer;opacity:.9;white-space:nowrap}',
      '.pfcmd:hover:not(:disabled){opacity:1;border-color:currentColor}',
      '.pfcmd:disabled{opacity:.35;cursor:default}',
      // 命令结果可能是多行，给一个能滚的框，不再切成一行省略号
      '.pfpop-notice{font-size:11px;opacity:.8;white-space:pre-wrap;max-height:110px;overflow:auto;word-break:break-word}',

      // ── 四列面板 ────────────────────────────────────────────
      // 顶部汇总一条：版本 / 轮次 / 未闭环 / 耗时 / 花费
      '.pfsum{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:11px;opacity:.9}',
      '.pfsum-v{font-weight:600}',
      // 阶段 / 状态 / 门禁 / 问题。第一列和最后一列定宽，中间一列吃掉余量。
      '.pfgrid{display:grid;grid-template-columns:46px minmax(0,1fr) minmax(0,1.1fr) 28px;gap:2px 6px;align-items:center;font-size:11px}',
      '.pfgrid-h{font-weight:600;opacity:.5;border-bottom:1px solid rgba(128,128,128,.25);padding-bottom:2px}',
      '.pfgrid-c{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:1px 0}',
      '.pfright{text-align:right}',
      '.pfgrid-c.is-active{font-weight:600}',
      '.pfgrid-c.is-halted{font-weight:600}',
      // 折叠块
      '.pffold{display:flex;flex-direction:column;gap:3px}',
      '.pffold-btn{font:inherit;font-size:11px;text-align:left;color:inherit;background:transparent;border:0;padding:0;cursor:pointer;opacity:.75}',
      '.pffold-btn:hover{opacity:1}',
      '.pfdrawer{display:flex;flex-direction:column;gap:3px;padding:5px 6px;border-radius:6px;background:rgba(128,128,128,.1);font-size:11px;max-height:148px;overflow:auto}',
      '.pfissue{display:grid;grid-template-columns:24px 40px minmax(0,1fr);gap:5px;align-items:baseline}',
      '.pfsev{font-weight:600;opacity:.85}',
      '.pfissue-id{opacity:.55;font-variant-numeric:tabular-nums}',
      '.pfissue-claim{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      // 检测命令可能很长，允许折行——这是要照着敲的东西，不能截断
      '.pfdetect{display:grid;grid-template-columns:34px 30px minmax(0,1fr);gap:5px;opacity:.8;word-break:break-all}',
      '.pfexit{font-variant-numeric:tabular-nums;opacity:.9}',
    ].join('\n')

    return {
      /*
       * 一个服务都不声明。
       *
       * 原来写的是 `inject: ['slots', 'remote']`。这个写法的代价不对称：
       * 名字只要有一个在这个构建里不存在，Cordis 就会一直等，`apply` 永远
       * 不被调用——不抛错、不进控制台、界面上什么都没有。排查的时候
       * 完全看不出是「等注入」还是「根本没加载」。
       *
       * 所以声明留空，服务在使用那一刻再去取（见下面的 pick）。取不到就
       * 明确说一句，而不是静默停住。
       */
      inject: [],
      apply(ctx) {
        // 第一件事就回连：apply 只要跑了，宿主立刻知道。
        // 这一枪比什么都重要——它把「没加载」和「加载了但没渲染」彻底分开。
        beacon('apply')

        // 顺手报一下这个上下文里到底有哪些服务。名字写错是静默故障，
        // 与其继续猜 'slots' / 'remote' 存不存在，不如让它自己说出来。
        const candidates = [
          'slots',
          'remote',
          'commands',
          'modules',
          'sessions',
          'locale',
          'renderer',
          'uiConversation',
          'resources',
        ]
        const have = candidates.filter(name => pick(ctx, name) !== undefined)
        beacon(`have-${have.join('_') === '' ? 'none' : have.join('_')}`)

        // 挂载。
        //
        // 探针一律打在动作**之前**。之前都打在之后，结果只要那一步把执行吞掉，
        // 日志里就什么都看不见——「没走到」和「走到了但没回来」分不出来。
        // 现在的规则：先报「我要做这一步」，再做。最后一笔是什么，就卡在哪一步。
        /**
         * 先走静默通道，走不通再退回命令服务。
         *
         * 命令服务每执行一次都会往会话日志里写 `command/run` 和 `command/done`，
         * 聊天界面把它们当消息渲染出来。面板上的「EN」「Lite」「停止」都是界面
         * 动作，连点几下对话里就多几条 `/flow-set · 已切到…`，把真正的对话挤掉。
         *
         * `/act` 那条路直接调命令定义自己的 handler，同样的实现、同样的返回值，
         * 只是不落日志。它只在「同源 + 这个会话的 agent 在 + 这条命令是本插件的」
         * 三条都成立时才应答；任何一条不成立都返回非 200，这里就退回命令服务——
         * 宁可多一条日志，也不能点了没反应。
         */
        const silentAct = async (sessionId, line) => {
          try {
            if (typeof fetch !== 'function') return undefined
            const res = await fetch('plugins/dsh-project-flow/act', {
              method: 'POST',
              cache: 'no-store',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ sid: sessionId, line }),
            })
            if (res.ok !== true) return undefined
            const body = await res.json()
            if (body?.ok !== true || body?.result === null || typeof body?.result !== 'object') return undefined
            return {
              ok: body.result.kind === 'success',
              error: body.result.kind === 'success' ? undefined : body.result.text,
              text: body.result.text,
            }
          } catch {
            return undefined
          }
        }

        const definitionOf = (name, index, files, commands) => ({
          name,
          id: `project-flow-bar-${index}`,
          order: 31 + index,
          inject: sessionId => ({
            sessionId,
            files,
            // 命令服务取不到时仍然给 undefined：状态栏据此说「未接上」。
            // 静默通道也依赖它（`/act` 要在宿主侧 `pfState.commands` 里找定义），
            // 所以两者是同一个前提，不能拿「函数存在」冒充「能执行」。
            runCommand:
              commands === undefined
                ? undefined
                : async line => {
                    const quiet = await silentAct(sessionId, line)
                    if (quiet !== undefined) return quiet
                    let result
                    try {
                      result = await commands.execute(sessionId, line, [])
                    } catch (error) {
                      // 真的调到宿主了，但那一趟抛了（handler 抛错、或被取消）。
                      return {
                        ok: false,
                        errorKey: 'err.execFailed',
                        errorVars: { message: error?.message ?? error },
                      }
                    }
                    if (result === undefined) {
                      // 语法没解析出来，或者这个会话里没有这条命令——这两种宿主都返回 undefined。
                      return { ok: false, errorKey: 'err.noSuch', errorVars: { line } }
                    }
                    const value = unwrapCommandValue(result)
                    if (value === undefined) {
                      // 认不出形状时把实际的键报出来，别再让人对着「未知原因」猜。
                      let shape = ''
                      try {
                        shape = Object.keys(result).join(',')
                      } catch {
                        shape = typeof result
                      }
                      return { ok: false, errorKey: 'err.shape', errorVars: { shape, line } }
                    }
                    return {
                      ok: value.kind === 'success',
                      error: value.kind === 'success' ? undefined : value.text,
                      text: value.text,
                    }
                  },
          }),
        })

        const register = slots => {
          // 服务上的属性访问会抛。
          //
          // Cordis 对没声明的服务做的是「访问即抛」，不是返回 undefined。
          // 而 `remote.workspaceFiles` / `remote.commands` 是 remote 服务上的
          // 子命名空间，取它们本身就受同一套限制。之前我把这两句写成普通读取，
          // 于是每一次都死在这里：apply 跑了、have 有了，然后什么痕迹都没有。
          const safe = fn => {
            try {
              return fn()
            } catch {
              return undefined
            }
          }
          const remote = safe(() => pick(ctx, 'remote'))
          // `remote.workspaceFiles` 是一个服务名，不是 `remote` 上的普通属性。
          // inject 为空的时候「访问属性」会被 Cordis 拒绝（访问即抛），
          // 但 `ctx.get('remote.workspaceFiles')` 能直接拿到它。
          // 之前只走属性那条路，于是 files 永远是 undefined，面板永远显示「未启用」——
          // 明明目录是对的、项目也在跑。
          const files = pick(ctx, 'remote.workspaceFiles') ?? safe(() => remote?.workspaceFiles)
          const commands = pick(ctx, 'remote.commands') ?? safe(() => remote?.commands)
          beacon(`svc-${files === undefined ? 'nofiles' : 'files'}-${commands === undefined ? 'nocmd' : 'cmd'}`)
          beacon(`register-is-${typeof slots?.register}`)
          let ok = 0

          for (const [index, name] of SLOT_CANDIDATES.entries()) {
            // 先直接 register。官方插件都套一层 slots.inject(name, () => register(...))，
            // 但 inject 是「等这个槽位声明出来」的机制，槽位本来就在时它不是必需的，
            // 而它也是最可疑的一步（它之前的日志有、之后的没有）。
            beacon(`try-direct-${index}`)
            try {
              slots.register(definitionOf(name, index, files, commands), FlowChip)
              ok += 1
              beacon(`direct-ok-${index}`)
              continue
            } catch {
              beacon(`direct-fail-${index}`)
            }

            beacon(`try-inject-${index}`)
            try {
              slots.inject(name, () => slots.register(definitionOf(name, index, files, commands), FlowChip))
              ok += 1
              beacon(`inject-ok-${index}`)
            } catch {
              beacon(`inject-fail-${index}`)
            }
          }

          beacon(`done-${ok}`)
          console.log(`[project-flow] 状态栏挂了 ${ok}/${SLOT_CANDIDATES.length} 个槽位`)
        }

        const slots = pick(ctx, 'slots')
        if (slots === undefined) {
          beacon('no-slots')
          return
        }
        beacon('have-slots-object')
        try {
          register(slots)
        } catch (error) {
          // 兜底：不管哪一步抛了，都要留下一句话，不能再一次无声中断
          beacon(
            `register-threw-${String(error?.message ?? error)
              .slice(0, 60)
              .replace(/[^\w\u4e00-\u9fa5]/gu, '_')}`,
          )
        }
      },
    }
  },
})
