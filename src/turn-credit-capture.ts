/** Carry settled credits and local cooldowns back to the owning model stream. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import type { AccountSession } from './session-accounts.ts'

export const WORKBUDDY_CREDIT_HEADER = 'x-dsh-workbuddy-credit-request'

interface Capture {
  readonly sessionId?: string
  readonly session?: AccountSession
  readonly purpose?: string
  readonly id: string
  credits?: number
  cooldownMs?: number
  /** Late settlement from the billing records when the stream reported 0 (#435). */
  settle?: Promise<number | undefined>
}

const current = new AsyncLocalStorage<Capture>()
const pending = new Map<string, Capture>()

/** No session identifier crosses HTTP: only a live, local correlation can resolve it. */
export function accountSessionId(id: string | string[] | undefined): string | undefined {
  return typeof id === 'string' ? pending.get(id)?.sessionId : undefined
}

/** The exact session captured by the adapter for this live request (#570). */
export function accountSession(id: string | string[] | undefined): AccountSession | undefined {
  return typeof id === 'string' ? pending.get(id)?.session : undefined
}

/** Host request purpose (for example DSH auto-review) captured for this live request. */
export function accountPurpose(id: string | string[] | undefined): string | undefined {
  return typeof id === 'string' ? pending.get(id)?.purpose : undefined
}

/** Only the authenticated local shim receives this process-local correlation ID. */
export function workBuddyCreditRequestId(): string | undefined {
  return current.getStore()?.id
}

/**
 * Attach a late settlement promise to the live capture (#435): used when the
 * upstream stream reported `credit = 0` and the real charge is looked up in
 * the billing records. The usage wrapper awaits it before publishing usage.
 */
export function attachWorkBuddyCreditSettlement(id: string | string[] | undefined, settle: Promise<number | undefined>): void {
  const capture = typeof id === 'string' ? pending.get(id) : undefined
  if (capture !== undefined && capture.settle === undefined) capture.settle = settle
}

/** Accept a charge only while the request that owns the correlation ID is live. */
export function recordWorkBuddyCredit(id: string | string[] | undefined, credit: number): void {
  const capture = typeof id === 'string' ? pending.get(id) : undefined
  if (capture === undefined || !Number.isFinite(credit) || credit < 0) return
  const total = (capture.credits ?? 0) + credit
  if (Number.isFinite(total)) capture.credits = total
}

/** pi-ai 1.1/1.3 do not expose the HTTP response to the host adapter. Keep the
 * exact local Retry-After on this request, never inferred from localized text. */
export function recordWorkBuddyCooldown(id: string | string[] | undefined, delayMs: number): void {
  const capture = typeof id === 'string' ? pending.get(id) : undefined
  if (capture) capture.cooldownMs = delayMs
}

function withCooldown(chunk: StreamChunk, delayMs: number | undefined): StreamChunk {
  if (delayMs === undefined || chunk.type !== 'finish' || chunk.reason.kind !== 'error') return chunk
  const { failure } = chunk.reason
  if (failure.code !== 'RATE_LIMIT' || !failure.message.includes('[wb-cn-cooldown]')) return chunk
  return { ...chunk, reason: { ...chunk.reason, failure: {
    ...failure,
    status: failure.status ?? 429,
    providerRetryAfterMs: failure.providerRetryAfterMs ?? delayMs,
  } } }
}

/**
 * Include WorkBuddy accounting in the normal message usage. A null amount
 * records a WorkBuddy call with no reported charge. Hold usage until finish or
 * EOF so the shim has consumed the settlement frame.
 */
export async function* captureWorkBuddyCredits(
  stream: () => AsyncIterable<StreamChunk>,
  accountUsage = true,
  sessionId?: string,
  session?: AccountSession,
  purpose?: string,
): AsyncIterable<StreamChunk> {
  const capture: Capture = {
    id: randomUUID(),
    ...sessionId ? { sessionId } : {},
    ...session ? { session } : {},
    ...purpose === undefined ? {} : { purpose },
  }
  const iterator = current.run(capture, () => stream()[Symbol.asyncIterator]())
  pending.set(capture.id, capture)
  let done = false
  let usage: Extract<StreamChunk, { type: 'usage' }> | undefined
  try {
    for (;;) {
      const result = await current.run(capture, () => iterator.next())
      done = result.done === true
      if (done || result.value.type === 'finish') {
        if (usage !== undefined) {
          // #435: when the upstream explicitly reported 0, wait for the billing
          // lookup attached by the shim before publishing the usage figure.
          if (capture.credits === 0 && capture.settle !== undefined) {
            const settled = await capture.settle.catch(() => undefined)
            if (settled !== undefined && settled > 0) capture.credits = settled
          }
          const accountedUsage = { ...usage.usage, workbuddyCredits: capture.credits ?? null }
          yield { ...usage, usage: accountedUsage }
          usage = undefined
        }
        if (done) break
      }
      if (accountUsage && result.value.type === 'usage') usage = result.value
      else yield withCooldown(result.value, capture.cooldownMs)
    }
  } finally {
    pending.delete(capture.id)
    if (!done) await current.run(capture, () => iterator.return?.())
  }
}
