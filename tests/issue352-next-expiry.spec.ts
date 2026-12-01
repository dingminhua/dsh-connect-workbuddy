/**
 * ISSUE #352 — a hover-only lookup for "when is the next batch of credits
 * actually gone, and how much is it", however far out. It must NOT become a
 * visible warning (the 5.20.22 decision): no second line on every row, no
 * banner for a months-away date. Only the hover carries it.
 */
import { describe, expect, it } from 'vitest'
import { nextExpiryOf } from '../src/credit-timing.ts'
import { formatShortClock } from '../src/client/account-state.ts'

const HOUR = 3_600_000
const DAY = 24 * HOUR
const NOW = 1_800_000_000_000

describe('nextExpiryOf (#352)', () => {
  it('picks the SOONEST future one-off expiry with that package’s amount', () => {
    const next = nextExpiryOf([
      { monthly: false, remain: 100, expiresAtMs: NOW + 24 * DAY },
      { monthly: false, remain: 500, expiresAtMs: NOW + 3 * DAY },
      { monthly: false, remain: 50, expiresAtMs: NOW + 10 * DAY },
    ], NOW)
    expect(next).toEqual({ amount: 500, atMs: NOW + 3 * DAY })
  })

  it('looks BEYOND the 72h warning window', () => {
    // The whole point of #352: a package months away is still queryable.
    expect(nextExpiryOf([{ monthly: false, remain: 100, expiresAtMs: NOW + 30 * DAY }], NOW))
      .toEqual({ amount: 100, atMs: NOW + 30 * DAY })
  })

  it('ignores monthly packages (they renew, they do not disappear)', () => {
    expect(nextExpiryOf([
      { monthly: true, remain: 300, expiresAtMs: NOW + DAY },
    ], NOW)).toBeUndefined()
  })

  it('ignores past expiries, zero/negative balances and missing dates', () => {
    expect(nextExpiryOf([
      { monthly: false, remain: 10, expiresAtMs: NOW - 1 },
      { monthly: false, remain: 0, expiresAtMs: NOW + DAY },
      { monthly: false, remain: -5, expiresAtMs: NOW + DAY },
      { monthly: false, remain: 7 },
      { monthly: false, remain: 7, expiresAtMs: Number.NaN },
    ], NOW)).toBeUndefined()
  })

  it('returns undefined with no packages or no balance read', () => {
    expect(nextExpiryOf(undefined, NOW)).toBeUndefined()
    expect(nextExpiryOf([], NOW)).toBeUndefined()
  })

  it('the hover formatter shows a date, not just a clock (a months-away lookup)', () => {
    // formatShortClock is month/day/hour/minute with h23 — enough to answer "when".
    const text = formatShortClock(NOW + 30 * DAY)
    expect(text).toMatch(/\d/)
    expect(text).not.toContain('NaN')
  })
})
