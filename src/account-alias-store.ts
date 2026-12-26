/**
 * Private local storage for account aliases (#541).
 *
 * One JSON document under the plugin's own state directory, mode 0600:
 * `{ version: 1, regions: { cn: { <stable account id>: "alias" }, global: ... } }`.
 * Deliberately NOT plugin settings, the credential vault or the upstream
 * account record: aliases never enter a model request, and changing one never
 * touches credentials, selected account or pool order.
 *
 * Writers serialize in-process AND take the cross-process writer lock around
 * a read-modify-write, then publish through a same-directory atomic rename.
 * Two concurrent saves can therefore never lose one another's alias.
 *
 * @module dsh-connect-workbuddy/account-alias-store
 */

import { mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { resolveDshHome, withFileLock, writeFileAtomic } from './host-peers.ts'
import {
  normalizeAccountAlias,
  uniqueAlias,
  type AccountAliasError,
} from './account-alias.ts'
import type { WorkBuddyRegion } from './upstream.ts'

const ACCOUNT_ID_RE = /^[0-9a-f]{24}$/
const REGIONS: readonly WorkBuddyRegion[] = ['cn', 'global']

/** A refused alias input, carrying the stable reason the HTTP route reports. */
export class AccountAliasInputError extends Error {
  readonly reason: AccountAliasError
  constructor(reason: AccountAliasError) {
    super(`workbuddy: invalid account alias (${reason})`)
    this.name = 'AccountAliasInputError'
    this.reason = reason
  }
}

interface AliasDocument {
  version: 1
  regions: Partial<Record<WorkBuddyRegion, Record<string, string>>>
}

function emptyDocument(): AliasDocument {
  return { version: 1, regions: {} }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Accept only well-formed entries. A hand-edited or older file with a bad
 * entry loses THAT entry, never the user's other aliases; a structurally
 * unreadable document is refused instead of silently overwritten on write.
 */
function cleanDocument(raw: unknown): AliasDocument {
  if (!isRecord(raw) || raw['version'] !== 1 || !isRecord(raw['regions'])) {
    throw new Error('Unsupported WorkBuddy account alias file')
  }
  const document = emptyDocument()
  for (const region of REGIONS) {
    const entries = raw['regions'][region]
    if (!isRecord(entries)) continue
    const clean: Record<string, string> = {}
    for (const [accountId, value] of Object.entries(entries)) {
      if (!ACCOUNT_ID_RE.test(accountId)) continue
      const parsed = normalizeAccountAlias(value)
      if (!parsed.ok || parsed.alias === null) continue
      clean[accountId] = parsed.alias
    }
    if (Object.keys(clean).length > 0) document.regions[region] = clean
  }
  return document
}

const queues = new Map<string, Promise<void>>()

/** Serialize writers in this process; the file lock serializes across processes. */
async function exclusive<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = queues.get(key) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const tail = previous.catch(() => undefined).then(() => gate)
  queues.set(key, tail)
  await previous.catch(() => undefined)
  try {
    return await operation()
  } finally {
    release()
    if (queues.get(key) === tail) queues.delete(key)
  }
}

export interface AccountAliasStore {
  readonly filePath: string
  /** One region's custom aliases (sanitized). */
  list(region: WorkBuddyRegion): Promise<Record<string, string>>
  /** Both regions' custom aliases. */
  snapshot(): Promise<Record<WorkBuddyRegion, Record<string, string>>>
  /**
   * Set or clear one account's alias. Returns the STORED alias (which may carry
   * a collision number) or null when cleared / blank. Throws
   * {@link AccountAliasInputError} for invalid input.
   */
  set(region: WorkBuddyRegion, accountId: string, input: unknown): Promise<string | null>
  /** Delete one account's alias (account removal). Returns whether one existed. */
  remove(region: WorkBuddyRegion, accountId: string): Promise<boolean>
  /** Delete every alias in one region. */
  clear(region: WorkBuddyRegion): Promise<void>
}

export function accountAliases(root = resolveDshHome()): AccountAliasStore {
  const filePath = join(root, 'state', 'workbuddy', 'account-aliases.json')
  const directory = dirname(filePath)

  async function readDocument(): Promise<AliasDocument> {
    try {
      return cleanDocument(JSON.parse(await readFile(filePath, 'utf8')))
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyDocument()
      throw error
    }
  }

  async function mutate(operation: (document: AliasDocument) => Promise<boolean> | boolean): Promise<void> {
    await exclusive(filePath, async () => {
      await mkdir(directory, { recursive: true, mode: 0o700 })
      await withFileLock(filePath, async () => {
        const document = await readDocument()
        if (!await operation(document)) return
        await writeFileAtomic(filePath, JSON.stringify(document), { mode: 0o600, dirMode: 0o700 })
      })
    })
  }

  return {
    filePath,
    async list(region) {
      const document = await readDocument()
      return { ...(document.regions[region] ?? {}) }
    },
    async snapshot() {
      const document = await readDocument()
      return { cn: { ...(document.regions.cn ?? {}) }, global: { ...(document.regions.global ?? {}) } }
    },
    async set(region, accountId, input) {
      if (!REGIONS.includes(region)) throw new Error('workbuddy: unknown account alias region')
      if (!ACCOUNT_ID_RE.test(accountId)) throw new AccountAliasInputError('invalid')
      // null is the explicit clear sentinel; blank strings clear too.
      const parsed = input === null ? ({ ok: true, alias: null } as const) : normalizeAccountAlias(input)
      if (!parsed.ok) throw new AccountAliasInputError(parsed.reason)
      let stored: string | null = null
      await mutate(document => {
        const current = { ...(document.regions[region] ?? {}) }
        if (parsed.alias === null) {
          if (!(accountId in current)) return false
          delete current[accountId]
          document.regions[region] = current
          stored = null
          return true
        }
        const taken = new Set(Object.entries(current)
          .filter(([id]) => id !== accountId)
          .map(([, value]) => value))
        const next = uniqueAlias(parsed.alias, taken)
        stored = next
        if (current[accountId] === next) return false
        current[accountId] = next
        document.regions[region] = current
        return true
      })
      return stored
    },
    async remove(region, accountId) {
      if (!REGIONS.includes(region) || !ACCOUNT_ID_RE.test(accountId)) return false
      let removed = false
      await mutate(document => {
        const current = document.regions[region]
        if (current === undefined || !(accountId in current)) return false
        const next = { ...current }
        delete next[accountId]
        if (Object.keys(next).length === 0) delete document.regions[region]
        else document.regions[region] = next
        removed = true
        return true
      })
      return removed
    },
    async clear(region) {
      await mutate(document => {
        if (document.regions[region] === undefined) return false
        delete document.regions[region]
        return true
      })
    },
  }
}
