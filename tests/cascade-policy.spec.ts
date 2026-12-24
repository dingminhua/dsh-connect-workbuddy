import { expect, it } from 'vitest'
import { chatPoolView, rateResetAt } from '../src/cascade-policy.ts'
import type { WorkBuddyPoolMember } from '../src/account-pool.ts'

it('respects the later of the body reset and Retry-After, including a day rollover', () => {
  const now = Date.parse('2027-01-01T23:59:00+08:00')
  const body = '{"code":6004,"msg":"将在 2027-01-02 00:01:00 UTC+8 重置"}'
  expect(rateResetAt(body, '10', now)).toBe(now + 120_000)
  expect(rateResetAt(body, '300', now)).toBe(now + 300_000)
  expect(rateResetAt('{}', 'bad', now)).toBe(now + 30 * 60_000)
  expect(rateResetAt('{}', '99999999999999999', now)).toBe(now + 30 * 60_000)
})

it('never replaces a longer account clock with a newer test or a local pool clock', () => {
  const first = { account: { id: 'a', accountName: '账号A' } }
  const second: WorkBuddyPoolMember = { account: { id: 'b', accountName: '账号B' },
    probe: { outcome: 'rate-limited', message: '{"code":6004}', modelId: 'x', atMs: 1, retryAtMs: 100 } }
  const resets = new Map([['a', 500], ['b', 250]])
  expect(chatPoolView([first, second], 'x', resets, 10, 0)).toEqual({ members: [], retryAt: 250 })
  expect(chatPoolView([first, second], 'x', new Map(), 10, 0).retryAt).toBeUndefined()
  expect(chatPoolView([second], 'y', new Map(), 10, 0).members[0]?.probe).toBeUndefined()
  expect(second.probe?.modelId).toBe('x')
})

it('keeps a sidecar deadline even when the account also falls below the credit floor', () => {
  const low = { account: { id: 'a', accountName: '账号A' }, credits: { total: 1, expiringSoon: 0 } }
  const resets = new Map([['a', 250]])
  expect(chatPoolView([low], 'x', resets, 10, 5)).toEqual({ members: [], retryAt: 250 })
  expect(chatPoolView([low], 'x', resets, 250, 5).retryAt).toBeUndefined()
})

it('keeps a confirmed 6004 despite expired credentials and combines both clocks before ranking deadlines', () => {
  const expired: WorkBuddyPoolMember = {
    account: { id: 'b', accountName: '账号B', credentialOwner: 'desktop' }, tokenExpiresAtMs: 5,
    probe: { outcome: 'rate-limited', message: '{"code":6004}', modelId: 'x', atMs: 1, retryAtMs: 300 },
  }
  const other = { account: { id: 'c', accountName: '账号C' } }
  const resets = new Map([['b', 100], ['c', 400]])
  expect(chatPoolView([expired], 'x', new Map(), 10, 0).retryAt).toBe(300)
  expect(chatPoolView([expired, other], 'x', resets, 10, 0).retryAt).toBe(300)
  expect(chatPoolView([expired, other], 'y', resets, 10, 0).retryAt).toBe(100)
  expect(chatPoolView([expired, other], 'x', new Map(), 10, 0).retryAt).toBeUndefined()
  expect(chatPoolView([expired], 'y', new Map(), 10, 0).retryAt).toBeUndefined()
})
