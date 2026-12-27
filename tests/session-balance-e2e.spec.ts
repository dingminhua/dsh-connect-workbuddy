/**
 * Per-session selected balance, against the ACTUALLY MOUNTED plugin (index.ts
 * wiring + protected route + real credential store + real sidecar files).
 *
 * Synthetic auth fixtures only; fetchCredits is spied so NO upstream request is
 * ever made. Each fixture account answers a distinct balance so the test can
 * prove which account's number the route read: 账号A → 647, 账号B → 132.
 */
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as WorkBuddy from '../src/index.ts'
import { SESSION_ACCOUNT_BALANCE_PATH, WORKBUDDY_USAGE_PATH, withWorkBuddyRegion } from '../src/status-paths.ts'
import { sessionAccounts, sessionBalanceTarget, type AccountSession } from '../src/session-accounts.ts'
import { workbuddyAccountId, WorkBuddyCredentialStore, type WorkBuddyCredential } from '../src/auth.ts'
import { WorkBuddyUpstreamClient } from '../src/upstream.ts'

interface Route { path: string; auth?: string; handler: (req: never, res: never) => Promise<void> | void }

let context: Context | undefined
let routes: Route[] = []
let root: string
let tempHome: string
let previousDshHome: string | undefined
const sessions = new Map<string, AccountSession>()
let creditCalls: string[] = []
let liveConfig: Record<string, unknown> = {}

const FakeWebServer = {
  name: 'webServer',
  inject: [] as const,
  apply(ctx: Context) {
    ctx.provide('webServer', {
      register: (entry: Route) => {
        routes.push(entry)
        return () => {}
      },
    })
  },
}

const FakeSessions = {
  name: 'sessions',
  inject: [] as const,
  apply(ctx: Context) {
    ctx.provide('sessions', { get: (id: string) => sessions.get(id) })
  },
}

const FakeSettings = {
  name: 'settings',
  inject: [] as const,
  apply(ctx: Context) {
    ctx.provide('settings', {
      describe: () => [{ ns: 'dsh-connect-workbuddy', value: { regions: { cn: {} } } }],
      mutate: async () => {},
      configure: () => {},
    })
  },
}

const ID_A = workbuddyAccountId({ uin: '100000000001', uid: 'uid-1', nickname: '账号A' })
const ID_B = workbuddyAccountId({ uin: '100000000002', uid: 'uid-2', nickname: '账号B' })
const ID_G = workbuddyAccountId({ uin: '100000000003', uid: 'uid-g1', nickname: '账号G' })
const ACCOUNTS = [
  { id: ID_A, label: '账号A', available: true },
  { id: ID_B, label: '账号B', available: true },
] as const
const BALANCE: Record<string, number> = {
  'token-uid-1': 647,
  'token-uid-2': 132,
  'token-uid-g1': 555,
}

async function writeAuth(): Promise<string> {
  const dir = join(root, 'auth')
  await mkdir(dir, { recursive: true })
  const write = async (name: string, uid: string, uin: string, nickname: string) => {
    await writeFile(join(dir, name), JSON.stringify({
      account: { uid, uin, nickname, enterpriseId: '' },
      auth: {
        accessToken: 'token-' + uid,
        refreshToken: 'refresh-' + uid,
        tokenType: 'Bearer',
        domain: 'www.codebuddy.cn',
        expiresAt: Date.now() + 86_400_000,
        refreshExpiresAt: Date.now() + 7 * 86_400_000,
      },
    }), 'utf8')
  }
  await write('workbuddy-desktop-1.info', 'uid-1', '100000000001', '账号A')
  await write('workbuddy-desktop-2.info', 'uid-2', '100000000002', '账号B')
  return join(dir, 'workbuddy-desktop-1.info')
}

async function writeGlobalAuth(): Promise<string> {
  const dir = join(root, 'auth')
  await mkdir(dir, { recursive: true })
  const file = join(dir, 'workbuddy-desktop-global.info')
  await writeFile(file, JSON.stringify({
    account: { uid: 'uid-g1', uin: '100000000003', nickname: '账号G', enterpriseId: '' },
    auth: {
      accessToken: 'token-uid-g1',
      refreshToken: 'refresh-uid-g1',
      tokenType: 'Bearer',
      domain: 'www.codebuddy.ai',
      expiresAt: Date.now() + 86_400_000,
      refreshExpiresAt: Date.now() + 7 * 86_400_000,
    },
  }), 'utf8')
  return file
}

async function mount(authFile: string, pool?: Record<string, unknown>, extraRegions: Record<string, unknown> = {}): Promise<void> {
  routes = []
  const ctx = new Context()
  await ctx.plugin(FakeWebServer)
  await ctx.plugin(FakeSessions)
  await ctx.plugin(FakeSettings)
  liveConfig = {
    authFile,
    regions: { cn: { enabled: true, ...pool === undefined ? {} : { pool } }, ...extraRegions },
  }
  WorkBuddy.apply(ctx, liveConfig as WorkBuddy.Config)
  await new Promise(resolve => setTimeout(resolve, 0))
  context = ctx
}

function response(): {
  res: { writeHead: (status: number, headers?: Record<string, string>) => void; write: (chunk: string) => void; end: (payload?: string) => void }
  status: () => number
  headers: () => Record<string, string>
  body: () => Record<string, unknown>
} {
  let statusCode = 0
  let responseHeaders: Record<string, string> = {}
  const chunks: string[] = []
  return {
    res: {
      writeHead: (status: number, headers?: Record<string, string>) => { statusCode = status; if (headers !== undefined) responseHeaders = headers },
      write: (chunk: string) => { chunks.push(chunk) },
      end: (payload?: string) => { if (payload !== undefined) chunks.push(payload) },
    },
    status: () => statusCode,
    headers: () => responseHeaders,
    body: () => JSON.parse(chunks.join('') || '{}') as Record<string, unknown>,
  }
}

async function call(
  path: string,
  options: { url?: string; body?: unknown; method?: string } = {},
): Promise<{ status: number; headers: Record<string, string>; body: Record<string, unknown> }> {
  const route = routes.find(entry => entry.path === path)
  if (route === undefined) throw new Error('route not mounted: ' + path)
  const { res, status, headers, body } = response()
  const request = Object.assign(
    Readable.from(options.body === undefined ? [] : [Buffer.from(JSON.stringify(options.body))]),
    { method: options.method ?? 'POST', url: options.url ?? path, headers: { host: '127.0.0.1:62283' } },
  )
  await route.handler(request as never, res as never)
  return { status: status(), headers: headers(), body: body() }
}

async function balance(session: string, region: 'cn' | 'global' = 'cn') {
  return call(SESSION_ACCOUNT_BALANCE_PATH, {
    url: withWorkBuddyRegion(SESSION_ACCOUNT_BALANCE_PATH, region),
    body: { session },
  })
}

/** Seed the session's preference sidecar through the real session-accounts store. */
async function seed(
  live: AccountSession,
  value: string,
  served?: string,
  region: 'cn' | 'global' = 'cn',
  accounts: ReadonlyArray<{ id: string; label: string }> = ACCOUNTS,
): Promise<void> {
  const lookup = (id: string): AccountSession | undefined => sessions.get(id)
  const store = sessionAccounts(lookup, tempHome)
  await store.menu(region, { session: live.id, field: 'choice', value }, accounts as unknown as { id: string; label: string }[], true)
  if (served !== undefined) {
    const snapshot = await store.snapshot(region, live)
    await snapshot.confirm(served)
  }
}

async function flush(): Promise<void> { await new Promise(resolve => setTimeout(resolve, 0)) }

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'wb-session-balance-e2e-'))
  tempHome = await mkdtemp(join(tmpdir(), 'wb-session-balance-home-'))
  previousDshHome = process.env['DSH_HOME']
  process.env['DSH_HOME'] = tempHome
  sessions.clear()
  creditCalls = []
  vi.spyOn(WorkBuddyUpstreamClient.prototype, 'fetchCredits').mockImplementation(async (credential: WorkBuddyCredential) => {
    creditCalls.push(credential.accessToken)
    const total = BALANCE[credential.accessToken]
    if (total === undefined) throw new Error('unexpected synthetic account')
    return { total, expiringSoon: 0, packages: [] }
  })
  // applySelection's background restamp must not reach a real upstream either.
  vi.spyOn(WorkBuddyUpstreamClient.prototype, 'fetchModelBusy').mockResolvedValue(new Map())
})
afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  routes = []
  vi.restoreAllMocks()
  if (previousDshHome === undefined) delete process.env['DSH_HOME']
  else process.env['DSH_HOME'] = previousDshHome
  await new Promise(resolve => setTimeout(resolve, 20))
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 })
  await rm(tempHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 })
})

describe('session balance route (protected, read-only selected account)', () => {
  it('manual preference reads ONLY the preferred account, not the global one', async () => {
    const authFile = await writeAuth()
    await mount(authFile)
    const session: AccountSession = { id: 'session-manual', header: { createdAt: Date.now() } }
    sessions.set(session.id, session)
    await seed(session, ID_B)
    await flush()
    creditCalls = []
    const answer = await balance(session.id)
    expect(answer.status).toBe(200)
    expect(answer.headers['Cache-Control']).toBe('no-store')
    expect(answer.body).toMatchObject({
      status: 'ready', mode: 'manual', choice: ID_B, accountId: ID_B, accountName: '账号B', ordinal: 2, credits: 132,
    })
    expect(creditCalls).toEqual(['token-uid-2'])

    // The OTHER manual choice reads the other account only; no global change.
    await seed(session, ID_A)
    creditCalls = []
    const second = await balance(session.id)
    expect(second.body).toMatchObject({ status: 'ready', mode: 'manual', accountId: ID_A, credits: 647 })
    expect(creditCalls).toEqual(['token-uid-1'])
  })

  it('auto shows its actual binding and is pending until a binding exists', async () => {
    const authFile = await writeAuth()
    await mount(authFile)
    const session: AccountSession = { id: 'session-auto', header: { createdAt: Date.now() } }
    sessions.set(session.id, session)
    await seed(session, 'auto')
    await flush()
    creditCalls = []
    const pending = await balance(session.id)
    expect(pending.body).toMatchObject({ status: 'pending', mode: 'auto', reason: 'unbound' })
    expect(creditCalls).toEqual([])

    // A confirmed serving binding makes the balance readable, even when the
    // global account is the other one.
    await seed(session, 'auto', ID_B)
    creditCalls = []
    const bound = await balance(session.id)
    expect(bound.body).toMatchObject({ status: 'ready', mode: 'auto', accountId: ID_B, credits: 132 })
    expect(creditCalls).toEqual(['token-uid-2'])
  })

  it('follow shows the global CURRENT account, ignoring its historical served value', async () => {
    const authFile = await writeAuth()
    await mount(authFile)
    const session: AccountSession = { id: 'session-follow', header: { createdAt: Date.now() } }
    sessions.set(session.id, session)
    await seed(session, 'follow')
    // A following session has no request-owned route; whatever it served last
    // was persisted for child inheritance and must NOT steer this readout.
    const store = sessionAccounts((id: string) => sessions.get(id), tempHome)
    await store.served('cn', session.id, ID_B)
    await flush()

    creditCalls = []
    const first = await balance(session.id)
    expect(first.body).toMatchObject({ status: 'ready', mode: 'follow' })
    const firstId = first.body['accountId'] as string
    expect([ID_A, ID_B]).toContain(firstId)
    const firstToken = firstId === ID_A ? 'token-uid-1' : 'token-uid-2'
    expect(first.body['credits']).toBe(BALANCE[firstToken])
    expect(creditCalls).toEqual([firstToken])

    // Switch the GLOBAL selection the way the settings layer does (config
    // accounts + the volatile update): a following session's next bill moves
    // to the new global account, so its readout must follow the NEW account —
    // never the historical served id persisted above.
    const otherId = firstId === ID_A ? ID_B : ID_A
    const otherToken = otherId === ID_A ? 'token-uid-1' : 'token-uid-2'
    liveConfig['accounts'] = { cn: otherId }
    ;(context as unknown as { emit(name: string): void }).emit('loader/volatile-update')
    await flush()
    creditCalls = []
    const again = await balance(session.id)
    expect(again.body).toMatchObject({ status: 'ready', mode: 'follow', accountId: otherId })
    expect(again.body['credits']).toBe(BALANCE[otherToken])
    expect(creditCalls).toEqual([otherToken])
    // The sidecar still says follow and still remembers the OLD served id for
    // child inheritance; the read changed nothing about the choice or served.
    const snapshot = await store.snapshot('cn', session)
    expect(snapshot.choice).toBe('follow')
    expect(snapshot.served).toBe(ID_B)
  })

  it('fails closed on a dead session route and never answers with the global balance', async () => {
    const authFile = await writeAuth()
    await mount(authFile)
    creditCalls = []
    const missing = await balance('not-a-live-session')
    expect(missing.status).toBe(200)
    expect(missing.body).toMatchObject({ status: 'unavailable', reason: 'session-not-found' })
    expect(creditCalls).toEqual([])
  })

  it('reports an unreadable preference file as unavailable, not as follow/global', async () => {
    const authFile = await writeAuth()
    await mount(authFile)
    const session: AccountSession = { id: 'session-corrupt', header: { createdAt: 1234 } }
    sessions.set(session.id, session)
    const key = createHash('sha256').update(JSON.stringify([session.id, 1234])).digest('hex')
    const dir = join(tempHome, 'state', 'workbuddy', 'session-accounts')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, `cn-${key}.json`), '{broken', 'utf8')
    creditCalls = []
    const answer = await balance(session.id)
    expect(answer.body).toMatchObject({ status: 'unavailable', reason: 'preference-unreadable' })
    expect(creditCalls).toEqual([])
  })

  it('reports a missing chosen account and a refused credit read as unavailable', async () => {
    const authFile = await writeAuth()
    await mount(authFile)
    const session: AccountSession = { id: 'session-errors', header: { createdAt: 2345 } }
    sessions.set(session.id, session)
    const key = createHash('sha256').update(JSON.stringify([session.id, 2345])).digest('hex')
    const dir = join(tempHome, 'state', 'workbuddy', 'session-accounts')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, `cn-${key}.json`), JSON.stringify({ version: 1, choice: 'c'.repeat(24), revision: 'r1' }), 'utf8')
    const missing = await balance(session.id)
    expect(missing.body).toMatchObject({ status: 'unavailable', mode: 'manual', reason: 'account-not-found' })

    await seed(session, ID_A)
    vi.spyOn(WorkBuddyUpstreamClient.prototype, 'fetchCredits').mockRejectedValueOnce(new Error('refused'))
    const refused = await balance(session.id)
    expect(refused.body).toMatchObject({ status: 'unavailable', mode: 'manual', accountId: ID_A, reason: 'credits-unreadable' })
  })

  it('is POST-only, protected (never anonymous) and rejects a malformed body', async () => {
    const authFile = await writeAuth()
    await mount(authFile)
    const route = routes.find(entry => entry.path === SESSION_ACCOUNT_BALANCE_PATH)
    expect(route).toBeDefined()
    expect(route?.auth).not.toBe('anonymous')
    const wrongMethod = await call(SESSION_ACCOUNT_BALANCE_PATH, {
      url: withWorkBuddyRegion(SESSION_ACCOUNT_BALANCE_PATH, 'cn'), method: 'GET', body: {},
    })
    expect(wrongMethod.status).toBe(405)
    const malformed = await call(SESSION_ACCOUNT_BALANCE_PATH, {
      url: withWorkBuddyRegion(SESSION_ACCOUNT_BALANCE_PATH, 'cn'), body: {},
    })
    expect(malformed.status).toBe(400)
  })

  it('regression: reading a followed balance never applies pool selection, rotates or fetches other accounts', async () => {
    const authFile = await writeAuth()
    const setRotated = vi.spyOn(WorkBuddyCredentialStore.prototype, 'setRotatedAccount')
    // Pool ON with a safety line and both members, but NO credit snapshot: if
    // the balance route ran applyPoolSelection it would call ensurePoolCredits
    // (fetchCredits for BOTH members) and setRotatedAccount(winner).
    await mount(authFile, { enabled: true, memberAccountIds: [ID_A, ID_B], creditFloor: 100 })
    const session: AccountSession = { id: 'session-pool', header: { createdAt: Date.now() } }
    sessions.set(session.id, session)
    await seed(session, 'follow')
    await flush()
    creditCalls = []
    setRotated.mockClear()
    const answer = await balance(session.id)
    expect(answer.body).toMatchObject({ status: 'ready', mode: 'follow' })
    // Exactly ONE account was read — the existing global current — and nothing
    // rotated or seeded pool credits.
    expect(creditCalls).toHaveLength(1)
    expect(setRotated).not.toHaveBeenCalled()
  })

  it('cold follow-global uses the shared pool winner on the FIRST read and stays consistent with usage', async () => {
    const expiresAtMs = Date.now() + 86_400_000
    // Same-plan accounts tie on expiry and amount at risk. The shared incumbent
    // is therefore the decisive key, exactly as in the real ranking rule.
    vi.mocked(WorkBuddyUpstreamClient.prototype.fetchCredits).mockImplementation(async (credential: WorkBuddyCredential) => {
      creditCalls.push(credential.accessToken)
      const total = BALANCE[credential.accessToken]
      if (total === undefined) throw new Error('unexpected synthetic account')
      return {
        total,
        expiringSoon: 100,
        nearestExpiryMs: expiresAtMs,
        packages: [{ packageName: 'fixture', remain: 100, size: 100, monthly: false, expiresAtMs }],
      }
    })
    const authFile = await writeAuth()
    const setRotated = vi.spyOn(WorkBuddyCredentialStore.prototype, 'setRotatedAccount')
    await mount(authFile, { enabled: true, memberAccountIds: [ID_A, ID_B], creditFloor: 100 })
    const session: AccountSession = { id: 'session-cold-pool', header: { createdAt: Date.now() } }
    sessions.set(session.id, session)
    await seed(session, 'follow')
    liveConfig['accounts'] = { cn: ID_A }
    ;(context as unknown as { emit(name: string): void }).emit('loader/volatile-update')
    await flush()
    // Simulate a newly started process: no runtime override, but another process
    // already shared both the tied balances and serving decision for B.
    const coldStore = setRotated.mock.contexts.at(-1) as WorkBuddyCredentialStore | undefined
    coldStore?.setRotatedAccount(undefined)
    setRotated.mockClear()
    await new Promise(resolve => setTimeout(resolve, 2))
    await writeFile(join(tempHome, '.workbuddy-pool.cn.json'), JSON.stringify({
      version: 1,
      probes: {},
      credits: Object.fromEntries([ID_A, ID_B].map(id => [id, {
        atMs: Date.now(),
        credits: {
          total: id === ID_A ? 647 : 132,
          expiringSoon: 100,
          nearestExpiryMs: expiresAtMs,
          packages: [{ packageName: 'fixture', remain: 100, size: 100, monthly: false, expiresAtMs }],
        },
      }])),
      rotation: { accountId: ID_B, atMs: Date.now() },
    }), 'utf8')

    creditCalls = []
    const first = await balance(session.id)
    expect(first.body).toMatchObject({ status: 'ready', mode: 'follow', accountId: ID_B, credits: 132 })
    expect(creditCalls).toEqual(['token-uid-2'])
    expect(setRotated).not.toHaveBeenCalled()

    const usage = await call(WORKBUDDY_USAGE_PATH, {
      url: withWorkBuddyRegion(WORKBUDDY_USAGE_PATH, 'cn'), method: 'GET',
    })
    expect(usage.status).toBe(200)
    const pool = usage.body['pool'] as { accounts: Array<{ accountId: string; current?: boolean }> }
    expect(pool.accounts.find(account => account.current)?.accountId).toBe(ID_B)

    creditCalls = []
    const again = await balance(session.id)
    expect(again.body).toMatchObject({ status: 'ready', mode: 'follow', accountId: ID_B, credits: 132 })
    expect(creditCalls).toEqual(['token-uid-2'])
    expect(setRotated).not.toHaveBeenCalled()
  })

  it('does not leak a global manual balance into the CN region', async () => {
    const globalAuth = await writeGlobalAuth()
    await mount(globalAuth, undefined, { global: { enabled: true } })
    const session: AccountSession = { id: 'session-cross-region', header: { createdAt: Date.now() } }
    sessions.set(session.id, session)
    await seed(session, 'follow')
    await seed(session, ID_G, undefined, 'global', [{ id: ID_G, label: '账号G' }])

    creditCalls = []
    const cn = await balance(session.id, 'cn')
    const global = await balance(session.id, 'global')
    expect(cn.body).toMatchObject({ status: 'pending', mode: 'follow', reason: 'no-global-account' })
    expect(global.body).toMatchObject({ status: 'ready', mode: 'manual', accountId: ID_G, credits: 555 })
    expect(creditCalls).toEqual(['token-uid-g1'])
  })
})

describe('sessionBalanceTarget pure rule', () => {
  it('maps manual / auto / follow to real routing semantics', () => {
    expect(sessionBalanceTarget(ID_A, ID_B, ID_B)).toEqual({ status: 'ready', mode: 'manual', accountId: ID_A })
    expect(sessionBalanceTarget('auto', ID_B, ID_A)).toEqual({ status: 'ready', mode: 'auto', accountId: ID_B })
    expect(sessionBalanceTarget('auto', undefined, ID_A)).toEqual({ status: 'pending', mode: 'auto', reason: 'unbound' })
    // follow ignores the historical served value when the global current moved
    expect(sessionBalanceTarget('follow', ID_B, ID_A)).toEqual({ status: 'ready', mode: 'follow', accountId: ID_A })
    expect(sessionBalanceTarget('follow', ID_B, undefined)).toEqual({ status: 'pending', mode: 'follow', reason: 'no-global-account' })
    expect(sessionBalanceTarget('follow', ID_B, ID_A, true)).toEqual({ status: 'unavailable', mode: 'follow', reason: 'global-unavailable' })
    expect(sessionBalanceTarget('garbage', undefined, undefined)).toEqual({ status: 'unavailable', mode: 'manual', reason: 'preference-unreadable' })
  })
})
