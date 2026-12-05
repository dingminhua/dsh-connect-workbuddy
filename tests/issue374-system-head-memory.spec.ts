/**
 * ISSUE #374 — when rung 1 (`forceSystemHead`) is what rescues a channel gate
 * refusal, remember it so the next request starts from the system-forced form
 * instead of paying the same refused round trip (~1.7s measured) again.
 *
 * Only the SYSTEM head is learned: the all-role head plants the persona line in
 * assistant history (#297/#311), so rung 4 stays unlearned on purpose.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { WorkBuddyCatalog } from '../src/catalog.ts'
import { createWorkBuddyShim } from '../src/shim.ts'
import type { WorkBuddyShim } from '../src/shim.ts'
import type { WorkBuddyCredential } from '../src/auth.ts'
import type { WorkBuddyChatResult, WorkBuddyUpstreamClient } from '../src/upstream.ts'
import { WORKBUDDY_FALLBACK_SYSTEM_PROMPT } from '../src/upstream.ts'

let shim: WorkBuddyShim | undefined
afterEach(async () => { await shim?.close(); shim = undefined })

const CREDENTIAL: WorkBuddyCredential = {
  accessToken: 'access', refreshToken: 'refresh',
  expiresAtMs: Date.now() + 86_400_000, domain: 'www.codebuddy.cn',
  uid: 'uid', uin: 'selected', source: 'desktop', filePath: '/tmp/auth.info',
}
const store = { resolve: async () => CREDENTIAL, credentialFor: async () => CREDENTIAL } as unknown as import('../src/auth.ts').WorkBuddyCredentialStore

const CHANNEL_REFUSAL = JSON.stringify({
  code: 11128, msg: 'Illegal API invocation from an unapproved channel',
  displayMsg: { zh: '可能不是官方客户端发出的' },
})
const REFUSED: WorkBuddyChatResult = { ok: false, status: 400, kind: 'channel_reject', message: CHANNEL_REFUSAL }
const OK_STREAM = [
  'data: {"choices":[{"delta":{"content":"hi"}}]}',
  'data: {"usage":{"prompt_tokens":10,"completion_tokens":1}}',
  'data: [DONE]', '',
].join('\n\n')
function okResult(): WorkBuddyChatResult { return { ok: true, response: new Response(OK_STREAM) } }

function mount(answers: readonly WorkBuddyChatResult[]): { instance: WorkBuddyShim, bodies: string[] } {
  const bodies: string[] = []
  let index = 0
  const client = {
    chatStream: async (_credential: unknown, bodyJson: string) => {
      bodies.push(bodyJson)
      const answer = answers[Math.min(index, answers.length - 1)]
      index += 1
      return answer as WorkBuddyChatResult
    },
  } as unknown as WorkBuddyUpstreamClient
  return { instance: createWorkBuddyShim({ store, client, catalog: new WorkBuddyCatalog() }), bodies }
}

/** A system prompt whose opening is NOT already the neutral head, so rung 1 can act. */
const SYSTEM_PROMPT = 'Agent instructions. Follow them carefully. Say hi.'

async function chat(instance: WorkBuddyShim): Promise<void> {
  await instance.ready
  await fetch(`${instance.baseUrl()}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${instance.token()}` },
    body: JSON.stringify({
      model: 'deepseek-v4.1-flash',
      messages: [{ role: 'system', content: SYSTEM_PROMPT }, { role: 'user', content: 'hi' }],
      stream: true,
    }),
  })
}

function systemStartsNeutral(bodyJson: string): boolean {
  const parsed = JSON.parse(bodyJson) as { messages: { role: string, content: string }[] }
  const sys = parsed.messages.find(m => m.role === 'system')
  return sys?.content.startsWith(WORKBUDDY_FALLBACK_SYSTEM_PROMPT) ?? false
}

describe('system-head rescue is remembered (#374)', () => {
  it('starts from the system-forced form on the next request, skipping the refused attempt', async () => {
    // Request 1: plain refused, rung 1 (system head) succeeds → learn it.
    // Request 2: the FIRST body must already carry the system head (one call).
    const { instance, bodies } = mount([REFUSED, okResult(), okResult()])
    shim = instance
    await chat(instance)
    expect(bodies.length).toBe(2)
    expect(systemStartsNeutral(bodies[0] as string)).toBe(false)
    expect(systemStartsNeutral(bodies[1] as string)).toBe(true)

    await chat(instance)
    // Only ONE body for request 2 → the doomed plain attempt was skipped.
    expect(bodies.length).toBe(3)
    expect(systemStartsNeutral(bodies[2] as string)).toBe(true)
  })

  it('clears the learned head when a system-forced body is refused later', async () => {
    const { instance, bodies } = mount([
      REFUSED, okResult(),         // request 1: discover system head
      REFUSED, okResult(),         // request 2: learned head now refused → fall back to plain
      okResult(),                  // request 3: must start plain again
    ])
    shim = instance
    await chat(instance)
    expect(bodies.length).toBe(2)

    await chat(instance)
    expect(systemStartsNeutral(bodies[2] as string)).toBe(true)  // learned head, refused
    expect(systemStartsNeutral(bodies[3] as string)).toBe(false) // fell back to plain

    await chat(instance)
    expect(bodies.length).toBe(5)
    expect(systemStartsNeutral(bodies[4] as string)).toBe(false) // stays plain until re-learned
  })

  it('does not learn anything when the plain body was accepted', async () => {
    const { instance, bodies } = mount([okResult(), okResult()])
    shim = instance
    await chat(instance)
    await chat(instance)
    expect(bodies.length).toBe(2)
    expect(systemStartsNeutral(bodies[0] as string)).toBe(false)
    expect(systemStartsNeutral(bodies[1] as string)).toBe(false)
  })
})
