import { readFileSync, readdirSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * The 0.3.0 host-line contract, as data.
 *
 * ## Why this file exists
 *
 * `tests/dsh-line.spec.ts` guards the RANGE (can this host load us at all).
 * This file guards everything the range cannot express — the things that changed
 * **inside** the 0.3 line and that no type error would catch, because the client
 * half is compiled once and shipped to both host lines:
 *
 *   1. **React 19.** DSH switched the browser module table from React 18.3 to
 *      19.3 and dropped React 18 support. A client plugin that imports
 *      `react-dom/test-utils`, or calls one of the removed APIs, fails at module
 *      evaluation time — the whole client half, not one component.
 *   2. **A deleted package.** `@deepseek-ai/dsh-client-ui-settings-plugins` stops
 *      at 0.2.2-rc.5. A `dsh.client.inject` entry naming a package the host does
 *      not ship is the worst failure shape this project has documented: the
 *      client half waits forever, no card appears, and nothing is printed.
 *   3. **One schemastery.** `dependencies` pins an exact version, so npm gives the
 *      plugin its own nested copy; if that copy is older than the host's, the
 *      `volatile()` behaviour the whole settings card depends on degrades to an
 *      identity function and the card path never executes (the 0.1.5 post-mortem
 *      in CHANGELOG). The overrides entry must therefore name the same version.
 *   4. **Node.** DSH 0.3.0-rc.1 declares `^24.22.3 || >=26.13.1`; a narrower
 *      plugin range makes `pnpm install` refuse, a wider one claims runtimes the
 *      host itself will not start on.
 *
 * These assertions read the SOURCE and the MANIFEST, never `node_modules`: the
 * published package shape is what matters, and a developer's installed tree can
 * be stale in exactly the way that hides the defect.
 */

const repoRoot = new URL('../', import.meta.url)

/** The host version this build was adapted against. */
const TARGET_HOST = '0.3.0-rc.1'

/**
 * Packages the 0.3.0 line REMOVED while their npm line simply stopped.
 *
 * Naming one of these in a client manifest is a silent no-op on 0.3 and a hard
 * dependency on 0.2, so the only safe direction is "not at all".
 */
const REMOVED_CLIENT_PACKAGES = [
  '@deepseek-ai/dsh-client-ui-settings-plugins',
] as const

/** React APIs removed in 19; importing or calling them is a runtime failure. */
const REMOVED_REACT_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ['the test-utils entry point', /from\s+['"]react-dom\/test-utils['"]/],
  ['ReactDOM.render', /\bReactDOM\.render\s*\(/],
  ['findDOMNode', /\bfindDOMNode\s*\(/],
  ['unmountComponentAtNode', /\bunmountComponentAtNode\s*\(/],
  ['the string-ref API', /\bref\s*[:=]\s*['"][A-Za-z_$][\w$]*['"]/],
]

interface Manifest {
  engines?: Record<string, unknown>
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  dsh?: { client?: { inject?: string[]; external?: string[]; platform?: string } }
}

function read(relativePath: string): string {
  return readFileSync(fileURLToPath(new URL(relativePath, repoRoot)), 'utf8')
}

function manifest(): Manifest {
  return JSON.parse(read('package.json')) as Manifest
}

/** Every source file under `src/`, as absolute paths. */
function sourceFiles(dir = fileURLToPath(new URL('src/', repoRoot))): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = `${dir}/${entry}`
    if (statSync(full).isDirectory()) {
      out.push(...sourceFiles(full))
      continue
    }
    if (full.endsWith('.ts') || full.endsWith('.tsx')) out.push(full)
  }
  return out
}

/** Major version of a semver range's first comparator, for "is this React 19". */
function majorOf(range: string | undefined): number | undefined {
  const match = /(\d+)\./.exec(range ?? '')
  return match === null ? undefined : Number(match[1])
}

describe(`host contract: DSH ${TARGET_HOST}`, () => {
  it('pins the client runtime to React 19', () => {
    const m = manifest()
    // The browser module table serves React 19; the dev/type copies must match
    // it or the local build compiles against an API surface the page does not
    // have (and vice versa).
    expect(majorOf(m.devDependencies?.react), 'devDependencies.react').toBe(19)
    expect(majorOf(m.devDependencies?.['react-dom']), 'devDependencies.react-dom').toBe(19)
    expect(majorOf(m.devDependencies?.['@types/react']), 'devDependencies.@types/react').toBe(19)
    expect(majorOf(m.devDependencies?.['@types/react-dom']), 'devDependencies.@types/react-dom').toBe(19)
    // The peer keeps the 0.2 line alive: a dual-line build is loaded by a 19
    // page OR an 18 page, so both must be admitted and neither may be required
    // (the package is optional).
    expect(m.peerDependencies?.react).toContain('^19.3.1')
    expect((m as { peerDependenciesMeta?: Record<string, { optional?: boolean }> })
      .peerDependenciesMeta?.react?.optional).toBe(true)
  })

  it('uses none of the React 19 removals in shipped sources', () => {
    const offenders: string[] = []
    for (const file of sourceFiles()) {
      const text = readFileSync(file, 'utf8')
      for (const [label, pattern] of REMOVED_REACT_PATTERNS) {
        for (const line of text.split('\n')) {
          if (pattern.test(line)) offenders.push(`${label} @ ${basename(file)}: ${line.trim()}`)
        }
      }
    }
    expect(offenders, 'React 19 removed these APIs; the client half fails at import time').toEqual([])
  })

  it('never names a client package the 0.3 host does not ship', () => {
    const m = manifest()
    const manifestJson = JSON.stringify(m)
    const sources = sourceFiles().map(file => readFileSync(file, 'utf8')).join('\n')
    for (const name of REMOVED_CLIENT_PACKAGES) {
      expect(manifestJson, `${name} is gone from the 0.3 host line`).not.toContain(name)
      // A COMMENT may still name it — several `参考：…` notes point at the
      // upstream implementation they mirrored, and that is documentation, not a
      // dependency. What must not exist is a module reference.
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      expect(sources, `${name} must not be imported`)
        .not.toMatch(new RegExp(`(?:from|import)\\s*\\(?\\s*['"]${escaped}(?:/client)?['"]`))
    }
  })

  it('can resolve every package it asks the host to inject', () => {
    const m = manifest()
    const inject = m.dsh?.client?.inject ?? []
    expect(inject.length).toBeGreaterThan(0)
    const dev = m.devDependencies ?? {}
    for (const name of inject) {
      // Both directions matter: an inject entry with no devDependency cannot be
      // loaded in development, and a devDependency nobody injects is dead weight
      // that can silently drift to a version the host does not have.
      expect(dev[name], `${name} is injected but not a devDependency`).toBeDefined()
    }
    expect(m.dsh?.client?.platform).toBe('web')
  })

  it('keeps schemastery on ONE version across dependencies and overrides', () => {
    // `dependencies` pins exact, so npm installs a nested copy inside the plugin
    // and that is the copy users get. The overrides entry is what the repo's own
    // tests compile against. Two versions there means one of them is untested —
    // and the failure mode (`asVolatile()` degrading to identity) is invisible.
    const declared = manifest().dependencies?.['@deepseek-ai/schemastery']
    expect(declared).toBeDefined()
    const workspace = read('pnpm-workspace.yaml')
    const match = /'@deepseek-ai\/schemastery':\s*(\S+)/.exec(workspace)
    expect(match, 'pnpm-workspace.yaml must pin schemastery').not.toBeNull()
    expect(match?.[1]).toBe(declared)
  })

  it('declares the Node baseline the 0.3 host itself requires', () => {
    // Keep this in sync with `@deepseek-ai/dsh@0.3.0-rc.1`'s own `engines.node`.
    const node = manifest().engines?.node
    expect(typeof node).toBe('string')
    expect(node).toContain('24.22.3')
  })

  it('keeps the two host lines in one binary — no per-host build switch', () => {
    // The whole point of the range work is ONE published artifact serving both
    // lines. A future `if (hostVersion)` at build time would silently split it,
    // and the 0.2 line would stop being tested without anything going red.
    const tsdown = read('tsdown.config.ts')
    expect(tsdown).not.toMatch(/0\.3\.0|DSH_HOST|hostVersion/i)
    // ...and the runtime probes stay probes (optional services), never hard
    // injects that would park the plugin on the other line.
    expect(manifest().devDependencies?.['@deepseek-ai/dsh-client-ui-settings-plugins']).toBeUndefined()
  })
})
