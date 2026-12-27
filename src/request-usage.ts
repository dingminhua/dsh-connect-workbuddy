import type { WorkBuddyCredential } from './auth.ts'
import { conversationRequestIdForMessage } from './upstream.ts'
import type { WorkBuddyRegion, WorkBuddyUpstreamClient } from './upstream.ts'
import { parseRequestUsageTime, requestUsageDayStamp } from './request-usage-time.ts'

export const REQUEST_USAGE_DEADLINE_MS = 8_000
export const REQUEST_USAGE_MAX_ATTEMPTS = 4
export const REQUEST_USAGE_CLAIM_LIMIT = 4_096

const REQUEST_USAGE_ATTEMPT_OFFSETS_MS = [0, 1_000, 3_000, 7_000] as const

/** The conversation-request id carried by the official usage row, if known. */
export function requestUsageIdForMessage(responseId: string | undefined): string | undefined {
  return responseId === undefined || responseId === '' ? undefined : conversationRequestIdForMessage(responseId)
}

/**
 * Bounded, process-local attribution shared by ordinary positive streams and
 * zero-credit billing lookups. A row can be claimed exactly once while its id
 * remains in the table; oldest entries are evicted at the configured limit.
 */
export class RequestUsageClaims {
  private readonly ids = new Map<string, true>()

  constructor(readonly limit = REQUEST_USAGE_CLAIM_LIMIT) {
    if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error('invalid request-usage claim limit')
  }

  has(id: string): boolean {
    return this.ids.has(id)
  }

  /** Atomic check-and-claim for the synchronous exact-id match path. */
  claim(id: string): boolean {
    if (this.ids.has(id)) return false
    this.ids.set(id, true)
    while (this.ids.size > this.limit) {
      const oldest = this.ids.keys().next().value
      if (oldest === undefined) break
      this.ids.delete(oldest)
    }
    return true
  }

  get size(): number {
    return this.ids.size
  }
}

/** Apply a late positive settlement to the card's running turn summary. */
export function addSettledTurnCredit(summary: { total: number, last?: number }, credit: number): void {
  if (!Number.isFinite(credit) || credit <= 0) return
  summary.total += credit
  summary.last = credit
}

interface LookupRequestUsageCreditOptions {
  client: Pick<WorkBuddyUpstreamClient, 'fetchRequestUsage'>
  claims: RequestUsageClaims
  credential: WorkBuddyCredential
  region: WorkBuddyRegion
  modelId: string
  startedAtMs: number
  responseId?: string
  signal?: AbortSignal
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('request-usage lookup aborted', 'AbortError')
}

/** Resolve on abort even if a buggy/client adapter ignores the fetch signal. */
function withAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortReason(signal))
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      signal.removeEventListener('abort', onAbort)
      reject(abortReason(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      error => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

function waitForDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve()
  return new Promise<void>(resolve => {
    const finish = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    signal.addEventListener('abort', finish, { once: true })
  })
}

/**
 * Look up the real charge for an explicitly zero-credit international stream.
 *
 * Only the exact conversation-request id is eligible. There is deliberately no
 * model/time heuristic: a free or genuinely zero-credit request must never
 * inherit a nearby request's charge. The whole operation is bounded by one
 * deadline, at most four reads, and the caller's cancellation signal.
 */
export async function lookupRequestUsageCredit(options: LookupRequestUsageCreditOptions): Promise<number | undefined> {
  if (options.region !== 'global' || options.modelId === '' || options.signal?.aborted === true) return undefined
  const recordId = requestUsageIdForMessage(options.responseId)
  if (recordId === undefined || options.claims.has(recordId)) return undefined

  const startedAt = Date.now()
  const deadlineAt = startedAt + REQUEST_USAGE_DEADLINE_MS
  const timeout = new AbortController()
  const timer = setTimeout(() => timeout.abort(new DOMException('request-usage deadline exceeded', 'AbortError')), REQUEST_USAGE_DEADLINE_MS)
  const signal = options.signal === undefined ? timeout.signal : AbortSignal.any([options.signal, timeout.signal])
  try {
    for (const offset of REQUEST_USAGE_ATTEMPT_OFFSETS_MS) {
      if (signal.aborted) return undefined
      const waitMs = offset - (Date.now() - startedAt)
      if (waitMs > 0) await waitForDelay(Math.min(waitMs, Math.max(0, deadlineAt - Date.now())), signal)
      if (signal.aborted || Date.now() >= deadlineAt) return undefined
      try {
        const pending = options.client.fetchRequestUsage(options.credential, {
          startTime: requestUsageDayStamp(options.startedAtMs - 300_000, false),
          endTime: requestUsageDayStamp(Date.now() + 300_000, true),
          pageNum: 1,
          pageSize: 100,
        }, signal)
        const records = await withAbort(pending, signal)
        const exact = records.find(record => record.requestId === recordId)
        if (exact === undefined) continue
        return options.claims.claim(exact.requestId) ? exact.credit : undefined
      } catch {
        if (signal.aborted) return undefined
      }
    }
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

/** Parse a usage-row timestamp with the same zone contract as the query. */
export { parseRequestUsageTime }
