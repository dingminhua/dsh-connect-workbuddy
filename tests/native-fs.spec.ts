/**
 * Issue #467: Electron's patched existsSync opens app.asar and keeps a handle.
 * The installation probe must prefer original-fs and remain usable in stock Node.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createNativeExistsSync } from '../src/native-fs.ts'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

describe('native filesystem probe (#467)', () => {
  it('prefers Electron original-fs and loads it only once', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wb-native-fs-'))
    roots.push(root)
    const file = join(root, 'app.asar')
    await writeFile(file, 'fixture')
    const existsSync = vi.fn((path: string) => path === file)
    const load = vi.fn(() => ({ existsSync }))
    const probe = createNativeExistsSync(load)
    expect(probe(file)).toBe(true)
    expect(probe(join(root, 'missing'))).toBe(false)
    expect(load).toHaveBeenCalledTimes(1)
    expect(existsSync).toHaveBeenCalledTimes(2)
  })

  it('falls back to node:fs when original-fs is unavailable', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wb-native-fs-'))
    roots.push(root)
    const file = join(root, 'app.asar')
    await writeFile(file, 'fixture')
    const probe = createNativeExistsSync(() => { throw new Error('stock Node') })
    expect(probe(file)).toBe(true)
    expect(probe(join(root, 'missing'))).toBe(false)
  })

  it('uses the native probe for the WorkBuddy versioned-install seam', async () => {
    const source = await (await import('node:fs/promises')).readFile(
      new URL('../src/at-rest.ts', import.meta.url), 'utf8',
    )
    expect(source).toMatch(/existsSyncNoAsar\(path\)/u)
    expect(source).not.toMatch(/exists:\s*path\s*=>\s*\{\s*try\s*\{\s*return existsSync\(path\)/u)
  })
})
