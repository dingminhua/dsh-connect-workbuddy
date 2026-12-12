/** #400: a failed host-provider write must not leave ownership or stay silent. */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const index = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
const status = readFileSync(new URL('../src/status-paths.ts', import.meta.url), 'utf8')
const web = readFileSync(new URL('../src/web-status.ts', import.meta.url), 'utf8')
const card = readFileSync(new URL('../src/client/WorkBuddyCard.tsx', import.meta.url), 'utf8')
const locales = readFileSync(new URL('../src/client/locales.ts', import.meta.url), 'utf8')

function functionBody(name: string): string {
  const at = index.indexOf(`const ${name} = async`)
  expect(at, `${name} moved — update this guard`).toBeGreaterThan(-1)
  const rest = index.slice(at)
  const end = rest.indexOf('\n    }')
  expect(end).toBeGreaterThan(-1)
  return rest.slice(0, end)
}

describe('web search takeover failure is consistent and visible (#400)', () => {
  it('clears the marker and records failure when the host write throws', () => {
    const body = functionBody('takeOverHostProvider')
    const catchAt = body.indexOf('} catch (error: unknown) {')
    expect(catchAt).toBeGreaterThan(-1)
    const failure = body.slice(catchAt)
    expect(failure).toContain('await clearWebSearchTakeover().catch(() => undefined)')
    expect(failure).toContain("webSearchTakeoverState = 'failed'")
    expect(failure).toContain('name: error.name, message: error.message')
  })

  it('does not restore a legacy marker during an enabled-session dispose', () => {
    const body = functionBody('restoreHostProvider')
    expect(body).toContain('!marker.applied || (marker.legacy === true && enabled)')
    expect(body).toContain('await clearWebSearchTakeover()')
  })

  it('carries the failure through web status to the card', () => {
    expect(status).toContain("webSearchTakeover?: 'ok' | 'failed' | 'not-attempted'")
    expect(web).toContain('webSearchTakeover')
    expect(index).toContain('webSearchTakeover: () => webSearchTakeoverState')
    expect(card).toContain('webSearchTakeoverFailed')
    expect(locales).toContain('row.webSearchTakeoverFailed')
  })
})
