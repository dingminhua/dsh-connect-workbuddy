/**
 * ISSUE #379 — a saved catalog can retain a model id the upstream has retired.
 * `11102 service info not found` is answered for EVERY account, so it must be
 * classified as a MODEL fact: no account exclusion, no failover, no cooldown.
 * Otherwise a probe batch marks all accounts `failed` and the card says
 * "no available account" for a dead model id.
 */
import { describe, expect, it } from 'vitest'
import { classifyUpstreamError } from '../src/upstream.ts'
import { outcomeOfFailure } from '../src/probe.ts'
import { exclusionOf } from '../src/account-pool.ts'

const RETIRED = JSON.stringify({
  code: 11102,
  msg: 'model [hy3-x] service info not found',
  retry_policy: { retry: false },
})

describe('retired model id (11102) does not bench accounts (#379)', () => {
  it('classifies by business code before the plain 400 fallback', () => {
    expect(classifyUpstreamError(400, RETIRED)).toBe('model_not_found')
  })

  it('maps to a probe outcome that is distinct from a failed account', () => {
    expect(outcomeOfFailure(400, RETIRED)).toBe('model-not-found')
  })

  it('does NOT exclude the account — every account gets it for that model', () => {
    const probe = {
      modelId: 'hy3-x',
      outcome: 'model-not-found' as const,
      atMs: Date.now(),
      status: 400,
      message: RETIRED,
    }
    expect(exclusionOf(probe, Date.now())).toBeUndefined()
  })

  it('still treats a real 404 route miss as account-relevant not-found', () => {
    // The new code must not swallow the existing `not_found` classification.
    expect(classifyUpstreamError(404, '{"code":0,"msg":"no such route"}')).toBe('not_found')
  })
})
