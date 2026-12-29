import { describe, expect, it } from 'vitest'
import {
  configuredAccountsOf,
  isFileContentionWriteError,
  WorkBuddySettingsWriteError,
  writeAccountSlot,
  writeRegionCreditLedger,
  writeRegionEnabled,
  writeRegionMultiplierRefresh,
  writeRegionModels,
  writeRegionNewModelsShown,
  writePoolPreferences,
  writeUpstreamSwitch,
} from '../src/client/account-selection.ts'
import type { WorkBuddyAccountScope } from '../src/client/account-selection.ts'

/**
 * Whether a save failure is the Windows locked-file refusal.
 *
 * The distinction decides which message the user sees: the contention hint tells
 * them to close the program holding the file, which is useless advice for any
 * other failure. The strings below are the ones actually observed — the first
 * was captured live from the 3.0.0 host with the profile's patch file held open.
 */
describe('isFileContentionWriteError', () => {
  it('recognises the refusal a Windows file lock produces', () => {
    const live = new WorkBuddySettingsWriteError(
      'regions',
      "Host save refused: Error EPERM: operation not permitted, rename "
      + "'C:\\Users\\<you>\\.dsh\\profiles\\desktop\\cordis.patch.yml.79498ff8fb27.tmp' "
      + "-> 'C:\\Users\\<you>\\.dsh\\profiles\\desktop\\cordis.patch.yml'",
    )
    expect(isFileContentionWriteError(live)).toBe(true)
  })

  it('accepts the other two codes Windows uses for the same condition', () => {
    // `dsh-atomic-write` retries exactly EACCES/EBUSY/EPERM on win32, so these
    // are the three spellings this refusal can arrive as.
    expect(isFileContentionWriteError(new Error('EBUSY: resource busy or locked'))).toBe(true)
    expect(isFileContentionWriteError(new Error('EACCES: permission denied'))).toBe(true)
  })

  it('does not fire for a failure that has nothing to do with the file', () => {
    // Otherwise the hint sends the user hunting for a program holding a file
    // that no one is holding.
    expect(isFileContentionWriteError(new Error('value must be an integer'))).toBe(false)
    expect(isFileContentionWriteError(new Error('workbuddy: settings field "regions" was not persisted by the settings write'))).toBe(false)
    expect(isFileContentionWriteError(undefined)).toBe(false)
    expect(isFileContentionWriteError('boom')).toBe(false)
  })

  it('matches the code token, not a substring of another word', () => {
    // Word boundaries, so an unrelated identifier cannot smuggle the hint in.
    expect(isFileContentionWriteError(new Error('XEPERMZ'))).toBe(false)
    expect(isFileContentionWriteError(new Error('myEBUSYvalue'))).toBe(false)
  })
})

/**
 * A settings scope that reproduces the Windows silent-failure shape.
 *
 * On Windows the profile's configuration file is replaced by writing a temp file and renaming it
 * over the target; an antivirus scanner, a sync client, or an open editor can
 * hold the file, and `@deepseek-ai/dsh-atomic-write` retries `EPERM`/`EBUSY`/
 * `EACCES` only on `win32`. When those retries are exhausted the client's
 * `mutate()` handles the unsuccessful response by reloading Host state and
 * merely RETURNING — so `await set()` succeeds and the document never changed.
 *
 * `locked` models exactly that: the promise resolves, the write is dropped.
 */
function scopeWith(initial: Record<string, unknown>, options: { locked?: boolean } = {}): {
  scope: WorkBuddyAccountScope
  document: () => Record<string, unknown>
  writes: () => number
} {
  let document: Record<string, unknown> = { ...initial }
  let writes = 0
  return {
    scope: {
      getSnapshot: () => ({ value: document }),
      set: async (field: string, value: unknown) => {
        writes += 1
        // A locked file: the call settles normally, nothing is stored.
        if (options.locked === true) return
        document = { ...document, [field]: value }
      },
    },
    document: () => document,
    writes: () => writes,
  }
}

describe('configuredAccountsOf', () => {
  it('reads the accounts object and tolerates every absent shape', () => {
    expect(configuredAccountsOf({ accounts: { cn: 'a', global: 'b' } })).toEqual({ cn: 'a', global: 'b' })
    expect(configuredAccountsOf({})).toEqual({})
    expect(configuredAccountsOf(undefined)).toEqual({})
    // A non-object section must not throw: the card reads this on first paint.
    expect(configuredAccountsOf({ accounts: 'nonsense' })).toEqual({})
    expect(configuredAccountsOf({ accounts: null })).toEqual({})
  })
})

describe('writeAccountSlot', () => {
  it('saves a pick and preserves the other region', async () => {
    const { scope, document } = scopeWith({ accounts: { global: 'kept' } })
    await writeAccountSlot(scope, 'cn', 'chosen')
    expect(document()).toEqual({ accounts: { global: 'kept', cn: 'chosen' } })
  })

  it('writes the empty-string sentinel for a clear, not an absent key', async () => {
    // Absent and '' mean different things to the Host: absent falls back to the
    // legacy accountId, '' terminates that fallback. A clear that removed the
    // key instead of writing the sentinel would silently resurrect the choice.
    const { scope, document } = scopeWith({ accounts: { cn: 'saved' } })
    await writeAccountSlot(scope, 'cn', '')
    expect(document()).toEqual({ accounts: { cn: '' } })
    expect(Object.hasOwn(document()['accounts'] as object, 'cn')).toBe(true)
  })

  it('throws when the write silently did not persist (issue #11 on Windows)', async () => {
    // The whole point: `set()` resolved, so the caller would otherwise report
    // success — and the card would show "cleared" while the old selection keeps
    // running, which is exactly the confusion the state line exists to remove.
    const { scope, writes } = scopeWith({ accounts: { cn: 'saved' } }, { locked: true })
    await expect(writeAccountSlot(scope, 'cn', '')).rejects.toThrow(WorkBuddySettingsWriteError)
    expect(writes()).toBe(1)
  })

  it('reports which field failed so the card can name it', async () => {
    const { scope } = scopeWith({}, { locked: true })
    await expect(writeAccountSlot(scope, 'cn', 'x')).rejects.toMatchObject({
      name: 'WorkBuddySettingsWriteError',
      field: 'accounts',
    })
  })

  it('does not mistake an absent key for a successful clear', async () => {
    // A scope that DROPS the slot entirely instead of storing the sentinel:
    // the value reads back as `undefined`, which is not `''`. Accepting it
    // would report success for a write that reintroduced the legacy fallback.
    const scope: WorkBuddyAccountScope = {
      getSnapshot: () => ({ value: { accounts: {} } }),
      set: async () => {},
    }
    await expect(writeAccountSlot(scope, 'cn', '')).rejects.toThrow(WorkBuddySettingsWriteError)
  })

  it('accepts a write that lands, including a real id', async () => {
    const { scope } = scopeWith({ accounts: {} })
    await expect(writeAccountSlot(scope, 'global', 'global-id')).resolves.toBeUndefined()
  })

  it('reads back through the same resolved value the card writes from', async () => {
    // The write and the verification must look at ONE source. The bound scope
    // updates its mirror inside `set()` and `getSnapshot()` reads the store
    // synchronously (flush defaults to 'sync'), so a landed write is visible by
    // the time the promise settles — no polling and no false failure.
    const { scope, document } = scopeWith({ accounts: { global: 'kept' } })
    await writeAccountSlot(scope, 'cn', 'chosen')
    // What the card reads next must agree with what was verified.
    expect(configuredAccountsOf(scope.getSnapshot().value)).toEqual(document()['accounts'])
  })
})

describe('writeRegionModels', () => {
  const payload = {
    lastCatalog: [{ id: 'glm-5.3' }, { id: 'auto' }],
    enabledModelIds: ['glm-5.3'],
    imageModelIds: [],
    contextBudgets: {},
  }

  it('saves the region slot and preserves the other region', async () => {
    const { scope, document } = scopeWith({ regions: { global: { enabledModelIds: ['gpt-5.6-sol'] } } })
    await writeRegionModels(scope, 'cn', payload)
    expect(document()['regions']).toEqual({
      global: { enabledModelIds: ['gpt-5.6-sol'] },
      cn: payload,
    })
  })

  it('throws when the model save silently did not persist', async () => {
    // A save DISCARDS the draft afterwards, so a write that did not land makes
    // the card throw away the user's only copy while reporting success.
    const { scope } = scopeWith({ regions: {} }, { locked: true })
    await expect(writeRegionModels(scope, 'cn', payload)).rejects.toThrow(WorkBuddySettingsWriteError)
  })

  it('detects a truncated catalog rather than trusting a present-but-wrong slot', async () => {
    // The slot exists and is an object — a shallow "did anything land?" check
    // would pass — but the catalog differs from what was written.
    const scope: WorkBuddyAccountScope = {
      getSnapshot: () => ({ value: { regions: { cn: { lastCatalog: [{ id: 'glm-5.3' }] } } } }),
      set: async () => {},
    }
    await expect(writeRegionModels(scope, 'cn', payload)).rejects.toThrow(WorkBuddySettingsWriteError)
  })

  it('names the field it failed on', async () => {
    const { scope } = scopeWith({}, { locked: true })
    await expect(writeRegionModels(scope, 'cn', payload)).rejects.toMatchObject({ field: 'regions' })
  })

  it('accepts a save that lands', async () => {
    const { scope } = scopeWith({})
    await expect(writeRegionModels(scope, 'global', payload)).resolves.toBeUndefined()
  })
})

describe('writeRegionEnabled', () => {
  /** The region's whole slot, as the card builds it from one snapshot read. */
  const slot = (enabled: boolean): Record<string, unknown> => ({
    enabled,
    lastCatalog: [{ id: 'glm-5.3' }],
    enabledModelIds: ['glm-5.3'],
  })

  it('verifies the flag actually landed instead of trusting a resolved set()', async () => {
    // THE regression this guards. The toggle used to call `scope.set()`
    // directly, so on a scope that settles without storing anything the switch
    // appeared to work and then silently reverted — the same silent-failure
    // mode the account and catalog writes were already protected against.
    // `locked` reproduces exactly that scope.
    const { scope } = scopeWith({ regions: { cn: slot(true) } }, { locked: true })
    await expect(writeRegionEnabled(scope, 'cn', false, slot(false)))
      .rejects.toThrow(WorkBuddySettingsWriteError)
  })

  it('names the field it failed on', async () => {
    const { scope } = scopeWith({}, { locked: true })
    await expect(writeRegionEnabled(scope, 'cn', false, slot(false)))
      .rejects.toMatchObject({ field: 'regions' })
  })

  it('accepts a switch that lands', async () => {
    const { scope, document } = scopeWith({ regions: { cn: slot(true) } })
    await expect(writeRegionEnabled(scope, 'cn', false, slot(false))).resolves.toBeUndefined()
    const regions = document()['regions'] as Record<string, { enabled?: boolean }>
    expect(regions.cn?.enabled).toBe(false)
  })

  it('carries the rest of the slot through, so a switch keeps the directory', async () => {
    // Only `enabled` may change: the user's model picks, image opt-ins and
    // context budgets ride in the same object and must survive the round trip.
    const { scope, document } = scopeWith({ regions: {} })
    await writeRegionEnabled(scope, 'cn', false, slot(false))
    const regions = document()['regions'] as Record<string, { lastCatalog?: unknown, enabledModelIds?: unknown }>
    expect(regions.cn?.lastCatalog).toEqual([{ id: 'glm-5.3' }])
    expect(regions.cn?.enabledModelIds).toEqual(['glm-5.3'])
  })

  it('rejects a slot that exists but carries the WRONG flag', async () => {
    // A present slot is not proof: a shallow check would pass here while the
    // provider stayed switched on.
    const scope: WorkBuddyAccountScope = {
      getSnapshot: () => ({ value: { regions: { cn: { enabled: true } } } }),
      set: async () => {},
    }
    await expect(writeRegionEnabled(scope, 'cn', false, { enabled: true }))
      .rejects.toThrow(WorkBuddySettingsWriteError)
  })
})

/**
 * The pool preferences write.
 *
 * These matter more than most writes: the card DISCARDS its draft once the
 * write resolves, so a write that reports success without landing would throw
 * the user's selection away with nothing to recover from.
 */
describe('writePoolPreferences', () => {
  const PREFERENCES = {
    enabled: true,
    targetModelId: 'glm-5.3',
    memberAccountIds: ['a', 'b'],
    // No manual priority yet: an empty list is a real, saveable state meaning
    // "let the credit policy decide". The field is REQUIRED rather than optional
    // so a caller cannot forget it — a forgotten order would silently wipe a
    // saved sort on the next membership edit.
    orderAccountIds: [] as string[],
  }

  it('stores the preferences under the region slot', async () => {
    const { scope, document } = scopeWith({ regions: { cn: {} } })
    await writePoolPreferences(scope, 'cn', { ...PREFERENCES })
    const pool = (document()['regions'] as Record<string, { pool?: unknown }>).cn?.pool
    expect(pool).toEqual({ ...PREFERENCES })
  })

  it('round-trips the two growth switches when they are supplied (issue #286)', async () => {
    // Both are opt-in: absent means "leave untouched"; supplied false is a real
    // value that must be written (it is how the user turns a job back off).
    const { scope, document } = scopeWith({ regions: { cn: {} } })
    await writePoolPreferences(scope, 'cn', {
      ...PREFERENCES,
      growthRedeem: true,
      growthActivity: false,
      growthTravel: true,
    })
    const pool = (document()['regions'] as Record<string, { pool?: Record<string, unknown> }>).cn?.pool
    expect(pool?.['growthRedeem']).toBe(true)
    expect(pool?.['growthActivity']).toBe(false)
    expect(pool?.['growthTravel']).toBe(true)
  })

  it('leaves growth switches untouched when the caller omits them', async () => {
    const { scope, document } = scopeWith({
      regions: { cn: { pool: { ...PREFERENCES, growthRedeem: true, growthActivity: true, growthTravel: true } } },
    })
    await writePoolPreferences(scope, 'cn', { ...PREFERENCES })
    const pool = (document()['regions'] as Record<string, { pool?: Record<string, unknown> }>).cn?.pool
    expect(pool?.['growthRedeem']).toBe(true)
    expect(pool?.['growthActivity']).toBe(true)
    expect(pool?.['growthTravel']).toBe(true)
  })

  it('writes the credit safety line when supplied (#376)', async () => {
    const { scope, document } = scopeWith({ regions: { cn: {} } })
    await writePoolPreferences(scope, 'cn', { ...PREFERENCES, creditFloor: 50 })
    const pool = (document()['regions'] as Record<string, { pool?: Record<string, unknown> }>).cn?.pool
    expect(pool?.['creditFloor']).toBe(50)
  })

  it('writes the expiring-soon window when supplied, and preserves it when omitted', async () => {
    const { scope, document } = scopeWith({ regions: { cn: {} } })
    await writePoolPreferences(scope, 'cn', { ...PREFERENCES, expiringSoonDays: 7 })
    const pool = (document()['regions'] as Record<string, { pool?: Record<string, unknown> }>).cn?.pool
    expect(pool?.['expiringSoonDays']).toBe(7)

    // A save from a caller that predates the setting must not reset it to the default.
    const existing = scopeWith({
      regions: { cn: { pool: { ...PREFERENCES, expiringSoonDays: 7 } } },
    })
    await writePoolPreferences(existing.scope, 'cn', { ...PREFERENCES })
    const preserved = (existing.document()['regions'] as Record<string, { pool?: Record<string, unknown> }>).cn?.pool
    expect(preserved?.['expiringSoonDays']).toBe(7)
  })


  it('PRESERVES the model list when saving pool preferences', async () => {
    // The pool shares a slot with the model list, so this write must merge
    // rather than replace — otherwise configuring the pool would delete the
    // user's models.
    const { scope, document } = scopeWith({
      regions: { cn: { lastCatalog: [{ id: 'm' }], enabledModelIds: ['m'] } },
    })
    await writePoolPreferences(scope, 'cn', { ...PREFERENCES })
    const slot = (document()['regions'] as Record<string, Record<string, unknown>>).cn
    expect(slot?.['lastCatalog']).toEqual([{ id: 'm' }])
    expect(slot?.['enabledModelIds']).toEqual(['m'])
    expect(slot?.['pool']).toEqual({ ...PREFERENCES })
  })

  it('accepts a membership set stored in a different ORDER', async () => {
    // Stored order is not meaningful; an order-sensitive check would reject a
    // write that landed correctly, and the card would then report a save
    // failure for a selection it actually stored.
    const { scope } = scopeWith({
      regions: { cn: { pool: { ...PREFERENCES, memberAccountIds: ['b', 'a'] } } },
    })
    // The merge base is the snapshot, so the swapped order is what lands; the
    // verification must still accept it.
    await expect(writePoolPreferences(scope, 'cn', { ...PREFERENCES })).resolves.toBeUndefined()
  })

  it('accepts an empty membership set', async () => {
    // "Nothing checked" is a real, saveable state — it is what keeps the batch
    // buttons disabled.
    const { scope, document } = scopeWith({ regions: { cn: {} } })
    const empty = { ...PREFERENCES, memberAccountIds: [] as string[], enabled: false, }
    await writePoolPreferences(scope, 'cn', empty)
    const pool = (document()['regions'] as Record<string, { pool?: { memberAccountIds?: string[] } }>).cn?.pool
    expect(pool?.memberAccountIds).toEqual([])
  })

  it('reports a write that did not persist instead of dropping the draft', async () => {
    // A locked profile settles without storing; the card treats a resolved write
    // as permission to discard its draft, so this must throw.
    const { scope } = scopeWith({ regions: { cn: {} } }, { locked: true })
    await expect(writePoolPreferences(scope, 'cn', { ...PREFERENCES }))
      .rejects.toBeInstanceOf(WorkBuddySettingsWriteError)
  })

  it('persists the probe size when the caller supplies one', async () => {
    const { scope, document } = scopeWith({ regions: { cn: {} } })
    await writePoolPreferences(scope, 'cn', { ...PREFERENCES, probeInputTokens: 50_000 })
    const pool = (document()['regions'] as Record<string, { pool?: Record<string, unknown> }>).cn?.pool
    expect(pool?.['probeInputTokens']).toBe(50_000)
  })

  it('leaves the key ABSENT when the probe size is not supplied', async () => {
    // The case that keeps an old profile's saved shape identical: a caller that
    // never learnt about the setting must not write `undefined` (which JSON
    // drops) or `0` (which would read back as "the user chose the default"). The
    // exact-equality assertion in the first test of this suite would also fail on
    // an extra key — this states the intent explicitly.
    const { scope, document } = scopeWith({ regions: { cn: {} } })
    await writePoolPreferences(scope, 'cn', { ...PREFERENCES })
    const pool = (document()['regions'] as Record<string, { pool?: Record<string, unknown> }>).cn?.pool
    expect(pool).not.toHaveProperty('probeInputTokens')
    // `orderAccountIds` IS present, as `[]`: unlike `probeInputTokens` it is
    // never omitted, because the positional read-back check needs a real array
    // to compare. An empty list is the "no manual order" state.
    expect(Object.keys(pool ?? {}).sort()).toEqual(['enabled', 'memberAccountIds', 'orderAccountIds', 'targetModelId'])
  })

  it('accepts a stored probe size of 0 for a request that omitted it', async () => {
    // The host normalises an unset size to `0` in its config schema, so a
    // read-back reporting `0` for an omitted request must still count as landed —
    // otherwise the card reports a save failure and keeps the draft on screen for
    // a write that actually succeeded.
    const { scope } = scopeWith({ regions: { cn: { pool: { ...PREFERENCES, probeInputTokens: 0 } } } })
    await expect(writePoolPreferences(scope, 'cn', { ...PREFERENCES })).resolves.toBeUndefined()
  })

  it('reports a probe size that did not persist', async () => {
    // A size that silently fails to store is the failure this setting cannot
    // tolerate: the user would keep testing at the wrong size with no indication.
    const { scope } = scopeWith({ regions: { cn: {} } }, { locked: true })
    await expect(writePoolPreferences(scope, 'cn', { ...PREFERENCES, probeInputTokens: 100_000 }))
      .rejects.toBeInstanceOf(WorkBuddySettingsWriteError)
  })

  it('heals a corrupted `regions` field instead of spreading its wreckage', async () => {
    // The "restart reset" report. The browser mirror holds whatever the Host document holds, so
    // a profile written by the buggy catalog repair arrives here as a field with
    // `accounts` / `cliBridge` copies beside a nested `regions` map. Using that
    // as the write base put the copies straight back into every save — the
    // document could never get clean, even after the writer was fixed.
    const { scope, document } = scopeWith({
      regions: {
        accounts: { enabled: true },
        regions: { global: { pool: { enabled: true, memberAccountIds: ['g1'] } } },
        cliBridge: { enabled: false },
        cn: { lastCatalog: [{ id: 'm' }] },
      },
    })
    await writePoolPreferences(scope, 'cn', { ...PREFERENCES })
    const regions = document()['regions'] as Record<string, Record<string, unknown>>
    expect(Object.keys(regions).sort()).toEqual(['cn', 'global'])
    expect(regions['accounts']).toBeUndefined()
    expect(regions['cliBridge']).toBeUndefined()
    expect(regions['regions']).toBeUndefined()
    // The write itself still landed, and the buried sibling region survived it.
    expect(regions['cn']?.['pool']).toEqual({ ...PREFERENCES })
    expect(regions['cn']?.['lastCatalog']).toEqual([{ id: 'm' }])
    expect(regions['global']).toEqual({ pool: { enabled: true, memberAccountIds: ['g1'] } })
  })
})

/**
 * The two saves coexist in ONE region slot.
 *
 * The model list, the provider switch, and the pool's preferences are all
 * fields of the same `regions[region]` object. Every writer therefore has to
 * merge onto the existing slot: a writer that replaced the slot would delete
 * the other features' settings, so configuring the pool would wipe the user's
 * models (or the reverse), with no error to explain it.
 */
describe('coexisting writers on one region slot', () => {
  it('saving the MODEL LIST keeps the pool preferences', async () => {
    const { scope, document } = scopeWith({
      regions: { cn: { pool: { enabled: true, memberAccountIds: ['a'] } } },
    })
    await writeRegionModels(scope, 'cn', {
      lastCatalog: [{ id: 'm' }],
      enabledModelIds: ['m'],
    })
    const slot = (document()['regions'] as Record<string, Record<string, unknown>>).cn
    expect(slot?.['pool']).toEqual({ enabled: true, memberAccountIds: ['a'] })
    expect(slot?.['lastCatalog']).toEqual([{ id: 'm' }])
  })

  it('saving the POOL keeps the model list', async () => {
    const { scope, document } = scopeWith({
      regions: { cn: { lastCatalog: [{ id: 'm' }], enabledModelIds: ['m'] } },
    })
    await writePoolPreferences(scope, 'cn', {
      enabled: true,
      targetModelId: '',
      memberAccountIds: ['a'],
      orderAccountIds: [],
    })
    const slot = (document()['regions'] as Record<string, Record<string, unknown>>).cn
    expect(slot?.['lastCatalog']).toEqual([{ id: 'm' }])
    expect(slot?.['enabledModelIds']).toEqual(['m'])
    expect((slot?.['pool'] as Record<string, unknown>)?.['enabled']).toBe(true)
  })

  it('toggling the PROVIDER keeps both the model list and the pool', async () => {
    const { scope, document } = scopeWith({
      regions: { cn: { lastCatalog: [{ id: 'm' }], pool: { enabled: true } } },
    })
    const slot = (document()['regions'] as Record<string, Record<string, unknown>>).cn ?? {}
    await writeRegionEnabled(scope, 'cn', false, { ...slot, enabled: false })
    const after = (document()['regions'] as Record<string, Record<string, unknown>>).cn
    expect(after?.['enabled']).toBe(false)
    expect(after?.['lastCatalog']).toEqual([{ id: 'm' }])
    expect(after?.['pool']).toEqual({ enabled: true })
  })

  it('never disturbs the sibling region', async () => {
    const { scope, document } = scopeWith({
      regions: {
        cn: { pool: { enabled: true } },
        global: { lastCatalog: [{ id: 'g' }], pool: { enabled: false } },
      },
    })
    await writePoolPreferences(scope, 'cn', {
      enabled: false,
      targetModelId: '',
      memberAccountIds: [],
      orderAccountIds: [],
    })
    const regions = document()['regions'] as Record<string, Record<string, unknown>>
    expect(regions.global).toEqual({ lastCatalog: [{ id: 'g' }], pool: { enabled: false } })
  })
})

/**
 * The new-model-segment opt-in write.
 *
 * Two properties matter here and nowhere else. First, the landed check is
 * `=== shown`, so a write of `false` verifies just as strictly as a `true` —
 * which is what makes "turn it off and have it stay off" true. Second, the
 * whole region slot travels, because a write that dropped its siblings would
 * erase the user's model picks along with a display preference.
 */
describe('writeRegionNewModelsShown', () => {
  /** The region's whole slot, as the card builds it from one snapshot read. */
  const slot = (shown: boolean): Record<string, unknown> => ({
    showNewModelsInMainUi: shown,
    lastCatalog: [{ id: 'glm-5.3' }],
    enabledModelIds: ['glm-5.3'],
  })

  it('verifies the flag actually landed instead of trusting a resolved set()', async () => {
    // Store the OPPOSITE of what is being written, so a no-op `set` leaves a
    // mismatch behind. (Writing the value already stored would "land" trivially
    // and prove nothing — which is exactly how this assertion first went green
    // against a locked scope.)
    const { scope } = scopeWith({ regions: { cn: slot(true) } }, { locked: true })
    await expect(writeRegionNewModelsShown(scope, 'cn', false, slot(false)))
      .rejects.toThrow(WorkBuddySettingsWriteError)
  })

  it('names the field it failed on', async () => {
    const { scope } = scopeWith({}, { locked: true })
    await expect(writeRegionNewModelsShown(scope, 'cn', true, slot(true)))
      .rejects.toMatchObject({ field: 'regions' })
  })

  it('accepts a write that lands, in both directions', async () => {
    const on = scopeWith({ regions: { cn: slot(false) } })
    await expect(writeRegionNewModelsShown(on.scope, 'cn', true, slot(true))).resolves.toBeUndefined()
    const regions = on.document()['regions'] as Record<string, { showNewModelsInMainUi?: boolean }>
    expect(regions.cn?.showNewModelsInMainUi).toBe(true)

    const off = scopeWith({ regions: { cn: slot(true) } })
    await expect(writeRegionNewModelsShown(off.scope, 'cn', false, slot(false))).resolves.toBeUndefined()
    const after = off.document()['regions'] as Record<string, { showNewModelsInMainUi?: boolean }>
    expect(after.cn?.showNewModelsInMainUi).toBe(false)
  })

  it('carries the rest of the slot through, so a display toggle keeps the directory', async () => {
    const { scope, document } = scopeWith({ regions: {} })
    await writeRegionNewModelsShown(scope, 'cn', true, slot(true))
    const regions = document()['regions'] as Record<string, { lastCatalog?: unknown, enabledModelIds?: unknown }>
    expect(regions.cn?.lastCatalog).toEqual([{ id: 'glm-5.3' }])
    expect(regions.cn?.enabledModelIds).toEqual(['glm-5.3'])
  })

  it('rejects a slot that exists but carries the WRONG flag', async () => {
    const scope: WorkBuddyAccountScope = {
      getSnapshot: () => ({ value: { regions: { cn: { showNewModelsInMainUi: false } } } }),
      set: async () => {},
    }
    await expect(writeRegionNewModelsShown(scope, 'cn', true, { showNewModelsInMainUi: false }))
      .rejects.toThrow(WorkBuddySettingsWriteError)
  })
})

/**
 * THE FALLBACK WRITE PATH, FOR EVERY FIELD KIND IT CAN CARRY.
 *
 * `writeUpstreamSwitch` writes to the Host endpoint first; when that is
 * unreachable it falls back to `scope.set`, then verifies the value landed by
 * reading it back. That verification is a chain of type-specific arms, and the
 * FINAL arm spreads a `readonly string[]`.
 *
 * A boolean field that is not named in an earlier arm therefore reaches that
 * spread, and `[...true]` throws `TypeError: true is not iterable`. That is what
 * happened to `dropAllThinking` (issue #213): the save had already LANDED, but
 * verification threw, so the card reported a failure and left the switch
 * un-flipped while the config really had changed. A false failure on a
 * successful write is worse than a plain failure — the user sees an error for an
 * operation that worked.
 *
 * These tests drive the REAL `writeUpstreamSwitch` down the fallback path
 * (no fetch stub, so the Host endpoint attempt fails) for one field of each kind,
 * which is what makes the arm chain itself the thing under test.
 */
describe('writeUpstreamSwitch verification, on the fallback path', () => {
  /** No Host endpoint: `fetch` rejects, so the scope path is the one that runs. */
  const withoutHost = async <T>(run: () => Promise<T>): Promise<T> => {
    const realFetch = globalThis.fetch
    globalThis.fetch = (() => Promise.reject(new Error('no host endpoint'))) as typeof fetch
    try {
      return await run()
    } finally {
      globalThis.fetch = realFetch
    }
  }

  it('verifies a plain boolean switch without throwing', async () => {
    const { scope, document } = scopeWith({})
    await withoutHost(() => writeUpstreamSwitch(scope, 'dropAllThinking', true))
    expect(document()['dropAllThinking']).toBe(true)
    // …and the OFF direction, so a read-back that always answered `true` fails.
    await withoutHost(() => writeUpstreamSwitch(scope, 'dropAllThinking', false))
    expect(document()['dropAllThinking']).toBe(false)
  })

  it('verifies every other boolean and array kind the same way', async () => {
    // The regression this pins is "a new field fell into the wrong arm", so each
    // arm is exercised: boolean (two of them), string[], and an object block.
    const { scope, document } = scopeWith({})
    await withoutHost(() => writeUpstreamSwitch(scope, 'keepPromptLast', true))
    expect(document()['keepPromptLast']).toBe(true)
    await withoutHost(() => writeUpstreamSwitch(scope, 'extraInjectedPrefixes', ['a', 'b']))
    expect(document()['extraInjectedPrefixes']).toEqual(['a', 'b'])
    await withoutHost(() => writeUpstreamSwitch(scope, 'sessionTitle', { enabled: true, model: 'wb-lite' }))
    expect(document()['sessionTitle']).toEqual({ enabled: true, model: 'wb-lite' })
  })

  it('still reports a real failure when the write is dropped by a locked file', async () => {
    // The complement: the fallback must not swallow a genuine failure. Without
    // this, "never throws" would pass while every broken write went unreported.
    const { scope } = scopeWith({}, { locked: true })
    await expect(withoutHost(() => writeUpstreamSwitch(scope, 'dropAllThinking', true)))
      .rejects.toBeInstanceOf(WorkBuddySettingsWriteError)
  })
})

/**
 * The price-refresh write posts ONLY the keys the user touched.
 *
 * THE BUG THIS PINS. The region slot handed to this writer is built from the
 * browser's SETTINGS MIRROR, which is documented as stale for this namespace —
 * and the scheduled price refresh makes that concrete: the Host repriced
 * `lastCatalog` in the background, so the mirror's copy can be a full interval
 * old. Posting the whole slot made the Host's second-level merge adopt that old
 * directory ("a field the client does send still wins"), rolling every price
 * back until the next scheduled run. The pool picks its probe target with
 * `creditMultiplier === 0`, so a rollback is not cosmetic: it can send the pool
 * after a model that has started charging.
 *
 * WHAT IS ASSERTED IS THE REQUEST BODY, not the resulting document. Both shapes
 * produce the same stored slot on a host with no concurrent writes, so a
 * document-only check would pass either way and prove nothing.
 */
describe('writeRegionMultiplierRefresh', () => {
  /** Capturing Host endpoint: records the posted body and merges it like the Host. */
  function hostEndpoint(stored: Record<string, unknown>): {
    posts: { field: string, value: Record<string, unknown> }[]
    restore: () => void
  } {
    const posts: { field: string, value: Record<string, unknown> }[] = []
    const realFetch = globalThis.fetch
    globalThis.fetch = (async (_url: never, init: { body?: string }) => {
      const body = JSON.parse(init.body ?? '{}') as { field: string, value: Record<string, unknown> }
      posts.push(body)
      // Level 1 = field keys, level 2 = the slot's own keys, exactly as the
      // `__save` route merges. This is what makes an omitted key survive.
      const merged: Record<string, unknown> = { ...stored }
      for (const [region, slot] of Object.entries(body.value)) {
        const prior = merged[region]
        merged[region] = typeof prior === 'object' && prior !== null && typeof slot === 'object' && slot !== null
          ? { ...(prior as Record<string, unknown>), ...(slot as Record<string, unknown>) }
          : slot
      }
      return new Response(JSON.stringify({ ok: true, value: merged }), { status: 200 })
    }) as typeof fetch
    return { posts, restore: () => { globalThis.fetch = realFetch } }
  }

  it('omits the untouched keys so the Host keeps what it wrote', async () => {
    // The Host's authoritative slot: repriced by the background timer, which the
    // browser mirror does not know about.
    const host = hostEndpoint({
      regions: { cn: { enabled: true, autoRefreshMultipliers: true, lastCatalog: [{ id: 'glm-5.3', creditMultiplier: 0.41 }] } },
    })
    try {
      // The card's slot: same region, but with the STALE directory it read when
      // the page loaded.
      const { scope } = scopeWith({ regions: { cn: { enabled: true, lastCatalog: [{ id: 'glm-5.3', creditMultiplier: 0.69 }] } } })
      await writeRegionMultiplierRefresh(
        scope,
        'cn',
        { autoRefreshMultipliers: false },
        { enabled: true, lastCatalog: [{ id: 'glm-5.3', creditMultiplier: 0.69 }] },
      )
      expect(host.posts).toHaveLength(1)
      expect(host.posts[0]?.value).toEqual({ cn: { autoRefreshMultipliers: false } })
      // The point: the body carries no `lastCatalog`, so the Host's fresh one is
      // not overwritten by the mirror's stale one.
      expect('lastCatalog' in ((host.posts[0]?.value['cn'] ?? {}) as object)).toBe(false)
    } finally {
      host.restore()
    }
  })

  it('omits the switch when only the interval changed', async () => {
    // The two controls are separate clicks. Sending both would let a stale
    // mirror's switch value ride along with an interval change.
    const host = hostEndpoint({ regions: { cn: { enabled: true } } })
    try {
      const { scope } = scopeWith({ regions: { cn: { autoRefreshMultipliers: true } } })
      await writeRegionMultiplierRefresh(scope, 'cn', { multiplierRefreshHours: 12 }, { autoRefreshMultipliers: true })
      expect(host.posts[0]?.value).toEqual({ cn: { multiplierRefreshHours: 12 } })
    } finally {
      host.restore()
    }
  })

  it('still falls back to the complete slot when the Host endpoint is gone', async () => {
    // The scope path REPLACES the whole field, so it needs a complete slot — the
    // omitted-keys optimization above must not leak into it. Without `enabled`
    // in the fallback payload the region would come back switched off.
    const realFetch = globalThis.fetch
    globalThis.fetch = (() => Promise.reject(new Error('no host endpoint'))) as typeof fetch
    try {
      const { scope, document } = scopeWith({ regions: { cn: { enabled: true, lastCatalog: [{ id: 'glm-5.3' }] } } })
      await writeRegionMultiplierRefresh(
        scope,
        'cn',
        { multiplierRefreshHours: 3 },
        { enabled: true, lastCatalog: [{ id: 'glm-5.3' }], multiplierRefreshHours: 3 },
      )
      expect(document()['regions']).toEqual({
        cn: { enabled: true, lastCatalog: [{ id: 'glm-5.3' }], multiplierRefreshHours: 3 },
      })
    } finally {
      globalThis.fetch = realFetch
    }
  })
})

/**
 * The credit-ledger toggle posts ONLY its own key (PR #448 fourth review #1).
 *
 * THE BUG THIS PINS. The region slot handed to this writer is built from the
 * browser's settings mirror, which is stale for this namespace — in particular
 * the `pool` picks can have been rewritten by a concurrent probe (#455). Posting
 * the whole slot would send that stale `pool` back as if the user had typed it,
 * undoing the Host's authoritative picks. As with the price-refresh test above,
 * what is asserted is the REQUEST BODY, not the resulting document: on a host
 * with no concurrent writes both shapes store the same slot, so a document-only
 * check could not tell them apart.
 */
describe('writeRegionCreditLedger', () => {
  function hostEndpoint(stored: Record<string, unknown>): {
    posts: { field: string, value: Record<string, unknown> }[]
    restore: () => void
  } {
    const posts: { field: string, value: Record<string, unknown> }[] = []
    const realFetch = globalThis.fetch
    globalThis.fetch = (async (_url: never, init: { body?: string }) => {
      const body = JSON.parse(init.body ?? '{}') as { field: string, value: Record<string, unknown> }
      posts.push(body)
      const merged: Record<string, unknown> = { ...stored }
      for (const [region, slot] of Object.entries(body.value)) {
        const prior = merged[region]
        merged[region] = typeof prior === 'object' && prior !== null && typeof slot === 'object' && slot !== null
          ? { ...(prior as Record<string, unknown>), ...(slot as Record<string, unknown>) }
          : slot
      }
      return new Response(JSON.stringify({ ok: true, value: merged }), { status: 200 })
    }) as typeof fetch
    return { posts, restore: () => { globalThis.fetch = realFetch } }
  }

  it('posts only creditLedger, never the stale pool from the browser slot', async () => {
    // Host's authoritative slot: a probe rewrote `pool` after the page loaded.
    const host = hostEndpoint({
      regions: { cn: { enabled: true, pool: ['fresh-account'], creditLedger: false } },
    })
    try {
      const { scope } = scopeWith({
        regions: { cn: { enabled: true, pool: ['stale-account'], creditLedger: false } },
      })
      await writeRegionCreditLedger(
        scope,
        'cn',
        true,
        { enabled: true, pool: ['stale-account'], creditLedger: true },
      )
      expect(host.posts).toHaveLength(1)
      expect(host.posts[0]?.value).toEqual({ cn: { creditLedger: true } })
      // The stale `pool` must not ride along.
      expect('pool' in ((host.posts[0]?.value['cn'] ?? {}) as object)).toBe(false)
      expect('enabled' in ((host.posts[0]?.value['cn'] ?? {}) as object)).toBe(false)
    } finally {
      host.restore()
    }
  })

  it('still falls back to the complete slot when the Host endpoint is gone', async () => {
    const realFetch = globalThis.fetch
    globalThis.fetch = (() => Promise.reject(new Error('no host endpoint'))) as typeof fetch
    try {
      const { scope, document } = scopeWith({ regions: { cn: { enabled: true, pool: ['a'] } } })
      await writeRegionCreditLedger(scope, 'cn', true, { enabled: true, pool: ['a'], creditLedger: true })
      expect(document()['regions']).toEqual({
        cn: { enabled: true, pool: ['a'], creditLedger: true },
      })
    } finally {
      globalThis.fetch = realFetch
    }
  })
})
