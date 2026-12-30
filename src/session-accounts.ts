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
}
interface Preference { choice: string; served?: string; revision: string }
interface Defaults { main: string; child: string; since: number }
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
  async function served(region: WorkBuddyRegion, id: string, account: string): Promise<void> {
    const session = lookup(id)
    if (!session) return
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
  function created(session: AccountSession) {
    const header = session.header ?? session.meta
    if (!header) return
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
  return { created, snapshot, menu, served }
}

/** `null` means a session route was requested but its session is no longer live. */
export function sessionForAccountRoute(
  lookup: (id: string) => AccountSession | undefined,
  id: string,
): AccountSession | null {
  return lookup(id) ?? null
}

/** Agent wrappers expose their Session at `.session`; never return the Agent itself. */
function accountSessionOf(value: unknown): AccountSession | undefined {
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
    return accountSessionOf(services.agents?.get?.(id))
  } catch {
    return undefined
  }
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
 * "fail closed with 403 account_unavailable". A session with no Host context
 * cannot safely resolve an explicit preference, but a `follow` (or unset)
 * preference does not need session context at all — the global account is
 * authoritative. Returning `null` for every headerless session made ordinary
 * follow-the-global turns fail as "API 密钥无效" in DSH.
 */
export async function headerlessSessionRoute(
  snapshot: () => Promise<{ choice: string }>,
): Promise<undefined | null> {
  const { choice } = await snapshot()
  return choice === 'follow' ? undefined : null
}
