/**
 * ISSUE #351 — media tools must pick through the pool and fail over on an
 * account-related, not-yet-billed failure (credit exhaustion / rate limit).
 *
 * The guardrail here is money: a failed generation MAY have been billed, so
 * failover is allowed ONLY on codes that prove the upstream refused before
 * billing. A generic upstream 5xx or a channel rejection must NOT be retried
 * on another account — that would spend credits twice.
 */
import { describe, expect, it, vi } from 'vitest'
import { workbuddyAccountId, type WorkBuddyCredential } from '../src/auth.ts'
import {
  WorkBuddyImageError,
  describeImageFailure,
  IMAGE_TAG_TEXT_TO_IMAGE,
} from '../src/image-gen.ts'
import { createImageTool, type ImageToolDeps } from '../src/image-tool.ts'
import {
  WorkBuddyVideoError,
  describeVideoFailure,
  VIDEO_TAG_TEXT_TO_VIDEO,
} from '../src/video-gen.ts'
import { createVideoTool, type VideoToolDeps } from '../src/video-tool.ts'

function credential(uid: string): WorkBuddyCredential {
  return {
    accessToken: `at-${uid}`, refreshToken: 'rt', expiresAtMs: Date.now() + 3_600_000,
    domain: 'copilot.tencent.com', uid, source: 'dsh', filePath: '/tmp/auth.json',
  }
}

const IMAGE_MODELS = [{ id: 'hunyuan-image-alpha', name: 'Alpha', tags: [IMAGE_TAG_TEXT_TO_IMAGE] }]
const VIDEO_MODELS = [{ id: 'kling-video-v3', name: 'Kling', tags: [VIDEO_TAG_TEXT_TO_VIDEO] }]

function imageDeps(overrides: Partial<ImageToolDeps> = {}): ImageToolDeps {
  return {
    resolveCredential: async () => credential('a'),
    listMediaModels: async () => IMAGE_MODELS,
    generateImage: async () => ({ url: 'https://cos.example/a.png', credit: 5.71 }),
    editImage: async () => ({ url: 'https://cos.example/b.png' }),
    logger: { warn: () => {} },
    ...overrides,
  }
}

function videoDeps(overrides: Partial<VideoToolDeps> = {}): VideoToolDeps {
  return {
    resolveCredential: async () => credential('a'),
    listMediaModels: async () => VIDEO_MODELS,
    submitVideo: async () => ({ taskId: 'task-1', warnings: [] }),
    pollVideoTask: async () => ({ videos: ['https://cos.example/a.mp4'] }),
    downloadVideo: async () => '/tmp/a.mp4',
    logger: { warn: () => {} },
    ...overrides,
  }
}

const imageArgs = { prompt: 'a cat', size: '1024x1024' }
const videoArgs = { prompt: 'a cat', seconds: 5, resolution: '720p', aspect_ratio: '16:9' }

describe('credit-exhaustion classification (#351)', () => {
  it('recognises business code 14018 as OUT_OF_CREDIT, not generic UPSTREAM', () => {
    expect(describeImageFailure(400, '{"code":14018,"msg":"额度已用尽，请购买加量包"}').code)
      .toBe('OUT_OF_CREDIT')
    expect(describeVideoFailure(400, '{"code":14018,"msg":"Credits exhausted"}').code)
      .toBe('OUT_OF_CREDIT')
  })

  it('an ordinary 400 is NOT credit exhaustion — no failover on it', () => {
    expect(describeImageFailure(400, '{"code":11128,"msg":"channel reject"}').code).toBe('UPSTREAM')
    // video's submit-phase 4xx is REJECTED (pre-existing); either way it is not
    // OUT_OF_CREDIT, so the failover hook must not fire.
    expect(describeVideoFailure(400, '{"code":11128,"msg":"channel reject"}').code).not.toBe('OUT_OF_CREDIT')
  })

  it('a poll-phase video failure is never OUT_OF_CREDIT (task already billed)', () => {
    expect(describeVideoFailure(400, '{"code":14018}', 'poll').code).not.toBe('OUT_OF_CREDIT')
  })
})

describe('image tool account failover (#351)', () => {
  it('retries generation with the next account after credit exhaustion', async () => {
    const generateImage = vi.fn()
      .mockRejectedValueOnce(new WorkBuddyImageError('14018', 'OUT_OF_CREDIT'))
      .mockResolvedValueOnce({ url: 'https://cos.example/b.png', credit: 5.71 })
    const resolveNextCredential = vi.fn().mockResolvedValue(credential('b'))
    const tool = createImageTool(imageDeps({ generateImage, resolveNextCredential }))
    const value = await tool.execute(imageArgs, {})
    expect(value['url']).toBe('https://cos.example/b.png')
    // #358：tried 用的是 vault id（workbuddyAccountId），不是 credential.uid。
    // 这两者必定不同（前者是 sha256(workbuddy\0uid).slice(0,24)），旧代码用 uid
    // 会让池的 tried/members 比对全部落空，池首失败号永远换不走。
    expect(resolveNextCredential).toHaveBeenCalledWith(
      expect.objectContaining({ uid: 'a' }), 'OUT_OF_CREDIT', [workbuddyAccountId(credential('a'))],
    )
    expect(generateImage).toHaveBeenCalledTimes(2)
    expect(generateImage.mock.calls[1]?.[0].uid).toBe('b')
  })

  it('retries on rate limit too', async () => {
    const generateImage = vi.fn()
      .mockRejectedValueOnce(new WorkBuddyImageError('429', 'RATE_LIMIT'))
      .mockResolvedValueOnce({ url: 'https://cos.example/c.png' })
    const tool = createImageTool(imageDeps({
      generateImage,
      resolveNextCredential: async () => credential('b'),
    }))
    await tool.execute(imageArgs, {})
    expect(generateImage).toHaveBeenCalledTimes(2)
  })

  it('does NOT fail over on a generic upstream error (may have been billed)', async () => {
    const generateImage = vi.fn().mockRejectedValue(new WorkBuddyImageError('500', 'UPSTREAM'))
    const resolveNextCredential = vi.fn()
    const tool = createImageTool(imageDeps({ generateImage, resolveNextCredential }))
    await expect(tool.execute(imageArgs, {})).rejects.toBeInstanceOf(WorkBuddyImageError)
    expect(resolveNextCredential).not.toHaveBeenCalled()
    expect(generateImage).toHaveBeenCalledTimes(1)
  })

  it('stops when no next account exists, surfacing the original error', async () => {
    const generateImage = vi.fn().mockRejectedValue(new WorkBuddyImageError('14018', 'OUT_OF_CREDIT'))
    const tool = createImageTool(imageDeps({
      generateImage,
      resolveNextCredential: async () => undefined,
    }))
    await expect(tool.execute(imageArgs, {})).rejects.toBeInstanceOf(WorkBuddyImageError)
    expect(generateImage).toHaveBeenCalledTimes(1)
  })

  it('does not loop forever when every account is exhausted (tried accumulates)', async () => {
    const generateImage = vi.fn().mockRejectedValue(new WorkBuddyImageError('14018', 'OUT_OF_CREDIT'))
    // A naive hook always returns the other account; the tool must stop once every
    // account has been tried, rather than ping-ponging A→B→A forever.
    const resolveNextCredential = vi.fn(async (_failed: WorkBuddyCredential, _code: string, tried: readonly string[]) => {
      // #358：hook 拿到的 tried 是 vault id，不是 uid。
      return tried.includes(workbuddyAccountId(credential('b'))) ? undefined : credential('b')
    })
    const tool = createImageTool(imageDeps({ generateImage, resolveNextCredential }))
    await expect(tool.execute(imageArgs, {})).rejects.toBeInstanceOf(WorkBuddyImageError)
    expect(generateImage).toHaveBeenCalledTimes(2)
  })

  it('#358: tried and de-dup use the vault id, never credential.uid', async () => {
    // The pool keys accounts by workbuddyAccountId (a 24-hex derivation), not by
    // the UUID in credential.uid. A naive hook that returns the FIRST account
    // again must be stopped by the tool's own de-dup — which only works if both
    // sides use the same identity. Before #358 this ping-ponged A→A forever.
    const generateImage = vi.fn().mockRejectedValue(new WorkBuddyImageError('14018', 'OUT_OF_CREDIT'))
    // Bounded hook: returns the SAME account a few times then gives up. Bounded so
    // a regression fails fast with "called N times" instead of hanging in A→A.
    let offers = 0
    const resolveNextCredential = vi.fn(async () => (++offers <= 3 ? credential('a') : undefined))
    const tool = createImageTool(imageDeps({ generateImage, resolveNextCredential }))
    await expect(tool.execute(imageArgs, {})).rejects.toBeInstanceOf(WorkBuddyImageError)
    expect(generateImage).toHaveBeenCalledTimes(1)
    expect(resolveNextCredential).toHaveBeenCalledWith(
      expect.objectContaining({ uid: 'a' }), 'OUT_OF_CREDIT', [workbuddyAccountId(credential('a'))],
    )
    // The two identities must actually differ, or this test proves nothing.
    expect(workbuddyAccountId(credential('a'))).not.toBe('a')
  })

  it('keeps the single-account behaviour when no failover hook is provided', async () => {
    const generateImage = vi.fn().mockRejectedValue(new WorkBuddyImageError('14018', 'OUT_OF_CREDIT'))
    const tool = createImageTool(imageDeps({ generateImage }))
    await expect(tool.execute(imageArgs, {})).rejects.toBeInstanceOf(WorkBuddyImageError)
    expect(generateImage).toHaveBeenCalledTimes(1)
  })
})

describe('video tool account failover (#351)', () => {
  it('retries SUBMISSION with the next account after credit exhaustion', async () => {
    const submitVideo = vi.fn()
      .mockRejectedValueOnce(new WorkBuddyVideoError('14018', 'OUT_OF_CREDIT'))
      .mockResolvedValueOnce({ taskId: 'task-2', warnings: [] })
    const pollVideoTask = vi.fn().mockResolvedValue({ videos: ['https://cos.example/v.mp4'] })
    const tool = createVideoTool(videoDeps({ submitVideo, pollVideoTask, resolveNextCredential: async () => credential('b') }))
    await tool.execute(videoArgs, {})
    expect(submitVideo).toHaveBeenCalledTimes(2)
    expect(submitVideo.mock.calls[1]?.[0].uid).toBe('b')
    // The task created by the retried account is the one polled.
    expect(pollVideoTask.mock.calls[0]?.[0].uid).toBe('b')
    expect(pollVideoTask.mock.calls[0]?.[1]).toBe('task-2')
  })

  it('does not fail over when the submit failure may have been billed', async () => {
    const submitVideo = vi.fn().mockRejectedValue(new WorkBuddyVideoError('500', 'UPSTREAM'))
    const resolveNextCredential = vi.fn()
    const tool = createVideoTool(videoDeps({ submitVideo, resolveNextCredential }))
    await expect(tool.execute(videoArgs, {})).rejects.toBeInstanceOf(WorkBuddyVideoError)
    expect(resolveNextCredential).not.toHaveBeenCalled()
  })
})
