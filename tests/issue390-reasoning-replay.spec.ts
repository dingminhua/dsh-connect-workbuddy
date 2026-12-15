/**
 * Issue #390: the model could not see its own previous reasoning.
 *
 * Two measured defects, two repairs:
 *
 * 1. `prepareChatBody` mirror: pi-ai emits history reasoning as
 *    `reasoning_content`, but live A/B/C/D against the CN gateway
 *    (copilot.tencent.com, hy4flash-free, 2026-12-15) showed the model
 *    recalls a codeword carried ONLY in `reasoning` and recalls nothing
 *    carried only in `reasoning_content` / `reasoning_text`. The faithful
 *    field is preserved and mirrored onto the spelling the gateway
 *    actually consumes.
 *
 * 2. `recoverUnsignedThinkingSignatures`: a host-fallback (foreign)
 *    message carries thinking blocks with no signature, so pi-ai's
 *    serializer never emits them. Restoring the well-known field name
 *    for this bundle's own blocks makes the block reach the wire;
 *    `applyTranscriptRepair` still runs afterwards and can remove it.
 *
 * @module dsh-connect-workbuddy/tests/issue390-reasoning-replay
 */

import { describe, expect, it } from 'vitest'
import { prepareChatBody } from '../src/upstream.ts'
import {
  recoverUnsignedThinkingSignatures,
  WORKBUDDY_GLOBAL_PROVIDER,
  WORKBUDDY_MODEL_IDENTITY,
  WORKBUDDY_PROVIDER,
} from '../src/adapter.ts'
import type { Context } from '@earendil-works/pi-ai'

function preparedAssistant(extra: Record<string, unknown>): Record<string, unknown> {
  const prepared = JSON.parse(prepareChatBody(JSON.stringify({
    model: 'hy4flash-free',
    messages: [
      { role: 'system', content: 'You are helpful.' },
      { role: 'user', content: 'run the memory test' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'echo', arguments: '{}' } }], ...extra },
      { role: 'tool', tool_call_id: 'c1', content: 'hello' },
    ],
  }))) as { messages: Record<string, unknown>[] }
  return prepared.messages.find(m => m['role'] === 'assistant')!
}

describe('issue #390 — reasoning_content mirrored onto reasoning for the gateway', () => {
  it('mirrors a non-empty reasoning_content onto reasoning', () => {
    const a = preparedAssistant({ reasoning_content: 'secret thinking' })
    expect(a['reasoning_content']).toBe('secret thinking')
    expect(a['reasoning']).toBe('secret thinking')
  })

  it('keeps an existing non-empty reasoning untouched', () => {
    const a = preparedAssistant({ reasoning_content: 'faithful', reasoning: 'already here' })
    expect(a['reasoning']).toBe('already here')
    expect(a['reasoning_content']).toBe('faithful')
  })

  it('keeps an explicit empty reasoning untouched', () => {
    const a = preparedAssistant({ reasoning_content: 'faithful', reasoning: '' })
    expect(a['reasoning']).toBe('')
    expect(a['reasoning_content']).toBe('faithful')
  })

  it.each([null, 0, { text: 'caller-owned' }])('keeps a non-string reasoning value untouched: %j', reasoning => {
    const a = preparedAssistant({ reasoning_content: 'faithful', reasoning })
    expect(a['reasoning']).toEqual(reasoning)
    expect(a['reasoning_content']).toBe('faithful')
  })

  it('leaves an explicit empty reasoning_content alone (no empty mirror)', () => {
    const a = preparedAssistant({ reasoning_content: '' })
    expect(a['reasoning']).toBeUndefined()
  })

  it('does not invent reasoning for an assistant turn without it', () => {
    const a = preparedAssistant({})
    expect(a['reasoning']).toBeUndefined()
    expect(a['reasoning_content']).toBeUndefined()
  })

  it('does not touch non-assistant messages', () => {
    const prepared = JSON.parse(prepareChatBody(JSON.stringify({
      model: 'hy4flash-free',
      messages: [
        { role: 'system', content: 's' },
        { role: 'user', content: 'u', reasoning_content: 'must stay put' },
      ],
    }))) as { messages: Record<string, unknown>[] }
    expect(prepared.messages[1]!['reasoning']).toBeUndefined()
    expect(prepared.messages[1]!['reasoning_content']).toBe('must stay put')
  })
})

/** Build a pi-ai-shaped context with the given assistant messages. */
function contextOf(messages: readonly Record<string, unknown>[]): Context {
  return { messages: [...messages] } as unknown as Context
}

function unsignedAssistant(provider: string): Record<string, unknown> {
  return {
    role: 'assistant',
    provider,
    api: 'openai-completions',
    model: 'hy4flash-free',
    content: [{ type: 'thinking', thinking: 'my previous thought' }],
    usage: { input: 1, output: 1 },
    stopReason: 'toolUse',
    timestamp: 1,
  }
}

describe('issue #390 — unsigned own thinking blocks regain their signature', () => {
  it('signs an unsigned thinking block on the CN route', () => {
    const out = recoverUnsignedThinkingSignatures(contextOf([unsignedAssistant(WORKBUDDY_PROVIDER)])) as unknown as { messages: Record<string, unknown>[] }
    const block = (out.messages[0]!['content'] as Record<string, unknown>[])[0]!
    expect(block['thinkingSignature']).toBe('reasoning_content')
    expect(block['thinking']).toBe('my previous thought')
  })

  it('signs an unsigned thinking block on the GLOBAL route (the always-degraded case)', () => {
    const out = recoverUnsignedThinkingSignatures(contextOf([unsignedAssistant(WORKBUDDY_GLOBAL_PROVIDER)])) as unknown as { messages: Record<string, unknown>[] }
    const block = (out.messages[0]!['content'] as Record<string, unknown>[])[0]!
    expect(block['thinkingSignature']).toBe('reasoning_content')
  })

  it('leaves an already-signed block untouched, by identity', () => {
    const signed = unsignedAssistant(WORKBUDDY_PROVIDER)
    ;(signed['content'] as Record<string, unknown>[])[0]!['thinkingSignature'] = 'reasoning_content'
    const input = contextOf([signed])
    const out = recoverUnsignedThinkingSignatures(input) as unknown as { messages: Record<string, unknown>[] }
    expect(out.messages[0]).toBe(signed)
  })

  it('leaves an explicitly empty signature untouched', () => {
    const signed = unsignedAssistant(WORKBUDDY_PROVIDER)
    ;(signed['content'] as Record<string, unknown>[])[0]!['thinkingSignature'] = ''
    const input = contextOf([signed])
    const out = recoverUnsignedThinkingSignatures(input) as unknown as { messages: Record<string, unknown>[] }
    expect(out.messages[0]).toBe(signed)
    expect((out.messages[0]!['content'] as Record<string, unknown>[])[0]!['thinkingSignature']).toBe('')
  })

  it('leaves foreign-provider reasoning untouched', () => {
    const foreign = unsignedAssistant('some-other-provider')
    const input = contextOf([foreign])
    const out = recoverUnsignedThinkingSignatures(input) as unknown as { messages: Record<string, unknown>[] }
    expect(out.messages[0]).toBe(foreign)
    const block = (out.messages[0]!['content'] as Record<string, unknown>[])[0]!
    expect(block['thinkingSignature']).toBeUndefined()
  })

  it('leaves redacted thinking blocks alone', () => {
    const redacted = unsignedAssistant(WORKBUDDY_PROVIDER)
    ;(redacted['content'] as Record<string, unknown>[])[0]!['redacted'] = true
    const out = recoverUnsignedThinkingSignatures(contextOf([redacted])) as unknown as { messages: Record<string, unknown>[] }
    expect(out.messages[0]).toBe(redacted)
    expect(WORKBUDDY_MODEL_IDENTITY).toBe('workbuddy')
  })

  it('leaves empty thinking blocks alone', () => {
    const empty = unsignedAssistant(WORKBUDDY_PROVIDER)
    ;(empty['content'] as Record<string, unknown>[])[0]!['thinking'] = '   '
    const out = recoverUnsignedThinkingSignatures(contextOf([empty])) as unknown as { messages: Record<string, unknown>[] }
    expect(out.messages[0]).toBe(empty)
    expect((out.messages[0]!['content'] as Record<string, unknown>[])[0]!['thinkingSignature']).toBeUndefined()
  })
})
