/**
 * CLI status is diagnostics: it must not rotate a desktop session merely
 * because the access token is inside the early-refresh window. Truly expired
 * or unknown-expiry credentials still recover on demand.
 */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { run } from '../src/bin.ts'

const DAY = 24 * 60 * 60 * 1000
let root: string
let previousAuthFile: string | undefined
let previousDshHome: string | undefined

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'wb-cli-status-'))
  previousDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = root
  previousAuthFile = process.env.WORKBUDDY_AUTH_FILE
})

afterEach(async () => {
  vi.unstubAllGlobals()
  if (previousAuthFile === undefined) delete process.env.WORKBUDDY_AUTH_FILE
  else process.env.WORKBUDDY_AUTH_FILE = previousAuthFile
  if (previousDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousDshHome
  // The store's fire-and-forget vault sync can still be finishing when the
  // command returns; retry removal so CI does not fail with ENOTEMPTY.
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

describe('CLI status does not early-refresh a valid desktop credential', () => {
  it('reports credits without calling the refresh endpoint', async () => {
    const authDir = join(root, 'auth')
    await mkdir(authDir, { recursive: true })
    const expiresAt = Date.now() + 3 * DAY
    const authFile = join(authDir, 'workbuddy-desktop.info')
    await writeFile(authFile, JSON.stringify({
      account: { uid: 'uid-cli', uin: '100000000001', nickname: 'Fixture', enterpriseId: '' },
      auth: {
        accessToken: 'token-old', refreshToken: 'refresh-old', tokenType: 'Bearer',
        domain: 'www.codebuddy.cn', expiresAt, refreshExpiresAt: expiresAt + 30 * DAY,
        lastRefreshTime: expiresAt - 28 * DAY,
      },
    }), 'utf8')
    process.env.WORKBUDDY_AUTH_FILE = authFile

    let refreshCalls = 0
    let creditCalls = 0
    vi.stubGlobal('fetch', vi.fn(async (url: unknown) => {
      const target = String(url)
      if (target.includes('/v2/plugin/auth/token/refresh')) {
        refreshCalls += 1
        return new Response(JSON.stringify({ code: 0, data: { accessToken: 'token-new' } }), {
          status: 200, headers: { 'content-type': 'application/json' },
        })
      }
      if (target.includes('/v2/billing/meter/get-user-resource')) {
        creditCalls += 1
        return new Response(JSON.stringify({ code: 0, data: { Response: { Data: { Accounts: [] } } } }), {
          status: 200, headers: { 'content-type': 'application/json' },
        })
      }
      throw new Error(`unexpected CLI status request: ${target}`)
    }))

    const chunks: string[] = []
    const original = process.stdout.write.bind(process.stdout)
    process.stdout.write = ((chunk: unknown) => {
      if (typeof chunk === 'string') chunks.push(chunk)
      return true
    }) as typeof process.stdout.write
    let exit: number
    try {
      exit = await run(['status', '--json'])
    } finally {
      process.stdout.write = original
    }

    expect(exit).toBe(0)
    expect(refreshCalls, 'diagnostics must not rotate a still-valid desktop session').toBe(0)
    expect(creditCalls).toBe(1)
    expect(chunks.join('')).toContain('"status":"signed-in"')
  })
})
