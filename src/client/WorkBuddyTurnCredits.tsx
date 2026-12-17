import type { WorkBuddySettingsKey } from './locales.ts'

interface ChatSnapshot {
  readonly legacy?: { readonly nodes: readonly unknown[] }
}

interface TurnCredits {
  amount?: number
  incomplete: boolean
}

const creditFormat = new Intl.NumberFormat('en-US', { maximumFractionDigits: 3 })

// The legacy reader is the host's message presentation projection. Index
// each published array once, shared by all mounted footer components.
const indexes = new WeakMap<readonly unknown[], Map<string, TurnCredits>>()

/** Read the recorded WorkBuddy model charges in the turn owning this message. */
export function turnCreditsForMessage(nodes: readonly unknown[], messageId: string): TurnCredits | undefined {
  let index = indexes.get(nodes)
  if (index === undefined) {
    index = new Map()
    const turns = new Map<number, TurnCredits>()
    for (const value of nodes) {
      if (typeof value !== 'object' || value === null) continue
      const { kind, messageId, turn, usage, interrupted } = value as {
        kind?: unknown
        messageId?: unknown
        turn?: unknown
        usage?: { workbuddyCredits?: unknown }
        interrupted?: unknown
      }
      if (kind !== 'assistant' || typeof turn !== 'number') continue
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
    const nodes = snapshot.legacy?.nodes
    if (nodes === undefined) return undefined
    const credits = turnCreditsForMessage(nodes, messageId)
    if (credits?.amount === undefined) return undefined
    if (credits.amount === 0) return t('row.footerCreditsZeroReported')
    const amount = credits.amount > 0 && credits.amount < 0.001 ? '<0.001' : creditFormat.format(credits.amount)
    return t(credits.incomplete ? 'row.footerCreditsPartial' : 'row.footerCredits', { amount })
  })
  return label === undefined ? null : <span className="dsm-workbuddy-turn-footer-credits">{label}</span>
}
