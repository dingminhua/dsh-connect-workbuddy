// @vitest-environment jsdom
/**
 * The account-management workspace is not equivalent to a usable credential.
 *
 * Four independent facts have to survive this screen:
 *
 *   ACCOUNTS     a local roster can exist while no credential resolves; those
 *                rows must still be visible and removable;
 *   WORKSPACE    deleting the last row must keep the section shell (and the
 *                mounted pool that owns its operation state) in place;
 *   REFRESH      a failed read after a committed delete must not replace that
 *                management projection with the roster-less error variant;
 *   ARIA         a tabpanel may name a tab only while that tab actually exists.
 *
 * The compact signed-out screen has none of the first two facts yet. It is the
 * established first-run presentation and must not grow an empty tab workspace,
 * but it also must not leave tabpanel roles pointing at tabs that do not exist.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkBuddyCard } from '../src/client/WorkBuddyCard.tsx'
import { fakeScope, mount, stubFetch, t } from './pool-render-helpers.tsx'

afterEach(() => { vi.unstubAllGlobals() })

const USAGE_PATH = '/plugins/dsh-connect-workbuddy/usage'
const EMPTY_SIGNED_OUT = {
  status: 'signed-out',
  accounts: [],
  selectionExplicit: false,
  searched: [],
} as const

function account() {
  return {
    id: 'fixture-account',
    accountName: '账号A',
    domain: 'www.workbuddy.cn',
    source: 'desktop',
    tokenExpiresAtMs: Date.now() + 86_400_000,
    selected: true,
  }
}

function signedOutWithAccount(credentialRejected = false): Record<string, unknown> {
  return {
    status: 'signed-out',
    accounts: [account()],
    selectionExplicit: false,
    searched: [],
    ...credentialRejected ? { credentialRejected: true } : {},
  }
}

function signedInWithAccount(): Record<string, unknown> {
  return {
    status: 'signed-in',
    accountId: 'fixture-account',
    accountName: '账号A',
    region: 'cn',
    domain: 'www.workbuddy.cn',
    tokenExpiresAtMs: Date.now() + 86_400_000,
    selectionExplicit: true,
    accounts: [account()],
    models: [],
    enabledModelIds: [],
    imageModelIds: [],
    offModelIds: [],
    credits: { total: 10, expiringSoon: 0, packages: [] },
    pool: {
      enabled: true,
      checkinSupported: true,
      targetModelSource: 'none',
      memberAccountIds: ['fixture-account'],
      effectiveMemberAccountIds: ['fixture-account'],
      orderAccountIds: [],
      accounts: [{
        accountId: 'fixture-account',
        accountName: '账号A',
        current: true,
        member: true,
        checkedInToday: false,
      }],
      catalog: [],
    },
  }
}

async function mountCard(body: Record<string, unknown>) {
  stubFetch((url: string) => (url.startsWith(USAGE_PATH) ? { body } : { body: {} }))
  const view = await mount(WorkBuddyCard, { t, settingsScope: fakeScope(), surface: 'settings' })
  await view.settle()
  return view
}

describe('account-management workspace state', () => {
  it('keeps a signed-out local account visible and removable', async () => {
    const view = await mountCard(signedOutWithAccount(true))
    const tablist = view.container.querySelector<HTMLElement>('.dsm-workbuddy-panels')
    const pool = view.container.querySelector('.dsm-workbuddy-pool')
    expect(tablist, 'the management workspace must open for a known account').not.toBeNull()
    expect(pool, 'the account row must render even when its credential is rejected').not.toBeNull()
    expect(pool?.textContent).toContain('账号A')
    expect(view.container.querySelector('[aria-label^="row.poolRowRemoveAria|accountName=账号A"]'))
      .not.toBeNull()
    // The pool owns the one copy of the add/transfer controls; the compact
    // signed-out fallback must not render a second copy in parallel.
    expect(view.container.querySelectorAll('.dsm-workbuddy-pool-tools')).toHaveLength(1)
    // There is no authentic pool snapshot behind this screen, so none of its
    // preference editors may imply that neutral defaults are the saved config.
    expect(view.container.querySelector('.dsm-workbuddy-pool-settings')).toBeNull()
    expect(view.container.querySelector('.dsm-workbuddy-pool-aliases')).toBeNull()
    expect(view.container.querySelector('.dsm-workbuddy-pool-table')).toBeNull()
    expect(view.button('row.accountsRescan').disabled).toBe(false)

    // No tab may point at a control that was omitted for this signed-out state.
    const tabs = Array.from(tablist?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? [])
    for (const button of tabs) {
      const controls = button.getAttribute('aria-controls')
      expect(controls).not.toBeNull()
      expect(view.container.querySelector(`#${controls}`), `missing panel ${controls}`).not.toBeNull()
    }
    expect(view.container.querySelector<HTMLButtonElement>('#dsm-workbuddy-tab-models')?.disabled)
      .toBe(true)
    await view.unmount()
  })

  it('keeps the tab and pool nodes mounted when the final account is deleted', async () => {
    let usage: Record<string, unknown> = signedInWithAccount()
    stubFetch((url: string, init: { method?: string }) => {
      if (url.includes('action=remove') && init?.method === 'POST') {
        usage = EMPTY_SIGNED_OUT
        return { body: { removed: true } }
      }
      return url.startsWith(USAGE_PATH) ? { body: usage } : { body: {} }
    })
    const view = await mount(WorkBuddyCard, { t, settingsScope: fakeScope(), surface: 'settings' })
    await view.settle()

    const tablist = view.container.querySelector('.dsm-workbuddy-panels')
    const pool = view.container.querySelector('.dsm-workbuddy-pool')
    const tools = view.container.querySelector('.dsm-workbuddy-pool-tools')
    const settings = view.container.querySelector('.dsm-workbuddy-pool-settings')
    expect(tablist).not.toBeNull()
    expect(pool).not.toBeNull()
    expect(tools).not.toBeNull()
    expect(settings).not.toBeNull()
    expect(view.toggles()[0]?.checked, 'the cached real pool config must survive').toBe(true)

    await view.click(view.button('row.poolRowRemove'))
    await view.settle()

    expect(view.container.querySelector('[aria-label^="row.poolRowRemoveAria|accountName=账号A"]'))
      .toBeNull()
    expect(view.container.querySelector('.dsm-workbuddy-panels')).toBe(tablist)
    expect(view.container.querySelector('.dsm-workbuddy-pool')).toBe(pool)
    expect(view.container.querySelector('.dsm-workbuddy-pool-tools')).toBe(tools)
    expect(view.container.querySelector('.dsm-workbuddy-pool-settings')).toBe(settings)
    expect(view.toggles()[0]?.checked, 'cached config must not be replaced by defaults').toBe(true)
    expect(view.container.querySelector('#dsm-workbuddy-tab-accounts')?.getAttribute('aria-selected'))
      .toBe('true')
    await view.unmount()
  })

  it('keeps the management-only pool mounted after the final deletion without a cached pool', async () => {
    let usage: Record<string, unknown> = signedOutWithAccount(true)
    stubFetch((url: string, init: { method?: string }) => {
      if (url.includes('action=remove') && init?.method === 'POST') {
        usage = EMPTY_SIGNED_OUT
        return { body: { removed: true } }
      }
      return url.startsWith(USAGE_PATH) ? { body: usage } : { body: {} }
    })
    const view = await mount(WorkBuddyCard, { t, settingsScope: fakeScope(), surface: 'settings' })
    await view.settle()

    const tablist = view.container.querySelector('.dsm-workbuddy-panels')
    const pool = view.container.querySelector('.dsm-workbuddy-pool')
    const tools = view.container.querySelector('.dsm-workbuddy-pool-tools')
    expect(tablist).not.toBeNull()
    expect(pool).not.toBeNull()
    expect(tools).not.toBeNull()

    await view.click(view.button('row.poolRowRemove'))
    await view.settle()

    expect(view.container.querySelector('[aria-label^="row.poolRowRemoveAria|accountName=账号A"]'))
      .toBeNull()
    expect(view.container.querySelector('.dsm-workbuddy-panels')).toBe(tablist)
    expect(view.container.querySelector('.dsm-workbuddy-pool')).toBe(pool)
    expect(view.container.querySelector('.dsm-workbuddy-pool-tools')).toBe(tools)
    expect(view.container.querySelector('.dsm-workbuddy-pool-settings')).toBeNull()
    await view.unmount()
  })

  it('keeps the management pool and tools mounted when delete succeeds but its refresh fails', async () => {
    let failRefresh = false
    stubFetch((url: string, init: { method?: string }) => {
      if (url.includes('action=remove') && init?.method === 'POST') {
        failRefresh = true
        return { body: { removed: true } }
      }
      return url.startsWith(USAGE_PATH)
        ? failRefresh
          ? { status: 500, body: { error: 'usage unavailable' } }
          : { body: signedOutWithAccount(true) }
        : { body: {} }
    })
    const view = await mount(WorkBuddyCard, { t, settingsScope: fakeScope(), surface: 'settings' })
    await view.settle()

    const pool = view.container.querySelector('.dsm-workbuddy-pool')
    const tools = view.container.querySelector('.dsm-workbuddy-pool-tools')
    expect(pool).not.toBeNull()
    expect(tools).not.toBeNull()

    await view.click(view.button('row.poolRowRemove'))
    await view.settle()

    expect(view.text()).toContain('row.usageErrorHint|message=HTTP 500')
    expect(view.container.querySelector('.dsm-workbuddy-pool'), 'a failed refresh must not unmount the management pool').toBe(pool)
    expect(view.container.querySelector('.dsm-workbuddy-pool-tools'), 'a failed refresh must not remount the account tools').toBe(tools)
    await view.unmount()
  })

  it('does not lend the cached management roster to another region', async () => {
    stubFetch((url: string) => url.startsWith(USAGE_PATH)
      ? url.includes('region=global')
        ? { status: 500, body: { error: 'usage unavailable' } }
        : { body: signedOutWithAccount(true) }
      : { body: {} })
    const view = await mount(WorkBuddyCard, { t, settingsScope: fakeScope(), surface: 'settings' })
    await view.settle()
    expect(view.container.querySelector('.dsm-workbuddy-pool')).not.toBeNull()

    const globalTab = Array.from(view.container.querySelectorAll('button'))
      .find(button => button.textContent?.includes('row.tabGlobal'))
    expect(globalTab).toBeDefined()
    await view.click(globalTab as Element)
    await view.settle()

    expect(view.text()).toContain('row.usageErrorHint|message=HTTP 500')
    expect(view.container.querySelector('.dsm-workbuddy-pool')).toBeNull()
    await view.unmount()
  })

  it('keeps the initial signed-out screen compact without dangling ARIA links', async () => {
    const view = await mountCard(EMPTY_SIGNED_OUT)
    expect(view.container.querySelector('.dsm-workbuddy-panels')).toBeNull()
    expect(view.container.querySelector('#dsm-workbuddy-tab-accounts')).toBeNull()
    const accountPanel = view.container.querySelector<HTMLElement>('#dsm-workbuddy-panel-accounts')
    expect(accountPanel?.hidden).toBe(false)
    expect(accountPanel?.hasAttribute('role')).toBe(false)
    expect(accountPanel?.hasAttribute('aria-labelledby')).toBe(false)
    // Capabilities are directly visible on this compact first-run screen, so
    // that panel must not retain the tab relationship either.
    const capabilities = view.container.querySelector<HTMLElement>('#dsm-workbuddy-panel-capabilities')
    expect(capabilities?.hidden).toBe(false)
    expect(capabilities?.hasAttribute('role')).toBe(false)
    expect(capabilities?.hasAttribute('aria-labelledby')).toBe(false)
    expect(view.container.querySelector('[aria-controls^="dsm-workbuddy-panel-"]')).toBeNull()
    await view.unmount()
  })
})
