// @vitest-environment jsdom
/**
 * Issue #430: selectionLost must still offer the local accounts.
 *
 * The AccountPool section (and its manual picker) renders only in the
 * signed-in branch. selectionLost is a signed-out state, so the old card told
 * the user to pick from a list that was not rendered at all. This spec drives
 * the real card and verifies the recovery control writes the chosen account.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkBuddyCard } from '../src/client/WorkBuddyCard.tsx'
import { fakeScope, mount, stubFetch, t } from './pool-render-helpers.tsx'

afterEach(() => { vi.unstubAllGlobals() })

function usageOf(accounts: readonly { id: string, accountName: string }[]): Record<string, unknown> {
  return {
    status: 'signed-out',
    selectionLost: true,
    selectionExplicit: true,
    region: 'cn',
    accounts,
    searched: [],
  }
}

describe('issue #430: selectionLost recovery picker', () => {
  it('renders the available accounts and writes the chosen id', async () => {
    const scope = fakeScope()
    stubFetch(url => url.includes('/__save')
      ? { status: 404, body: { error: 'older host' } }
      : { body: usageOf([
          { id: 'account-a', accountName: 'Account A' },
          { id: 'account-b', accountName: 'Account B' },
        ]) })
    const m = await mount(WorkBuddyCard as never, { t, settingsScope: scope, surface: 'settings' })
    await m.settle()

    const select = m.container.querySelector<HTMLSelectElement>('.dsm-workbuddy-selection-lost-picker select')
    expect(select, 'the recovery picker must render in the signed-out branch').not.toBeNull()
    expect(Array.from(select!.options).map(option => option.value)).toEqual(['', 'account-a', 'account-b'])

    await m.choose(select!, 'account-b')
    await m.settle()
    expect(scope.writes).toContainEqual({ field: 'accounts', value: { cn: 'account-b' } })
    await m.unmount()
  })

  it('does not invent a picker when no local account exists', async () => {
    stubFetch(() => ({ body: usageOf([]) }))
    const m = await mount(WorkBuddyCard as never, { t, settingsScope: fakeScope(), surface: 'settings' })
    await m.settle()

    expect(m.container.querySelector('.dsm-workbuddy-selection-lost-picker')).toBeNull()
    await m.unmount()
  })
})
