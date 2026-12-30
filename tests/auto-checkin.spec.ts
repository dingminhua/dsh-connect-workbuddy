import { describe, expect, it, vi } from 'vitest'
import {
  AUTO_CHECKIN_BACKOFF_MS,
  AUTO_CHECKIN_TAIL_MS,
  autoCheckinRegions,
  checkinReadingFresh,
  emptyAutoCheckinState,
  foldAttempt,
  isDue,
  localDayKey,
  nextDelayMs,
  pendingTargets,
  stateForToday,
  summarizeAutoCheckin,
  todaySummary,
} from '../src/auto-checkin.ts'
import { checkinAllAccounts } from '../src/account-pool-run.ts'
import type { WorkBuddyPoolCheckinRow, WorkBuddyPoolRunnerDeps } from '../src/account-pool-run.ts'

function row(
  accountId: string,
  status: WorkBuddyPoolCheckinRow['status'],
  message?: string,
  reason?: WorkBuddyPoolCheckinRow['reason'],
): WorkBuddyPoolCheckinRow {
  return {
    accountId,
    accountName: accountId,
    status,
    ...message === undefined ? {} : { message },
    ...reason === undefined ? {} : { reason },
  }
}

const DAY = '2026-11-02'

describe('localDayKey', () => {
  it('rolls CN over at Beijing midnight while global stays on the host day (#595)', () => {
    // At 01:00 UTC even the UTC date has changed, but Los Angeles is still on the 29th.
    vi.stubEnv('TZ', 'America/Los_Angeles')
    try {
      const midnight = Date.parse('2026-12-29T16:00:00Z')
      const morning = Date.parse('2026-12-30T01:00:00Z')
      expect(localDayKey(midnight - 1_000, 'cn')).toBe('2026-12-29')
      expect(localDayKey(midnight, 'cn')).toBe('2026-12-30')
      expect(localDayKey(morning, 'cn')).toBe('2026-12-30')
      expect(localDayKey(morning, 'global')).toBe('2026-12-29')
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('reads the host calendar day for global', () => {
    const lateEvening = new Date(2026, 10, 2, 23, 30, 0)
    expect(localDayKey(lateEvening.getTime(), 'global')).toBe(DAY)
    // 00:30 the next morning is a DIFFERENT day, and one minute earlier is not.
    expect(localDayKey(new Date(2026, 10, 3, 0, 30, 0).getTime(), 'global')).toBe('2026-11-03')
    expect(localDayKey(new Date(2026, 10, 2, 0, 0, 0).getTime(), 'global')).toBe(DAY)
  })

  it('pads single-digit months and days', () => {
    // A key of `2026-1-5` and `2026-01-05` would be different strings for the same
    // day, and the reset comparison is string equality.
    expect(localDayKey(new Date(2026, 0, 5, 12, 0, 0).getTime(), 'global')).toBe('2026-01-05')
  })
})

describe('foldAttempt', () => {
  it('records claimed and already, and nothing else', () => {
    const state = foldAttempt(emptyAutoCheckinState(DAY), [
      row('a', 'claimed'),
      row('b', 'already'),
      row('c', 'failed', 'upstream said no'),
      row('d', 'skipped', 'enterprise', 'unsupported'),
    ], 1_000)
    // `skipped` is out of scope, not done: counting it would make the card claim
    // a check-in that never happened, and counting it as PENDING would keep the
    // backoff spinning on an account that can never succeed.
    expect([...state.doneAccountIds].sort()).toEqual(['a', 'b'])
    expect(state.unsupportedAccountIds).toEqual(['d'])
    expect(state.lastError).toBe('upstream said no')
  })

  it('accumulates across attempts within one day', () => {
    // A batch can fail halfway. Recomputing the done set from one attempt would
    // make the next tick re-check accounts that already succeeded — one status
    // request per account per tick, for nothing.
    const first = foldAttempt(emptyAutoCheckinState(DAY), [row('a', 'claimed'), row('b', 'failed')], 1_000)
    const second = foldAttempt(first, [row('b', 'claimed')], 2_000)
    expect([...second.doneAccountIds].sort()).toEqual(['a', 'b'])
  })

  it('resets the failure count when an attempt made progress', () => {
    // Progress means the upstream is reachable, so the NEXT failure deserves a
    // fresh short backoff rather than the 30-minute tail.
    const failed = foldAttempt(emptyAutoCheckinState(DAY), [row('a', 'failed', 'x')], 1_000)
    expect(failed.failures).toBe(1)
    const progressed = foldAttempt(failed, [row('a', 'claimed')], 2_000)
    expect(progressed.failures).toBe(0)
  })

  it('does not count a skipped-only attempt as a failure', () => {
    // An enterprise member is `skipped` forever. Counting that as a failure would
    // drive the backoff to its 30-minute tail for a day with nothing to do.
    const state = foldAttempt(emptyAutoCheckinState(DAY), [row('a', 'skipped', 'enterprise', 'unsupported')], 1_000, 1)
    expect(state.failures).toBe(0)
    expect(state.lastError).toBeUndefined()
    expect(state.unsupportedAccountIds).toEqual(['a'])
    expect(state.scopeSize).toBe(0)
  })
})

describe('nextDelayMs and isDue', () => {
  it('walks the backoff, then settles into the tail', () => {
    const delays = AUTO_CHECKIN_BACKOFF_MS.map((_, index) =>
      nextDelayMs({ day: DAY, doneAccountIds: [], scopeSize: 0, failures: index }, 1))
    expect(delays).toEqual([...AUTO_CHECKIN_BACKOFF_MS])
    // One step past the end is the tail, and it STAYS there: an outage must not be
    // probed every minute for the rest of the day.
    expect(nextDelayMs({ day: DAY, doneAccountIds: [], scopeSize: 0, failures: AUTO_CHECKIN_BACKOFF_MS.length }, 1))
      .toBe(AUTO_CHECKIN_TAIL_MS)
    expect(nextDelayMs({ day: DAY, doneAccountIds: [], scopeSize: 0, failures: 99 }, 1)).toBe(AUTO_CHECKIN_TAIL_MS)
  })

  it('returns undefined when nothing is pending', () => {
    // "Nothing to do" is not "due": arming a retry for an empty set would spin
    // the timer every backoff step to rediscover the same thing.
    expect(nextDelayMs({ day: DAY, doneAccountIds: [], scopeSize: 0, failures: 0 }, 0)).toBeUndefined()
    expect(isDue({ day: DAY, doneAccountIds: [], scopeSize: 0, failures: 0 }, 0, 999_999)).toBe(false)
  })

  it('is due immediately on the first ever attempt', () => {
    expect(isDue(emptyAutoCheckinState(DAY), 1, 1_000)).toBe(true)
  })

  it('waits out the backoff after a failure', () => {
    const state: ReturnType<typeof emptyAutoCheckinState> = {
      day: DAY,
      doneAccountIds: [],
      scopeSize: 1,
      failures: 1,
      lastAttemptAtMs: 10_000,
    }
    expect(isDue(state, 1, 10_000 + AUTO_CHECKIN_BACKOFF_MS[1]! - 1)).toBe(false)
    expect(isDue(state, 1, 10_000 + AUTO_CHECKIN_BACKOFF_MS[1]!)).toBe(true)
  })
})

describe('summarizeAutoCheckin', () => {
  it('excludes enterprise members from the total', () => {
    // The card says "N of M". An enterprise member can never be checked in, so
    // counting it in M would leave a permanent "3 of 4" on a healthy day.
    const state = { day: DAY, doneAccountIds: ['a', 'b'], scopeSize: 3, failures: 0 }
    const summary = summarizeAutoCheckin(state)
    expect(summary).toMatchObject({ done: 2, total: 3, pending: 1 })
  })

  it('never reports more done than in scope', () => {
    // A pool edit can shrink membership while a day's state still remembers an
    // account that was checked in earlier. Clamping keeps the card from printing
    // "5 of 3".
    const state = { day: DAY, doneAccountIds: ['a', 'b', 'c', 'd', 'e'], scopeSize: 3, failures: 0 }
    expect(summarizeAutoCheckin(state)).toMatchObject({ done: 3, total: 3, pending: 0 })
  })

  it('carries the last error through', () => {
    const state = { day: DAY, doneAccountIds: [], scopeSize: 1, failures: 1, lastError: 'boom' }
    expect(summarizeAutoCheckin(state).lastError).toBe('boom')
  })
})

describe('todaySummary (issue #232)', () => {
  const yesterday = Date.parse('2026-11-02T23:50:00+08:00')
  const justAfterMidnight = Date.parse('2026-11-03T00:08:00+08:00')

  it('reports nothing when the state describes a different day', () => {
    // The reported symptom: at 00:08 the card announced 「今日：4 个全部已签」
    // while every row underneath read 未签到. The state had not been rewritten
    // yet — the next idle tick was still up to 30 minutes away — so the header
    // was reporting YESTERDAY as today. `undefined` is what the card renders as
    // "no status line", and it is the honest answer: nothing has run today.
    const state = { day: '2026-11-02', doneAccountIds: ['a', 'b'], scopeSize: 2, failures: 0 }
    expect(todaySummary(state, justAfterMidnight, 'cn')).toBeUndefined()
  })

  it('reports the state on its own day, including late at night', () => {
    // The guard must not be so eager that a legitimate 23:50 reading is dropped:
    // it still belongs to the same Beijing day.
    const state = { day: '2026-11-02', doneAccountIds: ['a', 'b'], scopeSize: 2, failures: 0 }
    expect(todaySummary(state, yesterday, 'cn')).toMatchObject({ done: 2, total: 2, pending: 0 })
  })

  it('does not invent a denominator for a day no attempt measured', () => {
    // A zeroed summary would print 「今日：已签 0 / 0」, which reads as a finished
    // pool rather than as "today has not been attempted yet".
    const state = { day: '2026-11-02', doneAccountIds: ['a'], scopeSize: 1, failures: 0 }
    expect(todaySummary(state, justAfterMidnight, 'cn')).toBeUndefined()
  })
})

describe('checkinReadingFresh (issue #232)', () => {
  const TTL = 10 * 60_000
  const lateNight = Date.parse('2026-11-02T23:58:00+08:00')
  const justAfterMidnight = Date.parse('2026-11-03T00:02:00+08:00')

  it('refuses a reading taken on the previous day, even inside the TTL', () => {
    // 4 minutes old and comfortably inside the 10-minute TTL, yet it answers
    // yesterday's question. Serving it is the per-account half of the #232 lie:
    // the column asserts a check-in that has not happened today.
    expect(justAfterMidnight - lateNight).toBeLessThan(TTL)
    expect(checkinReadingFresh(lateNight, justAfterMidnight, TTL, 'cn')).toBe(false)
  })

  it('serves a reading taken earlier the same day', () => {
    expect(checkinReadingFresh(lateNight, lateNight + 60_000, TTL, 'cn')).toBe(true)
  })

  it('still expires on the TTL within one day', () => {
    const morning = Date.parse('2026-11-02T09:00:00+08:00')
    expect(checkinReadingFresh(morning, morning + TTL, TTL, 'cn')).toBe(false)
    expect(checkinReadingFresh(morning, morning + TTL - 1, TTL, 'cn')).toBe(true)
  })
})

describe('pendingTargets', () => {
  const targets = [
    { accountId: 'a' },
    { accountId: 'b' },
    { accountId: 'c', enterprise: true },
    { accountId: 'd' },
  ]

  it('drops done and confirmed-unsupported members, keeping pool order', () => {
    const state = { day: DAY, doneAccountIds: ['a'], scopeSize: 3, failures: 0 }
    expect(pendingTargets(targets, state).map(target => target.accountId)).toEqual(['b', 'c', 'd'])
  })

  it('makes a completed CN pool due again at Beijing midnight (#595)', () => {
    const midnight = Date.parse('2026-11-02T16:00:00Z')
    const rows = targets.map(target => row(target.accountId, 'claimed'))
    const stored = foldAttempt(emptyAutoCheckinState(DAY), rows, midnight - 1_000, targets.length)
    expect(pendingTargets(targets, stateForToday(stored, midnight - 1, 'cn'))).toEqual([])
    const state = stateForToday(stored, midnight, 'cn')
    const pending = pendingTargets(targets, state)
    expect(pending).toEqual(targets)
    expect(isDue(state, pending.length, midnight)).toBe(true)
  })

  it('does not loop on an upstream-confirmed unsupported account', () => {
    const state = foldAttempt(emptyAutoCheckinState(DAY), [
      row('c', 'skipped', 'enterprise accounts have no daily check-in', 'unsupported'),
    ], 1_000, 1)
    expect(pendingTargets(targets, state).map(target => target.accountId)).toEqual(['a', 'b', 'd'])
    expect(nextDelayMs(state, 0)).toBeUndefined()
  })

  it('never schedules desktop/import check-in targets', () => {
    const readOnly = [
      { accountId: 'desktop', accountName: 'Desktop', credentialOwner: 'desktop' as const },
      { accountId: 'import', accountName: 'Import', credentialOwner: 'import' as const },
    ]
    expect(pendingTargets(readOnly, emptyAutoCheckinState(DAY))).toEqual([])
    expect(nextDelayMs(emptyAutoCheckinState(DAY), 0)).toBeUndefined()
  })
})

describe('autoCheckinRegions', () => {
  it('is CN only, matching the manual button', () => {
    // The international gateway has no consumer check-in. If this ever widens,
    // the background runner would spend a request per account per day to learn a
    // predictable refusal.
    expect(autoCheckinRegions()).toEqual(['cn'])
  })
})

describe('the idempotency guarantee (the property the old no-auto rule protected)', () => {
  it('an account already checked in today is reported, never claimed', async () => {
    // THE reason this feature is safe to run unattended. `checkinAllAccounts`
    // reads status first and answers `already` WITHOUT calling
    // `claimDailyCheckin`, so a restart, a duplicate timer tick, or an overlap
    // with the manual button cannot double-claim — there is no second code path
    // that could. This test drives the real batch, not a copy of the rule.
    const claims: string[] = []
    const deps: WorkBuddyPoolRunnerDeps = {
      credentialFor: async () => ({ uin: 'a', owner: 'plugin' }) as never,
      fetchCheckinStatus: async () => ({ active: true, todayCheckedIn: true }) as never,
      claimDailyCheckin: async () => {
        claims.push('claimed')
        return { credit: 60, streakDays: 1 } as never
      },
      probe: async () => ({ modelId: 'm', outcome: 'ok' }),
    }
    const rows = await checkinAllAccounts([{ accountId: 'a', accountName: 'A', credentialOwner: 'plugin' }], deps)
    expect(rows[0]?.status).toBe('already')
    // The claim was never sent: this is what makes "run it again on every
    // restart" safe rather than merely unlikely to double-claim.
    expect(claims).toEqual([])
  })

  it('folding that result records the account as done, so the next tick skips it', async () => {
    // Together with the test above: the runner must not re-ask an account it has
    // already settled, or every tick would spend one status request per account
    // for the rest of the day.
    const rows = [{ accountId: 'a', accountName: 'A', status: 'already' as const }]
    const state = foldAttempt(emptyAutoCheckinState(DAY), rows, 1_000, 1)
    expect(pendingTargets([{ accountId: 'a' }], state)).toEqual([])
  })
})
