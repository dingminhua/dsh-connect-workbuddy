/**
 * 可选工具的同步状态机：把 `tools` 里的工具定义与 `skills` 里的完整说明书
 * 当成同一个能力的两个表面来协调。生图与视频共用这一份逻辑。
 *
 * 独立成不依赖 Cordis 的小模块，是为了能把「技能先到位、工具后到位、开关中途
 * 翻转、skills 服务缺席或注册失败」这些时序直接测出来；index.ts 只负责把
 * 两个 Host 服务接进来。
 *
 * 不变量：
 *  - 只有该工具在任一「启用且显式授权」的区开启时才注册工具与 skill；关掉时
 *    两者都撤掉，工具不会留在模型工具列表里。
 *  - 只有调用方显式开启 `runtimeSkillGuides` 能力开关、并且 runtime skill 注册
 *    成功时，才注册 runtime skill 并让工具用精简 schema。开关默认关闭，此时不
 *    注册 skill 且工具保留完整 description；skills 服务缺席、注册失败或被卸载
 *    时同样保留完整 description，模型仍能读到全部规则。
 *  - runtime skill 的加载入口由宿主提供；本模块不检查其他插件或工具的注册。
 *    开启能力开关即表示部署方确认模型侧能加载 runtime skill（包括各 Agent scope）。
 *  - 注册状态切换时先 dispose 旧工具再注册新形态，避免同一名字残留两份。
 *
 * @module dsh-connect-workbuddy/optional-tool-surface
 */

import type { SkillsServiceLike } from './runtime-skill.ts'

/** 宿主 `tools` 服务里本模块用到的那一个方法。 */
export interface ToolsServiceLike {
  register(definition: unknown): () => void
}

/** 生图与视频共用的精简选项形状（与两边的 *ToolOptions 结构一致）。 */
export interface OptionalToolOptions {
  readonly guideInSkill?: boolean
}

/** 实际注册动作由 index.ts 注入，便于测试替换。 */
export interface OptionalToolSurfaceActions {
  readonly registerTool: (
    tools: ToolsServiceLike,
    options: OptionalToolOptions,
  ) => (() => void) | undefined
  readonly registerSkill: (
    skills: SkillsServiceLike,
  ) => (() => void) | undefined
}

/** 可选工具与运行时 skill 的同步控制器。 */
export interface OptionalToolSurfaceSync {
  /** `tools` 服务出现或卸载；传 undefined 表示服务已卸载。 */
  setTools(tools: ToolsServiceLike | undefined): void
  /** `skills` 服务出现或卸载；传 undefined 表示服务已卸载，下次 sync 会回退完整描述。 */
  setSkills(skills: SkillsServiceLike | undefined): void
  /**
   * 按当前配置的 opt-in 结果同步两个表面。
   *
   * `slimEnabled` 是部署方显式授予的「可用 runtime skill 承载完整规则」能力，
   * 默认 true 仅方便直接驱动状态机的测试；生产接线必须传入配置开关的值。
   */
  sync(wanted: boolean, slimEnabled?: boolean): void
  /** 插件卸载时释放全部注册。 */
  dispose(): void
}

/** 造一个同步控制器。 */
export function createOptionalToolSurface(actions: OptionalToolSurfaceActions): OptionalToolSurfaceSync {
  let tools: ToolsServiceLike | undefined
  let skills: SkillsServiceLike | undefined
  let disposeTool: (() => void) | undefined
  let disposeSkill: (() => void) | undefined
  let toolUsesSkill: boolean | undefined

  const releaseTool = (): void => {
    disposeTool?.()
    disposeTool = undefined
    toolUsesSkill = undefined
  }
  const releaseSkill = (): void => {
    disposeSkill?.()
    disposeSkill = undefined
  }

  return {
    setTools(next) {
      tools = next
      if (next === undefined) {
        releaseTool()
        releaseSkill()
      }
    },
    setSkills(next) {
      skills = next
      if (next === undefined) releaseSkill()
    },
    sync(wanted, slimEnabled = true) {
      // skill 只服务于工具；开关关闭或 tools 服务缺席时两者都不该留下。
      if (!wanted || tools === undefined) {
        releaseSkill()
        releaseTool()
        return
      }
      if (!slimEnabled) {
        releaseSkill()
      } else if (skills !== undefined && disposeSkill === undefined) {
        disposeSkill = actions.registerSkill(skills)
      }
      if (slimEnabled && skills === undefined && disposeSkill !== undefined) releaseSkill()
      const guideInSkill = slimEnabled && disposeSkill !== undefined
      if (disposeTool !== undefined && toolUsesSkill !== guideInSkill) releaseTool()
      if (disposeTool === undefined) {
        disposeTool = actions.registerTool(tools, { guideInSkill })
        toolUsesSkill = guideInSkill
      }
    },
    dispose() {
      releaseTool()
      releaseSkill()
      tools = undefined
      skills = undefined
    },
  }
}
