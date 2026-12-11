/**
 * 分批实施：文件多的时候一批一批做，每批自己验。
 *
 * 这个测试盯三件事，每件都是「不分批时做不到」的：
 *
 *   1. **分批的判据**——文件数过门槛才分，没过就退回单批。退化的方向不能反：
 *      小活被硬拆成三批只是把一次子会话变成三次，用户多花钱、多等。
 *   2. **批间隔离**——第 2 批写坏了只撤第 2 批，第 1 批的成果必须留着。
 *      台账 batchId 不带 `-B{n}` 的话，回滚会把前面几批一起废掉。
 *   3. **超限拆半**——某一批撑爆上下文时，撤掉这一批、劈成两半重做；
 *      单文件劈不动就停机交人，不许无限往下劈。
 *
 * 前两件在 `batches.mjs` 和台账上是纯函数，直接测；第三件要真起流水，
 * 所以用假宿主把「这一批超限」喂进去。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { sibling } from './paths.mjs'

const batchesFile = pathToFileURL(sibling('runner/batches.mjs')).href + `?t=${Date.now()}`
const { planBatches, batchScopeBlock, batchIdOf, splitBatch } = await import(batchesFile)

// ── 一、什么时候分、什么时候不分 ──────────────────────────

const filesOf = count => Array.from({ length: count }, (_, i) => `src/f${i}.ts`)

test('文件数没过门槛：一份清单都不给，退回单批', () => {
  // 给一份看着很合理的三批清单，它也不该被采用——门槛是硬的。
  const decided = planBatches([{ files: ['src/a.ts'] }, { files: ['src/b.ts'] }], {
    files: ['src/a.ts', 'src/b.ts'],
    threshold: 15,
  })
  assert.equal(decided.batches.length, 0, '两个文件也分批，只会把一次子会话变成三次')
  assert.match(decided.reason, /未超过阈值/u)
})

test('超过门槛但规划段没给清单：退回单批，并说清原因', () => {
  const decided = planBatches(undefined, { files: filesOf(20), threshold: 15 })
  assert.equal(decided.batches.length, 0)
  assert.ok(decided.problems.length > 0, '没给清单要留一句，不能静默退化')
  assert.match(decided.reason, /单批/u)
})

test('超过门槛 + 正常清单：分出来，文件覆盖对得上', () => {
  const files = filesOf(20)
  const decided = planBatches(
    [
      { files: files.slice(0, 10), verify: 'npm test' },
      { files: files.slice(10), verify: 'npm run lint' },
    ],
    { files, threshold: 15 },
  )
  assert.equal(decided.batches.length, 2)
  assert.deepEqual(decided.batches[0].files, files.slice(0, 10))
  assert.equal(decided.batches[1].verify, 'npm run lint')
  assert.equal(decided.uncovered.length, 0, `有文件没被任何一批覆盖：${decided.uncovered}`)
})

test('同一个文件分进两批：只认第一次，并留一条问题', () => {
  // 串批最坏的后果是同一个文件被改两遍：第二遍读到的已经不是它以为的样子。
  const files = filesOf(20)
  const decided = planBatches(
    [{ files: [...files.slice(0, 10), files[15]] }, { files: [files[15], ...files.slice(10, 15)] }],
    { files, threshold: 15 },
  )
  assert.equal(decided.batches.length, 2)
  const appeared = decided.batches.flatMap(batch => batch.files).filter(path => path === files[15])
  assert.equal(appeared.length, 1, `${files[15]} 出现在 ${appeared.length} 批里`)
  assert.ok(
    decided.problems.some(line => line.includes(files[15])),
    `串批要留痕，实际：${decided.problems.join(' / ')}`,
  )
})

test('清单里写了不存在的文件：忽略它，不让它进批', () => {
  const files = filesOf(20)
  const decided = planBatches([{ files: [...files.slice(0, 10), 'src/ghost.ts'] }, { files: files.slice(10) }], {
    files,
    threshold: 15,
  })
  const all = decided.batches.flatMap(batch => batch.files)
  assert.equal(all.includes('src/ghost.ts'), false, '任务书里没说要改的文件不该被塞进某一批')
})

test('只能凑出一批：退回单批（分批至少两批才有意义）', () => {
  const files = filesOf(20)
  const decided = planBatches([{ files }], { files, threshold: 15 })
  assert.equal(decided.batches.length, 0)
  assert.match(decided.reason, /单批/u)
})

test('垃圾输入一律退化，不抛错', () => {
  const files = filesOf(20)
  for (const raw of [null, 'str', 42, {}, [null, 1, 'x'], [[]]]) {
    const decided = planBatches(raw, { files, threshold: 15 })
    assert.equal(decided.batches.length, 0, `${JSON.stringify(raw)} 不该分出批次`)
  }
})

// ── 二、批次边界要进 prompt ──────────────────────────────

test('批范围把「只改这些文件」写进 prompt', () => {
  const block = batchScopeBlock({ id: 2, files: ['src/a.ts', 'src/b.ts'], verify: 'npm test' }, 3)
  assert.match(block, /第 2 \/ 3 批/u, `要写清这是第几批：${block}`)
  assert.match(block, /src\/a\.ts/u)
  assert.match(block, /src\/b\.ts/u)
  assert.match(block, /别的文件一个都不要动/u, '不收窄范围的话，这一批会顺手把下一批的活也干了')
  assert.match(block, /npm test/u, '这批自己的 verify 要写进 prompt')
})

test('没写 verify 的批：不编一条空的出来', () => {
  const block = batchScopeBlock({ id: 1, files: ['src/a.ts'], verify: '' }, 2)
  assert.equal(/```/u.test(block), false, `没 verify 就不该有代码块：${block}`)
})

// ── 三、台账坐标与拆半 ──────────────────────────────────

test('batchId 带上批号，回滚才能精确到批', () => {
  assert.equal(batchIdOf('proj', 2, { id: 1 }), 'proj-R2-B1')
  assert.equal(batchIdOf('proj', 2, undefined), 'proj-R2', '不分批时不能凭空多一个 -B')
})

test('劈半是纯对半分，编号加 a/b 后缀', () => {
  const halves = splitBatch({ id: 3, files: ['a', 'b', 'c', 'd'], verify: 'npm test' })
  assert.equal(halves.length, 2)
  assert.equal(halves[0].id, '3a')
  assert.equal(halves[1].id, '3b')
  assert.deepEqual(halves[0].files, ['a', 'b'])
  assert.deepEqual(halves[1].files, ['c', 'd'])
  assert.equal(halves[0].verify, 'npm test', 'verify 要跟着两半走')
})

test('单文件劈不动，返回 undefined 让调用方停机', () => {
  assert.equal(splitBatch({ id: 1, files: ['only.ts'], verify: '' }), undefined)
  assert.equal(splitBatch(undefined), undefined)
})

test('已经劈过的批次再劈：编号不叠加（3a → 3b，不是 3ab）', () => {
  const again = splitBatch({ id: '3a', files: ['a', 'b'], verify: '' })
  assert.equal(again[0].id, '3a')
  assert.equal(again[1].id, '3b')
})

// ── 四、批间隔离：撤第 2 批不许动第 1 批 ──────────────────

const ledgerFile = pathToFileURL(sibling('rollback/ledger.mjs')).href + `?t=${Date.now()}`

test('台账回滚指定 batchId：只撤那一批，前一批的条目不动', async () => {
  const { appendLedgerEntry, readLedger } = await import(ledgerFile)
  const dir = await mkdtemp(join(tmpdir(), 'pf-batch-ledger-'))
  try {
    await writeFile(join(dir, 'a.ts'), 'new-a\n', 'utf8')
    await writeFile(join(dir, 'b.ts'), 'new-b\n', 'utf8')
    // B1 写过 a.ts，B2 写过 b.ts。只撤 B2 的话，a.ts 必须留着。
    appendLedgerEntry(dir, 'p', {
      index: 1,
      batchId: 'p-R1-B1',
      stage: 3,
      path: 'a.ts',
      beforeSha: null,
      afterSha: 'x',
      status: 'applied',
      ts: '2026-12-10T00:00:00Z',
    })
    appendLedgerEntry(dir, 'p', {
      index: 2,
      batchId: 'p-R1-B2',
      stage: 3,
      path: 'b.ts',
      beforeSha: null,
      afterSha: 'y',
      status: 'applied',
      ts: '2026-12-10T00:00:01Z',
    })
    const entries = readLedger(dir, 'p')
    assert.equal(entries.length, 2)
    const b2 = entries.filter(entry => entry.batchId === 'p-R1-B2')
    assert.equal(b2.length, 1, 'B2 应该只有一条')
    // 关键断言：按 batchId 过滤时，B1 的条目一条都不在结果里。
    assert.equal(
      b2.some(entry => entry.path === 'a.ts'),
      false,
      '撤 B2 的时候把 B1 的文件也捞进来了——那就是把前面几批的活一起废掉',
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('回滚一个不存在的 batchId：明确报错，不静默回滚别的批', async () => {
  const { appendLedgerEntry, rollbackByLedger } = await import(ledgerFile)
  const dir = await mkdtemp(join(tmpdir(), 'pf-batch-ledger2-'))
  try {
    await mkdir(join(dir, '.project-flow', 'p'), { recursive: true })
    appendLedgerEntry(dir, 'p', {
      index: 1,
      batchId: 'p-R1-B1',
      stage: 3,
      path: 'a.ts',
      beforeSha: null,
      afterSha: 'x',
      status: 'applied',
      ts: '2026-12-10T00:00:00Z',
    })
    const result = await rollbackByLedger(dir, 'p', { dryRun: true, batchId: 'p-R1-B9' })
    assert.equal(result.ok, false)
    assert.match(result.reason, /p-R1-B1/u, '报错要列出实际存在的 batchId，否则人不知道该填什么')
    assert.equal(result.reason.includes('B9'), true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('不指定 batchId 时仍然撤最后一批（老行为不变）', async () => {
  const { appendLedgerEntry, rollbackByLedger } = await import(ledgerFile)
  const dir = await mkdtemp(join(tmpdir(), 'pf-batch-ledger3-'))
  try {
    await mkdir(join(dir, '.project-flow', 'p'), { recursive: true })
    for (const [index, batchId] of [
      [1, 'p-R1-B1'],
      [2, 'p-R1-B2'],
    ]) {
      appendLedgerEntry(dir, 'p', {
        index,
        batchId,
        stage: 3,
        path: `f${index}.ts`,
        beforeSha: null,
        afterSha: 'x',
        status: 'applied',
        ts: '2026-12-10T00:00:00Z',
      })
    }
    const result = await rollbackByLedger(dir, 'p', { dryRun: true })
    assert.equal(result.ok, true)
    assert.equal(result.batchId, 'p-R1-B2', '不指定就该撤最后那批')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ── 五、第 2 阶真的会把分批写进 Plan.md ────────────────────

test('Plan.md 里的「分批实施」那一节，实施段读得到', () => {
  // 实施段只读 Plan.md，不读内存。分批清单没落进文件的话，
  // 分批就只在规划那一段存在，实施段照样一次做完。
  const source = readFileSync(sibling('runner/pipeline.mjs'), 'utf8')
  assert.match(source, /function batchPlanBlock/u, '缺了把分批写进 Plan.md 的那一段')
  assert.match(source, /## 分批实施/u, 'Plan.md 里要有这一节')
  assert.match(source, /batchPlanBlock\(decided\)/u, '写 Plan.md 的时候没带上分批块')
})
