interface Window {
  __ModuleLoader__?: {
    load(spec: { id: string; factory: (require: (id: string) => any) => unknown }): void
  }
}

declare module 'react' {
  export const Fragment: any
  export function createElement(...args: any[]): any
  export function useCallback<T extends (...args: any[]) => any>(fn: T, deps: any[]): T
  export function useEffect(effect: () => void | (() => void), deps?: any[]): void
  export function useRef<T>(initial: T): { current: T }
  export function useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void]
}

/**
 * `react-dom` 跟 `react` 一样，是宿主客户端在运行时注入的，不在依赖里。
 *
 * 补这条**不是**为了消掉某个报错——`client.js` 里的 `require` 是
 * `window.__ModuleLoader__.load({ factory(require) })` 那个工厂函数的参数，
 * 类型在下面 `Window` 那条声明里写成了 `(id: string) => any`，所以 tsc
 * 根本不会把 `require('react-dom')` 当模块解析，一直没报过 TS2307。
 *
 * 补它是因为 `tests/host-module-types.test.mjs` 要问一个更进一步的问题：
 * 源码 import 的每个包，有没有地方说清它从哪来。`react` 有一条声明、
 * `react-dom` 没有——那就说明「宿主提供」这件事在这里只记了一半。
 * 声明写全，下次谁来找「react-dom 哪来的」不用再翻 client.js 的 try/catch。
 */
declare module 'react-dom' {
  export function createPortal(children: any, container: any, key?: string | null): any
}
