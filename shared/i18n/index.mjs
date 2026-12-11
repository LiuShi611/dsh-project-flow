/**
 * 极小的 i18n 落点：一份词典、一个 `t()`、一个语言归一化函数。
 *
 * 三条设计约束，都是刻意的：
 *
 *   1. **零依赖**。整个插件对外只声明一个 peer 依赖（schemastery），
 *      多引一个 i18n 库意味着用户装插件时要多下几百 KB，只为翻译几十句话。
 *   2. **只做字符串替换，不做表达式**。`{name}` 直接换，不解析模板语法。
 *      文案里出现用户写的意图时，任何「求值」都是注入面。
 *   3. **查不到键时退回键名本身**，不抛、不返回空串。一条翻译漏了应该让
 *      界面难看一点，而不是让整轮跑崩——报告渲染失败会把已经跑完的活藏起来。
 *
 * 语言归一化只认 `zh-CN` 和 `en`。写错的值退回中文而不是英文：这个插件的
 * 用户绝大多数是中文用户，认不出来时给中文，大概率是他本来想要的那个。
 */
import { ZH_CN } from './zh-CN.mjs'
import { EN } from './en.mjs'

/** 支持的 locale 值，顺序就是「认不出来时的优先级」。 */
export const LOCALES = ['zh-CN', 'en']

/** 各语言的词典。 */
export const DICTIONARIES = { 'zh-CN': ZH_CN, en: EN }

/**
 * 把配置里的语言值归一化。
 *
 * 收的写法：`zh-CN` / `zh` / `zh-cn` / `中文` / `chinese` → `zh-CN`；
 * `en` / `en-US` / `english` / `英文` → `en`。
 * 其余一律退回 `zh-CN`。
 *
 * @param {unknown} raw
 * @returns {'zh-CN'|'en'}
 */
export function normalizeLocale(raw) {
  const text = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (text === '') return 'zh-CN'
  // 只取语言主干：`en-US`、`zh-CN`、`zh-Hans` 都归到两档里。
  const head = text.split(/[-_]/u)[0]
  if (head === 'en' || text === 'english' || text === '英文') return 'en'
  if (head === 'zh' || text === 'chinese' || text === '中文' || text === '简体中文') return 'zh-CN'
  return 'zh-CN'
}

/** 这个 locale 有没有词典。写错的值这里返回 false，调用方据此决定要不要报警。 */
export function isKnownLocale(raw) {
  return typeof raw === 'string' && LOCALES.includes(raw.trim())
}

/**
 * 查一条文案。
 *
 * @param {'zh-CN'|'en'|string} locale 语言；认不出来的按中文处理
 * @param {string} key 词典键，如 `report.section.test`
 * @param {Record<string, string|number>} [vars] 占位符的值
 * @returns {string} 查不到就返回 key 本身——界面上看到 `report.foo.bar`，
 *   一眼能看出是漏了翻译，比空白好排查。
 */
export function t(locale, key, vars) {
  const dict = DICTIONARIES[normalizeLocale(locale)] ?? ZH_CN
  const template = dict[key]
  if (typeof template !== 'string') return String(key)
  if (vars === undefined || vars === null) return template
  return template.replace(/\{(\w+)\}/gu, (whole, name) => {
    const value = vars[name]
    return value === undefined || value === null ? whole : String(value)
  })
}

/**
 * 造一个绑定了语言的 `t`，省得每处调用都传 locale。
 *
 * @param {'zh-CN'|'en'|string} locale
 * @returns {(key:string, vars?:Record<string, string|number>) => string}
 */
export function translator(locale) {
  const fixed = normalizeLocale(locale)
  return (key, vars) => t(fixed, key, vars)
}

/**
 * 一份语言的全部键，排序后返回。给对称性测试用。
 *
 * @param {'zh-CN'|'en'} locale
 * @returns {string[]}
 */
export function keysOf(locale) {
  const dict = DICTIONARIES[normalizeLocale(locale)] ?? ZH_CN
  return Object.keys(dict).sort()
}

/**
 * 一条文案里的占位符变量名，去重排序。给对称性测试用。
 *
 * @param {string} template
 * @returns {string[]}
 */
export function varsOf(template) {
  if (typeof template !== 'string') return []
  return [...new Set([...template.matchAll(/\{(\w+)\}/gu)].map(match => match[1]))].sort()
}
