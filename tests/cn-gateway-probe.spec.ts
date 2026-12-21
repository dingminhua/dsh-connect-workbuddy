/**
 * On a CN edge 401, `status` must be able to say whether the refusal follows
 * the HOST or the CREDENTIAL — and must not spend a single extra request when
 * the billing read succeeds.
 */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { run } from '../src/bin.ts'
import { cnGatewayProbeHint, probeCnGateways, type CnGatewayProbeEntry } from '../src/cn-gateway-probe.ts'
import { WorkBuddyUpstreamError } from '../src/upstream.ts'
import type { WorkBuddyCredential } from '../src/auth.ts'

const credential: WorkBuddyCredential = {
  accessToken: 'at-fixture', refreshToken: 'rt-fixture', expiresAtMs: Date.now() + 86_400_000,
  domain: 'www.codebuddy.cn', uid: 'uid-1', source: 'desktop', filePath: '/tmp/auth.info',
}

function edgeError(status = 401): WorkBuddyUpstreamError {
  return new WorkBuddyUpstreamError(
    status,
    '<html><title>401 Authorization Required</title>openresty</html>',
    `workbuddy upstream gateway auth rejection (http ${status}): refused at the edge`,
  )
}

describe('probeCnGateways', () => {
  it('tries every measured host except the one that already answered, in order', async () => {
    const probed: string[] = []
    const entries = await probeCnGateways({
      credential,
      exclude: 'www.codebuddy.cn',
      probe: async (base) => {
        probed.push(base)
        if (base === 'https://wb.tencentbuddy.com') return { total: 1 }
        throw edgeError()
      },
    })
    expect(probed).toEqual(['https://copilot.tencent.com', 'https://wb.tencentbuddy.com', 'https://www.workbuddy.cn'])
    expect(entries.map(entry => [entry.host, entry.outcome])).toEqual([
      ['copilot.tencent.com', 'gateway-auth'],
      ['wb.tencentbuddy.com', 'ok'],
      ['www.workbuddy.cn', 'gateway-auth'],
    ])
    expect(entries[0]?.status).toBe(401)
    expect(entries[1]?.status).toBeUndefined()
  })

  it('keeps a transport failure apart from an upstream answer', async () => {
    const entries = await probeCnGateways({
      credential,
      exclude: 'www.codebuddy.cn',
      probe: async () => { throw new TypeError('fetch failed') },
    })
    expect(entries.map(entry => entry.outcome)).toEqual(['network', 'network', 'network'])
    expect(entries[0]?.detail).toContain('fetch failed')
  })

  it('keeps a non-auth upstream answer as other, with its status', async () => {
    const entries = await probeCnGateways({
      credential,
      exclude: 'www.codebuddy.cn',
      probe: async () => {
        throw new WorkBuddyUpstreamError(429, '{"code":6004,"msg":"rate limited"}', 'workbuddy upstream soft_rate (http 429): rate limited')
      },
    })
    expect(entries.map(entry => entry.outcome)).toEqual(['other', 'other', 'other'])
    expect(entries[0]?.status).toBe(429)
  })

  it('never lets a Bearer value into the detail line', async () => {
    const entries = await probeCnGateways({
      credential,
      exclude: 'www.codebuddy.cn',
      probe: async () => { throw new Error('Authorization: Bearer token-fixture-value') },
    })
    expect(entries[0]?.detail).not.toContain('token-fixture-value')
    expect(entries[0]?.detail).toContain('[redacted]')
  })

  it('redacts JWTs and token query parameters with the shared upstream rule', async () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1aWQtMSJ9.signature'
    const entries = await probeCnGateways({
      credential,
      exclude: 'www.codebuddy.cn',
      probe: async () => { throw new Error(`token=${jwt}?access_token=secret-value`) },
    })
    expect(entries[0]?.detail).not.toContain(jwt)
    expect(entries[0]?.detail).not.toContain('secret-value')
    expect(entries[0]?.detail).toContain('[redacted')
  })
})

describe('cnGatewayProbeHint', () => {
  const entry = (host: string, outcome: CnGatewayProbeEntry['outcome'], status?: number): CnGatewayProbeEntry =>
    ({ host, outcome, ...status === undefined ? {} : { status } })

  it('names a working host as the override value', () => {
    const hint = cnGatewayProbeHint([
      entry('copilot.tencent.com', 'gateway-auth', 401),
      entry('wb.tencentbuddy.com', 'ok'),
    ])
    expect(hint).toContain('billing candidate only')
    expect(hint).toContain('verify chat/check-in')
    expect(hint).toContain('WORKBUDDY_CN_BASE=https://wb.tencentbuddy.com')
  })

  it('says the host is not the difference when every host refused at the edge', () => {
    const hint = cnGatewayProbeHint([
      entry('copilot.tencent.com', 'gateway-auth', 401),
      entry('wb.tencentbuddy.com', 'gateway-auth', 401),
    ])
    expect(hint).toContain('the host is not the difference')
    expect(hint).toContain('cannot distinguish a credential refusal from route/policy')
    expect(hint).not.toContain('WORKBUDDY_CN_BASE')
  })

  it('says nothing about a host when no host answered ok for another reason', () => {
    expect(cnGatewayProbeHint([entry('copilot.tencent.com', 'network')])).toContain('no probed CN host answered ok')
  })
})

const DAY = 24 * 60 * 60 * 1000
let root: string
let previousAuthFile: string | undefined
let previousDshHome: string | undefined
let previousCnBase: string | undefined

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'wb-cn-gateway-probe-'))
  previousDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = root
  previousAuthFile = process.env.WORKBUDDY_AUTH_FILE
  previousCnBase = process.env.WORKBUDDY_CN_BASE
  delete process.env.WORKBUDDY_CN_BASE
})

afterEach(async () => {
  vi.unstubAllGlobals()
  if (previousAuthFile === undefined) delete process.env.WORKBUDDY_AUTH_FILE
  else process.env.WORKBUDDY_AUTH_FILE = previousAuthFile
  if (previousDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousDshHome
  if (previousCnBase === undefined) delete process.env.WORKBUDDY_CN_BASE
  else process.env.WORKBUDDY_CN_BASE = previousCnBase
  // The store's fire-and-forget vault sync can still be finishing when the
  // command returns; retry removal so CI does not fail with ENOTEMPTY.
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

async function signInCn(): Promise<void> {
  const authDir = join(root, 'auth')
  await mkdir(authDir, { recursive: true })
  const expiresAt = Date.now() + 3 * DAY
  const authFile = join(authDir, 'workbuddy-desktop.info')
  await writeFile(authFile, JSON.stringify({
    account: { uid: 'uid-cli', uin: '100000000001', nickname: 'Fixture', enterpriseId: '' },
    auth: {
      accessToken: 'token-fixture', refreshToken: 'refresh-fixture', tokenType: 'Bearer',
      domain: 'www.codebuddy.cn', expiresAt, refreshExpiresAt: expiresAt + 30 * DAY,
      lastRefreshTime: expiresAt - 28 * DAY,
    },
  }), 'utf8')
  process.env.WORKBUDDY_AUTH_FILE = authFile
}

/** The edge page an SNI-filtered or refused gateway answers. */
function edgeRefusal(): Response {
  return new Response('<html><title>401 Authorization Required</title><body>openresty</body></html>', {
    status: 401, headers: { 'content-type': 'text/html' },
  })
}

function creditsOk(): Response {
  return new Response(JSON.stringify({ code: 0, data: { Response: { Data: { Accounts: [] } } } }), {
    status: 200, headers: { 'content-type': 'application/json' },
  })
}

/** Every billing read answers ok only on `workingHost`; everything else is the edge page. */
function stubGateway(workingHost: string | undefined): { hosts: string[] } {
  const hosts: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: unknown) => {
    const target = new URL(String(url))
    hosts.push(target.hostname)
    if (target.pathname.includes('/v2/plugin/auth/token/refresh')) {
      throw new Error(`the probe must never refresh a credential: ${target}`)
    }
    return target.hostname === workingHost ? creditsOk() : edgeRefusal()
  }))
  return { hosts }
}

async function runStatus(args: readonly string[]): Promise<{ exit: number, stdout: string }> {
  const chunks: string[] = []
  const original = process.stdout.write.bind(process.stdout)
  process.stdout.write = ((chunk: unknown) => {
    if (typeof chunk === 'string') chunks.push(chunk)
    return true
  }) as typeof process.stdout.write
  try {
    const exit = await run(['status', ...args])
    return { exit, stdout: chunks.join('') }
  } finally {
    process.stdout.write = original
  }
}

function statusJson(stdout: string): Record<string, any> {
  const line = stdout.split('\n').find(entry => entry.trim().startsWith('{'))
  if (line === undefined) throw new Error(`status --json printed no JSON line: ${stdout}`)
  return JSON.parse(line) as Record<string, any>
}

describe('status reports which CN host refused the billing read', () => {
  it('names the working host and probes the others exactly once', async () => {
    await signInCn()
    const { hosts } = stubGateway('wb.tencentbuddy.com')
    const { exit, stdout } = await runStatus(['--json'])
    expect(exit).toBe(0)
    const report = statusJson(stdout)
    const cn = report['regions']['cn']
    expect(cn['credits']).toBe(0)
    expect(cn['creditsError']).toContain('gateway auth rejection')
    expect(cn['cnGatewayProbe'].map((entry: CnGatewayProbeEntry) => [entry.host, entry.outcome])).toEqual([
      ['copilot.tencent.com', 'gateway-auth'],
      ['wb.tencentbuddy.com', 'ok'],
      ['www.workbuddy.cn', 'gateway-auth'],
    ])
    // The host that failed is not asked a second time; no host is asked twice.
    expect(hosts.filter(host => host === 'www.codebuddy.cn')).toHaveLength(1)
    expect([...new Set(hosts)].sort()).toEqual([
      'copilot.tencent.com', 'wb.tencentbuddy.com', 'www.codebuddy.cn', 'www.workbuddy.cn',
    ])
  })

  it('probes nothing when the billing read succeeds', async () => {
    await signInCn()
    const { hosts } = stubGateway('www.codebuddy.cn')
    const { exit, stdout } = await runStatus(['--json'])
    expect(exit).toBe(0)
    const cn = statusJson(stdout)['regions']['cn']
    expect(cn['creditsError']).toBeUndefined()
    expect(cn['cnGatewayProbe']).toBeUndefined()
    expect(hosts).toEqual(['www.codebuddy.cn'])
  })

  it('excludes the override host when one is set, because that is the host that failed', async () => {
    await signInCn()
    process.env.WORKBUDDY_CN_BASE = 'https://copilot.tencent.com'
    const { hosts } = stubGateway('www.workbuddy.cn')
    const { stdout } = await runStatus(['--json'])
    const cn = statusJson(stdout)['regions']['cn']
    expect(cn['cnGatewayProbe'].map((entry: CnGatewayProbeEntry) => entry.host)).toEqual([
      'wb.tencentbuddy.com', 'www.workbuddy.cn', 'www.codebuddy.cn',
    ])
    expect(hosts.filter(host => host === 'copilot.tencent.com')).toHaveLength(1)
  })

  it('prints per-host lines and the override hint in text mode', async () => {
    await signInCn()
    stubGateway('wb.tencentbuddy.com')
    const { exit, stdout } = await runStatus([])
    expect(exit).toBe(0)
    expect(stdout).toContain('CN gateway probe')
    expect(stdout).toContain('wb.tencentbuddy.com: ok')
    expect(stdout).toContain('WORKBUDDY_CN_BASE=https://wb.tencentbuddy.com')
  })

  it('says the credential, not the host, is the common factor when every host refuses', async () => {
    await signInCn()
    stubGateway(undefined)
    const { stdout } = await runStatus([])
    expect(stdout).toContain('the host is not the difference')
  })
})
