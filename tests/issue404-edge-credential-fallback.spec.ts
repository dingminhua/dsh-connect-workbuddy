/** #404: an edge-401 live file must not permanently shadow a working vault copy. */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkBuddyCredentialStore, type WorkBuddyCredential } from '../src/auth.ts'
import { WorkBuddyUpstreamClient } from '../src/upstream.ts'

let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'wb-edge-fallback-')) })
afterEach(async () => {
  vi.unstubAllGlobals()
  await rm(root, { recursive: true, force: true })
})

function doc(token: string): Record<string, unknown> {
  return {
    account: { uid: 'uid-1', uin: '100000000001', nickname: 'Fixture', enterpriseId: '' },
    auth: {
      accessToken: token, refreshToken: `refresh-${token}`, tokenType: 'Bearer',
      domain: 'www.codebuddy.cn', expiresAt: Date.now() + 10 * 86_400_000,
      refreshExpiresAt: Date.now() + 20 * 86_400_000,
    },
  }
}

async function liveFile(token: string): Promise<{ dir: string, path: string }> {
  const dir = join(root, 'auth')
  await mkdir(dir, { recursive: true })
  const path = join(dir, 'workbuddy-desktop.info')
  await writeFile(path, JSON.stringify(doc(token)), 'utf8')
  return { dir, path }
}

describe('edge-auth credential fallback (#404)', () => {
  it('uses the same-account vault credential after the live file is demoted', async () => {
    const { dir, path } = await liveFile('vault-token')
    const vaultDir = join(root, 'vault')
    const store = new WorkBuddyCredentialStore({
      authDirs: [dir], vaultDir,
      refresh: async () => ({ accessToken: 'never' }),
    })
    expect((await store.resolve())?.accessToken).toBe('vault-token')

    // The desktop app rewrites the live file with a token the edge rejects.
    await writeFile(path, JSON.stringify(doc('revoked-live-token')), 'utf8')
    store.demoteEdgeRejectedFile(path)
    expect((await store.resolve())?.accessToken).toBe('vault-token')
  })

  it('keeps a sole demoted credential visible so the 401 remains diagnosable', async () => {
    const { dir, path } = await liveFile('only-token')
    const store = new WorkBuddyCredentialStore({
      authDirs: [dir], vaultDir: join(root, 'empty-vault'),
      refresh: async () => ({ accessToken: 'never' }),
    })
    store.demoteEdgeRejectedFile(path)
    expect((await store.resolve())?.accessToken).toBe('only-token')
  })

  it('reports the rejected file to the host observer without calling it revoked', async () => {
    const credential: WorkBuddyCredential = {
      accessToken: 'at', refreshToken: 'rt', expiresAtMs: Date.now() + 86_400_000,
      domain: 'www.codebuddy.cn', uid: 'fixture', source: 'desktop', filePath: '/tmp/auth.info',
    }
    const seen: Array<string | undefined> = []
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>401 Authorization Required</html>', {
      status: 401, headers: { 'content-type': 'text/html' },
    })))
    const client = new WorkBuddyUpstreamClient(undefined, {}, {
      onGatewayAuth: provenance => seen.push(provenance.filePath),
    })
    await expect(client.fetchCredits(credential)).rejects.toThrow('gateway auth rejection')
    expect(seen).toEqual(['/tmp/auth.info'])
  })
})
