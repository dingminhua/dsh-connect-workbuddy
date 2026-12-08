/**
 * ISSUE #387 — a measured local gateway cap must be settable so
 * `IMAGE_OFFLOAD_REQUIRED` can fire for image-heavy sessions. The default stays
 * byte-identical (the budgets are deliberately pinned high, #289); only a
 * configured MiB produces a tighter profile.
 */
import { describe, expect, it, vi } from 'vitest'
import { imageBudgetsForMiB } from '../src/adapter.ts'

// Same lazy-API stub issue289 uses: keep the wiring out of this test.
vi.mock('@earendil-works/pi-ai/api/openai-completions.lazy', () => ({
  openAICompletionsApi: () => ({
    stream: () => emptyStream(),
    streamSimple: () => emptyStream(),
  }),
}))
function emptyStream(): AsyncIterable<never> {
  return { [Symbol.asyncIterator]: async function* () { /* no events */ } }
}

async function profileWith(mib: number): Promise<Record<string, unknown>> {
  const { createWorkBuddyAdapter, WORKBUDDY_PROVIDER } = await import('../src/adapter.ts')
  const { WorkBuddyCatalog } = await import('../src/catalog.ts')
  const { adapter } = createWorkBuddyAdapter({
    shim: { baseUrl: () => 'http://127.0.0.1:1', token: async () => 'secret' } as never,
    store: {} as never,
    catalog: new WorkBuddyCatalog(),
    imageRequestBudgetMiB: () => mib,
  })
  const profile = (adapter as unknown as {
    config: { profiles: () => ReadonlyMap<string, Record<string, unknown>> }
  }).config.profiles().get(WORKBUDDY_PROVIDER)
  if (profile === undefined) throw new Error('no workbuddy profile')
  return profile
}

/** The 0.2.3 resolution formula (`image-policy.ts`), quoted in issue #289. */
function perImageCap(total: number, count: number, explicitCap: number): number {
  const share = Math.floor(total / count / 4) * 3
  return Math.min(share, explicitCap)
}

describe('image budget override (#387)', () => {
  it('is OFF at 0 / absent — the pinned-high defaults are untouched', () => {
    expect(imageBudgetsForMiB(0)).toBeUndefined()
    expect(imageBudgetsForMiB(-1)).toBeUndefined()
    expect(imageBudgetsForMiB(Number.NaN)).toBeUndefined()
  })

  it('derives a 5 MiB budget whose per-image cap is still the full 1 MiB', () => {
    const b = imageBudgetsForMiB(5)!
    expect(b['maxRequestImageBytes']).toBe(5_242_880)
    expect(b['maxRequestImages']).toBe(24)
    expect(b['imageOffloadCountQuantum']).toBe(6)
    expect(b['requestImageBudgetCount']).toBe(3)
    // The divisor 3 keeps the equal share ABOVE 1 MiB, so the explicit cap —
    // not a shrunken share — still decides the per-image limit.
    expect(perImageCap(5_242_880, 3, 1_048_576)).toBe(1_048_576)
    // A divisor of 14 (the old default) would silently narrow it to 274 KB.
    expect(perImageCap(5_242_880, 14, 1_048_576)).toBe(280_866)
  })

  it('quantum never exceeds maxRequestImages (pi-ai validates this)', () => {
    for (const mib of [1, 3, 5, 10, 50]) {
      const b = imageBudgetsForMiB(mib)!
      expect(b['imageOffloadCountQuantum'] as number).toBeLessThanOrEqual(b['maxRequestImages'] as number)
    }
  })
})


describe('the published profile carries the configured budget (#387)', () => {
  it('keeps the pinned-high budgets when no override is configured', async () => {
    const p = await profileWith(0)
    expect(p['maxRequestImages']).toBe(1_000_000)
    expect(p['maxRequestImageBytes']).toBe(20_971_520)
    expect(p['requestImageBudgetCount']).toBe(14)
  })

  it('publishes the tighter, safe budget when configured', async () => {
    const p = await profileWith(5)
    expect(p['maxRequestImages']).toBe(24)
    expect(p['imageOffloadCountQuantum']).toBe(6)
    expect(p['maxRequestImageBytes']).toBe(5_242_880)
    expect(p['requestImageBudgetCount']).toBe(3)
    // Caps still stated in both spellings, so both host lines keep 1 MiB.
    expect(p['requestImageMaxBytes']).toBe(1_048_576)
    expect(p['maxImageBytes']).toBe(1_048_576)
  })
})


describe('a saved budget takes effect after profile rebuild (#387)', () => {
  it('invalidate re-reads the live budget callback', async () => {
    const { createWorkBuddyAdapter, WORKBUDDY_PROVIDER } = await import('../src/adapter.ts')
    const { WorkBuddyCatalog } = await import('../src/catalog.ts')
    let mib = 0
    const { adapter, invalidate } = createWorkBuddyAdapter({
      shim: { baseUrl: () => 'http://127.0.0.1:1', token: async () => 'secret' } as never,
      store: {} as never,
      catalog: new WorkBuddyCatalog(),
      imageRequestBudgetMiB: () => mib,
    })
    const read = (): Record<string, unknown> => (adapter as unknown as {
      config: { profiles: () => ReadonlyMap<string, Record<string, unknown>> }
    }).config.profiles().get(WORKBUDDY_PROVIDER)!
    expect(read()['maxRequestImages']).toBe(1_000_000)

    mib = 5
    invalidate()
    expect(read()['maxRequestImages']).toBe(24)
    expect(read()['maxRequestImageBytes']).toBe(5_242_880)
  })
})
