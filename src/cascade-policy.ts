/** CN chat admission. The account clock is upstream evidence; the pool clock is local policy. */
import { POOL_UNKNOWN_COOLDOWN_MS, poolExclusionOf, type WorkBuddyPoolMember } from './account-pool.ts'
import { parseRetryAfter, parseUpstreamResetAt } from './probe.ts'
import { businessCodeOf } from './upstream.ts'

export function rateResetAt(body: string, retryAfter: string | undefined, now: number): number {
  const header = parseRetryAfter(retryAfter ?? null, now)
  const reset = Math.max(parseUpstreamResetAt(body) ?? 0,
    header !== undefined && Number.isSafeInteger(header) && header <= 8.64e15 ? header : 0)
  return reset > now ? reset : now + POOL_UNKNOWN_COOLDOWN_MS
}

/** Merge a model-specific clock with a legacy single-measurement pool without rewriting it. */
export function chatPoolView(
  members: WorkBuddyPoolMember[], model: string, resets: ReadonlyMap<string, number>, now: number, floor: number,
): { members: WorkBuddyPoolMember[], retryAt?: number } {
  let earliest = Infinity
  let available = false
  const eligible = members.flatMap(member => {
    const { probe, ...rest } = member
    const confirmed = probe?.outcome === 'rate-limited' && businessCodeOf(probe.message ?? '') === 6004
    const row = confirmed && probe.modelId && probe.modelId !== model ? rest : member
    const until = resets.get(member.account.id) ?? 0
    const why = poolExclusionOf(row, now, floor)
    // A second exclusion (credit floor, expired credential, etc.) cannot erase a
    // known cooldown: with no usable member, that would re-enable the saved fallback.
    if (confirmed && why === 'rate-limited') {
      earliest = Math.min(earliest, Math.max(until, probe.retryAtMs ?? probe.atMs + POOL_UNKNOWN_COOLDOWN_MS))
    } else if (until > now) {
      earliest = Math.min(earliest, until)
    } else if (why === undefined) available = true
    return until > now ? [] : [row]
  })
  return available || !Number.isFinite(earliest) ? { members: eligible } : { members: eligible, retryAt: earliest }
}

/** The host can wait for this deadline without holding a streaming HTTP request open. */
export interface CascadePause {
  until: number
  accountReset?: number
}

export function pauseMessage(pause: CascadePause): string {
  const account = pause.accountReset === undefined
    ? '本地已暂停发送，未向上游重试。'
    : `上游 6004：当前账号被限流，账号冷却至 ${new Date(pause.accountReset).toISOString()}。未向其他账号重放。`
  return `[wb-cn-cooldown] ${account}国内池该模型最早可于 ${new Date(pause.until).toISOString()} 再试。建议先缩短上下文或降低并发。`
}
