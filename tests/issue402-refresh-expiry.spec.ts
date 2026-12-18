/** #402: refresh responses rotate the refresh token and must advance its expiry. */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkBuddyCredentialStore, type WorkBuddyCredential } from '../src/auth.ts'
import { WorkBuddyUpstreamClient } from '../src/upstream.ts'

const credential: WorkBuddyCredential = {
  accessToken: 'at', refreshToken: 'rt', expiresAtMs: Date.now() + 60_000,
  refreshExpiresAtMs: Date.now() + 86_400_000,
  domain: 'www.codebuddy.cn', uid: 'fixture', source: 'desktop', owner: 'plugin', filePath: '/tmp/auth.info',
}

let home: string | undefined
afterEach(async () => {
  vi.unstubAllGlobals()
  if (home !== undefined) await rm(home, { recursive: true, force: true })
  home = undefined
})

describe('refresh-token expiry stays current (#402)', () => {
  it('reads refreshExpiresIn from the upstream refresh response', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      code: 0,
      data: { accessToken: 'new-at', refreshToken: 'new-rt', expiresIn: 2419200, refreshExpiresIn: 2591999 },
    }), { status: 200, headers: { 'content-type': 'application/json' } })))
    const client = new WorkBuddyUpstreamClient()
    await expect(client.refreshToken(credential)).resolves.toMatchObject({
      accessToken: 'new-at', refreshToken: 'new-rt', expiresInSec: 2419200, refreshExpiresInSec: 2591999,
    })
  })

  it('writes the new refresh expiry instead of carrying the old one forward', async () => {
    home = await mkdtemp(join(tmpdir(), 'workbuddy-refresh-expiry-'))
    const before = Date.now()
    const store = new WorkBuddyCredentialStore({
      vaultDir: home,
      refresh: async () => ({ accessToken: 'new-at', refreshToken: 'new-rt', expiresInSec: 2419200, refreshExpiresInSec: 2591999 }),
    })
    const refreshed = await (store as unknown as { refreshNow(value: WorkBuddyCredential): Promise<WorkBuddyCredential> }).refreshNow(credential)
    expect(refreshed.refreshExpiresAtMs).toBeGreaterThanOrEqual(before + 2591999 * 1000)
    expect(refreshed.refreshExpiresAtMs).toBeLessThanOrEqual(Date.now() + 2591999 * 1000)
    expect(refreshed.refreshExpiresAtMs).not.toBe(credential.refreshExpiresAtMs)
  })

  it('keeps the previous refresh expiry when the upstream omits the field', async () => {
    home = await mkdtemp(join(tmpdir(), 'workbuddy-refresh-expiry-'))
    const store = new WorkBuddyCredentialStore({
      vaultDir: home,
      refresh: async () => ({ accessToken: 'new-at', expiresInSec: 2419200 }),
    })
    const refreshed = await (store as unknown as { refreshNow(value: WorkBuddyCredential): Promise<WorkBuddyCredential> }).refreshNow(credential)
    expect(refreshed.refreshExpiresAtMs).toBe(credential.refreshExpiresAtMs)
  })
})
