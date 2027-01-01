import { afterEach, describe, expect, it, vi } from 'vitest'
import { createWorkBuddyShim, type WorkBuddyShim } from '../src/shim.ts'
import { WorkBuddyCatalog } from '../src/catalog.ts'
import type { WorkBuddyCredential } from '../src/auth.ts'
import type { WorkBuddyChatResult } from '../src/upstream.ts'
import { FULLWIDTH_BAR, MARKUP_TOKEN } from '../src/dsml-recovery.ts'

const CREDENTIAL: WorkBuddyCredential = {
  accessToken: 'at',
  refreshToken: 'rt',
  expiresAtMs: Date.now() + 86_400_000,
  domain: 'www.codebuddy.cn',
  uid: '100000000001',
  source: 'desktop',
  filePath: '/tmp/workbuddy-desktop.info',
}
const OTHER: WorkBuddyCredential = { ...CREDENTIAL, uid: '100000000002', accessToken: 'other' }
const store = { resolve: async () => CREDENTIAL } as unknown as import('../src/auth.ts').WorkBuddyCredentialStore

let shim: WorkBuddyShim | undefined
afterEach(async () => { await shim?.close(); shim = undefined; vi.unstubAllGlobals() })

function streamOf(text: string): Response {
  const frame = { choices: [{ index: 0, delta: { content: text }, finish_reason: null }] }
  const done = { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }
  return new Response(`data: ${JSON.stringify(frame)}\n\ndata: ${JSON.stringify(done)}\n\ndata: [DONE]\n\n`)
}

function limited(): WorkBuddyChatResult {
  return { ok: false, kind: 'soft_rate', status: 429, message: JSON.stringify({ code: 6004, msg: 'frequency limit' }) }
}

async function post(
  target: WorkBuddyShim,
  model = 'free',
  extra: Record<string, unknown> = {},
): Promise<{ status: number, body: string }> {
  const response = await fetch(`${target.baseUrl()}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${target.token()}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hello' }], ...extra }),
  })
  return { status: response.status, body: await response.text() }
}

describe('issue #610 paid-line retry', () => {
  it('does not retry when the opt-in callback is absent', async () => {
    const chatStream = vi.fn(async () => limited())
    shim = createWorkBuddyShim({ store, catalog: new WorkBuddyCatalog(), client: { chatStream } as never })
    await shim.ready
    expect((await post(shim)).status).toBe(429)
    expect(chatStream).toHaveBeenCalledTimes(1)
  })

  it('retries a 6004 once on the official paid id with the same account and shows a notice', async () => {
    const calls: Array<{ uid: string, model: string }> = []
    const chatStream = vi.fn(async (credential: WorkBuddyCredential, body: string) => {
      const model = (JSON.parse(body) as { model: string }).model
      calls.push({ uid: credential.uid, model })
      return model === 'free' ? limited() : { ok: true, response: streamOf('paid answer') } as WorkBuddyChatResult
    })
    shim = createWorkBuddyShim({
      store, catalog: new WorkBuddyCatalog(), client: { chatStream } as never,
      paidFallbackFor: model => model === 'free' ? 'paid' : undefined,
    })
    await shim.ready
    const response = await post(shim)
    expect(response.status).toBe(200)
    expect(calls).toEqual([{ uid: CREDENTIAL.uid, model: 'free' }, { uid: CREDENTIAL.uid, model: 'paid' }])
    expect(response.body).toContain('官方付费线路')
    expect(response.body).toContain('paid answer')
  })

  it('clears the free-model cascade pause when the paid retry succeeds', async () => {
    const chatStream = vi.fn(async (_credential: WorkBuddyCredential, body: string) => {
      const model = (JSON.parse(body) as { model: string }).model
      return model === 'free' ? limited() : { ok: true, response: streamOf('ok') } as WorkBuddyChatResult
    })
    const guard = {
      check: async () => undefined,
      enter: async () => ({}),
      limit: async () => Date.now() + 60_000,
      finish: async () => {},
    }
    shim = createWorkBuddyShim({
      store, catalog: new WorkBuddyCatalog(), client: { chatStream } as never,
      paidFallbackFor: model => model === 'free' ? 'paid' : undefined,
      cascadeGuard: () => guard,
    })
    await shim.ready
    expect((await post(shim)).status).toBe(200)
    expect(chatStream).toHaveBeenCalledTimes(2)
  })

  it('does not fail over after the paid line also returns 6004', async () => {
    const chatStream = vi.fn(async () => limited())
    const failoverAccount = vi.fn(async () => OTHER)
    shim = createWorkBuddyShim({
      store, catalog: new WorkBuddyCatalog(), client: { chatStream } as never,
      paidFallbackFor: model => model === 'free' ? 'paid' : undefined,
      failoverAccount,
    })
    await shim.ready
    expect((await post(shim)).status).toBe(429)
    expect(chatStream).toHaveBeenCalledTimes(2)
    expect(failoverAccount).not.toHaveBeenCalled()
  })

  it('does not change accounts during markup-only recovery after the paid retry', async () => {
    const mark = `${FULLWIDTH_BAR}DSML${FULLWIDTH_BAR}`
    const markup = `<${mark} validate>\n<${mark} parameter name="spec">{"title":"x"}</${mark} parameter>\n</${mark} invoke>\n</${MARKUP_TOKEN} calls>`
    const calls: Array<{ uid: string, model: string }> = []
    const chatStream = vi.fn(async (credential: WorkBuddyCredential, body: string) => {
      const model = (JSON.parse(body) as { model: string }).model
      calls.push({ uid: credential.uid, model })
      if (model === 'free') return limited()
      if (calls.length === 2) {
        const frame = { choices: [{ index: 0, delta: { content: markup }, finish_reason: null }] }
        const done = { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }
        return { ok: true, response: new Response(`data: ${JSON.stringify(frame)}\n\ndata: ${JSON.stringify(done)}\n\ndata: [DONE]\n\n`) } as WorkBuddyChatResult
      }
      return { ok: false, kind: 'server', status: 502, message: 'upstream unavailable' } as WorkBuddyChatResult
    })
    const failoverAccount = vi.fn(async () => OTHER)
    shim = createWorkBuddyShim({
      store, catalog: new WorkBuddyCatalog(), client: { chatStream } as never,
      paidFallbackFor: model => model === 'free' ? 'paid' : undefined,
      failoverAccount,
    })
    await shim.ready
    await post(shim, 'free', {
      tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }],
    })
    expect(calls).toEqual([
      { uid: CREDENTIAL.uid, model: 'free' },
      { uid: CREDENTIAL.uid, model: 'paid' },
      { uid: CREDENTIAL.uid, model: 'paid' },
    ])
    expect(failoverAccount).not.toHaveBeenCalled()
  })

  it('does not retry other failure classes', async () => {
    const chatStream = vi.fn(async () => ({ ok: false, kind: 'hard_credit', status: 402, message: 'credits exhausted' } as WorkBuddyChatResult))
    shim = createWorkBuddyShim({
      store, catalog: new WorkBuddyCatalog(), client: { chatStream } as never,
      paidFallbackFor: model => model === 'free' ? 'paid' : undefined,
    })
    await shim.ready
    expect((await post(shim)).status).toBe(402)
    expect(chatStream).toHaveBeenCalledTimes(1)
  })

  it('does not retry a soft-rate response that is not 6004', async () => {
    const chatStream = vi.fn(async () => ({
      ok: false, kind: 'soft_rate', status: 429, message: JSON.stringify({ code: 6020, msg: 'queue' }),
    } as WorkBuddyChatResult))
    shim = createWorkBuddyShim({
      store, catalog: new WorkBuddyCatalog(), client: { chatStream } as never,
      paidFallbackFor: model => model === 'free' ? 'paid' : undefined,
    })
    await shim.ready
    expect((await post(shim)).status).toBe(429)
    expect(chatStream).toHaveBeenCalledTimes(1)
  })
})
