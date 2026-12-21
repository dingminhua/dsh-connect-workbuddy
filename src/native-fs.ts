/**
 * Real filesystem probes that must not initialise Electron's asar archive.
 *
 * `node:fs.existsSync(<install>/resources/app.asar)` looks harmless, but in an
 * Electron host the patched fs opens the archive and caches its handle until
 * process exit. On Windows that handle prevents WorkBuddy's installer from
 * replacing app.asar (#467). Electron ships the unpatched surface as the
 * built-in `original-fs`; stock Node and the standalone CLI do not, so loading
 * it is optional and must never become a static bare import.
 */
import { existsSync as nodeExistsSync } from 'node:fs'
import { createRequire } from 'node:module'

interface ExistsFs {
  existsSync(path: string): boolean
}

function loadOriginalFs(): ExistsFs | undefined {
  try {
    // Keep the specifier indirect so the Node build does not try to resolve an
    // Electron-only built-in as a package dependency.
    const specifier = 'original-fs'
    return createRequire(import.meta.url)(specifier) as ExistsFs
  } catch {
    return undefined
  }
}

/** Build a cached real-fs probe; the loader seam keeps Electron/Node testable. */
export function createNativeExistsSync(load: () => ExistsFs | undefined = loadOriginalFs): (path: string) => boolean {
  let selected: ExistsFs | undefined
  let resolved = false
  return (path: string): boolean => {
    if (!resolved) {
      try { selected = load() } catch { selected = undefined }
      resolved = true
    }
    return (selected ?? { existsSync: nodeExistsSync }).existsSync(path)
  }
}

/** Process-wide probe used for WorkBuddy installation discovery. */
export const existsSyncNoAsar = createNativeExistsSync()
