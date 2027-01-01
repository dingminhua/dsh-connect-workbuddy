import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkBuddyUpstreamClient, dedupeByNameKeepingCheapest, globalDesktopCatalogUA } from '../src/upstream.ts'
import type { WorkBuddyCredential } from '../src/auth.ts'

/**
 * Issue #587: after the desktop catalog de-duplication landed (#528), the
 * paid `deepseek-v4.1-flash-sg` (0.03x after CLI price overlay) shared the
 * display name `DeepSeek-V4.1-Flash` with the free `deepseek-v4.1-flash`
 * (0.00x) and was collapsed away. When the free quota ran out, users had no
 * credit-backed continuation in the picker. Keep the cheapest positive tier
 * alongside the free row, without restoring all the stale variants #528 removed.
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

const DESKTOP_NAME = 'DeepSeek-V4.1-Flash'

function desktopDocument(): Record<string, unknown> {
  const models = [
    model('hy4.1-flash-free', 'Hy4.1 Flash', 'x0.00'),
    model('hy4.1-flash-paid', 'Hy4.1 Flash', 'x0.03'),
    model('kimi-k3.2-flash-free', 'Kimi-K3.2-Flash', 'x0.00'),
    model('kimi-k3.2-flash-paid', 'Kimi-K3.2-Flash', 'x0.10'),
    model('deepseek-v4.1-flash', DESKTOP_NAME, 'x0.00'),
    model('deepseek-v4.1-flash-sg', DESKTOP_NAME, 'x0.11'),
    model('deepseek-v4.1-flash-expensive', DESKTOP_NAME, 'x0.50'),
    model('auto', 'Fast', 'x0.15'),
    model('fast-model', 'Fast-model', 'x0.34'),
  ]
  return {
    code: 0,
    data: {
      models,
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
    model('deepseek-v4.1-flash', DESKTOP_NAME, 'x0.00'),
    // CLI settled price for the paid variant is 0.03x, not the desktop doc's 0.11x.
    model('deepseek-v4.1-flash-sg', DESKTOP_NAME, 'x0.03'),
    model('deepseek-v4.1-flash-expensive', DESKTOP_NAME, 'x0.50'),
  ]
  return { code: 0, data: { models, agents: [{ name: 'cli', models: models.map(m => m['id']) }] } }
}

afterEach(() => { vi.unstubAllGlobals() })

function stubCatalog(): void {
  vi.stubGlobal('fetch', async (url: string, init: { headers: Record<string, string> }) => {
    const desktop = init.headers['User-Agent'] === globalDesktopCatalogUA()
    return new Response(JSON.stringify(desktop ? desktopDocument() : cliPriceDocument()), { status: 200 })
  })
}

describe('issue #587: international deepseek-v4.1-flash 0.03x paid fallback', () => {
  it('keeps the free 0.00x row and the cheapest paid 0.03x row for the same display name', async () => {
    stubCatalog()
    const read = await new WorkBuddyUpstreamClient(undefined, {}, { globalCatalogMode: 'desktop' })
      .fetchModels(CREDENTIAL)
    const deepseek = read.models.filter(m => m.name === DESKTOP_NAME)
    expect(deepseek.map(m => [m.id, m.creditMultiplier])).toEqual([
      ['deepseek-v4.1-flash', 0],
      ['deepseek-v4.1-flash-sg', 0.03],
    ])
    expect(read.models.map(m => m.id)).not.toContain('deepseek-v4.1-flash-expensive')
    expect(read.models.map(m => m.id)).not.toContain('auto')
    expect(read.models.map(m => m.id)).not.toContain('fast-model')
  })

  it('keeps only the cheapest paid fallback for other free/paid groups too', async () => {
    stubCatalog()
    const read = await new WorkBuddyUpstreamClient(undefined, {}, { globalCatalogMode: 'desktop' })
      .fetchModels(CREDENTIAL)
    expect(read.models.filter(m => m.name === 'Hy4.1 Flash').map(m => [m.id, m.creditMultiplier]))
      .toEqual([['hy4.1-flash-free', 0], ['hy4.1-flash-paid', 0.03]])
    expect(read.models.filter(m => m.name === 'Kimi-K3.2-Flash').map(m => [m.id, m.creditMultiplier]))
      .toEqual([['kimi-k3.2-flash-free', 0], ['kimi-k3.2-flash-paid', 0.1]])
  })

  it('does not add a paid fallback when there is no free row in the group', () => {
    const models = [
      { id: 'a', name: 'Same', contextWindow: 1, maxTokens: 1, creditMultiplier: 0.03 },
      { id: 'b', name: 'Same', contextWindow: 1, maxTokens: 1, creditMultiplier: 0.11 },
    ]
    expect(dedupeByNameKeepingCheapest(models).map(m => m.id)).toEqual(['a'])
  })

  it('does not treat an unknown credit multiplier as a paid fallback', () => {
    const free = { id: 'free', name: 'Same', contextWindow: 1, maxTokens: 1, creditMultiplier: 0 }
    const unknown = { id: 'unknown', name: 'Same', contextWindow: 1, maxTokens: 1 }
    const paid = { id: 'paid', name: 'Same', contextWindow: 1, maxTokens: 1, creditMultiplier: 0.03 }
    expect(dedupeByNameKeepingCheapest([free, unknown]).map(m => m.id)).toEqual(['free'])
    expect(dedupeByNameKeepingCheapest([free, unknown, paid]).map(m => m.id)).toEqual(['free', 'paid'])
  })

  it('still honours explicitly enabled variants (#564)', async () => {
    stubCatalog()
    const read = await new WorkBuddyUpstreamClient(undefined, {}, { globalCatalogMode: 'desktop' })
      .fetchModels(CREDENTIAL, undefined, ['deepseek-v4.1-flash-expensive'])
    expect(read.models.map(m => m.id)).toContain('deepseek-v4.1-flash-expensive')
    expect(read.models.map(m => m.id)).not.toContain('deepseek-v4.1-flash')
    expect(read.models.map(m => m.id)).not.toContain('deepseek-v4.1-flash-sg')
  })

  it('keeps the cheapest paid fallback when only the free variant is enabled (#609)', async () => {
    stubCatalog()
    const read = await new WorkBuddyUpstreamClient(undefined, {}, { globalCatalogMode: 'desktop' })
      .fetchModels(CREDENTIAL, undefined, ['deepseek-v4.1-flash'])
    const deepseek = read.models.filter(m => m.name === DESKTOP_NAME)
    expect(deepseek.map(m => [m.id, m.creditMultiplier])).toEqual([
      ['deepseek-v4.1-flash', 0],
      ['deepseek-v4.1-flash-sg', 0.03],
    ])
    expect(read.models.map(m => m.id)).not.toContain('deepseek-v4.1-flash-expensive')
  })

  it('does not force the free variant when only a paid variant is enabled (#609)', async () => {
    stubCatalog()
    const read = await new WorkBuddyUpstreamClient(undefined, {}, { globalCatalogMode: 'desktop' })
      .fetchModels(CREDENTIAL, undefined, ['deepseek-v4.1-flash-sg'])
    expect(read.models.map(m => m.id)).toContain('deepseek-v4.1-flash-sg')
    expect(read.models.map(m => m.id)).not.toContain('deepseek-v4.1-flash')
    expect(read.models.map(m => m.id)).not.toContain('deepseek-v4.1-flash-expensive')
  })

  it('keeps enabled free/unknown variants and appends only the cheapest finite paid fallback (#609)', () => {
    const free = { id: 'free', name: 'Same', contextWindow: 1, maxTokens: 1, creditMultiplier: 0 }
    const unknown = { id: 'unknown', name: 'Same', contextWindow: 1, maxTokens: 1 }
    const paid = { id: 'paid', name: 'Same', contextWindow: 1, maxTokens: 1, creditMultiplier: 0.03 }
    const expensive = { id: 'expensive', name: 'Same', contextWindow: 1, maxTokens: 1, creditMultiplier: 0.5 }
    const group = [free, unknown, paid, expensive]
    expect(dedupeByNameKeepingCheapest(group, ['free']).map(m => m.id)).toEqual(['free', 'paid'])
    expect(dedupeByNameKeepingCheapest(group, ['unknown']).map(m => m.id)).toEqual(['unknown', 'paid'])
    expect(dedupeByNameKeepingCheapest([free, unknown], ['unknown']).map(m => m.id)).toEqual(['unknown'])
    expect(dedupeByNameKeepingCheapest(group, ['expensive']).map(m => m.id)).toEqual(['expensive'])
  })
})
