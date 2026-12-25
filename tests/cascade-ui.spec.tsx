// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AccountPool } from '../src/client/AccountPool.tsx'
import { en, zh } from '../src/client/locales.ts'
import { WorkBuddySettingsWriteError, writePoolPreferences } from '../src/client/account-selection.ts'
import { fakeScope, mount, poolOf, stubFetch, t } from './pool-render-helpers.tsx'

beforeEach(() => { stubFetch(() => ({ status: 503, body: {} })) })
afterEach(() => { vi.unstubAllGlobals() })

const prefs = { enabled: true, targetModelId: '', memberAccountIds: [], orderAccountIds: [] }
const switches = { cascadeGuard: false, autoWaitForReset: true }

describe('CN cooldown preferences', () => {
  it.each([
    ['cascadeGuard', 'row.poolCascadeGuard', true],
    ['autoWaitForReset', 'row.poolAutoWaitForReset', false],
  ] as const)('edits, discards, saves and re-reads %s on a legacy profile', async (field, label, initial) => {
    const scope = fakeScope()
    const props = { t, region: 'cn', settingsScope: scope, pool: poolOf({}) }
    const card = await mount(AccountPool, props)
    try {
      const toggle = () => card.container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!
      const save = () => card.button('row.poolSaved')
      expect(toggle().checked).toBe(initial)
      await card.click(toggle())
      expect(toggle().checked).toBe(!initial)
      expect(save().disabled).toBe(false)
      await card.click(card.button('row.poolDiscard'))
      expect(toggle().checked).toBe(initial)
      expect(scope.writes).toHaveLength(0)
      await card.click(toggle())
      await card.click(save())
      const saved = scope.getSnapshot().value.regions.cn.pool
      expect(saved[field]).toBe(!initial)
      await card.update({ ...props, pool: poolOf(saved) })
      expect(toggle().checked).toBe(!initial)
      expect(save().disabled).toBe(true)
    } finally { await card.unmount() }
  })

  it.each([['en', en], ['zh', zh]] as const)('renders %s hints only on the CN tab', async (_language, locale) => {
    const props = { t: (key: keyof typeof en) => locale[key], region: 'cn', pool: poolOf(switches) }
    const card = await mount(AccountPool, props)
    try {
      const hints = [locale['row.poolCascadeGuardHint'], locale['row.poolAutoWaitForResetHint']]
      for (const hint of hints) expect(card.text()).toContain(hint)
      await card.update({ ...props, region: 'global' })
      for (const hint of hints) expect(card.text()).not.toContain(hint)
      expect(card.text()).not.toContain(locale['row.poolCascadeGuard'])
      expect(card.text()).not.toContain(locale['row.poolAutoWaitForReset'])
    } finally { await card.unmount() }
  })

  it('keeps omitted CN switches on the scope fallback and never sends them for global', async () => {
    const scope = fakeScope({ regions: { cn: { pool: switches } } })
    await writePoolPreferences(scope, 'cn', prefs)
    await writePoolPreferences(scope, 'global', { ...prefs, ...switches })
    const { cn, global } = scope.getSnapshot().value.regions
    expect(cn.pool).toMatchObject(switches)
    expect(global.pool).not.toHaveProperty('cascadeGuard')
    expect(global.pool).not.toHaveProperty('autoWaitForReset')
  })

  it('leaves omitted flags to the Host instead of posting a stale browser mirror', async () => {
    const scope = fakeScope({ regions: { cn: { pool: { cascadeGuard: true, autoWaitForReset: false } } } })
    const posted = stubFetch((_url, init) => {
      const { value } = JSON.parse(init.body)
      return { body: { value: { cn: { pool: { ...switches, ...value.cn.pool } } } } }
    })
    await writePoolPreferences(scope, 'cn', prefs)
    expect(JSON.parse(posted[0]!.init.body).value.cn.pool).toEqual(prefs)
    expect(scope.getSnapshot().value.regions.cn.pool).toMatchObject(switches)
  })

  it.each(['cascadeGuard', 'autoWaitForReset'] as const)('rejects an apparently successful save missing %s', async field => {
    const scope = fakeScope({}, true)
    const posted = stubFetch((_url, init) => {
      const { value } = JSON.parse(init.body)
      delete value.cn.pool[field]
      return { body: { value } }
    })
    await expect(writePoolPreferences(scope, 'cn', { ...prefs, ...switches })).rejects.toThrow(WorkBuddySettingsWriteError)
    expect(JSON.parse(posted[0]!.init.body).value.cn.pool).toMatchObject(switches)
  })
})
