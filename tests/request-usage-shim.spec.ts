import { afterEach, expect, it, vi } from 'vitest'
import type { WorkBuddyCredential, WorkBuddyCredentialStore } from '../src/auth.ts'
import { WorkBuddyCatalog } from '../src/catalog.ts'
import { FULLWIDTH_BAR, MARKUP_TOKEN } from '../src/dsml-recovery.ts'
import { createWorkBuddyShim } from '../src/shim.ts'
import type { WorkBuddyShim } from '../src/shim.ts'
import type { WorkBuddyChatResult, WorkBuddyUpstreamClient } from '../src/upstream.ts'

let shim: WorkBuddyShim | undefined
afterEach(async () => {
  await shim?.close()
  shim = undefined
})

function credential(uin: string): WorkBuddyCredential {
  return {
    accessToken: `access-${uin}`,
    refreshToken: `refresh-${uin}`,
    expiresAtMs: Date.now() + 60_000,
    domain: 'www.workbuddy.ai',
    uid: `uid-${uin}`,
    uin,
    source: 'desktop',
    filePath: `/tmp/auth-${uin}.info`,
  }
}

const SELECTED = credential('selected')
const OTHER = credential('other')
const store = { resolve: async () => SELECTED } as unknown as WorkBuddyCredentialStore
const MARK = `${FULLWIDTH_BAR}DSML${FULLWIDTH_BAR}`

function frame(id: string, payload: Record<string, unknown>): string {
  return `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', ...payload })}\n\n`
}

function content(id: string, text: string): string {
  return frame(id, { choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })
}

function usage(id: string, credit: number): string {
  return frame(id, { choices: [], usage: { prompt_tokens: 20, completion_tokens: 3, total_tokens: 23, credit } })
}

function stream(chunks: string[]): Response {
  return new Response(chunks.join('') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
}

function markupOnly(id: string): string {
  const block = `<${MARK} validate>\n<${MARK} parameter name="spec">{"title":"x"}</${MARK} parameter>\n`
    + `</${MARK} invoke>\n</${MARKUP_TOKEN} calls>`
  return content(id, block) + frame(id, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + usage(id, 0)
}

function bodyWithTools(): string {
  return JSON.stringify({
    model: 'gpt-6.3-astra',
    messages: [{ role: 'user', content: 'hello' }],
    tools: [{
      type: 'function',
      function: { name: 'bash', parameters: { type: 'object', required: ['command'] } },
    }],
  })
}

async function post(target: WorkBuddyShim): Promise<string> {
  const response = await fetch(`${target.baseUrl()}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${target.token()}`,
      'content-type': 'application/json',
      'x-dsh-workbuddy-credit-request': 'fixture-credit-request',
    },
    body: bodyWithTools(),
  })
  expect(response.status).toBe(200)
  return await response.text()
}

it('uses the actual markup-retry account and response id for zero-credit settlement', async () => {
  let calls = 0
  const lookupRequestCredit = vi.fn(async (
    _credential: WorkBuddyCredential,
    _modelId: string,
    _startedAtMs: number,
    _responseId?: string,
    _signal?: AbortSignal,
  ) => 1.23)
  const onCreditCorrection = vi.fn()
  const client = {
    async chatStream(): Promise<WorkBuddyChatResult> {
      calls += 1
      if (calls === 1) return { ok: true, response: stream([markupOnly('main-message')]) }
      if (calls === 2) return { ok: false, status: 429, kind: 'soft_rate', message: 'rate limited' }
      return { ok: true, response: stream([content('retry-message', 'answer'), usage('retry-message', 0)]) }
    },
  } as unknown as WorkBuddyUpstreamClient
  shim = createWorkBuddyShim({
    store,
    client,
    catalog: new WorkBuddyCatalog(),
    failoverAccount: async () => OTHER,
    lookupRequestCredit,
    onCreditCorrection,
  })
  await shim.ready
  const body = await post(shim)
  expect(body).toContain('answer')
  expect(lookupRequestCredit).toHaveBeenCalledTimes(1)
  expect(lookupRequestCredit.mock.calls[0]?.[0]).toBe(OTHER)
  expect(lookupRequestCredit.mock.calls[0]?.[3]).toBe('retry-message')
  expect(onCreditCorrection).toHaveBeenCalledWith(1.23)
})

it('offers an ordinary positive stream response id to the shared claim mechanism without billing lookup', async () => {
  const onRequestUsageClaim = vi.fn()
  const lookupRequestCredit = vi.fn(async () => 9.99)
  const client = {
    async chatStream(): Promise<WorkBuddyChatResult> {
      return { ok: true, response: stream([content('positive-message', 'answer'), usage('positive-message', 0.72)]) }
    },
  } as unknown as WorkBuddyUpstreamClient
  shim = createWorkBuddyShim({
    store,
    client,
    catalog: new WorkBuddyCatalog(),
    lookupRequestCredit,
    onRequestUsageClaim,
  })
  await shim.ready
  expect(await post(shim)).toContain('answer')
  expect(onRequestUsageClaim).toHaveBeenCalledWith('positive-message')
  expect(lookupRequestCredit).not.toHaveBeenCalled()
})
