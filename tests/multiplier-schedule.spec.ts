/**
 * The scheduled PRICE refresh: the rules, and the field-level overlay.
 *
 * TWO THINGS ARE PINNED HERE, and they are the two the feature would fail on
 * silently:
 *
 *   1. `withLiveMultipliers` must never change AVAILABILITY. It is the one
 *      writer in this plugin that runs on a timer, and if it ever inherited
 *      `mergeRoster`'s behaviour a background job would start adding and
 *      withdrawing models from the user's picker — the exact thing the design
 *      separates it from a full refresh to prevent.
 *   2. The schedule must not spin. A negative or zero delay from a clock that
 *      jumped backwards would turn a six-hourly read into a busy loop, and a
 *      never-run state must be DUE (the startup refresh the user asked for)
 *      rather than waiting out its first interval.
 *
 * @module dsh-connect-workbuddy/tests/multiplier-schedule
 */

import { describe, expect, it } from 'vitest'
import {
  clampedRateLimitPauseMs,
  emptyMultiplierRefreshState,
  isMultiplierRefreshDue,
  MULTIPLIER_JITTER_MAX_MS,
  MULTIPLIER_RATE_LIMIT_MAX_MS,
  MULTIPLIER_RATE_LIMIT_MIN_MS,
  multiplierJitterMs,
  multiplierRefreshFailed,
  multiplierRefreshHoursOf,
  multiplierRefreshIntervalMs,
  multiplierRefreshPaused,
  multiplierRefreshSucceeded,
  nextMultiplierRefreshDelayMs,
  WORKBUDDY_DEFAULT_MULTIPLIER_REFRESH_HOURS,
  WORKBUDDY_MULTIPLIER_REFRESH_HOURS,
  type MultiplierRefreshState,
} from '../src/multiplier-schedule.ts'
import { catalogFingerprint, withLiveMultipliers } from '../src/catalog-sync.ts'
import type { WorkBuddyModelInfo } from '../src/catalog.ts'

const HOUR = 60 * 60_000

function model(
  id: string,
  multiplier?: number,
  promos?: readonly unknown[],
): WorkBuddyModelInfo {
  return {
    id,
    name: id,
    contextWindow: 200_000,
    maxTokens: 8_000,
    ...multiplier === undefined ? {} : { creditMultiplier: multiplier },
    ...promos === undefined ? {} : { promos: promos as unknown as NonNullable<WorkBuddyModelInfo['promos']> },
    reasoning: { supportedEfforts: ['low', 'high'], defaultEffort: 'high' },
  }
}

describe('multiplierRefreshHoursOf', () => {
  it('keeps an offered value', () => {
    for (const hours of WORKBUDDY_MULTIPLIER_REFRESH_HOURS) {
      expect(multiplierRefreshHoursOf(hours)).toBe(hours)
    }
  })

  it('falls back to the default for anything not offered', () => {
    // A hand-edited profile, an older build, or a typo. Degrading to a NEAREST
    // step would show the user a number they never chose; the default is the
    // one value whose meaning they can predict.
    for (const bad of [0, 0.5, 2, 8, 48, -6, Number.NaN, '6', undefined, null]) {
      expect(multiplierRefreshHoursOf(bad)).toBe(WORKBUDDY_DEFAULT_MULTIPLIER_REFRESH_HOURS)
    }
  })

  it('converts the default to six hours in milliseconds', () => {
    // The load-bearing number: four reads a day. If this ever silently became
    // minutes, the feature would be a poll.
    expect(multiplierRefreshIntervalMs(undefined)).toBe(6 * HOUR)
    expect(multiplierRefreshIntervalMs(1)).toBe(HOUR)
  })
})

describe('isMultiplierRefreshDue', () => {
  const now = Date.UTC(2026, 10, 28, 12, 0, 0)

  it('is DUE when nothing has run yet', () => {
    // This is what makes the refresh happen at startup instead of after the
    // first full interval.
    expect(isMultiplierRefreshDue(emptyMultiplierRefreshState(), 6, now)).toBe(true)
  })

  it('is not due before the interval has elapsed', () => {
    const state = { lastAttemptAtMs: now - 5 * HOUR, changed: 1, degraded: false }
    expect(isMultiplierRefreshDue(state, 6, now)).toBe(false)
  })

  it('is due once the interval has elapsed', () => {
    const state = { lastAttemptAtMs: now - 6 * HOUR, changed: 1, degraded: false }
    expect(isMultiplierRefreshDue(state, 6, now)).toBe(true)
  })

  it('follows the interval the user chose', () => {
    const state = { lastAttemptAtMs: now - 2 * HOUR, changed: 0, degraded: false }
    expect(isMultiplierRefreshDue(state, 1, now)).toBe(true)
    expect(isMultiplierRefreshDue(state, 24, now)).toBe(false)
  })
})

describe('nextMultiplierRefreshDelayMs', () => {
  const now = Date.UTC(2026, 10, 28, 12, 0, 0)
  // Every assertion here is about the WAIT, so the spread is pinned to zero.
  // A test that let the real generator in would only pass statistically.
  const noJitter = (): number => 0

  it('waits zero when nothing has run yet', () => {
    expect(nextMultiplierRefreshDelayMs(emptyMultiplierRefreshState(), 6, now, noJitter)).toBe(0)
  })

  it('answers the remaining time', () => {
    const state = { lastAttemptAtMs: now - 2 * HOUR, changed: 0, degraded: false }
    expect(nextMultiplierRefreshDelayMs(state, 6, now, noJitter)).toBe(4 * HOUR)
  })

  it('caps the delay at one interval when the clock moved backwards', () => {
    // A resume from sleep, a manual time change. An uncapped answer would push
    // the next refresh to `interval + overshoot` away — a clock oddity silencing
    // the feature for longer than its own period, which is worse than running it
    // one interval early.
    const state = { lastAttemptAtMs: now + 5 * HOUR, changed: 0, degraded: false }
    expect(nextMultiplierRefreshDelayMs(state, 6, now, noJitter)).toBe(6 * HOUR)
  })
})

describe('the spread added to a scheduled wait', () => {
  const now = Date.UTC(2026, 10, 28, 12, 0, 0)

  it('is never negative, whatever the generator answers', () => {
    // A caller-supplied generator is untrusted input: a value below 0 or above 1
    // must not subtract time (it would defeat the whole point) or blow past the
    // ceiling.
    expect(multiplierJitterMs(6 * HOUR, () => -5)).toBe(0)
    expect(multiplierJitterMs(6 * HOUR, () => 99)).toBe(MULTIPLIER_JITTER_MAX_MS)
  })

  it('never pushes the attempt EARLIER than the due time', () => {
    // The invariant the whole design rests on: jitter is added, never
    // subtracted. Arriving early makes the due check answer "not yet", so the
    // request would simply not happen.
    const state = { lastAttemptAtMs: now - 2 * HOUR, changed: 0, degraded: false }
    const plain = nextMultiplierRefreshDelayMs(state, 6, now, () => 0)
    const spread = nextMultiplierRefreshDelayMs(state, 6, now, () => 1)
    expect(spread).toBeGreaterThan(plain)
    expect(now + spread).toBeGreaterThanOrEqual(state.lastAttemptAtMs + 6 * HOUR)
  })

  it('stays within the proportional ceiling on every offered interval', () => {
    // The ceiling, not the ratio, is what actually binds at these sizes: 10% of
    // even a 1-hour cycle (6 min) is under it, while 10% of 3 h (18 min) already
    // exceeds it. A card that says "next run in 6 h" must not be off by more
    // than the ceiling can explain.
    expect(multiplierJitterMs(1 * HOUR, () => 1)).toBe(6 * 60_000)
    expect(multiplierJitterMs(3 * HOUR, () => 1)).toBe(MULTIPLIER_JITTER_MAX_MS)
    expect(multiplierJitterMs(24 * HOUR, () => 1)).toBe(MULTIPLIER_JITTER_MAX_MS)
  })
})

describe('withLiveMultipliers', () => {
  it('replaces the multiplier with the live one', () => {
    const saved = [model('a', 0.69), model('b', 1)]
    const live = [model('a', 0.79), model('b', 1)]
    const next = withLiveMultipliers(saved, live)
    expect(next[0]?.creditMultiplier).toBe(0.79)
    expect(next[1]?.creditMultiplier).toBe(1)
  })

  it('NEVER adds a model the saved directory does not have', () => {
    // The whole reason this function exists instead of `mergeRoster`: a
    // scheduled job must not change availability.
    const saved = [model('a', 1)]
    const live = [model('a', 1), model('brand-new', 0)]
    expect(withLiveMultipliers(saved, live)).toHaveLength(1)
    expect(withLiveMultipliers(saved, live)[0]?.id).toBe('a')
  })

  it('NEVER withdraws a model the live roster no longer lists', () => {
    // Issue #32's rule, reaching a new writer: the user may still be running a
    // model the upstream withdrew, and a price refresh is not a roster refresh.
    const saved = [model('kept', 0.5), model('withdrawn', 2)]
    const live = [model('kept', 0.5)]
    const next = withLiveMultipliers(saved, live)
    expect(next.map(entry => entry.id)).toEqual(['kept', 'withdrawn'])
    expect(next[1]?.creditMultiplier).toBe(2)
  })

  it('keeps the saved multiplier when the live entry declares none', () => {
    // An upstream answer without a `credits` string says NOTHING about the
    // price. Replacing a known rate with "unknown" would be a regression
    // dressed as a refresh — and would make the pool stop seeing it as free.
    const saved = [model('a', 0)]
    const live = [model('a')]
    const next = withLiveMultipliers(saved, live)
    expect(next[0]?.creditMultiplier).toBe(0)
  })

  it('replaces promotions, including clearing a withdrawn one', () => {
    // A badge is a function of the clock: a saved promotion keeps advertising
    // a window the upstream ended, so "no promotion" is an ANSWER.
    const saved = [model('a', 1, [{ id: 'old' }])]
    const live = [model('a', 1)]
    const next = withLiveMultipliers(saved, live)
    expect(next[0]?.promos).toBeUndefined()
    expect('promos' in (next[0] as object)).toBe(false)
  })

  it('writes a fresh promotion list', () => {
    const saved = [model('a', 1, [{ id: 'old' }])]
    const live = [model('a', 1, [{ id: 'new' }])]
    expect(withLiveMultipliers(saved, live)[0]?.promos).toEqual([{ id: 'new' }])
  })

  it('treats a byte-identical promotion list as NO change', () => {
    // The live roster is rebuilt on every read, so its arrays are new objects
    // even when the upstream published the same bytes. An identity comparison
    // here would rewrite the saved directory on every single tick.
    const saved = [model('a', 1, [{ id: 'same', priority: 1 }])]
    const live = [model('a', 1, [{ id: 'same', priority: 1 }])]
    expect(withLiveMultipliers(saved, live)).toBe(saved)
  })

  it('returns the SAME array when nothing changed', () => {
    // The caller skips both the in-memory write and the settings write by
    // identity, so this is what stops a write storm.
    const saved = [model('a', 0.69), model('b', 1)]
    const live = [model('a', 0.69), model('b', 1)]
    expect(withLiveMultipliers(saved, live)).toBe(saved)
  })

  it('does not disturb fields it does not own', () => {
    const saved = [model('a', 0.69)]
    const live = [{
      ...model('a', 0.79),
      name: 'upstream rename',
      contextWindow: 400_000,
      maxTokens: 16_000,
    }]
    const next = withLiveMultipliers(saved, live)[0]
    expect(next?.name).toBe('a')
    expect(next?.contextWindow).toBe(200_000)
    expect(next?.maxTokens).toBe(8_000)
    expect(next?.reasoning).toEqual({ supportedEfforts: ['low', 'high'], defaultEffort: 'high' })
  })

  it('is visible in the catalog fingerprint, so the write guard fires', () => {
    // The repair write is gated on this fingerprint. If a multiplier drift were
    // invisible to it, the scheduled refresh would compute a change and then
    // decide not to persist it.
    const saved = [model('a', 0.69)]
    const repriced = withLiveMultipliers(saved, [model('a', 0.79)])
    expect(catalogFingerprint(repriced)).not.toBe(catalogFingerprint(saved))
  })
})

describe('backoff after a failed attempt', () => {
  const now = Date.UTC(2026, 10, 28, 12, 0, 0)
  const at = (minutes: number) => ({ lastAttemptAtMs: now, changed: 0, degraded: false, failures: minutes })

  it('retries sooner than the interval, least-soon as failures pile up', () => {
    // The whole point: a socket fault that clears in seconds must not cost six
    // hours of stale prices. The ladder widens, so a persistent fault stops
    // generating a request every five minutes.
    const first = nextMultiplierRefreshDelayMs(at(1), 6, now, () => 0)
    const second = nextMultiplierRefreshDelayMs(at(2), 6, now, () => 0)
    const third = nextMultiplierRefreshDelayMs(at(3), 6, now, () => 0)
    expect(first).toBe(5 * 60_000)
    expect(second).toBe(15 * 60_000)
    expect(third).toBe(60 * 60_000)
    expect(first).toBeLessThan(second)
    expect(second).toBeLessThan(third)
  })

  it('never waits longer than the interval the user chose', () => {
    // A 60-minute backoff on a 1-hour cycle is the same as no backoff at all,
    // and on a 24-hour cycle it would be harmless — but a backoff LONGER than
    // the cycle would mean the feature ran less often than the dropdown says.
    expect(nextMultiplierRefreshDelayMs(at(3), 1, now, () => 0)).toBe(60 * 60_000)
    expect(isMultiplierRefreshDue(at(3), 1, now + 59 * 60_000)).toBe(false)
    expect(isMultiplierRefreshDue(at(3), 1, now + 60 * 60_000)).toBe(true)
  })

  it('is cleared by a success', () => {
    const failed = multiplierRefreshFailed(emptyMultiplierRefreshState(), 'boom', now)
    expect(failed.failures).toBe(1)
    expect(failed.lastError).toBe('boom')
    const ok = multiplierRefreshSucceeded(2, false, now)
    expect(ok.failures).toBeUndefined()
    expect(ok.lastError).toBeUndefined()
    expect(nextMultiplierRefreshDelayMs(ok, 6, now, () => 0)).toBe(6 * HOUR)
  })

  it('counts EVERY attempt, including failures, so a stuck fault cannot spin', () => {
    let state = emptyMultiplierRefreshState()
    for (let i = 0; i < 5; i += 1) state = multiplierRefreshFailed(state, 'boom', now + i)
    // The ladder is three steps long; a fourth failure must not grow it.
    expect(state.failures).toBe(3)
    expect(state.lastAttemptAtMs).toBe(now + 4)
  })
})

describe('a 429 pause', () => {
  const now = Date.UTC(2026, 10, 28, 12, 0, 0)

  it('honours a stated time that fits the allowed range', () => {
    expect(clampedRateLimitPauseMs(now + 90 * 60_000, 6 * HOUR, now)).toBe(90 * 60_000)
  })

  it('CLAMPS a stated time weeks out, which is the quota-reset misread', () => {
    // This gateway's 429 body is also where the MONTHLY quota reset point can
    // appear. Trusting it verbatim would silence the feature until next month.
    const fourWeeks = now + 28 * 24 * HOUR
    expect(clampedRateLimitPauseMs(fourWeeks, 6 * HOUR, now)).toBe(MULTIPLIER_RATE_LIMIT_MAX_MS)
    expect(clampedRateLimitPauseMs(fourWeeks, 6 * HOUR, now)).toBeLessThan(fourWeeks - now)
  })

  it('never pauses for less than the floor, including when no time was given', () => {
    // `undefined` means the 429 named nothing; a zero-length pause would turn the
    // refusal into a spin.
    expect(clampedRateLimitPauseMs(undefined, 6 * HOUR, now)).toBe(MULTIPLIER_RATE_LIMIT_MIN_MS)
    expect(clampedRateLimitPauseMs(now + 1_000, 6 * HOUR, now)).toBe(MULTIPLIER_RATE_LIMIT_MIN_MS)
    // A time in the past cannot be a pause at all.
    expect(clampedRateLimitPauseMs(now - 60_000, 6 * HOUR, now)).toBe(MULTIPLIER_RATE_LIMIT_MIN_MS)
  })

  it('never exceeds the region interval, even below the hard ceiling', () => {
    // 6 h of pause on a 1-hour cycle would be six missed cycles.
    expect(clampedRateLimitPauseMs(now + 5 * HOUR, 1 * HOUR, now)).toBe(60 * 60_000)
  })

  it('outranks the ordinary backoff while it holds', () => {
    // The upstream named a time; our own ladder must not shorten it, and the
    // delay must be the pause rather than the ladder's first step.
    const state = multiplierRefreshFailed(emptyMultiplierRefreshState(), 'too many requests', now, 2 * HOUR)
    expect(state.rateLimitedUntilMs).toBe(now + 2 * HOUR)
    expect(nextMultiplierRefreshDelayMs(state, 6, now, () => 1)).toBe(2 * HOUR)
    expect(isMultiplierRefreshDue(state, 6, now + 119 * 60_000)).toBe(false)
    expect(isMultiplierRefreshDue(state, 6, now + 2 * HOUR)).toBe(true)
  })

  it('wins over the BACKOFF LADDER, not merely over the interval', () => {
    // The pause and the ladder can disagree, and the assertion above cannot see
    // it: on a fresh state there is no ladder step to compete with, so removing
    // the pause branch entirely changes nothing. Here the ladder still has a
    // failure recorded, so a delay computed from it would be the 5-minute first
    // step while the upstream asked for two hours.
    const state: MultiplierRefreshState = {
      lastAttemptAtMs: now,
      changed: 0,
      degraded: false,
      failures: 1,
      rateLimitedUntilMs: now + 2 * HOUR,
    }
    expect(nextMultiplierRefreshDelayMs(state, 6, now, () => 0)).toBe(2 * HOUR)
    expect(isMultiplierRefreshDue(state, 6, now + 10 * 60_000)).toBe(false)
  })

  it('is DROPPED by a later failure that names no time', () => {
    // Otherwise a stale pause from hours ago would keep overriding the fresh
    // backoff, and the card would keep showing a wait that no longer applies.
    const paused = multiplierRefreshFailed(emptyMultiplierRefreshState(), 'too many requests', now, 2 * HOUR)
    const later = multiplierRefreshFailed(paused, 'socket hang up', now + 3 * HOUR)
    expect(later.rateLimitedUntilMs).toBeUndefined()
  })
})

describe('a region nobody signed in to', () => {
  const now = Date.UTC(2026, 10, 28, 12, 0, 0)

  it('is reported as paused, not as a failure', () => {
    // The reported defect: a region the user does not use carries
    // `enabled: true` by default, so every cycle recorded "no signed-in account"
    // and painted the card red forever. The two facts get different fields.
    const paused = multiplierRefreshPaused(emptyMultiplierRefreshState())
    expect(paused.paused).toBe('signed-out')
    expect(paused.lastError).toBeUndefined()
  })

  it('does not date an attempt that never happened', () => {
    // Starting the interval clock here would make the next real attempt wait out
    // a cycle it never used.
    expect(multiplierRefreshPaused(emptyMultiplierRefreshState()).lastAttemptAtMs).toBeUndefined()
  })

  it('clears a PREVIOUS failure, which belonged to a signed-in session', () => {
    const failed = multiplierRefreshFailed(emptyMultiplierRefreshState(), 'no signed-in account', now)
    expect(multiplierRefreshPaused(failed).lastError).toBeUndefined()
  })
})
