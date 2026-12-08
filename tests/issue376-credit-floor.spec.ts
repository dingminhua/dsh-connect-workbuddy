/**
 * ISSUE #376 — a credit safety line skips a member whose LAST READ balance is
 * below the floor, so it is not drained to the point the upstream SMSs the user.
 * Guards: floor=0 disables; an unread balance is never guessed into an
 * exclusion; a daily reset (balance rises) lifts it without local bookkeeping.
 */
import { describe, expect, it } from 'vitest'
import {
  creditFloorExclusion,
  pickAccount,
  rankPool,
  type WorkBuddyPoolMember,
} from '../src/account-pool.ts'

const member = (id: string, total: number | undefined): WorkBuddyPoolMember => ({
  account: { id, accountName: id },
  ...total === undefined ? {} : { credits: { total, expiringSoon: 0 } },
})

describe('credit safety line (#376)', () => {
  it('is disabled at floor 0 — no one is excluded', () => {
    expect(creditFloorExclusion(member('a', 3), 0)).toBeUndefined()
    expect(creditFloorExclusion(member('a', 0), 0)).toBeUndefined()
  })

  it('excludes a KNOWN balance below the floor, not one at or above', () => {
    expect(creditFloorExclusion(member('a', 49.9), 50)).toBe('below-credit-floor')
    expect(creditFloorExclusion(member('a', 50), 50)).toBeUndefined()
    expect(creditFloorExclusion(member('a', 632), 50)).toBeUndefined()
  })

  it('never guesses from an UNREAD balance', () => {
    expect(creditFloorExclusion(member('a', undefined), 50)).toBeUndefined()
  })

  it('rankPool marks a below-floor member excluded; pickAccount skips it', () => {
    const members = [member('poor', 10), member('rich', 500)]
    const ranked = rankPool(members, Date.now(), undefined, undefined, 50)
    expect(ranked.find(row => row.account.id === 'poor')?.excludedBy).toBe('below-credit-floor')
    expect(pickAccount(members, Date.now(), undefined, undefined, 50)?.id).toBe('rich')
    // With the floor OFF, nobody is excluded — not even the poor account.
    const noFloor = rankPool(members, Date.now(), undefined, undefined, 0)
    expect(noFloor.every(row => row.excludedBy === undefined)).toBe(true)
  })

  it('a daily reset lifts the exclusion with no local bookkeeping', () => {
    // Same account object shape, balance risen after reset.
    expect(creditFloorExclusion(member('a', 10), 50)).toBe('below-credit-floor')
    expect(creditFloorExclusion(member('a', 600), 50)).toBeUndefined()
  })

  it('when ALL members are below the floor, pickAccount finds no candidate', () => {
    expect(pickAccount([member('a', 5), member('b', 20)], Date.now(), undefined, undefined, 50)).toBeUndefined()
  })
})
