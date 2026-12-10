/** #392: the diagnostic must compare the host body with the body actually sent. */
import { afterEach, describe, expect, it } from 'vitest'
import { WorkBuddyCatalog } from '../src/catalog.ts'
import { createWorkBuddyShim, type WorkBuddyShim } from '../src/shim.ts'
import type { WorkBuddyCredential } from '../src/auth.ts'
import type { WorkBuddyChatResult } from '../src/upstream.ts'

let shim: WorkBuddyShim | undefined
afterEach(async () => { await shim?.close(); shim = undefined })

const CREDENTIAL: WorkBuddyCredential = {
  accessToken: 'access', refreshToken: 'refresh', expiresAtMs: Date.now() + 86_400_000,
  domain: 'www.codebuddy.cn', uid: 'uid', source: 'desktop', filePath: '/tmp/auth.info',
}
const store = { resolve: async () => CREDENTIAL } as unknown as import('../src/auth.ts').WorkBuddyCredentialStore

const RAW = JSON.stringify({
  model: 'deepseek-v4.1-flash',
  stream: true,
  messages: [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: '', reasoning_content: 'prior thinking' },
  ],
})

function sseOf(): Response {
  const encoder = new TextEncoder()
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":""}]}\n\ndata: [DONE]\n\n'))
      controller.close()
    },
  }))
}

describe('reasoning self-check wiring (#392)', () => {
  it('hands the report the original host body and the first body actually sent', async () => {
    const order: string[] = []
    let reported: { sent?: string, source?: string | undefined } = {}
    let sent: string | undefined
    shim = createWorkBuddyShim({
      store,
      catalog: new WorkBuddyCatalog(),
      client: {
        chatStream: async (_credential: WorkBuddyCredential, body: string): Promise<WorkBuddyChatResult> => {
          order.push('send')
          sent = body
          return { ok: true, response: sseOf() }
        },
      } as unknown as import('../src/upstream.ts').WorkBuddyUpstreamClient,
      onRequestBody: (body, source) => {
        order.push('report')
        reported = { sent: body, source }
      },
    })
    await shim.ready
    const response = await fetch(`${shim.baseUrl()}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${shim.token()}`, 'content-type': 'application/json' },
      body: RAW,
    })
    expect(response.status).toBe(200)
    await response.text()
    expect(order).toEqual(['report', 'send'])
    expect(reported.source).toBe(RAW)
    expect(reported.sent).toBe(sent)
    const body = JSON.parse(reported.sent ?? '{}') as { messages: Array<{ role: string, reasoning_content?: string }> }
    expect(body.messages.find(message => message.role === 'assistant')?.reasoning_content).toBe('prior thinking')
  })

  it('counts reasoning fields observed in the upstream SSE stream', async () => {
    let summary: import('../src/body-report.ts').WorkBuddyStreamSummary | undefined
    const encoder = new TextEncoder()
    const response = new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode([
          'data: {"choices":[{"index":0,"delta":{"reasoning_content":"think"},"finish_reason":""}]}\n\n',
          'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":""}]}\n\n',
          'data: [DONE]\n\n',
        ].join('')))
        controller.close()
      },
    }))
    shim = createWorkBuddyShim({
      store,
      catalog: new WorkBuddyCatalog(),
      client: { chatStream: async () => ({ ok: true, response }) } as unknown as import('../src/upstream.ts').WorkBuddyUpstreamClient,
      onStreamSummary: value => { summary = value },
    })
    await shim.ready
    const fetched = await fetch(`${shim.baseUrl()}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${shim.token()}`, 'content-type': 'application/json' },
      body: RAW,
    })
    await fetched.text()
    expect(summary).toEqual({ frames: 1, chars: 5 })
  })

})
