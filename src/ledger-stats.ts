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
 * PR #448 修正两处流量口径：
 *   1. 新包按 **size（满额）** 计收入，而不是采样时的 remain —— 否则「新包 100、
 *      当天花 30、剩 70」会被算成 earned 70 / spent 0；
 *   2. 包身份是**按到期时刻分组的多重集**：同一时刻的多个包按数量累计，不再被
 *     Map 覆盖；一个包被消费后 remain 变小、到期时刻不变，仍是同一个包，不算新。
 *
 * PR #448 复审补充（同 key 异值不再被平均掉）：
 *   - earned：先按**数量差**判断有没有新包，再用 size 的**多重集差**挑出究竟哪
 *     几个是新包；不能再用 `count 差 × 平均 size`（prev 一个 100、curr 同到期
 *     时刻 100+200 会把 200 的新包算成 150）。
 *   - expired：用 remain 的**多重集差**找出真正消失的那几个包，按各自的 remain
 *     计，不用平均（prev remain 100+50、curr 只剩 50 会把消失的 100 算成 75）。
 *   - 月度包按每个包的 `cycleRefreshMs` 分别记录（见 `LedgerMonthly`），A 包刷新
 *     与 B 包消耗不再在 `freeRemain` 合计里相互抵消；旧文件没有逐包记录时仍回退
 *     到 `freeRemain` 差值，避免破坏历史数据。
 *
 * @module dsh-connect-workbuddy/ledger-stats
 */

import type { LedgerDay, LedgerExpiry, LedgerMonthly } from './ledger-store.ts'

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
  /** Credits that arrived via monthly-package refresh (a subset of earned). */
  refresh?: number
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

function sum(values: readonly number[]): number {
  return round2(values.reduce((total, value) => total + value, 0))
}

/** One package inside an expiry bucket, with both its balance and capacity. */
interface LedgerPackage {
  remain: number
  /** Full capacity; legacy rows without `size` fall back to their first sampled remain. */
  size: number
}

/**
 * Packages grouped by expiry instant as a MULTISET.
 *
 * The expiry instant is the package's identity: consuming a package shrinks its
 * `remain`, keeps the expiry AND — when reported — the capacity. A package
 * whose EXPLICIT size changes is a DIFFERENT package even at the same expiry
 * (reviewer's #2 counterexample: 100 → 200 at one expiry). The key therefore
 * pairs expiry with size. Rows WITHOUT a size keep the legacy single-expiry
 * behavior: `remain` is not a stable identity (consumption changes it), so it
 * must never split one package into two buckets. An ordered list of `remain`
 * values per bucket handles two genuine packages sharing the same identity.
 */
interface PackageBucket {
  expiry: number
  size: number
  items: LedgerPackage[]
}

function packageBuckets(expiries: readonly LedgerExpiry[] | undefined): Map<string, PackageBucket> {
  const map = new Map<string, PackageBucket>()
  for (const entry of expiries ?? []) {
    // Stable identity = (expiry, EXPLICIT capacity). `remain` is deliberately
    // excluded: consumption changes it without changing the package. A row
    // with no size keeps a single shared bucket per expiry (legacy files).
    const explicitSize = entry.size === undefined ? undefined : round2(entry.size)
    const size = explicitSize ?? round2(entry.remain)
    const key = explicitSize === undefined
      ? `${entry.expiresAtMs}:no-size`
      : `${entry.expiresAtMs}:size:${explicitSize}`
    let bucket = map.get(key)
    if (bucket === undefined) {
      bucket = { expiry: entry.expiresAtMs, size, items: [] }
      map.set(key, bucket)
    }
    bucket.items.push({
      remain: round2(entry.remain),
      size,
    })
  }
  return map
}

/**
 * Multiset difference: return the values in `items` that cannot be paired with
 * an equal value in `base` (each base value is used at most once).
 *
 * This is the fix for "same key, heterogeneous values get averaged": with
 * `base=[100]`, `items=[100,200]` the answer is `[200]` — the genuinely new
 * package — instead of `count差 1 × 平均 150`. Rounded values compare exactly.
 */
function multisetAdded(base: readonly number[], items: readonly number[]): number[] {
  const pool = new Map<number, number>()
  for (const value of base) pool.set(value, (pool.get(value) ?? 0) + 1)
  const added: number[] = []
  for (const value of items) {
    const left = pool.get(value) ?? 0
    if (left > 0) pool.set(value, left - 1)
    else added.push(value)
  }
  return added
}

/**
 * Monthly packages grouped by stable identity: name hash + cycle point + size.
 *
 * The name hash is what separates two packs that share BOTH a cycle point and
 * a capacity (reviewer's #3 counterexample: remain [500,0] → [0,500] at one
 * cycle with equal size used to collapse into one bucket whose sum never
 * changed, so refresh was reported as 0). Older files without a hash fall back
 * to `${cycle}:${size}` — the best available identity, unchanged from before.
 */
interface MonthlyCycle {
  sum: number
  size: number
}

function monthlyCycles(rows: readonly LedgerMonthly[] | undefined): Map<string, MonthlyCycle> {
  const map = new Map<string, MonthlyCycle>()
  for (const row of rows ?? []) {
    // Identity = (name hash, cycle point, size). `remain` is excluded: it is a
    // stock that consumption changes, not an identity. A row with no hash keeps
    // the legacy cycle+size bucket so old files still reduce identically.
    const key = `${row.id ?? 'noid'}:${row.cycleRefreshMs}:${row.size}`
    let cycle = map.get(key)
    if (cycle === undefined) {
      cycle = { sum: 0, size: 0 }
      map.set(key, cycle)
    }
    cycle.sum = round2(cycle.sum + row.remain)
    cycle.size = round2(cycle.size + row.size)
  }
  return map
}

/**
 * Credits that arrived through a monthly-package cycle refresh.
 *
 * With per-package records (#448 re-review #3) each pack is compared by its own
 * cycle point: a NEW cycle contributes that pack's full size; a growing balance
 * inside the same cycle contributes the increment. Package A refreshing to full
 * and package B being consumed in the same cycle no longer cancel out in a
 * single `freeRemain` total.
 *
 * Files written before the `monthly` field existed only carry the `freeRemain`
 * total, so they still fall back to the old difference — which is the best
 * available estimate and, crucially, does not inflate a first sample.
 */
export function refreshOn(day: LedgerDay, prev: LedgerDay | undefined): number {
  if (day.monthly !== undefined && prev?.monthly !== undefined) {
    const before = monthlyCycles(prev.monthly)
    let refresh = 0
    for (const [key, now] of monthlyCycles(day.monthly)) {
      const prior = before.get(key)
      if (prior === undefined) {
        // A cycle that was not there before: a fresh pack, valued at capacity.
        refresh += now.size
      } else if (now.sum > prior.sum) {
        // Same pack, balance rose inside its cycle: a real top-up.
        refresh += now.sum - prior.sum
      }
    }
    return round2(refresh)
  }
  return day.freeRemain !== undefined && prev?.freeRemain !== undefined
    ? Math.max(0, day.freeRemain - prev.freeRemain)
    : 0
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
 * New packages are valued at their FULL `size`. A consumed package keeps its
 * expiry and capacity, so the (expiry, size) bucket makes sure a shrinking
 * balance never counts as a new package; the count difference then identifies
 * HOW MANY packages are new even when several share one identity.
 */
export function earnedOn(day: LedgerDay, prev: LedgerDay | undefined): number {
  if (prev === undefined) return 0
  const refresh = refreshOn(day, prev)
  if (day.expiries === undefined || prev.expiries === undefined) {
    return Math.max(0, Math.round(day.dailyPkgCount) - Math.round(prev.dailyPkgCount)) * 100 + round2(refresh)
  }
  const prevBuckets = packageBuckets(prev.expiries)
  let earned = refresh
  for (const [key, bucket] of packageBuckets(day.expiries)) {
    const before = prevBuckets.get(key)
    const addedCount = bucket.items.length - (before?.items.length ?? 0)
    if (addedCount <= 0) continue
    // Which of today's packages are new: match by capacity, not by average.
    // Within a size-keyed bucket every item has the same capacity; in a legacy
    // no-size bucket the multiset still tells a genuinely new pack (size=remain
    // on first sight) from one that merely shrank.
    const addedSizes = multisetAdded(
      before?.items.map(item => item.size) ?? [],
      bucket.items.map(item => item.size),
    ).slice(0, addedCount)
    earned += sum(addedSizes)
  }
  return round2(earned)
}

/**
 * Credits that VANISHED because a package reached its expiry.
 *
 * This is the number the balance equation cannot separate on its own: an
 * expired package and a consumed one both make the balance drop. The package
 * list tells them apart — a package that is GONE and whose expiry has passed
 * expired; one that is gone but still has time left was consumed.
 *
 * Buckets are keyed by (expiry, capacity), so a same-expiry package whose size
 * changed is a DIFFERENT bucket: the old one vanished and the count guard below
 * sees a drop. The vanished packages are picked by a multiset difference on
 * `remain`, so a bucket holding 100+50 that drops to just 50 loses 100 (not the
 * average 75). A package still listed with a zero balance and a passed expiry
 * also counts: the upstream keeps exhausted packages around, so "still listed"
 * does not mean "still alive".
 */
export function expiredOn(day: LedgerDay, prev: LedgerDay | undefined): number {
  if (prev === undefined || prev.expiries === undefined || day.expiries === undefined) return 0
  const curr = packageBuckets(day.expiries)
  let expired = 0
  for (const [key, before] of packageBuckets(prev.expiries)) {
    const now = curr.get(key)
    const beforeRemains = before.items.map(item => item.remain)
    const nowRemains = now?.items.map(item => item.remain) ?? []
    // The packages in `before` that no longer appear in `now`, valued at their
    // own balance. Exact multiset matching keeps a heterogeneous bucket honest.
    const removed = multisetAdded(nowRemains, beforeRemains)
    if (before.expiry > day.atMs) continue
    // Same number of packages with a positive balance left: this is consumption
    // inside the bucket, not an expiry (a partial spend before expiry).
    const countDropped = (now?.items.length ?? 0) < before.items.length
    if (!countDropped && sum(nowRemains) > 0) continue
    expired += sum(removed)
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
    const refresh = round2(refreshOn(day, prev))
    return {
      day: day.day,
      total: day.total,
      earned: earnedOn(day, prev),
      spent: spentOn(day, prev),
      expired: expiredOn(day, prev),
      delta: prev === undefined ? 0 : round2(day.total - prev.total),
      ...day.streakDays === undefined ? {} : { streakDays: day.streakDays },
      ...day.checkedIn === undefined ? {} : { checkedIn: day.checkedIn },
      ...refresh === 0 ? {} : { refresh },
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

/** Combined statistics of every account ledger in one region. */
export interface AggregatedLedgerStats {
  rows: LedgerStatRow[]
  summary: LedgerSummary
  /** Latest one-off expiry entries merged from every account's latest snapshot. */
  expiries: LedgerExpiry[]
}

/**
 * Aggregate several accounts' ledgers into one statistics view.
 *
 * Every account is reduced through {@link buildRows} FIRST, so each flow is
 * computed against THAT account's own previous snapshot: balances of two
 * accounts are never put in one equation (an account switch would otherwise
 * look like consumption). Merged rows then add the per-account daily flows and
 * carry each account's last known balance forward into days where that account
 * has no snapshot. A first snapshot contributes its starting balance but not
 * income — the same rule single-account `buildRows` uses.
 */
export function aggregateLedgers(ledgers: readonly (readonly LedgerDay[])[]): AggregatedLedgerStats {
  const accounts = ledgers
    .map(days => [...days].sort((a, b) => a.day.localeCompare(b.day)))
    .filter(days => days.length > 0)
  if (accounts.length === 0) return { rows: [], summary: summarize([]), expiries: [] }

  const rowsByAccount = accounts.map(days => new Map(buildRows(days).map(row => [row.day, row])))
  const days = [...new Set(rowsByAccount.flatMap(rows => [...rows.keys()]))].sort((a, b) => a.localeCompare(b))
  const carried = accounts.map(() => undefined as number | undefined)
  const rows: LedgerStatRow[] = []
  for (const day of days) {
    let earned = 0
    let spent = 0
    let expired = 0
    let delta = 0
    let refresh = 0
    rowsByAccount.forEach((accountRows, index) => {
      const row = accountRows.get(day)
      if (row === undefined) return
      earned += row.earned
      spent += row.spent
      expired += row.expired
      delta += row.delta
      refresh += row.refresh ?? 0
      carried[index] = row.total
    })
    rows.push({
      day,
      total: round2(carried.reduce<number>((total, value) => total + (value ?? 0), 0)),
      earned: round2(earned),
      spent: round2(spent),
      expired: round2(expired),
      delta: round2(delta),
      ...refresh === 0 ? {} : { refresh: round2(refresh) },
    })
  }
  const expiries = accounts
    .flatMap(days => [...(days[days.length - 1]!.expiries ?? [])])
    .sort((a, b) => a.expiresAtMs - b.expiresAtMs || b.remain - a.remain)
  return { rows, summary: summarize(rows), expiries }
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
