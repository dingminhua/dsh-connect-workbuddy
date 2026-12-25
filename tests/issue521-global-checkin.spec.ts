import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkBuddyUpstreamClient } from '../src/upstream.ts'
import { autoCheckinRegions } from '../src/auto-checkin.ts'
import type { WorkBuddyCredential } from '../src/auth.ts'

/**
 * Issue #521: WorkBuddy AI 5.12.5+ moved its credit claim to the daily
 * check-in (`/v2/billing/meter/checkin-activity-status` and `/daily-checkin`
 * on `www.workbuddy.ai`), but the plugin hard-gated check-in to CN only.
 */

const GLOBAL: WorkBuddyCredential = {
  accessToken: 'at',
  refreshToken: 'rt',
  expiresAtMs: Date.now() + 86_400_000,
  domain: 'www.workbuddy.ai',
  uid: 'u-1',
  source: 'desktop',
  filePath: '/tmp/workbuddy-desktop-ai.info',
}

interface Captured {
  url: string
  init: { method?: string, headers: Record<string, string>, body?: string }
}

afterEach(() => { vi.unstubAllGlobals() })

describe('issue #521: global daily check-in', () => {
  it('is included in the background runner regions', () => {
    expect(autoCheckinRegions()).toContain('global')
    expect(autoCheckinRegions()).toContain('cn')
  })

  it('reads check-in status on www.workbuddy.ai with the global account identity', async () => {
    let captured: Captured | undefined
    vi.stubGlobal('fetch', async (url: string, init: Captured['init']) => {
      captured = { url, init }
      return new Response(JSON.stringify({ code: 0, data: { active: true, today_checked_in: false, daily_credit: 25 } }), { status: 200 })
    })
    const status = await new WorkBuddyUpstreamClient().fetchCheckinStatus(GLOBAL)
    expect(captured?.url).toBe('https://www.workbuddy.ai/v2/billing/meter/checkin-activity-status')
    expect(captured?.init.headers['X-Domain']).toBe('www.workbuddy.ai')
    expect(captured?.init.headers['X-User-Id']).toBe('u-1')
    expect(status.active).toBe(true)
    expect(status.todayCheckedIn).toBe(false)
    expect(status.dailyCredit).toBe(25)
  })

  it('claims on www.workbuddy.ai and sums daily_credit + bonus_credit', async () => {
    let captured: Captured | undefined
    vi.stubGlobal('fetch', async (url: string, init: Captured['init']) => {
      captured = { url, init }
      return new Response(JSON.stringify({ code: 0, data: { daily_credit: 25, bonus_credit: 10, streak_days: 2 } }), { status: 200 })
    })
    const claim = await new WorkBuddyUpstreamClient().claimDailyCheckin(GLOBAL)
    expect(captured?.url).toBe('https://www.workbuddy.ai/v2/billing/meter/daily-checkin')
    expect(captured?.init.body).toBe('{}')
    expect(claim.credit).toBe(35)
    expect(claim.streakDays).toBe(2)
  })

  it('still prefers the CN `credit` field when present', async () => {
    vi.stubGlobal('fetch', async () => new Response(
      JSON.stringify({ code: 0, data: { credit: 150, streak_days: 8 } }),
      { status: 200 },
    ))
    const claim = await new WorkBuddyUpstreamClient().claimDailyCheckin({
      ...GLOBAL,
      domain: 'www.workbuddy.cn',
    })
    expect(claim.credit).toBe(150)
    expect(claim.streakDays).toBe(8)
  })
})
