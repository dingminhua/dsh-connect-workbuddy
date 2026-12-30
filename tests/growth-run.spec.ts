import { afterEach, describe, expect, it, vi } from 'vitest'
import { emptyAutoCheckinState, foldAttempt, localDayKey } from '../src/auto-checkin.ts'
import {
  activateGrowthAll,
  foldGrowthAttempt,
  growthPendingTargets,
  growthRowsForFold,
  growthTodaySummary,
  redeemGrowthAll,
  settledGrowthIds,
  type RedeemBatchDeps,
} from '../src/growth-run.ts'

const targets = [
  { accountId: 'a', accountName: 'Alpha' },
  { accountId: 'b', accountName: 'Beta' },
]

describe('growthRowsForFold (issue #286, hash-as-error bug)', () => {
  it('carries the real failure message so foldAttempt never shows a raw account id', () => {
    // The reported bug: lastError was a 24-hex account id because the mapping
    // dropped `message` and foldAttempt fell back to `accountId`.
    const rows = growthRowsForFold([
      { accountId: 'ba217455a46db83f7d3891ee', accountName: 'A', status: 'failed', message: 'growth streak was not readable' },
      { accountId: 'ok1', accountName: 'B', status: 'done', message: 'redeemed 7d' },
      { accountId: 'skip1', accountName: 'C', status: 'skipped', message: 'no tier is available to redeem' },
    ])
    expect(rows[0]).toEqual({
      accountId: 'ba217455a46db83f7d3891ee', accountName: 'A', status: 'failed',
      message: 'growth streak was not readable',
    })
    expect(rows[1]?.status).toBe('claimed')
    expect(rows[2]?.status).toBe('already')
  })

  it('feeds a real message into foldAttempt, not the account id', () => {
    // End-to-end with the shared folding state machine: the lastError it
    // produces must be the human reason, never the id.
    const state = emptyAutoCheckinState('2026-11-21')
    const folded = foldAttempt(state, growthRowsForFold([
      { accountId: 'hex-hex-hex', accountName: 'A', status: 'failed', message: 'growth streak was not readable' },
    ]), 1_000, 1)
    expect(folded.lastError).toBe('growth streak was not readable')
    expect(folded.lastError).not.toContain('hex-hex-hex')
  })
})

describe('growth stable day state (issue #286, no error noise)', () => {
  afterEach(() => { vi.unstubAllEnvs() })

  const targets = [
    { accountId: 'a' }, { accountId: 'b' }, { accountId: 'c' },
  ]

  it('accumulates the settled ids selected by the caller', () => {
    const state = emptyAutoCheckinState('2026-11-21')
    const folded = foldGrowthAttempt(state, ['a', 'b'], 3, 1000)
    // The caller supplies only settled ids; the remaining account stays pending.
    expect(growthPendingTargets(targets, folded).map(t => t.accountId)).toEqual(['c'])
    const next = foldGrowthAttempt(folded, ['c'], 3, 2000)
    expect(growthPendingTargets(targets, next)).toEqual([])
  })

  it('carries NO failures / lastError / backoff — a plain done of total', () => {
    const state = emptyAutoCheckinState('2026-11-21')
    const folded = foldGrowthAttempt(state, ['a', 'b'], 3, 1000)
    expect(folded.failures).toBe(0)
    expect(folded.lastError).toBeUndefined()
    const summary = growthTodaySummary(folded, '2026-11-21')
    expect(summary).toEqual({ done: 2, total: 3 })
  })

  it('uses the real member count, never an inflated denominator', () => {
    // The old bug: a manual run added doneAccountIds to total -> 8/17.
    let state = emptyAutoCheckinState('2026-11-21')
    state = foldGrowthAttempt(state, ['a', 'b', 'c'], 3, 1000)
    state = foldGrowthAttempt(state, ['a', 'b', 'c'], 3, 2000)
    expect(growthTodaySummary(state, '2026-11-21')).toEqual({ done: 3, total: 3 })
  })

  it.each([
    { tz: 'America/Los_Angeles', globalSummary: { done: 1, total: 3 } },
    { tz: 'Asia/Shanghai', globalSummary: undefined },
  ])('expires CN growth progress at Beijing midnight on a $tz host (#595)', ({ tz, globalSummary }) => {
    vi.stubEnv('TZ', tz)
    const midnight = Date.parse('2026-11-20T16:00:00Z')
    const state = foldGrowthAttempt(emptyAutoCheckinState('2026-11-20'), ['a'], 3, midnight - 1_000)
    expect(growthTodaySummary(state, localDayKey(midnight, 'cn'))).toBeUndefined()
    expect(growthTodaySummary(state, localDayKey(midnight, 'global'))).toEqual(globalSummary)
  })
})

describe('redeemGrowthAll', () => {
  function deps(over: Partial<RedeemBatchDeps> = {}): RedeemBatchDeps {
    return {
      credentialFor: async id => ({ accessToken: `token-${id}` }),
      readStreak: async cred =>
        (cred as { accessToken: string }).accessToken === 'token-a'
          ? { availableTiers: ['7d'] }
          : { availableTiers: [] },
      redeem: async (_cred, tier) => ({ credit: tier === '7d' ? 20 : 50 }),
      wait: async () => {},
      ...over,
    }
  }

  it('redeems only available tiers and skips accounts with none', async () => {
    const redeemed: string[] = []
    const rows = await redeemGrowthAll(targets, deps({
      redeem: async (_cred, tier) => { redeemed.push(tier); return { credit: 20 } },
    }))
    expect(rows.map(row => row.status)).toEqual(['done', 'skipped'])
    expect(rows[0]?.credit).toBe(20)
    expect(redeemed).toEqual(['7d'])
  })

  it('never writes to a locked tier — a locked snapshot sends no redeem at all', async () => {
    let writes = 0
    const rows = await redeemGrowthAll([targets[0]!], deps({
      readStreak: async () => ({ availableTiers: [] }),
      redeem: async () => { writes += 1; return { credit: 0 } },
    }))
    expect(writes).toBe(0)
    expect(rows[0]?.status).toBe('skipped')
  })

  it('isolates one account failure and continues to the next', async () => {
    const rows = await redeemGrowthAll(targets, deps({
      readStreak: async cred =>
        (cred as { accessToken: string }).accessToken === 'token-a'
          ? Promise.reject(new Error('upstream down'))
          : { availableTiers: [] },
    }))
    expect(rows[0]?.status).toBe('failed')
    expect(rows[1]?.status).toBe('skipped')
  })

  it('reports a missing credential without touching other accounts', async () => {
    const rows = await redeemGrowthAll(targets, deps({
      credentialFor: async id => id === 'a' ? undefined : { accessToken: 'token-b' },
    }))
    expect(rows[0]?.status).toBe('failed')
    expect(rows[1]?.status).toBe('skipped')
  })

  it('keeps a partially redeemed account pending and reports the credit already gained', async () => {
    const rows = await redeemGrowthAll(targets, deps({
      readStreak: async cred => cred.accessToken === 'token-a'
        ? { availableTiers: ['7d', '14d'] }
        : { availableTiers: ['7d'] },
      redeem: async (_cred, tier) => {
        if (tier === '14d') throw new Error('temporary redemption failure')
        return { credit: 20 }
      },
    }))
    const folded = foldGrowthAttempt(
      emptyAutoCheckinState('2026-12-07'),
      settledGrowthIds(rows, 'growth-redeem'),
      targets.length,
      1_000,
    )

    expect(growthPendingTargets(targets, folded)).toEqual([targets[0]])
    expect(rows[0]?.status).toBe('failed')
    expect(rows[0]?.credit).toBe(20)
    // The card renders a failed row's message, not its separate credit field.
    expect(rows[0]?.message).toContain('7d')
    expect(rows[0]?.message).toContain('+20')
    expect(rows[0]?.message).toContain('temporary redemption failure')
    expect(rows[1]?.status).toBe('done')
  })

  it('re-reads the remaining tiers on the next tick without redeeming a successful tier twice', async () => {
    const oneTarget = [targets[0]!]
    const available = new Set(['7d', '14d'])
    const writes: string[] = []
    let failOnce = true
    let reads = 0
    const retryDeps = deps({
      readStreak: async () => {
        reads += 1
        return { availableTiers: [...available] }
      },
      redeem: async (_cred, tier) => {
        writes.push(tier)
        if (tier === '14d' && failOnce) {
          failOnce = false
          throw new Error('temporary redemption failure')
        }
        available.delete(tier)
        return { credit: tier === '7d' ? 20 : 50 }
      },
    })
    let state = emptyAutoCheckinState('2026-12-07')
    const firstRows = await redeemGrowthAll(oneTarget, retryDeps)
    state = foldGrowthAttempt(state, settledGrowthIds(firstRows, 'growth-redeem'), oneTarget.length, 1_000)

    const retryRows = await redeemGrowthAll(growthPendingTargets(oneTarget, state), retryDeps)
    state = foldGrowthAttempt(state, settledGrowthIds(retryRows, 'growth-redeem'), oneTarget.length, 2_000)

    expect(reads).toBe(2)
    expect(writes).toEqual(['7d', '14d', '14d'])
    expect(retryRows[0]).toMatchObject({ status: 'done', credit: 50 })
    expect(growthPendingTargets(oneTarget, state)).toEqual([])
  })
})

describe('activateGrowthAll', () => {
  it('is idempotent: an already-active account sends no activation', async () => {
    const called: string[] = []
    const rows = await activateGrowthAll(targets, async id => {
      called.push(id)
      return id === 'a'
        ? { status: 'already-active' }
        : { status: 'activated', score: 2 }
    }, async () => {})
    expect(rows.map(row => row.status)).toEqual(['skipped', 'done'])
    // Both are asked (to read the heatmap), but only the inactive one is sent.
    expect(called).toEqual(['a', 'b'])
  })

  it('captures a failed activation as its own row and continues', async () => {
    const rows = await activateGrowthAll(targets, async id =>
      id === 'a' ? { status: 'failed', reason: 'ACP refused' } : { status: 'activated' },
    async () => {})
    expect(rows[0]?.status).toBe('failed')
    expect(rows[0]?.message).toContain('ACP refused')
    expect(rows[1]?.status).toBe('done')
  })

  it('survives an activateOne throw without aborting the batch', async () => {
    const rows = await activateGrowthAll(targets, async id => {
      if (id === 'a') throw new Error('boom')
      return { status: 'activated' }
    }, async () => {})
    expect(rows[0]?.status).toBe('failed')
    expect(rows[1]?.status).toBe('done')
  })
})
