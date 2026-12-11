/**
 * 宿主（DSH）在运行时才提供的模块。
 *
 * 这些包不在 dependencies / devDependencies 里，也永远不会被装上——它们是
 * DSH 自己进程里的东西，插件跑起来时由宿主的模块解析提供。所以：
 *
 *   本机开发时，`node_modules/@deepseek-ai/` 底下碰巧有一整套（DSH 的
 *   profile 会把它们铺进来），tsc 能顺着 allowJs 摸到 `.js` 就过了；
 *   CI 干净克隆下来，只有 package.json 里写的那四个 devDependency，
 *   同一个 import 就变成 TS2307「Cannot find module」。
 *
 * 这就是「本机绿、CI 红」最典型的一种：绿灯是靠环境凑出来的，不是靠代码。
 * 0.16.1 之前 commands/steer.mjs 一直这么红着，本机从没看见过。
 *
 * 下面的 declare 就是补上 CI 那份缺失的接口描述。跟 `types/client.d.ts`
 * 里 `declare module 'react'` 同一个道理：那个包也不在这里，靠声明把它
 * 描述成一个有形状的东西，比让 tsc 报错诚实得多。
 *
 * 加新宿主模块时同步在这里补一条，`tests/host-module-types.test.mjs`
 * 会盯着——源码里 import 了 `@deepseek-ai/*` 却既不在 package.json 里、
 * 也没有这里的一条声明，判失败。
 */

declare module '@deepseek-ai/dsh-llm' {
  /** 和 hand-rolled 兜底那份结构一致，只描述这里真用到的那一小块。 */
  export interface LlmMessage {
    id?: string
    role: string
    content: Array<{ type: string; text?: string }>
    source?: { kind: string }
  }

  export function createUserMessage(input: {
    content: Array<{ type: string; text?: string }>
    source?: { kind: string }
  }): LlmMessage

  export function createAssistantMessage(input: unknown): LlmMessage
  export function createSystemMessage(input: unknown): LlmMessage
}
