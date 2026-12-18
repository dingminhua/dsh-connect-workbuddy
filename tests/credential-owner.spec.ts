/**
 * Ownership labels on stored credentials.
 *
 * The card's owner tag is only honest when the Host records where each session
 * came from: a plugin OAuth entry must stay plugin-owned when a desktop login
 * for the same account is scanned, while legacy vault documents with no owner
 * must read back as unknown rather than guessed into a renewable source.
 */
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WorkBuddyCredentialStore, workbuddyAccountId } from '../src/auth.ts'
import type { WorkBuddyCredential } from '../src/auth.ts'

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

describe('credential owner metadata', () => {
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

  it('reads a legacy vault document with no owner as unknown', async () => {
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
    expect(account?.credentialOwner).toBe('unknown')
  })

  it('promotes an unknown legacy credential to plugin after a successful refresh', async () => {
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
    const store = makeStore(authDir, vaultDir)
    const [before] = await store.accounts()
    expect(before?.credentialOwner).toBe('unknown')

    const refreshed = await store.resolve()
    expect(refreshed.accessToken).toBe('refreshed-access')
    expect(refreshed.owner).toBe('plugin')
    const doc = JSON.parse(await readFile(join(vaultDir, `${id}.json`), 'utf8'))
    expect(doc.owner).toBe('plugin')
    expect(doc.auth.accessToken).toBe('refreshed-access')
    const [after] = await store.accounts()
    expect(after?.credentialOwner).toBe('plugin')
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

  it('re-labels the vault entry as desktop when a fresher live desktop sign-in replaces it', async () => {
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
    expect(account?.credentialOwner).toBe('desktop')
    expect(account?.source).toBe('desktop')
    const credential = await store.credentialFor(id)
    expect(credential?.accessToken).toBe('desktop-newer-access')
    // The live scan outranks the vault copy for this read; the vault entry is
    // only rewritten when the scan is newer than its local write time.
    const doc = JSON.parse(await readFile(join(root, 'vault', `${id}.json`), 'utf8'))
    expect(doc.owner).toBe('plugin')
  })
})
