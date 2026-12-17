/**
 * #438 — the ledger is opt-in, so the statistics tab must expose a real switch.
 * A config field nobody can reach is a feature nobody can turn on: this pins the
 * full read/write chain from the card to the Host and back.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  nextRegionCreditLedger,
  regionCreditLedgerOf,
} from '../src/status-paths.ts'

const cardSource = readFileSync(
  fileURLToPath(new URL('../src/client/WorkBuddyCard.tsx', import.meta.url)),
  'utf8',
)
const hostDepsSource = readFileSync(
  fileURLToPath(new URL('../src/index.ts', import.meta.url)),
  'utf8',
)

describe('regionCreditLedgerOf', () => {
  it('is per-region and absent reads OFF', () => {
    expect(regionCreditLedgerOf({}, 'cn')).toBe(false)
    const value = { regions: { cn: { creditLedger: true } } }
    expect(regionCreditLedgerOf(value, 'cn')).toBe(true)
    expect(regionCreditLedgerOf(value, 'global')).toBe(false)
  })
})

describe('nextRegionCreditLedger', () => {
  it('changes only that flag of that slot, leaving sibling fields intact', () => {
    const value = { regions: { cn: { enabled: true, imageToolEnabled: true }, global: { enabled: false } } }
    const next = nextRegionCreditLedger(value, 'cn', true) as any
    expect(next.cn.creditLedger).toBe(true)
    expect(next.cn.enabled).toBe(true)
    expect(next.cn.imageToolEnabled).toBe(true)
    expect(next.global.enabled).toBe(false)
    expect(regionCreditLedgerOf({ regions: next }, 'cn')).toBe(true)
  })
})

describe('the statistics tab renders a working switch', () => {
  it('wires the checkbox to the per-region toggle and the Host answer', () => {
    // Its OWN class, not the shared `.dsm-workbuddy-pref-check` contract the
    // credit-switch suite selects on ("exactly one switch").
    expect(cardSource).toContain('dsm-workbuddy-credit-ledger-check')
    expect(cardSource).toContain('toggleCreditLedger(activeRegion')
    expect(cardSource).toContain('creditLedgerOn(activeRegion)')
    expect(cardSource).toContain('writeRegionCreditLedger(')
  })

  it('the Host carries the committed value back so the box cannot render stale', () => {
    expect(hostDepsSource).toContain('creditLedgerEnabled: region => regionStateOf(current(), region).creditLedger === true')
  })
})

describe('turning the switch off hides the statistics without deleting them', () => {
  it('the panel is disabled when the ledger is off, and shows a re-enable hint', () => {
    expect(cardSource).toContain('disabled={!signedIn || !creditLedgerOn(activeRegion)}')
    const panelSource = readFileSync(
      fileURLToPath(new URL('../src/client/WorkBuddyLedgerPanel.tsx', import.meta.url)),
      'utf8',
    )
    // Disabled clears `answer` and skips the fetch (see the effect's early
    // return), so no old rows render; the hint tells the user the data is kept.
    expect(panelSource).toContain('if (disabled) {')
    expect(panelSource).toContain('setAnswer(undefined)')
    expect(panelSource).toContain("{disabled\n        ? <p className=\"dsm-workbuddy-ledger-disabled\">")
  })
})
