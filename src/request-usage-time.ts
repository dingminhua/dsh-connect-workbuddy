/** The official request-usage API accepts wall-clock strings in this zone. */
export const REQUEST_USAGE_TIME_ZONE = 'Asia/Shanghai'

const SHANGHAI_DAY = new Intl.DateTimeFormat('en-US', {
  timeZone: REQUEST_USAGE_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

/**
 * Format one Asia/Shanghai day boundary for the request-usage API.
 *
 * The host may run in any timezone. Formatting with the host's local getters
 * while labelling the result `Asia/Shanghai` shifts the query window whenever
 * those two zones differ, so the zone maths belongs to `Intl` here.
 */
export function requestUsageDayStamp(ms: number, endOfDay: boolean): string {
  const parts = SHANGHAI_DAY.formatToParts(new Date(ms))
  const part = (type: Intl.DateTimeFormatPartTypes): string => parts.find(value => value.type === type)?.value ?? ''
  const year = part('year')
  const month = part('month')
  const day = part('day')
  if (year === '' || month === '' || day === '') throw new Error('invalid request-usage date')
  return `${year}-${month}-${day} ${endOfDay ? '23:59:59' : '00:00:00'}`
}

/**
 * Parse the API's `YYYY-MM-DD HH:mm:ss` value as Asia/Shanghai time.
 *
 * Billing dates are contemporary, when Asia/Shanghai is permanently UTC+8.
 * Calling `Date.parse` directly would instead interpret the same text in the
 * host's timezone and move every heuristic/date comparison by that offset.
 */
export function parseRequestUsageTime(value: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/u.exec(value.trim())
  if (match === null) return Number.NaN
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = Number(match[6])
  const wallClockAsUtc = Date.UTC(year, month - 1, day, hour, minute, second)
  const check = new Date(wallClockAsUtc)
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day
    || check.getUTCHours() !== hour || check.getUTCMinutes() !== minute || check.getUTCSeconds() !== second) {
    return Number.NaN
  }
  return wallClockAsUtc - 8 * 60 * 60 * 1_000
}
