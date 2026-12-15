/**
 * modelsTool。正文原样搬自 runner/tools.mjs 1202-1245。
 */
import { COPYRIGHT, LICENSE_NOTICE } from '../../shared/constants.mjs'
import { defineTool } from '../../shared/tool.mjs'
import { settingsOf } from '../../config/settings.mjs'

export function create(ctx, rt) {
  const modelsTool = defineTool({
    name: 'project_models',
    description: '看四阶各用什么模型。第 1 阶标了插件改不了，只能你在界面顶部切。只读。',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['lines'],
        properties: {
          lines: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.lines.join('\n') }],
    },
    async execute() {
      const settings = settingsOf()
      const stage = (number, label, provider, model, note) => {
        // provider 说的是「这个子会话怎么起」（spawn 是本地起一个），不是模型。
        // 模型留空时子会话直接继承主对话正在用的那个，别把 spawn 当作模型前缀显示。
        const route = model === '' ? '继承主对话模型' : `${provider}/${model}`
        return `${number} ${label}：${route}${note === '' ? '' : ` —— ${note}`}`
      }
      return {
        lines: [
          '当前各段模型：',
          stage(
            1,
            '问意图',
            '主对话',
            settings.intentModel,
            settings.intentModel === ''
              ? '由界面顶部的模型选择决定，插件改不了'
              : `期望 ${settings.intentModel}，但实际仍由界面顶部决定，插件改不了`,
          ),
          stage(2, '规划', settings.planProvider === '' ? '默认路由' : settings.planProvider, settings.planModel, ''),
          stage(
            3,
            '实施',
            settings.buildProvider === '' ? '默认路由' : settings.buildProvider,
            settings.buildModel,
            '',
          ),
          stage(
            4,
            '质检',
            settings.checkProvider === '' ? '默认路由' : settings.checkProvider,
            settings.checkModel,
            '',
          ),
          stage(5, '验收', '主对话', '', '由界面顶部的模型选择决定，插件改不了'),
          `返工上限：${settings.maxRework} 次；并发项目：${settings.maxConcurrentProjects}`,
          `自愈：单段失败重试 ${settings.maxStageRetries} 次，单段超时 ${settings.stageTimeoutMs > 0 ? `${Math.round(settings.stageTimeoutMs / 1000)} 秒` : '不限'}，硬墙钟 ${settings.stageHardTimeoutMs > 0 ? `${Math.round(settings.stageHardTimeoutMs / 1000)} 秒` : '不限'}，锁超过 ${Math.round(settings.staleLockMs / 60000)} 分钟无心跳算遗留`,
          `止损：返工策略 ${settings.reworkPolicy === 'strict' ? 'strict（P0+P1 严格打回）' : 'balanced（复核冻结 + 视觉微瑕降级）'}；总时长预算 ${settings.maxTotalMinutes > 0 ? `${settings.maxTotalMinutes} 分钟` : '不限'}；返工耗时上限 ${settings.maxReworkTimeRatio > 0 ? `初版的 ${Math.round(settings.maxReworkTimeRatio * 100)}%` : '不限'}`,
          '换模型：在界面顶部切主对话模型，没单独指定的段就都跟着变；只想换某一段用 project_set_model',
          `快照：${settings.snapshotEnabled === true ? '每次实施前后各打一张，可用 project_rollback 回滚' : '已关闭（snapshotEnabled=false）'}`,
          `版权：${COPYRIGHT}`,
          `许可：${LICENSE_NOTICE}`,
        ],
      }
    },
  })

  return modelsTool
}
