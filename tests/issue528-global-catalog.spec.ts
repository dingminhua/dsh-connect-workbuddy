import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkBuddyUpstreamClient, dedupeByNameKeepingCheapest, globalDesktopCatalogUA } from '../src/upstream.ts'
import type { WorkBuddyCredential } from '../src/auth.ts'

/**
 * Issue #528 + review hardening:
 *
 *   - the desktop document's `agents[cli].models` (strict, non-empty) selects
 *     the ROSTER; display-name variants de-duplicate to the cheapest credits;
 *   - the legacy CLI document is a best-effort PRICE overlay so settled
 *     multipliers do not change silently;
 *   - every explicitly enabled variant sharing a display name survives the
 *     de-duplication, so the paid twin is not silently folded away (#564);
 *   - `X-Domain` follows the credential's own brand domain (workbuddy.ai vs
 *     codebuddy.ai), never hardcoded;
 *   - a failed desktop read degrades explicitly to the legacy merge with a
 *     `degraded` marker (issue #288), never silently disarms the provider.
 *
 * `auto` (router id) stays excluded by the existing router filter.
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

function desktopModels(): Record<string, unknown>[] {
  return [
    model('hy4.1-flash-free', 'Hy4.1 Flash', 'x0.00'),
    model('hy4.1-flash-paid', 'Hy4.1 Flash', 'x0.03'),
    model('kimi-k3.2-flash-free', 'Kimi-K3.2-Flash', 'x0.00'),
    model('kimi-k3.2-flash-paid', 'Kimi-K3.2-Flash', 'x0.10'),
    model('deepseek-v4.1-flash', 'DeepSeek-V4.1-Flash', 'x0.00'),
    model('deepseek-v4.1-flash-sg', 'DeepSeek-V4.1-Flash SG', 'x0.11'),
    model('auto', 'Fast', 'x0.15'),
    model('fast-model', 'Fast-model', 'x0.34'),
  ]
}

function desktopDocument(): Record<string, unknown> {
  const models = desktopModels()
  return {
    code: 0,
    data: {
      models,
      // `fast-model` and `auto` are in data.models but NOT in the desktop
      // agents[cli].models selector; taking only that selector excludes both.
      agents: [{ name: 'cli', models: models.filter(m => m['id'] !== 'auto' && m['id'] !== 'fast-model').map(m => m['id']) }],
    },
  }
}

function cliPriceDocument(): Record<string, unknown> {
  const models = [
    model('hy4.1-flash-free', 'Hy4.1 Flash', 'x0.00'),
    model('hy4.1-flash-paid', 'Hy4.1 Flash', 'x0.03'),
    model('kimi-k3.2-flash-free', 'Kimi-K3.2-Flash', 'x0.00'),
    model('kimi-k3.2-flash-paid', 'Kimi-K3.2-Flash', 'x0.10'),
    model('deepseek-v4.1-flash', 'DeepSeek-V4.1-Flash', 'x0.00'),
    // CLI settled price differs from the desktop document's x0.11.
    model('deepseek-v4.1-flash-sg', 'DeepSeek-V4.1-Flash SG', 'x0.03'),
  ]
  return {
    code: 0,
    data: {
      models,
      agents: [{ name: 'cli', models: models.map(m => m['id']) }],
    },
  }
}

interface Captured {
  url: string
  headers: Record<string, string>
}

function stubFetch(
  answer: (url: string, headers: Record<string, string>, nth: number) => { status?: number, body: unknown },
): Captured[] {
  const seen: Captured[] = []
  vi.stubGlobal('fetch', async (url: string, init: { headers: Record<string, string> }) => {
    const nth = seen.length
    seen.push({ url, headers: init.headers })
    const reply = answer(url, init.headers, nth)
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200 })
  })
  return seen
}

const desktopThenCli = (): Captured[] => stubFetch((_url, headers, nth) => ({
  body: nth === 0 && headers['User-Agent'] === globalDesktopCatalogUA()
    ? desktopDocument()
    : cliPriceDocument(),
}))

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

describe('desktop global catalog mode', () => {
  it('claims the installed WorkBuddy AI 5.13.4 identity for the roster read', async () => {
    const seen = desktopThenCli()
    await new WorkBuddyUpstreamClient(undefined, {}, { globalCatalogMode: 'desktop' }).fetchModels(CREDENTIAL)
    expect(seen[0]?.url).toBe('https://www.workbuddy.ai/v3/config')
    expect(seen[0]?.headers['User-Agent']).toBe('WorkBuddy/5.13.4 workbuddy-ai/5.13.4 CLI/2.185.0')
    expect(seen[0]?.headers['X-Domain']).toBe('www.workbuddy.ai')
    expect(seen[0]?.headers['X-Product']).toBe('SaaS')
    expect(seen[0]?.headers['X-Requested-With']).toBe('XMLHttpRequest')
    expect(seen[0]?.headers['X-User-Id']).toBe('u-1')
    expect(seen[1]?.headers['User-Agent']).toBe('CLI/2.63.2 CodeBuddy/2.63.2')
  })

  it('keeps X-Domain aligned with the credential brand domain (codebuddy.ai)', async () => {
    const seen = desktopThenCli()
    await new WorkBuddyUpstreamClient(undefined, {}, { globalCatalogMode: 'desktop' })
      .fetchModels({ ...CREDENTIAL, domain: 'www.codebuddy.ai' })
    for (const entry of seen) {
      expect(entry.url).toBe('https://www.codebuddy.ai/v3/config')
      expect(entry.headers['X-Domain']).toBe('www.codebuddy.ai')
    }
  })

  it('takes strict agents[cli].models, de-duplicates to free + cheapest paid fallback, and overlays CLI prices', async () => {
    desktopThenCli()
    const read = await new WorkBuddyUpstreamClient(undefined, {}, { globalCatalogMode: 'desktop' }).fetchModels(CREDENTIAL)
    expect(read.models.map(m => m.id)).toEqual([
      'hy4.1-flash-free',
      'hy4.1-flash-paid',
      'kimi-k3.2-flash-free',
      'kimi-k3.2-flash-paid',
      'deepseek-v4.1-flash',
      'deepseek-v4.1-flash-sg',
    ])
    expect(read.models[0]?.creditMultiplier).toBe(0)
    // Price comes from the CLI document, preserving the settled multiplier.
    expect(read.models[5]?.creditMultiplier).toBe(0.03)
    // Routers and legacy-only ids stay excluded.
    expect(read.models.map(m => m.id)).not.toContain('auto')
    expect(read.models.map(m => m.id)).not.toContain('fast-model')
  })

  it('honours WORKBUDDY_GLOBAL_APP_VERSION and WORKBUDDY_GLOBAL_CATALOG_UA', () => {
    vi.stubEnv('WORKBUDDY_GLOBAL_APP_VERSION', '5.12.5')
    expect(globalDesktopCatalogUA()).toBe('WorkBuddy/5.12.5 workbuddy-ai/5.12.5 CLI/2.185.0')
    vi.stubEnv('WORKBUDDY_GLOBAL_CATALOG_UA', 'WorkBuddy/9.9.9 custom/9.9.9 CLI/9.9.9')
    expect(globalDesktopCatalogUA()).toBe('WorkBuddy/9.9.9 custom/9.9.9 CLI/9.9.9')
  })

  it('keeps only explicitly enabled variants in their group and cheapest paid fallback elsewhere', async () => {
    desktopThenCli()
    const read = await new WorkBuddyUpstreamClient(undefined, {}, { globalCatalogMode: 'desktop' })
      .fetchModels(CREDENTIAL, undefined, ['hy4.1-flash-paid'])
    expect(read.models.map(m => m.id)).toContain('hy4.1-flash-paid')
    expect(read.models.map(m => m.id)).not.toContain('hy4.1-flash-free')
    expect(read.models.map(m => m.id)).toContain('kimi-k3.2-flash-free')
    expect(read.models.map(m => m.id)).toContain('kimi-k3.2-flash-paid')
  })

  it('keeps every explicitly enabled display-name variant (issue #564)', async () => {
    desktopThenCli()
    const read = await new WorkBuddyUpstreamClient(undefined, {}, { globalCatalogMode: 'desktop' })
      .fetchModels(CREDENTIAL, undefined, [
        'hy4.1-flash-free',
        'hy4.1-flash-paid',
        'kimi-k3.2-flash-free',
        'kimi-k3.2-flash-paid',
      ])
    expect(read.models.map(m => m.id)).toEqual([
      'hy4.1-flash-free',
      'hy4.1-flash-paid',
      'kimi-k3.2-flash-free',
      'kimi-k3.2-flash-paid',
      'deepseek-v4.1-flash',
      'deepseek-v4.1-flash-sg',
    ])
    // The CLI price overlay still reaches the retained paid twin.
    expect(read.models.find(m => m.id === 'hy4.1-flash-paid')?.creditMultiplier).toBe(0.03)
  })

  it('degrades explicitly to the legacy merge when the desktop read fails (429)', async () => {
    const fallbacks: string[] = []
    const seen = stubFetch((_url, headers, nth) => ({
      status: nth === 0 && headers['User-Agent'] === globalDesktopCatalogUA() ? 429 : 200,
      body: nth === 0 ? { code: 6004, msg: 'rate limited' } : desktopDocument(),
    }))
    const read = await new WorkBuddyUpstreamClient(msg => fallbacks.push(msg), {}, { globalCatalogMode: 'desktop' })
      .fetchModels(CREDENTIAL)
    expect(seen.length).toBe(3)
    expect(read.degraded?.used).toBe('legacy')
    expect(fallbacks.some(m => m.includes('falling back to legacy CLI+app merge'))).toBe(true)
  })

  it('degrades explicitly when agents[cli].models is missing or empty (no fallback to data.models)', async () => {
    const seen = stubFetch((_url, headers, nth) => ({
      body: nth === 0 && headers['User-Agent'] === globalDesktopCatalogUA()
        ? { code: 0, data: { models: desktopModels(), agents: [] } }
        : desktopDocument(),
    }))
    const read = await new WorkBuddyUpstreamClient(undefined, {}, { globalCatalogMode: 'desktop' })
      .fetchModels(CREDENTIAL)
    expect(seen.length).toBe(3)
    expect(read.degraded?.used).toBe('legacy')
  })

  it.each([
    { label: 'missing agents', agents: undefined },
    { label: 'empty cli models', agents: [{ name: 'cli', models: [] }] },
    { label: 'non-string cli models', agents: [{ name: 'cli', models: [null, 1] }] },
  ])('rejects a desktop roster with $label instead of exposing data.models', async ({ agents }) => {
    const seen = stubFetch((_url, headers, nth) => ({
      body: nth === 0 && headers['User-Agent'] === globalDesktopCatalogUA()
        ? { code: 0, data: { models: desktopModels(), ...(agents === undefined ? {} : { agents }) } }
        : desktopDocument(),
    }))
    const read = await new WorkBuddyUpstreamClient(undefined, {}, { globalCatalogMode: 'desktop' }).fetchModels(CREDENTIAL)
    expect(seen).toHaveLength(3)
    expect(read.degraded?.used).toBe('legacy')
  })

  it('keeps the healthy CLI fallback when both desktop and app reads fail', async () => {
    const fallbacks: string[] = []
    stubFetch((_url, headers) => {
      const desktop = headers['User-Agent'] === globalDesktopCatalogUA()
      const app = headers['User-Agent'] === 'WorkBuddy/5.8.3'
      if (desktop) return { status: 429, body: { code: 6004, msg: 'desktop rate limited' } }
      if (app) return { status: 502, body: { code: 50000, msg: 'app unavailable' } }
      return { body: cliPriceDocument() }
    })
    const read = await new WorkBuddyUpstreamClient(msg => fallbacks.push(msg), {}, { globalCatalogMode: 'desktop' })
      .fetchModels(CREDENTIAL)
    expect(read.models.map(m => m.id)).toEqual([
      'hy4.1-flash-free',
      'hy4.1-flash-paid',
      'kimi-k3.2-flash-free',
      'kimi-k3.2-flash-paid',
      'deepseek-v4.1-flash',
      'deepseek-v4.1-flash-sg',
    ])
    expect(read.degraded).toMatchObject({ missing: 'app', used: 'cli' })
    expect(read.degraded?.body).toContain('app unavailable')
    expect(fallbacks.some(m => m.includes('using the CLI document only'))).toBe(true)
  })

  it('keeps the healthy app fallback when both desktop and CLI reads fail', async () => {
    stubFetch((_url, headers) => {
      const ua = headers['User-Agent']
      if (ua === globalDesktopCatalogUA()) return { status: 429, body: { code: 6004, msg: 'desktop rate limited' } }
      if (ua === 'CLI/2.63.2 CodeBuddy/2.63.2') return { status: 429, body: { code: 6004, msg: 'CLI rate limited' } }
      return { body: desktopDocument() }
    })
    const read = await new WorkBuddyUpstreamClient(undefined, {}, { globalCatalogMode: 'desktop' }).fetchModels(CREDENTIAL)
    expect(read.models.map(m => m.id)).toEqual([
      'hy4.1-flash-free',
      'hy4.1-flash-paid',
      'kimi-k3.2-flash-free',
      'kimi-k3.2-flash-paid',
      'deepseek-v4.1-flash',
      'deepseek-v4.1-flash-sg',
    ])
    expect(read.degraded).toMatchObject({ missing: 'cli', used: 'app' })
  })

  it('keeps desktop credits when the CLI price overlay fails', async () => {
    const fallbacks: string[] = []
    stubFetch((_url, headers, nth) => ({
      status: nth === 1 ? 429 : 200,
      body: nth === 1 ? { code: 6004, msg: 'rate limited' } : desktopDocument(),
    }))
    const read = await new WorkBuddyUpstreamClient(msg => fallbacks.push(msg), {}, { globalCatalogMode: 'desktop' })
      .fetchModels(CREDENTIAL)
    expect(read.degraded).toBeUndefined()
    expect(read.models.find(m => m.id === 'deepseek-v4.1-flash-sg')?.creditMultiplier).toBe(0.11)
    expect(fallbacks.some(m => m.includes('CLI price overlay failed'))).toBe(true)
  })

  it('keeps tagged media models under the desktop UA without relabelling a codebuddy.ai credential', async () => {
    const seen = stubFetch(() => ({
      body: {
        code: 0,
        data: { models: [
          { ...model('hy-image-3.5', 'Hy Image 3.5', 'x0.03'), tags: ['text-to-image'] },
          { ...model('kling-video-v3', 'Kling V3', 'x1.00'), tags: ['text-to-video'] },
        ] },
      },
    }))
    const media = await new WorkBuddyUpstreamClient(undefined, {}, { globalCatalogMode: 'desktop' })
      .fetchMediaModels({ ...CREDENTIAL, domain: 'www.codebuddy.ai' })
    expect(seen).toHaveLength(1)
    expect(seen[0]?.url).toBe('https://www.codebuddy.ai/v3/config')
    expect(seen[0]?.headers['User-Agent']).toBe('WorkBuddy/5.13.4 workbuddy-ai/5.13.4 CLI/2.185.0')
    expect(seen[0]?.headers['X-Domain']).toBe('www.codebuddy.ai')
    expect(media.map(m => m.id)).toEqual(['hy-image-3.5', 'kling-video-v3'])
  })

  it('keeps tagged media models and the established CN UA unchanged', async () => {
    const seen = stubFetch(() => ({
      body: { code: 0, data: { models: [
        { ...model('hunyuan-image-alpha', 'Hunyuan Image', 'x0.03'), tags: ['text-to-image'] },
        { ...model('kling-video-v3', 'Kling V3', 'x1.00'), tags: ['text-to-video'] },
      ] } },
    }))
    const media = await new WorkBuddyUpstreamClient(undefined, {}, { globalCatalogMode: 'desktop' })
      .fetchMediaModels({ ...CREDENTIAL, domain: 'www.codebuddy.cn' })
    // issue #579: CN first reads the miora capabilities, then degrades to the
    // legacy `/v3/config` document when the stub answers without capabilities.
    expect(seen).toHaveLength(2)
    expect(seen[0]?.url).toBe('https://copilot.tencent.com/miora/v1/capabilities')
    expect(seen[1]?.url).toBe('https://copilot.tencent.com/v3/config')
    expect(seen[0]?.headers['User-Agent']).toBe('WorkBuddy/5.8.3 WorkBuddy/5.8.3 CLI/2.161.0')
    expect(seen[1]?.headers['User-Agent']).toBe('WorkBuddy/5.8.3 WorkBuddy/5.8.3 CLI/2.161.0')
    expect(media.map(m => m.id)).toEqual(['hunyuan-image-alpha', 'kling-video-v3'])
  })
})

describe('dedupeByNameKeepingCheapest', () => {
  it('keeps first occurrence on a tie and preserves upstream order', () => {
    const a = { id: 'a', name: 'Same', contextWindow: 1, maxTokens: 1, creditMultiplier: 0.1 }
    const b = { id: 'b', name: 'Same', contextWindow: 1, maxTokens: 1, creditMultiplier: 0.1 }
    const c = { id: 'c', name: 'Other', contextWindow: 1, maxTokens: 1 }
    expect(dedupeByNameKeepingCheapest([a, b, c]).map(m => m.id)).toEqual(['a', 'c'])
  })

  it('keeps all enabled variants and the cheapest paid fallback for free groups', () => {
    const free = { id: 'free', name: 'Same', contextWindow: 1, maxTokens: 1, creditMultiplier: 0 }
    const paid = { id: 'paid', name: 'Same', contextWindow: 1, maxTokens: 1, creditMultiplier: 0.03 }
    const at = { id: 'at', name: 'Other', contextWindow: 1, maxTokens: 1, creditMultiplier: 0.1 }
    expect(dedupeByNameKeepingCheapest([free, paid, at], ['free', 'paid']).map(m => m.id))
      .toEqual(['free', 'paid', 'at'])
    expect(dedupeByNameKeepingCheapest([free, paid, at]).map(m => m.id)).toEqual(['free', 'paid', 'at'])
    expect(dedupeByNameKeepingCheapest([free, paid, at], ['paid']).map(m => m.id)).toEqual(['paid', 'at'])
  })
})

describe('legacy global catalog mode (rollback)', () => {
  it('keeps the two-channel merge contract byte-for-byte', async () => {
    const seen = stubFetch(() => ({ body: desktopDocument() }))
    const read = await new WorkBuddyUpstreamClient(undefined, {}, { globalCatalogMode: 'legacy' }).fetchModels(CREDENTIAL)
    expect(seen).toHaveLength(2)
    expect(seen.map(s => s.headers['User-Agent'])).toEqual([
      'CLI/2.63.2 CodeBuddy/2.63.2',
      'WorkBuddy/5.8.3',
    ])
    expect(read.models.map(m => m.id)).toContain('hy4.1-flash-paid')
    expect(read.models.map(m => m.id)).toContain('hy4.1-flash-free')
  })
})
