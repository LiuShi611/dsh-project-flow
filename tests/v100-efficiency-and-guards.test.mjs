/**
 * v1.0.0 封版前全量运行修复（B1～B8）与效率升级（复核冻结 / 样式微瑕降级 / 时间预算体面收口）行为回归测试。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'pf-v100-home-'))
import { isCosmeticStyleIssue, mergeIssueRounds } from '../issues/issue.mjs'
import { runStage, stageDeadline } from '../runner/stage.mjs'
import { buildResumePlan } from '../workspace/resume.mjs'
import { CONFIG_DEFAULTS } from '../config/defaults.mjs'
import { configure } from '../config/settings.mjs'
import { createPipeline } from '../runner/pipeline.mjs'
import { createExecuteRun } from '../runner/tools/execute-run.mjs'
import { pfState } from '../state/registry.mjs'
import { WatchdogFault, FAULT } from '../watchdog.mjs'

function makeBaseCtx(startActivation) {
  return {
    subagents: { startActivation },
    get: () => undefined,
    on: () => () => {},
    logger: { info() {}, warn() {}, error() {} },
    root: {},
  }
}

// ── 1. B3 & B6：runStage 对 aborted 绝不重试；模型回退重新接 onAgent ──

test('B3：runStage 收到 stopReason=aborted 时绝不重试（retries=2 也只调一次）', async () => {
  let calls = 0
  const ctx = makeBaseCtx(async () => {
    calls += 1
    return {
      kind: 'local',
      handle: { agent: {} },
      result: Promise.resolve({ stopReason: 'aborted', output: [] }),
      dispose: async () => {},
    }
  })
  const out = await runStage(ctx, {
    provider: 'spawn',
    model: '',
    label: 'test-abort',
    prompt: 'hello',
    retries: 2,
    retryDelayMs: 10,
  })
  assert.equal(out.ok, false)
  assert.equal(out.stopReason, 'aborted')
  assert.equal(calls, 1, 'aborted 不得触发重试')
})

test('B6：模型启动报错回退到主对话模型时，必须为回退子会话重新绑定 onAgent', async () => {
  const seenAgents = []
  let calls = 0
  const agent1 = { id: 'a1', status: 'running' }
  const agent2 = { id: 'a2', status: 'running' }
  const ctx = makeBaseCtx(async spec => {
    calls += 1
    const agent = calls === 1 ? agent1 : agent2
    return {
      kind: 'local',
      handle: { agent },
      result: Promise.resolve(
        calls === 1
          ? { stopReason: 'error', output: [] }
          : { stopReason: 'completed', output: [{ type: 'text', text: 'ok' }] },
      ),
      dispose: async () => {},
    }
  })
  const out = await runStage(ctx, {
    provider: 'spawn',
    model: 'bad-model',
    label: 'test-fallback',
    prompt: 'hello',
    retries: 0,
    onAgent: a => seenAgents.push(a?.id),
    onAgentReset: () => seenAgents.push('reset'),
  })
  assert.equal(out.ok, true)
  assert.equal(calls, 2)
  assert.deepEqual(seenAgents, ['a1', 'reset', 'a2', 'reset'], '回退子会话也必须绑定 onAgent 并在结束时 reset')
})

// ── 2. B8：stageDeadline 硬墙钟兜底（即使 isBusy 持续为 true 也会超时）──

test('B8：stageDeadline 的 hardTimeoutMs 在 isBusy=true 时仍按墙钟到期', async () => {
  const dl = stageDeadline(undefined, 0, { isBusy: () => true, hardTimeoutMs: 350 })
  try {
    assert.equal(dl.timedOut(), false)
    await new Promise(r => setTimeout(r, 700))
    assert.equal(dl.timedOut(), true, 'hardTimeoutMs 必须在工具持续忙碌时也能到期')
    assert.equal(dl.timedOutHard(), true)
    assert.equal(dl.signal.aborted, true)
  } finally {
    dl.dispose()
  }
})

// ── 3. B7：buildResumePlan 恢复 batches、completedBatchIds、constraints ──

test('B7：buildResumePlan 完整恢复 batches、completedBatchIds 与 constraints', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-v100-resume-'))
  try {
    const pdir = join(dir, '.project-flow', 'demo')
    await mkdir(pdir, { recursive: true })
    await writeFile(join(pdir, 'Plan.md'), '# 规划\n\n## 施工任务书\n\n实现模块 A 与 B\n', 'utf8')
    const batches = [
      { id: 1, files: ['a.js'], verify: 'node -v' },
      { id: 2, files: ['b.js'], verify: 'node -v' },
    ]
    await writeFile(
      join(pdir, 'state.json'),
      JSON.stringify({
        project: 'demo',
        stage: 3,
        status: 'blocked',
        intent: '做一个演示',
        requirements: ['完成 A 和 B'],
        constraints: '不得新增第三方依赖',
        batches,
        completedBatchIds: [1],
      }),
      'utf8',
    )
    const plan = await buildResumePlan(dir, 'demo', CONFIG_DEFAULTS)
    assert.equal(plan.kind, 'plan')
    assert.equal(plan.options.constraints, '不得新增第三方依赖')
    assert.deepEqual(plan.options.seed.batches, batches)
    assert.deepEqual(plan.options.seed.completedBatchIds, [1])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ── 4. B4 & B5：executeRun 抢锁失败不泄漏 panelStops；熔断落盘真实 stage ──

test('B4：executeRun 抢锁失败时不残留 pfState.panelStops', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-v100-lock-'))
  try {
    const pdir = join(dir, '.project-flow', 'locked-proj')
    await mkdir(pdir, { recursive: true })
    await writeFile(
      join(pdir, 'run.lock'),
      JSON.stringify({
        pid: process.pid,
        project: 'locked-proj',
        startedAt: new Date().toISOString(),
        heartbeatAt: new Date().toISOString(),
      }),
      'utf8',
    )
    const execRun = createExecuteRun(makeBaseCtx(), {
      priceTableNow: () => '',
      runPipeline: async () => ({ outcome: 'passed' }),
    })
    await assert.rejects(
      () => execRun({ cwd: dir, project: 'locked-proj', intent: 'x', requirements: ['y'] }),
      /另一个实例在跑/u,
    )
    assert.equal(pfState.panelStops.has('locked-proj'), false, '抢锁失败绝不能在 panelStops 留下幽灵条目')
  } finally {
    pfState.panelStops.delete('locked-proj')
    await rm(dir, { recursive: true, force: true })
  }
})

test('B5：executeRun 在第 4 阶触发 WatchdogFault 时，保留真实 stage=4 而非写死 stage=3', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-v100-wdstage-'))
  try {
    const pdir = join(dir, '.project-flow', 'qa-fault')
    await mkdir(pdir, { recursive: true })
    await writeFile(
      join(pdir, 'state.json'),
      JSON.stringify({ project: 'qa-fault', stage: 4, status: 'checking', rework: 1 }),
      'utf8',
    )
    configure({ watchdogEnabled: false })
    const execRun = createExecuteRun(makeBaseCtx(), {
      priceTableNow: () => '',
      runPipeline: async () => {
        throw new WatchdogFault(FAULT.SILENT, '质检阶段静默熔断')
      },
    })
    const res = await execRun({ cwd: dir, project: 'qa-fault', intent: 'x', requirements: ['y'] })
    assert.equal(res.outcome, 'stopped')
    assert.equal(res.stage, 4, '应保留磁盘上的 stage=4，而非硬编码为 3')
    const saved = JSON.parse(await readFile(join(pdir, 'state.json'), 'utf8'))
    assert.equal(saved.stage, 4)
  } finally {
    configure(CONFIG_DEFAULTS)
    await rm(dir, { recursive: true, force: true })
  }
})

// ── 5. 效率核心：复核冻结（freezeNewNonP0）与视觉微瑕降级（demoteCosmeticP1） ──

test('效率1：复核冻结只放行已有 open 与新 P0，新发现的 P1 自动降级为 P2/deferred', () => {
  const prev = [
    {
      id: 'Q-001',
      severity: 'P1',
      location: 'p8.png',
      claim: '馆藏条被白面板遮挡',
      detect: 'python check_p8.py',
      pass: '馆名完整可读',
      status: 'open',
    },
  ]
  const incoming = [
    {
      id: 'Q-001',
      severity: 'P1',
      location: 'p8.png',
      claim: '馆藏条被白面板遮挡',
      detect: 'python check_p8.py',
      pass: '馆名完整可读',
      resolved: true,
    },
    {
      severity: 'P1',
      location: 'p21.png',
      claim: '封底页纯纸色占比 95%，超过 78% 上限',
      detect: 'python check_p21.py',
      pass: '纯纸色 <= 78%',
      resolved: false,
    },
    {
      severity: 'P0',
      location: 'output.pptx',
      claim: 'PPT 文件损坏打不开',
      detect: 'python check_pptx.py',
      pass: '可正常打开',
      resolved: false,
    },
  ]
  const ledger = mergeIssueRounds(prev, incoming, 'diff --git a/p8.png b/p8.png', { freezeNewNonP0: true })
  assert.equal(ledger.frozenToP2.length, 1, '复核轮新增的 P1 应被冻结降级为 P2')
  assert.equal(ledger.frozenToP2[0].severity, 'P2')
  assert.equal(ledger.frozenToP2[0].status, 'deferred')
  assert.equal(ledger.openCount, 1, '只有新发现的 P0 仍保持 open 阻断')
  assert.equal(ledger.openP0, 1)
})

test('效率2：isCosmeticStyleIssue 精准区分纯样式微瑕与视觉硬伤', () => {
  assert.equal(
    isCosmeticStyleIssue({
      severity: 'P1',
      claim: '赤陶色装饰横线出现 4 次，超出火焰语义范围',
      pass: '装饰横线改墨色',
    }),
    true,
    '纯装饰色口味应识别为样式微瑕',
  )
  assert.equal(
    isCosmeticStyleIssue({
      severity: 'P1',
      claim: '标题行高 1.35 不在 1.2-1.3 之间，字重引入了 600',
      pass: 'line-height 改 1.25',
    }),
    true,
    '行高差 0.1 / 字重档数应识别为样式微瑕',
  )
  assert.equal(
    isCosmeticStyleIssue({
      severity: 'P1',
      claim: 'P12 馆藏条第三行文字溢出条外不可读',
      pass: '无文字溢出',
    }),
    false,
    '文字溢出不可读是硬伤，绝不可降级',
  )
  assert.equal(
    isCosmeticStyleIssue({
      severity: 'P1',
      claim: 'P8 馆藏条被剖面图遮挡盖住',
      pass: '不被遮挡',
    }),
    false,
    '遮挡盖住是硬伤，绝不可降级',
  )
  assert.equal(
    isCosmeticStyleIssue({
      severity: 'P0',
      claim: '行高错误且文件损坏',
      pass: '可打开',
    }),
    false,
    'P0 绝不可降级',
  )
})

// ── 6. B2 + 效率端到端：带图失败只试 1 次；视觉微瑕 P1 不打回返工；时间预算体面收口 ──

test('B2 端到端：runQaStage 带图请求失败不重试三次，直接降级纯文本一次成功', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-v100-qa-img-'))
  try {
    await mkdir(join(dir, 'preview'), { recursive: true })
    // 放一张最小合法 PNG 让预览扫描器拾取
    const png1x1 = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64',
    )
    await writeFile(join(dir, 'preview', 'page_01.png'), png1x1)

    let qaImageCalls = 0
    let qaPlainCalls = 0
    const ctx = makeBaseCtx(async spec => {
      const label = spec.label ?? ''
      const hasImage = Array.isArray(spec.prompt) && spec.prompt.some(p => p?.type === 'image')
      if (label.includes('规划')) {
        return {
          kind: 'local',
          handle: {},
          result: Promise.resolve({
            stopReason: 'completed',
            output: [{ type: 'text', text: '```json\n{"plan":"ok","buildTicket":"do it","files":["a.txt"]}\n```' }],
          }),
          dispose: async () => {},
        }
      }
      if (label.includes('实施')) {
        await writeFile(join(dir, 'a.txt'), 'done\n', 'utf8')
        return {
          kind: 'local',
          handle: {},
          result: Promise.resolve({
            stopReason: 'completed',
            output: [{ type: 'text', text: '```json\n{"summary":"done","files":["a.txt"]}\n```' }],
          }),
          dispose: async () => {},
        }
      }
      if (!label.includes('质检')) {
        return {
          kind: 'local',
          handle: {},
          result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: '[]' }] }),
          dispose: async () => {},
        }
      }
      if (hasImage) {
        qaImageCalls += 1
        return {
          kind: 'local',
          handle: {},
          result: Promise.resolve({ stopReason: 'error', diagnostic: 'multimodal not supported', output: [] }),
          dispose: async () => {},
        }
      }
      qaPlainCalls += 1
      return {
        kind: 'local',
        handle: {},
        result: Promise.resolve({
          stopReason: 'completed',
          output: [{ type: 'text', text: '```json\n{"verdict":"PASS","issues":[],"reasons":["ok"]}\n```' }],
        }),
        dispose: async () => {},
      }
    })

    const { runPipeline } = createPipeline(ctx)
    const result = await runPipeline({
      cwd: dir,
      project: 'img-fallback',
      intent: '制作一页 PPT 演示稿',
      requirements: ['生成 a.txt\n  check: node -v'],
      settings: {
        ...CONFIG_DEFAULTS,
        snapshotEnabled: false,
        watchdogEnabled: false,
        maxStageRetries: 2,
        aesthetic: 'auto',
        aestheticImages: true,
        testCommand: '',
      },
    })
    assert.equal(qaImageCalls, 1, '带图请求失败必须只尝试 1 次（retries: 0），不能撞墙 3 次')
    assert.equal(qaPlainCalls, 1, '降级纯文本一次成功')
    assert.equal(result.outcome, 'passed')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('效率端到端：balanced 模式下纯排版微瑕 P1 自动降级为 P2 直接通过，零返工', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-v100-cosmetic-'))
  try {
    let buildCalls = 0
    const ctx = makeBaseCtx(async spec => {
      const label = spec.label ?? ''
      if (label.includes('规划')) {
        return {
          kind: 'local',
          handle: {},
          result: Promise.resolve({
            stopReason: 'completed',
            output: [
              { type: 'text', text: '```json\n{"plan":"ok","buildTicket":"make ppt","files":["slide.html"]}\n```' },
            ],
          }),
          dispose: async () => {},
        }
      }
      if (label.includes('实施')) {
        buildCalls += 1
        await writeFile(join(dir, 'slide.html'), '<h1>Slide</h1>\n', 'utf8')
        return {
          kind: 'local',
          handle: {},
          result: Promise.resolve({
            stopReason: 'completed',
            output: [{ type: 'text', text: '```json\n{"summary":"done","files":["slide.html"]}\n```' }],
          }),
          dispose: async () => {},
        }
      }
      if (!label.includes('质检')) {
        return {
          kind: 'local',
          handle: {},
          result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: '[]' }] }),
          dispose: async () => {},
        }
      }
      return {
        kind: 'local',
        handle: {},
        result: Promise.resolve({
          stopReason: 'completed',
          output: [
            {
              type: 'text',
              text:
                '```json\n' +
                JSON.stringify({
                  verdict: 'FAIL',
                  issues: [
                    {
                      severity: 'P1',
                      location: 'slide.html:1',
                      claim: '封底页纯纸色占比 95%，且标题行高 1.35 不在 1.2-1.3 之间',
                      evidence: '实测纯纸色 95%',
                      detect: 'node -v',
                      pass: '纯纸色 <= 78%',
                      resolved: false,
                    },
                  ],
                  reasons: ['纯排版微瑕'],
                }) +
                '\n```',
            },
          ],
        }),
        dispose: async () => {},
      }
    })

    const { runPipeline } = createPipeline(ctx)
    const result = await runPipeline({
      cwd: dir,
      project: 'ppt-balanced',
      intent: '制作一套 PPT 演示课件',
      requirements: ['产出 slide.html 并保证脚本可执行\n  check: node -v'],
      settings: {
        ...CONFIG_DEFAULTS,
        snapshotEnabled: false,
        watchdogEnabled: false,
        reworkPolicy: 'balanced',
        aesthetic: 'auto',
        aestheticImages: false,
        testCommand: '',
      },
    })
    assert.equal(buildCalls, 1, '纯排版微瑕在 balanced 模式下不得触发返工')
    assert.equal(result.rework, 0)
    assert.equal(result.outcome, 'passed')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ── 4. 时间预算闸：到点且硬判据过、无未闭环 P0 时体面收口，不继续内耗 ──

test('效率3：maxTotalMinutes 到点后体面收口，剩余 P1 降级为可接受风险', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-v100-budget-'))
  try {
    let buildCalls = 0
    const ctx = makeBaseCtx(async spec => {
      const label = spec.label ?? ''
      if (label.includes('规划')) {
        return {
          kind: 'local',
          handle: {},
          result: Promise.resolve({
            stopReason: 'completed',
            output: [{ type: 'text', text: '```json\n{"plan":"ok","buildTicket":"do","files":["a.txt"]}\n```' }],
          }),
          dispose: async () => {},
        }
      }
      if (label.includes('实施')) {
        buildCalls += 1
        await writeFile(join(dir, 'a.txt'), `v${buildCalls}\n`, 'utf8')
        return {
          kind: 'local',
          handle: {},
          result: Promise.resolve({
            stopReason: 'completed',
            output: [{ type: 'text', text: '```json\n{"summary":"done","files":["a.txt"]}\n```' }],
          }),
          dispose: async () => {},
        }
      }
      if (!label.includes('质检')) {
        return {
          kind: 'local',
          handle: {},
          result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: '[]' }] }),
          dispose: async () => {},
        }
      }
      // 质检永远 FAIL，带一条真能跑红的 P1（不是 P0），逼它进返工分支
      return {
        kind: 'local',
        handle: {},
        result: Promise.resolve({
          stopReason: 'completed',
          output: [
            {
              type: 'text',
              text:
                '```json\n' +
                JSON.stringify({
                  verdict: 'FAIL',
                  reasons: ['Q-001 没闭环'],
                  acceptable_risks: [],
                  issues: [
                    {
                      severity: 'P1',
                      location: 'a.txt:1',
                      claim: '内容不对',
                      evidence: '现场如述',
                      detect: `${JSON.stringify(process.execPath)} -e "process.exit(1)"`,
                      pass: '内容改对',
                    },
                  ],
                }) +
                '\n```',
            },
          ],
        }),
        dispose: async () => {},
      }
    })

    const { runPipeline } = createPipeline(ctx)
    const result = await runPipeline({
      cwd: dir,
      project: 'budget-probe',
      intent: '验时间预算闸',
      requirements: ['生成 a.txt\n  check: node -v'],
      settings: {
        ...CONFIG_DEFAULTS,
        snapshotEnabled: false,
        watchdogEnabled: false,
        maxStageRetries: 0,
        maxRework: 3,
        aesthetic: 'off',
        testCommand: '',
        // 预算给到极小：任何一轮都必然超
        maxTotalMinutes: 0.0001,
        maxReworkTimeRatio: 0,
      },
    })
    assert.equal(result.timeBudgetReached, true, 'maxTotalMinutes 到点必须置 timeBudgetReached')
    assert.equal(result.outcome, 'passed', '硬判据过 + 无 P0 时应体面收口而不是停机')
    assert.equal(result.rework, 0, '预算闸必须在进入下一轮返工之前拦住')
    assert.equal(buildCalls, 1, '不得再起第二个实施子会话')
    assert.match(String(result.verdict ?? ''), /时间预算收口/u, '结论里要写清是按时间预算收口的')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('效率4：maxTotalMinutes=0 表示不限，不会误触发预算收口', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-v100-budget-off-'))
  try {
    let buildCalls = 0
    const ctx = makeBaseCtx(async spec => {
      const label = spec.label ?? ''
      if (label.includes('规划')) {
        return {
          kind: 'local',
          handle: {},
          result: Promise.resolve({
            stopReason: 'completed',
            output: [{ type: 'text', text: '```json\n{"plan":"ok","buildTicket":"do","files":["a.txt"]}\n```' }],
          }),
          dispose: async () => {},
        }
      }
      if (label.includes('实施')) {
        buildCalls += 1
        await writeFile(join(dir, 'a.txt'), `v${buildCalls}\n`, 'utf8')
        return {
          kind: 'local',
          handle: {},
          result: Promise.resolve({
            stopReason: 'completed',
            output: [{ type: 'text', text: '```json\n{"summary":"done","files":["a.txt"]}\n```' }],
          }),
          dispose: async () => {},
        }
      }
      if (!label.includes('质检')) {
        return {
          kind: 'local',
          handle: {},
          result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: '[]' }] }),
          dispose: async () => {},
        }
      }
      return {
        kind: 'local',
        handle: {},
        result: Promise.resolve({
          stopReason: 'completed',
          output: [
            {
              type: 'text',
              text:
                '```json\n' +
                JSON.stringify({
                  verdict: 'FAIL',
                  reasons: ['Q-001 没闭环'],
                  acceptable_risks: [],
                  issues: [
                    {
                      severity: 'P1',
                      location: 'a.txt:1',
                      claim: '内容不对',
                      evidence: '现场如述',
                      detect: `${JSON.stringify(process.execPath)} -e "process.exit(1)"`,
                      pass: '内容改对',
                    },
                  ],
                }) +
                '\n```',
            },
          ],
        }),
        dispose: async () => {},
      }
    })

    const { runPipeline } = createPipeline(ctx)
    const result = await runPipeline({
      cwd: dir,
      project: 'budget-off',
      intent: '验预算关闭',
      requirements: ['生成 a.txt\n  check: node -v'],
      settings: {
        ...CONFIG_DEFAULTS,
        snapshotEnabled: false,
        watchdogEnabled: false,
        maxStageRetries: 0,
        maxRework: 1,
        aesthetic: 'off',
        testCommand: '',
        // 0 = 不限：即便跑得很快也不该按预算收口
        maxTotalMinutes: 0,
        maxReworkTimeRatio: 0,
      },
    })
    assert.notEqual(result.timeBudgetReached, true, 'maxTotalMinutes=0 时不得按时间预算收口')
    assert.equal(buildCalls, 2, '预算关掉时应照常返工一次')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
