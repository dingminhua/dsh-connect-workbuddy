import { describe, expect, it } from 'vitest'
import type { WorkBuddyAccountChoice } from '../src/auth.ts'
import type { WorkBuddyPoolCredits, WorkBuddyPoolProbe } from '../src/account-pool.ts'
import { sessionAccountAvailability } from '../src/session-account-availability.ts'

const NOW = 1_800_000_000_000
const A = 'a'.repeat(24)
const B = 'b'.repeat(24)

function account(id: string, overrides: Partial<WorkBuddyAccountChoice> = {}): WorkBuddyAccountChoice {
  return {
    id,
    accountName: id === A ? '账号A' : '账号B',
    domain: 'www.codebuddy.cn',
    source: 'dsh',
    credentialOwner: 'plugin',
    tokenExpiresAtMs: NOW + 86_400_000,
    filePath: '/tmp/fixture.info',
    selected: false,
    ...overrides,
  }
}

function credits(total: number): WorkBuddyPoolCredits {
  return { total, expiringSoon: 0, packages: [] }
}

function probe(overrides: Partial<WorkBuddyPoolProbe> = {}): WorkBuddyPoolProbe {
  return { outcome: 'rate-limited', atMs: NOW, retryAtMs: NOW + 60_000, message: '{"code":6004}', ...overrides }
}

describe('session account availability snapshots', () => {
  it('keeps an eligible pool member available and projects expiry, credits and membership', () => {
    const rows = sessionAccountAvailability({
      accounts: [account(A)],
      memberIds: new Set([A]),
      credits: { [A]: { atMs: NOW, credits: credits(42) } },
      poolEnabled: true,
      creditFloor: 10,
      now: NOW,
    })
    expect(rows.get(A)).toMatchObject({
      available: true,
      tokenExpiresAtMs: NOW + 86_400_000,
      credits: 42,
      creditsAtMs: NOW,
      poolMember: true,
      readOnly: false,
    })
  })

  it('disables a non-member only while the pool is enabled', () => {
    const input = { accounts: [account(A)], memberIds: new Set<string>(), now: NOW }
    expect(sessionAccountAvailability({ ...input, poolEnabled: true }).get(A)).toMatchObject({
      available: false,
      reason: 'not-pool-member',
      poolMember: false,
    })
    expect(sessionAccountAvailability({ ...input, poolEnabled: false }).get(A)).toMatchObject({ available: true })
  })

  it('disables an expired read-only credential and names its owner', () => {
    const rows = sessionAccountAvailability({
      accounts: [account(A, { source: 'desktop', credentialOwner: 'desktop', tokenExpiresAtMs: NOW - 1 })],
      poolEnabled: false,
      now: NOW,
    })
    expect(rows.get(A)).toMatchObject({
      available: false,
      reason: 'credential-expired',
      readOnly: true,
      readOnlyReason: 'desktop',
    })
  })

  it('keeps an expired renewable credential selectable for on-demand refresh', () => {
    const rows = sessionAccountAvailability({
      accounts: [account(A, { tokenExpiresAtMs: NOW - 1 })],
      poolEnabled: false,
      now: NOW,
    })
    expect(rows.get(A)).toMatchObject({ available: true, readOnly: false })
  })

  it('projects the credit floor and cooldown as unavailable reasons', () => {
    const rows = sessionAccountAvailability({
      accounts: [account(A), account(B)],
      memberIds: new Set([A, B]),
      credits: { [A]: { atMs: NOW, credits: credits(5) } },
      probes: { [B]: probe() },
      poolEnabled: true,
      creditFloor: 10,
      now: NOW,
    })
    expect(rows.get(A)).toMatchObject({ available: false, reason: 'below-credit-floor', credits: 5 })
    expect(rows.get(B)).toMatchObject({ available: false, reason: 'rate-limited', retryAtMs: NOW + 60_000 })
  })

  it('honours a model-specific cascade reset', () => {
    const rows = sessionAccountAvailability({
      accounts: [account(A)],
      memberIds: new Set([A]),
      resets: new Map([[A, NOW + 120_000]]),
      poolEnabled: true,
      modelId: 'target-model',
      now: NOW,
    })
    expect(rows.get(A)).toMatchObject({ available: false, reason: 'rate-limited', retryAtMs: NOW + 120_000 })
  })

  it('does not apply a confirmed 6004 measured on another model', () => {
    const input = {
      accounts: [account(A)],
      memberIds: new Set([A]),
      probes: { [A]: probe({ modelId: 'other-model' }) },
      poolEnabled: true,
      now: NOW,
    }
    expect(sessionAccountAvailability({ ...input, modelId: 'target-model' }).get(A)).toMatchObject({ available: true })
    expect(sessionAccountAvailability({ ...input, modelId: 'other-model' }).get(A)).toMatchObject({
      available: false,
      reason: 'rate-limited',
    })
  })
})
