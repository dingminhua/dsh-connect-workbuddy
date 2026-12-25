import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { workbuddyPoolStorePath } from '../src/account-pool-store.ts'
import { createCascadeGuard, type CascadeGuard } from '../src/cascade-guard.ts'
import * as peers from '../src/host-peers.ts'

const minute = 60_000
let time: number
const now = () => time
let home: string
let sidecar: string
let guard: CascadeGuard

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'wb-cascade-'))
  vi.stubEnv('DSH_HOME', home)
  sidecar = `${workbuddyPoolStorePath('cn')}.cascade`
  time = 0
  guard = createCascadeGuard({ now })
})

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  await rm(home, { recursive: true, force: true })
})

async function takeTicket(account = 'beta') {
  const result = await guard.enter('model', account)
  if (!('lease' in result) || !result.lease) throw new Error('Expected a half-open lease')
  return result
}

async function takeLease(account = 'beta'): Promise<string> {
  return (await takeTicket(account)).lease
}

describe('CN cascade guard', () => {
  it('does not create an idle sidecar or touch either pool file; persists only opaque keys', async () => {
    expect(await guard.check('model')).toBeUndefined()
    expect(await guard.enter('model', 'alpha')).toEqual({})
    await expect(stat(sidecar)).rejects.toMatchObject({ code: 'ENOENT' })
    await guard.limit('model-name', 'alpha', 90 * minute, 'chat')
    const raw = await readFile(sidecar, 'utf8')
    expect(raw).not.toMatch(/alpha|model-name/)
    if (process.platform !== 'win32') expect((await stat(sidecar)).mode & 0o777).toBe(0o600)
    for (const region of ['cn', 'global'] as const) {
      await expect(stat(workbuddyPoolStorePath(region))).rejects.toMatchObject({ code: 'ENOENT' })
    }
  })

  it('keeps account reset and model cooldown separate across instances, using the longer deadline', async () => {
    expect(await guard.limit('model', 'alpha', 90 * minute, 'chat')).toBe(5 * minute)
    const peer = createCascadeGuard({ now })
    expect(await peer.check('model')).toBe(5 * minute)
    expect(await peer.check('model', 'alpha')).toBe(90 * minute)
    expect(await peer.enter('model', 'beta')).toEqual({ until: 5 * minute })
    expect(await peer.enter('other', 'alpha')).toEqual({})
    time = 45 * minute
    expect(await peer.enter('model', 'alpha')).toEqual({ until: 90 * minute })
    time = 90 * minute
    expect(await peer.check('model', 'alpha')).toBeUndefined()
  })

  it('reports only requested active account resets, ignoring pool cooldowns and leases', async () => {
    await guard.limit('model', 'alpha', 60 * minute, 'chat')
    await guard.limit('model', 'beta', minute, 'probe')
    await guard.limit('model', 'other', 90 * minute, 'probe')
    const ids = ['alpha', 'beta', 'gamma'] as const
    expect(await guard.accountResets('model', ids)).toEqual(new Map([['alpha', 60 * minute], ['beta', minute]]))
    time = 5 * minute
    await takeLease()
    expect(await guard.accountResets('model', ids)).toEqual(new Map([['alpha', 60 * minute]]))
    expect(await guard.accountResets('other', ids)).toEqual(new Map())
  })

  it('never escalates on probes, shortens an account reset, or consumes its first chat hit', async () => {
    expect(await guard.limit('model', 'alpha', 60 * minute, 'probe')).toBe(0)
    expect(await guard.limit('model', 'alpha', Number.MAX_VALUE, 'probe')).toBe(0)
    expect(await guard.enter('model', 'beta')).toEqual({})
    expect(await guard.limit('model', 'alpha', minute, 'chat')).toBe(5 * minute)
    expect(await guard.limit('model', 'beta', minute, 'probe')).toBe(5 * minute)
    expect(await guard.check('model', 'alpha')).toBe(60 * minute)
    expect(await guard.check('model', 'beta')).toBe(5 * minute)
  })

  it('serializes concurrent reports, deduplicates accounts and caps the backoff', async () => {
    const peer = createCascadeGuard({ now })
    const deadlines = await Promise.all([guard, peer].map((g, i) => g.limit('model', String(i), minute, 'chat')))
    expect(deadlines.sort((a, b) => a - b)).toEqual([5 * minute, 10 * minute])
    time = minute
    expect(await guard.limit('model', '1', minute, 'chat')).toBe(10 * minute)
    for (const [account, duration] of [['a', 20], ['b', 40], ['c', 60], ['d', 60]] as const) {
      expect(await guard.limit('model', account, time, 'chat')).toBe(time + duration * minute)
    }
    time += 31 * minute
    expect(await peer.limit('model', 'e', time, 'chat')).toBe(61 * minute)
  })

  it('ages individual chat hits out of a sliding 30-minute window', async () => {
    await guard.limit('model', 'alpha', minute, 'chat')
    time = 5 * minute
    await guard.limit('model', 'beta', time, 'chat')
    time = 30 * minute
    expect(await guard.limit('model', 'gamma', time, 'chat')).toBe(time + 10 * minute)
    time += 30 * minute
    expect(await guard.limit('model', 'gamma', time, 'chat')).toBe(time + 5 * minute)
  })

  it('reserves exactly one half-open send, not a check; success closes but retains deduplication', async () => {
    await guard.limit('model', 'alpha', 60 * minute, 'chat')
    time = 5 * minute
    const peer = createCascadeGuard({ now })
    expect(await peer.check('model')).toBeUndefined()
    expect(await guard.check('model', 'beta')).toBeUndefined()
    expect(await guard.canProbe('model', 'beta')).toBe(false)
    const results = await Promise.all([guard, peer].map((g, i) => g.enter('model', String(i))))
    const winner = results.find(r => !('until' in r))
    if (!winner || !('lease' in winner) || !winner.lease) throw new Error('Expected one winner')
    expect(results).toContainEqual({ until: time + 2 * minute })
    expect(await guard.check('model')).toBe(time + 2 * minute)
    await peer.finish('model', winner.lease, true)
    expect(await guard.enter('model', 'beta')).toEqual({})
    expect(await guard.check('model', 'alpha')).toBe(60 * minute)
    expect(await guard.limit('model', 'alpha', minute, 'chat')).toBe(time + 5 * minute)
    expect(await guard.limit('model', 'beta', time, 'chat')).toBe(time + 10 * minute)
  })

  it('still serializes the first sends after a long account reset outlives the hit window', async () => {
    await guard.limit('model', 'alpha', 4 * 60 * minute, 'chat')
    time = 4 * 60 * minute
    const lease = await takeLease('alpha')
    expect(await guard.enter('model', 'beta')).toEqual({ until: time + 2 * minute })
    await guard.finish('model', lease, true)
    expect(await guard.enter('model', 'beta')).toEqual({})
  })

  it('reclaims failed and expired leases and ignores late successes after re-limit', async () => {
    await guard.limit('model', 'alpha', minute, 'chat')
    time = 5 * minute
    const expired = await takeLease()
    time += 2 * minute
    const failed = await takeLease()
    await guard.finish('model', expired, true)
    expect(await guard.check('model')).toBe(time + 2 * minute)
    await guard.finish('model', failed, false)
    const stale = await takeLease('alpha')
    expect(await guard.limit('model', 'alpha', time, 'chat')).toBe(time + 5 * minute)
    await guard.finish('model', stale, true)
    expect(await guard.check('model')).toBe(time + 5 * minute)
  })

  it('retains a failed heartbeat locally, republishes on recovery and stops on abort', async () => {
    await guard.limit('model', 'alpha', minute, 'chat')
    time = 5 * minute
    const ticket = await takeTicket()
    const controller = new AbortController()
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    ticket.keepAlive(controller.signal)
    vi.spyOn(peers, 'writeFileAtomic').mockRejectedValueOnce(new Error('storage full'))
    time += minute
    vi.advanceTimersByTime(minute)
    expect(await guard.check('model')).toBe(time + 2 * minute)
    time += minute
    vi.advanceTimersByTime(minute)
    await guard.check('model')
    const peer = createCascadeGuard({ now })
    expect(await peer.check('model')).toBe(time + 2 * minute)
    controller.abort()
    expect(vi.getTimerCount()).toBe(0)
    await guard.finish('model', ticket.lease, false)
    expect(await peer.check('model')).toBeUndefined()
  })

  it('stops a delayed heartbeat rather than extending a replacement lease', async () => {
    await guard.limit('model', 'alpha', minute, 'chat')
    time = 5 * minute
    const ticket = await takeTicket()
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    ticket.keepAlive(new AbortController().signal)
    time += 2 * minute // owner stalled past expiry; another process recovered the lease
    const peer = createCascadeGuard({ now })
    expect(await peer.enter('model', 'other')).toHaveProperty('lease')
    time += minute
    vi.advanceTimersByTime(minute)
    expect(await guard.check('model')).toBe(time + minute)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('honors published limits even when acquiring the writer lock fails', async () => {
    await guard.limit('model', 'alpha', 60 * minute, 'chat')
    const peer = createCascadeGuard({ now })
    vi.spyOn(peers, 'withFileLock').mockRejectedValueOnce(new Error('lock timeout'))
    expect(await peer.enter('model', 'alpha')).toEqual({ until: 60 * minute })
  })

  it('retains a failed write and rejects a late success against the old on-disk lease', async () => {
    await guard.limit('model', 'alpha', minute, 'chat')
    time = 5 * minute
    const stale = await takeLease()
    vi.spyOn(peers, 'writeFileAtomic').mockRejectedValueOnce(new Error('storage full'))
    expect(await guard.limit('model', 'beta', 60 * minute, 'chat')).toBe(15 * minute)
    await guard.finish('model', stale, true)
    expect(await createCascadeGuard({ now }).check('model')).toBe(15 * minute)
  })

  it('degrades locally on storage failure without disclosing errors and syncs again on recovery', async () => {
    const warn = vi.fn()
    guard = createCascadeGuard({ now, warn })
    await mkdir(sidecar)
    expect(await guard.limit('model', 'alpha', 60 * minute, 'chat')).toBe(5 * minute)
    expect(await guard.check('model', 'alpha')).toBe(60 * minute)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(warn.mock.calls)).not.toContain(home)
    await rm(sidecar, { recursive: true })
    expect(await guard.enter('model', 'beta')).toEqual({ until: 5 * minute })
    expect(await createCascadeGuard({ now }).check('model', 'alpha')).toBe(60 * minute)
  })

  it.each(['{', '{"version":2}', '{"version":1,"models":null}'])('does not overwrite unreadable state: %s', async raw => {
    await writeFile(sidecar, raw)
    await guard.limit('__proto__', 'constructor', minute, 'chat')
    expect(await guard.check('__proto__')).toBe(5 * minute)
    expect(await readFile(sidecar, 'utf8')).toBe(raw)
  })
})
