/**
 * `X-Private-Data` 的语义、读盘与接线（issue：插件从不声明隐私偏好）。
 *
 * 三组断言，各自咬住一个会独立思考的环节：
 *
 *   1. **语义**——什么设置值翻成哪个头值，包括"读不懂"必须落到 fail-closed 的
 *      `'true'`。这一组是纯函数，所以能穷举那些文件系统测不到的形状
 *      （`enabled: "false"` 这种字符串就是会**反着**声明用户意愿的那一种）。
 *   2. **读盘与缓存**——真写一个临时设置文件，改完不重置缓存必须还是旧值，
 *      重置后才变。没有这条，缓存可以退化成"每次重读"而测试照绿。
 *   3. **接线**——`describeRequestHeaderNames` 的清单与真实请求头必须一致，
 *      并且只在带用户正文的路径上出现（refresh / billing 不带）。
 *
 * 变异验证过的方向：把 `privateDataValueFor` 的 `enabled === true` 改成
 * `!== false`（"读不到就别发私有"），第 1 组与第 3 组的 fail-closed 断言都会红。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  PRIVATE_DATA_ENV,
  PRIVATE_DATA_HEADER,
  WORKBUDDY_SETTINGS_FILE_ENV,
  parseModelOptimizationEnabled,
  parsePrivateDataOverride,
  privateDataValue,
  privateDataValueFor,
  resetPrivateDataCache,
  settingsFilePath,
} from '../src/private-data.ts'
import { WorkBuddyUpstreamClient, describeRequestHeaderNames } from '../src/upstream.ts'
import type { WorkBuddyWireIdentity } from '../src/upstream.ts'
import type { WorkBuddyCredential } from '../src/auth.ts'

const ENV_KEYS = [PRIVATE_DATA_ENV, WORKBUDDY_SETTINGS_FILE_ENV] as const

function credential(): WorkBuddyCredential {
  return {
    accessToken: 'at',
    refreshToken: 'rt',
    expiresAtMs: 0,
    domain: 'www.codebuddy.cn',
    uid: 'u-1',
    source: 'desktop',
    filePath: '/tmp/workbuddy-desktop.info',
  }
}

describe('parseModelOptimizationEnabled', () => {
  it('reads the gate the desktop client writes', () => {
    expect(parseModelOptimizationEnabled('{"enableModelOptimization":{"enabled":false}}')).toBe(false)
    expect(parseModelOptimizationEnabled('{"enableModelOptimization":{"enabled":true}}')).toBe(true)
  })

  it('answers undefined for anything it cannot read as a boolean', () => {
    // Every one of these must NOT be guessed at. `"false"` as a STRING is the
    // dangerous one: reading it as `false` would flip the header to `'false'`
    // (permission granted) for a user who asked for the opposite.
    for (const text of [
      '{}',
      '{"enableModelOptimization":{}}',
      '{"enableModelOptimization":{"enabled":"false"}}',
      '{"enableModelOptimization":false}',
      '{"enableModelOptimization":null}',
      '{"enableModelOptimization":{"enabled":0}}',
      'not json at all',
      '[]',
      'null',
    ]) {
      expect(parseModelOptimizationEnabled(text), text).toBeUndefined()
    }
  })
})

describe('the value mapping', () => {
  it('maps permission to false and everything else to true', () => {
    // The header answers "may the upstream use this conversation for model
    // improvement": `false` means yes. Explicit opt-in is the ONLY path there.
    expect(privateDataValueFor(true)).toBe('false')
    expect(privateDataValueFor(false)).toBe('true')
    expect(privateDataValueFor(undefined)).toBe('true')
  })

  it('only takes a deliberate word as an override', () => {
    expect(parsePrivateDataOverride('on')).toBe('true')
    expect(parsePrivateDataOverride(' OFF ')).toBe('false')
    expect(parsePrivateDataOverride('1')).toBe('true')
    // A typo must not be read as either direction — it falls through to the file.
    expect(parsePrivateDataOverride('ofl')).toBeUndefined()
    expect(parsePrivateDataOverride('')).toBeUndefined()
    expect(parsePrivateDataOverride(undefined)).toBeUndefined()
  })
})

describe('reading the desktop settings file', () => {
  let dir: string
  const saved: Record<string, string | undefined> = {}

  beforeEach(() => {
    for (const key of ENV_KEYS) saved[key] = process.env[key]
    dir = mkdtempSync(join(tmpdir(), 'wb-private-data-'))
    process.env[WORKBUDDY_SETTINGS_FILE_ENV] = join(dir, 'settings.json')
    delete process.env[PRIVATE_DATA_ENV]
    resetPrivateDataCache()
  })

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
    resetPrivateDataCache()
    rmSync(dir, { recursive: true, force: true })
  })

  it('honours the override path instead of the home directory', () => {
    expect(settingsFilePath()).toBe(join(dir, 'settings.json'))
  })

  it('sends true when the user turned the optimisation plan off', () => {
    writeFileSync(settingsFilePath(), '{"enableModelOptimization":{"enabled":false}}')
    expect(privateDataValue()).toBe('true')
  })

  it('sends false when the user turned it on', () => {
    writeFileSync(settingsFilePath(), '{"enableModelOptimization":{"enabled":true}}')
    expect(privateDataValue()).toBe('false')
  })

  it('stays private when the file is missing, unreadable or unparseable', () => {
    // No file at all — the WSL / "desktop client not installed" case.
    expect(privateDataValue()).toBe('true')
    writeFileSync(settingsFilePath(), 'not json')
    resetPrivateDataCache()
    expect(privateDataValue()).toBe('true')
  })

  it('caches the read, so a settings edit is not picked up per request', () => {
    // Without this the module could silently become one readFileSync per chat
    // request and every other assertion here would still pass.
    writeFileSync(settingsFilePath(), '{"enableModelOptimization":{"enabled":true}}')
    expect(privateDataValue()).toBe('false')
    writeFileSync(settingsFilePath(), '{"enableModelOptimization":{"enabled":false}}')
    expect(privateDataValue()).toBe('false') // still the cached answer
    resetPrivateDataCache()
    expect(privateDataValue()).toBe('true')
  })

  it('lets the environment override the file in both directions', () => {
    writeFileSync(settingsFilePath(), '{"enableModelOptimization":{"enabled":true}}')
    process.env[PRIVATE_DATA_ENV] = 'on'
    resetPrivateDataCache()
    expect(privateDataValue()).toBe('true')
    process.env[PRIVATE_DATA_ENV] = 'off'
    resetPrivateDataCache()
    expect(privateDataValue()).toBe('false')
  })
})

describe('the header is wired into the requests that carry user words', () => {
  const saved: Record<string, string | undefined> = {}

  beforeEach(() => {
    for (const key of ENV_KEYS) saved[key] = process.env[key]
    // Pin the value so these assertions are about WIRING, not about whatever
    // settings file happens to exist on the machine running the suite.
    process.env[PRIVATE_DATA_ENV] = 'on'
    resetPrivateDataCache()
  })

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
    resetPrivateDataCache()
    vi.unstubAllGlobals()
  })

  it('appears in the chat and image header reports, and nowhere else', () => {
    expect(describeRequestHeaderNames('chat', credential())).toContain(PRIVATE_DATA_HEADER)
    expect(describeRequestHeaderNames('image', credential())).toContain(PRIVATE_DATA_HEADER)
    // No user text in either of these: declaring them a private conversation
    // would be noise, and `refresh` in particular is the one hop the plugin
    // deliberately keeps byte-stable.
    expect(describeRequestHeaderNames('refresh', credential())).not.toContain(PRIVATE_DATA_HEADER)
    expect(describeRequestHeaderNames('billing', credential())).not.toContain(PRIVATE_DATA_HEADER)
  })

  it('is sent in the conservative tier too', () => {
    // The tier's contract is "byte-identical to 5.16.0" for the CLIENT IDENTITY.
    // A privacy declaration is the user's permission, not an identity claim, so
    // switching to conservative to debug a 11128 must not surrender it.
    expect(describeRequestHeaderNames('chat', credential(), { profile: 'conservative' }))
      .toContain(PRIVATE_DATA_HEADER)
  })

  it('carries the resolved value on a real chat request, as a string', async () => {
    const seen: Record<string, unknown> = {}
    vi.stubGlobal('fetch', async (_url: string, init: { headers: Record<string, unknown> }) => {
      Object.assign(seen, init.headers)
      return new Response('data: [DONE]\n\n', { status: 200 })
    })
    const identity: WorkBuddyWireIdentity = {}
    const client = new WorkBuddyUpstreamClient(undefined, identity)
    await client.chatStream(credential(), JSON.stringify({
      model: 'hy4free',
      messages: [{ role: 'system', content: 'You are a helpful assistant.' }, { role: 'user', content: 'hi' }],
    }))
    expect(seen[PRIVATE_DATA_HEADER]).toBe('true')
    // HTTP header values are strings; a boolean here would be stringified by
    // fetch and would still "pass" a loose assertion, so pin the type.
    expect(typeof seen[PRIVATE_DATA_HEADER]).toBe('string')
  })

  it('lets a caller pin the value without touching the file', async () => {
    const seen: Record<string, string> = {}
    vi.stubGlobal('fetch', async (_url: string, init: { headers: Record<string, string> }) => {
      Object.assign(seen, init.headers)
      return new Response('data: [DONE]\n\n', { status: 200 })
    })
    await new WorkBuddyUpstreamClient(undefined, { privateData: 'false' })
      .chatStream(credential(), JSON.stringify({
        model: 'hy4free',
        messages: [{ role: 'system', content: 'You are a helpful assistant.' }, { role: 'user', content: 'hi' }],
      }))
    expect(seen[PRIVATE_DATA_HEADER]).toBe('false')
  })

  it('ignores a pinned value it does not recognise', async () => {
    // 运行时的脏值（空串、拼错的字面量）必须退回现读，而不是发出一个空头或一个
    // 上游看不懂的值：头一旦发出去就收不回来了。
    const seen: Record<string, string> = {}
    vi.stubGlobal('fetch', async (_url: string, init: { headers: Record<string, string> }) => {
      Object.assign(seen, init.headers)
      return new Response('data: [DONE]\n\n', { status: 200 })
    })
    process.env[PRIVATE_DATA_ENV] = 'off'
    resetPrivateDataCache()
    await new WorkBuddyUpstreamClient(undefined, { privateData: 'yes' as unknown as 'true' })
      .chatStream(credential(), JSON.stringify({
        model: 'hy4free',
        messages: [{ role: 'system', content: 'You are a helpful assistant.' }, { role: 'user', content: 'hi' }],
      }))
    expect(seen[PRIVATE_DATA_HEADER]).toBe('false')
  })
})
