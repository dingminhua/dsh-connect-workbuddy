/**
 * Display labels for accounts across every selection surface (#541).
 *
 * The rule (user requirement, 2026-12-26): never mask the upstream's human
 * name. Show the FULL upstream name; when a private local alias is set, show
 * 「alias · full name」. Only when the upstream name is genuinely empty fall
 * back to the numbered default (账号 1 / Account 1), numbered by the account
 * management list (stable ordinal), never by a ranked pool's row position.
 * Colliding final labels get a numeric suffix; unique aliases are already
 * numbered by the Host writer, this is the display-side safety net for
 * duplicates in one document.
 *
 * Internal account ids and token material are never part of a label.
 *
 * @module dsh-connect-workbuddy/client/account-labels
 */

import { resolveAccountLabels, uniqueAlias, type AccountLabelSpec } from '../account-alias.ts'
import type { WorkBuddySettingsKey } from './locales.ts'

export type Translate = (key: WorkBuddySettingsKey, params?: Record<string, string | number>) => string

export interface LabeledAccount {
  id: string
  /** Full upstream human-readable name (may be '' when the upstream gave none). */
  accountName?: string
  /** Private local alias, when set. */
  alias?: string
  /** 1-based ordinal on the account management list. */
  ordinal?: number
}

/**
 * Labels keyed by account id for one region's account set.
 *
 * When a caller passes an older Host payload where NO account carries an
 * alias or ordinal, raw names are kept verbatim (and blank ones render as the
 * existing unnamed placeholder) so a legacy Host looks exactly as it did.
 * Once the structured fields are present, the new rule applies to the list.
 */
export function accountDisplayLabels(
  accounts: readonly LabeledAccount[],
  t: Translate,
): Map<string, string> {
  const structured = accounts.some(account =>
    (typeof account.alias === 'string' && account.alias.trim() !== '')
    || typeof account.ordinal === 'number')
  if (!structured) {
    const legacy = new Map<string, string>()
    for (const account of accounts) {
      const name = typeof account.accountName === 'string' ? account.accountName : ''
      legacy.set(account.id, name === '' ? t('row.accountUnnamed') : name)
    }
    return legacy
  }
  // Number a colliding ALIAS first (in management-list order), before the
  // full name is attached: two accounts aliased “Work” become
  // “Work · Zhang” and “Work 2 · Li”, matching the Host writer's numbering.
  const ordered = accounts
    .map((account, index) => ({ account, index }))
    .sort((left, right) => {
      const lo = typeof left.account.ordinal === 'number' && Number.isFinite(left.account.ordinal)
        ? left.account.ordinal : Number.MAX_SAFE_INTEGER
      const ro = typeof right.account.ordinal === 'number' && Number.isFinite(right.account.ordinal)
        ? right.account.ordinal : Number.MAX_SAFE_INTEGER
      return lo - ro || left.index - right.index
    })
  const usedAliases = new Set<string>()
  const uniqueAliases = new Map<string, string>()
  for (const { account } of ordered) {
    const alias = typeof account.alias === 'string' ? account.alias.trim() : ''
    if (alias === '') continue
    const unique = uniqueAlias(alias, usedAliases)
    usedAliases.add(unique)
    uniqueAliases.set(account.id, unique)
  }
  // `resolveAccountLabels` uses a non-empty `alias` verbatim as the label, so
  // drop the raw alias from these specs: we compose the visible base below and
  // only use the resolver for final-label collision numbering + ordering.
  interface ComposedSpec extends AccountLabelSpec { accountName?: string }
  const composedSpecs: ComposedSpec[] = accounts.map(account => ({
    id: account.id,
    ...account.ordinal === undefined ? {} : { ordinal: account.ordinal },
    ...account.accountName === undefined ? {} : { accountName: account.accountName },
  }))
  return resolveAccountLabels(composedSpecs, (account, index) => {
    const fullName = typeof account.accountName === 'string' ? account.accountName.trim() : ''
    const alias = uniqueAliases.get(account.id) ?? ''
    if (alias !== '' && fullName !== '') return `${alias} · ${fullName}`
    if (alias !== '') return alias
    if (fullName !== '') return fullName
    const ordinal = typeof account.ordinal === 'number' && Number.isFinite(account.ordinal)
      ? account.ordinal : index + 1
    return t('row.accountDefaultLabel', { index: ordinal })
  })
}

/**
 * Resolve one account's visible label from an already-built map, falling back
 * to the raw full upstream name (never an internal id) or the unnamed copy.
 */
export function accountDisplayLabel(
  labels: ReadonlyMap<string, string>,
  id: string | undefined,
  fallbackName: string | undefined,
  t: Translate,
): string {
  if (id !== undefined) {
    const label = labels.get(id)
    if (label !== undefined && label !== '') return label
  }
  const name = typeof fallbackName === 'string' ? fallbackName.trim() : ''
  return name === '' ? t('row.accountUnnamed') : name
}
