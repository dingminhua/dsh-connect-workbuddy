/**
 * Load the REAL 0.3.0 `SlotCore` from the host's browser bundle.
 *
 * The package root stopped being the client body at 0.3.0: `dsh-client-ui-slots`
 * is now an `immediately` Client row whose root entry is an empty Host `apply`,
 * while the real registry lives in `lib/client.js` behind the shell's
 * `window.__ModuleLoader__` protocol. Importing the root in a Node test
 * therefore yields `{}` — the fixtures would build their own idea of the
 * contract instead of the host's, which is exactly what these suites must not
 * do. This helper executes the shipped browser bundle with a minimal loader so
 * the tests keep asserting against the real `SlotCore`.
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

const localRequire = createRequire(import.meta.url)

type SlotCoreClass = typeof import('@deepseek-ai/dsh-client-ui-slots').SlotCore

interface ModuleLoaderDefinition {
  id: string
  factory(require: (id: string) => unknown): unknown
}

/**
 * Run one `lib/client.js` bundle and return the module its factory produced.
 * @param specifier - package name whose `lib/client.js` is loaded.
 * @returns the bundle's exports object.
 */
function loadClientBundle(specifier: string): Record<string, unknown> & { SlotCore: SlotCoreClass } {
  const packagePath = localRequire.resolve(`${specifier}/package.json`)
  const bundle = readFileSync(join(dirname(packagePath), 'lib', 'client.js'), 'utf8')
  let captured: unknown
  const window = {
    __ModuleLoader__: {
      load(definition: ModuleLoaderDefinition): void {
        captured = definition.factory(localRequire)
      },
    },
  }
  // The bundle is a browser CommonJS body; `new Function` gives it the `window`
  // it reaches for without leaking that global into the test process.
  new Function('window', bundle)(window)
  if (captured === undefined) throw new Error(`${specifier}/lib/client.js never called __ModuleLoader__.load`)
  return captured as Record<string, unknown> & { SlotCore: SlotCoreClass }
}

/** The host's real slot registry class, as shipped in the 0.3.0 client bundle. */
export const SlotCore = loadClientBundle('@deepseek-ai/dsh-client-ui-slots').SlotCore
