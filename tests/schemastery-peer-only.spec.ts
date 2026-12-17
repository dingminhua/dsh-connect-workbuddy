/**
 * Issue #447: schemastery is a host-shared package, not a private runtime
 * dependency. Keeping it in `dependencies` installs a second copy into every
 * profile and shadows the host's instance (undo_doctor reports `shadow`).
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

interface Manifest {
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
}

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as Manifest

describe('schemastery stays host-shared (#447)', () => {
  it('is not installed as a private dependency in the profile', () => {
    expect(manifest.dependencies?.['@deepseek-ai/schemastery']).toBeUndefined()
  })

  it('remains available to the type checker and declared for the host', () => {
    expect(manifest.devDependencies?.['@deepseek-ai/schemastery']).toBeDefined()
    expect(manifest.peerDependencies?.['@deepseek-ai/schemastery']).toBeDefined()
  })
})
