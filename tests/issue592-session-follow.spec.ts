import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { headerlessSessionRoute, sessionAccounts, type AccountSession } from '../src/session-accounts.ts'

/**
 * Issue #592: a correlation carrying only a session id (no Host `header`/`meta`)
 * used to fail closed with 403 `account_unavailable` even when its preference
 * was "follow" and the global account was healthy. DSH rendered that as
 * "API 密钥无效". Follow/unset preferences need no Host context; explicit
 * preferences still fail closed rather than guessing.
 */

describe('issue #592: headerless session route falls back when following global', () => {
  it('returns undefined (global fallback) for follow preference', async () => {
    await expect(headerlessSessionRoute(async () => ({ choice: 'follow' }))).resolves.toBeUndefined()
  })

  it('fails closed with null for an explicit session preference', async () => {
    await expect(headerlessSessionRoute(async () => ({ choice: 'account-abc' }))).resolves.toBeNull()
    await expect(headerlessSessionRoute(async () => ({ choice: 'auto' }))).resolves.toBeNull()
  })

  it('sessionAccounts.snapshot defaults a headerless session to follow', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wb-issue592-'))
    try {
      const store = sessionAccounts(() => undefined, root)
      const headerless: AccountSession = { id: 'correlation-only' }
      await expect(store.snapshot('cn', headerless)).resolves.toMatchObject({ choice: 'follow' })
      await expect(headerlessSessionRoute(() => store.snapshot('cn', headerless))).resolves.toBeUndefined()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
