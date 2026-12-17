/**
 * 运行时 skill 注册的公共底座：生图与视频工具各把自己的完整说明书注册成
 * DSH runtime skill，这里收拢结构类型、字段形状与失败告警。
 *
 * 只使用宿主服务的结构子集，不 import `@deepseek-ai/dsh-skill`，与工具侧
 * 对 `tools` 服务的处理同一边界：少一个新 peer 依赖，也不绑定某个宿主版本的导出。
 *
 * @module dsh-connect-workbuddy/runtime-skill
 */

/**
 * 模型侧加载 skill 正文的工具名。
 *
 * 运行时 skill 只登记在 skills registry 里，真正把正文交给模型的是
 * `@deepseek-ai/dsh-tool-skill` 注册的 `skill` 工具；registry 本身不提供
 * 加载入口。所以「skills.register() 成功」不等于「模型能读到正文」，判断
 * 能否使用精简 description 时必须同时确认这个工具当前可见。
 */
export const SKILL_LOADER_TOOL_NAME = 'skill'

/** 宿主 `skills.register()` 接受的字段子集（对应 `SkillRegistration`）。 */
export interface SkillRegistrationLike {
  readonly name: string
  readonly description: string
  readonly content: string
  readonly source: string
  readonly provider: string
  readonly invocation: {
    readonly modelInvocable: boolean
    readonly userInvocable: boolean
  }
}

/** 宿主 skills 服务里这些模块用到的那一个方法。 */
export interface SkillsServiceLike {
  register(skill: SkillRegistrationLike): (() => void) | undefined
}

/**
 * 注册一个仅供模型按需加载的运行时 skill。
 *
 * 返回 disposer；服务返回非函数或抛错时返回 undefined 并记一条警告，调用方
 * 据此回退到完整工具描述。`userInvocable: false`：不额外暴露用户斜杠命令，
 * 避免在输入框里多出入口；模型通过 `skill` 工具按目录描述加载。
 */
export function registerRuntimeSkill(
  skills: SkillsServiceLike,
  options: {
    readonly name: string
    readonly description: string
    readonly content: string
    readonly logger?: { warn(message: string): void }
  },
): (() => void) | undefined {
  try {
    const dispose = skills.register({
      name: options.name,
      description: options.description,
      content: options.content,
      source: 'runtime',
      provider: 'dsh-connect-workbuddy',
      invocation: { modelInvocable: true, userInvocable: false },
    })
    return typeof dispose === 'function' ? dispose : undefined
  } catch (error: unknown) {
    options.logger?.warn(
      `dsh-connect-workbuddy: 注册 ${options.name} 失败: `
      + (error instanceof Error ? error.message : String(error)),
    )
    return undefined
  }
}
