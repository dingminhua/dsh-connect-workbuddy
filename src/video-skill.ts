/**
 * `workbuddy-draw-video` 运行时 skill：承载视频工具的完整说明书。
 *
 * 与 `image-skill.ts` 同一机制：仅在部署方显式开启 `runtimeSkillGuides` 且
 * skills 注册成功时把完整规则注册成 runtime skill，工具 schema 只留精简入口；
 * 开关关闭、服务缺席或注册失败时由调用方保留完整 description。
 *
 * @module dsh-connect-workbuddy/video-skill
 */

import { WORKBUDDY_VIDEO_SKILL_NAME, workBuddyVideoGuide } from './video-tool.ts'
import {
  registerRuntimeSkill,
  type SkillRegistrationLike,
  type SkillsServiceLike,
} from './runtime-skill.ts'

/** skill 目录里展示的一行描述。 */
export const WORKBUDDY_VIDEO_SKILL_DESCRIPTION =
  '用 WorkBuddy 生成短视频的完整规则：文生/图生模式、素材引用、参数、计费和结果处理。'

/** 与生图 skill 相同的注册形状。 */
export type VideoSkillRegistration = SkillRegistrationLike

/** 把完整视频说明书注册成运行时 skill；失败返回 undefined 供调用方回退。 */
export function registerWorkBuddyVideoSkill(
  skills: SkillsServiceLike,
  logger?: { warn(message: string): void },
): (() => void) | undefined {
  return registerRuntimeSkill(skills, {
    name: WORKBUDDY_VIDEO_SKILL_NAME,
    description: WORKBUDDY_VIDEO_SKILL_DESCRIPTION,
    content: workBuddyVideoGuide(),
    ...logger === undefined ? {} : { logger },
  })
}
