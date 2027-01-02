/**
 * ISSUE #463 review — fake-timer regression for the background travel clock.
 *
 * The review asked for two linked guarantees:
 *  - a timer that fires while a travel tick is still RUNNING must clear its
 *    registration before the `running` guard can early-return, and the
 *    in-flight tick's `finally` must re-arm when the switch is still on and no
 *    pending timer exists;
 *  - a tick that settles while the switch is OFF must not leave a timer (or a
 *    fired ghost registration) behind — otherwise the next switch-on sees a
 *    registered handle and skips scheduling, and the background job goes silent.
 *
 * The test mounts the real plugin with only setTimeout/clearTimeout faked (so
 * real temp-file I/O still settles) and pauses the first travel-status fetch in
 * flight while the switch is toggled.
 */
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as WorkBuddy from '../src/index.ts'
import { workbuddyAccountId, workbuddyVaultDir } from '../src/auth.ts'
import { TRAVEL_BATCH_GAP_MS, TRAVEL_IDLE_MS } from '../src/growth-travel.ts'

const realFetch = globalThis.fetch
let context: Context | undefined
let liveConfig: Record<string, unknown> = {}
let releasePending: (() => void) | undefined

/** The 0.1.7-shaped settings service, as used by multiplier-schedule-spin. */
class MemorySettings extends Service {
  constructor(ctx: Context) { super(ctx, 'settings') }
  configure() { return () => {} }
  describe() {
    return [{ ns: WorkBuddy.WORKBUDDY_SETTINGS_NS, autoGenerate: true, revision: 0, applies: 'live', value: liveConfig }]
  }
  async update(_ns: string, patch: Record<string, unknown>): Promise<void> {
    for (const [key, value] of Object.entries(patch)) liveConfig[key] = structuredClone(value)
    emitVolatile()
  }
  async mutate(_ns: string, ops: { op: string, path: string[], value: unknown }[]): Promise<void> {
    for (const op of ops) liveConfig[op.path[0] as string] = structuredClone(op.value)
  }
}

function emitVolatile(): void {
  ;(context as unknown as { emit(name: string): void })?.emit('loader/volatile-update')
}

const ACCOUNT_ID = workbuddyAccountId({ uin: '100000000001', uid: 'uid-cn', nickname: 'Alpha' })

async function cnAuthFile(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'wb-travel-clock-'))
  const dir = join(root, 'auth')
  await mkdir(dir, { recursive: true })
  const file = join(dir, 'workbuddy-desktop-ai.info')
  await writeFile(file, JSON.stringify({
    account: { uid: 'uid-cn', uin: '100000000001', nickname: 'Alpha', enterpriseId: '' },
    auth: {
      accessToken: 'token-cn', refreshToken: 'refresh-cn', tokenType: 'Bearer',
      domain: 'www.codebuddy.cn', expiresAt: Math.floor(Date.now() / 1000) + 86_400,
      refreshExpiresAt: Math.floor(Date.now() / 1000) + 7 * 86_400,
    },
  }), 'utf8')
  return file
}

function jsonEnvelope(data: unknown): Response {
  return new Response(JSON.stringify({ code: 0, msg: 'OK', data }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

/** Let real I/O (temp-file reads) and microtasks progress while fake timers stay frozen. */
async function settle(turns = 12): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise<void>(resolve => setImmediate(resolve))
    await Promise.resolve()
  }
}

async function waitFor(check: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 4000
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  throw new Error('timed out waiting for ' + label)
}

interface TravelHarness {
  statusCalls: string[]
  travelCalls: string[]
  firstSignal: () => AbortSignal | null | undefined
  releaseFirst: () => void
}

async function mountTravelPaused(twoMembers = false): Promise<TravelHarness> {
  const authFile = await cnAuthFile()
  const memberAccountIds = [ACCOUNT_ID]
  if (twoMembers) {
    const account = { uin: '100000000002', uid: 'uid-cn-b', nickname: 'Beta' }
    const accountId = workbuddyAccountId(account)
    const dir = workbuddyVaultDir('cn')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, `${accountId}.json`), JSON.stringify({
      version: 1, accountId, account,
      auth: {
        accessToken: 'token-b', refreshToken: 'refresh-b', domain: 'www.codebuddy.cn',
        expiresAt: Math.floor(Date.now() / 1000) + 86_400,
      },
    }))
    memberAccountIds.push(accountId)
  }
  liveConfig = {
    authFile,
    // This file pins the old immediate-start timeline: issue #623's startup
    // delay is exercised by `issue623-startup-stagger.spec.ts`.
    startupDelaySec: 0,
    regions: {
      cn: {
        autoRefreshMultipliers: false,
        pool: {
          enabled: false,
          growthTravel: true,
          memberAccountIds,
          refreshCredentials: false,
        },
      },
      global: { autoRefreshMultipliers: false, enabled: false },
    },
  }
  const statusCalls: string[] = []
  const travelCalls: string[] = []
  let firstSignal: AbortSignal | null | undefined
  let release: (() => void) | undefined
  const firstGate = new Promise<void>(resolve => { release = resolve })
  releasePending = () => { release?.() }
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : typeof (input as { url?: unknown })?.url === 'string'
          ? (input as { url: string }).url
          : String(input)
    if (url.includes('/activity/growth/buddy/travel/')) travelCalls.push(new URL(url).pathname.split('/').pop() ?? '')
    if (url.includes('/activity/growth/buddy/travel/claim')) return jsonEnvelope({})
    if (url.includes('/activity/growth/buddy/travel/status')) {
      statusCalls.push(url)
      if (statusCalls.length === 1) {
        firstSignal = init?.signal
        // Deliberately ignore cancellation: the batch must guard late results too.
        await firstGate
        if (twoMembers) return jsonEnvelope({ state: 'arrived', record_id: 7 })
      }
      return jsonEnvelope({
        state: 'traveling',
        location: { id: 1, name: '咖啡馆' },
        arrive_at: 1_800_000_000,
        server_now: 1_799_990_000,
      })
    }
    return new Response('{}', { status: 404 })
  }) as unknown as typeof fetch

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const ctx = new Context()
  context = ctx
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(MemorySettings)
  WorkBuddy.apply(ctx, liveConfig as WorkBuddy.Config)
  // Let the credential store's initial scan complete before the seeded 0ms
  // travel timer runs, so the tick sees its members and issues a request.
  await settle(30)
  return { statusCalls, travelCalls, firstSignal: () => firstSignal, releaseFirst: () => { release?.() } }
}

function setGrowthTravel(enabled: boolean): void {
  const regions = liveConfig['regions'] as { cn: { pool: { growthTravel: boolean } } }
  regions.cn.pool.growthTravel = enabled
  emitVolatile()
}

/** Arm/run the seeded startup tick and wait until its first status fetch is pending. */
async function startFirstTick(h: TravelHarness): Promise<void> {
  await vi.advanceTimersByTimeAsync(0)
  await waitFor(() => h.statusCalls.length === 1, 'first travel status request')
}

afterEach(async () => {
  releasePending?.()
  releasePending = undefined
  await context?.fiber.dispose()
  context = undefined
  liveConfig = {}
  globalThis.fetch = realFetch
  vi.useRealTimers()
})

describe('issue #463 review — travel background timer survives rapid switch toggles', () => {
  it('rapid OFF → ON while a tick is in flight keeps the heartbeat armed without overlapping', async () => {
    const h = await mountTravelPaused()
    await startFirstTick(h)
    expect(h.statusCalls).toHaveLength(1)

    // Toggle off then on while the first status request is still in flight.
    setGrowthTravel(false)
    setGrowthTravel(true)
    // The fresh 0ms timer fires while the first tick is still running. It must
    // clear its registration before the running guard returns, and must NOT
    // start an overlapping travel request.
    await vi.advanceTimersByTimeAsync(0)
    await settle(10)
    expect(h.statusCalls).toHaveLength(1)

    // Let the in-flight tick finish. Its finally must re-arm because the switch
    // is still on and no pending timer exists.
    h.releaseFirst()
    await settle(30)
    expect(h.statusCalls).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(TRAVEL_IDLE_MS)
    await waitFor(() => h.statusCalls.length >= 2, 'next travel status request after the idle interval')
    expect(h.statusCalls.length).toBeGreaterThanOrEqual(2)
  })

  it('a tick that settles while the switch is OFF arms nothing; switching ON runs immediately (no ghost handle)', async () => {
    const h = await mountTravelPaused()
    await startFirstTick(h)
    expect(h.statusCalls).toHaveLength(1)

    // Turn off while the first tick is in flight, then let that tick settle in
    // the disabled state. It must not schedule another tick while off.
    setGrowthTravel(false)
    h.releaseFirst()
    await settle(30)

    // A full idle interval while OFF must send no travel request. In the old
    // shape this timer fired while off and left its dead handle registered.
    await vi.advanceTimersByTimeAsync(TRAVEL_IDLE_MS)
    await settle(15)
    expect(h.statusCalls).toHaveLength(1)

    // Turning the switch back on must arm a fresh 0ms tick immediately.
    setGrowthTravel(true)
    await vi.advanceTimersByTimeAsync(0)
    await waitFor(() => h.statusCalls.length >= 2, 'status request immediately after re-enabling')
    expect(h.statusCalls.length).toBeGreaterThanOrEqual(2)
  })

  it.each([false, true])('two members: disposal during the first status cancels the claim and next account (dispose=%s)', async dispose => {
    const h = await mountTravelPaused(true)
    await startFirstTick(h)
    if (dispose) {
      await context?.fiber.dispose()
      context = undefined
    }
    h.releaseFirst()
    if (dispose) {
      await settle(30)
      await vi.advanceTimersByTimeAsync(TRAVEL_BATCH_GAP_MS)
      expect(vi.getTimerCount()).toBe(0)
      await vi.advanceTimersByTimeAsync(TRAVEL_IDLE_MS * 3)
      expect(h.travelCalls).toEqual(['status'])
      expect(h.firstSignal()?.aborted).toBe(true)
    } else {
      // Positive control: both members really resolve, and a failed claim on
      // the first account does not prevent the second from being checked.
      await vi.waitFor(() => expect(h.statusCalls).toHaveLength(2), { timeout: 4000, interval: 100 })
      expect(h.travelCalls).toEqual(['status', 'claim', 'status'])
    }
  })

  it('disposing the plugin while a tick is in flight stops the clock permanently (no post-dispose status)', async () => {
    const h = await mountTravelPaused()
    await startFirstTick(h)
    expect(h.statusCalls).toHaveLength(1)

    // Dispose while the first status request is still in flight.
    const ctx = context
    expect(ctx).toBeDefined()
    await ctx?.fiber.dispose()
    context = undefined

    // Releasing the request after disposal lets the tick reach its finally,
    // but the disposed instance must NOT re-arm the travel clock.
    h.releaseFirst()
    await settle(30)
    // The disposed instance must leave no timer registered at all (other
    // plugin clocks were cleared by disposal too).
    expect(vi.getTimerCount()).toBe(0)

    // Advancing several idle intervals must produce no further travel status
    // request from the disposed plugin (only the original in-flight one).
    await vi.advanceTimersByTimeAsync(TRAVEL_IDLE_MS * 3)
    await settle(20)
    expect(h.statusCalls).toHaveLength(1)
  })
})
