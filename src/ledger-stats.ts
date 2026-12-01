/**
 * Pure reductions over the on-disk credit ledger.
 *
 * 参考：本仓库 `src/auto-checkin.ts` 把「规则」做成纯函数、`src/index.ts` 只管
 * 定时器与磁盘的分工。这里沿用：所有计算都对 `LedgerDay[]` 做，不读时钟、不读
 * 文件、不发请求，因而可以脱离 Host 测试。
 *
 * 每个数字的含义都是「本地日」的，并且分清**流量**与**存量**：
 *   - earned 是当天**新出现**的积分包里的分（签到新开的裂变包）**加上月度体验包
 *     的刷新增量**，不是余额变化，也不是「当前持有几个包 × 100」；
 *   - expired 是当天因为包到期而**消失**的分；
 *   - spent 是当天真正**用掉**的分：余额方程 `上日余额 + 当日获取 − 当日余额
 *     − 当日过期 = 当日消耗`。
 *
 * 存量口径的坑：早期版本把「当前持有的裂变包个数 × 100」当成当日获取，于是一
 * 天只领了 100 分、什么都没花的日子会显示成「获取 700、消耗 600」——两个数都
 * 是假的。包列表（按到期时刻区分）让三个数可以分开算。
 *
 * @module dsh-connect-workbuddy/ledger-stats
 */

import type { LedgerDay, LedgerExpiry } from './ledger-store.ts'

/** One row the statistics panel renders. */
export interface LedgerStatRow {
  day: string
  total: number
  /** Credits that ARRIVED that day (new packages + monthly-pack refresh). */
  earned: number
  /** Credits actually CONSUMED that day, clamped at 0. */
  spent: number
  /** Credits that VANISHED that day because a package reached its expiry. */
  expired: number
  /** Balance change vs the previous sampled day. */
  delta: number
  streakDays?: number
  checkedIn?: boolean
  nearestExpiryDays?: number
}

/** Summary line for the whole ledger. */
export interface LedgerSummary {
  days: number
  firstDay?: string
  lastDay?: string
  /** Total credits EARNED across all sampled days (new packages only). */
  earnedTotal: number
  /** Total credits actually CONSUMED across all sampled days. */
  spentTotal: number
  /** Total credits that VANISHED because a package reached its expiry. */
  expiredTotal: number
  /** Current balance from the last sampled day. */
  latestTotal: number
  /** Greatest day-to-day consumption. */
  maxDailySpend: number
}

/** Round to two decimals — the precision the upstream itself means. */
function round2(value: number): number {
  return Number.isFinite(value) ? Number(value.toFixed(2)) : 0
}

/**
 * The packages a day knows about, keyed by their expiry instant.
 *
 * The expiry instant is the package's IDENTITY: every daily check-in package
 * has its own one-off expiry, so two packages never share a key. Keying by
 * expiry (rather than by name or by index) is what lets the flow computation
 * tell "a new package appeared" from "an old package's balance shrank" — a
 * package whose credits were consumed keeps its expiry date, so it stays the
 * SAME package and is not counted as newly earned.
 */
function packageMap(expiries: readonly LedgerExpiry[] | undefined): Map<number, LedgerExpiry> {
  const map = new Map<number, LedgerExpiry>()
  for (const entry of expiries ?? []) map.set(entry.expiresAtMs, entry)
  return map
}

/**
 * Credits that ARRIVED today.
 *
 * A flow, not a stock: the daily check-in opens a fresh 100-credit package
 * every day, so "earned" is the credits in packages that did not exist
 * yesterday. Counting the packages still held instead (the earlier
 * implementation) reported the whole pile as if it were today's income — which
 * made a day that claimed 100 and spent 100 look like 700 earned and 600
 * spent, two numbers that were both wrong.
 *
 * The monthly experience pack has no `expiresAtMs` (its `cycleRefreshMs` is a
 * refresh, not an expiry), so it is outside the expiries list. On the 1st of
 * each month `freeRemain` jumps back to full: that jump is real income and is
 * added here. It is counted only when BOTH days recorded `freeRemain`, so a
 * ledger with no prior sample cannot inflate a whole pack into one day's gain.
 *
 * The fallback for days recorded before the package list existed: the daily
 * package COUNT difference is exact while nothing has expired yet, which is
 * what the two oldest ledger days need.
 */
export function earnedOn(day: LedgerDay, prev: LedgerDay | undefined): number {
  if (prev === undefined) return 0
  // 月度体验包没有 expiresAtMs（cycleRefreshMs 是「刷新」而非「过期」），因此
  // 不在 expiries 列表里。每月 1 号刷新时 freeRemain 从旧值涨回满额，这部分是
  // 当天真实到账的收入，必须计入，否则余额方程会把它误算成消耗，再被
  // Math.max(0, …) 夹成 0（12-01 那天的「消耗为 0」就是这么来的）。
  // 只有两天都记录了 freeRemain 才算增量：prev 缺失时无法区分「刷新」和
  // 「第一次记录」，宁可少算，也不能把整包虚增成当天收入。
  const refresh =
    day.freeRemain !== undefined && prev.freeRemain !== undefined
      ? Math.max(0, day.freeRemain - prev.freeRemain)
      : 0
  if (day.expiries === undefined || prev.expiries === undefined) {
    return Math.max(0, Math.round(day.dailyPkgCount) - Math.round(prev.dailyPkgCount)) * 100 + round2(refresh)
  }
  const prevKeys = packageMap(prev.expiries)
  let earned = refresh
  for (const entry of day.expiries) {
    if (!prevKeys.has(entry.expiresAtMs)) earned += entry.remain
  }
  return round2(earned)
}

/**
 * Credits that VANISHED because a package reached its expiry.
 *
 * This is the number the balance equation cannot separate on its own: an
 * expired package and a consumed one both make the balance drop. The package
 * list tells them apart — a package that is GONE and whose expiry has passed
 * expired; a package that is gone but still has time left was consumed.
 *
 * A package that is still listed with a zero balance and a passed expiry also
 * counts: the upstream keeps exhausted packages around (the monthly package
 * appears with `remain: 0`), so "still listed" does not mean "still alive".
 */
export function expiredOn(day: LedgerDay, prev: LedgerDay | undefined): number {
  if (prev === undefined || prev.expiries === undefined || day.expiries === undefined) return 0
  const curr = packageMap(day.expiries)
  let expired = 0
  for (const entry of prev.expiries) {
    const now = curr.get(entry.expiresAtMs)
    if (now === undefined) {
      // Gone from the list: expired if its time has come, consumed otherwise.
      if (entry.expiresAtMs <= day.atMs) expired += entry.remain
      continue
    }
    // Still listed but emptied, and its expiry has passed: the credits went
    // with the package rather than being spent.
    if (now.remain === 0 && entry.remain > 0 && entry.expiresAtMs <= day.atMs) {
      expired += entry.remain - now.remain
    }
  }
  return round2(expired)
}

/**
 * Credits actually CONSUMED on this day.
 *
 * The balance equation: what came in, minus what left, minus what expired,
 * is what the user spent.
 */
export function spentOn(day: LedgerDay, prev: LedgerDay | undefined): number {
  if (prev === undefined) return 0
  const earned = earnedOn(day, prev)
  const expired = expiredOn(day, prev)
  return Math.max(0, round2(prev.total + earned - day.total - expired))
}

/** Build the day rows, oldest first, with earn / spend / expire filled in. */
export function buildRows(days: readonly LedgerDay[]): LedgerStatRow[] {
  const sorted = [...days].sort((a, b) => a.day.localeCompare(b.day))
  return sorted.map((day, index) => {
    const prev = index > 0 ? sorted[index - 1] : undefined
    return {
      day: day.day,
      total: day.total,
      earned: earnedOn(day, prev),
      spent: spentOn(day, prev),
      expired: expiredOn(day, prev),
      delta: prev === undefined ? 0 : round2(day.total - prev.total),
      ...day.streakDays === undefined ? {} : { streakDays: day.streakDays },
      ...day.checkedIn === undefined ? {} : { checkedIn: day.checkedIn },
      ...day.nearestExpiryDays === undefined ? {} : { nearestExpiryDays: day.nearestExpiryDays },
    }
  })
}

/** Summarize the whole ledger. */
export function summarize(rows: readonly LedgerStatRow[]): LedgerSummary {
  if (rows.length === 0) {
    return { days: 0, earnedTotal: 0, spentTotal: 0, expiredTotal: 0, latestTotal: 0, maxDailySpend: 0 }
  }
  const first = rows[0]!
  const last = rows[rows.length - 1]!
  return {
    days: rows.length,
    firstDay: first.day,
    lastDay: last.day,
    earnedTotal: round2(rows.reduce((sum, row) => sum + row.earned, 0)),
    spentTotal: round2(rows.reduce((sum, row) => sum + row.spent, 0)),
    expiredTotal: round2(rows.reduce((sum, row) => sum + row.expired, 0)),
    latestTotal: last.total,
    maxDailySpend: Math.max(...rows.map(row => row.spent)),
  }
}

/**
 * Merge an imported CSV row into existing ledger days.
 *
 * An import never overwrites a day that this plugin itself sampled later — the
 * newer sample has richer data. The merge key is the local day.
 */
export function mergeDays(existing: readonly LedgerDay[], imported: readonly LedgerDay[]): LedgerDay[] {
  const byDay = new Map<string, LedgerDay>()
  for (const day of existing) byDay.set(day.day, day)
  for (const day of imported) {
    const prior = byDay.get(day.day)
    if (prior === undefined || day.atMs > prior.atMs) byDay.set(day.day, day)
  }
  return [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day))
}
