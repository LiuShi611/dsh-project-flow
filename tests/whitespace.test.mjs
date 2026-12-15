/**
 * 留白分析器的测试（0.17.2）。
 *
 * 这里必须自己造 PNG：拿真实截图当夹具，图一换测试就跟着变，而且那种
 * 「图里到底空多少」得靠眼睛估——正是这个模块要消灭的东西。
 *
 * 造图的做法是反向走一遍 decodePng 的路径：拼 IHDR / IDAT / IEND，
 * zlib 压一下，逐行 filter 全填 0（None）。编码器本身就是解码器的镜子，
 * 两边任何一边把规范读错，往返立刻对不上。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { deflateSync } from 'node:zlib'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import {
  decodePng,
  analyzeWhitespace,
  emptyQuadrant,
  scanProjectWhitespace,
  formatWhitespaceReport,
  toHex,
  WHITESPACE_LIMITS,
} from '../checks/whitespace.mjs'
import { planNote, buildRules, checkRules, WHITESPACE_RULES } from '../aesthetic.mjs'
import { BUILDER_RULES } from '../prompts/rules.mjs'

/** CRC32（PNG 每个块都要带）。 */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buffer) {
  let c = 0xffffffff
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/** 拼一个 PNG 块。 */
function chunk(type, data) {
  const head = Buffer.alloc(4)
  head.writeUInt32BE(data.length, 0)
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const tail = Buffer.alloc(4)
  tail.writeUInt32BE(crc32(body), 0)
  return Buffer.concat([head, body, tail])
}

/**
 * 画一张 RGB 图。
 *
 * @param {number} width
 * @param {number} height
 * @param {(x: number, y: number) => [number, number, number]} paint
 * @returns {Buffer}
 */
function makePng(width, height, paint) {
  const stride = width * 3
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0
    const row = y * (stride + 1) + 1
    for (let x = 0; x < width; x += 1) {
      const [r, g, b] = paint(x, y)
      raw[row + x * 3] = r
      raw[row + x * 3 + 1] = g
      raw[row + x * 3 + 2] = b
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

const WHITE = [255, 255, 255]
const DARK = [20, 20, 20]

/**
 * 一张头重脚轻的图：上半部铺满深色块，下半部全白。
 *
 * 深色块一直铺到画布一半（y < h/2）再留一点点边：这样「上半部空置」才真的低。
 * 只铺到 40% 的话，40–50 那一带全白，上半部空置会到 36%，刚好越过 35% 这条线，
 * 那就成了「整页留白」而不是「头重脚轻」——测的就不是想测的东西了。
 */
const topHeavy = (w, h) => makePng(w, h, (x, y) => (y < h * 0.48 && x > w * 0.04 && x < w * 0.96 ? DARK : WHITE))

test('decodePng 能解自己编出来的图，尺寸与像素都对', () => {
  const png = makePng(8, 6, x => (x < 4 ? [10, 20, 30] : [200, 210, 220]))
  const decoded = decodePng(png)
  assert.equal(decoded.ok, true, decoded.reason)
  assert.equal(decoded.width, 8)
  assert.equal(decoded.height, 6)
  // 第 0 行第 0 个像素
  assert.deepEqual([...decoded.rgba.subarray(0, 4)], [10, 20, 30, 255])
  // 第 0 行第 5 个像素
  assert.deepEqual([...decoded.rgba.subarray(5 * 4, 5 * 4 + 4)], [200, 210, 220, 255])
})

test('decodePng 遇到不是 PNG 的东西要给出理由，不是抛异常', () => {
  const bad = decodePng(Buffer.from('这不是 PNG', 'utf8'))
  assert.equal(bad.ok, false)
  assert.match(bad.reason, /签名/u)
  assert.equal(decodePng('字符串').ok, false)
  // 截断的 PNG：只有签名
  const cut = decodePng(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  assert.equal(cut.ok, false)
})

test('整体留白率按背景主色算，低于下限报拥挤、高于上限报空洞', () => {
  // 拥挤：白底页面被内容压到只剩一圈很窄的边。底色清楚（flat），留白率极低。
  const crowded = analyzeWhitespace(
    decodePng(makePng(100, 100, (x, y) => (x > 1 && x < 98 && y > 1 && y < 98 ? DARK : WHITE))),
  )
  assert.equal(crowded.flat, true, `底色应该算清楚：占比 ${crowded.backgroundShare}`)
  assert.ok(crowded.whitespace < WHITESPACE_LIMITS.crowdedBelow, `留白率 ${crowded.whitespace}`)
  assert.ok(
    crowded.issues.some(item => item.code === 'CROWDED'),
    '铺满的版面应该报拥挤',
  )

  const hollow = analyzeWhitespace(decodePng(makePng(100, 100, () => WHITE)))
  assert.equal(hollow.whitespace, 1)
  assert.ok(
    hollow.issues.some(item => item.code === 'HOLLOW'),
    '全白图应该报空洞',
  )

  // 纯色满铺：主色占 100%，按「背景即留白」的约定它就是没有内容 → 空洞，
  // 不该因为「底色是深色」就判拥挤。这条容易想反，钉住。
  const solid = analyzeWhitespace(decodePng(makePng(100, 100, () => DARK)))
  assert.equal(solid.whitespace, 1)
  assert.ok(solid.issues.some(item => item.code === 'HOLLOW'))
  assert.equal(
    solid.issues.some(item => item.code === 'CROWDED'),
    false,
  )

  // 落在区间里：不判
  const even = analyzeWhitespace(decodePng(makePng(100, 120, (_x, y) => (y % 3 === 0 ? WHITE : DARK))))
  assert.equal(
    even.issues.some(item => item.code === 'CROWDED' || item.code === 'HOLLOW'),
    false,
  )
})

test('满屏小色块（拼色）不判拥挤：底色不成立就没有留白可言', () => {
  const mosaic = analyzeWhitespace(
    decodePng(makePng(100, 100, (x, y) => [((x * 37) % 200) + 20, ((y * 53) % 200) + 20, ((x + y) * 71) % 220])),
  )
  assert.equal(mosaic.flat, false, `主色占比 ${mosaic.backgroundShare}、颜色 ${mosaic.distinctColors} 种`)
  assert.deepEqual(mosaic.issues, [], '这种图不该被判任何档位')
})

test('底部死白 + 上半部挤满 = 头重脚轻，给出精确坐标', () => {
  const report = analyzeWhitespace(decodePng(topHeavy(100, 100)))
  const hit = report.issues.find(item => item.code === 'BOTTOM_VOID')
  assert.ok(hit !== undefined, `没判出头重脚轻：${JSON.stringify(report.bands)}`)
  assert.equal(hit.severity, 'P1')
  // 数字要能直接引用：底部 35% 空置接近满，上半部接近满
  assert.ok(report.bottomBand > WHITESPACE_LIMITS.bottomVoidAbove, `底部空置 ${report.bottomBand}`)
  assert.ok(report.topHalf < WHITESPACE_LIMITS.topHalfBusyBelow, `上半部空置 ${report.topHalf}`)
  assert.match(hit.message, /底部 35%/u)
  assert.match(hit.message, /y=\d+–\d+/u, '要么给坐标，要么没法改')
  assert.ok(report.contentBox.height > 0)
})

test('底部空但上半部也空（整页留白）不算头重脚轻', () => {
  // 中间一条细横线：上下都空，是「空洞」不是「头重脚轻」
  const report = analyzeWhitespace(decodePng(makePng(100, 100, (_x, y) => (y === 50 ? DARK : WHITE))))
  assert.equal(
    report.issues.some(item => item.code === 'BOTTOM_VOID'),
    false,
    '上下都空不该判成头重脚轻',
  )
  assert.ok(report.issues.some(item => item.code === 'HOLLOW'))
})

test('四边安全带：文字压进外圈才报，整幅出血的背景不报', () => {
  // 满幅深色：非背景像素铺满，但背景主色就是它自己——不该报贴边
  const bleed = analyzeWhitespace(decodePng(makePng(100, 100, () => DARK)))
  assert.equal(
    bleed.issues.some(item => item.code === 'EDGE_INTRUSION'),
    false,
    '满幅底色不是贴边',
  )

  // 白底 + 一条贴着上边缘的黑线：压进安全带
  const pinned = analyzeWhitespace(decodePng(makePng(100, 100, (_x, y) => (y < 2 ? DARK : WHITE))))
  const hit = pinned.issues.find(item => item.code === 'EDGE_INTRUSION')
  assert.ok(hit !== undefined, '贴边没报出来')
  assert.match(hit.message, /top/u, '要说清是哪一边')
})

test('留白聚在哪个象限能算出来', () => {
  // 只在右下角放一块内容，其余全空 → 留白聚在左上
  const report = analyzeWhitespace(decodePng(makePng(100, 100, (x, y) => (x > 70 && y > 70 ? DARK : WHITE))))
  const spot = emptyQuadrant(report)
  assert.equal(spot.name, '左上')
  assert.ok(spot.value > 0.5, `左上应该是空的，实际 ${spot.value}`)
})

test('背景非纯色时不据此判死，只出数字', () => {
  // 渐变底：颜色种类多得不像排版页，留白率算不准，所以不许下「太满/太空」的结论。
  // 拥挤那条也不许触发——拿一个不准的留白率去说「版面挤满」就是误杀。
  const gradient = analyzeWhitespace(
    decodePng(makePng(100, 100, (x, y) => [(x * 2) % 256, (y * 2) % 256, ((x + y) * 1) % 256])),
  )
  assert.equal(gradient.flat, false)
  assert.ok(gradient.distinctColors > 40, `颜色种类 ${gradient.distinctColors}`)
  assert.deepEqual(gradient.issues, [], '背景不纯色时不该判任何档位')
})

test('扫描目录：按文件名排序、跳过解不了的、把失败单独列出来', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-ws-'))
  try {
    await mkdir(join(dir, 'preview'), { recursive: true })
    // p02 用「中间一条横线」的整页留白，不是头重脚轻——这条验的是扫描与排序，
    // 判定留给下面那条。
    await writeFile(
      join(dir, 'preview', 'p02.png'),
      makePng(60, 60, (_x, y) => (y >= 28 && y <= 31 ? DARK : WHITE)),
    )
    await writeFile(
      join(dir, 'preview', 'p01.png'),
      makePng(60, 60, () => WHITE),
    )
    await writeFile(join(dir, 'preview', 'p03.png'), Buffer.from('不是 PNG'))
    await writeFile(join(dir, 'preview', 'note.txt'), 'x', 'utf8')

    const result = await scanProjectWhitespace(dir)
    assert.equal(result.checked, 2, `只该解出两张图，实际 ${result.checked}`)
    assert.deepEqual(
      result.images.map(item => item.file),
      ['preview/p01.png', 'preview/p02.png'],
      '顺序要稳定，报告才是可复现的',
    )
    assert.equal(result.failures.length, 0, '这两张都不是头重脚轻')
    assert.equal(result.skipped.length, 1)
    assert.match(result.skipped[0].file, /p03\.png/u)
    assert.match(formatWhitespaceReport(result), /自动留白硬算结果/u)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('候选目录是父子关系时同一张图只算一次', async () => {
  // `runner/pipeline.mjs` 传的是 `[cwd/preview, cwd]`：先单独扫 preview，
  // 再扫 cwd 时递归又会钻回 preview 把同一张收一遍。不去重的话 checked 翻倍、
  // 报告里同一张图打印两行——看起来像「有两张图都有问题」。
  const dir = await mkdtemp(join(tmpdir(), 'pf-ws-dup-'))
  try {
    await mkdir(join(dir, 'preview'), { recursive: true })
    await writeFile(
      join(dir, 'preview', 'p01.png'),
      makePng(40, 40, () => WHITE),
    )
    await writeFile(
      join(dir, 'p02.png'),
      makePng(40, 40, () => WHITE),
    )

    const result = await scanProjectWhitespace(dir, { dirs: [join(dir, 'preview'), dir] })
    assert.equal(
      result.checked,
      2,
      `只该有两张图，实际 ${result.checked}：${result.images.map(i => i.file).join('、')}`,
    )
    assert.deepEqual(
      result.images.map(item => item.file).sort(),
      ['p02.png', 'preview/p01.png'],
      'preview/p01.png 只该出现一次',
    )
    // 报告表格里那张图只该占一行（说明段里还会出现一次，那是同一条判定的解释）
    const report = formatWhitespaceReport(result)
    const tableRows = report.split('\n').filter(line => line.startsWith('| `'))
    assert.equal(tableRows.length, 2, `表格该有两行，实际 ${tableRows.length}：\n${report}`)
    assert.equal(tableRows.filter(line => line.includes('preview/p01.png')).length, 1, `表格里重复了：\n${report}`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('去重按绝对路径算，同一个目录写两种拼法也只算一次', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-ws-dup2-'))
  try {
    await writeFile(
      join(dir, 'p01.png'),
      makePng(40, 40, () => WHITE),
    )
    // 同一个目录，一次用相对拼法…相对路径是按进程 cwd 解析的，所以这里改用
    // 「尾随分隔符」和「带 .」两种写法，它们指向同一个绝对路径。
    const result = await scanProjectWhitespace(dir, {
      dirs: [dir, join(dir, '.'), `${dir}${sep}`],
    })
    assert.equal(result.checked, 1, `该只算一次，实际 ${result.checked}`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('头重脚轻会被列进 failures，报告里标成命中即 FAIL', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-ws2-'))
  try {
    // 上 48% 深色 + 下 52% 全白，底部 35% 必然全空
    await writeFile(
      join(dir, 'p03.png'),
      makePng(80, 80, (x, y) => (y < 38 && x > 3 && x < 77 ? DARK : WHITE)),
    )
    const result = await scanProjectWhitespace(dir)
    assert.equal(result.failures.length, 1, JSON.stringify(result.images[0]?.bands))
    assert.match(result.failures[0], /头重脚轻/u)
    assert.match(formatWhitespaceReport(result), /命中即 FAIL/u)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('没有图时报告为空串，不是一段空表格', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-ws3-'))
  try {
    const result = await scanProjectWhitespace(dir)
    assert.equal(result.checked, 0)
    assert.equal(formatWhitespaceReport(result), '')
    // 目录不存在也一样，不许抛
    const missing = await scanProjectWhitespace(join(dir, '没有这个目录'))
    assert.equal(missing.checked, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('toHex 输出大写六位', () => {
  assert.equal(toHex(255, 0, 16), '#FF0010')
  assert.equal(toHex(0, 0, 0), '#000000')
})

test('留白约束进了任务书、实施规矩与质检项', () => {
  assert.ok(WHITESPACE_RULES.length >= 3, '至少三条：挤爆/头重脚轻两条安全网 + 容器高度 + 安全边距')

  const plan = planNote(['ppt'])
  // 「写明留白聚在哪个象限」这一条已经删了：留白偏向哪一侧是审美判断，不是
  // 可以判死的规则（实测它逼着实施把内容硬挤到某个角，反而更难看）。
  // 现在任务书要写的是「留白职责」——留白为哪个视觉中心让位。
  assert.match(plan, /留白职责/u, '任务书要说明留白托住哪个视觉中心')
  assert.match(plan, /容器高度/u, '任务书必须写明容器高度怎么来的')
  assert.match(plan, /安全边距/u)

  const build = buildRules(['page'])
  assert.match(build, /写死过高高度的容器/u, '实施规矩里要禁掉写死的高容器')

  const check = checkRules(['ppt'])
  assert.match(check, /头重脚轻/u)
  assert.match(check, /92%/u, '质检要拿到同一组阈值，不能各说各的')
  assert.match(check, /4%/u, '安全边距的数字要写进质检项')

  // 写文章没有渲染图，不该被塞留白约束
  assert.equal(planNote(['writing']).includes('留白职责'), false)
  assert.equal(checkRules(['writing']).includes('头重脚轻'), false)
})

test('返工指令禁止用缩字号糊过留白问题', () => {
  const rework = BUILDER_RULES(2, '')
  assert.match(rework, /留白类意见/u)
  assert.match(rework, /不要靠缩小字号/u)
})
