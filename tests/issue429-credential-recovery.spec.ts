/**
 * Issue #429: an edge-auth rejection must not permanently hide a credential.
 *
 * The process-local demotion set describes one file CONTENT, not the path
 * forever. New OAuth/refresh writes replace that content, and a demoted
 * vault-only account must remain visible as a last resort just like a demoted
 * desktop file. Chat/probe HTML 401s also have to notify the same observer as
 * the JSON routes, otherwise #404's fallback never runs for real conversations.
 */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkBuddyCredentialStore } from '../src/auth.ts'
import type { WorkBuddyCredential } from '../src/auth.ts'
import { WorkBuddyUpstreamClient } from '../src/upstream.ts'

const APISIX_401 = '<html><head><title>401 Authorization Required</title></head>'
  + '<body><center><h1>401 Authorization Required</h1></center><hr><center>openresty</center>'
  + '<p><em>Powered by <a href="https://apisix.apache.org/">APISIX</a>.</em></p></body></html>'

let root: string
let authDir: string
let vaultDir: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'wb-issue429-'))
  authDir = join(root, 'auth')
  vaultDir = join(root, 'vault')
  await mkdir(authDir, { recursive: true })
})

afterEach(async () => {
  vi.unstubAllGlobals()
  await rm(root, { recursive: true, force: true })
})

function accountDoc(token: string, issuedAtMs: number, expiresAtMs = Date.now() + 10 * 86_400_000): Record<string, unknown> {
  return {
    account: { uid: 'uid-1', uin: '100000000001', nickname: 'Fixture', enterpriseId: '' },
    auth: {
      accessToken: token,
      refreshToken: `refresh-${token}`,
      tokenType: 'Bearer',
      domain: 'www.codebuddy.cn',
      expiresAt: expiresAtMs,
      lastRefreshTime: issuedAtMs,
      refreshExpiresAt: Date.now() + 20 * 86_400_000,
    },
  }
}

async function writeDesktop(token: string, issuedAtMs: number, expiresAtMs?: number): Promise<string> {
  const path = join(authDir, 'workbuddy-desktop.info')
  await writeFile(path, JSON.stringify(accountDoc(token, issuedAtMs, expiresAtMs)), 'utf8')
  return path
}

function oauthCredential(token: string): Omit<WorkBuddyCredential, 'source' | 'filePath'> {
  return {
    accessToken: token,
    refreshToken: `refresh-${token}`,
    expiresAtMs: Date.now() + 10 * 86_400_000,
    domain: 'www.codebuddy.cn',
    uid: 'uid-1',
    uin: '100000000001',
    nickname: 'Fixture',
  }
}

function storeOf(refresh = async (): Promise<{ accessToken: string, expiresInSec?: number }> => ({ accessToken: 'never' })): WorkBuddyCredentialStore {
  return new WorkBuddyCredentialStore({ region: 'cn', authDirs: [authDir], vaultDir, refresh })
}

describe('issue #429: demoted vault credentials remain recoverable', () => {
  it('keeps a demoted vault-only account visible as a last resort', async () => {
    const store = storeOf()
    const id = await store.addOAuthAccount(oauthCredential('oauth-token'))
    store.demoteEdgeRejectedFile(join(vaultDir, `${id}.json`))

    expect((await store.accounts()).map(account => account.id)).toContain(id)
    expect((await store.current())?.accessToken).toBe('oauth-token')
  })

  it('re-adding OAuth clears the old rejection and the new token beats a stale live file', async () => {
    await writeDesktop('stale-live-token', Date.now() - 10 * 86_400_000)
    const store = storeOf()
    const id = await store.addOAuthAccount(oauthCredential('old-oauth-token'))
    store.demoteEdgeRejectedFile(join(vaultDir, `${id}.json`))

    await store.addOAuthAccount(oauthCredential('new-oauth-token'))
    expect((await store.current())?.accessToken).toBe('new-oauth-token')
  })

  it('keeps a plugin OAuth session when the live file claims a newer issuance', async () => {
    await writeDesktop('newer-live-token', Date.now() + 60_000)
    const store = storeOf()
    await store.addOAuthAccount(oauthCredential('older-oauth-token'))

    expect((await store.current())?.accessToken).toBe('older-oauth-token')
  })

  it('keeps an imported credential ahead of a newer desktop file and preserves its issuance time', async () => {
    await writeDesktop('newer-live-token', Date.now() - 86_400_000)
    const store = storeOf()
    const issuedAtMs = Date.now() - 10 * 86_400_000
    await store.addOAuthAccount({
      ...oauthCredential('imported-old-token'),
      lastRefreshAtMs: issuedAtMs,
    }, 'import')

    expect((await store.current())?.accessToken).toBe('imported-old-token')
  })

  it('a successful refresh replaces the rejected vault content and clears its demotion', async () => {
    const store = storeOf(async () => ({ accessToken: 'refreshed-token', expiresInSec: 3600 }))
    const id = await store.addOAuthAccount({
      ...oauthCredential('expired-oauth-token'),
      expiresAtMs: Date.now() - 60_000,
    })
    store.demoteEdgeRejectedFile(join(vaultDir, `${id}.json`))

    expect((await store.credentialForUse(id))?.accessToken).toBe('refreshed-token')
    // A second, stale desktop candidate must not win merely because the vault
    // path was demoted before the refresh replaced its contents.
    await writeDesktop('stale-live-after-refresh', Date.now() - 86_400_000)
    expect((await store.current())?.accessToken).toBe('refreshed-token')
  })

  it('does not clear a demotion when syncVault merely rewrites the same token', async () => {
    const store = storeOf()
    const id = await store.addOAuthAccount(oauthCredential('same-token'))
    const vaultPath = join(vaultDir, `${id}.json`)
    store.demoteEdgeRejectedFile(vaultPath)
    await writeDesktop('same-token', Date.now() + 60_000)

    await store.accounts()
    const rejected = (store as unknown as { edgeRejectedFiles: Map<string, string | null> }).edgeRejectedFiles
    expect(rejected.get(vaultPath)).toBeNull()
  })

  it('does not let a demoted vault fallback override a valid same-account desktop credential', async () => {
    const store = storeOf()
    const id = await store.addOAuthAccount(oauthCredential('vault-token'))
    store.demoteEdgeRejectedFile(join(vaultDir, `${id}.json`))
    await writeDesktop('valid-desktop-token', Date.now() + 60_000)

    expect((await store.current())?.accessToken).toBe('valid-desktop-token')
  })
})

describe('issue #429: chat edge-auth failures notify the demotion observer', () => {
  const credential: WorkBuddyCredential = {
    accessToken: 'at',
    refreshToken: 'rt',
    expiresAtMs: Date.now() + 86_400_000,
    domain: 'www.codebuddy.cn',
    uid: 'uid-1',
    source: 'desktop',
    filePath: '/tmp/auth.info',
  }

  it('chatStream reports the exact credential provenance once', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(APISIX_401, {
      status: 401,
      headers: { 'content-type': 'text/html' },
    })))
    const seen: Array<{ filePath?: string, domain?: string, source?: string }> = []
    const refused: WorkBuddyCredential[] = []
    const client = new WorkBuddyUpstreamClient(undefined, {}, {
      onGatewayAuth: (provenance, credential) => {
        seen.push(provenance)
        refused.push(credential)
      },
    })

    const result = await client.chatStream(credential, '{}')
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.kind).toBe('gateway_auth')
    expect(seen).toEqual([{ filePath: credential.filePath, domain: credential.domain, source: credential.source, expiresAtMs: credential.expiresAtMs }])
    expect(refused).toEqual([credential])
  })

  it('probeChat reports the same edge-auth provenance once', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(APISIX_401, {
      status: 401,
      headers: { 'content-type': 'text/html', 'retry-after': '1' },
    })))
    const seen: Array<{ filePath?: string }> = []
    const refused: WorkBuddyCredential[] = []
    const client = new WorkBuddyUpstreamClient(undefined, {}, {
      onGatewayAuth: (provenance, credential) => {
        seen.push(provenance)
        refused.push(credential)
      },
    })

    const result = await client.probeChat(credential, '{}')
    expect(result.ok).toBe(false)
    expect(result.status).toBe(401)
    expect(seen).toHaveLength(1)
    expect(seen[0]?.filePath).toBe(credential.filePath)
    expect(refused).toEqual([credential])
  })

  it('probeChat does not demote a business JSON session rejection', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      code: 12153,
      msg: 'invalid_grant: authorization required',
    }), {
      status: 401,
      headers: { 'content-type': 'application/json' },
    })))
    const seen: Array<{ filePath?: string }> = []
    const client = new WorkBuddyUpstreamClient(undefined, {}, {
      onGatewayAuth: provenance => seen.push(provenance),
    })

    const result = await client.probeChat(credential, '{}')
    expect(result.ok).toBe(false)
    expect(result.status).toBe(401)
    expect(seen).toEqual([])
  })
})
