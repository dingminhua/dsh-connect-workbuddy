import * as root from '@deepseek-ai/dsh-client-ui-slots'

/**
 * Resolve the REAL `SlotCore` across DSH host lines.
 *
 * 0.2.x publishes `SlotCore` from the package root. 0.3.0-rc.1 turns the root
 * into the host entry (it exports only `apply`) and ships the client runtime as
 * a `window.__ModuleLoader__.load({ id, factory })` bundle on `./client` — the
 * browser module table the Web shell provides. Node has no such table, so this
 * helper installs the smallest loader that executes the factory and captures
 * its exports, then reads `SlotCore` from it.
 *
 * The bundle has NO external `require` calls (checked against the published
 * 0.3.0-rc.1 artifact), so an empty resolver is correct rather than a shortcut:
 * if a future line starts requiring host modules, the factory throws instead of
 * silently substituting a stub.
 */
interface LoaderHost {
  window?: Record<string, unknown>
  __dshClientModules?: Map<string, Record<string, unknown>>
}

const host = globalThis as unknown as LoaderHost
const shell = host.window ?? (host.window = globalThis as unknown as Record<string, unknown>)
if (host.__dshClientModules === undefined) {
  const modules = new Map<string, Record<string, unknown>>()
  host.__dshClientModules = modules
  shell['__ModuleLoader__'] = {
    load(entry: { id: string, factory: (require: (id: string) => unknown) => Record<string, unknown> }) {
      modules.set(entry.id, entry.factory((id) => {
        throw new Error(`the published client bundle unexpectedly requires ${id}`)
      }))
    },
  }
}

const runtime: Record<string, unknown> = { ...root }
if (typeof runtime['SlotCore'] !== 'function') {
  await import('@deepseek-ai/dsh-client-ui-slots/client')
  const loaded = host.__dshClientModules?.get('@deepseek-ai/dsh-client-ui-slots')
  if (loaded !== undefined) Object.assign(runtime, loaded)
}

if (typeof runtime['SlotCore'] !== 'function') {
  throw new Error('neither @deepseek-ai/dsh-client-ui-slots nor its ./client entry exports SlotCore')
}

export const SlotCore = runtime['SlotCore'] as typeof import('@deepseek-ai/dsh-client-ui-slots').SlotCore
