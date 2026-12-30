/**
 * #438 — the maintainer's review asked for an explicit retention period and a
 * storage cap on the local credit ledger. These pin the two bounds so a future
 * refactor cannot quietly turn the bounded file back into an unbounded log.
 *
 * #448 — the ledger is now per-account: a valid 24-hex hashed id is part of the
 * filename, so switching accounts must not mix their days. The isolation test
 * below pins that boundary.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  LEDGER_MAX_DAYS,
  LEDGER_MAX_EXPIRIES,
  ledgerStorePath,
  localDay,
  normalized,
  pruneLedgerDays,
  pruneLedgerFiles,
  readLedger,
  readRegionLedgers,
  retentionCutoffDay,
  writeLedgerDay,
} from '../src/ledger-store.ts'
import type { LedgerDay } from '../src/ledger-store.ts'

/** A valid 24-hex hashed account id (what `workbuddyAccountId` produces). */
const ACCOUNT = 'a'.repeat(24)
/** A second account, to prove the two files do not share a day. */
const OTHER = 'b'.repeat(24)

let home: string
let previousHome: string | undefined
beforeEach(async () => {
  previousHome = process.env.DSH_HOME
  home = await mkdtemp(join(tmpdir(), 'wb-ledger-retention-'))
  process.env.DSH_HOME = home
})
afterEach(async () => {
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  await rm(home, { recursive: true, force: true })
})

function dayOf(date: string): LedgerDay {
  return { day: date, atMs: Date.parse(`${date}T12:00:00Z`), total: 100, dailyPkgCount: 0, dailyPkgSum: 0 }
}

/** Generate N consecutive calendar days ending 2026-12-31, UTC. */
function consecutiveDays(count: number): LedgerDay[] {
  const end = Date.UTC(2026, 11, 31)
  return Array.from({ length: count }, (_, i) => {
    const d = new Date(end - (count - 1 - i) * 86_400_000)
    const label = `${d.getUTCFullYear()}-${`${d.getUTCMonth() + 1}`.padStart(2, '0')}-${`${d.getUTCDate()}`.padStart(2, '0')}`
    return dayOf(label)
  })
}

describe('pruneLedgerDays', () => {
  it('keeps at most the newest maxDays days', () => {
    const days = consecutiveDays(LEDGER_MAX_DAYS + 20)
    const pruned = pruneLedgerDays(days, LEDGER_MAX_DAYS)
    expect(pruned).toHaveLength(LEDGER_MAX_DAYS)
    expect(pruned[0]!.day).toBe(days[20]!.day)
    expect(pruned[pruned.length - 1]!.day).toBe(days[days.length - 1]!.day)
  })

  it('drops a stale row that is outside the calendar window even when few rows exist', () => {
    // A count cap alone would keep this row (only 3 rows total). The date window
    // is what evicts it — this is the "sampling stopped for a while" case.
    const days = [dayOf('2025-01-01'), dayOf('2026-12-16'), dayOf('2026-12-17')]
    const pruned = pruneLedgerDays(days, LEDGER_MAX_DAYS)
    expect(pruned.map(d => d.day)).toEqual(['2026-12-16', '2026-12-17'])
  })

  it('is calendar-based, so a UTC/DST boundary does not shift the cutoff', () => {
    // 2026-03-08 is a US DST switch; a local-time subtraction could land on the
    // previous day. The cutoff must always be a whole number of calendar days.
    const days = [dayOf('2026-03-01'), dayOf('2026-03-08')]
    expect(pruneLedgerDays(days, 8).map(d => d.day)).toEqual(['2026-03-01', '2026-03-08'])
    expect(pruneLedgerDays(days, 7).map(d => d.day)).toEqual(['2026-03-08'])
  })

  it('returns empty for a non-positive cap and never mutates the input', () => {
    const days = [dayOf('2026-12-17')]
    expect(pruneLedgerDays(days, 0)).toEqual([])
    expect(pruneLedgerDays(days, -1)).toEqual([])
    expect(days).toHaveLength(1)
  })

  it('caps the ROW COUNT even when every row is inside the date window', () => {
    // The write path de-dupes by day, so a date window alone already bounds
    // normal data. This pins the SECOND, independent bound: a malformed/legacy
    // file with many rows on one day (all inside the window) must still be
    // trimmed to maxDays. Mutation test: removing slice(-maxDays) turns this red.
    const sameDay = Array.from({ length: LEDGER_MAX_DAYS + 15 }, () => dayOf('2026-12-17'))
    expect(pruneLedgerDays(sameDay)).toHaveLength(LEDGER_MAX_DAYS)
  })
})

describe('writeLedgerDay prunes on disk', () => {
  it('bounds the on-disk file to maxDays rows after repeated writes', async () => {
    // 120 consecutive days, oldest first. Each write reads the file back, so
    // this exercises the real merge-and-prune path, not just the pure helper.
    const all = consecutiveDays(120)
    for (const entry of all) await writeLedgerDay('cn', ACCOUNT, entry)
    const stored = await readLedger('cn', ACCOUNT)
    expect(stored).toHaveLength(LEDGER_MAX_DAYS)
    expect(stored[0]!.day).toBe(all[all.length - LEDGER_MAX_DAYS]!.day)
    expect(stored[stored.length - 1]!.day).toBe(all[all.length - 1]!.day)
    const raw = await readFile(ledgerStorePath('cn', ACCOUNT), 'utf8')
    expect(JSON.parse(raw).days).toHaveLength(LEDGER_MAX_DAYS)
  })

  it('never prunes away the day just written', async () => {
    await writeLedgerDay('cn', ACCOUNT, dayOf('2026-12-17'))
    expect((await readLedger('cn', ACCOUNT)).map(d => d.day)).toEqual(['2026-12-17'])
  })

  it('keeps a stale same-day sample from rolling a newer one back', async () => {
    // PR #448: the old write path replaced the same day unconditionally, so a
    // slow/out-of-order poll could overwrite today's good sample with stale
    // figures. atMs wins — the write path must now merge, not clobber.
    const newer = { ...dayOf('2026-12-17'), atMs: 2000, total: 150 }
    const older = { ...dayOf('2026-12-17'), atMs: 1000, total: 50 }
    await writeLedgerDay('cn', ACCOUNT, newer)
    await writeLedgerDay('cn', ACCOUNT, older)
    expect((await readLedger('cn', ACCOUNT))[0]!.total).toBe(150)
    // And the reverse order must not matter either.
    const other = { ...dayOf('2026-12-18'), total: 10 }
    await writeLedgerDay('cn', OTHER, other)
    expect((await readLedger('cn', OTHER))[0]!.total).toBe(10)
  })
})

describe('per-account isolation', () => {
  it('writes separate files and reads back only the calling account\'s days', async () => {
    // PR #448: switching accounts used to mix both balances into one per-region
    // file. Now the hashed id is in the path, so A's day is invisible to B.
    await writeLedgerDay('cn', ACCOUNT, { ...dayOf('2026-12-17'), total: 111 })
    await writeLedgerDay('cn', OTHER, { ...dayOf('2026-12-17'), total: 999 })
    expect((await readLedger('cn', ACCOUNT))[0]!.total).toBe(111)
    expect((await readLedger('cn', OTHER))[0]!.total).toBe(999)
    expect(await readLedger('cn', 'c'.repeat(24))).toEqual([])
  })

  it('falls back to a non-colliding bucket for a malformed id (no path traversal)', async () => {
    await writeLedgerDay('cn', '../evil', { ...dayOf('2026-12-17'), total: 7 })
    // It must not address a real account's file, and must not write outside
    // DSH_HOME. Reading a valid account stays empty.
    expect(await readLedger('cn', ACCOUNT)).toEqual([])
  })
})

describe('pruneLedgerFiles (cross-file retention, #448 re-review #4)', () => {
  // A fixed "today" so the test never drifts with the wall clock.
  const TODAY = Date.UTC(2026, 0, 15, 12)
  const daysBack = (n: number) => new Date(TODAY - n * 86_400_000).toISOString().slice(0, 10)

  async function writeRawFile(name: string, offsets: number[]): Promise<string> {
    const path = join(home, name)
    const days = offsets.map(n => dayOf(daysBack(n)))
    await writeFile(path, `${JSON.stringify({ version: 1, days })}\n`, 'utf8')
    return path
  }

  it('deletes a whole file whose newest day is outside the 60-day window', async () => {
    // An idle/deleted account is never written again, so pruneLedgerDays never
    // sees it. Only a startup sweep can remove it — this is the whole point.
    const stale = await writeRawFile(`.workbuddy-ledger.cn.${ACCOUNT}.json`, [
      90, 80,
    ])
    const deleted = await pruneLedgerFiles(TODAY)
    expect(deleted).toBe(1)
    expect(await readFile(stale, 'utf8').catch(() => null)).toBeNull()
  })

  it('rewrites a file with a mix of stale and current days, keeping only current', async () => {
    const path = await writeRawFile(`.workbuddy-ledger.global.${OTHER}.json`, [
      90, 59, 1,
    ])
    const deleted = await pruneLedgerFiles(TODAY)
    expect(deleted).toBe(0)
    const kept = JSON.parse(await readFile(path, 'utf8')).days as { day: string }[]
    expect(kept.map(d => d.day)).toEqual([daysBack(59), daysBack(1)])
  })

  it('leaves a file inside the window untouched and ignores unrelated files', async () => {
    const name = `.workbuddy-ledger.cn.${ACCOUNT}.json`
    const path = await writeRawFile(name, [3, 0])
    const before = await readFile(path, 'utf8')
    const unrelated = join(home, 'settings.json')
    await writeFile(unrelated, '{}', 'utf8')
    const deleted = await pruneLedgerFiles(TODAY)
    expect(deleted).toBe(0)
    expect(await readFile(path, 'utf8')).toBe(before)
    expect(await readFile(unrelated, 'utf8')).toBe('{}')
  })

  it('does not touch a file with a malformed (non-24-hex) account id in its name', async () => {
    const path = await writeRawFile('.workbuddy-ledger.cn.short.json', [90])
    expect(await pruneLedgerFiles(TODAY)).toBe(0)
    expect(await readFile(path, 'utf8')).toContain(daysBack(90))
  })
})

/**
 * #448 第五轮 review #5：cutoff 的锚点必须取**本地**日历日（`localDay(nowMs)`），
 * 再当 UTC 标签做纯日历减法。账本 day 标签由 localDay() 生成，是本地日历日；
 * 若锚点用 UTC 日，东半球时区（nowMs 落在 UTC 晚间、本地已次日）会把 cutoff
 * 算早一天，窗口多留一天、实际保留 61 个本地日。减法仍走 UTC 日历而非
 * `localDay(nowMs - 59d)`，以避开 DST 的小时偏移。
 */
describe('retentionCutoffDay (本地日锚点 + UTC 日历减法, #448 review #5)', () => {
  // vitest.config 把进程钉在 TZ=UTC（保证多数测试时区无关）；这里必须临时切到
  // 东八区才能暴露「UTC 日锚点」与「本地日 day 标签」错配一天的缺陷。用完恢复。
  let savedTZ: string | undefined
  beforeEach(() => { savedTZ = process.env.TZ; process.env.TZ = 'Asia/Shanghai' })
  afterEach(() => {
    if (savedTZ === undefined) delete process.env.TZ
    else process.env.TZ = savedTZ
  })

  it('在 UTC 晚间的锚点取本地日历日，与账本 day 标签同一体系', () => {
    // 20:00Z 在东八区是次日 04:00：本地日锚点=01-16，减 59 天=11-18。
    // 若把锚点错用 UTC 日（01-15），会得到 11-17，比契约早一天。
    // Mutation test: 把锚点换回 UTC 日 getter 即变红。
    const eveningUtc = Date.UTC(2026, 0, 15, 20)
    expect(retentionCutoffDay(eveningUtc, LEDGER_MAX_DAYS)).toBe('2025-11-18')
  })

  it('窗口边界那天被保留，斜面日不能被提前删掉', async () => {
    const path = join(home, `.workbuddy-ledger.cn.${ACCOUNT}.json`)
    // 边界日 2025-11-18 = 本地日锚点 2026-01-16 往前 59 个日历日。
    await writeFile(path, `${JSON.stringify({ version: 1, days: [dayOf('2025-11-18')] })}\n`, 'utf8')
    // 东八区下跑 sweep：若锚点错用 UTC 日，cutoff 算成 11-17，会误删 11-18 这天。
    const deleted = await pruneLedgerFiles(Date.UTC(2026, 0, 15, 20))
    expect(deleted).toBe(0)
    expect(JSON.parse(await readFile(path, 'utf8')).days).toHaveLength(1)
  })
})

describe('normalized expiry cap', () => {
  it('keeps at most LEDGER_MAX_EXPIRIES entries and sorts them by time', () => {
    const expiries = Array.from({ length: LEDGER_MAX_EXPIRIES + 10 }, (_, i) => ({
      remain: i, expiresAtMs: Date.UTC(2026, 11, 31) - i * 1000,
    }))
    const out = normalized({ ...dayOf('2026-12-17'), expiries })
    expect(out.expiries).toHaveLength(LEDGER_MAX_EXPIRIES)
    expect(out.expiries![0]!.expiresAtMs).toBeLessThan(out.expiries![1]!.expiresAtMs)
  })

  it('rounds and preserves the original package size', () => {
    // PR #448: `size` is the full capacity used by the reducer for new-package
    // income; float noise must be normalized at the store boundary.
    const out = normalized({
      ...dayOf('2026-12-17'),
      expiries: [{ remain: 70.129, expiresAtMs: FUTURE_TEST, size: 100.004 }],
    })
    expect(out.expiries![0]!.remain).toBe(70.13)
    expect(out.expiries![0]!.size).toBe(100)
  })
})

const FUTURE_TEST = 4_000_000_000_000

describe('readRegionLedgers', () => {
  it('reads every account ledger of the region and skips other regions, malformed/unknown ids and unrelated files', async () => {
    await writeLedgerDay('cn', ACCOUNT, dayOf('2026-12-29'))
    await writeLedgerDay('cn', OTHER, dayOf('2026-12-30'))
    await writeLedgerDay('global', ACCOUNT, dayOf('2026-12-29'))
    await writeFile(join(home, `.workbuddy-ledger.cn.${'c'.repeat(24)}.json`), JSON.stringify({ version: 1, days: [] }), 'utf8')
    await writeFile(join(home, '.workbuddy-ledger.cn.unknown.json'), JSON.stringify({ version: 1, days: [dayOf('2026-12-29')] }), 'utf8')
    await writeFile(join(home, 'unrelated.json'), JSON.stringify({ version: 1, days: [dayOf('2026-12-29')] }), 'utf8')
    const ledgers = await readRegionLedgers('cn')
    expect(ledgers).toHaveLength(2)
    expect(ledgers.map(days => days[0]!.day)).toEqual(['2026-12-29', '2026-12-30'])
  })
})
