/**
 * The ACP build must ship one shim, not the whole index dependency tree.
 *
 * `unbundle` mirrors every imported module by default. Before the temporary
 * output directory was introduced, removing the external marker silently
 * turned `lib/` from 5 JS artifacts into 80 and npm shipped all of them. These
 * cases run the real post-build guard so that regression fails the build
 * instead of reaching the registry.
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const script = fileURLToPath(new URL('../scripts/patch-acp-entry.mjs', import.meta.url))
const validShim = "import * as plugin from './index.js'\nexport const apply = plugin.apply\n"

let dir = ''

function fixture(source = validShim, extraFiles: readonly string[] = []): void {
  const temp = join(dir, '.tmp-acp-build')
  mkdirSync(temp, { recursive: true })
  writeFileSync(join(temp, 'acp.js'), source)
  for (const file of extraFiles) {
    const path = join(temp, file)
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, '// unexpected mirrored module\n')
  }
}

function run(): { status: number | null, stdout: string, stderr: string } {
  const result = spawnSync(process.execPath, [script], { cwd: dir, encoding: 'utf8' })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'acp-build-guard-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('patch-acp-entry build guard', () => {
  it('installs the verified shim and removes the temporary output', () => {
    fixture()
    const result = run()
    expect(result.status).toBe(0)
    expect(readFileSync(join(dir, 'lib', 'acp.js'), 'utf8')).toBe(validShim)
    expect(existsSync(join(dir, '.tmp-acp-build'))).toBe(false)
  })

  it('fails when unbundle mirrors even one extra module', () => {
    fixture(validShim, ['index.js'])
    const result = run()
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('must emit only acp.js')
    expect(result.stderr).toContain('index.js')
    expect(existsSync(join(dir, 'lib', 'acp.js'))).toBe(false)
  })

  it('fails when the shim stops importing the main entry', () => {
    fixture('export const apply = () => {}\n')
    const result = run()
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('must import exactly ./index.js once')
  })

  it('fails when the entry is bundled into a second copy of the plugin', () => {
    fixture(`import * as plugin from './index.js'\n${'// x'.repeat(1200)}\n`)
    const result = run()
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('got bundled instead of re-exporting')
  })
})
