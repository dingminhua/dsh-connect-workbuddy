import { describe, expect, it, vi } from 'vitest'
import {
  advanceTravel,
  pickTravelLocation,
  runTravelAll,
  travelRemainingMs,
  TRAVEL_BATCH_GAP_MS,
  type TravelBatchDeps,
  type TravelOps,
} from '../src/growth-travel.ts'
import type {
  WorkBuddyTravelClaimResult,
  WorkBuddyTravelLocation,
  WorkBuddyTravelStatus,
} from '../src/upstream.ts'

const NOW_MS = 1_700_000_000_000

function status(over: Partial<WorkBuddyTravelStatus> = {}): WorkBuddyTravelStatus {
  return { state: 'idle', dailyLimitReached: false, rewardCredit: 0, ...over }
}

const TRAVELING = status({
  state: 'traveling',
  location: { id: 1, name: '咖啡馆' },
  arriveAtMs: NOW_MS + 2 * 60 * 60_000,
  serverNowMs: NOW_MS,
  durationHours: 2,
  dailyLimitReached: true,
})

const ARRIVED = status({
  state: 'arrived',
  recordId: 7,
  location: { id: 1, name: '咖啡馆' },
  dailyLimitReached: true,
})

const LOCATIONS: WorkBuddyTravelLocation[] = [
  { id: 2, name: '海边', sort: 2 },
  { id: 1, name: '咖啡馆', sort: 0 },
  { id: 3, name: '山顶' },
]

interface OpsState {
  reads: number
  locationReads: number
  claims: (number | undefined)[]
  departs: number[]
  order: string[]
}

function ops(over: Partial<TravelOps> = {}, readResults: WorkBuddyTravelStatus[] = [status()]): {
  ops: TravelOps
  state: OpsState
} {
  const state: OpsState = { reads: 0, locationReads: 0, claims: [], departs: [], order: [] }
  const impl: TravelOps = {
    readStatus: async () => {
      state.reads += 1
      state.order.push('status')
      const next = readResults[Math.min(state.reads - 1, readResults.length - 1)]
      return next
    },
    readLocations: async () => {
      state.locationReads += 1
      state.order.push('locations')
      return LOCATIONS
    },
    depart: async (_credential, locationId) => {
      state.departs.push(locationId)
      state.order.push('depart')
      return status({
        state: 'traveling',
        location: { id: locationId, name: '咖啡馆' },
        arriveAtMs: NOW_MS + 3 * 60 * 60_000,
        serverNowMs: NOW_MS,
        durationHours: 3,
        dailyLimitReached: true,
      })
    },
    claim: async (_credential, recordId) => {
      state.claims.push(recordId)
      state.order.push('claim')
      return { rewardCredit: 5 }
    },
    ...over,
  }
  return { ops: impl, state }
}

const CRED = { accessToken: 'token-a' }

describe('travel helpers', () => {
  it('picks the destination by sort then id, not array order', () => {
    expect(pickTravelLocation(LOCATIONS)?.name).toBe('咖啡馆')
    expect(pickTravelLocation([
      { id: 9, name: 'nine', sort: 1 },
      { id: 8, name: 'eight', sort: 1 },
    ])?.name).toBe('eight')
    expect(pickTravelLocation([])).toBeUndefined()
  })

  it('derives the remaining time only from the server clock pair', () => {
    expect(travelRemainingMs({ arriveAtMs: NOW_MS + 120_000, serverNowMs: NOW_MS })).toBe(120_000)
    expect(travelRemainingMs({ arriveAtMs: NOW_MS - 120_000, serverNowMs: NOW_MS })).toBe(0)
    expect(travelRemainingMs({ arriveAtMs: NOW_MS + 120_000 })).toBeUndefined()
    expect(travelRemainingMs({ serverNowMs: NOW_MS })).toBeUndefined()
  })
})

describe('advanceTravel state machine (issue #463)', () => {
  it('traveling is read-only and reports the server-derived ETA', async () => {
    const { ops: impl, state } = ops({}, [TRAVELING])
    const result = await advanceTravel(CRED, impl)
    expect(result).toMatchObject({
      status: 'traveling',
      location: '咖啡馆',
      arriveAtMs: NOW_MS + 2 * 60 * 60_000,
      remainingMs: 2 * 60 * 60_000,
      durationHours: 2,
    })
    expect(state.claims).toEqual([])
    expect(state.departs).toEqual([])
    expect(state.locationReads).toBe(0)
  })

  it('traveling without server_now keeps arriveAtMs but does not invent remainingMs', async () => {
    const { ops: impl } = ops({}, [status({
      state: 'traveling',
      arriveAtMs: NOW_MS + 60_000,
      location: { id: 1, name: '咖啡馆' },
    })])
    const result = await advanceTravel(CRED, impl)
    expect(result.status).toBe('traveling')
    expect(result.arriveAtMs).toBe(NOW_MS + 60_000)
    expect(result.remainingMs).toBeUndefined()
  })

  it('idle picks the lowest-sort destination and dispatches once', async () => {
    const { ops: impl, state } = ops({}, [status()])
    const result = await advanceTravel(CRED, impl)
    expect(result).toMatchObject({
      status: 'departed',
      location: '咖啡馆',
      arriveAtMs: NOW_MS + 3 * 60 * 60_000,
      remainingMs: 3 * 60 * 60_000,
    })
    expect(state.departs).toEqual([1])
    expect(state.claims).toEqual([])
    expect(state.order).toEqual(['status', 'locations', 'depart'])
  })

  it('idle with a missing depart location falls back to the configured destination and omits invented ETAs', async () => {
    const { ops: impl, state } = ops({
      depart: async (_credential, locationId) => {
        state.departs.push(locationId)
        return status({ state: 'traveling' })
      },
    }, [status()])
    const result = await advanceTravel(CRED, impl)
    expect(result).toMatchObject({ status: 'departed', location: '咖啡馆' })
    expect(result.arriveAtMs).toBeUndefined()
    expect(result.remainingMs).toBeUndefined()
  })

  it('idle with daily_limit_reached skips WITHOUT reading config or dispatching', async () => {
    const { ops: impl, state } = ops({}, [status({ dailyLimitReached: true })])
    const result = await advanceTravel(CRED, impl)
    expect(result).toMatchObject({ status: 'skipped', reason: 'daily-limit-reached' })
    expect(state.locationReads).toBe(0)
    expect(state.departs).toEqual([])
    expect(state.claims).toEqual([])
  })

  it('idle with unknown quota stops before config and does not claim the quota is spent', async () => {
    const { ops: impl, state } = ops({}, [{ state: 'idle', rewardCredit: 0 }])
    const result = await advanceTravel(CRED, impl)
    expect(state.order).toEqual(['status'])
    expect(result.status).toBe('failed')
    expect(result.message).toContain('quota')
  })

  it('an unknown quota after a claim preserves the reward without dispatching', async () => {
    const { ops: impl, state } = ops({}, [ARRIVED, { state: 'idle', rewardCredit: 0 }])
    const result = await advanceTravel(CRED, impl)
    expect(state.order).toEqual(['status', 'claim', 'status'])
    expect(result).toMatchObject({ status: 'claimed', credit: 5 })
  })

  it('arrived claims first, re-reads status, then departs when the quota allows it', async () => {
    const { ops: impl, state } = ops({}, [ARRIVED, status({ dailyLimitReached: false })])
    const result = await advanceTravel(CRED, impl)
    expect(result).toMatchObject({
      status: 'claimed',
      credit: 5,
      location: '咖啡馆',
      arriveAtMs: NOW_MS + 3 * 60 * 60_000,
      remainingMs: 3 * 60 * 60_000,
    })
    expect(state.claims).toEqual([7])
    expect(state.departs).toEqual([1])
    expect(state.order).toEqual(['status', 'claim', 'status', 'locations', 'depart'])
  })

  it('arrived stops after claiming when the server says the daily quota is spent', async () => {
    const { ops: impl, state } = ops({}, [ARRIVED, status({ dailyLimitReached: true })])
    const result = await advanceTravel(CRED, impl)
    expect(result).toEqual({ status: 'claimed', credit: 5 })
    expect(state.claims).toEqual([7])
    expect(state.locationReads).toBe(0)
    expect(state.departs).toEqual([])
  })

  it('a failed claim NEVER departs or re-reads a status that could allow a dispatch', async () => {
    const { ops: impl, state } = ops({
      claim: async () => { throw new Error('trip not finished') },
    }, [ARRIVED, status()])
    const result = await advanceTravel(CRED, impl)
    expect(result.status).toBe('failed')
    expect(result.message).toContain('claim')
    expect(result.message).toContain('trip not finished')
    expect(state.reads).toBe(1)
    expect(state.locationReads).toBe(0)
    expect(state.departs).toEqual([])
  })

  it('an unconfirmed claim (empty data) stops as failed WITHOUT re-reading status or dispatching', async () => {
    const claimCalls: (number | undefined)[] = []
    const { ops: impl, state } = ops({
      claim: async (_credential, recordId) => {
        claimCalls.push(recordId)
        return undefined
      },
    }, [ARRIVED, status({ dailyLimitReached: false })])
    const result = await advanceTravel(CRED, impl)
    expect(result.status).toBe('failed')
    expect(result.message).toContain('not confirmed')
    expect(claimCalls).toEqual([7])
    expect(state.order).toEqual(['status'])
    expect(state.reads).toBe(1)
    expect(state.locationReads).toBe(0)
    expect(state.departs).toEqual([])
  })

  it('an explicit zero reward is confirmed and may dispatch when the server quota allows it', async () => {
    const claimCalls: (number | undefined)[] = []
    const { ops: impl, state } = ops({
      claim: async (_credential, recordId) => {
        claimCalls.push(recordId)
        return { rewardCredit: 0 }
      },
    }, [ARRIVED, status({ dailyLimitReached: false })])
    const result = await advanceTravel(CRED, impl)
    expect(result).toMatchObject({
      status: 'claimed',
      credit: 0,
      location: '咖啡馆',
      arriveAtMs: NOW_MS + 3 * 60 * 60_000,
    })
    expect(claimCalls).toEqual([7])
    expect(state.order).toEqual(['status', 'status', 'locations', 'depart'])
    expect(state.reads).toBe(2)
    expect(state.departs).toEqual([1])
  })

  it('already_claimed:true confirms the reward is taken, so the next trip may dispatch with zero new credit', async () => {
    const claimCalls: (number | undefined)[] = []
    const { ops: impl, state } = ops({
      claim: async (_credential, recordId) => {
        claimCalls.push(recordId)
        return { rewardCredit: 0, alreadyClaimed: true }
      },
    }, [ARRIVED, status({ dailyLimitReached: false })])
    const result = await advanceTravel(CRED, impl)
    expect(result).toMatchObject({ status: 'claimed', credit: 0, location: '咖啡馆' })
    expect(claimCalls).toEqual([7])
    expect(state.order).toEqual(['status', 'status', 'locations', 'depart'])
    expect(state.reads).toBe(2)
    expect(state.departs).toEqual([1])
  })

  it('a claimed reward is still reported when the post-claim status re-read fails, and NO departure is attempted', async () => {
    let reads = 0
    const { ops: impl, state } = ops({
      readStatus: async () => {
        reads += 1
        if (reads === 1) return ARRIVED
        throw new Error('network down')
      },
    }, [ARRIVED, status()])
    const result = await advanceTravel(CRED, impl)
    expect(result.status).toBe('claimed')
    expect(result.credit).toBe(5)
    expect(result.message).toContain('could not re-read status')
    expect(state.claims).toEqual([7])
    expect(state.locationReads).toBe(0)
    expect(state.departs).toEqual([])
  })

  it('the known no-active-buddy refusal is a benign skip, not a failure', async () => {
    const noBuddy = Object.assign(new Error('no active buddy'), { code: 'no-active-buddy' })
    const { ops: impl } = ops({
      depart: async () => { throw noBuddy },
      isNoBuddy: error => (error as { code?: unknown }).code === 'no-active-buddy',
    }, [status()])
    const result = await advanceTravel(CRED, impl)
    expect(result).toMatchObject({ status: 'skipped', reason: 'no-active-buddy' })
    expect(result.message).toContain('adopt')
  })

  it('a no-active-buddy refusal after a successful claim still reports the claimed credit', async () => {
    const noBuddy = Object.assign(new Error('no active buddy'), { code: 'no-active-buddy' })
    const { ops: impl } = ops({
      depart: async () => { throw noBuddy },
      isNoBuddy: error => (error as { code?: unknown }).code === 'no-active-buddy',
    }, [ARRIVED, status({ dailyLimitReached: false })])
    const result = await advanceTravel(CRED, impl)
    expect(result).toMatchObject({ status: 'claimed', credit: 5, reason: 'no-active-buddy' })
  })

  it('a dispatch failure after a claim keeps the claimed credit on the failed row', async () => {
    const { ops: impl } = ops({
      depart: async () => { throw new Error('upstream 500') },
    }, [ARRIVED, status({ dailyLimitReached: false })])
    const result = await advanceTravel(CRED, impl)
    expect(result.status).toBe('failed')
    expect(result.credit).toBe(5)
    expect(result.message).toContain('reward claimed')
    expect(result.message).toContain('upstream 500')
  })

  it('never writes when the status is unreadable, empty or an unrecognized state', async () => {
    const cases: (WorkBuddyTravelStatus | undefined)[] = [
      undefined,
      status({ state: '' }),
      status({ state: 'confused' }),
    ]
    for (const reply of cases) {
      const { ops: impl, state } = ops({}, reply === undefined ? [] : [reply])
      // ops() collapses an absent fixture to the last element; override explicitly
      // for the undefined case.
      const real: TravelOps = reply === undefined ? { ...impl, readStatus: async () => undefined } : impl
      const result = await advanceTravel(CRED, real)
      expect(result.status).toBe('failed')
      expect(state.claims).toEqual([])
      expect(state.departs).toEqual([])
    }
  })

  it('never writes when travel config is unreadable or has no destinations', async () => {
    for (const value of [undefined, []] as (WorkBuddyTravelLocation[] | undefined)[]) {
      const { ops: impl, state } = ops({
        readLocations: async () => value,
      }, [status()])
      const result = await advanceTravel(CRED, impl)
      expect(result.status).toBe('failed')
      expect(result.message).toContain(value === undefined ? 'config' : 'destination')
      expect(state.departs).toEqual([])
    }
  })
})

describe('runTravelAll batch', () => {
  function deps(over: Partial<TravelBatchDeps> = {}): TravelBatchDeps {
    return {
      credentialFor: async id => ({ accessToken: 'token-' + id }),
      readStatus: async () => status(),
      readLocations: async () => LOCATIONS,
      depart: async (_credential, locationId) => status({
        state: 'traveling',
        location: { id: locationId, name: '咖啡馆' },
        arriveAtMs: NOW_MS + 60_000,
        serverNowMs: NOW_MS,
      }),
      claim: async (): Promise<WorkBuddyTravelClaimResult> => ({ rewardCredit: 5 }),
      wait: async () => {},
      ...over,
    }
  }

  it.each([
    ['credential', ['credential']],
    ['status', ['credential', 'status']],
    ['claim', ['credential', 'status', 'claim']],
    ['recheck', ['credential', 'status', 'claim', 'recheck']],
    ['locations', ['credential', 'status', 'claim', 'recheck', 'locations']],
    ['depart', ['credential', 'status', 'claim', 'recheck', 'locations', 'depart']],
    ['gap', ['credential', 'status', 'claim', 'recheck', 'locations', 'depart', 'credential', 'gap']],
  ] as const)('stops the batch when disposed during %s', async (at, expected) => {
    const controller = new AbortController()
    const calls: string[] = []
    function record(step: string): void {
      calls.push(step)
      if (step === at) controller.abort()
    }
    const rows = await runTravelAll(
      [{ accountId: 'a', accountName: 'Alpha' }, { accountId: 'b', accountName: 'Beta' }],
      deps({
        signal: controller.signal,
        credentialFor: async () => { record('credential'); return CRED },
        readStatus: async () => {
          const recheck = calls.includes('claim')
          record(recheck ? 'recheck' : 'status')
          return recheck ? status() : ARRIVED
        },
        claim: async () => { record('claim'); return { rewardCredit: 5 } },
        readLocations: async () => { record('locations'); return LOCATIONS },
        depart: async () => { record('depart'); return TRAVELING },
        wait: async () => { record('gap') },
      }),
    )
    expect(calls).toEqual(expected)
    if (calls.includes('claim')) expect(rows[0]?.credit).toBe(5)
  })

  it('isolates a missing credential and continues with the remaining accounts', async () => {
    const rows = await runTravelAll(
      [{ accountId: 'a', accountName: 'Alpha' }, { accountId: 'b', accountName: 'Beta' }],
      deps({ credentialFor: async id => id === 'a' ? undefined : { accessToken: 'token-b' } }),
    )
    expect(rows[0]).toMatchObject({ accountId: 'a', status: 'failed' })
    expect(rows[1]).toMatchObject({ accountId: 'b', status: 'departed', location: '咖啡馆' })
  })

  it('isolates one account failure and continues', async () => {
    const rows = await runTravelAll(
      [{ accountId: 'a', accountName: 'Alpha' }, { accountId: 'b', accountName: 'Beta' }],
      deps({
        readStatus: async cred => cred.accessToken === 'token-a'
          ? Promise.reject(new Error('network down'))
          : status(),
      }),
    )
    expect(rows[0]).toMatchObject({ accountId: 'a', status: 'failed' })
    expect(rows[0]?.message).toContain('network down')
    expect(rows[1]).toMatchObject({ accountId: 'b', status: 'departed' })
  })

  it('captures a rejecting credentialFor on its own row', async () => {
    const rows = await runTravelAll(
      [{ accountId: 'a', accountName: 'Alpha' }],
      deps({ credentialFor: async () => { throw new Error('vault locked') } }),
    )
    expect(rows[0]).toMatchObject({ accountId: 'a', status: 'failed' })
    expect(rows[0]?.message).toContain('vault locked')
  })

  it('clears a pending inter-account timer immediately on disposal', async () => {
    const controller = new AbortController()
    const batch = deps({ signal: controller.signal })
    delete batch.wait
    vi.useFakeTimers()
    try {
      const pending = runTravelAll(
        [{ accountId: 'a', accountName: 'Alpha' }, { accountId: 'b', accountName: 'Beta' }],
        batch,
      )
      await vi.advanceTimersByTimeAsync(0)
      expect(vi.getTimerCount()).toBe(1)
      controller.abort()
      expect(vi.getTimerCount()).toBe(0)
      expect(await pending).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('pauses between accounts with the shared politeness gap', async () => {
    const waits: number[] = []
    const rows = await runTravelAll(
      [
        { accountId: 'a', accountName: 'Alpha' },
        { accountId: 'b', accountName: 'Beta' },
        { accountId: 'c', accountName: 'Gamma' },
      ],
      deps({ wait: async ms => { waits.push(ms) } }),
    )
    expect(rows).toHaveLength(3)
    expect(waits).toEqual([TRAVEL_BATCH_GAP_MS, TRAVEL_BATCH_GAP_MS])
  })
})
