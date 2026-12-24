import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { registerCascadeWait } from '../src/cascade-wait.ts'

const route = { provider: 'workbuddy', model: 'model-a' }
const limit = {
  code: 'RATE_LIMIT', message: '429 [wb-cn-cooldown] private-detail', providerRetryAfterMs: 300_000,
}

function fixtureAgent() {
  const append = vi.fn<(type: string, data: Record<string, unknown>) => void>()
  return {
    session: { append, requestHeader: () => ({ config: route }) },
    model: { current: vi.fn(() => route) },
  }
}

let ctx: Context
afterEach(async () => {
  await ctx.fiber.dispose()
  vi.useRealTimers()
})

// Use the real Cordis waterfall so a missing prepend flag can actually fail this test.
function mount(event: 'agent/request-error' | 'agent/request-finish') {
  vi.useFakeTimers()
  ctx = new Context()
  const host = ctx as unknown as {
    on(name: string, handler: () => Promise<unknown>): void
    waterfall(name: string, payload: unknown, next: () => Promise<undefined>): Promise<unknown>
  }
  const downstream = vi.fn(async () => ({ kind: 'retry' }))
  host.on(event, downstream)
  const enabled = vi.fn(() => true)
  registerCascadeWait(ctx, enabled)
  const turn = new AbortController()
  const agent = fixtureAgent()
  const payload = { agent, turn: 2, step: 3, signal: turn.signal, provider: route.provider, failure: limit }
  const fire = (patch: Record<string, unknown> = {}) => {
    if (event === 'agent/request-error') return host.waterfall(event, { ...payload, ...patch }, async () => undefined)
    const { provider, failure, ...rest } = { ...payload, ...patch }
    return host.waterfall(event, { config: { ...route, provider }, reason: { kind: 'error', failure }, ...rest }, async () => undefined)
  }
  return { enabled, turn, agent, append: agent.session.append, downstream, fire }
}

it('ignores successful attempts and never replays marked aborted ones', async () => {
  const { fire, append, downstream } = mount('agent/request-finish')
  await expect(fire({ reason: { kind: 'stop' } })).resolves.toEqual({ kind: 'retry' })
  await expect(fire({ reason: { kind: 'aborted', failure: limit } })).resolves.toBeUndefined()
  expect(downstream).toHaveBeenCalledTimes(1)
  expect(append).not.toHaveBeenCalled()
})

describe.each(['agent/request-error', 'agent/request-finish'] as const)('CN pool recovery via %s', event => {
  const mountEvent = () => mount(event)
  it('leaves unrelated errors to the host, including ordinary 429s and other regions', async () => {
    const { fire, downstream, append } = mountEvent()
    for (const patch of [
      { provider: 'workbuddy-global' },
      { provider: 'other' },
      { failure: { ...limit, message: '429 please retry' } },
      { failure: { ...limit, code: 'SERVER_ERROR' } },
    ]) {
      const result = fire(patch)
      expect(append).not.toHaveBeenCalled()
      await expect(result).resolves.toEqual({ kind: 'retry' })
    }
    expect(downstream).toHaveBeenCalledTimes(4)
  })

  it('owns marked errors even when disabled, aborted or outside the five-hour budget', async () => {
    const { fire, enabled, turn, downstream, append } = mountEvent()
    enabled.mockReturnValue(false)
    await expect(fire()).resolves.toBeUndefined()
    enabled.mockReturnValue(true)
    for (const providerRetryAfterMs of [undefined, NaN, Infinity, -1, 0, 18_000_001]) {
      await expect(fire({ failure: { ...limit, providerRetryAfterMs } })).resolves.toBeUndefined()
    }
    turn.abort()
    await expect(fire()).resolves.toBeUndefined()
    expect(append).not.toHaveBeenCalled()
    expect(downstream).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('publishes one sanitized countdown then starts the same retry, never early', async () => {
    const { fire, append, downstream } = mountEvent()
    const result = fire()
    const scheduled = { retryId: expect.any(String), turn: 2, step: 3, retry: 1 }
    expect(append).toHaveBeenCalledWith('llm/retry', {
      ...scheduled, mode: 'normal', policyKey: expect.any(String), provider: route.provider,
      maxRetries: 1, delayMs: 300_000, failure: expect.objectContaining({ code: limit.code }),
    })
    expect(JSON.stringify(append.mock.calls)).not.toContain('private-detail')
    await vi.advanceTimersByTimeAsync(299_999)
    expect(append).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await expect(result).resolves.toEqual({ kind: 'retry' })
    expect(append).toHaveBeenCalledTimes(2)
    expect(append).toHaveBeenLastCalledWith('llm/retry-started', {
      ...scheduled, retryId: append.mock.calls[0]![1].retryId,
    })
    expect(downstream).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('permits exactly five hours and only one wait per agent, turn and step', async () => {
    const { fire, append, downstream } = mountEvent()
    const result = fire({ failure: { ...limit, providerRetryAfterMs: 18_000_000 } })
    const duplicate = fire()
    expect(append).toHaveBeenCalledTimes(1)
    await expect(duplicate).resolves.toBeUndefined()
    vi.advanceTimersByTime(18_000_000)
    await expect(result).resolves.toEqual({ kind: 'retry' })
    await expect(fire()).resolves.toBeUndefined()
    expect(append).toHaveBeenCalledTimes(2)
    for (const patch of [{ agent: fixtureAgent() }, { step: 4 }, { turn: 3, step: 4 }]) {
      const next = fire(patch)
      vi.advanceTimersByTime(300_000)
      await expect(next).resolves.toEqual({ kind: 'retry' })
    }
    expect(downstream).not.toHaveBeenCalled()
  })

  it('keeps concurrent turns isolated when one agent stops', async () => {
    const { fire, turn, append } = mountEvent()
    const other = fixtureAgent()
    const first = fire()
    const second = fire({ agent: other, signal: new AbortController().signal })
    turn.abort()
    vi.advanceTimersByTime(300_000)
    await expect(first).resolves.toBeUndefined()
    await expect(second).resolves.toEqual({ kind: 'retry' })
    expect(append).toHaveBeenCalledTimes(1)
    expect(other.session.append).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('fails closed if the host cannot guarantee cancellation or model identity', async () => {
    const { fire, agent, append, downstream } = mountEvent()
    await expect(fire({ signal: undefined })).resolves.toBeUndefined()
    await expect(fire({ agent: { session: agent.session } })).resolves.toBeUndefined()
    expect(append).not.toHaveBeenCalled()
    expect(downstream).not.toHaveBeenCalled()
  })

  it.each(['stop', 'unload', 'disable', 'switch model', 'switch provider'])('cancels on %s', async reason => {
    const { fire, turn, enabled, agent, append, downstream } = mountEvent()
    const result = fire()
    if (reason === 'stop') turn.abort()
    if (reason === 'unload') await ctx.fiber.dispose()
    if (reason === 'disable') enabled.mockReturnValue(false)
    if (reason === 'switch model') agent.model.current.mockReturnValue({ ...route, model: 'model-b' })
    if (reason === 'switch provider') agent.model.current.mockReturnValue({ ...route, provider: 'other' })
    if (reason !== 'stop' && reason !== 'unload') vi.advanceTimersByTime(1000)
    expect(vi.getTimerCount()).toBe(0)
    await expect(result).resolves.toBeUndefined()
    expect(append).toHaveBeenCalledTimes(1)
    expect(downstream).not.toHaveBeenCalled()
  })

  it('checks the failed request against pending model selection before scheduling and at expiry', async () => {
    const { fire, agent, append } = mountEvent()
    const switched = { ...route, model: 'model-b' }
    agent.model.current.mockReturnValue(switched)
    await expect(fire()).resolves.toBeUndefined()
    expect(append).not.toHaveBeenCalled()
    agent.model.current.mockReturnValue(route)
    const result = fire({ step: 4, failure: { ...limit, providerRetryAfterMs: 10 } })
    agent.model.current.mockReturnValue(switched)
    vi.advanceTimersByTime(10)
    await expect(result).resolves.toBeUndefined()
    expect(append).toHaveBeenCalledTimes(1)
  })

  it.each(['llm/retry', 'llm/retry-started'])('never retries if %s cannot be written', async event => {
    const { fire, append, downstream } = mountEvent()
    append.mockImplementation(type => {
      if (type === event) throw new Error('session unavailable')
    })
    const result = fire()
    vi.advanceTimersByTime(300_000)
    await expect(result).resolves.toBeUndefined()
    expect(downstream).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })
})
