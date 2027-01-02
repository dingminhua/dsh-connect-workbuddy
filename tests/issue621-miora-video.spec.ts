/**
 * Issue #621: CN video models come from `/miora/v1/capabilities` `video.generate`
 * and execute through the miora task API (`/uploads` → `/tasks` → `batch-get`).
 *
 * All fixtures are synthetic. They pin:
 *  - CN parses image.generate + video.generate from one capabilities read;
 *  - miora video exists → it is the CN video catalog and legacy is not read;
 *    miora video absent → legacy video models are merged back as fallback;
 *  - capability fields map onto videoGeneration / video switches;
 *  - text / frames / reference task bodies, video artifacts + actual_credit;
 *  - cancel / expired artifact / failure mapping;
 *  - tool-layer routing and local rejection of unsupported modes / audio /
 *    negative_prompt, while legacy models keep the old path.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WorkBuddyCredential } from '../src/auth.ts'
import {
  imageDataUrl,
} from '../src/image-gen.ts'
import { parseMioraImageModels } from '../src/image-miora.ts'
import {
  VIDEO_TAG_IMAGE_TO_VIDEO,
  VIDEO_TAG_TEXT_TO_VIDEO,
  WorkBuddyVideoError,
  pickVideoModel,
  type WorkBuddyMediaModel,
} from '../src/video-gen.ts'
import {
  buildMioraVideoTaskBody,
  parseMioraVideoModels,
} from '../src/video-miora.ts'
import { WorkBuddyUpstreamClient } from '../src/upstream.ts'
import { createVideoTool, type VideoToolDeps } from '../src/video-tool.ts'

function credential(domain = 'www.codebuddy.cn'): WorkBuddyCredential {
  return {
    accessToken: 'token',
    refreshToken: 'refresh',
    expiresAtMs: 0,
    domain,
    uid: '100000000001',
    enterpriseId: '<enterprise-id>',
    source: 'desktop',
    filePath: 'C:/tmp/workbuddy.info',
  }
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

const IMAGE_MODELS = Array.from({ length: 5 }, (_, index) => ({
  model_id: `hy-image-${index + 1}`,
  label: `Hunyuan Image ${index + 1}`,
  capabilities: { supportedTools: ['text_to_image'] },
}))

const VIDEO_MODELS = [
  {
    model_id: 'minimax-video-h3-lite',
    label: 'MiniMax Video H3 Lite',
    capabilities: {
      supportedTools: ['text_to_video', 'image_to_video'],
      constraints: {
        minSeconds: 4,
        maxSeconds: 15,
        defaultSeconds: 6,
        resolutions: ['480p', '720p', '1080p'],
        defaultResolution: '720p',
        aspectRatios: ['16:9', '9:16', '1:1'],
        defaultAspectRatio: '9:16',
        supportsFirstFrame: true,
        supportsFirstLastFrame: true,
        lastFrameRequiresFirstFrame: true,
      },
      supportsAudioControl: true,
      supportsNegativePrompt: true,
    },
  },
  {
    model_id: 'pixverse-video-v7',
    label: 'PixVerse Video V7',
    capabilities: {
      supportedTools: ['text_to_video'],
      minSeconds: 5,
      maxSeconds: 10,
      defaultSeconds: 5,
      allowedResolutions: ['720p', '1080p'],
      defaultResolution: '1080p',
      allowedAspectRatios: ['16:9', '9:16'],
      defaultAspectRatio: '16:9',
      supportsAudioControl: false,
    },
  },
  {
    model_id: 'reference-video-model',
    label: 'Reference Video Model',
    capabilities: {
      supportedTools: ['reference_to_video'],
      minSeconds: 5,
      maxSeconds: 10,
      defaultSeconds: 5,
      resolutions: ['720p'],
      aspectRatios: ['16:9'],
      supportsAudioControl: false,
      maxReferenceImages: 3,
      maxReferenceVideos: 1,
      maxReferenceAudios: 1,
      maxReferenceMaterials: 4,
      allowMixedReferenceMaterials: true,
      framesExclusiveWithReferenceMaterials: true,
      referenceAudioRequiresVisualMaterial: true,
    },
  },
  ...Array.from({ length: 6 }, (_, index) => ({
    model_id: `video-extra-${index + 1}`,
    label: `Video Extra ${index + 1}`,
    capabilities: { supportedTools: ['text_to_video'] },
  })),
]

const CAPABILITIES = {
  code: 0,
  msg: 'OK',
  data: {
    capabilities: [
      { key: 'image.generate', default_model: 'hy-image-1', models: IMAGE_MODELS },
      { key: 'video.generate', default_model: 'minimax-video-h3-lite', models: VIDEO_MODELS },
    ],
  },
}

const LEGACY_MEDIA = {
  code: 0,
  msg: 'OK',
  data: {
    models: [
      { id: 'hy-image-1', name: 'Legacy Hy Image', tags: ['text-to-image'] },
      { id: 'hunyuan-image-alpha', name: 'Legacy Image Alpha', tags: ['text-to-image'] },
      {
        id: 'kling-video-v3',
        name: 'Kling Video V3',
        tags: ['text-to-video', 'image-to-video'],
        videoGeneration: { resolutions: ['1080p'], defaultSeconds: 5, minSeconds: 5, maxSeconds: 10 },
      },
      { id: 'minimax-video-h3-lite', name: 'Legacy MiniMax H3 Lite', tags: ['text-to-video'] },
    ],
  },
}

const PNG_DATA_URL = imageDataUrl('image/png', Buffer.from('fake-png').toString('base64'))
const PNG_DATA_URL_2 = imageDataUrl('image/png', Buffer.from('fake-png-2').toString('base64'))

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('issue #621: video.generate capability parsing', () => {
  it('maps 5 image models + 9 video models and capability fields', () => {
    expect(parseMioraImageModels(CAPABILITIES)).toHaveLength(5)
    const videos = parseMioraVideoModels(CAPABILITIES)
    expect(videos).toHaveLength(9)
    expect(videos.map(model => model.id)).toEqual(VIDEO_MODELS.map(model => model.model_id))

    const lite = videos.find(model => model.id === 'minimax-video-h3-lite')!
    expect(lite.tags).toEqual([VIDEO_TAG_TEXT_TO_VIDEO, VIDEO_TAG_IMAGE_TO_VIDEO])
    expect(lite.video).toMatchObject({
      api: 'miora',
      supportsText: true,
      supportsFrames: true,
      supportsReference: false,
      supportsAudioControl: true,
      supportsNegativePrompt: true,
      isDefault: true,
    })
    expect(lite.videoGeneration).toEqual({
      minSeconds: 4,
      maxSeconds: 15,
      defaultSeconds: 6,
      resolutions: ['480p', '720p', '1080p'],
      defaultResolution: '720p',
      aspectRatios: ['16:9', '9:16', '1:1'],
      defaultAspectRatio: '9:16',
      supportsFirstFrame: true,
      supportsFirstLastFrame: true,
      lastFrameRequiresFirstFrame: true,
    })

    const pix = videos.find(model => model.id === 'pixverse-video-v7')!
    expect(pix.tags).toEqual([VIDEO_TAG_TEXT_TO_VIDEO])
    expect(pix.video).toMatchObject({
      api: 'miora',
      supportsText: true,
      supportsFrames: false,
      supportsReference: false,
      supportsAudioControl: false,
      supportsNegativePrompt: false,
    })
    expect(pix.videoGeneration).toEqual({
      minSeconds: 5,
      maxSeconds: 10,
      defaultSeconds: 5,
      resolutions: ['720p', '1080p'],
      defaultResolution: '1080p',
      aspectRatios: ['16:9', '9:16'],
      defaultAspectRatio: '16:9',
    })

    const reference = videos.find(model => model.id === 'reference-video-model')!
    expect(reference.tags).toEqual([VIDEO_TAG_IMAGE_TO_VIDEO])
    expect(reference.video).toMatchObject({
      supportsText: false,
      supportsFrames: false,
      supportsReference: true,
      supportsAudioControl: false,
    })
    expect(reference.videoGeneration).toMatchObject({
      maxReferenceImages: 3,
      maxReferenceVideos: 1,
      maxReferenceAudios: 1,
      maxReferenceMaterials: 4,
      allowMixedReferenceMaterials: true,
      framesExclusiveWithReferenceMaterials: true,
      referenceAudioRequiresVisualMaterial: true,
    })
  })

  it('reads alternate shapes, dedupes ids and skips models with no supported mode', () => {
    const models = parseMioraVideoModels({
      data: {
        capabilities: {
          'video.generate': {
            models: [
              {
                id: 'snake-video',
                name: 'Snake Video',
                capabilities: {
                  supported_tools: ['text-to-video'],
                  allowed_durations: [4, 8, 12],
                  default_duration: 8,
                  supported_resolutions: ['720p'],
                  default_aspect_ratio: '1:1',
                  supports_audio_control: true,
                },
              },
              { id: 'snake-video', name: 'Duplicate', capabilities: { supportedTools: ['text_to_video'] } },
              { id: 'audio-only', name: 'No mode', capabilities: { supportedTools: ['lipsync'] } },
              {
                model_id: 'top-level-model',
                supportedTools: ['text_to_video', 'reference_to_video'],
                minSeconds: 3,
                maxSeconds: 9,
                maxReferenceImages: 2,
              },
            ],
          },
        },
      },
    })
    expect(models.map(model => model.id)).toEqual(['snake-video', 'top-level-model'])
    const snake = models[0]!
    expect(snake.videoGeneration).toMatchObject({
      minSeconds: 4,
      maxSeconds: 12,
      defaultSeconds: 8,
      resolutions: ['720p'],
      defaultAspectRatio: '1:1',
    })
    expect(snake.video).toMatchObject({
      supportsText: true,
      supportsFrames: false,
      supportsReference: false,
      supportsAudioControl: true,
      supportsNegativePrompt: false,
    })
    const top = models[1]!
    expect(top.tags).toEqual([VIDEO_TAG_TEXT_TO_VIDEO, VIDEO_TAG_IMAGE_TO_VIDEO])
    expect(top.videoGeneration).toMatchObject({ minSeconds: 3, maxSeconds: 9, maxReferenceImages: 2 })
  })
})

describe('issue #621: CN media catalog merge', () => {
  it('uses miora video.generate as the CN video catalog and does not read legacy', async () => {
    const urls: string[] = []
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(url)
      if (url.includes('/miora/v1/capabilities')) return jsonResponse(CAPABILITIES)
      throw new Error(`unexpected upstream read: ${url}`)
    })
    const models = await new WorkBuddyUpstreamClient()
      .fetchMediaModels(credential())
    expect(urls).toEqual(['https://copilot.tencent.com/miora/v1/capabilities'])
    expect(models).toHaveLength(14)
    expect(models.filter(model => model.video?.api === 'miora')).toHaveLength(9)
    expect(models.filter(model => model.image?.api === 'miora')).toHaveLength(5)
    // pickVideoModel now finds the richer miora entry (not a legacy duplicate).
    const picked = pickVideoModel(models, undefined, VIDEO_TAG_TEXT_TO_VIDEO)
    expect(picked.id).toBe('minimax-video-h3-lite')
    expect(picked.video?.api).toBe('miora')
  })

  it('falls back to legacy video models only when miora has no video.generate', async () => {
    const urls: string[] = []
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(url)
      if (url.includes('/miora/v1/capabilities')) {
        return jsonResponse({
          code: 0,
          data: { capabilities: [{ key: 'image.generate', models: IMAGE_MODELS }] },
        })
      }
      if (url.endsWith('/v3/config')) return jsonResponse(LEGACY_MEDIA)
      throw new Error(`unexpected upstream read: ${url}`)
    })
    const models = await new WorkBuddyUpstreamClient().fetchMediaModels(credential())
    expect(urls).toEqual([
      'https://copilot.tencent.com/miora/v1/capabilities',
      'https://copilot.tencent.com/v3/config',
    ])
    // miora images only; legacy images skipped, legacy videos merged by tag.
    expect(models.map(model => model.id)).toEqual([
      'hy-image-1', 'hy-image-2', 'hy-image-3', 'hy-image-4', 'hy-image-5',
      'kling-video-v3', 'minimax-video-h3-lite',
    ])
    const kling = models.find(model => model.id === 'kling-video-v3')
    expect(kling?.video).toBeUndefined()
    expect(kling?.videoGeneration).toMatchObject({ resolutions: ['1080p'], minSeconds: 5, maxSeconds: 10 })
    expect(pickVideoModel(models, undefined, VIDEO_TAG_TEXT_TO_VIDEO).id).toBe('kling-video-v3')
  })

  it('falls back to the whole legacy catalog when capabilities fails', async () => {
    const urls: string[] = []
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(url)
      if (url.includes('/miora/v1/capabilities')) {
        return jsonResponse({ code: 500, msg: 'capability service down' }, 500)
      }
      if (url.endsWith('/v3/config')) return jsonResponse(LEGACY_MEDIA)
      throw new Error(`unexpected upstream read: ${url}`)
    })
    const models = await new WorkBuddyUpstreamClient().fetchMediaModels(credential())
    expect(urls).toEqual([
      'https://copilot.tencent.com/miora/v1/capabilities',
      'https://copilot.tencent.com/v3/config',
    ])
    expect(models.map(model => model.id)).toEqual([
      'hy-image-1', 'hunyuan-image-alpha', 'kling-video-v3', 'minimax-video-h3-lite',
    ])
    expect(models.every(model => model.video === undefined && model.image === undefined)).toBe(true)
  })
})

describe('issue #621: miora video task body', () => {
  it('builds text, frames and reference params with type and file_key refs', () => {
    expect(buildMioraVideoTaskBody({
      model: 'minimax-video-h3-lite',
      prompt: 'a cat surfing',
      type: 'text',
      seconds: 6,
      resolution: '720p',
      aspectRatio: '9:16',
      enableAudio: true,
      negativePrompt: 'blurry',
    })).toEqual({
      capability: 'video.generate',
      model: 'minimax-video-h3-lite',
      params: {
        type: 'text',
        prompt: 'a cat surfing',
        seconds: 6,
        resolution: '720p',
        aspect_ratio: '9:16',
        enable_audio: true,
        negative_prompt: 'blurry',
      },
    })

    expect(buildMioraVideoTaskBody({
      model: 'minimax-video-h3-lite',
      prompt: 'turn and wave',
      type: 'frames',
      seconds: 5,
      resolution: '1080p',
      firstFrameKey: 'fk-first',
      lastFrameKey: 'fk-last',
    })).toEqual({
      capability: 'video.generate',
      model: 'minimax-video-h3-lite',
      params: {
        type: 'frames',
        prompt: 'turn and wave',
        seconds: 5,
        resolution: '1080p',
        first_frame: { file_key: 'fk-first' },
        last_frame: { file_key: 'fk-last' },
      },
    })

    expect(buildMioraVideoTaskBody({
      model: 'reference-video-model',
      prompt: 'same character, new scene',
      type: 'reference',
      seconds: 8,
      aspectRatio: '16:9',
      referenceImageKeys: ['fk-img-1', 'fk-img-2'],
      referenceVideoKeys: ['fk-vid-1'],
      referenceAudioKeys: ['fk-aud-1'],
    })).toEqual({
      capability: 'video.generate',
      model: 'reference-video-model',
      params: {
        type: 'reference',
        prompt: 'same character, new scene',
        seconds: 8,
        aspect_ratio: '16:9',
        reference_images: [{ file_key: 'fk-img-1' }, { file_key: 'fk-img-2' }],
        reference_videos: [{ file_key: 'fk-vid-1' }],
        reference_audios: [{ file_key: 'fk-aud-1' }],
      },
    })
  })
})

describe('issue #621: upstream miora video execution (mock fetch)', () => {
  it('submits frames via uploads -> tasks and polls batch-get for video artifact + actual_credit', async () => {
    const seen: { url: string; method?: string; body?: unknown }[] = []
    const uploadBodies: unknown[] = []
    let batchGets = 0
    vi.stubGlobal('fetch', async (url: string, init: { method?: string; body?: unknown } = {}) => {
      const body = typeof init.body === 'string' ? JSON.parse(init.body) as unknown : undefined
      seen.push({ url, ...(init.method === undefined ? {} : { method: init.method }), ...(body === undefined ? {} : { body }) })
      if (url.endsWith('/miora/v1/uploads')) {
        uploadBodies.push(body)
        const count = uploadBodies.length
        return jsonResponse({
          code: 0,
          data: {
            file_key: `fk-${count}`,
            reused: false,
            upload: { url: `https://upload.example/put-${count}`, method: 'PUT' },
          },
        })
      }
      if (url.startsWith('https://upload.example/put-')) {
        expect(init.method).toBe('PUT')
        return new Response(null, { status: 200 })
      }
      if (url.endsWith('/miora/v1/tasks')) {
        return jsonResponse({
          code: 0,
          data: { task_id: 'task-video-1', status: 'queued', next_poll_after_ms: 1 },
        })
      }
      if (url.endsWith('/miora/v1/tasks/batch-get')) {
        batchGets += 1
        if (batchGets === 1) {
          return jsonResponse({
            code: 0,
            data: { tasks: [{ task_id: 'task-video-1', status: 'running', next_poll_after_ms: 1 }] },
          })
        }
        return jsonResponse({
          code: 0,
          data: {
            tasks: [{
              task_id: 'task-video-1',
              status: 'succeeded',
              artifacts: [
                { kind: 'video', mime_type: 'video/mp4', url: 'https://cos.example/out.mp4' },
              ],
              billing: { actual_credit: 12.5 },
            }],
          },
        })
      }
      throw new Error(`unexpected request: ${url}`)
    })

    const client = new WorkBuddyUpstreamClient()
    const submission = await client.submitVideo(credential(), {
      model: 'minimax-video-h3-lite',
      prompt: 'a cat surfing',
      seconds: 6,
      resolution: '720p',
      enableAudio: true,
      negativePrompt: 'blurry',
      image: PNG_DATA_URL,
      lastImage: PNG_DATA_URL_2,
      api: 'miora',
    })
    expect(submission).toEqual({ taskId: 'task-video-1', warnings: [] })
    const outcome = await client.pollVideoTask(credential(), 'task-video-1', undefined, 'miora')
    expect(outcome).toEqual({ videos: ['https://cos.example/out.mp4'], credit: 12.5 })

    expect(uploadBodies).toEqual([
      expect.objectContaining({ mime_type: 'image/png', bytes: Buffer.from('fake-png').byteLength }),
      expect.objectContaining({ mime_type: 'image/png', bytes: Buffer.from('fake-png-2').byteLength }),
    ])
    const submit = seen.find(request => request.url.endsWith('/miora/v1/tasks'))
    expect(submit?.method).toBe('POST')
    expect(submit?.body).toEqual({
      capability: 'video.generate',
      model: 'minimax-video-h3-lite',
      params: {
        type: 'frames',
        prompt: 'a cat surfing',
        seconds: 6,
        resolution: '720p',
        enable_audio: true,
        negative_prompt: 'blurry',
        first_frame: { file_key: 'fk-1' },
        last_frame: { file_key: 'fk-2' },
      },
    })
    expect(seen.filter(request => request.url.endsWith('/miora/v1/tasks/batch-get'))).toHaveLength(2)
    expect(batchGets).toBe(2)
    expect(seen.some(request => request.url.includes('/v2/videos/'))).toBe(false)
  })

  it('uploads reference image/video/audio and builds params.type=reference', async () => {
    const uploadBodies: unknown[] = []
    let submitBody: unknown
    vi.stubGlobal('fetch', async (url: string, init: { method?: string; body?: unknown } = {}) => {
      const body = typeof init.body === 'string' ? JSON.parse(init.body) as unknown : undefined
      if (url === 'https://media.example/ref.mp4') {
        return new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { 'content-type': 'video/mp4' },
        })
      }
      if (url.endsWith('/miora/v1/uploads')) {
        uploadBodies.push(body)
        const count = uploadBodies.length
        return jsonResponse({
          code: 0,
          data: {
            file_key: `fk-${count}`,
            reused: false,
            upload: { url: `https://upload.example/put-${count}`, method: 'PUT' },
          },
        })
      }
      if (url.startsWith('https://upload.example/put-')) {
        return new Response(null, { status: 200 })
      }
      if (url.endsWith('/miora/v1/tasks')) {
        submitBody = body
        return jsonResponse({ code: 0, data: { task_id: 'task-ref', status: 'queued' } })
      }
      throw new Error(`unexpected request: ${url}`)
    })
    const audioDataUrl = 'data:audio/mpeg;base64,' + Buffer.from('fake-mp3').toString('base64')
    const submission = await new WorkBuddyUpstreamClient().submitVideo(credential(), {
      model: 'reference-video-model',
      prompt: 'same character',
      seconds: 8,
      aspectRatio: '16:9',
      referenceImages: [PNG_DATA_URL],
      referenceVideos: ['https://media.example/ref.mp4'],
      referenceAudios: [audioDataUrl],
      api: 'miora',
    })
    expect(submission.taskId).toBe('task-ref')
    expect(uploadBodies.map(body => (body as Record<string, unknown>)['mime_type']))
      .toEqual(['image/png', 'video/mp4', 'audio/mpeg'])
    expect(submitBody).toEqual({
      capability: 'video.generate',
      model: 'reference-video-model',
      params: {
        type: 'reference',
        prompt: 'same character',
        seconds: 8,
        aspect_ratio: '16:9',
        reference_images: [{ file_key: 'fk-1' }],
        reference_videos: [{ file_key: 'fk-2' }],
        reference_audios: [{ file_key: 'fk-3' }],
      },
    })
  })

  it('cancels the task and throws POLL_TIMEOUT when aborted during polling', async () => {
    const controller = new AbortController()
    let cancelUrl = ''
    vi.stubGlobal('fetch', async (url: string, init: { method?: string } = {}) => {
      if (url.endsWith('/miora/v1/tasks/batch-get')) {
        controller.abort()
        return jsonResponse({
          code: 0,
          data: { tasks: [{ task_id: 'task-cancel', status: 'running', next_poll_after_ms: 20 }] },
        })
      }
      if (url.includes('/miora/v1/tasks/task-cancel/cancel')) {
        cancelUrl = url
        expect(init.method).toBe('POST')
        return jsonResponse({ code: 0, data: {} })
      }
      throw new Error(`unexpected request: ${url}`)
    })
    const error = await new WorkBuddyUpstreamClient()
      .pollVideoTask(credential(), 'task-cancel', controller.signal, 'miora')
      .catch((thrown: unknown) => thrown as WorkBuddyVideoError) as WorkBuddyVideoError
    expect(error).toBeInstanceOf(WorkBuddyVideoError)
    expect(error.code).toBe('POLL_TIMEOUT')
    expect(error.message).toContain('task-cancel')
    expect(cancelUrl).toContain('/miora/v1/tasks/task-cancel/cancel')
  })

  it('maps task failure and expired/missing video artifacts', async () => {
    const tasks = [
      {
        task_id: 'task-failed',
        status: 'failed',
        error: { code: 'CONTENT_REJECTED', message: 'blocked by review' },
      },
      {
        task_id: 'task-expired',
        status: 'succeeded',
        artifacts: [{ kind: 'video', mime_type: 'video/mp4', url: '', expired: true }],
      },
      {
        task_id: 'task-empty',
        status: 'succeeded',
        artifacts: [],
      },
    ]
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.endsWith('/miora/v1/tasks/batch-get')) {
        return jsonResponse({ code: 0, data: { tasks } })
      }
      return jsonResponse({ code: 0, data: {} })
    })
    const client = new WorkBuddyUpstreamClient()
    const failed = await client.pollVideoTask(credential(), 'task-failed', undefined, 'miora')
      .catch((error: unknown) => error as WorkBuddyVideoError) as WorkBuddyVideoError
    expect(failed.code).toBe('TASK_FAILED')
    expect(failed.message).toContain('task-failed')
    expect(failed.message).toContain('blocked by review')
    const expired = await client.pollVideoTask(credential(), 'task-expired', undefined, 'miora')
      .catch((error: unknown) => error as WorkBuddyVideoError) as WorkBuddyVideoError
    expect(expired.code).toBe('EMPTY_RESULT')
    expect(expired.message).toContain('过期')
    const empty = await client.pollVideoTask(credential(), 'task-empty', undefined, 'miora')
      .catch((error: unknown) => error as WorkBuddyVideoError) as WorkBuddyVideoError
    expect(empty.code).toBe('EMPTY_RESULT')
    expect(empty.message).toContain('没有返回视频 URL')
  })

  it('keeps legacy /v2/videos endpoints when api is absent', async () => {
    const urls: string[] = []
    vi.stubGlobal('fetch', async (url: string, init: { body?: unknown } = {}) => {
      urls.push(url)
      if (url.endsWith('/v2/videos/generations')) {
        expect(JSON.parse(init.body as string)).toMatchObject({
          model: 'kling-video-v3',
          prompt: 'legacy prompt',
          seconds: 5,
          extra_parameters: { resolution: '1080p', enable_audio: true, aspect_ratio: '16:9' },
        })
        return jsonResponse({ code: 0, data: { id: 'legacy-task-1' } })
      }
      if (url.endsWith('/v2/videos/tasks')) {
        return jsonResponse({
          code: 0,
          data: { status: 'completed', data: [{ url: 'https://cos.example/legacy.mp4' }], usage: { credit: 3 } },
        })
      }
      throw new Error(`unexpected request: ${url}`)
    })
    const client = new WorkBuddyUpstreamClient()
    const submission = await client.submitVideo(credential(), {
      model: 'kling-video-v3',
      prompt: 'legacy prompt',
      seconds: 5,
      resolution: '1080p',
    })
    expect(submission.taskId).toBe('legacy-task-1')
    const outcome = await client.pollVideoTask(credential(), 'legacy-task-1')
    expect(outcome).toEqual({ videos: ['https://cos.example/legacy.mp4'], credit: 3 })
    expect(urls).toEqual([
      'https://copilot.tencent.com/v2/videos/generations',
      'https://copilot.tencent.com/v2/videos/tasks',
    ])
  })

  it.each([
    [401, 'AUTH'],
    [429, 'RATE_LIMIT'],
    [402, 'OUT_OF_CREDIT'],
  ] as const)('preserves upload HTTP %i as %s instead of flattening it to REJECTED', async (status, code) => {
    const urls: string[] = []
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(url)
      if (url.endsWith('/miora/v1/uploads')) {
        return jsonResponse({
          code: status === 402 ? 14018 : status,
          msg: status === 402 ? 'credits exhausted' : 'upload rejected',
        }, status)
      }
      throw new Error(`unexpected request: ${url}`)
    })
    const error = await new WorkBuddyUpstreamClient().submitVideo(credential(), {
      model: 'minimax-video-h3-lite',
      prompt: 'a cat surfing',
      seconds: 6,
      image: PNG_DATA_URL,
      api: 'miora',
    }).catch((thrown: unknown) => thrown as WorkBuddyVideoError) as WorkBuddyVideoError
    expect(error).toBeInstanceOf(WorkBuddyVideoError)
    expect(error.code).toBe(code)
    expect(urls).toEqual(['https://copilot.tencent.com/miora/v1/uploads'])
  })
})

function mioraModels(): readonly WorkBuddyMediaModel[] {
  return parseMioraVideoModels(CAPABILITIES)
}

function videoDeps(
  models: readonly WorkBuddyMediaModel[],
  overrides: Partial<VideoToolDeps> = {},
): VideoToolDeps {
  return {
    resolveCredential: async () => credential(),
    listMediaModels: async () => models,
    submitVideo: async () => ({ taskId: 'task-1', warnings: [] }),
    pollVideoTask: async () => ({ videos: ['https://cos.example/v.mp4'], credit: 9 }),
    downloadVideo: async () => '/tmp/workbuddy-video-test.mp4',
    logger: { warn: () => undefined },
    ...overrides,
  }
}

describe('issue #621: video tool miora routing and local validation', () => {
  it('routes miora text models with mapped defaults and passes api=miora to poll', async () => {
    const submitVideo = vi.fn(async (..._args: unknown[]) => ({ taskId: 'task-1', warnings: [] }))
    const pollVideoTask = vi.fn(async (..._args: unknown[]) => ({ videos: ['https://cos.example/v.mp4'], credit: 9 }))
    const tool = createVideoTool(videoDeps(mioraModels(), { submitVideo, pollVideoTask }))
    const result = await tool.execute({ prompt: 'a cat surfing' }, {})
    expect(submitVideo).toHaveBeenCalledTimes(1)
    const request = submitVideo.mock.calls[0]?.[1] as Record<string, unknown>
    expect(request).toMatchObject({
      api: 'miora',
      model: 'minimax-video-h3-lite',
      prompt: 'a cat surfing',
      seconds: 6,
      resolution: '720p',
      aspectRatio: '9:16',
      enableAudio: true,
    })
    expect(pollVideoTask).toHaveBeenCalledTimes(1)
    expect(pollVideoTask.mock.calls[0]?.[3]).toBe('miora')
    expect(result['model']).toBe('minimax-video-h3-lite')
    expect(result['seconds']).toBe(6)
    expect(result['resolution']).toBe('720p')
    expect(Array.isArray(result['videos'])).toBe(true)
  })

  it('forwards supported negative_prompt and explicit enable_audio=false', async () => {
    const submitVideo = vi.fn(async (..._args: unknown[]) => ({ taskId: 'task-1', warnings: [] }))
    const pollVideoTask = vi.fn(async (..._args: unknown[]) => ({ videos: ['https://cos.example/v.mp4'] }))
    const tool = createVideoTool(videoDeps(mioraModels(), { submitVideo, pollVideoTask }))
    await tool.execute({
      prompt: 'a cat',
      negative_prompt: 'blur',
      enable_audio: false,
      seconds: 10,
      resolution: '1080p',
    }, {})
    const request = submitVideo.mock.calls[0]?.[1] as Record<string, unknown>
    expect(request).toMatchObject({
      api: 'miora',
      negativePrompt: 'blur',
      enableAudio: false,
      seconds: 10,
      resolution: '1080p',
    })
  })

  it('selects a reference-capable model when the default model only supports frames', async () => {
    const submitVideo = vi.fn(async (..._args: unknown[]) => ({ taskId: 'task-1', warnings: [] }))
    const tool = createVideoTool(videoDeps(mioraModels(), { submitVideo }))
    await tool.execute({
      prompt: 'same character, new scene',
      reference_images: [PNG_DATA_URL],
    }, {})
    const request = submitVideo.mock.calls[0]?.[1] as Record<string, unknown>
    expect(request['model']).toBe('reference-video-model')
    expect(request['api']).toBe('miora')
  })

  it('honors the capability default even when it is not the first roster row', async () => {
    const submitVideo = vi.fn(async (..._args: unknown[]) => ({ taskId: 'task-1', warnings: [] }))
    const models = mioraModels()
    const pixverse = models.find(model => model.id === 'pixverse-video-v7')!
    const minimax = models.find(model => model.id === 'minimax-video-h3-lite')!
    const tool = createVideoTool(videoDeps([pixverse, minimax], { submitVideo }))
    await tool.execute({ prompt: 'a cat surfing' }, {})
    const request = submitVideo.mock.calls[0]?.[1] as Record<string, unknown>
    expect(request['model']).toBe('minimax-video-h3-lite')
  })

  it('rejects negative_prompt and enable_audio when the miora model does not declare support', async () => {
    const submitVideo = vi.fn(async (..._args: unknown[]) => ({ taskId: 'task-1', warnings: [] }))
    const tool = createVideoTool(videoDeps(mioraModels(), { submitVideo }))
    for (const args of [
      { prompt: 'a cat', model: 'pixverse-video-v7', negative_prompt: 'blur' },
      { prompt: 'a cat', model: 'pixverse-video-v7', enable_audio: true },
      { prompt: 'a cat', model: 'pixverse-video-v7', enable_audio: false },
    ]) {
      const error = await tool.execute(args, {}).catch((thrown: unknown) => thrown as WorkBuddyVideoError) as WorkBuddyVideoError
      expect(error).toBeInstanceOf(WorkBuddyVideoError)
      expect(error.code).toBe('INVALID_ARGS')
      expect(error.message).toContain('pixverse-video-v7')
    }
    expect(submitVideo).not.toHaveBeenCalled()
  })

  it('rejects mixing frames and references, and unsupported modes, before sending', async () => {
    const submitVideo = vi.fn(async (..._args: unknown[]) => ({ taskId: 'task-1', warnings: [] }))
    const tool = createVideoTool(videoDeps(mioraModels(), { submitVideo }))
    const mixed = await tool.execute({
      prompt: 'a cat',
      model: 'minimax-video-h3-lite',
      image: PNG_DATA_URL,
      reference_images: [PNG_DATA_URL_2],
    }, {}).catch((thrown: unknown) => thrown as WorkBuddyVideoError) as WorkBuddyVideoError
    expect(mixed.code).toBe('INVALID_ARGS')
    expect(mixed.message).toContain('只能选一种模式')

    const noFrames = await tool.execute({
      prompt: 'a cat',
      model: 'reference-video-model',
      image: PNG_DATA_URL,
    }, {}).catch((thrown: unknown) => thrown as WorkBuddyVideoError) as WorkBuddyVideoError
    expect(noFrames.code).toBe('INVALID_ARGS')
    expect(noFrames.message).toContain('首尾帧')
    expect(submitVideo).not.toHaveBeenCalled()
  })

  it('enforces mapped reference limits locally (maxReferenceImages)', async () => {
    const submitVideo = vi.fn(async (..._args: unknown[]) => ({ taskId: 'task-1', warnings: [] }))
    const tool = createVideoTool(videoDeps(mioraModels(), { submitVideo }))
    const error = await tool.execute({
      prompt: 'a cat',
      model: 'reference-video-model',
      reference_images: [PNG_DATA_URL, PNG_DATA_URL_2, PNG_DATA_URL, PNG_DATA_URL_2],
    }, {}).catch((thrown: unknown) => thrown as WorkBuddyVideoError) as WorkBuddyVideoError
    expect(error).toBeInstanceOf(WorkBuddyVideoError)
    expect(error.code).toBe('INVALID_ARGS')
    expect(error.message).toContain('最多收 3 个参考图')
    expect(submitVideo).not.toHaveBeenCalled()
  })

  it('keeps legacy models on the legacy route without api or miora validation', async () => {
    const submitVideo = vi.fn(async (..._args: unknown[]) => ({ taskId: 'legacy-task', warnings: [] }))
    const pollVideoTask = vi.fn(async (..._args: unknown[]) => ({ videos: ['https://cos.example/legacy.mp4'] }))
    const legacyModels: WorkBuddyMediaModel[] = [{
      id: 'kling-video-v3',
      name: 'Kling V3',
      tags: [VIDEO_TAG_TEXT_TO_VIDEO, VIDEO_TAG_IMAGE_TO_VIDEO],
      videoGeneration: { resolutions: ['1080p'], defaultSeconds: 5, minSeconds: 5, maxSeconds: 10 },
    }]
    const tool = createVideoTool(videoDeps(legacyModels, { submitVideo, pollVideoTask }))
    await tool.execute({
      prompt: 'legacy prompt',
      negative_prompt: 'blur',
      enable_audio: false,
    }, {})
    const request = submitVideo.mock.calls[0]?.[1] as Record<string, unknown>
    expect('api' in request).toBe(false)
    expect(request).toMatchObject({
      model: 'kling-video-v3',
      prompt: 'legacy prompt',
      seconds: 5,
      negativePrompt: 'blur',
      enableAudio: false,
    })
    expect(pollVideoTask.mock.calls[0]?.[3]).toBeUndefined()
  })
})
