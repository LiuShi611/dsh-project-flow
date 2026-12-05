/**
 * 工具定义装配。不依赖 @deepseek-ai/dsh-tools——它不在注入包里，静态 import 会让插件起不来。
 */

export function defineTool(options) {
  return {
    name: options.name,
    description: options.description,
    parameters: compileParameters(options.parameters ?? {}),
    output: options.output,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    async execute(args, exec) {
      return options.execute(args ?? {}, exec)
    },
  }
}

export function compileParameters(spec) {
  const properties = {}
  const required = []
  for (const [key, property] of Object.entries(spec)) {
    const { required: isRequired, description, ...schema } = property
    properties[key] = description === undefined ? schema : { ...schema, description }
    if (isRequired === true) required.push(key)
  }
  return {
    type: 'object',
    properties,
    ...(required.length === 0 ? {} : { required }),
  }
}

