/**
 * Region-scoped calendar day boundaries for daily features (issue #595).
 *
 * The CN gateway resets its daily check-in and growth rewards at
 * Asia/Shanghai midnight, while the global service keeps the host's local
 * calendar day. Reading the host getters for CN moved the reset to the host's
 * midnight instead — e.g. 08:00 in America/Los_Angeles — so a runner could
 * treat a still-current Shanghai day as a new one, or keep showing yesterday's
 * "done today" markers for eight hours after the real reset.
 *
 * Every daily state — check-in retry state, done-today memory, growth state —
 * compares against {@link dayKeyFor}, never against a locally constructed key.
 *
 * @module dsh-connect-workbuddy/day-boundary
 */

import type { WorkBuddyRegion } from './upstream.ts'

/** The CN gateway's daily reset timezone. */
export const CN_DAY_TIME_ZONE = 'Asia/Shanghai'

const SHANGHAI_DAY = new Intl.DateTimeFormat('en-US', {
  timeZone: CN_DAY_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

/**
 * The host's local calendar day, as `YYYY-MM-DD`.
 *
 * Kept for the global region, whose daily boundary follows the machine the
 * plugin runs on. Built from local getters rather than `toISOString()` — the
 * latter is UTC and would put the boundary in the wrong place for every user
 * not on UTC.
 */
export function localDayKey(nowMs: number): string {
  const date = new Date(nowMs)
  const year = date.getFullYear()
  const month = `${date.getMonth() + 1}`.padStart(2, '0')
  const day = `${date.getDate()}`.padStart(2, '0')
  return `${year}-${month}-${day}`
}

/**
 * The Asia/Shanghai calendar day, as `YYYY-MM-DD`, independent of host TZ.
 *
 * Uses `Intl` with an explicit zone so a machine anywhere in the world labels
 * the same instant with the same CN day. Formatting there also avoids
 * hardcoding the UTC+8 arithmetic (historic/future zone data stays Intl's job).
 */
export function shanghaiDayKey(nowMs: number): string {
  const parts = SHANGHAI_DAY.formatToParts(new Date(nowMs))
  const part = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find(value => value.type === type)?.value ?? ''
  const year = part('year')
  const month = part('month')
  const day = part('day')
  if (year === '' || month === '' || day === '') throw new Error('invalid CN day key date')
  return `${year}-${month}-${day}`
}

/**
 * The calendar day key for one region's daily reset (issue #595).
 *
 * - `cn`: Asia/Shanghai, matching the CN gateway's midnight reset.
 * - `global`: the host's local calendar day, preserving the existing semantic.
 */
export function dayKeyFor(region: WorkBuddyRegion, nowMs: number): string {
  return region === 'cn' ? shanghaiDayKey(nowMs) : localDayKey(nowMs)
}
