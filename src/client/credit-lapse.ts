/**
 * "These credits are about to be lost, and when" — one answer for every surface.
 *
 * Three surfaces warn about lapsing credit: the pool table's row, the composer's
 * account row, and the card's banner above the account list. Until issue #346
 * each of them read `expiringSoon` directly, which is the ONE-OFF half of the
 * question only. The pool had meanwhile started RANKING by a monthly reset as a
 * deadline (issue #344), so the table could promote an account to first place
 * because 312 points would be erased at tonight's reset while that row said
 * nothing was lapsing — one screen describing the same facts two ways, and the
 * ordering losing the argument.
 *
 * WHY A SUM AND NOT A REPLACEMENT. The two halves stay separate on the wire
 * because they are different upstream facts: a gift EXPIRES and is gone, a
 * monthly package RESETS and renews while its unspent points are erased. What
 * they share is the only thing a warning is about — the points disappear after
 * that instant. So the row prints the sum, which is the amount actually at
 * stake, and the hover names whichever deadline comes first.
 *
 * The BALANCE is a separate argument rather than a field, because the three
 * documents spell it differently (`credits` on the two account rows, `total` on
 * the card's credit answer). Passing it explicitly keeps this module from
 * having to know three shapes — and, more importantly, keeps the "was it ever
 * read?" test impossible to get wrong by picking the wrong field.
 *
 * @module dsh-connect-workbuddy/client/credit-lapse
 */

/** The deadline fields every credit document carries, whatever else it says. */
export interface LapsingAmounts {
  readonly expiringSoon?: number | undefined
  readonly nearestExpiryMs?: number | undefined
  readonly resettingSoon?: number | undefined
  readonly nearestResetMs?: number | undefined
}

/** What a surface can say about lapsing credit, or nothing at all. */
export interface CreditLapse {
  /** One-off expiries plus monthly resets inside the window. Always > 0 here. */
  readonly amount: number
  /** The earliest of those deadlines, when the document named one. */
  readonly earliestMs?: number
  /** The monthly part of `amount`; `0` when only one-off packages lapse. */
  readonly monthly: number
}

/**
 * The lapsing amount for one account, or `undefined` when there is nothing to say.
 *
 * Returns `undefined` in exactly two situations, both deliberate:
 *
 * - **the balance was never read** (`balance` undefined). "Nothing is lapsing"
 *   is a measurement, and claiming one for an account nobody measured would let
 *   a row that should read "—" assert the user's credits are safe;
 * - **both halves are absent or zero**. A document that states neither says
 *   nothing about lapsing, and the nearest deadline alone must never trigger a
 *   warning: those are the nearest deadlines across ALL packages, so a fully
 *   healthy account carries dates for months out. That line of date is
 *   precisely what 5.20.22 removed from the pool table.
 *
 * Every other case produces a positive `amount`, so callers can key purely off
 * `undefined` versus defined and keep the old `> 0` trigger behaviour.
 */
export function lapsingOf(
  balance: number | undefined,
  amounts: LapsingAmounts,
): CreditLapse | undefined {
  if (balance === undefined) return undefined
  const oneOff = amounts.expiringSoon ?? 0
  const monthly = amounts.resettingSoon ?? 0
  const amount = oneOff + monthly
  if (!(amount > 0)) return undefined
  // The hover wants the SOONEST deadline of the two, because that is the one
  // that decides when the warning stops being true.
  const candidates = [amounts.nearestExpiryMs, amounts.nearestResetMs]
    .filter((value): value is number => value !== undefined && Number.isFinite(value))
  return {
    amount,
    ...candidates.length === 0 ? {} : { earliestMs: Math.min(...candidates) },
    monthly,
  }
}
