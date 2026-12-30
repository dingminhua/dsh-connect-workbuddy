/**
 * On-disk memory for the credit ledger (daily earn / spend snapshots).
 *
 * 参考：本仓库 `src/auto-checkin-store.ts` 与 `src/account-pool-store.ts`
 *   —— 同样的 `$DSH_HOME` + `withFileLock` + `writeFileAtomic` + `mode: 0o600`
 *   写入方式，同样「读写从不抛异常」的增强功能定位。
 * 改动：这里存的是**每个本地日的一条积分快照**，字段全部是从上游已读到的
 *   数字（余额、各积分包剩余），不写账号名、uid、token 或任何可反查身份的值。
 *
 * ## 为什么按账号隔离（PR #448 review）
 *
 * 账本曾经是每 region 一个文件，但快照取自「当前选中账号」——切换账号后，
 * 两个账号的余额被写进同一个文件、按同一天去重，赚/花/过期全部失真。现在
 * 文件路径带 **hashed accountId**（`workbuddyAccountId` 的 24 位 hex，和 vault
 * 用的是同一个 id）：账号之间物理隔离，切号不会互相污染，而且不写昵称/uid/
 * token。id 进路径前用 `isVaultAccountId` 校验，顺带挡住路径穿越。
 *
 * ## 为什么单独落盘，而不是塞进 settings
 *
 * 与 `auto-checkin-store.ts` 同理：这是插件高频写的运行状态，不是用户偏好。
 * 用户点一次卡片的「保存」不应该把运行记录覆盖掉。
 *
 * ## 数据形状
 *
 * 一个文件 `.workbuddy-ledger.<region>.<accountId>.json`，版本化，按 `day` 去重
 * （同一天多次采样只保留最后一条）。这样「每天赚了多少」永远是一天一行，不会被
 * 卡片 1 小时的刷新或多次读取放大。
 *
 * 同日合并规则只有一条：**atMs 大的样本胜出**（`mergeLedgerDays`）。写路径与
 * CSV 导入共用它，所以一个迟到的旧样本永远盖不掉刚采到的新样本。
 *
 * @module dsh-connect-workbuddy/ledger-store
 */

import { readdir, readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
// Host-first with a local fallback; see `src/host-peers.ts` and issue #47.
import { resolveDshHome, withFileLock, writeFileAtomic } from './host-peers.ts'
import { isVaultAccountId } from './auth.ts'
import type { WorkBuddyRegion } from './upstream.ts'

/** On-disk format version; readers reject anything else. */
const STORE_FORMAT_VERSION = 1

/** Filename prefix for one account's ledger. */
const LEDGER_PREFIX = '.workbuddy-ledger'

/**
 * Fallback bucket for an id that fails `isVaultAccountId`.
 *
 * Only reachable from a malformed caller (the Host always passes a real hashed
 * id). Keeping it distinct from every real id means bad input cannot land on top
 * of a legitimate account's ledger.
 */
const UNKNOWN_ACCOUNT_BUCKET = 'unknown'

/**
 * Retention window: at most this many local days are kept on disk (#438).
 *
 * The maintainer's review asked for an explicit retention period and storage
 * cap. 60 days covers two full monthly credit cycles (packages expire in about
 * a month) — long enough to compare this month with last — while bounding the
 * file to ~60 compact rows.
 * Pruning happens on every write (the only mutation path), so a file never
 * grows without bound even when the card polls all day.
 */
export const LEDGER_MAX_DAYS = 60

/**
 * Cap on the expiry list of a single day (#438). An upstream package list is
 * normally a handful of entries, but an anomalous response could carry a huge
 * array; bounding it keeps one day's row from bloating the whole file.
 */
export const LEDGER_MAX_EXPIRIES = 32

/**
 * Cap on the monthly-package list of a single day (#448 re-review #3). An
 * account normally holds one or two monthly packs; sixteen is generous while
 * keeping one day's row bounded.
 */
export const LEDGER_MAX_MONTHLY = 16

/** One day's credit snapshot. All numbers are credits, no identity fields. */
export interface LedgerDay {
  /** Local calendar day, `YYYY-MM-DD`. */
  day: string
  /** Epoch ms of the last sample on that day. */
  atMs: number
  /** Total remaining credits across all packages. */
  total: number
  /** Number of daily check-in packages (裂变包) currently held. */
  dailyPkgCount: number
  /** Sum of the daily check-in packages' remaining credits. */
  dailyPkgSum: number
  /** The main one-off package's remaining credits, when identifiable. */
  mainRemain?: number
  /** Sum of ALL monthly/experience packages' remaining credits, when present. */
  freeRemain?: number
  /** Consecutive check-in days, when the upstream reported it. */
  streakDays?: number
  /** Whether today's check-in was done, when known. */
  checkedIn?: boolean
  /** Compensation / gift kinds claimed today, when the runner claimed them. */
  benefitsClaimed?: readonly string[]
  /** Days until the nearest expiring package with a positive balance. */
  nearestExpiryDays?: number
  /**
   * Positive-balance packages with a known one-off expiry, sorted by expiry.
   *
   * Stored so the statistics panel can show "N credits expire on DATE" instead
   * of a single "nearest expiry in N days". Only one-off (non-monthly) packages
   * have an `expiresAtMs`; the monthly package has `cycleRefreshMs` instead and
   * is deliberately excluded — "refresh" is not "expire".
   */
  expiries?: readonly LedgerExpiry[]
  /**
   * Monthly/experience packages, one row each, keyed by their cycle refresh
   * point — NOT collapsed into a single `freeRemain` sum. Kept separate so a
   * refresh of package A cannot cancel out consumption of package B in the
   * income calculation (#448 re-review #3). `freeRemain` stays as the legacy
   * total for older files that predate this field.
   */
  monthly?: readonly LedgerMonthly[]
}

/** One expiring package as the statistics panel renders it. */
export interface LedgerExpiry {
  /** Credits still available in this package. */
  remain: number
  /** One-off expiry, epoch ms. */
  expiresAtMs: number
  /**
   * The package's ORIGINAL capacity (the upstream `size`), when known.
   *
   * A brand-new package that was already partly spent when sampled still
   * represents its FULL capacity as that day's income; using `remain` here is
   * what made "new 100 / spent 30 / left 70" read as earned 70, spent 0 (#448).
   * Older rows written before this field existed fall back to `remain`.
   */
  size?: number
}

/** One monthly/experience package as recorded for the statistics reducer. */
export interface LedgerMonthly {
  /** Cycle refresh point (epoch ms) — the package's identity within a cycle. */
  cycleRefreshMs: number
  /** Credits still available in this package. */
  remain: number
  /** The package's full capacity, used to value a freshly refreshed cycle. */
  size: number
  /**
   * Stable, irreversible identity of the package (hash of the upstream name).
   * Distinguishes two packages that share a cycle point AND a capacity —
   * without it their balances are summed and one package's refresh is hidden
   * by another's consumption (PR #448 re-review #3). Absent in older files.
   */
  id?: string
}

/** The document actually written to disk. */
interface LedgerDocument {
  version: typeof STORE_FORMAT_VERSION
  days: readonly LedgerDay[]
}

/** Local calendar day, `YYYY-MM-DD`, from local getters (not UTC). */
export function localDay(nowMs: number): string {
  const date = new Date(nowMs)
  const year = date.getFullYear()
  const month = `${date.getMonth() + 1}`.padStart(2, '0')
  const day = `${date.getDate()}`.padStart(2, '0')
  return `${year}-${month}-${day}`
}

/**
 * One account's ledger path. `accountId` is a hashed vault id (24 hex); the
 * format check keeps a malformed value from addressing anything outside the
 * ledger directory and keeps bad input off a real account's file.
 */
export function ledgerStorePath(region: WorkBuddyRegion, accountId: string): string {
  const safe = isVaultAccountId(accountId) ? accountId : UNKNOWN_ACCOUNT_BUCKET
  return join(resolveDshHome(), `${LEDGER_PREFIX}.${region}.${safe}.json`)
}

/** Whether a parsed value looks like one well-formed day. */
function isDay(value: unknown): value is LedgerDay {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Record<string, unknown>
  return typeof v['day'] === 'string'
    && /^\d{4}-\d{2}-\d{2}$/.test(v['day'])
    && typeof v['atMs'] === 'number'
    && Number.isFinite(v['atMs'])
    && typeof v['total'] === 'number'
    && Number.isFinite(v['total'])
    && typeof v['dailyPkgCount'] === 'number'
    && Number.isFinite(v['dailyPkgCount'])
    && typeof v['dailyPkgSum'] === 'number'
    && Number.isFinite(v['dailyPkgSum'])
}

/**
 * Round a credit figure to two decimals.
 *
 * The upstream answers with float noise (`2069.6200001400002` for what is really
 * 2069.62 credits), and storing that verbatim makes every consumer — the panel,
 * the JSON, a diff — disagree with the rounded readout the composer shows. Two
 * decimals is the precision the upstream itself means; normalizing at the store
 * boundary keeps every reader honest about the same number.
 */
export function roundCredits(value: number): number {
  return Number.isFinite(value) ? Number(value.toFixed(2)) : 0
}

/**
 * Normalize every credit figure in one day, and sort its expiry list.
 *
 * Exported for the test that pins the two invariants: figures carry at most
 * two decimals, and the expiry list is ordered by expiry time so the panel can
 * render "the soonest expiry first" without re-sorting on the browser side.
 */
export function normalized(day: LedgerDay): LedgerDay {
  return {
    ...day,
    total: roundCredits(day.total),
    dailyPkgSum: roundCredits(day.dailyPkgSum),
    ...day.mainRemain === undefined ? {} : { mainRemain: roundCredits(day.mainRemain) },
    ...day.freeRemain === undefined ? {} : { freeRemain: roundCredits(day.freeRemain) },
    // Keep only well-formed expiries and normalize their credit figures too.
    ...day.expiries === undefined ? {} : {
      expiries: day.expiries
        .filter(e => e && typeof e.expiresAtMs === 'number' && Number.isFinite(e.expiresAtMs))
        .slice(0, LEDGER_MAX_EXPIRIES)
        .map(e => ({
          remain: roundCredits(e.remain),
          expiresAtMs: e.expiresAtMs,
          ...e.size === undefined ? {} : { size: roundCredits(e.size) },
        }))
        .sort((a, b) => a.expiresAtMs - b.expiresAtMs),
    },
    ...day.monthly === undefined ? {} : {
      monthly: day.monthly
        .filter(m => m && typeof m.cycleRefreshMs === 'number' && Number.isFinite(m.cycleRefreshMs)
          && typeof m.remain === 'number' && typeof m.size === 'number')
        .slice(0, LEDGER_MAX_MONTHLY)
        .map(m => ({
          cycleRefreshMs: m.cycleRefreshMs,
          remain: roundCredits(m.remain),
          size: roundCredits(m.size),
          ...m.id === undefined || typeof m.id !== 'string' ? {} : { id: m.id },
        }))
        .sort((a, b) => a.cycleRefreshMs - b.cycleRefreshMs),
    },
  }
}

/**
 * Keep only the newest `maxDays` distinct days, oldest first.
 *
 * Exported for the test that pins both bounds: a retention WINDOW (drop days
 * older than the newest minus `maxDays`) and a hard COUNT cap (never keep more
 * than `maxDays` rows even if the stored days are not consecutive). Both are
 * needed — a count cap alone keeps a stale row if sampling stopped for a while,
 * and a date window alone can still retain many rows written in one day.
 */
export function pruneLedgerDays(days: readonly LedgerDay[], maxDays = LEDGER_MAX_DAYS): LedgerDay[] {
  if (maxDays <= 0) return []
  const sorted = [...days].sort((a, b) => a.day.localeCompare(b.day))
  const newest = sorted[sorted.length - 1]?.day
  if (newest === undefined) return []
  // UTC throughout: `day` is a calendar LABEL (YYYY-MM-DD), so the cutoff must
  // be a pure calendar subtraction. Local-time arithmetic would shift by an
  // hour across DST and could drop a row that is still inside the window.
  const newestMs = Date.parse(`${newest}T00:00:00Z`)
  const cutoffDate = new Date(newestMs - (maxDays - 1) * 86_400_000)
  const cutoff = `${cutoffDate.getUTCFullYear()}-${`${cutoffDate.getUTCMonth() + 1}`.padStart(2, '0')}-${`${cutoffDate.getUTCDate()}`.padStart(2, '0')}`
  return sorted.filter(entry => entry.day >= cutoff).slice(-maxDays)
}

/**
 * 保留窗口的截止日，锚定 `nowMs` 所在的那个**本地**日历日。
 *
 * 账本里的 `day` 标签由 {@link localDay} 生成，是本地日历日；cutoff 必须和它
 * 用同一个日历体系，否则东半球时区（nowMs 落在 UTC 晚间、本地已是次日）会
 * 把 cutoff 算早一天，窗口多留一天、实际保留 61 个本地日。
 *
 * 做法：先用 `localDay(nowMs)` 取本地日历日标签，再把它当作 UTC 日历标签解析
 * 成 UTC 午夜，减 `maxDays - 1` 个整天后用 UTC getter 格式化。这样既对齐了
 * `day` 的本地日历体系，又保持了纯日历减法（不受 DST 的小时偏移影响）。
 */
export function retentionCutoffDay(nowMs: number, maxDays = LEDGER_MAX_DAYS): string {
  // 锚点取本地日历日，与账本 day 标签同一体系；再当 UTC 标签做纯日历减法。
  const parts = localDay(nowMs).split('-').map(Number)
  const midnight = Date.UTC(parts[0]!, parts[1]! - 1, parts[2]!)
  const cutoff = new Date(midnight - (maxDays - 1) * 86_400_000)
  return `${cutoff.getUTCFullYear()}-${`${cutoff.getUTCMonth() + 1}`.padStart(2, '0')}-${`${cutoff.getUTCDate()}`.padStart(2, '0')}`
}

/**
 * Merge snapshots by local day — the sample with the greatest `atMs` wins.
 *
 * ONE rule shared by the write path and CSV import (#448): a late-arriving OLD
 * sample must never overwrite a newer one. Previously the write path silently
 * replaced the same day unconditionally, so an out-of-order/stale poll could
 * roll today's snapshot backwards and corrupt the earn/spend equation.
 */
export function mergeLedgerDays(existing: readonly LedgerDay[], incoming: readonly LedgerDay[]): LedgerDay[] {
  const byDay = new Map<string, LedgerDay>()
  for (const entry of existing) byDay.set(entry.day, entry)
  for (const entry of incoming) {
    const prior = byDay.get(entry.day)
    if (prior === undefined || entry.atMs > prior.atMs) byDay.set(entry.day, entry)
  }
  return [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day))
}

/** Read every day's ledger for one account, oldest first. Never throws. */
export async function readLedger(region: WorkBuddyRegion, accountId: string): Promise<readonly LedgerDay[]> {
  try {
    const raw = await readFile(ledgerStorePath(region, accountId), 'utf8')
    const parsed = JSON.parse(raw) as Partial<LedgerDocument>
    if (parsed?.version !== STORE_FORMAT_VERSION || !Array.isArray(parsed.days)) return []
    // Normalize on READ as well: a file written by an earlier build may still
    // carry the raw float noise, and the panel must not show it.
    return parsed.days.filter(isDay).map(normalized).sort((a, b) => a.day.localeCompare(b.day))
  } catch {
    return []
  }
}

/**
 * Read every account's ledger for one region (oldest first per account).
 *
 * Only the strict `.workbuddy-ledger.<region>.<24-hex>.json` naming pattern is
 * read; other regions, the `unknown` bucket, malformed names and unrelated files
 * are skipped. Pure read, never throws; an account with no readable days is
 * omitted. This is what the statistics panel's "all accounts" scope aggregates.
 */
export async function readRegionLedgers(region: WorkBuddyRegion): Promise<readonly (readonly LedgerDay[])[]> {
  const prefix = `${LEDGER_PREFIX}.${region}.`
  const suffix = '.json'
  let names: string[]
  try {
    names = await readdir(resolveDshHome())
  } catch {
    return []
  }
  const out: (readonly LedgerDay[])[] = []
  for (const name of names.sort()) {
    if (!name.startsWith(prefix) || !name.endsWith(suffix)) continue
    const accountId = name.slice(prefix.length, name.length - suffix.length)
    if (!isVaultAccountId(accountId)) continue
    const days = await readLedger(region, accountId)
    if (days.length > 0) out.push(days)
  }
  return out
}

/**
 * Merge ONE day's snapshot into one account's ledger, replacing the same day if
 * present but ONLY when the incoming sample is newer. Never throws.
 *
 * A snapshot is a point-in-time reading: a later sample supersedes an earlier
 * one on the same day — keeping both would double-count a day's check-in.
 */
export async function writeLedgerDay(region: WorkBuddyRegion, accountId: string, day: LedgerDay): Promise<void> {
  const path = ledgerStorePath(region, accountId)
  try {
    await withFileLock(path, async () => {
      const existing = await readLedger(region, accountId)
      // atMs-wins merge inside the lock: a stale sample cannot roll a day back.
      const merged = mergeLedgerDays(existing, [normalized(day)])
      // Prune on the way out so the file itself stays bounded (#438). The
      // merged day is always the newest, so it can never be pruned away.
      const retained = pruneLedgerDays(merged)
      const document: LedgerDocument = { version: STORE_FORMAT_VERSION, days: retained }
      await writeFileAtomic(path, `${JSON.stringify(document, null, 2)}\n`, {
        mode: 0o600,
        dirMode: 0o700,
      })
    })
  } catch {
    // Deliberately swallowed; see the module note. A ledger write must never
    // take down a chat request or a card refresh.
  }
}

/**
 * Remove ledger files that have gone stale across ALL accounts (#448 re-review #4).
 *
 * `pruneLedgerDays` only runs on write, so a file belonging to an account that
 * was deleted or simply stopped being used is never written again — its days
 * would sit on disk forever, contradicting PRIVACY.md's "at most 60 days".
 * This sweep runs at startup (see `index.ts`) over every
 * `.workbuddy-ledger.<region>.<accountId>.json` file:
 *   - a file whose newest day is older than the retention window is DELETED;
 *   - one with a mix of old and current days is rewritten with only the rows
 *     still inside the window.
 *
 * The cutoff is anchored to TODAY (`nowMs`), not to the file's own newest day —
 * anchoring to the file's newest day is exactly why an idle file never expired.
 * Only files matching the strict naming pattern are touched; unrelated files in
 * `$DSH_HOME` are left alone. Never throws. Returns the number of files deleted.
 */
export async function pruneLedgerFiles(nowMs: number = Date.now()): Promise<number> {
  const home = resolveDshHome()
  // Strict: `.workbuddy-ledger.<region>.<24-hex id>.json`, region ∈ {cn, global}.
  // The `unknown` bucket is included so a malformed-id file cannot linger.
  const filePattern = new RegExp(`^\\${LEDGER_PREFIX}\\.(cn|global)\\.([0-9a-f]{24}|unknown)\\.json$`)
  const cutoff = retentionCutoffDay(nowMs)
  let deleted = 0
  let names: string[]
  try {
    names = await readdir(home)
  } catch {
    return 0
  }
  for (const name of names) {
    if (!filePattern.test(name)) continue
    const path = join(home, name)
    // The ENTIRE read → merge → trim → write/delete runs under the SAME lock
    // `writeLedgerDay` takes (its path is this exact file, so the sibling
    // `<path>.lock` is shared). Reading and deciding OUTSIDE the lock, as an
    // earlier build did, let a concurrent poll commit a fresh sample between
    // our read and our write: we then wrote back a stale snapshot and silently
    // dropped that sample. Deleting outside the lock was worse — it could
    // unlink a file a writer was about to append to.
    try {
      const removed = await withFileLock(path, async () => {
        // Re-read INSIDE the lock: this is the authoritative content after any
        // writer that won the lock before us. A file that vanished between
        // readdir and lock acquisition is simply skipped.
        let raw: string
        try {
          raw = await readFile(path, 'utf8')
        } catch {
          return false
        }
        let parsed: Partial<LedgerDocument>
        try {
          parsed = JSON.parse(raw) as Partial<LedgerDocument>
        } catch {
          return false
        }
        if (parsed?.version !== STORE_FORMAT_VERSION || !Array.isArray(parsed.days)) return false
        const days = parsed.days.filter(isDay)
        // atMs-wins de-dup, identical to the write path, so a same-day sample a
        // concurrent writer committed is never overwritten by an older one.
        const merged = mergeLedgerDays([], days)
        const kept = merged.filter(entry => entry.day >= cutoff)
        if (kept.length === 0) {
          // Whole file is past the window: delete UNDER the same lock.
          await unlink(path)
          return true
        }
        if (kept.length < merged.length) {
          const document: LedgerDocument = { version: STORE_FORMAT_VERSION, days: kept }
          await writeFileAtomic(path, `${JSON.stringify(document, null, 2)}\n`, {
            mode: 0o600,
            dirMode: 0o700,
          })
        }
        return false
      })
      if (removed) deleted += 1
    } catch {
      // A single unreadable/malformed file must not abort the whole sweep.
    }
  }
  return deleted
}
