/**
 * 审美采集跑一遍真流水：采回来的东西到底进没进库、战绩到底记没记。
 *
 * `aesthetic.test.mjs` 验的是纯函数（归一、配额、锚点过滤）。这一套验另一件事：
 * **流水真的照那些判断走了吗**——采集结果被拒的时候库是不是真的没长，
 * 没看图的轮次是不是真的没给骨架加分。
 *
 * 三个场景：
 *
 *   1. 采集自述「无联网」→ 一条都不入库，日志说清为什么。
 *   2. 采回的条目没有 http(s) 来源 → 那一条被拒，其余的照收。
 *   3. 中文 carrier + 真来源 → 入库且载体归一成 `ppt`，按 `['ppt']` 挑得出来。
 *   4. 没有预览图 → 这一轮不给骨架记战绩，日志写明「不计战绩」。
 *   5. 有预览图 → 战绩正常记（`used` 涨到 1），证明第 4 条不是永久关闭。
 *
 * 用假宿主跑真实四阶。子会话是回放的，库文件、日志、state.json 都是真的。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { LIVE_DIR } from './paths.mjs'

// 库是跨项目共享的，所以每个场景单独一个 DSH_HOME。共用一个的话，前一条场景
// 攒下的条目会进后一条的候选池，`used` 又是累加的——断言会随执行顺序飘。
// `libraryPath()` 在调用时读 process.env，所以每次进 runFlow 现设一次就够。
let currentHome = ''

const mod = await import(pathToFileURL(join(LIVE_DIR, 'index.js')).href + `?t=${Date.now()}`)

const wrap = obj => ['```json', JSON.stringify(obj), '```'].join('\n')
const PASS_CHECK = [{ req: 1, check: 'git --version', checkExit: 0 }]

// 1x1 透明 PNG。质检读图只看扩展名，但给真字节更接近真实情况。
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

const BLINDSPOTS = {
  permissions: '只动这个临时目录里那个源文件，不碰工作区以外任何路径',
  concurrency: '单人单次运行，同一时刻只有一个流水在跑，不会撞车',
  edge_cases: '任何一阶失败就停在原地交人，不自动重试下一轮',
  stack: '仓库里只有纯文本文件，不加任何依赖也不需要编译',
  data_flow: '读源文件原内容，追加一行写回去，不经过第三方存储',
}

/**
 * 起一次完整流水。
 *
 * `search` 决定采集段回什么（`null` 表示这一阶失败），`preview` 决定要不要
 * 在开工前往 cwd/preview 里放一张图。
 */
async function runFlow({ search, preview = false, libraryBefore }) {
  const base = join(tmpdir(), '工作流')
  const dir = await mkdtemp(join(base, 'pf-aesflow-'))
  await writeFile(join(dir, 'src.txt'), 'old\n', 'utf8')
  if (preview) {
    await mkdir(join(dir, 'preview'), { recursive: true })
    await writeFile(join(dir, 'preview', 'p01.png'), TINY_PNG)
  }

  const home = await mkdtemp(join(tmpdir(), 'pf-aesflow-home-'))
  currentHome = home
  process.env.DSH_HOME = home
  const libraryFile = join(home, 'project-flow', 'aesthetic-library.json')
  if (libraryBefore !== undefined) {
    await mkdir(join(home, 'project-flow'), { recursive: true })
    await writeFile(libraryFile, `${JSON.stringify(libraryBefore, null, 2)}\n`, 'utf8')
  }

  const calls = []
  const tools = new Map()
  const effects = []
  const ctx = {
    subagents: {
      startActivation(options) {
        const label = String(options.label ?? '')
        calls.push(label)
        // `result` 必须**是**一个 promise，不是返回 promise 的函数。
        if (label.includes('审美采集')) {
          if (search === null) {
            return {
              result: Promise.resolve({ stopReason: 'error', diagnostic: '没有联网工具' }),
              dispose: async () => {},
            }
          }
          return {
            result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: wrap(search) }] }),
            dispose: async () => {},
          }
        }
        if (label.includes('规划')) {
          return {
            result: Promise.resolve({
              stopReason: 'completed',
              output: [
                {
                  type: 'text',
                  text: wrap({ plan: '改一行', buildTicket: '在 src.txt 末尾加一行', files: ['src.txt'] }),
                },
              ],
            }),
            dispose: async () => {},
          }
        }
        if (label.includes('实施')) {
          return {
            result: (async () => {
              await writeFile(join(dir, 'src.txt'), 'old\nnew\n', 'utf8')
              return {
                stopReason: 'completed',
                output: [{ type: 'text', text: wrap({ summary: '加了一行', files: ['src.txt'] }) }],
              }
            })(),
            dispose: async () => {},
          }
        }
        return {
          result: Promise.resolve({
            stopReason: 'completed',
            output: [{ type: 'text', text: wrap({ verdict: 'PASS', reasons: [], acceptable_risks: [] }) }],
          }),
          dispose: async () => {},
        }
      },
    },
    tools: {
      register(tool) {
        tools.set(tool.name, tool)
        return () => tools.delete(tool.name)
      },
    },
    systemPrompt: { section: () => () => {}, getSectionOrder: () => 2800 },
    effect: fn => effects.push(fn),
    inject: (_names, fn) => fn({ get: () => undefined, effect: () => {} }),
    get: () => undefined,
    on: () => () => {},
    logger: { info() {}, warn() {}, error() {} },
    root: {},
  }
  mod.apply(ctx, { testCommand: '', testTimeoutMs: 30000, snapshotEnabled: false, watchdogEnabled: false })
  for (const fn of effects) fn()

  const value = await tools.get('project_run').execute(
    {
      project: 'aes-demo',
      // 这句必须命中 ppt 载体，否则整轮审美根本不开，采集段也不跑。
      intent: '做一份 12 页的 PPT',
      requirements: ['src.txt 里多一行'],
      checks: PASS_CHECK,
      intentConfidence: 96,
      questionsAsked: 2,
      blindspots: BLINDSPOTS,
      assumptions: [],
    },
    { agent: { session: { header: { cwd: dir } } }, signal: undefined },
  )
  // logLine 写 run.log；Execution_Log.md 是产物，两回事。
  const log = await readFile(join(dir, '.project-flow', 'aes-demo', 'run.log'), 'utf8').catch(() => '')
  const library = existsSync(libraryFile) ? JSON.parse(await readFile(libraryFile, 'utf8')) : { patterns: [] }
  return { dir, value, calls, log, library }
}

const cleanup = async run => {
  await rm(run.dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }).catch(() => {})
  if (currentHome !== '') {
    await rm(currentHome, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }).catch(() => {})
    currentHome = ''
  }
}

/** 库里有没有这条（按名字找，指纹是内部实现细节）。 */
const hasNamed = (library, name) => (library.patterns ?? []).some(pattern => pattern.name === name)

test(
  '★ 采集自述「无联网」：一条都不入库，日志说清为什么',
  async () => {
    // 自产自销的入口就在这里：允许「凭经验写」的话，模型自己的套路会被
    // 当成「从优秀案例抽出来的骨架」，之后一直被优先推荐。
    const run = await runFlow({
      search: {
        patterns: [
          {
            carrier: 'ppt',
            name: '编的骨架',
            structure: '标题居中，三个要点横排，四边等距留白，最安全的那种分法',
            source: 'https://www.behance.net/made-up',
          },
        ],
        notes: '无联网工具，凭经验',
      },
    })
    try {
      assert.ok(
        run.calls.some(label => label.includes('审美采集')),
        `采集段根本没跑：${run.calls.join(' / ')}`,
      )
      assert.equal(hasNamed(run.library, '编的骨架'), false, '自述没联网的条目却入库了')
      assert.match(run.log, /条未入库——采集自述未联网/u, `日志没说清为什么拒：\n${run.log.slice(-600)}`)
    } finally {
      await cleanup(run)
    }
  },
  { timeout: 120000 },
)

test(
  '★ 没写 http(s) 来源的条目被拒，写了的照收',
  async () => {
    const run = await runFlow({
      search: {
        patterns: [
          { carrier: 'ppt', name: '没来源的', structure: '标题压在整幅图上，右下角一行小字注解，其余留白' },
          {
            carrier: 'ppt',
            name: '有来源的',
            structure: '标题占左侧三分之一，右侧等分三栏放并列数据或三组对照',
            source: 'https://www.behance.net/real-case',
          },
        ],
        notes: '在某个设计站翻了三页，取了两条',
      },
    })
    try {
      assert.equal(hasNamed(run.library, '没来源的'), false, '缺来源的条目入库了')
      assert.equal(hasNamed(run.library, '有来源的'), true, '有来源的条目没入库')
      assert.match(run.log, /条目没写可核的 http\(s\) 来源/u, `日志没说清为什么拒：\n${run.log.slice(-600)}`)
    } finally {
      await cleanup(run)
    }
  },
  { timeout: 120000 },
)

test(
  '★ 中文 carrier 采回来也能入库，且归一成 ppt',
  async () => {
    // 「采得进、抽得出」这条链路的真流水版本：修之前这些条目会原样存盘，
    // 之后按 ['ppt'] 挑永远挑不到，等于白采。
    const run = await runFlow({
      search: {
        patterns: [
          {
            carrier: 'PPT / 演示文稿',
            name: '压边大字',
            structure: '一句话的字号占版面宽度三分之二，出处单独靠右下角，其余全空',
            source: 'https://www.behance.net/quotes',
            visualCues: { contrast: '正文字号只有注释的 4 倍', breakRule: '标题压出页边' },
          },
        ],
        notes: '在作品集里翻到的一条',
      },
    })
    try {
      const stored = (run.library.patterns ?? []).find(pattern => pattern.name === '压边大字')
      assert.ok(stored !== undefined, `条目没入库：${JSON.stringify((run.library.patterns ?? []).map(p => p.name))}`)
      assert.equal(stored.carrier, 'ppt', `载体没归一，还是「${stored.carrier}」`)
      // 锚点要跟着入库，否则调研回来的数字在渲染那一步就丢了。
      assert.equal(stored.visualCues?.contrast, '正文字号只有注释的 4 倍', '锚点没入库')
      // 采到的骨架要真的进这次的任务书，不然采了也没用。
      assert.ok(run.calls.filter(label => label.includes('规划')).length === 1, `规划段没跑：${run.calls.join(' / ')}`)
      assert.match(run.log, /新增 1 条骨架/u, `日志没记新增：\n${run.log.slice(-600)}`)
    } finally {
      await cleanup(run)
    }
  },
  { timeout: 120000 },
)

test(
  '★ 没有预览图的轮次不给骨架记战绩',
  async () => {
    // 功能 PASS 不等于版式好看。没看图的轮次如果照样加分，
    // 库里分最高的会永远是「最安全、最像模板」的那几条。
    const run = await runFlow({
      preview: false,
      search: {
        patterns: [
          {
            carrier: 'ppt',
            name: '待验骨架',
            structure: '标题压在整幅铺满的图上，右下角一行小字注解，其余全部留白',
            source: 'https://www.behance.net/a',
          },
        ],
        notes: '搜到了',
      },
    })
    try {
      const stored = (run.library.patterns ?? []).find(pattern => pattern.name === '待验骨架')
      assert.ok(stored !== undefined, '条目没入库')
      assert.equal(stored.used ?? 0, 0, `没看图却记了战绩：used=${stored.used}\n日志：\n${run.log.slice(-1200)}`)
      assert.match(run.log, /这一轮没核审美/u, `日志没说不计战绩：\n${run.log.slice(-800)}`)
    } finally {
      await cleanup(run)
    }
  },
  { timeout: 120000 },
)

test(
  '有预览图时战绩照记——上面那条不是永久关闭',
  async () => {
    // 反向对照。只有「不给记」这条成立、而「该记的时候记」不成立，
    // 那说明闸门焊死了，库从此不会学任何东西。
    const run = await runFlow({
      preview: true,
      search: {
        patterns: [
          {
            carrier: 'ppt',
            name: '看图验过',
            // 措辞必须和内置 40 条都不撞：撞上就会走「合并」分支，
            // 而内置条目没有战绩时不会被写盘，于是这条断言会误红。
            structure: '整页只有一枚手写体单字压在正中偏上，注解绕到字的左下角斜着排',
            source: 'https://www.behance.net/b',
          },
        ],
        notes: '搜到了',
      },
    })
    try {
      const stored = (run.library.patterns ?? []).find(pattern => pattern.name === '看图验过')
      assert.ok(
        stored !== undefined,
        `条目没入库：库里只有 ${JSON.stringify((run.library.patterns ?? []).map(p => p.name))}\n日志：\n${run.log.slice(-1200)}`,
      )
      assert.equal(stored.used, 1, `看了图却没记战绩：used=${stored.used}｜${run.log.slice(-600)}`)
      assert.equal(stored.wins, 1, `判了 PASS 却没记过关：wins=${stored.wins}`)
    } finally {
      await cleanup(run)
    }
  },
  { timeout: 120000 },
)
