import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { LlmFailure } from '@deepseek-ai/dsh-llm'

const MAX_WAIT_MS = 5 * 60 * 60 * 1000

// The optional agent and session packages are not peers. Describe only the
// public request waterfalls and native retry events used at this seam.
interface Route { provider: string, model: string }
interface RequestError {
  agent: {
    model: { current(): Route | undefined }
    session: {
      requestHeader(): { config: Route } | undefined
      append(type: 'llm/retry' | 'llm/retry-started', data: object): unknown
    }
  }
  turn: number
  step: number
  provider: string
  failure: LlmFailure
  signal: AbortSignal
}
type Decision = Promise<{ kind: 'retry' } | undefined>
interface RequestFinish extends Omit<RequestError, 'provider' | 'failure'> {
  config: Route
  reason: { kind: string, failure?: LlmFailure }
}
interface RequestHooks {
  on(name: 'agent/request-error', listener: (payload: RequestError, next: () => Decision) => Decision,
    options: { prepend: true }): () => boolean
  on(name: 'agent/request-finish', listener: (payload: RequestFinish, next: () => Decision) => Decision,
    options: { prepend: true }): () => boolean
}

// One deadline timer, not a series of relative sleeps: preference checks must
// neither extend the deadline nor shorten it if the wall clock jumps.
function wait(delayMs: number, signal: AbortSignal, stillWanted: () => boolean): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise(resolve => {
    const deadline = setTimeout(() => finish(true), delayMs)
    const check = setInterval(() => { if (!stillWanted()) cancel() }, 1000)
    const cancel = () => finish(false)
    function finish(elapsed: boolean) {
      clearTimeout(deadline)
      clearInterval(check)
      signal.removeEventListener('abort', cancel)
      resolve(elapsed)
    }
    signal.addEventListener('abort', cancel, { once: true })
  })
}

/** Wait inside the failed step, never by submitting a new user message. */
export function registerCascadeWait(ctx: Context, enabled: () => boolean): void {
  const lifetime = new AbortController()
  // One running step per agent. A retry re-enters the same step; keep its
  // identity even after wake-up, without retaining completed agents.
  const attempted = new WeakMap<RequestError['agent'], string>()
  const hooks = ctx as unknown as RequestHooks
  async function recover(payload: RequestError, next: () => Decision, aborted = false): Decision {
    const { agent, provider, failure, turn, step } = payload
    if (provider !== 'workbuddy' || failure.code !== 'RATE_LIMIT' || !failure.message.includes('[wb-cn-cooldown]')) {
      return next()
    }

    // Own this marker even when waiting is off: next() could hand a short
    // cooldown (or an always policy) to generic automatic retry.
    if (aborted) return
    const delay = failure.providerRetryAfterMs
    const key = `${turn}:${step}`
    if (delay === undefined || !Number.isFinite(delay) || delay <= 0 || delay > MAX_WAIT_MS) return
    if (!payload.signal || attempted.get(agent) === key) return
    const signal = AbortSignal.any([payload.signal, lifetime.signal])
    if (signal.aborted) return
    try {
      // Retrying always uses the original header. model.current() instead
      // exposes the pending choice, including changes while the call was in flight.
      const route = agent.session.requestHeader()?.config
      if (route?.provider !== provider || !route.model) return
      const stillWanted = () => {
        try {
          if (signal.aborted || !enabled()) return false
          const selected = agent.model.current()
          return selected?.provider === provider && selected.model === route.model
        } catch {
          return false // The session or its settings may have been torn down.
        }
      }
      if (!stillWanted()) return
      attempted.set(agent, key)
      const delayMs = Math.ceil(delay)
      const retry = { retryId: randomUUID(), turn, step, retry: 1 }
      // The event is durable: never copy an upstream message or identifier.
      agent.session.append('llm/retry', {
        ...retry, provider, mode: 'normal', policyKey: retry.retryId, maxRetries: 1, delayMs,
        failure: { code: failure.code, message: 'WorkBuddy 国内账号池冷却中，到期后将重试一次。' },
      })
      if (!await wait(delayMs, signal, stillWanted) || !stillWanted()) return
      agent.session.append('llm/retry-started', retry)
      return { kind: 'retry' }
    } catch {
      // A missing host capability or rejected event must not start a hidden
      // billable retry. Leave the original failure terminal.
      return
    }
  }

  // DSH 0.4 replaces request-error with request-finish. Use the options form
  // on both: newer Cordis no longer treats a boolean as a prepend flag.
  const offError = hooks.on('agent/request-error', (payload, next) => recover(payload, next), { prepend: true })
  const offFinish = hooks.on('agent/request-finish', ({ config, reason, ...rest }, next) => {
    if ((reason.kind !== 'error' && reason.kind !== 'aborted') || !reason.failure) return next()
    return recover({ ...rest, provider: config.provider, failure: reason.failure }, next, reason.kind === 'aborted')
  }, { prepend: true })
  ctx.effect(() => () => {
    offError()
    offFinish()
    lifetime.abort()
  })
}
