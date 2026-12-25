import { describe, expect, it, vi } from 'vitest'
import {
  checkinAllAccounts,
  POOL_BATCH_GAP_MS,
  probeUpdatesOf,
  testAllAccounts,
} from '../src/account-pool-run.ts'
import type {
  WorkBuddyPoolRunnerDeps,
  WorkBuddyPoolTarget,
  WorkBuddyPoolTestRow,
} from '../src/account-pool-run.ts'
import type { WorkBuddyCredential } from '../src/auth.ts'
import type { WorkBuddyProbeResult } from '../src/probe.ts'
import { probeModel } from '../src/probe.ts'

function credential(id: string): WorkBuddyCredential {
  return {
    accessToken: `access-${id}`,
    refreshToken: `refresh-${id}`,
    expiresAtMs: Date.now() + 86_400_000,
    domain: 'www.codebuddy.cn',
    uid: `uid-${id}`,
    uin: id,
    nickname: id,
    source: 'desktop',
    owner: 'plugin',
    filePath: `/tmp/${id}.info`,
  }
}

const TARGETS: readonly WorkBuddyPoolTarget[] = [
  { accountId: 'a', accountName: 'Alpha', credentialOwner: 'plugin' },
  { accountId: 'b', accountName: 'Beta', credentialOwner: 'plugin' },
  { accountId: 'c', accountName: 'Gamma', credentialOwner: 'plugin' },
]

/** Credentials by account id; a missing entry simulates an unreachable store. */
function credentialsFor(ids: readonly string[]): WorkBuddyPoolRunnerDeps['credentialFor'] {
  return async (accountId: string) => ids.includes(accountId) ? credential(accountId) : undefined
}

/** A runner double with no real delays and per-account scripted answers. */
function runner(
  overrides: Partial<WorkBuddyPoolRunnerDeps> & {
    checked?: Record<string, boolean>
  } = {},
): WorkBuddyPoolRunnerDeps & { calls: string[] } {
  const calls: string[] = []
  // Mutable on purpose: a successful claim flips today's check-in state, so the
  // post-claim status re-read observes the transition the real upstream makes.
  const checked: Record<string, boolean> = { ...overrides.checked }
  const fetchCheckinStatus = overrides.fetchCheckinStatus ?? (async (cred: WorkBuddyCredential) => {
    calls.push(`status:${cred.uin}`)
    return {
      active: true,
      todayCheckedIn: checked[cred.uin ?? ''] === true,
      streakDays: 1,
      dailyCredit: 60,
      todayCredit: 0,
      isStreakDay: false,
      nextStreakDay: 2,
      streakBonusDays: 0,
      streakBonusCredit: 0,
    }
  })
  const claimDailyCheckin = overrides.claimDailyCheckin ?? (async (cred: WorkBuddyCredential) => {
    calls.push(`claim:${cred.uin}`)
    return { credit: 60, streakDays: 7 }
  })
  return {
    calls,
    credentialFor: overrides.credentialFor ?? credentialsFor(['a', 'b', 'c']),
    fetchCheckinStatus,
    claimDailyCheckin: async (cred: WorkBuddyCredential) => {
      const claim = await claimDailyCheckin(cred)
      checked[cred.uin ?? ''] = true
      return claim
    },
    probe: overrides.probe ?? (async (cred: WorkBuddyCredential, modelId: string) => {
      calls.push(`probe:${cred.uin}:${modelId}`)
      return { modelId, outcome: 'ok', elapsedMs: 1_000 } as WorkBuddyProbeResult
    }),
    wait: async () => {},
  }
}

describe('checkinAllAccounts', () => {
  it('never reads or claims through desktop/import credentials', async () => {
    const deps = runner()
    const rows = await checkinAllAccounts([
      { accountId: 'desktop-1', accountName: 'Desktop', credentialOwner: 'desktop' },
      { accountId: 'import-1', accountName: 'Import', credentialOwner: 'import' },
      { accountId: 'a', accountName: 'Plugin', credentialOwner: 'plugin' },
    ], deps)

    expect(rows.map(row => row.status)).toEqual(['skipped', 'skipped', 'claimed'])
    expect(rows[0]?.reason).toBe('read-only')
    // status → claim → status: the successful claim is re-read to confirm it.
    expect(deps.calls).toEqual(['status:a', 'claim:a', 'status:a'])
    expect(rows[0]?.message).toContain('read-only')
  })

  it('re-checks the resolved credential owner before claiming', async () => {
    const desktop = { ...credential('desktop-1'), owner: 'desktop' as const }
    const deps = runner({ credentialFor: async () => desktop })
    const rows = await checkinAllAccounts([
      { accountId: 'desktop-1', accountName: 'Desktop', credentialOwner: 'plugin' },
    ], deps)

    expect(rows[0]?.status).toBe('skipped')
    expect(deps.calls).toEqual([])
  })

  it('claims for every account that has not checked in', async () => {
    const deps = runner()
    const rows = await checkinAllAccounts(TARGETS, deps)
    expect(rows.map(row => row.status)).toEqual(['claimed', 'claimed', 'claimed'])
    expect(rows[0]?.credit).toBe(60)
    expect(rows[0]?.streakDays).toBe(7)
    // Each claim is followed by one status readback before success is recorded.
    for (const id of ['a', 'b', 'c']) {
      expect(deps.calls.filter(call => call === `status:${id}`)).toHaveLength(2)
    }
  })

  it('does not pre-skip an enterprise hint when upstream says check-in is active (#504)', async () => {
    // enterpriseId is not an authoritative capability flag: personal accounts
    // can carry a stale or upstream-assigned value. Ask the activity status.
    const deps = runner()
    const rows = await checkinAllAccounts([
      { accountId: 'a', accountName: 'Alpha', credentialOwner: 'plugin' },
      { accountId: 'b', accountName: 'Beta', enterprise: true, credentialOwner: 'plugin' },
      { accountId: 'c', accountName: 'Gamma', credentialOwner: 'plugin' },
    ], deps)
    expect(rows.map(row => row.status)).toEqual(['claimed', 'claimed', 'claimed'])
    expect(deps.calls).toContain('status:b')
    expect(deps.calls).toContain('claim:b')
  })

  it('reports enterprise unsupported only when the activity is inactive (#504)', async () => {
    const enterprise = { ...credential('b'), enterpriseId: 'ent-1' }
    const fetchStatus = vi.fn(async () => ({ active: false }) as never)
    const deps = runner({
      credentialFor: async () => enterprise,
      fetchCheckinStatus: fetchStatus,
    })
    const rows = await checkinAllAccounts([
      { accountId: 'b', accountName: 'Beta', enterprise: true, credentialOwner: 'plugin' },
    ], deps)
    expect(rows[0]?.status).toBe('skipped')
    expect(rows[0]?.message).toContain('enterprise')
    expect(fetchStatus).toHaveBeenCalledTimes(1)
  })

  it('does not charge the batch gap for a skipped row', async () => {
    // The gap spaces REQUESTS; a row that issues none must not delay the next.
    let waits = 0
    const deps = { ...runner(), wait: async () => { waits += 1 } }
    await checkinAllAccounts([
      { accountId: 'b', accountName: 'Beta', credentialOwner: 'desktop' },
      { accountId: 'a', accountName: 'Alpha', credentialOwner: 'plugin' },
      { accountId: 'c', accountName: 'Gamma', credentialOwner: 'plugin' },
    ], deps)
    expect(waits).toBe(1)
  })

  it('does NOT send a claim for an account already checked in today', async () => {
    // Idempotence is the point: a second press must not re-claim, and the row
    // must say why rather than reporting a failure.
    const deps = runner({ checked: { b: true } })
    const rows = await checkinAllAccounts(TARGETS, deps)
    expect(rows.map(row => row.status)).toEqual(['claimed', 'already', 'claimed'])
    expect(deps.calls).not.toContain('claim:b')
    expect(deps.calls).toContain('claim:a')
  })

  it('continues the batch when one account fails, reporting it on its row', async () => {
    // One dead account must not hide the other accounts' outcomes.
    const deps = runner({
      credentialFor: credentialsFor(['a', 'c']),
    })
    const rows = await checkinAllAccounts(TARGETS, deps)
    expect(rows.map(row => row.status)).toEqual(['claimed', 'failed', 'claimed'])
    expect(rows[1]?.message).toContain('no stored credential')
    expect(deps.calls).toContain('claim:c')
  })

  it('reports a claim error as that account failed, without aborting', async () => {
    const deps = runner({
      claimDailyCheckin: async (cred: WorkBuddyCredential) => {
        if (cred.uin === 'b') throw new Error('upstream 502')
        return { credit: 60, streakDays: 7 }
      },
    })
    const rows = await checkinAllAccounts(TARGETS, deps)
    expect(rows.map(row => row.status)).toEqual(['claimed', 'failed', 'claimed'])
    expect(rows[1]?.message).toBe('upstream 502')
  })

  it('reports failed when the post-claim readback still says todayCheckedIn is false', async () => {
    // The upstream can answer the claim with code 0 ("already claimed") without
    // the reward actually landing. A clean claim response is not proof: only the
    // readback may turn the row into `claimed`, otherwise the day would be
    // remembered as done while the credits never arrived.
    const statusReads: string[] = []
    const deps = runner({
      fetchCheckinStatus: async (cred: WorkBuddyCredential) => {
        statusReads.push(cred.uin ?? '')
        return {
          active: true,
          todayCheckedIn: false,
          streakDays: 1,
          dailyCredit: 60,
          todayCredit: 0,
          isStreakDay: false,
          nextStreakDay: 2,
          streakBonusDays: 0,
          streakBonusCredit: 0,
        }
      },
    })
    const rows = await checkinAllAccounts([TARGETS[0] as WorkBuddyPoolTarget], deps)
    expect(statusReads).toEqual(['a', 'a'])
    expect(deps.calls).toEqual(['claim:a'])
    expect(rows[0]?.status).toBe('failed')
    expect(rows[0]?.message).toContain('not confirmed')
    // A failed row must not carry the unearned credit/streak as if it landed.
    expect(rows[0]?.credit).toBeUndefined()
    expect(rows[0]?.streakDays).toBeUndefined()
  })

  it('reports failed when the post-claim status readback throws', async () => {
    // Claim succeeded but could not be confirmed: still not a success row, so
    // the day is not recorded as done and the next tick may verify it.
    let reads = 0
    const deps = runner({
      fetchCheckinStatus: async (cred: WorkBuddyCredential) => {
        reads += 1
        if (reads > 1) throw new Error('readback unavailable')
        return {
          active: true,
          todayCheckedIn: false,
          streakDays: 1,
          dailyCredit: 60,
          todayCredit: 0,
          isStreakDay: false,
          nextStreakDay: 2,
          streakBonusDays: 0,
          streakBonusCredit: 0,
        }
      },
    })
    const rows = await checkinAllAccounts([TARGETS[0] as WorkBuddyPoolTarget], deps)
    expect(reads).toBe(2)
    expect(deps.calls).toEqual(['claim:a'])
    expect(rows[0]?.status).toBe('failed')
    expect(rows[0]?.message).toBe('readback unavailable')
    expect(rows[0]?.credit).toBeUndefined()
  })

  it('treats an inactive check-in window as failed, not as already-claimed', async () => {
    const deps = runner({
      fetchCheckinStatus: async (cred: WorkBuddyCredential) => ({
        active: false,
        todayCheckedIn: cred.uin === 'a',
        streakDays: 0,
        dailyCredit: 0,
        todayCredit: 0,
        isStreakDay: false,
        nextStreakDay: 0,
        streakBonusDays: 0,
        streakBonusCredit: 0,
      }),
    })
    const rows = await checkinAllAccounts(TARGETS, deps)
    // "already checked in today" would be a different, false claim when the
    // activity is closed.
    expect(rows.map(row => row.status)).toEqual(['failed', 'failed', 'failed'])
    expect(rows[0]?.message).toContain('not active')
  })

  it('runs strictly in order, one account at a time', async () => {
    const deps = runner()
    await checkinAllAccounts(TARGETS, deps)
    expect(deps.calls).toEqual([
      'status:a', 'claim:a', 'status:a',
      'status:b', 'claim:b', 'status:b',
      'status:c', 'claim:c', 'status:c',
    ])
  })

  it('pauses between accounts but not before the first', async () => {
    const waits: number[] = []
    const deps = { ...runner(), wait: async (ms: number) => { waits.push(ms) } }
    await checkinAllAccounts(TARGETS, deps)
    expect(waits).toEqual([POOL_BATCH_GAP_MS, POOL_BATCH_GAP_MS])
  })

  it('handles an empty pool', async () => {
    expect(await checkinAllAccounts([], runner())).toEqual([])
  })

  it('handles a pool of one', async () => {
    const deps = runner()
    const rows = await checkinAllAccounts([TARGETS[0] as WorkBuddyPoolTarget], deps)
    expect(rows).toHaveLength(1)
    expect(deps.calls).toEqual(['status:a', 'claim:a', 'status:a'])
  })
})

describe('testAllAccounts', () => {
  it('never chats through desktop/import credentials and does not store the skip', async () => {
    const deps = runner()
    const seen: string[] = []
    const rows = await testAllAccounts([
      { accountId: 'desktop-1', accountName: 'Desktop', credentialOwner: 'desktop' },
      { accountId: 'import-1', accountName: 'Import', credentialOwner: 'import' },
      { accountId: 'a', accountName: 'Plugin', credentialOwner: 'plugin' },
    ], 'hy3', deps, row => seen.push(row.accountId))

    expect(rows.map(row => row.result.outcome)).toEqual(['skipped', 'skipped', 'ok'])
    expect(deps.calls).toEqual(['probe:a:hy3'])
    expect(seen).toEqual(['desktop-1', 'import-1', 'a'])
    expect(rows[0]?.result.message).toContain('chat probe skipped')
    expect(probeUpdatesOf(rows)).not.toHaveProperty('desktop-1')
    expect(probeUpdatesOf(rows)).not.toHaveProperty('import-1')
  })

  it('re-checks the resolved credential owner before chatting', async () => {
    const desktop = { ...credential('desktop-1'), owner: 'desktop' as const }
    const deps = runner({ credentialFor: async () => desktop })
    const rows = await testAllAccounts([
      { accountId: 'desktop-1', accountName: 'Desktop', credentialOwner: 'plugin' },
    ], 'hy3', deps)

    expect(rows[0]?.result.outcome).toBe('skipped')
    expect(deps.calls).toEqual([])
  })

  it('probes every account against the given model', async () => {
    const deps = runner()
    const rows = await testAllAccounts(TARGETS, 'deepseek-v4.1-flash', deps)
    expect(rows).toHaveLength(3)
    expect(rows.every(row => row.result.outcome === 'ok')).toBe(true)
    expect(deps.calls).toEqual([
      'probe:a:deepseek-v4.1-flash',
      'probe:b:deepseek-v4.1-flash',
      'probe:c:deepseek-v4.1-flash',
    ])
  })

  it('keeps one account failure from aborting the batch', async () => {
    const deps = runner({
      credentialFor: credentialsFor(['a', 'c']),
    })
    const rows = await testAllAccounts(TARGETS, 'm', deps)
    expect(rows.map(row => row.result.outcome))
      .toEqual(['ok', 'credential-rejected', 'ok'])
    expect(deps.calls).toContain('probe:c:m')
  })

  it('records a per-account probe outcome without collapsing the batch', async () => {
    const deps = runner({
      probe: async (cred: WorkBuddyCredential, modelId: string) =>
        cred.uin === 'b'
          ? { modelId, outcome: 'rate-limited', retryAtMs: Date.now() + 60_000 }
          : { modelId, outcome: 'ok' },
    })
    const rows = await testAllAccounts(TARGETS, 'm', deps)
    expect(rows.map(row => row.result.outcome)).toEqual(['ok', 'rate-limited', 'ok'])
  })

  it('never throws when the credential store itself throws', async () => {
    // The property this pins is BATCH CONTINUITY: one unreadable account must
    // not hide the other rows. What it must NOT pin is the CLASSIFICATION — see
    // the two tests below, which split the old assertion in half because
    // reporting a store fault as `credential-rejected` was itself a defect.
    const deps = runner({
      credentialFor: async () => { throw new Error('store exploded') },
    })
    const rows = await testAllAccounts(TARGETS, 'm', deps)
    expect(rows).toHaveLength(3)
    expect(rows[0]?.result.message).toBe('store exploded')
  })

  it('does not blame the account when the credential STORE throws (issue #195)', async () => {
    // A local disk fault is not an upstream verdict about this account.
    //
    // This row used to be `credential-rejected`, the one outcome `exclusionOf`
    // excludes with NO cooldown: the account left the pool PERMANENTLY, and the
    // card explained it as "sign in again" while the sign-in was perfectly fine.
    // A one-off `EIO` on the vault file idled a healthy account forever — worse
    // than issue #193's half-hour, and aimed at a fix that cannot work.
    const deps = runner({
      credentialFor: async () => { throw new Error('store exploded') },
    })
    const rows = await testAllAccounts([TARGETS[0]!], 'm', deps)
    expect(rows[0]?.result.outcome).not.toBe('credential-rejected')
    // `failed`, not `unavailable`: the latter renders as "cannot reach the
    // upstream", which names the wrong party. Nothing was ever sent.
    expect(rows[0]?.result.outcome).toBe('failed')
  })

  it('marks a credential-store fault as status 0, so it is never persisted', async () => {
    // `status: 0` is the codebase's convention for "the request never landed",
    // and it is what makes `probeUpdatesOf` DROP the row. That is the honest
    // outcome: we learned nothing about this account, so it keeps its previous
    // measurement instead of acquiring a new (and wrong) one.
    const deps = runner({
      credentialFor: async () => { throw new Error('store exploded') },
    })
    const rows = await testAllAccounts([TARGETS[0]!], 'm', deps)
    expect(rows[0]?.result.status).toBe(0)
    expect(probeUpdatesOf(rows)).toEqual({})
  })

  it('runs strictly serially', async () => {
    let inFlight = 0
    let maxInFlight = 0
    const deps = runner({
      probe: async (cred: WorkBuddyCredential, modelId: string) => {
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        await new Promise(resolve => setTimeout(resolve, 1))
        inFlight -= 1
        return { modelId, outcome: 'ok' }
      },
    })
    await testAllAccounts(TARGETS, 'm', deps)
    expect(maxInFlight).toBe(1)
  })

  it('handles an empty pool without probing anything', async () => {
    const probe = vi.fn()
    const deps = runner({ probe })
    expect(await testAllAccounts([], 'm', deps)).toEqual([])
    expect(probe).not.toHaveBeenCalled()
  })
})

describe('probeUpdatesOf', () => {
  const row = (accountId: string, result: WorkBuddyProbeResult): WorkBuddyPoolTestRow =>
    ({ accountId, accountName: accountId, result })

  // This writer is one of the TWO sites that record the same account, and they
  // overwrite each other. Its label is what makes a later live failure legible:
  // the record then says the account was deliberately measured, so the change
  // has an explanation on screen instead of looking like the file rolled back.
  it('labels every measured row as a test batch', () => {
    const updates = probeUpdatesOf([
      row('alpha', { modelId: 'm', outcome: 'ok' }),
      row('beta', { modelId: 'm', outcome: 'rate-limited', retryAtMs: 123 }),
    ])
    expect(updates['alpha']?.source).toBe('test-batch')
    expect(updates['beta']?.source).toBe('test-batch')
  })

  it('carries outcome, retry time and message through unchanged', () => {
    // Pinned beside the label so a future edit cannot fix the label by breaking
    // the fields the routing actually reads.
    const updates = probeUpdatesOf([
      row('alpha', { modelId: 'm', outcome: 'rate-limited', retryAtMs: 456, message: 'code 6004' }),
    ])
    expect(updates['alpha']).toMatchObject({
      outcome: 'rate-limited',
      retryAtMs: 456,
      message: 'code 6004',
      source: 'test-batch',
    })
  })

  it('omits a transport failure entirely rather than labelling it', () => {
    // A row rejected before the model was reached says nothing about the
    // account, so it must not be recorded at all — with or without a label.
    const updates = probeUpdatesOf([
      row('alpha', { modelId: 'm', outcome: 'credential-rejected', message: 'no stored credential for uid-x' }),
      row('beta', { modelId: 'm', outcome: 'ok' }),
    ])
    expect(updates['alpha']).toBeUndefined()
    expect(updates['beta']?.source).toBe('test-batch')
  })

  it('stamps one time for the whole batch', () => {
    // The card reads this as "tested N minutes ago"; a per-row timestamp would
    // make the rows of one batch disagree with each other.
    const updates = probeUpdatesOf([
      row('alpha', { modelId: 'm', outcome: 'ok' }),
      row('beta', { modelId: 'm', outcome: 'ok' }),
    ])
    expect(updates['alpha']?.atMs).toBe(updates['beta']?.atMs)
  })

  /**
   * One probe timeout used to empty the whole pool.
   *
   * A probe that times out comes back `status: 0` with a `transport error`
   * message. That is a statement about the NETWORK, not the account — but it was
   * persisted as a real measurement, and since it carries no `retryAtMs` the
   * pool fell back to the 30-minute POOL_UNKNOWN_COOLDOWN_MS. Healthy accounts
   * were benched, every request answered "池中已无可用账号", and because nothing
   * re-probes an excluded member the pool stayed empty until the cooldown lapsed
   * on its own.
   */
  it('omits a probe that never reached an HTTP response (status 0)', () => {
    const updates = probeUpdatesOf([
      row('alpha', {
        modelId: 'hy3',
        outcome: 'unavailable',
        status: 0,
        message: 'transport error: Error: no response within 10000ms',
      }),
      row('beta', {
        modelId: 'hy3',
        outcome: 'unavailable',
        status: 0,
        message: 'transport error: TypeError: fetch failed',
      }),
      row('gamma', { modelId: 'hy3', outcome: 'ok' }),
    ])
    // A TIMEOUT says nothing about the account — dropped, so a healthy account
    // is not benched for half an hour (#193/#195). But a REAL `fetch failed` is
    // exactly what the manual "test" button must measure (#339): it is kept with
    // an explicit 60s cooldown, not the 30-minute fallback.
    expect(updates['alpha'], 'a timeout was persisted').toBeUndefined()
    expect(updates['beta']?.outcome).toBe('unavailable')
    expect(updates['beta']?.source).toBe('test-batch')
    expect(updates['beta']?.retryAtMs).toBeGreaterThan(Date.now() + 59_000)
    expect(updates['beta']?.retryAtMs).toBeLessThanOrEqual(Date.now() + 60_000)
    // The account that actually answered is still measured.
    expect(updates['gamma']?.source).toBe('test-batch')
  })

  it('still records a 5xx, which the gateway DID answer', () => {
    // The other direction of the same rule, pinned so a future edit cannot widen
    // `isTransportFailure` into swallowing real upstream verdicts: a 5xx means
    // the gateway formed an opinion about this account, so the row is a real
    // measurement and must be kept. Excluding it would hide a broken account.
    const updates = probeUpdatesOf([
      row('alpha', { modelId: 'm', outcome: 'unavailable', status: 502, message: 'bad gateway' }),
    ])
    expect(updates['alpha']?.outcome).toBe('unavailable')
    expect(updates['alpha']?.source).toBe('test-batch')
  })

  it('drops the row a real probeModel catch produces when identity work throws (issue #195)', async () => {
    // The third door onto the same outage, asserted END TO END.
    //
    // A hand-built `status: 0` row would pass with or without the fix — it is
    // the shape the fix is supposed to produce, so building it by hand proves
    // nothing. What matters is that the REAL `probeModel` catch emits a row this
    // writer drops, so the test drives `probeModel` and feeds its actual output
    // through `probeUpdatesOf`.
    //
    // Before the fix the catch omitted `status`, `status === 0` did not match,
    // and the row was persisted — a 30-minute bench for a healthy account, the
    // same outage as #193.
    const result = await probeModel({
      client: { probeChat: async () => { throw new Error('device-profile read exploded') } },
      credential: credential('alpha'),
      modelId: 'hy3',
      nowMs: Date.now(),
    })
    const updates = probeUpdatesOf([
      { accountId: 'alpha', accountName: 'alpha', result },
      row('beta', { modelId: 'hy3', outcome: 'ok' }),
    ])
    expect(updates['alpha']).toBeUndefined()
    expect(updates['beta']?.source).toBe('test-batch')
  })
})
