import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WorkBuddyCredential } from '../src/auth.ts'
import {
  REQUEST_USAGE_CLAIM_LIMIT,
  RequestUsageClaims,
  addSettledTurnCredit,
  lookupRequestUsageCredit,
} from '../src/request-usage.ts'
import { parseRequestUsageTime, requestUsageDayStamp } from '../src/request-usage-time.ts'
import { WorkBuddyUpstreamClient } from '../src/upstream.ts'
import type { WorkBuddyRequestUsageRecord } from '../src/upstream.ts'

const credential: WorkBuddyCredential = {
  accessToken: 'at-fixture',
  refreshToken: 'rt-fixture',
  expiresAtMs: Date.now() + 60_000,
  domain: 'www.workbuddy.ai',
  uid: 'fixture',
  source: 'desktop',
  filePath: '/tmp/auth.info',
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

/** Populate the production message-id -> conversation-request-id map. */
async function chatIds(): Promise<{ responseId: string, requestId: string }> {
  const seen: Record<string, string> = {}
  vi.stubGlobal('fetch', async (_url: string, init: { headers: Record<string, string> }) => {
    Object.assign(seen, init.headers)
    return new Response('data: [DONE]\n\n', { status: 200 })
  })
  await new WorkBuddyUpstreamClient().chatStream(credential, '{}')
  const responseId = seen['X-Conversation-Message-ID']
  const requestId = seen['X-Conversation-Request-ID']
  if (responseId === undefined || requestId === undefined) throw new Error('fixture chat ids missing')
  return { responseId, requestId }
}

function row(requestId: string, credit: number, atMs = Date.now()): WorkBuddyRequestUsageRecord {
  return { requestId, model: 'gpt-6.3-astra', credit, atMs }
}

describe('exact request-usage credit lookup (#435)', () => {
  it('never queries billing for CN, even when a response id is supplied', async () => {
    const ids = await chatIds()
    const read = vi.fn(async () => [row('other-request', 9.99)])
    const result = await lookupRequestUsageCredit({
      client: { fetchRequestUsage: read },
      claims: new RequestUsageClaims(),
      credential: { ...credential, domain: 'www.codebuddy.cn' },
      region: 'cn',
      modelId: 'gpt-6.3-astra',
      startedAtMs: Date.now(),
      responseId: ids.responseId,
    })
    expect(result).toBeUndefined()
    expect(read).not.toHaveBeenCalled()
  })

  it('does not guess when the message id has no exact conversation-request mapping', async () => {
    const read = vi.fn(async () => [row('other-request', 9.99)])
    const result = await lookupRequestUsageCredit({
      client: { fetchRequestUsage: read },
      claims: new RequestUsageClaims(),
      credential,
      region: 'global',
      modelId: 'gpt-6.3-astra',
      startedAtMs: Date.now(),
      responseId: 'unknown-message',
    })
    expect(result).toBeUndefined()
    expect(read).not.toHaveBeenCalled()
  })

  it('returns and claims only the exact request id, then refuses a second attribution', async () => {
    const ids = await chatIds()
    const claims = new RequestUsageClaims()
    const read = vi.fn(async () => [row('other-request', 9.99), row(ids.requestId, 6.67)])
    const options = {
      client: { fetchRequestUsage: read },
      claims,
      credential,
      region: 'global' as const,
      modelId: 'gpt-6.3-astra',
      startedAtMs: Date.now(),
      responseId: ids.responseId,
    }
    expect(await lookupRequestUsageCredit(options)).toBe(6.67)
    expect(claims.has(ids.requestId)).toBe(true)
    expect(await lookupRequestUsageCredit(options)).toBeUndefined()
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('never falls back to a nearby same-model row and caps reads at four', async () => {
    const ids = await chatIds()
    vi.useFakeTimers()
    const read = vi.fn(async () => [row('other-request', 9.99)])
    const pending = lookupRequestUsageCredit({
      client: { fetchRequestUsage: read },
      claims: new RequestUsageClaims(),
      credential,
      region: 'global',
      modelId: 'gpt-6.3-astra',
      startedAtMs: Date.now(),
      responseId: ids.responseId,
    })
    await vi.runAllTimersAsync()
    expect(await pending).toBeUndefined()
    expect(read).toHaveBeenCalledTimes(4)
  })

  it('enforces the total deadline even when the billing adapter ignores its signal', async () => {
    const ids = await chatIds()
    vi.useFakeTimers()
    const read = vi.fn(() => new Promise<WorkBuddyRequestUsageRecord[]>(() => {}))
    const pending = lookupRequestUsageCredit({
      client: { fetchRequestUsage: read },
      claims: new RequestUsageClaims(),
      credential,
      region: 'global',
      modelId: 'gpt-6.3-astra',
      startedAtMs: Date.now(),
      responseId: ids.responseId,
    })
    await vi.advanceTimersByTimeAsync(8_000)
    expect(await pending).toBeUndefined()
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('cancels an in-flight lookup with the owning client request', async () => {
    const ids = await chatIds()
    const controller = new AbortController()
    const read = vi.fn(() => new Promise<WorkBuddyRequestUsageRecord[]>(() => {}))
    const pending = lookupRequestUsageCredit({
      client: { fetchRequestUsage: read },
      claims: new RequestUsageClaims(),
      credential,
      region: 'global',
      modelId: 'gpt-6.3-astra',
      startedAtMs: Date.now(),
      responseId: ids.responseId,
      signal: controller.signal,
    })
    controller.abort()
    expect(await pending).toBeUndefined()
    expect(read).toHaveBeenCalledTimes(1)
  })
})

describe('request-usage attribution helpers', () => {
  it('bounds the shared claim map and evicts the oldest id', () => {
    const claims = new RequestUsageClaims(2)
    expect(claims.claim('a')).toBe(true)
    expect(claims.claim('b')).toBe(true)
    expect(claims.claim('c')).toBe(true)
    expect(claims.size).toBe(2)
    expect(claims.has('a')).toBe(false)
    expect(claims.has('b')).toBe(true)
    expect(claims.has('c')).toBe(true)
    expect(claims.claim('b')).toBe(false)
    expect(REQUEST_USAGE_CLAIM_LIMIT).toBeGreaterThan(2)
  })

  it('adds a late settlement to both total and last without counting non-positive values', () => {
    const summary: { total: number, last?: number } = { total: 0 }
    addSettledTurnCredit(summary, 0)
    addSettledTurnCredit(summary, -1)
    expect(summary).toEqual({ total: 0 })
    addSettledTurnCredit(summary, 1.92)
    expect(summary).toEqual({ total: 1.92, last: 1.92 })
  })

  it('formats and parses the API wall clock in Asia/Shanghai regardless of host timezone', () => {
    const instant = Date.parse('2026-12-27T04:30:00.000Z')
    expect(requestUsageDayStamp(instant, false)).toBe('2026-12-27 00:00:00')
    expect(requestUsageDayStamp(instant, true)).toBe('2026-12-27 23:59:59')
    expect(parseRequestUsageTime('2026-12-27 12:30:00')).toBe(instant)
    expect(parseRequestUsageTime('2026-02-30 12:30:00')).toBeNaN()
  })

  it('parses upstream requestTime with the same Asia/Shanghai contract', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({
      code: 0,
      data: { data: [{
        requestId: 'request-fixture',
        model: 'gpt-6.3-astra',
        credit: 1.92,
        requestTime: '2026-12-27 12:30:00',
      }] },
    }), { status: 200 }))
    const rows = await new WorkBuddyUpstreamClient().fetchRequestUsage(credential, {
      startTime: '2026-12-27 00:00:00',
      endTime: '2026-12-27 23:59:59',
    })
    expect(rows).toEqual([{
      requestId: 'request-fixture',
      model: 'gpt-6.3-astra',
      credit: 1.92,
      atMs: Date.parse('2026-12-27T04:30:00.000Z'),
    }])
  })
})
