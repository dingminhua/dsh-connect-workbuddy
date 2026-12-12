/**
 * Persistent marker for a web.searchProvider takeover (issues #394 / #400).
 *
 * The host profile cannot distinguish "the plugin wrote its own id here last
 * run" from "the user explicitly pinned that same id". This marker is written
 * only when the plugin actually changes the value. Version 2 also records
 * whether the host write succeeded, so a thrown mutate cannot leave a marker
 * that a later disposer mistakes for ownership.
 *
 * It stores only the previous provider decision (a provider id or unset), never
 * the full web settings entry — that entry may contain unrelated secrets.
 */
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { resolveDshHome, writeFileAtomic } from './host-peers.ts'
import type { ProviderSettingPlan } from './web-search-provider-setting.ts'

const VERSION = 2
const FILENAME = '.workbuddy-web-search-takeover.json'

export interface WebSearchTakeoverMarker {
  plan: ProviderSettingPlan
  /** True only after the host accepted our provider id. */
  applied: boolean
  /** Version 1 markers predate the success flag. */
  legacy?: boolean
}

interface Document {
  version: typeof VERSION
  plan: ProviderSettingPlan
  applied: boolean
}

function path(): string {
  return join(resolveDshHome(), FILENAME)
}

function isPlan(value: unknown): value is ProviderSettingPlan {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const kind = (value as Record<string, unknown>)['kind']
  if (kind === 'unset') return true
  return kind === 'set' && typeof (value as Record<string, unknown>)['value'] === 'string'
    && (value as Record<string, unknown>)['value'] !== ''
}

/** Read the takeover marker. Missing/corrupt means "the plugin owns nothing". */
export async function readWebSearchTakeover(): Promise<WebSearchTakeoverMarker | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path(), 'utf8'))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
    const doc = parsed as Record<string, unknown>
    if (!isPlan(doc['plan'])) return undefined
    if (doc['version'] === 1) {
      // Old markers have no success flag. The host treats them as legacy so the
      // lifecycle can avoid restoring one during an enabled-session dispose.
      return { plan: doc['plan'], applied: true, legacy: true }
    }
    if (doc['version'] !== VERSION || typeof doc['applied'] !== 'boolean') return undefined
    return { plan: doc['plan'], applied: doc['applied'] }
  } catch {
    return undefined
  }
}

/** Persist a pending takeover before writing our id. Never throws. */
export async function writeWebSearchTakeover(plan: ProviderSettingPlan): Promise<void> {
  const doc: Document = { version: VERSION, plan, applied: false }
  await writeFileAtomic(path(), JSON.stringify(doc), { mode: 0o600, dirMode: 0o700 })
}

/** Mark the host write successful. Missing/corrupt markers are ignored. */
export async function markWebSearchTakeoverApplied(): Promise<void> {
  const marker = await readWebSearchTakeover()
  if (marker === undefined || marker.legacy === true) return
  const doc: Document = { version: VERSION, plan: marker.plan, applied: true }
  await writeFileAtomic(path(), JSON.stringify(doc), { mode: 0o600, dirMode: 0o700 })
}

/** Remove the marker after restoration (or when no restoration is needed). */
export async function clearWebSearchTakeover(): Promise<void> {
  await rm(path(), { force: true })
}
