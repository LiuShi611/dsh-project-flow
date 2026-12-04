/**
 * 完成契约（T7）的测试。
 *
 * 两件事最容易写错，这里盯死：
 *   1. 压缩顺序——超长时先砍判据、再砍要求，禁改项最后砍。
 *      砍反了就是「越界没人拦」，比没写契约更糟。
 *   2. 路径判断——`src/legacy` 要能盖住 `src/legacy/a.ts`，但不能盖住
 *      `src/legacy2/a.ts`；反斜杠要统一，不然 Windows 上同一路径有两种写法。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { LIVE_DIR } from './paths.mjs'

const mod = await import(pathToFileURL(join(LIVE_DIR, 'index.js')).href + `?t=${Date.now()}`)
const { contractSha, contractBlock, hitsForbidden } = mod
const source = await readFile(join(LIVE_DIR, 'index.js'), 'utf8')

const BASE = {
  requirements: ['把 CSV 转成 Markdown 表格', '首行当表头'],
  forbidden: ['src/legacy', 'config/secrets.yml'],
  doneWhen: ['npm test 全过'],
}

test('同内容同指纹', () => {
  assert.equal(contractSha(BASE), contractSha({ ...BASE }))
})

test('改一条要求，指纹就变', () => {
  assert.notEqual(contractSha(BASE), contractSha({ ...BASE, requirements: ['换了要求'] }))
})

test('加一条禁改项，指纹也变', () => {
  assert.notEqual(contractSha(BASE), contractSha({ ...BASE, forbidden: [...BASE.forbidden, 'docs/'] }))
})

test('三样都空时指纹是稳定的（空契约也有指纹，不是 undefined）', () => {
  const empty = { requirements: [], forbidden: [], doneWhen: [] }
  assert.match(contractSha(empty), /^[0-9a-f]{64}$/u)
  assert.equal(contractSha(empty), contractSha({}))
})

test('契约渲染成三段，禁改项单独一段', () => {
  const text = contractBlock(BASE)
  assert.ok(text.includes('要求：'))
  assert.ok(text.includes('算做完：'))
  assert.ok(text.includes('不许碰'))
  assert.ok(text.includes('src/legacy'))
})

test('空契约返回空串，不渲染一个空壳', () => {
  assert.equal(contractBlock({ requirements: [], forbidden: [], doneWhen: [] }), '')
  assert.equal(contractBlock(undefined), '')
  assert.equal(contractBlock(null), '')
})

test('渲染结果不超过 1200 字符', () => {
  const huge = {
    requirements: Array.from({ length: 60 }, (_, i) => `第 ${i + 1} 条要求，写得长一点好撑满长度`),
    forbidden: ['src/legacy'],
    doneWhen: Array.from({ length: 20 }, (_, i) => `判据 ${i + 1}`),
  }
  const text = contractBlock(huge)
  assert.ok(text.length <= 1200, `实际 ${text.length} 字符`)
})

test('超长时先砍「算做完」，禁改项必须留着', () => {
  const huge = {
    requirements: Array.from({ length: 40 }, (_, i) => `第 ${i + 1} 条要求，写得长一点好撑满长度`),
    forbidden: ['src/legacy'],
    doneWhen: Array.from({ length: 20 }, (_, i) => `判据 ${i + 1}，也写得长一点`),
  }
  const text = contractBlock(huge)
  assert.ok(text.length <= 1200)
  assert.ok(text.includes('src/legacy'), '禁改项被砍掉了——那越界就没人拦')
})

test('再超就砍要求，但禁改项还在', () => {
  const huge = {
    requirements: Array.from({ length: 80 }, (_, i) => `第 ${i + 1} 条要求，写得很长很长很长很长很长`),
    forbidden: ['src/legacy', 'config/secrets.yml'],
    doneWhen: [],
  }
  const text = contractBlock(huge)
  assert.ok(text.length <= 1200)
  assert.ok(text.includes('src/legacy'))
  assert.ok(text.includes('config/secrets.yml'))
})

test('路径规则：目录能盖住下面的文件', () => {
  assert.equal(hitsForbidden('src/legacy/a.ts', ['src/legacy']), 'src/legacy')
  assert.equal(hitsForbidden('src/legacy/deep/b.ts', ['src/legacy']), 'src/legacy')
})

test('路径规则：同名前缀的兄弟目录不算', () => {
  assert.equal(hitsForbidden('src/legacy2/a.ts', ['src/legacy']), '')
})

test('路径规则：文件路径只能精确命中，不会让整个目录跟着中枪', () => {
  assert.equal(hitsForbidden('src/legacy/a.ts', ['src/legacy/a.ts']), 'src/legacy/a.ts')
  assert.equal(hitsForbidden('src/legacy/b.ts', ['src/legacy/a.ts']), '')
})

test('反斜杠和大小写都归一', () => {
  assert.equal(hitsForbidden('SRC\\Legacy\\a.ts', ['src/legacy']), 'src/legacy')
  assert.equal(hitsForbidden('src/legacy/a.ts', ['SRC\\LEGACY']), 'SRC\\LEGACY')
})

test('规则末尾多一个斜杠也认', () => {
  assert.equal(hitsForbidden('src/legacy/a.ts', ['src/legacy/']), 'src/legacy/')
})

test('没踩线返回空串，不是 null', () => {
  assert.equal(hitsForbidden('src/app/a.ts', ['src/legacy']), '')
  assert.equal(hitsForbidden('', ['src/legacy']), '')
  assert.equal(hitsForbidden('src/app/a.ts', []), '')
})

test('project_run 收 forbidden 和 doneWhen 两个参数', () => {
  assert.ok(source.includes('forbidden: {'), 'project_run 要有 forbidden 参数')
  assert.ok(source.includes('doneWhen: {'), 'project_run 要有 doneWhen 参数')
  assert.ok(source.includes('forbidden: args.forbidden'), '参数要真的传下去')
})

test('实施段写完会拿台账比对禁改项，踩线就停机', () => {
  assert.ok(source.includes('hitsForbidden(file, guard?.forbidden)'), '要用实际写入的路径比对')
  assert.ok(source.includes("status: 'forbidden-touched'"), '要留一个明确的停机状态')
  assert.ok(source.includes('先 project_rollback mode="ledger" 把这批撤掉'),
    '停机时要告诉人怎么把改动撤回去')
})

test('契约写进去之后会贴到每一阶的 prompt 上', () => {
  assert.ok(source.includes('const plannerContract = contractBlock('), '规划段要贴')
  assert.ok(source.includes('contractBlock(await readContract(cwd, project))'), '质检段和实施段要贴')
})