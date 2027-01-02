/**
 * WorkBuddy 国内区视频生成的新协议层（issue #621）：`/miora/v1/capabilities`
 * 的 `video.generate` 解析、任务请求体构造。
 *
 * 与 `image-miora.ts` 同一条约定：零外部依赖、不做网络 I/O，`upstream.ts`
 * 只负责发请求与轮询。
 *
 * 官方契约里已有的部分（issue #621 描述 + App 行为）：
 *   GET  /miora/v1/capabilities -> capabilities[].key === "video.generate"
 *   POST /miora/v1/uploads      -> file_key（与生图共用）
 *   POST /miora/v1/tasks        -> { capability: "video.generate", model, params }
 *   POST /miora/v1/tasks/batch-get -> 视频 artifact 与 billing.actual_credit
 *
 * 目录能力映射按 issue #621 点名的字段读取：秒数范围、分辨率、aspectRatios、
 * defaultAspectRatio、constraints、首尾帧 / 参考素材上限、supportsAudioControl。
 * 同时兼容 snake_case 与 capability 外层/模型 `capabilities` 内层两种摆放。
 *
 * ## 证据边界（务必保留）
 *
 * 仓库里没有 `video.generate` 的真实响应样例，也没有 App 提交视频任务的抓包。
 * 因此这里只保证「按 issue 列出的字段能解析出目录能力」，请求体里
 * `params.type` 三个取值（text / frames / reference）有 issue 依据，但
 * frames / reference 的素材键名（`first_frame` / `last_frame` 与
 * `reference_images` / `reference_videos` / `reference_audios`，每项
 * `{file_key}`）是按 `image.generate` 的 `params.references[].file_key` 类推的，
 * 尚未被真实上游响应证实。拿到真实抓包后只需要改 {@link buildMioraVideoTaskBody}
 * 这一处。
 *
 * @module dsh-connect-workbuddy/video-miora
 */

import type {
  WorkBuddyMediaModel,
  WorkBuddyVideoModelInfo,
} from './image-gen.ts'
import { findMioraCapability } from './image-miora.ts'
import {
  VIDEO_TAG_IMAGE_TO_VIDEO,
  VIDEO_TAG_TEXT_TO_VIDEO,
  readVideoGeneration,
  type WorkBuddyVideoModelConfig,
} from './video-gen.ts'

export const MIORA_VIDEO_CAPABILITY = 'video.generate'

type JsonRecord = Record<string, unknown>

function asRecord(value: unknown): JsonRecord | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as JsonRecord
    : undefined
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function asFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const item of value) {
    const text = asString(item)
    if (text !== undefined && !out.includes(text)) out.push(text)
  }
  return out
}

function numberList(value: unknown): number[] {
  if (!Array.isArray(value)) return []
  const out: number[] = []
  for (const item of value) {
    const number = asFiniteNumber(item)
    if (number !== undefined && !out.includes(number)) out.push(number)
  }
  return out
}

function firstNumber(record: JsonRecord, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = asFiniteNumber(record[key])
    if (value !== undefined) return value
  }
  return undefined
}

function firstString(record: JsonRecord, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = asString(record[key])
    if (value !== undefined) return value
  }
  return undefined
}

function firstBoolean(record: JsonRecord, keys: readonly string[]): boolean | undefined {
  for (const key of keys) {
    if (typeof record[key] === 'boolean') return record[key] as boolean
  }
  return undefined
}

/** `[min, max]` 数组、`"4-15"` 文本或 `{min,max}` 对象里读出一段闭区间。 */
function readRange(value: unknown): readonly [number, number] | undefined {
  if (Array.isArray(value) && value.length >= 2) {
    const min = asFiniteNumber(value[0])
    const max = asFiniteNumber(value[1])
    if (min !== undefined && max !== undefined && min > 0 && max >= min) return [min, max]
    return undefined
  }
  if (typeof value === 'string') {
    const match = /^\s*(\d+(?:\.\d+)?)\s*(?:-|–|—|~|to)\s*(\d+(?:\.\d+)?)\s*$/i.exec(value)
    if (match === null) return undefined
    const min = Number(match[1])
    const max = Number(match[2])
    if (Number.isFinite(min) && Number.isFinite(max) && min > 0 && max >= min) return [min, max]
    return undefined
  }
  const record = asRecord(value)
  if (record !== undefined) {
    const min = firstNumber(record, ['min', 'minSeconds', 'minDuration'])
    const max = firstNumber(record, ['max', 'maxSeconds', 'maxDuration'])
    if (min !== undefined && max !== undefined && min > 0 && max >= min) return [min, max]
  }
  return undefined
}

const TEXT_TOOL_NAMES: ReadonlySet<string> = new Set([
  'text_to_video', 'text-to-video', 'text2video', 't2v', 'text', 'generate',
])
const FRAME_TOOL_NAMES: ReadonlySet<string> = new Set([
  'image_to_video', 'image-to-video', 'image2video', 'i2v', 'image',
  'first_frame', 'first-frame', 'first_frame_to_video', 'first-frame-to-video',
  'first_last_frame', 'first-last-frame', 'first_last_frame_to_video',
  'frames', 'frames_to_video', 'frames-to-video',
])
const REFERENCE_TOOL_NAMES: ReadonlySet<string> = new Set([
  'reference', 'references', 'reference_to_video', 'reference-to-video',
  'reference2video', 'r2v', 'reference_video', 'reference_video_to_video',
])

/**
 * 解析 `/miora/v1/capabilities` 里 `video.generate` 下的模型。
 *
 * 返回 `WorkBuddyMediaModel[]`，模型能力同时挂在：
 *  - `videoGeneration`：时长 / 分辨率 / 比例 / 首尾帧 / 参考素材上限，直接交给
 *    `resolveVideoParams` / `validateVideoReferences` 复用 legacy 校验；
 *  - `video`：`api: 'miora'` 与模式开关（text/frames/reference）、
 *    `supportsAudioControl`、`supportsNegativePrompt`。
 */
export function parseMioraVideoModels(payload: unknown): WorkBuddyMediaModel[] {
  const capability = findMioraCapability(payload, MIORA_VIDEO_CAPABILITY)
  if (capability === undefined) return []
  const rawModels = Array.isArray(capability['models']) ? capability['models'] : []
  const defaultModel = firstString(capability, ['default_model', 'defaultModel'])
  const capabilityDefaults: JsonRecord = { ...capability }
  delete capabilityDefaults['models']
  const seen = new Set<string>()
  const models: WorkBuddyMediaModel[] = []

  for (const entry of rawModels) {
    const record = asRecord(entry)
    if (record === undefined) continue
    const id = firstString(record, ['model_id', 'id', 'model'])
    if (id === undefined || seen.has(id)) continue
    const nested = asRecord(record['capabilities']) ?? {}
    // capability 外层约束 → 模型自身 constraints → 模型 capabilities 内层。
    // 后者覆盖前者：越靠近具体模型的能力声明越可信。
    const constraints: JsonRecord = {
      ...(asRecord(capability['constraints']) ?? {}),
      ...(asRecord(capability['videoConstraints']) ?? {}),
      ...(asRecord(record['constraints']) ?? {}),
      ...(asRecord(record['videoConstraints']) ?? {}),
      ...(asRecord(nested['constraints']) ?? {}),
      ...(asRecord(nested['videoConstraints']) ?? {}),
    }
    const merged: JsonRecord = {
      ...capabilityDefaults,
      ...constraints,
      ...record,
      ...nested,
    }

    const tools = stringList(
      merged['supportedTools'] ?? merged['supported_tools']
      ?? merged['supportedModes'] ?? merged['supported_modes']
      ?? merged['tools'] ?? merged['modes'],
    ).map(tool => tool.toLowerCase())
    const explicitText = firstBoolean(merged, ['supportsText', 'supports_text', 'supportsTextToVideo'])
    const explicitFrames = firstBoolean(merged, ['supportsFrames', 'supports_frames', 'supportsImageToVideo'])
    const explicitReference = firstBoolean(merged, ['supportsReference', 'supports_reference'])
    const hasExplicitModes = explicitText !== undefined || explicitFrames !== undefined
      || explicitReference !== undefined
    const supportsText = hasExplicitModes
      ? explicitText === true
      : tools.length === 0 || tools.some(tool => TEXT_TOOL_NAMES.has(tool))
    const supportsFrames = hasExplicitModes
      ? explicitFrames === true
      : tools.length === 0 || tools.some(tool => FRAME_TOOL_NAMES.has(tool))
    const supportsReference = hasExplicitModes
      ? explicitReference === true
      : tools.length === 0 || tools.some(tool => REFERENCE_TOOL_NAMES.has(tool))
    if (!supportsText && !supportsFrames && !supportsReference) continue

    seen.add(id)
    const tags: string[] = []
    if (supportsText) tags.push(VIDEO_TAG_TEXT_TO_VIDEO)
    if (supportsFrames || supportsReference) tags.push(VIDEO_TAG_IMAGE_TO_VIDEO)

    // 秒数：显式 min/max 优先；只给了允许列表时取列表的最小/最大值；
    // 还给了 `secondsRange`/`durationRange` 之类的区间就退回区间。
    const allowedSeconds = numberList(
      merged['allowedSeconds'] ?? merged['allowed_seconds']
      ?? merged['allowedDurations'] ?? merged['allowed_durations']
      ?? merged['durations'] ?? merged['seconds'],
    )
    const range = readRange(
      merged['secondsRange'] ?? merged['seconds_range']
      ?? merged['durationRange'] ?? merged['duration_range'],
    )
    const minSeconds = firstNumber(merged, [
      'minSeconds', 'min_seconds', 'minDuration', 'min_duration', 'minDurationSeconds',
    ]) ?? (allowedSeconds.length > 0 ? Math.min(...allowedSeconds) : range?.[0])
    const maxSeconds = firstNumber(merged, [
      'maxSeconds', 'max_seconds', 'maxDuration', 'max_duration', 'maxDurationSeconds',
    ]) ?? (allowedSeconds.length > 0 ? Math.max(...allowedSeconds) : range?.[1])
    const defaultSeconds = firstNumber(merged, [
      'defaultSeconds', 'default_seconds', 'defaultDuration', 'default_duration',
      'defaultDurationSeconds',
    ])

    const resolutions = stringList(
      merged['allowedResolutions'] ?? merged['allowed_resolutions']
      ?? merged['resolutions'] ?? merged['supportedResolutions']
      ?? merged['supported_resolutions'],
    )
    const defaultResolution = firstString(merged, ['defaultResolution', 'default_resolution'])
    const aspectRatios = stringList(
      merged['aspectRatios'] ?? merged['aspect_ratios']
      ?? merged['allowedAspectRatios'] ?? merged['allowed_aspect_ratios'],
    )
    const defaultAspectRatio = firstString(merged, [
      'defaultAspectRatio', 'default_aspect_ratio',
    ])
    const supportsFirstFrame = firstBoolean(merged, [
      'supportsFirstFrame', 'supports_first_frame',
    ])
    const supportsFirstLastFrame = firstBoolean(merged, [
      'supportsFirstLastFrame', 'supports_first_last_frame', 'supportsFirstLastFrames',
    ])
    const lastFrameRequiresFirstFrame = firstBoolean(merged, [
      'lastFrameRequiresFirstFrame', 'last_frame_requires_first_frame',
    ])
    const maxReferenceImages = firstNumber(merged, ['maxReferenceImages', 'max_reference_images'])
    const maxReferenceVideos = firstNumber(merged, ['maxReferenceVideos', 'max_reference_videos'])
    const maxReferenceAudios = firstNumber(merged, ['maxReferenceAudios', 'max_reference_audios'])
    const maxReferenceMaterials = firstNumber(merged, ['maxReferenceMaterials', 'max_reference_materials'])
    const allowMixedReferenceMaterials = firstBoolean(merged, [
      'allowMixedReferenceMaterials', 'allow_mixed_reference_materials',
    ])
    const framesExclusiveWithReferenceMaterials = firstBoolean(merged, [
      'framesExclusiveWithReferenceMaterials', 'frames_exclusive_with_reference_materials',
    ])
    const referenceAudioRequiresVisualMaterial = firstBoolean(merged, [
      'referenceAudioRequiresVisualMaterial', 'reference_audio_requires_visual_material',
    ])
    const supportsAudioControl = firstBoolean(merged, [
      'supportsAudioControl', 'supports_audio_control',
    ]) === true
    const supportsNegativePrompt = firstBoolean(merged, [
      'supportsNegativePrompt', 'supports_negative_prompt', 'supportsNegative',
    ]) === true
    const isDefault = defaultModel === id || record['default'] === true
      || merged['default'] === true || merged['isDefault'] === true

    const videoGeneration = readVideoGeneration({
      ...(resolutions.length === 0 ? {} : { resolutions }),
      ...(defaultResolution === undefined ? {} : { defaultResolution }),
      ...(defaultSeconds === undefined ? {} : { defaultSeconds }),
      ...(minSeconds === undefined ? {} : { minSeconds }),
      ...(maxSeconds === undefined ? {} : { maxSeconds }),
      ...(aspectRatios.length === 0 ? {} : { aspectRatios }),
      ...(defaultAspectRatio === undefined ? {} : { defaultAspectRatio }),
      ...(supportsFirstFrame === undefined ? {} : { supportsFirstFrame }),
      ...(supportsFirstLastFrame === undefined ? {} : { supportsFirstLastFrame }),
      ...(lastFrameRequiresFirstFrame === undefined ? {} : { lastFrameRequiresFirstFrame }),
      ...(maxReferenceImages === undefined ? {} : { maxReferenceImages }),
      ...(maxReferenceVideos === undefined ? {} : { maxReferenceVideos }),
      ...(maxReferenceAudios === undefined ? {} : { maxReferenceAudios }),
      ...(maxReferenceMaterials === undefined ? {} : { maxReferenceMaterials }),
      ...(allowMixedReferenceMaterials === undefined ? {} : { allowMixedReferenceMaterials }),
      ...(framesExclusiveWithReferenceMaterials === undefined ? {} : { framesExclusiveWithReferenceMaterials }),
      ...(referenceAudioRequiresVisualMaterial === undefined ? {} : { referenceAudioRequiresVisualMaterial }),
    }) as WorkBuddyVideoModelConfig | undefined

    const video: WorkBuddyVideoModelInfo = {
      api: 'miora',
      supportsText,
      supportsFrames,
      supportsReference,
      supportsAudioControl,
      supportsNegativePrompt,
      ...(isDefault ? { isDefault: true } : {}),
    }
    const name = firstString(record, ['label', 'name', 'displayName'])
      ?? firstString(nested, ['displayName', 'name']) ?? id
    models.push({
      id,
      name,
      tags,
      ...(videoGeneration === undefined ? {} : { videoGeneration }),
      video,
    })
  }
  return models
}

/** 一次 miora 视频任务的可变部分（素材已经换成 uploads 返回的 file_key）。 */
export interface MioraVideoTaskInput {
  readonly model: string
  readonly prompt: string
  readonly type: 'text' | 'frames' | 'reference'
  readonly seconds?: number
  readonly resolution?: string
  readonly aspectRatio?: string
  readonly enableAudio?: boolean
  readonly negativePrompt?: string
  readonly firstFrameKey?: string
  readonly lastFrameKey?: string
  readonly referenceImageKeys?: readonly string[]
  readonly referenceVideoKeys?: readonly string[]
  readonly referenceAudioKeys?: readonly string[]
}

function fileKeys(keys: readonly string[] | undefined): { readonly file_key: string }[] | undefined {
  if (keys === undefined || keys.length === 0) return undefined
  return keys.map(key => ({ file_key: key }))
}

/**
 * 构造 `POST /miora/v1/tasks` 的请求体。
 *
 * `params.type`：text（无素材）/ frames（首尾帧）/ reference（参考素材）。
 * frames 用 `first_frame` / `last_frame`；reference 用
 * `reference_images` / `reference_videos` / `reference_audios`；每项与生图
 * 一样是 `{file_key}`。`enable_audio` / `negative_prompt` 只有调用方确认模型
 * 能力（supportsAudioControl / supportsNegativePrompt）后才传进来，这里不猜。
 */
export function buildMioraVideoTaskBody(input: MioraVideoTaskInput): Record<string, unknown> {
  const params: Record<string, unknown> = {
    type: input.type,
    prompt: input.prompt,
  }
  if (input.seconds !== undefined) params['seconds'] = input.seconds
  if (input.resolution !== undefined) params['resolution'] = input.resolution
  if (input.aspectRatio !== undefined) params['aspect_ratio'] = input.aspectRatio
  if (input.enableAudio !== undefined) params['enable_audio'] = input.enableAudio
  if (input.negativePrompt !== undefined && input.negativePrompt !== '') {
    params['negative_prompt'] = input.negativePrompt
  }
  if (input.type === 'frames') {
    if (input.firstFrameKey !== undefined) params['first_frame'] = { file_key: input.firstFrameKey }
    if (input.lastFrameKey !== undefined) params['last_frame'] = { file_key: input.lastFrameKey }
  }
  if (input.type === 'reference') {
    const images = fileKeys(input.referenceImageKeys)
    const videos = fileKeys(input.referenceVideoKeys)
    const audios = fileKeys(input.referenceAudioKeys)
    if (images !== undefined) params['reference_images'] = images
    if (videos !== undefined) params['reference_videos'] = videos
    if (audios !== undefined) params['reference_audios'] = audios
  }
  return {
    capability: MIORA_VIDEO_CAPABILITY,
    model: input.model,
    params,
  }
}
