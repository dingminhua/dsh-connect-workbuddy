/** #411: safety-line selection must seed/fetch balances and share rotation. */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const index = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
const store = readFileSync(new URL('../src/account-pool-store.ts', import.meta.url), 'utf8')

function functionBody(name: string): string {
  const declarations = [`const ${name} =`, `async function ${name}(`]
  const found = declarations.map(declaration => index.indexOf(declaration)).filter(at => at >= 0)
  expect(found.length, `${name} moved — update this guard`).toBeGreaterThan(0)
  const at = found[0] as number
  const rest = index.slice(at)
  const end = rest.indexOf('\n  }')
  expect(end).toBeGreaterThan(-1)
  return rest.slice(0, end)
}

describe('credit floor cold-start and multi-process guards (#411)', () => {
  it('seeds from the shared file and fetches only missing/stale balances', () => {
    const body = functionBody('ensurePoolCredits')
    expect(body).toContain('readPoolCredits(region)')
    expect(body).toContain('member.credits === undefined')
    expect(body).toContain('floorRefreshInFlight')
    expect(body).toContain('rememberPoolCredits(region, completed)')
  })

  it('filters each balance by its own timestamp instead of one region-wide clock', () => {
    const body = functionBody('localPoolMembers')
    expect(body).toContain('times?.get(account.id)')
    expect(body).toContain('now - atMs <= CREDITS_SNAPSHOT_MS')
  })

  it('adopts and writes the shared serving-account decision', () => {
    const body = functionBody('applyPoolSelection')
    expect(body).toContain('ensurePoolCredits(region, signal)')
    expect(body).toContain('resolvePoolSelection(region, modelId)')
    expect(body).toContain('writePoolRotation(region')
  })

  it('resolves shared rotation and credits without mutating selection state', () => {
    const body = functionBody('resolvePoolSelection')
    expect(body).toContain('readPoolRotation(region)')
    expect(body).toContain('readPoolCredits(region)')
    expect(body).toContain('chatCandidates(region, modelId, sharedCredits)')
    expect(body).not.toContain('setRotatedAccount(')
    expect(body).not.toContain('writePoolRotation(')
    expect(body).not.toContain('client.fetchCredits')
  })

  it('persists balance and rotation fields in the pool document', () => {
    expect(store).toContain('credits?: Record<string, StoredPoolCredits>')
    expect(store).toContain('rotation?: StoredPoolRotation')
    expect(store).toContain('export async function writePoolCredits')
    expect(store).toContain('export async function writePoolRotation')
  })
})
