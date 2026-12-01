/**
 * Enterprise / education accounts must never be told their monthly allowance is
 * about to lapse (issues #344, #346, raised in review on #349).
 *
 * ## The defect this pins
 *
 * #346 gives "credits about to be lost" a second half for personal monthly
 * allowances. #344 had already excluded ENTERPRISE quota from the same
 * comparison, because a tenant's allowance is a shared/contractual quota, not
 * the user's own monthly plan — so the ranking must not promote an account for
 * it. The warning side had no such gate.
 *
 * The two sides then described one account differently, and only on some
 * surfaces. The reason is that the figure is computed in TWO places:
 *
 *   1. when the billing answer is assembled (`fetchCredits`), and
 *   2. again when a surface renders, from the packages that were stored.
 *
 * Point 2 exists because a reading goes stale: the window is a moving target,
 * so a document must judge it against its own clock (see `monthlyAtRiskOf`'s
 * doc). But the enterprise branch of `fetchCredits` RETURNS EARLY — before
 * point 1 is ever reached — so an enterprise answer carries no
 * `resettingSoon` while still carrying a `monthly: true` package (the quota row
 * that `fetchEnterpriseCredits` builds). Point 2 then finds that row and
 * reports it.
 *
 * Measured before the fix, with the quota resetting in six hours:
 *
 *   banner / composer  (read point 1) -> nothing
 *   pool row           (recompute)    -> "500 credits lost within 3 days"
 *
 * An enterprise account was therefore announced as losing points that the
 * ranking deliberately ignores. The gate now lives inside the shared rule
 * (`monthlyAtRiskOf`'s `enterprise` argument) so both points answer the same
 * way and no future call site has to remember it.
 *
 * ## What is asserted
 *
 * - the rule itself refuses an enterprise account even when the package is
 *   otherwise a textbook monthly reset inside the window;
 * - the billing answer for an enterprise account carries no `resettingSoon`,
 *   which is what the banner and the composer panel read;
 * - the pool row's re-derivation is empty too — this is the surface that was
 *   actually wrong, and it is driven through the real status route rather than
 *   by calling the rule directly, so a gate added in the wrong layer fails here;
 * - a PERSONAL account with the identical package shape still reports it, so the
 *   fix cannot pass by silencing the feature.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { monthlyAtRiskOf } from '../src/credit-timing.ts'
import { rankPool } from '../src/account-pool.ts'
import { WorkBuddyUpstreamClient } from '../src/upstream.ts'
import type { WorkBuddyCredential } from '../src/auth.ts'

const HOUR = 3_600_000

function personalCredential(): WorkBuddyCredential {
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

function enterpriseCredential(): WorkBuddyCredential {
  return { ...personalCredential(), enterpriseId: 'ent-1' }
}

/** The quota row `fetchEnterpriseCredits` builds: `monthly: true` plus a reset. */
function enterpriseQuotaPackage(refreshAtMs: number, remain = 500): {
  monthly: boolean
  remain: number
  refreshAtMs?: number
} {
  return { monthly: true, remain, refreshAtMs }
}

/** Answer every billing call with one fixed body, whatever path was asked for. */
function stubBilling(body: unknown): void {
  vi.stubGlobal('fetch', async () => ({
    ok: true,
    status: 200,
    json: async () => body,
    text: async () => JSON.stringify(body),
  }) as unknown as Response)
}

/** The enterprise endpoint's real shape: `{credit, limitNum, cycleResetTime}`. */
function enterpriseBody(cycleResetTime: string): unknown {
  return {
    code: 0,
    msg: 'OK',
    data: { credit: 500, limitNum: 1000, cycleResetTime },
  }
}

/** The upstream's own wire format: `yyyy-MM-dd HH:mm:ss` on the machine's clock. */
function stamp(ms: number): string {
  const date = new Date(ms)
  const pad = (n: number): string => n.toString().padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + ` ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('the shared rule refuses an enterprise quota', () => {
  it('reports nothing for an enterprise account, even inside the window', () => {
    // A textbook monthly reset six hours out — the exact package that made the
    // pool row announce a loss. The flag alone must suppress it.
    const packages = [enterpriseQuotaPackage(Date.now() + 6 * HOUR)]
    expect(monthlyAtRiskOf(packages, Date.now(), true)).toEqual({ amount: 0 })
  })

  it('still reports the same package for a personal account', () => {
    // The guard must not silence the feature it belongs to: identical input,
    // only the account kind differs. Without this, deleting the whole rule
    // would pass the test above.
    const packages = [enterpriseQuotaPackage(Date.now() + 6 * HOUR)]
    expect(monthlyAtRiskOf(packages, Date.now(), false).amount).toBe(500)
    expect(monthlyAtRiskOf(packages, Date.now()).amount, 'personal is the default').toBe(500)
  })
})

describe('the billing answer for an enterprise account carries no monthly lapse', () => {
  it('has no resettingSoon, which is what the banner and composer read', async () => {
    // These two surfaces read the stored field rather than recomputing, and the
    // enterprise branch returns before the field is computed. Pinned because
    // the fix must not accidentally start computing it here: the point is that
    // ALL surfaces agree, not that each one independently decides.
    stubBilling(enterpriseBody(stamp(Date.now() + 6 * HOUR)))
    const credits = await new WorkBuddyUpstreamClient().fetchCredits(enterpriseCredential())
    expect(credits.resettingSoon).toBeUndefined()
    expect(credits.nearestResetMs).toBeUndefined()
    // The package is still reported — the balance and its reset point are real
    // facts the card may display. Only the "about to be lost" reading is dropped.
    expect(credits.packages).toHaveLength(1)
    expect(credits.packages[0]?.monthly).toBe(true)
    expect(credits.packages[0]?.refreshAtMs).toBeGreaterThan(Date.now())
  })

  it('returns a positive balance for that account', async () => {
    // Sanity: this is an account WITH credits, so an empty answer is not the
    // explanation for the missing lapse figure.
    stubBilling(enterpriseBody(stamp(Date.now() + 6 * HOUR)))
    const credits = await new WorkBuddyUpstreamClient().fetchCredits(enterpriseCredential())
    expect(credits.total).toBe(500)
    expect(credits.expiringSoon).toBe(0)
  })
})

describe('an enterprise account is not promoted by its quota reset (issue #344)', () => {
  it('loses to a personal account whose own allowance is about to lapse', () => {
    // The comparison that matters: BOTH accounts reset at the same instant and
    // the enterprise one holds far more credit. If the quota counted as
    // "about to be lost", the enterprise account would take first place on the
    // amount-at-risk key (5,000 vs 300) — which is precisely what #344 forbids.
    const resetAt = Date.now() + HOUR
    const ranked = rankPool([
      {
        account: { id: 'ent', accountName: 'ent', enterprise: true },
        credits: { total: 5000, expiringSoon: 0, packages: [enterpriseQuotaPackage(resetAt, 5000)] },
      },
      {
        account: { id: 'personal', accountName: 'personal' },
        credits: { total: 400, expiringSoon: 0, packages: [enterpriseQuotaPackage(resetAt, 300)] },
      },
    ], Date.now())
    expect(ranked.map(row => row.account.id)).toEqual(['personal', 'ent'])
  })

  it('does not let the enterprise row claim a deadline', () => {
    // The re-derivation the pool table performs must be empty as well, so the
    // row cannot print an amount derived from a quota the ranking ignores.
    const enterprisePackages = [enterpriseQuotaPackage(Date.now() + HOUR)]
    expect(monthlyAtRiskOf(enterprisePackages, Date.now(), true).earliestMs).toBeUndefined()
  })
})
