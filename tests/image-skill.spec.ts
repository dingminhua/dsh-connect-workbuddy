/**
 * 生图工具上下文瘦身：完整说明书迁入运行时 skill，工具只发精简 schema。
 *
 * 这份测试守三件事：
 *  1. 精简 schema 的常驻 token 确实降下来，同时参数结构与校验规则不变。
 *  2. 运行时 skill 正文使用去重压缩版，保留全部行为规则并显著短于完整回退 description。
 *  3. tools / skills 两个服务晚到、开关翻转、注册失败、服务卸载时的注册状态。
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
  createImageTool,
  registerWorkBuddyImageTool,
  workBuddyImageGuide,
  type ImageToolDeps,
  type ImageToolDefinition,
} from '../src/image-tool.ts'
import {
  WORKBUDDY_IMAGE_SKILL_DESCRIPTION,
  registerWorkBuddyImageSkill,
  type ImageSkillRegistration,
  type SkillsServiceLike,
} from '../src/image-skill.ts'
import { createOptionalToolSurface, type ToolsServiceLike } from '../src/optional-tool-surface.ts'

function deps(): ImageToolDeps {
  return {
    resolveCredential: async () => undefined,
    listMediaModels: async () => [],
    generateImage: async () => ({ url: 'https://cos.example/a.png', credit: 5.71 }),
    editImage: async () => ({ url: 'https://cos.example/edited.png', credit: 5.71 }),
    logger: { warn: () => {} },
  }
}

/** 与 DSH token meter 对工具 schema 的固定密度估算同口径。 */
function schemaTokens(definition: Pick<ImageToolDefinition, 'name' | 'description' | 'parameters'>): number {
  const schema = JSON.stringify([{
    name: definition.name,
    description: definition.description,
    parameters: definition.parameters,
  }])
  return Math.ceil(schema.length / 4) + 4
}

describe('精简模式：工具 schema 只保留入口与护栏', () => {
  it('description 压缩到一两句话并指向运行时 skill', () => {
    const full = createImageTool(deps())
    const slim = createImageTool(deps(), { guideInSkill: true })
    expect(slim.name).toBe(WORKBUDDY_IMAGE_TOOL_NAME)
    expect(slim.description).toBe(WORKBUDDY_IMAGE_SLIM_DESCRIPTION)
    expect(slim.description).toContain(WORKBUDDY_IMAGE_SKILL_NAME)
    expect(slim.description.length).toBeLessThan(160)
    expect(slim.description).not.toContain('5.71')
    expect(slim.description).not.toContain('(d) size')
  })

  it('DSH 估算的常驻 tokens 从约 2.1k 降到 200 以内', () => {
    const full = createImageTool(deps())
    const slim = createImageTool(deps(), { guideInSkill: true })
    expect(schemaTokens(full)).toBe(2104)
    expect(schemaTokens(slim)).toBeLessThan(200)
  })

  it('参数结构、pattern、required 与完整模式完全一致', () => {
    const full = createImageTool(deps())
    const slim = createImageTool(deps(), { guideInSkill: true })
    const fullProps = (full.parameters['properties'] as Record<string, Record<string, unknown>>)
    const slimProps = (slim.parameters['properties'] as Record<string, Record<string, unknown>>)
    expect(slim.parameters['type']).toBe(full.parameters['type'])
    expect(slim.parameters['required']).toEqual(full.parameters['required'])
    expect(slim.parameters['additionalProperties']).toBe(full.parameters['additionalProperties'])
    expect(Object.keys(slimProps)).toEqual(Object.keys(fullProps))
    for (const name of Object.keys(fullProps)) {
      const { description: _slimDescription, ...slimRest } = slimProps[name] as Record<string, unknown>
      const { description: _fullDescription, ...fullRest } = fullProps[name] as Record<string, unknown>
      expect(slimRest).toEqual(fullRest)
    }
  })

  it('参数说明只留短句，长细节交给 skill 正文', () => {
    const slim = createImageTool(deps(), { guideInSkill: true })
    const props = slim.parameters['properties'] as Record<string, { description?: string }>
    for (const name of ['prompt', 'size', 'image', 'model']) {
      expect((props[name]?.description ?? '').length).toBeLessThan(80)
    }
    expect(props['image']?.description ?? '').not.toContain('C:\\\\abs\\\\a.png')
    expect(props['size']?.description ?? '').not.toContain('4,194,304')
    expect(JSON.stringify(slim.parameters).length).toBeLessThan(500)
  })

  it('缺省模式仍返回完整说明书，旧宿主与降级路径行为不变', () => {
    const tool = createImageTool(deps())
    expect(tool.description).toContain('(d) size 怎么填（必填）')
    const props = tool.parameters['properties'] as Record<string, { description?: string }>
    expect(props['image']?.description ?? '').toContain('C:\\\\abs\\\\a.png')
  })
})

describe('运行时 skill 正文：保留全部规则的去重压缩版', () => {
  it('workBuddyImageGuide 使用压缩版，保留关键规则并短于完整回退 description', () => {
    const full = createImageTool(deps())
    const guide = workBuddyImageGuide()
    expect(guide).not.toBe(full.description)
    expect(guide.length).toBeLessThan(6000)
    expect(guide.length).toBeLessThan(full.description.length)
    expect(guide).toContain('【通用】')
    expect(guide).toContain('以下「必须先等用户明确同意」只有七条')
    expect(guide).toContain('【画什么】')
    expect(guide).toContain('【报价】')
    expect(guide).toContain('【区域】')
    expect(guide).toContain('【size（必填）】')
    expect(guide).toContain('【image】')
    expect(guide).toContain('【model】')
    expect(guide).toContain('【计费边界与返回】')
    expect(guide).toContain('两边各 512–2560')
    expect(guide).toContain('C:\\\\abs\\\\a.png')
    expect(guide).toContain('空串也算空')
    expect(guide).toContain('hunyuan-image-v3.0')
    expect(guide).toContain('INVALID_ARGS')
    expect(guide).toContain('5:1')
    // 旧版把四个参数说明整段追加在正文末尾；压缩版已把这些细节并入【image】【model】等章节。
    expect(guide).not.toContain('prompt 参数：')
    expect(guide).not.toContain('size 参数：')
    expect(guide).not.toContain('image 参数：')
    expect(guide).not.toContain('model 参数：')
    // 水印模型的价格只保留一处，其他位置改用指引，避免同一段代价说两遍。
    expect(guide.match(/11\.1/g)?.length).toBe(1)
  })
})

describe('registerWorkBuddyImageSkill', () => {
  it('注册为插件 runtime skill，仅模型可加载，并返回 disposer', () => {
    const calls: ImageSkillRegistration[] = []
    let disposed = 0
    const skills: SkillsServiceLike = {
      register(skill) {
        calls.push(skill)
        return () => { disposed++ }
      },
    }
    const dispose = registerWorkBuddyImageSkill(skills)
    expect(typeof dispose).toBe('function')
    expect(calls).toHaveLength(1)
    const skill = calls[0]!
    expect(skill.name).toBe(WORKBUDDY_IMAGE_SKILL_NAME)
    expect(skill.name).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
    expect(skill.description).toBe(WORKBUDDY_IMAGE_SKILL_DESCRIPTION)
    expect(skill.content).toBe(workBuddyImageGuide())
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
    const dispose = registerWorkBuddyImageSkill(skills, { warn: message => warnings.push(message) })
    expect(dispose).toBeUndefined()
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain(WORKBUDDY_IMAGE_SKILL_NAME)
    expect(warnings[0]).toContain('boom')
  })

  it('skills.register 返回非函数时按注册失败处理', () => {
    const skills = { register: () => undefined } as unknown as SkillsServiceLike
    expect(registerWorkBuddyImageSkill(skills)).toBeUndefined()
  })
})

describe('registerWorkBuddyImageTool 透传 guideInSkill', () => {
  function capture() {
    let definition: ImageToolDefinition | undefined
    let disposed = 0
    const tools = {
      register(input: unknown) {
        definition = input as ImageToolDefinition
        return () => { disposed++ }
      },
    }
    return { tools, get definition() { return definition }, get disposed() { return disposed } }
  }

  it('guideInSkill: true 注册精简 schema', () => {
    const cap = capture()
    const dispose = registerWorkBuddyImageTool(cap.tools, deps(), { guideInSkill: true })
    expect(cap.definition?.description).toBe(WORKBUDDY_IMAGE_SLIM_DESCRIPTION)
    expect(typeof dispose).toBe('function')
    dispose?.()
    expect(cap.disposed).toBe(1)
  })

  it('缺省注册完整 schema', () => {
    const cap = capture()
    registerWorkBuddyImageTool(cap.tools, deps())
    expect(cap.definition?.description).toContain('(d) size 怎么填（必填）')
  })
})

describe('optional-tool-surface 同步状态机', () => {
  function recorder() {
    const toolCalls: { guideInSkill?: boolean }[] = []
    const toolDisposers: number[] = []
    const skillCalls: number[] = []
    let skillDisposed = 0
    const actions = {
      registerTool: (_tools: ToolsServiceLike, options: { guideInSkill?: boolean }) => {
        toolCalls.push(options)
        const index = toolCalls.length
        return () => { toolDisposers.push(index) }
      },
      registerSkill: (_skills: SkillsServiceLike) => {
        skillCalls.push(skillCalls.length + 1)
        return () => { skillDisposed++ }
      },
    }
    return { actions, toolCalls, toolDisposers, skillCalls, get skillDisposed() { return skillDisposed } }
  }

  const skillLoader = { name: 'skill', execute: async () => undefined }
  const fakeTools: ToolsServiceLike = {
    register: () => () => {},
    get: name => name === 'skill' ? skillLoader : undefined,
  }
  const fakeSkills: SkillsServiceLike = { register: () => () => {} }

  it('服务晚到：tools 先到用完整描述，skills 到位后换成精简描述', () => {
    const rec = recorder()
    const sync = createOptionalToolSurface(rec.actions)
    sync.sync(true)
    expect(rec.toolCalls).toHaveLength(0)
    sync.setTools(fakeTools)
    sync.sync(true)
    expect(rec.toolCalls).toEqual([{ guideInSkill: false }])
    expect(rec.skillCalls).toHaveLength(0)
    sync.setSkills(fakeSkills)
    sync.sync(true)
    expect(rec.skillCalls).toHaveLength(1)
    expect(rec.toolCalls).toEqual([{ guideInSkill: false }, { guideInSkill: true }])
    expect(rec.toolDisposers).toEqual([1])
  })

  it('开关翻转：关掉撤掉工具与 skill，再开启两者回来', () => {
    const rec = recorder()
    const sync = createOptionalToolSurface(rec.actions)
    sync.setTools(fakeTools)
    sync.setSkills(fakeSkills)
    sync.sync(true)
    expect(rec.toolCalls).toHaveLength(1)
    expect(rec.skillCalls).toHaveLength(1)
    sync.sync(false)
    expect(rec.toolDisposers).toEqual([1])
    expect(rec.skillDisposed).toBe(1)
    sync.sync(true)
    expect(rec.toolCalls).toHaveLength(2)
    expect(rec.skillCalls).toHaveLength(2)
    expect(rec.toolCalls[1]).toEqual({ guideInSkill: true })
  })

  it('skills 注册失败时工具仍以完整描述注册', () => {
    const calls: { guideInSkill?: boolean }[] = []
    const sync = createOptionalToolSurface({
      registerTool: (_tools, options) => {
        calls.push(options)
        return () => {}
      },
      registerSkill: () => undefined,
    })
    sync.setTools(fakeTools)
    sync.setSkills(fakeSkills)
    sync.sync(true)
    expect(calls).toEqual([{ guideInSkill: false }])
  })

  it('skills 服务卸载：撤掉 skill 并把工具换回完整描述', () => {
    const rec = recorder()
    const sync = createOptionalToolSurface(rec.actions)
    sync.setTools(fakeTools)
    sync.setSkills(fakeSkills)
    sync.sync(true)
    expect(rec.toolCalls).toEqual([{ guideInSkill: true }])
    sync.setSkills(undefined)
    sync.sync(true)
    expect(rec.skillDisposed).toBe(1)
    expect(rec.toolCalls).toEqual([{ guideInSkill: true }, { guideInSkill: false }])
    expect(rec.toolDisposers).toEqual([1])
  })

  it('tools 服务卸载会连带撤掉 skill 与工具', () => {
    const rec = recorder()
    const sync = createOptionalToolSurface(rec.actions)
    sync.setTools(fakeTools)
    sync.setSkills(fakeSkills)
    sync.sync(true)
    sync.setTools(undefined)
    expect(rec.toolDisposers).toEqual([1])
    expect(rec.skillDisposed).toBe(1)
    sync.sync(true)
    expect(rec.toolCalls).toHaveLength(1)
    expect(rec.skillCalls).toHaveLength(1)
  })

  it('skills 注册成功但模型侧没有可调用的 skill 工具时保留完整描述', () => {
    // THE REVIEW BLOCKER. skills.register() only stores the definition; the
    // model-facing `skill` tool is what loads it. Missing tool-skill, a root
    // that is not ready yet, a non-callable same-name shadow, or a lookup that
    // throws must all keep the full description rather than sending a slim
    // pointer to a loader the model cannot call.
    const withoutLoader: ToolsServiceLike[] = [
      { register: () => () => {} },
      { register: () => () => {}, get: () => undefined },
      { register: () => () => {}, get: () => ({ name: 'skill' }) },
      { register: () => () => {}, get: () => ({ name: 'some-other-tool', execute: () => undefined }) },
      { register: () => () => {}, get: () => { throw new Error('root registry not selected') } },
    ]
    for (const tools of withoutLoader) {
      const rec = recorder()
      const sync = createOptionalToolSurface(rec.actions)
      sync.setTools(tools)
      sync.setSkills(fakeSkills)
      sync.sync(true)
      expect(rec.skillCalls, 'the skill itself may still be registered').toHaveLength(1)
      expect(rec.toolCalls, 'no callable loader means the full description stays').toEqual([{ guideInSkill: false }])
    }
  })

  it('skill 加载工具出现或消失后重新 sync，会在完整与精简 description 之间切换', () => {
    let loader: unknown
    const tools: ToolsServiceLike = {
      register: () => () => {},
      get: () => loader,
    }
    const rec = recorder()
    const sync = createOptionalToolSurface(rec.actions)
    sync.setTools(tools)
    sync.setSkills(fakeSkills)
    sync.sync(true)
    expect(rec.toolCalls).toEqual([{ guideInSkill: false }])

    loader = skillLoader
    sync.sync(true)
    expect(rec.toolCalls).toEqual([{ guideInSkill: false }, { guideInSkill: true }])

    loader = undefined
    sync.sync(true)
    expect(rec.toolCalls).toEqual([{ guideInSkill: false }, { guideInSkill: true }, { guideInSkill: false }])
    expect(rec.toolDisposers).toEqual([1, 2])
  })

  it('tools.register 期间同步触发 tools/change 重入时收敛，不重复注册', () => {
    const calls: { guideInSkill?: boolean }[] = []
    let reentrant: (() => void) | undefined
    const sync = createOptionalToolSurface({
      registerTool: (_tools, options) => {
        calls.push(options)
        // Real tools.register() emits tools/change synchronously; the Host
        // listener re-enters sync() while the first call is still on the stack.
        reentrant?.()
        return () => {}
      },
      registerSkill: () => () => {},
    })
    sync.setTools(fakeTools)
    sync.setSkills(fakeSkills)
    reentrant = () => sync.sync(true)
    sync.sync(true)
    expect(calls).toEqual([{ guideInSkill: true }])
  })
})

/**
 * 真实 `apply()` 的接线测试：上面的状态机单测看不到 index.ts 有没有把 Host 的
 * tools / skills 服务接进来。这里用 Cordis 的真实 Context 挂两个最小服务替身，
 * 验证服务晚到、开关翻转这两条实际会发生的时序。
 */
class MemorySettings extends Service {
  constructor(ctx: Context) { super(ctx, 'settings') }
  configure() { return () => {} }
  describe() { return [] }
}

class FakeTools extends Service {
  readonly registered = new Map<string, ImageToolDefinition>()
  skillLoaderPresent = true
  constructor(ctx: Context) { super(ctx, 'tools') }
  register(definition: unknown): () => void {
    const tool = definition as ImageToolDefinition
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
  readonly registered = new Map<string, ImageSkillRegistration>()
  constructor(ctx: Context) { super(ctx, 'skills') }
  register(skill: ImageSkillRegistration): () => void {
    this.registered.set(skill.name, skill)
    return () => {
      if (this.registered.get(skill.name) === skill) this.registered.delete(skill.name)
    }
  }
}

async function cnOnlyAuthFile(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'wb-image-skill-'))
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

describe('apply 接线（真实 Cordis Context）', () => {
  it('开启生图时注册 runtime skill 与精简工具，关掉开关后两者都撤掉', async () => {
    const authFile = await cnOnlyAuthFile()
    const ctx = new Context()
    liveContext = ctx
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(MemorySettings)
    await ctx.plugin(FakeTools)
    await ctx.plugin(FakeSkills)
    const tools = ctx.get('tools') as unknown as FakeTools
    const skills = ctx.get('skills') as unknown as FakeSkills
    liveConfig = { authFile, regions: { cn: { enabled: true, imageToolEnabled: true } } }
    WorkBuddy.apply(ctx, liveConfig as WorkBuddy.Config)

    await expect.poll(() => tools.registered.get(WORKBUDDY_IMAGE_TOOL_NAME)?.description)
      .toBe(WORKBUDDY_IMAGE_SLIM_DESCRIPTION)
    expect(tools.registered.get(WORKBUDDY_IMAGE_TOOL_NAME)?.description).not.toContain('(d) size')
    const skill = skills.registered.get(WORKBUDDY_IMAGE_SKILL_NAME)
    expect(skill?.content).toContain('【size（必填）】')
    expect(skill?.content).toContain('C:\\\\abs\\\\a.png')
    expect(skill?.source).toBe('runtime')

    liveConfig.regions = { cn: { enabled: true, imageToolEnabled: false } }
    ;(ctx as unknown as { emit(name: string): void }).emit('loader/volatile-update')
    await expect.poll(() => tools.registered.has(WORKBUDDY_IMAGE_TOOL_NAME)).toBe(false)
    expect(skills.registered.has(WORKBUDDY_IMAGE_SKILL_NAME)).toBe(false)

    liveConfig.regions = { cn: { enabled: true, imageToolEnabled: true } }
    ;(ctx as unknown as { emit(name: string): void }).emit('loader/volatile-update')
    await expect.poll(() => tools.registered.get(WORKBUDDY_IMAGE_TOOL_NAME)?.description)
      .toBe(WORKBUDDY_IMAGE_SLIM_DESCRIPTION)
    expect(skills.registered.has(WORKBUDDY_IMAGE_SKILL_NAME)).toBe(true)
  })

  it('没有 skills 服务时用完整描述兜底，skills 晚到后自动换成精简版', async () => {
    const authFile = await cnOnlyAuthFile()
    const ctx = new Context()
    liveContext = ctx
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(MemorySettings)
    await ctx.plugin(FakeTools)
    const tools = ctx.get('tools') as unknown as FakeTools
    liveConfig = { authFile, regions: { cn: { enabled: true, imageToolEnabled: true } } }
    WorkBuddy.apply(ctx, liveConfig as WorkBuddy.Config)

    await expect.poll(() => tools.registered.get(WORKBUDDY_IMAGE_TOOL_NAME)?.description)
      .toContain('(d) size 怎么填（必填）')
    expect(tools.registered.get(WORKBUDDY_IMAGE_TOOL_NAME)?.description.length).toBeGreaterThan(7000)

    await ctx.plugin(FakeSkills)
    const skills = ctx.get('skills') as unknown as FakeSkills
    await expect.poll(() => tools.registered.get(WORKBUDDY_IMAGE_TOOL_NAME)?.description)
      .toBe(WORKBUDDY_IMAGE_SLIM_DESCRIPTION)
    expect(skills.registered.get(WORKBUDDY_IMAGE_SKILL_NAME)?.content).toContain('【size（必填）】')
  })

  it('skills 存在但 skill 加载工具缺失时保留完整描述，加载工具出现后再切精简，消失后回退', async () => {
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
    liveConfig = { authFile, regions: { cn: { enabled: true, imageToolEnabled: true } } }
    WorkBuddy.apply(ctx, liveConfig as WorkBuddy.Config)

    await expect.poll(() => skills.registered.has(WORKBUDDY_IMAGE_SKILL_NAME)).toBe(true)
    expect(skills.registered.get(WORKBUDDY_IMAGE_SKILL_NAME)?.content).toContain('【size（必填）】')
    expect(tools.registered.get(WORKBUDDY_IMAGE_TOOL_NAME)?.description)
      .toContain('(d) size 怎么填（必填）')

    tools.setSkillLoaderPresent(true)
    await expect.poll(() => tools.registered.get(WORKBUDDY_IMAGE_TOOL_NAME)?.description)
      .toBe(WORKBUDDY_IMAGE_SLIM_DESCRIPTION)

    tools.setSkillLoaderPresent(false)
    await expect.poll(() => tools.registered.get(WORKBUDDY_IMAGE_TOOL_NAME)?.description)
      .toContain('(d) size 怎么填（必填）')
    expect(skills.registered.get(WORKBUDDY_IMAGE_SKILL_NAME)?.content).toContain('【size（必填）】')
  })
})
