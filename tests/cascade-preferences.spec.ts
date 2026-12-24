import { Readable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { Config } from '../src/index.ts'
import { regionsMapOf } from '../src/status-paths.ts'
import { registerWorkBuddyStatusRoute, workBuddyWebStatus, type WorkBuddyStatusRouteOptions } from '../src/web-status.ts'

const switches = { cascadeGuard: false, autoWaitForReset: true }

async function readPool(region: 'cn' | 'global', flags: Record<string, boolean>) {
  const credential = { domain: '', source: 'desktop', nickname: '账号A', uin: '100000000001' }
  const deps = {
    store: () => ({
      accounts: async () => [{ id: 'a', selected: true, accountName: '账号A' }],
      status: async () => ({ state: 'signed-in' }),
      current: async () => credential,
      hasExplicitSelection: () => false,
    }),
    regionEnabled: () => true,
    displayModels: () => [], enabledModelIds: () => [], imageModelIds: () => [], offModelIds: () => [],
    contextBudgets: () => ({}),
    pool: {
      preferences: () => ({ enabled: false, memberAccountIds: [], targetModelId: '', ...flags }),
      localMembers: async () => [],
    },
  } as unknown as WorkBuddyStatusRouteOptions
  const status = await workBuddyWebStatus(deps, region, { detail: 'fast' })
  if (status.status !== 'signed-in' || !status.pool) throw new Error('missing pool status')
  return status.pool
}

describe('CN cooldown status and Host save', () => {
  it('resolves legacy and explicit values through the actual pool schema', () => {
    const resolve = (pool: Record<string, boolean>) => regionsMapOf(Config({ regions: { cn: { pool } } })).cn
    expect(resolve({ enabled: true })).toMatchObject({ pool: { cascadeGuard: true, autoWaitForReset: false } })
    expect(resolve(switches)).toMatchObject({ pool: switches })
  })

  it('projects defaults and explicit choices even when the pool is off', async () => {
    expect(await readPool('cn', {})).toMatchObject({ cascadeGuard: true, autoWaitForReset: false })
    expect(await readPool('cn', switches)).toMatchObject(switches)
    const global = await readPool('global', switches)
    expect(global).not.toHaveProperty('cascadeGuard')
    expect(global).not.toHaveProperty('autoWaitForReset')
  })

  it('preserves omitted flags from the authoritative slot on an old card save, but accepts explicit changes', async () => {
    type Entry = { path: string, handler: (req: unknown, res: unknown) => Promise<void> }
    const routes: Entry[] = []
    let regions = { cn: { pool: switches } }
    const ctx = {
      effect: (fn: () => unknown) => fn(),
      webServer: { register: (route: Entry) => { routes.push(route); return () => {} } },
      get: () => ({
        describe: () => [{ ns: 'workbuddy', value: { regions: { get: () => regions } } }],
        mutate: async (_ns: string, ops: { value: typeof regions }[]) => { regions = ops[0]!.value },
      }),
    }
    registerWorkBuddyStatusRoute(ctx as never, { displayModels: () => [] } as unknown as WorkBuddyStatusRouteOptions)
    const save = routes.find(r => r.path.endsWith('/__save'))!
    async function submit(pool: Record<string, boolean>) {
      const body = { field: 'regions', value: { cn: { pool } } }
      const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
        method: 'POST', headers: { host: '127.0.0.1', origin: 'http://127.0.0.1' },
      })
      let status = 0
      await save.handler(req, { writeHead: (code: number) => { status = code }, end: () => {} })
      expect(status).toBe(200)
    }
    await submit({ enabled: true })
    expect(regions.cn.pool).toEqual({ enabled: true, ...switches })
    await submit({ cascadeGuard: true, autoWaitForReset: false })
    expect(regions.cn.pool).toEqual({ cascadeGuard: true, autoWaitForReset: false })
  })
})
