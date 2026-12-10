import type { Context } from '@deepseek-ai/cordis'
import { SlotCore } from '@deepseek-ai/dsh-client-ui-slots'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { WorkBuddyTurnCredits } from '../src/client/WorkBuddyTurnCredits.tsx'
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
  function t(key: WorkBuddySettingsKey, params?: Record<string, unknown>) {
    return zh[key].replace('{amount}', String(params?.amount))
  }
  return renderToStaticMarkup(<WorkBuddyTurnCredits messageId={messageId} t={t} useChat={select => select({ legacy: { nodes } })} />)
}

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
  expect(footer('free', nodes)).toContain('本轮消耗 0 积分')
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
