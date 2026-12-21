/**
 * One account's "cannot serve right now" reason, as a short localized label.
 *
 * Extracted from `AccountPool.tsx` (where the pool table first needed it) so the
 * composer panel's account table states the SAME thing about the SAME account:
 * two tables on one screen giving different names to one measurement is how a
 * user learns to trust neither. This module depends only on the translate
 * function and the exclusion union, so both callers can share it — and it stays
 * testable without a Host.
 */
import type { WorkBuddyWebPoolExclusion } from '../status-paths.ts'
import type { Translate } from './searched-paths.ts'

/** The exclusion label for one account, or undefined when it is usable. */
export function exclusionText(
  t: Translate,
  excludedBy: WorkBuddyWebPoolExclusion | undefined,
): string | undefined {
  switch (excludedBy) {
    case 'credential-expired': return t('row.poolExcludedExpired')
    case 'rate-limited': return t('row.poolExcludedRateLimited')
    // Its own label, NOT `rate-limited`: the account is fine and the model is
    // loaded, and calling that "被限流" next to the account's name is what sent
    // issue #56's reporter looking for a bad account.
    case 'model-busy': return t('row.poolExcludedModelBusy')
    case 'out-of-credit': return t('row.poolExcludedOutOfCredit')
    // #376: proactive exclusion — the account still has credits, just below the
    // user's own safety line. Its own label so it is not confused with "见底".
    case 'below-credit-floor': return t('row.poolExcludedBelowFloor')
    case 'credential-rejected': return t('row.poolExcludedRejected')
    case 'account-restricted': return t('row.poolExcludedAccountRestricted')
    // These four used to be folded into 'credential-rejected', which made the
    // name column contradict the probe column right beside it: "被拒绝，请重新
    // 登录" next to "连不上上游——这是网络问题" (that probe label is now
    // cause-neutral; see `locales.ts`). They now reuse the probe labels, so one
    // measurement yields one consistent story.
    case 'not-found': return t('row.probeNotFound')
    case 'unavailable': return t('row.probeUnavailable')
    case 'failed': return t('row.probeFailed')
    case 'unusable': return t('row.poolExcludedUnusable')
    default: return undefined
  }
}
