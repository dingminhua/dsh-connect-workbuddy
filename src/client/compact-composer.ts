/**
 * The Host's per-region original-composer preference (issue #577).
 *
 * The browser settings mirror is documented as stale for this namespace on
 * affected 0.1.7 deployments. The card, composer readout and model labels all
 * read the Host's usage document, so they keep the authoritative value here as
 * well; the model-menu row can then honor it without issuing a second status
 * request merely to decide whether it should exist.
 *
 * Only a boolean preference is stored — never an account, token or usage body.
 */
import { regionCompactComposerOf, type WorkBuddyWebRegion } from '../status-paths.ts'

const hostValues = new Map<WorkBuddyWebRegion, boolean>()
const listeners = new Set<() => void>()

/** The Host's answer, or undefined when no usage document has answered yet. */
export function hostCompactComposerOf(region: WorkBuddyWebRegion): boolean | undefined {
  return hostValues.get(region)
}

/** Publish one region's Host answer and notify mounted composer surfaces. */
export function setHostCompactComposer(region: WorkBuddyWebRegion, compact: boolean): void {
  if (hostValues.get(region) === compact) return
  hostValues.set(region, compact)
  for (const listener of [...listeners]) {
    try { listener() } catch { /* one bad listener must not strand the rest */ }
  }
}

/**
 * Publish a usage document's value only when the Host actually answered.
 * Older/error documents omit the field; treating that absence as `false` would
 * overwrite a known Host `true` or defeat a settings-scope `true` fallback.
 */
export function observeHostCompactComposer(region: WorkBuddyWebRegion, value: unknown): void {
  if (typeof value === 'boolean') setHostCompactComposer(region, value)
}

/** Host answer first; the settings mirror is only the pre-Host fallback. */
export function effectiveCompactComposerOf(value: unknown, region: WorkBuddyWebRegion): boolean {
  return hostCompactComposerOf(region) ?? regionCompactComposerOf(value, region)
}

/** Observe Host-answer changes. */
export function subscribeHostCompactComposer(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** Test seam: production never clears a Host answer. */
export function resetHostCompactComposer(): void {
  hostValues.clear()
  listeners.clear()
}
