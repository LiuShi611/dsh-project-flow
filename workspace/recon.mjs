/**
 * 仓库自侦察：能自己查到的，绝不去问用户。
 *
 * 第 1 阶问需求的成本是「用户要停下来回答」。很多问题其实不用问——
 * 用什么语言、包管理器是哪个、现成的测试命令是什么、git 现在什么状态，
 * 这些在目录里摆着，读一遍就有。把能查的查掉，剩下的才值得占用户的时间。
 *
 * 单独一个模块，因为它要单测：造几个假项目目录，验「认得出 / 认错了没」。
 * 埋在 project_context 里就只能整个工具跑一遍才知道。
 */
import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { detectTestCommand } from '../evidence.mjs'

/** 语言指纹：文件/目录名 → 语言。按顺序命中即停，所以具体的排前面。 */
const LANGUAGE_MARKS = [
  { lang: 'Node.js', mark: 'package.json', kind: 'file' },
  { lang: 'Python', mark: 'pyproject.toml', kind: 'file' },
  { lang: 'Python', mark: 'requirements.txt', kind: 'file' },
  { lang: 'Python', mark: 'setup.py', kind: 'file' },
  { lang: 'Go', mark: 'go.mod', kind: 'file' },
  { lang: 'Rust', mark: 'Cargo.toml', kind: 'file' },
  { lang: 'Java', mark: 'pom.xml', kind: 'file' },
  { lang: 'Java', mark: 'build.gradle', kind: 'file' },
  { lang: 'PHP', mark: 'composer.json', kind: 'file' },
  { lang: 'Ruby', mark: 'Gemfile', kind: 'file' },
]

/** 前端框架指纹：只看 package.json 里的依赖名。 */
const FRAMEWORK_MARKS = [
  ['next', 'Next.js'],
  ['react', 'React'],
  ['vue', 'Vue'],
  ['svelte', 'Svelte'],
  ['express', 'Express'],
  ['fastify', 'Fastify'],
  ['cordis', 'Cordis'],
  ['vite', 'Vite'],
]

/** 包管理器指纹：锁文件说了算，比猜用户习惯可靠。 */
const PACKAGE_MANAGER_MARKS = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['package-lock.json', 'npm'],
  ['bun.lockb', 'bun'],
  ['poetry.lock', 'poetry'],
  ['uv.lock', 'uv'],
  ['Pipfile.lock', 'pipenv'],
]

/** 这些目录名说明「这是个容器，不是项目」，往下扫只会抓到别人的活。 */
const CONTAINER_NAMES = new Set(['工作流', 'src', 'packages', 'apps', 'lib'])

async function exists(target) {
  try {
    await stat(target)
    return true
  } catch {
    return false
  }
}

/** 一次读出目录项，读不到就当空目录——侦察失败不该让工具报错。 */
async function listDir(dir) {
  try {
    return await readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
}

/**
 * 认这个目录是什么语言写的。
 *
 * 多个命中时全部返回，不去猜「主要用哪个」——一个项目里同时有
 * `package.json` 和 `pyproject.toml` 是常态（前端 + 脚本），
 * 硬挑一个反而给了错误信息。让模型自己按任务判断。
 */
async function detectLanguages(dir) {
  const hits = []
  for (const { lang, mark, kind } of LANGUAGE_MARKS) {
    if (kind !== 'file') continue
    if (await exists(join(dir, mark))) hits.push(lang)
  }
  // 兜底：没有任何指纹文件时，看有没有单一语言的源文件。
  if (hits.length === 0) {
    const entries = await listDir(dir)
    const ext = entries.map(entry => entry.name).join(' ')
    if (/\.py\b/u.test(ext)) hits.push('Python')
    else if (/\.go\b/u.test(ext)) hits.push('Go')
    else if (/\.rs\b/u.test(ext)) hits.push('Rust')
  }
  return [...new Set(hits)]
}

/** 从 package.json 里认出框架和测试脚本。读不动就返回空。 */
async function readPackageJson(dir) {
  try {
    const text = await readFile(join(dir, 'package.json'), 'utf8')
    const parsed = JSON.parse(text.replace(/^\uFEFF/u, ''))
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function frameworksOf(pkg) {
  const deps = {
    ...(pkg.dependencies !== null && typeof pkg.dependencies === 'object' ? pkg.dependencies : {}),
    ...(pkg.devDependencies !== null && typeof pkg.devDependencies === 'object' ? pkg.devDependencies : {}),
  }
  const names = Object.keys(deps)
  const hits = []
  for (const [needle, label] of FRAMEWORK_MARKS) {
    if (names.some(name => name === needle || name.startsWith(`${needle}/`))) hits.push(label)
  }
  return hits
}

async function packageManagerOf(dir) {
  for (const [file, name] of PACKAGE_MANAGER_MARKS) {
    if (await exists(join(dir, file))) return { name, why: `有 ${file}` }
  }
  // 没有锁文件时看 package.json 的 packageManager 字段（corepack 的写法）
  const pkg = await readPackageJson(dir)
  if (typeof pkg.packageManager === 'string' && pkg.packageManager !== '') {
    return { name: pkg.packageManager.split('@')[0], why: 'package.json 的 packageManager 字段' }
  }
  return { name: '', why: '没有锁文件，也没写 packageManager' }
}

/**
 * git 现在什么状态。
 *
 * 只有三件事对第 1 阶有用：是不是仓库、当前分支、有多少没提交的改动。
 * 「有未提交改动」是重要信号——那一轮的 diff 会把它一起算进来，
 * 用户以为只改了一处，报告里却多出十几个文件。这个坑踩过一次，见
 * `bin/flow.mjs` 里 filesLine 的那段注释。
 */
function gitFactsOf(dir) {
  const run = args => {
    const result = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', windowsHide: true, timeout: 15000 })
    if (result.error !== undefined || result.status !== 0) return undefined
    return result.stdout
  }
  const inside = run(['rev-parse', '--is-inside-work-tree'])
  if (inside === undefined || inside.trim() !== 'true') {
    return { isRepo: false, branch: '', dirtyCount: 0, note: '不在 git 仓库里：没有快照，也没有精准回滚' }
  }
  const branch = (run(['rev-parse', '--abbrev-ref', 'HEAD']) ?? '').trim()
  const status = run(['status', '--porcelain']) ?? ''
  const dirtyCount = status.split(/\r?\n/u).filter(line => line.trim() !== '').length
  return {
    isRepo: true,
    branch,
    dirtyCount,
    note:
      dirtyCount === 0
        ? '工作区是干净的'
        : `工作区已有 ${dirtyCount} 个未提交改动——这一轮的 diff 会把它们算进来，报告里的「改动文件」不会是这一处改动`,
  }
}

/**
 * 侦察一遍这个目录。
 *
 * 返回的东西全部是「查得到的」：语言、框架、包管理器、现成测试命令、git 状态。
 * 查不到的写空值并说明为什么，不编。
 *
 * @param {string} cwd 要侦察的目录
 * @param {{ flowRoot?: string }} [options] 传了 flowRoot 才会认「这层是容器」
 * @returns {Promise<Record<string, any>>} 事实清单
 */
export async function reconProject(cwd, options = {}) {
  if (typeof cwd !== 'string' || cwd.trim() === '') {
    return { ok: false, why: '没有工作目录，侦察不了', languages: [], frameworks: [] }
  }
  const name =
    cwd
      .split(/[\\/]+/u)
      .filter(Boolean)
      .at(-1) ?? ''
  const languages = await detectLanguages(cwd)
  const pkg = await readPackageJson(cwd)
  const frameworks = frameworksOf(pkg)
  const manager = await packageManagerOf(cwd)
  const test = await detectTestCommand(cwd, { flowRoot: options.flowRoot })
  const git = gitFactsOf(cwd)
  // 目录名就是「工作流」「src」这类容器名时，提醒一句：这里可能不是项目本身。
  const looksLikeContainer = CONTAINER_NAMES.has(name)
  return {
    ok: true,
    dir: cwd,
    name,
    languages,
    frameworks,
    packageManager: manager.name,
    packageManagerWhy: manager.why,
    testCommand: test.command,
    testCommandWhy: test.why,
    testCommandCwd: test.cwd === cwd ? '' : (test.cwd ?? ''),
    git,
    looksLikeContainer,
  }
}

/**
 * 把侦察结果压成给模型看的一段话。
 *
 * 只写「查到的」和「查不到的」，不写建议。建议由第 1 阶的模型按这些事实
 * 自己下判断——插件替它写建议，等于把判断也一起替它做了。
 */
export function describeRecon(facts) {
  if (facts === undefined || facts === null || facts.ok !== true) {
    return `侦察失败：${facts?.why ?? '未知原因'}。这些格得问用户。`
  }
  const lines = [`目录侦察（${facts.dir}）：`]
  lines.push(`- 语言：${facts.languages.length === 0 ? '没认出指纹文件' : facts.languages.join(' / ')}`)
  if (facts.frameworks.length > 0) lines.push(`- 框架：${facts.frameworks.join(' / ')}`)
  lines.push(
    `- 包管理器：${facts.packageManager === '' ? `没认出来（${facts.packageManagerWhy}）` : `${facts.packageManager}（${facts.packageManagerWhy}）`}`,
  )
  lines.push(
    `- 现成测试命令：${
      facts.testCommand === ''
        ? `没探到（${facts.testCommandWhy}）`
        : `\`${facts.testCommand}\`（${facts.testCommandWhy}${facts.testCommandCwd === '' ? '' : `，要在 ${facts.testCommandCwd} 下跑`}）`
    }`,
  )
  lines.push(`- git：${facts.git.note}`)
  if (facts.looksLikeContainer === true) {
    lines.push(`- 注意：目录名是「${facts.name}」，看着像容器目录而不是一个项目。确认一下要改的东西是不是在子目录里。`)
  }
  lines.push('', '这些是查得到的事实，别再去问用户同一件事。`stack` 这一格可以照着写。')
  return lines.join('\n')
}
