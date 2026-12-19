/**
 * An edge-auth refusal belongs to the token that was sent, not to its path.
 *
 * WorkBuddy rewrites the same live `.info` file when the desktop app renews
 * its sign-in. If the process remembers only the path, every later scan keeps
 * discarding that new token and the account stays unusable until a restart.
 * The vault is rewritten in place as well, so both scan checks must compare
 * content.
 */
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkBuddyCredentialStore, type WorkBuddyCredential } from '../src/auth.ts'
import { WorkBuddyUpstreamClient } from '../src/upstream.ts'

const APISIX_401 = '<html><head><title>401 Authorization Required</title></head>'
  + '<body><center><h1>401 Authorization Required</h1></center><hr><center>openresty</center>'
  + '<p><em>Powered by <a href="https://apisix.apache.org/">APISIX</a>.</em></p></body></html>'

let root: string
let authDir: string
let vaultDir: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'wb-edge-content-'))
  authDir = join(root, 'auth')
  vaultDir = join(root, 'vault')
  await mkdir(authDir, { recursive: true })
})

afterEach(async () => {
  vi.unstubAllGlobals()
  await rm(root, { recursive: true, force: true })
})

function desktopDoc(token: string, issuedAtMs: number): Record<string, unknown> {
  return {
    account: { uid: 'uid-1', uin: '100000000001', nickname: 'Fixture', enterpriseId: '' },
    auth: {
      accessToken: token,
      refreshToken: `refresh-${token}`,
      tokenType: 'Bearer',
      domain: 'www.codebuddy.cn',
      expiresAt: Date.now() + 10 * 86_400_000,
      refreshExpiresAt: Date.now() + 20 * 86_400_000,
      lastRefreshTime: issuedAtMs,
    },
  }
}

async function writeDesktop(token: string, issuedAtMs = Date.now()): Promise<string> {
  const path = join(authDir, 'workbuddy-desktop.info')
  await writeFile(path, JSON.stringify(desktopDoc(token, issuedAtMs)), 'utf8')
  return path
}

function storeOf(): WorkBuddyCredentialStore {
  return new WorkBuddyCredentialStore({
    region: 'cn',
    authDirs: [authDir],
    vaultDir,
    refresh: async () => ({ accessToken: 'refresh-not-used-in-this-test' }),
  })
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

describe('edge-auth demotion is bound to the refused token content', () => {
  it('picks up a desktop rewrite at the rejected path without a restart', async () => {
    const path = await writeDesktop('old-live-token', Date.now() - 60_000)
    const store = storeOf()
    expect((await store.current())?.accessToken).toBe('old-live-token')

    store.demoteEdgeRejectedFile(path, 'old-live-token')
    // Opening WorkBuddy signs in again and atomically rewrites the same file.
    await writeDesktop('new-live-token', Date.now() + 1_000)

    const current = await store.current()
    expect(current?.accessToken).toBe('new-live-token')
    expect(current?.filePath).toBe(path)
  })

  it('uses a renewed vault entry at the rejected path instead of a valid desktop fallback', async () => {
    await writeDesktop('desktop-token', Date.now() - 60_000)
    const store = storeOf()
    const id = await store.addOAuthAccount(oauthCredential('old-oauth-token'))
    const vaultPath = join(vaultDir, `${id}.json`)
    expect((await store.current())?.accessToken).toBe('old-oauth-token')

    store.demoteEdgeRejectedFile(vaultPath, 'old-oauth-token')
    // Replace the vault content in place; the refusal was for the old token.
    const document = JSON.parse(await readFile(vaultPath, 'utf8')) as {
      auth: { accessToken: string, refreshToken: string }
    }
    document.auth.accessToken = 'new-oauth-token'
    document.auth.refreshToken = 'refresh-new-oauth-token'
    await writeFile(vaultPath, JSON.stringify(document), 'utf8')

    expect((await store.current())?.accessToken).toBe('new-oauth-token')
  })

  it('observer hands over the refused credential and its store recovers after the app renews it', async () => {
    const path = await writeDesktop('old-live-token', Date.now() - 60_000)
    const store = storeOf()
    const observed: Array<{ filePath: string | undefined, accessToken: string }> = []
    const client = new WorkBuddyUpstreamClient(undefined, {}, {
      onGatewayAuth: (provenance, credential) => {
        observed.push({ filePath: provenance.filePath, accessToken: credential.accessToken })
        store.demoteEdgeRejectedFile(provenance.filePath, credential.accessToken)
      },
    })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(APISIX_401, {
      status: 401,
      headers: { 'content-type': 'text/html' },
    })))

    const refused = await store.current()
    expect(refused?.accessToken).toBe('old-live-token')
    await expect(client.fetchCredits(refused!)).rejects.toThrow('gateway auth rejection')
    expect(observed).toEqual([{ filePath: path, accessToken: 'old-live-token' }])

    await writeDesktop('new-live-token', Date.now() + 1_000)
    expect((await store.current())?.accessToken).toBe('new-live-token')
  })
})
