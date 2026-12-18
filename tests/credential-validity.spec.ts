/**
 * The row's login-validity block, as arithmetic rather than as pixels.
 *
 * Every case here is a state a real account reaches, and the point of each one
 * is the READING it produces: a credential two hours from expiry must not
 * advertise a day, a credential with no issuance time must not get an invented
 * bar, and an account nobody measured must render nothing at all. Those three
 * are the misreadings the block could cause, so they are the three the suite
 * refuses.
 *
 * The translator returns `key|param=value` instead of wording, so each
 * assertion names the message the module CHOSE — the copy can be rewritten
 * without touching this file, and a silent switch from 「还剩」 to 「今天到期」
 * still fails.
 */
import { describe, expect, it } from 'vitest'
import {
  VALIDITY_WARN_DAYS,
  credentialOwnerText,
  credentialValidity,
  credentialValidityText,
} from '../src/client/credential-validity.ts'

const t = (key: string, params?: Record<string, unknown>): string => {
  if (params === undefined || params === null) return key
  const parts = Object.entries(params).map(([k, v]) => `${k}=${String(v)}`)
  return [key, ...parts].join('|')
}

const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/** An arbitrary but fixed instant, so no assertion depends on the wall clock. */
const NOW = Date.UTC(2026, 4, 12, 9, 0, 0)

/** A short month/day label, as the module's own `Intl` call would produce it. */
const SHORT = /^\d{2}\/\d{2}$/

describe('credentialValidity', () => {
  describe('accounts with nothing to measure', () => {
    it('renders nothing when the row has no expiry', () => {
      expect(credentialValidity(undefined, NOW, NOW)).toBeUndefined()
    })

    it('treats a zero expiry as absent, not as 1970', () => {
      // `expiryToMs` maps an unset field to 0. Reading that as a real instant
      // would mark every such account expired.
      expect(credentialValidity(0, NOW, NOW)).toBeUndefined()
    })

    it('treats a non-finite expiry as absent', () => {
      expect(credentialValidity(Number.NaN, NOW, NOW)).toBeUndefined()
      expect(credentialValidity(Number.POSITIVE_INFINITY, NOW, NOW)).toBeUndefined()
    })
  })

  describe('an expired credential', () => {
    const validity = credentialValidity(NOW - DAY, NOW - 28 * DAY, NOW)

    it('is marked expired with an empty bar', () => {
      expect(validity?.expired).toBe(true)
      expect(validity?.remaining).toBe(0)
    })

    it('says so rather than counting negative days', () => {
      expect(credentialValidityText(t, validity!).head).toBe('row.poolValidityExpired')
    })

    it('is never also "urgent"', () => {
      expect(validity?.urgent).toBe(false)
    })

    it('is expired at the exact instant it runs out, not one millisecond later', () => {
      // `<= 0`, not `< 0`: a credential whose expiry IS now has no time left,
      // and reporting it as one second of validity would keep a dead account
      // looking usable.
      const atExpiry = credentialValidity(NOW, NOW - 28 * DAY, NOW)
      expect(atExpiry?.expired).toBe(true)
      expect(atExpiry?.remaining).toBe(0)
      expect(credentialValidityText(t, atExpiry!).head).toBe('row.poolValidityExpired')
    })
  })

  describe('the last day', () => {
    it('reports 0 days and the due-today wording two hours out', () => {
      const validity = credentialValidity(NOW + 2 * HOUR, NOW - 28 * DAY, NOW)
      expect(validity?.daysLeft).toBe(0)
      expect(credentialValidityText(t, validity!).head).toBe('row.poolValidityDueToday')
    })

    it('still reports 0 days with 23 hours to go', () => {
      // The form for a sub-day remainder exists precisely so this cannot round
      // up into a whole day the reader does not have.
      expect(credentialValidity(NOW + 23 * HOUR, NOW - 28 * DAY, NOW)?.daysLeft).toBe(0)
    })
  })

  describe('counting the days', () => {
    it('rounds a partial day up', () => {
      // 1d1h is the second day of validity as a reader counts it.
      expect(credentialValidity(NOW + DAY + HOUR, NOW - 28 * DAY, NOW)?.daysLeft).toBe(2)
    })

    it('counts a 28-day credential 23 days down', () => {
      const validity = credentialValidity(NOW + 23 * DAY, NOW - 5 * DAY, NOW)
      expect(validity?.daysLeft).toBe(23)
      expect(credentialValidityText(t, validity!).head).toBe('row.poolValidityLeft|days=23')
    })
  })

  describe('the bar proportion', () => {
    it('is the fraction of the credential lifetime still left', () => {
      // 5 days spent of 28: 23/28 left.
      expect(credentialValidity(NOW + 23 * DAY, NOW - 5 * DAY, NOW)?.remaining).toBeCloseTo(23 / 28, 10)
    })

    it('is full on a credential issued this instant', () => {
      const expires = NOW + 28 * DAY
      expect(credentialValidity(expires, NOW, NOW)?.remaining).toBeCloseTo(1, 10)
    })

    it('never exceeds 1 even when the issuance looks later than it can be', () => {
      // A clock skew between the issuing host and this one must not draw a bar
      // longer than its own track.
      expect(credentialValidity(NOW + 28 * DAY, NOW + DAY, NOW)?.remaining).toBe(1)
    })

    it('is absent when the issuance time is unknown', () => {
      // There is nothing to scale by, and a default would invent a lifetime the
      // upstream never stated — so the caller draws no bar at all.
      expect(credentialValidity(NOW + 28 * DAY, undefined, NOW)?.remaining).toBeUndefined()
      expect(credentialValidity(NOW + 28 * DAY, 0, NOW)?.remaining).toBeUndefined()
    })

    it('is absent when the issuance is not before the expiry', () => {
      // A zero-length or inverted lifetime cannot be normalised against.
      expect(credentialValidity(NOW + 28 * DAY, NOW + 28 * DAY, NOW)?.remaining).toBeUndefined()
    })
  })

  describe('the warning threshold', () => {
    it('colours the bar inside the renewal margin', () => {
      expect(credentialValidity(NOW + 3 * DAY, NOW - 25 * DAY, NOW)?.urgent).toBe(true)
    })

    it('leaves an account outside it quiet', () => {
      expect(credentialValidity(NOW + 6 * DAY, NOW - 22 * DAY, NOW)?.urgent).toBe(false)
    })

    it('uses the same margin the Host renews on', () => {
      // Not decoration: the bar goes urgent on the accounts the scheduler is
      // about to renew by itself.
      expect(VALIDITY_WARN_DAYS).toBe(5)
    })
  })

  describe('the two lines of copy', () => {
    it('carries the expiry date beside the count', () => {
      const validity = credentialValidity(NOW + 23 * DAY, NOW - 5 * DAY, NOW)
      expect(validity?.expiresLabel).toMatch(SHORT)
    })

    it('states the last issuance on the second line', () => {
      const validity = credentialValidity(NOW + 23 * DAY, NOW - 5 * DAY, NOW)
      const { issued } = credentialValidityText(t, validity!)
      expect(issued.startsWith('row.poolValidityRenewed|date=')).toBe(true)
      expect(issued.slice('row.poolValidityRenewed|date='.length)).toMatch(SHORT)
    })

    it('says the issuance is unknown instead of leaving the line blank', () => {
      // A blank line on exactly the imported and legacy records where the
      // plugin cannot answer would look like a rendering gap.
      const validity = credentialValidity(NOW + 23 * DAY, undefined, NOW)
      expect(validityTextFor(validity!).issued).toBe('row.poolValidityRenewedUnknown')
    })
  })

  describe('the owner tag', () => {
    it('names the four owners and their hover hints', () => {
      expect(credentialOwnerText(t, 'plugin')).toEqual({
        label: 'row.poolOwnerPlugin',
        hint: 'row.poolOwnerPluginHint',
      })
      expect(credentialOwnerText(t, 'desktop')).toEqual({
        label: 'row.poolOwnerDesktop',
        hint: 'row.poolOwnerDesktopHint',
      })
      expect(credentialOwnerText(t, 'import')).toEqual({
        label: 'row.poolOwnerImport',
        hint: 'row.poolOwnerImportHint',
      })
      expect(credentialOwnerText(t, 'unknown')).toEqual({
        label: 'row.poolOwnerUnknown',
        hint: 'row.poolOwnerUnknownHint',
      })
    })
  })
})

function validityTextFor(validity: NonNullable<ReturnType<typeof credentialValidity>>): ReturnType<typeof credentialValidityText> {
  return credentialValidityText(t, validity)
}
