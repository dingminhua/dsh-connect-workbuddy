/**
 * ISSUE #595 — CN daily features roll at Asia/Shanghai midnight; global keeps
 * the host-local calendar day.
 *
 * The regression is pinned at 2026-11-02 16:00:00Z, which is already
 * 2026-11-03 00:00 in Shanghai but still 2026-11-02 08:00 in
 * America/Los_Angeles. A host-local day key would keep yesterday's done marks
 * alive for eight hours in CN, and `todaySummary` would report them as today's.
 */
import { readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { checkinReadingFresh, emptyAutoCheckinState, todaySummary } from '../src/auto-checkin.ts'
import { doneTodayMap, isDoneToday, markDoneToday } from '../src/daily-done-store.ts'
import { CN_DAY_TIME_ZONE, dayKeyFor, localDayKey, shanghaiDayKey } from '../src/day-boundary.ts'
import { growthTodaySummary } from '../src/growth-run.ts'

const CN_MIDNIGHT_MS = Date.UTC(2026, 10, 2, 16, 0, 0)

let savedTZ: string | undefined
let savedHome: string | undefined
let root: string

beforeEach(async () => {
  savedTZ = process.env.TZ
  savedHome = process.env.DSH_HOME
  process.env.TZ = 'America/Los_Angeles'
  root = await mkdtemp(join(tmpdir(), 'wb-issue595-'))
  process.env.DSH_HOME = root
})

afterEach(async () => {
  vi.useRealTimers()
  await rm(root, { force: true, recursive: true })
  if (savedHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = savedHome
  if (savedTZ === undefined) delete process.env.TZ
  else process.env.TZ = savedTZ
})

describe('issue #595 unified region day boundary', () => {
  it('CN follows Asia/Shanghai midnight while global follows the host day', () => {
    expect(CN_DAY_TIME_ZONE).toBe('Asia/Shanghai')
    expect(shanghaiDayKey(CN_MIDNIGHT_MS)).toBe('2026-11-03')
    expect(dayKeyFor('cn', CN_MIDNIGHT_MS - 1_000)).toBe('2026-11-02')
    expect(dayKeyFor('cn', CN_MIDNIGHT_MS)).toBe('2026-11-03')
    // At the Shanghai midnight the Los Angeles host is still 08:00 on Nov 2.
    expect(localDayKey(CN_MIDNIGHT_MS)).toBe('2026-11-02')
    expect(dayKeyFor('global', CN_MIDNIGHT_MS)).toBe('2026-11-02')
  })

  it('global still rolls at the host-local midnight (America/Los_Angeles)', () => {
    // 2026-11-03 00:00 PST is 2026-11-03 08:00Z.
    const hostMidnight = Date.UTC(2026, 10, 3, 8, 0, 0)
    expect(dayKeyFor('global', hostMidnight - 1_000)).toBe('2026-11-02')
    expect(dayKeyFor('global', hostMidnight)).toBe('2026-11-03')
    // At that host midnight Shanghai is already 16:00 on Nov 3.
    expect(dayKeyFor('cn', hostMidnight)).toBe('2026-11-03')
  })

  it('todaySummary checks the state against the owning region day', () => {
    const cnState = { ...emptyAutoCheckinState('2026-11-03'), doneAccountIds: ['acct-a'], scopeSize: 1 }
    expect(todaySummary(cnState, CN_MIDNIGHT_MS, 'cn')).toMatchObject({ done: 1, total: 1, pending: 0 })
    // Default stays CN because auto-check-in is CN-only.
    expect(todaySummary(cnState, CN_MIDNIGHT_MS)).toMatchObject({ done: 1, total: 1, pending: 0 })
    // The host-local day is still Nov 2, so this is not today's global state.
    expect(todaySummary(cnState, CN_MIDNIGHT_MS, 'global')).toBeUndefined()

    const globalState = { ...emptyAutoCheckinState('2026-11-02'), doneAccountIds: ['acct-b'], scopeSize: 1 }
    expect(todaySummary(globalState, CN_MIDNIGHT_MS, 'global')).toMatchObject({ done: 1, total: 1, pending: 0 })
    expect(todaySummary(globalState, CN_MIDNIGHT_MS, 'cn')).toBeUndefined()
  })

  it('checkinReadingFresh rolls at CN midnight even when the host day is unchanged', () => {
    const ttlMs = 10 * 60_000
    const justBefore = CN_MIDNIGHT_MS - 60_000
    const justAfter = CN_MIDNIGHT_MS + 60_000
    expect(justAfter - justBefore).toBeLessThan(ttlMs)
    expect(checkinReadingFresh(justBefore, justAfter, ttlMs, 'cn')).toBe(false)
    expect(checkinReadingFresh(justBefore, justAfter, ttlMs)).toBe(false)
    // Those same instants are inside one Los Angeles day.
    expect(checkinReadingFresh(justBefore, justAfter, ttlMs, 'global')).toBe(true)
  })

  it('growth summary uses the region day key, not the host day key', () => {
    const state = { ...emptyAutoCheckinState('2026-11-03'), doneAccountIds: ['acct-a'], scopeSize: 1 }
    expect(growthTodaySummary(state, dayKeyFor('cn', CN_MIDNIGHT_MS))).toEqual({ done: 1, total: 1 })
    expect(growthTodaySummary(state, dayKeyFor('global', CN_MIDNIGHT_MS))).toBeUndefined()
  })
})

describe('daily-done-store day boundary under TZ=America/Los_Angeles', () => {
  it('rolls CN done-today memory at Shanghai midnight while global stays on the host day', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(CN_MIDNIGHT_MS - 1_000)
    await markDoneToday('checkin', 'cn', ['acct-a'])
    await markDoneToday('checkin', 'global', ['acct-a'])
    expect(await isDoneToday('checkin', 'cn', 'acct-a')).toBe(true)
    expect(await isDoneToday('checkin', 'global', 'acct-a')).toBe(true)

    const cnFile = JSON.parse(await readFile(join(root, '.workbuddy-daydone-checkin.cn.json'), 'utf8'))
    expect(cnFile.day).toBe('2026-11-02')

    // At Shanghai midnight the Los Angeles host is still 08:00 on Nov 2.
    vi.setSystemTime(CN_MIDNIGHT_MS)
    expect(await isDoneToday('checkin', 'cn', 'acct-a')).toBe(false)
    expect(await doneTodayMap('checkin', 'cn')).toEqual({})
    expect(await isDoneToday('checkin', 'global', 'acct-a')).toBe(true)
    expect(await doneTodayMap('checkin', 'global')).toEqual({ 'acct-a': true })

    // The next mark writes the new CN day while global still carries Nov 2.
    await markDoneToday('checkin', 'cn', ['acct-b'])
    const nextCnFile = JSON.parse(await readFile(join(root, '.workbuddy-daydone-checkin.cn.json'), 'utf8'))
    expect(nextCnFile.day).toBe('2026-11-03')
    expect(await doneTodayMap('checkin', 'cn')).toEqual({ 'acct-b': true })
  })

  it('load ignores a persisted yesterday file after CN midnight while global still loads it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(CN_MIDNIGHT_MS)
    // A fresh DSH_HOME means the module mirror is empty, so `load` reads disk.
    const staleDoc = JSON.stringify({ version: 1, day: '2026-11-02', ids: ['acct-a'] })
    await writeFile(join(root, '.workbuddy-daydone-checkin.cn.json'), staleDoc, 'utf8')
    await writeFile(join(root, '.workbuddy-daydone-checkin.global.json'), staleDoc, 'utf8')
    expect(await isDoneToday('checkin', 'cn', 'acct-a')).toBe(false)
    expect(await doneTodayMap('checkin', 'cn')).toEqual({})
    expect(await isDoneToday('checkin', 'global', 'acct-a')).toBe(true)
    expect(await doneTodayMap('checkin', 'global')).toEqual({ 'acct-a': true })
  })
})

describe('issue #595 source wiring', () => {
  const src = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')

  function slice(start: string, end: string): string {
    const at = src.indexOf(start)
    expect(at, `${start} moved — update this guard`).toBeGreaterThan(-1)
    const rest = src.slice(at)
    const stop = rest.indexOf(end)
    expect(stop, `${end} moved — update this guard`).toBeGreaterThan(-1)
    return rest.slice(0, stop)
  }

  it('all daily runner call sites dispatch through the region helper', () => {
    expect(src).not.toMatch(/\blocalDayKey\s*\(/u)
    expect(slice('async function autoCheckinTick(', 'function scheduleAutoCheckin('))
      .toContain('dayKeyFor(region, nowMs)')
    expect(slice('function growthTodayOf(', 'const GROWTH_REGIONS'))
      .toContain('dayKeyFor(region, Date.now())')
    expect(slice('async function growthTick(', 'function scheduleGrowth('))
      .toContain('dayKeyFor(region, nowMs)')
    expect(slice('growthDoneAccountIds: async (region, cap) => {', 'Manual "run now" for a growth job'))
      .toContain('dayKeyFor(region, Date.now())')
    expect(slice('growthRun: async (region, action) => {', 'travelSupported: region =>'))
      .toContain('const today = dayKeyFor(region, nowMs)')
    expect(src).toContain('todaySummary(state, Date.now(), region)')
  })
})
