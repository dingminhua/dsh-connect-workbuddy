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
 *  - 只有 skill 注册成功、并且模型侧确实可见 `skill` 加载工具时，工具才用精简
 *    schema。skills 缺席、注册失败、被卸载，或 `skill` 加载工具缺失/不可调用
 *    （缺少 `@deepseek-ai/dsh-tool-skill`、根未就绪、被同名影子替换等）时，
 *    工具自动退回完整 description，模型仍能读到全部规则。`skills` registry
 *    只保存定义，不提供加载入口；仅凭 skills.register 成功就切精简会让模型
 *    看到精简说明却无法加载完整规则。
 *  - 注册状态切换时先 dispose 旧工具再注册新形态，避免同一名字残留两份。
 *
 * @module dsh-connect-workbuddy/optional-tool-surface
 */

import { SKILL_LOADER_TOOL_NAME, type SkillsServiceLike } from './runtime-skill.ts'

/** 宿主 `tools` 服务里本模块用到的方法子集。 */
export interface ToolsServiceLike {
  register(definition: unknown): () => void
  /**
   * 解析当前可见的一个工具定义（DSH tools 服务提供 `get(name)`）。可选是因为
   * 结构替身与旧宿主可能没有它；无法确认 `skill` 加载工具存在时按不可用处理，
   * 保留完整 description。
   */
  get?(name: string): unknown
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
  /** 按当前配置的 opt-in 结果同步两个表面。 */
  sync(wanted: boolean): void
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
  let syncing = false
  let pendingWanted: boolean | undefined

  /**
   * Whether the model-facing `skill` loading tool is currently visible.
   *
   * `skills.register()` only stores the definition; tools are what carry it to
   * the model. A truthy lookup is not enough: it must be the named callable
   * `skill` tool (a non-callable shadow is not a loader). `get` may throw while
   * the root registry is not selected yet; that reads as unavailable so the
   * caller keeps the full description until the next tools/change re-sync.
   */
  const hasSkillLoader = (service: ToolsServiceLike): boolean => {
    try {
      if (typeof service.get !== 'function') return false
      const loader = service.get(SKILL_LOADER_TOOL_NAME)
      if (typeof loader !== 'object' || loader === null) return false
      const candidate = loader as { name?: unknown, execute?: unknown }
      return candidate.name === SKILL_LOADER_TOOL_NAME && typeof candidate.execute === 'function'
    } catch {
      return false
    }
  }

  const releaseTool = (): void => {
    disposeTool?.()
    disposeTool = undefined
    toolUsesSkill = undefined
  }
  const releaseSkill = (): void => {
    disposeSkill?.()
    disposeSkill = undefined
  }

  const apply = (wanted: boolean): void => {
    // skill 只服务于工具；开关关闭或 tools 服务缺席时两者都不该留下。
    if (!wanted || tools === undefined) {
      releaseSkill()
      releaseTool()
      return
    }
    if (skills !== undefined && disposeSkill === undefined) {
      disposeSkill = actions.registerSkill(skills)
    }
    if (skills === undefined && disposeSkill !== undefined) releaseSkill()
    const guideInSkill = disposeSkill !== undefined && hasSkillLoader(tools)
    if (disposeTool !== undefined && toolUsesSkill !== guideInSkill) releaseTool()
    if (disposeTool === undefined) {
      disposeTool = actions.registerTool(tools, { guideInSkill })
      toolUsesSkill = guideInSkill
    }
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
    sync(wanted) {
      pendingWanted = wanted
      // tools.register()/its disposer emit tools/change synchronously while
      // index.ts re-syncs on that event. Defer the nested call to the outer
      // loop so a torn-down tool cannot be re-registered half-way through
      // releaseTool(), and the state machine settles on the newest answer.
      if (syncing) return
      syncing = true
      try {
        while (pendingWanted !== undefined) {
          const next = pendingWanted
          pendingWanted = undefined
          apply(next)
        }
      } finally {
        syncing = false
      }
    },
    dispose() {
      pendingWanted = undefined
      releaseTool()
      releaseSkill()
      tools = undefined
      skills = undefined
    },
  }
}
