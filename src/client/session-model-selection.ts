/**
 * Effective model selection for one session, combining the Host's per-session
 * `modelSelection` projection with the shared model catalog's default model
 * for brand-new blank sessions.
 *
 * WHY BOTH SOURCES ARE NEEDED:
 * On a brand-new conversation (before the user explicitly switches models or
 * sends the first turn), the Host's `modelSelection` projection is
 * `{ lastUsed: null, next: null }`. DSH's own model picker (`ModelDirectory`)
 * resolves the active selection as `projected.next ?? defaultSelection`, where
 * `defaultSelection` is `catalog.value?.default` for ordinary sessions and
 * `undefined` for addressed subagent sessions. Reading only the projection
 * leaves both the composer credit readout and the model-menu session-account
 * row absent on new conversations even while the picker already displays a
 * WorkBuddy model.
 *
 * The fallback is deliberately narrower than "the projection has no
 * selection":
 *   - it needs a LOADED projection (`projected !== undefined`); before the
 *     Host delivers it the session may still be an existing foreign-provider
 *     conversation, so applying the global default would flash WorkBuddy UI
 *     and start balance/account reads for the wrong provider;
 *   - it needs a READY catalog (`status === 'ready'` with a routable default),
 *     matching the picker's own readiness guard instead of trusting a stale
 *     value retained across a refresh;
 *   - it needs the Host to positively identify the session as ordinary
 *     (`sessions.subagentAddress(session) === undefined`). Unknown or throwing
 *     probes fail closed, so an addressed subagent never inherits the root
 *     default.
 *
 * WHY `modelDirectories.catalogState` (NOT `directoryFor(session)`):
 * In Cordis, invoking a method on a service obtained through `ctx.get(...)`
 * shadows the caller's context onto `this.ctx`. `ModelDirectoryResolver.
 * directoryFor(sessionId)` reads `this.ctx.sessions` and captures
 * `this.ctx.remote.session` / `this.ctx.remote.subagents` inside the directory
 * instance — services this plugin deliberately does not declare in `inject` so
 * older host lines and non-web hosts keep loading. By contrast, `catalogState`
 * is a pure read-only getter returning the shared catalog store, and
 * `sessions.subagentAddress(id)` is a pure lookup on the session manager:
 * neither constructs per-session directories nor captures caller context.
 *
 * Kept free of browser-only DSH value imports so every decision and lifecycle
 * seam can be unit-tested directly under Node and jsdom.
 *
 * @module dsh-connect-workbuddy/client/session-model-selection
 */
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'

/** One provider/model pair as carried by the Host projection or shared catalog. */
export interface ModelRouteLike {
  provider?: unknown
  model?: unknown
}

/** The slice of the `modelSelection` projection this plugin inspects. */
export interface ModelSelectionProjectionLike {
  lastUsed?: ModelRouteLike | null
  next?: ModelRouteLike | null
}

/** Minimal shape of one provider group inside `modelDirectories.catalogState`. */
export interface ModelCatalogGroupLike {
  id?: unknown
  models?: readonly { id?: unknown }[] | null
}

/** Minimal shape of a `ModelCatalogState` snapshot. */
export interface ModelCatalogSnapshotLike {
  status?: unknown
  value?: {
    default?: ModelRouteLike | null
    groups?: readonly ModelCatalogGroupLike[] | null
  } | null
}

/** Minimal observable snapshot store (`catalogState`). */
export interface ModelCatalogStoreLike {
  getSnapshot(): ModelCatalogSnapshotLike | undefined
  subscribe(listener: () => void): () => void
}

/** Narrow host-service seam for resolving default models on blank sessions. */
export interface SessionModelFallbackSource {
  /** Read the Host's shared catalog store, or undefined on hosts without `modelDirectories`. */
  catalogStore(): ModelCatalogStoreLike | undefined
  /**
   * Whether `session` is an addressed subagent (which must not inherit the root
   * default). `undefined` means the host cannot tell yet — the `sessions`
   * service or `subagentAddress` is missing, or the probe threw — so callers
   * must withhold the fallback rather than assume an ordinary session.
   */
  isSubagent?(session: string): boolean | undefined
  /**
   * Subscribe to optional services (`modelDirectories` / `sessions`) mounting,
   * replacing, or disposing, and to session-list changes that can change what
   * `sessions.subagentAddress(session)` answers.
   */
  subscribeServices?(listener: () => void): () => void
}

/** Normalized effective model selection for a session. */
export interface ResolvedModelSelection {
  /** Provider route with at most one Vision Router `-vision` suffix removed. */
  provider: string
  /** Model id when present as a non-empty string. */
  model?: string
}

const VISION_SUFFIX = '-vision'

/**
 * Normalize a provider route for WorkBuddy ownership checks.
 *
 * Vision Router switches the session to a `<provider>-vision` twin whenever
 * 识图 is enabled. Strip at most ONE trailing `-vision` so the twin maps back
 * to its source route without collapsing a nested `-vision-vision`.
 */
export function normalizeModelProvider(provider: unknown): string | undefined {
  if (typeof provider !== 'string' || provider === '') return undefined
  return provider.endsWith(VISION_SUFFIX) ? provider.slice(0, -VISION_SUFFIX.length) : provider
}

/**
 * Read the Host catalog's ready, routable default model, if any.
 *
 * When `groups` is present, require the default route to exist in `groups` —
 * matching DSH's own `ModelSelect`, which shows "Select model" (not the stale
 * default) when a saved default belongs to a disabled or removed provider.
 * A snapshot outside `ready` keeps the previous value across refreshes; the
 * picker does not apply that stale selection, so neither do we.
 */
export function defaultCatalogSelectionOf(snapshot: ModelCatalogSnapshotLike | undefined): ModelRouteLike | undefined {
  if (snapshot?.status !== 'ready') return undefined
  const value = snapshot?.value
  if (value === null || value === undefined) return undefined
  const fallback = value.default
  if (fallback === null || fallback === undefined) return undefined
  const provider = typeof fallback.provider === 'string' && fallback.provider !== '' ? fallback.provider : undefined
  const model = typeof fallback.model === 'string' && fallback.model !== '' ? fallback.model : undefined
  if (provider === undefined || model === undefined) return undefined
  if (Array.isArray(value.groups)) {
    const routable = value.groups.some((group: ModelCatalogGroupLike | undefined) => {
      if (group?.id !== provider || !Array.isArray(group.models)) return false
      return group.models.some((entry: { id?: unknown } | undefined) => entry?.id === model)
    })
    if (!routable) return undefined
  }
  return { provider, model }
}

/**
 * Whether this is a loaded per-session projection rather than the `undefined`
 * / malformed value the Host yields before (or without) delivering one.
 */
function isLoadedProjection(projection: ModelSelectionProjectionLike | undefined): projection is ModelSelectionProjectionLike {
  return typeof projection === 'object' && projection !== null
    && ('next' in projection || 'lastUsed' in projection)
}

/**
 * Resolve the effective provider and model for one session.
 *
 * Precedence matches DSH's session routing:
 *   1. `projection.next` (explicit switch landed, not yet sent)
 *   2. `projection.lastUsed` (latest recorded request)
 *   3. `fallback` (shared catalog default for blank ordinary sessions)
 *
 * Once a session has its own recorded selection, a different global default
 * never overrides it.
 *
 * `undefined` for the projection is NOT a blank session: the Host has not
 * delivered (or does not provide) the session's projection yet, so it must not
 * borrow the root default.
 */
export function selectedModelOf(
  projection: ModelSelectionProjectionLike | undefined,
  fallback?: ModelRouteLike | null,
): ResolvedModelSelection | undefined {
  if (!isLoadedProjection(projection)) return undefined
  const projected = projection?.next ?? projection?.lastUsed
  const projectedProvider = normalizeModelProvider(projected?.provider)
  if (projectedProvider !== undefined) {
    const model = typeof projected?.model === 'string' && projected.model !== '' ? projected.model : undefined
    return model === undefined ? { provider: projectedProvider } : { provider: projectedProvider, model }
  }
  const fallbackProvider = normalizeModelProvider(fallback?.provider)
  if (fallbackProvider === undefined) return undefined
  const model = typeof fallback?.model === 'string' && fallback.model !== '' ? fallback.model : undefined
  return model === undefined ? { provider: fallbackProvider } : { provider: fallbackProvider, model }
}

/**
 * The provider route the session is currently pointed at.
 *
 * `next` wins over `lastUsed`, and both outrank `fallback` (the shared catalog
 * default for blank sessions). Vision Router `<provider>-vision` twins map
 * back to their source route.
 */
export function selectedProviderOf(
  projection: ModelSelectionProjectionLike | undefined,
  fallback?: ModelRouteLike | null,
): string | undefined {
  return selectedModelOf(projection, fallback)?.provider
}

function asCatalogStore(candidate: unknown): ModelCatalogStoreLike | undefined {
  if (typeof candidate !== 'object' || candidate === null) return undefined
  const store = candidate as { getSnapshot?: unknown; subscribe?: unknown }
  if (typeof store.getSnapshot !== 'function' || typeof store.subscribe !== 'function') return undefined
  return store as ModelCatalogStoreLike
}

/** Narrow Cordis context shape needed to soft-probe optional model services. */
export interface OptionalModelServicesContext {
  get(name: string): unknown
  effect(callback: () => (() => void) | void, label?: string): unknown
  inject?: (deps: readonly string[], callback: (scope: OptionalModelServicesContext) => void) => unknown
}

/**
 * Build a soft-probed {@link SessionModelFallbackSource} on the client context.
 *
 * Does NOT add `modelDirectories` or `sessions` to the plugin's hard `inject`
 * list: older DSH lines without those services still load and simply fall back
 * to `useProjection('modelSelection')`. When `ctx.inject` is present, optional
 * child watchers react if `modelDirectories` or `sessions` mounts after this
 * plugin or reloads via HMR.
 */
export function createSessionModelFallbackSource(ctx: OptionalModelServicesContext): SessionModelFallbackSource {
  let currentModelDirectories = ctx.get('modelDirectories') as { catalogState?: unknown } | undefined
  let currentSessions = ctx.get('sessions') as { subagentAddress?: (id: string) => unknown } | undefined
  const listeners = new Set<() => void>()
  const notify = (): void => {
    for (const listener of listeners) {
      try { listener() } catch { /* isolate one subscriber failure */ }
    }
  }
  ctx.effect(() => () => { listeners.clear() }, 'dsh-connect-workbuddy: model selection fallback listeners')

  const watch = (
    serviceName: 'modelDirectories' | 'sessions',
    read: () => unknown,
    write: (value: unknown) => void,
    observe?: (service: unknown, scope: OptionalModelServicesContext) => void,
  ): void => {
    if (typeof ctx.inject !== 'function') return
    try {
      ctx.inject([serviceName], scope => {
        const service = scope.get(serviceName)
        write(service)
        notify()
        try {
          scope.effect(() => () => {
            if (read() === service) {
              write(undefined)
              notify()
            }
          }, `dsh-connect-workbuddy: optional ${serviceName}`)
        } catch { /* an inactive scope cannot retain teardown */ }
        observe?.(service, scope)
      })
    } catch { /* older hosts without ctx.inject degrade to projection-only */ }
  }

  // `sessions.subagentAddress` can start returning an address only after the
  // session list learns a new summary or the parent's subagent catalog
  // projection arrives. Notice those changes so a root default that was never
  // rendered on the child cannot appear later, and one already withheld is
  // released as soon as the session is confirmed ordinary.
  const observeSessionList = (service: unknown, scope: OptionalModelServicesContext): void => {
    const list = (service as { list?: unknown } | undefined)?.list
    if (typeof list !== 'object' || list === null) return
    const subscribe = (list as { subscribe?: unknown }).subscribe
    if (typeof subscribe !== 'function') return
    try {
      scope.effect(() => subscribe.call(list, () => { notify() }) as () => void, 'dsh-connect-workbuddy: session list changes')
    } catch { /* hosts without a session-list observable keep service-mount reactivity */ }
  }

  watch(
    'modelDirectories',
    () => currentModelDirectories,
    value => { currentModelDirectories = value as { catalogState?: unknown } | undefined },
  )
  watch(
    'sessions',
    () => currentSessions,
    value => { currentSessions = value as { subagentAddress?: (id: string) => unknown } | undefined },
    observeSessionList,
  )

  return {
    catalogStore: () => {
      try {
        const service = currentModelDirectories ?? (ctx.get('modelDirectories') as { catalogState?: unknown } | undefined)
        return asCatalogStore(service?.catalogState)
      } catch { return undefined }
    },
    isSubagent: (session: string) => {
      try {
        const service = currentSessions ?? (ctx.get('sessions') as { subagentAddress?: (id: string) => unknown } | undefined)
        if (typeof service?.subagentAddress !== 'function') return undefined
        return service.subagentAddress(session) !== undefined
      } catch { return undefined }
    },
    subscribeServices: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

const noopSubscribe = (): (() => void) => () => {}
const emptySnapshot = (): undefined => undefined

/**
 * React hook resolving the session's effective provider and model.
 *
 * Subscribes to both optional service arrival/reload and the shared catalog
 * store so a blank conversation updates immediately when the catalog finishes
 * loading or the user changes the global default model.
 *
 * The catalog default is only consulted for a loaded, still-blank projection on
 * a session the Host positively identifies as ordinary. Everything else —
 * missing projection, unloaded catalog, addressed or unclassified subagent —
 * fails closed to the projection alone.
 */
export function useEffectiveModelSelection(
  projection: ModelSelectionProjectionLike | undefined,
  session: string | undefined,
  fallbackSource: SessionModelFallbackSource | undefined,
): ResolvedModelSelection | undefined {
  const [, setServiceRevision] = useState(0)
  useEffect(() => {
    if (fallbackSource?.subscribeServices === undefined) return undefined
    return fallbackSource.subscribeServices(() => { setServiceRevision(value => value + 1) })
  }, [fallbackSource])

  const ordinary = session !== undefined
    && fallbackSource?.isSubagent !== undefined
    && fallbackSource.isSubagent(session) === false
  const blank = isLoadedProjection(projection) && projection.next == null && projection.lastUsed == null
  const store = ordinary && blank ? fallbackSource?.catalogStore() : undefined
  const subscribe = useCallback(
    (listener: () => void) => store?.subscribe(listener) ?? noopSubscribe(),
    [store],
  )
  const getSnapshot = useCallback(
    () => store?.getSnapshot(),
    [store],
  )
  const catalogSnapshot = useSyncExternalStore(subscribe, getSnapshot, emptySnapshot)
  const fallback = store === undefined ? undefined : defaultCatalogSelectionOf(catalogSnapshot)
  return selectedModelOf(projection, fallback)
}
