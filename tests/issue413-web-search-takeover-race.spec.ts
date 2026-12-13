/** #413: repeated syncSearch calls must not roll back a successful takeover. */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const index = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')

function functionBody(name: string): string {
  const at = index.indexOf(`const ${name} =`)
  expect(at, `${name} moved — update this guard`).toBeGreaterThan(-1)
  const rest = index.slice(at)
  const end = rest.indexOf('\n    }')
  expect(end).toBeGreaterThan(-1)
  return rest.slice(0, end)
}

describe('web search takeover races (#413)', () => {
  it('rolls back only when the switch is actually off, not when generation changes', () => {
    const body = functionBody('takeOverHostProvider')
    expect(body).not.toContain('searchGeneration')
    expect(body).not.toContain('generation !==')
    expect(body).toContain("unwrapVolatile(current().webSearch)?.enabled !== true")
  })

  it('does not pass a generation snapshot from repeated syncSearch calls', () => {
    const body = functionBody('syncSearch')
    expect(body).not.toContain('searchGeneration')
    expect(body).toContain('takeOverHostProvider()')
  })
})
