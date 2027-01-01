/** Official free → paid model-line pairing and request-body rewriting (issue #610). */
import type { WorkBuddyUpstreamModel } from './upstream.ts'

export interface PaidModelLine {
  readonly freeId: string
  readonly paidId: string
  readonly displayName?: string
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/**
 * Read the official CLI's `ModelRateLimitCap.lines` pairing.
 *
 * The desktop client uses this exact object to inject the free and paid ids into
 * its roster. We only consume the pair when BOTH models already exist in our
 * parsed catalog; a missing paid model is not a licence to invent a route.
 */
export function paidModelLinesOf(config: unknown): PaidModelLine[] {
  if (typeof config !== 'object' || config === null || Array.isArray(config)) return []
  const features = (config as Record<string, unknown>)['productFeaturesConfig']
  if (typeof features !== 'object' || features === null || Array.isArray(features)) return []
  const cap = (features as Record<string, unknown>)['ModelRateLimitCap']
  if (typeof cap !== 'object' || cap === null || Array.isArray(cap)) return []
  const lines = (cap as Record<string, unknown>)['lines']
  if (!Array.isArray(lines)) return []
  const out: PaidModelLine[] = []
  for (const value of lines) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
    const line = value as Record<string, unknown>
    const freeId = text(line['freeId'])
    const paidId = text(line['paidId'])
    if (freeId === undefined || paidId === undefined || freeId === paidId) continue
    const displayName = text(line['displayName'])
    out.push({ freeId, paidId, ...displayName === undefined ? {} : { displayName } })
  }
  return out
}

/** Attach the official paid id to a free model when both routes are present. */
export function withPaidFallbacks(
  models: readonly WorkBuddyUpstreamModel[],
  config: unknown,
): WorkBuddyUpstreamModel[] {
  const ids = new Set(models.map(model => model.id))
  const paidByFree = new Map<string, string>()
  for (const line of paidModelLinesOf(config)) {
    if (ids.has(line.freeId) && ids.has(line.paidId)) paidByFree.set(line.freeId, line.paidId)
  }
  if (paidByFree.size === 0) return [...models]
  return models.map(model => {
    const paidFallbackId = paidByFree.get(model.id)
    return paidFallbackId === undefined ? model : { ...model, paidFallbackId }
  })
}

/** Replace only the top-level `model` field, preserving every other JSON value. */
export function withChatModel(bodyJson: string, modelId: string): string {
  const parsed = JSON.parse(bodyJson) as unknown
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return bodyJson
  return JSON.stringify({ ...(parsed as Record<string, unknown>), model: modelId })
}
