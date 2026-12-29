// @vitest-environment jsdom
/**
 * Brand-new blank conversations inherit DSH's shared catalog default model
 * before any `model/selection` or `request/header` event is recorded, so
 * `useProjection('modelSelection')` returns `{ lastUsed: null, next: null }`.
 *
 * These tests pin both the pure selection rules and the React surfaces
 * (`ComposerCreditsGate` in both seats + `AccountMenu`) plus the optional
 * Cordis service seam (`createSessionModelFallbackSource`).
 *
 * All identifiers and values below are synthetic test fixtures.
 */
import { act } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import {
  createSessionModelFallbackSource,
  defaultCatalogSelectionOf,
  selectedModelOf,
  selectedProviderOf,
  type ModelCatalogSnapshotLike,
  type ModelCatalogStoreLike,
  type ModelSelectionProjectionLike,
  type OptionalModelServicesContext,
  type SessionModelFallbackSource,
} from '../src/client/session-model-selection.ts'
import { ComposerCreditsGate, composerCreditsRegionOf } from '../src/client/ComposerCreditsGate.tsx'
import { AccountMenu, resetSessionAccountCache } from '../src/client/SessionAccount.tsx'
import { zh } from '../src/client/locales.ts'
import { mount, stubFetch } from './pool-render-helpers.tsx'

const ID_A = 'a'.repeat(24)
const ID_B = 'b'.repeat(24)

function translator(locale: Record<string, string>): (key: string, params?: Record<string, unknown>) => string {
  return (key, params) => {
    let text = locale[key] ?? key
    for (const [name, value] of Object.entries(params ?? {})) text = text.replaceAll(`{${name}}`, String(value))
    return text
  }
}
const zhT = translator(zh as unknown as Record<string, string>) as any

function scopeOf(value: unknown, writable = true): any {
  return {
    getSnapshot: () => ({ status: 'ready', value, writable }),
    subscribe: () => () => {},
    set: async () => true,
  }
}

function createCatalogStore(initial: ModelCatalogSnapshotLike): ModelCatalogStoreLike & {
  set(next: ModelCatalogSnapshotLike): void
  listenerCount(): number
} {
  let current = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => current,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set(next) {
      current = next
      for (const listener of [...listeners]) listener()
    },
    listenerCount: () => listeners.size,
  }
}

function readyCatalog(
  provider: string,
  model: string,
  groups?: readonly { id: string; models: readonly { id: string }[] }[],
): ModelCatalogSnapshotLike {
  return {
    status: 'ready',
    value: {
      default: { provider, model },
      groups: groups ?? [{ id: provider, models: [{ id: model }] }],
    },
  }
}

function fallbackOf(
  store: ModelCatalogStoreLike | undefined,
  options?: { subagents?: ReadonlySet<string> },
): SessionModelFallbackSource {
  return {
    catalogStore: () => store,
    isSubagent: session => options?.subagents?.has(session) === true,
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  resetSessionAccountCache()
  document.body.querySelectorAll('.dsm-workbuddy-composer-panel').forEach(node => node.remove())
})

describe('session-model-selection pure helpers', () => {
  it('extracts a routable catalog default and rejects unroutable/stale defaults', () => {
    expect(defaultCatalogSelectionOf(undefined)).toBeUndefined()
    expect(defaultCatalogSelectionOf({ status: 'loading', value: null })).toBeUndefined()
    expect(defaultCatalogSelectionOf(readyCatalog('workbuddy', 'model-a'))).toEqual({ provider: 'workbuddy', model: 'model-a' })
    // Stale default whose provider was disabled (absent from groups) behaves like "Select model".
    expect(defaultCatalogSelectionOf(readyCatalog('workbuddy', 'model-a', [{ id: 'other', models: [{ id: 'm1' }] }]))).toBeUndefined()
    // Stale default whose model disappeared from the provider group is also rejected.
    expect(defaultCatalogSelectionOf(readyCatalog('workbuddy', 'removed-model', [{ id: 'workbuddy', models: [{ id: 'model-a' }] }]))).toBeUndefined()
    // Minimal snapshot without `groups` still honors `default`.
    expect(defaultCatalogSelectionOf({ status: 'ready', value: { default: { provider: 'workbuddy-global', model: 'model-g' } } }))
      .toEqual({ provider: 'workbuddy-global', model: 'model-g' })
    // A refresh keeps the previous value while status leaves `ready`; the
    // picker withholds the selection then, so the readout must not apply it.
    const readyValue = {
      default: { provider: 'workbuddy', model: 'model-a' },
      groups: [{ id: 'workbuddy', models: [{ id: 'model-a' }] }],
    }
    expect(defaultCatalogSelectionOf({ status: 'loading', value: readyValue })).toBeUndefined()
    expect(defaultCatalogSelectionOf({ status: 'idle', value: readyValue })).toBeUndefined()
    expect(defaultCatalogSelectionOf({ status: 'error', value: readyValue })).toBeUndefined()
    // A malformed default without a model id, or a group without models, is
    // not a routable picker selection.
    expect(defaultCatalogSelectionOf({
      status: 'ready',
      value: { default: { provider: 'workbuddy', model: '' }, groups: [{ id: 'workbuddy', models: [{ id: 'model-a' }] }] },
    })).toBeUndefined()
    expect(defaultCatalogSelectionOf({
      status: 'ready',
      value: { default: { provider: 'workbuddy', model: 'model-a' }, groups: [{ id: 'workbuddy', models: null }] },
    })).toBeUndefined()
  })

  it('uses catalog default only when session projection has neither next nor lastUsed', () => {
    const wbDefault = { provider: 'workbuddy', model: 'model-a' }
    // Blank session -> falls back to default.
    expect(selectedModelOf({ lastUsed: null, next: null }, wbDefault)).toEqual({ provider: 'workbuddy', model: 'model-a' })
    expect(selectedProviderOf({ lastUsed: null, next: null }, wbDefault)).toBe('workbuddy')
    // Vision Router twin default maps back to source route.
    expect(selectedModelOf({ lastUsed: null, next: null }, { provider: 'workbuddy-vision', model: 'model-a' }))
      .toEqual({ provider: 'workbuddy', model: 'model-a' })
    expect(selectedModelOf({ lastUsed: null, next: null }, { provider: 'workbuddy-global-vision', model: 'model-g' }))
      .toEqual({ provider: 'workbuddy-global', model: 'model-g' })
    // Session explicit selection ALWAYS beats a different global default.
    expect(selectedModelOf({ next: { provider: 'other-provider', model: 'x' }, lastUsed: null }, wbDefault))
      .toEqual({ provider: 'other-provider', model: 'x' })
    expect(selectedModelOf({ next: null, lastUsed: { provider: 'other-provider', model: 'x' } }, wbDefault))
      .toEqual({ provider: 'other-provider', model: 'x' })
    // `undefined` means the Host has not delivered this session's projection
    // yet (or the host line has no such projection) — not a blank session.
    expect(selectedModelOf(undefined, wbDefault)).toBeUndefined()
    expect(selectedProviderOf(undefined, wbDefault)).toBeUndefined()
    // An empty/malformed projection object is not evidence of a blank session.
    expect(selectedModelOf({}, wbDefault)).toBeUndefined()
  })

  it('composerCreditsRegionOf honors fallback and keeps foreign/disabled guards intact', () => {
    const on = scopeOf({ regions: {} })
    expect(composerCreditsRegionOf({ lastUsed: null, next: null }, on, undefined, { provider: 'workbuddy', model: 'model-a' })).toBe('cn')
    expect(composerCreditsRegionOf({ lastUsed: null, next: null }, on, undefined, { provider: 'workbuddy-global', model: 'model-g' })).toBe('global')
    expect(composerCreditsRegionOf({ lastUsed: null, next: null }, on, undefined, { provider: 'other', model: 'm' })).toBeUndefined()
    // Explicit foreign session selection wins over WorkBuddy default.
    expect(composerCreditsRegionOf({ next: { provider: 'other' }, lastUsed: null }, on, undefined, { provider: 'workbuddy' })).toBeUndefined()
    // Disabled region stays off even when fallback matches.
    const disabled = scopeOf({ regions: { cn: { enabled: false } } })
    expect(composerCreditsRegionOf({ lastUsed: null, next: null }, disabled, undefined, { provider: 'workbuddy' })).toBeUndefined()
    // An unloaded projection cannot use the fallback either.
    expect(composerCreditsRegionOf(undefined, on, undefined, { provider: 'workbuddy', model: 'model-a' })).toBeUndefined()
  })
})

describe('createSessionModelFallbackSource (optional Cordis service seam)', () => {
  it('reads catalogState without ever calling directoryFor and reacts to late mount / HMR replacement', () => {
    const store1 = createCatalogStore(readyCatalog('workbuddy', 'model-a'))
    const store2 = createCatalogStore(readyCatalog('workbuddy-global', 'model-g'))
    const directoryFor = vi.fn(() => { throw new Error('directoryFor must not be called') })
    const rootEffects: Array<() => void> = []
    const watchers = new Map<string, (scope: OptionalModelServicesContext) => void>()
    const services: Record<string, unknown> = {}

    const fakeCtx: OptionalModelServicesContext = {
      get: name => services[name],
      effect: cb => { const dispose = cb(); if (typeof dispose === 'function') rootEffects.push(dispose) },
      inject: (deps, cb) => { watchers.set(deps.join(','), cb) },
    }

    const source = createSessionModelFallbackSource(fakeCtx)
    const notified = vi.fn()
    const unsub = source.subscribeServices!(notified)
    expect(source.catalogStore()).toBeUndefined()
    expect(source.isSubagent!('s-child')).toBeUndefined()

    // Late arrival of modelDirectories (simulates plugin mounting before ui-model-selection).
    const mdDisposers1: Array<() => void> = []
    const mdService1 = { catalogState: store1, directoryFor }
    services['modelDirectories'] = mdService1
    watchers.get('modelDirectories')!({
      get: name => name === 'modelDirectories' ? mdService1 : undefined,
      effect: cb => { const d = cb(); if (typeof d === 'function') mdDisposers1.push(d) },
    })
    expect(notified).toHaveBeenCalledTimes(1)
    expect(source.catalogStore()).toBe(store1)
    expect(directoryFor).not.toHaveBeenCalled()

    // HMR replacement: new instance arrives before old disposer fires -> old disposer must NOT clear new instance.
    const mdDisposers2: Array<() => void> = []
    const mdService2 = { catalogState: store2, directoryFor }
    services['modelDirectories'] = mdService2
    watchers.get('modelDirectories')!({
      get: name => name === 'modelDirectories' ? mdService2 : undefined,
      effect: cb => { const d = cb(); if (typeof d === 'function') mdDisposers2.push(d) },
    })
    expect(source.catalogStore()).toBe(store2)
    for (const d of mdDisposers1) d()
    expect(source.catalogStore()).toBe(store2)

    // Sessions late arrival identifies addressed subagents cleanly.
    const sessService = { subagentAddress: (id: string) => id === 's-child' ? { mode: 'continuable' } : undefined }
    services['sessions'] = sessService
    watchers.get('sessions')!({
      get: name => name === 'sessions' ? sessService : undefined,
      effect: () => {},
    })
    expect(source.isSubagent!('s-child')).toBe(true)
    expect(source.isSubagent!('s-main')).toBe(false)

    // Disposing the active modelDirectories instance clears it.
    services['modelDirectories'] = undefined
    for (const d of mdDisposers2) d()
    expect(source.catalogStore()).toBeUndefined()

    unsub()
    for (const d of rootEffects) d()
  })

  it('degrades safely on older hosts without ctx.inject or with throwing probes', () => {
    const fakeCtx: OptionalModelServicesContext = {
      get: name => name === 'modelDirectories'
        ? { get catalogState() { throw new Error('unavailable') } }
        : name === 'sessions'
          ? { subagentAddress: () => { throw new Error('boom') } }
          : undefined,
      effect: () => {},
    }
    const source = createSessionModelFallbackSource(fakeCtx)
    expect(source.catalogStore()).toBeUndefined()
    // Unknown is not "ordinary": the caller must withhold the root default.
    expect(source.isSubagent!('s1')).toBeUndefined()
  })

  it('follows sessions.list changes and releases that subscription on HMR replacement/unload', async () => {
    let sessionsInstance: FakeSessions | undefined
    class FakeSessions extends Service {
      readonly list = {
        subscribe: (listener: () => void): (() => void) => {
          this.listeners.add(listener)
          return () => { this.listeners.delete(listener) }
        },
      }

      private readonly listeners = new Set<() => void>()
      readonly addresses = new Set<string>()

      constructor(ctx: Context) {
        super(ctx, 'sessions')
        sessionsInstance = this
      }

      subagentAddress(id: string): { parentSessionId: string; childSessionId: string; mode: 'continuable' } | undefined {
        return this.addresses.has(id) ? { parentSessionId: 's-parent', childSessionId: id, mode: 'continuable' } : undefined
      }

      emitListChange(): void {
        for (const listener of [...this.listeners]) listener()
      }

      listenerCount(): number {
        return this.listeners.size
      }
    }
    class FakeModelDirectories extends Service {
      static inject = ['sessions']

      constructor(ctx: Context, readonly state: unknown) {
        super(ctx, 'modelDirectories')
      }

      get catalogState(): unknown {
        return this.state
      }
    }

    const store1 = createCatalogStore(readyCatalog('workbuddy', 'model-a'))
    const store2 = createCatalogStore(readyCatalog('workbuddy-global', 'model-g'))
    const ctx = new Context()
    let source: SessionModelFallbackSource | undefined
    const consumer = ctx.plugin({
      name: 'fallback-consumer',
      apply: (scope: Context) => {
        source = createSessionModelFallbackSource(scope as unknown as OptionalModelServicesContext)
      },
    })
    await consumer
    expect(source!.catalogStore()).toBeUndefined()
    expect(source!.isSubagent!('s-child')).toBeUndefined()
    const notified = vi.fn()
    const unsub = source!.subscribeServices!(notified)

    const sessionsFiber = ctx.plugin(FakeSessions)
    await sessionsFiber
    await new Promise<void>(resolve => setTimeout(resolve, 0))
    const sessions = sessionsInstance!
    expect(source!.isSubagent!('s-main')).toBe(false)
    expect(source!.isSubagent!('s-child')).toBe(false)
    expect(sessions.listenerCount()).toBe(1)
    sessions.addresses.add('s-child')
    await act(async () => { sessions.emitListChange() })
    expect(source!.isSubagent!('s-child')).toBe(true)
    expect(notified).toHaveBeenCalled()

    const md1 = ctx.plugin(FakeModelDirectories, store1)
    await md1
    await new Promise<void>(resolve => setTimeout(resolve, 0))
    expect(source!.catalogStore()).toBe(store1)
    await md1.dispose()
    await new Promise<void>(resolve => setTimeout(resolve, 0))
    expect(source!.catalogStore()).toBeUndefined()
    const md2 = ctx.plugin(FakeModelDirectories, store2)
    await md2
    await new Promise<void>(resolve => setTimeout(resolve, 0))
    expect(source!.catalogStore()).toBe(store2)

    // Consumer HMR/unload: no listeners and no session-list subscription left.
    await consumer.dispose()
    await new Promise<void>(resolve => setTimeout(resolve, 0))
    expect(sessions.listenerCount()).toBe(0)
    const callsAfterDispose = notified.mock.calls.length
    sessions.emitListChange()
    expect(notified.mock.calls.length).toBe(callsAfterDispose)
    unsub()
    await md2.dispose()
    await sessionsFiber.dispose()
    await ctx.fiber.dispose()
  })
})

describe('ComposerCreditsGate & AccountMenu on brand-new blank sessions', () => {
  it('renders ComposerCreditsGate on a blank session using catalog default and updates reactively', async () => {
    const store = createCatalogStore({ status: 'loading', value: null })
    const calls = stubFetch((url) => {
      if (url.includes('/session-account-balance')) {
        return { body: { status: 'ready', mode: 'follow', choice: 'follow', accountId: ID_A, accountName: '账号A', ordinal: 1, credits: 647 } }
      }
      return {
        body: {
          status: 'signed-in', region: 'cn', accountId: ID_A, accountName: '账号A',
          tokenExpiresAtMs: Date.now() + 86_400_000, selectionExplicit: true,
          accounts: [{ id: ID_A, accountName: '账号A', ordinal: 1, selected: true }],
          models: [], enabledModelIds: [], imageModelIds: [], contextBudgets: {},
          credits: { total: 647, expiringSoon: 0, packages: [] },
        },
      }
    })

    const mounted = await mount(ComposerCreditsGate, {
      t: zhT,
      session: 's-new',
      position: 'composer',
      settingsScope: scopeOf({ regions: {} }),
      useProjection: () => ({ lastUsed: null, next: null }),
      modelSelectionFallback: fallbackOf(store),
    })

    // While catalog is still loading, nothing renders and no WorkBuddy request starts.
    expect(mounted.container.querySelector('.dsm-workbuddy-composer-credits-trigger')).toBeNull()
    expect(calls).toEqual([])

    // Catalog resolves with WorkBuddy CN default -> credits pill appears immediately.
    await act(async () => { store.set(readyCatalog('workbuddy', 'model-a')) })
    await mounted.settle()
    const trigger = mounted.container.querySelector('.dsm-workbuddy-composer-credits-trigger')
    expect(trigger).not.toBeNull()
    expect(trigger?.textContent).toContain('647')

    // If global default changes away from WorkBuddy while session is still blank, pill disappears.
    await act(async () => { store.set(readyCatalog('other-provider', 'other-model')) })
    expect(mounted.container.querySelector('.dsm-workbuddy-composer-credits-trigger')).toBeNull()

    await mounted.unmount()
    expect(store.listenerCount()).toBe(0)
  })

  it('also renders in the stats dock seat on a blank session when configured to stats', async () => {
    const store = createCatalogStore(readyCatalog('workbuddy-global', 'model-g'))
    stubFetch((url) => {
      if (url.includes('/session-account-balance')) {
        return { body: { status: 'ready', mode: 'follow', choice: 'follow', accountId: ID_A, accountName: '账号A', ordinal: 1, credits: 250 } }
      }
      return { body: { status: 'signed-in', region: 'global', accountId: ID_A, accountName: '账号A', credits: { total: 250, expiringSoon: 0, packages: [] } } }
    })

    const mounted = await mount(ComposerCreditsGate, {
      t: zhT,
      session: 's-stats',
      position: 'stats',
      settingsScope: scopeOf({ regions: { global: { creditPosition: 'stats' } } }),
      useProjection: () => ({ lastUsed: null, next: null }),
      modelSelectionFallback: fallbackOf(store),
    })
    await mounted.settle()
    const trigger = mounted.container.querySelector('.dsm-workbuddy-composer-credits-trigger')
    expect(trigger).not.toBeNull()
    expect(trigger?.textContent).toContain('250')
    await mounted.unmount()
  })

  it('renders AccountMenu on a blank session and passes the catalog default model to the Host', async () => {
    const store = createCatalogStore(readyCatalog('workbuddy', 'model-a'))
    const calls = stubFetch((_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      return {
        body: {
          main: 'follow',
          child: 'follow',
          choice: body['value'] ?? 'follow',
          pool: true,
          accounts: [
            { id: ID_A, accountName: '账号A', ordinal: 1, available: true },
            { id: ID_B, accountName: '账号B', ordinal: 2, available: true },
          ],
        },
      }
    })

    const mounted = await mount(AccountMenu, {
      session: 's-blank',
      t: zhT,
      locked: false,
      dismiss: () => {},
      reportFailure: () => {},
      useProjection: () => ({ lastUsed: null, next: null }),
      modelSelectionFallback: fallbackOf(store),
    })
    await mounted.settle()

    const trigger = mounted.container.querySelector<HTMLButtonElement>('.dsm-workbuddy-session-trigger')
    expect(trigger).not.toBeNull()
    expect(trigger?.textContent).toContain('会话账号')
    expect(trigger?.textContent).toContain('跟随全局')
    expect(calls[0]?.url).toContain('region=cn')
    expect(JSON.parse(String(calls[0]?.init?.body ?? '{}'))).toEqual({ session: 's-blank', model: 'model-a' })

    await mounted.unmount()
  })

  it('waits for a loaded modelSelection projection before applying the catalog default', async () => {
    const store = createCatalogStore(readyCatalog('workbuddy', 'model-a'))
    const calls = stubFetch((url) => {
      if (url.includes('/session-account-balance')) {
        return { body: { status: 'ready', mode: 'follow', choice: 'follow', accountId: ID_A, accountName: '账号A', ordinal: 1, credits: 647 } }
      }
      return {
        body: {
          status: 'signed-in', region: 'cn', accountId: ID_A, accountName: '账号A',
          credits: { total: 647, expiringSoon: 0, packages: [] },
        },
      }
    })
    let projection: ModelSelectionProjectionLike | undefined
    const gateProps = () => ({
      t: zhT,
      session: 's-existing',
      position: 'composer' as const,
      settingsScope: scopeOf({ regions: {} }),
      useProjection: () => projection,
      modelSelectionFallback: fallbackOf(store),
    })
    const menuProps = () => ({
      session: 's-existing',
      t: zhT,
      locked: false,
      dismiss: () => {},
      reportFailure: () => {},
      useProjection: () => projection,
      modelSelectionFallback: fallbackOf(store),
    })
    const gate = await mount(ComposerCreditsGate, gateProps())
    const menu = await mount(AccountMenu, menuProps())
    await gate.settle()
    await menu.settle()
    // Projection not loaded yet: an existing foreign-provider session must
    // not flash WorkBuddy UI or start a balance/account fetch.
    expect(gate.html()).toBe('')
    expect(menu.html()).toBe('')
    expect(calls).toEqual([])

    projection = { lastUsed: { provider: 'other-provider', model: 'x' }, next: { provider: 'other-provider', model: 'x' } }
    await gate.update(gateProps())
    await menu.update(menuProps())
    await gate.settle()
    await menu.settle()
    expect(gate.html()).toBe('')
    expect(menu.html()).toBe('')
    expect(calls).toEqual([])
    await gate.unmount()
    await menu.unmount()
  })

  it('keeps the fallback off until the Host positively identifies an ordinary session', async () => {
    const store = createCatalogStore(readyCatalog('workbuddy', 'model-a'))
    let classification: boolean | undefined
    const serviceListeners = new Set<() => void>()
    const source: SessionModelFallbackSource = {
      catalogStore: () => store,
      isSubagent: () => classification,
      subscribeServices: listener => {
        serviceListeners.add(listener)
        return () => { serviceListeners.delete(listener) }
      },
    }
    const calls = stubFetch((url) => {
      if (url.includes('/session-account-balance')) {
        return { body: { status: 'ready', mode: 'follow', choice: 'follow', accountId: ID_A, accountName: '账号A', ordinal: 1, credits: 647 } }
      }
      if (url.includes('/session-account')) {
        return {
          body: {
            main: 'follow', child: 'follow', choice: 'follow', pool: false,
            accounts: [{ id: ID_A, accountName: '账号A', ordinal: 1, available: true }],
          },
        }
      }
      return {
        body: {
          status: 'signed-in', region: 'cn', accountId: ID_A, accountName: '账号A',
          credits: { total: 647, expiringSoon: 0, packages: [] },
        },
      }
    })
    const gate = await mount(ComposerCreditsGate, {
      t: zhT, session: 's-unknown', settingsScope: scopeOf({ regions: {} }),
      useProjection: () => ({ lastUsed: null, next: null }),
      modelSelectionFallback: source,
    })
    const menu = await mount(AccountMenu, {
      session: 's-unknown', t: zhT, locked: false, dismiss: () => {}, reportFailure: () => {},
      useProjection: () => ({ lastUsed: null, next: null }),
      modelSelectionFallback: source,
    })
    await gate.settle()
    await menu.settle()
    expect(gate.html()).toBe('')
    expect(menu.html()).toBe('')
    expect(calls).toEqual([])

    await act(async () => {
      classification = true
      for (const listener of [...serviceListeners]) listener()
    })
    await gate.settle()
    await menu.settle()
    expect(gate.html()).toBe('')
    expect(menu.html()).toBe('')
    expect(calls).toEqual([])

    await act(async () => {
      classification = false
      for (const listener of [...serviceListeners]) listener()
    })
    await gate.settle()
    await menu.settle()
    expect(gate.container.querySelector('.dsm-workbuddy-composer-credits-trigger')).not.toBeNull()
    expect(menu.container.querySelector('.dsm-workbuddy-session-trigger')).not.toBeNull()
    expect(calls.length).toBeGreaterThan(0)
    await gate.unmount()
    await menu.unmount()
    expect(serviceListeners.size).toBe(0)
  })

  it('wakes up when modelDirectories arrives after component mount', async () => {
    const store = createCatalogStore(readyCatalog('workbuddy', 'model-a'))
    let ready = false
    const serviceListeners = new Set<() => void>()
    const lateFallback: SessionModelFallbackSource = {
      catalogStore: () => ready ? store : undefined,
      isSubagent: () => false,
      subscribeServices: listener => {
        serviceListeners.add(listener)
        return () => { serviceListeners.delete(listener) }
      },
    }
    stubFetch(() => ({
      body: {
        main: 'follow', child: 'follow', choice: 'follow', pool: false,
        accounts: [{ id: ID_A, accountName: '账号A', ordinal: 1, available: true }],
      },
    }))

    const mounted = await mount(AccountMenu, {
      session: 's-late',
      t: zhT,
      locked: false,
      dismiss: () => {},
      reportFailure: () => {},
      useProjection: () => ({ lastUsed: null, next: null }),
      modelSelectionFallback: lateFallback,
    })
    expect(mounted.container.innerHTML).toBe('')

    await act(async () => {
      ready = true
      for (const listener of [...serviceListeners]) listener()
    })
    await mounted.settle()
    expect(mounted.container.querySelector('.dsm-workbuddy-session-trigger')).not.toBeNull()

    await mounted.unmount()
    expect(serviceListeners.size).toBe(0)
  })

  it('suppresses root catalog default on addressed subagent sessions and when session explicitly picks a foreign provider', async () => {
    const store = createCatalogStore(readyCatalog('workbuddy', 'model-a'))
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)

    const subagentGate = await mount(ComposerCreditsGate, {
      t: zhT,
      session: 's-subagent',
      settingsScope: scopeOf({ regions: {} }),
      useProjection: () => ({ lastUsed: null, next: null }),
      modelSelectionFallback: fallbackOf(store, { subagents: new Set(['s-subagent']) }),
    })
    const subagentMenu = await mount(AccountMenu, {
      session: 's-subagent',
      t: zhT,
      locked: false,
      dismiss: () => {},
      reportFailure: () => {},
      useProjection: () => ({ lastUsed: null, next: null }),
      modelSelectionFallback: fallbackOf(store, { subagents: new Set(['s-subagent']) }),
    })
    const foreignGate = await mount(ComposerCreditsGate, {
      t: zhT,
      session: 's-foreign',
      settingsScope: scopeOf({ regions: {} }),
      useProjection: () => ({ next: { provider: 'other-provider', model: 'x' }, lastUsed: null }),
      modelSelectionFallback: fallbackOf(store),
    })

    expect(subagentGate.html()).toBe('')
    expect(subagentMenu.html()).toBe('')
    expect(foreignGate.html()).toBe('')
    expect(fetchSpy).not.toHaveBeenCalled()

    await subagentGate.unmount()
    await subagentMenu.unmount()
    await foreignGate.unmount()
  })
})
