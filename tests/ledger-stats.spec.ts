/**
 * Tests for the credit-ledger reductions.
 *
 * 每个断言都咬住一个具体口径，避免「测试全绿但数字算错」：
 *   - earned 是**流量**：当天新出现的包里的分 + 月度包刷新增量，不是「当前持有几个包 × 100」；
 *   - expired 与 spent 分开：包到期消失算过期，包还在但余额少了算消耗；
 *   - 汇总取最后一天的余额，不是所有天的和；
 *   - 导入按本地日去重，较旧的行不能覆盖插件自己采的较新样本。
 */
import { describe, expect, it } from 'vitest'
import { aggregateLedgers, buildRows, earnedOn, expiredOn, mergeDays, refreshOn, spentOn, summarize } from '../src/ledger-stats.ts'
import type { LedgerDay } from '../src/ledger-store.ts'
import { roundCredits, normalized } from '../src/ledger-store.ts'

/** A sample instant (2027) that every test's day sits around. */
const AT = 1_800_000_000_000
/** An expiry that has already passed relative to {@link AT}. */
const EXPIRED = 1_000_000_000_000
/** An expiry that is still in the future relative to {@link AT}. */
const FUTURE = 4_000_000_000_000

function day(partial: Partial<LedgerDay> & { day: string }): LedgerDay {
  return {
    day: partial.day,
    atMs: partial.atMs ?? AT,
    total: partial.total ?? 0,
    dailyPkgCount: partial.dailyPkgCount ?? 0,
    dailyPkgSum: partial.dailyPkgSum ?? 0,
    ...partial.mainRemain === undefined ? {} : { mainRemain: partial.mainRemain },
    ...partial.freeRemain === undefined ? {} : { freeRemain: partial.freeRemain },
    ...partial.streakDays === undefined ? {} : { streakDays: partial.streakDays },
    ...partial.expiries === undefined ? {} : { expiries: partial.expiries },
    ...partial.monthly === undefined ? {} : { monthly: partial.monthly },
  }
}

describe('earnedOn', () => {
  it('counts only the packages that did not exist yesterday', () => {
    // The bug this pins: yesterday 6 packages of 100, today 7 (one new check-in
    // package). Only the NEW package is income — the other six are older stock.
    // The old implementation counted all seven and reported 700 earned.
    const prev = day({
      day: '2026-11-24', total: 2036.28, dailyPkgCount: 6,
      expiries: [
        { remain: 1436.28, expiresAtMs: FUTURE },
        { remain: 100, expiresAtMs: FUTURE + 1 },
        { remain: 100, expiresAtMs: FUTURE + 2 },
        { remain: 100, expiresAtMs: FUTURE + 3 },
        { remain: 100, expiresAtMs: FUTURE + 4 },
        { remain: 100, expiresAtMs: FUTURE + 5 },
        { remain: 100, expiresAtMs: FUTURE + 6 },
      ],
    })
    const curr = day({
      day: '2026-11-25', total: 2136.28, dailyPkgCount: 7,
      expiries: [
        ...prev.expiries!,
        { remain: 100, expiresAtMs: FUTURE + 7 },
      ],
    })
    expect(earnedOn(curr, prev)).toBe(100)
  })

  it('reports nothing earned when a package was merely topped up', () => {
    // Same package, same expiry instant, smaller balance: this is consumption,
    // not income. The expiry instant is the package's identity.
    const prev = day({ day: '2026-11-24', total: 100, expiries: [{ remain: 100, expiresAtMs: FUTURE }] })
    const curr = day({ day: '2026-11-25', total: 60, expiries: [{ remain: 60, expiresAtMs: FUTURE }] })
    expect(earnedOn(curr, prev)).toBe(0)
  })

  it('falls back to the package-count difference for days recorded before the package list existed', () => {
    const prev = day({ day: '2026-11-23', total: 2000, dailyPkgCount: 5 })
    const curr = day({ day: '2026-11-24', total: 2100, dailyPkgCount: 6 })
    expect(earnedOn(curr, prev)).toBe(100)
  })

  it('reports nothing for the first sampled day', () => {
    expect(earnedOn(day({ day: '2026-11-24', total: 2000 }), undefined)).toBe(0)
  })

  it('counts a new package at its FULL size, not its sampled remain (PR #448)', () => {
    // The reported bug: a new 100-credit package that was already 30 spent when
    // sampled reads remain=70. Counting `remain` made it earned 70 / spent 0;
    // counting `size` is correct — earned 100, spent 30.
    const prev = day({ day: '2026-11-24', total: 0, expiries: [] })
    const curr = day({
      day: '2026-11-25', total: 70,
      expiries: [{ remain: 70, expiresAtMs: FUTURE, size: 100 }],
    })
    expect(earnedOn(curr, prev)).toBe(100)
    expect(spentOn(curr, prev)).toBe(30)
  })

  it('counts several packages sharing one expiry (no Map overwrite, PR #448)', () => {
    // Two distinct 100-credit packages with the same expiry used to collapse to
    // one entry in the old Map<expiresAtMs, …>, hiding half the earned credits.
    const prev = day({ day: '2026-11-24', total: 0, expiries: [] })
    const curr = day({
      day: '2026-11-25', total: 200,
      expiries: [
        { remain: 100, expiresAtMs: FUTURE, size: 100 },
        { remain: 100, expiresAtMs: FUTURE, size: 100 },
      ],
    })
    expect(earnedOn(curr, prev)).toBe(200)
  })

  it('values a new package at its OWN size when packages share an expiry with different sizes (PR #448 re-review)', () => {
    // Reviewer's counterexample: yesterday one 100-credit package at expiry X,
    // today TWO packages at X (100 + 200). `added × average size` reported
    // 1 × 150 = 150; the genuinely new package is worth its full 200.
    const prev = day({
      day: '2026-11-24', total: 100,
      expiries: [{ remain: 100, expiresAtMs: FUTURE, size: 100 }],
    })
    const curr = day({
      day: '2026-11-25', total: 300,
      expiries: [
        { remain: 100, expiresAtMs: FUTURE, size: 100 },
        { remain: 200, expiresAtMs: FUTURE, size: 200 },
      ],
    })
    expect(earnedOn(curr, prev)).toBe(200)
  })

  it('counts a same-count replacement whose size grew at one expiry (PR #448 re-review #2)', () => {
    // Reviewer's counterexample: yesterday ONE package of size/remain 100 at
    // expiry X, today ONE package of size/remain 200 at the SAME expiry. The
    // old `addedCount = 1 - 1 = 0` guard swallowed the replacement entirely —
    // earned 0 / spent 0. Identity is (expiry, size), so the 200-pack is new
    // and worth its full capacity.
    const prev = day({
      day: '2026-11-24', total: 100,
      expiries: [{ remain: 100, expiresAtMs: FUTURE, size: 100 }],
    })
    const curr = day({
      day: '2026-11-25', total: 200,
      expiries: [{ remain: 200, expiresAtMs: FUTURE, size: 200 }],
    })
    expect(earnedOn(curr, prev)).toBe(200)
  })

  it('counts the monthly experience pack refresh as income', () => {
    // 12-01 bug: the monthly pack has no expiresAtMs, so it is not in the
    // expiries list. Its freeRemain jumps 0 -> 500 on the 1st; missing that
    // 500 made the balance equation call it consumption and clamp to 0.
    const prev = day({ day: '2026-11-30', total: 2588.1, freeRemain: 0, expiries: [] })
    const curr = day({ day: '2026-12-01', total: 3130.63, freeRemain: 500, expiries: [] })
    expect(earnedOn(curr, prev)).toBe(500)
  })

  it('does NOT count a monthly refresh when the prior day has no freeRemain sample', () => {
    // Cannot tell "refresh" from "first observation" without a prior sample;
    // counting the whole pack would inflate a brand-new ledger.
    const prev = day({ day: '2026-11-30', total: 2588.1, expiries: [] })
    const curr = day({ day: '2026-12-01', total: 3130.63, freeRemain: 500, expiries: [] })
    expect(earnedOn(curr, prev)).toBe(0)
  })

  it('does NOT count a monthly pack that only decreased or stayed flat', () => {
    const prev = day({ day: '2026-11-30', total: 2588.1, freeRemain: 500, expiries: [] })
    const curr = day({ day: '2026-12-01', total: 2088.1, freeRemain: 0, expiries: [] })
    expect(earnedOn(curr, prev)).toBe(0)
  })
})

describe('expiredOn', () => {
  it('counts a package that vanished after its expiry passed', () => {
    const prev = day({
      day: '2026-11-24', total: 100,
      expiries: [{ remain: 100, expiresAtMs: EXPIRED }],
    })
    const curr = day({ day: '2026-11-25', total: 0, expiries: [] })
    expect(expiredOn(curr, prev)).toBe(100)
  })

  it('does NOT count a vanished package whose expiry is still in the future', () => {
    // The package disappeared but still had time left: the credits were spent,
    // not expired. This is the distinction the panel's two columns exist for.
    const prev = day({
      day: '2026-11-24', total: 100,
      expiries: [{ remain: 100, expiresAtMs: FUTURE }],
    })
    const curr = day({ day: '2026-11-25', total: 0, expiries: [] })
    expect(expiredOn(curr, prev)).toBe(0)
  })

  it('counts a package that is still listed but emptied after its expiry passed', () => {
    // The upstream keeps exhausted packages around (the monthly package appears
    // with `remain: 0`), so "still listed" does not mean "still alive".
    const prev = day({
      day: '2026-11-24', total: 100,
      expiries: [{ remain: 100, expiresAtMs: EXPIRED }],
    })
    const curr = day({
      day: '2026-11-25', total: 0,
      expiries: [{ remain: 0, expiresAtMs: EXPIRED }],
    })
    expect(expiredOn(curr, prev)).toBe(100)
  })

  it('values a vanished package at its OWN remain when a bucket holds different balances (PR #448 re-review)', () => {
    // Reviewer's counterexample: two packages at the passed expiry, 100 and 50;
    // tomorrow only the 50 one remains. `lost × average remain` reported 1 × 75;
    // the package that actually vanished held 100.
    const prev = day({
      day: '2026-11-24', total: 150,
      expiries: [
        { remain: 100, expiresAtMs: EXPIRED, size: 100 },
        { remain: 50, expiresAtMs: EXPIRED, size: 100 },
      ],
    })
    const curr = day({
      day: '2026-11-25', total: 50,
      expiries: [{ remain: 50, expiresAtMs: EXPIRED, size: 100 }],
    })
    expect(expiredOn(curr, prev)).toBe(100)
  })

  it('counts a replaced package whose size changed at the same expiry (PR #448 re-review #2)', () => {
    // The counterpart of the earned case: the old 200-pack is GONE (replaced by
    // a 100-pack at the same expiry), its expiry already passed, so it expired
    // and must be valued at its own remain. The old single-expiry bucket saw
    // count 1 → 1 and skipped the guard.
    const prev = day({
      day: '2026-12-10', total: 200,
      expiries: [{ remain: 200, expiresAtMs: EXPIRED, size: 200 }],
    })
    const curr = day({
      day: '2026-12-11', total: 100,
      expiries: [{ remain: 100, expiresAtMs: EXPIRED, size: 100 }],
    })
    expect(expiredOn(curr, prev)).toBe(200)
  })

  it('does NOT count an expired bucket that still holds a positive balance as vanished', () => {
    // Consumption after expiry but before the package is cleared still leaves
    // credits on the table; they are spent, not lost wholesale.
    const prev = day({
      day: '2026-11-24', total: 100,
      expiries: [{ remain: 100, expiresAtMs: EXPIRED, size: 100 }],
    })
    const curr = day({
      day: '2026-11-25', total: 60,
      expiries: [{ remain: 60, expiresAtMs: EXPIRED, size: 100 }],
    })
    expect(expiredOn(curr, prev)).toBe(0)
  })
})

describe('refreshOn', () => {
  it('counts a monthly pack refresh at its cycle point, not from a collapsed total', () => {
    // PR #448 re-review #3: pack A (cycle 1) refreshes 0 -> 500 while pack B
    // (cycle 2) is consumed 100 -> 70. A total-based diff sees 570 - 100 = 470,
    // losing A's real 500 gain; per-cycle records keep them separate.
    const prev = day({
      day: '2026-11-30', total: 100,
      monthly: [
        { cycleRefreshMs: 1, remain: 0, size: 500 },
        { cycleRefreshMs: 2, remain: 100, size: 100 },
      ],
    })
    const curr = day({
      day: '2026-12-01', total: 570,
      monthly: [
        { cycleRefreshMs: 3, remain: 500, size: 500 },
        { cycleRefreshMs: 2, remain: 70, size: 100 },
      ],
    })
    expect(refreshOn(curr, prev)).toBe(500)
    expect(earnedOn(curr, prev)).toBe(500)
  })

  it('does NOT inflate the first sample into a full-pack refresh', () => {
    const prev = day({ day: '2026-11-30', total: 0 })
    const curr = day({
      day: '2026-12-01', total: 500,
      monthly: [{ cycleRefreshMs: 1, remain: 500, size: 500 }],
    })
    expect(refreshOn(curr, prev)).toBe(0)
  })

  it('separates two same-cycle same-size packs by name hash (PR #448 re-review #3)', () => {
    // Reviewer's counterexample: packs A and B share cycle 1 and size 500.
    // remain [500,0] → [0,500]: A was consumed to zero, B refreshed to full.
    // Without the name hash both collapse into one bucket whose sum is 500 in
    // both days, so refresh was reported as 0. Distinct ids keep B's +500.
    const prev = day({
      day: '2026-11-30', total: 500,
      monthly: [
        { id: 'aaa111', cycleRefreshMs: 1, remain: 500, size: 500 },
        { id: 'bbb222', cycleRefreshMs: 1, remain: 0, size: 500 },
      ],
    })
    const curr = day({
      day: '2026-12-01', total: 500,
      monthly: [
        { id: 'aaa111', cycleRefreshMs: 1, remain: 0, size: 500 },
        { id: 'bbb222', cycleRefreshMs: 1, remain: 500, size: 500 },
      ],
    })
    expect(refreshOn(curr, prev)).toBe(500)
    expect(earnedOn(curr, prev)).toBe(500)
  })

  it('falls back to the freeRemain difference for files without per-package rows', () => {
    const prev = day({ day: '2026-11-30', total: 0, freeRemain: 0 })
    const curr = day({ day: '2026-12-01', total: 500, freeRemain: 500 })
    expect(refreshOn(curr, prev)).toBe(500)
  })
})

describe('spentOn', () => {
  it('reports the credits that actually left the account', () => {
    // 100 arrived (a new package), 60 were spent out of it: 100 + 100 - 40.
    const prev = day({
      day: '2026-11-24', total: 100,
      expiries: [{ remain: 100, expiresAtMs: FUTURE }],
    })
    const curr = day({
      day: '2026-11-25', total: 140,
      expiries: [
        { remain: 100, expiresAtMs: FUTURE + 1 },
        { remain: 40, expiresAtMs: FUTURE },
      ],
    })
    expect(earnedOn(curr, prev)).toBe(100)
    expect(spentOn(curr, prev)).toBe(60)
  })

  it('reports nothing spent when a package expired rather than being used', () => {
    // The balance fell by 100, but the credits went with the package.
    const prev = day({
      day: '2026-11-24', total: 100,
      expiries: [{ remain: 100, expiresAtMs: EXPIRED }],
    })
    const curr = day({ day: '2026-11-25', total: 0, expiries: [] })
    expect(spentOn(curr, prev)).toBe(0)
    expect(expiredOn(curr, prev)).toBe(100)
  })

  it('reports nothing spent for the first sampled day', () => {
    expect(spentOn(day({ day: '2026-11-24', total: 2000 }), undefined)).toBe(0)
  })

  it('reconciles the monthly refresh instead of reporting zero spend', () => {
    // 12-01 real figures: 2588.10 + 500 refresh + 100 check-in − 3130.63 = 57.47.
    // Before the fix the 500 refresh was invisible and Math.max(0, …) hid it.
    const prev = day({
      day: '2026-11-30', total: 2588.1, freeRemain: 0,
      expiries: [{ remain: 100, expiresAtMs: FUTURE }],
    })
    const curr = day({
      day: '2026-12-01', total: 3130.63, freeRemain: 500,
      expiries: [
        { remain: 100, expiresAtMs: FUTURE },
        { remain: 100, expiresAtMs: FUTURE + 1 },
      ],
    })
    expect(earnedOn(curr, prev)).toBe(600)
    expect(spentOn(curr, prev)).toBe(57.47)
  })
})

describe('buildRows + summarize', () => {
  it('computes per-day earn/spend/expire and a summary from the last day', () => {
    const days = [
      day({ day: '2026-11-23', total: 2000, dailyPkgCount: 1, streakDays: 5 }),
      day({ day: '2026-11-24', total: 1980, dailyPkgCount: 1, streakDays: 6 }),
    ]
    const rows = buildRows(days)
    expect(rows).toHaveLength(2)
    // day 1: no prior sample, so nothing can be attributed to it yet.
    expect(rows[0]!.earned).toBe(0)
    expect(rows[0]!.spent).toBe(0)
    // day 2: the package count did not change, so nothing was earned; the
    // balance fell by 20, so 20 was spent.
    expect(rows[1]!.earned).toBe(0)
    expect(rows[1]!.spent).toBe(20)
    expect(rows[1]!.expired).toBe(0)
    expect(rows[1]!.delta).toBe(-20)

    const summary = summarize(rows)
    expect(summary.days).toBe(2)
    expect(summary.earnedTotal).toBe(0)
    expect(summary.spentTotal).toBe(20)
    expect(summary.expiredTotal).toBe(0)
    expect(summary.latestTotal).toBe(1980)
    expect(summary.maxDailySpend).toBe(20)
    expect(summary.firstDay).toBe('2026-11-23')
    expect(summary.lastDay).toBe('2026-11-24')
  })

  it('returns a zeroed summary for an empty ledger', () => {
    expect(summarize([])).toEqual({
      days: 0, earnedTotal: 0, spentTotal: 0, expiredTotal: 0, latestTotal: 0, maxDailySpend: 0,
    })
  })
})

describe('mergeDays', () => {
  it('does not let an older imported row overwrite the host\'s newer sample', () => {
    const existing = [day({ day: '2026-11-24', atMs: 2000, total: 2100, dailyPkgCount: 6 })]
    const imported = [day({ day: '2026-11-24', atMs: 1000, total: 2000, dailyPkgCount: 5 })]
    const merged = mergeDays(existing, imported)
    expect(merged).toHaveLength(1)
    expect(merged[0]!.total).toBe(2100)
    expect(merged[0]!.dailyPkgCount).toBe(6)
  })

  it('adds days that the host has not sampled yet', () => {
    const existing = [day({ day: '2026-11-24', total: 2100 })]
    const imported = [day({ day: '2026-11-23', total: 2000 })]
    const merged = mergeDays(existing, imported)
    expect(merged.map(d => d.day)).toEqual(['2026-11-23', '2026-11-24'])
  })
})

describe('expiries', () => {
  it('sorts the expiry list by expiry time', () => {
    // The panel renders "the soonest expiry first", and it does not re-sort on
    // the browser side — the store guarantees the order.
    const withExpiry = day({
      day: '2026-11-25',
      total: 2136.28,
      expiries: [
        { remain: 100, expiresAtMs: 1798041858000 },
        { remain: 1436.28, expiresAtMs: 1797413289000 },
      ],
    })
    const result = normalized(withExpiry)
    expect(result.expiries!.map(e => e.expiresAtMs)).toEqual([1797413289000, 1798041858000])
    expect(result.expiries!.map(e => e.remain)).toEqual([1436.28, 100])
  })

  it('rounds credit figures to two decimals, so the panel never shows float noise', () => {
    // The upstream answers `2069.6200001400002` for what is really 2069.62
    // credits; the store normalizes at its boundary so every reader sees the
    // same number the composer readout shows.
    expect(roundCredits(2069.6200001400002)).toBe(2069.62)
    expect(roundCredits(1436.28000015)).toBe(1436.28)
    expect(roundCredits(100)).toBe(100)
    expect(roundCredits(Number.NaN)).toBe(0)
  })
})

describe('aggregateLedgers (all accounts)', () => {
  it('sums flows per account and carries each balance forward across days without a snapshot', () => {
    const a = [
      day({ day: '2026-12-29', total: 100, expiries: [{ remain: 100, expiresAtMs: FUTURE, size: 100 }] }),
      day({ day: '2026-12-30', total: 90, expiries: [{ remain: 90, expiresAtMs: FUTURE, size: 100 }] }),
    ]
    const b = [
      day({ day: '2026-12-28', total: 200 }),
      day({ day: '2026-12-30', total: 250 }),
    ]
    const agg = aggregateLedgers([a, b])
    expect(agg.rows.map(row => row.day)).toEqual(['2026-12-28', '2026-12-29', '2026-12-30'])
    expect(agg.rows[0]).toMatchObject({ day: '2026-12-28', total: 200, delta: 0 })
    // 12-29: A's first snapshot starts A's history; B's balance is carried forward.
    expect(agg.rows[1]).toMatchObject({ day: '2026-12-29', total: 300, delta: 0, earned: 0, spent: 0, expired: 0 })
    // 12-30: A spent 10, B's balance rose 50 (no expiries → earned 0, spent 0, delta +50).
    expect(agg.rows[2]).toMatchObject({ day: '2026-12-30', total: 340, delta: 40, spent: 10 })
    expect(agg.summary).toMatchObject({
      days: 3, earnedTotal: 0, spentTotal: 10, expiredTotal: 0,
      latestTotal: 340, maxDailySpend: 10, firstDay: '2026-12-28', lastDay: '2026-12-30',
    })
  })

  it('merges the expiry list from every account’s latest snapshot, sorted by expiry time', () => {
    const a = [day({ day: '2026-12-30', total: 50, expiries: [{ remain: 50, expiresAtMs: FUTURE + 2000 }] })]
    const b = [day({ day: '2026-12-29', total: 70, expiries: [{ remain: 70, expiresAtMs: FUTURE + 1000 }] })]
    const agg = aggregateLedgers([a, b])
    expect(agg.expiries.map(e => e.remain)).toEqual([70, 50])
    expect(agg.expiries.map(e => e.expiresAtMs)).toEqual([FUTURE + 1000, FUTURE + 2000])
  })

  it('returns zeroed stats when there are no account ledgers', () => {
    const agg = aggregateLedgers([])
    expect(agg.rows).toEqual([])
    expect(agg.expiries).toEqual([])
    expect(agg.summary).toEqual({
      days: 0, earnedTotal: 0, spentTotal: 0, expiredTotal: 0, latestTotal: 0, maxDailySpend: 0,
    })
  })
})
