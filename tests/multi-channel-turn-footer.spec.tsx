import type { Context } from '@deepseek-ai/cordis'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { WorkBuddyTurnCredits, turnCreditsForMessage, type ChatSnapshot } from '../src/client/WorkBuddyTurnCredits.tsx'
import { zh } from '../src/client/locales.ts'
import type { WorkBuddySettingsKey } from '../src/client/locales.ts'

function t(key: WorkBuddySettingsKey, params?: Record<string, unknown>) {
  return zh[key].replace('{amount}', String(params?.amount))
}

function chatFooter(messageId: string, snapshot: ChatSnapshot) {
  return renderToStaticMarkup(<WorkBuddyTurnCredits messageId={messageId} t={t} useChat={select => select(snapshot)} />)
}

/** One step carrying an arbitrary usage record (including another channel's keys). */
function step(messageId: string, turn: number, usage: Record<string, unknown> | undefined, status = 'settled') {
  const finalNode = messageId === '' ? undefined : { kind: 'assistant', messageId, turn, usage }
  return {
    kind: 'assistant-step',
    data: {
      status,
      turn,
      ...(usage === undefined ? {} : { usage }),
      ...(finalNode === undefined ? {} : { finalNode }),
    },
  }
}

it('renders WorkBuddy total in a turn shared with another channel, whichever messageId the host passes', () => {
  const nodes = [
    step('other-prev', 1, { traeCredits: 81 }),
    step('wb-1', 2, { workbuddyCredits: 3.5 }),
    step('trae-mid', 2, { traeCredits: 0.4, inputTokens: 100 }),
    step('wb-2', 2, { workbuddyCredits: 4.5 }),
    step('trae-closing', 2, { traeCredits: 0.6 }),
    step('wb-next-turn', 3, { workbuddyCredits: 99 }),
  ]
  const snapshot = { order: ['trae-closing'], nodes: { values: () => nodes, get: () => nodes[0] } }
  // The host's turn tail passes the CLOSING reply's messageId, which may belong
  // to the other channel; WorkBuddy's own total for the turn must still render.
  expect(chatFooter('trae-closing', snapshot)).toContain('WorkBuddy · 本轮消耗 8 积分')
  expect(chatFooter('wb-1', snapshot)).toContain('WorkBuddy · 本轮消耗 8 积分')
  // A turn with no WorkBuddy charge at all never borrows another channel's figure.
  const turn1OnlyForeign = { nodes: { values: () => [step('x', 5, { traeCredits: 2 })] } }
  expect(chatFooter('x', turn1OnlyForeign)).toBe('')
  // Same accumulator shared across both channels' message ids in one turn.
  expect(turnCreditsForMessage(nodes, 'trae-closing')).toBe(turnCreditsForMessage(nodes, 'wb-1'))
})

it('reads data-wrapped assistant nodes as well as root-level ones when channels are mixed', () => {
  const wrapped = [
    { kind: 'assistant', messageId: 'a1', data: { status: 'settled', turn: 1, usage: { workbuddyCredits: 1.25 } } },
    { kind: 'assistant', messageId: 'foreign', data: { status: 'settled', turn: 1, usage: { traeCredits: 9 } } },
    { kind: 'assistant', messageId: 'a2', data: { status: 'settled', turn: 1, usage: { workbuddyCredits: 2.75 } } },
  ]
  expect(chatFooter('a2', { legacy: { nodes: wrapped } })).toContain('WorkBuddy · 本轮消耗 4 积分')
})

it('skips a running assistant node and falls back to finalNode.turn when data.turn is absent', () => {
  const nodes = [
    { kind: 'assistant', messageId: 'running-msg', data: { status: 'running', turn: 4, usage: { workbuddyCredits: 99 } } },
    { kind: 'assistant-step', data: { status: 'settled', finalNode: { kind: 'assistant', messageId: 'm1', turn: 4, usage: { workbuddyCredits: 2 } } } },
  ]
  expect(chatFooter('m1', { nodes: { values: () => nodes } })).toContain('WorkBuddy · 本轮消耗 2 积分')
})

it('marks the reading partial when an interrupted step lacks the workbuddyCredits key', () => {
  const nodes = [
    step('ok', 1, { workbuddyCredits: 1.5 }),
    { kind: 'assistant-step', data: { status: 'interrupted', turn: 1, usage: { inputTokens: 10 }, finalNode: { messageId: 'part', turn: 1, usage: { inputTokens: 10 } } } },
  ]
  expect(chatFooter('ok', { nodes: { values: () => nodes } })).toContain('WorkBuddy · 本轮已报 1.5 积分')
})

it('isolates a failing assistant-actions registration so the remaining slots still register', async () => {
  const registeredSlots: string[] = []
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {})
  const ctx = {
    slots: {
      inject: (slot: string, register: () => unknown) => {
        if (slot === 'conversation.chat.assistant-actions') {
          throw new Error('simulated host slot rejection')
        }
        return register() ?? (() => {})
      },
      register: (options: { name: string }) => {
        registeredSlots.push(options.name)
        return () => {}
      },
      spec: () => undefined,
    },
    locale: { register: () => () => {}, bind: () => () => '' },
    effect: (fn: () => unknown) => { void fn; return () => {} },
    get: () => undefined,
  } as unknown as Context
  try {
    const { apply } = await import('../src/client/index.tsx')
    apply(ctx)
    expect(registeredSlots).toContain('settings.section')
  } finally {
    errorSpy.mockRestore()
    infoSpy.mockRestore()
  }
})
