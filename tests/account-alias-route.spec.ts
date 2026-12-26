/**
 * #541 — the protected alias route, its persistence and the Host projections
 * that carry alias + management-list ordinal without touching upstream data,
 * credentials, selection or pool order. All accounts are synthetic.
 */
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { accountAliases } from '../src/account-alias-store.ts'
import { registerWorkBuddyStatusRoute, workBuddyAccountCredits, workBuddyWebStatus } from '../src/web-status.ts'
import type { WorkBuddyAccountAliasDeps, WorkBuddyStatusRouteOptions } from '../src/web-status.ts'
import { ACCOUNT_ALIAS_PATH, withWorkBuddyRegion } from '../src/status-paths.ts'
import type { WorkBuddyRegion } from '../src/upstream.ts'

const A = 'a'.repeat(24)
const B = 'b'.repeat(24)
const C = 'c'.repeat(24)
const D = 'd'.repeat(24)

interface FixtureAccount {
  id: string
  name: string
  uin: string
  token: string
  region: WorkBuddyRegion
}

function fixtures(): Record<WorkBuddyRegion, FixtureAccount[]> {
  return {
    cn: [
      { id: A, name: '账号A', uin: '100000000001', token: 'token-a', region: 'cn' },
      { id: B, name: '账号B', uin: '100000000002', token: 'token-b', region: 'cn' },
    ],
    global: [
      { id: C, name: '账号C', uin: '100000000003', token: 'token-c', region: 'global' },
      { id: D, name: '账号D', uin: '100000000004', token: 'token-d', region: 'global' },
    ],
  }
}

function credentialOf(account: FixtureAccount): Record<string, unknown> {
  return {
    accessToken: account.token,
    refreshToken: 'refresh-' + account.token,
    expiresAtMs: Date.now() + 86_400_000,
    domain: account.region === 'cn' ? 'www.codebuddy.cn' : 'www.workbuddy.ai',
    uid: 'uid-' + account.id.slice(0, 4),
    uin: account.uin,
    nickname: account.name,
    source: 'desktop',
    owner: 'plugin',
    filePath: '/tmp/' + account.id + '.info',
  }
}

let root: string
let aliasStore: ReturnType<typeof accountAliases>
let accounts: Record<WorkBuddyRegion, FixtureAccount[]>
let preferences: Record<WorkBuddyRegion, { enabled: boolean; targetModelId: string; memberAccountIds: readonly string[]; orderAccountIds?: readonly string[]; creditFloor?: number }>
let credentialsBefore: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'wb-alias-route-'))
  aliasStore = accountAliases(root)
  accounts = fixtures()
  preferences = {
    cn: { enabled: true, targetModelId: '', memberAccountIds: [A, B], orderAccountIds: [B, A], creditFloor: 0 },
    global: { enabled: true, targetModelId: '', memberAccountIds: [C, D], orderAccountIds: [D, C], creditFloor: 0 },
  }
  credentialsBefore = JSON.stringify(accounts)
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

function storeOf(region: WorkBuddyRegion): Record<string, unknown> {
  const list = () => accounts[region]
  const credential = (id: string) => {
    const account = list().find(item => item.id === id)
    return account === undefined ? undefined : credentialOf(account)
  }
  return {
    accounts: async () => list().map((account, index) => ({
      id: account.id,
      accountName: account.name,
      domain: account.region === 'cn' ? 'www.codebuddy.cn' : 'www.workbuddy.ai',
      source: 'desktop',
      credentialOwner: 'plugin',
      tokenExpiresAtMs: Date.now() + 86_400_000,
      selected: index === 0,
      filePath: '/tmp/' + account.id + '.info',
    })),
    current: async () => credential(list()[0]?.id ?? ''),
    resolve: async () => credential(list()[0]?.id ?? ''),
    credentialFor: async (id: string) => credential(id),
    credentialForUse: async (id: string) => {
      const found = credential(id)
      if (found === undefined) throw new Error('no credential')
      return found
    },
    selectionLost: async () => false,
    status: async () => ({ accounts: list().length, selected: true }),
    hasExplicitSelection: async () => true,
  }
}

function poolMembersOf(region: WorkBuddyRegion): Record<string, unknown>[] {
  return accounts[region].map(account => ({
    account: { id: account.id, accountName: account.name, credentialOwner: 'plugin' },
    tokenExpiresAtMs: Date.now() + 86_400_000,
  }))
}

function aliasDeps(): WorkBuddyAccountAliasDeps {
  return {
    names: region => aliasStore.list(region),
    set: async (region, accountId, alias) => {
      const listed = await (storeOf(region).accounts as () => Promise<{ id: string }[]>)()
      if (!listed.some(account => account.id === accountId)) return undefined
      const stored = await aliasStore.set(region, accountId, alias)
      return { accountId, alias: stored }
    },
  }
}

function deps(): WorkBuddyStatusRouteOptions {
  const value: WorkBuddyStatusRouteOptions = {
    accountAliases: aliasDeps(),
    store: region => storeOf(region) as never,
    client: {
      fetchCredits: async () => ({ total: 10, packages: [], expiringSoon: 0 }),
      fetchCheckinStatus: async () => ({ active: true, todayCheckedIn: true }) as never,
      claimDailyCheckin: async () => ({ credit: 0, streakDays: 0, isStreakDay: false }),
      fetchBenefits: async () => [],
      claimBenefit: async () => undefined,
    },
    displayModels: () => [],
    enabledModelIds: () => [],
    imageModelIds: () => [],
    offModelIds: () => [],
    contextBudgets: () => ({}),
    regionEnabled: () => true,
    pool: {
      preferences: region => preferences[region],
      members: async region => poolMembersOf(region) as never,
      localMembers: async region => poolMembersOf(region) as never,
      effectiveMemberAccountIds: async region => [...preferences[region].memberAccountIds],
      catalog: () => [{ id: 'free-1', name: 'Free', contextWindow: 1_000_000, maxTokens: 8_000, creditMultiplier: 0 }],
      currentAccountId: async region => accounts[region][0]?.id,
      otherAccounts: async () => [],
      checkedInToday: async () => ({}),
      cachedCheckedInToday: async () => ({}),
      growthDoneAccountIds: async () => ({}),
      benefits: async () => ({}),
      cachedBenefits: () => ({}),
    },
  }
  return value
}

interface CapturedRoute {
  path: string
  auth?: string
  handler: (req: unknown, res: unknown) => Promise<void> | void
}

async function mountRoutes(): Promise<CapturedRoute[]> {
  const captured: CapturedRoute[] = []
  const FakeWebServer = {
    name: 'webServer',
    inject: [] as const,
    apply(ctx: Context) {
      ctx.provide('webServer', {
        register: (entry: CapturedRoute) => {
          captured.push(entry)
          return () => {}
        },
      })
    },
  }
  const ctx = new Context()
  await ctx.plugin(FakeWebServer)
  registerWorkBuddyStatusRoute(ctx, deps())
  return captured
}

function response(): {
  res: { writeHead: (status: number, headers?: Record<string, string>) => void; write: (chunk: string) => void; end: (payload?: string) => void }
  status: () => number
  body: () => Record<string, unknown>
} {
  let statusCode = 0
  const chunks: string[] = []
  return {
    res: {
      writeHead: (status: number) => { statusCode = status },
      write: (chunk: string) => { chunks.push(chunk) },
      end: (payload?: string) => { if (payload !== undefined) chunks.push(payload) },
    },
    status: () => statusCode,
    body: () => JSON.parse(chunks.join('') || '{}') as Record<string, unknown>,
  }
}

interface CallOptions {
  method?: string
  url?: string
  body?: unknown
  rawBody?: string
  host?: string
  origin?: string
}

async function call(route: CapturedRoute, options: CallOptions = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  const { res, status, body } = response()
  const payload = options.rawBody ?? (options.body === undefined ? undefined : JSON.stringify(options.body))
  const request = Object.assign(
    Readable.from(payload === undefined ? [] : [Buffer.from(payload)]),
    {
      method: options.method ?? 'POST',
      url: options.url ?? withWorkBuddyRegion(ACCOUNT_ALIAS_PATH, 'cn'),
      headers: {
        host: options.host ?? '127.0.0.1:62283',
        ...options.origin === undefined ? {} : { origin: options.origin },
      },
    },
  )
  await route.handler(request, res)
  return { status: status(), body: body() }
}

async function aliasRoute(): Promise<CapturedRoute> {
  const routes = await mountRoutes()
  const route = routes.find(entry => entry.path === ACCOUNT_ALIAS_PATH)
  if (route === undefined) throw new Error('alias route not mounted')
  return route
}

describe('#541 account alias route', () => {
  it('is a protected POST: not anonymous, Host + Origin checked, region and body validated', async () => {
    const route = await aliasRoute()
    expect(route.auth).not.toBe('anonymous')
    expect((await call(route, { method: 'GET', url: withWorkBuddyRegion(ACCOUNT_ALIAS_PATH, 'cn') })).status).toBe(405)
    expect((await call(route, { origin: 'http://evil.example', body: { accountId: A, alias: '工作' } })).body).toEqual({ error: 'origin-not-trusted' })
    expect((await call(route, { host: 'evil.example', body: { accountId: A, alias: '工作' } })).body).toEqual({ error: 'host-not-trusted' })
    expect((await call(route, { url: ACCOUNT_ALIAS_PATH + '?region=mars', body: { accountId: A, alias: '工作' } })).status).toBe(400)
    expect((await call(route, { rawBody: '{bad', body: undefined })).status).toBe(400)
    expect((await call(route, { body: { accountId: 'nope', alias: '工作' } })).body).toEqual({ error: 'invalid-account-id' })
    expect((await call(route, { body: { accountId: A, alias: 42 } })).status).toBe(400)
    // Account C belongs to global, not cn: the region id pair is the key.
    expect((await call(route, { body: { accountId: C, alias: '工作' } })).status).toBe(404)
    expect(await aliasStore.list('cn')).toEqual({})
  }, 30_000)

  it('saves trimmed aliases, numbers collisions, isolates regions and clears on null/blank', async () => {
    const route = await aliasRoute()
    expect((await call(route, { body: { accountId: A, alias: '  工作  ' } })).body).toEqual({ accountId: A, alias: '工作' })
    expect((await call(route, { body: { accountId: B, alias: '工作' } })).body).toEqual({ accountId: B, alias: '工作 2' })
    expect((await call(route, { url: withWorkBuddyRegion(ACCOUNT_ALIAS_PATH, 'global'), body: { accountId: C, alias: '工作' } })).body)
      .toEqual({ accountId: C, alias: '工作' })
    expect(await aliasStore.list('cn')).toEqual({ [A]: '工作', [B]: '工作 2' })
    expect(await aliasStore.list('global')).toEqual({ [C]: '工作' })
    // Invalid inputs report a stable machine reason and change nothing.
    expect((await call(route, { body: { accountId: A, alias: 'x'.repeat(33) } })).body).toEqual({ error: 'invalid-account-alias', reason: 'too-long' })
    expect((await call(route, { body: { accountId: A, alias: 'a\u202Eb' } })).body).toEqual({ error: 'invalid-account-alias', reason: 'bidi' })
    expect((await call(route, { body: { accountId: A, alias: 'a\u0000b' } })).body).toEqual({ error: 'invalid-account-alias', reason: 'control' })
    expect(await aliasStore.list('cn')).toEqual({ [A]: '工作', [B]: '工作 2' })
    // Clearing resets that account only.
    expect((await call(route, { body: { accountId: A, alias: null } })).body).toEqual({ accountId: A, alias: null })
    expect((await call(route, { body: { accountId: B, alias: '   ' } })).body).toEqual({ accountId: B, alias: null })
    expect(await aliasStore.list('cn')).toEqual({})
    expect(await aliasStore.list('global')).toEqual({ [C]: '工作' })
  }, 30_000)

  it('serializes concurrent HTTP alias writes without losing any entry', async () => {
    accounts.cn = Array.from({ length: 5 }, (_, index) => ({
      id: (index + 1).toString(16).padStart(24, '0'), name: `账号${index + 1}`, uin: '100000000001', token: `token-cn-${index}`, region: 'cn' as const,
    }))
    accounts.global = Array.from({ length: 5 }, (_, index) => ({
      id: (index + 0x10).toString(16).padStart(24, '0'), name: `账号G${index + 1}`, uin: '100000000001', token: `token-gl-${index}`, region: 'global' as const,
    }))
    const route = await aliasRoute()
    const calls = [
      ...accounts.cn.map((account, index) => ({ region: 'cn' as const, accountId: account.id, alias: `本机${index}` })),
      ...accounts.global.map((account, index) => ({ region: 'global' as const, accountId: account.id, alias: `海外${index}` })),
    ]
    const answers = await Promise.all(calls.map(item => call(route, {
      url: withWorkBuddyRegion(ACCOUNT_ALIAS_PATH, item.region),
      body: { accountId: item.accountId, alias: item.alias },
    })))
    expect(answers.every(answer => answer.status === 200)).toBe(true)
    const snapshot = await aliasStore.snapshot()
    for (const [index, account] of accounts.cn.entries()) expect(snapshot.cn[account.id]).toBe(`本机${index}`)
    for (const [index, account] of accounts.global.entries()) expect(snapshot.global[account.id]).toBe(`海外${index}`)
  }, 30_000)

  it('projects aliases and management ordinals into account list, credits and pool without changing order or credentials', async () => {
    const route = await aliasRoute()
    await call(route, { body: { accountId: A, alias: '工作' } })
    const options = deps()
    const usage = await workBuddyWebStatus(options, 'cn')
    expect(usage.status).toBe('signed-in')
    if (usage.status !== 'signed-in') throw new Error('expected signed-in')
    // Account list: full names, management order [A,B], ordinal 1/2.
    expect(usage.accounts.map(account => account.id)).toEqual([A, B])
    expect(usage.accounts[0]).toMatchObject({ id: A, accountName: '账号A', alias: '工作', ordinal: 1 })
    expect(usage.accounts[1]).toMatchObject({ id: B, accountName: '账号B', ordinal: 2 })
    expect(usage.accounts[1]?.alias).toBeUndefined()
    expect(usage.accounts.map(account => account.accountName).join('|')).not.toContain('*')
    // Pool rows remain in their ranking/manual order [B,A]; ordinals still
    // follow the account-management list [B=2, A=1], never renumbered by pool.
    expect(usage.pool?.accounts.map(account => account.accountId)).toEqual([B, A])
    expect(usage.pool?.accounts.map(account => account.ordinal)).toEqual([2, 1])
    expect(usage.pool?.accounts.find(account => account.accountId === A)).toMatchObject({ accountName: '账号A', alias: '工作', ordinal: 1 })
    expect(usage.pool?.accounts.find(account => account.accountId === B)).toMatchObject({ accountName: '账号B', ordinal: 2 })
    const credits = await workBuddyAccountCredits(options, 'cn')
    expect(credits.map(row => ({ id: row.id, accountName: row.accountName, alias: row.alias, ordinal: row.ordinal }))).toEqual([
      { id: A, accountName: '账号A', alias: '工作', ordinal: 1 },
      { id: B, accountName: '账号B', alias: undefined, ordinal: 2 },
    ])
    // Selection, pool preferences and credential records are untouched.
    const current = await (storeOf('cn').current as () => Promise<{ accessToken: string }>)()
    expect(current.accessToken).toBe('token-a')
    expect(JSON.stringify(accounts)).toBe(credentialsBefore)
    expect(preferences.cn.orderAccountIds).toEqual([B, A])
    expect(preferences.cn.memberAccountIds).toEqual([A, B])
    // Only the private alias document exists; no credential or settings file changed.
    expect((await readFile(aliasStore.filePath, 'utf8'))).toContain('工作')
  }, 30_000)

  it('keeps the alias document private and does not leak an alias into model request bodies', async () => {
    const route = await aliasRoute()
    await call(route, { body: { accountId: A, alias: '仅本机别名' } })
    const { readFile: readSource } = await import('node:fs/promises')
    for (const file of ['src/shim.ts', 'src/adapter.ts', 'src/turn-credit-capture.ts']) {
      const source = await readSource(new URL('../' + file, import.meta.url), 'utf8')
      expect(source, file).not.toContain('account-alias')
      expect(source, file).not.toContain('仅本机别名')
    }
    const options = deps()
    const usage = await workBuddyWebStatus(options, 'cn')
    expect(JSON.stringify(usage)).toContain('仅本机别名') // browser projection only
  }, 30_000)

  it('keeps anonymous-route boundaries to display fields: no new auth material, no credential or internal identity leak', async () => {
    const routes = await mountRoutes()
    const anonymous = routes.filter(route => route.auth === 'anonymous').map(route => route.path).sort()
    // Only the two pre-existing host-side read routes opt into anonymous;
    // the alias write route keeps the default session admission.
    expect(anonymous).toEqual([
      '/plugins/dsh-connect-workbuddy/account-credits',
      '/plugins/dsh-connect-workbuddy/usage',
    ])
    const route = routes.find(entry => entry.path === ACCOUNT_ALIAS_PATH) as CapturedRoute
    await call(route, { body: { accountId: A, alias: '工作' } })
    const options = deps()
    const usage = await workBuddyWebStatus(options, 'cn')
    const credits = await workBuddyAccountCredits(options, 'cn')
    for (const document of [usage, credits]) {
      const serialized = JSON.stringify(document)
      for (const forbidden of ['accessToken', 'refreshToken', 'access_token', 'refresh_token', 'filePath', 'ownerToken', '"uin"', '"uid"']) {
        expect(serialized, forbidden).not.toContain(forbidden)
      }
    }
    if (usage.status !== 'signed-in') throw new Error('expected signed-in')
    // Alias is the only added display value; internal ids remain opaque keys
    // already present before #541 and never appear inside labels/names.
    for (const account of usage.accounts) {
      expect(account.accountName).not.toContain(account.id)
      expect(account.alias ?? '').not.toContain(account.id)
      expect(JSON.stringify(account)).not.toContain('token-a')
    }
    expect(usage.accounts.find(account => account.id === A)).toMatchObject({ alias: '工作', ordinal: 1 })
    expect(credits.find(row => row.id === A)).toMatchObject({ alias: '工作', ordinal: 1 })
    // The alias write route's response is only the stored display value.
    const answer = await call(route, { body: { accountId: B, alias: '旅行' } })
    expect(Object.keys(answer.body).sort()).toEqual(['accountId', 'alias'])
  }, 30_000)
})
