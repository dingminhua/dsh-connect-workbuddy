/**
 * Issue #605: CN `fetchMediaModels` returned early as soon as the miora
 * capabilities document listed image models. The video models still live only
 * in the legacy `/v3/config` product document, so they were silently hidden and
 * `workbuddy_draw_video` failed with NO_VIDEO_MODEL.
 *
 * All fixtures below are synthetic. They pin the merge contract:
 *  - miora image models win on an id collision (`image.api === 'miora'`);
 *  - legacy contributes video models only, preserving `videoGeneration`;
 *  - the legacy read failing keeps the miora image models (and reports it);
 *  - the global region keeps its old single-legacy-read behavior.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WorkBuddyCredential } from '../src/auth.ts'
import { WorkBuddyUpstreamClient } from '../src/upstream.ts'
import { pickVideoModel } from '../src/video-gen.ts'

function credential(domain: string): WorkBuddyCredential {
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

const CAPABILITIES = {
  code: 0,
  msg: 'OK',
  data: {
    capabilities: [{
      key: 'image.generate',
      default_model: 'hy-image-3.5',
      models: [
        {
          model_id: 'hy-image-3.5',
          label: 'Hunyuan Image 3.5',
          capabilities: { supportedTools: ['text_to_image'], allowedSizes: ['2048x2048'] },
        },
        {
          model_id: 'hy-image-3.5-preview',
          label: 'Hunyuan Image 3.5 Preview',
          capabilities: { supportedTools: ['text_to_image', 'edit_image'] },
        },
      ],
    }],
  },
}

const LEGACY_MEDIA = {
  code: 0,
  msg: 'OK',
  data: {
    models: [
      // Same id as a miora model: the legacy copy must NOT replace it.
      { id: 'hy-image-3.5', name: 'Legacy Hy', tags: ['text-to-image', 'image-to-image'] },
      // Legacy image-only entry: miora is the CN image source, so this is skipped.
      { id: 'hunyuan-image-alpha', name: 'Hunyuan Image Alpha', tags: ['text-to-image'] },
      {
        id: 'kling-video-v3',
        name: 'Kling V3',
        tags: ['text-to-video', 'image-to-video'],
        videoGeneration: { resolutions: ['1080p'], defaultSeconds: 5, minSeconds: 5, maxSeconds: 10 },
      },
      { id: 'minimax-video-h3', name: 'MiniMax Video H3', tags: ['text-to-video'] },
    ],
  },
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('issue #605: CN media catalog keeps legacy video models alongside miora images', () => {
  it('merges miora image models with legacy video models when miora is non-empty', async () => {
    const seen: { url: string; headers: Record<string, string> }[] = []
    vi.stubGlobal('fetch', async (url: string, init: { headers: Record<string, string> }) => {
      seen.push({ url, headers: init.headers })
      if (url.includes('/miora/v1/capabilities')) return jsonResponse(CAPABILITIES)
      if (url.endsWith('/v3/config')) return jsonResponse(LEGACY_MEDIA)
      throw new Error(`unexpected upstream read: ${url}`)
    })
    const models = await new WorkBuddyUpstreamClient()
      .fetchMediaModels(credential('www.codebuddy.cn'))

    expect(seen.map(request => request.url)).toEqual([
      'https://copilot.tencent.com/miora/v1/capabilities',
      'https://copilot.tencent.com/v3/config',
    ])
    // Both reads name the same account.
    for (const request of seen) {
      expect(request.headers['X-User-Id']).toBe('100000000001')
      expect(request.headers['X-Enterprise-Id']).toBe('<enterprise-id>')
    }
    expect(models.map(model => model.id)).toEqual([
      'hy-image-3.5',
      'hy-image-3.5-preview',
      'kling-video-v3',
      'minimax-video-h3',
    ])
    // The colliding legacy row did not overwrite the richer miora row.
    const hy = models.find(model => model.id === 'hy-image-3.5')
    expect(hy?.name).toBe('Hunyuan Image 3.5')
    expect(hy?.image?.api).toBe('miora')
    expect(hy?.tags).toEqual(['text-to-image'])
    // Video config from the legacy row survives the merge.
    const kling = models.find(model => model.id === 'kling-video-v3')
    expect(kling?.tags).toEqual(['text-to-video', 'image-to-video'])
    expect(kling?.videoGeneration).toMatchObject({ resolutions: ['1080p'], minSeconds: 5, maxSeconds: 10 })

    // This is the selection workbuddy_draw_video performs; it must find the
    // video entry instead of throwing NO_VIDEO_MODEL.
    expect(pickVideoModel(models, undefined, 'text-to-video').id).toBe('kling-video-v3')
    expect(pickVideoModel(models, 'kling-video-v3', 'image-to-video').id).toBe('kling-video-v3')
  })

  it('keeps the miora image models when the legacy video read fails', async () => {
    const urls: string[] = []
    const fallbacks: string[] = []
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(url)
      if (url.includes('/miora/v1/capabilities')) return jsonResponse(CAPABILITIES)
      throw new Error('socket hang up')
    })
    const models = await new WorkBuddyUpstreamClient(message => fallbacks.push(message))
      .fetchMediaModels(credential('www.codebuddy.cn'))

    expect(urls).toEqual([
      'https://copilot.tencent.com/miora/v1/capabilities',
      'https://copilot.tencent.com/v3/config',
      'https://copilot.tencent.com/v2/enterprises/personal/models',
    ])
    expect(models.map(model => model.id)).toEqual(['hy-image-3.5', 'hy-image-3.5-preview'])
    expect(fallbacks.some(message => message.includes('merging video models'))).toBe(true)
  })

  it('leaves the global catalog on its single legacy read', async () => {
    const urls: string[] = []
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(url)
      return jsonResponse(LEGACY_MEDIA)
    })
    const models = await new WorkBuddyUpstreamClient()
      .fetchMediaModels(credential('www.workbuddy.ai'))

    expect(urls).toEqual(['https://www.workbuddy.ai/v3/config'])
    // Global behavior is unchanged: the legacy document is the whole answer.
    expect(models.map(model => model.id)).toEqual([
      'hy-image-3.5',
      'hunyuan-image-alpha',
      'kling-video-v3',
      'minimax-video-h3',
    ])
  })
})
