/**
 * `workbuddy_draw_video`：把 WorkBuddy 的视频生成能力（国内区与国际区各自的
 * `text-to-video` / `image-to-video` 模型）暴露成一个 DSH agent 工具。
 *
 * 与生图工具（一次同步请求就拿回图片）不同，视频是**异步任务**：
 * 先 `submitVideo` 拿到 task id，再 `pollVideoTask` 轮询到 completed，
 * 最后 `downloadVideo` 把每条视频 URL 落成本地 `.mp4`。这一整段都照搬
 * 官方 CLI 的 `VideoService`（submitTask / pollTask / downloadVideos），
 * 详见 docs/VIDEO_GEN.md。
 *
 * 参数 / 选模型层与生图工具几乎完全一致（共用 MEDIA_TAGS、video 标签常量、
 * 媒体目录缓存），所以「接受参数」这部分本插件已经就绪；真正多写的是
 * 上面那段异步执行流程。
 *
 * 为什么手写 ToolDefinition（不 import `@deepseek-ai/dsh-tools` 的 `defineTool`）：
 * 同 image-tool.ts 的注释——宿主 `Tools.register` 只校验 `output.render` 是函数、
 * `output.schema` 是受支持的 JSON Schema，`schemaOf()` 把 `parameters` 原样投影，
 * 手写换来零新 peer 依赖、不会触发 tests/host-peers.spec.ts 对可达图的断言。
 *
 * @module dsh-connect-workbuddy/video-tool
 */

import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { workbuddyAccountId, type WorkBuddyCredential } from './auth.ts'
import {
  MAX_INPUT_IMAGE_BYTES,
  imageDataUrl,
  imageMimeForPath,
  isBareBase64Image,
  parseImageDataUrl,
  sniffImageMime,
} from './image-gen.ts'
import {
  DEFAULT_VIDEO_ASPECT_RATIO,
  DEFAULT_VIDEO_ENABLE_AUDIO,
  DEFAULT_VIDEO_SECONDS,
  VIDEO_TAG_IMAGE_TO_VIDEO,
  VIDEO_TAG_TEXT_TO_VIDEO,
  WorkBuddyVideoError,
  parseSupportedSecondsRange,
  pickVideoModel,
  resolveVideoParams,
  type WorkBuddyMediaModel,
  type WorkBuddyVideoApi,
  type WorkBuddyVideoOutcome,
  type WorkBuddyVideoSubmission,
} from './video-gen.ts'
import { WORKBUDDY_VIDEO_SKILL_GUIDE } from './video-guide.ts'

/** 工具名。宿主禁止 `run_code`，这个名字与其它 connect 插件的命名习惯一致。 */
export const WORKBUDDY_VIDEO_TOOL_NAME = 'workbuddy_draw_video'

/**
 * 承载完整说明书的运行时 skill 名字。
 *
 * 视频工具有 12 个参数，整份 schema 每次请求都会发给模型（DSH 估算约 766
 * tokens），而完整规则只在真正生成视频时才用得上；显式开启
 * `runtimeSkillGuides` 且 skills 注册成功时，插件把规则注册成 runtime skill，
 * 工具 description 与参数说明只留精简入口；默认关闭时保留完整说明。
 */
export const WORKBUDDY_VIDEO_SKILL_NAME = 'workbuddy-draw-video'

/** 精简模式下的工具描述：只负责让模型知道该先加载哪个 skill。 */
export const WORKBUDDY_VIDEO_SLIM_DESCRIPTION =
  '用 WorkBuddy 生成短视频（异步任务，按次扣积分，会真实消耗额度）。'
  + '调用前必须先加载 skill `workbuddy-draw-video`，按其中规则选择模式、填写参数并处理结果；不要为试错连续调用。'

/**
 * 工具单次执行的上限：提交 + 轮询 + 下载。
 *
 * ## 为什么必须比宿主的 600 秒**明显小**（issue #187 的第三种现象）
 *
 * 这个值原本正好是 `600_000`，与宿主自己给工具调用的上限**完全相等**。两者同时到
 * 期，而宿主的计时器先落地：调用被宿主直接掐断，用户看到的是裸的
 * `tool call timed out after 600000ms`——没有 `taskId`、没有 `POLL_TIMEOUT`、没有
 * 任何结构化错误，日志里也找不到是提交卡住还是轮询卡住。
 *
 * 内部超时短于宿主上限，插件就能**先**抛 `POLL_TIMEOUT`，把 task id 带出去。那个
 * id 是这个故障里唯一能拿去问上游的东西，丢掉它等于把可排障的失败变成不可排障的。
 *
 * 570s 而不是更短：正常任务实测几十秒到几分钟，砍太狠会把慢但成功的任务判死。
 */
export const VIDEO_TOOL_TIMEOUT_MS = 570_000
/**
 * 轮询自身上限，同样要短于工具上限。
 *
 * 留 30s 给"抛错 + 下载"，这样即使轮询吃满，工具层也还有时间把 `POLL_TIMEOUT`
 * 连同 task id 返回，而不是让两个 deadline 撞在一起。
 *
 * 导出只为让测试钉住"它确实更短"——这是 issue #187 第三种现象的修复本身，
 * 不是实现细节。
 */
export const VIDEO_POLL_BUDGET_MS = 540_000
/** 媒体模型目录的缓存时长：目录变化很慢，不必每次都重新读一遍。 */
export const VIDEO_MODEL_TTL_MS = 5 * 60_000
/** 下载远程输入图（图生视频时）的上限，不含生视频本身。 */
const VIDEO_INPUT_TIMEOUT_MS = 30_000
/** 失败后的冷却：视频按次扣积分且一次要几十秒，连续重试会烧掉大量积分。 */
const FAILURE_COOLDOWN_MS = 60_000

/** 宿主 ContentBlock 的最小结构（只需要文本块）。 */
export interface VideoToolContentBlock {
  readonly type: 'text'
  readonly text: string
}

/**
 * 宿主 `ToolDefinition` 的结构子集。不 import 宿主类型，避免把插件绑死在
 * 某个宿主版本的类型上。
 */
export interface VideoToolDefinition {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
  readonly output: {
    readonly schema: Record<string, unknown>
    render(args: unknown, value: unknown): VideoToolContentBlock[]
  }
  readonly timeoutMs: number
  execute(args: unknown, exec: VideoToolExec): Promise<Record<string, unknown>>
}

/** 宿主传给 execute 的执行上下文里本工具用得到的部分。 */
export interface VideoToolExec {
  readonly signal?: AbortSignal
}

/** `createVideoTool` 与 `registerWorkBuddyVideoTool` 的呈现选项。 */
export interface VideoToolOptions {
  /**
   * true：工具 schema 使用精简 description 与精简参数说明，完整说明书由插件
   * 注册的 `workbuddy-draw-video` 运行时 skill 承载。
   *
   * false 或缺省：保留旧版的完整说明书。顶层能力开关 `runtimeSkillGuides`
   * 关闭（默认）、skills 服务缺席、注册失败或被卸载时走这条路，模型仍能读到
   * 全部规则；只有部署方显式开启能力开关且注册成功时才走精简路径。
   */
  readonly guideInSkill?: boolean
}

/** 工具运行所需的外部能力，全部由 `src/index.ts` 注入，便于单测替换。 */
export interface VideoToolDeps {
  /** 解析生视频所用区的凭据；该区未登录/未授权则返回 undefined（不要抛异常）。 */
  readonly resolveCredential: () => Promise<WorkBuddyCredential | undefined>
  /**
   * 提交阶段遇到额度耗尽 / 限流（确定没扣费）时换下一个池内账号（issue #351）。
   * 返回 undefined 表示没得换。缺席时保持单账号行为。
   */
  readonly resolveNextCredential?: (
    failed: WorkBuddyCredential,
    code: string,
    triedAccountIds: readonly string[],
  ) => Promise<WorkBuddyCredential | undefined>
  /** 读该凭据所属区的产品配置，返回该区**全部**媒体模型（调用方按 tag 分组）。 */
  readonly listMediaModels: (
    credential: WorkBuddyCredential,
    signal?: AbortSignal,
  ) => Promise<readonly WorkBuddyMediaModel[]>
  /** 提交一次生视频任务，拿回 task id。 */
  readonly submitVideo: (
    credential: WorkBuddyCredential,
    request: {
      readonly model: string
      readonly prompt: string
      readonly seconds: number
      readonly negativePrompt?: string | undefined
      readonly image?: string | undefined
      readonly lastImage?: string | undefined
      readonly referenceImages?: readonly string[] | undefined
      readonly referenceVideos?: readonly string[] | undefined
      readonly referenceAudios?: readonly string[] | undefined
      readonly resolution?: string | undefined
      readonly aspectRatio?: string | undefined
      readonly enableAudio?: boolean | undefined
      /** `'miora'` 时上游走 `/miora/v1` 任务链路（issue #621）；缺省沿用 legacy。 */
      readonly api?: WorkBuddyVideoApi | undefined
    },
    signal?: AbortSignal,
  ) => Promise<WorkBuddyVideoSubmission>
  /** 轮询任务直到完成/失败，返回视频 URL 列表与扣费。 */
  readonly pollVideoTask: (
    credential: WorkBuddyCredential,
    taskId: string,
    signal?: AbortSignal,
    api?: WorkBuddyVideoApi,
  ) => Promise<WorkBuddyVideoOutcome>
  /**
   * 该区在卡片上钉住的模型 id（按 video tag 分开），没钉就返回 undefined。
   *
   * 只在调用方没显式传 `model` 时生效。它与显式参数的区别是「谁写的」：
   * 显式参数是这次调用者写下的名字，写错就该报错；钉住的是用户上一次在卡片上
   * 点的，可能随目录变化（换套餐、换区）已经不存在，所以它失效时静默回落到
   * 组内第一个，而不是让一次生成因为一个过期偏好彻底失败。
   */
  readonly preferredVideoModel?: (
    credential: WorkBuddyCredential,
    tag: string,
  ) => string | undefined
  /** 下载一条视频 URL 到本地，返回绝对路径。 */
  readonly downloadVideo: (
    credential: WorkBuddyCredential,
    url: string,
    signal?: AbortSignal,
  ) => Promise<string>
  readonly logger: { warn(message: string): void }
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {}
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function describeArgType(value: unknown): string {
  if (Array.isArray(value)) return 'array'
  if (value === null) return 'null'
  return typeof value
}

/** 本工具真正认的参数——与 `parameters.properties` 一一对应。 */
const ALLOWED_ARGS: ReadonlySet<string> = new Set([
  'prompt',
  'image',
  'last_image',
  'reference_images',
  'reference_videos',
  'reference_audios',
  'model',
  'seconds',
  'resolution',
  'aspect_ratio',
  'negative_prompt',
  'enable_audio',
])

/**
 * 拒掉 schema 里没有的参数。
 *
 * `additionalProperties: false` 只是写在 schema 里给模型看的：宿主把 `parameters`
 * 原样投影、不代校验，execute 照样会收到从别的生图工具串过来的字段——
 * `size: '1024x1024'`（生图的）、`ratio` / `n` / `return_base64`（agnes 的）、
 * `quality` / `style` 之类。静默忽略的后果是模型以为横竖版生效了，实际出的是
 * 默认 16:9，而视频按次扣积分、一次几十秒，错一次代价很高。
 *
 * 注意 `aspect_ratio` 是本工具**真有**的参数，与生图的 `size` 是同一件事的两种
 * 写法：不要因为生图没有 `aspect_ratio` 就把它也拒掉。
 */
function rejectUnknownArgs(record: Record<string, unknown>): void {
  const unknown = Object.keys(record).filter(key => !ALLOWED_ARGS.has(key))
  if (unknown.length === 0) return
  throw new WorkBuddyVideoError(
    `workbuddy video: 本工具没有 ${unknown.map(key => `「${key}」`).join('、')} 参数，`
    + '只有 prompt、image、last_image、reference_images、reference_videos、reference_audios、'
    + 'model、seconds、resolution、aspect_ratio、negative_prompt、enable_audio 十二个。'
    + '横竖比例用 aspect_ratio（文生视频 16:9 / 9:16 / 1:1；参考模式按模型目录）；'
    + '尺寸 / 清晰度用 resolution（如 720P / 1080P）；'
    + '不需要 size、ratio、n、return_base64、quality 之类的字段。',
    'INVALID_ARGS',
  )
}

/**
 * 可选参数的严格读取族：undefined/null/空串 → 未提供（走默认值）；
 * 类型不对 → INVALID_ARGS，绝不静默丢掉。
 *
 * 旧行为（`asNumber`/`asBoolean` 式的"类型不对就当没给"）与生图工具
 * `image: [...] 被丢掉切回文生图` 是同一族错误：`seconds: "10"` 安静地
 * 出 5 秒的片、`model: ["kling-video-v3"]` 安静地换了模型扣积分。调用方
 * 写了参数就要么被尊重、要么被明说——类型写错就报错，不要替它猜默认值。
 * 这些校验都发生在「发请求」之前：不花积分、不进冷却。
 */
function strictString(value: unknown, name: string): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') {
    throw new WorkBuddyVideoError(
      `workbuddy video: 参数 ${name} 必须是字符串（或不填），实际是${describeArgType(value)}。`,
      'INVALID_ARGS',
    )
  }
  return value.trim() === '' ? undefined : value.trim()
}

function strictNumber(value: unknown, name: string): number | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new WorkBuddyVideoError(
      `workbuddy video: 参数 ${name} 必须是有限数字（或不填），实际是${describeArgType(value)}。`,
      'INVALID_ARGS',
    )
  }
  return value
}

function strictBoolean(value: unknown, name: string): boolean | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'boolean') {
    throw new WorkBuddyVideoError(
      `workbuddy video: 参数 ${name} 必须是布尔值（或不填），实际是${describeArgType(value)}。`,
      'INVALID_ARGS',
    )
  }
  return value
}

/**
 * 输入图参数：字符串 → 照旧；单元素字符串数组 → 解包（与字符串等价，宽容
 * 模型侧常见的数组写法）；undefined/null/空串 → 未提供（文生视频）。
 * 其余 → INVALID_ARGS。
 *
 * 为什么不收多图数组：图生视频上游只吃**单张** `image_url`，不像图生图的
 * `/v2/images/edits` 收数组。调用方传多张时它以为自己在做多图参考——
 * 静默取第一张或静默全丢都是撒谎，必须明说；生图工具那种「数组被丢掉、
 * 模式悄悄切成文生」的 bug 在这里被钉死不再发生。
 */
function asVideoImageInput(value: unknown, name: 'image' | 'last_image' = 'image'): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string') {
    return value.trim() === '' ? undefined : value.trim()
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return undefined
    if (value.length > 1) {
      throw new WorkBuddyVideoError(
        `workbuddy video: ${name} 是${name === 'image' ? '首' : '尾'}帧，只支持一张输入图，收到 ${value.length} 张。`
        + '要多张图锁住角色 / 场景 / 道具的外观，用 reference_images（参考模式，张数看模型目录），'
        + '不要塞进 image。',
        'INVALID_ARGS',
      )
    }
    const item = value[0]
    if (typeof item !== 'string' || item.trim() === '') {
      throw new WorkBuddyVideoError(
        `workbuddy video: ${name} 数组的唯一元素必须是非空字符串`
        + '（本地路径 / file:// / http(s) / data URL / 裸 base64）。',
        'INVALID_ARGS',
      )
    }
    return item.trim()
  }
  throw new WorkBuddyVideoError(
    `workbuddy video: ${name} 必须是字符串或单元素字符串数组`
    + '（本地路径 / file:// / http(s) / data URL / 裸 base64）。',
    'INVALID_ARGS',
  )
}

/**
 * 参考素材参数：字符串数组；单个字符串等价于单元素数组；undefined/null/空数组 → 未提供。
 * 元素必须是非空字符串，其余一律 INVALID_ARGS——同 `asVideoImageInput`，类型写错不当成「没给」。
 */
function asReferenceList(value: unknown, name: string): string[] | undefined {
  if (value === undefined || value === null) return undefined
  const items = typeof value === 'string' ? [value] : value
  if (!Array.isArray(items)) {
    throw new WorkBuddyVideoError(
      `workbuddy video: 参数 ${name} 必须是字符串数组（或不填），实际是${describeArgType(value)}。`,
      'INVALID_ARGS',
    )
  }
  const out: string[] = []
  for (const item of items) {
    if (typeof item !== 'string' || item.trim() === '') {
      throw new WorkBuddyVideoError(
        `workbuddy video: ${name} 的每一项都必须是非空字符串（本地路径 / file:// / http(s) / data URL）。`,
        'INVALID_ARGS',
      )
    }
    out.push(item.trim())
  }
  return out.length === 0 ? undefined : out
}

/** 参考视频 / 音频认的扩展名 → MIME，与桌面端内置 CLI 的 `getMediaMimeType` 同一张表。 */
const REFERENCE_MEDIA_MIME: Record<'video' | 'audio', Record<string, string>> = {
  video: { '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mkv': 'video/x-matroska' },
  audio: { '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.ogg': 'audio/ogg' },
}

/**
 * 把参考视频 / 参考音频规整成上游收的形态，照抄桌面端内置 CLI 的 `processMediaInput`：
 * http(s) URL 原样传；data URL 校验前缀（`data:video/` / `data:audio/` 且 base64）后原样传；
 * 本地路径 / file:// 读文件按扩展名定 MIME，编成 data URL。
 *
 * 与输入图不同，这里**不**把 http(s) 下载下来——官方 CLI 就是原样传 URL，视频动辄几十 MB，
 * 下载再 base64 只会让请求体膨胀。读不到文件、扩展名不认识都在「发请求」之前报错，不花积分。
 */
async function resolveReferenceMedia(value: string, kind: 'video' | 'audio'): Promise<string> {
  const text = value.trim()
  const label = kind === 'video' ? '参考视频' : '参考音频'
  if (/^https?:\/\//i.test(text)) return text
  if (text.startsWith('data:')) {
    if (!text.startsWith(`data:${kind}/`) || !text.includes(';base64,')) {
      throw new WorkBuddyVideoError(
        `workbuddy video: ${label}看起来是 data URL，但格式不对（需要 data:${kind}/*;base64,...）。`,
        'INVALID_ARGS',
      )
    }
    return text
  }
  const path = text.startsWith('file:') ? fileURLToPath(text) : text
  const dot = path.lastIndexOf('.')
  const extension = dot === -1 ? '' : path.slice(dot).toLowerCase()
  const mime = REFERENCE_MEDIA_MIME[kind][extension]
  if (mime === undefined) {
    throw new WorkBuddyVideoError(
      `workbuddy video: ${label}的文件类型不认识（${extension === '' ? '没有扩展名' : extension}）：${path}。`
      + `支持 ${Object.keys(REFERENCE_MEDIA_MIME[kind]).join(' / ')}。`,
      'INVALID_ARGS',
    )
  }
  let bytes: Buffer
  try {
    bytes = await readFile(path)
  } catch (error: unknown) {
    throw new WorkBuddyVideoError(
      `workbuddy video: 读不到${label}「${path}」：`
      + (error instanceof Error ? error.message : String(error)),
      'INVALID_ARGS',
    )
  }
  if (bytes.byteLength === 0) {
    throw new WorkBuddyVideoError(`workbuddy video: ${label}是空文件：${path}`, 'INVALID_ARGS')
  }
  return `data:${mime};base64,${bytes.toString('base64')}`
}

/**
 * 这些失败说明请求真的打到了上游、可能已经扣了积分，才值得进冷却。
 * 参数写错 / 未登录 / 目录里没有模型都还没花钱，轮询也已先花过提交那次的钱。
 *
 * 注意 `REJECTED` **不在**这里：提交阶段被上游 4xx 退回时任务根本没创建、
 * 积分没花，冷却只会让一次「参数写错了」变成白等一分钟。
 */
const BILLABLE_FAILURE_CODES: ReadonlySet<string> = new Set([
  'AUTH',
  'RATE_LIMIT',
  'NO_ROUTE',
  'UPSTREAM',
  'EMPTY_RESULT',
  'TASK_FAILED',
  'POLL_TIMEOUT',
])

/**
 * 是否该进冷却——由「这一次到底有没有把生视频请求发出去」决定。
 * 读目录 / 选模型 / 参数校验全在「发请求」之前，失败了不花积分、不冷却。
 * 一旦 `submitVideo` 被调用，提交那次就花钱了，后续轮询 / 下载失败一律进冷却。
 */
function isBillableFailure(error: unknown, sent: boolean): boolean {
  if (!sent) return false
  if (error instanceof WorkBuddyVideoError) return BILLABLE_FAILURE_CODES.has(error.code)
  // 请求已发出之后的意外异常（读轮询响应时连接断了等）同样算一次真实尝试。
  return true
}

/**
 * 提交阶段能不能换号重试（issue #351）。只有额度耗尽（14018）与限流（429）
 * 两种确定没扣费的失败；轮询/下载阶段的失败一律不换（任务已建、钱已花）。
 */
function failoverCodeOf(error: unknown): string | undefined {
  if (!(error instanceof WorkBuddyVideoError)) return undefined
  return error.code === 'OUT_OF_CREDIT' || error.code === 'RATE_LIMIT'
    ? error.code
    : undefined
}

/** 提交阶段用池内账号重试（issue #351）；`resolveNextCredential` 缺席时退化成单次。 */
/**
 * Failover 的绝对上限：即便账号标识在某处错配（issue #358 那类），也不能让
 * 工具在 A→A 之间无限循环、把调用方挂死。正常池成员数远低于此值。
 */
const MAX_MEDIA_FAILOVER_ATTEMPTS = 32

async function withSubmitFailover<T>(
  credential: WorkBuddyCredential,
  run: (credential: WorkBuddyCredential) => Promise<T>,
  deps: VideoToolDeps,
): Promise<T> {
  let current = credential
  const tried: string[] = []
  for (;;) {
    // 防御性上限：tried 每次失败都增长，达到上限即放弃，绝不无限轮换。
    if (tried.length >= MAX_MEDIA_FAILOVER_ATTEMPTS) throw new Error(`workbuddy: media failover exhausted after ${MAX_MEDIA_FAILOVER_ATTEMPTS} accounts`)
    try {
      return await run(current)
    } catch (error: unknown) {
      const code = failoverCodeOf(error)
      if (code === undefined || deps.resolveNextCredential === undefined) throw error
      // #358：与生图路径同口径——账号池标识是 vault id，不是 credential.uid。
      tried.push(workbuddyAccountId(current))
      const next = await deps.resolveNextCredential(current, code, tried)
      if (next === undefined || tried.includes(workbuddyAccountId(next))) throw error
      current = next
    }
  }
}

/**
 * 把任意形态的输入图规整成 data URL。
 *
 * ## 为什么 http(s) 也要下载下来（issue #187）
 *
 * 这里以前只发一个 `HEAD` 做可达性校验，然后把 URL **原样**交给上游。两个问题：
 *
 * 1. **`HEAD` 会被 COS 拒绝。** 插件自己出图返回的是腾讯 COS 签名 URL
 *    （`ai-corpus-backup-*.cos.ap-beijing.myqcloud.com`），签名只覆盖 `GET`。
 *    对它发 `HEAD` 拿到 **403**，于是用户在"用上一张成功的图做首帧"这条最自然的
 *    路径上卡死——而那个 URL 用 `curl` 明明取得到。报错因此指向了错误的对象：
 *    用户以为是自己的图有问题。
 * 2. **上游不接受外链。** 即使 HEAD 通过，图生视频的 `image_url` 与图生图的
 *    `image` 是同一条规则（PR #145 记录过："image 必须是 data URI，传 COS 原始
 *    URL → invoke model error"）。原样传 URL 只是把失败推迟到上游，并且那时已经
 *    建了 task、扣了积分。
 *
 * 所以这里与 `image-tool.ts` 的 `resolveImageInput` 完全对齐：**下载并编码成
 * data URL**。这也顺带让签名过期、上游改域名的场景在本地就报出可读的错，而不是
 * 变成一个花了钱才发现的 `TASK_FAILED`。
 *
 * 仍然不做缩放或格式转换——用户给什么就传什么，只改承载形式。
 */
async function resolveVideoImageInput(value: string, signal?: AbortSignal): Promise<string> {
  const text = value.trim()

  // 1. data URL：校验格式与体积后直传
  if (text.startsWith('data:')) {
    const parsed = parseImageDataUrl(text)
    if (parsed === undefined) {
      throw new WorkBuddyVideoError(
        'workbuddy video: image 看起来是 data URL，但格式不对（需要 data:image/*;base64,...）。',
        'INVALID_ARGS',
      )
    }
    const bytes = Buffer.from(parsed.base64, 'base64')
    assertVideoInputImageBytes(bytes.byteLength, '（内联 data URL）')
    return text
  }

  // 2. http(s) URL：真的下载下来，编码成 data URL 再发（见上面的函数注释）
  if (/^https?:\/\//i.test(text)) {
    let response: Response
    try {
      response = await fetch(text, {
        // `GET` 而不是 `HEAD`：COS 签名只覆盖 GET，对签名 URL 发 HEAD 会拿到
        // 403（issue #187 的第二种现象）。既然无论如何都要下载，就不再单独
        // 打一次 HEAD——那是两次往返换一个"存在"的布尔，还换来了假 403。
        signal: signal ?? AbortSignal.timeout(VIDEO_INPUT_TIMEOUT_MS),
      })
    } catch (error: unknown) {
      throw new WorkBuddyVideoError(
        `workbuddy video: 下载输入图失败（${text}）：`
        + (error instanceof Error ? error.message : String(error)),
        'INVALID_ARGS',
      )
    }
    if (!response.ok) {
      throw new WorkBuddyVideoError(
        `workbuddy video: 下载输入图失败（HTTP ${response.status}）：${text}`,
        'INVALID_ARGS',
      )
    }
    // 内容类型来自响应头；`encodeVideoInputImage` 在缺失时会去嗅探魔数。
    return encodeVideoInputImage(
      new Uint8Array(await response.arrayBuffer()),
      response.headers.get('content-type') ?? text,
    )
  }

  // 3. 裸 base64：编码成 data URL
  if (isBareBase64Image(text)) {
    const bytes = Buffer.from(text, 'base64')
    return encodeVideoInputImage(bytes, '（内联 base64）')
  }

  // 4. 本地路径 / file:// URL：读文件，编码成 data URL
  const path = text.startsWith('file:') ? fileURLToPath(text) : text
  let bytes: Buffer
  try {
    bytes = await readFile(path)
  } catch (error: unknown) {
    throw new WorkBuddyVideoError(
      `workbuddy video: 读不到输入图「${path}」：`
      + (error instanceof Error ? error.message : String(error)),
      'INVALID_ARGS',
    )
  }
  return encodeVideoInputImage(bytes, path)
}

/**
 * 体积与空文件闸门——所有输入图都从这里过，所以「空文件」和「超过 8 MB」
 * 的文案只有一份。与 `image-tool.ts` 的 `assertInputImageBytes` 同逻辑。
 *
 * `byteLength` 必须是解码后的字节数：base64 比原始字节长约 4/3。
 */
function assertVideoInputImageBytes(byteLength: number, source: string): void {
  if (byteLength === 0) {
    throw new WorkBuddyVideoError(`workbuddy video: 输入图是空文件：${source}`, 'INVALID_ARGS')
  }
  if (byteLength > MAX_INPUT_IMAGE_BYTES) {
    const limit = MAX_INPUT_IMAGE_BYTES / 1024 / 1024
    const actual = (byteLength / 1024 / 1024).toFixed(1)
    throw new WorkBuddyVideoError(
      `workbuddy video: 输入图 ${actual} MB，超过 ${limit} MB 上限：${source}`,
      'INVALID_ARGS',
    )
  }
}

/** 校验体积、定出 MIME，再把字节编成 data URL。 */
function encodeVideoInputImage(bytes: Uint8Array, source: string): string {
  assertVideoInputImageBytes(bytes.byteLength, source)
  const mime = imageMimeForPath(source) ?? sniffImageMime(bytes)
  return imageDataUrl(mime, Buffer.from(bytes).toString('base64'))
}

/**
 * 造出工具定义。每次 `apply()` 只造一个实例，冷却状态与目录缓存都挂在闭包里，
 * 生命周期跟着插件走。
 */
export function createVideoTool(deps: VideoToolDeps, options: VideoToolOptions = {}): VideoToolDefinition {
  let mediaCache: { readonly at: number; readonly models: readonly WorkBuddyMediaModel[] } | undefined
  let cooldownUntil = 0
  /**
   * 上游在拒绝一次提交时顺带告诉我们的「这个模型支持几秒」。
   *
   * 目录里没有 `videoGeneration` 的账号（实测国内区部分账号的 `/v3/config`
   * 条目只有 `{id,name,tags}`）本地无从校验，只能让上游先拒一次。它拒的时候
   * 会把区间写在文案里，这里记下来：同一个进程里第二次给同样的越界值，就在本地
   * 被 `resolveVideoParams` 拦下——零请求、零冷却。键带上区域名，因为模型 id
   * 不跨区（同名 id 在两个区可能是不同模型）。
   */
  const learnedSeconds = new Map<string, { readonly minSeconds: number; readonly maxSeconds: number }>()
  const secondsKey = (domain: string, modelId: string): string => `${domain}|${modelId}`

  const listModels = async (
    credential: WorkBuddyCredential,
    signal?: AbortSignal,
  ): Promise<readonly WorkBuddyMediaModel[]> => {
    const now = Date.now()
    if (mediaCache !== undefined && now - mediaCache.at < VIDEO_MODEL_TTL_MS) return mediaCache.models
    const models = await deps.listMediaModels(credential, signal)
    mediaCache = { at: now, models }
    return models
  }

  const definition: VideoToolDefinition = {
    name: WORKBUDDY_VIDEO_TOOL_NAME,
    description:
      '用当前账号的 WorkBuddy 视频生成能力生成一段短视频。'
      + '不给任何图是文生视频（用该区带 text-to-video 标签的模型）；'
      + '给了视觉素材是图生视频（用带 image-to-video 标签的模型），分两种模式：'
      + '首尾帧模式用 image（首帧）/ last_image（尾帧），视频从这张图动起来；'
      + '参考模式用 reference_images / reference_videos / reference_audios，'
      + '多张角色图、场景图、道具图一起喂进去锁住外观，画面由 prompt 决定。'
      + '两种模式能不能同时用、每类最多几个，以该模型在目录里的声明为准，不合声明直接报错、不发请求。'
      + '本工具只有 prompt、image、last_image、reference_images、reference_videos、reference_audios、'
      + 'model、seconds、resolution、aspect_ratio、negative_prompt、enable_audio 十二个参数：'
      + '没有 size / ratio / n / return_base64 / quality / style 之类的字段，塞进来会直接报错。'
      + '时长用 seconds、横竖用 aspect_ratio、清晰度用 resolution'
      + '——用户提这类要求时改这些参数，不要只在 prompt 里写「横版」「竖版」。'
      + '可选参数要么不填、要么类型正确；填错类型直接 INVALID_ARGS 且不发请求，'
      + '不会静默丢参数或切换模式。'
      + '国内区与国际区都可用，模型取自该区产品配置里带 video tag 的条目。'
      + 'model 默认留空：留空才走「用户在卡片上钉住的模型 → 该区目录第一个」这条链，'
      + '不要凭印象猜模型 id，名称不对会直接报错并列出可用 id。'
      + '视频是异步任务：先提交、再轮询到完成、最后把视频下载到本地，单次可能要几十秒到几分钟。'
      + '每次生成会真实消耗 WorkBuddy 积分，单价随区域与模型不同，以返回结果里的 credit 为准；'
      + '不要在没必要时调用，也不要为了试错连续调用。'
      + '返回的是本地 .mp4 文件路径（file:// URL），由宿主/客户端打开或下载。',
    parameters: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: '画面描述（中文或英文都可以），≤2500 字符。写清楚主体、动作、风格、镜头。',
        },
        image: {
          type: ['string', 'array'],
          items: { type: 'string' },
          description:
            '首帧图，可选。填了就是首尾帧模式的图生视频，视频从这张图开始动。'
            + '接受本地绝对路径、file:// URL、http(s) URL、data URL 或裸 base64。'
            + '上限 8 MB，不做缩放或格式转换。'
            + '单元素字符串数组与字符串等价；首帧只支持一张输入图，传多张会直接报错'
            + '（不会静默改走文生视频）。要多张图锁住角色 / 场景 / 道具，用 reference_images。',
        },
        last_image: {
          type: ['string', 'array'],
          items: { type: 'string' },
          description:
            '尾帧图，可选，形态同 image。模型目录声明 lastFrameRequiresFirstFrame 时必须同时给 image。',
        },
        reference_images: {
          type: ['string', 'array'],
          items: { type: 'string' },
          description:
            '参考图，可选（参考模式）。角色图、场景图、道具图等，每项形态同 image，上限 8 MB/张。'
            + '张数上限与能否和首尾帧同用看该模型在目录里的声明（maxReferenceImages / framesExclusiveWithReferenceMaterials）。'
            + 'prompt 里按所选模型的写法指代它们。',
        },
        reference_videos: {
          type: ['string', 'array'],
          items: { type: 'string' },
          description:
            '参考视频，可选（参考模式），用于动作 / 运镜 / 结构参考。'
            + 'http(s) URL 原样传；本地路径或 file:// 读成 data URL（.mp4 / .mov / .webm / .mkv）。',
        },
        reference_audios: {
          type: ['string', 'array'],
          items: { type: 'string' },
          description:
            '参考音频，可选（参考模式），用于音色等声音参考。'
            + 'http(s) URL 原样传；本地路径或 file:// 读成 data URL（.mp3 / .wav / .m4a / .aac / .ogg）。',
        },
        model: {
          type: 'string',
          description:
            '模型 id，可选。不填就用用户在设置卡片上按模式钉住的模型；'
            + '卡片上没钉就用该区目录里第一个带当前模式标签的模型'
            + '（文生视频看 text-to-video，图生视频看 image-to-video）。'
            + '填了但该 tag 组里没有会直接报错，不会盲发。',
        },
        seconds: {
          type: 'number',
          description:
            '视频时长（秒），可选。不填用模型默认（通常 5s）。'
            + '该模型在目录里给了 videoGeneration.minSeconds..maxSeconds 时，越界直接报错、不会静默夹取；'
            + '目录没给区间时交给上游判断，被拒的错误里会带上游支持的范围，改完可立刻重试（不计失败冷却）。',
        },
        resolution: {
          type: 'string',
          description:
            '分辨率，可选，如 720P / 1080P（大小写不敏感，按模型目录里的拼写发）。不填用模型默认。'
            + '该模型在目录里给了 videoGeneration.resolutions 时，不在列内会回落到默认分辨率并给出告警；'
            + '目录没给这份清单时原样透传，交给上游判断（与 seconds 同一条判据）。',
        },
        aspect_ratio: {
          type: 'string',
          description:
            '画面比例，可选。文生视频：16:9 / 9:16 / 1:1，不填默认 16:9。'
            + '参考模式：取值按模型目录的 aspectRatios（没给目录时同文生视频），不填用模型默认。'
            + '首尾帧模式由输入图决定比例，传了会被忽略。',
        },
        negative_prompt: {
          type: 'string',
          description: '不希望出现的元素，可选，≤2500 字符。',
        },
        enable_audio: {
          type: 'boolean',
          description: '是否生成带声音的视频，可选，默认 true。',
        },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          videos: {
            type: 'array',
            items: { type: 'string' },
            description: '生成的视频本地路径列表（file:// URL，.mp4）。',
          },
          mode: { type: 'string', description: "'text-to-video' 或 'image-to-video'。" },
          model: { type: 'string', description: '实际使用的模型 id。' },
          prompt: { type: 'string', description: '实际提交的画面描述。' },
          seconds: { type: 'number', description: '实际使用的时长（秒）。' },
          resolution: { type: 'string', description: '实际使用的分辨率。' },
          hint: { type: 'string', description: '给模型的后续提示（如何打开、扣费）。' },
          credit: { type: 'number', description: '本次实际消耗的 WorkBuddy 积分。' },
        },
        required: ['videos', 'mode', 'model', 'prompt', 'seconds', 'resolution', 'hint'],
        additionalProperties: false,
      },
      render(_args: unknown, value: unknown): VideoToolContentBlock[] {
        const record = asRecord(value)
        const videos = Array.isArray(record['videos'])
          ? (record['videos'] as unknown[]).filter((v): v is string => typeof v === 'string')
          : []
        const model = asNonEmptyString(record['model']) ?? 'unknown'
        const modeLabel = record['mode'] === 'image-to-video' ? '图生视频' : '文生视频'
        const seconds = typeof record['seconds'] === 'number' ? (record['seconds'] as number) : undefined
        const resolution = asNonEmptyString(record['resolution'])
        const credit = typeof record['credit'] === 'number' ? record['credit'] as number : undefined
        const hint = asNonEmptyString(record['hint']) ?? ''
        const lines = [
          `${modeLabel} · 模型：${model}`
          + (seconds === undefined ? '' : ` · ${seconds}s`)
          + (resolution === undefined ? '' : ` · ${resolution}`)
          + (credit === undefined ? '' : ` · 消耗 ${credit} 积分`),
          '',
        ]
        if (videos.length === 0) {
          lines.push('（没有返回任何视频文件）')
        } else {
          videos.forEach((v, i) => {
            lines.push(`视频 ${i + 1}: [${v}](${v})`)
          })
        }
        if (hint !== '') lines.push('', hint)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    timeoutMs: VIDEO_TOOL_TIMEOUT_MS,
    async execute(args: unknown, exec: VideoToolExec): Promise<Record<string, unknown>> {
      const record = asRecord(args)
      // 先挡串参：宿主把 parameters 原样投影、不代校验，生图工具那套
      // size / ratio / n / return_base64 会原样落到这里，不挡就被静默忽略。
      rejectUnknownArgs(record)
      const prompt = asNonEmptyString(record['prompt'])
      if (prompt === undefined) {
        throw new WorkBuddyVideoError(
          `${WORKBUDDY_VIDEO_TOOL_NAME}: 参数 prompt 必填，且必须是非空字符串。`,
          'INVALID_ARGS',
        )
      }
      const requestedModel = strictString(record['model'], 'model')
      const requestedSeconds = strictNumber(record['seconds'], 'seconds')
      const requestedResolution = strictString(record['resolution'], 'resolution')
      const requestedAspectRatio = strictString(record['aspect_ratio'], 'aspect_ratio')
      const requestedNegativePrompt = strictString(record['negative_prompt'], 'negative_prompt')
      const requestedEnableAudio = strictBoolean(record['enable_audio'], 'enable_audio')
      // 模式由「给了哪些素材」决定（同生图工具的思路：不增加 mode 参数）。
      // 类型不对的 image 必须报错而不是当成「没给图」——见 asVideoImageInput。
      const image = asVideoImageInput(record['image'])
      const lastImage = asVideoImageInput(record['last_image'], 'last_image')
      const referenceImages = asReferenceList(record['reference_images'], 'reference_images')
      const referenceVideos = asReferenceList(record['reference_videos'], 'reference_videos')
      const referenceAudios = asReferenceList(record['reference_audios'], 'reference_audios')

      const now = Date.now()
      if (now < cooldownUntil) {
        const seconds = Math.ceil((cooldownUntil - now) / 1000)
        throw new WorkBuddyVideoError(
          `workbuddy video: 上一次生视频刚失败过，请 ${seconds} 秒后再试`
          + '（失败冷却是为了避免连续重试白白烧积分）。',
          'COOLDOWN',
        )
      }

      const credential = await deps.resolveCredential()
      if (credential === undefined) {
        throw new WorkBuddyVideoError(
          'workbuddy video: 没有可用的 WorkBuddy 账号——要么两个区都没登录，'
          + '要么已登录的那个区没有打开「允许模型自主生图」。'
          + '请先在插件设置里登录该区账号，并打开那个开关。',
          'NOT_LOGGED_IN',
        )
      }

      const signal = exec.signal === undefined
        ? AbortSignal.timeout(VIDEO_TOOL_TIMEOUT_MS)
        : AbortSignal.any([exec.signal, AbortSignal.timeout(VIDEO_TOOL_TIMEOUT_MS)])

      // 这一次到底有没有把生视频请求发出去——冷却的唯一判据。
      let sent = false
      // 选中的模型要活到 catch 里：上游拒绝时得知道是哪条模型的区间，好记下来。
      let chosen: WorkBuddyMediaModel | undefined
      try {
        const models = await listModels(credential, signal)
        // 先把所有素材归一成上游收的形态：发生在「发请求」之前，失败不花积分。
        const imageInput = image === undefined ? undefined : await resolveVideoImageInput(image, signal)
        const lastImageInput = lastImage === undefined ? undefined : await resolveVideoImageInput(lastImage, signal)
        const referenceImageInputs = referenceImages === undefined
          ? undefined
          : await Promise.all(referenceImages.map(one => resolveVideoImageInput(one, signal)))
        const referenceVideoInputs = referenceVideos === undefined
          ? undefined
          : await Promise.all(referenceVideos.map(one => resolveReferenceMedia(one, 'video')))
        const referenceAudioInputs = referenceAudios === undefined
          ? undefined
          : await Promise.all(referenceAudios.map(one => resolveReferenceMedia(one, 'audio')))
        // 与桌面端内置 CLI 同一判据：首尾帧、参考图、参考视频任何一个在，就是图生视频。
        const hasVisualInput = imageInput !== undefined || lastImageInput !== undefined
          || referenceImageInputs !== undefined || referenceVideoInputs !== undefined
        const tag = hasVisualInput ? VIDEO_TAG_IMAGE_TO_VIDEO : VIDEO_TAG_TEXT_TO_VIDEO
        const hasFramesInput = imageInput !== undefined || lastImageInput !== undefined
        const hasReferenceInput = (referenceImageInputs?.length ?? 0) > 0
          || (referenceVideoInputs?.length ?? 0) > 0
          || (referenceAudioInputs?.length ?? 0) > 0
        const mioraMode = hasFramesInput ? 'frames' : hasReferenceInput ? 'reference' : 'text'
        const supportsMioraMode = (candidate: WorkBuddyMediaModel): boolean => {
          const info = candidate.video
          if (info?.api !== 'miora') return true
          return mioraMode === 'frames'
            ? info.supportsFrames === true
            : mioraMode === 'reference'
              ? info.supportsReference === true
              : info.supportsText === true
        }
        // 谁写的名字决定写错了谁负责：显式 `model` 是这次调用者写的，不在组里
        // 就报错；钉住的偏好是用户上次在卡片上点的，目录变了就可能失效，那种
        // 情况按「没填」处理、回落组内第一个，不拿一个过期偏好卡住整次生成。
        const pinned = requestedModel === undefined ? deps.preferredVideoModel?.(credential, tag) : undefined
        // An explicitly named model must still reach the capability check below
        // so the caller gets the precise "this model does not support frames"
        // error. Only automatic/pinned selection filters out models that cannot
        // serve the requested miora mode.
        const selectionModels = requestedModel === undefined ? models.filter(supportsMioraMode) : models
        let model: WorkBuddyMediaModel
        try {
          model = pickVideoModel(selectionModels, requestedModel ?? pinned, tag)
        } catch (error: unknown) {
          if (requestedModel !== undefined || pinned === undefined) throw error
          model = pickVideoModel(selectionModels, undefined, tag)
        }
        chosen = model

        // issue #621：miora 视频一次只能选一种 params.type（text / frames /
        // reference），能力声明里没开的模式、audio 与 negative_prompt 都在这里
        // 本地拒绝——一条请求都不发，避免上游静默忽略后照常扣积分。
        const mioraVideo = model.video?.api === 'miora' ? model.video : undefined
        if (mioraVideo !== undefined) {
          if (hasFramesInput && hasReferenceInput) {
            throw new WorkBuddyVideoError(
              `workbuddy video: 模型 ${model.id} 的 miora 视频任务只能选一种模式：`
              + '首尾帧（image / last_image）与参考素材（reference_*）不能同时给。',
              'INVALID_ARGS',
            )
          }
          const videoMode = hasFramesInput ? 'frames' : hasReferenceInput ? 'reference' : 'text'
          const supported = videoMode === 'frames'
            ? mioraVideo.supportsFrames === true
            : videoMode === 'reference'
              ? mioraVideo.supportsReference === true
              : mioraVideo.supportsText === true
          if (!supported) {
            throw new WorkBuddyVideoError(
              `workbuddy video: 模型 ${model.id} 在目录里没有声明支持 ${
                videoMode === 'frames' ? '首尾帧' : videoMode === 'reference' ? '参考素材' : '文生视频'
              }模式（params.type=${videoMode}）。`,
              'INVALID_ARGS',
            )
          }
          if ((requestedNegativePrompt?.length ?? 0) > 0 && mioraVideo.supportsNegativePrompt !== true) {
            throw new WorkBuddyVideoError(
              `workbuddy video: 模型 ${model.id} 不支持 negative_prompt（目录未声明 supportsNegativePrompt），`
              + '请把不希望出现的内容改写到 prompt 里。',
              'INVALID_ARGS',
            )
          }
          if (requestedEnableAudio !== undefined && mioraVideo.supportsAudioControl !== true) {
            throw new WorkBuddyVideoError(
              `workbuddy video: 模型 ${model.id} 不支持开关音频（目录未声明 supportsAudioControl），不要传 enable_audio。`,
              'INVALID_ARGS',
            )
          }
        }
        // miora：supportsAudioControl 为 true 时才承接 enable_audio（不传按默认开启）；
        // 不支持时保持 undefined，请求体里省略这个字段。legacy 维持原样透传。
        const requestEnableAudio = mioraVideo === undefined
          ? requestedEnableAudio
          : mioraVideo.supportsAudioControl === true
            ? (requestedEnableAudio ?? DEFAULT_VIDEO_ENABLE_AUDIO)
            : undefined

        // 校验用的时长区间：以目录给的 `videoGeneration` 为底；上游上一次拒绝时
        // 自报的区间（learned）存在就覆盖它——那是比目录更晚的事实。
        const learned = learnedSeconds.get(secondsKey(credential.domain, model.id))
        const modelConfig = learned === undefined
          ? model.videoGeneration
          : { ...model.videoGeneration, ...learned }

        const resolved = resolveVideoParams({
          model: model.id,
          prompt,
          seconds: requestedSeconds,
          negativePrompt: requestedNegativePrompt,
          image: imageInput,
          lastImage: lastImageInput,
          referenceImages: referenceImageInputs,
          referenceVideos: referenceVideoInputs,
          referenceAudios: referenceAudioInputs,
          resolution: requestedResolution,
          aspectRatio: requestedAspectRatio,
          enableAudio: requestedEnableAudio,
        }, modelConfig)

        const request = {
          model: model.id,
          prompt,
          seconds: resolved.seconds,
          negativePrompt: requestedNegativePrompt,
          image: imageInput,
          lastImage: lastImageInput,
          referenceImages: referenceImageInputs,
          referenceVideos: referenceVideoInputs,
          referenceAudios: referenceAudioInputs,
          resolution: resolved.resolution,
          aspectRatio: resolved.aspectRatio,
          enableAudio: requestEnableAudio,
          ...(mioraVideo === undefined ? {} : { api: mioraVideo.api }),
        }
        // 真正的请求从这里开始——置位 sent，此后任何失败都算花钱、进冷却。
        sent = true
        // 提交阶段额度耗尽 / 限流时换池内下一个账号重试（#351）；轮询/下载
        // 阶段失败不换（任务已建、钱已花）。换号与写池由宿主的
        // resolveNextCredential 负责；提交成功后后续步骤一律用最终那个凭据。
        const billingCredential = await withSubmitFailover(credential, async submitCredential => {
          return { credential: submitCredential, submission: await deps.submitVideo(submitCredential, request, signal) }
        }, deps)
        const outcome = await deps.pollVideoTask(
          billingCredential.credential,
          billingCredential.submission.taskId,
          signal,
          mioraVideo?.api,
        )
        const paths: string[] = []
        for (const url of outcome.videos) {
          const local = await deps.downloadVideo(billingCredential.credential, url, signal)
          paths.push(pathToFileURL(local).href)
        }
        const mode = hasVisualInput ? 'image-to-video' : 'text-to-video'
        const value: Record<string, unknown> = {
          videos: paths,
          mode,
          model: model.id,
          prompt,
          seconds: resolved.seconds,
          resolution: resolved.resolution ?? '',
          hint:
            `这段视频来自 WorkBuddy（模型 ${model.id}，${mode === 'image-to-video' ? '图生视频' : '文生视频'}）。`
            + '按次扣积分，单价随区域与模型不同'
            + (outcome.credit === undefined
              ? '（本次响应没带扣费字段，以额度面板为准）。'
              : `；本次实际扣费 ${outcome.credit} 积分。`)
            + (resolved.warnings.length > 0 ? ` 提示：${resolved.warnings.join('；')}。` : '')
            + '视频已下载到本地，请用 file:// 链接打开或下载保存。',
        }
        if (outcome.credit !== undefined) value['credit'] = outcome.credit
        return value
      } catch (error: unknown) {
        // 上游把参数退回来时**什么都没创建**：把它自报的支持区间记进本次进程，
        // 下一次同样的越界值在本地就被拦下，不再多打一次注定失败的请求。
        if (error instanceof WorkBuddyVideoError && error.code === 'REJECTED' && chosen !== undefined) {
          const range = parseSupportedSecondsRange(error.message)
          if (range !== undefined) learnedSeconds.set(secondsKey(credential.domain, chosen.id), range)
        }
        if (isBillableFailure(error, sent)) cooldownUntil = Date.now() + FAILURE_COOLDOWN_MS
        throw error
      }
    },
  }
  if (options.guideInSkill !== true) return definition
  return {
    ...definition,
    description: WORKBUDDY_VIDEO_SLIM_DESCRIPTION,
    parameters: slimVideoToolParameters(),
  }
}

/** 精简模式下的 parameters：12 个参数的名称、类型、items 与 required 不变，只压缩说明文字。 */
function slimVideoToolParameters(): Record<string, unknown> {
  const ref = (description: string) => ({ type: ['string', 'array'], items: { type: 'string' }, description })
  return {
    type: 'object',
    properties: {
      prompt: {
        type: 'string',
        description: '画面描述，≤2500 字符；写清主体、动作、风格、镜头。',
      },
      image: ref('首帧图，可选；填了就是首尾帧模式的图生视频。规则见 skill。'),
      last_image: ref('尾帧图，可选；形态与约束见 skill。'),
      reference_images: ref('参考图，可选；用于锁定角色、场景、道具。规则见 skill。'),
      reference_videos: ref('参考视频，可选；规则见 skill。'),
      reference_audios: ref('参考音频，可选；规则见 skill。'),
      model: {
        type: 'string',
        description: '模型 id，可选；一般留空，规则见 skill。',
      },
      seconds: {
        type: 'number',
        description: '视频时长（秒），可选；规则见 skill。',
      },
      resolution: {
        type: 'string',
        description: '分辨率，可选，如 720P / 1080P；规则见 skill。',
      },
      aspect_ratio: {
        type: 'string',
        description: '画面比例，可选，如 16:9 / 9:16 / 1:1；规则见 skill。',
      },
      negative_prompt: {
        type: 'string',
        description: '不希望出现的元素，可选，≤2500 字符。',
      },
      enable_audio: {
        type: 'boolean',
        description: '是否生成带声音的视频，可选，默认 true。',
      },
    },
    required: ['prompt'],
    additionalProperties: false,
  }
}

/**
 * 运行时 skill 的正文：去重压缩版（见 `video-guide.ts`）。
 *
 * 旧版完整 description 仍保留在完整模式定义里，在 `runtimeSkillGuides` 关闭、
 * skills 服务缺席、注册失败或被卸载时作为回退；宿主提供的 skill 加载工具读取
 * 的是这份去重后的正文。
 */
export function workBuddyVideoGuide(): string {
  return WORKBUDDY_VIDEO_SKILL_GUIDE
}

/** 宿主 tools 服务里本工具用到的那一个方法。 */
export interface ToolsServiceLike {
  register(definition: unknown): () => void
}

/**
 * 把工具注册进宿主。返回 disposer；调用方负责在插件卸载时调用它。
 * 注册本身是同步的；`tools` 服务由宿主提供，拿不到就直接返回 undefined 并记警告。
 */
export function registerWorkBuddyVideoTool(
  tools: ToolsServiceLike,
  deps: VideoToolDeps,
  options: VideoToolOptions = {},
): (() => void) | undefined {
  try {
    return tools.register(createVideoTool(deps, options))
  } catch (error: unknown) {
    deps.logger.warn(
      `dsh-connect-workbuddy: 注册 ${WORKBUDDY_VIDEO_TOOL_NAME} 失败: `
      + (error instanceof Error ? error.message : String(error)),
    )
    return undefined
  }
}
