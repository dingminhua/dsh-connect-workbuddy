/**
 * Issue #574: a CN `deepseek-v4.1-flash` turn can end with reasoning only and
 * `finish_reason=stop`.
 *
 * The host maps `stop` to `EMPTY_RESPONSE` only when pi-ai's message has NO
 * content blocks (`@deepseek-ai/dsh-llm-pi-ai` `mapStopReason`). A reasoning
 * block satisfies that `content.length === 0` check, so the host treats the
 * turn as completed even though the user got nothing visible and the host's
 * bounded retry never runs.
 *
 * The shim cannot change the host, so it must present that final message as a
 * retryable empty response. The guard therefore counts ONLY what was actually
 * delivered to the client — non-whitespace text and tool calls (native or
 * recovered) — and only decides at the message's terminal `stop`. Intermediate
 * reasoning chunks and responses that later produce text or a call stay
 * untouched.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { stream } from '@earendil-works/pi-ai/api/openai-completions'
import { EMPTY_RESPONSE_CODE, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import { WorkBuddyCatalog } from '../src/catalog.ts'
import { FULLWIDTH_BAR, MARKUP_TOKEN } from '../src/dsml-recovery.ts'
import { createWorkBuddyShim } from '../src/shim.ts'
import type { WorkBuddyShim } from '../src/shim.ts'
import type { WorkBuddyCredential } from '../src/auth.ts'
import type { WorkBuddyChatResult } from '../src/upstream.ts'

let shim: WorkBuddyShim | undefined
afterEach(async () => { await shim?.close(); shim = undefined })

const CREDENTIAL: WorkBuddyCredential = {
  accessToken: 'access',
  refreshToken: 'refresh',
  expiresAtMs: Date.now() + 86_400_000,
  domain: 'www.codebuddy.cn',
  uid: '100000000001',
  source: 'desktop',
  filePath: '/tmp/auth.info',
}

const store = {
  resolve: async () => CREDENTIAL,
} as unknown as import('../src/auth.ts').WorkBuddyCredentialStore

const MODEL_ID = 'deepseek-v4.1-flash'

/** Request body that declares one tool, like the long agent sessions in the report. */
function requestBody(extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    model: MODEL_ID,
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{
      type: 'function',
      function: { name: 'bash', parameters: { type: 'object', required: ['command'] } },
    }],
    ...extra,
  })
}

function chunkFrame(delta: Record<string, unknown>, finishReason = ''): string {
  return `data: ${JSON.stringify({
    id: 'c1',
    object: 'chat.completion.chunk',
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`
}

function finishFrame(reason: string): string {
  return chunkFrame({}, reason)
}

function streamOf(chunks: readonly string[]): Response {
  const encoder = new TextEncoder()
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  }))
}

function mount(makeChunks: () => readonly string[]): WorkBuddyShim {
  return createWorkBuddyShim({
    store,
    client: {
      chatStream: async (): Promise<WorkBuddyChatResult> => ({
        ok: true,
        response: streamOf(makeChunks()),
      }),
    } as unknown as import('../src/upstream.ts').WorkBuddyUpstreamClient,
    catalog: new WorkBuddyCatalog(),
  })
}

async function rawPost(target: WorkBuddyShim, body = requestBody()): Promise<string> {
  const response = await fetch(`${target.baseUrl()}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${target.token()}`, 'content-type': 'application/json' },
    body,
  })
  expect(response.status).toBe(200)
  return await response.text()
}

/**
 * Drive the REAL pi-ai client the same way the host does, so `stopReason` and
 * `errorMessage` are exactly what `dsh-llm-pi-ai` reads before classifying.
 */
async function hostResult(target: WorkBuddyShim) {
  const model = {
    id: MODEL_ID,
    name: 'Deepseek-V4.1-Flash · x0.11',
    api: 'openai-completions' as const,
    provider: 'workbuddy',
    baseUrl: `${target.baseUrl()}/v1`,
    input: ['text' as const],
    cost: { input: 0, output: 0 },
    contextWindow: 300_000,
    maxTokens: 8_000,
    reasoning: true,
    compat: {},
  }
  const context = {
    messages: [{
      role: 'user' as const,
      content: [{ type: 'text' as const, text: 'hi' }],
      timestamp: Date.now(),
    }],
  }
  const events = stream(
    model as unknown as Parameters<typeof stream>[0],
    context as unknown as Parameters<typeof stream>[1],
    { apiKey: target.token(), maxRetries: 0 },
  )
  for await (const event of events) void event
  return await events.result()
}

function visibleText(body: string): string {
  return body.split('\n')
    .filter(line => line.startsWith('data:'))
    .map(line => line.slice('data:'.length).trim())
    .filter(payload => payload !== '[DONE]' && !payload.startsWith('{"error"'))
    .flatMap((payload) => {
      const parsed = JSON.parse(payload) as { choices?: { delta?: { content?: string } }[] }
      const content = parsed.choices?.[0]?.delta?.content
      return typeof content === 'string' ? [content] : []
    })
    .join('')
}

function callsIn(body: string): { name: string, arguments: string }[] {
  return body.split('\n')
    .filter(line => line.startsWith('data:'))
    .map(line => line.slice('data:'.length).trim())
    .filter(payload => payload !== '[DONE]')
    .flatMap((payload) => {
      const parsed = JSON.parse(payload) as {
        choices?: { delta?: { tool_calls?: { function?: { name?: string, arguments?: string } }[] } }[]
      }
      return (parsed.choices?.[0]?.delta?.tool_calls ?? []).map(call => ({
        name: call.function?.name ?? '',
        arguments: call.function?.arguments ?? '',
      }))
    })
}

describe('issue #574 — reasoning-only stop must be a retryable empty response', () => {
  it.each(['reasoning_content', 'reasoning', 'reasoning_text'] as const)(
    'surfaces %s-only stop as EMPTY_RESPONSE to the host',
    async (field) => {
      shim = mount(() => [
        chunkFrame({ [field]: '思考了但没有交付正文' }),
        finishFrame('stop'),
        'data: [DONE]\n\n',
      ])
      await shim.ready

      const body = await rawPost(shim)
      // The upstream stop terminator must NOT reach the client as a normal end:
      // it is replaced by an error pi-ai surfaces to the host.
      expect(body).toContain('returned an empty response')
      expect(body).not.toContain('"finish_reason":"stop"')

      const message = await hostResult(shim)
      expect(message.stopReason).toBe('error')
      expect(message.errorMessage).toMatch(/returned an empty response/i)
      // The host classifies that exact wording as EMPTY_RESPONSE, and its
      // default retry policy includes EMPTY_RESPONSE (dsh-llm retry-policy.js).
      const policy = resolveRetryPolicy(undefined, 'issue574')
      expect(policy.mode).toBe('normal')
      if (policy.mode !== 'normal') throw new Error('default retry policy must be normal mode')
      expect(policy.retryableCodes).toContain(EMPTY_RESPONSE_CODE)
    },
  )

  it('applies the guard even when the request declares no tools', async () => {
    shim = mount(() => [
      chunkFrame({ reasoning_content: '只有思考' }),
      finishFrame('stop'),
      'data: [DONE]\n\n',
    ])
    await shim.ready

    const body = await rawPost(shim, JSON.stringify({
      model: MODEL_ID,
      messages: [{ role: 'user', content: 'hi' }],
    }))
    expect(body).toContain('returned an empty response')
    expect(body).not.toContain('"finish_reason":"stop"')
  })

  it('does not count whitespace-only text as a visible answer', async () => {
    shim = mount(() => [
      chunkFrame({ reasoning_content: '思考' }),
      chunkFrame({ content: '   \n' }),
      finishFrame('stop'),
      'data: [DONE]\n\n',
    ])
    await shim.ready

    const body = await rawPost(shim, JSON.stringify({
      model: MODEL_ID,
      messages: [{ role: 'user', content: 'hi' }],
    }))
    expect(body).toContain('returned an empty response')
    expect(body).not.toContain('"finish_reason":"stop"')
  })

  it('leaves reasoning+refused-markup turns to the existing DSML retry', async () => {
    const mark = `${FULLWIDTH_BAR}DSML${FULLWIDTH_BAR}`
    const refused = `<${mark} validate>\n<${mark} parameter name="spec">{"title":"x"}</${mark} parameter>\n</${mark} invoke>\n</${MARKUP_TOKEN} calls>`
    let calls = 0
    shim = createWorkBuddyShim({
      store,
      client: {
        chatStream: async (): Promise<WorkBuddyChatResult> => {
          calls += 1
          return {
            ok: true,
            response: streamOf(calls === 1
              ? [
                  chunkFrame({ reasoning_content: '先想一想' }),
                  chunkFrame({ content: refused }),
                  finishFrame('stop'),
                  'data: [DONE]\n\n',
                ]
              : [
                  chunkFrame({ content: '重试后的正文。' }),
                  finishFrame('stop'),
                  'data: [DONE]\n\n',
                ]),
          }
        },
      } as unknown as import('../src/upstream.ts').WorkBuddyUpstreamClient,
      catalog: new WorkBuddyCatalog(),
    })
    await shim.ready

    const body = await rawPost(shim)
    expect(calls).toBe(2)
    expect(body).not.toContain('returned an empty response')
    expect(visibleText(body)).toBe('重试后的正文。')
  })

  it('keeps a reasoning+visible-text message byte-for-byte normal', async () => {
    shim = mount(() => [
      chunkFrame({ reasoning_content: '先想一想' }),
      chunkFrame({ content: '这是正文。' }),
      finishFrame('stop'),
      'data: [DONE]\n\n',
    ])
    await shim.ready

    const body = await rawPost(shim)
    expect(body).not.toContain('returned an empty response')
    expect(body).toContain('"finish_reason":"stop"')
    expect(body).toContain('先想一想')
    expect(visibleText(body)).toBe('这是正文。')

    const message = await hostResult(shim)
    expect(message.stopReason).toBe('stop')
    expect(message.content.some(block => block.type === 'thinking')).toBe(true)
    expect(message.content.some(block => block.type === 'text' && block.text === '这是正文。')).toBe(true)
  })

  it('keeps a reasoning+native-tool-call message normal', async () => {
    shim = mount(() => [
      chunkFrame({ reasoning_content: '先想一想' }),
      chunkFrame({
        tool_calls: [{
          index: 0,
          id: 'call_1',
          type: 'function',
          function: { name: 'bash', arguments: '{"command":"pwd"}' },
        }],
      }, 'tool_calls'),
      'data: [DONE]\n\n',
    ])
    await shim.ready

    const body = await rawPost(shim)
    expect(body).not.toContain('returned an empty response')
    expect(callsIn(body)).toHaveLength(1)

    const message = await hostResult(shim)
    expect(message.stopReason).toBe('toolUse')
    expect(message.content.some(block => block.type === 'toolCall')).toBe(true)
  })

  it('keeps a reasoning+native-tool-call message normal even when stop follows', async () => {
    shim = mount(() => [
      chunkFrame({ reasoning_content: '先想一想' }),
      chunkFrame({
        tool_calls: [{
          index: 0,
          id: 'call_2',
          type: 'function',
          function: { name: 'bash', arguments: '{"command":"ls"}' },
        }],
      }),
      finishFrame('stop'),
      'data: [DONE]\n\n',
    ])
    await shim.ready

    const body = await rawPost(shim)
    expect(body).not.toContain('returned an empty response')
    expect(callsIn(body)).toHaveLength(1)
    expect(body).toContain('"finish_reason":"stop"')
  })

  it('keeps a reasoning+recovered-DSML-tool-call message normal', async () => {
    const mark = `${FULLWIDTH_BAR}DSML${FULLWIDTH_BAR}`
    const leaked = `<${mark}tool_calls><${mark}invoke name="bash">`
      + `<${mark}parameter name="command">ls</${mark}parameter>`
      + `</${mark}invoke></${mark}tool_calls>`
    shim = mount(() => [
      chunkFrame({ reasoning_content: '先想一想' }),
      chunkFrame({ content: leaked }),
      finishFrame('stop'),
      'data: [DONE]\n\n',
    ])
    await shim.ready

    const body = await rawPost(shim)
    expect(body).not.toContain('returned an empty response')
    expect(callsIn(body)).toEqual([{ name: 'bash', arguments: '{"command":"ls"}' }])
  })

  it('does not touch a reasoning-only message whose finish reason is not stop', async () => {
    shim = mount(() => [
      chunkFrame({ reasoning_content: '思考被截断' }),
      finishFrame('length'),
      'data: [DONE]\n\n',
    ])
    await shim.ready

    const body = await rawPost(shim)
    expect(body).not.toContain('returned an empty response')
    expect(body).toContain('"finish_reason":"length"')

    const message = await hostResult(shim)
    expect(message.stopReason).toBe('length')
  })

  it('leaves a plain empty stop to the host existing EMPTY_RESPONSE path', async () => {
    shim = mount(() => [
      finishFrame('stop'),
      'data: [DONE]\n\n',
    ])
    await shim.ready

    const body = await rawPost(shim)
    expect(body).not.toContain('returned an empty response')
    expect(body).toContain('"finish_reason":"stop"')

    const message = await hostResult(shim)
    expect(message.stopReason).toBe('stop')
    expect(message.content).toHaveLength(0)
  })
})
