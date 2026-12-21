import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  WorkBuddyCredentialStore,
  WorkBuddyReadOnlyCredentialError,
  workbuddyAccountId,
} from '../src/auth.ts'
import type { WorkBuddyCredential, WorkBuddyRefreshAudit } from '../src/auth.ts'

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'wb-refresh-audit-'))
  process.env.DSH_HOME = root
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

function credential(overrides: Partial<WorkBuddyCredential> = {}): WorkBuddyCredential {
  const now = Date.now()
  return {
    accessToken: 'audit-access-secret',
    refreshToken: 'audit-refresh-secret',
    expiresAtMs: now - 60_000,
    refreshExpiresAtMs: now + 28 * 24 * 60 * 60 * 1000,
    domain: 'www.codebuddy.cn',
    uid: 'uid-audit',
    uin: '100000000001',
    nickname: 'Audit Fixture',
    lastRefreshAtMs: now - 24 * 60 * 60 * 1000,
    source: 'dsh',
    owner: 'plugin',
    filePath: join(root, 'vault', 'audit.json'),
    ...overrides,
  }
}

function storeFor(events: WorkBuddyRefreshAudit[], refresh = vi.fn(async () => ({
  accessToken: 'rotated-access-secret',
  refreshToken: 'rotated-refresh-secret',
  expiresInSec: 28 * 24 * 60 * 60,
}))): WorkBuddyCredentialStore {
  return new WorkBuddyCredentialStore({
    region: 'cn',
    authDirs: [join(root, 'auth-empty')],
    vaultDir: join(root, 'vault'),
    refresh,
    onRefreshAudit: event => events.push(event),
  })
}

describe('token-free credential refresh audit (#477)', () => {
  it('records selected refresh outcome and caller without token material', async () => {
    const events: WorkBuddyRefreshAudit[] = []
    const store = storeFor(events)
    const id = await store.addOAuthAccount(credential())

    await store.resolve('selected')

    expect(events.map(event => event.outcome)).toEqual(['started', 'succeeded'])
    expect(events[0]).toMatchObject({
      reason: 'selected',
      owner: 'plugin',
      source: 'dsh',
      accountId: id,
      early: false,
    })
    expect(events[0]?.file).toBe('vault')
    const serialized = JSON.stringify(events)
    expect(serialized).not.toContain('audit-access-secret')
    expect(serialized).not.toContain('audit-refresh-secret')
    expect(serialized).not.toContain('rotated-access-secret')
    expect(serialized).not.toContain('rotated-refresh-secret')
    expect(serialized).not.toContain('uid-audit')
  })

  it('records the background caller for batch renewal', async () => {
    const events: WorkBuddyRefreshAudit[] = []
    const store = storeFor(events)
    const id = await store.addOAuthAccount(credential())

    await store.credentialForUse(id, 'background')

    expect(events.map(event => event.reason)).toEqual(['background', 'background'])
  })

  it('audits a blocked desktop refresh without calling upstream', async () => {
    const events: WorkBuddyRefreshAudit[] = []
    const refresh = vi.fn(async () => ({ accessToken: 'never', refreshToken: 'never-refresh', expiresInSec: 60 }))
    const store = storeFor(events, refresh)
    const desktop = credential({
      source: 'desktop',
      owner: 'desktop',
      filePath: join(root, 'workbuddy-desktop.info'),
    })

    await expect(store.renewCredentialForUse(desktop, 'session-dead'))
      .rejects.toBeInstanceOf(WorkBuddyReadOnlyCredentialError)

    expect(refresh).not.toHaveBeenCalled()
    expect(events).toEqual([expect.objectContaining({
      outcome: 'blocked',
      reason: 'session-dead',
      owner: 'desktop',
      source: 'desktop',
      accountId: workbuddyAccountId(desktop),
      file: 'desktop-live',
    })])
  })

  it('never records a user-controlled custom filename', async () => {
    const events: WorkBuddyRefreshAudit[] = []
    const store = storeFor(events)
    const custom = credential({ filePath: join(root, 'private-user-name.json') })

    await store.renewCredentialForUse(custom)

    expect(events[0]?.file).toBe('custom')
    expect(JSON.stringify(events)).not.toContain('private-user-name')
  })

  it('records a failed attempt when an expired credential has no refresh token', async () => {
    const events: WorkBuddyRefreshAudit[] = []
    const store = storeFor(events)

    await expect(store.renewCredentialForUse(credential({ refreshToken: '' }))).rejects.toThrow('no refresh token')

    expect(events).toEqual([expect.objectContaining({ outcome: 'failed', owner: 'plugin' })])
  })

  it('keeps the early-window snapshot stable across the refresh attempt', async () => {
    const events: WorkBuddyRefreshAudit[] = []
    let early = true
    const store = new WorkBuddyCredentialStore({
      region: 'cn',
      authDirs: [join(root, 'auth-empty')],
      vaultDir: join(root, 'vault'),
      earlyRefreshEnabled: () => early,
      refresh: async () => {
        early = false
        return { accessToken: 'rotated-access-secret', expiresInSec: 60 }
      },
      onRefreshAudit: event => events.push(event),
    })
    await store.addOAuthAccount(credential({ expiresAtMs: Date.now() + 60 * 60 * 1000 }))

    await store.resolve()

    expect(events.map(event => event.early)).toEqual([true, true])
  })

  it('never lets an audit callback failure break a refresh', async () => {
    const store = new WorkBuddyCredentialStore({
      region: 'cn',
      authDirs: [join(root, 'auth-empty')],
      vaultDir: join(root, 'vault'),
      refresh: async () => ({ accessToken: 'rotated-access-secret', expiresInSec: 60 }),
      onRefreshAudit: () => { throw new Error('audit sink unavailable') },
    })
    await store.addOAuthAccount(credential())

    await expect(store.resolve()).resolves.toMatchObject({ accessToken: 'rotated-access-secret' })
  })
})
