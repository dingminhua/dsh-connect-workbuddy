/** #394: only plugin-owned provider changes leave a restorable marker. */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  clearWebSearchTakeover,
  markWebSearchTakeoverApplied,
  readWebSearchTakeover,
  writeWebSearchTakeover,
} from '../src/web-search-takeover-store.ts'

let home: string
let previous: string | undefined
beforeEach(async () => {
  previous = process.env.DSH_HOME
  home = await mkdtemp(join(tmpdir(), 'workbuddy-web-search-takeover-'))
  process.env.DSH_HOME = home
})
afterEach(async () => {
  if (previous === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previous
  await rm(home, { recursive: true, force: true })
})

describe('web-search takeover marker', () => {
  it('round-trips only the previous provider decision', async () => {
    expect(await readWebSearchTakeover()).toBeUndefined()
    await writeWebSearchTakeover({ kind: 'set', value: 'deepseek-official' })
    expect(await readWebSearchTakeover()).toEqual({ plan: { kind: 'set', value: 'deepseek-official' }, applied: false })
    await markWebSearchTakeoverApplied()
    expect(await readWebSearchTakeover()).toEqual({ plan: { kind: 'set', value: 'deepseek-official' }, applied: true })
    const raw = await readFile(join(home, '.workbuddy-web-search-takeover.json'), 'utf8')
    expect(raw).not.toContain('user')
    expect(raw).not.toContain('base')
    await clearWebSearchTakeover()
    expect(await readWebSearchTakeover()).toBeUndefined()
  })

  it('treats a corrupt marker as no ownership', async () => {
    const { writeFile } = await import('node:fs/promises')
    await writeFile(join(home, '.workbuddy-web-search-takeover.json'), '{broken')
    expect(await readWebSearchTakeover()).toBeUndefined()
  })

  it('reads version 1 markers as legacy so enabled-session dispose can skip them', async () => {
    const { writeFile } = await import('node:fs/promises')
    await writeFile(join(home, '.workbuddy-web-search-takeover.json'), JSON.stringify({
      version: 1, plan: { kind: 'set', value: 'deepseek-search-api' },
    }))
    expect(await readWebSearchTakeover()).toEqual({
      plan: { kind: 'set', value: 'deepseek-search-api' }, applied: true, legacy: true,
    })
  })

})
