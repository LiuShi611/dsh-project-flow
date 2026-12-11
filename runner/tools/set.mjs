/**
 * setTool。正文原样搬自 runner/tools.mjs 1246-1298。
 */
import { defineTool } from '../../shared/tool.mjs'
import { overrideFile, settingsOf, writeOverride } from '../../config/settings.mjs'

export function create(ctx, rt) {
  const { unknownModelMessage } = rt

  const setTool = defineTool({
    name: 'project_set_model',
    description:
      '改某一阶段用的模型，改完立即生效不用重启。stage 取 规划/实施/质检 或 plan/build/check；model 留空表示恢复成继承当前模型。',
    parameters: {
      stage: {
        type: 'string',
        required: true,
        description: '要改的阶段：规划（第2阶）、实施（第3阶）、质检（第4阶）。',
      },
      model: {
        type: 'string',
        description: '模型 id，例如 hy4flash、deepseek-v4.1-flash、glm-5.3-flash。留空表示清空，恢复继承当前模型。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['line', 'ok'],
        properties: {
          ok: { type: 'boolean' },
          line: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.line }],
    },
    async execute(args) {
      const map = {
        规划: 'planModel',
        plan: 'planModel',
        实施: 'buildModel',
        build: 'buildModel',
        质检: 'checkModel',
        check: 'checkModel',
      }
      const key = map[args.stage]
      if (key === undefined) {
        return { ok: false, line: `不认识的阶段「${args.stage}」。用 规划 / 实施 / 质检。` }
      }
      const value = (args.model ?? '').trim()
      // 写错名字当场拒，别等跑起来才在回退日志里看见。
      const unknown = await unknownModelMessage(value)
      if (unknown !== undefined) return { ok: false, line: unknown }
      if (value === '' || value === '清空' || value === 'reset') {
        await writeOverride({ [key]: '' })
        return { ok: true, line: `已把「${args.stage}」恢复成继承当前模型，立即生效。` }
      }
      await writeOverride({ [key]: value })
      const settings = settingsOf()
      const now =
        key === 'planModel' ? settings.planModel : key === 'buildModel' ? settings.buildModel : settings.checkModel
      return {
        ok: true,
        line: `已把「${args.stage}」设成 ${now}，立即生效，不用重启。配置文件：${overrideFile()}`,
      }
    },
  })

  return setTool
}
