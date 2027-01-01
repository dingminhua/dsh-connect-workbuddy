import { afterEach, describe, expect, it, vi } from 'vitest'
import { paidModelLinesOf, withChatModel, withPaidFallbacks } from '../src/paid-fallback.ts'
import { WorkBuddyUpstreamClient } from '../src/upstream.ts'
import { overlayLiveCapabilities } from '../src/catalog-sync.ts'
import type { WorkBuddyCredential } from '../src/auth.ts'
import { nextRegionAutoPaidFallback, regionAutoPaidFallbackOf, toPersistedWorkBuddyModel } from '../src/status-paths.ts'

const CREDENTIAL: WorkBuddyCredential = {
  accessToken: 'at',
  refreshToken: 'rt',
  expiresAtMs: 0,
  domain: 'www.codebuddy.cn',
  uid: '100000000001',
  source: 'desktop',
  filePath: '/tmp/workbuddy-desktop.info',
}

afterEach(() => { vi.unstubAllGlobals() })

describe('issue #610 official paid-line pairing', () => {
  it('reads only valid freeId/paidId pairs from ModelRateLimitCap', () => {
    expect(paidModelLinesOf({
      productFeaturesConfig: {
        ModelRateLimitCap: {
          lines: [
            { freeId: ' free ', paidId: ' paid ', displayName: 'Fixture' },
            { freeId: '', paidId: 'paid' },
            { freeId: 'same', paidId: 'same' },
            null,
          ],
        },
      },
    })).toEqual([{ freeId: 'free', paidId: 'paid', displayName: 'Fixture' }])
    expect(paidModelLinesOf({ productFeaturesConfig: { ModelRateLimitCap: { lines: 'bad' } } })).toEqual([])
  })

  it('attaches a paid id only when both routes exist', () => {
    const free = { id: 'free', name: 'Same', contextWindow: 1, maxTokens: 1, creditMultiplier: 0 }
    const paid = { id: 'paid', name: 'Same', contextWindow: 1, maxTokens: 1, creditMultiplier: 0.03 }
    const config = { productFeaturesConfig: { ModelRateLimitCap: { lines: [{ freeId: 'free', paidId: 'paid' }] } } }
    expect(withPaidFallbacks([free], config)).toEqual([free])
    expect(withPaidFallbacks([free, paid], config)).toEqual([{ ...free, paidFallbackId: 'paid' }, paid])
  })

  it('replaces only the top-level model field', () => {
    const body = JSON.stringify({ model: 'free', messages: [{ role: 'user', content: 'hello' }], temperature: 0.2 })
    expect(JSON.parse(withChatModel(body, 'paid'))).toEqual({
      model: 'paid', messages: [{ role: 'user', content: 'hello' }], temperature: 0.2,
    })
  })

  it('keeps the official pair through CN catalog de-duplication', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({
      code: 0,
      data: {
        models: [
          { id: 'free', name: 'Same', credits: 'x0.00', maxInputTokens: 1000, maxOutputTokens: 100 },
          { id: 'paid', name: 'Same', credits: 'x0.03', maxInputTokens: 1000, maxOutputTokens: 100 },
        ],
        agents: [{ name: 'cli', models: ['free', 'paid'] }],
        productFeaturesConfig: { ModelRateLimitCap: { lines: [{ freeId: 'free', paidId: 'paid' }] } },
      },
    }), { status: 200 }))
    const read = await new WorkBuddyUpstreamClient().fetchModels(CREDENTIAL)
    expect(read.models.map(model => model.id)).toEqual(['free', 'paid'])
    expect(read.models[0]?.paidFallbackId).toBe('paid')
  })

  it('keeps the opt-in region-scoped and preserves sibling settings', () => {
    expect(regionAutoPaidFallbackOf({}, 'cn')).toBe(false)
    const before = { regions: { cn: { enabled: true, enabledModelIds: ['free'] }, global: { enabled: true } } }
    const after = nextRegionAutoPaidFallback(before, 'cn', true)
    expect(regionAutoPaidFallbackOf(after, 'cn')).toBe(true)
    expect(regionAutoPaidFallbackOf(after, 'global')).toBe(false)
    expect((after['cn'] as Record<string, unknown>)['enabledModelIds']).toEqual(['free'])
  })

  it('keeps the official paid id through the card persistence projection', () => {
    expect(toPersistedWorkBuddyModel({
      id: 'free', name: 'Same', contextWindow: 1000, nativeContextWindow: 1000,
      maxTokens: 100, paidFallbackId: 'paid',
    })).toMatchObject({ id: 'free', paidFallbackId: 'paid' })
  })

  it('drops a stale saved paid id when the live catalog no longer publishes the pair', () => {
    const saved = { id: 'free', name: 'Same', contextWindow: 1000, maxTokens: 100, paidFallbackId: 'paid' }
    const live = { id: 'free', name: 'Same', contextWindow: 1000, maxTokens: 100 }
    expect(overlayLiveCapabilities(saved, live)).not.toHaveProperty('paidFallbackId')
  })
})
