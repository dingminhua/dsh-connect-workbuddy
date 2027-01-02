import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { accountSessionForRequest, sessionAccounts, preferredOrder, sessionAccountCandidates, type AccountSession } from '../src/session-accounts.ts'
import { captureWorkBuddyCredits, WORKBUDDY_CREDIT_HEADER, workBuddyCreditRequestId } from '../src/turn-credit-capture.ts'
import { createWorkBuddyShim } from '../src/shim.ts'
import { WorkBuddyCatalog } from '../src/catalog.ts'
import { workbuddyAccountId, type WorkBuddyCredential } from '../src/auth.ts'

const a = 'a'.repeat(24), b = 'b'.repeat(24)
const accounts = [a, b].map((id, index) => ({ id, label: String(index) }))

it('keeps the recommended account only while eligible and restores manual precedence', () => {
  expect(preferredOrder([a,b], 'auto', b)).toEqual([b,a])
  expect(preferredOrder([a], 'auto', b)).toEqual([a])
  expect(preferredOrder([b,a], a, b)).toEqual([a,b])
  expect(preferredOrder([], b)).toEqual([])
})

it('never substitutes another pool account for an unavailable manual choice', () => {
  const available = new Map([[a, { available: false }], [b, { available: true }]])
  expect(() => sessionAccountCandidates(a, [b], undefined, available)).toThrow('No eligible WorkBuddy session account')
  expect(sessionAccountCandidates('auto', [a, b], b, available)).toEqual([b])
})

it('isolates regions, ignores late confirmations and snapshots the parent at child creation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wb-routing-'))
  try {
    const parent = { id: 'parent', header: { createdAt: 1 } }
    const lookup = (id: string): AccountSession | undefined => id === parent.id ? parent : undefined
    const store = sessionAccounts(lookup, root)
    const choose = (value: string, pool = true) => store.menu('cn', { session: 'parent', field: 'choice', value }, accounts, pool)
    expect(await choose('auto', false)).toBeUndefined()
    expect(await choose('c'.repeat(24))).toBeUndefined()
    await choose('auto')
    const late = await store.snapshot('cn', parent)
    await choose(a)
    await late.confirm(b)
    const pin = await store.snapshot('cn', parent)
    expect(pin.choice).toBe(a)
    expect(pin.served).toBeUndefined()
    await pin.confirm(b)
    expect((await store.snapshot('global', parent)).choice).toBe('follow')
    await store.menu('cn', { field: 'child', value: 'inherit' }, accounts, true)
    const child = { id: 'child', header: { createdAt: Date.now(), origin: 'subagent', parentSession: 'parent' } }
    await store.created(child)
    await choose('follow')
    expect((await sessionAccounts(lookup, root).snapshot('cn', child)).choice).toBe(b)
    expect((await store.snapshot('cn', parent)).choice).toBe('follow')
  } finally { await rm(root, { recursive: true, force: true }) }
})

it('attributes five overlapping HTTP streams without touching the region selection', async () => {
  const receipts = new Map<string,string>()
  const shim = createWorkBuddyShim({
    store: { resolve: () => { throw Error('unexpected shared selection') } } as never,
    catalog: new WorkBuddyCatalog(),
    sessionRoute: async session => ({
      credential: { uid: session.id } as WorkBuddyCredential,
      confirm: async id => { receipts.set(session.id, id) },
    }),
    client: { chatStream: async ({uid}: WorkBuddyCredential) => {
      const frame = { choices: [{ index: 0, delta: { content: uid }, finish_reason: null }] }
      return { ok: true, response: new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`) }
    } } as never,
  })
  try {
    await shim.ready
    const ids = Array.from({length:5}, (_, index) => `fixture-${index}`)
    await Promise.all(ids.map(async id => {
      async function* stream() {
        const res = await fetch(`${shim.baseUrl()}/v1/chat/completions`, {
          method: 'POST', headers: { authorization: `Bearer ${shim.token()}`, 'content-type': 'application/json',
            [WORKBUDDY_CREDIT_HEADER]: workBuddyCreditRequestId()! },
          body: JSON.stringify({ model: 'hy4flash-free', stream: true, messages: [{role:'user', content:'test'}] }),
        })
        expect(await res.text()).toContain(id)
      }
      for await (const _ of captureWorkBuddyCredits(stream, true, id)) { /* consume */ }
    }))
    for (const uid of ids) expect(receipts.get(uid)).toBe(workbuddyAccountId({ uid } as WorkBuddyCredential))
  } finally { await shim.close() }
})

it('does not bypass a shared cooldown or fall back when a session lookup fails', async () => {
  let held = true, resolved = 0, sent = 0, routed = 0
  const shim = createWorkBuddyShim({
    store: { resolve: async () => { resolved++; throw new Error('global') } } as never,
    catalog: new WorkBuddyCatalog(),
    cascadeGuard: () => ({ check: async () => held ? Date.now() + 60_000 : undefined } as never),
    sessionRoute: async () => { routed++; throw new Error('unavailable') },
    client: { chatStream: async () => {
      sent++
      return { ok: true, response: new Response('data: {"choices":[{"index":0,"delta":{"content":"global"},"finish_reason":null}]}\n\ndata: [DONE]\n\n') }
    } } as never,
  })
  try {
    await shim.ready
    const statuses: number[] = []
    let failureBody = ''
    let failureRetry: string | null = null
    async function* stream() {
      const res = await fetch(`${shim.baseUrl()}/v1/chat/completions`, {
        method: 'POST', headers: { authorization: `Bearer ${shim.token()}`, 'content-type': 'application/json',
          [WORKBUDDY_CREDIT_HEADER]: workBuddyCreditRequestId()! },
        body: JSON.stringify({ model: 'hy4flash-free', stream: true, messages: [{ role: 'user', content: 'test' }] }),
      })
      statuses.push(res.status)
      failureBody = await res.text()
      failureRetry = res.headers.get('x-should-retry')
    }
    for await (const _ of captureWorkBuddyCredits(stream, true, 'fixture')) { /* consume */ }
    expect(routed).toBe(0)
    held = false
    for await (const _ of captureWorkBuddyCredits(stream, true, 'fixture')) { /* consume */ }
    expect(statuses).toEqual([429, 503])
    expect(JSON.parse(failureBody)).toMatchObject({
      error: { type: 'account_unavailable', code: 'account_unavailable' },
    })
    expect(failureRetry).toBe('false')
    expect([routed, resolved, sent]).toEqual([1, 0, 0])
  } finally { await shim.close() }
})

it('fails closed when a requested session route has no live session', async () => {
  let resolved = 0, sent = 0
  const shim = createWorkBuddyShim({
    store: { resolve: async () => { resolved++; return { uid: 'global' } as WorkBuddyCredential } } as never,
    catalog: new WorkBuddyCatalog(),
    sessionRoute: async () => null,
    client: { chatStream: async () => {
      sent++
      return { ok: true, response: new Response('data: {"choices":[{"index":0,"delta":{"content":"global"},"finish_reason":null}]}\n\ndata: [DONE]\n\n') }
    } } as never,
  })
  try {
    await shim.ready
    let status = 0
    let body = ''
    let retry: string | null = null
    async function* stream() {
      const res = await fetch(`${shim.baseUrl()}/v1/chat/completions`, {
        method: 'POST', headers: { authorization: `Bearer ${shim.token()}`, 'content-type': 'application/json',
          [WORKBUDDY_CREDIT_HEADER]: workBuddyCreditRequestId()! },
        body: JSON.stringify({ model: 'hy4flash-free', stream: true, messages: [{ role: 'user', content: 'test' }] }),
      })
      status = res.status
      body = await res.text()
      retry = res.headers.get('x-should-retry')
    }
    for await (const _ of captureWorkBuddyCredits(stream, true, 'missing-session')) { /* consume */ }
    expect({ status, resolved, sent }).toEqual({ status: 503, resolved: 0, sent: 0 })
    expect(JSON.parse(body)).toMatchObject({
      error: { type: 'account_unavailable', code: 'account_unavailable' },
    })
    expect(retry).toBe('false')
  } finally { await shim.close() }
})

it('resolves the request session from the initiating Agent before the live stores', () => {
  const current = { id: 'current', header: { createdAt: 1 } }
  const stored = { id: 'stored', header: { createdAt: 2 } }
  const services = {
    agents: {
      currentInitiator: () => ({ id: current.id, session: current }),
      get: (id: string) => id === stored.id ? { id, session: stored } : id === 'agent-only' ? { id } : undefined,
    },
    sessions: { get: () => { throw new Error('scoped out') } },
  }
  expect(accountSessionForRequest('current', services)).toBe(current)
  expect(accountSessionForRequest('stored', services)).toBe(stored)
  expect(accountSessionForRequest('missing', services)).toBeUndefined()
  expect(accountSessionForRequest('agent-only', services)).toBeUndefined()
})

it('recovers a scoped-out session from the live registry list (#607)', () => {
  const stored = { id: 'stored', header: { createdAt: 2 } }
  const services = {
    agents: {
      currentInitiator: () => undefined,
      get: () => undefined,
      list: () => [{ id: 'agent-only' }, { id: stored.id, session: stored }],
    },
    sessions: {
      get: () => { throw new Error('scoped out') },
      list: () => [stored],
    },
  }
  expect(accountSessionForRequest(stored.id, services)).toBe(stored)
  expect(accountSessionForRequest(stored.id, {
    sessions: { list: () => [] },
    agents: { get: () => undefined, list: () => [{ id: stored.id, session: stored }] },
  })).toBe(stored)
  expect(accountSessionForRequest('missing', services)).toBeUndefined()
})

it('does not let one region initialization failure poison another region snapshot', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wb-routing-region-'))
  try {
    const dir = join(root, 'state', 'workbuddy', 'session-accounts')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'global-defaults.json'), '{bad', 'utf8')
    const session = { id: 'session', header: { createdAt: Date.now() } }
    const store = sessionAccounts(() => session, root)
    // Wait for both region initializers to settle before snapshotting or
    // removing the fixture directory. The global defaults file is deliberately
    // corrupt, so `created()` rejects for that region; CN must still initialize.
    await store.created(session).catch(() => undefined)
    await expect(store.snapshot('cn', session)).resolves.toMatchObject({ choice: 'follow' })
  } finally { await rm(root, { recursive: true, force: true }) }
})

it('persists a following parent serving account for inheritance after restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wb-routing-restart-'))
  try {
    const parent = { id: 'parent', header: { createdAt: 1 } }
    const lookup = (id: string): AccountSession | undefined => id === parent.id ? parent : undefined
    const first = sessionAccounts(lookup, root)
    await first.menu('cn', { field: 'child', value: 'inherit' }, accounts, true)
    await first.served('cn', parent.id, a)

    const restarted = sessionAccounts(lookup, root)
    const child = { id: 'child', header: { createdAt: Date.now(), origin: 'subagent', parentSession: parent.id } }
    await restarted.created(child)
    expect((await restarted.snapshot('cn', child)).choice).toBe(a)
  } finally { await rm(root, { recursive: true, force: true }) }
})

it('refuses to bind an account that the menu marks unavailable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wb-routing-unavailable-'))
  try {
    const session = { id: 'session', header: { createdAt: Date.now() } }
    const store = sessionAccounts(() => session, root)
    await expect(store.menu('cn', { session: session.id, field: 'choice', value: a }, [
      { id: a, label: '账号A', available: false },
    ], true)).resolves.toBeUndefined()
    await expect(store.menu('cn', { session: session.id, field: 'choice', value: a }, [
      { id: a, label: '账号A', available: true },
    ], true)).resolves.toMatchObject({ choice: a })
  } finally { await rm(root, { recursive: true, force: true }) }
})
