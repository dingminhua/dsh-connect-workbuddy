/**
 * Issue #346: a monthly cycle reset is a DEADLINE, and the surfaces that warn
 * about lapsing credit must say so.
 *
 * ## The disagreement this pins
 *
 * #344 taught the pool to RANK by a monthly reset: an account whose unspent
 * monthly allowance is about to be erased is promoted, because those points are
 * worth zero an instant later. That change touched the ranking only. The three
 * surfaces that WARN (the pool row, the composer's account row, the card's
 * banner) all keyed off `expiringSoon`, which the billing read defines as
 * one-off packages expiring within three days — monthly packages are renewed,
 * not expired, so they contributed nothing to it.
 *
 * The visible result: the table put an account first BECAUSE 312 points would be
 * erased at tonight's reset, and that same row said nothing was lapsing. One
 * screen, two accounts of the same fact.
 *
 * ## What is asserted here
 *
 * - `resettingSoon` / `nearestResetMs` are computed from the real billing
 *   response, using the SAME window and guards as the ranking (one shared rule).
 * - `expiringSoon` keeps its one-off-only meaning. It is deliberately NOT
 *   summed at the source: the ranking re-evaluates the window against its own
 *   clock at selection time, and several existing tests pin the one-off
 *   meaning. Collapsing them would make a warning and a promotion describe
 *   different credit.
 * - The row and the banner print the SUM, key off a real amount (never a bare
 *   date), and stay silent when the balance was never read.
 *
 * ## The pinned reverse
 *
 * `tests/pool-e2e.spec.ts` contains a case titled "… for routing without
 * showing it as expiry", which asserted that a monthly reset must NOT surface
 * as a warning. That was #344's explicit boundary. #346 reverses it, so that
 * case now asserts the opposite — see the note there.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { monthlyAtRiskOf } from '../src/credit-timing.ts'
import { rankPool } from '../src/account-pool.ts'
import { lapsingOf } from '../src/client/credit-lapse.ts'
import { WorkBuddyUpstreamClient } from '../src/upstream.ts'
import type { WorkBuddyCredential } from '../src/auth.ts'

const HOUR = 3_600_000
const DAY = 24 * HOUR

function credential(): WorkBuddyCredential {
  return {
    accessToken: 'at',
    refreshToken: 'rt',
    expiresAtMs: 0,
    domain: 'www.codebuddy.cn',
    uid: 'u',
    source: 'desktop',
    filePath: '/tmp/workbuddy-desktop.info',
  }
}

/** The upstream's own wire format: `yyyy-MM-dd HH:mm:ss` on the machine's clock. */
function stamp(ms: number): string {
  const date = new Date(ms)
  const pad = (n: number): string => n.toString().padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + ` ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/** A monthly resource (CapacityType 4): renews every cycle, never expires. */
function cnMonthly(cycleEndMs: number, remain: number): Record<string, unknown> {
  return {
    CapacityType: 4,
    PackageName: 'CodeBuddy个人体验版',
    CapacityRemain: 500,
    CapacitySize: 500,
    CycleCapacityRemain: remain,
    CycleCapacityRemainPrecise: remain.toString(),
    CycleCapacitySize: 500,
    CycleEndTime: stamp(cycleEndMs),
  }
}

/** A one-off gift (CapacityType 1): drains to zero and then vanishes. */
function gift(expiresAtMs: number, remain: number): Record<string, unknown> {
  return {
    CapacityType: 1,
    PackageName: 'CodeBuddy个人版国内运营裂变包',
    CapacityRemain: remain,
    CapacitySize: remain,
    CycleCapacityRemain: remain,
    CycleCapacityRemainPrecise: remain.toString(),
    CycleCapacitySize: remain,
    ExpiredTime: stamp(expiresAtMs),
    CycleEndTime: stamp(expiresAtMs),
  }
}

async function creditsFor(
  accounts: readonly Record<string, unknown>[],
  options: NonNullable<ConstructorParameters<typeof WorkBuddyUpstreamClient>[2]> = {},
) {
  vi.stubGlobal('fetch', async () => ({
    ok: true,
    status: 200,
    json: async () => ({ code: 0, msg: 'OK', data: { Response: { Data: { Accounts: accounts } } } }),
    text: async () => JSON.stringify({ code: 0, msg: 'OK', data: { Response: { Data: { Accounts: accounts } } } }),
  }) as unknown as Response)
  return new WorkBuddyUpstreamClient(undefined, {}, options).fetchCredits(credential())
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('a monthly reset inside the window is a lapsing amount (issue #346)', () => {
  it('reports the unspent cycle balance a reset will erase', async () => {
    // The reported shape: 312 points of monthly allowance left, reset in six
    // hours, plus a gift that expires a month out. Before this fix the account
    // carried `expiringSoon: 0` and was told nothing was lapsing, while the
    // pool ranked it first for exactly those 312 points.
    const credits = await creditsFor([
      cnMonthly(Date.now() + 6 * HOUR, 312),
      gift(Date.now() + 30 * DAY, 100),
    ])
    expect(credits.expiringSoon, 'one-off half stays one-off only').toBe(0)
    expect(credits.resettingSoon).toBeCloseTo(312, 6)
    expect(credits.nearestResetMs).toBeGreaterThan(Date.now())
  })

  it('adds both halves on the surface, without merging them at the source', async () => {
    const credits = await creditsFor([
      cnMonthly(Date.now() + 6 * HOUR, 312),
      gift(Date.now() + DAY, 40),
    ])
    expect(credits.expiringSoon).toBeCloseTo(40, 6)
    expect(credits.resettingSoon).toBeCloseTo(312, 6)
    // What the row and the banner print: the amount actually at stake.
    const lapse = lapsingOf(credits.total, credits)
    expect(lapse?.amount).toBeCloseTo(352, 6)
    expect(lapse?.monthly).toBeCloseTo(312, 6)
    // The hover names the SOONEST of the two deadlines. Here that is the RESET
    // (6 hours out), not the gift (a day out) — so an implementation that just
    // reused `nearestExpiryMs` would name the later date and be wrong.
    expect(lapse?.earliestMs).toBe(credits.nearestResetMs)
    expect(lapse?.earliestMs).toBeLessThan(credits.nearestExpiryMs as number)
  })

  it('stays absent when nothing monthly is about to be erased', async () => {
    // A reset two weeks out is not a loss worth warning about, and a bare date
    // must never become one.
    const credits = await creditsFor([cnMonthly(Date.now() + 14 * DAY, 400)])
    expect(credits.resettingSoon).toBeUndefined()
    expect(credits.nearestResetMs).toBeUndefined()
    expect(lapsingOf(credits.total, credits), 'a healthy account says nothing').toBeUndefined()
  })

  it('ignores a spent cycle, an unreadable reset point, and a reset already past', async () => {
    const spent = await creditsFor([cnMonthly(Date.now() + HOUR, 0)])
    expect(spent.resettingSoon, 'nothing left to lose').toBeUndefined()

    // No `CycleEndTime`: the row still counts toward the balance, but there is
    // no deadline to compare, so it must not invent one.
    const unknown = cnMonthly(Date.now() + HOUR, 300)
    delete unknown['CycleEndTime']
    expect((await creditsFor([unknown])).resettingSoon).toBeUndefined()

    // A reset that already happened belongs to a cycle that is gone; the next
    // read carries the new one.
    expect((await creditsFor([cnMonthly(Date.now() - HOUR, 300)])).resettingSoon).toBeUndefined()
  })
})

describe('one shared window rule for ranking and warnings', () => {
  const NOW = 1_800_000_000_000
  // The package shape carries `refreshAtMs` as an OPTIONAL property under
  // `exactOptionalPropertyTypes`, so a helper that forwards `undefined`
  // explicitly must spread it away rather than pass it on.
  const monthly = (remain: number, refreshAtMs?: number) => ({
    monthly: true,
    remain,
    ...refreshAtMs === undefined ? {} : { refreshAtMs },
  })

  it('includes the boundary instant and nothing beyond it', () => {
    // The ranking uses this same function, so the exact boundary only has to be
    // right once — but it has to be right, because "about to be lost" decided a
    // few milliseconds differently in two places is the bug being fixed.
    expect(monthlyAtRiskOf([monthly(100, NOW + 72 * HOUR)], NOW).amount).toBe(100)
    expect(monthlyAtRiskOf([monthly(100, NOW + 72 * HOUR + 1)], NOW).amount).toBe(0)
  })

  it('takes the earliest reset across packages and sums their balances', () => {
    const at = monthlyAtRiskOf(
      [monthly(150, NOW + 2 * HOUR), monthly(100, NOW + HOUR)],
      NOW,
    )
    expect(at.amount).toBe(250)
    expect(at.earliestMs).toBe(NOW + HOUR)
  })

  it.each([
    ['a non-monthly package', { monthly: false, remain: 100, refreshAtMs: NOW + HOUR }],
    ['a zero balance', monthly(0, NOW + HOUR)],
    ['a missing reset point', monthly(100)],
    ['a non-finite reset point', monthly(100, Number.NaN)],
    ['a reset in the past', monthly(100, NOW - 1)],
  ])('ignores %s', (_reason, pack) => {
    expect(monthlyAtRiskOf([pack], NOW).amount).toBe(0)
  })

  it('treats an absent package list as nothing at risk', () => {
    expect(monthlyAtRiskOf(undefined, NOW).amount).toBe(0)
  })

  it('excludes enterprise accounts, matching the ranking’s guard (#346)', () => {
    // The enterprise billing branch emits a `monthly: true` package with a
    // cycleResetTime. A renewal is not a personal allowance being erased, so
    // the warning must stay silent for enterprise members — the ranking side
    // already skips them via `member.account.enterprise !== true`.
    expect(monthlyAtRiskOf([monthly(500, NOW + HOUR)], NOW, true).amount).toBe(0)
    // The same package in a personal account still warns.
    expect(monthlyAtRiskOf([monthly(500, NOW + HOUR)], NOW, false).amount).toBe(500)
  })

  it('accepts an explicit window and leaves the default at 72 hours', () => {
    const inFourDays = [monthly(100, NOW + 4 * DAY)]
    expect(monthlyAtRiskOf(inFourDays, NOW).amount).toBe(0)
    expect(monthlyAtRiskOf(inFourDays, NOW, false, 5 * DAY).amount).toBe(100)
    expect(monthlyAtRiskOf(inFourDays, NOW, false, 5 * DAY).earliestMs).toBe(NOW + 4 * DAY)

    // The ranking forwards the configured window (sixth argument) to the same rule.
    const members = [
      { account: { id: 'resetting', accountName: 'resetting', credentialOwner: 'plugin' as const }, credits: { total: 1_000, expiringSoon: 0, packages: inFourDays } },
      { account: { id: 'rich', accountName: 'rich', credentialOwner: 'plugin' as const }, credits: { total: 5_000, expiringSoon: 0 } },
    ]
    expect(rankPool(members, NOW).map(row => row.account.id)).toEqual(['rich', 'resetting'])
    expect(rankPool(members, NOW, undefined, undefined, 0, 5).map(row => row.account.id)).toEqual(['resetting', 'rich'])
  })

  it('reads one-off and monthly credits with the injected window; the default stays at 72 hours', async () => {
    const accounts = [
      gift(Date.now() + 5 * DAY, 30),
      cnMonthly(Date.now() + 4 * DAY, 200),
    ]
    const defaulted = await creditsFor(accounts)
    expect(defaulted.expiringSoon).toBe(0)
    expect(defaulted.resettingSoon).toBeUndefined()
    const widened = await creditsFor(accounts, { expiringSoonWindowMsOf: () => 7 * DAY })
    expect(widened.expiringSoon).toBeCloseTo(30, 6)
    expect(widened.resettingSoon).toBeCloseTo(200, 6)
    expect(widened.nearestResetMs).toBeGreaterThan(Date.now())
  })
})

describe('the lapsing rule all three surfaces share', () => {
  it('says nothing when the balance was never read', () => {
    // "0 lapsing" is a measurement. An unread account must keep rendering "—"
    // rather than asserting the user's credits are safe.
    expect(lapsingOf(undefined, { expiringSoon: 0, resettingSoon: 0 })).toBeUndefined()
    expect(lapsingOf(undefined, { expiringSoon: 143, resettingSoon: 200 })).toBeUndefined()
  })

  it('says nothing on a date alone', () => {
    // The 5.20.22 regression: `nearestExpiryMs` is present on accounts with
    // nothing lapsing, and a warning keyed off it announces a loss that costs
    // the user nothing.
    const deadline = Date.now() + 60 * DAY
    expect(lapsingOf(1875, { expiringSoon: 0, nearestExpiryMs: deadline })).toBeUndefined()
    expect(lapsingOf(1875, { resettingSoon: 0, nearestResetMs: deadline })).toBeUndefined()
  })

  it('does not let a monthly-only lapse be mistaken for an expiry', () => {
    // The split the hover needs: this account has NOTHING expiring, so naming
    // an "expiry" would be the wrong fact even though the action is the same.
    const resetAt = Date.now() + HOUR
    const lapse = lapsingOf(900, { expiringSoon: 0, resettingSoon: 300, nearestResetMs: resetAt })
    expect(lapse).toMatchObject({ amount: 300, monthly: 300, earliestMs: resetAt })
  })
})
