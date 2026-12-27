/**
 * Popconfirm-style inline alias editor for one account row (#541).
 *
 * The pencil sits beside the account name. Clicking it opens a small anchored
 * popover (portaled to the viewport by the parent) instead of pushing a new
 * line into the table. Saving or clearing closes it and updates every label.
 *
 * @module dsh-connect-workbuddy/client/AccountAliasEditor
 */

import { useEffect, useRef, useState } from 'react'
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
  account: AliasEditorAccount
  /** Viewport rect of the pencil button that opened this popover. */
  anchor: { top: number; left: number; bottom: number; right: number }
  /** Called after a verified write with the stored alias (null = cleared). */
  onChanged: (accountId: string, alias: string | null) => void
  /** Ask the card to re-read its usage document so every surface updates. */
  onRefresh?: () => void | Promise<unknown>
  /** Keep the parent’s outside-close guards locked while a write is in flight. */
  onBusyChange?: (busy: boolean) => void
  /** Close this popover (after a successful write or cancel). */
  onClose: () => void
}

function validationMessage(reason: AccountAliasError, t: Translate): string {
  switch (reason) {
    case 'too-long': return t('row.accountAliasErrorTooLong')
    case 'control': return t('row.accountAliasErrorControl')
    case 'bidi': return t('row.accountAliasErrorBidi')
    default: return t('row.accountAliasErrorInvalid')
  }
}

export function AccountAliasEditor(props: AccountAliasEditorProps): ReturnType<typeof h> | null {
  const { t, region, account, anchor, onChanged, onRefresh, onBusyChange, onClose } = props
  const saved = account.alias ?? ''
  const [draft, setDraft] = useState(saved)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      onBusyChange?.(false)
    }
  }, [onBusyChange])

  const updateBusy = (next: boolean): void => {
    setBusy(next)
    onBusyChange?.(next)
  }

  const ordinal = typeof account.ordinal === 'number' && Number.isFinite(account.ordinal) ? account.ordinal : 1
  const upstreamName = account.accountName.trim() !== ''
    ? account.accountName
    : t('row.accountDefaultLabel', { index: ordinal })

  const viewportWidth = typeof window === 'undefined' ? 1024 : window.innerWidth
  const viewportHeight = typeof window === 'undefined' ? 768 : window.innerHeight
  const width = Math.min(320, Math.max(240, viewportWidth - 16))
  const left = Math.max(8, Math.min(anchor.left, viewportWidth - width - 8))
  const gap = 6
  const estimatedHeight = 178
  const placement = anchor.bottom + gap + estimatedHeight <= viewportHeight
    || anchor.top - gap - estimatedHeight < 8
    ? 'bottom'
    : 'top'
  const top = placement === 'bottom' ? anchor.bottom + gap : anchor.top - gap - estimatedHeight

  async function submit(clear: boolean): Promise<void> {
    const raw = clear ? '' : draft
    const parsed = clear ? ({ ok: true, alias: null } as const) : normalizeAccountAlias(raw)
    if (!parsed.ok) {
      setError(validationMessage(parsed.reason, t))
      return
    }
    updateBusy(true)
    setError(undefined)
    try {
      const response = await fetch(resolveRequestUrl(withWorkBuddyRegion(ACCOUNT_ALIAS_PATH, region)), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ accountId: account.accountId, alias: parsed.alias }),
      })
      const body = await response.json().catch(() => undefined) as
        | { accountId?: unknown; alias?: unknown; error?: unknown; reason?: unknown }
        | undefined
      if (!mounted.current) return
      if (!response.ok) {
        if (body?.error === 'invalid-account-alias' && typeof body.reason === 'string') {
          updateBusy(false)
          setError(validationMessage(body.reason as AccountAliasError, t))
          return
        }
        if (body?.error === 'account-not-found') {
          updateBusy(false)
          setError(t('row.accountAliasErrorAccount'))
          return
        }
        if (response.status === 404 || response.status === 405 || response.status === 503) {
          updateBusy(false)
          setError(t('row.accountAliasErrorUnavailable'))
          return
        }
        throw new Error(typeof body?.error === 'string' && body.error !== '' ? body.error : t('row.requestFailed'))
      }
      if (body === undefined || (body.alias !== null && typeof body.alias !== 'string')) {
        throw new Error(t('row.requestFailed'))
      }
      const stored = body.alias
      updateBusy(false)
      onChanged(account.accountId, stored)
      // Refresh in the background: the local override already updates every
      // label, and a slow usage read must not hold the popconfirm open.
      void Promise.resolve().then(() => onRefresh?.()).catch(() => undefined)
      onClose()
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : t('row.requestFailed')
      updateBusy(false)
      setError(t('row.accountAliasSaveFailed', { reason }))
    }
  }

  return h('div', {
    className: 'dsm-workbuddy-pool-alias-popover',
    role: 'dialog',
    'aria-label': t('row.accountAliasEditTitle'),
    'data-placement': placement,
    style: { top: `${top}px`, left: `${left}px`, width: `${width}px` },
  },
    h('div', { className: 'dsm-workbuddy-pool-alias-popover-head' },
      h('span', { className: 'dsm-workbuddy-pool-alias-popover-title' }, t('row.accountAliasEditTitle')),
      h('span', { className: 'dsm-workbuddy-pool-alias-popover-identity' },
        t('row.accountAliasOriginal', { accountName: upstreamName })),
    ),
    h('input', {
      type: 'text',
      className: 'dsm-workbuddy-pool-alias-input',
      value: draft,
      placeholder: t('row.accountAliasPlaceholder'),
      'aria-label': t('row.accountAliasInputAria', { accountName: upstreamName }),
      disabled: busy,
      autoFocus: true,
      onChange: (event: { currentTarget: { value: string } }) => {
        setDraft(event.currentTarget.value)
        setError(undefined)
      },
      onKeyDown: (event: { key: string; preventDefault: () => void; stopPropagation: () => void }) => {
        if (event.key === 'Enter') {
          event.preventDefault()
          void submit(false)
        } else if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          if (!busy) onClose()
        }
      },
    }),
    error === undefined ? null : h('p', { className: 'dsm-workbuddy-pool-alias-error', role: 'alert' }, error),
    h('div', { className: 'dsm-workbuddy-pool-alias-popover-actions' },
      h('button', {
        type: 'button',
        className: 'dsm-btn dsm-btn-outline dsm-workbuddy-pool-alias-clear',
        disabled: busy || saved === '',
        onClick: () => { void submit(true) },
      }, t('row.accountAliasClear')),
      h('span', { className: 'dsm-workbuddy-pool-alias-popover-buttons' },
        h('button', {
          type: 'button',
          className: 'dsm-btn dsm-btn-outline dsm-workbuddy-pool-alias-cancel',
          disabled: busy,
          onClick: onClose,
        }, t('row.accountAliasCancel')),
        h('button', {
          type: 'button',
          className: 'dsm-btn dsm-btn-primary dsm-workbuddy-pool-alias-save',
          disabled: busy || draft === saved,
          onClick: () => { void submit(false) },
        }, busy ? t('row.accountAliasSaving') : t('row.accountAliasSave')),
      ),
    ),
  )
}
