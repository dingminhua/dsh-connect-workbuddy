/**
 * Issue #579: CN image generation moves to the official `/miora/v1` task API.
 *
 * All fixtures are synthetic: a capabilities envelope with the models the issue
 * reports, mock upload/task/batch-get responses, and placeholder credentials.
 * The tests pin the parts that broke in production:
 *  - `/v3/config` no longer lists new CN models and the injected v3.0 has no
 *    route (14401); capabilities must be read dynamically.
 *  - reference images go through `/uploads` and `params.references[].file_key`.
 *  - task polling, cancellation, terminal errors and actual_credit display.
 *  - capability-driven size/reference/watermark handling in the tool layer.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WorkBuddyCredential } from '../src/auth.ts'
import {
  IMAGE_TAG_IMAGE_TO_IMAGE,
  IMAGE_TAG_TEXT_TO_IMAGE,
  WorkBuddyImageError,
  imageDataUrl,
  imageModelChoices,
} from '../src/image-gen.ts'
import {
  buildMioraTaskBody,
  describeMioraFailure,
  describeMioraTaskFailure,
  parseMioraImageModels,
  parseMioraTaskList,
  planMioraImageSize,
} from '../src/image-miora.ts'
import { WorkBuddyUpstreamClient } from '../src/upstream.ts'
import { createImageTool, type ImageToolDeps } from '../src/image-tool.ts'
import { WORKBUDDY_IMAGE_SKILL_GUIDE } from '../src/image-guide.ts'
import { en, zh } from '../src/client/locales.ts'

function credential(overrides: Partial<WorkBuddyCredential> = {}): WorkBuddyCredential {
  return {
    accessToken: 'token',
    refreshToken: 'refresh',
    expiresAtMs: Date.now() + 60_000,
    domain: 'www.codebuddy.cn',
    uid: 'u-1',
    enterpriseId: 'e-1',
    source: 'desktop',
    filePath: 'C:/tmp/workbuddy.info',
    ...overrides,
  }
}

const capabilitiesPayload = {
  code: 0,
  msg: 'OK',
  data: {
    capabilities: [
      { key: 'video.generate', models: [{ model_id: 'kling-video-v3' }] },
      {
        key: 'image.generate',
        default_model: 'hy-image-3.5',
        models: [
          {
            model_id: 'hy-image-3.5',
            label: 'Hunyuan Image 3.5',
            capabilities: {
              supportedTools: ['text_to_image', 'edit_image'],
              maxReferenceImages: 5,
              allowedResolutions: ['2K'],
              aspectRatios: ['1:1', '16:9'],
              aspectRatioSizes: {
                '1:1': { '2K': '2048x2048' },
                '16:9': { '2K': '2560x1440' },
              },
              sizeConstraint: { minPixels: 3_686_400, maxPixels: 4_194_304 },
              supportsWatermark: false,
            },
          },
          {
            model_id: 'hy-image-3.5-preview',
            label: 'Hunyuan Image 3.5 Preview',
            capabilities: {
              supportedTools: ['text_to_image', 'edit_image'],
              maxReferenceImages: 10,
              allowedResolutions: ['1K', '1.5K', '2K'],
              aspectRatios: ['1:1', '16:9'],
              aspectRatioSizes: {
                '1:1': { '1K': '1024x1024', '2K': '2048x2048' },
                '16:9': { '2K': '1920x1080' },
              },
              supportsWatermark: true,
              watermarkFootnoteValues: { enable: '', disable: '0' },
            },
          },
          {
            id: 'minimax-image-h3',
            name: 'MiniMax Image H3',
            capabilities: {
              maxReferenceImages: 16,
              allowedSizes: ['1024x1024', '2048x2048'],
              supportsWatermark: false,
            },
          },
          {
            id: 'kling-image-v4',
            name: 'Kling Image 4.0',
            capabilities: {
              supportedTools: ['text_to_image'],
              maxReferenceImages: 10,
              aspectRatioSizes: { '1:1': { '2K': '2048x2048' } },
              supportsWatermark: false,
            },
          },
        ],
      },
    ],
  },
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('miora capabilities 解析', () => {
  it('只取 image.generate，动态映射模型、能力与默认模型', () => {
    const models = parseMioraImageModels(capabilitiesPayload)
    expect(models.map(model => model.id))
      .toEqual(['hy-image-3.5', 'hy-image-3.5-preview', 'minimax-image-h3', 'kling-image-v4'])
    const hy = models[0]!
    expect(hy.name).toBe('Hunyuan Image 3.5')
    expect(hy.tags).toEqual([IMAGE_TAG_TEXT_TO_IMAGE, IMAGE_TAG_IMAGE_TO_IMAGE])
    expect(hy.image?.api).toBe('miora')
    expect(hy.image?.isDefault).toBe(true)
    expect(hy.image?.maxReferenceImages).toBe(5)
    expect(hy.image?.supportsWatermark).toBe(false)
    expect(hy.image?.aspectRatioSizes?.['1:1']?.['2K']).toBe('2048x2048')
    expect(hy.image?.sizeConstraint?.minPixels).toBe(3_686_400)
    const preview = models[1]!
    expect(preview.image?.watermarkFootnoteValues).toEqual({ enable: '', disable: '0' })
    // supportedTools 缺席按官方语义视为生成与改图都支持；显式只列 text_to_image 的则不进改图组。
    expect(models[2]?.tags).toEqual([IMAGE_TAG_TEXT_TO_IMAGE, IMAGE_TAG_IMAGE_TO_IMAGE])
    expect(models[3]?.tags).toEqual([IMAGE_TAG_TEXT_TO_IMAGE])
  })

  it('miora 目录不再注入旧 v3.0 选项', () => {
    const models = parseMioraImageModels(capabilitiesPayload)
    expect(imageModelChoices(models, IMAGE_TAG_TEXT_TO_IMAGE).map(model => model.id))
      .not.toContain('hunyuan-image-v3.0')
  })
})

describe('miora size 规划', () => {
  const hy = parseMioraImageModels(capabilitiesPayload)[0]!.image!

  it('hy-image-3.5 的默认 1024x1024 被换算到 2048x2048 并如实回报原值', () => {
    const plan = planMioraImageSize({ width: 1024, height: 1024, label: '1024x1024' }, hy)
    expect(plan?.size).toBe('2048x2048')
    expect(plan?.params).toEqual({ size: '2048x2048' })
    expect(plan?.requested).toBe('1024x1024')
    expect(plan?.note).toContain('2048x2048')
  })

  it('同比例档位原样通过，不同比例才换档', () => {
    expect(planMioraImageSize({ width: 2048, height: 2048, label: '2048x2048' }, hy))
      .toEqual({ size: '2048x2048', params: { size: '2048x2048' } })
    const changed = planMioraImageSize({ width: 1024, height: 1536, label: '1024x1536' }, hy)
    expect(changed?.size).toBe('2048x2048')
    expect(changed?.requested).toBe('1024x1536')
  })

  it('只有 allowedSizes 时也能挑到合法档位', () => {
    const minimax = parseMioraImageModels(capabilitiesPayload)[2]!.image!
    expect(planMioraImageSize({ width: 512, height: 512, label: '512x512' }, minimax)?.size)
      .toBe('1024x1024')
  })

  it('模型档位全部违反 sizeConstraint 时不会原样发出非法档位', () => {
    const strict = parseMioraImageModels({
      data: {
        capabilities: [{
          key: 'image.generate',
          models: [{
            model_id: 'strict-model',
            capabilities: {
              supportedTools: ['text_to_image'],
              allowedSizes: ['1024x1024'],
              sizeConstraint: { minPixels: 3_686_400, maxPixels: 4_194_304 },
            },
          }],
        }],
      },
    })[0]!.image!
    const plan = planMioraImageSize({ width: 1024, height: 1024, label: '1024x1024' }, strict)
    expect(plan?.size).toBe('1920x1920')
    expect(plan?.params).toEqual({ size: '1920x1920' })
    expect(plan?.requested).toBe('1024x1024')
  })
})

describe('miora 请求体与错误映射', () => {
  it('size 与 resolution/aspect_ratio 互斥，参考图走 file_key，footnote 仅在非空时出现', () => {
    expect(buildMioraTaskBody({
      model: 'hy-image-3.5',
      prompt: '猫',
      size: '2048x2048',
      resolution: '2K',
      aspectRatio: '1:1',
    }).params).toEqual({ prompt: '猫', resolution: '2K', aspect_ratio: '1:1' })
    const body = buildMioraTaskBody({
      model: 'hy-image-3.5',
      prompt: '改成绿色',
      size: '2048x2048',
      references: [{ file_key: 'fk-1' }, { file_key: 'fk-2' }],
      footnote: '0',
    })
    expect(body).toEqual({
      capability: 'image.generate',
      model: 'hy-image-3.5',
      params: {
        prompt: '改成绿色',
        references: [{ file_key: 'fk-1' }, { file_key: 'fk-2' }],
        size: '2048x2048',
        footnote: '0',
      },
    })
  })

  it('14401 / 404 归 NO_ROUTE，额度、限流、鉴权、模型不可用各有稳定 code', () => {
    expect(describeMioraFailure(400, JSON.stringify({
      code: 14401,
      msg: 'Create image failed with error: Image model [hunyuan-image-v3.0] route config not found',
    })).code).toBe('NO_ROUTE')
    expect(describeMioraFailure(404, '{}').code).toBe('NO_ROUTE')
    expect(describeMioraFailure(400, JSON.stringify({
      code: 400,
      error_code: 'QUOTA_EXCEEDED',
      msg: 'no credits',
    })).code).toBe('OUT_OF_CREDIT')
    expect(describeMioraFailure(429, '{}').code).toBe('RATE_LIMIT')
    expect(describeMioraFailure(401, '{}').code).toBe('AUTH')
    expect(describeMioraFailure(400, JSON.stringify({
      code: 400,
      error_code: 'MODEL_NOT_AVAILABLE',
      msg: 'gone',
    })).code).toBe('NO_IMAGE_MODEL')
  })
})

describe('upstream miora 链路（mock fetch）', () => {
  it('CN fetchMediaModels 同时从 capabilities 发现生图与视频模型（issue #621 起不再读 legacy）', async () => {
    const urls: string[] = []
    const headers: Record<string, string>[] = []
    vi.stubGlobal('fetch', async (url: string, init: { headers: Record<string, string> }) => {
      urls.push(url)
      headers.push(init.headers)
      if (url.includes('/miora/v1/capabilities')) return jsonResponse(capabilitiesPayload)
      return jsonResponse({
        code: 0,
        data: { models: [
          // legacy 的生图条目不得覆盖 miora 的同 id 条目。
          { id: 'hy-image-3.5', name: 'Legacy Hy', tags: ['text-to-image'] },
          { id: 'kling-video-v3', name: 'Kling V3', tags: ['text-to-video', 'image-to-video'] },
        ] },
      })
    })
    const models = await new WorkBuddyUpstreamClient()
      .fetchMediaModels(credential({ domain: 'www.codebuddy.cn' }))
    expect(urls).toEqual([
      'https://copilot.tencent.com/miora/v1/capabilities',
    ])
    expect(models.map(model => model.id)).toEqual([
      'hy-image-3.5', 'hy-image-3.5-preview', 'minimax-image-h3', 'kling-image-v4', 'kling-video-v3',
    ])
    const hy = models.find(model => model.id === 'hy-image-3.5')
    expect(hy?.name).toBe('Hunyuan Image 3.5')
    expect(hy?.image?.api).toBe('miora')
    const kling = models.find(model => model.id === 'kling-video-v3')
    expect(kling?.video?.api).toBe('miora')
    expect(headers[0]?.['Authorization']).toBe('Bearer token')
  })

  it('capabilities 失败时回退旧目录，旧模型仍可用', async () => {
    const urls: string[] = []
    const fallbacks: string[] = []
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(url)
      if (url.includes('/miora/v1/capabilities')) {
        return jsonResponse({ code: 500, msg: 'capability service down' }, 500)
      }
      return jsonResponse({
        code: 0,
        data: { models: [{ id: 'hunyuan-image-alpha', name: 'Alpha', tags: ['text-to-image'] }] },
      })
    })
    const models = await new WorkBuddyUpstreamClient(message => fallbacks.push(message))
      .fetchMediaModels(credential({ domain: 'www.codebuddy.cn' }))
    expect(models.map(model => model.id)).toEqual(['hunyuan-image-alpha'])
    expect(urls).toEqual([
      'https://copilot.tencent.com/miora/v1/capabilities',
      'https://copilot.tencent.com/v3/config',
    ])
    expect(fallbacks[0]).toContain('miora capabilities')
  })

  it('文生图：提交任务 → batch-get 轮询 → 取 artifacts.url 与 billing.actual_credit', async () => {
    const seen: { url: string, method: string, body?: Record<string, unknown>, headers?: Record<string, string> }[] = []
    let polls = 0
    vi.stubGlobal('fetch', async (url: string, init: { method?: string, body?: string, headers?: Record<string, string> }) => {
      const body = init.body === undefined ? undefined : JSON.parse(init.body) as Record<string, unknown>
      seen.push({ url, method: init.method ?? 'GET', ...(body === undefined ? {} : { body }), ...(init.headers === undefined ? {} : { headers: init.headers }) })
      if (url.endsWith('/miora/v1/tasks')) {
        return jsonResponse({
          code: 0,
          data: { task_id: 'task-1', status: 'queued', next_poll_after_ms: 1 },
        })
      }
      if (url.endsWith('/miora/v1/tasks/batch-get')) {
        polls += 1
        return jsonResponse({
          code: 0,
          data: {
            tasks: [polls === 1
              ? { task_id: 'task-1', status: 'running', next_poll_after_ms: 1 }
              : {
                task_id: 'task-1',
                status: 'succeeded',
                artifacts: [{ kind: 'image', mime_type: 'image/png', url: 'https://cos.example/out.png' }],
                billing: { actual_credit: 2.18 },
              }],
          },
        })
      }
      return jsonResponse({ code: 0, data: {} })
    })
    const outcome = await new WorkBuddyUpstreamClient().generateImage(
      credential({ domain: 'www.codebuddy.cn' }),
      { model: 'hy-image-3.5', prompt: 'a cat', size: '2048x2048', api: 'miora' },
    )
    expect(outcome).toEqual({ url: 'https://cos.example/out.png', credit: 2.18 })
    const submit = seen.find(request => request.url.endsWith('/miora/v1/tasks'))
    expect(submit?.method).toBe('POST')
    expect(submit?.headers?.['Authorization']).toBe('Bearer token')
    expect(submit?.headers?.['Idempotency-Key']).toMatch(/^image-[0-9a-f]{40}$/)
    expect(submit?.body).toEqual({
      capability: 'image.generate',
      model: 'hy-image-3.5',
      params: { prompt: 'a cat', size: '2048x2048' },
    })
    const pollRequest = seen.find(request => request.url.endsWith('/tasks/batch-get'))
    expect(pollRequest?.body).toEqual({ task_ids: ['task-1'] })
    expect(polls).toBe(2)
  })

  it('改图：先 /uploads 拿 file_key 并 PUT 原字节，再提交 references', async () => {
    const uploadBodies: unknown[] = []
    const submitBodies: Record<string, unknown>[] = []
    let uploadedBytes = 0
    vi.stubGlobal('fetch', async (url: string, init: { method?: string, body?: unknown }) => {
      if (url === 'https://upload.example/put') {
        expect(init.method).toBe('PUT')
        uploadedBytes = (init.body as Uint8Array).byteLength
        return new Response(null, { status: 200 })
      }
      const body = typeof init.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined
      if (url.endsWith('/miora/v1/uploads')) {
        uploadBodies.push(body)
        return jsonResponse({
          code: 0,
          data: {
            file_key: 'fk-1',
            reused: false,
            upload: { url: 'https://upload.example/put', method: 'PUT', headers: { 'X-Upload': '1' } },
          },
        })
      }
      if (url.endsWith('/miora/v1/tasks')) {
        submitBodies.push(body ?? {})
        return jsonResponse({ code: 0, data: { task_id: 'task-edit', status: 'succeeded', artifacts: [{ kind: 'image', url: 'https://cos.example/edit.png' }], billing: { actual_credit: 1.5 } } })
      }
      return jsonResponse({ code: 0, data: { tasks: [] } })
    })
    const bytes = Buffer.from('fake-png-bytes')
    const outcome = await new WorkBuddyUpstreamClient().editImage(
      credential({ domain: 'www.codebuddy.cn' }),
      {
        model: 'hy-image-3.5',
        prompt: '把背景改成绿色',
        size: '2048x2048',
        image: [imageDataUrl('image/png', bytes.toString('base64'))],
        api: 'miora',
      },
    )
    expect(outcome).toEqual({ url: 'https://cos.example/edit.png', credit: 1.5 })
    expect(uploadedBytes).toBe(bytes.byteLength)
    expect(uploadBodies[0]).toMatchObject({ mime_type: 'image/png', bytes: bytes.byteLength })
    expect(submitBodies[0]).toEqual({
      capability: 'image.generate',
      model: 'hy-image-3.5',
      params: {
        prompt: '把背景改成绿色',
        references: [{ file_key: 'fk-1' }],
        size: '2048x2048',
      },
    })
  })

  it('取消：轮询期间 abort 会调用 /tasks/{id}/cancel 并抛 CANCELLED', async () => {
    const controller = new AbortController()
    let cancelCalled = false
    let cancelledTaskId = ''
    vi.stubGlobal('fetch', async (url: string, init: { method?: string }) => {
      if (url.endsWith('/miora/v1/tasks')) {
        return jsonResponse({ code: 0, data: { task_id: 'task-cancel', status: 'queued', next_poll_after_ms: 1 } })
      }
      if (url.endsWith('/miora/v1/tasks/batch-get')) {
        controller.abort()
        return jsonResponse({ code: 0, data: { tasks: [{ task_id: 'task-cancel', status: 'running' }] } })
      }
      if (url.includes('/miora/v1/tasks/task-cancel/cancel')) {
        cancelCalled = true
        cancelledTaskId = url
        expect(init.method).toBe('POST')
        return jsonResponse({ code: 0, data: {} })
      }
      return jsonResponse({ code: 0, data: {} })
    })
    const error = await new WorkBuddyUpstreamClient().generateImage(
      credential({ domain: 'www.codebuddy.cn' }),
      { model: 'hy-image-3.5', prompt: 'a cat', size: '2048x2048', api: 'miora' },
      controller.signal,
    ).catch((thrown: unknown) => thrown as WorkBuddyImageError) as WorkBuddyImageError
    expect(cancelCalled).toBe(true)
    expect(cancelledTaskId).toContain('/tasks/task-cancel/cancel')
    expect(error).toBeInstanceOf(WorkBuddyImageError)
    expect(error.code).toBe('CANCELLED')
    expect(error.message).toContain('task-cancel')
  })

  it('任务已提交后轮询路由缺失不回退旧接口（避免重复建任务/扣费）', async () => {
    const urls: string[] = []
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(url)
      if (url.endsWith('/miora/v1/tasks')) {
        return jsonResponse({
          code: 0,
          data: { task_id: 'task-submitted', status: 'queued', next_poll_after_ms: 1 },
        })
      }
      if (url.endsWith('/miora/v1/tasks/batch-get')) {
        return jsonResponse({ code: 14401, msg: 'route config not found' }, 404)
      }
      return jsonResponse({ code: 0, data: {} })
    })
    const error = await new WorkBuddyUpstreamClient().generateImage(
      credential({ domain: 'www.codebuddy.cn' }),
      { model: 'hy-image-3.5', prompt: 'a cat', size: '2048x2048', api: 'miora' },
    ).catch((thrown: unknown) => thrown as WorkBuddyImageError) as WorkBuddyImageError
    expect(error).toBeInstanceOf(WorkBuddyImageError)
    expect(error.code).toBe('NO_ROUTE')
    expect(urls.filter(url => url.endsWith('/miora/v1/tasks'))).toHaveLength(1)
    expect(urls.some(url => url.includes('/v2/images/'))).toBe(false)
    expect(urls.some(url => url.endsWith('/miora/v1/tasks/task-submitted/cancel'))).toBe(true)
  })

  it('miora 路由 404/14401 时只回退一次旧 /v2/images/generations', async () => {
    const urls: string[] = []
    const fallbacks: string[] = []
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(url)
      if (url.endsWith('/miora/v1/tasks')) {
        return jsonResponse({ code: 14401, msg: 'route config not found' }, 404)
      }
      if (url.endsWith('/v2/images/generations')) {
        return jsonResponse({
          code: 0,
          data: { data: [{ url: 'https://cos.example/legacy.png' }], usage: { credit: 5.71 } },
        })
      }
      return jsonResponse({ code: 0, data: {} })
    })
    const outcome = await new WorkBuddyUpstreamClient(message => fallbacks.push(message)).generateImage(
      credential({ domain: 'www.codebuddy.cn' }),
      { model: 'hunyuan-image-alpha', prompt: 'a cat', size: '1024x1024', api: 'miora' },
    )
    expect(outcome).toEqual({ url: 'https://cos.example/legacy.png', credit: 5.71 })
    expect(urls).toEqual([
      'https://copilot.tencent.com/miora/v1/tasks',
      'https://copilot.tencent.com/v2/images/generations',
    ])
    expect(fallbacks[0]).toContain('miora image route unavailable')
  })

  it('任务失败映射：QUOTA_EXCEEDED 归 OUT_OF_CREDIT，保留 task id 与原因', () => {
    expect(describeMioraTaskFailure({
      taskId: 'task-q',
      status: 'failed',
      error: { code: 'QUOTA_EXCEEDED', message: 'not enough credits' },
    }).code).toBe('OUT_OF_CREDIT')
    const generic = describeMioraTaskFailure({
      taskId: 'task-f',
      status: 'failed',
      error: { code: 'INTERNAL', message: 'boom' },
    })
    expect(generic.code).toBe('UPSTREAM')
    expect(generic.message).toContain('task-f')
    expect(generic.message).toContain('boom')
    expect(parseMioraTaskList({
      code: 0,
      data: { tasks: [{ task_id: 't', status: 'succeeded', billing: { actual_credit: 0 } }] },
    })[0]?.credit).toBe(0)
  })
})

describe('工具层按 miora 能力适配', () => {
  const models = parseMioraImageModels(capabilitiesPayload)
  const INPUT = imageDataUrl('image/png', Buffer.from('fake-png').toString('base64'))

  function deps(overrides: Partial<ImageToolDeps> = {}): {
    readonly deps: ImageToolDeps
    readonly generated: Record<string, unknown>[]
    readonly edited: Record<string, unknown>[]
  } {
    const generated: Record<string, unknown>[] = []
    const edited: Record<string, unknown>[] = []
    return {
      generated,
      edited,
      deps: {
        resolveCredential: async () => credential(),
        listMediaModels: async () => models,
        generateImage: async (_credential, request) => {
          generated.push(request as unknown as Record<string, unknown>)
          return { url: 'https://cos.example/a.png', credit: 2.18 }
        },
        editImage: async (_credential, request) => {
          edited.push(request as unknown as Record<string, unknown>)
          return { url: 'https://cos.example/e.png', credit: 2.18 }
        },
        logger: { warn: () => {} },
        ...overrides,
      },
    }
  }

  it('默认 hy-image-3.5：尺寸按能力改成 2048x2048，标记 api=miora，无水上提示与积分展示', async () => {
    const { deps: fake, generated } = deps()
    const tool = createImageTool(fake)
    const value = await tool.execute({ prompt: '猫', size: '1024x1024' }, {})
    expect(generated).toHaveLength(1)
    expect(generated[0]).toMatchObject({
      model: 'hy-image-3.5',
      api: 'miora',
      size: '2048x2048',
    })
    expect(value['model']).toBe('hy-image-3.5')
    expect(value['size']).toBe('2048x2048')
    expect(value['requestedSize']).toBe('1024x1024')
    expect(value['credit']).toBe(2.18)
    expect(String(value['hint'])).toContain('不带 WorkBuddy 水印')
    expect(String(value['hint'])).toContain('本次实际扣费 2.18 积分')
    const rendered = tool.output.render({}, value)[0]?.text ?? ''
    expect(rendered).toContain('消耗 2.18 积分')
  })

  it('watermark=false 在提供 footnote 开关的模型上传 disable 值', async () => {
    const { deps: fake, generated } = deps()
    const tool = createImageTool(fake)
    const value = await tool.execute({
      prompt: '猫',
      size: '1024x1024',
      model: 'hy-image-3.5-preview',
      watermark: false,
    }, {})
    expect(generated[0]?.footnote).toBe('0')
    expect(String(value['hint'])).toContain('请求关闭水印')
  })

  it('参考图超过模型上限在本地报错，不调用 editImage', async () => {
    const { deps: fake, edited } = deps()
    const tool = createImageTool(fake)
    await expect(tool.execute({
      prompt: '改成绿的',
      size: '2048x2048',
      image: Array.from({ length: 6 }, () => INPUT),
    }, {})).rejects.toMatchObject({ code: 'INVALID_ARGS' })
    expect(edited).toHaveLength(0)
  })

  it('参考图低于上限时带 api=miora 走改图请求', async () => {
    const { deps: fake, edited } = deps()
    const tool = createImageTool(fake)
    const value = await tool.execute({
      prompt: '改成绿的',
      size: '2048x2048',
      image: [INPUT],
    }, {})
    expect(edited).toHaveLength(1)
    expect(edited[0]).toMatchObject({
      model: 'hy-image-3.5',
      api: 'miora',
      size: '2048x2048',
      image: [INPUT],
    })
    expect(value['mode']).toBe('edit')
  })

  it('watermark=false 且模型本身不带水印时不报错（无需 footnote）', async () => {
    const { deps: fake, generated } = deps()
    const tool = createImageTool(fake)
    const value = await tool.execute({ prompt: '猫', size: '2048x2048', watermark: false }, {})
    expect(generated[0]?.footnote).toBeUndefined()
    expect(String(value['hint'])).toContain('不带 WorkBuddy 水印')
  })

  it('默认模型与价格文案不再假设带水印、更便宜或尺寸档位固定', () => {
    const { deps: fake } = deps()
    const tool = createImageTool(fake)
    expect(String(tool.description)).not.toContain('默认那条更便宜')
    expect(String(tool.description)).not.toContain('尺寸档位也全')
    expect(WORKBUDDY_IMAGE_SKILL_GUIDE).not.toContain('默认那条更便宜')
    expect(WORKBUDDY_IMAGE_SKILL_GUIDE).not.toContain('国内区在卡片把生图模型选成 hunyuan-image-v3.0')
    expect(zh['row.imageModelDefault']).not.toContain('带水印')
    expect(en['row.imageModelDefault']).not.toContain('watermark')
  })
})
