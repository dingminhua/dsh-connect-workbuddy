import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkBuddyUpstreamClient } from '../src/upstream.ts'
import type { WorkBuddyCredential } from '../src/auth.ts'

/**
 * Issue #588: the CN catalog showed duplicate picker/card rows for the same
 * display name. CN publishes the same free/paid variants as the global desktop
 * document (`hy4.1-flash-free` / `hy4.1-flash-paid`, `hy4flash-free` /
 * `hy4flash`), but only the global desktop path folded them by display name
 * (issue #528). CN must use the same fold: by default at most the free row and
 * its cheapest finite positive paid fallback (issue #587), while every
 * explicitly enabled variant still survives (issue #564).
 */

const CREDENTIAL: WorkBuddyCredential = {
  accessToken: 'at',
  refreshToken: 'rt',
  expiresAtMs: 0,
  domain: 'www.codebuddy.cn',
  uid: '100000000001',
  source: 'desktop',
  filePath: '/tmp/workbuddy-desktop.info',
}

function model(id: string, name: string, credits: string): Record<string, unknown> {
  return { id, name, credits, maxInputTokens: 1_000_000, maxOutputTokens: 64_000 }
}

const MODELS = [
  // Paid first: the fold must return the free row before its paid fallback.
  model('hy4.1-flash-paid', 'Hy4.1 flash', 'x0.03'),
  model('hy4.1-flash-free', 'Hy4.1 flash', 'x0.00'),
  model('hy4.1-flash-paid-plus', 'Hy4.1 flash', 'x0.11'),
  model('hy4flash-free', 'Hy4 flash', 'x0.00'),
  model('hy4flash', 'Hy4 flash', 'x0.03'),
  model('hy4std-low', 'Hy4', 'x0.29'),
  model('hy4std-high', 'Hy4', 'x0.50'),
]

/** Default fold: free + cheapest paid fallback; no-free groups keep only the cheapest. */
const DEFAULT_IDS = [
  'hy4.1-flash-free',
  'hy4.1-flash-paid',
  'hy4flash-free',
  'hy4flash',
  'hy4std-low',
]

function cnDocument(models = MODELS): Record<string, unknown> {
  return {
    code: 0,
    data: {
      models,
      agents: [{ name: 'cli', models: models.map(entry => entry['id']) }],
    },
  }
}

afterEach(() => { vi.unstubAllGlobals() })

describe('issue #588: CN roster folds same-name variants like the global desktop roster', () => {
  it('keeps free + the cheapest paid fallback per display name on CN /v3/config', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify(cnDocument()), { status: 200 }))
    const read = await new WorkBuddyUpstreamClient().fetchModels(CREDENTIAL)
    expect(read.models.map(entry => entry.id)).toEqual(DEFAULT_IDS)
    expect(read.models.map(entry => entry.name)).toEqual([
      'Hy4.1 flash',
      'Hy4.1 flash',
      'Hy4 flash',
      'Hy4 flash',
      'Hy4',
    ])
  })

  it('keeps every explicitly enabled variant in upstream order (issue #564)', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify(cnDocument()), { status: 200 }))
    const read = await new WorkBuddyUpstreamClient().fetchModels(CREDENTIAL, undefined, [
      'hy4.1-flash-paid',
      'hy4.1-flash-free',
    ])
    expect(read.models.map(entry => entry.id)).toEqual([
      'hy4.1-flash-paid',
      'hy4.1-flash-free',
      'hy4flash-free',
      'hy4flash',
      'hy4std-low',
    ])
  })

  it('keeps the cheapest paid fallback when only the free CN variant is enabled (#609)', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify(cnDocument()), { status: 200 }))
    const read = await new WorkBuddyUpstreamClient().fetchModels(CREDENTIAL, undefined, ['hy4.1-flash-free'])
    expect(read.models.map(entry => entry.id)).toEqual([
      'hy4.1-flash-free',
      'hy4.1-flash-paid',
      'hy4flash-free',
      'hy4flash',
      'hy4std-low',
    ])
  })

  it('does not add the free CN variant when only a paid variant is enabled (#609)', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify(cnDocument()), { status: 200 }))
    const read = await new WorkBuddyUpstreamClient().fetchModels(CREDENTIAL, undefined, ['hy4.1-flash-paid'])
    expect(read.models.map(entry => entry.id)).toEqual([
      'hy4.1-flash-paid',
      'hy4flash-free',
      'hy4flash',
      'hy4std-low',
    ])
  })

  it('applies the same fold on the legacy CN /v2 fallback', async () => {
    let calls = 0
    vi.stubGlobal('fetch', async () => {
      calls += 1
      if (calls === 1) return new Response(JSON.stringify({ code: 6004, msg: 'rate limited' }), { status: 429 })
      return new Response(JSON.stringify(cnDocument()), { status: 200 })
    })
    const read = await new WorkBuddyUpstreamClient().fetchModels(CREDENTIAL)
    expect(read.degraded?.used).toBe('legacy')
    expect(read.models.map(entry => entry.id)).toEqual(DEFAULT_IDS)
  })
})
