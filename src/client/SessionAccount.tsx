import { useEffect, useState } from 'react'
import { SESSION_ACCOUNT_PATH, withWorkBuddyRegion, type WorkBuddyWebRegion } from '../status-paths.ts'
import { resolveRequestUrl } from './request-url.ts'
import { selectedProviderOf, type ModelSelectionProjectionLike } from './ComposerCreditsGate.tsx'
import { WORKBUDDY_COMPOSER_PROVIDERS } from './ComposerCredits.tsx'
import type { WorkBuddyCardInjected } from './WorkBuddyCard.tsx'
import { accountDisplayLabels } from './account-labels.ts'

type Copy = WorkBuddyCardInjected['t']
interface Props { region: WorkBuddyWebRegion; t: Copy }
interface MenuAccount {
  id: string
  /** Legacy pre-localized label from an older Host (masked in #539). */
  label?: string
  accountName?: string
  alias?: string
  ordinal?: number
}
interface Menu {
  main: string; child: string; choice: string; served?: string
  pool: boolean; accounts: MenuAccount[]
}
interface Owner {
  session: string; t: Copy; locked: boolean; dismiss(): void; reportFailure(message: string): void
  useProjection(key: 'modelSelection'): ModelSelectionProjectionLike
}

export function AccountMenu(props: Owner) {
  const provider = selectedProviderOf(props.useProjection('modelSelection'))
  const region = provider && WORKBUDDY_COMPOSER_PROVIDERS[provider]
  return region ? <AccountChoices key={props.session + region} region={region} t={props.t} owner={props} /> : null
}

export function AccountChoices({ region, t, owner }: Props & { owner?: Owner }) {
  const [menu, setMenu] = useState<Menu>()
  const [busy, setBusy] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [failed, setFailed] = useState(false)
  const session = owner?.session
  async function request(data: object, signal?: AbortSignal): Promise<Menu> {
    const response = await fetch(resolveRequestUrl(withWorkBuddyRegion(SESSION_ACCOUNT_PATH, region)), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session, ...data }),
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
  }, [region, session, owner ? true : expanded])
  if (!owner && !expanded) return <button type='button' onClick={() => setExpanded(true)}>{t('sessionAccount.title')} ›</button>
  async function save(field: string, value: string) {
    setBusy(true)
    setFailed(false)
    try {
      setMenu(await request({ field, value }))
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
  const accountOptions = menu.accounts.map((account, index) => ({ id: account.id, label: accountLabel(account, index) }))
  const options = [{ id: 'follow', label: t('sessionAccount.follow') },
    ...menu.pool ? [{ id: 'auto', label: t('sessionAccount.auto') }] : [], ...accountOptions]
  const name = (id: string) => options.find(item => item.id === id)?.label ?? t('sessionAccount.missing')
  if (owner) return <>
    <button type='button' role='menuitem' aria-expanded={expanded} disabled={busy || owner.locked}
      style={{ padding: '6px 10px', cursor: 'pointer', color: 'inherit', textAlign: 'left', background: 'transparent', border: 0 }}
      onClick={() => setExpanded(value => !value)}>{t('sessionAccount.title')} · {name(menu.choice)} {expanded ? '▾' : '›'}</button>
    {expanded && <>
    {menu.served && <small>{t('sessionAccount.served')} · {name(menu.served)}</small>}
    {options.map(({ id, label }) => <button type='button' role='menuitemradio' key={id} aria-checked={id === menu.choice}
      style={{ display: 'block', width: '100%', textAlign: 'left', padding: '6px 12px', color: 'inherit', background: 'transparent', border: 0 }}
      disabled={busy || owner.locked} onClick={() => void save('choice', id)}>
      {id === menu.choice ? '✓ ' : ''}{id === 'auto' && id === menu.choice ? t('sessionAccount.again') : label}
    </button>)}
    </>}
  </>
  return <fieldset disabled={busy} style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
    <legend>{t('sessionAccount.title')}</legend>
    {(['main', 'child'] as const).map(field => <label key={field}>{t(`sessionAccount.${field}`)}{' '}
      <select value={menu[field]} onChange={e => void save(field, e.currentTarget.value)}>
        {!options.some(o => o.id === menu[field]) && menu[field] !== 'inherit' && <option disabled value={menu[field]}>{t('sessionAccount.missing')}</option>}
        {field === 'child' && <option value='inherit'>{t('sessionAccount.inherit')}</option>}
        {options.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
      </select></label>)}
    {failed && <span role='alert'>{t('sessionAccount.failure')}</span>}
  </fieldset>
}
