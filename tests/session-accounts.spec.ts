import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { sessionAccounts, preferredOrder, type AccountSession } from '../src/session-accounts.ts'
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
    sessionRoute: async uid => ({
      credential: { uid } as WorkBuddyCredential,
      confirm: async id => { receipts.set(uid, id) },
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
    client: { chatStream: async () => { sent++; throw new Error('unexpected send') } } as never,
  })
  try {
    await shim.ready
    const statuses: number[] = []
    async function* stream() {
      const res = await fetch(`${shim.baseUrl()}/v1/chat/completions`, {
        method: 'POST', headers: { authorization: `Bearer ${shim.token()}`, 'content-type': 'application/json',
          [WORKBUDDY_CREDIT_HEADER]: workBuddyCreditRequestId()! },
        body: JSON.stringify({ model: 'hy4flash-free', stream: true, messages: [{ role: 'user', content: 'test' }] }),
      })
      statuses.push(res.status)
      await res.text()
    }
    for await (const _ of captureWorkBuddyCredits(stream, true, 'fixture')) { /* consume */ }
    expect(routed).toBe(0)
    held = false
    for await (const _ of captureWorkBuddyCredits(stream, true, 'fixture')) { /* consume */ }
    expect(statuses).toEqual([429, 403])
    expect([routed, resolved, sent]).toEqual([1, 0, 0])
  } finally { await shim.close() }
})
