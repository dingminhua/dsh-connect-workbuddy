// @vitest-environment jsdom
/**
 * ISSUE #371 — once a model selection was saved, unchecking EVERY box left
 * Save disabled, so the user could never get back to "no selection = all
 * models (including future upstream additions)". `deriveCatalog` already
 * treats an empty set as the default; the UI guard was the only obstacle.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkBuddyCard } from '../src/client/WorkBuddyCard.tsx'
import { mount, fakeScope, stubFetch, t } from './pool-render-helpers.tsx'

afterEach(() => { vi.unstubAllGlobals() })

const MODELS = [
  { id: 'hy4-preview-f', name: 'hy4', creditMultiplier: 0 },
  { id: 'glm-5.3', name: 'glm', creditMultiplier: 1 },
]

function usageOf(enabled: readonly string[]): Record<string, unknown> {
  return {
    status: 'signed-in', region: 'cn',
    tokenExpiresAtMs: Date.now() + 86_400_000,
    selectionExplicit: true,
    accounts: [{ accountId: 'cn-1', accountName: 'CN One' }],
    models: MODELS, enabledModelIds: [...enabled], imageModelIds: [],
    contextBudgets: {}, credits: { total: 10, expiringSoon: 0, packages: [] },
  }
}

describe('restore default model selection (#371)', () => {
  it('lets an empty selection be saved, restoring the default', async () => {
    const calls = stubFetch(() => ({ body: usageOf(['hy4-preview-f']) }))
    const scope = fakeScope({ regions: { cn: {} } })
    const m = await mount(WorkBuddyCard, { t, settingsScope: scope, view: 'page' })
    await m.settle()

    const boxes = Array.from(m.container.querySelectorAll<HTMLInputElement>('.dsm-workbuddy-model-enabled input'))
    expect(boxes).toHaveLength(2)
    // Uncheck the one saved model → nothing ticked, which is a MEANINGFUL default.
    boxes[0]!.click()
    await m.settle()

    const save = m.button(t('row.save'))
    expect(save, 'Save must be clickable with an empty selection (#371)').toBeDefined()
    expect(save!.disabled).toBe(false)
    // The hint says out loud what saving an empty selection means.
    expect(m.text()).toContain('row.modelsEmptyHint')

    save!.click()
    await m.settle()
    const write = calls.find(call => call.url.includes('/__save'))
    expect(write, 'the empty selection must reach the Host').toBeDefined()
    const sent = JSON.parse(String((write!.init as { body?: string }).body ?? '{}')) as {
      value?: { cn?: { enabledModelIds?: string[] } }
    }
    // __save posts the whole regions FIELD; the selection is nested under the
    // region slot. An empty array here is the restored default.
    expect(sent.value?.cn?.enabledModelIds).toEqual([])
  })
})
