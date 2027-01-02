/**
 * Issue #623: non-urgent background jobs must not all wake at delay 0 together
 * with the host's startup work.
 *
 * The arithmetic lives in `src/startup-stagger.ts`; this file covers both it
 * and the wiring of every background timer family to the shared one-shot gate.
 * The structural assertions are deliberate, in the style of
 * `credential-refresh-schedule.spec.ts`: the property is "which arm is delayed
 * and which arm stays immediate", which is visible in the timer table's shape
 * rather than in a value-level unit test.
 *
 * @module dsh-connect-workbuddy/tests/issue623-startup-stagger
 */

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  STARTUP_DELAY_DEFAULT_SEC,
  STARTUP_DELAY_MAX_SEC,
  STARTUP_JITTER_MAX_MS,
  STARTUP_SLOT_MS,
  STARTUP_TASK_ORDER,
  createStartupGate,
  startupDelayMs,
  startupDelaySecOf,
  startupTaskKey,
} from '../src/startup-stagger.ts'

const indexSrc = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')

const ALL_TASKS = [
  startupTaskKey('auto-checkin', 'cn'),
  startupTaskKey('growth-redeem', 'cn'),
  startupTaskKey('growth-redeem', 'global'),
  startupTaskKey('growth-activity', 'cn'),
  startupTaskKey('growth-activity', 'global'),
  startupTaskKey('travel', 'cn'),
  startupTaskKey('credential-refresh', 'cn'),
  startupTaskKey('credential-refresh', 'global'),
  startupTaskKey('multiplier-refresh', 'cn'),
  startupTaskKey('multiplier-refresh', 'global'),
] as const

describe('startup stagger arithmetic (issue #623)', () => {
  it('has a gentle default and a bounded, coercible setting', () => {
    // A nonzero default is the whole point: an absent field on an upgrade must
    // change the startup burst, not preserve it.
    expect(STARTUP_DELAY_DEFAULT_SEC).toBeGreaterThan(0)
    expect(STARTUP_DELAY_MAX_SEC).toBeGreaterThanOrEqual(STARTUP_DELAY_DEFAULT_SEC)
    expect(startupDelaySecOf(undefined)).toBe(STARTUP_DELAY_DEFAULT_SEC)
    expect(startupDelaySecOf(Number.NaN)).toBe(STARTUP_DELAY_DEFAULT_SEC)
    expect(startupDelaySecOf(-5)).toBe(0)
    expect(startupDelaySecOf(12.6)).toBe(13)
    expect(startupDelaySecOf(STARTUP_DELAY_MAX_SEC + 1)).toBe(STARTUP_DELAY_MAX_SEC)
  })

  it('gives every task/region its own deterministic slot, with additive bounded jitter', () => {
    // All ten timer keys (growth/travel/credential/multiplier/check-in) must be
    // listed exactly once: a missing key would silently fall after the table,
    // colliding with a future job.
    expect(new Set(STARTUP_TASK_ORDER).size).toBe(STARTUP_TASK_ORDER.length)
    expect([...STARTUP_TASK_ORDER].sort()).toEqual([...ALL_TASKS].sort())

    const baseMs = STARTUP_DELAY_DEFAULT_SEC * 1000
    const delaysAtZeroJitter = ALL_TASKS.map(task =>
      startupDelayMs(task, { baseDelaySec: STARTUP_DELAY_DEFAULT_SEC, random: () => 0 }),
    )
    // Slot offsets strictly increase by exactly STARTUP_SLOT_MS in table order.
    for (const task of ALL_TASKS) {
      const slot = STARTUP_TASK_ORDER.indexOf(task)
      expect(
        startupDelayMs(task, { baseDelaySec: STARTUP_DELAY_DEFAULT_SEC, random: () => 0 }),
      ).toBe(baseMs + slot * STARTUP_SLOT_MS)
    }
    expect(new Set(delaysAtZeroJitter).size).toBe(ALL_TASKS.length)
    expect(Math.min(...delaysAtZeroJitter)).toBe(baseMs)

    // Jitter is added, never subtracted: the configured floor is a real floor.
    const maxJitter = startupDelayMs(ALL_TASKS[0]!, {
      baseDelaySec: STARTUP_DELAY_DEFAULT_SEC,
      random: () => 1,
    })
    expect(maxJitter).toBe(baseMs + STARTUP_JITTER_MAX_MS)
    expect(maxJitter).toBeGreaterThanOrEqual(baseMs)
    // Out-of-range / non-finite random values are clamped, not allowed to throw
    // or produce negative delays.
    expect(startupDelayMs(ALL_TASKS[0]!, { baseDelaySec: 10, random: () => -1 })).toBe(10_000)
    expect(startupDelayMs(ALL_TASKS[0]!, { baseDelaySec: 10, random: () => Number.NaN })).toBe(10_000)
  })

  it('places an unknown future task after every known slot instead of colliding', () => {
    const baseMs = STARTUP_DELAY_DEFAULT_SEC * 1000
    expect(
      startupDelayMs('future-job:cn', { baseDelaySec: STARTUP_DELAY_DEFAULT_SEC, random: () => 0 }),
    ).toBe(baseMs + STARTUP_TASK_ORDER.length * STARTUP_SLOT_MS)
  })

  it('treats startupDelaySec 0 as the explicit immediate-start opt-out', () => {
    for (const task of ALL_TASKS) {
      expect(startupDelayMs(task, { baseDelaySec: 0, random: () => 0.99 })).toBe(0)
    }
  })

  it('delays only the FIRST arm of each task/region and leaves later toggles immediate', () => {
    let baseSec: unknown = 30
    const gate = createStartupGate(() => baseSec, () => 0)
    const autoKey = startupTaskKey('auto-checkin', 'cn')

    expect(gate.delayFor(autoKey)).toBe(30_000)
    // Re-arming after the first timer fired, or a switch flipped later, is a
    // direct user action: it must not wait out another startup delay.
    expect(gate.delayFor(autoKey)).toBe(0)
    // Other tasks each get their own first-arm slot.
    expect(gate.delayFor(startupTaskKey('growth-redeem', 'cn'))).toBe(30_000 + STARTUP_SLOT_MS)

    // The getter is live for a first arm that has not been consumed yet.
    baseSec = 60
    expect(gate.delayFor(startupTaskKey('travel', 'cn')))
      .toBe(60_000 + 3 * STARTUP_SLOT_MS)

    // A zero-delay start consumes the key: changing the setting afterwards is
    // not a new startup and must not retroactively delay a toggle.
    let zeroBase: unknown = 0
    const zeroGate = createStartupGate(() => zeroBase, () => 0)
    expect(zeroGate.delayFor(autoKey)).toBe(0)
    zeroBase = 20
    expect(zeroGate.delayFor(autoKey)).toBe(0)
  })
})

describe('all background timer families sit behind the shared startup gate', () => {
  it('arms each family through the gate instead of a raw zero delay', () => {
    expect(indexSrc).toContain('createStartupGate(() => unwrapVolatile(current().startupDelaySec))')
    expect(indexSrc).toContain(
      "scheduleAutoCheckin(region, startupGate.delayFor(startupTaskKey('auto-checkin', region)))",
    )
    expect(indexSrc).toContain(
      "armMultiplierTimer(region, startupGate.delayFor(startupTaskKey('multiplier-refresh', region)))",
    )
    expect(indexSrc).toContain(
      'scheduleGrowth(cap, region, startupGate.delayFor(startupTaskKey(cap, region)))',
    )
    expect(indexSrc).toContain(
      "scheduleTravel(region, startupGate.delayFor(startupTaskKey('travel', region)))",
    )
    expect(indexSrc).toContain(
      "scheduleCredentialRefresh(region, startupGate.delayFor(startupTaskKey('credential-refresh', region)))",
    )
  })

  it('does not leave a raw zero-delay first arm in any sync function', () => {
    for (const needle of [
      'scheduleAutoCheckin(region, 0)',
      'armMultiplierTimer(region, 0)',
      'scheduleGrowth(cap, region, 0)',
      'scheduleTravel(region, 0)',
      'scheduleCredentialRefresh(region, 0)',
    ]) {
      expect(indexSrc, `raw startup arm survived: ${needle}`).not.toContain(needle)
    }
  })

  it('uses the gate exactly five times — only the five initial sync arms', () => {
    // Manual buttons, chat requests and tick re-arms must never call the gate.
    // A sixth call site would mean a path outside startup was delayed by it.
    expect((indexSrc.match(/startupGate\.delayFor\(/gu) ?? []).length).toBe(5)
  })

  it('exposes startupDelaySec as a volatile, bounded startup setting', () => {
    expect(indexSrc).toMatch(/startupDelaySec:\s*asVolatile\(/u)
    expect(indexSrc).toMatch(/\.default\(STARTUP_DELAY_DEFAULT_SEC\)/u)
    expect(indexSrc).toMatch(/\.max\(STARTUP_DELAY_MAX_SEC\)/u)
    expect(indexSrc).toContain('startupDelaySec?: number')
  })
})
