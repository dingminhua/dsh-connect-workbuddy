/**
 * Issue #427: only `credits`-unit packages are spendable model credits.
 *
 * The billing endpoint returns more than one capacity unit in the same
 * `Accounts` list. A CN trial account carries a monthly "cloud service
 * resource point" package with `CapacityUnit: "point"` alongside its
 * ordinary `credits` packages. Those points deduct DATABASE / CALL /
 * STORAGE usage on a separate ledger — they are NOT model credits.
 *
 * `fetchCredits` used to sum every row regardless of unit, so a 15,000
 * `point` package inflated `credits.total` by 15,000 (issue #427:
 * 15,291.82 shown vs 291.82 actually available). Because `total` also
 * drives account-pool ranking, the `creditFloor` safety line and the
 * cross-process pool snapshot, the wrong number was not merely cosmetic:
 * an exhausted account kept being selected and never tripped the floor.
 *
 * The fix filters on `CapacityUnit === "credits"` (case-insensitive),
 * with `SubProductCode` containing `resource_points` as a second exclusion
 * for upstreams that omit or rename the unit. A row that has NEITHER
 * discriminator keeps the old behaviour (unknown/older regions): this is
 * the compatibility rule from the issue, so a response that never carried
 * `CapacityUnit` still reports its balance instead of a silent zero.
 *
 * The same filter governs `size`, `expiringSoon` and `nearestExpiryMs`:
 * those describe packages in `total`, and a resource-point expiry must
 * not masquerade as an expiring credit.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkBuddyUpstreamClient } from '../src/upstream.ts'
import type { WorkBuddyCredential } from '../src/auth.ts'

function credential(): WorkBuddyCredential {
  return {
    accessToken: 'at',
    refreshToken: 'rt',
    expiresAtMs: 0,
    domain: 'www.codebuddy.cn',
    uid: 'u',
    source: 'desktop',
    filePath: 'C:\\Users\\<you>\\workbuddy.info',
  }
}

/** Run the real `fetchCredits` against a stubbed billing response. */
async function creditsFor(accounts: readonly Record<string, unknown>[]) {
  const payload = { code: 0, msg: 'OK', data: { Response: { Data: { Accounts: accounts } } } }
  vi.stubGlobal('fetch', async () => ({
    ok: true,
    status: 200,
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  }) as unknown as Response)
  return new WorkBuddyUpstreamClient().fetchCredits(credential())
}

/** A normal monthly credits package (only product-shaped fields). */
function creditsPackage(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    CapacityType: 4,
    PackageName: '体验版积分包',
    CapacityUnit: 'credits',
    CapacityRemain: 291,
    CapacitySize: 500,
    CapacityRemainPrecise: '291.82',
    CycleCapacityRemain: 291,
    CycleCapacitySize: 500,
    CycleCapacityRemainPrecise: '291.82',
    CycleCapacitySizePrecise: '500',
    CycleEndTime: '2126-12-31 23:59:59',
    ExpiredTime: '',
    Status: 0,
    ...overrides,
  }
}

/** The separate resource-point ledger the CN trial account also receives. */
function resourcePointsPackage(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    CapacityType: 4,
    PackageName: '体验版资源点包',
    CapacityUnit: 'point',
    SubProductCode: 'sp_tcaca_cb_bonus_resource_points',
    CapacityRemain: 15000,
    CapacitySize: 15000,
    CapacityRemainPrecise: '15000',
    CycleCapacityRemain: 15000,
    CycleCapacitySize: 15000,
    CycleCapacityRemainPrecise: '15000',
    CycleCapacitySizePrecise: '15000',
    CycleStartTime: '2026-12-01 00:00:00',
    CycleEndTime: '2026-12-31 23:59:59',
    ExpiredTime: '',
    Status: 0,
    ...overrides,
  }
}

describe('fetchCredits: resource points are not credits (issue #427)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('excludes `point` packages from total and packages', async () => {
    const credits = await creditsFor([creditsPackage(), resourcePointsPackage()])
    // Issue #427: 15,291.82 was shown; only 291.82 is actually spendable.
    expect(credits.total).toBeCloseTo(291.82, 8)
    expect(credits.packages).toHaveLength(1)
    expect(credits.packages[0]?.packageName).toBe('体验版积分包')
  })

  it('matches CapacityUnit case-insensitively', async () => {
    const credits = await creditsFor([
      creditsPackage({ CapacityUnit: 'Credits' }),
      resourcePointsPackage({ CapacityUnit: 'POINT' }),
    ])
    expect(credits.total).toBeCloseTo(291.82, 8)
    expect(credits.packages).toHaveLength(1)
  })

  it('excludes resource_points subproducts even when the unit is missing', async () => {
    const credits = await creditsFor([
      creditsPackage(),
      resourcePointsPackage({ CapacityUnit: undefined, SubProductCode: 'sp_tcaca_cb_bonus_resource_points' }),
    ])
    expect(credits.total).toBeCloseTo(291.82, 8)
    expect(credits.packages).toHaveLength(1)
  })

  it('keeps the legacy behaviour for rows with no unit discriminator', async () => {
    // Compatibility rule from the issue: older regions / responses that
    // never carried CapacityUnit must still report their balance.
    const legacy = await creditsFor([creditsPackage({ CapacityUnit: undefined, SubProductCode: undefined })])
    expect(legacy.total).toBeCloseTo(291.82, 8)
    expect(legacy.packages).toHaveLength(1)
  })

  it('treats a whitespace-only unit as missing for legacy compatibility', async () => {
    const legacy = await creditsFor([creditsPackage({ CapacityUnit: '   ', SubProductCode: undefined })])
    expect(legacy.total).toBeCloseTo(291.82, 8)
    expect(legacy.packages).toHaveLength(1)
  })

  it('does not let one-off resource-point expiry pollute credit warning fields', async () => {
    const soon = new Date(Date.now() + 24 * 60 * 60 * 1000)
    const pad = (n: number): string => n.toString().padStart(2, '0')
    const stamp = `${soon.getFullYear()}-${pad(soon.getMonth() + 1)}-${pad(soon.getDate())} ${pad(soon.getHours())}:${pad(soon.getMinutes())}:${pad(soon.getSeconds())}`
    const credits = await creditsFor([
      creditsPackage(),
      resourcePointsPackage({ CapacityType: 1, ExpiredTime: stamp }),
    ])
    expect(credits.expiringSoon).toBe(0)
    expect(credits.nearestExpiryMs).toBeUndefined()
  })

  it('does not let monthly resource-point resets pollute credit reset warnings', async () => {
    const soon = new Date(Date.now() + 24 * 60 * 60 * 1000)
    const pad = (n: number): string => n.toString().padStart(2, '0')
    const stamp = `${soon.getFullYear()}-${pad(soon.getMonth() + 1)}-${pad(soon.getDate())} ${pad(soon.getHours())}:${pad(soon.getMinutes())}:${pad(soon.getSeconds())}`
    const credits = await creditsFor([
      creditsPackage(),
      resourcePointsPackage({ CycleEndTime: stamp }),
    ])
    expect(credits.resettingSoon).toBeUndefined()
    expect(credits.nearestResetMs).toBeUndefined()
  })
})
