/**
 * Issue #390: the recovery must be wired into the real adapter pipeline.
 *
 * The unit spec proves the two helpers in isolation. This spec drives the actual
 * adapter -> pi-ai request builder -> prepareChatBody path, because deleting the
 * recovery call from `withLegacyContext.prepare` would otherwise leave every
 * isolated helper test green while production still dropped historical reasoning.
 *
 * @module dsh-connect-workbuddy/tests/issue390-reasoning-replay-wiring
 */

import { describe, expect, it } from 'vitest'
import {
  createWorkBuddyAdapter,
  HOST_FOREIGN_API,
  WORKBUDDY_GLOBAL_PROVIDER,
  WORKBUDDY_MODEL_IDENTITY,
  WORKBUDDY_PROVIDER,
} from '../src/adapter.ts'
import { WorkBuddyCatalog } from '../src/catalog.ts'
import { piAiRuntimeInfo } from '../src/pi-ai-runtime.ts'
import { prepareChatBody } from '../src/upstream.ts'

const MODEL_ID = 'hy4flash-free'

const MODEL = {
  id: MODEL_ID,
  name: 'Hy4 Flash',
  api: 'openai-completions',
  provider: WORKBUDDY_MODEL_IDENTITY,
  baseUrl: 'http://127.0.0.1:9/v1',
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 100_000,
  maxTokens: 100,
  reasoning: true,
  compat: {},
} as never

/** The host fallback shape: owned route, but no native replay signature. */
function hostFallbackTurn(): Record<string, unknown> {
  return {
    role: 'assistant',
    api: HOST_FOREIGN_API,
    provider: WORKBUDDY_GLOBAL_PROVIDER,
    model: MODEL_ID,
    content: [
      { type: 'thinking', thinking: 'the prior private thought' },
      { type: 'text', text: 'the prior answer' },
    ],
    usage: { input: 1, output: 1 },
    stopReason: 'stop',
    timestamp: 1,
  }
}

/** Capture the real pi-ai body, then apply the shim's final normalization. */
async function finalAssistantBody(dropAllThinking: boolean): Promise<Record<string, unknown>> {
  const { adapter } = createWorkBuddyAdapter({
    shim: { baseUrl: () => 'http://127.0.0.1:1', token: async () => 'shared-secret' } as never,
    store: {} as never,
    catalog: new WorkBuddyCatalog(),
    piAiGeneration: piAiRuntimeInfo().generation,
    dropAllThinking: () => dropAllThinking,
  })
  const profile = (adapter as unknown as {
    config: { profiles: () => ReadonlyMap<string, { piProvider: { streamSimple: (m: unknown, c: unknown, o: unknown) => unknown } }> }
  }).config.profiles().get(WORKBUDDY_PROVIDER)
  expect(profile).toBeDefined()

  let captured: Record<string, unknown> | undefined
  const stream = profile?.piProvider.streamSimple(MODEL, {
    messages: [
      { role: 'system', content: 'You are helpful.', timestamp: 0 },
      { role: 'user', content: [{ type: 'text', text: 'continue' }], timestamp: 0 },
      hostFallbackTurn(),
    ],
  }, {
    apiKey: 'k',
    maxTokens: 10,
    fetch: async (_url: unknown, init: { body?: unknown }) => {
      captured = JSON.parse(String(init.body)) as Record<string, unknown>
      throw new Error('captured before any network')
    },
  }) as AsyncIterable<{ type?: string }>
  for await (const _event of stream) { /* drain until the injected fetch throws */ }

  expect(captured, 'the real pi-ai request builder never ran').toBeDefined()
  const prepared = JSON.parse(prepareChatBody(JSON.stringify(captured))) as { messages: Record<string, unknown>[] }
  const assistant = prepared.messages.find(message => message['role'] === 'assistant')
  expect(assistant, 'the historical assistant turn vanished').toBeDefined()
  return assistant!
}

describe('issue #390 — the real request path replays recovered reasoning', () => {
  it('restores an unsigned host-fallback thought and mirrors it for the gateway', async () => {
    const assistant = await finalAssistantBody(false)
    expect(assistant['reasoning_content']).toBe('the prior private thought')
    expect(assistant['reasoning']).toBe('the prior private thought')
  })

  it('still honours dropAllThinking after recovery', async () => {
    const assistant = await finalAssistantBody(true)
    expect(assistant['reasoning_content']).toBeUndefined()
    expect(assistant['reasoning']).toBeUndefined()
  })
})
