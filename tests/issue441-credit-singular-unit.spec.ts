/**
 * Issue #441: the international gateway spells the credit unit in the
 * singular ("credit"), so 5.40.2's credits-only filter dropped every
 * Bonus Pack row and left only the exhausted Free Plan Subscription row.
 * The card showed 0 on three funded accounts.
 *
 * #427's rule is "credit units, not cloud-service resource points". The
 * resource-point ledger uses `point` (or `resource_points` in its
 * SubProductCode); `credit` and `credits` are the same model-credit unit.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkBuddyUpstreamClient } from '../src/upstream.ts'
import type { WorkBuddyCredential } from '../src/auth.ts'

function credential(): WorkBuddyCredential {
  return {
    accessToken: 'at',
    refreshToken: 'rt',
    expiresAtMs: 0,
    domain: 'www.workbuddy.ai',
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

/** International Free Plan row: plural unit, monthly, already spent this cycle. */
function freePlanPackage(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    CapacityType: 4,
    PackageName: 'Free Plan Subscription',
    CapacityUnit: 'credits',
    CapacityRemain: 100,
    CapacitySize: 100,
    CapacityRemainPrecise: '100',
    CycleCapacityRemain: 0,
    CycleCapacitySize: 100,
    CycleCapacityRemainPrecise: '0',
    CycleCapacitySizePrecise: '100',
    CycleEndTime: '2126-12-31 23:59:59',
    ExpiredTime: '',
    Status: 0,
    ...overrides,
  }
}

/** International Bonus Pack row: singular unit, one-off capacity. */
function bonusPackPackage(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    CapacityType: 1,
    PackageName: 'Bonus Pack',
    CapacityUnit: 'credit',
    SubProductCode: 'sp_tcaca_codebuddyide_bonus_pack',
    CapacityRemain: 25,
    CapacitySize: 30,
    CapacityRemainPrecise: '25.84',
    CycleCapacityRemain: 25,
    CycleCapacitySize: 30,
    CycleCapacityRemainPrecise: '25.84',
    CycleCapacitySizePrecise: '30',
    CycleEndTime: '2126-01-12 01:11:30',
    ExpiredTime: '',
    Status: 0,
    ...overrides,
  }
}

describe('fetchCredits: singular "credit" unit on the international gateway (issue #441)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('counts a Bonus Pack row whose CapacityUnit is "credit"', async () => {
    const credits = await creditsFor([freePlanPackage(), bonusPackPackage()])
    expect(credits.total).toBeCloseTo(25.84, 8)
    expect(credits.packages.map(p => p.packageName)).toEqual(['Free Plan Subscription', 'Bonus Pack'])
  })

  it('sums several singular-unit Bonus Packs alongside a plural-unit row', async () => {
    const credits = await creditsFor([
      bonusPackPackage({ CycleCapacityRemainPrecise: '25.84' }),
      bonusPackPackage({ CycleCapacityRemainPrecise: '30' }),
      freePlanPackage(),
    ])
    expect(credits.total).toBeCloseTo(55.84, 8)
    expect(credits.packages).toHaveLength(3)
  })

  it('matches the singular unit case-insensitively and with surrounding whitespace', async () => {
    const credits = await creditsFor([bonusPackPackage({ CapacityUnit: ' Credit ' })])
    expect(credits.total).toBeCloseTo(25.84, 8)
    expect(credits.packages).toHaveLength(1)
  })

  it('still excludes point resource packages beside singular-unit credits', async () => {
    const credits = await creditsFor([
      bonusPackPackage(),
      bonusPackPackage({
        PackageName: 'resource points',
        CapacityUnit: 'point',
        SubProductCode: 'sp_tcaca_cb_bonus_resource_points',
        CycleCapacityRemainPrecise: '15000',
        CapacityRemainPrecise: '15000',
      }),
    ])
    expect(credits.total).toBeCloseTo(25.84, 8)
    expect(credits.packages).toHaveLength(1)
  })
})
