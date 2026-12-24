/**
 * Multi-account Buddy cat travel (issue #463) — the domestic-only growth job.
 *
 * WorkBuddy records a trip's progress on the server; this plugin only advances
 * the state machine with deterministic API calls, exactly like the community
 * reference 88lin/workbuddy-auto-signin's `run_growth` does. One account per
 * row, serial with a small gap, every failure captured on its own row so one
 * bad account never hides the others. The credential comes from
 * `credentialForUse(id)` in the Host (refreshed on demand, never `resolve()`).
 *
 * THE STATE MACHINE (one call = "advance this account as far as is safe"):
 *   - `traveling`: read-only. No write, no state change. Report the
 *     destination and the ETA derived from the SERVER's `arrive_at` minus
 *     `server_now`; never compute a duration from `duration_hours`.
 *   - `arrived`: claim the reward FIRST. A failed or unconfirmed claim stops
 *     here — dispatching a new trip could overwrite the unclaimed reward.
 *     Only after a successful claim do we re-read the status: still `idle` and
 *     `daily_limit_reached === false` means a second trip may depart; the
 *     server's daily quota is never bypassed.
 *   - `idle`: only an explicit `daily_limit_reached: false` allows departure.
 *     A spent or unknown quota stops before reading config. Otherwise pick
 *     the first by `sort` then `id`, and depart with `location_id`.
 *   - anything else (unreadable status, empty state from a region with no
 *     Buddy module, an unknown state string): write NOTHING and report it.
 *
 * The known HTTP 403 business refusal `no active buddy` is a benign skip, not
 * a failure and not a credential rejection: the account simply has not adopted
 * a Buddy yet. Auto-adoption, the blind-box energy system and the international
 * region are deliberately outside this module's scope (issue #463).
 *
 * @module dsh-connect-workbuddy/growth-travel
 */

import type {
  WorkBuddyTravelClaimResult,
  WorkBuddyTravelLocation,
  WorkBuddyTravelStatus,
} from './upstream.ts'

/** One pool member as a travel batch addresses it. */
export interface TravelTarget {
  accountId: string
  accountName: string
}

/** Stable outcome values for the card's batch log. */
export type TravelRowStatus = 'departed' | 'claimed' | 'traveling' | 'skipped' | 'failed'

/** Why a row did not write anything. The card localizes these. */
export type TravelSkipReason = 'no-active-buddy' | 'daily-limit-reached'

/** One row of a travel batch. */
export interface TravelRow {
  accountId: string
  accountName: string
  status: TravelRowStatus
  /** Reward claimed on this run, when known (0 is a real value after a claim). */
  credit?: number
  /** Destination name when a trip is in flight, departed, or was just dispatched. */
  location?: string
  /** Server-provided arrival instant, epoch ms. */
  arriveAtMs?: number
  /** `arrive_at - server_now`, both from the same server response. */
  remainingMs?: number
  durationHours?: number
  /** Present only on a benign skip. */
  reason?: TravelSkipReason
  /** Human-readable detail for failures / unmodelled states. */
  message?: string
}

/** A travel outcome before the batch attaches the account identity. */
export type TravelAdvance = Omit<TravelRow, 'accountId' | 'accountName'>

/** The operations one account's state machine needs; injected for tests. */
export interface TravelOps {
  /** Shared by the manual and scheduled jobs; stop at every request boundary. */
  signal?: AbortSignal
  readStatus(credential: { accessToken: string }): Promise<WorkBuddyTravelStatus | undefined>
  readLocations(credential: { accessToken: string }): Promise<readonly WorkBuddyTravelLocation[] | undefined>
  depart(credential: { accessToken: string }, locationId: number): Promise<WorkBuddyTravelStatus>
  /** `undefined` means the response did not confirm the reward was claimed. */
  claim(credential: { accessToken: string }, recordId?: number): Promise<WorkBuddyTravelClaimResult | undefined>
  /** Whether a thrown error is the upstream's benign `no active buddy` refusal. */
  isNoBuddy?(error: unknown): boolean
}

/** Dependencies for the batch runner. */
export interface TravelBatchDeps extends TravelOps {
  credentialFor(accountId: string): Promise<{ accessToken: string } | undefined>
  wait?: (ms: number) => Promise<void>
}

/** Gap between accounts, same politeness as the check-in/redeem batches. */
export const TRAVEL_BATCH_GAP_MS = 400

/** The delay between background travel checks: the intrinsic trip length is 1–4 h. */
export const TRAVEL_IDLE_MS = 30 * 60_000

/**
 * Choose the destination with the lowest `sort`, breaking ties by `id`.
 * Upstream destinations have no strategic value (same duration/reward ranges);
 * the lowest `sort` is the reference's "first location" rule without trusting
 * the array order the gateway happened to serialize.
 */
export function pickTravelLocation(
  locations: readonly WorkBuddyTravelLocation[],
): WorkBuddyTravelLocation | undefined {
  let best: WorkBuddyTravelLocation | undefined
  for (const location of locations) {
    if (location.id === undefined || !Number.isFinite(location.id)) continue
    if (best === undefined) { best = location; continue }
    const sort = location.sort ?? Number.POSITIVE_INFINITY
    const bestSort = best.sort ?? Number.POSITIVE_INFINITY
    if (sort < bestSort || (sort === bestSort && location.id < best.id)) best = location
  }
  return best
}

/**
 * Time left before arrival, from the SERVER's two timestamps only. Absent when
 * the response did not carry both; the runner never falls back to local clock
 * arithmetic or `duration_hours`.
 */
export function travelRemainingMs(status: Pick<WorkBuddyTravelStatus, 'arriveAtMs' | 'serverNowMs'>): number | undefined {
  if (status.arriveAtMs === undefined || status.serverNowMs === undefined) return undefined
  return Math.max(0, status.arriveAtMs - status.serverNowMs)
}

function tripDetails(status: WorkBuddyTravelStatus): Pick<TravelRow, 'location' | 'arriveAtMs' | 'remainingMs' | 'durationHours'> {
  const remainingMs = travelRemainingMs(status)
  return {
    ...status.location?.name === undefined || status.location.name === '' ? {} : { location: status.location.name },
    ...status.arriveAtMs === undefined ? {} : { arriveAtMs: status.arriveAtMs },
    ...remainingMs === undefined ? {} : { remainingMs },
    ...status.durationHours === undefined ? {} : { durationHours: status.durationHours },
  }
}

function failure(message: string, credit?: number): TravelAdvance {
  return {
    status: 'failed',
    ...credit === undefined ? {} : { credit },
    message,
  }
}

/**
 * Read the destinations and dispatch one trip. `claimedCredit` / `claimedTrip`
 * describe the earlier claim in the same run, so a departure failure still
 * reports the reward that DID land instead of hiding it behind a bare error.
 */
async function dispatchTrip(
  credential: { accessToken: string },
  ops: TravelOps,
  claimedCredit: number,
  claimedTrip: boolean,
): Promise<TravelAdvance> {
  // Failed rows are rendered from `message` alone in the card's batch log, so
  // the claimed reward has to be named in the message too when a later step
  // fails; the structured `credit` stays on the row for API callers.
  const claimedPrefix = claimedTrip ? `reward claimed (+${claimedCredit}); ` : ''
  let locations: readonly WorkBuddyTravelLocation[] | undefined
  try {
    ops.signal?.throwIfAborted()
    locations = await ops.readLocations(credential)
  } catch (error: unknown) {
    return failure(`${claimedPrefix}travel config unreadable: ${String(error)}`, claimedTrip ? claimedCredit : undefined)
  }
  if (locations === undefined) {
    return failure(`${claimedPrefix}travel config was not readable`, claimedTrip ? claimedCredit : undefined)
  }
  const target = pickTravelLocation(locations)
  if (target === undefined) {
    return failure(`${claimedPrefix}no travel destination returned by the server`, claimedTrip ? claimedCredit : undefined)
  }
  let departed: WorkBuddyTravelStatus
  try {
    ops.signal?.throwIfAborted()
    departed = await ops.depart(credential, target.id)
  } catch (error: unknown) {
    if (ops.isNoBuddy?.(error) === true) {
      if (claimedTrip) {
        return {
          status: 'claimed',
          credit: claimedCredit,
          reason: 'no-active-buddy',
          message: 'no active Buddy to dispatch',
        }
      }
      return { status: 'skipped', reason: 'no-active-buddy', message: 'no active Buddy; adopt one in the official client first' }
    }
    return failure(`${claimedPrefix}dispatch failed: ${String(error)}`, claimedTrip ? claimedCredit : undefined)
  }
  // A depart response normally repeats the location and `arrive_at`, but an
  // older gateway may omit them — fall back to the destination we asked for
  // and omit the ETA rather than inventing one.
  const location = departed.location ?? target
  const details = tripDetails(departed)
  const merged: Pick<TravelRow, 'location' | 'arriveAtMs' | 'remainingMs' | 'durationHours'> = {
    ...(location.name === '' ? {} : { location: location.name }),
    ...details,
  }
  if (claimedTrip) return { status: 'claimed', credit: claimedCredit, ...merged }
  return { status: 'departed', ...merged }
}

/**
 * Advance ONE account by at most one claim and one dispatch. Never throws for
 * a modeled failure; the batch wraps an unexpected throw into a failed row.
 */
export async function advanceTravel(
  credential: { accessToken: string },
  ops: TravelOps,
): Promise<TravelAdvance> {
  let status: WorkBuddyTravelStatus | undefined
  try {
    ops.signal?.throwIfAborted()
    status = await ops.readStatus(credential)
  } catch (error: unknown) {
    return failure(`travel status unreadable: ${String(error)}`)
  }
  if (status === undefined) return failure('travel status was not readable')

  if (status.state === 'traveling') {
    // Read-only: a trip is already in flight, so any write here could overwrite
    // the server-side progress. The ETA comes from the server's clock pair.
    return { status: 'traveling', ...tripDetails(status) }
  }

  if (status.state === 'arrived') {
    let claim: WorkBuddyTravelClaimResult | undefined
    try {
      ops.signal?.throwIfAborted()
      claim = await ops.claim(credential, status.recordId)
    } catch (error: unknown) {
      // Do NOT dispatch on a failed claim: the reward would be overwritten.
      return failure(`claim: ${String(error)}`)
    }
    if (claim === undefined) {
      // An empty 200/code 0 response is NOT proof the reward was claimed. A
      // real zero reward carries `reward_credit: 0`; without a confirmed claim
      // stop here rather than reading a status that could allow a dispatch.
      return failure('claim was not confirmed (response carried no reward); no new trip dispatched')
    }
    // Re-read after the claim so the next-trip decision is based on the
    // server's current state and quota, not on the arrived snapshot from before
    // the claim. If the re-read fails, stop with the claimed reward reported.
    let after: WorkBuddyTravelStatus | undefined
    try {
      ops.signal?.throwIfAborted()
      after = await ops.readStatus(credential)
    } catch {
      after = undefined
    }
    if (after === undefined) {
      return {
        status: 'claimed',
        credit: claim.rewardCredit,
        message: 'could not re-read status for the next trip',
      }
    }
    if (after.state === 'idle' && after.dailyLimitReached === false) {
      return dispatchTrip(credential, ops, claim.rewardCredit, true)
    }
    return { status: 'claimed', credit: claim.rewardCredit }
  }

  if (status.state === 'idle') {
    if (status.dailyLimitReached === true) {
      return { status: 'skipped', reason: 'daily-limit-reached', message: 'daily travel quota already used' }
    }
    if (status.dailyLimitReached !== false) return failure('daily travel quota is unknown; no trip dispatched')
    return dispatchTrip(credential, ops, 0, false)
  }

  // An empty state is what the international gateway's empty `data: {}`
  // reduces to. The Host should never route it here, but if a hand-edited
  // profile or an upstream change does, report it without a single write.
  return failure(
    status.state === ''
      ? 'travel module returned no state (Buddy not adopted or unsupported region?)'
      : `unrecognized travel state: ${status.state}`,
  )
}

/** Release the inter-account timer immediately on plugin disposal. */
function waitForGap(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(finish, ms)
    function finish(): void {
      clearTimeout(timer)
      signal?.removeEventListener('abort', finish)
      resolve()
    }
    signal?.addEventListener('abort', finish, { once: true })
  })
}

/**
 * Advance every target, one account at a time. Never throws: each missing
 * credential, transport error or business failure becomes that account's own
 * row so the batch keeps going. Disposal stops the whole batch, even if an
 * in-flight credential lookup or request ignores cancellation and resolves.
 */
export async function runTravelAll(
  targets: readonly TravelTarget[],
  deps: TravelBatchDeps,
): Promise<TravelRow[]> {
  const rows: TravelRow[] = []
  let issued = 0
  for (const target of targets) {
    if (deps.signal?.aborted) break
    const base = { accountId: target.accountId, accountName: target.accountName }
    let credential
    try {
      credential = await deps.credentialFor(target.accountId)
    } catch (error: unknown) {
      rows.push({ ...base, status: 'failed', message: String(error) })
      continue
    }
    if (deps.signal?.aborted) break
    if (credential === undefined) {
      rows.push({ ...base, status: 'failed', message: 'no stored credential for this account' })
      continue
    }
    if (issued > 0) {
      await (deps.wait ?? waitForGap)(TRAVEL_BATCH_GAP_MS, deps.signal)
      if (deps.signal?.aborted) break
    }
    issued += 1
    try {
      const result = await advanceTravel(credential, deps)
      rows.push({ ...base, ...result })
    } catch (error: unknown) {
      rows.push({ ...base, status: 'failed', message: String(error) })
    }
  }
  return rows
}
