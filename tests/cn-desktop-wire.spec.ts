import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkBuddyUpstreamClient, DEFAULT_WIRE_PROFILE, CN_DESKTOP_APP_VERSION, CN_DESKTOP_CLI_VERSION } from '../src/upstream.ts'
import type { WorkBuddyWireIdentity } from '../src/upstream.ts'
import type { WorkBuddyCredential } from '../src/auth.ts'
import type { TuringTokenSource } from '../src/turing-sdk.ts'

/**
 * `desktop` wire profile (experimental opt-in, issue #477).
 *
 * These tests pin the shape against the header families used by the sibling
 * implementations; they use a stubbed `fetch` only — no real network, no real
 * credential. The default remains `balanced`; callers opt in with
 * `wireProfile: 'desktop'`.
 */

const SALT = 'a'.repeat(64)

function credential(overrides: Partial<WorkBuddyCredential> = {}): WorkBuddyCredential {
  return {
    accessToken: 'access-token-fixture',
    refreshToken: 'refresh-token-fixture',
    expiresAtMs: 0,
    domain: 'www.workbuddy.cn',
    uid: 'u-1',
    enterpriseId: 'ent-1',
    source: 'desktop',
    filePath: '/tmp/workbuddy-desktop.info',
    ...overrides,
  }
}

/** A personal account: the credential simply has no enterpriseId key. */
function personal(overrides: Partial<WorkBuddyCredential> = {}): WorkBuddyCredential {
  const { enterpriseId: _omit, ...rest } = credential(overrides)
  return rest
}

interface Captured {
  url: string
  init: { method?: string; headers: Record<string, string>; body?: string }
}

async function captureChat(
  identity: WorkBuddyWireIdentity = {},
  options: { cnBase?: () => string; realDevice?: TuringTokenSource; deviceProfiles?: unknown } = {},
  cred: WorkBuddyCredential = credential(),
): Promise<Captured> {
  let captured: Captured | undefined
  vi.stubGlobal('fetch', async (url: string, init: Captured['init']) => {
    captured = { url, init }
    return new Response('data: [DONE]\n\n', { status: 200 })
  })
  const client = new WorkBuddyUpstreamClient(undefined, { profile: 'desktop', ...identity }, options as never)
  await client.chatStream(cred, '{}')
  if (captured === undefined) throw new Error('chatStream sent no request')
  return captured
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('default profile', () => {
  it('remains balanced to avoid changing all users without live evidence', () => {
    expect(DEFAULT_WIRE_PROFILE).toBe('balanced')
  })

  it('pins the CN desktop version pair the headers claim', () => {
    expect(CN_DESKTOP_APP_VERSION).toBe('5.13.2')
    expect(CN_DESKTOP_CLI_VERSION).toBe('2.185.0')
  })
})

describe('CN desktop chat shape', () => {
  it('speaks as the official 5.13.2 desktop client to www.workbuddy.cn', async () => {
    const { url, init } = await captureChat({ privateData: 'false' })
    expect(url).toBe('https://www.workbuddy.cn/v2/chat/completions')
    expect(init.method).toBe('POST')
    const h = init.headers
    expect(h['User-Agent']).toBe('WorkBuddy/5.13.2 WorkBuddy/5.13.2 CLI/2.185.0')
    expect(h['Authorization']).toBe('Bearer access-token-fixture')
    expect(h['Content-Type']).toBe('application/json')
    expect(h['Accept']).toBe('application/json')
    expect(h['X-Requested-With']).toBe('XMLHttpRequest')
    expect(h['X-Product']).toBe('SaaS')
    expect(h['X-IDE-Type']).toBe('WorkBuddy')
    expect(h['X-IDE-Name']).toBe('WorkBuddy')
    expect(h['X-IDE-Version']).toBe('5.13.2')
    expect(h['X-Client-Version']).toBe('5.13.2')
    expect(h['X-Client-Platform']).toBe('windows')
    expect(h['X-Client-Product']).toBe('WorkBuddy')
    expect(h['x-stainless-arch']).toBe('x64')
    expect(h['x-stainless-lang']).toBe('js')
    expect(h['x-stainless-os']).toBe('Windows')
    expect(h['x-stainless-package-version']).toBe('7.39.0')
    expect(h['x-stainless-retry-count']).toBe('0')
    expect(h['x-stainless-runtime']).toBe('node')
    expect(h['x-stainless-runtime-version']).toBe('v22.21.1')
    expect(h['X-Agent-Intent']).toBe('craft')
    expect(h['X-Agent-Runtime']).toBe('local-agent')
    expect(h['X-Agent-Type']).toBe('main')
    expect(h['X-Agent-Core']).toBe('agent-cli')
    expect(h['X-Agent-Purpose']).toBe('conversation')
    expect(h['X-CodeBuddy-Request']).toBe('1')
    expect(h['X-Private-Data']).toBe('false')
    expect(h['X-User-Id']).toBe('u-1')
    expect(h['X-Enterprise-Id']).toBe('ent-1')
    expect(h['X-Tenant-Id']).toBe('ent-1')
    expect(h['X-Domain']).toBe('www.workbuddy.cn')
  })

  it('never sends the old CLI identity or derived device pair on CN chat', async () => {
    const { init } = await captureChat({ privateData: 'false', deviceSalt: SALT, deviceProfile: { machineId: 'm'.repeat(36), sessionId: 's'.repeat(36) } })
    const h = init.headers
    expect(h['User-Agent']).not.toContain('CLI/2.63.2')
    expect(h['User-Agent']).not.toContain('CodeBuddy')
    expect(h['Origin']).toBeUndefined()
    expect(h['Referer']).toBeUndefined()
    expect(h['Accept-Language']).toBeUndefined()
    expect(h['X-Machine-ID']).toBeUndefined()
    expect(h['X-Session-ID']).toBeUndefined()
    expect(h['X-Device-Token']).toBeUndefined()
    expect(h['X-Refresh-Token']).toBeUndefined()
  })

  it('sends a self-consistent conversation and trace family', async () => {
    const { init } = await captureChat({ privateData: 'false' })
    const h = init.headers
    const hex32 = /^[0-9a-f]{32}$/
    expect(h['X-Request-ID']).toMatch(hex32)
    expect(h['X-Conversation-Message-ID']).toBe(h['X-Request-ID'])
    expect(h['X-Conversation-Request-ID']).toMatch(hex32)
    expect(h['X-Root-Request-ID']).toBe(h['X-Conversation-Request-ID'])
    expect(h['X-Conversation-ID']).toBeTruthy()
    expect(h['acp-connection-id']).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    expect(h['traceparent']).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
    expect(h['X-Trace-ID']).toMatch(hex32)
    expect(h['X-B3-TraceId']).toBe(h['X-Trace-ID'])
    expect(h['traceparent']).toContain(h['X-Trace-ID'])
    expect(h['traceparent']).toContain(h['X-B3-SpanId'])
    expect(h['b3']).toContain(h['X-Trace-ID'])
    expect(h['b3']).toContain(h['X-B3-SpanId'])
    expect(h['b3']).toContain(h['X-B3-ParentSpanId'])
    expect(h['X-B3-Sampled']).toBe('1')
    expect(h['baggage']).toContain(`codebuddy.session_id=${h['X-Conversation-ID']}`)
    expect(h['baggage']).toContain(`codebuddy.conversation_request_id=${h['X-Conversation-Request-ID']}`)
  })

  it('generates fresh message/request/trace ids for every request', async () => {
    const first = await captureChat({ privateData: 'false' })
    const second = await captureChat({ privateData: 'false' })
    for (const name of ['X-Conversation-Request-ID', 'X-Conversation-Message-ID', 'X-Request-ID', 'X-Trace-ID', 'acp-connection-id']) {
      expect(second.init.headers[name], name).not.toBe(first.init.headers[name])
    }
  })

  it('reuses the pinned X-Conversation-ID when stableConversationId is on', async () => {
    const body = JSON.stringify({
      model: 'deepseek-v4.1-flash',
      messages: [
        { role: 'system', content: 'You are a helpful assistant.' },
        { role: 'user', content: 'hello' },
      ],
    })
    const run = async (): Promise<Record<string, string>> => {
      let seen: Record<string, string> = {}
      vi.stubGlobal('fetch', async (_url: string, init: { headers: Record<string, string> }) => {
        seen = init.headers
        return new Response('data: [DONE]\n\n', { status: 200 })
      })
      await new WorkBuddyUpstreamClient(undefined, { privateData: 'false', stableConversationId: true }).chatStream(credential(), body)
      return seen
    }
    const first = await run()
    const second = await run()
    expect(second['X-Conversation-ID']).toBe(first['X-Conversation-ID'])
    expect(second['X-Conversation-Message-ID']).not.toBe(first['X-Conversation-Message-ID'])
    expect(second['X-Conversation-Request-ID']).not.toBe(first['X-Conversation-Request-ID'])
  })

  it('omits empty identity headers instead of sending X-No-* sentinels', async () => {
    const { init } = await captureChat({ privateData: 'false' }, {}, personal({ uid: '' }))
    expect(init.headers['X-User-Id']).toBeUndefined()
    expect(init.headers['X-No-User-Id']).toBeUndefined()
    expect(init.headers['X-Enterprise-Id']).toBeUndefined()
    expect(init.headers['X-No-Enterprise-Id']).toBeUndefined()
    expect(init.headers['X-No-Department-Info']).toBeUndefined()
    expect(init.headers['X-Domain']).toBe('www.workbuddy.cn')
  })
})

describe('CN desktop device token handling', () => {
  it('attaches a real token from the SDK source without adding derived ids', async () => {
    const source: TuringTokenSource = {
      current: async () => 'v3:real-token',
      refresh: async () => ({ state: 'ok', masked: 'v3:****', length: 13 }),
      readout: () => ({ state: 'ok', masked: 'v3:****', length: 13 }),
      reveal: async () => 'v3:real-token',
    }
    const deviceProfiles = {
      forUid: async () => undefined,
      mode: async () => 'real' as const,
      fallbackToVirtual: async () => false,
      sdkDir: async () => '',
    }
    const { init } = await captureChat({ privateData: 'false', deviceSalt: SALT }, { realDevice: source, deviceProfiles })
    expect(init.headers['X-Device-Token']).toBe('v3:real-token')
    expect(init.headers['X-Machine-ID']).toBeUndefined()
    expect(init.headers['X-Session-ID']).toBeUndefined()
  })

  it('sends no device header when the real source has no token', async () => {
    const source: TuringTokenSource = {
      current: async () => undefined,
      refresh: async () => ({ state: 'unavailable', masked: '', length: 0 }),
      readout: () => ({ state: 'unavailable', masked: '', length: 0 }),
      reveal: async () => undefined,
    }
    const deviceProfiles = {
      forUid: async () => undefined,
      mode: async () => 'real' as const,
      fallbackToVirtual: async () => false,
      sdkDir: async () => '',
    }
    const { init } = await captureChat({ privateData: 'false', deviceSalt: SALT }, { realDevice: source, deviceProfiles })
    expect(init.headers['X-Device-Token']).toBeUndefined()
    expect(init.headers['X-Machine-ID']).toBeUndefined()
    expect(init.headers['X-Session-ID']).toBeUndefined()
  })
})

describe('CN desktop refresh shape', () => {
  async function captureRefresh(identity: WorkBuddyWireIdentity = {}, options: { cnBase?: () => string } = {}, cred = credential()): Promise<Captured> {
    let captured: Captured | undefined
    vi.stubGlobal('fetch', async (url: string, init: Captured['init']) => {
      captured = { url, init }
      return new Response(JSON.stringify({ code: 0, data: { accessToken: 'next-access-token' } }), { status: 200 })
    })
    await new WorkBuddyUpstreamClient(undefined, { profile: 'desktop', ...identity }, options as never).refreshToken(cred)
    if (captured === undefined) throw new Error('refreshToken sent no request')
    return captured
  }

  it('uses the desktop RPC headers and a two-byte JSON body', async () => {
    const { url, init } = await captureRefresh()
    expect(url).toBe('https://www.workbuddy.cn/v2/plugin/auth/token/refresh')
    expect(init.method).toBe('POST')
    expect(init.body).toBe('{}')
    const h = init.headers
    expect(h['User-Agent']).toBe('WorkBuddy/5.13.2 WorkBuddy/5.13.2 CLI/2.185.0')
    expect(h['X-Refresh-Token']).toBe('refresh-token-fixture')
    expect(h['Authorization']).toBe('Bearer access-token-fixture')
    expect(h['X-Auth-Refresh-Source']).toBe('plugin')
    expect(h['X-Product']).toBe('SaaS')
    expect(h['X-Client-Version']).toBe('5.13.2')
    expect(h['X-Client-Platform']).toBe('windows')
    expect(h['X-Client-Product']).toBe('WorkBuddy')
    expect(h['X-Request-ID']).toMatch(/^[0-9a-f]{32}$/)
    expect(h['X-User-Id']).toBe('u-1')
    expect(h['X-Domain']).toBe('www.workbuddy.cn')
    expect(h['Accept']).toBe('application/json, text/plain, */*')
    for (const absent of ['Origin', 'Referer', 'X-Requested-With', 'Accept-Language', 'X-CodeBuddy-Request', 'X-Machine-ID', 'X-Session-ID']) {
      expect(h[absent], absent).toBeUndefined()
    }
  })
})

describe('fallback profiles and the global region are unchanged', () => {
  it('global chat keeps the balanced shape under the default profile', async () => {
    const { url, init } = await captureChat({ profile: 'balanced', privateData: 'false', deviceSalt: SALT }, {}, personal({ domain: 'www.workbuddy.ai', uid: 'u-1' }))
    expect(url).toBe('https://www.workbuddy.ai/v2/chat/completions')
    const h = init.headers
    expect(h['User-Agent']).toBe('CLI/2.63.2 CodeBuddy/2.63.2')
    expect(h['X-Product']).toBe('WorkBuddy')
    expect(h['X-IDE-Name']).toBe('WorkBuddy')
    expect(h['X-IDE-Type']).toBe('WorkBuddy')
    expect(h['X-IDE-Version']).toBe('5.8.3')
    expect(h['X-Machine-ID']).toMatch(/^[0-9a-f]{36}$/)
    expect(h['X-Session-ID']).toMatch(/^[0-9a-f]{36}$/)
    expect(h['X-Client-Version']).toBeUndefined()
    expect(h['Accept-Language']).toBe('en-US')
  })

  it('balanced on CN keeps the old bytes: copilot host, CLI UA, derived device pair', async () => {
    const { url, init } = await captureChat({ profile: 'balanced', privateData: 'false', deviceSalt: SALT })
    expect(url).toBe('https://copilot.tencent.com/v2/chat/completions')
    const h = init.headers
    expect(h['User-Agent']).toBe('CLI/2.63.2 CodeBuddy/2.63.2')
    expect(h['Origin']).toBe('https://www.codebuddy.cn')
    expect(h['X-Machine-ID']).toMatch(/^[0-9a-f]{36}$/)
    expect(h['X-Session-ID']).toMatch(/^[0-9a-f]{36}$/)
    expect(h['X-Client-Version']).toBeUndefined()
    expect(h['X-Domain']).toBe('www.workbuddy.cn')
  })

  it('balanced refresh keeps the legacy zero-body request', async () => {
    let captured: Captured | undefined
    vi.stubGlobal('fetch', async (url: string, init: Captured['init']) => {
      captured = { url, init }
      return new Response(JSON.stringify({ code: 0, data: { accessToken: 'next' } }), { status: 200 })
    })
    await new WorkBuddyUpstreamClient(undefined, { profile: 'balanced' }).refreshToken(credential())
    expect(captured?.url).toBe('https://copilot.tencent.com/v2/plugin/auth/token/refresh')
    expect(captured?.init.body).toBeUndefined()
    expect(captured?.init.headers['User-Agent']).toBe('CLI/2.63.2 CodeBuddy/2.63.2')
    expect(captured?.init.headers['X-Auth-Refresh-Source']).toBe('workbuddy')
    expect(captured?.init.headers['X-Client-Version']).toBeUndefined()
  })

  it('conservative on CN still drops every P1/desktop header', async () => {
    const { url, init } = await captureChat({ profile: 'conservative', privateData: 'false', deviceSalt: SALT })
    expect(url).toBe('https://copilot.tencent.com/v2/chat/completions')
    const h = init.headers
    expect(h['User-Agent']).toBe('CLI/2.63.2 CodeBuddy/2.63.2')
    expect(h['X-Product']).toBe('SaaS')
    for (const name of ['X-IDE-Name', 'X-IDE-Type', 'X-IDE-Version', 'X-Agent-Purpose', 'X-CodeBuddy-Request', 'Accept-Language', 'X-Root-Request-ID', 'X-Machine-ID', 'X-Session-ID', 'X-Client-Version', 'x-stainless-lang']) {
      expect(h[name], name).toBeUndefined()
    }
  })

  it('an explicit CN gateway override keeps X-Domain consistent with the resolved host', async () => {
    const base = (): string => 'https://wb.tencentbuddy.com'
    const chat = await captureChat({ privateData: 'false' }, { cnBase: base })
    expect(chat.url).toBe('https://wb.tencentbuddy.com/v2/chat/completions')
    expect(chat.init.headers['X-Domain']).toBe('wb.tencentbuddy.com')
    let refreshUrl = ''
    let refreshDomain = ''
    vi.stubGlobal('fetch', async (url: string, init: Captured['init']) => {
      refreshUrl = url
      refreshDomain = init.headers['X-Domain'] ?? ''
      return new Response(JSON.stringify({ code: 0, data: { accessToken: 'next' } }), { status: 200 })
    })
    await new WorkBuddyUpstreamClient(undefined, { profile: 'desktop' }, { cnBase: base }).refreshToken(credential())
    expect(refreshUrl).toBe('https://wb.tencentbuddy.com/v2/plugin/auth/token/refresh')
    expect(refreshDomain).toBe('wb.tencentbuddy.com')
  })

  it('desktop opt-in still resolves the device salt on global paths (#524 review)', async () => {
    // No salt injected: resolveWireIdentity must still call ensureDeviceSalt
    // for desktop, otherwise global chat loses X-Machine-ID/X-Session-ID.
    const { init } = await captureChat({ profile: 'desktop', privateData: 'false' }, {}, personal({ domain: 'www.workbuddy.ai', uid: 'u-1' }))
    expect(init.headers['X-Machine-ID']).toMatch(/^[0-9a-f]{36}$/)
    expect(init.headers['X-Session-ID']).toMatch(/^[0-9a-f]{36}$/)
    expect(init.headers['User-Agent']).toBe('CLI/2.63.2 CodeBuddy/2.63.2')
  })

  it('probeChat stays on the balanced shape and legacy CN host even with desktop opt-in', async () => {
    let captured: Captured | undefined
    vi.stubGlobal('fetch', async (url: string, init: Captured['init']) => {
      captured = { url, init }
      return new Response('data: [DONE]\n\n', { status: 200 })
    })
    await new WorkBuddyUpstreamClient(undefined, { profile: 'desktop', privateData: 'false' })
      .probeChat(credential(), '{}')
    expect(captured?.url).toBe('https://copilot.tencent.com/v2/chat/completions')
    expect(captured?.init.headers['User-Agent']).toBe('CLI/2.63.2 CodeBuddy/2.63.2')
    expect(captured?.init.headers['X-Client-Version']).toBeUndefined()
  })
})
