import { afterEach, expect, it } from 'vitest'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { createWorkBuddyAdapter, WORKBUDDY_PROVIDER } from '../src/adapter.ts'
import type { WorkBuddyCredential, WorkBuddyCredentialStore } from '../src/auth.ts'
import { WorkBuddyCatalog } from '../src/catalog.ts'
import { createWorkBuddyShim } from '../src/shim.ts'
import type { WorkBuddyShim } from '../src/shim.ts'
import { accountSession, captureWorkBuddyCredits, recordWorkBuddyCooldown, workBuddyCreditRequestId } from '../src/turn-credit-capture.ts'

let shim: WorkBuddyShim | undefined
afterEach(async () => {
  await shim?.close()
  shim = undefined
})

const credential: WorkBuddyCredential = {
  accessToken: 'access',
  refreshToken: 'refresh',
  expiresAtMs: Date.now() + 60_000,
  domain: 'www.codebuddy.cn',
  uid: 'fixture',
  source: 'desktop',
  filePath: 'fixture-auth.info',
}
const store = { resolve: async () => credential } as WorkBuddyCredentialStore
const model = 'deepseek-v4.1-flash'

function answer(credit: number | undefined): Response {
  const base = { id: 'synthetic', object: 'chat.completion.chunk', created: 0, model }
  const tokens = { prompt_tokens: 20, completion_tokens: 3, total_tokens: 23 }
  const settlement = credit === undefined ? tokens : { ...tokens, credit }
  const frames = [
    { ...base, choices: [{ index: 0, delta: { content: 'Hello' }, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    { ...base, choices: [], usage: tokens },
    { ...base, choices: [], usage: settlement },
    { ...base, choices: [], usage: settlement },
  ]
  return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  })
}

async function collect(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

it('recovers only missing local cooldown facts, scoped to the originating stream', async () => {
  const bothStarted = Promise.withResolvers<void>()
  let count = 0
  const run = (ms: number, message = '[wb-cn-cooldown]', native = {}) => collect(captureWorkBuddyCredits(async function* () {
    const id = workBuddyCreditRequestId()
    recordWorkBuddyCooldown(id, ms)
    if (++count === 2) bothStarted.resolve()
    await bothStarted.promise
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message, ...native } } }
  }, false))
  const [a, b] = await Promise.all([run(300_000), run(600_000)])
  for (const [events, delay] of [[a, 300_000], [b, 600_000]] as const) {
    expect(events[0]).toMatchObject({ reason: { failure: { status: 429, providerRetryAfterMs: delay } } })
  }
  const other = await run(30_000, 'model busy')
  expect(other[0]).not.toHaveProperty('reason.failure.providerRetryAfterMs')
  expect(other[0]).not.toHaveProperty('reason.failure.status')
  const native = await run(30_000, undefined, { status: 429, providerRetryAfterMs: 120_000 })
  expect(native[0]).toHaveProperty('reason.failure.providerRetryAfterMs', 120_000)
})

it('returns settled credits to the originating model request when two streams overlap', async () => {
  const catalog = new WorkBuddyCatalog()
  catalog.set([{ id: model, name: 'Fixture model', contextWindow: 100_000, maxTokens: 2048 }])
  let arrivals = 0
  const bothArrived = Promise.withResolvers<void>()
  shim = createWorkBuddyShim({
    catalog,
    store,
    client: {
      async chatStream(_account, body) {
        const charge = body.includes('"first"') ? 0.72 : 0
        if (++arrivals === 2) bothArrived.resolve()
        await bothArrived.promise
        return { ok: true, response: answer(charge) }
      },
    },
  })
  await shim.ready
  const { adapter } = createWorkBuddyAdapter({ shim, catalog, store })
  const first = await adapter.prepareCall(WORKBUDDY_PROVIDER, model)
  const request = (text: string): GenerateOptions => ({
    provider: WORKBUDDY_PROVIDER,
    model,
    sessionId: 'synthetic-session' as NonNullable<GenerateOptions['sessionId']>,
    messages: [{ role: 'user', content: [{ type: 'text', text }] }],
  })
  const [a, b] = await Promise.all([collect(first.stream(request('first'))), collect(adapter.stream(request('second')))])
  expect(arrivals, JSON.stringify([a, b])).toBe(2)
  expect(a.find(chunk => chunk.type === 'usage')?.usage, JSON.stringify(a)).toMatchObject({
    inputTokens: 20, outputTokens: 3, workbuddyCredits: 0.72,
  })
  expect(b.find(chunk => chunk.type === 'usage')?.usage).toMatchObject({ workbuddyCredits: 0 })
})

it('replaces an explicit zero with the billing-record charge when the lookup finds it (#435)', async () => {
  const catalog = new WorkBuddyCatalog()
  catalog.set([{ id: model, name: 'Fixture model', contextWindow: 100_000, maxTokens: 2048 }])
  const seen: Array<{ modelId: string; startedAtMs: number }> = []
  shim = createWorkBuddyShim({
    catalog,
    store,
    client: { chatStream: async () => ({ ok: true, response: answer(0) }) },
    lookupRequestCredit: async (_credential, modelId, startedAtMs) => {
      seen.push({ modelId, startedAtMs })
      await new Promise(resolve => setTimeout(resolve, 30))
      return 6.67
    },
  })
  await shim.ready
  const { adapter } = createWorkBuddyAdapter({ shim, catalog, store })
  const request: GenerateOptions = {
    provider: WORKBUDDY_PROVIDER,
    model,
    sessionId: 'synthetic-session' as NonNullable<GenerateOptions['sessionId']>,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
  }
  const chunks = await collect(adapter.stream(request))
  expect(seen).toHaveLength(1)
  expect(seen[0]?.modelId).toBe(model)
  expect(chunks.find(chunk => chunk.type === 'usage')?.usage).toMatchObject({ workbuddyCredits: 6.67 })
})

it('keeps the explicit zero when no billing record matches (#435)', async () => {
  const catalog = new WorkBuddyCatalog()
  catalog.set([{ id: model, name: 'Fixture model', contextWindow: 100_000, maxTokens: 2048 }])
  shim = createWorkBuddyShim({
    catalog,
    store,
    client: { chatStream: async () => ({ ok: true, response: answer(0) }) },
    lookupRequestCredit: async () => undefined,
  })
  await shim.ready
  const { adapter } = createWorkBuddyAdapter({ shim, catalog, store })
  const request: GenerateOptions = {
    provider: WORKBUDDY_PROVIDER,
    model,
    sessionId: 'synthetic-session' as NonNullable<GenerateOptions['sessionId']>,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
  }
  const chunks = await collect(adapter.stream(request))
  expect(chunks.find(chunk => chunk.type === 'usage')?.usage).toMatchObject({ workbuddyCredits: 0 })
})

it('distinguishes an unreported charge from a request with no chat session', async () => {
  const catalog = new WorkBuddyCatalog()
  shim = createWorkBuddyShim({
    catalog,
    store,
    client: { chatStream: async () => ({ ok: true, response: answer(undefined) }) },
  })
  await shim.ready
  const { adapter } = createWorkBuddyAdapter({ shim, catalog, store })
  const request: GenerateOptions = { provider: WORKBUDDY_PROVIDER, model, messages: [] }
  const chat = await collect(adapter.stream({
    ...request, sessionId: 'synthetic-session' as NonNullable<GenerateOptions['sessionId']>,
  }))
  const oneShot = await collect(adapter.stream(request))
  expect(chat.find(chunk => chunk.type === 'usage')?.usage).toMatchObject({ outputTokens: 3, workbuddyCredits: null })
  expect(oneShot.find(chunk => chunk.type === 'usage')?.usage).not.toHaveProperty('workbuddyCredits')
})

it('carries the adapter-resolved session through the loopback route and then releases it', async () => {
  const catalog = new WorkBuddyCatalog()
  catalog.set([{ id: model, name: 'Fixture model', contextWindow: 100_000, maxTokens: 2048 }])
  const session = { id: 'synthetic-session', header: { createdAt: 1 } }
  const routed: unknown[] = []
  shim = createWorkBuddyShim({
    catalog,
    store,
    sessionRoute: async received => {
      routed.push(received)
      return { credential, confirm: async () => {} }
    },
    client: { chatStream: async () => ({ ok: true, response: answer(0.25) }) },
  })
  await shim.ready
  const { adapter } = createWorkBuddyAdapter({
    shim,
    catalog,
    store,
    resolveSession: id => id === session.id ? session : undefined,
  })
  const request: GenerateOptions = {
    provider: WORKBUDDY_PROVIDER,
    model,
    sessionId: session.id as NonNullable<GenerateOptions['sessionId']>,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
  }
  await collect(adapter.stream(request))
  expect(routed).toEqual([session])
  expect(accountSession('missing-correlation')).toBeUndefined()
})
