import { useEffect, useState } from 'react'
import {
  SESSION_ACCOUNT_PATH,
  withWorkBuddyRegion,
  type WorkBuddySessionAccountAvailability,
  type WorkBuddySessionAccountUnavailableReason,
  type WorkBuddyWebRegion,
} from '../status-paths.ts'
import { resolveRequestUrl } from './request-url.ts'
import { selectedProviderOf, type ModelSelectionProjectionLike } from './ComposerCreditsGate.tsx'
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
  return parts.join(' · ')
}

function optionLabel(account: MenuAccount, label: string, t: Copy): string {
  const reason = reasonText(account.availability?.reason, account.availability?.retryAtMs, t)
  if (reason !== undefined) return `${label} — ${reason}`
  const snapshot = snapshotText(account, t)
  return snapshot === '' ? label : `${label} · ${snapshot}`
}

export function AccountMenu(props: Owner) {
  const projection = props.useProjection('modelSelection')
  const provider = selectedProviderOf(projection)
  const region = provider && WORKBUDDY_COMPOSER_PROVIDERS[provider]
  const selected = projection?.next ?? projection?.lastUsed
  const model = typeof selected?.model === 'string' ? selected.model : undefined
  return region ? <AccountChoices key={props.session + region + (model ?? '')} region={region} model={model} t={props.t} owner={props} /> : null
}

export function AccountChoices({ region, model, t, owner }: Props & { model?: string | undefined; owner?: Owner }) {
  const [menu, setMenu] = useState<Menu>()
  const [busy, setBusy] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [failed, setFailed] = useState(false)
  const session = owner?.session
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
    if (!owner && !expanded) return
    const controller = new AbortController()
    void request({}, controller.signal).then(setMenu, () => { if (!controller.signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [region, model, session, owner ? true : expanded])
  if (!owner && !expanded) return <button type='button' onClick={() => setExpanded(true)}>{t('sessionAccount.title')} ›</button>
  async function save(field: string, value: string) {
    setBusy(true)
    setFailed(false)
    try {
      setMenu(await request({ field, value }))
      // A session choice change is visible immediately to the composer readout:
      // its cached balance belongs to the previous choice and must be cleared.
      if (session !== undefined && owner !== undefined) notifySessionAccountChanged(region, session)
      owner?.dismiss()
    } catch {
      setFailed(true)
      owner?.reportFailure(t('sessionAccount.failure'))
    } finally { setBusy(false) }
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
    <button type='button' role='menuitem' aria-expanded={expanded} disabled={busy || owner.locked}
      style={{ padding: '6px 10px', cursor: 'pointer', color: 'inherit', textAlign: 'left', background: 'transparent', border: 0 }}
      onClick={() => setExpanded(value => !value)}>{t('sessionAccount.title')} · {name(menu.choice)} {expanded ? '▾' : '›'}</button>
    {expanded && <>
    {menu.served && <small>{t('sessionAccount.served')} · {name(menu.served)}</small>}
    {options.map(({ id, label, available, detail }) => <button type='button' role='menuitemradio' key={id} aria-checked={id === menu.choice}
      style={{ display: 'block', width: '100%', textAlign: 'left', padding: '6px 12px', color: 'inherit', background: 'transparent', border: 0 }}
      disabled={busy || owner.locked || !available} onClick={() => void save('choice', id)}>
      {id === menu.choice ? '✓ ' : ''}{id === 'auto' && id === menu.choice ? t('sessionAccount.again') : label}
      {detail === '' ? null : <small style={{ display: 'block', opacity: 0.75 }}>{detail}</small>}
    </button>)}
    </>}
  </>
  return <fieldset disabled={busy} style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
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
