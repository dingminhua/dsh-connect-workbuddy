// @vitest-environment jsdom
/**
 * Issue #577: one per-region switch restores the host's original composer.
 *
 * The switch must hide all three WorkBuddy decorations and nothing else:
 *   - the composer credit pill/panel;
 *   - the model menu's session-account row;
 *   - WorkBuddy model-label rate/promotion/load/new badges.
 *
 * It is opt-in, so every absent/false/malformed value keeps the enhanced UI.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  nextRegionCompactComposer,
  regionCompactComposerOf,
} from '../src/status-paths.ts'
import { composerCreditsRegionOf } from '../src/client/ComposerCreditsGate.tsx'
import { hostCompactComposerOf } from '../src/client/ComposerCredits.tsx'
import { AccountMenu, resetSessionAccountCache } from '../src/client/SessionAccount.tsx'
import { WorkBuddyModelLabel, resetBusyLevelCache } from '../src/client/WorkBuddyModelLabel.tsx'
import { WorkBuddyCard } from '../src/client/WorkBuddyCard.tsx'
import {
  effectiveCompactComposerOf,
  hostCompactComposerOf as cachedHostCompactComposerOf,
  observeHostCompactComposer,
  resetHostCompactComposer,
  setHostCompactComposer,
} from '../src/client/compact-composer.ts'
import { fakeScope, mount, stubFetch, t } from './pool-render-helpers.tsx'

afterEach(() => {
  vi.unstubAllGlobals()
  resetSessionAccountCache()
  resetBusyLevelCache()
  resetHostCompactComposer()
})

function scopeOf(value: unknown): any {
  return {
    getSnapshot: () => ({ status: 'ready', value, writable: true }),
    subscribe: () => () => {},
    set: async () => true,
  }
}

function usageOf(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    status: 'signed-in',
    region: 'cn',
    tokenExpiresAtMs: Date.now() + 86_400_000,
    selectionExplicit: true,
    accounts: [{ accountId: 'cn-1', accountName: '账号A' }],
    models: [{ id: 'model-a', name: 'Model A · x0.50', creditMultiplier: 0.5 }],
    enabledModelIds: ['model-a'],
    imageModelIds: [],
    contextBudgets: {},
    credits: { total: 10, expiringSoon: 0, packages: [] },
    ...overrides,
  }
}

const menuOwner = (settingsScope?: unknown) => ({
  session: 'session-577',
  t,
  locked: false,
  dismiss: vi.fn(),
  reportFailure: vi.fn(),
  useProjection: () => ({ next: { provider: 'workbuddy', model: 'model-a' } }),
  ...settingsScope === undefined ? {} : { settingsScope: scopeOf(settingsScope) },
})

describe('the compact-composer preference', () => {
  it('is opt-in and region-scoped', () => {
    expect(regionCompactComposerOf({}, 'cn')).toBe(false)
    expect(regionCompactComposerOf({ regions: { cn: {} } }, 'cn')).toBe(false)
    expect(regionCompactComposerOf({ regions: { cn: { compactComposer: false } } }, 'cn')).toBe(false)
    expect(regionCompactComposerOf({ regions: { cn: { compactComposer: 'yes' } } }, 'cn')).toBe(false)
    expect(regionCompactComposerOf({ regions: { cn: { compactComposer: true } } }, 'cn')).toBe(true)
    expect(regionCompactComposerOf({ regions: { cn: { compactComposer: true } } }, 'global')).toBe(false)
  })

  it('writes only the target region and preserves its sibling fields', () => {
    const before = {
      regions: {
        cn: { enabled: true, enabledModelIds: ['model-a'], showCreditsInMainUi: true },
        global: { enabled: true, compactComposer: false },
      },
    }
    const after = nextRegionCompactComposer(before, 'cn', true) as Record<string, Record<string, unknown>>
    expect(after['cn']).toEqual({
      enabled: true,
      enabledModelIds: ['model-a'],
      showCreditsInMainUi: true,
      compactComposer: true,
    })
    expect(after['global']).toEqual({ enabled: true, compactComposer: false })
    expect(regionCompactComposerOf(after, 'cn')).toBe(true)
    expect(regionCompactComposerOf(nextRegionCompactComposer(after, 'cn', false), 'cn')).toBe(false)
  })

  it('does not let a missing Host field overwrite a known or settings true', () => {
    setHostCompactComposer('cn', true)
    observeHostCompactComposer('cn', undefined)
    expect(cachedHostCompactComposerOf('cn')).toBe(true)

    resetHostCompactComposer()
    const settings = { regions: { cn: { compactComposer: true } } }
    expect(effectiveCompactComposerOf(settings, 'cn')).toBe(true)
    observeHostCompactComposer('cn', undefined)
    expect(cachedHostCompactComposerOf('cn')).toBeUndefined()
    expect(effectiveCompactComposerOf(settings, 'cn')).toBe(true)
  })

  it('keeps the schema default and Host wiring explicit', () => {
    const source = readFileSync(resolve(process.cwd(), 'src/index.ts'), 'utf8')
    expect(source).toContain('compactComposer: z.boolean().default(false)')
    expect(source).toContain('compactComposer: region => regionStateOf(current(), region).compactComposer === true,')
  })
})

describe('composer credit pill', () => {
  it('does not mount when the region uses the original composer', () => {
    const scope = scopeOf({ regions: { cn: { compactComposer: true } } })
    expect(composerCreditsRegionOf({ next: { provider: 'workbuddy' } }, scope)).toBeUndefined()
    expect(composerCreditsRegionOf({ next: { provider: 'workbuddy-global' } }, scope)).toBe('global')
  })

  it('keeps the enhanced pill when the preference is absent or false', () => {
    expect(composerCreditsRegionOf({ next: { provider: 'workbuddy' } }, scopeOf({ regions: { cn: {} } }))).toBe('cn')
    expect(composerCreditsRegionOf({ next: { provider: 'workbuddy' } }, scopeOf({ regions: { cn: { compactComposer: false } } }))).toBe('cn')
  })

  it('honors the Host answer after the usage read', () => {
    expect(hostCompactComposerOf({ status: 'signed-in', compactComposer: true } as any)).toBe(true)
    expect(hostCompactComposerOf({ status: 'signed-out', compactComposer: true } as any)).toBe(true)
    expect(hostCompactComposerOf({ status: 'signed-in', compactComposer: false } as any)).toBe(false)
    expect(hostCompactComposerOf({ status: 'signed-in' } as any)).toBeUndefined()
    expect(hostCompactComposerOf({ status: 'error' } as any)).toBeUndefined()
  })

  it('lets the Host answer outrank a stale settings mirror', async () => {
    const scope = scopeOf({ regions: { cn: { compactComposer: false } } })
    await act(async () => { setHostCompactComposer('cn', true) })
    expect(composerCreditsRegionOf({ next: { provider: 'workbuddy' } }, scope)).toBeUndefined()
    setHostCompactComposer('cn', false)
    expect(composerCreditsRegionOf({ next: { provider: 'workbuddy' } }, scope)).toBe('cn')
  })
})

describe('session-account model-menu row', () => {
  it('renders nothing and starts no menu fetch in original-composer mode', async () => {
    const calls = stubFetch(() => ({ body: {} }))
    const view = await mount(AccountMenu as any, menuOwner({ regions: { cn: { compactComposer: true } } }))
    await view.settle()
    expect(view.text()).toBe('')
    expect(view.container.querySelector('.dsm-workbuddy-session-trigger')).toBeNull()
    expect(calls).toHaveLength(0)
    await view.unmount()
  })

  it('honors the Host answer even when the settings mirror still says enhanced', async () => {
    await act(async () => { setHostCompactComposer('cn', true) })
    const calls = stubFetch(() => ({ body: {} }))
    const view = await mount(AccountMenu as any, menuOwner({ regions: { cn: { compactComposer: false } } }))
    await view.settle()
    expect(view.text()).toBe('')
    expect(calls).toHaveLength(0)
    await view.unmount()
  })

  it('removes an already-mounted row when the Host answer changes', async () => {
    stubFetch(() => ({
      body: {
        main: 'follow', child: 'inherit', choice: 'follow', pool: true,
        accounts: [{ id: 'cn-1', accountName: '账号A', ordinal: 1, available: true }],
      },
    }))
    const view = await mount(AccountMenu as any, menuOwner({ regions: { cn: { compactComposer: false } } }))
    await view.settle()
    expect(view.container.querySelector('.dsm-workbuddy-session-trigger')).not.toBeNull()
    await act(async () => { setHostCompactComposer('cn', true) })
    await view.settle()
    expect(view.text()).toBe('')
    await view.unmount()
  })

  it('still renders the row when the preference is absent', async () => {
    stubFetch(() => ({
      body: {
        main: 'follow', child: 'inherit', choice: 'follow', pool: true,
        accounts: [{ id: 'cn-1', accountName: '账号A', ordinal: 1, available: true }],
      },
    }))
    const view = await mount(AccountMenu as any, menuOwner({ regions: { cn: {} } }))
    await view.settle()
    expect(view.container.querySelector('.dsm-workbuddy-session-trigger')).not.toBeNull()
    await view.unmount()
  })
})

describe('WorkBuddy model-label decorations', () => {
  const props = {
    provider: { id: 'workbuddy', name: 'WorkBuddy' },
    model: { id: 'model-a', name: 'Model A · x0.50' },
    placement: 'menu' as const,
    selected: false,
  }

  it('returns the host catalog name verbatim and draws no WorkBuddy badges', async () => {
    stubFetch(() => ({
      body: usageOf({
        compactComposer: true,
        busyLevels: { 'model-a': 'congested' },
        showNewModelsInMainUi: true,
        newModelIds: ['model-a'],
        models: [{
          id: 'model-a', name: 'Model A · x0.50', creditMultiplier: 0.5,
          promos: [{
            id: 'promo-577', source: 'promotion', modelIds: ['model-a'],
            badge: { label: '夜间折扣', shortLabel: '夜间', color: '#009273' },
            schedule: { timezone: 'Asia/Shanghai', daily: [{ start: '00:00', end: '24:00' }] },
            priority: 5,
          }],
        }],
      }),
    }))
    const view = await mount(WorkBuddyModelLabel as any, props)
    await view.settle()
    expect(view.text()).toBe('Model A · x0.50')
    expect(view.html()).not.toContain('dsm-workbuddy-model-label')
    expect(view.html()).not.toContain('dsm-workbuddy-busy')
    await view.unmount()
  })

  it('keeps the enhanced label when the Host does not carry the preference', async () => {
    stubFetch(() => ({ body: usageOf({ busyLevels: { 'model-a': 'congested' } }) }))
    const view = await mount(WorkBuddyModelLabel as any, props)
    await view.settle()
    expect(view.text()).toContain('Model A')
    expect(view.html()).toContain('dsm-workbuddy-model-label')
    expect(view.html()).toContain('dsm-workbuddy-busy')
    await view.unmount()
  })

  it('does not let a legacy usage document overwrite a known Host true', async () => {
    setHostCompactComposer('cn', true)
    stubFetch(() => ({ body: usageOf({ busyLevels: { 'model-a': 'congested' } }) }))
    const view = await mount(WorkBuddyModelLabel as any, props)
    await view.settle()
    expect(view.text()).toBe('Model A · x0.50')
    expect(view.html()).not.toContain('dsm-workbuddy-busy')
    await view.unmount()
  })

  it('switches an already-mounted label back to the host name', async () => {
    stubFetch(() => ({ body: usageOf({ busyLevels: { 'model-a': 'congested' } }) }))
    const view = await mount(WorkBuddyModelLabel as any, props)
    await view.settle()
    expect(view.html()).toContain('dsm-workbuddy-busy')
    await act(async () => { setHostCompactComposer('cn', true) })
    await view.settle()
    expect(view.text()).toBe('Model A · x0.50')
    expect(view.html()).not.toContain('dsm-workbuddy-busy')
    await view.unmount()
  })
})

describe('the settings-card switch', () => {
  it('prefers the Host value and writes the preference without dropping siblings', async () => {
    let compact = true
    const stored: Record<string, Record<string, unknown>> = {
      cn: { enabled: true, enabledModelIds: ['model-a'], compactComposer: true },
      global: { enabled: true },
    }
    const calls = stubFetch((url, init) => {
      if (url.includes('__save')) {
        const body = JSON.parse(String(init?.body)) as { field?: string, value?: Record<string, Record<string, unknown>> }
        expect(body.field).toBe('regions')
        const patch = body.value?.['cn'] ?? {}
        stored['cn'] = { ...stored['cn'], ...patch }
        compact = stored['cn']?.compactComposer === true
        return { body: { value: stored } }
      }
      return { body: usageOf({ compactComposer: compact }) }
    })
    const scope = fakeScope({
      regions: {
        cn: { enabled: true, enabledModelIds: ['model-a'], compactComposer: false },
        global: { enabled: true },
      },
    })
    const view = await mount(WorkBuddyCard, { t, settingsScope: scope, view: 'page' })
    await view.settle()
    const box = view.container.querySelector<HTMLInputElement>('.dsm-workbuddy-compact-composer-check')
    expect(box).not.toBeNull()
    expect(box?.checked).toBe(true)
    await view.click(box as Element)
    await view.settle()
    const save = calls.find(call => call.url.includes('__save'))
    expect(save).toBeDefined()
    const posted = JSON.parse(String(save?.init?.body)).value as Record<string, Record<string, unknown>>
    expect(posted['cn']?.compactComposer).toBe(false)
    expect(stored['cn']?.compactComposer).toBe(false)
    expect(stored['cn']?.enabledModelIds).toEqual(['model-a'])
    expect(stored['global']).toEqual({ enabled: true })
    await view.unmount()
  })

  it('switches immediately after a verified write even when the follow-up refresh fails', async () => {
    let compact = true
    let failRefresh = false
    const stored: Record<string, Record<string, unknown>> = {
      cn: { enabled: true, enabledModelIds: ['model-a'], compactComposer: true },
      global: { enabled: true },
    }
    stubFetch((url, init) => {
      if (url.includes('__save')) {
        const body = JSON.parse(String(init?.body)) as { value?: Record<string, Record<string, unknown>> }
        stored['cn'] = { ...stored['cn'], ...(body.value?.['cn'] ?? {}) }
        compact = stored['cn']?.compactComposer === true
        failRefresh = true
        return { body: { value: stored } }
      }
      return failRefresh
        ? { status: 500, body: { error: 'refresh unavailable' } }
        : { body: usageOf({ compactComposer: compact }) }
    })
    const scope = fakeScope({
      regions: {
        cn: { enabled: true, enabledModelIds: ['model-a'], compactComposer: true },
        global: { enabled: true },
      },
    })
    const view = await mount(WorkBuddyCard, { t, settingsScope: scope, view: 'page' })
    await view.settle()
    const box = view.container.querySelector<HTMLInputElement>('.dsm-workbuddy-compact-composer-check')
    expect(box?.checked).toBe(true)
    await view.click(box as Element)
    await view.settle()
    expect(stored['cn']?.compactComposer).toBe(false)
    expect(cachedHostCompactComposerOf('cn')).toBe(false)
    expect(box?.checked).toBe(false)
    await view.unmount()
  })
})
