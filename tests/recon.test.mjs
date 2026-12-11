/**
 * 仓库自侦察：能查到的绝不问人。
 *
 * 第 1 阶问需求的成本是「用户要停下来回答」。语言、框架、包管理器、
 * 现成的测试命令、git 状态——这些在目录里摆着。问一遍就是让用户
 * 重复劳动；而模型一旦养成「先问再说」的习惯，会把真该问的那几格也
 * 淹在一堆废话里。
 *
 * 这一套盯三件事：
 *
 *   1. 造几个假项目目录，认得出对应的事实（Node / Python / Go / 空目录）；
 *   2. 认不出来时如实说「没认出」，不瞎猜一个；
 *   3. 工作区有未提交改动必须报出来——那一轮的 diff 会把它一起算进去，
 *      报告里「改动文件」就不是这一处的了。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { sibling } from './paths.mjs'

process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'pf-recon-home-'))

const { reconProject, describeRecon } = await import(pathToFileURL(sibling('workspace/recon.mjs')).href)

/** 造一个临时项目目录，写完立刻返回；调用方负责删。 */
async function project(files = {}, dirs = []) {
  const dir = await mkdtemp(join(tmpdir(), 'pf-recon-'))
  for (const name of dirs) await mkdir(join(dir, name), { recursive: true })
  for (const [name, content] of Object.entries(files)) {
    await writeFile(join(dir, name), content, 'utf8')
  }
  return dir
}

async function withProject(options, fn) {
  const dir = await project(options.files ?? {}, options.dirs ?? [])
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
  }
}

// ── 一、认得出语言 ──────────────────────────────────────

test('package.json → 认出 Node.js', async () => {
  await withProject({ files: { 'package.json': '{"name":"x"}' } }, async dir => {
    const facts = await reconProject(dir)
    assert.equal(facts.ok, true)
    assert.ok(facts.languages.includes('Node.js'), `没认出 Node.js：${JSON.stringify(facts.languages)}`)
  })
})

test('go.mod → 认出 Go', async () => {
  await withProject({ files: { 'go.mod': 'module x\n' } }, async dir => {
    const facts = await reconProject(dir)
    assert.ok(facts.languages.includes('Go'), `没认出 Go：${JSON.stringify(facts.languages)}`)
  })
})

test('pyproject.toml → 认出 Python', async () => {
  await withProject({ files: { 'pyproject.toml': '[project]\nname="x"\n' } }, async dir => {
    const facts = await reconProject(dir)
    assert.ok(facts.languages.includes('Python'), `没认出 Python：${JSON.stringify(facts.languages)}`)
  })
})

test('前端 + 脚本混装：两种语言都报，不硬挑一个', async () => {
  // 一个项目里同时有 package.json 和 requirements.txt 是常态。
  // 硬挑一个等于给了错误信息，而模型会拿它去填 stack 那格。
  await withProject({ files: { 'package.json': '{"name":"x"}', 'requirements.txt': 'flask\n' } }, async dir => {
    const facts = await reconProject(dir)
    assert.ok(facts.languages.includes('Node.js'))
    assert.ok(facts.languages.includes('Python'))
  })
})

test('没有任何指纹文件：语言是空数组，不瞎猜', async () => {
  await withProject({ files: { 'readme.txt': '随便写点什么' } }, async dir => {
    const facts = await reconProject(dir)
    assert.deepEqual(facts.languages, [], `空目录不该编出语言：${JSON.stringify(facts.languages)}`)
  })
})

// ── 二、框架与包管理器 ──────────────────────────────────

test('从依赖里认框架', async () => {
  await withProject(
    {
      files: {
        'package.json': JSON.stringify({ devDependencies: { vite: '^5', react: '^18' } }),
      },
    },
    async dir => {
      const facts = await reconProject(dir)
      assert.ok(facts.frameworks.includes('React'), `没认出 React：${JSON.stringify(facts.frameworks)}`)
      assert.ok(facts.frameworks.includes('Vite'), `没认出 Vite：${JSON.stringify(facts.frameworks)}`)
    },
  )
})

test('锁文件说了算：pnpm-lock.yaml → pnpm', async () => {
  await withProject({ files: { 'package.json': '{"name":"x"}', 'pnpm-lock.yaml': '' } }, async dir => {
    const facts = await reconProject(dir)
    assert.equal(facts.packageManager, 'pnpm')
    assert.match(facts.packageManagerWhy, /pnpm-lock/u)
  })
})

test('没有锁文件时认 packageManager 字段', async () => {
  await withProject({ files: { 'package.json': JSON.stringify({ packageManager: 'yarn@4.0.0' }) } }, async dir => {
    const facts = await reconProject(dir)
    assert.equal(facts.packageManager, 'yarn')
  })
})

test('什么都没有：包管理器是空串，并说清为什么', async () => {
  await withProject({ files: { 'a.txt': 'x' } }, async dir => {
    const facts = await reconProject(dir)
    assert.equal(facts.packageManager, '')
    assert.match(facts.packageManagerWhy, /没有锁文件/u)
  })
})

// ── 三、现成测试命令 ────────────────────────────────────

test('package.json 有真 scripts.test → 探到 npm test', async () => {
  await withProject({ files: { 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }) } }, async dir => {
    const facts = await reconProject(dir)
    assert.equal(facts.testCommand, 'npm test')
    assert.match(facts.testCommandWhy, /scripts\.test/u)
  })
})

test('scripts.test 是脚手架占位句 → 当成没有测试', async () => {
  // 默认的 "echo \"Error: no test specified\" && exit 1" 不算测试，
  // 拿它当判据会让每轮都红着。
  await withProject(
    { files: { 'package.json': JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }) } },
    async dir => {
      const facts = await reconProject(dir)
      assert.equal(facts.testCommand, '', `占位句被当成测试了：${facts.testCommand}`)
    },
  )
})

test('探不到测试命令：空串 + 原因，不编一条', async () => {
  await withProject({ files: { 'a.txt': 'x' } }, async dir => {
    const facts = await reconProject(dir)
    assert.equal(facts.testCommand, '')
    assert.match(facts.testCommandWhy, /没找到/u)
  })
})

// ── 四、git 状态 ────────────────────────────────────────

test('不是 git 仓库：说明没有快照也没有精准回滚', async () => {
  await withProject({ files: { 'a.txt': 'x' } }, async dir => {
    const facts = await reconProject(dir)
    assert.equal(facts.git.isRepo, false)
    assert.match(facts.git.note, /不在 git 仓库/u)
  })
})

test('★ 干净仓库：说「工作区是干净的」', async () => {
  await withProject({ files: { 'a.txt': 'x' } }, async dir => {
    const git = args => execFileSync('git', args, { cwd: dir, stdio: 'ignore' })
    git(['init', '-q'])
    git(['add', '-A'])
    git(['-c', 'user.email=a@b.c', '-c', 'user.name=t', 'commit', '-qm', 'init'])
    const facts = await reconProject(dir)
    assert.equal(facts.git.isRepo, true)
    assert.equal(facts.git.dirtyCount, 0)
    assert.match(facts.git.note, /干净/u)
  })
})

test('★ 有未提交改动：必须报出来，并说清它会污染「改动文件」那一栏', async () => {
  // 这条是踩过的坑：开跑前工作区就脏，这一轮的 diff 会把它们一起算进来，
  // 用户以为只改了一处，报告里却多出十几个文件。
  await withProject({ files: { 'a.txt': 'x', 'b.txt': 'y' } }, async dir => {
    const git = args => execFileSync('git', args, { cwd: dir, stdio: 'ignore' })
    git(['init', '-q'])
    git(['add', 'a.txt'])
    git(['-c', 'user.email=a@b.c', '-c', 'user.name=t', 'commit', '-qm', 'init'])
    const facts = await reconProject(dir)
    assert.equal(facts.git.dirtyCount, 1, `脏文件数不对：${facts.git.dirtyCount}`)
    assert.match(facts.git.note, /未提交改动/u)
    assert.match(facts.git.note, /改动文件/u, '要说清它会污染哪一栏')
  })
})

// ── 五、容器目录提醒 ────────────────────────────────────

test('★ 目录名是「工作流」：提醒这看着像容器而不是项目', async () => {
  // 这一条防的是「在容器层开工」——侦察会认不出语言，
  // 而模型可能因此把整棵树当成一个项目去改。
  const parent = await mkdtemp(join(tmpdir(), 'pf-recon-parent-'))
  const dir = join(parent, '工作流')
  await mkdir(dir, { recursive: true })
  try {
    const facts = await reconProject(dir)
    assert.equal(facts.looksLikeContainer, true, `没认出容器目录：${facts.name}`)
    assert.match(describeRecon(facts), /容器目录/u)
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
})

// ── 六、给模型看的那段话 ────────────────────────────────

test('describeRecon 只写事实，不写建议', async () => {
  await withProject({ files: { 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }) } }, async dir => {
    const text = describeRecon(await reconProject(dir))
    assert.match(text, /目录侦察/u)
    assert.match(text, /语言：Node\.js/u)
    assert.match(text, /现成测试命令/u)
    assert.match(text, /别再去问用户同一件事/u)
  })
})

test('侦察失败时 describeRecon 说清原因，不抛', () => {
  const text = describeRecon({ ok: false, why: '没有工作目录，侦察不了' })
  assert.match(text, /侦察失败/u)
  assert.match(text, /没有工作目录/u)
})

// 收尾：临时 home 删掉
process.on('exit', () => {
  void rm(process.env.DSH_HOME ?? '', { recursive: true, force: true })
})
