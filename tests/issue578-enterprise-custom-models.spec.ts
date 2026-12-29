import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkBuddyUpstreamClient } from '../src/upstream.ts'
import type { WorkBuddyCredential } from '../src/auth.ts'

/**
 * Issue #578: CN enterprise custom models (`custom:*`) are published only by
 * the enterprise-scoped `/console/enterprises/<enterpriseId>/config/models`
 * endpoint. Neither `/v3/config` nor the legacy personal directory carries
 * them, so the CN catalog read must merge that endpoint best-effort:
 *
 *   - merge on both the `/v3/config` path and the legacy fallback;
 *   - skip the extra request when `enterpriseId` is absent/empty;
 *   - ignore transport failures, non-2xx, non-zero envelopes, malformed
 *     payloads and empty arrays without degrading the main roster;
 *   - de-duplicate by id (existing roster entry wins, duplicates collapse);
 *   - never call the enterprise endpoint for a global credential.
 */

const CREDENTIAL: WorkBuddyCredential = {
  accessToken: 'at',
  refreshToken: 'rt',
  expiresAtMs: 0,
  domain: 'www.codebuddy.cn',
  uid: '100000000001',
  enterpriseId: '<enterprise-id>',
  source: 'desktop',
  filePath: '/tmp/workbuddy-desktop.info',
}

const CUSTOM_ID = 'custom:gpt-6.3-astra|<display>'

function mainModel(id: string, name = 'Main Model'): Record<string, unknown> {
  return { id, name, maxInputTokens: 200_000, maxOutputTokens: 48_000 }
}

function customModel(id = CUSTOM_ID, name = 'Custom Model'): Record<string, unknown> {
  return {
    id,
    name,
    maxInputTokens: 1_000_000,
    maxOutputTokens: 128_000,
    supportsToolCall: true,
    supportsImages: true,
    tags: ['chat'],
    reasoning: {
      defaultEffort: 'medium',
      supportedEfforts: ['medium', 'high', 'xhigh'],
      canDisableThinking: false,
    },
  }
}

function mainDocument(models: Record<string, unknown>[]): Record<string, unknown> {
  return {
    code: 0,
    msg: 'OK',
    data: {
      models,
      agents: [{ name: 'cli', models: models.map(model => model['id']) }],
    },
  }
}

interface Reply {
  status?: number
  body?: unknown
  raw?: string
  error?: Error
}

interface Captured {
  url: string
  headers: Record<string, string>
}

function stubFetch(
  answer: (url: string, headers: Record<string, string>, nth: number) => Reply,
): Captured[] {
  const seen: Captured[] = []
  vi.stubGlobal('fetch', async (url: string, init: { headers?: Record<string, string> }) => {
    const headers = init.headers ?? {}
    const nth = seen.length
    seen.push({ url, headers })
    const reply = answer(url, headers, nth)
    if (reply.error !== undefined) throw reply.error
    return new Response(reply.raw ?? JSON.stringify(reply.body ?? { code: 0, data: [] }), {
      status: reply.status ?? 200,
    })
  })
  return seen
}

const enterpriseUrl = 'https://www.codebuddy.cn/console/enterprises/%3Centerprise-id%3E/config/models'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('CN enterprise custom models (issue #578)', () => {
  it('merges the enterprise-scoped custom models into the CN roster', async () => {
    const seen = stubFetch((url) => ({
      body: url.endsWith('/config/models')
        ? { code: 0, msg: 'OK', data: [customModel()] }
        : mainDocument([mainModel('glm-5.3')]),
    }))

    const { models, degraded } = await new WorkBuddyUpstreamClient().fetchModels(CREDENTIAL)

    expect(degraded).toBeUndefined()
    expect(models.map(model => model.id)).toEqual(['glm-5.3', CUSTOM_ID])
    const custom = models.find(model => model.id === CUSTOM_ID)
    expect(custom).toMatchObject({
      name: 'Custom Model',
      contextWindow: 1_000_000,
      maxTokens: 128_000,
      supportsToolCall: true,
      supportsImages: true,
      reasoning: {
        defaultEffort: 'medium',
        supportedEfforts: ['medium', 'high', 'xhigh'],
        canDisableThinking: false,
      },
    })

    expect(seen).toHaveLength(2)
    expect(seen[0]?.url).toBe('https://copilot.tencent.com/v3/config')
    expect(seen[1]?.url).toBe(enterpriseUrl)
    expect(seen[1]?.headers).toMatchObject({
      'Authorization': 'Bearer at',
      'Accept': 'application/json, text/plain, */*',
      'Origin': 'https://www.codebuddy.cn',
      'Referer': 'https://www.codebuddy.cn/',
      'X-Requested-With': 'XMLHttpRequest',
      'X-User-Id': '100000000001',
      'X-Enterprise-Id': '<enterprise-id>',
      'X-Tenant-Id': '<enterprise-id>',
      'X-Domain': 'www.codebuddy.cn',
    })
    expect(seen[1]?.headers['User-Agent']).toMatch(/^WorkBuddy\//)
    expect(seen[1]?.headers['X-Request-ID']).toMatch(/^[0-9a-f]{32}$/)
  })

  it('also merges the enterprise models on the legacy CN fallback', async () => {
    const seen = stubFetch((url) => {
      if (url.endsWith('/v3/config')) return { error: new Error('socket hang up') }
      if (url.endsWith('/console/enterprises/%3Centerprise-id%3E/config/models')) {
        return { body: { code: 0, msg: 'OK', data: [customModel()] } }
      }
      return { body: mainDocument([mainModel('glm-5.3')]) }
    })

    const { models, degraded } = await new WorkBuddyUpstreamClient().fetchModels(CREDENTIAL)

    expect(models.map(model => model.id)).toEqual(['glm-5.3', CUSTOM_ID])
    expect(degraded?.missing).toBe('app')
    expect(degraded?.used).toBe('legacy')
    expect(seen.map(entry => entry.url)).toEqual([
      'https://copilot.tencent.com/v3/config',
      'https://copilot.tencent.com/v2/enterprises/personal/models',
      enterpriseUrl,
    ])
    expect(seen[2]?.headers).toMatchObject({
      'X-User-Id': '100000000001',
      'X-Enterprise-Id': '<enterprise-id>',
      'X-Tenant-Id': '<enterprise-id>',
    })
  })

  it.each([
    ['absent', () => {
      const credential = { ...CREDENTIAL }
      delete credential.enterpriseId
      return credential
    }],
    ['empty', () => ({ ...CREDENTIAL, enterpriseId: '' })],
  ] as const)('does not request the enterprise endpoint when enterpriseId is %s', async (_label, makeCredential) => {
    const seen = stubFetch(() => ({ body: mainDocument([mainModel('glm-5.3')]) }))

    const credential: WorkBuddyCredential = makeCredential()
    const { models } = await new WorkBuddyUpstreamClient().fetchModels(credential)

    expect(models.map(model => model.id)).toEqual(['glm-5.3'])
    expect(seen).toHaveLength(1)
    expect(seen[0]?.url).toBe('https://copilot.tencent.com/v3/config')
    expect(seen.some(entry => entry.url.includes('/console/enterprises/'))).toBe(false)
  })

  it('url-encodes the enterprise id in the request path but keeps the raw header', async () => {
    const enterpriseId = 'ent/id with space'
    const seen = stubFetch((url) => ({
      body: url.includes('/console/enterprises/')
        ? { code: 0, msg: 'OK', data: [customModel()] }
        : mainDocument([mainModel('glm-5.3')]),
    }))

    await new WorkBuddyUpstreamClient().fetchModels({ ...CREDENTIAL, enterpriseId })

    expect(seen[1]?.url)
      .toBe('https://www.codebuddy.cn/console/enterprises/ent%2Fid%20with%20space/config/models')
    expect(seen[1]?.headers['X-Enterprise-Id']).toBe(enterpriseId)
    expect(seen[1]?.headers['X-Tenant-Id']).toBe(enterpriseId)
  })

  it.each([
    ['transport failure', { error: new Error('socket hang up') }],
    ['non-2xx response', { status: 500, body: { code: 0, msg: 'OK', data: [customModel()] } }],
    ['non-zero envelope', { body: { code: 1, msg: 'enterprise disabled', data: [customModel()] } }],
    ['empty array', { body: { code: 0, msg: 'OK', data: [] } }],
    ['null data', { body: { code: 0, msg: 'OK', data: null } }],
    ['malformed json', { raw: 'not-json' }],
    ['invalid entries', { body: { code: 0, msg: 'OK', data: [{ id: 'custom:no-limits' }] } }],
  ] as const)('keeps the main roster when the enterprise read has a %s', async (_label, reply) => {
    stubFetch((url) => url.endsWith('/config/models')
      ? reply
      : { body: mainDocument([mainModel('glm-5.3')]) })

    const { models, degraded } = await new WorkBuddyUpstreamClient().fetchModels(CREDENTIAL)

    expect(degraded).toBeUndefined()
    expect(models.map(model => model.id)).toEqual(['glm-5.3'])
  })

  it('accepts an object payload carrying a models array', async () => {
    stubFetch((url) => ({
      body: url.endsWith('/config/models')
        ? { code: 0, msg: 'OK', data: { models: [customModel()] } }
        : mainDocument([mainModel('glm-5.3')]),
    }))

    const { models } = await new WorkBuddyUpstreamClient().fetchModels(CREDENTIAL)

    expect(models.map(model => model.id)).toEqual(['glm-5.3', CUSTOM_ID])
  })

  it('deduplicates by id, keeps the main roster entry, and collapses enterprise duplicates', async () => {
    const duplicateId = 'custom:shared'
    const main = [
      mainModel('glm-5.3'),
      { id: duplicateId, name: 'Main Shared', maxInputTokens: 200_000, maxOutputTokens: 48_000 },
    ]
    stubFetch((url) => ({
      body: url.endsWith('/config/models')
        ? {
            code: 0,
            msg: 'OK',
            data: [
              customModel(duplicateId, 'Enterprise Shared'),
              customModel('custom:new', 'First New'),
              customModel('custom:new', 'Second New'),
            ],
          }
        : mainDocument(main),
    }))

    const { models } = await new WorkBuddyUpstreamClient().fetchModels(CREDENTIAL)

    expect(models.map(model => model.id)).toEqual(['glm-5.3', duplicateId, 'custom:new'])
    const shared = models.find(model => model.id === duplicateId)
    expect(shared?.name).toBe('Main Shared')
    expect(shared?.contextWindow).toBe(200_000)
    const added = models.find(model => model.id === 'custom:new')
    expect(added?.name).toBe('First New')
  })

  it('does not call the enterprise endpoint for a global account', async () => {
    const seen = stubFetch((url) => ({
      body: url.endsWith('/config/models')
        ? { code: 0, msg: 'OK', data: [customModel()] }
        : mainDocument([mainModel('hy4free')]),
    }))

    const credential: WorkBuddyCredential = {
      ...CREDENTIAL,
      domain: 'www.workbuddy.ai',
      enterpriseId: '<enterprise-id>',
    }
    const { models } = await new WorkBuddyUpstreamClient().fetchModels(credential)

    expect(models.map(model => model.id)).toEqual(['hy4free'])
    expect(seen).toHaveLength(2)
    expect(seen.map(entry => entry.url)).toEqual([
      'https://www.workbuddy.ai/v3/config',
      'https://www.workbuddy.ai/v3/config',
    ])
    expect(seen.some(entry => entry.url.includes('/console/enterprises/'))).toBe(false)
  })
})
