/**
 * Issue #455: a resolved settings write is not proof that the value landed.
 * The card discards its draft on success, so a Host 200 without persistence or
 * a scope fallback that drops a pool switch must reject instead of reverting.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  WorkBuddySettingsWriteError,
  writePoolPreferences,
  writeRegionEnabled,
  writeRegionModels,
} from '../src/client/account-selection.ts'
import type { WorkBuddyAccountScope } from '../src/client/account-selection.ts'

const PREFERENCES = {
  enabled: true,
  targetModelId: 'free',
  memberAccountIds: ['account-a'],
  orderAccountIds: ['account-a'],
  autoCheckin: true,
}

function scopeWith(initial: Record<string, unknown>, options: { locked?: boolean, dropAutoCheckin?: boolean } = {}): {
  scope: WorkBuddyAccountScope
  document: () => Record<string, unknown>
} {
  let document: Record<string, unknown> = structuredClone(initial)
  return {
    scope: {
      getSnapshot: () => ({ value: document }),
      set: async (field: string, value: unknown) => {
        if (options.locked === true) return
        const next = structuredClone(value) as Record<string, unknown>
        if (options.dropAutoCheckin === true && field === 'regions') {
          const cn = next['cn'] as { pool?: Record<string, unknown> } | undefined
          if (cn?.pool !== undefined) delete cn.pool['autoCheckin']
        }
        document = { ...document, [field]: next }
      },
    },
    document: () => document,
  }
}

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify({ value }), { status: 200, headers: { 'content-type': 'application/json' } })
}

afterEach(() => { vi.unstubAllGlobals() })

describe('pool save validation (#455)', () => {
  it('rejects when the Host returns 200 with the old value and the scope is locked', async () => {
    const initial = { regions: { cn: { pool: { enabled: false, memberAccountIds: [], orderAccountIds: [] } } } }
    const { scope, document } = scopeWith(initial, { locked: true })
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(initial.regions)))
    await expect(writePoolPreferences(scope, 'cn', PREFERENCES)).rejects.toThrow(WorkBuddySettingsWriteError)
    expect(document()).toEqual(initial)
  })

  it('keeps the legacy ok:true Host contract compatible', async () => {
    const initial = { regions: { cn: { pool: { enabled: false, memberAccountIds: [], orderAccountIds: [] } } } }
    const { scope } = scopeWith(initial, { locked: true })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })))
    await expect(writePoolPreferences(scope, 'cn', PREFERENCES)).resolves.toBeUndefined()
  })

  it('rejects when the scope fallback silently drops autoCheckin', async () => {
    const initial = { regions: { cn: { pool: { enabled: false, memberAccountIds: [], orderAccountIds: [] } } } }
    const { scope } = scopeWith(initial, { dropAutoCheckin: true })
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline') }))
    await expect(writePoolPreferences(scope, 'cn', PREFERENCES)).rejects.toThrow(WorkBuddySettingsWriteError)
  })

  it('accepts a real Host round-trip for autoCheckin true and false', async () => {
    for (const autoCheckin of [true, false]) {
      const initial = { regions: { cn: { enabled: true, pool: { enabled: true, memberAccountIds: [], orderAccountIds: [] } } } }
      const { scope, document } = scopeWith(initial)
      vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { value: { cn: { pool: Record<string, unknown> } } }
        const stored = {
          ...initial.regions.cn,
          pool: { ...initial.regions.cn.pool, ...body.value.cn.pool },
        }
        return jsonResponse({ cn: stored })
      }))
      await expect(writePoolPreferences(scope, 'cn', { ...PREFERENCES, autoCheckin })).resolves.toBeUndefined()
      expect((document()['regions'] as { cn: { pool: { autoCheckin?: boolean } } }).cn.pool.autoCheckin).toBe(autoCheckin)
    }
  })

  it('sends only model-owned fields so a stale mirror cannot overwrite Host pool switches', async () => {
    const initial = {
      regions: {
        cn: {
          lastCatalog: [{ id: 'old' }],
          enabledModelIds: ['old'],
          pool: { enabled: true, autoCheckin: false, memberAccountIds: [], orderAccountIds: [] },
        },
      },
    }
    const { scope, document } = scopeWith(initial)
    const payload = {
      lastCatalog: [{ id: 'new' }],
      enabledModelIds: ['new'],
      imageModelIds: [],
      contextBudgets: {},
    }
    let posted: { value: { cn: Record<string, unknown> } } | undefined
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      posted = JSON.parse(String(init?.body)) as { value: { cn: Record<string, unknown> } }
      return jsonResponse({
        cn: {
          ...payload,
          pool: { enabled: true, autoCheckin: true, memberAccountIds: [], orderAccountIds: [] },
        },
      })
    }))
    await writeRegionModels(scope, 'cn', payload)
    expect(posted?.value.cn['pool']).toBeUndefined()
    expect((document()['regions'] as { cn: { pool: { autoCheckin?: boolean } } }).cn.pool.autoCheckin).toBe(true)
  })

  it('sends only the enabled flag when switching a region', async () => {
    const initial = { regions: { cn: { enabled: true, pool: { autoCheckin: true } } } }
    const { scope } = scopeWith(initial)
    let posted: { value: { cn: Record<string, unknown> } } | undefined
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      posted = JSON.parse(String(init?.body)) as { value: { cn: Record<string, unknown> } }
      return jsonResponse({ cn: { ...initial.regions.cn, enabled: false } })
    }))
    await writeRegionEnabled(scope, 'cn', false, { ...initial.regions.cn, enabled: false })
    expect(posted?.value.cn).toEqual({ enabled: false })
  })
})
