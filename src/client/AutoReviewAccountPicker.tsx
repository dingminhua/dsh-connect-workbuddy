import { useState } from 'react'
import { createElement as h } from 'react'
import {
  nextRegionAutoReviewAccountId,
  regionAutoReviewAccountIdOf,
  type WorkBuddyWebAccount,
  type WorkBuddyWebRegion,
} from '../status-paths.ts'
import { writeRegionAutoReviewAccountId, type WorkBuddyAccountScope } from './account-selection.ts'
import { accountDisplayLabels, type Translate } from './account-labels.ts'

export interface AutoReviewAccountPickerProps {
  region: WorkBuddyWebRegion
  t: Translate
  settingsScope?: WorkBuddyAccountScope | undefined
  accounts: readonly WorkBuddyWebAccount[]
  /** Host-authoritative value; empty follows the normal session/global route. */
  hostValue?: string | undefined
  disabled?: boolean
  onChanged?: () => void
}

/**
 * DSH auto-review reuses the reviewed Session id but is a separate caller with
 * its own quota. This picker pins only that caller to an account; the main
 * session's account preference and pool rotation stay untouched (#625).
 */
export function AutoReviewAccountPicker(props: AutoReviewAccountPickerProps) {
  const { region, t, settingsScope, accounts, hostValue, disabled, onChanged } = props
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const value = typeof hostValue === 'string'
    ? hostValue
    : regionAutoReviewAccountIdOf(settingsScope?.getSnapshot().value, region)
  const labels = accountDisplayLabels(accounts, t)
  const known = accounts.some(account => account.id === value)

  async function choose(accountId: string): Promise<void> {
    if (settingsScope === undefined) return
    setSaving(true)
    setError(undefined)
    try {
      const regions = nextRegionAutoReviewAccountId(settingsScope.getSnapshot().value, region, accountId)
      const slot = regions[region]
      await writeRegionAutoReviewAccountId(
        settingsScope,
        region,
        accountId,
        typeof slot === 'object' && slot !== null ? slot as Record<string, unknown> : {},
      )
      onChanged?.()
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : t('row.requestFailed'))
    } finally {
      setSaving(false)
    }
  }

  return h('label', { className: 'dsm-workbuddy-pref' },
    h('span', { className: 'dsm-workbuddy-pref-copy' },
      h('span', { className: 'dsm-workbuddy-pref-label' }, t('row.autoReviewAccount')),
      h('span', { className: 'dsm-workbuddy-pref-hint' }, t('row.autoReviewAccountHint')),
    ),
    h('select', {
      className: 'dsm-workbuddy-pool-select',
      value,
      disabled: disabled === true || settingsScope === undefined || saving,
      onChange: (event: { currentTarget: { value: string } }) => { void choose(event.currentTarget.value) },
    },
      h('option', { value: '' }, t('row.autoReviewAccountFollow')),
      ...accounts.map(account => h('option', {
        key: account.id,
        value: account.id,
      }, labels.get(account.id) ?? account.accountName)),
      value !== '' && !known
        ? h('option', { value }, t('row.autoReviewAccountMissing'))
        : null,
    ),
    error === undefined ? null : h('span', { role: 'alert' }, error),
  )
}
