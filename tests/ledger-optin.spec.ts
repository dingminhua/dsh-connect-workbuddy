/**
 * #438 — the ledger must be LOCAL, OPTIONAL and READ-ONLY-STATISTICS:
 *   - opt-IN, default off, so an existing config writes no ledger file;
 *   - the statistics route stays a pure read in either state;
 *   - no account id / token / upstream response is written, and the file is
 *     capped in size and age (see ledger-store-retention.spec.ts).
 * A config predating the switch must behave EXACTLY as before.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { regionStateOf } from '../src/index.ts'

const source = readFileSync(
  fileURLToPath(new URL('../src/index.ts', import.meta.url)),
  'utf8',
)

describe('credit ledger opt-in', () => {
  it('reads OFF when the switch is absent — an upgrade writes no new file', () => {
    expect(regionStateOf({}, 'cn').creditLedger).toBeUndefined()
    expect(regionStateOf({ regions: { cn: { enabled: true } } }, 'cn').creditLedger).toBeUndefined()
    expect(regionStateOf({ regions: { global: { enabled: true } } }, 'global').creditLedger).toBeUndefined()
  })

  it('is per-region: a CN opt-in never starts the global ledger', () => {
    const on = { regions: { cn: { creditLedger: true } } }
    expect(regionStateOf(on, 'cn').creditLedger).toBe(true)
    expect(regionStateOf(on, 'global').creditLedger).toBeUndefined()
  })

  it('explicit false is OFF, same as absent', () => {
    expect(regionStateOf({ regions: { cn: { creditLedger: false } } }, 'cn').creditLedger).toBe(false)
  })

  it('declares the schema default OFF — verified against the declaration, not a config read', () => {
    // A config-level assertion passes no matter what the field defaults to, so
    // pin the declaration itself (same technique as image-tool-optin.spec.ts).
    expect(source).toContain('creditLedger: z.boolean().default(false).description(')
  })

  it('wires the write gate as === true, not !== false', () => {
    // Getting this backwards turns the ledger ON for every upgraded user. The
    // read side must stay ungated so already-recorded days remain visible.
    expect(source).toContain('regionStateOf(current(), region).creditLedger === true')
    // PR #448: the ledger is keyed by hashed accountId, not shared per region.
    expect(source).toContain('readLedger: (region, accountId) => readLedger(region, accountId),')
    expect(source).toContain('writeLedgerDay(region, accountId, snapshot)')
  })
})
