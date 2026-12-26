#!/usr/bin/env node
/**
 * Verify and install the ACP entry's build output.
 *
 * WHY THIS EXISTS. `src/acp.ts` re-exports from `src/index.ts`. The obvious
 * build (bundle acp.ts like every other entry) inlines the whole of index into
 * `lib/acp.js` — a second, diverging copy of the plugin that npm then ships
 * beside the real one, and that breaks single-mount guarantees if both ever
 * load in one process.
 *
 * The acp build therefore runs in `unbundle` mode inside a temporary output
 * directory. The emitted `acp.js` must keep its `import … from './index.js'` —
 * a relative reference to the main entry's own artifact in the same `lib/`
 * directory — and it must be the ONLY emitted file. Otherwise the whole index
 * dependency tree would be mirrored into the package as dead weight.
 *
 * This script is the guard and installer: it asserts the output still has that
 * shape, copies the one verified shim into `lib/`, and removes the temporary
 * directory. It fails the build loudly if tsdown's modes or paths change.
 *
 * Wired as tsdown's `onSuccess` for the acp-only build (see tsdown.config.ts).
 * No network; writes only `lib/acp.js` and the temporary build directory.
 */

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'

const lib = join(process.cwd(), 'lib')
const temp = join(process.cwd(), '.tmp-acp-build')
const builtEntry = join(temp, 'acp.js')
const acpEntry = join(lib, 'acp.js')

function fail(message) {
  console.error(`patch-acp-entry: ${message}`)
  process.exit(1)
}

if (!existsSync(builtEntry)) fail('.tmp-acp-build/acp.js not found — did the acp build run?')

const emitted = readdirSync(temp, { withFileTypes: true })
  .filter(entry => entry.isFile())
  .map(entry => entry.name)
  .sort()
if (emitted.length !== 1 || emitted[0] !== 'acp.js') {
  fail(`the acp build must emit only acp.js, found [${emitted.join(', ') || 'none'}] — check external/unbundle settings in tsdown.config.ts.`)
}

const source = readFileSync(builtEntry, 'utf8')

// The ONLY local import the shim may have is the main entry. A bundled copy
// inlines everything (no local import at all); a shared chunk would import a
// hashed `./index-*.js`. Both are regressions this build must not ship.
const localImports = [...source.matchAll(/from\s*["'](\.\.?\/[^"']+)["']/g)].map(match => match[1])
if (localImports.length !== 1 || localImports[0] !== './index.js') {
  fail(`lib/acp.js must import exactly ./index.js once, found [${localImports.join(', ') || 'none'}] — check the acp build's unbundle mode in tsdown.config.ts.`)
}

// And it must stay a shim: tens of lines, not a second copy of the plugin.
const { size } = statSync(builtEntry)
if (size > 4096) fail(`lib/acp.js is ${size} bytes — the entry got bundled instead of re-exporting. check unbundle mode.`)

mkdirSync(lib, { recursive: true })
copyFileSync(builtEntry, acpEntry)
rmSync(temp, { recursive: true, force: true })

console.log(`patch-acp-entry: ok (lib/acp.js -> ./index.js, ${size} bytes)`)
