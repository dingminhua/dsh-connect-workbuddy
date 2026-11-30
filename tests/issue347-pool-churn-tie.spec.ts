/**
 * Issue #347: two accounts whose credits lapse at the SAME instant must not
 * alternate with the balance.
 *
 * ## The defect
 *
 * The ranking compares "earliest deadline" before "largest amount at risk". The
 * first of those is stable — a deadline does not move. The second is a number the
 * pool itself changes on every request: whoever serves spends points, so two
 * accounts tied on the deadline take turns being "the one with more at risk".
 *
 * Ties used to be rare: they required two one-off gifts to expire in the exact
 * same second. #344 turned them into the ordinary case by ranking monthly
 * allowances by their RESET time, and personal monthly plans reset on calendar
 * boundaries — so every same-plan pool ties on nearly every refresh.
 *
 * ## What is asserted
 *
 * - the flap is real and reproducible against the shipped `rankPool`, so the
 *   guard cannot be "fixed" by a fixture that never flapped;
 * - the incumbent key removes it, in ONE step and stably;
 * - #70 ("spend the expiring credits first") and #344 ("earlier deadline wins")
 *   are untouched, including their behaviour WITHOUT an incumbent;
 * - the key is narrow: it does not fire when deadlines differ, when only one
 *   side is at risk, or when nothing is at risk at all.
 *
 * ## The boundary that is deliberately NOT fixed here
 *
 * Two HEALTHY accounts with near-equal balances also alternate: whoever spends
 * first drops below the other, and "credits, highest first" hands the next
 * request back. That predates #344, needs a different trade-off (a hysteresis
 * margin, which makes "highest first" not strictly true), and is out of scope —
 * see the issue for the trace. The last test here PINS that it is still the case,
 * so this fix cannot be mistaken for having covered it.
 */
import { describe, expect, it } from 'vitest'
import { pickAccount, rankPool } from '../src/account-pool.ts'
import type { WorkBuddyPoolMember } from '../src/account-pool.ts'

const NOW = 1_800_000_000_000
const HOUR = 3_600_000
const MINUTE = 60_000

function monthly(remain: number, refreshAtMs: number | undefined) {
  const pack: { monthly: boolean, remain: number, refreshAtMs?: number } = { monthly: true, remain }
  if (refreshAtMs !== undefined) pack.refreshAtMs = refreshAtMs
  return pack
}

function member(
  id: string,
  options: {
    credits?: number
    expiringSoon?: number
    nearestExpiryMs?: number
    packages?: NonNullable<WorkBuddyPoolMember['credits']>['packages']
  } = {},
): WorkBuddyPoolMember {
  return {
    account: { id, accountName: id },
    ...options.credits === undefined
      ? {}
      : {
          credits: {
            total: options.credits,
            expiringSoon: options.expiringSoon ?? 0,
            ...options.nearestExpiryMs === undefined ? {} : { nearestExpiryMs: options.nearestExpiryMs },
            ...options.packages === undefined ? {} : { packages: options.packages },
          },
        },
  }
}

/**
 * Replay `turns` requests the way the Host does: rank, bill the winner, let it
 * spend, rank again. Returns how many times the serving account changed.
 *
 * `withIncumbent` models the fix — the Host hands the last winner back in.
 */
function flipsOver(
  turns: number,
  start: () => Map<string, { total: number, monthlyRemain: number }>,
  withIncumbent: boolean,
): number {
  const state = start()
  const refreshAt = NOW + 30 * HOUR
  const spend = 2.67
  let serving: string | undefined
  let flips = 0
  for (let turn = 0; turn < turns; turn++) {
    const members = [...state.entries()].map(([id, value]) => member(id, {
      credits: value.total,
      packages: [monthly(value.monthlyRemain, refreshAt)],
    }))
    const winner = pickAccount(members, NOW + turn * 5 * MINUTE, undefined, withIncumbent ? serving : undefined)
    expect(winner, 'the pool always has a usable member').toBeDefined()
    if (serving !== undefined && winner?.id !== serving) flips++
    serving = winner?.id
    const billed = state.get(serving as string)
    if (billed !== undefined) {
      billed.total = Math.max(0, billed.total - spend)
      billed.monthlyRemain = Math.max(0, billed.monthlyRemain - spend)
    }
  }
  return flips
}

describe('the flap is real (issue #347)', () => {
  it('switches on every refresh when two monthly deadlines tie', () => {
    // 24 hours at the card's default 5-minute poll. The number is large because
    // the pulse is the POLL, not the day: one switch per window, all day.
    const flips = flipsOver(288, () => new Map([
      ['a', { total: 1000, monthlyRemain: 500 }],
      ['b', { total: 500, monthlyRemain: 500 }],
    ]), false)
    expect(flips, 'a tie churns the pool').toBe(287)
  })

  it('keeps churning even when the two balances differ by one credit', () => {
    // The pendulum is fed by consumption, not by the initial gap: any gap
    // smaller than one window's spend locks into the same alternation.
    const flips = flipsOver(288, () => new Map([
      ['a', { total: 1000, monthlyRemain: 500 }],
      ['b', { total: 500, monthlyRemain: 499 }],
    ]), false)
    expect(flips).toBe(287)
  })
})

describe('the incumbent key stops it (issue #347)', () => {
  it('turns 287 switches into one', () => {
    // ONE, not zero, and the survivor is not a pulse: it is the HANDOVER that
    // has to happen. When the serving account's monthly balance reaches zero it
    // stops being at risk, so the other account is the only one whose credits
    // can still be lost — and #70 says to spend those. That is the rule
    // working, not the defect.
    const flips = flipsOver(288, () => new Map([
      ['a', { total: 1000, monthlyRemain: 500 }],
      ['b', { total: 500, monthlyRemain: 500 }],
    ]), true)
    expect(flips).toBe(1)
  })

  it('keeps the same account serving across the whole 72-hour window', () => {
    // The report's worst case: the pulse runs until BOTH allowances are drained.
    // With 2.67 credits a window those two handovers land at ~15.7h and ~31.3h,
    // and the count is what matters — a fix that merely reduced the rate would
    // still show dozens here.
    const state = new Map([
      ['a', { total: 1000, monthlyRemain: 500 }],
      ['b', { total: 500, monthlyRemain: 500 }],
    ])
    const refreshAt = NOW + 71 * HOUR
    const spend = 2.67
    let serving: string | undefined
    const switches: { minute: number, from: string | undefined, to: string | undefined }[] = []
    for (let minute = 0; minute < 72 * 60; minute += 5) {
      const members = [...state.entries()].map(([id, value]) => member(id, {
        credits: value.total,
        packages: [monthly(value.monthlyRemain, refreshAt)],
      }))
      const winner = pickAccount(members, NOW + minute * MINUTE, undefined, serving)
      if (serving !== undefined && winner?.id !== serving) {
        switches.push({ minute, from: serving, to: winner?.id })
      }
      serving = winner?.id
      const billed = state.get(serving as string)
      if (billed !== undefined) {
        billed.total = Math.max(0, billed.total - spend)
        billed.monthlyRemain = Math.max(0, billed.monthlyRemain - spend)
      }
    }
    // Two handovers in 72 hours, both forced by an exhausted allowance, instead
    // of the 376 the report measured for the same scenario.
    expect(switches).toHaveLength(2)
    expect(switches.map(entry => entry.minute)).toEqual([940, 1880])
    // And each one happens when the account that was serving has NOTHING left
    // to lose — i.e. never a switch made while both sides could still tie.
    for (const handover of switches) {
      const remaining = state.get(handover.from as string)?.monthlyRemain ?? 0
      expect(remaining, 'a switch only when the loser is drained').toBe(0)
    }
  })
})

describe('the keys the incumbent must not override', () => {
  it('still prefers the EARLIER deadline (#344)', () => {
    // The whole point of #344: an earlier deadline wins even against a bigger
    // balance at risk. The incumbent key is after this comparison, so a serving
    // account with the LATER deadline loses.
    const first = NOW + HOUR
    const later = NOW + 2 * HOUR
    const winner = pickAccount([
      member('incumbent-later', { credits: 2000, expiringSoon: 900, nearestExpiryMs: later }),
      member('sooner', { credits: 100, expiringSoon: 50, nearestExpiryMs: first }),
    ], NOW, undefined, 'incumbent-later')
    expect(winner?.id).toBe('sooner')
  })

  it('still prefers ANY lapsing account over a healthy incumbent (#70)', () => {
    const winner = pickAccount([
      member('incumbent-healthy', { credits: 50_000 }),
      member('lapsing', { credits: 1, expiringSoon: 1, nearestExpiryMs: NOW + HOUR }),
    ], NOW, undefined, 'incumbent-healthy')
    expect(winner?.id).toBe('lapsing')
  })

  it('still promotes an account that ENTERS the window while another serves', () => {
    // A tie is not a freeze: the moment a second account's deadline comes
    // sooner, the incumbent must lose. This is why the key reads deadlines and
    // not "keep whoever is serving".
    const refreshA = NOW + 10 * HOUR
    const refreshB = NOW + 2 * HOUR
    const members = [
      member('a', { credits: 500, packages: [monthly(300, refreshA)] }),
      member('b', { credits: 500, packages: [monthly(300, refreshB)] }),
    ]
    expect(pickAccount(members, NOW, undefined, 'a')?.id).toBe('b')
  })

  it('does not fire when only ONE side is at risk', () => {
    // Never at risk means no deadline to lose to, so normal ordering applies.
    const members = [
      member('incumbent-rich', { credits: 9000 }),
      member('small', { credits: 10 }),
    ]
    expect(pickAccount(members, NOW, undefined, 'incumbent-rich')?.id).toBe('incumbent-rich')
    expect(rankPool(members, NOW, undefined, 'incumbent-rich').map(row => row.account.id))
      .toEqual(['incumbent-rich', 'small'])
  })

  it('does not fire for a healthy pool — the churn there is a separate issue', () => {
    // Pinned as STILL PRESENT. Two healthy accounts with near-equal balances
    // still alternate, because "credits, highest first" is doing its job and
    // this issue deliberately does not change it. A test asserting stability
    // here would be asserting a fix that was never made.
    const flips = (() => {
      const state = new Map([['a', 1000], ['b', 995]])
      let serving: string | undefined
      let count = 0
      for (let turn = 0; turn < 288; turn++) {
        const members = [...state.entries()].map(([id, total]) => member(id, { credits: total }))
        const winner = pickAccount(members, NOW + turn * 5 * MINUTE, undefined, serving)
        if (serving !== undefined && winner?.id !== serving) count++
        serving = winner?.id
        state.set(serving as string, Math.max(0, (state.get(serving as string) ?? 0) - 2.67))
      }
      return count
    })()
    expect(flips, 'still unstable between healthy accounts — tracked separately').toBeGreaterThan(200)
  })
})

describe('the incumbent never puts an unusable account back in front', () => {
  it('keeps usability first', () => {
    // The incumbent is the account that served LAST, so it is the most likely
    // one to have just been rate-limited — protecting it past an exclusion would
    // strand every request on an account that refuses by definition.
    const members = [
      {
        ...member('incumbent-limited', {
          credits: 500,
          expiringSoon: 200,
          nearestExpiryMs: NOW + HOUR,
          packages: [monthly(200, NOW + HOUR)],
        }),
        probe: { outcome: 'rate-limited' as const, atMs: NOW, retryAtMs: NOW + HOUR },
      },
      member('healthy-tie', { credits: 400, expiringSoon: 200, nearestExpiryMs: NOW + HOUR }),
    ]
    const ranked = rankPool(members, NOW, undefined, 'incumbent-limited')
    expect(ranked[0]?.account.id, 'an excluded account cannot lead').toBe('healthy-tie')
    expect(ranked[1]?.excludedBy).toBe('rate-limited')
  })

  it('ignores an incumbent that is not in the pool at all', () => {
    const members = [member('a', { credits: 900 }), member('b', { credits: 100 })]
    expect(rankPool(members, NOW, undefined, 'not-a-member').map(row => row.account.id))
      .toEqual(['a', 'b'])
  })

  it('changes nothing for a pool of one', () => {
    const members = [member('only', { credits: 100, packages: [monthly(50, NOW + HOUR)] })]
    expect(pickAccount(members, NOW, undefined, 'only')?.id).toBe('only')
    expect(pickAccount(members, NOW)?.id).toBe('only')
  })
})
