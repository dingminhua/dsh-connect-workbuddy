import type { WorkBuddySettingsKey } from './locales.ts'

export interface ChatSnapshot {
  readonly legacy?: { readonly nodes: readonly unknown[] }
  readonly order?: readonly string[]
  readonly nodes?: {
    values?(): readonly unknown[]
    get?(key: string): unknown
  }
}

interface AssistantMessage {
  messageId?: unknown
  turn?: unknown
  usage?: { workbuddyCredits?: unknown } | undefined
  interrupted?: unknown
}

function assistantMessage(value: unknown): AssistantMessage | undefined {
  if (typeof value !== 'object' || value === null || !('kind' in value)) return undefined
  if (value.kind === 'assistant') return value as AssistantMessage
  if (value.kind !== 'assistant-step' || !('data' in value)) return undefined
  const data = value.data as {
    status?: unknown
    turn?: unknown
    usage?: AssistantMessage['usage']
    finalNode?: AssistantMessage
  } | undefined
  const final = data?.finalNode
  if (!final || data.status === 'running') return undefined
  return {
    messageId: final.messageId,
    turn: data.turn,
    usage: final.usage ?? data.usage,
    interrupted: data.status === 'interrupted' || final.interrupted === true,
  }
}

function chatNodes(snapshot: ChatSnapshot): readonly unknown[] | undefined {
  if (snapshot.legacy?.nodes !== undefined) return snapshot.legacy.nodes
  // DSH 0.3.0-rc.2 removed legacy. Collapsed steps can still carry charges,
  // so prefer all materialized nodes over the visible keys in order.
  const store = snapshot.nodes
  if (typeof store?.values === 'function') return store.values()
  if (typeof store?.get === 'function') return snapshot.order?.map(store.get.bind(store))
  return undefined
}

interface TurnCredits {
  amount?: number
  incomplete: boolean
}

const creditFormat = new Intl.NumberFormat('en-US', { maximumFractionDigits: 3 })

// The live store keeps its identity across updates. Index each published
// array once, shared by all mounted footer components.
const indexes = new WeakMap<readonly unknown[], Map<string, TurnCredits>>()

/** Read the recorded WorkBuddy model charges in the turn owning this message. */
export function turnCreditsForMessage(nodes: readonly unknown[], messageId: string): TurnCredits | undefined {
  let index = indexes.get(nodes)
  if (index === undefined) {
    index = new Map()
    const turns = new Map<number, TurnCredits>()
    for (const value of nodes) {
      const message = assistantMessage(value)
      if (typeof message?.turn !== 'number') continue
      const { messageId, turn, usage, interrupted } = message
      let credits = turns.get(turn)
      if (credits === undefined) {
        credits = { incomplete: false }
        turns.set(turn, credits)
      }
      if (typeof messageId === 'string') {
        if (index.has(messageId)) continue
        index.set(messageId, credits)
      }
      const amount = usage?.workbuddyCredits
      if (amount === undefined) continue
      if (typeof amount === 'number' && Number.isFinite(amount) && amount >= 0) {
        const total = (credits.amount ?? 0) + amount
        if (Number.isFinite(total)) credits.amount = total
        else credits.incomplete = true
      } else {
        credits.incomplete = true
      }
      if (interrupted === true) credits.incomplete = true
    }
    indexes.set(nodes, index)
  }
  return index.get(messageId)
}

interface FooterProps {
  readonly messageId: string
  readonly t: (key: WorkBuddySettingsKey, params?: Record<string, unknown>) => string
  readonly useChat?: <Value>(selector: (snapshot: ChatSnapshot) => Value) => Value
}

/** Older Web hosts can declare the actions slot without providing the Chat reader. */
export function WorkBuddyTurnCredits({ useChat, ...owner }: FooterProps) {
  return useChat === undefined ? null : <TurnCreditReading {...owner} useChat={useChat} />
}

function TurnCreditReading({ messageId, useChat, t }: FooterProps & Required<Pick<FooterProps, 'useChat'>>) {
  const label = useChat(snapshot => {
    const nodes = chatNodes(snapshot)
    if (nodes === undefined) return undefined
    const credits = turnCreditsForMessage(nodes, messageId)
    if (credits?.amount === undefined) return undefined
    if (credits.amount === 0) return t('row.footerCreditsZeroReported')
    const amount = credits.amount > 0 && credits.amount < 0.001 ? '<0.001' : creditFormat.format(credits.amount)
    return t(credits.incomplete ? 'row.footerCreditsPartial' : 'row.footerCredits', { amount })
  })
  return label === undefined ? null : <span className="dsm-workbuddy-turn-footer-credits">{label}</span>
}
