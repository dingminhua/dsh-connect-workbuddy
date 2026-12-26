/** Local, network-free availability snapshots for the session account menu. */
import {
  poolExclusionOf,
  type WorkBuddyPoolCredits,
  type WorkBuddyPoolExclusion,
  type WorkBuddyPoolMember,
  type WorkBuddyPoolProbe,
} from './account-pool.ts'
import { isRenewableCredentialOwner, type WorkBuddyCredentialOwner } from './credential-owner.ts'
import { businessCodeOf } from './upstream.ts'
import type { WorkBuddyAccountChoice } from './auth.ts'

export type SessionAccountUnavailableReason = WorkBuddyPoolExclusion | 'not-pool-member'

export interface SessionAccountAvailability {
  available: boolean
  reason?: SessionAccountUnavailableReason
  tokenExpiresAtMs: number
  credits?: number
  creditsAtMs?: number
  retryAtMs?: number
  poolMember: boolean
  readOnly: boolean
  readOnlyReason?: WorkBuddyCredentialOwner
}

export interface SessionAccountAvailabilityInput {
  accounts: readonly WorkBuddyAccountChoice[]
  memberIds?: ReadonlySet<string> | undefined
  probes?: Readonly<Record<string, WorkBuddyPoolProbe | undefined>> | undefined
  credits?: Readonly<Record<string, { atMs: number; credits: WorkBuddyPoolCredits } | undefined>> | undefined
  resets?: ReadonlyMap<string, number> | undefined
  poolEnabled: boolean
  creditFloor?: number
  modelId?: string | undefined
  now?: number | undefined
}

/** A confirmed 6004 belongs to the model that was measured, not every model. */
function probeForModel(probe: WorkBuddyPoolProbe | undefined, modelId: string | undefined): WorkBuddyPoolProbe | undefined {
  if (probe?.outcome !== 'rate-limited' || businessCodeOf(probe.message ?? '') !== 6004) return probe
  return probe.modelId !== undefined && modelId !== undefined && probe.modelId !== modelId ? undefined : probe
}

/**
 * Derive exactly the facts the menu needs from existing local snapshots.
 *
 * This function never refreshes a credential or reads credits upstream. A
 * renewable expired token stays selectable because the request path refreshes
 * it on demand; an expired read-only token does not. Pool membership and the
 * credit floor apply only while the pool is enabled, matching request routing.
 */
export function sessionAccountAvailability(input: SessionAccountAvailabilityInput): Map<string, SessionAccountAvailability> {
  const now = input.now ?? Date.now()
  const memberIds = input.memberIds ?? new Set<string>()
  const result = new Map<string, SessionAccountAvailability>()
  for (const account of input.accounts) {
    const owner = account.credentialOwner ?? (account.source === 'desktop' ? 'desktop' : 'unknown')
    const readOnly = !isRenewableCredentialOwner(owner)
    const stored = input.credits?.[account.id]
    const fresh = stored !== undefined && stored.atMs <= now && now - stored.atMs <= 10 * 60_000
    const probe = probeForModel(input.probes?.[account.id], input.modelId)
    const member: WorkBuddyPoolMember = {
      account: {
        id: account.id,
        accountName: account.accountName,
        credentialOwner: owner,
        ...account.enterprise === true ? { enterprise: true } : {},
      },
      tokenExpiresAtMs: account.tokenExpiresAtMs,
      ...fresh ? { credits: stored.credits } : {},
      ...probe === undefined ? {} : { probe },
    }
    const reset = input.resets?.get(account.id) ?? 0
    const poolMember = memberIds.has(account.id)
    const excluded = input.poolEnabled && !poolMember
      ? 'not-pool-member' as const
      : poolExclusionOf(member, now, input.poolEnabled ? input.creditFloor ?? 0 : 0)
    const reason = reset > now ? 'rate-limited' as const : excluded
    const retryAtMs = reset > now ? reset : probe?.retryAtMs
    result.set(account.id, {
      available: reason === undefined,
      ...reason === undefined ? {} : { reason },
      tokenExpiresAtMs: account.tokenExpiresAtMs,
      ...stored === undefined ? {} : { credits: stored.credits.total, creditsAtMs: stored.atMs },
      ...retryAtMs === undefined ? {} : { retryAtMs },
      poolMember,
      readOnly,
      ...readOnly ? { readOnlyReason: owner } : {},
    })
  }
  return result
}
