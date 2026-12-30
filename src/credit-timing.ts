/**
 * When credits are about to be LOST, shared by the ranking and every surface
 * that warns about it.
 *
 * One window, one rule, one module. These used to be two independent questions
 * asked from two places: `rankPool` decided "who serves" from the packages
 * themselves, while `expiringSoon` (a number the billing read pre-computed for
 * one-off packages only) decided "what to warn about". Issue #344 changed the
 * first and left the second, so the pool could rank an account first BECAUSE a
 * monthly allowance was about to reset there, while that account's row said
 * nothing was lapsing — the same facts stated two ways on one screen.
 *
 * WHY THE MONTHLY RESET COUNTS AS A LOSS. A personal monthly package
 * (`CapacityType 4`) renews every cycle and never expires, so it is not an
 * expiry — but the UNSPENT POINTS in the current cycle are erased at the reset
 * rather than carried over. "The balance is about to disappear" is the fact the
 * warning is about; whether the upstream calls it expiry or reset only decides
 * which clock to read.
 *
 * @module dsh-connect-workbuddy/credit-timing
 */

/**
 * Default window for one-off expiry notices and automatic pool priority (72
 * hours). A region's `pool.expiringSoonDays` setting overrides it; pass the
 * configured window explicitly rather than reading this constant.
 */
export const CREDIT_SOON_MS = 72 * 60 * 60 * 1000

/** The package fields the monthly rule reads; both the host and the card carry them. */
export interface MonthlyResetPackage {
  /** `CapacityType 4`: refreshed every cycle and never expires. */
  readonly monthly: boolean
  /** Unspent balance of the CURRENT cycle, from the cycle family. */
  readonly remain: number
  /** Next cycle start (the refresh point) in ms; only on monthly packages. */
  readonly refreshAtMs?: number
}

/** How many credits a monthly reset will erase within the window, and when. */
export interface MonthlyAtRisk {
  /**
   * Unspent cycle balance across every monthly package whose reset is inside
   * the window. `0` means "nothing monthly is about to be lost" — which is a
   * measurement, so callers must not report it for an account they never read.
   */
  readonly amount: number
  /** The earliest of those resets, present only when `amount > 0`. */
  readonly earliestMs?: number
}

/**
 * The monthly allowance a reset is about to erase, evaluated at `nowMs`.
 *
 * Deliberately takes `nowMs` instead of reading the clock: the ranking is pure
 * and its callers pass the instant a decision is being made for, and BOTH
 * halves must agree on that instant. The window is re-evaluated at every
 * selection rather than trusted from the billing read, because a snapshot taken
 * an hour ago can have entered (or passed) the window since.
 *
 * Ignores, per package: non-monthly kinds (a one-off gift lapses at its own
 * `ExpiredTime`, which is the caller's other clock), a zero or negative
 * remaining balance (nothing to lose), a missing or non-finite refresh point
 * (nothing to compare), and a refresh that is already in the past (that cycle
 * is gone; the next read will carry a new one).
 *
 * WHY `enterprise` IS AN INPUT AND NOT THE CALLER'S JOB. An enterprise tenant's
 * allowance is a shared/contractual quota, not the user's own monthly
 * allowance, so neither the ranking nor the warnings count it as lapsing — that
 * decision is #344's and #346 follows it. The gate lives HERE because the two
 * readers otherwise had to remember it separately, and one of them did not:
 * the enterprise branch of `fetchCredits` returns before this rule is ever
 * computed, so the billing answer carries no `resettingSoon`, while the pool
 * row re-derives the figure from the packages it stored — which for an
 * enterprise account is a single `monthly: true` row. The result was one
 * account described two ways on one screen: the row announced "500 credits
 * lost within 3 days" from a plan the ranking deliberately ignores. Passing the
 * flag in makes the disagreement unrepresentable instead of something every
 * future call site has to remember.
 *
 * `windowMs` is how far ahead a reset counts as at-risk. It defaults to the
 * shared 72 hours; the ranking passes the configured `pool.expiringSoonDays`
 * value so the ranking and the warning surfaces use the same window.
 */
export function monthlyAtRiskOf(
  packages: readonly MonthlyResetPackage[] | undefined,
  nowMs: number,
  // Enterprise cycle resets are RENEWALS of a fixed allotment, not a personal
  // monthly allowance that is lost if unused. The ranking already excludes
  // enterprise members; the warning path must apply the same rule (#346).
  enterprise = false,
  windowMs = CREDIT_SOON_MS,
): MonthlyAtRisk {
  // Stated once, before the loop, so the reason is not implied by a filter
  // buried inside it.
  if (enterprise) return { amount: 0 }
  let amount = 0
  let earliestMs: number | undefined
  for (const pack of packages ?? []) {
    if (!pack.monthly) continue
    if (!Number.isFinite(pack.remain) || pack.remain <= 0) continue
    const refreshAtMs = pack.refreshAtMs
    if (refreshAtMs === undefined || !Number.isFinite(refreshAtMs)) continue
    const untilReset = refreshAtMs - nowMs
    if (!(untilReset > 0 && untilReset <= windowMs)) continue
    amount += pack.remain
    if (earliestMs === undefined || refreshAtMs < earliestMs) earliestMs = refreshAtMs
  }
  return {
    amount,
    ...earliestMs === undefined ? {} : { earliestMs },
  }
}

/** The package fields the "next expiry" lookup reads (#352). */
export interface ExpiringPackage {
  readonly monthly: boolean
  readonly remain: number
  /** One-off expiry; monthly packages renew instead of disappearing. */
  readonly expiresAtMs?: number
}

/** The soonest one-off expiry, with the amount in THAT package. */
export interface NextExpiry {
  readonly amount: number
  readonly atMs: number
}

/**
 * The soonest one-off package that will expire in the future, however far out
 * (#352). A LOOKUP, not a warning: no 72-hour window, so the hover can answer
 * "when is the next batch actually gone, and how much" without a trip to the
 * web usage page. Monthly packages are ignored — they RENEW at their reset; the
 * unspent points there are a separate `resettingSoon` warning, not a disappearance.
 *
 * `undefined` when there is no future one-off expiry (nothing read, only monthly
 * packages, or every expiry already past).
 */
export function nextExpiryOf(
  packages: readonly ExpiringPackage[] | undefined,
  nowMs: number,
): NextExpiry | undefined {
  let next: NextExpiry | undefined
  for (const pack of packages ?? []) {
    if (pack.monthly) continue
    if (!Number.isFinite(pack.remain) || pack.remain <= 0) continue
    const at = pack.expiresAtMs
    if (at === undefined || !Number.isFinite(at) || at <= nowMs) continue
    if (next === undefined || at < next.atMs) next = { amount: pack.remain, atMs: at }
  }
  return next
}
