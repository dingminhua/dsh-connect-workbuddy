// @vitest-environment jsdom
/**
 * ISSUE #377 part 2 — an empty saved model selection means ALL models are
 * offered (deriveCatalog's contract, and the picker's hint), so the diagnostics
 * panel must not print "0 enabled" and contradict itself.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkBuddyCard } from '../src/client/WorkBuddyCard.tsx'
import { fakeScope, mount, stubFetch, t } from './pool-render-helpers.tsx'

afterEach(() => { vi.unstubAllGlobals() })

const MODELS = [
  { id: 'free-1', name: 'Free One', creditMultiplier: 0 },
  { id: 'paid-1', name: 'Paid One', creditMultiplier: 1 },
]

function usageOf(enabled: readonly string[]): Record<string, unknown> {
  return {
    status: 'signed-in', accountId: 'real-1', accountName: 'Real One', region: 'cn',
    domain: 'www.workbuddy.cn', tokenExpiresAtMs: Date.now() + 86_400_000,
    selectionExplicit: true, accounts: [{ accountId: 'real-1', accountName: 'Real One' }],
    models: MODELS, enabledModelIds: [...enabled], imageModelIds: [],
    credits: { total: 20, expiringSoon: 0, packages: [] },
  }
}

async function diagText(enabled: readonly string[]): Promise<string> {
  stubFetch(() => ({ body: usageOf(enabled) }))
  const scope = fakeScope({ regions: { cn: {} } })
  const m = await mount(WorkBuddyCard, { t, settingsScope: scope, view: 'page' })
  await m.settle()
  const tab = m.container.querySelector<HTMLElement>('#dsm-workbuddy-tab-diag')
  if (tab === null) throw new Error('no diag tab')
  await m.click(tab)
  const text = m.container.querySelector('#dsm-workbuddy-panel-diag')?.textContent ?? ''
  await m.unmount()
  return text
}

describe('diagnostics enabled count matches the empty-selection semantics (#377)', () => {
  it('shows the effective ALL count when no explicit selection is saved', async () => {
    const text = await diagText([])
    expect(text).toContain('row.diagEnabled')
    // Two models in catalog → "All models (2)", never a bare 0.
    expect(text).toContain('2')
    expect(text).toContain('row.diagEnabledAll')
  })

  it('shows the explicit count when a selection is saved', async () => {
    const text = await diagText(['free-1'])
    expect(text).toContain('1')
  })
})
