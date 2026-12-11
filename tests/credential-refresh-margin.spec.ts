/**
 * The credential refresh margin: `min(fixed, lifetime x 25%)`.
 *
 * Two halves that only work together. The FIXED margin is the retry window: the
 * historical five-minute default left none at all, so a single upstream hiccup
 * — or a refresh token another client had already rotated — turned a healthy
 * account permanently `credential-rejected` with no path back. The RATIO is what
 * keeps the fixed margin from swallowing a short-lived token whole: at 28 days a
 * five-day window is sensible, but on an hours-long token "within five days"
 * is always true, which would make the threshold mean "refresh on every call".
 *
 * Both are private, so these reach through a cast the way the adapter specs do.
 */
import { describe, expect, it } from 'vitest'
import { WorkBuddyCredentialStore } from '../src/auth.ts'
import type { WorkBuddyCredential } from '../src/auth.ts'

const DAY = 24 * 60 * 60 * 1000

/** A store with no filesystem: only the margin arithmetic is exercised here. */
function store(refreshMarginMs?: number): WorkBuddyCredentialStore {
  return new WorkBuddyCredentialStore({
    ...refreshMarginMs === undefined ? {} : { refreshMarginMs },
    refresh: async () => ({ accessToken: 'never' }),
  })
}

/** A credential issued `lifetimeDays` ago, expiring in `daysLeft`. */
function credential(daysLeft: number, lifetimeDays: number | undefined): WorkBuddyCredential {
  const expiresAtMs = Date.now() + daysLeft * DAY
  return {
    accessToken: 'at',
    refreshToken: 'rt',
    expiresAtMs,
    ...lifetimeDays === undefined ? {} : { lastRefreshAtMs: expiresAtMs - lifetimeDays * DAY },
    domain: 'www.codebuddy.cn',
    uid: 'uid-1',
    source: 'dsh',
    filePath: '/vault/account.json',
  }
}

function marginOf(target: WorkBuddyCredentialStore, value: WorkBuddyCredential): number {
  return (target as unknown as { refreshMarginMsFor(c: WorkBuddyCredential): number }).refreshMarginMsFor(value)
}

function needs(target: WorkBuddyCredentialStore, value: WorkBuddyCredential): boolean {
  return (target as unknown as { needsRefresh(c: WorkBuddyCredential): boolean }).needsRefresh(value)
}

describe('refreshMarginMsFor', () => {
  it('defaults to five days, not five minutes', () => {
    // The whole point of the change: the default IS the retry window. Asserting
    // the constant through the behaviour (rather than reading a private field)
    // is what makes a regression in the constructor visible.
    const s = store()
    expect(marginOf(s, credential(28, 28))).toBe(5 * DAY)
  })

  it('keeps the fixed margin on a long-lived token, so a failure has days to retry', () => {
    const s = store()
    // 28-day token: 25% is 7 days, so the 5-day cap wins.
    expect(marginOf(s, credential(28, 28))).toBe(5 * DAY)
    expect(marginOf(s, credential(6, 28))).toBe(5 * DAY)
  })

  it('shrinks to the ratio on a short-lived token, so the threshold cannot mean "always"', () => {
    const s = store()
    // 8-day token: 25% is 2 days, which is smaller than the 5-day cap.
    expect(marginOf(s, credential(9, 8))).toBe(2 * DAY)
    // 2-hour token: a five-day margin here would be larger than the whole
    // lifetime, which is exactly the degenerate case the ratio exists for.
    expect(marginOf(s, credential(3 / 24, 2 / 24))).toBeCloseTo(0.5 * 60 * 60 * 1000, -3)
  })

  it('falls back to the fixed margin when the issuance time is unknown', () => {
    const s = store()
    // Imported records and older writes carry no `lastRefreshAtMs`. Guessing a
    // lifetime there would be worse than using the honest fixed window, and the
    // one thing it must never do is produce a zero margin ("never refresh").
    expect(marginOf(s, credential(4, undefined))).toBe(5 * DAY)
    expect(needs(s, credential(4, undefined))).toBe(true)
    expect(needs(s, credential(20, undefined))).toBe(false)
  })

  it('ignores an issuance time AFTER the expiry instead of producing a negative margin', () => {
    const s = store()
    // A clock change or a hand-edited document can invert the two fields. A
    // negative margin would make `Date.now() + margin >= expiresAt` answer
    // "no refresh needed" for an already-expired token.
    expect(marginOf(s, credential(5, -3))).toBe(5 * DAY)
  })

  it('still reports an already-expired credential as needing a refresh', () => {
    // `expiresAtMs <= 0` is the "unknown expiry" sentinel and short-circuits true
    // before any arithmetic, which is the pre-existing behaviour and must stay.
    expect(needs(store(), { accessToken: 'at', refreshToken: 'rt', expiresAtMs: 0, domain: '', uid: 'u', source: 'dsh', filePath: '/vault/account.json' })).toBe(true)
  })

  it('honours an explicit margin override', () => {
    // The option exists for tests and for a future config field; a caller that
    // passes one must not be quietly overruled by the new default.
    expect(marginOf(store(DAY), credential(28, 28))).toBe(DAY)
  })
})
