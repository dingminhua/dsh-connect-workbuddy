import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { doneTodayMap, isDoneToday, markDoneToday } from '../src/daily-done-store.ts'

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'wb-daydone-'))
  process.env.DSH_HOME = root
})
afterEach(async () => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  await rm(root, { force: true, recursive: true })
})

describe('daily-done-store', () => {
  it('records a done account and never asks again today', async () => {
    expect(await isDoneToday('checkin', 'cn', 'acct-a')).toBe(false)
    await markDoneToday('checkin', 'cn', ['acct-a'])
    expect(await isDoneToday('checkin', 'cn', 'acct-a')).toBe(true)
    expect(await isDoneToday('checkin', 'cn', 'acct-b')).toBe(false)
  })

  it('persists to disk with only ids + day — no token / account name', async () => {
    await markDoneToday('checkin', 'global', ['acct-a'])
    const raw = await readFile(join(root, '.workbuddy-daydone-checkin.global.json'), 'utf8')
    expect(raw).toContain('acct-a')
    expect(raw).not.toContain('accessToken')
    expect(raw).not.toContain('accountName')
  })

  it('keeps the three facts in SEPARATE files (checkin != redeem != activity)', async () => {
    await markDoneToday('checkin', 'cn', ['a'])
    await markDoneToday('growth-redeem', 'cn', ['b'])
    await markDoneToday('growth-activity', 'cn', ['c'])
    expect(await isDoneToday('checkin', 'cn', 'a')).toBe(true)
    expect(await isDoneToday('checkin', 'cn', 'b')).toBe(false)
    expect(await isDoneToday('growth-redeem', 'cn', 'b')).toBe(true)
    expect(await isDoneToday('growth-activity', 'cn', 'c')).toBe(true)
  })

  it('doneTodayMap returns the recorded set for the first paint', async () => {
    await markDoneToday('growth-redeem', 'cn', ['a', 'b'])
    expect(await doneTodayMap('growth-redeem', 'cn')).toEqual({ a: true, b: true })
  })

  it.each([
    { tz: 'America/Los_Angeles', globalDone: true },
    { tz: 'Asia/Shanghai', globalDone: false },
  ])('resets CN stamps at Beijing midnight on a $tz host (#595)', async ({ tz, globalDone }) => {
    vi.stubEnv('TZ', tz)
    const midnight = Date.parse('2026-12-29T16:00:00Z')
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(midnight - 1_000)
    await markDoneToday('checkin', 'cn', ['a'])
    await markDoneToday('growth-redeem', 'global', ['b'])
    vi.setSystemTime(midnight)
    expect(await doneTodayMap('checkin', 'cn')).toEqual({})
    expect(await isDoneToday('checkin', 'cn', 'a')).toBe(false)
    expect(await isDoneToday('growth-redeem', 'global', 'b')).toBe(globalDone)
    await markDoneToday('checkin', 'cn', ['c'])
    const raw = JSON.parse(await readFile(join(root, '.workbuddy-daydone-checkin.cn.json'), 'utf8'))
    expect(raw).toMatchObject({ day: '2026-12-30', ids: ['c'] })
  })

  it('loads CN growth stamps from disk for the Beijing day after a restart', async () => {
    const path = join(root, '.workbuddy-daydone-growth-activity.cn.json')
    await writeFile(path, JSON.stringify({ version: 1, day: '2026-12-30', ids: ['a'] }))
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.parse('2026-12-29T16:00:00Z'))
    expect(await doneTodayMap('growth-activity', 'cn')).toEqual({ a: true })
  })
})
