/**
 * Persistent marker for a web.searchProvider takeover (issue #394).
 *
 * The host profile cannot distinguish "the plugin wrote its own id here last
 * run" from "the user explicitly pinned that same id". Treating both as a
 * leftover deletes a user's manual configuration on restart. This marker is
 * written only when the plugin actually changes the value, so restoration can
 * be limited to configuration the plugin owns.
 *
 * It stores only the previous provider decision (a provider id or unset), never
 * the full web settings entry — that entry may contain unrelated secrets.
 */
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { resolveDshHome, writeFileAtomic } from './host-peers.ts'
import type { ProviderSettingPlan } from './web-search-provider-setting.ts'

const VERSION = 1
const FILENAME = '.workbuddy-web-search-takeover.json'

interface Document {
  version: typeof VERSION
  plan: ProviderSettingPlan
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
export async function readWebSearchTakeover(): Promise<ProviderSettingPlan | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path(), 'utf8'))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
    const doc = parsed as Record<string, unknown>
    if (doc['version'] !== VERSION || !isPlan(doc['plan'])) return undefined
    return doc['plan']
  } catch {
    return undefined
  }
}

/** Persist the previous provider decision before writing our id. Never throws. */
export async function writeWebSearchTakeover(plan: ProviderSettingPlan): Promise<void> {
  const doc: Document = { version: VERSION, plan }
  await writeFileAtomic(path(), JSON.stringify(doc), { mode: 0o600, dirMode: 0o700 })
}

/** Remove the marker after restoration (or when no restoration is needed). */
export async function clearWebSearchTakeover(): Promise<void> {
  await rm(path(), { force: true })
}
