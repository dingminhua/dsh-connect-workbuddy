// @vitest-environment jsdom
/**
 * PR #448 review point 6: the statistics panel used to `fetch` the ledger route
 * as a bare relative path. Under a reverse proxy that mounts DSH on a sub-path
 * (`/app/dsh/`), a bare `/plugins/...` resolves against the SITE ROOT and the
 * proxy answers its own HTML — the panel then fails on `response.json()`.
 *
 * Every other client caller wraps plugin routes with `resolveRequestUrl`. This
 * suite EXECUTES the real panel with an injected fetcher and asserts on the
 * URL it actually requests, under both a root deployment and a sub-path mount.
 * A source-text guard cannot catch a respelling; this can.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkBuddyLedgerPanel } from '../src/client/WorkBuddyLedgerPanel.tsx'
import { resolveRequestUrl } from '../src/client/request-url.ts'
import { mount, t } from './pool-render-helpers.tsx'
import type { WorkBuddyLedgerAnswer } from '../src/status-paths.ts'

afterEach(() => { vi.restoreAllMocks() })

const answer: WorkBuddyLedgerAnswer = {
  days: [],
  rows: [],
  summary: { days: 0, earnedTotal: 0, spentTotal: 0, expiredTotal: 0, latestTotal: 0, maxDailySpend: 0 },
}

/**
 * Mount the real panel with a fetcher that records every URL it is given.
 * `resolveRequestUrl` reads `document.baseURI` (the page the user loaded), so
 * we override just that getter — React itself still uses the real jsdom DOM.
 */
async function panelFetchUrls(base: string): Promise<string[]> {
  vi.spyOn(document, 'baseURI', 'get').mockReturnValue(base)
  const urls: string[] = []
  const fetcher = vi.fn(async (input: string) => {
    urls.push(String(input))
    return { ok: true, status: 200, json: async () => answer } as Response
  })
  const m = await mount(WorkBuddyLedgerPanel, { region: 'cn', t, fetcher })
  await m.settle()
  await m.unmount()
  return urls
}

describe('statistics panel resolves the ledger route against the page base (#448 review 6)', () => {
  it('requests a URL that resolveRequestUrl prefixes under a sub-path mount', async () => {
    const base = 'http://nas.example:5666/app/dsh/'
    const urls = await panelFetchUrls(base)
    expect(urls.length).toBeGreaterThan(0)
    for (const url of urls) {
      // The panel must hand fetch() the RESOLVED url, not the bare logical path.
      // If it fetched '/plugins/dsh-connect-workbuddy/ledger?region=cn' directly,
      // this would fail: the sub-path prefix would be missing.
      const logical = '/plugins/dsh-connect-workbuddy/ledger?region=cn&scope=all'
      expect(url).toBe(resolveRequestUrl(logical, base))
      expect(url.startsWith('/app/dsh/plugins/')).toBe(true)
    }
  })

  it('keeps the plain path byte-for-byte at the site root', async () => {
    const urls = await panelFetchUrls('http://127.0.0.1:28000/')
    expect(urls.length).toBeGreaterThan(0)
    for (const url of urls) {
      expect(url).toBe('/plugins/dsh-connect-workbuddy/ledger?region=cn&scope=all')
    }
  })

  it('defaults to all accounts and requests the stamped account only after switching to it', async () => {
    vi.spyOn(document, 'baseURI', 'get').mockReturnValue('http://127.0.0.1:28000/')
    const urls: string[] = []
    const fetcher = vi.fn(async (input: string) => {
      urls.push(String(input))
      return { ok: true, status: 200, json: async () => answer } as Response
    })
    const accountId = 'a'.repeat(24)
    const m = await mount(WorkBuddyLedgerPanel, { region: 'cn', t, fetcher, accountId })
    await m.settle()
    expect(urls[urls.length - 1]).toBe('/plugins/dsh-connect-workbuddy/ledger?region=cn&scope=all')

    await m.click(m.button(t('row.ledgerScopeCurrent')))
    await m.settle()
    expect(urls[urls.length - 1]).toBe(`/plugins/dsh-connect-workbuddy/ledger?region=cn&accountId=${accountId}`)

    await m.click(m.button(t('row.ledgerScopeAll')))
    await m.settle()
    expect(urls[urls.length - 1]).toBe('/plugins/dsh-connect-workbuddy/ledger?region=cn&scope=all')
    await m.unmount()
  })

  it('hides the per-account streak column in the aggregate scope', async () => {
    vi.spyOn(document, 'baseURI', 'get').mockReturnValue('http://127.0.0.1:28000/')
    const aggregate: WorkBuddyLedgerAnswer = {
      days: [],
      rows: [{ day: '2026-12-30', total: 100, earned: 0, spent: 0, expired: 0, delta: 0 }],
      summary: { days: 1, earnedTotal: 0, spentTotal: 0, expiredTotal: 0, latestTotal: 100, maxDailySpend: 0 },
      expiries: [],
    }
    const current: WorkBuddyLedgerAnswer = {
      days: [],
      rows: [{ day: '2026-12-30', total: 100, earned: 0, spent: 0, expired: 0, delta: 0, streakDays: 3 }],
      summary: aggregate.summary,
    }
    const fetcher = vi.fn(async (input: string) => ({
      ok: true,
      status: 200,
      json: async () => String(input).includes('scope=all') ? aggregate : current,
    }) as Response)
    const m = await mount(WorkBuddyLedgerPanel, {
      region: 'cn', t, fetcher, accountId: 'a'.repeat(24),
    })
    await m.settle()
    expect(m.container.querySelectorAll('.dsm-workbuddy-ledger-table thead th')).toHaveLength(6)
    expect(m.text()).not.toContain(t('row.ledgerStreak'))

    await m.click(m.button(t('row.ledgerScopeCurrent')))
    await m.settle()
    expect(m.container.querySelectorAll('.dsm-workbuddy-ledger-table thead th')).toHaveLength(7)
    expect(m.text()).toContain(t('row.ledgerStreak'))
    expect(m.text()).toContain('3')
    await m.unmount()
  })
})
