/**
 * When the background PRICE refresh is due, and what it remembers.
 *
 * THE RULES HALF of the scheduled multiplier refresh. Like `src/auto-checkin.ts`
 * this module holds no timer and reads no clock: every decision — "is it time?",
 * "how long until it is?", "what did the last attempt do?" — is an exported
 * function over plain data, so the rules can be tested without a Host, a
 * network, or fake time. `src/index.ts` owns the timer and the memory.
 *
 * WHY A SCHEDULE AT ALL, WHEN STARTUP ALREADY REFRESHES THE CATALOG. The startup
 * read is a FULL directory refresh and it lands on every boot; this exists for
 * the harness that stays up for days, where the upstream can reprice a model
 * without anything on this machine noticing. A stale multiplier is not a stale
 * label: the account pool picks its test target with `creditMultiplier === 0`
 * (`src/account-pool.ts`), so a model that stopped being free is still treated
 * as free and gets probed with real credits.
 *
 * WHY A CLOSED SET OF INTERVALS. Same reason as `WORKBUDDY_POLL_INTERVALS_MS`
 * (`src/status-paths.ts`): this value decides upstream request volume, and a
 * hand-edited `0` or a typo'd `0.5` would turn a background convenience into a
 * poll. The offered set IS the validation, and the card's dropdown offers
 * exactly these, so the control cannot produce a value the Host refuses.
 *
 * @module dsh-connect-workbuddy/multiplier-schedule
 */

/**
 * The intervals the card offers, in HOURS.
 *
 * Hours rather than milliseconds because that is the unit the user thinks in
 * for a once-in-a-while background job, and because hours keep the stored
 * number small enough to read in a profile file.
 */
export const WORKBUDDY_MULTIPLIER_REFRESH_HOURS: readonly number[] = [1, 3, 6, 12, 24]

/**
 * The default interval: six hours.
 *
 * Four reads a day. The upstream's own promotions run on wall-clock windows
 * (a night discount opens and closes inside one day), so a 24-hour cadence
 * would systematically misreport the price for hours at a time; six hours keeps
 * the drift inside one window boundary without turning the feature into a poll.
 */
export const WORKBUDDY_DEFAULT_MULTIPLIER_REFRESH_HOURS = 6

/**
 * Coerce a stored hour count onto the offered set.
 *
 * An unrecognized value (an older profile, a hand edit) degrades to the DEFAULT
 * rather than to the nearest offered step: silently rewriting someone's `8` into
 * `6` would make the card show a number they never chose, and the default is the
 * one value whose meaning they can predict.
 */
export function multiplierRefreshHoursOf(value: unknown): number {
  return typeof value === 'number' && WORKBUDDY_MULTIPLIER_REFRESH_HOURS.includes(value)
    ? value
    : WORKBUDDY_DEFAULT_MULTIPLIER_REFRESH_HOURS
}

/** The interval in milliseconds, coerced first. */
export function multiplierRefreshIntervalMs(value: unknown): number {
  return multiplierRefreshHoursOf(value) * 60 * 60_000
}

/**
 * Retry backoff after a FAILED attempt, in milliseconds.
 *
 * Without this a failure waits out a whole interval, so a socket fault that
 * clears in seconds still costs six hours of stale prices. The shape is the
 * point: the first retry is soon, the tail is slow.
 *
 * Three steps rather than the five of `AUTO_CHECKIN_BACKOFF_MS`: a check-in is a
 * reward that must not be missed, while a price is a fact that can be read late
 * without harm. A longer ladder would only add requests to an upstream that has
 * already said no.
 */
export const MULTIPLIER_REFRESH_BACKOFF_MS: readonly number[] = [
  5 * 60_000,
  15 * 60_000,
  60 * 60_000,
]

/**
 * How far a scheduled attempt may be pushed back to spread a fleet's requests.
 *
 * Users install at the same time and reboot at the same time, so an unjittered
 * "last attempt + interval" would have every machine ask at the same minute,
 * forever. Jitter is added to the WAIT, never subtracted, for a blunt reason:
 * arriving early makes {@link isMultiplierRefreshDue} answer "not yet" and the
 * tick returns having done nothing — a request that does not happen cannot be
 * spread.
 *
 * Proportional with a ceiling: a 10% spread on a 6-hour cycle is 36 minutes, a
 * wide-enough window for a fleet, while a 24-hour cycle's 10% (2.4 hours) would
 * make the card's next-run line too vague to trust.
 */
export const MULTIPLIER_JITTER_RATIO = 0.1
export const MULTIPLIER_JITTER_MAX_MS = 15 * 60_000

/**
 * Bounds on an upstream-declared rate-limit pause.
 *
 * A 429 states when to come back in its response BODY (this gateway sends no
 * `Retry-After`), which `parseUpstreamResetAt` reads. Trusting it blindly is not
 * safe: the same envelope shape carries the MONTHLY quota reset point, measured
 * weeks in the future, and honouring that would silently stop the feature until
 * the next billing cycle with the card unable to explain why.
 *
 * So the stated time is a hint, not an order. The floor keeps a nonsense "in 3
 * seconds" from turning the pause into a spin; the ceiling keeps a quota-reset
 * misread from silencing the feature for weeks.
 */
export const MULTIPLIER_RATE_LIMIT_MIN_MS = 15 * 60_000
export const MULTIPLIER_RATE_LIMIT_MAX_MS = 6 * 60 * 60_000

/**
 * What one region's runner remembers between ticks.
 *
 * IN MEMORY ONLY, and that is deliberate. The state answers "when did this
 * process last refresh", so persisting it would let a restart skip the refresh
 * that the NEW process never performed — and a restart is precisely when the
 * user expects the prices to be re-read. Nothing here is worth a file.
 */
export interface MultiplierRefreshState {
  /** When the last attempt FINISHED, in epoch ms. Absent means never. */
  lastAttemptAtMs?: number
  /** How many saved rows this attempt actually changed. */
  changed: number
  /**
   * Whether the upstream read that produced this attempt was PARTIAL.
   *
   * A degraded read answered from one product document, so the rows the refused
   * document published were not repriced — which makes the answer "partly
   * refreshed", not "refreshed". Recorded rather than hidden: the card says so,
   * and the next tick retries on the normal schedule.
   */
  degraded: boolean
  /** Why the last attempt failed, for the card. Absent after a clean run. */
  lastError?: string
  /**
   * CONSECUTIVE failures, reset by any success. Selects the backoff step.
   *
   * Optional so an older in-memory shape (and every test that builds one by
   * hand) stays valid; `undefined` means zero.
   */
  failures?: number
  /**
   * When a 429 said the upstream would answer again, already clamped by
   * {@link clampedRateLimitPauseMs}. While this is in the future nothing else
   * gets a say — the upstream has named a time.
   */
  rateLimitedUntilMs?: number
  /**
   * Why the last tick deliberately did NOTHING.
   *
   * Distinct from `lastError` on purpose, and the distinction is the whole
   * point: an unsigned region is not a failure, and reporting it as one put a
   * red "refresh failed" line on a region the user does not use. They want to
   * know it is skipped and why — neither of which is an error.
   */
  paused?: 'signed-out'
}

/** The state before anything has run. */
export function emptyMultiplierRefreshState(): MultiplierRefreshState {
  return { changed: 0, degraded: false }
}

/**
 * How long a settled state says to wait, ignoring jitter.
 *
 * TWO RULES, in the order that decides them: a rate-limited state defers to the
 * timestamp the upstream named, and a failing state walks the backoff ladder.
 * Both are CLAMPED TO THE REGION'S OWN INTERVAL — a backoff longer than the
 * duty cycle would mean the feature ran less often than the user asked for.
 *
 * Kept in one place because {@link isMultiplierRefreshDue} derives a threshold
 * from it while {@link nextMultiplierRefreshDelayMs} derives a delay, and a rule
 * applied to only one of them is a tick that arms for an hour and then wakes up
 * believing it should already have fired.
 */
function settledWaitMs(state: MultiplierRefreshState, intervalMs: number, nowMs: number): number {
  if (state.rateLimitedUntilMs !== undefined && state.rateLimitedUntilMs > nowMs) {
    return Math.min(state.rateLimitedUntilMs - nowMs, intervalMs)
  }
  const failures = state.failures ?? 0
  if (failures <= 0) return intervalMs
  const step = MULTIPLIER_REFRESH_BACKOFF_MS[Math.min(failures, MULTIPLIER_REFRESH_BACKOFF_MS.length) - 1] as number
  return Math.min(step, intervalMs)
}

/**
 * How long a 429 should pause this region, clamped to a range we can defend.
 *
 * A 429 states when to come back in its response BODY (this gateway sends no
 * `Retry-After`), which `parseUpstreamResetAt` reads. Trusting it blindly is not
 * safe: the same envelope shape carries the MONTHLY quota reset point, measured
 * weeks in the future, and honouring that would silently stop the feature until
 * the next billing cycle with the card unable to explain why.
 *
 * So the stated time is a hint, not an order. The floor keeps a nonsense "in 3
 * seconds" — or a 429 that named NO time at all — from turning the pause into a
 * spin; the ceiling keeps a quota-reset misread from silencing the feature for
 * weeks; and `mandatory` is the floor for a stated time that has ALREADY passed,
 * which cannot be a pause of zero length. A 429 is a refusal, so the answer is
 * never "carry on now".
 *
 * `intervalMs` is the region's own cycle: waiting longer than the user's chosen
 * cadence would make the feature run less often than the dropdown promises.
 * Every result is therefore also capped by it.
 */
export function clampedRateLimitPauseMs(
  statedAtMs: number | undefined,
  intervalMs: number,
  nowMs: number,
): number {
  const ceiling = Math.max(MULTIPLIER_RATE_LIMIT_MIN_MS, Math.min(MULTIPLIER_RATE_LIMIT_MAX_MS, intervalMs))
  const floor = Math.min(MULTIPLIER_RATE_LIMIT_MIN_MS, ceiling)
  if (statedAtMs === undefined || !Number.isFinite(statedAtMs)) return floor
  const stated = statedAtMs - nowMs
  if (stated <= 0) return floor
  return Math.min(ceiling, Math.max(floor, stated))
}

/**
 * Whether an attempt is due now.
 *
 * NEVER-RUN IS DUE — including at startup, which is what makes the feature act
 * immediately after a reload instead of waiting out its first interval. The
 * startup catalog refresh and this call are not the same request: the startup
 * read derives a runtime catalog and repairs the directory wholesale, while this
 * one is the narrow "reprice the rows already saved" answer whose result the
 * card reports.
 *
 * NO JITTER HERE, deliberately. Jitter belongs to the ARMING decision, i.e. how
 * long to wait before waking. An unjittered threshold plus a jittered wake-up
 * means the tick fires slightly LATE, which is harmless; the reverse would let
 * it fire early and find nothing to do.
 */
export function isMultiplierRefreshDue(
  state: MultiplierRefreshState,
  hours: unknown,
  nowMs: number,
): boolean {
  if (state.lastAttemptAtMs === undefined) return true
  const interval = multiplierRefreshIntervalMs(hours)
  // A rate-limited state is not due while the pause holds, even once the normal
  // interval has elapsed — the upstream's answer outranks our schedule.
  if (state.rateLimitedUntilMs !== undefined && state.rateLimitedUntilMs > nowMs) return false
  return nowMs - state.lastAttemptAtMs >= settledWaitMs(state, interval, nowMs)
}

/**
 * How long to spread a wait by, for one arm.
 *
 * Injected `random` rather than reading `Math.random` directly: a jitter wired
 * to the global generator can only be tested statistically, which is a flaky
 * test. The default keeps production honest and lets a test pin the spread to
 * zero or to the ceiling.
 */
export function multiplierJitterMs(baseMs: number, random: () => number = Math.random): number {
  const span = Math.min(baseMs * MULTIPLIER_JITTER_RATIO, MULTIPLIER_JITTER_MAX_MS)
  // Clamped because a caller-supplied generator is untrusted input: a value
  // outside [0, 1] could otherwise add time beyond the ceiling or subtract it.
  const draw = Math.min(1, Math.max(0, random()))
  return Math.floor(span * draw)
}

/**
 * How long to wait before the next attempt.
 *
 * THREE CLAMPS, each load-bearing:
 *
 *   - remaining time is floored at 0: a clock that moved backwards would
 *     otherwise answer a negative delay, which `setTimeout` treats as "now" — a
 *     re-arm on every tick;
 *   - remaining time is also CEILED at one wait: a `lastAttemptAtMs` in the
 *     FUTURE (the clock was set back, a laptop resumed with a stale time) would
 *     otherwise push the next refresh out by the size of the overshoot. The
 *     feature is already best-effort about WHEN it runs; letting a clock oddity
 *     silence it for a day is worse than running it one cycle early;
 *   - jitter is added AFTER both, and never subtracted. Jitter on the remaining
 *     time rather than on the wait is what makes it apply on the ordinary path:
 *     arms happen when the attempt is NOT yet due, so the remaining time is
 *     always the smaller number.
 *
 * A RATE-LIMITED STATE IS NOT JITTERED: the upstream named a time, and adding
 * random minutes to it would be inventing a number.
 */
export function nextMultiplierRefreshDelayMs(
  state: MultiplierRefreshState,
  hours: unknown,
  nowMs: number,
  random: () => number = Math.random,
): number {
  const interval = multiplierRefreshIntervalMs(hours)
  if (state.rateLimitedUntilMs !== undefined && state.rateLimitedUntilMs > nowMs) {
    return state.rateLimitedUntilMs - nowMs
  }
  if (state.lastAttemptAtMs === undefined) return 0
  const wait = settledWaitMs(state, interval, nowMs)
  const remaining = Math.min(wait, Math.max(0, state.lastAttemptAtMs + wait - nowMs))
  return remaining + multiplierJitterMs(wait, random)
}

/**
 * The next state after a SUCCESSFUL attempt.
 *
 * `failures` and `rateLimitedUntilMs` are CLEARED, not decremented: the upstream
 * answered, so any pause it named is over, and the ladder starts fresh on the
 * next fault rather than resuming at its tail.
 */
export function multiplierRefreshSucceeded(
  changed: number,
  degraded: boolean,
  nowMs: number,
): MultiplierRefreshState {
  return { lastAttemptAtMs: nowMs, changed, degraded }
}

/**
 * The next state after a FAILED attempt.
 *
 * AN ATTEMPT IS AN ATTEMPT even when it failed, so `lastAttemptAtMs` moves —
 * that is what stops a persistent fault from spinning. `changed`/`degraded` are
 * reset truthfully (this run repriced nothing), the ladder advances, and
 * `lastError` rides along for the card.
 *
 * `pauseMs` REPLACES any previous pause instead of merging. A second 429 that
 * names no time must clear the first one's promise; otherwise a stale pause from
 * hours ago would keep overriding the fresh backoff.
 */
export function multiplierRefreshFailed(
  state: MultiplierRefreshState,
  message: string,
  nowMs: number,
  pauseMs?: number,
): MultiplierRefreshState {
  // A stale pause is DROPPED rather than carried: a second 429 that names no
  // time must clear the first one's promise, or a timestamp from hours ago would
  // keep overriding the fresh backoff.
  const { rateLimitedUntilMs: _stale, ...rest } = state
  return {
    ...rest,
    lastAttemptAtMs: nowMs,
    changed: 0,
    degraded: false,
    lastError: message,
    failures: Math.min((state.failures ?? 0) + 1, MULTIPLIER_REFRESH_BACKOFF_MS.length),
    ...pauseMs === undefined ? {} : { rateLimitedUntilMs: nowMs + pauseMs },
  }
}

/**
 * The next state after a tick that declined to run because nobody is signed in.
 *
 * `lastAttemptAtMs` is NOT touched: nothing was attempted, so starting the
 * interval clock would date work that never happened. The tick arms its own
 * heartbeat instead (see `src/index.ts`), which is why this state needs no
 * timestamp of its own.
 *
 * The PREVIOUS error is cleared: that failure belonged to a signed-in session,
 * and repeating it beside "not signed in" would describe two different problems
 * at once.
 */
export function multiplierRefreshPaused(state: MultiplierRefreshState): MultiplierRefreshState {
  // `lastError` is DELETED rather than set to undefined: the type is
  // `exactOptionalPropertyTypes`, and an explicit `undefined` is a different
  // value from an absent key in this codebase's own convention.
  const { lastError: _cleared, ...rest } = state
  return { ...rest, paused: 'signed-out' }
}
