/**
 * The region's early-refresh switch ("自动刷新即将过期的登录") and the
 * credential store.
 *
 * What the switch gates is EARLY renewal inside the
 * `min(5 days, lifetime x 25%)` window. When it is off, every on-demand path
 * must hand out a still-valid token unchanged instead of refreshing it ahead of
 * expiry; once a renewable token has actually expired, the next use still
 * refreshes it once so the account can recover. Desktop/import credentials are
 * read-only and are covered separately in credential-owner.spec.ts.
 *
 * These tests drive the real store against a plugin-owned vault credential, so
 * they pin behaviour on both on-demand entry points (`resolve` and
 * `credentialForUse`) and the per-region wiring, not just the arithmetic.
 */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WorkBuddyCredentialStore, workbuddyAccountId } from '../src/auth.ts'
import type { WorkBuddyRegion } from '../src/upstream.ts'

const DAY = 24 * 60 * 60 * 1000

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'wb-refresh-switch-'))
  process.env.DSH_HOME = root
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

interface AuthFixtureOptions {
  region: WorkBuddyRegion
  /** Milliseconds from now; negative means already expired. */
  expiresInMs: number
  /** Absolute expiry; 0 models an older document with unknown expiry. */
  expiresAtMs?: number
  uid?: string
  uin?: string
  token?: string
}

/** Write one plugin-owned vault credential for a region. */
async function writePluginVault(dir: string, options: AuthFixtureOptions): Promise<string> {
  await mkdir(dir, { recursive: true })
  const expiresAt = options.expiresAtMs ?? Date.now() + options.expiresInMs
  // A 28-day token issued 25 days ago when 3 days remain: its margin is
  // min(5 days, 7 days) = 5 days, so a token with 3 days left IS inside the
  // early-refresh window.
  const account = {
    uid: options.uid ?? 'uid-1',
    uin: options.uin ?? '100000000001',
    nickname: 'Alpha',
  }
  const id = workbuddyAccountId(account)
  const doc = {
    version: 1,
    accountId: id,
    refreshedAtMs: Date.now(),
    owner: 'plugin',
    auth: {
      accessToken: options.token ?? 'token-old',
      refreshToken: 'refresh-old',
      domain: options.region === 'global' ? 'www.workbuddy.ai' : 'www.codebuddy.cn',
      expiresAt: expiresAt > 0 ? Math.floor(expiresAt / 1000) : 0,
      ...expiresAt > 0
        ? {
            refreshExpiresAt: Math.floor(expiresAt / 1000),
            lastRefreshTime: Math.floor((expiresAt - 28 * DAY) / 1000),
          }
        : {},
    },
    account,
  }
  const path = join(dir, `${id}.json`)
  await writeFile(path, JSON.stringify(doc), 'utf8')
  return path
}

interface StoreHarness {
  store: WorkBuddyCredentialStore
  calls: () => number
}

function makeStore(options: {
  dir: string
  region?: WorkBuddyRegion
  enabled?: () => boolean
}): StoreHarness {
  let calls = 0
  const store = new WorkBuddyCredentialStore({
    ...options.region === undefined ? {} : { region: options.region },
    authDirs: [join(root, 'missing-auth')],
    vaultDir: options.dir,
    ...options.enabled === undefined ? {} : { earlyRefreshEnabled: options.enabled },
    refresh: async () => {
      calls += 1
      return {
        accessToken: 'token-new',
        refreshToken: 'refresh-new',
        expiresInSec: 28 * 24 * 60 * 60,
      }
    },
  })
  return { store, calls: () => calls }
}

describe('refreshCredentials off stops early renewal on every on-demand path', () => {
  it('defaults to ON: a token three days from expiry is refreshed early by resolve', async () => {
    const dir = join(root, 'auth-on')
    await writePluginVault(dir, { region: 'cn', expiresInMs: 3 * DAY })
    const { store, calls } = makeStore({ dir })
    const credential = await store.resolve()
    expect(calls()).toBe(1)
    expect(credential.accessToken).toBe('token-new')
  })

  it('resolve returns a still-valid token inside the window unchanged when the switch is off', async () => {
    const dir = join(root, 'auth-off')
    await writePluginVault(dir, { region: 'global', expiresInMs: 3 * DAY })
    const { store, calls } = makeStore({ dir, enabled: () => false })
    const credential = await store.resolve()
    expect(calls(), 'no early refresh while the switch is off').toBe(0)
    expect(credential.accessToken).toBe('token-old')
  })

  it('credentialForUse also returns the still-valid token unchanged when the switch is off', async () => {
    const dir = join(root, 'auth-off-use')
    await writePluginVault(dir, { region: 'cn', expiresInMs: 3 * DAY })
    const { store, calls } = makeStore({ dir, enabled: () => false })
    const [account] = await store.accounts()
    expect(account).toBeDefined()
    const credential = await store.credentialForUse(account!.id)
    expect(calls()).toBe(0)
    expect(credential?.accessToken).toBe('token-old')
  })

  it('still refreshes on demand once the token has actually expired (resolve)', async () => {
    const dir = join(root, 'auth-expired')
    await writePluginVault(dir, { region: 'cn', expiresInMs: -60_000 })
    const { store, calls } = makeStore({ dir, enabled: () => false })
    const credential = await store.resolve()
    expect(calls(), 'expired recovery is not early renewal').toBe(1)
    expect(credential.accessToken).toBe('token-new')
  })

  it('still refreshes on demand once the token has actually expired (credentialForUse)', async () => {
    const dir = join(root, 'auth-expired-use')
    await writePluginVault(dir, { region: 'global', expiresInMs: -60_000 })
    const { store, calls } = makeStore({ dir, enabled: () => false })
    const [account] = await store.accounts()
    expect(account).toBeDefined()
    const credential = await store.credentialForUse(account!.id)
    expect(calls()).toBe(1)
    expect(credential?.accessToken).toBe('token-new')
  })

  it('still refreshes an unknown-expiry credential on demand when the switch is off', async () => {
    const dir = join(root, 'auth-unknown-expiry')
    await writePluginVault(dir, { region: 'cn', expiresInMs: 0, expiresAtMs: 0 })
    const { store, calls } = makeStore({ dir, enabled: () => false })
    const credential = await store.resolve()
    expect(calls()).toBe(1)
    expect(credential.accessToken).toBe('token-new')
  })

  it('reads the switch live, so turning it on takes effect on the next hand-out', async () => {
    const dir = join(root, 'auth-live')
    await writePluginVault(dir, { region: 'cn', expiresInMs: 3 * DAY })
    let enabled = false
    const { store, calls } = makeStore({ dir, enabled: () => enabled })
    expect((await store.resolve()).accessToken).toBe('token-old')
    expect(calls()).toBe(0)
    enabled = true
    expect((await store.resolve()).accessToken).toBe('token-new')
    expect(calls()).toBe(1)
  })

  it('keeps the two regions independent: CN off does not disarm the international switch', async () => {
    const cnDir = join(root, 'auth-cn')
    const globalDir = join(root, 'auth-global')
    await writePluginVault(cnDir, { region: 'cn', expiresInMs: 3 * DAY, uid: 'uid-cn', uin: '100000000001' })
    await writePluginVault(globalDir, { region: 'global', expiresInMs: 3 * DAY, uid: 'uid-global', uin: '100000000002' })

    let cnEnabled = false
    let globalEnabled = true
    const cn = makeStore({ dir: cnDir, region: 'cn', enabled: () => cnEnabled })
    const global = makeStore({ dir: globalDir, region: 'global', enabled: () => globalEnabled })

    expect((await cn.store.resolve()).accessToken, 'CN is off, so no early renewal').toBe('token-old')
    expect(cn.calls()).toBe(0)
    expect((await global.store.resolve()).accessToken, 'international is on, so it still renews early').toBe('token-new')
    expect(global.calls()).toBe(1)

    // Flipping the regional gates is read live and stays independent: CN now
    // refreshes early, while global makes no new call (its credential is already
    // fresh from the earlier refresh, so it is handed out as token-new).
    cnEnabled = true
    globalEnabled = false
    expect((await cn.store.resolve()).accessToken).toBe('token-new')
    expect(cn.calls()).toBe(1)
    expect((await global.store.resolve()).accessToken).toBe('token-new')
    expect(global.calls(), 'the already-refreshed global credential makes no new call').toBe(1)
  })
})
