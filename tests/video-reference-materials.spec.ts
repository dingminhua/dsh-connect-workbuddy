/**
 * 参考模式（reference_images / reference_videos / reference_audios）与尾帧（last_image）。
 *
 * 背景：上游目录早就给 `minimax-video-h3` 声明了 `maxReferenceImages: 9`、
 * `maxReferenceVideos: 3`、`maxReferenceAudios: 3`，WorkBuddy 桌面端内置 CLI 的
 * `VideoService` 也已经在 `POST /v2/videos/generations` 里发 `reference_images:[{image_url}]`
 * 这类字段；本插件此前只收一张 `image`，于是「角色图 + 场景图 + 道具图一起喂给视频模型」
 * 这条路只能绕成「先生图合成一张首帧再图生视频」。
 *
 * 这组钉的是：
 * 1. 请求体的形状与桌面端内置 CLI 一致（每项包一层 `{image_url}` / `{video_url}` / `{audio_url}`）；
 * 2. 能力校验逐条按目录声明来，不合声明一条请求都不发（不花积分、不进冷却）；
 * 3. 目录**没声明**参考能力的模型收到参考素材时本地拒掉，而不是发上去赌它会不会静默忽略。
 */
import { describe, expect, it } from 'vitest'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WorkBuddyCredential } from '../src/auth.ts'
import {
  VIDEO_TAG_IMAGE_TO_VIDEO,
  VIDEO_TAG_TEXT_TO_VIDEO,
  WorkBuddyVideoError,
  buildVideoBody,
  readVideoGeneration,
  validateVideoReferences,
  type WorkBuddyVideoModelConfig,
} from '../src/video-gen.ts'
import { readVideoGeneration as readImageVideoGeneration } from '../src/image-gen.ts'
import { createVideoTool, type VideoToolDeps } from '../src/video-tool.ts'

const PNG_DATA_URL = 'data:image/png;base64,'
  + 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

/** 目录里 `minimax-video-h3` 的参考能力声明（字段名照上游，数值照国内区目录）。 */
const H3_CAPS: WorkBuddyVideoModelConfig = {
  resolutions: ['768P', '2K'],
  defaultResolution: '768P',
  minSeconds: 4,
  maxSeconds: 15,
  aspectRatios: ['adaptive', '21:9', '16:9', '4:3', '1:1', '3:4', '9:16'],
  supportsFirstFrame: true,
  supportsFirstLastFrame: true,
  lastFrameRequiresFirstFrame: true,
  maxReferenceImages: 9,
  maxReferenceVideos: 3,
  maxReferenceAudios: 3,
  maxReferenceMaterials: 12,
  allowMixedReferenceMaterials: true,
  framesExclusiveWithReferenceMaterials: true,
  referenceAudioRequiresVisualMaterial: true,
}

function credential(): WorkBuddyCredential {
  return {
    accessToken: 'access',
    refreshToken: 'refresh',
    expiresAtMs: Date.now() + 3_600_000,
    domain: 'copilot.tencent.com',
    uid: 'uid-1',
    source: 'dsh',
    filePath: '/tmp/auth.json',
  }
}

const TAGS = [VIDEO_TAG_TEXT_TO_VIDEO, VIDEO_TAG_IMAGE_TO_VIDEO]
const MODELS = [
  // 没声明参考能力的模型（只有时长 / 分辨率）——参考素材必须在本地被拒。
  { id: 'kling-video-v3', name: 'Kling v3', tags: TAGS, videoGeneration: { minSeconds: 3, maxSeconds: 15 } },
  { id: 'minimax-video-h3', name: 'MiniMax H3', tags: TAGS, videoGeneration: H3_CAPS },
]

type Sent = Parameters<VideoToolDeps['submitVideo']>[1]

function harness() {
  const sent: Sent[] = []
  const tool = createVideoTool({
    resolveCredential: async () => credential(),
    listMediaModels: async () => MODELS,
    submitVideo: async (_credential, request) => {
      sent.push(request)
      return { taskId: 'task-1', warnings: [] }
    },
    pollVideoTask: async () => ({ videos: ['https://cos.example/a.mp4'], credit: 42 }),
    downloadVideo: async () => '/tmp/a.mp4',
    logger: { warn: () => {} },
  })
  return { tool, sent }
}

async function rejection(promise: Promise<unknown>): Promise<WorkBuddyVideoError> {
  const failure = await promise.then(() => undefined, (error: unknown) => error)
  expect(failure).toBeInstanceOf(WorkBuddyVideoError)
  expect((failure as WorkBuddyVideoError).code).toBe('INVALID_ARGS')
  return failure as WorkBuddyVideoError
}

describe('buildVideoBody 的参考素材形状', () => {
  it('每项包一层 {image_url}/{video_url}/{audio_url}，与桌面端内置 CLI 一致', () => {
    const body = buildVideoBody({
      model: 'minimax-video-h3',
      prompt: 'p',
      seconds: 5,
      referenceImages: ['data:image/png;base64,A', 'data:image/png;base64,B'],
      referenceVideos: ['https://cdn.example/v.mp4'],
      referenceAudios: ['data:audio/mpeg;base64,C'],
    }, true)
    expect(body['reference_images']).toEqual([
      { image_url: 'data:image/png;base64,A' },
      { image_url: 'data:image/png;base64,B' },
    ])
    expect(body['reference_videos']).toEqual([{ video_url: 'https://cdn.example/v.mp4' }])
    expect(body['reference_audios']).toEqual([{ audio_url: 'data:audio/mpeg;base64,C' }])
    // 参考模式没有首帧：不能顺手塞一个 image_url。
    expect(body['image_url']).toBeUndefined()
  })

  it('参考模式显式给了比例才带 aspect_ratio；首尾帧模式一律不带', () => {
    const reference = buildVideoBody({
      model: 'm', prompt: 'p', seconds: 5, referenceImages: ['data:image/png;base64,A'], aspectRatio: '16:9',
    }, true)
    expect((reference['extra_parameters'] as Record<string, unknown>)['aspect_ratio']).toBe('16:9')

    const referenceDefault = buildVideoBody({
      model: 'm', prompt: 'p', seconds: 5, referenceImages: ['data:image/png;base64,A'],
    }, true)
    expect((referenceDefault['extra_parameters'] as Record<string, unknown>)['aspect_ratio']).toBeUndefined()

    const frames = buildVideoBody({
      model: 'm', prompt: 'p', seconds: 5, image: 'data:image/png;base64,A', aspectRatio: '16:9',
    }, true)
    expect((frames['extra_parameters'] as Record<string, unknown>)['aspect_ratio']).toBeUndefined()
  })
})

describe('readVideoGeneration 读参考能力字段', () => {
  it('搬运布尔 / 数字能力字段与 aspectRatios，类型不对的丢掉；两个读取器读出同一个答案', () => {
    const raw = {
      ...H3_CAPS,
      maxReferenceImages: '9',
      allowMixedReferenceMaterials: 'yes',
    }
    const read = readVideoGeneration(raw)
    expect(read?.maxReferenceVideos).toBe(3)
    expect(read?.framesExclusiveWithReferenceMaterials).toBe(true)
    expect(read?.aspectRatios).toEqual(H3_CAPS.aspectRatios)
    expect(read?.maxReferenceImages).toBeUndefined()
    expect(read?.allowMixedReferenceMaterials).toBeUndefined()
    expect(readImageVideoGeneration(raw)).toEqual(read)
  })
})

describe('validateVideoReferences 照目录声明校验', () => {
  const base = { model: 'minimax-video-h3', prompt: 'p' }

  it('9 张参考图放行，第 10 张拒掉（不静默丢）', () => {
    expect(() => validateVideoReferences({ ...base, referenceImages: Array(9).fill('x') }, H3_CAPS)).not.toThrow()
    expect(() => validateVideoReferences({ ...base, referenceImages: Array(10).fill('x') }, H3_CAPS))
      .toThrow(/最多收 9 个参考图/)
  })

  it('目录没声明参考能力 → 拒，而不是交给上游赌', () => {
    expect(() => validateVideoReferences({ ...base, referenceImages: ['x'] }, { minSeconds: 3, maxSeconds: 15 }))
      .toThrow(/没有声明支持参考图/)
    expect(() => validateVideoReferences({ ...base, referenceImages: ['x'] }, undefined))
      .toThrow(/没有声明支持参考图/)
  })

  it('合计上限、混用开关、首尾帧互斥、尾帧要首帧、参考音频要视觉素材', () => {
    expect(() => validateVideoReferences({
      ...base, referenceImages: Array(9).fill('x'), referenceVideos: Array(3).fill('v'), referenceAudios: ['a'],
    }, H3_CAPS)).toThrow(/合计最多 12 个/)
    expect(() => validateVideoReferences({ ...base, referenceImages: ['x'], referenceVideos: ['v'] }, {
      ...H3_CAPS, allowMixedReferenceMaterials: false,
    })).toThrow(/不允许混用/)
    expect(() => validateVideoReferences({ ...base, image: 'f', referenceImages: ['x'] }, H3_CAPS))
      .toThrow(/首尾帧与参考素材不能同时给/)
    expect(() => validateVideoReferences({ ...base, lastImage: 'l' }, H3_CAPS)).toThrow(/必须同时给首帧/)
    expect(() => validateVideoReferences({ ...base, referenceAudios: ['a'] }, H3_CAPS)).toThrow(/至少一个视觉素材/)
  })

  it('没给任何参考素材时什么都不拦（文生 / 首帧图生照旧）', () => {
    expect(() => validateVideoReferences({ ...base }, undefined)).not.toThrow()
    expect(() => validateVideoReferences({ ...base, image: 'f' }, undefined)).not.toThrow()
  })
})

describe('workbuddy_draw_video 参考模式端到端（假上游）', () => {
  it('角色图 + 场景图 + 道具图 → 图生视频组、原样带到 submitVideo、参考图规整成 data URL', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wb-ref-'))
    const scene = join(dir, 'scene.png')
    await writeFile(scene, Buffer.from(PNG_DATA_URL.split(',')[1]!, 'base64'))
    const { tool, sent } = harness()
    const value = await tool.execute({
      prompt: '<Subject 1> 在 <Subject 2> 里吃 <Subject 3>',
      model: 'minimax-video-h3',
      reference_images: [PNG_DATA_URL, scene, PNG_DATA_URL],
      aspect_ratio: '16:9',
      seconds: 6,
    }, {})
    expect(value['mode']).toBe('image-to-video')
    expect(sent).toHaveLength(1)
    expect(sent[0]!.image).toBeUndefined()
    expect(sent[0]!.referenceImages).toHaveLength(3)
    for (const url of sent[0]!.referenceImages!) expect(url.startsWith('data:image/png;base64,')).toBe(true)
    expect(sent[0]!.aspectRatio).toBe('16:9')
  })

  it('参考视频的 http(s) URL 原样传，本地文件按扩展名编成 data URL', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wb-ref-'))
    const clip = join(dir, 'clip.mp4')
    await writeFile(clip, Buffer.from('fake-mp4'))
    const { tool, sent } = harness()
    await tool.execute({
      prompt: 'p',
      model: 'minimax-video-h3',
      reference_videos: ['https://cdn.example/a.mp4', clip],
    }, {})
    expect(sent[0]!.referenceVideos).toEqual([
      'https://cdn.example/a.mp4',
      `data:video/mp4;base64,${Buffer.from('fake-mp4').toString('base64')}`,
    ])
  })

  it('不合声明的组合一条请求都不发', async () => {
    const { tool, sent } = harness()
    await rejection(tool.execute({
      prompt: 'p', model: 'minimax-video-h3', image: PNG_DATA_URL, reference_images: [PNG_DATA_URL],
    }, {}))
    await rejection(tool.execute({
      prompt: 'p', model: 'kling-video-v3', reference_images: [PNG_DATA_URL],
    }, {}))
    await rejection(tool.execute({
      prompt: 'p', model: 'minimax-video-h3', reference_images: [PNG_DATA_URL], aspect_ratio: '2:1',
    }, {}))
    await rejection(tool.execute({ prompt: 'p', reference_images: [123] }, {}))
    await rejection(tool.execute({ prompt: 'p', model: 'minimax-video-h3', reference_videos: ['/tmp/a.gif'] }, {}))
    expect(sent).toHaveLength(0)
    // 本地拒掉不进冷却：紧接着一次合法调用照常发出。
    await tool.execute({ prompt: 'p', model: 'minimax-video-h3', reference_images: [PNG_DATA_URL] }, {})
    expect(sent).toHaveLength(1)
  })

  it('首尾帧模式：last_image 与 image 一起带到 submitVideo', async () => {
    const { tool, sent } = harness()
    await tool.execute({
      prompt: 'p', model: 'minimax-video-h3', image: PNG_DATA_URL, last_image: PNG_DATA_URL,
    }, {})
    expect(sent[0]!.image).toBe(PNG_DATA_URL)
    expect(sent[0]!.lastImage).toBe(PNG_DATA_URL)
    expect(sent[0]!.referenceImages).toBeUndefined()
  })
})
