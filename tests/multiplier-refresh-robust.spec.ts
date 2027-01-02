/**
 * The scheduled price refresh's operational behaviour: what it does with a 429,
 * an unsigned region, and a failure.
 *
 * THE RULES ARE TESTED ELSEWHERE (`tests/multiplier-schedule.spec.ts`); this file
 * pins the WIRING, which is where a rule silently stops being applied:
 *
 *   1. a 429 must become a PAUSE read off the upstream's own words, not a
 *      generic backoff step — the run that produced this checked the error
 *      class, the status code and the reset sentence end to end;
 *   2. an unsigned region must be reported as PAUSED rather than as a failure,
 *      which is only true if the tick asks `store.current()` BEFORE it calls
 *      `resolve()` (that one throws for both "no account" and "refused");
 *   3. a failure that is not a 429 must arm a BACKOFF, visibly shorter than the
 *      interval the user chose.
 *
 * All three are asserted through the same public surface the card reads — the
 * status document — so a refactor that keeps the rules but stops feeding them
 * fails here.
 *
 * @module dsh-connect-workbuddy/tests/multiplier-refresh-robust
 */

import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it } from 'vitest'
import * as WorkBuddy from '../src/index.ts'
import { WORKBUDDY_USAGE_PATH } from '../src/status-paths.ts'
import type { WorkBuddyWebMultiplierRefresh } from '../src/status-paths.ts'

const HOUR = 60 * 60_000
const realFetch = globalThis.fetch
let context: Context | undefined
let liveConfig: Record<string, unknown> = {}

class MemorySettings extends Service {
  constructor(ctx: Context) { super(ctx, 'settings') }
  configure() { return () => {} }
  describe() {
    return [{ ns: WorkBuddy.WORKBUDDY_SETTINGS_NS, autoGenerate: true, revision: 0, applies: 'live', value: liveConfig }]
  }
  async update(_ns: string, patch: Record<string, unknown>): Promise<void> {
    for (const [key, value] of Object.entries(patch)) liveConfig[key] = structuredClone(value)
    ;(context as unknown as { emit(name: string): void })?.emit('loader/volatile-update')
  }
  async mutate(_ns: string, ops: { op: string, path: string[], value: unknown }[]): Promise<void> {
    for (const op of ops) liveConfig[op.path[0] as string] = structuredClone(op.value)
  }
}

interface CapturedRoute {
  path: string
  handler: (req: never, res: never) => Promise<void> | void
}

let routes: CapturedRoute[] = []

const WebServer = {
  name: 'webServer',
  inject: [] as const,
  apply(ctx: Context) {
    ctx.provide('webServer', {
      register: (entry: CapturedRoute) => { routes.push(entry); return () => {} },
    })
  },
}

/** A CN account on disk, so the region can actually be read. */
async function cnAuthFile(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'wb-robust-'))
  const dir = join(root, 'auth')
  await mkdir(dir, { recursive: true })
  const file = join(dir, 'workbuddy-desktop-ai.info')
  await writeFile(file, JSON.stringify({
    account: { uid: 'uid-cn', uin: '100000000001', nickname: 'Alpha', enterpriseId: '' },
    auth: {
      accessToken: 'token-cn', refreshToken: 'refresh-cn', tokenType: 'Bearer',
      domain: 'www.codebuddy.cn', expiresAt: Date.now() + 86_400_000,
      refreshExpiresAt: Date.now() + 7 * 86_400_000,
    },
  }), 'utf8')
  return file
}

/**
 * A path no account is written to, so `current()` answers `undefined`.
 *
 * POINTING `authFile` AT A MISSING PATH IS NOT ENOUGH: the store also scans the
 * per-region VAULT under `$DSH_HOME`, so on a developer machine with real
 * sign-ins the "nobody is signed in" state cannot be constructed at all — the
 * region comes back signed in and the test measures nothing. `mount` therefore
 * repoints `$DSH_HOME` at an empty temp directory, which is the same isolation
 * `tests/account-pool-store.spec.ts` uses (and it also stops this file from
 * reading — or writing — the real profile).
 */
async function emptyAuthFile(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'wb-robust-empty-'))
  const dir = join(root, 'auth')
  await mkdir(dir, { recursive: true })
  return join(dir, 'workbuddy-desktop-ai.info')
}

async function call(path: string, region: string): Promise<Record<string, unknown>> {
  const route = routes.find(entry => entry.path === path)
  if (route === undefined) throw new Error(`route not mounted: ${path}`)
  let payload = ''
  await route.handler(
    {
      method: 'GET',
      url: `${path}?region=${region}`,
      headers: { host: '127.0.0.1:62283', origin: 'http://127.0.0.1' },
    } as never,
    {
      writeHead: () => {},
      write: () => {},
      end: (chunk?: string) => { payload = chunk ?? '' },
    } as never,
  )
  return JSON.parse(payload === '' ? '{}' : payload) as Record<string, unknown>
}

/** The runner's state as the card sees it, or `undefined` when absent. */
async function refreshState(region: string): Promise<WorkBuddyWebMultiplierRefresh | undefined> {
  const body = await call(WORKBUDDY_USAGE_PATH, region)
  return body['multiplierRefresh'] as WorkBuddyWebMultiplierRefresh | undefined
}

/**
 * Mount with one upstream behaviour, and record every timer delay requested.
 *
 * The delays are recorded rather than faked: the tick awaits a real network
 * read, so faking the clock would mean driving that read by hand. Recording the
 * requested delay answers the only question this file asks about the schedule
 * ("did it arm a backoff instead of the interval") without changing how time
 * works.
 */
async function mount(
  config: Record<string, unknown>,
  upstream: (url: string) => Response | Error,
  options: { readonly emptyHome?: boolean } = {},
): Promise<number[]> {
  routes = []
  // Issue #623: this file waits on the first multiplier tick with real timers
  // and asserts the backoff/interval delays. Pin the old immediate start so the
  // startup gate (covered by `issue623-startup-stagger.spec.ts`) is out of its way.
  liveConfig = { startupDelaySec: 0, ...config }
  if (options.emptyHome === true) {
    // See `emptyAuthFile`: without this the real vault decides the outcome.
    const home = await mkdtemp(join(tmpdir(), 'wb-robust-home-'))
    previousHome = process.env['DSH_HOME']
    process.env['DSH_HOME'] = home
  }
  const delays: number[] = []
  const realSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = ((handler: () => void, delayMs?: number) => {
    delays.push(delayMs ?? 0)
    return realSetTimeout(handler, delayMs)
  }) as typeof setTimeout
  globalThis.fetch = (async (input: never) => {
    const answer = upstream(String(input))
    if (answer instanceof Error) throw answer
    return answer
  }) as typeof fetch
  const ctx = new Context()
  context = ctx
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(WebServer)
  await ctx.plugin(MemorySettings)
  WorkBuddy.apply(ctx, liveConfig as WorkBuddy.Config)
  return delays
}

afterEach(async () => {
  globalThis.fetch = realFetch
  globalThis.setTimeout = realSetTimeoutRef
  if (previousHome === undefined) delete process.env['DSH_HOME']
  else process.env['DSH_HOME'] = previousHome
  previousHome = undefined
  await context?.fiber.dispose()
  context = undefined
  liveConfig = {}
  routes = []
})

const realSetTimeoutRef = globalThis.setTimeout
/** `$DSH_HOME` as it was before a test repointed it, so it is always restored. */
let previousHome: string | undefined

/** The upstream's 429 body, verbatim in shape: code 6004 and a 重置 sentence. */
function rateLimitedBody(resetAtIso: string): string {
  return JSON.stringify({
    code: 6004,
    msg: `您的使用量已超出频率限制，将在 ${resetAtIso} UTC+8 重置，您也可以切换其他模型继续使用。`,
  })
}

/** `YYYY-MM-DD HH:MM:SS` in UTC+8, the only spelling the parser accepts. */
function utc8Stamp(atMs: number): string {
  const shifted = new Date(atMs + 8 * HOUR)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}`
    + ` ${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}:${pad(shifted.getUTCSeconds())}`
}

describe('a 429 from the upstream', () => {
  it('pauses for the time the upstream named, clamped to the interval', async () => {
    const authFile = await cnAuthFile()
    const stated = Date.now() + 90 * 60_000
    await mount(
      { authFile, regions: { cn: { enabled: true } } },
      url => (url.includes('/v3/config') || url.includes('/v2/enterprises')
        ? new Response(rateLimitedBody(utc8Stamp(stated)), { status: 429 })
        : new Response('{}', { status: 404 })),
    )

    const state = await expectPolling(async () => {
      const current = await refreshState('cn')
      // The pause is recorded only once the tick has run and failed.
      return current?.rateLimitedUntilMs === undefined ? undefined : current
    })
    // ~90 minutes: the upstream named it and it fits inside the 6-hour interval.
    // A minute of slack absorbs the seconds the read took.
    expect(state.rateLimitedUntilMs).toBeGreaterThan(Date.now() + 89 * 60_000)
    expect(state.rateLimitedUntilMs).toBeLessThanOrEqual(Date.now() + 90 * 60_000)
    // It is a PAUSE, not an ordinary error: the card names a time instead of
    // quoting a refusal it cannot act on.
    expect(state.lastError).toBeDefined()
  })

  it('CLAMPS a quota-reset timestamp that would silence the feature for weeks', async () => {
    // The same envelope shape carries the monthly quota reset point. Trusting it
    // verbatim would stop the refresh until the next billing cycle, with nothing
    // on screen able to explain why — the reason `clampedRateLimitPauseMs` has a
    // ceiling at all.
    const authFile = await cnAuthFile()
    const stated = Date.now() + 28 * 24 * HOUR
    await mount(
      { authFile, regions: { cn: { enabled: true } } },
      url => (url.includes('/v3/config') || url.includes('/v2/enterprises')
        ? new Response(rateLimitedBody(utc8Stamp(stated)), { status: 429 })
        : new Response('{}', { status: 404 })),
    )

    const state = await expectPolling(async () => {
      const current = await refreshState('cn')
      return current?.rateLimitedUntilMs === undefined ? undefined : current
    })
    expect(state.rateLimitedUntilMs).toBeLessThanOrEqual(Date.now() + 6 * HOUR)
    expect(state.rateLimitedUntilMs).toBeGreaterThan(Date.now() + 5 * HOUR)
  })
})

describe('a region nobody signed in to', () => {
  it('is reported as paused instead of as a failure', async () => {
    // THE REPORTED DEFECT. A region the user does not use still carries
    // `enabled: true` by default, so a 6-hourly "no signed-in account" throw
    // painted the card red forever. `paused` and `lastError` are different fields
    // precisely so the card can word them differently.
    const authFile = await emptyAuthFile()
    const delays = await mount(
      { authFile, regions: { cn: { enabled: true } } },
      () => new Response('{}', { status: 404 }),
      { emptyHome: true },
    )

    const state = await expectPolling(async () => {
      const current = await refreshState('cn')
      return current?.paused === undefined ? undefined : current
    })
    expect(state.paused).toBe('signed-out')
    expect(state.lastError).toBeUndefined()
    // Nothing was attempted, so no attempt is dated — otherwise the next real
    // run would inherit a clock that started on work that never happened.
    expect(state.lastAttemptAtMs).toBeUndefined()
    // And it still comes back on its own: credentials live in files, and a file
    // appearing sends no `loader/volatile-update`, so a timer that stopped would
    // never notice a later sign-in.
    const heartbeat = delays.find(delay => delay === 6 * HOUR)
    expect(heartbeat, 'a paused region must re-arm on the normal interval').toBe(6 * HOUR)
  })
})

describe('a failure that is not a 429', () => {
  it('arms a backoff noticeably shorter than the chosen interval', async () => {
    // Without this, a socket fault that clears in seconds costs six hours of
    // stale prices. The jitter is added on top, so the assertion is a range
    // rather than an exact value.
    const authFile = await cnAuthFile()
    const delays = await mount(
      { authFile, regions: { cn: { enabled: true } } },
      () => new Error('socket hang up'),
    )

    const state = await expectPolling(async () => {
      const current = await refreshState('cn')
      return current?.lastError === undefined ? undefined : current
    })
    expect(state.rateLimitedUntilMs).toBeUndefined()
    const firstRetry = delays.find(delay => delay > 0 && delay < HOUR)
    expect(firstRetry, 'a failed attempt must re-arm on the first backoff step').toBeDefined()
    // First step is 5 minutes, plus at most 10% of it as spread.
    expect(firstRetry).toBeGreaterThanOrEqual(5 * 60_000)
    expect(firstRetry).toBeLessThanOrEqual(5 * 60_000 + 30_000)
  })
})

/**
 * Poll a value that a background tick produces.
 *
 * The startup refresh is fire-and-forget, so no fixed sleep is honest: too short
 * makes the test flaky, too long makes it slow. Throwing rather than returning
 * `undefined` keeps the assertions below simple.
 */
async function expectPolling<T>(read: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    const value = await read()
    if (value !== undefined) return value
    await new Promise(resolve => { setTimeout(resolve, 20) })
  }
  throw new Error('the scheduled refresh never recorded a state in time')
}
