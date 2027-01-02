/**
 * WorkBuddy 国内区生图的新协议层：`/miora/v1` 的 capabilities / uploads /
 * tasks / tasks/batch-get / cancel（issue #579）。
 *
 * 这一层和 `image-gen.ts` 一样保持零外部依赖、不做网络 I/O：上游解析、任务
 * 轮询、尺寸换算都在这里用纯函数描述，`src/upstream.ts` 只负责发请求和循环。
 * 这样 mock 回归可以直接钉住上游返回形状，而不必真调一次扣积分的生图。
 *
 * 官方契约（WorkBuddy 5.13.2 内置 `codebuddy-lite-wb.mjs` 的
 * `MioraMediaClient` / `ImageGenerationService`）：
 *
 *   GET  /miora/v1/capabilities        -> { capabilities: [{ key, models, default_model }] }
 *   POST /miora/v1/uploads             -> { file_key, reused, upload: { url, method, headers } }
 *   PUT  <upload.url>                  -> 原始图片字节
 *   POST /miora/v1/tasks               -> { task_id, status, ... }（带 Idempotency-Key）
 *   POST /miora/v1/tasks/batch-get     -> { tasks: [...] }（body `{ task_ids }`）
 *   POST /miora/v1/tasks/{id}/cancel   -> 取消仍非终态的任务
 *
 * 模型能力在 `models[].capabilities` 里，包含可生成/可改图（supportedTools）、
 * 参考图上限、尺寸/分辨率/比例映射、sizeConstraint、水印开关（supportsWatermark
 * 与 watermarkFootnoteValues）。真实上游字段名有 `model_id`/`id` 两种写法，
 * 这里两种都收，避免某个网关版本换个拼写就让整份目录读空。
 *
 * @module dsh-connect-workbuddy/image-miora
 */

import {
  IMAGE_TAG_IMAGE_TO_IMAGE,
  IMAGE_TAG_TEXT_TO_IMAGE,
  WorkBuddyImageError,
  type WorkBuddyImageModelInfo,
  type WorkBuddyImageSizeConstraint,
  type WorkBuddyMediaModel,
} from './image-gen.ts'

export const MIORA_API_PREFIX = '/miora/v1'
export const MIORA_CAPABILITIES_PATH = '/capabilities'
export const MIORA_UPLOADS_PATH = '/uploads'
export const MIORA_TASKS_PATH = '/tasks'
export const MIORA_TASK_BATCH_GET_PATH = '/tasks/batch-get'
/** 把任务 id 插进 `/tasks/{id}/cancel` 前的路径前缀。 */
export const MIORA_TASKS_PREFIX = '/tasks/'
export const MIORA_IMAGE_CAPABILITY = 'image.generate'

/** 任务终态。上游用小写，比较前统一小写。 */
export function isMioraTerminalStatus(status: string): boolean {
  const normalized = status.trim().toLowerCase()
  return normalized === 'succeeded' || normalized === 'failed'
    || normalized === 'cancelled' || normalized === 'canceled'
}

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

function stringRecord(value: unknown): Record<string, string> | undefined {
  const record = asRecord(value)
  if (record === undefined) return undefined
  const out: Record<string, string> = {}
  for (const [key, item] of Object.entries(record)) {
    if (typeof item === 'string') out[key] = item
    else if (typeof item === 'number' && Number.isFinite(item)) out[key] = String(item)
    else if (typeof item === 'boolean') out[key] = item ? 'true' : 'false'
  }
  return Object.keys(out).length === 0 ? undefined : out
}

/** 解开 `{code, data}` 信封；没有 data 字段就原样返回。 */
export function mioraDataOf(payload: unknown): unknown {
  const record = asRecord(payload)
  if (record !== undefined && 'data' in record) return record['data']
  return payload
}

/**
 * 在 capabilities 响应里定位 `key === key` 那条（`image.generate` / `video.generate`）。
 *
 * 支持 `{data:{capabilities:[...]}}`、`{capabilities:[...]}`、数组本身，以及
 * 把 capability 对象直接放在顶层的形状；解析不到返回 undefined。
 */
export function findMioraCapability(payload: unknown, key: string): JsonRecord | undefined {
  const visit = (value: unknown, depth: number): JsonRecord | undefined => {
    if (depth > 4) return undefined
    if (Array.isArray(value)) {
      for (const item of value) {
        const found = visit(item, depth + 1)
        if (found !== undefined) return found
      }
      return undefined
    }
    const record = asRecord(value)
    if (record === undefined) return undefined
    if (record['key'] === key) return record
    if (Array.isArray(record['capabilities'])) return visit(record['capabilities'], depth + 1)
    const capabilitiesRecord = asRecord(record['capabilities'])
    if (capabilitiesRecord !== undefined) {
      const byKey = asRecord(capabilitiesRecord[key])
      if (byKey !== undefined) return { key, ...byKey }
      return visit(capabilitiesRecord, depth + 1)
    }
    if ('data' in record) return visit(record['data'], depth + 1)
    const byKey = asRecord(record[key])
    if (byKey !== undefined) return byKey
    return undefined
  }
  return visit(payload, 0)
}

function extractImageCapability(payload: unknown): JsonRecord | undefined {
  return findMioraCapability(payload, MIORA_IMAGE_CAPABILITY)
}

/** 把 `{ratio: {resolution: "WxH"}}`（或数组形态）归一成对象。 */
export function parseMioraAspectRatioSizes(
  raw: unknown,
): Record<string, Record<string, string>> | undefined {
  const out: Record<string, Record<string, string>> = {}
  const put = (ratio: string, resolution: string, size: string): void => {
    const normalized = normalizeMioraSize(size)
    if (normalized === undefined) return
    const bucket = out[ratio] ?? (out[ratio] = {})
    bucket[resolution] = normalized
  }
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const record = asRecord(item)
      if (record === undefined) continue
      const ratio = asString(record['aspect_ratio']) ?? asString(record['aspectRatio']) ?? asString(record['ratio'])
      if (ratio === undefined) continue
      const directSize = asString(record['size'])
      if (directSize !== undefined) {
        put(ratio, asString(record['resolution']) ?? 'default', directSize)
        continue
      }
      const nested = asRecord(record['sizes'])
      if (nested !== undefined) {
        for (const [resolution, size] of Object.entries(nested)) {
          const text = asString(size)
          if (text !== undefined) put(ratio, resolution, text)
        }
      }
    }
    return Object.keys(out).length === 0 ? undefined : out
  }
  const record = asRecord(raw)
  if (record === undefined) return undefined
  for (const [ratio, value] of Object.entries(record)) {
    const direct = asString(value)
    if (direct !== undefined) {
      put(ratio, 'default', direct)
      continue
    }
    const byResolution = asRecord(value)
    if (byResolution === undefined) continue
    for (const [resolution, size] of Object.entries(byResolution)) {
      const text = asString(size)
      if (text !== undefined) {
        put(ratio, resolution, text)
        continue
      }
      const nested = asRecord(size)
      const nestedSize = asString(nested?.['size'])
      if (nestedSize !== undefined) put(ratio, resolution, nestedSize)
    }
  }
  return Object.keys(out).length === 0 ? undefined : out
}

/** 把 `1024X1024` / `1024*1024` 之类的上游尺寸规整成小写 `1024x1024`。 */
export function normalizeMioraSize(value: string): string | undefined {
  const match = /^\s*(\d{2,5})\s*[xX×*]\s*(\d{2,5})\s*$/.exec(value)
  if (match === null) return undefined
  const width = Number(match[1])
  const height = Number(match[2])
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) return undefined
  return `${width}x${height}`
}

function parseDimensions(size: string): { readonly width: number; readonly height: number } | undefined {
  const match = /^(\d+)x(\d+)$/.exec(size)
  if (match === null) return undefined
  const width = Number(match[1])
  const height = Number(match[2])
  if (width <= 0 || height <= 0) return undefined
  return { width, height }
}

function gcd(a: number, b: number): number {
  let x = Math.abs(a)
  let y = Math.abs(b)
  while (y !== 0) {
    const next = x % y
    x = y
    y = next
  }
  return x === 0 ? 1 : x
}

/** 尺寸的互质比例，如 `1024x1536` → `2:3`。 */
export function canonicalRatioOfSize(width: number, height: number): string {
  const divisor = gcd(Math.round(width), Math.round(height))
  return `${Math.round(width) / divisor}:${Math.round(height) / divisor}`
}

/** 文本比例（`16:9`、`16/9`、`16：9`）的规范写法。 */
export function canonicalRatioText(value: string): string | undefined {
  const match = /^\s*(\d+(?:\.\d+)?)\s*[:：/xX×*]\s*(\d+(?:\.\d+)?)\s*$/.exec(value)
  if (match === null) return undefined
  const width = Number(match[1])
  const height = Number(match[2])
  if (!(width > 0) || !(height > 0)) return undefined
  if (Number.isInteger(width) && Number.isInteger(height)) {
    return canonicalRatioOfSize(width, height)
  }
  return `${width}:${height}`
}

function parseSizeConstraint(record: JsonRecord, merged: JsonRecord): WorkBuddyImageSizeConstraint | undefined {
  const nested = asRecord(record['sizeConstraint']) ?? asRecord(merged['sizeConstraint']) ?? {}
  const pick = (...keys: string[]): number | undefined => {
    for (const key of keys) {
      const value = asFiniteNumber(nested[key]) ?? asFiniteNumber(merged[key])
      if (value !== undefined) return value
    }
    return undefined
  }
  const minPixels = pick('minPixels', 'min_pixels')
  const maxPixels = pick('maxPixels', 'max_pixels')
  const minEdge = pick('minEdge', 'min_edge', 'minSide', 'min_side')
  const maxEdge = pick('maxEdge', 'max_edge', 'maxSide', 'max_side')
  if (minPixels === undefined && maxPixels === undefined && minEdge === undefined && maxEdge === undefined) {
    return undefined
  }
  return {
    ...(minPixels === undefined ? {} : { minPixels }),
    ...(maxPixels === undefined ? {} : { maxPixels }),
    ...(minEdge === undefined ? {} : { minEdge }),
    ...(maxEdge === undefined ? {} : { maxEdge }),
  }
}

function supportedToolsCheck(tools: readonly string[], names: readonly string[]): boolean {
  if (tools.length === 0) return true
  const lowered = tools.map(tool => tool.trim().toLowerCase())
  return names.some(name => lowered.includes(name))
}

/**
 * 解析 `/miora/v1/capabilities`，只返回 `image.generate` 下的模型。
 *
 * 输出直接是 `WorkBuddyMediaModel[]`，这样工具与卡片不必知道新协议；模型能力
 * 挂在 `image` 字段上，`api: 'miora'` 决定上游走任务接口。上游字段拼写兼容
 * `model_id` / `id` / `label` / `name` 与 `capabilities` 内外两层。
 */
export function parseMioraImageModels(payload: unknown): WorkBuddyMediaModel[] {
  const capability = extractImageCapability(payload)
  if (capability === undefined) return []
  const rawModels = Array.isArray(capability['models']) ? capability['models'] : []
  const defaultModel = asString(capability['default_model']) ?? asString(capability['defaultModel'])
  // 有些网关把公共能力（如 sizeConstraint / 水印开关）放在 capability 层，
  // 模型条目只覆盖自己不同的字段；以 capability 为底、模型再覆盖。
  const capabilityDefaults: JsonRecord = { ...capability }
  const models: WorkBuddyMediaModel[] = []
  for (const entry of rawModels) {
    const record = asRecord(entry)
    if (record === undefined) continue
    const nested = asRecord(record['capabilities']) ?? {}
    const merged: JsonRecord = { ...capabilityDefaults, ...record, ...nested }
    const id = asString(record['model_id']) ?? asString(record['id']) ?? asString(record['model'])
    if (id === undefined) continue
    const tools = stringList(merged['supportedTools'])
    const supportsGenerate = supportedToolsCheck(tools, ['text_to_image', 'text-to-image', 'texttoimage', 'generate'])
    const supportsEdit = supportedToolsCheck(tools, ['edit_image', 'image-to-image', 'imagetoimage', 'edit'])
    if (!supportsGenerate && !supportsEdit) continue
    const name = asString(record['label']) ?? asString(record['name'])
      ?? asString(merged['displayName']) ?? id
    const tags: string[] = []
    if (supportsGenerate) tags.push(IMAGE_TAG_TEXT_TO_IMAGE)
    if (supportsEdit) tags.push(IMAGE_TAG_IMAGE_TO_IMAGE)
    const sizeConstraint = parseSizeConstraint(record, merged)
    const allowedSizes = (stringList(merged['allowedSizes'])
      .map(normalizeMioraSize)
      .filter((size): size is string => size !== undefined))
    const aspectRatioSizes = parseMioraAspectRatioSizes(
      merged['aspectRatioSizes'] ?? merged['aspect_ratio_sizes'],
    )
    const allowedResolutions = stringList(merged['allowedResolutions'])
    const aspectRatios = stringList(merged['aspectRatios'])
    const maxReferenceImages = asFiniteNumber(merged['maxReferenceImages'])
    const supportsWatermark = typeof merged['supportsWatermark'] === 'boolean'
      ? merged['supportsWatermark'] as boolean
      : undefined
    const watermarkFootnoteValues = stringRecord(
      merged['watermarkFootnoteValues'] ?? merged['watermark_footnote_values'],
    )
    const defaultResolution = asString(merged['defaultResolution'])
    const promptLengthLimit = asFiniteNumber(merged['promptLengthLimit'])
    const isDefault = defaultModel === id || record['default'] === true
      || merged['default'] === true || merged['isDefault'] === true
    const info: WorkBuddyImageModelInfo = {
      api: 'miora',
      supportsGenerate,
      supportsEdit,
      ...(maxReferenceImages === undefined ? {} : { maxReferenceImages }),
      ...(allowedSizes.length === 0 ? {} : { allowedSizes }),
      ...(aspectRatioSizes === undefined ? {} : { aspectRatioSizes }),
      ...(allowedResolutions.length === 0 ? {} : { allowedResolutions }),
      ...(aspectRatios.length === 0 ? {} : { aspectRatios }),
      ...(sizeConstraint === undefined ? {} : { sizeConstraint }),
      ...(supportsWatermark === undefined ? {} : { supportsWatermark }),
      ...(watermarkFootnoteValues === undefined ? {} : { watermarkFootnoteValues }),
      ...(defaultResolution === undefined ? {} : { defaultResolution }),
      ...(promptLengthLimit === undefined ? {} : { promptLengthLimit }),
      ...(isDefault ? { isDefault } : {}),
    }
    models.push({ id, name, tags, image: info })
  }
  return models
}

/** 解析 `/uploads` 响应。 */
export interface MioraUploadResult {
  readonly fileKey: string
  readonly reused: boolean
  readonly upload?: {
    readonly url: string
    readonly method: string
    readonly headers?: Readonly<Record<string, string>>
  }
}

export function parseMioraUpload(payload: unknown): MioraUploadResult {
  const data = asRecord(mioraDataOf(payload))
  const fileKey = asString(data?.['file_key']) ?? asString(data?.['fileKey'])
  if (fileKey === undefined) {
    throw new WorkBuddyImageError('workbuddy image: miora 上传响应缺少 file_key', 'UPSTREAM')
  }
  const reused = data?.['reused'] === true
  const rawUpload = asRecord(data?.['upload'])
  const url = asString(rawUpload?.['url'])
  if (reused || url === undefined) return { fileKey, reused }
  const method = asString(rawUpload?.['method']) ?? 'PUT'
  const headers = stringRecord(rawUpload?.['headers'])
  return {
    fileKey,
    reused,
    upload: {
      url,
      method,
      ...(headers === undefined ? {} : { headers }),
    },
  }
}

/** 一个任务的状态快照（提交响应与 batch-get 响应共用）。 */
export interface MioraTaskState {
  readonly taskId: string
  readonly status: string
  readonly url?: string
  readonly artifactExpired?: boolean
  /** 视频产物的 URL 列表（issue #621）；图片任务为空。 */
  readonly videos?: readonly string[]
  /** 视频产物存在但没有 URL / 已过期。图片任务不看这个字段。 */
  readonly videoArtifactExpired?: boolean
  readonly credit?: number
  readonly nextPollAfterMs?: number
  readonly error?: {
    readonly code?: string
    readonly message?: string
    readonly retryable?: boolean
  }
}

function parseMioraTaskRecord(raw: unknown): MioraTaskState {
  const record = asRecord(raw)
  const taskId = asString(record?.['task_id']) ?? asString(record?.['taskId']) ?? asString(record?.['id'])
  if (record === undefined || taskId === undefined) {
    throw new WorkBuddyImageError('workbuddy image: miora 任务响应缺少 task_id', 'UPSTREAM')
  }
  const status = (asString(record['status']) ?? 'unknown').toLowerCase()
  let url: string | undefined
  let artifactExpired = false
  const videos: string[] = []
  let videoArtifactExpired = false
  const artifacts = Array.isArray(record['artifacts']) ? record['artifacts'] : []
  for (const artifact of artifacts) {
    const item = asRecord(artifact)
    if (item === undefined) continue
    const kind = asString(item['kind'])?.toLowerCase()
    const mime = (asString(item['mime_type']) ?? asString(item['mimeType']) ?? '').toLowerCase()
    const isVideo = kind === 'video' || mime.startsWith('video/')
    if (isVideo) {
      const artifactUrl = asString(item['url'])
      if (item['expired'] === true || artifactUrl === undefined) {
        videoArtifactExpired = true
        continue
      }
      videos.push(artifactUrl)
      continue
    }
    const isImage = kind === 'image' || mime.startsWith('image/')
    if (!isImage) continue
    const artifactUrl = asString(item['url'])
    if (item['expired'] === true || artifactUrl === undefined) {
      artifactExpired = true
      continue
    }
    url = artifactUrl
    break
  }
  const billing = asRecord(record['billing'])
  const credit = asFiniteNumber(billing?.['actual_credit'])
    ?? asFiniteNumber(billing?.['actualCredit'])
    ?? asFiniteNumber(billing?.['credit'])
  const rawError = asRecord(record['error'])
  const errorCode = asString(rawError?.['code']) ?? asString(rawError?.['error_code'])
  const errorMessage = asString(rawError?.['message']) ?? asString(rawError?.['msg'])
  const error = rawError === undefined
    ? undefined
    : {
      ...(errorCode === undefined ? {} : { code: errorCode }),
      ...(errorMessage === undefined ? {} : { message: errorMessage }),
      ...(typeof rawError['retryable'] === 'boolean' ? { retryable: rawError['retryable'] as boolean } : {}),
    }
  const nextPollAfterMs = asFiniteNumber(record['next_poll_after_ms'])
    ?? asFiniteNumber(record['nextPollAfterMs'])
  return {
    taskId,
    status,
    ...(url === undefined ? {} : { url }),
    ...(artifactExpired ? { artifactExpired } : {}),
    ...(videos.length === 0 ? {} : { videos }),
    ...(videoArtifactExpired ? { videoArtifactExpired } : {}),
    ...(credit === undefined || credit < 0 ? {} : { credit }),
    ...(nextPollAfterMs === undefined ? {} : { nextPollAfterMs }),
    ...(error === undefined ? {} : { error }),
  }
}

/** 解析 `POST /tasks` 的响应（`data` 就是任务对象）。 */
export function parseMioraSubmittedTask(payload: unknown): MioraTaskState {
  const data = mioraDataOf(payload)
  const record = asRecord(data)
  const task = record !== undefined && asRecord(record['task']) !== undefined
    ? record['task']
    : data
  return parseMioraTaskRecord(task)
}

/** 解析 `POST /tasks/batch-get` 的响应（`data.tasks[]`）。 */
export function parseMioraTaskList(payload: unknown): MioraTaskState[] {
  const data = mioraDataOf(payload)
  const record = asRecord(data)
  const rawTasks = Array.isArray(data)
    ? data
    : Array.isArray(record?.['tasks'])
      ? record['tasks'] as unknown[]
      : []
  return rawTasks.map(parseMioraTaskRecord)
}

/** 构造 `POST /tasks` 的请求体。size 与 resolution/aspect_ratio 互斥。 */
export interface MioraTaskInput {
  readonly model: string
  readonly prompt: string
  readonly size?: string
  readonly resolution?: string
  readonly aspectRatio?: string
  readonly references?: readonly { readonly file_key: string }[]
  readonly footnote?: string
}

export function buildMioraTaskBody(input: MioraTaskInput): Record<string, unknown> {
  const params: Record<string, unknown> = { prompt: input.prompt }
  if (input.references !== undefined && input.references.length > 0) {
    params['references'] = input.references.map(reference => ({ file_key: reference.file_key }))
  }
  if (input.resolution !== undefined || input.aspectRatio !== undefined) {
    if (input.resolution !== undefined) params['resolution'] = input.resolution
    if (input.aspectRatio !== undefined) params['aspect_ratio'] = input.aspectRatio
  } else if (input.size !== undefined) {
    params['size'] = input.size
  }
  if (input.footnote !== undefined && input.footnote !== '') params['footnote'] = input.footnote
  return {
    capability: MIORA_IMAGE_CAPABILITY,
    model: input.model,
    params,
  }
}

/**
 * 把一次非 2xx / 非零 code 的 miora 响应翻成带稳定 `code` 的错误。
 *
 * 映射与旧 `describeImageFailure` 保持同族：额度耗尽、限流、鉴权、路由缺失都要
 * 让上层能决定换号 / 重登 / 回退旧接口；`MODEL_NOT_AVAILABLE` 与
 * `INVALID_ARGUMENT` 是模型/参数问题，分别给 `NO_IMAGE_MODEL` 与 `INVALID_ARGS`。
 */
export function describeMioraFailure(status: number, bodyText: string): WorkBuddyImageError {
  const text = bodyText.trim()
  let envelope: JsonRecord | undefined
  if (text.startsWith('{')) {
    try {
      envelope = asRecord(JSON.parse(text) as unknown)
    } catch {
      envelope = undefined
    }
  }
  const errorCode = asString(envelope?.['error_code']) ?? asString(envelope?.['errorCode'])
  const numericCode = asFiniteNumber(envelope?.['code'])
  const message = asString(envelope?.['msg']) ?? asString(envelope?.['message'])
  const requestId = asString(envelope?.['requestId']) ?? asString(envelope?.['request_id'])
  const taskId = asString(envelope?.['taskId']) ?? asString(envelope?.['task_id'])
  const detailParts: string[] = []
  if (errorCode !== undefined) detailParts.push(`error_code ${errorCode}`)
  if (numericCode !== undefined && numericCode !== 0) detailParts.push(`code ${numericCode}`)
  if (message !== undefined) detailParts.push(message)
  else if (text !== '' && envelope === undefined) detailParts.push(text.slice(0, 240))
  if (requestId !== undefined) detailParts.push(`requestId ${requestId}`)
  if (taskId !== undefined) detailParts.push(`task_id ${taskId}`)
  const detail = detailParts.join('; ')
  const haystack = `${errorCode ?? ''} ${numericCode ?? ''} ${message ?? ''} ${text}`.toLowerCase()
  const isRouteMissing = status === 404 || status === 405
    || errorCode === 'ROUTE_NOT_FOUND'
    || numericCode === 14401
    || haystack.includes('14401')
    || haystack.includes('route config not found')
  if (!isRouteMissing && (errorCode === 'QUOTA_EXCEEDED' || numericCode === 14018
    || /credits?\s+exhausted|insufficient\s+credits?|quota\s+exceeded/.test(haystack)
    || /额度用尽|积分不足|余额不足/.test(text))) {
    return new WorkBuddyImageError(
      `workbuddy image: 账号额度已用尽，请购买加量包或换一个账号。${detail === '' ? '' : ` ${detail}`}`,
      'OUT_OF_CREDIT',
    )
  }
  if (errorCode === 'RATE_LIMITED' || errorCode === 'CONCURRENCY_LIMITED'
    || errorCode === 'UPSTREAM_BUSY' || status === 429) {
    return new WorkBuddyImageError(
      `workbuddy image: 触发上游限流（${errorCode ?? `HTTP ${status}`}），稍后再试。${detail === '' ? '' : ` ${detail}`}`,
      'RATE_LIMIT',
    )
  }
  if (status === 401 || status === 403 || errorCode === 'UNAUTHENTICATED'
    || errorCode === 'AUTH' || errorCode === 'UNAUTHORIZED') {
    return new WorkBuddyImageError(
      `workbuddy image: 凭据被上游拒绝（HTTP ${status}），请在插件设置里重新登录 WorkBuddy。${detail === '' ? '' : ` ${detail}`}`,
      'AUTH',
    )
  }
  if (isRouteMissing) {
    return new WorkBuddyImageError(
      `workbuddy image: 上游没有这条生图路由（HTTP ${status}）——该区网关没有开放生图接口。${detail === '' ? '' : ` ${detail}`}`,
      'NO_ROUTE',
    )
  }
  if (errorCode === 'MODEL_NOT_AVAILABLE') {
    return new WorkBuddyImageError(
      `workbuddy image: 上游没有可用模型。${detail === '' ? '' : ` ${detail}`}`,
      'NO_IMAGE_MODEL',
    )
  }
  if (errorCode === 'INVALID_ARGUMENT') {
    return new WorkBuddyImageError(
      `workbuddy image: 上游拒绝了这个参数组合。${detail === '' ? '' : ` ${detail}`}`,
      'INVALID_ARGS',
    )
  }
  return new WorkBuddyImageError(
    `workbuddy image: 上游失败（HTTP ${status}）${detail === '' ? '' : `: ${detail}`}`,
    'UPSTREAM',
  )
}

/** 任务终态失败的错误；带 task id 与上游 error.code/message。 */
export function describeMioraTaskFailure(state: MioraTaskState): WorkBuddyImageError {
  const errorCode = state.error?.code
  const message = state.error?.message ?? `任务状态 ${state.status}`
  const haystack = `${errorCode ?? ''} ${message}`.toLowerCase()
  const suffix = `（task ${state.taskId}${errorCode === undefined ? '' : `, error_code ${errorCode}`}）`
  if (state.status === 'cancelled' || state.status === 'canceled') {
    return new WorkBuddyImageError(`workbuddy image: 生图任务已取消${suffix}。`, 'CANCELLED')
  }
  if (errorCode === 'QUOTA_EXCEEDED' || /credits?\s+exhausted|insufficient\s+credits?|quota\s+exceeded/.test(haystack)) {
    return new WorkBuddyImageError(`workbuddy image: 账号额度已用尽，请购买加量包或换一个账号。${suffix} ${message}`, 'OUT_OF_CREDIT')
  }
  if (errorCode === 'RATE_LIMITED' || errorCode === 'CONCURRENCY_LIMITED' || errorCode === 'UPSTREAM_BUSY') {
    return new WorkBuddyImageError(`workbuddy image: 上游限流或繁忙。${suffix} ${message}`, 'RATE_LIMIT')
  }
  if (errorCode === 'CONTENT_REJECTED') {
    return new WorkBuddyImageError(`workbuddy image: 请求被内容审核拒绝。${suffix} ${message}`, 'UPSTREAM')
  }
  if (errorCode === 'INVALID_ARGUMENT') {
    return new WorkBuddyImageError(`workbuddy image: 生图任务参数被上游拒绝。${suffix} ${message}`, 'INVALID_ARGS')
  }
  if (errorCode === 'MODEL_NOT_AVAILABLE') {
    return new WorkBuddyImageError(`workbuddy image: 模型不可用。${suffix} ${message}`, 'NO_IMAGE_MODEL')
  }
  return new WorkBuddyImageError(`workbuddy image: 生图任务失败${suffix}: ${message}`, 'UPSTREAM')
}

interface SizeCandidate {
  readonly size: string
  readonly width: number
  readonly height: number
  readonly ratio: string
  readonly resolution?: string
}

function addCandidate(map: Map<string, SizeCandidate>, size: string, resolution?: string): void {
  const normalized = normalizeMioraSize(size)
  if (normalized === undefined) return
  const dimensions = parseDimensions(normalized)
  if (dimensions === undefined) return
  const key = `${normalized}|${resolution ?? ''}`
  if (map.has(key)) return
  map.set(key, {
    size: normalized,
    width: dimensions.width,
    height: dimensions.height,
    ratio: canonicalRatioOfSize(dimensions.width, dimensions.height),
    ...(resolution === undefined ? {} : { resolution }),
  })
}

function satisfiesConstraint(candidate: SizeCandidate, constraint: WorkBuddyImageSizeConstraint | undefined): boolean {
  if (constraint === undefined) return true
  if (constraint.minEdge !== undefined
    && Math.min(candidate.width, candidate.height) < constraint.minEdge) return false
  if (constraint.maxEdge !== undefined
    && Math.max(candidate.width, candidate.height) > constraint.maxEdge) return false
  if (constraint.minPixels !== undefined && candidate.width * candidate.height < constraint.minPixels) return false
  if (constraint.maxPixels !== undefined && candidate.width * candidate.height > constraint.maxPixels) return false
  return true
}

function resolutionRank(value: string): number | undefined {
  const normalized = value.trim().toLowerCase()
  const known: Record<string, number> = { '1k': 1080, '1.5k': 1280, '2k': 1440, '4k': 2160 }
  if (known[normalized] !== undefined) return known[normalized]
  const numeric = Number(normalized.replace(/p$/, ''))
  return Number.isInteger(numeric) && numeric > 0 ? numeric : undefined
}

function closestRatio(allowed: readonly string[], requestedRatio: string): string | undefined {
  if (allowed.length === 0) return undefined
  const requested = canonicalRatioText(requestedRatio) ?? requestedRatio
  for (const ratio of allowed) {
    if ((canonicalRatioText(ratio) ?? ratio) === requested) return ratio
  }
  const [reqW = 1, reqH = 1] = requested.split(':').map(Number)
  let best: string | undefined
  let bestScore = Number.POSITIVE_INFINITY
  for (const ratio of allowed) {
    const canonical = canonicalRatioText(ratio) ?? ratio
    const [w = 1, h = 1] = canonical.split(':').map(Number)
    const score = Math.abs(Math.log((w / h) / (reqW / reqH)))
    if (score < bestScore) {
      bestScore = score
      best = ratio
    }
  }
  return best
}

function fitPixelsToConstraint(
  width: number,
  height: number,
  constraint: WorkBuddyImageSizeConstraint,
): { readonly width: number; readonly height: number } | undefined {
  let lower = 0
  let upper = Number.POSITIVE_INFINITY
  if (constraint.minEdge !== undefined) {
    lower = Math.max(lower, constraint.minEdge / Math.min(width, height))
  }
  if (constraint.maxEdge !== undefined) {
    upper = Math.min(upper, constraint.maxEdge / Math.max(width, height))
  }
  if (constraint.minPixels !== undefined) {
    lower = Math.max(lower, Math.sqrt(constraint.minPixels / (width * height)))
  }
  if (constraint.maxPixels !== undefined) {
    upper = Math.min(upper, Math.sqrt(constraint.maxPixels / (width * height)))
  }
  if (lower > upper + 1e-9) return undefined
  let scale = 1
  if (scale < lower) scale = lower
  if (scale > upper) scale = upper
  let nextWidth = Math.max(1, Math.round(width * scale))
  let nextHeight = Math.max(1, Math.round(height * scale))
  // 向上取整补足 minPixels / minEdge；缩放取整掉下去一位是常事。
  while (constraint.minPixels !== undefined && nextWidth * nextHeight < constraint.minPixels) {
    nextWidth += 1
    nextHeight += 1
    if (constraint.maxEdge !== undefined && Math.max(nextWidth, nextHeight) > constraint.maxEdge) return undefined
    if (constraint.maxPixels !== undefined && nextWidth * nextHeight > constraint.maxPixels) return undefined
  }
  while (constraint.minEdge !== undefined && Math.min(nextWidth, nextHeight) < constraint.minEdge) {
    nextWidth += 1
    nextHeight += 1
    if (constraint.maxEdge !== undefined && Math.max(nextWidth, nextHeight) > constraint.maxEdge) return undefined
    if (constraint.maxPixels !== undefined && nextWidth * nextHeight > constraint.maxPixels) return undefined
  }
  if (constraint.maxEdge !== undefined && Math.max(nextWidth, nextHeight) > constraint.maxEdge) return undefined
  if (constraint.maxPixels !== undefined && nextWidth * nextHeight > constraint.maxPixels) return undefined
  return { width: nextWidth, height: nextHeight }
}

/** 尺寸换算结果：发给上游的形状参数与对用户说明的改动。 */
export interface MioraSizePlan {
  /** 回给调用方/用户的像素尺寸。resolution+aspect_ratio 形态下是名义尺寸。 */
  readonly size: string
  readonly requested?: string
  readonly note?: string
  readonly params: {
    readonly size?: string
    readonly resolution?: string
    readonly aspectRatio?: string
  }
}

export interface MioraSizeRequest {
  readonly width: number
  readonly height: number
  /** `size: auto` 时只按输入图比例挑模型可用档位。 */
  readonly auto?: boolean
  /** 用户原本写的尺寸（用于 note 与 requestedSize）。 */
  readonly label?: string
}

/**
 * 按模型能力把用户请求的像素尺寸换算成 `/miora/v1` 接受的形状。
 *
 * 优先级：
 *  1. 模型给了具体档位（allowedSizes / aspectRatioSizes）→ 选同比例最近档；
 *     同比例没有就取比例最接近的档，并写清改成了什么。
 *  2. 给了 sizeConstraint → 按比例缩放/放大到像素与边长约束内。
 *  3. 只给了 allowedResolutions / aspectRatios → 用 resolution + aspect_ratio 提交。
 *
 * 返回 undefined 表示这个模型没有声明任何尺寸能力，调用方应回退旧规划器。
 */
export function planMioraImageSize(
  request: MioraSizeRequest,
  info: WorkBuddyImageModelInfo,
): MioraSizePlan | undefined {
  const constraint = info.sizeConstraint
  const candidates = new Map<string, SizeCandidate>()
  for (const size of info.allowedSizes ?? []) addCandidate(candidates, size)
  for (const [ratio, byResolution] of Object.entries(info.aspectRatioSizes ?? {})) {
    for (const [resolution, size] of Object.entries(byResolution)) {
      const normalized = normalizeMioraSize(size)
      if (normalized === undefined) continue
      const dims = parseDimensions(normalized)
      if (dims === undefined) continue
      const key = `${normalized}|${resolution}|${ratio}`
      if (candidates.has(key)) continue
      candidates.set(key, {
        size: normalized,
        width: dims.width,
        height: dims.height,
        ratio: canonicalRatioOfSize(dims.width, dims.height),
        resolution,
      })
    }
  }
  const all = [...candidates.values()]
  // 只用真正满足 sizeConstraint 的候选：任何候选都不满足时，宁可退回下面的
  // 约束缩放或 resolution/aspect_ratio 形态，也不能把已知越界的档位发上去。
  const pool = all.filter(candidate => satisfiesConstraint(candidate, constraint))
  const requestedWidth = Math.max(1, Math.round(request.width))
  const requestedHeight = Math.max(1, Math.round(request.height))
  const requestedLabel = request.label ?? `${requestedWidth}x${requestedHeight}`
  const requestedRatio = canonicalRatioOfSize(requestedWidth, requestedHeight)
  const requestedArea = requestedWidth * requestedHeight
  const requestedLongEdge = Math.max(requestedWidth, requestedHeight)

  if (pool.length > 0) {
    const exact = pool.find(candidate => candidate.width === requestedWidth && candidate.height === requestedHeight)
    if (!request.auto && exact !== undefined) {
      return { size: exact.size, params: { size: exact.size } }
    }
    const sameRatio = pool.filter(candidate => candidate.ratio === requestedRatio)
    const ratioPool = sameRatio.length > 0 ? sameRatio : pool
    let best = ratioPool[0]
    let bestScore = Number.POSITIVE_INFINITY
    for (const candidate of ratioPool) {
      const ratioDiff = Math.abs(Math.log((candidate.width / candidate.height)
        / (requestedWidth / requestedHeight)))
      const areaDiff = request.auto
        ? Math.abs(Math.log(Math.max(candidate.width, candidate.height) / requestedLongEdge))
        : Math.abs(Math.log((candidate.width * candidate.height) / requestedArea))
      // 比例永远优先于面积；auto 用长边贴近输入图，固定尺寸用面积贴近。
      const score = ratioDiff * 1_000_000 + areaDiff
      const defaultBonus = info.defaultResolution !== undefined && candidate.resolution === info.defaultResolution
        ? -0.0001 : 0
      if (score + defaultBonus < bestScore) {
        bestScore = score + defaultBonus
        best = candidate
      }
    }
    if (best === undefined) return undefined
    const changed = best.width !== requestedWidth || best.height !== requestedHeight
    const note = changed
      ? `${request.auto
        ? `size 写的是 auto，按输入图 ${requestedWidth}x${requestedHeight} 的比例/大小选择`
        : `你给的尺寸 ${requestedLabel} 不在模型可用档位内，已按模型能力选择`}`
        + ` ${best.size}${best.resolution === undefined ? '' : `（${best.resolution}）`}`
      : undefined
    return {
      size: best.size,
      ...(changed ? { requested: requestedLabel } : {}),
      ...(note === undefined ? {} : { note }),
      params: { size: best.size },
    }
  }

  if (constraint !== undefined) {
    const fitted = fitPixelsToConstraint(requestedWidth, requestedHeight, constraint)
    if (fitted !== undefined) {
      const size = `${fitted.width}x${fitted.height}`
      const changed = fitted.width !== requestedWidth || fitted.height !== requestedHeight
      const note = changed
        ? `${request.auto
          ? `size 写的是 auto，按输入图比例与模型像素约束选择`
          : `你给的尺寸 ${requestedLabel} 不符合模型像素约束（最小 ${constraint.minPixels ?? '—'} 像素），已按比例调整为`} ${size}`
        : undefined
      return {
        size,
        ...(changed ? { requested: requestedLabel } : {}),
        ...(note === undefined ? {} : { note }),
        params: { size },
      }
    }
  }

  const allowedRatios = info.aspectRatios ?? []
  const allowedResolutions = info.allowedResolutions ?? []
  if (allowedRatios.length === 0 && allowedResolutions.length === 0 && info.defaultResolution === undefined) {
    return undefined
  }
  // 旧调用方可能只给像素：没有比例表就沿用请求比例；有比例表则取最接近的一个。
  const ratio = closestRatio(allowedRatios, requestedRatio) ?? requestedRatio
  let resolution: string | undefined
  if (allowedResolutions.length > 0) {
    const preferred = info.defaultResolution
    if (preferred !== undefined && allowedResolutions.includes(preferred)) resolution = preferred
    else {
      const requestedRank = resolutionRank(`${requestedLongEdge}`)
      let bestResolution = allowedResolutions[0]
      let bestDiff = Number.POSITIVE_INFINITY
      for (const candidate of allowedResolutions) {
        const rank = resolutionRank(candidate)
        const diff = rank === undefined || requestedRank === undefined
          ? 0 : Math.abs(rank - requestedRank)
        if (diff < bestDiff) {
          bestDiff = diff
          bestResolution = candidate
        }
      }
      resolution = bestResolution
    }
  } else {
    resolution = info.defaultResolution
  }
  const params: { size?: string; resolution?: string; aspectRatio?: string } = {}
  if (resolution !== undefined) params.resolution = resolution
  params.aspectRatio = ratio
  const requestedCanonical = canonicalRatioText(requestedRatio) ?? requestedRatio
  const ratioChanged = (canonicalRatioText(ratio) ?? ratio) !== requestedCanonical
  const note = request.auto || ratioChanged || resolution !== undefined
    ? `已按模型能力提交${resolution === undefined ? '' : ` resolution=${resolution}`}、aspect_ratio=${ratio}`
    : undefined
  return {
    size: `${requestedWidth}x${requestedHeight}`,
    ...(request.auto || ratioChanged ? { requested: requestedLabel } : {}),
    ...(note === undefined ? {} : { note }),
    params,
  }
}
