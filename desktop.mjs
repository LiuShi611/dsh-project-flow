/**
 * 桌面工具（agent-desktop）的可选接线。
 *
 * `agent-desktop` 是给模型一双操作桌面的手：读无障碍树、点击、输入、截图、启动应用。
 * DSH 里由 `dsh-agent-desktop` 这类插件把它包成工具，名字形如
 * `desktop_screenshot` 或 `mcp__desktop__desktop_screenshot`。
 *
 * 它对我这套流水真正有用的只有两处，别处用了都是多余动作：
 *
 * 1. **质检真的看见** —— 现在的做法是让实施阶导出预览图再喂给质检。
 *    有桌面工具就不必绕：直接打开产物截图，看见的就是用户会看见的。
 * 2. **真实工作场景的核对** —— 服装要看版片在软件里的样子、工业要看图纸装配、
 *    前端要看真实浏览器渲染。这些「打开看一眼」的活，桌面工具比导出脚本可靠。
 *
 * 三条设计约束：
 *
 * - **不硬依赖**。没装 agent-desktop 时，这里一个字都不该出现，流水照常跑。
 * - **不猜工具集**。插件看不到子会话手里有哪些工具，但子会话自己知道——
 *   所以写成条件句交给它判断，而不是由插件去探测。探测错了比不探测更糟：
 *   会让它去调一个不存在的工具。
 * - **有时不必用**。写后端、纯逻辑任务，桌面工具纯属噪音，不注入。
 */

/** 认得出的桌面工具名（两种命名都算：原生注册名与 MCP 前缀名）。 */
export const DESKTOP_TOOL_HINTS = [
  'desktop_screenshot',
  'desktop_snapshot',
  'desktop_click',
  'desktop_type',
  'desktop_launch',
  'desktop_list_windows',
  'mcp__desktop__',
  'ad_snapshot',
  'computer_screenshot',
  'computer_',
]

/** 哪些行当值得开桌面工具。写后端、纯逻辑的不在里面。 */
const DESKTOP_DOMAINS = new Set(['frontend', 'fashion', 'industrial'])

/**
 * 这次要不要提桌面工具。
 *
 * @param mode 配置值：auto / on / off
 * @param aestheticEnabled 这次是否启用了视觉产出（有视觉产出就值得看一眼）
 * @param domainId 行当 id
 * @returns true 表示可以把那两段话注入 prompt
 */
export function shouldUseDesktop(mode, aestheticEnabled, domainId) {
  const raw = typeof mode === 'string' ? mode.trim().toLowerCase() : 'auto'
  if (raw === 'off') return false
  if (raw === 'on') return true
  // auto：要么这次有视觉产出，要么这个行当本来就要在软件里核对
  return aestheticEnabled === true || DESKTOP_DOMAINS.has(domainId)
}

/** 工具清单写成一句话，给模型看清楚要找什么。 */
function toolList() {
  return DESKTOP_TOOL_HINTS.slice(0, 5).join(' / ')
}

/**
 * 实施阶用：有桌面工具就用它核对，别只交代码。
 *
 * 关键是那句「没有就忽略」——插件不知道子会话手里有什么工具，
 * 写成条件句让它自己判断，比插件去探测可靠。
 */
export function desktopBuildNote() {
  return [
    '',
    '## 如果你手上有桌面工具（可选，没有就忽略这一节）',
    '',
    `判断标准：你的工具列表里有 ${toolList()} 这类名字。有就按下面做，没有就跳过。`,
    '',
    '- 做完之后**自己打开看一眼**：网页用浏览器打开、文档用对应软件打开、界面跑起来。',
    '- 用截图工具把看到的样子存进 `preview/`（一屏一张，命名 `s01.png`、`s02.png`）。',
    '- 看见问题就地改，改完再看一次。比交一堆没看过的代码强。',
    '- 不要用桌面工具去改用户机器上别的东西；只碰这次要做的那一个产物。',
  ].join('\n')
}

/**
 * 质检阶用：能自己截图就别等人导出。
 *
 * 这一条是对「审美未核」的补丁：以前预览图导不出来就只能写未核，
 * 现在有能力直接看的人应该直接看。
 */
export function desktopQaNote() {
  return [
    '',
    '## 如果你手上有桌面工具（可选，没有就忽略这一节）',
    '',
    `判断标准：你的工具列表里有 ${toolList()} 这类名字。`,
    '',
    '有的话，**别等别人给你图**：',
    '- 自己打开产物、截图、看着图评。看到的就是用户会看到的。',
    '- 一张图一张图看完整，再写结论；别只截一屏就下判断。',
    '- 截图看不了（权限没给、软件打不开）就如实写「桌面截图不可用」，然后退回看 preview/ 里的图。',
  ].join('\n')
}
