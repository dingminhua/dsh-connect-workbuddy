/**
 * #541 — mounted-plugin checks: the real index.ts wiring registers the
 * protected alias route, the session-account menu uses full names with
 * 「alias · full name」, and account removal cleans the private alias entry.
 * Synthetic auth fixtures only; no upstream request is made.
 */
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as WorkBuddy from '../src/index.ts'
import { ACCOUNT_ALIAS_PATH, SESSION_ACCOUNT_PATH, WORKBUDDY_POOL_ACCOUNT_PARAM, WORKBUDDY_POOL_PATH, withWorkBuddyRegion } from '../src/status-paths.ts'

interface Route { path: string; auth?: string; handler: (req: never, res: never) => Promise<void> | void }

let context: Context | undefined
let routes: Route[] = []
let root: string
let previousDshHome: string | undefined
let tempHome: string | undefined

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

const FakeSettings = {
  name: 'settings',
  inject: [] as const,
  apply(ctx: Context) {
    const state: Record<string, unknown> = {}
    ctx.provide('settings', {
      describe: () => [{
        ns: 'dsh-connect-workbuddy',
        value: { regions: { cn: { ...(state['regions'] as object ?? {}) } }, ...state },
      }],
      mutate: async (_ns: string, ops: { path: string[], value: unknown }[]) => {
        for (const op of ops) state[op.path[0] as string] = op.value
      },
      configure: () => {},
    })
  },
}

async function writeAuth(expiresAt = Date.now() + 86_400_000): Promise<string> {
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
        expiresAt,
        refreshExpiresAt: Date.now() + 7 * 86_400_000,
      },
    }), 'utf8')
  }
  await write('workbuddy-desktop-1.info', 'uid-1', '100000000001', '账号A')
  await write('workbuddy-desktop-2.info', 'uid-2', '100000000002', '账号B')
  // `authFile` pins the desktop auth location; sibling auth files in the same
  // directory are discovered too (same fixture shape as pool-e2e).
  return join(dir, 'workbuddy-desktop-1.info')
}

async function mount(authFile: string): Promise<void> {
  routes = []
  const ctx = new Context()
  await ctx.plugin(FakeWebServer)
  await ctx.plugin(FakeSettings)
  WorkBuddy.apply(ctx, { authFile, regions: { cn: { enabled: true } } } as WorkBuddy.Config)
  await new Promise(resolve => setTimeout(resolve, 0))
  context = ctx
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

async function call(path: string, options: { url?: string; body?: unknown } = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  const route = routes.find(entry => entry.path === path)
  if (route === undefined) throw new Error('route not mounted: ' + path)
  const { res, status, body } = response()
  const request = Object.assign(
    Readable.from(options.body === undefined ? [] : [Buffer.from(JSON.stringify(options.body))]),
    { method: 'POST', url: options.url ?? path, headers: { host: '127.0.0.1:62283' } },
  )
  await route.handler(request as never, res as never)
  return { status: status(), body: body() }
}

interface MenuAccount {
  id: string
  label: string
  accountName: string
  alias?: string
  ordinal: number
  available?: boolean
  availability?: {
    available: boolean
    reason?: string
    tokenExpiresAtMs: number
    poolMember: boolean
    readOnly: boolean
    readOnlyReason?: string
  }
}

async function menuAccounts(region: 'cn' | 'global' = 'cn'): Promise<MenuAccount[]> {
  const answer = await call(SESSION_ACCOUNT_PATH, { url: withWorkBuddyRegion(SESSION_ACCOUNT_PATH, region), body: {} })
  expect(answer.status).toBe(200)
  return answer.body['accounts'] as MenuAccount[]
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'wb-alias-e2e-'))
  previousDshHome = process.env['DSH_HOME']
  tempHome = await mkdtemp(join(tmpdir(), 'wb-alias-e2e-home-'))
  process.env['DSH_HOME'] = tempHome
})
afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  routes = []
  if (previousDshHome === undefined) delete process.env['DSH_HOME']
  else process.env['DSH_HOME'] = previousDshHome
  await rm(root, { recursive: true, force: true })
  if (tempHome !== undefined) await rm(tempHome, { recursive: true, force: true })
  tempHome = undefined
})

describe('#541 mounted plugin', () => {
  it('shows full names, saves/numbers/clears aliases per stable id, and never exposes masked labels', async () => {
    const authFile = await writeAuth()
    await mount(authFile)
    const aliasRoute = routes.find(route => route.path === ACCOUNT_ALIAS_PATH)
    expect(aliasRoute).toBeDefined()
    expect(aliasRoute?.auth).not.toBe('anonymous')

    const initial = await menuAccounts()
    expect(initial).toHaveLength(2)
    expect(initial.map(account => account.accountName).sort()).toEqual(['账号A', '账号B'])
    expect(initial.map(account => account.ordinal).sort()).toEqual([1, 2])
    expect(initial.map(account => account.label).join('|')).not.toContain('*')
    expect(initial.every(account => account.alias === undefined)).toBe(true)
    const first = initial.find(account => account.accountName === '账号A') as MenuAccount
    const second = initial.find(account => account.accountName === '账号B') as MenuAccount

    const url = withWorkBuddyRegion(ACCOUNT_ALIAS_PATH, 'cn')
    expect((await call(ACCOUNT_ALIAS_PATH, { url, body: { accountId: first.id, alias: '  工作  ' } })).body)
      .toEqual({ accountId: first.id, alias: '工作' })
    expect((await call(ACCOUNT_ALIAS_PATH, { url, body: { accountId: second.id, alias: '工作' } })).body)
      .toEqual({ accountId: second.id, alias: '工作 2' })

    const withAliases = await menuAccounts()
    const firstAfter = withAliases.find(account => account.id === first.id) as MenuAccount
    const secondAfter = withAliases.find(account => account.id === second.id) as MenuAccount
    expect(firstAfter).toMatchObject({ accountName: '账号A', alias: '工作', ordinal: first.ordinal, label: '工作 · 账号A' })
    expect(secondAfter).toMatchObject({ accountName: '账号B', alias: '工作 2', ordinal: second.ordinal, label: '工作 2 · 账号B' })
    expect(JSON.stringify(withAliases)).not.toContain('***')

    // Clearing resets only the first account; the second keeps its numbered alias.
    expect((await call(ACCOUNT_ALIAS_PATH, { url, body: { accountId: first.id, alias: null } })).body)
      .toEqual({ accountId: first.id, alias: null })
    const cleared = await menuAccounts()
    expect(cleared.find(account => account.id === first.id)).toMatchObject({ label: '账号A' })
    expect(cleared.find(account => account.id === first.id)?.alias).toBeUndefined()
    expect(cleared.find(account => account.id === second.id)).toMatchObject({ label: '工作 2 · 账号B', alias: '工作 2' })

    // Check the stored contents everywhere and POSIX access bits where meaningful.
    const dshHome = process.env['DSH_HOME'] as string
    const aliasFile = join(dshHome, 'state', 'workbuddy', 'account-aliases.json')
    const info = await stat(aliasFile)
    expect(info.isFile()).toBe(true)
    if (process.platform !== 'win32') expect(info.mode & 0o777).toBe(0o600)
    expect(JSON.parse(await readFile(aliasFile, 'utf8')).regions.cn).toEqual({ [second.id]: '工作 2' })
  }, 30_000)

  it('cleans the alias when the account is removed through the real pool route', async () => {
    const authFile = await writeAuth()
    await mount(authFile)
    const initial = await menuAccounts()
    const first = initial.find(account => account.accountName === '账号A') as MenuAccount
    const second = initial.find(account => account.accountName === '账号B') as MenuAccount
    const url = withWorkBuddyRegion(ACCOUNT_ALIAS_PATH, 'cn')
    await call(ACCOUNT_ALIAS_PATH, { url, body: { accountId: first.id, alias: '工作' } })
    await call(ACCOUNT_ALIAS_PATH, { url, body: { accountId: second.id, alias: '旅行' } })

    const removeUrl = withWorkBuddyRegion(WORKBUDDY_POOL_PATH, 'cn')
      + '&action=remove&' + WORKBUDDY_POOL_ACCOUNT_PARAM + '=' + encodeURIComponent(first.id)
    const removed = await call(WORKBUDDY_POOL_PATH, { url: removeUrl })
    expect(removed.status).toBe(200)
    expect(removed.body['action']).toBe('remove')
    expect(removed.body['accountId']).toBe(first.id)

    const dshHome = process.env['DSH_HOME'] as string
    const aliasFile = join(dshHome, 'state', 'workbuddy', 'account-aliases.json')
    const stored = JSON.parse(await readFile(aliasFile, 'utf8')).regions.cn
    expect(stored).toEqual({ [second.id]: '旅行' })

    const after = await menuAccounts()
    expect(after.map(account => account.id)).toEqual([second.id])
    expect(after[0]).toMatchObject({ accountName: '账号B', alias: '旅行', label: '旅行 · 账号B' })
  }, 30_000)

  it('projects read-only expiry into the session account menu and disables the account', async () => {
    const expiredAt = Date.now() - 60_000
    const authFile = await writeAuth(expiredAt)
    await mount(authFile)
    const rows = await menuAccounts()
    expect(rows).toHaveLength(2)
    for (const row of rows) {
      expect(row.available).toBe(false)
      expect(row.availability).toMatchObject({
        available: false,
        reason: 'credential-expired',
        tokenExpiresAtMs: expiredAt,
        readOnly: true,
        readOnlyReason: 'desktop',
      })
    }
  }, 30_000)
})
