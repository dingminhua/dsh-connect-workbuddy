import type { Context } from '@deepseek-ai/cordis'
import { SlotCore } from './slot-core.ts'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { WorkBuddyTurnCredits, type ChatSnapshot } from '../src/client/WorkBuddyTurnCredits.tsx'
import { zh } from '../src/client/locales.ts'
import type { WorkBuddySettingsKey } from '../src/client/locales.ts'

function reply(messageId: string, turn: number, workbuddyCredits?: number | null) {
  return {
    kind: 'assistant',
    messageId,
    turn,
    usage: { inputTokens: 20, outputTokens: 3, workbuddyCredits },
  }
}

function footer(messageId: string, nodes: readonly unknown[]) {
  return chatFooter(messageId, { legacy: { nodes } })
}

function chatFooter(messageId: string, snapshot: ChatSnapshot) {
  function t(key: WorkBuddySettingsKey, params?: Record<string, unknown>) {
    return zh[key].replace('{amount}', String(params?.amount))
  }
  return renderToStaticMarkup(<WorkBuddyTurnCredits messageId={messageId} t={t} useChat={select => select(snapshot)} />)
}

function step(finalNode: ReturnType<typeof reply>) {
  return { kind: 'assistant-step', data: { status: 'settled', turn: finalNode.turn, finalNode } }
}

it('counts hidden steps once and refreshes the total when the live store publishes new nodes', () => {
  const first = step(reply('first', 2, 0.1))
  const last = step(reply('last', 2, 0.7))
  let nodes = [
    step(reply('other', 1, 81)),
    first, first, last,
    { kind: 'assistant-step', data: { status: 'running', turn: 2, usage: { workbuddyCredits: 5 } } },
    { ...step(reply('tool', 2, 8)), kind: 'tool-call' },
  ]
  const snapshot = { order: ['last'], nodes: { values: () => nodes, get: () => last } }
  expect(chatFooter('last', snapshot)).toContain('本轮消耗 0.8 积分')
  expect(chatFooter('first', snapshot)).toContain('本轮消耗 0.8 积分')
  expect(chatFooter('unknown', snapshot)).toBe('')
  nodes = [last]
  expect(chatFooter('last', snapshot)).toContain('本轮消耗 0.7 积分')
})

it('preserves settlement labels on chat steps and skips replies without charges', () => {
  const nodes = [
    step(reply('zero', 1, 0)), step(reply('small', 2, 0.0001)),
    { kind: 'assistant-step', data: {
      status: 'interrupted', turn: 3, usage: { workbuddyCredits: 0.01 }, finalNode: { messageId: 'partial' },
    } },
    step(reply('unknown', 4, null)), step(reply('bad', 4, -1)), step(reply('known', 4, 1)),
    step(reply('missing', 5)), { kind: 'assistant-step' }, null,
  ]
  const snapshot = { nodes: { values: () => nodes } }
  expect(chatFooter('zero', snapshot)).toContain('上游报告 0 积分（实际扣费未确认）')
  expect(chatFooter('small', snapshot)).toContain('本轮消耗 &lt;0.001 积分')
  expect(chatFooter('partial', snapshot)).toContain('本轮已报 0.01 积分')
  expect(chatFooter('known', snapshot)).toContain('本轮已报 1 积分')
  expect(chatFooter('missing', snapshot)).toBe('')
})

it('prefers the legacy projection and can read hosts exposing only order and get', () => {
  const snapshot = { order: ['key'], nodes: { get: (key: string) => key === 'key' ? step(reply('id', 1, 2)) : undefined } }
  expect(chatFooter('id', snapshot)).toContain('本轮消耗 2 积分')
  expect(chatFooter('id', { ...snapshot, legacy: { nodes: [reply('id', 1, 3)] } })).toContain('本轮消耗 3 积分')
  expect(chatFooter('id', {})).toBe('')
})

it('renders only the owning turn and includes WorkBuddy calls before tools or a provider change', () => {
  const nodes = [
    reply('other-turn', 1, 81),
    reply('first-call', 2, 0.1),
    reply('second-call', 2, 0.7),
    reply('final-reply', 2),
  ]
  expect(footer('final-reply', nodes)).toContain('WorkBuddy · 本轮消耗 0.8 积分')
  expect(footer('other-turn', nodes)).toContain('WorkBuddy · 本轮消耗 81 积分')
})

it('renders zero, partial settlement and sub-thousandth credits without inventing historical usage', () => {
  const nodes = [
    reply('history', 1),
    reply('free', 2, 0),
    reply('unreported', 3, null),
    reply('settled', 3, 0.01),
    reply('small', 4, 0.0001),
    reply('missing', 5, null),
  ]
  expect(footer('history', nodes)).toBe('')
  expect(footer('free', nodes)).toContain('上游报告 0 积分（实际扣费未确认）')
  expect(footer('settled', nodes)).toContain('本轮已报 0.01 积分')
  expect(footer('small', nodes)).toContain('本轮消耗 &lt;0.001 积分')
  expect(footer('missing', nodes)).toBe('')
})

it('registers a single contribution in the finalized assistant actions slot', async () => {
  const name = 'conversation.chat.assistant-actions'
  const core = new SlotCore()
  const registry = core as unknown as {
    register(options: { name: string; children?: Record<string, unknown> }, component: unknown): () => void
    entries(name: string): readonly { options: { id?: string }; component: unknown }[]
  }
  registry.register({ name: 'root', children: { [name]: { kind: 'list', scope: 'session' } } }, () => null)
  const dispose: Array<() => void> = []
  const ctx = {
    slots: {
      inject: (slot: string, register: () => () => void) => {
        if (slot !== name) return () => {}
        const release = register()
        dispose.push(release)
        return release
      },
      register: registry.register.bind(core),
    },
    locale: { register: () => () => {}, bind: () => () => '' },
    effect: () => () => {},
    get: () => undefined,
  } as unknown as Context
  const { apply } = await import('../src/client/index.tsx')
  try {
    apply(ctx)
    const entries = registry.entries(name)
    expect(entries).toHaveLength(1)
    expect(entries[0]?.options.id).toBe('dsh-connect-workbuddy-turn-credits')
    expect(entries[0]?.component).toBe(WorkBuddyTurnCredits)
  } finally {
    for (const release of dispose) release()
  }
  expect(registry.entries(name)).toHaveLength(0)
})
