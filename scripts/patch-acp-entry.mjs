#!/usr/bin/env node
/**
 * Verify the ACP entry's build output points back at the main entry.
 *
 * WHY THIS EXISTS. `src/acp.ts` re-exports from `src/index.ts`. The obvious
 * build (bundle acp.ts like every other entry) inlines the whole of index into
 * `lib/acp.js` — a second, diverging copy of the plugin that npm then ships
 * beside the real one, and that breaks single-mount guarantees if both ever
 * load in one process.
 *
 * The acp build therefore runs in `unbundle` mode: the output mirrors the
 * source tree, so the emitted `lib/acp.js` keeps its `import … from
 * './index.js'` — a relative reference to the main entry's own artifact in the
 * same `lib/` directory. One file, ~10 lines, nothing to keep in sync.
 *
 * This script is the guard, not the rewriter: it asserts the output still has
 * that shape and fails the build loudly if tsdown's modes or paths change.
 *
 * Wired as tsdown's `onSuccess` for the acp-only build (see tsdown.config.ts).
 * Read-only on `lib/`; no network.
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const lib = join(process.cwd(), 'lib')
const acpEntry = join(lib, 'acp.js')

function fail(message) {
  console.error(`patch-acp-entry: ${message}`)
  process.exit(1)
}

if (!existsSync(acpEntry)) fail('lib/acp.js not found — did the acp build run?')
if (!existsSync(join(lib, 'index.js'))) {
  fail('lib/index.js not found — build the main entry first (tsdown runs the configs in order, main before acp).')
}

const source = readFileSync(acpEntry, 'utf8')

// The ONLY local import the shim may have is the main entry. A bundled copy
// inlines everything (no local import at all); a shared chunk would import a
// hashed `./index-*.js`. Both are regressions this build must not ship.
const localImports = [...source.matchAll(/from\s*["'](\.\.?\/[^"']+)["']/g)].map(match => match[1])
if (localImports.length !== 1 || localImports[0] !== './index.js') {
  fail(`lib/acp.js must import exactly ./index.js once, found [${localImports.join(', ') || 'none'}] — check the acp build's unbundle mode in tsdown.config.ts.`)
}

// And it must stay a shim: tens of lines, not a second copy of the plugin.
const { size } = statSync(acpEntry)
if (size > 4096) fail(`lib/acp.js is ${size} bytes — the entry got bundled instead of re-exporting. check unbundle mode.`)

console.log(`patch-acp-entry: ok (lib/acp.js -> ./index.js, ${size} bytes)`)
