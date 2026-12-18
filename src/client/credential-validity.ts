/**
 * One account's login validity, reduced to the few facts a row can draw.
 *
 * The pool row answers "can this account serve right now"; this module answers a
 * different question that no row stated: **how much longer does its sign-in
 * last**. Both timestamps already arrive from the Host — `expiresAtMs` from the
 * credential document and `lastRefreshAtMs`, the upstream's own issuance time —
 * and the proportion between them is the only honest basis for a bar. Comparing
 * the expiry against a guessed lifetime would draw a full bar on an account that
 * was re-signed-in yesterday and an empty one on an account signed in a month
 * ago, which is exactly backwards.
 *
 * @module dsh-connect-workbuddy/client/credential-validity
 */

import type { Translate } from './searched-paths.ts'
import type { WorkBuddyCredentialOwner } from '../credential-owner.ts'

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * Below this many days the bar changes colour.
 *
 * Deliberately the same idea as the Host's own early-refresh window
 * `min(5 days, lifetime x 25%)`: while the region's automatic-refresh switch is
 * on, the Host refreshes a renewable credential that is inside this window.
 * Desktop and imported credentials stay read-only; legacy unknown records are
 * renewable. With the
 * switch off the bar still warns that expiry is approaching, but the Host only
 * refreshes an expired plugin login. Stated as a plain number here because the
 * bar is a hint, not a scheduler; the Host owns the decision.
 */
export const VALIDITY_WARN_DAYS = 5

export interface CredentialValidity {
  /**
   * Whole days left, rounded UP, and only meaningful at 1 or more.
   *
   * A sub-day remainder is 0: 「还剩 1 天」 for two hours left would overstate the
   * time by most of a day, and the copy has a separate form for that case.
   */
  daysLeft: number
  /** The credential is past its expiry: the bar is empty and the text says so. */
  expired: boolean
  /**
   * Fraction of the credential's own lifetime still left, 0–1.
   *
   * ABSENT when the issuance time is unknown (an imported or legacy record):
   * there is nothing to scale by, and a default would invent a lifetime the
   * upstream never stated. Callers then draw the text without a bar.
   */
  remaining: number | undefined
  /** `01/07` — the expiry, in the reader's own short-date convention. */
  expiresLabel: string
  /** `12/09` — when this credential was last issued, when that is known. */
  issuedLabel: string | undefined
  /** Whether the remaining lifetime is short enough to colour the bar. */
  urgent: boolean
}

/**
 * Short month/day, matching the row's other dates (`formatShortClock` without the
 * clock): the year is never ambiguous here, because a login lifetime is weeks.
 */
function shortDate(value: number): string {
  return new Intl.DateTimeFormat(undefined, { month: '2-digit', day: '2-digit' }).format(new Date(value))
}

/**
 * `undefined` when the row has no readable credential, so the caller renders
 * nothing rather than a zero — a zero bar on every unchecked account would say
 * "expired" about something nobody measured.
 */
export function credentialValidity(
  expiresAtMs: number | undefined,
  issuedAtMs: number | undefined,
  nowMs: number,
): CredentialValidity | undefined {
  if (expiresAtMs === undefined || !Number.isFinite(expiresAtMs) || expiresAtMs <= 0) return undefined
  const left = expiresAtMs - nowMs
  const expired = left <= 0
  const lifetime = issuedAtMs === undefined || issuedAtMs <= 0 ? 0 : expiresAtMs - issuedAtMs
  const remaining = lifetime > 0 ? Math.min(1, Math.max(0, left / lifetime)) : undefined
  return {
    // Floor-of-ceil: anything under a day reads as 0 so the copy can say
    // 「今天到期」 instead of claiming a whole day that is nearly gone.
    daysLeft: left < DAY_MS ? 0 : Math.ceil(left / DAY_MS),
    expired,
    remaining,
    expiresLabel: shortDate(expiresAtMs),
    issuedLabel: issuedAtMs !== undefined && issuedAtMs > 0 ? shortDate(issuedAtMs) : undefined,
    urgent: !expired && left <= VALIDITY_WARN_DAYS * DAY_MS,
  }
}

/**
 * The row's two lines of copy.
 *
 * Kept out of the component so the expired / today / counting forms stay in one
 * place: the bar and the sentence must agree, and a second site re-deriving
 * "0 days left" would sooner or later disagree with this one.
 */
export function credentialValidityText(
  t: Translate,
  validity: CredentialValidity,
): { head: string, issued: string } {
  const head = validity.expired
    ? t('row.poolValidityExpired')
    : validity.daysLeft === 0
      ? t('row.poolValidityDueToday')
      : t('row.poolValidityLeft', { days: String(validity.daysLeft) })
  // The second line always has something to say: when the issuance time is
  // unknown it states that, because a blank line would look like a rendering
  // gap on exactly the accounts (imported or legacy records) where the reader
  // should be told the plugin cannot answer.
  return {
    head,
    issued: validity.issuedLabel === undefined
      ? t('row.poolValidityRenewedUnknown')
      : t('row.poolValidityRenewed', { date: validity.issuedLabel }),
  }
}

/**
 * The owner tag's visible word and its hover hint. The tag sits beside the
 * renewal date and tells the reader whether this row is the plugin's own
 * renewable session or a read-only credential from another source.
 */
export function credentialOwnerText(
  t: Translate,
  owner: WorkBuddyCredentialOwner,
): { label: string, hint: string } {
  switch (owner) {
    case 'plugin':
      return { label: t('row.poolOwnerPlugin'), hint: t('row.poolOwnerPluginHint') }
    case 'desktop':
      return { label: t('row.poolOwnerDesktop'), hint: t('row.poolOwnerDesktopHint') }
    case 'import':
      return { label: t('row.poolOwnerImport'), hint: t('row.poolOwnerImportHint') }
    case 'unknown':
      return { label: t('row.poolOwnerUnknown'), hint: t('row.poolOwnerUnknownHint') }
  }
}
