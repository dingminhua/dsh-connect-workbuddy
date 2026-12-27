/**
 * ISSUE #355 — WorkBuddy 5.12.x on Windows is a VERSIONED install: the root
 * `WorkBuddy.exe` is a 0.5 MB .NET stub, while the real Electron body lives in
 * `versions\<ver>\WorkBuddy-app.exe`. The registry's DisplayIcon still names the
 * stub, so discovery used to "find" a binary that exists but cannot yield the
 * at-rest key — surfacing as "not signed in" rather than "executable not found".
 */
import { describe, expect, it } from 'vitest'
import { resolveVersionedWindowsExecutable, VERSIONED_EXECUTABLE_NAMES } from '../src/host-environment.ts'
import { normalizeRegistryExecutable } from '../src/at-rest.ts'

const ROOT = 'F:\\AudioAi\\WorkBuddy'
const STUB = `${ROOT}\\WorkBuddy.exe`
const REAL = `${ROOT}\\versions\\5.12.2\\WorkBuddy-app.exe`

function probe(files: Record<string, string>, dirs: Record<string, string[]> = {}) {
  return {
    exists: (path: string) => path in files,
    readFile: (path: string) => files[path],
    readDir: (path: string) => dirs[path] ?? [],
  }
}

describe('resolveVersionedWindowsExecutable (#355)', () => {
  it('leaves a real Electron body untouched (it has resources\\app.asar beside it)', () => {
    const real = 'C:\\Program Files\\WorkBuddy\\WorkBuddy.exe'
    expect(resolveVersionedWindowsExecutable(real, probe({
      ['C:\\Program Files\\WorkBuddy\\resources\\app.asar']: '',
    }))).toBe(real)
  })

  it('resolves the stub via activation.record line 4 (the healthy version)', () => {
    const record = 'WB-ACTIVATION-1\n1\nhealthy\n5.12.2\n-\n0'
    expect(resolveVersionedWindowsExecutable(STUB, probe({
      [`${ROOT}\\activation.record`]: record,
      [REAL]: '',
    }))).toBe(REAL)
  })

  it('resolves via .versioned-layout-complete.json when activation.record is absent', () => {
    expect(resolveVersionedWindowsExecutable(STUB, probe({
      [`${ROOT}\\versions\\5.12.2\\.versioned-layout-complete.json`]:
        JSON.stringify({ version: '5.12.2', executable: 'WorkBuddy-app.exe' }),
      [REAL]: '',
    }, {
      [`${ROOT}\\versions`]: ['5.12.2'],
    }))).toBe(REAL)
  })

  it('prefers the record but falls through to layout when the record points at a missing version', () => {
    expect(resolveVersionedWindowsExecutable(STUB, probe({
      [`${ROOT}\\activation.record`]: 'WB-ACTIVATION-1\n1\nhealthy\n5.11.0\n-\n0',
      [`${ROOT}\\versions\\5.12.2\\.versioned-layout-complete.json`]:
        JSON.stringify({ version: '5.12.2', executable: 'WorkBuddy-app.exe' }),
      [REAL]: '',
    }, {
      [`${ROOT}\\versions`]: ['5.12.2'],
    }))).toBe(REAL)
  })

  it('returns undefined for a stub with no discoverable version', () => {
    expect(resolveVersionedWindowsExecutable(STUB, probe({}))).toBeUndefined()
  })

  it('rejects a layout whose executable is not a known Electron body name', () => {
    expect(resolveVersionedWindowsExecutable(STUB, probe({
      [`${ROOT}\\versions\\5.12.2\\.versioned-layout-complete.json`]:
        JSON.stringify({ version: '5.12.2', executable: 'malware.exe' }),
      [`${ROOT}\\versions\\5.12.2\\malware.exe`]: '',
    }, {
      [`${ROOT}\\versions`]: ['5.12.2'],
    }))).toBeUndefined()
  })

  it('falls back to versions/* when the layout manifest only says versioned', () => {
    expect(resolveVersionedWindowsExecutable(STUB, probe({
      [`${ROOT}\\versions\\5.12.2\\.versioned-layout-complete.json`]: JSON.stringify({ versioned: true }),
      [`${ROOT}\\versions\\5.12.2\\resources\\app.asar`]: '',
      [REAL]: '',
      // This is the Electron/Chromium version, not the WorkBuddy app version.
      [`${ROOT}\\versions\\5.12.2\\version`]: '37.10.3-47',
    }, {
      [`${ROOT}\\versions`]: ['5.12.2'],
    }))).toBe(REAL)
  })

  it('accepts the international WorkBuddyAI-app.exe body in versions/*', () => {
    const international = `${ROOT}\\versions\\5.12.2\\WorkBuddyAI-app.exe`
    expect(resolveVersionedWindowsExecutable(STUB, probe({
      [`${ROOT}\\versions\\5.12.2\\resources\\app.asar`]: '',
      [international]: '',
    }, {
      [`${ROOT}\\versions`]: ['5.12.2'],
    }))).toBe(international)
  })

  it('does not accept a versions/* fallback without app.asar beside the real body', () => {
    expect(resolveVersionedWindowsExecutable(STUB, probe({
      [REAL]: '',
    }, {
      [`${ROOT}\\versions`]: ['5.12.2'],
    }))).toBeUndefined()
  })
})

describe('registry name validation accepts the versioned body (#355)', () => {
  it('WorkBuddy-app.exe is a legitimate DisplayIcon target', () => {
    expect(normalizeRegistryExecutable(`"${REAL}",0`)).toBe(REAL)
  })

  it('the versioned name is in the shared allow-list', () => {
    expect(VERSIONED_EXECUTABLE_NAMES).toContain('WorkBuddy-app.exe')
    expect(VERSIONED_EXECUTABLE_NAMES).toContain('WorkBuddyAI-app.exe')
  })
})
