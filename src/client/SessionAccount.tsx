import { useEffect, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import {
  SESSION_ACCOUNT_PATH,
  withWorkBuddyRegion,
  type WorkBuddySessionAccountAvailability,
  type WorkBuddySessionAccountUnavailableReason,
  type WorkBuddyWebRegion,
} from '../status-paths.ts'
import { effectiveCompactComposerOf, subscribeHostCompactComposer } from './compact-composer.ts'
import { resolveRequestUrl } from './request-url.ts'
import {
  useEffectiveModelSelection,
  type ModelSelectionProjectionLike,
  type SessionModelFallbackSource,
} from './session-model-selection.ts'
import { WORKBUDDY_COMPOSER_PROVIDERS } from './ComposerCredits.tsx'
import type { WorkBuddyCardInjected } from './WorkBuddyCard.tsx'
import { accountDisplayLabels } from './account-labels.ts'
import { formatShortClock } from './account-state.ts'
import { formatCredits } from './credit-format.ts'
import { notifySessionAccountChanged } from './session-account-events.ts'

type Copy = WorkBuddyCardInjected['t']
interface Props { region: WorkBuddyWebRegion; t: Copy }
interface MenuAccount {
  id: string
  /** Legacy pre-localized label from an older Host (masked in #539). */
  label?: string
  accountName?: string
  alias?: string
  ordinal?: number
  available?: boolean
  availability?: WorkBuddySessionAccountAvailability
}
interface Menu {
  main: string; child: string; choice: string; served?: string
  pool: boolean; accounts: MenuAccount[]
}
interface Owner {
  session: string; t: Copy; locked: boolean; dismiss(): void; reportFailure(message: string): void
  useProjection(key: 'modelSelection'): ModelSelectionProjectionLike
  modelSelectionFallback?: SessionModelFallbackSource
  settingsScope?: WorkBuddyCardInjected['settingsScope']
}

/**
 * The composer menu is mounted on open, so the first fetch used to arrive
 * after the host had already painted its own rows — the session row appeared
 * last and shifted the menu. Keep the last answer per session/region/model so
 * re-opening is immediate, while still refreshing in the background.
 */
const menuCache = new Map<string, Menu>()
const MENU_CACHE_LIMIT = 12

/** Test seam: each mounted menu should start from a clean cache. */
export function resetSessionAccountCache(): void {
  menuCache.clear()
}

function cacheKeyOf(region: WorkBuddyWebRegion, model: string | undefined, session: string | undefined): string | undefined {
  if (session === undefined) return undefined
  return `${session}\u0000${region}\u0000${model ?? ''}`
}

function readCachedMenu(key: string | undefined): Menu | undefined {
  return key === undefined ? undefined : menuCache.get(key)
}

function rememberMenu(key: string | undefined, menu: Menu): void {
  if (key === undefined) return
  if (menuCache.has(key)) menuCache.delete(key)
  menuCache.set(key, menu)
  while (menuCache.size > MENU_CACHE_LIMIT) {
    const oldest = menuCache.keys().next().value
    if (oldest === undefined) break
    menuCache.delete(oldest)
  }
}

function reasonText(reason: WorkBuddySessionAccountUnavailableReason | undefined, retryAtMs: number | undefined, t: Copy): string | undefined {
  if (reason === undefined) return undefined
  if (reason === 'rate-limited' && retryAtMs !== undefined) {
    return t('sessionAccount.reason.rate-limited-at', { time: formatShortClock(retryAtMs) })
  }
  switch (reason) {
    case 'not-pool-member': return t('sessionAccount.reason.not-pool-member')
    case 'credential-expired': return t('sessionAccount.reason.credential-expired')
    case 'rate-limited': return t('sessionAccount.reason.rate-limited')
    case 'out-of-credit': return t('sessionAccount.reason.out-of-credit')
    case 'below-credit-floor': return t('sessionAccount.reason.below-credit-floor')
    case 'credential-rejected': return t('sessionAccount.reason.credential-rejected')
    case 'account-restricted': return t('sessionAccount.reason.account-restricted')
    case 'model-busy': return t('sessionAccount.reason.model-busy')
    case 'unusable': return t('sessionAccount.reason.unusable')
    case 'not-found': return t('sessionAccount.reason.not-found')
    case 'unavailable': return t('sessionAccount.reason.unavailable')
    case 'failed': return t('sessionAccount.reason.failed')
  }
}

function snapshotText(account: MenuAccount, t: Copy): string {
  const availability = account.availability
  if (availability === undefined) return ''
  const parts: string[] = []
  if (availability.credits !== undefined) parts.push(t('sessionAccount.snapshot.credits', { credits: formatCredits(availability.credits) }))
  if (availability.tokenExpiresAtMs > 0) parts.push(t('sessionAccount.snapshot.expires', { time: formatShortClock(availability.tokenExpiresAtMs) }))
  if (availability.retryAtMs !== undefined) parts.push(t('sessionAccount.snapshot.cooldown', { time: formatShortClock(availability.retryAtMs) }))
  if (availability.readOnly) {
    const reason = availability.readOnlyReason ?? 'unknown'
    const key = reason === 'desktop'
      ? 'sessionAccount.readOnly.desktop'
      : reason === 'import'
        ? 'sessionAccount.readOnly.import'
        : 'sessionAccount.readOnly.unknown'
    parts.push(t('sessionAccount.snapshot.readOnly', { reason: t(key) }))
  }
  return parts.join(t('sessionAccount.detailSeparator'))
}

function optionLabel(account: MenuAccount, label: string, t: Copy): string {
  const reason = reasonText(account.availability?.reason, account.availability?.retryAtMs, t)
  if (reason !== undefined) return `${label} — ${reason}`
  const snapshot = snapshotText(account, t)
  return snapshot === '' ? label : `${label} · ${snapshot}`
}

/** The host menu's right chevron, drawn inline so no icon package is required. */
function Chevron({ expanded }: { expanded: boolean }): ReactElement {
  return <svg
    className="dsm-workbuddy-session-chevron"
    data-expanded={expanded ? 'true' : 'false'}
    width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false"
  >
    <path d="M6 3.5 10.5 8 6 12.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
}

export function AccountMenu(props: Owner) {
  const [, setRevision] = useState(0)
  useEffect(() => {
    const unsubscribeScope = props.settingsScope?.subscribe(() => setRevision(value => value + 1))
    const unsubscribeHost = subscribeHostCompactComposer(() => setRevision(value => value + 1))
    return () => { unsubscribeScope?.(); unsubscribeHost() }
  }, [props.settingsScope])
  const projection = props.useProjection('modelSelection')
  // Match DSH's model picker on brand-new blank ordinary sessions: when the
  // loaded session projection has neither `next` nor `lastUsed`, fall back to
  // the shared catalog default so the user can choose an account before
  // switching models. Unknown projection/subagent classification stays off.
  const selected = useEffectiveModelSelection(projection, props.session, props.modelSelectionFallback)
  const region = selected === undefined ? undefined : WORKBUDDY_COMPOSER_PROVIDERS[selected.provider]
  if (region !== undefined && effectiveCompactComposerOf(props.settingsScope?.getSnapshot().value, region)) return null
  const model = selected?.model
  return region ? <AccountChoices key={props.session + region + (model ?? '')} region={region} model={model} t={props.t} owner={props} /> : null
}

export function AccountChoices({ region, model, t, owner }: Props & { model?: string | undefined; owner?: Owner }) {
  const session = owner?.session
  const key = cacheKeyOf(region, model, session)
  // A cached answer paints the complete row immediately; the background read
  // below then refreshes it in place without changing the menu's row count.
  const [menu, setMenu] = useState<Menu | undefined>(() => readCachedMenu(key))
  const [busy, setBusy] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [failed, setFailed] = useState(false)
  // Match the host menu’s keyboard model: arrows open/move, Home/End jump,
  // and Escape returns focus to the trigger.
  const triggerRef = useRef<HTMLButtonElement>(null)
  const submenuRef = useRef<HTMLDivElement>(null)
  const focusOnExpand = useRef<'first' | 'last' | null>(null)
  const enabledOptions = (): HTMLButtonElement[] => Array.from(
    submenuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]:not(:disabled)') ?? [],
  )
  const focusOption = (index: number): void => {
    const items = enabledOptions()
    if (items.length === 0) return
    const normalized = (index + items.length) % items.length
    items[normalized]?.focus()
  }
  const closeMenu = (): void => {
    setExpanded(false)
    triggerRef.current?.focus()
  }
  useEffect(() => {
    if (!expanded || focusOnExpand.current === null) return
    focusOption(focusOnExpand.current === 'first' ? 0 : -1)
    focusOnExpand.current = null
  }, [expanded])
  async function request(data: object, signal?: AbortSignal): Promise<Menu> {
    const response = await fetch(resolveRequestUrl(withWorkBuddyRegion(SESSION_ACCOUNT_PATH, region)), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session, ...model === undefined ? {} : { model }, ...data }),
      ...signal && { signal },
    })
    if (!response.ok) throw new Error('session-account')
    const result = await response.json()
    if (!Array.isArray(result?.accounts) || typeof result.choice !== 'string' || typeof result.pool !== 'boolean') throw new Error('session-account')
    return result
  }
  useEffect(() => {
    const controller = new AbortController()
    void request({}, controller.signal).then(result => {
      if (controller.signal.aborted) return
      rememberMenu(key, result)
      setMenu(result)
    }, () => { if (!controller.signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [region, model, session])
  async function save(field: string, value: string) {
    setBusy(true)
    setFailed(false)
    try {
      const result = await request({ field, value })
      rememberMenu(key, result)
      setMenu(result)
      // A session choice change is visible immediately to the composer readout:
      // its cached balance belongs to the previous choice and must be cleared.
      if (session !== undefined && owner !== undefined) notifySessionAccountChanged(region, session)
      owner?.dismiss()
    } catch {
      setFailed(true)
      owner?.reportFailure(t('sessionAccount.failure'))
    } finally { setBusy(false) }
  }
  if (owner && menu === undefined) {
    // Same geometry as a host menu row, so the fourth row is present on the
    // first frame instead of popping in after the host's three rows.
    return <button type="button" role="menuitem" className="dsm-workbuddy-session-trigger" disabled aria-busy="true" aria-expanded="false">
      <span className="dsm-workbuddy-session-trigger-label">{t('sessionAccount.title')}</span>
      <span className="dsm-workbuddy-session-trigger-value">{failed ? t('sessionAccount.failure') : t('sessionAccount.loading')}</span>
      <Chevron expanded={false} />
    </button>
  }
  if (!menu) return failed ? <span role='alert'>{t('sessionAccount.failure')}</span> : null
  // Full upstream name, or 「alias · full name」; numbered fallback only when
  // the upstream gave no name. A pre-#541 Host that only sends `label` keeps
  // its own answer rather than being rendered as unnamed (#541).
  const displayLabels = accountDisplayLabels(menu.accounts.map(account => ({
    id: account.id,
    accountName: account.accountName ?? account.label ?? '',
    ...account.alias === undefined ? {} : { alias: account.alias },
    ...account.ordinal === undefined ? {} : { ordinal: account.ordinal },
  })), t)
  const accountLabel = (account: MenuAccount, index: number): string => {
    if (account.accountName === undefined && account.ordinal === undefined && account.alias === undefined
      && typeof account.label === 'string' && account.label !== '') return account.label
    return displayLabels.get(account.id) ?? t('row.accountUnnamed')
  }
  const accountOptions = menu.accounts.map((account, index) => {
    const label = accountLabel(account, index)
    const reason = reasonText(account.availability?.reason, account.availability?.retryAtMs, t)
    return {
      id: account.id,
      label,
      available: account.available !== false && account.availability?.available !== false,
      detail: reason ?? snapshotText(account, t),
      optionLabel: optionLabel(account, label, t),
    }
  })
  const autoAvailable = accountOptions.some(option => option.available)
  const options = [
    { id: 'follow', label: t('sessionAccount.follow'), available: true, detail: '', optionLabel: t('sessionAccount.follow') },
    ...menu.pool ? [{
      id: 'auto',
      label: t('sessionAccount.auto'),
      available: autoAvailable,
      detail: autoAvailable ? '' : t('sessionAccount.autoUnavailable'),
      optionLabel: autoAvailable ? t('sessionAccount.auto') : `${t('sessionAccount.auto')} — ${t('sessionAccount.autoUnavailable')}`,
    }] : [],
    ...accountOptions,
  ]
  const name = (id: string) => options.find(item => item.id === id)?.label ?? t('sessionAccount.missing')
  if (owner) return <>
    <button ref={triggerRef} type="button" role="menuitem" aria-expanded={expanded} aria-haspopup="menu"
      className="dsm-workbuddy-session-trigger" disabled={busy || owner.locked}
      onClick={() => setExpanded(value => !value)}
      onKeyDown={event => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault()
          event.stopPropagation()
          if (expanded) focusOption(event.key === 'ArrowDown' ? 0 : -1)
          else {
            focusOnExpand.current = event.key === 'ArrowDown' ? 'first' : 'last'
            setExpanded(true)
          }
        } else if (event.key === 'Escape' && expanded) {
          event.preventDefault()
          event.stopPropagation()
          closeMenu()
        }
      }}>
      <span className="dsm-workbuddy-session-trigger-label">{t('sessionAccount.title')}</span>
      <span className="dsm-workbuddy-session-trigger-value">{name(menu.choice)}</span>
      <Chevron expanded={expanded} />
    </button>
    {expanded && <div ref={submenuRef} className="dsm-workbuddy-session-submenu" role="menu" aria-label={t('sessionAccount.title')}
      onKeyDown={event => {
        const items = enabledOptions()
        const current = items.indexOf(document.activeElement as HTMLButtonElement)
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          closeMenu()
          return
        }
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') return
        event.preventDefault()
        event.stopPropagation()
        if (event.key === 'Home') focusOption(0)
        else if (event.key === 'End') focusOption(-1)
        else if (event.key === 'ArrowDown') focusOption(current < 0 ? 0 : current + 1)
        else focusOption(current < 0 ? -1 : current - 1)
      }}>
      {menu.served && <div className="dsm-workbuddy-session-status" role="presentation">
        <span className="dsm-workbuddy-session-status-label">{t('sessionAccount.served')}</span>
        <span className="dsm-workbuddy-session-status-value" title={name(menu.served)}>{name(menu.served)}</span>
      </div>}
      <div className="dsm-workbuddy-session-options" role="none">
        {options.map(({ id, label, available, detail }) => <button type="button" role="menuitemradio" key={id}
          aria-checked={id === menu.choice} className="dsm-workbuddy-session-option"
          disabled={busy || owner.locked || !available} onClick={() => void save('choice', id)}>
          <span className="dsm-workbuddy-session-check" aria-hidden="true">
            {id === menu.choice && <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
              <path d="M3 8.5l3.2 3.2L13 5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
            </svg>}
          </span>
          <span className="dsm-workbuddy-session-option-copy">
            <span className="dsm-workbuddy-session-option-label">{id === 'auto' && id === menu.choice ? t('sessionAccount.again') : label}</span>
            {detail === '' ? null : <span className="dsm-workbuddy-session-option-detail">{detail}</span>}
          </span>
        </button>)}
      </div>
    </div>}
  </>
  return <fieldset disabled={busy} className="dsm-workbuddy-session-account">
    <legend>{t('sessionAccount.title')}</legend>
    {(['main', 'child'] as const).map(field => <label key={field}>{t(`sessionAccount.${field}`)}{' '}
      <select value={menu[field]} onChange={e => void save(field, e.currentTarget.value)}>
        {!options.some(o => o.id === menu[field]) && menu[field] !== 'inherit' && <option disabled value={menu[field]}>{t('sessionAccount.missing')}</option>}
        {field === 'child' && <option value='inherit'>{t('sessionAccount.inherit')}</option>}
        {options.map(({ id, available, optionLabel }) => <option key={id} value={id} disabled={!available}>{optionLabel}</option>)}
      </select></label>)}
    {failed && <span role='alert'>{t('sessionAccount.failure')}</span>}
  </fieldset>
}
