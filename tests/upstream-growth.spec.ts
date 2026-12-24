import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WorkBuddyCredential } from '../src/auth.ts'
import { isTravelNoBuddyError, WorkBuddyUpstreamClient } from '../src/upstream.ts'

/**
 * Growth-center REST methods (issue #286). These are the shared foundation for
 * both regions — the region follows `credential.domain`, never an argument, so
 * one method body serves CN and international accounts alike.
 */

function credential(domain = 'www.codebuddy.cn'): WorkBuddyCredential {
  return {
    accessToken: 'at',
    refreshToken: 'rt',
    expiresAtMs: 0,
    domain,
    uid: 'u',
    source: 'desktop',
    filePath: '/tmp/workbuddy-desktop.info',
  }
}

function envelope(data: unknown): Response {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ code: 0, msg: 'OK', data }),
  } as unknown as Response
}

afterEach(() => { vi.unstubAllGlobals() })

describe('fetchGrowthToday', () => {
  it('reduces the heatmap today cell, both regions hitting their own billing host', async () => {
    const urls: string[] = []
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(url)
      return envelope({ today: { date: '2026-11-20', score: 6, is_active: true, status_text: '今日已活跃' } })
    })
    const cell = await new WorkBuddyUpstreamClient().fetchGrowthToday(credential('www.workbuddy.ai'))
    expect(cell).toEqual({ date: '2026-11-20', isActive: true, score: 6, statusText: '今日已活跃' })
    expect(urls[0]).toContain('www.workbuddy.ai')
    expect(urls[0]).toContain('/v2/activity/growth/heatmap')
  })

  it('falls back to the bare path when the /v2 spelling is 404', async () => {
    const urls: string[] = []
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(url)
      if (url.includes('/v2/')) return { ok: false, status: 404, text: async () => 'not found' } as unknown as Response
      return envelope({ today: { date: '2026-11-20', score: 0, is_active: false } })
    })
    const cell = await new WorkBuddyUpstreamClient().fetchGrowthToday(credential())
    expect(cell?.isActive).toBe(false)
    expect(urls).toHaveLength(2)
    expect(urls[1]).toContain('/activity/growth/heatmap')
  })

  it('reports no answer when neither shape succeeded', async () => {
    vi.stubGlobal('fetch', async () => ({ ok: false, status: 404, text: async () => 'no' } as unknown as Response))
    expect(await new WorkBuddyUpstreamClient().fetchGrowthToday(credential())).toBeUndefined()
  })
})

describe('fetchGrowthStreak', () => {
  it('derives ONLY the available tiers as redeemable', async () => {
    vi.stubGlobal('fetch', async () => envelope({
      streak: { days: 8, month_total_days: 8, month_consumed_days: 7, next_tier: '14d', next_tier_remaining: 6 },
      makeup_cards: { balance: 2, max: 4 },
      redemption_status: {
        tier_7d_status: 'available',
        tier_14d_status: 'locked',
        tier_28d_status: 'locked',
      },
    }))
    const streak = await new WorkBuddyUpstreamClient().fetchGrowthStreak(credential())
    expect(streak?.days).toBe(8)
    expect(streak?.nextTier).toBe('14d')
    expect(streak?.availableTiers).toEqual(['7d'])
    expect(streak?.makeupCardBalance).toBe(2)
  })

  it('treats an all-locked snapshot as nothing redeemable', async () => {
    vi.stubGlobal('fetch', async () => envelope({
      streak: { days: 3 },
      redemption_status: { tier_7d_status: 'locked', tier_14d_status: 'locked', tier_28d_status: 'locked' },
    }))
    const streak = await new WorkBuddyUpstreamClient().fetchGrowthStreak(credential())
    expect(streak?.availableTiers).toEqual([])
  })
})

describe('redeemGrowthTier', () => {
  it('POSTs the tier WITH a fresh client_token and reduces the real credit_granted fields (#335)', async () => {
    let method = ''
    const bodies: Record<string, unknown>[] = []
    let url = ''
    vi.stubGlobal('fetch', async (u: string, init: RequestInit) => {
      url = u
      method = init.method ?? ''
      bodies.push(JSON.parse(String(init.body ?? '')) as Record<string, unknown>)
      return envelope({ credit_granted: 50, energy_granted: 3, cards_granted: 1 })
    })
    const client = new WorkBuddyUpstreamClient()
    const result = await client.redeemGrowthTier(credential(), '14d')
    // A second call must get a DIFFERENT token: a replayed idempotency key makes
    // the gateway treat it as the first claim rather than a new one.
    await client.redeemGrowthTier(credential(), '28d')
    expect(method).toBe('POST')
    expect(url).toContain('/activity/growth/redeem')
    expect(bodies).toHaveLength(2)
    for (const [index, body] of bodies.entries()) {
      expect(body['tier']).toBe(index === 0 ? '14d' : '28d')
      expect(typeof body['client_token']).toBe('string')
      expect(String(body['client_token']).length).toBeGreaterThan(0)
    }
    expect(bodies[0]?.['client_token']).not.toBe(bodies[1]?.['client_token'])
    expect(result).toEqual({ tier: '14d', credit: 50, energy: 3 })
  })

  it('still reads the legacy credit/energy field names', async () => {
    vi.stubGlobal('fetch', async () => envelope({ credit: 20, energy: 2 }))
    const result = await new WorkBuddyUpstreamClient().redeemGrowthTier(credential(), '7d')
    expect(result).toEqual({ tier: '7d', credit: 20, energy: 2 })
  })

  it('surfaces already_claimed without inventing a reward', async () => {
    vi.stubGlobal('fetch', async () => envelope({ already_claimed: true }))
    const result = await new WorkBuddyUpstreamClient().redeemGrowthTier(credential(), '7d')
    expect(result.alreadyClaimed).toBe(true)
    expect(result.credit).toBe(0)
  })
})

/** A response carrying a chosen HTTP status, still in the JSON envelope shape. */
function envelopeAt(status: number, payload: Record<string, unknown>): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(payload),
  } as unknown as Response
}

describe('Buddy travel client methods (issue #463)', () => {
  it('normalizes status timestamps from seconds to ms and keeps the location', async () => {
    const urls: string[] = []
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(url)
      return envelope({
        state: 'traveling',
        record_id: 7,
        buddy_id: 3,
        location: { id: 1, name: '咖啡馆', code: 'coffee', sort: 0 },
        depart_at: 1795160000,
        arrive_at: 1795170800,
        server_now: 1795167926,
        duration_hours: 3,
        daily_limit_reached: true,
        reward_credit: 10,
        letter: { title: '来自咖啡馆的信' },
      })
    })
    const status = await new WorkBuddyUpstreamClient().fetchTravelStatus(credential())
    expect(status).toEqual({
      state: 'traveling',
      recordId: 7,
      buddyId: 3,
      location: { id: 1, name: '咖啡馆', code: 'coffee', sort: 0 },
      departAtMs: 1795160000 * 1000,
      arriveAtMs: 1795170800 * 1000,
      serverNowMs: 1795167926 * 1000,
      durationHours: 3,
      dailyLimitReached: true,
      rewardCredit: 10,
      letterTitle: '来自咖啡馆的信',
    })
    expect(urls[0]).toContain('/v2/activity/growth/buddy/travel/status')
  })

  it('reduces empty international data to an empty state and undefined when neither spelling works', async () => {
    vi.stubGlobal('fetch', async () => envelope({}))
    const empty = await new WorkBuddyUpstreamClient().fetchTravelStatus(credential('www.workbuddy.ai'))
    expect(empty?.state).toBe('')
    expect(empty?.dailyLimitReached).toBeUndefined()
    vi.stubGlobal('fetch', async () => envelopeAt(404, { code: 404, msg: 'not found' }))
    expect(await new WorkBuddyUpstreamClient().fetchTravelStatus(credential())).toBeUndefined()
  })

  it.each([undefined, null, 0, 1, 'false', 'true', false, true])('preserves only boolean daily_limit_reached (%j)', async value => {
    vi.stubGlobal('fetch', async () => envelope({ state: 'idle', daily_limit_reached: value }))
    const status = await new WorkBuddyUpstreamClient().fetchTravelStatus(credential())
    expect(status?.state).toBe('idle')
    expect(status?.dailyLimitReached).toBe(typeof value === 'boolean' ? value : undefined)
  })

  it.each(['status', 'depart'])('does not retry the bare %s path after disposal', async action => {
    const controller = new AbortController()
    const request = vi.fn(async () => {
      controller.abort()
      return envelopeAt(404, { code: 404, msg: 'not found' })
    })
    vi.stubGlobal('fetch', request)
    const client = new WorkBuddyUpstreamClient()
    if (action === 'status') {
      expect(await client.fetchTravelStatus(credential(), controller.signal)).toBeUndefined()
    } else {
      await expect(client.departTravel(credential(), 1, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    }
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('reads travel config and drops entries without a usable id', async () => {
    vi.stubGlobal('fetch', async () => envelope({
      locations: [
        { id: 2, name: '海边', sort: 2, duration_hours_min: 1, duration_hours_max: 4, reward_credit_min: 5, reward_credit_max: 10 },
        { name: 'no-id' },
        { id: 1, name: '咖啡馆', code: 'coffee', sort: 1 },
      ],
    }))
    const config = await new WorkBuddyUpstreamClient().fetchTravelConfig(credential())
    expect(config).toEqual([
      { id: 2, name: '海边', sort: 2, durationHoursMin: 1, durationHoursMax: 4, rewardCreditMin: 5, rewardCreditMax: 10 },
      { id: 1, name: '咖啡馆', code: 'coffee', sort: 1 },
    ])
  })

  it('returns [] for a config with no locations and undefined when unreadable', async () => {
    vi.stubGlobal('fetch', async () => envelope({ locations: 'not-an-array' }))
    expect(await new WorkBuddyUpstreamClient().fetchTravelConfig(credential())).toEqual([])
    vi.stubGlobal('fetch', async () => envelopeAt(404, { code: 404, msg: 'not found' }))
    expect(await new WorkBuddyUpstreamClient().fetchTravelConfig(credential())).toBeUndefined()
  })

  it('POSTs depart with location_id on the /v2 path first', async () => {
    const calls: { url: string, method: string, body: unknown }[] = []
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      calls.push({ url, method: init.method ?? '', body: JSON.parse(String(init.body ?? '{}')) })
      return envelope({
        state: 'traveling',
        record_id: 8,
        location: { id: 1, name: '咖啡馆' },
        arrive_at: 1795170800,
        server_now: 1795167926,
      })
    })
    const result = await new WorkBuddyUpstreamClient().departTravel(credential(), 1)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      method: 'POST',
      body: { location_id: 1 },
    })
    expect(calls[0]?.url).toContain('/v2/activity/growth/buddy/travel/depart')
    expect(result.recordId).toBe(8)
    expect(result.location?.name).toBe('咖啡馆')
    expect(result.arriveAtMs).toBe(1795170800 * 1000)
  })

  it('falls back to the bare write path ONLY on a 404', async () => {
    const urls: string[] = []
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(url)
      if (url.includes('/v2/')) return envelopeAt(404, { code: 404, msg: 'not found' })
      return envelope({ state: 'traveling' })
    })
    await new WorkBuddyUpstreamClient().departTravel(credential(), 1)
    expect(urls).toHaveLength(2)
    expect(urls[0]).toContain('/v2/activity/growth/buddy/travel/depart')
    expect(urls[1]).toMatch(/\/activity\/growth\/buddy\/travel\/depart$/u)
  })

  it('falls back past a non-JSON 404 page instead of failing on JSON parsing', async () => {
    const urls: string[] = []
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(url)
      if (url.includes('/v2/')) {
        return { ok: false, status: 404, text: async () => '<html>404 Not Found</html>' } as unknown as Response
      }
      return envelope({ state: 'traveling' })
    })
    const result = await new WorkBuddyUpstreamClient().departTravel(credential(), 1)
    expect(result.state).toBe('traveling')
    expect(urls).toHaveLength(2)
  })

  it('surfaces the 403 no-active-buddy refusal as a typed benign error WITHOUT retrying the bare path', async () => {
    const urls: string[] = []
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(url)
      return envelopeAt(403, { code: 403, msg: ' No Active Buddy ' })
    })
    let caught: unknown
    try {
      await new WorkBuddyUpstreamClient().departTravel(credential(), 1)
    } catch (error) {
      caught = error
    }
    expect(isTravelNoBuddyError(caught)).toBe(true)
    expect(caught).toBeInstanceOf(Error)
    expect((caught as Error).message).toBe('no active buddy')
    expect(urls).toHaveLength(1)
  })

  it('still maps a different 403 business refusal through the normal error classification', async () => {
    vi.stubGlobal('fetch', async () => envelopeAt(403, { code: 403, msg: 'forbidden' }))
    let caught: unknown
    try {
      await new WorkBuddyUpstreamClient().departTravel(credential(), 1)
    } catch (error) {
      caught = error
    }
    expect(isTravelNoBuddyError(caught)).toBe(false)
  })

  it('sends record_id on claim when known, omits it otherwise, and parses the reward', async () => {
    const bodies: Record<string, unknown>[] = []
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      expect(url).toContain('/v2/activity/growth/buddy/travel/claim')
      expect(init.method).toBe('POST')
      bodies.push(JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>)
      return envelope({ reward_credit: 50, energy: 2, letter: { title: '明信片' } })
    })
    const client = new WorkBuddyUpstreamClient()
    const first = await client.claimTravel(credential(), 7)
    const second = await client.claimTravel(credential())
    expect(bodies).toEqual([{ record_id: 7 }, {}])
    expect(first).toEqual({ rewardCredit: 50, energy: 2, letterTitle: '明信片' })
    expect(second).toEqual({ rewardCredit: 50, energy: 2, letterTitle: '明信片' })
  })

  it('keeps a zero reward_credit as a successful zero-credit claim reading', async () => {
    vi.stubGlobal('fetch', async () => envelope({ reward_credit: 0, credit: 999 }))
    const result = await new WorkBuddyUpstreamClient().claimTravel(credential(), 7)
    // reward_credit is authoritative; the legacy 'credit' fallback is only used
    // when reward_credit is absent, so a real zero is not replaced by 999.
    expect(result).toEqual({ rewardCredit: 0 })
  })

  it('treats an empty claim data object as unconfirmed, not as zero reward', async () => {
    vi.stubGlobal('fetch', async () => envelope({}))
    // ISSUE #463 review: HTTP 200/code 0 with `data:{}` does not prove the
    // reward was claimed. Returning undefined makes advanceTravel stop instead
    // of re-reading status and dispatching a new trip over an unclaimed reward.
    expect(await new WorkBuddyUpstreamClient().claimTravel(credential(), 7)).toBeUndefined()
  })

  it('treats already_claimed:true as a confirmed idempotent replay with zero new credit', async () => {
    vi.stubGlobal('fetch', async () => envelope({ already_claimed: true }))
    expect(await new WorkBuddyUpstreamClient().claimTravel(credential(), 7)).toEqual({
      rewardCredit: 0,
      alreadyClaimed: true,
    })
  })

  it('treats an explicit reward_credit:0 as a confirmed zero-credit claim', async () => {
    vi.stubGlobal('fetch', async () => envelope({ reward_credit: 0 }))
    expect(await new WorkBuddyUpstreamClient().claimTravel(credential(), 7)).toEqual({ rewardCredit: 0 })
  })

  it('surfaces a claim business error as a throw', async () => {
    vi.stubGlobal('fetch', async () => envelopeAt(400, { code: 10001, msg: 'trip not finished' }))
    await expect(new WorkBuddyUpstreamClient().claimTravel(credential(), 7)).rejects.toThrow('trip not finished')
  })
})
