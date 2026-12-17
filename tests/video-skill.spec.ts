/**
 * 视频工具上下文瘦身：完整说明书迁入运行时 skill，工具只发精简 schema。
 *
 * 守三件事：
 *  1. 精简 schema 确实把 766 tokens 的常驻占用降下来，同时 12 个参数的结构与 required 不变。
 *  2. 运行时 skill 正文使用去重压缩版，保留全部行为规则并显著短于旧版完整说明书。
 *  3. 真实 apply 接线：视频开关翻转、skills 服务缺席/晚到时的工具与 skill 状态。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as WorkBuddy from '../src/index.ts'
import {
  WORKBUDDY_IMAGE_SKILL_NAME,
  WORKBUDDY_IMAGE_SLIM_DESCRIPTION,
  WORKBUDDY_IMAGE_TOOL_NAME,
} from '../src/image-tool.ts'
import {
  WORKBUDDY_VIDEO_SKILL_NAME,
  WORKBUDDY_VIDEO_SLIM_DESCRIPTION,
  WORKBUDDY_VIDEO_TOOL_NAME,
  createVideoTool,
  registerWorkBuddyVideoTool,
  workBuddyVideoGuide,
  type VideoToolDeps,
  type VideoToolDefinition,
} from '../src/video-tool.ts'
import {
  WORKBUDDY_VIDEO_SKILL_DESCRIPTION,
  registerWorkBuddyVideoSkill,
} from '../src/video-skill.ts'
import type { SkillRegistrationLike, SkillsServiceLike } from '../src/runtime-skill.ts'

const EMPTY_DEPS = {} as VideoToolDeps

/** 与 DSH token meter 对工具 schema 的固定密度估算同口径。 */
function schemaTokens(definition: Pick<VideoToolDefinition, 'name' | 'description' | 'parameters'>): number {
  const schema = JSON.stringify([{
    name: definition.name,
    description: definition.description,
    parameters: definition.parameters,
  }])
  return Math.ceil(schema.length / 4) + 4
}

const VIDEO_PARAM_NAMES = [
  'prompt', 'image', 'last_image', 'reference_images', 'reference_videos', 'reference_audios',
  'model', 'seconds', 'resolution', 'aspect_ratio', 'negative_prompt', 'enable_audio',
]

describe('视频工具精简模式：只保留入口与短参数说明', () => {
  it('description 压缩到一两句话并指向运行时 skill', () => {
    const full = createVideoTool(EMPTY_DEPS)
    const slim = createVideoTool(EMPTY_DEPS, { guideInSkill: true })
    expect(slim.name).toBe(WORKBUDDY_VIDEO_TOOL_NAME)
    expect(slim.description).toBe(WORKBUDDY_VIDEO_SLIM_DESCRIPTION)
    expect(slim.description).toContain(WORKBUDDY_VIDEO_SKILL_NAME)
    expect(slim.description.length).toBeLessThan(160)
    expect(slim.description).not.toContain('model 默认留空')
    expect(slim.description).not.toContain('十二个参数')
  })

  it('DSH 估算的常驻 tokens 从 766 降到 350 以内', () => {
    const full = createVideoTool(EMPTY_DEPS)
    const slim = createVideoTool(EMPTY_DEPS, { guideInSkill: true })
    expect(schemaTokens(full)).toBe(766)
    expect(schemaTokens(slim)).toBeLessThan(350)
  })

  it('12 个参数的名称、顺序、类型、items、required 与完整模式完全一致', () => {
    const full = createVideoTool(EMPTY_DEPS)
    const slim = createVideoTool(EMPTY_DEPS, { guideInSkill: true })
    const fullProps = (full.parameters['properties'] as Record<string, Record<string, unknown>>)
    const slimProps = (slim.parameters['properties'] as Record<string, Record<string, unknown>>)
    expect(Object.keys(slimProps)).toEqual(VIDEO_PARAM_NAMES)
    expect(Object.keys(fullProps)).toEqual(VIDEO_PARAM_NAMES)
    expect(slim.parameters['type']).toBe(full.parameters['type'])
    expect(slim.parameters['required']).toEqual(full.parameters['required'])
    expect(slim.parameters['additionalProperties']).toBe(full.parameters['additionalProperties'])
    for (const name of VIDEO_PARAM_NAMES) {
      const { description: _slimDescription, ...slimRest } = slimProps[name] as Record<string, unknown>
      const { description: _fullDescription, ...fullRest } = fullProps[name] as Record<string, unknown>
      expect(slimRest).toEqual(fullRest)
    }
  })

  it('参数说明只留短句，长规则交给 skill 正文', () => {
    const slim = createVideoTool(EMPTY_DEPS, { guideInSkill: true })
    const props = slim.parameters['properties'] as Record<string, { description?: string }>
    for (const name of VIDEO_PARAM_NAMES) {
      expect((props[name]?.description ?? '').length).toBeLessThan(70)
    }
    expect(props['reference_images']?.description ?? '').not.toContain('maxReferenceImages')
    expect(props['seconds']?.description ?? '').not.toContain('minSeconds')
    expect(props['aspect_ratio']?.description ?? '').not.toContain('aspectRatios')
    expect(JSON.stringify(slim.parameters).length).toBeLessThan(1300)
  })

  it('缺省模式仍返回完整说明书，旧宿主与降级路径行为不变', () => {
    const tool = createVideoTool(EMPTY_DEPS)
    expect(tool.description).toContain('model 默认留空')
    expect(tool.description).toContain('十二个参数')
    const props = tool.parameters['properties'] as Record<string, { description?: string }>
    expect(props['reference_images']?.description ?? '').toContain('maxReferenceImages')
  })
})

describe('运行时 skill 正文：保留全部规则的去重压缩版', () => {
  it('workBuddyVideoGuide 使用压缩版，保留关键规则并短于旧版完整说明书', () => {
    const full = createVideoTool(EMPTY_DEPS)
    const guide = workBuddyVideoGuide()
    expect(guide).not.toBe(full.description)
    expect(guide.length).toBeLessThan(2000)
    expect(guide).toContain('首尾帧模式')
    expect(guide).toContain('参考模式')
    expect(guide).toContain('十二个参数')
    expect(guide).toContain('maxReferenceImages')
    expect(guide).toContain('framesExclusiveWithReferenceMaterials')
    expect(guide).toContain('minSeconds..maxSeconds')
    expect(guide).toContain('videoGeneration.resolutions')
    expect(guide).toContain('aspectRatios')
    expect(guide).toContain('enable_audio')
    expect(guide).toContain('credit')
    expect(guide).not.toContain('prompt 参数：')
    expect(guide).not.toContain('model 参数：')
    expect(guide).not.toContain('image 参数：')
  })
})

describe('registerWorkBuddyVideoSkill', () => {
  it('注册为插件 runtime skill，仅模型可加载，并返回 disposer', () => {
    const calls: SkillRegistrationLike[] = []
    let disposed = 0
    const skills: SkillsServiceLike = {
      register(skill) {
        calls.push(skill)
        return () => { disposed++ }
      },
    }
    const dispose = registerWorkBuddyVideoSkill(skills)
    expect(typeof dispose).toBe('function')
    expect(calls).toHaveLength(1)
    const skill = calls[0]!
    expect(skill.name).toBe(WORKBUDDY_VIDEO_SKILL_NAME)
    expect(skill.name).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
    expect(skill.description).toBe(WORKBUDDY_VIDEO_SKILL_DESCRIPTION)
    expect(skill.content).toBe(workBuddyVideoGuide())
    expect(skill.source).toBe('runtime')
    expect(skill.provider).toBe('dsh-connect-workbuddy')
    expect(skill.invocation).toEqual({ modelInvocable: true, userInvocable: false })
    dispose?.()
    expect(disposed).toBe(1)
  })

  it('skills.register 抛错时返回 undefined 并告警，由调用方回退完整描述', () => {
    const warnings: string[] = []
    const skills: SkillsServiceLike = {
      register() { throw new Error('boom') },
    }
    const dispose = registerWorkBuddyVideoSkill(skills, { warn: message => warnings.push(message) })
    expect(dispose).toBeUndefined()
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain(WORKBUDDY_VIDEO_SKILL_NAME)
    expect(warnings[0]).toContain('boom')
  })
})

describe('registerWorkBuddyVideoTool 透传 guideInSkill', () => {
  function capture() {
    let definition: VideoToolDefinition | undefined
    let disposed = 0
    const tools = {
      register(input: unknown) {
        definition = input as VideoToolDefinition
        return () => { disposed++ }
      },
    }
    return { tools, get definition() { return definition }, get disposed() { return disposed } }
  }

  it('guideInSkill: true 注册精简 schema，缺省注册完整 schema', () => {
    const slim = capture()
    const dispose = registerWorkBuddyVideoTool(slim.tools, EMPTY_DEPS, { guideInSkill: true })
    expect(slim.definition?.description).toBe(WORKBUDDY_VIDEO_SLIM_DESCRIPTION)
    expect(typeof dispose).toBe('function')
    dispose?.()
    expect(slim.disposed).toBe(1)
    const full = capture()
    registerWorkBuddyVideoTool(full.tools, EMPTY_DEPS)
    expect(full.definition?.description).toContain('十二个参数')
  })
})

/**
 * 真实 apply() 的接线测试：视频工具有独立的画面开关与运行时 skill，和生图互不干扰。
 */
class MemorySettings extends Service {
  constructor(ctx: Context) { super(ctx, 'settings') }
  configure() { return () => {} }
  describe() { return [] }
}

class FakeTools extends Service {
  readonly registered = new Map<string, { name: string; description: string; parameters: Record<string, unknown> }>()
  skillLoaderPresent = true
  constructor(ctx: Context) { super(ctx, 'tools') }
  register(definition: unknown): () => void {
    const tool = definition as { name: string; description: string; parameters: Record<string, unknown> }
    this.registered.set(tool.name, tool)
    return () => {
      if (this.registered.get(tool.name) === tool) this.registered.delete(tool.name)
    }
  }
  get(name: string): unknown {
    if (name === 'skill') return this.skillLoaderPresent ? { name: 'skill', execute: async () => undefined } : undefined
    return this.registered.get(name)
  }
  setSkillLoaderPresent(present: boolean): void {
    this.skillLoaderPresent = present
    ;(this.ctx as unknown as { emit(name: string): void }).emit('tools/change')
  }
}

class FakeSkills extends Service {
  readonly registered = new Map<string, SkillRegistrationLike>()
  constructor(ctx: Context) { super(ctx, 'skills') }
  register(skill: SkillRegistrationLike): () => void {
    this.registered.set(skill.name, skill)
    return () => {
      if (this.registered.get(skill.name) === skill) this.registered.delete(skill.name)
    }
  }
}

async function cnOnlyAuthFile(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'wb-video-skill-'))
  const dir = join(root, 'auth')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'workbuddy-desktop.info'), JSON.stringify({
    account: { uid: 'uid-1', uin: '100000000001', nickname: 'Alpha', enterpriseId: '' },
    auth: {
      accessToken: 'token-alpha', refreshToken: 'refresh-alpha', tokenType: 'Bearer',
      domain: 'www.codebuddy.cn', expiresAt: Date.now() + 86_400_000,
      refreshExpiresAt: Date.now() + 7 * 86_400_000,
    },
  }), 'utf8')
  return join(dir, 'workbuddy-desktop.info')
}

let liveContext: Context | undefined
let liveConfig: Record<string, unknown> = {}
afterEach(async () => {
  await liveContext?.fiber.dispose()
  liveContext = undefined
  liveConfig = {}
})

describe('视频工具 apply 接线（真实 Cordis Context）', () => {
  it('开启视频时注册视频 skill 与精简视频工具，关掉后撤掉两者且不影响生图', async () => {
    const authFile = await cnOnlyAuthFile()
    const ctx = new Context()
    liveContext = ctx
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(MemorySettings)
    await ctx.plugin(FakeTools)
    await ctx.plugin(FakeSkills)
    const tools = ctx.get('tools') as unknown as FakeTools
    const skills = ctx.get('skills') as unknown as FakeSkills
    liveConfig = {
      authFile,
      regions: { cn: { enabled: true, imageToolEnabled: true, videoToolEnabled: true } },
    }
    WorkBuddy.apply(ctx, liveConfig as WorkBuddy.Config)

    await expect.poll(() => tools.registered.get(WORKBUDDY_VIDEO_TOOL_NAME)?.description)
      .toBe(WORKBUDDY_VIDEO_SLIM_DESCRIPTION)
    await expect.poll(() => tools.registered.get(WORKBUDDY_IMAGE_TOOL_NAME)?.description)
      .toBe(WORKBUDDY_IMAGE_SLIM_DESCRIPTION)
    expect(skills.registered.get(WORKBUDDY_VIDEO_SKILL_NAME)?.content).toContain('十二个参数')
    expect(skills.registered.get(WORKBUDDY_IMAGE_SKILL_NAME)?.content).toContain('【size（必填）】')

    liveConfig.regions = { cn: { enabled: true, imageToolEnabled: true, videoToolEnabled: false } }
    ;(ctx as unknown as { emit(name: string): void }).emit('loader/volatile-update')
    await expect.poll(() => tools.registered.has(WORKBUDDY_VIDEO_TOOL_NAME)).toBe(false)
    expect(skills.registered.has(WORKBUDDY_VIDEO_SKILL_NAME)).toBe(false)
    expect(tools.registered.get(WORKBUDDY_IMAGE_TOOL_NAME)?.description).toBe(WORKBUDDY_IMAGE_SLIM_DESCRIPTION)
    expect(skills.registered.has(WORKBUDDY_IMAGE_SKILL_NAME)).toBe(true)

    liveConfig.regions = { cn: { enabled: true, imageToolEnabled: false, videoToolEnabled: true } }
    ;(ctx as unknown as { emit(name: string): void }).emit('loader/volatile-update')
    await expect.poll(() => tools.registered.get(WORKBUDDY_VIDEO_TOOL_NAME)?.description)
      .toBe(WORKBUDDY_VIDEO_SLIM_DESCRIPTION)
    expect(skills.registered.has(WORKBUDDY_VIDEO_SKILL_NAME)).toBe(true)
    expect(tools.registered.has(WORKBUDDY_IMAGE_TOOL_NAME)).toBe(false)
    expect(skills.registered.has(WORKBUDDY_IMAGE_SKILL_NAME)).toBe(false)
  })

  it('没有 skills 服务时视频工具用完整描述兜底，skills 晚到后自动换成精简版', async () => {
    const authFile = await cnOnlyAuthFile()
    const ctx = new Context()
    liveContext = ctx
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(MemorySettings)
    await ctx.plugin(FakeTools)
    const tools = ctx.get('tools') as unknown as FakeTools
    liveConfig = { authFile, regions: { cn: { enabled: true, videoToolEnabled: true } } }
    WorkBuddy.apply(ctx, liveConfig as WorkBuddy.Config)

    await expect.poll(() => tools.registered.get(WORKBUDDY_VIDEO_TOOL_NAME)?.description)
      .toContain('十二个参数')
    expect(tools.registered.get(WORKBUDDY_VIDEO_TOOL_NAME)?.description.length).toBeGreaterThan(700)

    await ctx.plugin(FakeSkills)
    const skills = ctx.get('skills') as unknown as FakeSkills
    await expect.poll(() => tools.registered.get(WORKBUDDY_VIDEO_TOOL_NAME)?.description)
      .toBe(WORKBUDDY_VIDEO_SLIM_DESCRIPTION)
    expect(skills.registered.get(WORKBUDDY_VIDEO_SKILL_NAME)?.content).toContain('十二个参数')
  })

  it('skills 存在但 skill 加载工具缺失时视频工具保留完整描述，加载工具出现后再切精简', async () => {
    const authFile = await cnOnlyAuthFile()
    const ctx = new Context()
    liveContext = ctx
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(MemorySettings)
    await ctx.plugin(FakeTools)
    await ctx.plugin(FakeSkills)
    const tools = ctx.get('tools') as unknown as FakeTools
    const skills = ctx.get('skills') as unknown as FakeSkills
    tools.skillLoaderPresent = false
    liveConfig = { authFile, regions: { cn: { enabled: true, videoToolEnabled: true } } }
    WorkBuddy.apply(ctx, liveConfig as WorkBuddy.Config)

    await expect.poll(() => skills.registered.has(WORKBUDDY_VIDEO_SKILL_NAME)).toBe(true)
    expect(skills.registered.get(WORKBUDDY_VIDEO_SKILL_NAME)?.content).toContain('十二个参数')
    expect(tools.registered.get(WORKBUDDY_VIDEO_TOOL_NAME)?.description).toContain('十二个参数')

    tools.setSkillLoaderPresent(true)
    await expect.poll(() => tools.registered.get(WORKBUDDY_VIDEO_TOOL_NAME)?.description)
      .toBe(WORKBUDDY_VIDEO_SLIM_DESCRIPTION)

    tools.setSkillLoaderPresent(false)
    await expect.poll(() => tools.registered.get(WORKBUDDY_VIDEO_TOOL_NAME)?.description)
      .toContain('十二个参数')
    expect(tools.registered.get(WORKBUDDY_VIDEO_TOOL_NAME)?.description.length).toBeGreaterThan(700)
  })
})
