import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkBuddyUpstreamClient, dedupeByNameKeepingCheapest, globalDesktopCatalogUA } from '../src/upstream.ts'
import type { WorkBuddyCredential } from '../src/auth.ts'

/**
 * Issue #528: the global catalog had 44 rows while the installed WorkBuddy AI
 * 5.13.4 client showed 30. Two causes:
 *
 *   1. `fetchModels` merged two legacy UA documents (`CLI/2.63.2
 *      CodeBuddy/2.63.2` + `WorkBuddy/5.8.3`) instead of reading the one
 *      document the current desktop client reads
 *      (`WorkBuddy/5.13.4 workbuddy-ai/5.13.4 CLI/2.185.0`).
 *   2. That document lists paid/free name variants (`hy4.1-flash-paid`,
 *      `kimi-k3.2-flash-paid`, …); the client de-duplicates by display name
 *      and keeps the cheaper credits variant.
 *
 * `auto` (router id) stays excluded by the existing router filter — that is a
 * separate product decision from this roster fix.
 */

const CREDENTIAL: WorkBuddyCredential = {
  accessToken: 'at',
  refreshToken: 'rt',
  expiresAtMs: 0,
  domain: 'www.workbuddy.ai',
  uid: 'u-1',
  source: 'desktop',
  filePath: '/tmp/workbuddy-desktop-ai.info',
}

function model(id: string, name: string, credits: string): Record<string, unknown> {
  return { id, name, credits, maxInputTokens: 1_000_000, maxOutputTokens: 64_000 }
}

function desktopDocument(): Record<string, unknown> {
  const models = [
    model('hy4.1-flash-free', 'Hy4.1 Flash', 'x0.00'),
    model('hy4.1-flash-paid', 'Hy4.1 Flash', 'x0.03'),
    model('kimi-k3.2-flash-free', 'Kimi-K3.2-Flash', 'x0.00'),
    model('kimi-k3.2-flash-paid', 'Kimi-K3.2-Flash', 'x0.10'),
    model('deepseek-v4.1-flash', 'DeepSeek-V4.1-Flash', 'x0.00'),
    model('auto', 'Fast', 'x0.15'),
    model('fast-model', 'Fast-model', 'x0.34'),
  ]
  return {
    code: 0,
    data: {
      models,
      // `fast-model` and `auto` are in data.models but NOT in the 5.13.4
      // agents[cli].models selector; taking only that selector excludes both.
      agents: [{ name: 'cli', models: models.filter(m => m['id'] !== 'auto' && m['id'] !== 'fast-model').map(m => m['id']) }],
    },
  }
}

interface Captured {
  url: string
  headers: Record<string, string>
}

function stubFetch(answer: (url: string, headers: Record<string, string>) => unknown): Captured[] {
  const seen: Captured[] = []
  vi.stubGlobal('fetch', async (url: string, init: { headers: Record<string, string> }) => {
    seen.push({ url, headers: init.headers })
    return new Response(JSON.stringify(answer(url, init.headers)), { status: 200 })
  })
  return seen
}

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

describe('desktop global catalog mode', () => {
  it('claims the installed WorkBuddy AI 5.13.4 identity and sends one request', async () => {
    const seen = stubFetch(desktopDocument)
    const read = await new WorkBuddyUpstreamClient(undefined, {}, { globalCatalogMode: 'desktop' }).fetchModels(CREDENTIAL)
    expect(seen).toHaveLength(1)
    expect(seen[0]?.url).toBe('https://www.workbuddy.ai/v3/config')
    expect(seen[0]?.headers['User-Agent']).toBe('WorkBuddy/5.13.4 workbuddy-ai/5.13.4 CLI/2.185.0')
    expect(seen[0]?.headers['X-Domain']).toBe('www.workbuddy.ai')
    expect(seen[0]?.headers['X-Product']).toBe('SaaS')
    expect(seen[0]?.headers['X-Requested-With']).toBe('XMLHttpRequest')
    expect(seen[0]?.headers['X-User-Id']).toBe('u-1')
  })

  it('takes agents[cli].models and de-duplicates by display name keeping the cheapest', async () => {
    stubFetch(desktopDocument)
    const read = await new WorkBuddyUpstreamClient(undefined, {}, { globalCatalogMode: 'desktop' }).fetchModels(CREDENTIAL)
    expect(read.models.map(m => m.id)).toEqual([
      'hy4.1-flash-free',
      'kimi-k3.2-flash-free',
      'deepseek-v4.1-flash',
    ])
    expect(read.models[0]?.creditMultiplier).toBe(0)
    expect(read.models[1]?.creditMultiplier).toBe(0)
    // Routers and legacy-only ids stay excluded.
    expect(read.models.map(m => m.id)).not.toContain('auto')
    expect(read.models.map(m => m.id)).not.toContain('fast-model')
  })

  it('honours WORKBUDDY_GLOBAL_APP_VERSION for a different installed build', async () => {
    vi.stubEnv('WORKBUDDY_GLOBAL_APP_VERSION', '5.12.5')
    expect(globalDesktopCatalogUA()).toBe('WorkBuddy/5.12.5 workbuddy-ai/5.12.5 CLI/2.185.0')
    const seen = stubFetch(desktopDocument)
    await new WorkBuddyUpstreamClient(undefined, {}, { globalCatalogMode: 'desktop' }).fetchModels(CREDENTIAL)
    expect(seen[0]?.headers['User-Agent']).toBe('WorkBuddy/5.12.5 workbuddy-ai/5.12.5 CLI/2.185.0')
  })

  it('honours WORKBUDDY_GLOBAL_CATALOG_UA as a full diagnostic override', () => {
    vi.stubEnv('WORKBUDDY_GLOBAL_CATALOG_UA', 'WorkBuddy/9.9.9 custom/9.9.9 CLI/9.9.9')
    expect(globalDesktopCatalogUA()).toBe('WorkBuddy/9.9.9 custom/9.9.9 CLI/9.9.9')
  })

  it('never withdraws a model the user is running even if it is the pricier variant', async () => {
    stubFetch(desktopDocument)
    const read = await new WorkBuddyUpstreamClient(undefined, {}, { globalCatalogMode: 'desktop' })
      .fetchModels(CREDENTIAL, undefined, ['hy4.1-flash-paid'])
    expect(read.models.map(m => m.id)).toContain('hy4.1-flash-paid')
    expect(read.models.map(m => m.id)).not.toContain('hy4.1-flash-free')
    // Other display-name groups still collapse to the cheaper variant.
    expect(read.models.map(m => m.id)).toContain('kimi-k3.2-flash-free')
    expect(read.models.map(m => m.id)).not.toContain('kimi-k3.2-flash-paid')
  })

  it('uses the same desktop UA for the global media roster', async () => {
    const seen = stubFetch(() => ({ code: 0, data: { models: [] } }))
    await new WorkBuddyUpstreamClient(undefined, {}, { globalCatalogMode: 'desktop' }).fetchMediaModels(CREDENTIAL)
    expect(seen).toHaveLength(1)
    expect(seen[0]?.headers['User-Agent']).toBe('WorkBuddy/5.13.4 workbuddy-ai/5.13.4 CLI/2.185.0')
  })
})

describe('dedupeByNameKeepingCheapest', () => {
  it('keeps first occurrence on a tie and preserves upstream order', () => {
    const a = { id: 'a', name: 'Same', contextWindow: 1, maxTokens: 1, creditMultiplier: 0.1 }
    const b = { id: 'b', name: 'Same', contextWindow: 1, maxTokens: 1, creditMultiplier: 0.1 }
    const c = { id: 'c', name: 'Other', contextWindow: 1, maxTokens: 1 }
    expect(dedupeByNameKeepingCheapest([a, b, c]).map(m => m.id)).toEqual(['a', 'c'])
  })
})

describe('legacy global catalog mode (rollback)', () => {
  it('keeps the two-channel merge contract byte-for-byte', async () => {
    const seen = stubFetch(desktopDocument)
    const read = await new WorkBuddyUpstreamClient(undefined, {}, { globalCatalogMode: 'legacy' }).fetchModels(CREDENTIAL)
    expect(seen).toHaveLength(2)
    expect(seen.map(s => s.headers['User-Agent'])).toEqual([
      'CLI/2.63.2 CodeBuddy/2.63.2',
      'WorkBuddy/5.8.3',
    ])
    // Legacy mode does NOT de-duplicate by display name.
    expect(read.models.map(m => m.id)).toContain('hy4.1-flash-paid')
    expect(read.models.map(m => m.id)).toContain('hy4.1-flash-free')
  })
})
