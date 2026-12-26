/**
 * Account-page editor for private local aliases (#541).
 *
 * Lists every account of the active region with its ORIGINAL upstream name
 * (never an internal id) and a separate Save / Clear action per account.
 * Saving is validated with the same pure rule as the Host, posted to the
 * protected alias route, and reflected immediately through `onChanged`; the
 * card's next usage refresh then confirms the stored value. Clearing restores
 * the full upstream name (or the numbered default when the upstream gave none).
 *
 * @module dsh-connect-workbuddy/client/AccountAliasEditor
 */

import { useEffect, useState } from 'react'
import { createElement as h } from 'react'
import { ACCOUNT_ALIAS_PATH, withWorkBuddyRegion, type WorkBuddyWebRegion } from '../status-paths.ts'
import { normalizeAccountAlias, type AccountAliasError } from '../account-alias.ts'
import { resolveRequestUrl } from './request-url.ts'
import type { Translate } from './account-labels.ts'

export interface AliasEditorAccount {
  accountId: string
  /** Full upstream human-readable name; '' when the upstream supplied none. */
  accountName: string
  alias?: string
  ordinal?: number
}

export interface AccountAliasEditorProps {
  t: Translate
  region: WorkBuddyWebRegion
  /** Every account of this region, already ordered by account-management ordinal. */
  accounts: readonly AliasEditorAccount[]
  /** Called after a verified write with the stored alias (null = cleared). */
  onChanged: (accountId: string, alias: string | null) => void
  /** Ask the card to re-read its usage document so every surface updates. */
  onRefresh?: () => void | Promise<unknown>
}

function validationMessage(reason: AccountAliasError, t: Translate): string {
  switch (reason) {
    case 'too-long': return t('row.accountAliasErrorTooLong')
    case 'control': return t('row.accountAliasErrorControl')
    case 'bidi': return t('row.accountAliasErrorBidi')
    default: return t('row.accountAliasErrorInvalid')
  }
}

interface EditorState {
  draft: string
  busy: boolean
  error: string | undefined
  notice: string | undefined
}

export function AccountAliasEditor(props: AccountAliasEditorProps): ReturnType<typeof h> | null {
  const { t, region, accounts, onChanged, onRefresh } = props
  const [states, setStates] = useState<Record<string, EditorState>>({})
  useEffect(() => { setStates({}) }, [region])

  // Once the parent reflects a stored value, drop a now-clean draft so the
  // controlled input is driven by the authoritative alias again.
  useEffect(() => {
    setStates(previous => {
      let changed = false
      const next = { ...previous }
      for (const account of accounts) {
        const state = next[account.accountId]
        if (state === undefined) continue
        if (state.draft === (account.alias ?? '') && !state.busy && state.error === undefined && state.notice === undefined) {
          delete next[account.accountId]
          changed = true
        }
      }
      return changed ? next : previous
    })
  }, [accounts])

  const patch = (accountId: string, update: Partial<EditorState>): void => {
    setStates(previous => {
      const current: EditorState = previous[accountId] ?? { draft: '', busy: false, error: undefined, notice: undefined }
      return { ...previous, [accountId]: { ...current, ...update } }
    })
  }
  const draftOf = (account: AliasEditorAccount): string => states[account.accountId]?.draft ?? account.alias ?? ''

  async function submit(account: AliasEditorAccount, clear: boolean): Promise<void> {
    const id = account.accountId
    const raw = clear ? '' : draftOf(account)
    const parsed = clear ? ({ ok: true, alias: null } as const) : normalizeAccountAlias(raw)
    if (!parsed.ok) {
      patch(id, { error: validationMessage(parsed.reason, t), notice: undefined })
      return
    }
    patch(id, { busy: true, error: undefined, notice: undefined })
    try {
      const response = await fetch(resolveRequestUrl(withWorkBuddyRegion(ACCOUNT_ALIAS_PATH, region)), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ accountId: id, alias: parsed.alias }),
      })
      const body = await response.json().catch(() => undefined) as
        | { accountId?: unknown; alias?: unknown; error?: unknown; reason?: unknown }
        | undefined
      if (!response.ok) {
        if (body?.error === 'invalid-account-alias' && typeof body.reason === 'string') {
          patch(id, { busy: false, error: validationMessage(body.reason as AccountAliasError, t) })
          return
        }
        if (body?.error === 'account-not-found') {
          patch(id, { busy: false, error: t('row.accountAliasErrorAccount') })
          return
        }
        if (response.status === 404 || response.status === 405 || response.status === 503) {
          patch(id, { busy: false, error: t('row.accountAliasErrorUnavailable') })
          return
        }
        throw new Error(typeof body?.error === 'string' && body.error !== '' ? body.error : t('row.requestFailed'))
      }
      if (body === undefined || (body.alias !== null && typeof body.alias !== 'string')) {
        throw new Error(t('row.requestFailed'))
      }
      const stored = body.alias
      setStates(previous => ({
        ...previous,
        [id]: {
          draft: stored ?? '',
          busy: false,
          error: undefined,
          notice: stored === null ? t('row.accountAliasCleared') : t('row.accountAliasSaved'),
        },
      }))
      onChanged(id, stored)
      // Refresh in the background: the local override already updates every
      // label, and a slow usage read must not hold the editor busy.
      void Promise.resolve(onRefresh?.()).catch(() => undefined)
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : t('row.requestFailed')
      patch(id, { busy: false, error: t('row.accountAliasSaveFailed', { reason }) })
    }
  }

  if (accounts.length === 0) return null
  return h('div', { className: 'dsm-workbuddy-pool-aliases' },
    h('h3', { className: 'dsm-workbuddy-pool-aliases-title' }, t('row.accountAliasesTitle')),
    h('p', { className: 'dsm-workbuddy-pool-note' }, t('row.accountAliasesHint')),
    ...accounts.map((account, index) => {
      const id = account.accountId
      const state = states[id]
      const ordinal = typeof account.ordinal === 'number' && Number.isFinite(account.ordinal) ? account.ordinal : index + 1
      const upstreamName = account.accountName.trim() !== ''
        ? account.accountName
        : t('row.accountDefaultLabel', { index: ordinal })
      const saved = account.alias ?? ''
      const draft = draftOf(account)
      const busy = state?.busy === true
      const dirty = draft !== saved
      return h('div', { key: id, className: 'dsm-workbuddy-pool-alias-row' },
        h('div', { className: 'dsm-workbuddy-pool-alias-identity' },
          t('row.accountAliasOriginal', { accountName: upstreamName })),
        h('div', { className: 'dsm-workbuddy-pool-alias-controls' },
          h('input', {
            type: 'text',
            className: 'dsm-workbuddy-pool-alias-input',
            value: draft,
            placeholder: t('row.accountAliasPlaceholder'),
            'aria-label': t('row.accountAliasInputAria', { accountName: upstreamName }),
            disabled: busy,
            onChange: (event: { currentTarget: { value: string } }) => {
              patch(id, { draft: event.currentTarget.value, error: undefined, notice: undefined })
            },
          }),
          h('button', {
            type: 'button',
            className: 'dsm-btn dsm-btn-outline dsm-workbuddy-pool-alias-save',
            disabled: busy || !dirty,
            onClick: () => { void submit(account, false) },
          }, busy ? t('row.accountAliasSaving') : t('row.accountAliasSave')),
          h('button', {
            type: 'button',
            className: 'dsm-btn dsm-btn-outline dsm-workbuddy-pool-alias-clear',
            disabled: busy || saved === '',
            onClick: () => { void submit(account, true) },
          }, t('row.accountAliasClear')),
        ),
        state?.error === undefined ? null : h('p', { className: 'dsm-workbuddy-pool-error dsm-workbuddy-pool-alias-error', role: 'alert' }, state.error),
        state?.notice === undefined ? null : h('p', { className: 'dsm-workbuddy-pool-alias-status', role: 'status' }, state.notice),
      )
    }),
  )
}
