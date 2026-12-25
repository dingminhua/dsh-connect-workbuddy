/**
 * Ownership labels on stored credentials.
 *
 * The card's owner tag is only honest when the Host records where each session
 * came from: a plugin OAuth entry must stay plugin-owned when a desktop login
 * for the same account is scanned. Legacy documents with no owner are treated
 * as desktop-owned and read-only; `refreshedFrom` is written only by the
 * plugin's refresh path, so its presence proves the token pair is plugin-issued.
 */
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  isReadOnlyCredentialError,
  WorkBuddyCredentialStore,
  WorkBuddyReadOnlyCredentialError,
  workbuddyAccountId,
} from '../src/auth.ts'
import type { WorkBuddyCredential } from '../src/auth.ts'
import { isRenewableCredentialOwner } from '../src/credential-owner.ts'

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'wb-owner-'))
  process.env.DSH_HOME = root
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const DAY = 24 * 60 * 60 * 1000

function makeStore(authDir: string, vaultDir = join(root, 'vault')): WorkBuddyCredentialStore {
  return new WorkBuddyCredentialStore({
    region: 'cn',
    authDirs: [authDir],
    vaultDir,
    earlyRefreshEnabled: () => false,
    refresh: async () => ({ accessToken: 'refreshed-access', refreshToken: 'refreshed-refresh', expiresInSec: 28 * 24 * 60 * 60 }),
  })
}

function oauthCredential(overrides: Partial<WorkBuddyCredential> = {}): Omit<WorkBuddyCredential, 'source' | 'filePath'> {
  const now = Date.now()
  return {
    accessToken: 'oauth-access',
    refreshToken: 'oauth-refresh',
    expiresAtMs: now + 20 * DAY,
    refreshExpiresAtMs: now + 22 * DAY,
    domain: 'www.codebuddy.cn',
    uid: 'uid-owner',
    uin: '100000000001',
    nickname: 'Owner Fixture',
    lastRefreshAtMs: now - 8 * DAY,
    ...overrides,
  }
}

async function writeLegacyUnknownVault(
  vaultDir: string,
  credential: Omit<WorkBuddyCredential, 'source' | 'filePath'>,
): Promise<string> {
  await mkdir(vaultDir, { recursive: true })
  const id = workbuddyAccountId(credential)
  await writeFile(join(vaultDir, `${id}.json`), JSON.stringify({
    version: 1,
    accountId: id,
    refreshedAtMs: Date.now() - DAY,
    auth: {
      accessToken: credential.accessToken,
      refreshToken: credential.refreshToken,
      expiresAt: Math.floor(credential.expiresAtMs / 1000),
      ...credential.lastRefreshAtMs === undefined
        ? {}
        : { lastRefreshTime: Math.floor(credential.lastRefreshAtMs / 1000) },
      domain: credential.domain,
    },
    account: {
      uid: credential.uid,
      ...credential.uin === undefined ? {} : { uin: credential.uin },
      ...credential.nickname === undefined ? {} : { nickname: credential.nickname },
    },
  }), 'utf8')
  return id
}

describe('credential owner metadata', () => {
  it('allows only explicit plugin ownership to renew', () => {
    expect(isRenewableCredentialOwner('plugin')).toBe(true)
    expect(isRenewableCredentialOwner('desktop')).toBe(false)
    expect(isRenewableCredentialOwner('import')).toBe(false)
    expect(isRenewableCredentialOwner('unknown')).toBe(false)
  })

  it('records a QR OAuth add as plugin and an import as import', async () => {
    const authDir = join(root, 'auth-empty')
    await mkdir(authDir, { recursive: true })
    const store = makeStore(authDir)
    const vaultDir = join(root, 'vault')

    const pluginId = await store.addOAuthAccount(oauthCredential())
    const pluginDoc = JSON.parse(await readFile(join(vaultDir, `${pluginId}.json`), 'utf8'))
    expect(pluginDoc.owner).toBe('plugin')

    const importCredential = oauthCredential({ uid: 'uid-import', accessToken: 'import-access', refreshToken: 'import-refresh' })
    delete importCredential.uin
    const importId = await store.addOAuthAccount(importCredential, 'import')
    const importDoc = JSON.parse(await readFile(join(vaultDir, `${importId}.json`), 'utf8'))
    expect(importDoc.owner).toBe('import')

    const accounts = await store.accounts()
    expect(accounts.find(account => account.id === pluginId)?.credentialOwner).toBe('plugin')
    expect(accounts.find(account => account.id === importId)?.credentialOwner).toBe('import')
  })

  it('reads a legacy vault document with no owner as read-only desktop', async () => {
    const authDir = join(root, 'auth-empty')
    await mkdir(authDir, { recursive: true })
    const vaultDir = join(root, 'vault')
    await mkdir(vaultDir, { recursive: true })
    const credential = oauthCredential()
    const id = workbuddyAccountId(credential)
    await writeFile(join(vaultDir, `${id}.json`), JSON.stringify({
      version: 1,
      accountId: id,
      refreshedAtMs: Date.now() - DAY,
      auth: {
        accessToken: credential.accessToken,
        refreshToken: credential.refreshToken,
        expiresAt: Math.floor(credential.expiresAtMs / 1000),
        domain: credential.domain,
      },
      account: { uid: credential.uid, uin: credential.uin, nickname: credential.nickname },
    }), 'utf8')
    const store = makeStore(authDir, vaultDir)
    const [account] = await store.accounts()
    expect(account?.credentialOwner).toBe('desktop')
  })

  it('never refreshes an expired legacy credential with no proof of plugin ownership', async () => {
    const authDir = join(root, 'auth-empty')
    await mkdir(authDir, { recursive: true })
    const vaultDir = join(root, 'vault')
    await mkdir(vaultDir, { recursive: true })
    const credential = oauthCredential({ expiresAtMs: Date.now() - 60_000 })
    const id = workbuddyAccountId(credential)
    await writeFile(join(vaultDir, `${id}.json`), JSON.stringify({
      version: 1,
      accountId: id,
      refreshedAtMs: Date.now() - DAY,
      auth: {
        accessToken: credential.accessToken,
        refreshToken: credential.refreshToken,
        expiresAt: Math.floor(credential.expiresAtMs / 1000),
        domain: credential.domain,
      },
      account: { uid: credential.uid, uin: credential.uin, nickname: credential.nickname },
    }), 'utf8')
    const refresh = vi.fn(async () => ({ accessToken: 'refreshed-access', refreshToken: 'refreshed-refresh', expiresInSec: 28 * 24 * 60 * 60 }))
    const store = new WorkBuddyCredentialStore({
      region: 'cn', authDirs: [authDir], vaultDir, earlyRefreshEnabled: () => false, refresh,
    })
    const [before] = await store.accounts()
    expect(before?.credentialOwner).toBe('desktop')

    await expect(store.resolve()).rejects.toBeInstanceOf(WorkBuddyReadOnlyCredentialError)
    expect(refresh).not.toHaveBeenCalled()
    const doc = JSON.parse(await readFile(join(vaultDir, `${id}.json`), 'utf8'))
    expect(doc.owner).toBeUndefined()
    expect(doc.auth.accessToken).toBe(credential.accessToken)
  })

  it('classifies legacy entries with refreshedFrom as plugin-issued for both source suffixes', async () => {
    const authDir = join(root, 'auth-empty-refreshed-from')
    await mkdir(authDir, { recursive: true })
    for (const [index, refreshedFrom] of ['workbuddy-desktop.info', 'legacy.json'].entries()) {
      const vaultDir = join(root, `vault-refreshed-from-${index}`)
      await mkdir(vaultDir, { recursive: true })
      const credential = oauthCredential({
        uid: `uid-refreshed-${index}`,
        uin: `10000000000${index + 1}`,
        accessToken: `refreshed-token-${index}`,
      })
      const id = workbuddyAccountId(credential)
      await writeFile(join(vaultDir, `${id}.json`), JSON.stringify({
        version: 1,
        accountId: id,
        refreshedAtMs: Date.now() - DAY,
        refreshedFrom,
        auth: {
          accessToken: credential.accessToken,
          refreshToken: credential.refreshToken,
          expiresAt: Math.floor(credential.expiresAtMs / 1000),
          domain: credential.domain,
        },
        account: { uid: credential.uid, uin: credential.uin, nickname: credential.nickname },
      }), 'utf8')
      const [account] = await makeStore(authDir, vaultDir).accounts()
      expect(account?.credentialOwner, refreshedFrom).toBe('plugin')
    }
  })

  it('classifies a desktop-scanned credential as desktop when it reaches the vault', async () => {
    const authDir = join(root, 'auth-desktop')
    await mkdir(authDir, { recursive: true })
    const now = Date.now()
    await writeFile(join(authDir, 'workbuddy-desktop.info'), JSON.stringify({
      account: { uid: 'uid-desktop', nickname: 'Desktop Fixture' },
      auth: {
        accessToken: 'desktop-access',
        refreshToken: 'desktop-refresh',
        domain: 'www.codebuddy.cn',
        expiresAt: now + 20 * DAY,
        lastRefreshTime: now - 8 * DAY,
      },
    }), 'utf8')
    const store = makeStore(authDir)
    const [account] = await store.accounts()
    expect(account?.source).toBe('desktop')
    expect(account?.credentialOwner).toBe('desktop')
    const doc = JSON.parse(await readFile(join(root, 'vault', `${account!.id}.json`), 'utf8'))
    expect(doc.owner).toBe('desktop')
  })

  it('keeps the plugin OAuth session when a fresher live desktop sign-in appears', async () => {
    const authDir = join(root, 'auth-both')
    await mkdir(authDir, { recursive: true })
    const now = Date.now()
    const store = makeStore(authDir)
    const oauth = oauthCredential({ expiresAtMs: now + 18 * DAY })
    const id = await store.addOAuthAccount(oauth)
    await writeFile(join(authDir, 'workbuddy-desktop.info'), JSON.stringify({
      account: { uid: oauth.uid, uin: oauth.uin, nickname: oauth.nickname },
      auth: {
        accessToken: 'desktop-newer-access',
        refreshToken: 'desktop-newer-refresh',
        domain: oauth.domain,
        expiresAt: now + 28 * DAY,
        lastRefreshTime: now - DAY,
      },
    }), 'utf8')

    const [account] = await store.accounts()
    expect(account?.id).toBe(id)
    expect(account?.credentialOwner).toBe('plugin')
    expect(account?.source).toBe('dsh')
    const credential = await store.credentialFor(id)
    expect(credential?.accessToken).toBe('oauth-access')
    // The desktop scan must not rewrite the plugin-owned session, even though
    // the live desktop token claims a newer issuance time.
    const doc = JSON.parse(await readFile(join(root, 'vault', `${id}.json`), 'utf8'))
    expect(doc.owner).toBe('plugin')
    expect(doc.auth.accessToken).toBe('oauth-access')
  })
})

describe('credential owner refresh gate', () => {
  async function writeDesktop(
    authDir: string,
    token: string,
    options: { expiresAtMs: number, issuedAtMs?: number },
  ): Promise<void> {
    await mkdir(authDir, { recursive: true })
    await writeFile(join(authDir, 'workbuddy-desktop.info'), JSON.stringify({
      account: { uid: 'uid-owner', uin: '100000000001', nickname: 'Owner Fixture' },
      auth: {
        accessToken: token,
        refreshToken: `refresh-${token}`,
        domain: 'www.codebuddy.cn',
        expiresAt: options.expiresAtMs,
        ...options.issuedAtMs === undefined ? {} : { lastRefreshTime: options.issuedAtMs },
      },
    }), 'utf8')
  }

  function countingStore(authDir: string): { store: WorkBuddyCredentialStore, calls: () => number } {
    let calls = 0
    const store = new WorkBuddyCredentialStore({
      region: 'cn',
      authDirs: [authDir],
      vaultDir: join(root, 'vault'),
      earlyRefreshEnabled: () => true,
      refresh: async () => {
        calls += 1
        return {
          accessToken: 'refreshed-access',
          refreshToken: 'refreshed-refresh',
          expiresInSec: 28 * 24 * 60 * 60,
        }
      },
    })
    return { store, calls: () => calls }
  }

  it('hands out a still-valid desktop credential inside the early window without refreshing it', async () => {
    const authDir = join(root, 'auth-desktop-valid')
    await writeDesktop(authDir, 'desktop-access', {
      expiresAtMs: Date.now() + 3 * DAY,
      issuedAtMs: Date.now() - 25 * DAY,
    })
    const { store, calls } = countingStore(authDir)
    const [account] = await store.accounts()
    expect(account?.credentialOwner).toBe('desktop')
    expect((await store.resolve()).accessToken).toBe('desktop-access')
    expect((await store.credentialForUse(account!.id))?.accessToken).toBe('desktop-access')
    expect(calls(), 'desktop sessions are never renewed by the plugin').toBe(0)
  })

  it('refuses to renew an expired desktop credential and keeps its vault entry desktop-owned', async () => {
    const authDir = join(root, 'auth-desktop-expired')
    await writeDesktop(authDir, 'desktop-expired-access', {
      expiresAtMs: Date.now() - 60_000,
      issuedAtMs: Date.now() - 29 * DAY,
    })
    const { store, calls } = countingStore(authDir)
    const [account] = await store.accounts()
    const error = await store.resolve().then(() => undefined, (e: unknown) => e)
    expect(error).toBeInstanceOf(WorkBuddyReadOnlyCredentialError)
    expect(isReadOnlyCredentialError(error)).toBe(true)
    expect((error as WorkBuddyReadOnlyCredentialError).owner).toBe('desktop')
    await expect(store.credentialForUse(account!.id)).rejects.toBeInstanceOf(WorkBuddyReadOnlyCredentialError)
    const desktopCredential = await store.credentialFor(account!.id)
    await expect(store.renewCredentialForUse(desktopCredential!)).rejects.toBeInstanceOf(WorkBuddyReadOnlyCredentialError)
    expect(calls()).toBe(0)
    const doc = JSON.parse(await readFile(join(root, 'vault', `${account!.id}.json`), 'utf8'))
    expect(doc.owner).toBe('desktop')
    expect(doc.auth.accessToken).toBe('desktop-expired-access')
  })

  it('prefers a usable plugin credential over an expired desktop credential for default selection', async () => {
    const authDir = join(root, 'auth-desktop-expired-plus-plugin')
    await writeDesktop(authDir, 'desktop-expired-access', {
      expiresAtMs: Date.now() - 60_000,
      issuedAtMs: Date.now() - 29 * DAY,
    })
    const { store } = countingStore(authDir)
    await store.addOAuthAccount(oauthCredential({
      uid: 'uid-plugin-other',
      uin: '100000000002',
      nickname: 'Plugin Other',
      accessToken: 'plugin-valid-access',
      refreshToken: 'plugin-valid-refresh',
      expiresAtMs: Date.now() + 20 * DAY,
    }))
    const accounts = await store.accounts()
    expect(accounts).toHaveLength(2)
    expect(accounts.find(account => account.selected)?.credentialOwner).toBe('plugin')
    expect((await store.resolve()).accessToken).toBe('plugin-valid-access')
  })

  it('migrates a legacy unknown vault entry to read-only desktop when a newer live desktop file exists', async () => {
    const authDir = join(root, 'auth-migrate-normal')
    await writeDesktop(authDir, 'desktop-live-access', {
      expiresAtMs: Date.now() + 20 * DAY,
      issuedAtMs: Date.now() - DAY,
    })
    await writeLegacyUnknownVault(join(root, 'vault'), oauthCredential({
      accessToken: 'legacy-unknown-access',
      expiresAtMs: Date.now() + 6 * 60 * 60 * 1000,
      lastRefreshAtMs: Date.now() - 2 * DAY,
    }))
    const { store, calls } = countingStore(authDir)
    const [account] = await store.accounts()
    expect(account?.credentialOwner).toBe('desktop')
    expect(account?.source).toBe('desktop')
    expect((await store.resolve()).accessToken).toBe('desktop-live-access')
    expect(calls()).toBe(0)
    const doc = JSON.parse(await readFile(join(root, 'vault', `${account!.id}.json`), 'utf8'))
    expect(doc.owner).toBe('desktop')
    expect(doc.auth.accessToken).toBe('desktop-live-access')
  })

  it('migrates a legacy unknown entry whose issuance is newer than the live desktop file without refreshing it', async () => {
    const authDir = join(root, 'auth-migrate-edge')
    await writeDesktop(authDir, 'desktop-live-access', {
      expiresAtMs: Date.now() + 20 * DAY,
      issuedAtMs: Date.now() - 5 * DAY,
    })
    await writeLegacyUnknownVault(join(root, 'vault'), oauthCredential({
      accessToken: 'legacy-unknown-newer-issuance',
      expiresAtMs: Date.now() + 6 * 60 * 60 * 1000,
      lastRefreshAtMs: Date.now(),
    }))
    const { store, calls } = countingStore(authDir)
    const [account] = await store.accounts()
    expect(account?.credentialOwner).toBe('desktop')
    expect((await store.resolve()).accessToken).toBe('desktop-live-access')
    expect(calls(), 'legacy unknown cache must not override and refresh the live desktop session').toBe(0)
    const doc = JSON.parse(await readFile(join(root, 'vault', `${account!.id}.json`), 'utf8'))
    expect(doc.owner).toBe('desktop')
    expect(doc.auth.accessToken).toBe('desktop-live-access')
  })

  it('refuses to renew an expired imported credential', async () => {
    const authDir = join(root, 'auth-empty-import')
    await mkdir(authDir, { recursive: true })
    const { store, calls } = countingStore(authDir)
    const id = await store.addOAuthAccount(oauthCredential({
      uid: 'uid-import-expired',
      accessToken: 'import-expired-access',
      expiresAtMs: Date.now() - 60_000,
    }), 'import')
    const error = await store.resolve().then(() => undefined, (e: unknown) => e)
    expect(error).toBeInstanceOf(WorkBuddyReadOnlyCredentialError)
    expect((error as WorkBuddyReadOnlyCredentialError).owner).toBe('import')
    await expect(store.credentialForUse(id)).rejects.toBeInstanceOf(WorkBuddyReadOnlyCredentialError)
    expect(calls()).toBe(0)
    const doc = JSON.parse(await readFile(join(root, 'vault', `${id}.json`), 'utf8'))
    expect(doc.owner).toBe('import')
    expect(doc.auth.accessToken).toBe('import-expired-access')
  })

  it('renews an expired plugin credential and keeps it plugin-owned', async () => {
    const authDir = join(root, 'auth-empty-plugin')
    await mkdir(authDir, { recursive: true })
    const { store, calls } = countingStore(authDir)
    const id = await store.addOAuthAccount(oauthCredential({
      expiresAtMs: Date.now() - 60_000,
    }))
    const refreshed = await store.credentialForUse(id)
    expect(refreshed?.accessToken).toBe('refreshed-access')
    expect(refreshed?.owner).toBe('plugin')
    expect(calls()).toBe(1)
    const doc = JSON.parse(await readFile(join(root, 'vault', `${id}.json`), 'utf8'))
    expect(doc.owner).toBe('plugin')
    expect(doc.auth.accessToken).toBe('refreshed-access')
  })

  it('lets an explicit renewal refresh a plugin credential and persist the rotated pair', async () => {
    const authDir = join(root, 'auth-empty-plugin-renew')
    await mkdir(authDir, { recursive: true })
    const { store, calls } = countingStore(authDir)
    const id = await store.addOAuthAccount(oauthCredential({ expiresAtMs: Date.now() + DAY }))
    const original = await store.credentialFor(id) as WorkBuddyCredential
    const refreshed = await store.renewCredentialForUse(original)
    expect(refreshed.accessToken).toBe('refreshed-access')
    expect(refreshed.owner).toBe('plugin')
    expect(calls()).toBe(1)
    const doc = JSON.parse(await readFile(join(root, 'vault', `${id}.json`), 'utf8'))
    expect(doc.auth.accessToken).toBe('refreshed-access')
  })

  it('re-reads a newer desktop credential after session-dead without rotating it', async () => {
    const authDir = join(root, 'auth-desktop-reread')
    await writeDesktop(authDir, 'desktop-old-access', {
      expiresAtMs: Date.now() + 10 * DAY,
      issuedAtMs: Date.now() - 10 * DAY,
    })
    const { store, calls } = countingStore(authDir)
    const [account] = await store.accounts()
    const oldCredential = await store.credentialFor(account!.id)
    expect(oldCredential?.accessToken).toBe('desktop-old-access')

    await writeDesktop(authDir, 'desktop-new-access', {
      expiresAtMs: Date.now() + 20 * DAY,
      issuedAtMs: Date.now() + 60_000,
    })
    const retryCredential = await store.refreshAfterSessionDead(oldCredential!)
    expect(retryCredential.accessToken).toBe('desktop-new-access')
    expect(calls(), 'desktop source is re-read, never refreshed by the plugin').toBe(0)
  })

  it('rejects a session-dead retry for an import without rotating it', async () => {
    const authDir = join(root, 'auth-empty-import-session-dead')
    await mkdir(authDir, { recursive: true })
    const { store, calls } = countingStore(authDir)
    const id = await store.addOAuthAccount(oauthCredential({
      uid: 'uid-import-session-dead',
      accessToken: 'import-access',
    }), 'import')
    const credential = await store.credentialFor(id)
    await expect(store.refreshAfterSessionDead(credential!)).rejects.toMatchObject({
      code: 'WORKBUDDY_READ_ONLY_CREDENTIAL',
      owner: 'import',
    })
    expect(calls()).toBe(0)
  })

  it('shares a pending selected-account refresh with batch use and session recovery', async () => {
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const refresh = vi.fn(async () => {
      started.resolve()
      await release.promise
      return { accessToken: 'rotated', expiresInSec: 3600 }
    })
    const store = new WorkBuddyCredentialStore({ authDirs: [], vaultDir: join(root, 'vault'), refresh })
    const id = await store.addOAuthAccount(oauthCredential({ expiresAtMs: Date.now() - DAY }))
    const credential = (await store.credentialFor(id))!
    const selected = store.resolve()
    await started.promise
    const batch = store.credentialForUse(id)
    const recovery = store.refreshAfterSessionDead(credential)
    release.resolve()
    const results = await Promise.all([selected, batch, recovery])
    expect(results.map(c => c?.accessToken)).toEqual(['rotated', 'rotated', 'rotated'])
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('does not join an older refresh after signing in again to the same account', async () => {
    const release = Promise.withResolvers<void>()
    const refresh = vi.fn(async (credential: WorkBuddyCredential) => {
      await release.promise
      return { accessToken: credential.accessToken + '-rotated', expiresInSec: 3600 }
    })
    const store = new WorkBuddyCredentialStore({ authDirs: [], vaultDir: join(root, 'vault'), refresh })
    const id = await store.addOAuthAccount(oauthCredential({ accessToken: 'first' }))
    const first = store.renewCredentialForUse((await store.credentialFor(id))!)
    expect(await store.addOAuthAccount(oauthCredential({ accessToken: 'second', refreshToken: 'second-refresh' }))).toBe(id)
    const second = store.renewCredentialForUse((await store.credentialFor(id))!)
    release.resolve()
    const results = await Promise.all([first, second])
    expect(results.map(c => c.accessToken)).toEqual(['first-rotated', 'second-rotated'])
    expect(refresh).toHaveBeenCalledTimes(2)
    expect((await store.current())?.accessToken).toBe('second-rotated')
  })

  it('keeps accounts separate and releases a failed refresh for retry', async () => {
    const release = Promise.withResolvers<void>()
    let offline = true
    const refresh = vi.fn(async (credential: WorkBuddyCredential) => {
      await release.promise
      if (offline && credential.uid === 'uid-owner') throw new Error('offline')
      return { accessToken: 'rotated-' + credential.uid, expiresInSec: 3600 }
    })
    const store = new WorkBuddyCredentialStore({ authDirs: [], vaultDir: join(root, 'vault'), refresh })
    const first = await store.addOAuthAccount(oauthCredential({ expiresAtMs: Date.now() - DAY }))
    const second = await store.addOAuthAccount(oauthCredential({ uid: 'uid-other', uin: '100000000002' }))
    const a = (await store.credentialFor(first))!
    const b = (await store.credentialFor(second))!
    const pending = Promise.allSettled([store.renewCredentialForUse(a), store.renewCredentialForUse(b)])
    release.resolve()
    const [failed, succeeded] = await pending
    expect(failed.status).toBe('rejected')
    expect(succeeded).toMatchObject({ status: 'fulfilled', value: { accessToken: 'rotated-uid-other' } })
    offline = false
    await expect(store.renewCredentialForUse(a)).resolves.toMatchObject({ accessToken: 'rotated-uid-owner' })
    expect(refresh).toHaveBeenCalledTimes(3)
  })

  it('does not let an in-flight refresh overwrite a newer OAuth login', async () => {
    const authDir = join(root, 'auth-empty-race')
    await mkdir(authDir, { recursive: true })
    let release!: (value: { accessToken: string, refreshToken: string, expiresInSec: number }) => void
    const refresh = vi.fn(() => new Promise<{ accessToken: string, refreshToken: string, expiresInSec: number }>(resolve => {
      release = resolve
    }))
    const store = new WorkBuddyCredentialStore({
      region: 'cn',
      authDirs: [authDir],
      vaultDir: join(root, 'vault'),
      refresh,
    })
    const id = await store.addOAuthAccount(oauthCredential({
      accessToken: 'old-access',
      refreshToken: 'old-refresh',
      expiresAtMs: Date.now() - 60_000,
    }))
    const pending = store.credentialForUse(id)
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    const newId = await store.addOAuthAccount(oauthCredential({
      accessToken: 'fresh-qr-access',
      refreshToken: 'fresh-qr-refresh',
      expiresAtMs: Date.now() + 20 * DAY,
    }))
    expect(newId).toBe(id)
    release({ accessToken: 'legacy-rotated-access', refreshToken: 'legacy-rotated-refresh', expiresInSec: 3600 })
    await pending
    const doc = JSON.parse(await readFile(join(root, 'vault', `${id}.json`), 'utf8'))
    expect(doc.auth.accessToken).toBe('fresh-qr-access')
    expect(doc.auth.refreshToken).toBe('fresh-qr-refresh')
    expect((await store.current())?.accessToken).toBe('fresh-qr-access')
  })

  it('still updates a desktop-owned vault cache when the live desktop file is newer', async () => {
    const authDir = join(root, 'auth-desktop-update')
    await writeDesktop(authDir, 'desktop-old', {
      expiresAtMs: Date.now() + 10 * DAY,
      issuedAtMs: Date.now() - 10 * DAY,
    })
    const first = countingStore(authDir).store
    const [initial] = await first.accounts()
    expect(initial?.credentialOwner).toBe('desktop')
    expect((await first.current())?.accessToken).toBe('desktop-old')

    await writeDesktop(authDir, 'desktop-new', {
      expiresAtMs: Date.now() + 20 * DAY,
      issuedAtMs: Date.now() + 60_000,
    })
    const second = countingStore(authDir).store
    const [updated] = await second.accounts()
    expect(updated?.credentialOwner).toBe('desktop')
    expect((await second.current())?.accessToken).toBe('desktop-new')
    const doc = JSON.parse(await readFile(join(root, 'vault', `${updated!.id}.json`), 'utf8'))
    expect(doc.owner).toBe('desktop')
    expect(doc.auth.accessToken).toBe('desktop-new')
  })

  it('keeps an imported credential when a fresher desktop sign-in appears', async () => {
    const authDir = join(root, 'auth-import-priority')
    await mkdir(authDir, { recursive: true })
    const store = makeStore(authDir)
    const credential = oauthCredential({ accessToken: 'import-access', refreshToken: 'import-refresh' })
    const id = await store.addOAuthAccount(credential, 'import')
    await writeDesktop(authDir, 'desktop-newer-access', {
      expiresAtMs: Date.now() + 28 * DAY,
      issuedAtMs: Date.now() + 60_000,
    })
    const [account] = await store.accounts()
    expect(account?.id).toBe(id)
    expect(account?.credentialOwner).toBe('import')
    expect((await store.current())?.accessToken).toBe('import-access')
    const doc = JSON.parse(await readFile(join(root, 'vault', `${id}.json`), 'utf8'))
    expect(doc.owner).toBe('import')
    expect(doc.auth.accessToken).toBe('import-access')
  })
})
