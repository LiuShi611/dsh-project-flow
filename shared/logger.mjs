/**
 * 零依赖结构化日志：优先桥接宿主 logger，未绑定时按调试开关输出。
 */

let hostLogger

/** 绑定宿主（如 Cordis ctx.get('logger')）提供的 logger。 */
export function bindHostLogger(logger) {
  hostLogger = logger
}

export function isDebugEnabled(scope = '') {
  if (process.env.PF_DEBUG === '1' || process.env.PF_DEBUG === 'true') return true
  const raw = process.env.DEBUG ?? ''
  if (raw === '') return false
  for (const token of raw
    .split(',')
    .map(item => item.trim())
    .filter(Boolean)) {
    if (token === '*' || token === 'project-flow:*' || token === 'project-flow') return true
    if (scope !== '' && token === `project-flow:${scope}`) return true
  }
  return false
}

function formatLine(level, scope, message, meta) {
  const prefix = scope === '' ? `[project-flow][${level}]` : `[project-flow:${scope}][${level}]`
  if (meta === undefined) return `${prefix} ${message}`
  try {
    return `${prefix} ${message} ${JSON.stringify(meta)}`
  } catch {
    return `${prefix} ${message}`
  }
}

export function createLogger(scope = '') {
  return {
    debug(message, meta) {
      if (!isDebugEnabled(scope)) return
      const line = formatLine('debug', scope, message, meta)
      if (typeof hostLogger?.debug === 'function') hostLogger.debug(line)
      else process.stderr.write(`${line}\n`)
    },
    info(message, meta) {
      const line = formatLine('info', scope, message, meta)
      if (typeof hostLogger?.info === 'function') hostLogger.info(line)
      else if (isDebugEnabled(scope)) process.stderr.write(`${line}\n`)
    },
    warn(message, meta) {
      const line = formatLine('warn', scope, message, meta)
      if (typeof hostLogger?.warn === 'function') hostLogger.warn(line)
      else console.warn(line)
    },
    error(message, meta) {
      const line = formatLine('error', scope, message, meta)
      if (typeof hostLogger?.error === 'function') hostLogger.error(line)
      else console.error(line)
    },
  }
}
