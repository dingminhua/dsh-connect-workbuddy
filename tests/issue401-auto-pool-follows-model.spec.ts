/** PR #401: automatic pool target follows the in-use model and saves as empty. */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const index = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
const web = readFileSync(new URL('../src/web-status.ts', import.meta.url), 'utf8')
const card = readFileSync(new URL('../src/client/AccountPool.tsx', import.meta.url), 'utf8')

function functionBody(name: string): string {
  const at = index.indexOf(`const ${name} =`)
  expect(at, `${name} moved — update this guard`).toBeGreaterThan(-1)
  const rest = index.slice(at)
  const end = rest.indexOf('\n  }')
  expect(end).toBeGreaterThan(-1)
  return rest.slice(0, end)
}

describe('automatic pool target follows the in-use model (#401)', () => {
  it('observes the persisted host selection with a region provider guard', () => {
    const body = functionBody('observedModelFor')
    expect(body).toContain("get('agentDefaultModel')")
    expect(body).toContain('currentSelection')
    expect(body).toContain('selection.provider === WORKBUDDY_PROVIDERS[region]')
    expect(body).toContain('lastRequestModelByRegion[region]')
  })

  it('uses resolveProbeModel at all three web-status resolution sites', () => {
    expect(web).not.toContain('resolveTargetModel(')
    expect(web.match(/resolveProbeModel\(/gu)?.length).toBeGreaterThanOrEqual(3)
  })

  it('reads the raw persisted targetModelId for the card draft', () => {
    expect(card).toContain('regionsMapOf(settingsScope?.getSnapshot().value)')
    expect(card).toContain('const persisted = stored?.targetModelId')
    expect(card).toContain("if (typeof persisted === 'string') return persisted")
  })
})
