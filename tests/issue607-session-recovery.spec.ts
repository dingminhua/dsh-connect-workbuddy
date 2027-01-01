import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { sessionAccounts, type AccountSession } from '../src/session-accounts.ts'

describe('issue #607: recover historical Session headers before routing', () => {
  it('seeds the immutable header index and recovers follow after restart', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wb-issue607-follow-'))
    try {
      const session: AccountSession = { id: 'follow-session', header: { createdAt: 42 } }
      const first = sessionAccounts(() => undefined, root)
      await first.seed([session])

      const restarted = sessionAccounts(() => undefined, root)
      await expect(restarted.recoverSession(session.id)).resolves.toEqual(session)
      await expect(restarted.headerlessSnapshot('cn', session.id)).resolves.toMatchObject({ choice: 'follow' })
    } finally {
      await rm(root, { force: true, recursive: true })
    }
  })

  it('recovers auto and explicit preferences instead of degrading them to follow', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wb-issue607-bound-'))
    try {
      const auto: AccountSession = { id: 'auto-session', header: { createdAt: 43 } }
      const bound: AccountSession = { id: 'bound-session', header: { createdAt: 44 } }
      const account = 'a'.repeat(24)
      const byId = new Map([[auto.id, auto], [bound.id, bound]])
      const first = sessionAccounts(id => byId.get(id), root)
      await first.seed([auto, bound])
      await first.snapshot('cn', auto).then(pref => pref.confirm(account))
      await first.menu('cn', { session: auto.id, field: 'choice', value: 'auto' }, [
        { id: account, label: '账号A', available: true },
      ], true)
      await first.menu('cn', { session: bound.id, field: 'choice', value: account }, [
        { id: account, label: '账号A', available: true },
      ], true)

      const restarted = sessionAccounts(() => undefined, root)
      await expect(restarted.headerlessSnapshot('cn', auto.id)).resolves.toMatchObject({ choice: 'auto' })
      await expect(restarted.headerlessSnapshot('cn', bound.id)).resolves.toMatchObject({ choice: account })
      await expect(restarted.recoverSession('unknown-session')).resolves.toBeUndefined()
    } finally {
      await rm(root, { force: true, recursive: true })
    }
  })
})
