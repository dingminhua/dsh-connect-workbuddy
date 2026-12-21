/**
 * ISSUE #373 — batch paths (check-in / pool probe / growth / credits) read
 * arbitrary pool members through `credentialFor`, which is deliberately
 * read-only so testing another account cannot change the selected one. But an
 * EXPIRED token was then sent straight upstream and refused at the edge, even
 * though the local file carried both the expiry and a refresh token.
 * `credentialForUse` refreshes on demand WITHOUT changing the selection.
 */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkBuddyCredentialStore } from '../src/auth.ts'
import { workbuddyAccountId } from '../src/auth.ts'

const VAULT_DIR = 'vault'
let root: string

async function writePluginVault(expiresAtMs: number, token = 'old-token'): Promise<void> {
  const dir = join(root, VAULT_DIR)
  await mkdir(dir, { recursive: true })
  const account = { uid: 'uid-1', uin: '100000000001', nickname: 'Alpha' }
  const id = workbuddyAccountId(account)
  await writeFile(join(dir, `${id}.json`), JSON.stringify({
    version: 1,
    accountId: id,
    refreshedAtMs: Date.now(),
    owner: 'plugin',
    auth: {
      accessToken: token,
      refreshToken: 'refresh-alpha',
      domain: 'www.codebuddy.cn',
      expiresAt: expiresAtMs > 0 ? Math.floor(expiresAtMs / 1000) : 0,
      refreshExpiresAt: Math.floor((Date.now() + 7 * 86_400_000) / 1000),
    },
    account,
  }), 'utf8')
}

beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'wb-373-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true }); vi.unstubAllGlobals() })

describe('credentialForUse refreshes expired batch credentials (#373)', () => {
  it('refreshes an expired token on use, while plain credentialFor stays read-only', async () => {
    await writePluginVault(Date.now() - 60_000)
    const refresh = vi.fn().mockResolvedValue({ accessToken: 'fresh-token', expiresInSec: 3600 })
    const store = new WorkBuddyCredentialStore({
      authDirs: [join(root, 'missing')],
      vaultDir: join(root, VAULT_DIR),
      refresh,
    })
    const id = workbuddyAccountId((await store.current())!)

    expect((await store.credentialFor(id))?.accessToken).toBe('old-token')
    expect(refresh).not.toHaveBeenCalled()
    expect((await store.credentialForUse(id))?.accessToken).toBe('fresh-token')
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('does not refresh a token that is still valid', async () => {
    // TEN days out with no issuance time: the refresh margin is 5 days, so this
    // token is comfortably outside it and `credentialForUse` must stay read-only.
    // An hour was the old "still valid" fixture and no longer means that — under
    // the ratio rule any token inside its margin is refreshed on use, which is
    // the behaviour the tests above assert. What this case pins is the boundary:
    // "valid" has to mean "outside the margin", not "not expired".
    await writePluginVault(Date.now() + 10 * 86_400_000)
    const refresh = vi.fn().mockResolvedValue({ accessToken: 'fresh' })
    const store = new WorkBuddyCredentialStore({
      authDirs: [join(root, 'missing')],
      vaultDir: join(root, VAULT_DIR),
      refresh,
    })
    const id = workbuddyAccountId((await store.current())!)
    expect((await store.credentialForUse(id))?.accessToken).toBe('old-token')
    expect(refresh).not.toHaveBeenCalled()
  })

  it('de-dupes concurrent refreshes of the same account', async () => {
    await writePluginVault(Date.now() - 60_000)
    let release!: (v: { accessToken: string }) => void
    const refresh = vi.fn(() => new Promise<{ accessToken: string }>(r => { release = r }))
    const store = new WorkBuddyCredentialStore({
      authDirs: [join(root, 'missing')],
      vaultDir: join(root, VAULT_DIR),
      refresh,
    })
    const id = workbuddyAccountId((await store.current())!)

    const a = store.credentialForUse(id)
    const b = store.credentialForUse(id)
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1)) // let the async credential read land
    release({ accessToken: 'fresh' })
    expect((await a)?.accessToken).toBe('fresh')
    expect((await b)?.accessToken).toBe('fresh')
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('refreshing a batch member leaves the selected account unchanged', async () => {
    await writePluginVault(Date.now() - 60_000)
    const refresh = vi.fn().mockResolvedValue({ accessToken: 'fresh' })
    const store = new WorkBuddyCredentialStore({
      authDirs: [join(root, 'missing')],
      vaultDir: join(root, VAULT_DIR),
      refresh,
    })
    const before = workbuddyAccountId((await store.current())!)
    await store.credentialForUse(before)
    expect(workbuddyAccountId((await store.current())!)).toBe(before)
  })
})
