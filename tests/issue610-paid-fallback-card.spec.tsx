// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { WorkBuddyCard } from '../src/client/WorkBuddyCard.tsx'
import { fakeScope, mount, stubFetch, t } from './pool-render-helpers.tsx'

afterEach(() => { vi.unstubAllGlobals() })

it('writes the opt-in paid-line retry without dropping sibling region settings', async () => {
  const stored: Record<string, Record<string, unknown>> = {
    cn: { enabled: true, enabledModelIds: ['free'], autoPaidFallback: false },
    global: { enabled: true },
  }
  stubFetch((url, init) => {
    if (url.includes('__save')) {
      const body = JSON.parse(String(init?.body)) as { value?: Record<string, Record<string, unknown>> }
      stored['cn'] = { ...stored['cn'], ...(body.value?.['cn'] ?? {}) }
      return { body: { value: stored } }
    }
    return { body: {
      status: 'signed-in', region: 'cn', accountId: 'cn-1', accountName: '账号A',
      tokenExpiresAtMs: Date.now() + 86_400_000,
      selectionExplicit: true, enabled: true, autoPaidFallback: stored['cn']?.autoPaidFallback === true,
      accounts: [{ accountId: 'cn-1', accountName: '账号A' }],
      models: [], enabledModelIds: [], imageModelIds: [], contextBudgets: {},
      credits: { total: 10, expiringSoon: 0, packages: [] },
    } }
  })
  const scope = fakeScope({ regions: stored })
  const view = await mount(WorkBuddyCard, { t, settingsScope: scope, view: 'page' })
  await view.settle()
  const box = view.container.querySelector<HTMLInputElement>('.dsm-workbuddy-auto-paid-fallback-check')
  expect(box).not.toBeNull()
  expect(box?.checked).toBe(false)
  await view.click(box as Element)
  await view.settle()
  expect(stored['cn']?.['autoPaidFallback']).toBe(true)
  expect(stored['cn']?.['enabledModelIds']).toEqual(['free'])
  expect(stored['global']).toEqual({ enabled: true })
  await view.unmount()
})
