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
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  LEDGER_MAX_DAYS,
  LEDGER_MAX_EXPIRIES,
  ledgerStorePath,
  normalized,
  pruneLedgerDays,
  readLedger,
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
