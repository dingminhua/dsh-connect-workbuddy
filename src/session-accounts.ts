import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { resolveDshHome, withFileLock, writeFileAtomic } from './host-peers.ts'
import { isVaultAccountId } from './auth.ts'
import type { WorkBuddyRegion } from './upstream.ts'

interface Header { createdAt: number; origin?: string; parentSession?: string }
export interface AccountSession { id: string; header?: Header; meta?: Header }
export interface AccountSessionRegistry {
  get?: (id: string) => unknown
  currentInitiator?: () => unknown
  /** Live registries expose their current entries; used when a scoped `get` misses. */
  list?: () => readonly unknown[]
}
interface Preference { choice: string; served?: string; revision: string }
interface Defaults { main: string; child: string; since: number }
interface SessionHeaderRecord { createdAt: number }
const REGIONS = ['cn', 'global'] as const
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
  const headerPathOf = (id: string) => join(directory, `session-${createHash('sha256').update(id).digest('hex')}.json`)
  async function update<T>(path: string, change: (old: T | undefined) => T | undefined) {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    await withFileLock(path, async () => {
      const old = await read<T>(path)
      const next = change(old)
      if (next && next !== old) await writeFileAtomic(path, JSON.stringify({ ...next, version: 1 }), { mode: 0o600, dirMode: 0o700 })
    })
  }
  const defaults = async (region: WorkBuddyRegion) => await read<Defaults>(pathOf(region)) ?? legacy
  /** Region-local initialization: one damaged region must not poison another. */
  const active = new Map<string, Promise<void>>()
  const activeKey = (session: AccountSession, region: WorkBuddyRegion) => `${session.id}\0${region}`
  // The in-memory copy serves the current process immediately; the sidecar below
  // preserves the same fact for child inheritance after a restart.
  const serving = new WeakMap<AccountSession, Partial<Record<WorkBuddyRegion, string>>>()
  // A headerless correlation cannot recompute the preference sidecar key: the
  // key includes the Session header's createdAt. Remember that immutable header
  // whenever the Host gives us a real Session, so a later id-only correlation
  // can recover the exact same key instead of silently becoming `follow`.
  const known = new Map<string, AccountSession>()
  const remembered = new Map<string, number>()
  async function remember(session: AccountSession): Promise<void> {
    const header = session.header ?? session.meta
    if (header === undefined || !Number.isFinite(header.createdAt)) return
    known.set(session.id, { id: session.id, header: { ...header } })
    if (remembered.get(session.id) === header.createdAt) return
    remembered.set(session.id, header.createdAt)
    try {
      await update<SessionHeaderRecord>(headerPathOf(session.id), old =>
        old?.createdAt === header.createdAt ? old : { createdAt: header.createdAt })
    } catch {
      // The in-memory copy still routes this live request. A later id-only
      // correlation after restart cannot prove its header and will fail closed.
    }
  }
  function cachedSession(id: string): AccountSession | undefined {
    return known.get(id)
  }
  async function recoverSession(id: string): Promise<AccountSession | undefined> {
    const cached = cachedSession(id)
    if (cached !== undefined) return cached
    const record = await read<SessionHeaderRecord>(headerPathOf(id))
    if (record === undefined || !Number.isFinite(record.createdAt)) return undefined
    const session = { id, header: { createdAt: record.createdAt } }
    known.set(id, session)
    return session
  }
  async function served(region: WorkBuddyRegion, id: string, account: string): Promise<void> {
    const session = lookup(id)
    if (!session) return
    await remember(session)
    serving.set(session, { ...serving.get(session), [region]: account })
    // Explicit/auto preferences are confirmed with their revision guard by
    // `snapshot().confirm`. A following session has no request-owned route, so
    // persist its actual serving identity here. Never overwrite a preference
    // that the user changed away from follow while the response was in flight.
    await update<Preference>(pathOf(region, session), row => {
      if (row !== undefined && row.choice !== 'follow') return row
      if (row?.served === account) return row
      return row === undefined
        ? { choice: 'follow', served: account, revision: randomUUID() }
        : { ...row, served: account }
    })
  }
  async function created(session: AccountSession) {
    const header = session.header ?? session.meta
    if (!header) return
    await remember(session)
    return Promise.all(REGIONS.map(region => {
      const task = (async () => {
        const config = await defaults(region)
        // Restored sessions without a saved preference predate opt-in.
        if (!config.since || header.createdAt < config.since) return
        let choice = header.origin === 'subagent' ? config.child : config.main
        if (choice === 'inherit') {
          const parent = header.parentSession && lookup(header.parentSession)
          if (parent) await active.get(activeKey(parent, region))
          const pref = parent ? await read<Preference>(pathOf(region, parent)) : undefined
          choice = pref?.served ?? (parent ? serving.get(parent)?.[region] : undefined) ?? pref?.choice ?? 'follow'
        }
        await update<Preference>(pathOf(region, session), old => old ?? { choice, revision: randomUUID() })
      })()
      const key = activeKey(session, region)
      active.set(key, task)
      return task.finally(() => { if (active.get(key) === task) active.delete(key) })
    })).then(() => {})
  }
  async function snapshot(region: WorkBuddyRegion, session: AccountSession) {
    await remember(session)
    await active.get(activeKey(session, region))
    const file = pathOf(region, session)
    const pref = await read<Preference>(file) ?? follow
    return { ...pref, async confirm(id: string) {
      if (!isVaultAccountId(id) || pref.served === id || pref.choice === 'follow') return
      await update<Preference>(file, row => row && row.revision === pref.revision && row.served === pref.served
        ? { ...row, served: id } : row)
    } }
  }
  async function menu(region: WorkBuddyRegion, body: Record<string, unknown>, accounts: { id: string; label: string; available?: boolean }[], pool: boolean) {
    const session = typeof body.session === 'string' && body.session.length <= 512 ? lookup(body.session) : undefined
    if (body.session !== undefined && !session) return undefined
    if (session !== undefined) await remember(session)
    const { field, value } = body
    if (field !== undefined) {
      if (typeof value !== 'string' || (value !== 'follow' && !(pool && value === 'auto') &&
          !(field === 'child' && value === 'inherit') &&
          !(isVaultAccountId(value) && accounts.some(a => a.id === value && a.available !== false)))) return undefined
      if (session && field === 'choice') {
        await active.get(activeKey(session, region))
        await update<Preference>(pathOf(region, session), () => ({ choice: value, revision: randomUUID() }))
      } else if (!session && (field === 'main' || field === 'child')) {
        await update<Defaults>(pathOf(region), old => ({ ...(old ?? legacy), since: Date.now(), [field]: value }))
      } else return undefined
    }
    const { choice, served } = session ? await snapshot(region, session) : follow
    const actual = served ?? (session ? serving.get(session)?.[region] : undefined)
    return { accounts, pool, choice, served: actual, ...await defaults(region) }
  }
  async function headerlessSnapshot(region: WorkBuddyRegion, id: string) {
    const session = await recoverSession(id)
    return session === undefined ? undefined : await snapshot(region, session)
  }
  async function seed(sessions: Iterable<AccountSession>): Promise<void> {
    for (const session of sessions) await remember(session)
  }
  return { created, snapshot, menu, served, cachedSession, headerlessSnapshot, remember, recoverSession, seed }
}

/** `null` means a session route was requested but its session is no longer live. */
export function sessionForAccountRoute(
  lookup: (id: string) => AccountSession | undefined,
  id: string,
): AccountSession | null {
  return lookup(id) ?? null
}

/** Agent wrappers expose their Session at `.session`; never return the Agent itself. */
export function accountSessionOf(value: unknown): AccountSession | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const candidate = value as { id?: unknown, header?: unknown, meta?: unknown, session?: unknown }
  if (candidate.session !== undefined) {
    const session = candidate.session as { id?: unknown, header?: unknown, meta?: unknown }
    return typeof session.id === 'string' && (session.header !== undefined || session.meta !== undefined)
      ? session as AccountSession
      : undefined
  }
  return typeof candidate.id === 'string' && (candidate.header !== undefined || candidate.meta !== undefined)
    ? value as AccountSession
    : undefined
}

/**
 * Resolve the session while the adapter still runs inside the Host's request
 * context. Newer Harness versions carry the initiating Agent through the async
 * driver chain; older ones expose only the live session stores. Looking the id
 * up later from the loopback HTTP callback can lose that context and turn every
 * request into a false `account_unavailable` (#570).
 */
export function accountSessionForRequest(
  id: string,
  services: { sessions?: AccountSessionRegistry | undefined, agents?: AccountSessionRegistry | undefined },
): AccountSession | undefined {
  try {
    const current = accountSessionOf(services.agents?.currentInitiator?.())
    if (current?.id === id) return current
  } catch {
    // Older hosts do not expose the initiator; fall through to the stores.
  }
  try {
    const session = accountSessionOf(services.sessions?.get?.(id))
    if (session !== undefined) return session
  } catch {
    // A missing or scoped-out store must not poison the Agent fallback.
  }
  try {
    const agent = accountSessionOf(services.agents?.get?.(id))
    if (agent !== undefined) return agent
  } catch {
    // Fall through to the live registries below.
  }
  // Some Desktop compositions expose a scoped `get` that cannot see sessions
  // created before the plugin mounted, while `list` still returns the live
  // entries. Recover the exact Session from those lists instead of degrading an
  // existing conversation to an id-only correlation (#607).
  for (const registry of [services.sessions, services.agents]) {
    try {
      const listed = registry?.list?.()
      if (!Array.isArray(listed)) continue
      for (const value of listed) {
        const session = accountSessionOf(value)
        if (session?.id === id) return session
      }
    } catch {
      // A missing or scoped-out list must not poison the next registry.
    }
  }
  return undefined
}

/** An explicit preference changes ordering only after all normal exclusions. */
export function preferredOrder(eligible: string[], choice: string, served?: string): string[] {
  const first = choice === 'auto' ? served : choice
  return first && eligible.includes(first) ? [first, ...eligible.filter(id => id !== first)] : eligible
}

export interface SessionBalanceTarget {
  status: 'ready' | 'pending' | 'unavailable'
  mode: 'manual' | 'auto' | 'follow'
  accountId?: string
  reason?: 'unbound' | 'no-global-account' | 'global-unavailable' | 'preference-unreadable'
}

/**
 * Resolve WHICH account a session's balance belongs to, following the real
 * routing rule rather than a display guess:
 *
 *  - a manual preference shows that preferred account;
 *  - automatic-and-keep shows its actual serving binding (`served`), and is
 *    pending until the first binding exists;
 *  - follow-global shows the global account the next request would bill
 *    (`globalAccountId`), NOT its historical `served` value: when the global
 *    selection changed, the next followed request bills the new account.
 */
export function sessionBalanceTarget(
  choice: string,
  served: string | undefined,
  globalAccountId: string | undefined,
  globalReadFailed = false,
): SessionBalanceTarget {
  if (choice === 'follow') {
    if (globalReadFailed) return { status: 'unavailable', mode: 'follow', reason: 'global-unavailable' }
    return globalAccountId !== undefined && isVaultAccountId(globalAccountId)
      ? { status: 'ready', mode: 'follow', accountId: globalAccountId }
      : { status: 'pending', mode: 'follow', reason: 'no-global-account' }
  }
  if (choice === 'auto') {
    return served !== undefined && isVaultAccountId(served)
      ? { status: 'ready', mode: 'auto', accountId: served }
      : { status: 'pending', mode: 'auto', reason: 'unbound' }
  }
  return isVaultAccountId(choice)
    ? { status: 'ready', mode: 'manual', accountId: choice }
    : { status: 'unavailable', mode: 'manual', reason: 'preference-unreadable' }
}

/** Manual choices fail closed; automatic choices may use only eligible rows. */
export function sessionAccountCandidates(
  choice: string,
  eligible: readonly string[],
  served: string | undefined,
  available: ReadonlyMap<string, { available: boolean }>,
): string[] {
  if (choice === 'auto') return preferredOrder(eligible.filter(id => available.get(id)?.available === true), choice, served)
  if (available.get(choice)?.available !== true) throw new Error('No eligible WorkBuddy session account')
  return [choice]
}

/**
 * Decide what a correlation carrying NO Host `header`/`meta` should do (#592).
 *
 * `undefined` means "no session route, use the global account"; `null` means
 * "fail closed with 503 account_unavailable" (a temporary routing failure,
 * not an AUTH rejection). A session with no Host context
 * cannot safely resolve an explicit preference, but a `follow` (or unset)
 * preference does not need session context at all — the global account is
 * authoritative. Returning `null` for every headerless session made ordinary
 * follow-the-global turns fail as "API 密钥无效" in DSH.
 */
export async function headerlessSessionRoute(
  snapshot: () => Promise<{ choice: string } | undefined>,
): Promise<undefined | null> {
  const preference = await snapshot()
  if (preference === undefined) return null
  return preference.choice === 'follow' ? undefined : null
}
