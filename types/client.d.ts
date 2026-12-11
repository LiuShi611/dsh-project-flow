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
