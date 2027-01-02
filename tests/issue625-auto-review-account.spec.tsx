// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { createWorkBuddyAdapter, WORKBUDDY_PROVIDER } from '../src/adapter.ts'
import type { WorkBuddyCredential, WorkBuddyCredentialStore } from '../src/auth.ts'
import { WorkBuddyCatalog } from '../src/catalog.ts'
import { createWorkBuddyShim, type WorkBuddyShim } from '../src/shim.ts'
import {
  accountPurpose,
  captureWorkBuddyCredits,
  workBuddyCreditRequestId,
} from '../src/turn-credit-capture.ts'
import {
  nextRegionAutoReviewAccountId,
  regionAutoReviewAccountIdOf,
  type WorkBuddyWebAccount,
} from '../src/status-paths.ts'
import { AutoReviewAccountPicker } from '../src/client/AutoReviewAccountPicker.tsx'
import { fakeScope, mount, t } from './pool-render-helpers.tsx'

let shim: WorkBuddyShim | undefined
afterEach(async () => {
  await shim?.close()
  shim = undefined
  vi.unstubAllGlobals()
})

const credential: WorkBuddyCredential = {
  accessToken: 'access',
  refreshToken: 'refresh',
  expiresAtMs: Date.now() + 60_000,
  domain: 'www.codebuddy.cn',
  uid: 'fixture',
  source: 'desktop',
  filePath: 'fixture-auth.info',
}
const store = { resolve: async () => credential } as WorkBuddyCredentialStore
const model = 'deepseek-v4.1-flash'

function answer(): Response {
  const frames = [
    { choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
  ]
  return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  })
}

async function collect(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

function request(sessionId = 'synthetic-session'): GenerateOptions {
  return {
    provider: WORKBUDDY_PROVIDER,
    model,
    sessionId: sessionId as NonNullable<GenerateOptions['sessionId']>,
    // The rc.1 development peer does not declare auto-review's module
    // augmentation; rc.2 supplies it at runtime. Keep the fixture honest.
    purpose: 'auto-review' as never,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
  }
}

describe('issue #625 dedicated auto-review account', () => {
  it('keeps the setting region-scoped and preserves sibling settings', () => {
    expect(regionAutoReviewAccountIdOf({}, 'cn')).toBe('')
    const before = {
      regions: {
        cn: { enabled: true, enabledModelIds: ['free'] },
        global: { enabled: true, autoReviewAccountId: 'global-account' },
      },
    }
    const after = nextRegionAutoReviewAccountId(before, 'cn', 'cn-account')
    expect(regionAutoReviewAccountIdOf(after, 'cn')).toBe('cn-account')
    expect(regionAutoReviewAccountIdOf(after, 'global')).toBe('global-account')
    expect((after['cn'] as Record<string, unknown>)['enabledModelIds']).toEqual(['free'])
  })

  it('captures the Host purpose with the live correlation', async () => {
    let seen: string | undefined
    await collect(captureWorkBuddyCredits(async function* () {
      seen = accountPurpose(workBuddyCreditRequestId())
      yield { type: 'finish', reason: { kind: 'stop' } }
    }, false, 'synthetic-session', { id: 'synthetic-session', header: { createdAt: 1 } }, 'auto-review'))
    expect(seen).toBe('auto-review')
    expect(accountPurpose('missing-correlation')).toBeUndefined()
  })

  it('passes auto-review purpose to the route and does not persist session affinity for a locked account', async () => {
    const catalog = new WorkBuddyCatalog()
    catalog.set([{ id: model, name: 'Fixture model', contextWindow: 100_000, maxTokens: 2048 }])
    const session = { id: 'synthetic-session', header: { createdAt: 1 } }
    const routed: Array<{ purpose: string | undefined, accountLocked: boolean | undefined }> = []
    const onSessionServed = vi.fn()
    shim = createWorkBuddyShim({
      catalog,
      store,
      onSessionServed,
      sessionRoute: async (_session, _model, _signal, purpose) => {
        routed.push({ purpose, accountLocked: true })
        return { credential, confirm: async () => {}, accountLocked: true }
      },
      client: { chatStream: async () => ({ ok: true, response: answer() }) },
    })
    await shim.ready
    const { adapter } = createWorkBuddyAdapter({
      shim,
      catalog,
      store,
      resolveSession: id => id === session.id ? session : undefined,
    })
    await collect(adapter.stream(request(session.id)))
    expect(routed).toEqual([{ purpose: 'auto-review', accountLocked: true }])
    expect(onSessionServed).not.toHaveBeenCalled()
  })

  it('never fails over to another account after a dedicated auto-review account is locked', async () => {
    const catalog = new WorkBuddyCatalog()
    catalog.set([{ id: model, name: 'Fixture model', contextWindow: 100_000, maxTokens: 2048 }])
    const session = { id: 'synthetic-session', header: { createdAt: 1 } }
    const failoverAccount = vi.fn(async () => ({ ...credential, uid: 'other' }))
    shim = createWorkBuddyShim({
      catalog,
      store,
      failoverAccount,
      sessionRoute: async () => ({ credential, confirm: async () => {}, accountLocked: true }),
      client: { chatStream: async () => ({ ok: false, kind: 'server', status: 502, message: 'upstream unavailable' }) },
    })
    await shim.ready
    const { adapter } = createWorkBuddyAdapter({
      shim,
      catalog,
      store,
      resolveSession: id => id === session.id ? session : undefined,
    })
    await collect(adapter.stream(request(session.id)))
    expect(failoverAccount).not.toHaveBeenCalled()
  })

  it('renders account choices and writes the dedicated account without dropping siblings', async () => {
    const scope = fakeScope({
      regions: {
        cn: { enabled: true, enabledModelIds: ['free'] },
        global: { enabled: true },
      },
    })
    const accounts: WorkBuddyWebAccount[] = [{
      id: 'cn-account',
      accountName: '账号A',
      domain: 'www.codebuddy.cn',
      source: 'dsh',
      tokenExpiresAtMs: Date.now() + 60_000,
      selected: true,
    }]
    const m = await mount(AutoReviewAccountPicker, {
      region: 'cn', t, settingsScope: scope, accounts, hostValue: '',
    })
    try {
      const select = m.container.querySelector('select')
      expect(select).not.toBeNull()
      expect(select?.value).toBe('')
      await m.choose(select as HTMLSelectElement, 'cn-account')
      await m.settle()
      const stored = scope.getSnapshot().value as { regions: Record<string, Record<string, unknown>> }
      expect(stored.regions['cn']?.['autoReviewAccountId']).toBe('cn-account')
      expect(stored.regions['cn']?.['enabledModelIds']).toEqual(['free'])
      expect(stored.regions['global']).toEqual({ enabled: true })
    } finally {
      await m.unmount()
    }
  })
})
