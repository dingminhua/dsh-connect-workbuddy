import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { resolveDshHome, withFileLock, writeFileAtomic } from './host-peers.ts'
import { isVaultAccountId } from './auth.ts'
import type { WorkBuddyRegion } from './upstream.ts'

interface Header { createdAt: number; origin?: string; parentSession?: string }
export interface AccountSession { id: string; header?: Header; meta?: Header }
interface Preference { choice: string; served?: string; revision: string }
interface Defaults { main: string; child: string; since: number }
const legacy: Defaults = { main: 'follow', child: 'follow', since: 0 }
const follow: Preference = { choice: 'follow', revision: '' }

async function read<T>(path: string): Promise<T | undefined> {
  try {
    const row = JSON.parse(await readFile(path, 'utf8'))
    if (row?.version !== 1) throw new Error('Unsupported WorkBuddy account preference')
    return row as T
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return undefined
  }
}

/** Per-session files, never OAuth credentials. A late response cannot undo a menu change. */
export function sessionAccounts(lookup: (id: string) => AccountSession | undefined, root = resolveDshHome()) {
  const directory = join(root, 'state', 'workbuddy', 'session-accounts')
  const pathOf = (region: WorkBuddyRegion, session?: AccountSession) => {
    const key = session ? createHash('sha256').update(JSON.stringify([session.id, (session.header ?? session.meta)?.createdAt])).digest('hex') : 'defaults'
    return join(directory, `${region}-${key}.json`)
  }
  async function update<T>(path: string, change: (old: T | undefined) => T | undefined) {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    await withFileLock(path, async () => {
      const old = await read<T>(path)
      const next = change(old)
      if (next && next !== old) await writeFileAtomic(path, JSON.stringify({ ...next, version: 1 }), { mode: 0o600, dirMode: 0o700 })
    })
  }
  const defaults = async (region: WorkBuddyRegion) => await read<Defaults>(pathOf(region)) ?? legacy
  const active = new Map<string, Promise<void>>()
  // A following parent has no sidecar. Remember only its last live serving identity.
  const serving = new WeakMap<AccountSession, Partial<Record<WorkBuddyRegion, string>>>()
  function served(region: WorkBuddyRegion, id: string, account: string) {
    const session = lookup(id)
    if (session) serving.set(session, { ...serving.get(session), [region]: account })
  }
  function created(session: AccountSession) {
    const header = session.header ?? session.meta
    if (!header) return
    const task = Promise.all((['cn', 'global'] as const).map(async region => {
      const config = await defaults(region)
      // Restored sessions without a saved preference predate opt-in.
      if (!config.since || header.createdAt < config.since) return
      let choice = header.origin === 'subagent' ? config.child : config.main
      if (choice === 'inherit') {
        const parent = header.parentSession && lookup(header.parentSession)
        if (parent) await active.get(parent.id)
        const pref = parent ? await read<Preference>(pathOf(region, parent)) : undefined
        choice = pref?.served ?? (parent ? serving.get(parent)?.[region] : undefined) ?? pref?.choice ?? 'follow'
      }
      await update<Preference>(pathOf(region, session), old => old ?? { choice, revision: randomUUID() })
    })).then(() => {})
    active.set(session.id, task)
    return task.finally(() => { if (active.get(session.id) === task) active.delete(session.id) })
  }
  async function snapshot(region: WorkBuddyRegion, session: AccountSession) {
    await active.get(session.id)
    const file = pathOf(region, session)
    const pref = await read<Preference>(file) ?? follow
    return { ...pref, async confirm(id: string) {
      if (!isVaultAccountId(id) || pref.served === id || pref.choice === 'follow') return
      await update<Preference>(file, row => row && row.revision === pref.revision && row.served === pref.served
        ? { ...row, served: id } : row)
    } }
  }
  async function menu(region: WorkBuddyRegion, body: Record<string, unknown>, accounts: { id: string; label: string }[], pool: boolean) {
    const session = typeof body.session === 'string' && body.session.length <= 512 ? lookup(body.session) : undefined
    if (body.session !== undefined && !session) return undefined
    const { field, value } = body
    if (field !== undefined) {
      if (typeof value !== 'string' || (value !== 'follow' && !(pool && value === 'auto') &&
          !(field === 'child' && value === 'inherit') && !(isVaultAccountId(value) && accounts.some(a => a.id === value)))) return undefined
      if (session && field === 'choice') {
        await active.get(session.id)
        await update<Preference>(pathOf(region, session), () => ({ choice: value, revision: randomUUID() }))
      } else if (!session && (field === 'main' || field === 'child')) {
        await update<Defaults>(pathOf(region), old => ({ ...(old ?? legacy), since: Date.now(), [field]: value }))
      } else return undefined
    }
    const { choice, served } = session ? await snapshot(region, session) : follow
    const actual = served ?? (session ? serving.get(session)?.[region] : undefined)
    return { accounts, pool, choice, served: actual, ...await defaults(region) }
  }
  return { created, snapshot, menu, served }
}

/** An explicit preference changes ordering only after all normal exclusions. */
export function preferredOrder(eligible: string[], choice: string, served?: string): string[] {
  const first = choice === 'auto' ? served : choice
  return first && eligible.includes(first) ? [first, ...eligible.filter(id => id !== first)] : eligible
}
