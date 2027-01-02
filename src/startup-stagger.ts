/**
 * Startup staggering for non-urgent background jobs (issue #623).
 *
 * WHY THIS EXISTS. Auto check-in, growth redeem/activity, Buddy travel,
 * credential renewal and the scheduled price refresh all arm their FIRST timer
 * at delay 0 from `apply()`. In a profile with every switch enabled that is ten
 * timers waking in the same startup window (five task families x two regions,
 * with travel CN-only), each starting its own serial per-account batch. Nothing
 * crashes, but the burst competes with the host's own startup work and keeps
 * the plugin writing state files for minutes after launch.
 *
 * WHAT THIS MODULE OWNS. Only the arithmetic: a configurable base delay, a
 * deterministic slot per task/region, and additive random jitter. It owns no
 * timers and no I/O, so the scheduling table is directly testable and cannot
 * accidentally delay a manual button or a request path — those do not call it.
 *
 * Jitter is ADDED, never subtracted. A short negative jitter could put a wake-up
 * before the base delay the user asked for, and for the price refresh an early
 * wake-up would run `isMultiplierRefreshDue` before the interval has elapsed.
 * Adding only keeps every delay at or above the configured floor.
 *
 * `baseDelaySec === 0` is the explicit opt-out: every job keeps its pre-#623
 * immediate start (delay 0), including no slot and no jitter. Users who want a
 * check-in the moment the harness is up keep that behaviour, and the existing
 * fake-timer tests can pin the old timeline without depending on `Math.random`.
 */

/** The non-urgent jobs that share the startup window. */
export type StartupTaskKind =
  | 'auto-checkin'
  | 'growth-redeem'
  | 'growth-activity'
  | 'travel'
  | 'credential-refresh'
  | 'multiplier-refresh'

/** Regions whose jobs have their own timer and therefore their own slot. */
export type StartupTaskRegion = 'cn' | 'global'

/**
 * One slot per task/region, in the order the jobs wake.
 *
 * Reward jobs come before the background housekeeping reads: check-in is the
 * only one whose lateness can cost a streak, while credential renewal has a
 * five-day margin and the price refresh is a read-only convenience. Credential
 * renewal is still ahead of the price refresh because a just-expired token would
 * make the read fail for a reason we can avoid.
 */
export const STARTUP_TASK_ORDER: readonly string[] = [
  'auto-checkin:cn',
  'growth-redeem:cn',
  'growth-activity:cn',
  'travel:cn',
  'growth-redeem:global',
  'growth-activity:global',
  'credential-refresh:cn',
  'credential-refresh:global',
  'multiplier-refresh:cn',
  'multiplier-refresh:global',
]

/** Stable key for one job's timer table, and its slot in `STARTUP_TASK_ORDER`. */
export function startupTaskKey(kind: StartupTaskKind, region: StartupTaskRegion): string {
  return `${kind}:${region}`
}

/** Seconds a nonzero startup delay starts from; the gentle default (issue #623). */
export const STARTUP_DELAY_DEFAULT_SEC = 20
/** Upper bound a hand-edited profile cannot widen. */
export const STARTUP_DELAY_MAX_SEC = 300
/** Additional spacing between adjacent task/region slots. */
export const STARTUP_SLOT_MS = 3_000
/** Maximum additive random jitter, exclusive of the base and slot. */
export const STARTUP_JITTER_MAX_MS = 3_000

/** Coerce a stored value onto the offered range; absent/invalid uses the default. */
export function startupDelaySecOf(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return STARTUP_DELAY_DEFAULT_SEC
  return Math.min(Math.max(Math.round(raw), 0), STARTUP_DELAY_MAX_SEC)
}

/**
 * The first-arm delay for one task/region.
 *
 * `baseDelaySec` defaults to the gentle default when absent. A non-positive base
 * opts out completely (returns 0): no slot and no jitter, matching the old
 * immediate start. A task not in the table is placed after the last known slot
 * so a future job cannot silently collide with one already listed.
 */
export function startupDelayMs(
  taskKey: string,
  options: { baseDelaySec?: number | undefined, random?: (() => number) | undefined } = {},
): number {
  const baseSec = startupDelaySecOf(options.baseDelaySec ?? STARTUP_DELAY_DEFAULT_SEC)
  if (baseSec <= 0) return 0
  const random = options.random ?? Math.random
  const rawRandom = random()
  const unit = Number.isFinite(rawRandom) ? Math.min(Math.max(rawRandom, 0), 1) : 0
  const slot = STARTUP_TASK_ORDER.includes(taskKey)
    ? STARTUP_TASK_ORDER.indexOf(taskKey)
    : STARTUP_TASK_ORDER.length
  // `Math.floor` keeps the jitter inside the closed 0..3000ms bound; clamping
  // the random input first keeps a bad source from producing a negative delay
  // or spilling into the next slot.
  const jitterMs = Math.floor(unit * STARTUP_JITTER_MAX_MS)
  return baseSec * 1000 + slot * STARTUP_SLOT_MS + jitterMs
}

/**
 * One-shot startup gate: each task/region pays the startup delay once.
 *
 * The sync functions re-arm from three places: the initial `apply`, a live
 * settings write, and a switch the user flips back on after it was off. Only
 * the FIRST arm is a startup symptom, so only that one is delayed. Every later
 * arm returns 0 and keeps the old immediate-toggle behaviour: turning a switch
 * on is a direct user action and must not appear dead for 20 seconds.
 *
 * The getter is live rather than a captured number so a profile saved with a
 * different delay is honoured by the first arm. The key is consumed even when
 * the value is 0 — changing the setting after a zero-delay start is not a new
 * startup, and must not retroactively delay a toggle.
 */
export function createStartupGate(
  readBaseDelaySec: () => unknown,
  random: () => number = Math.random,
): { delayFor(taskKey: string): number } {
  const consumed = new Set<string>()
  return {
    delayFor(taskKey: string): number {
      if (consumed.has(taskKey)) return 0
      consumed.add(taskKey)
      return startupDelayMs(taskKey, { baseDelaySec: startupDelaySecOf(readBaseDelaySec()), random })
    },
  }
}
