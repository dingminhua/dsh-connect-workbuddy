/**
 * ISSUE #378 — a redeem tick can land BEFORE the activation tick that makes
 * "today" count, so no tier is unlocked yet and the row is `skipped`. It must
 * NOT be filed as done, or the day's only automatic attempt is burned and the
 * reward is never claimed until the user clicks manually.
 */
import { describe, expect, it } from 'vitest'
import {
  settledGrowthIds,
  foldGrowthAttempt,
  growthPendingTargets,
  type GrowthRow,
} from '../src/growth-run.ts'
import { emptyAutoCheckinState } from '../src/auto-checkin.ts'

const rows = (status: GrowthRow['status'], id = 'a'): GrowthRow[] => [
  { accountId: id, accountName: 'Account A', status },
]

describe('a skipped redeem stays pending (#378)', () => {
  it('does NOT settle a skipped redeem, so the next tick retries it', () => {
    expect(settledGrowthIds(rows('skipped'), 'growth-redeem')).toEqual([])
    const state = emptyAutoCheckinState('2026-12-07')
    const folded = foldGrowthAttempt(state, [], 1, 0)
    expect(growthPendingTargets([{ accountId: 'a' }], folded).map(t => t.accountId)).toEqual(['a'])
  })

  it('settles a done redeem', () => {
    expect(settledGrowthIds(rows('done'), 'growth-redeem')).toEqual(['a'])
  })

  it('keeps a skipped ACTIVITY row settled (already active is achieved)', () => {
    expect(settledGrowthIds(rows('skipped'), 'growth-activity')).toEqual(['a'])
  })

  it('leaves a failed redeem pending too', () => {
    expect(settledGrowthIds(rows('failed'), 'growth-redeem')).toEqual([])
  })
})
