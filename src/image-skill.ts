/**
 * `workbuddy-draw-image` 运行时 skill：承载生图工具的完整说明书。
 *
 * 工具 schema 每次请求都会发给模型，而 7106 字符的规则只在真正画图时才用得上。
 * 部署方显式开启 `runtimeSkillGuides` 且宿主 skills 服务注册成功时，插件才把完整
 * 规则注册成 runtime skill，工具 description 只留入口与关键护栏；模型需要画图时
 * 再由宿主提供的 skill 加载工具读取全文。开关默认关闭，skills 服务缺席或注册
 * 失败时由调用方保留完整 description，旧宿主行为不变。
 *
 * @module dsh-connect-workbuddy/image-skill
 */

import { WORKBUDDY_IMAGE_SKILL_NAME, workBuddyImageGuide } from './image-tool.ts'
import {
  registerRuntimeSkill,
  type SkillRegistrationLike,
  type SkillsServiceLike,
} from './runtime-skill.ts'

export type { SkillsServiceLike } from './runtime-skill.ts'

/** skill 目录里展示的一行描述：既让模型知道何时加载，也不把长规则拉回目录。 */
export const WORKBUDDY_IMAGE_SKILL_DESCRIPTION =
  '用 WorkBuddy 生图或改图的完整规则：报价、扣费确认、size 档位、改图和结果展示。'

/** 运行时 skill 的注册形状（与公共底座的 SkillRegistrationLike 相同）。 */
export type ImageSkillRegistration = SkillRegistrationLike

/** 把完整说明书注册成运行时 skill；失败返回 undefined 供调用方回退。 */
export function registerWorkBuddyImageSkill(
  skills: SkillsServiceLike,
  logger?: { warn(message: string): void },
): (() => void) | undefined {
  return registerRuntimeSkill(skills, {
    name: WORKBUDDY_IMAGE_SKILL_NAME,
    description: WORKBUDDY_IMAGE_SKILL_DESCRIPTION,
    content: workBuddyImageGuide(),
    ...logger === undefined ? {} : { logger },
  })
}
