import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { headerlessSessionRoute, sessionAccounts, type AccountSession } from '../src/session-accounts.ts'

/**
 * Issue #592: a correlation carrying only a session id (no Host `header`/`meta`)
 * used to fail closed with 403 `account_unavailable` even when its preference
 * was "follow" and the global account was healthy. The preference sidecar key
 * includes the Session header's createdAt, so an id-only correlation must first
 * recover that immutable header from the plugin's persisted index. Unknown
 * headers and explicit preferences still fail closed rather than guessing.
 */

describe('issue #592: headerless session route falls back only with a trusted header', () => {
  it('returns undefined (global fallback) for a proven follow preference', async () => {
    await expect(headerlessSessionRoute(async () => ({ choice: 'follow' }))).resolves.toBeUndefined()
  })

  it('fails closed with null for an explicit session preference', async () => {
    await expect(headerlessSessionRoute(async () => ({ choice: 'account-abc' }))).resolves.toBeNull()
    await expect(headerlessSessionRoute(async () => ({ choice: 'auto' }))).resolves.toBeNull()
  })

  it('fails closed when the header cannot be recovered', async () => {
    await expect(headerlessSessionRoute(async () => undefined)).resolves.toBeNull()
  })

  it('does not treat an unknown id-only correlation as follow', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wb-issue592-'))
    try {
      const store = sessionAccounts(() => undefined, root)
      await expect(store.headerlessSnapshot('cn', 'correlation-only')).resolves.toBeUndefined()
      await expect(headerlessSessionRoute(() => store.headerlessSnapshot('cn', 'correlation-only'))).resolves.toBeNull()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('recovers a remembered header and falls back for an unset follow preference', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wb-issue592-'))
    try {
      const session: AccountSession = { id: 'follow-session', header: { createdAt: 1 } }
      const first = sessionAccounts(() => session, root)
      await first.created(session)
      expect(first.cachedSession(session.id)).toEqual(session)

      const restarted = sessionAccounts(() => undefined, root)
      await expect(restarted.headerlessSnapshot('cn', session.id)).resolves.toMatchObject({ choice: 'follow' })
      await expect(headerlessSessionRoute(() => restarted.headerlessSnapshot('cn', session.id))).resolves.toBeUndefined()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('uses the real createdAt sidecar key for an explicit binding after restart', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wb-issue592-'))
    try {
      const session: AccountSession = { id: 'bound-session', header: { createdAt: 42 } }
      const account = 'a'.repeat(24)
      const first = sessionAccounts(() => session, root)
      await first.menu('cn', { session: session.id, field: 'choice', value: account }, [
        { id: account, label: '账号A', available: true },
      ], true)

      const restarted = sessionAccounts(() => undefined, root)
      await expect(restarted.headerlessSnapshot('cn', session.id)).resolves.toMatchObject({ choice: account })
      await expect(headerlessSessionRoute(() => restarted.headerlessSnapshot('cn', session.id))).resolves.toBeNull()
      await expect(restarted.headerlessSnapshot('global', session.id)).resolves.toMatchObject({ choice: 'follow' })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
