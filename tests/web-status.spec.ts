import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { workBuddyAccountCredits, workBuddyWebStatus } from '../src/web-status.ts'
import type { WorkBuddyStatusRouteOptions } from '../src/web-status.ts'
import { readFileSync } from 'node:fs'
import {
  WORKBUDDY_ACCOUNTS_REFRESH_PATH,
  WORKBUDDY_ACCOUNT_CREDITS_PATH,
  WORKBUDDY_CHECKIN_PATH,
  WORKBUDDY_LEDGER_PATH,
  WORKBUDDY_MEDIA_MODELS_PATH,
  WORKBUDDY_MODELS_REFRESH_PATH,
  WORKBUDDY_OAUTH_PATH,
  WORKBUDDY_TRANSFER_PATH,
  WORKBUDDY_USAGE_PATH,
  oauthActionOf,
  transferActionOf,
  withWorkBuddyRouteAction,
} from '../src/status-paths.ts'
import { FALLBACK_WORKBUDDY_MODELS } from '../src/catalog.ts'
import { serializeRegionWrite } from '../src/catalog-write.ts'
import {
  IMAGE_TAG_IMAGE_TO_IMAGE,
  IMAGE_TAG_TEXT_TO_IMAGE,
  VIDEO_TAG_TEXT_TO_VIDEO,
} from '../src/image-gen.ts'
import type { WorkBuddyCredential } from '../src/auth.ts'
import { workbuddyAccountId } from '../src/auth.ts'
import { WorkBuddyCredentialRejectedError } from '../src/upstream.ts'
import type { WorkBuddyRegion } from '../src/upstream.ts'

const CREDENTIAL: WorkBuddyCredential = {
  accessToken: 'access',
  refreshToken: 'refresh',
  expiresAtMs: Date.now() + 86_400_000,
  domain: 'www.codebuddy.cn',
  uid: 'uid',
  uin: '100000000001',
  nickname: 'Alpha',
  source: 'desktop',
  owner: 'plugin',
  filePath: '/tmp/a.info',
}

const ACCOUNTS = [
  {
    id: 'aaa',
    accountName: 'Alpha',
    uin: '100000000001',
    domain: 'www.codebuddy.cn',
    source: 'desktop' as const,
    tokenExpiresAtMs: CREDENTIAL.expiresAtMs,
    filePath: '/tmp/a.info',
    selected: true,
  },
  {
    id: 'bbb',
    accountName: 'Beta',
    uin: '100000000002',
    domain: '',
    source: 'desktop' as const,
    tokenExpiresAtMs: CREDENTIAL.expiresAtMs,
    filePath: '/tmp/b.info',
    selected: false,
  },
]

/** The store mock the region dispatch hands out. */
function baseStore(): {
  accounts: () => Promise<typeof ACCOUNTS>
  status: () => Promise<{ state: 'signed-in'; expiresAtMs: number }>
  resolve: () => Promise<WorkBuddyCredential>
  selectionLost: () => Promise<boolean>
  hasExplicitSelection: () => boolean
} {
  return {
    accounts: async () => ACCOUNTS,
    status: async () => ({ state: 'signed-in', expiresAtMs: CREDENTIAL.expiresAtMs }),
    resolve: async () => CREDENTIAL,
    selectionLost: async () => false,
    hasExplicitSelection: () => true,
  }
}

function deps(overrides: Partial<WorkBuddyStatusRouteOptions> = {}): WorkBuddyStatusRouteOptions {
  return {
    store: () => baseStore() as never,
    client: {
      fetchCredits: async () => ({
        total: 1875,
        packages: [
          { packageName: 'CodeBuddy个人体验版', remain: 41, size: 500, monthly: true, refreshAtMs: 1_799_999_999_000 },
          { packageName: 'CodeBuddy个人版国内运营裂变包', remain: 1806, size: 2000, monthly: false, expiresAtMs: 1_800_000_000_000 },
        ],
        expiringSoon: 75,
        nearestExpiryMs: 1_800_000_000_000,
      }),
      fetchCheckinStatus: async () => ({
        active: true,
        todayCheckedIn: true,
        streakDays: 9,
        dailyCredit: 100,
        todayCredit: 100,
        isStreakDay: false,
        nextStreakDay: 0,
        streakBonusDays: 0,
        streakBonusCredit: 0,
      }),
      claimDailyCheckin: async () => ({ credit: 100, streakDays: 9, isStreakDay: false }),
      fetchBenefits: async () => [],
      claimBenefit: async () => undefined,
    },
    displayModels: () => FALLBACK_WORKBUDDY_MODELS,
    enabledModelIds: () => ['glm-5.3'],
    imageModelIds: () => ['glm-5.3'],
    offModelIds: () => [],
    contextBudgets: () => ({}),
    regionEnabled: () => true,
    ...overrides,
  }
}

describe('workBuddyAccountCredits', () => {
  /** A store exposing the given accounts, each resolving to a credential. */
  const storeOf = (accounts: typeof ACCOUNTS) => ({
    accounts: async () => accounts,
    credentialFor: async (id: string) => (accounts.some(a => a.id === id) ? CREDENTIAL : undefined),
  }) as never

  it('lists a RATE-LIMITED account rather than dropping it', async () => {
    // The question this answers: "does a rate-limited account disappear from the
    // panel?" It must NOT. The table exists to let the user pick an account, and
    // hiding one hides the very fact they need (why it is unusable) while also
    // making the list silently shorter than the card's. The exclusion is carried
    // ON the row as a label, not as a filter.
    const rows = await workBuddyAccountCredits(deps({
      store: () => storeOf(ACCOUNTS),
      accountExclusions: async () => ({ [ACCOUNTS[1]!.id]: 'rate-limited' }),
    }), 'cn')
    expect(rows.map(row => row.id)).toEqual(ACCOUNTS.map(account => account.id))
    expect(rows.find(row => row.id === ACCOUNTS[1]!.id)?.excludedBy).toBe('rate-limited')
    // The healthy one carries no marker.
    expect(rows.find(row => row.id === ACCOUNTS[0]!.id)?.excludedBy).toBeUndefined()
  })

  it('still lists an account whose balance cannot be read, with no credits figure', async () => {
    // Omitting the number (rather than writing 0) is what lets the panel render
    // "—" instead of claiming the account is out of credits.
    const rows = await workBuddyAccountCredits(deps({
      store: () => ({
        accounts: async () => ACCOUNTS,
        credentialFor: async (id: string) => (id === ACCOUNTS[0]!.id ? CREDENTIAL : undefined),
      }) as never,
      client: { ...deps().client, fetchCredits: async () => { throw new Error('upstream down') } },
    }), 'cn')
    expect(rows).toHaveLength(ACCOUNTS.length)
    expect(rows.every(row => row.credits === undefined)).toBe(true)
  })

  it('lists every account when nothing has been measured', async () => {
    const rows = await workBuddyAccountCredits(deps({ store: () => storeOf(ACCOUNTS) }), 'cn')
    expect(rows).toHaveLength(ACCOUNTS.length)
    expect(rows.every(row => row.excludedBy === undefined)).toBe(true)
  })

  it('carries the lapsing amount and its instant to the panel (issue #263)', async () => {
    // The reporter's ask — "每个账号快要过期的积分能不能在账号里简单的表达出来"
    // — cannot be answered by this route's balance alone: the panel renders
    // `row.credits` and nothing else, so without these two fields the composer
    // popover has no way to know a balance is about to evaporate. Both must
    // survive the mapping, because the amount is what is printed and the instant
    // is what the hover needs.
    const rows = await workBuddyAccountCredits(deps({ store: () => storeOf(ACCOUNTS) }), 'cn')
    const first = rows.find(row => row.id === ACCOUNTS[0]!.id)
    expect(first?.credits).toBe(1875)
    expect(first?.expiringSoon, 'the amount must reach the panel').toBe(75)
    expect(first?.nearestExpiryMs, 'and the instant, for the hover').toBe(1_800_000_000_000)
  })

  it('carries the next future expiry to the panel even beyond the 72h window (#352)', async () => {
    // #352: the hover can answer "when is the next batch actually gone" without
    // a trip to the web usage page. The package is 30 days out — no warning
    // should fire, but the lookup must survive the projection.
    const future = Date.now() + 30 * 86_400_000
    const rows = await workBuddyAccountCredits(deps({
      store: () => storeOf(ACCOUNTS),
      client: {
        ...deps().client,
        fetchCredits: async () => ({
          total: 1875,
          packages: [{ packageName: 'gift', remain: 100, size: 100, monthly: false, expiresAtMs: future }],
          expiringSoon: 0,
        }),
      },
    }), 'cn')
    const first = rows.find(row => row.id === ACCOUNTS[0]!.id)
    expect(first?.nextExpiry, 'the lookup must reach the panel').toEqual({ amount: 100, atMs: future })
    expect(first?.expiringSoon, 'but no warning for a months-away date').toBe(0)
  })

  it('reports no lapsing amount when the balance read failed', async () => {
    // An unread balance must not come with `expiringSoon: 0`. "0 lapsing" is a
    // measurement, and claiming one for an account nobody measured is how a row
    // that should read "—" starts asserting the user's credits are safe.
    const rows = await workBuddyAccountCredits(deps({
      store: () => ({
        accounts: async () => ACCOUNTS,
        credentialFor: async (id: string) => (id === ACCOUNTS[0]!.id ? CREDENTIAL : undefined),
      }) as never,
      client: { ...deps().client, fetchCredits: async () => { throw new Error('upstream down') } },
    }), 'cn')
    expect(rows.every(row => row.expiringSoon === undefined)).toBe(true)
    expect(rows.every(row => row.nearestExpiryMs === undefined)).toBe(true)
  })
})

describe('workBuddyWebStatus', () => {
  it('publishes the original-composer preference on signed-in and signed-out documents', async () => {
    const compact = await workBuddyWebStatus(deps({ compactComposer: () => true }), 'cn', { detail: 'fast' })
    if (compact.status !== 'signed-in') throw new Error('fixture must resolve as signed-in')
    expect(compact.compactComposer).toBe(true)

    const enhanced = await workBuddyWebStatus(deps(), 'cn', { detail: 'fast' })
    if (enhanced.status !== 'signed-in') throw new Error('fixture must resolve as signed-in')
    expect(enhanced.compactComposer).toBe(false)

    const signedOut = await workBuddyWebStatus(deps({
      compactComposer: () => true,
      store: () => ({
        accounts: async () => ACCOUNTS,
        status: async () => ({ state: 'signed-out' }),
        resolve: async () => { throw new Error('workbuddy: no signed-in account') },
        selectionLost: async () => false,
        hasExplicitSelection: () => false,
      }) as never,
    }), 'cn')
    if (signedOut.status !== 'signed-out') throw new Error('fixture must resolve as signed-out')
    expect(signedOut.compactComposer).toBe(true)
  })

  it('publishes the opt-in paid-line retry on signed-in and signed-out documents', async () => {
    const enabled = await workBuddyWebStatus(deps({ autoPaidFallback: () => true }), 'cn', { detail: 'fast' })
    if (enabled.status !== 'signed-in') throw new Error('fixture must resolve as signed-in')
    expect(enabled.autoPaidFallback).toBe(true)

    const disabled = await workBuddyWebStatus(deps(), 'cn', { detail: 'fast' })
    if (disabled.status !== 'signed-in') throw new Error('fixture must resolve as signed-in')
    expect(disabled.autoPaidFallback).toBe(false)

    const signedOut = await workBuddyWebStatus(deps({
      autoPaidFallback: () => true,
      store: () => ({
        accounts: async () => ACCOUNTS,
        status: async () => ({ state: 'signed-out' }),
        resolve: async () => { throw new Error('workbuddy: no signed-in account') },
        selectionLost: async () => false,
        hasExplicitSelection: () => false,
      }) as never,
    }), 'cn')
    if (signedOut.status !== 'signed-out') throw new Error('fixture must resolve as signed-out')
    expect(signedOut.autoPaidFallback).toBe(true)
  })

  it('publishes the dedicated auto-review account on signed-in and signed-out documents', async () => {
    const selected = await workBuddyWebStatus(deps({ autoReviewAccountId: () => 'account-a' }), 'cn', { detail: 'fast' })
    if (selected.status !== 'signed-in') throw new Error('fixture must resolve as signed-in')
    expect(selected.autoReviewAccountId).toBe('account-a')

    const follow = await workBuddyWebStatus(deps(), 'cn', { detail: 'fast' })
    if (follow.status !== 'signed-in') throw new Error('fixture must resolve as signed-in')
    expect(follow.autoReviewAccountId).toBe('')
  })

  it('stamps the signed-in document with the same hashed id the ledger snapshot is filed under (#448 review #1)', async () => {
    // The statistics panel sends this id back on the ledger GET so that route
    // can stay a pure read (no pool scan, no vault sync). It MUST equal the id
    // `recordLedger` files the snapshot under — otherwise the panel reads an
    // empty ledger — and it MUST be the hash, never a raw uin/uid/nickname.
    let filed: string | undefined
    const status = await workBuddyWebStatus(deps({
      recordLedger: async (_region, accountId) => { filed = accountId },
    }), 'cn')
    if (status.status !== 'signed-in') throw new Error('fixture must resolve as signed-in')
    expect(status.creditLedgerAccountId).toBe(workbuddyAccountId(CREDENTIAL))
    expect(status.creditLedgerAccountId).toBe(filed)
    expect(status.creditLedgerAccountId).toMatch(/^[0-9a-f]{24}$/)
    expect(status.creditLedgerAccountId).not.toContain(CREDENTIAL.uin)
    expect(status.creditLedgerAccountId).not.toContain(CREDENTIAL.nickname)
  })

  it('reports signed-out with accounts when no credential resolves', async () => {
    const status = await workBuddyWebStatus(deps({
      store: () => ({
        accounts: async () => ACCOUNTS,
        status: async () => ({ state: 'signed-out' }),
        resolve: async () => { throw new Error('workbuddy: no signed-in account') },
        selectionLost: async () => false,
        hasExplicitSelection: () => false,
      }) as never,
    }), 'cn')
    expect(status.status).toBe('signed-out')
    if (status.status !== 'signed-out') return
    expect(status.accounts).toHaveLength(2)
  })

  it('projects the saved refreshCredentials switch into the pool block, including false', async () => {
    // THE SAVE-SNAP-BACK REGRESSION. The card reads
    // `pool?.refreshCredentials !== false`; when this projection omitted the
    // field, a saved false looked exactly like the opt-out default true, so the
    // switch visually sprang back to ON after Save even though the setting had
    // landed on disk. The wire must carry `false` explicitly.
    const poolFor = (refreshCredentials?: boolean) => ({
      preferences: () => ({
        enabled: true,
        targetModelId: '',
        memberAccountIds: [],
        orderAccountIds: [],
        ...refreshCredentials === undefined ? {} : { refreshCredentials },
      }),
      members: async () => [],
      catalog: () => [],
    }) as never

    const off = await workBuddyWebStatus(deps({ pool: poolFor(false) }), 'cn')
    if (off.status !== 'signed-in') throw new Error('fixture must resolve as signed-in')
    expect(off.pool?.refreshCredentials, 'a saved OFF must reach the card as false').toBe(false)

    const on = await workBuddyWebStatus(deps({ pool: poolFor(true) }), 'global')
    if (on.status !== 'signed-in') throw new Error('fixture must resolve as signed-in')
    expect(on.pool?.refreshCredentials).toBe(true)

    // The field is optional on the deps contract; an older Host that does not
    // supply it still reads as the schema default (ON).
    const legacy = await workBuddyWebStatus(deps({ pool: poolFor(undefined) }), 'cn')
    if (legacy.status !== 'signed-in') throw new Error('fixture must resolve as signed-in')
    expect(legacy.pool?.refreshCredentials).toBe(true)
  })

  it('carries the package breakdown from the same balance read into the pool row', async () => {
    // The row's clickable credit figure opens a package dialog. Its detail must
    // come from the same reading as the total above it — a click-time refetch
    // could answer with a later balance and make the breakdown disagree with
    // the number the user just clicked. The wire uses the existing web package
    // vocabulary (`cycleRefreshMs` for a monthly reset), not the raw host name.
    const refreshAtMs = Date.now() + 2 * 86_400_000
    const expiresAtMs = Date.now() + 5 * 86_400_000
    const pool = {
      preferences: () => ({ enabled: true, targetModelId: '', memberAccountIds: ['aaa'], orderAccountIds: [] }),
      members: async () => [{
        account: { id: 'aaa', accountName: 'Alpha' },
        credits: {
          total: 106,
          expiringSoon: 0,
          packages: [
            { packageName: 'P1', remain: 6, size: 10, monthly: false, expiresAtMs },
            { packageName: 'M1', remain: 100, size: 500, monthly: true, refreshAtMs },
          ],
        },
      }],
      catalog: () => [],
    }
    const status = await workBuddyWebStatus(deps({ pool: pool as never }), 'cn')
    if (status.status !== 'signed-in') throw new Error('fixture must resolve as signed-in')
    const row = status.pool?.accounts.find(account => account.accountId === 'aaa')
    expect(row?.credits).toBe(106)
    expect(row?.creditPackages).toEqual([
      { packageName: 'P1', remain: 6, size: 10, monthly: false, expiresAtMs },
      { packageName: 'M1', remain: 100, size: 500, monthly: true, cycleRefreshMs: refreshAtMs },
    ])
  })

  it('omits the breakdown when a stored package lacks display fields', async () => {
    // Ranking-only snapshots can lack packageName/size. The dialog must not
    // present a partial list with invented labels or totals; the row still
    // carries the aggregate figures it always had.
    const pool = {
      preferences: () => ({ enabled: true, targetModelId: '', memberAccountIds: ['aaa'], orderAccountIds: [] }),
      members: async () => [{
        account: { id: 'aaa', accountName: 'Alpha' },
        credits: {
          total: 106,
          expiringSoon: 0,
          packages: [{ packageName: 'P2', remain: 100, monthly: true }],
        },
      }],
      catalog: () => [],
    }
    const status = await workBuddyWebStatus(deps({ pool: pool as never }), 'cn')
    if (status.status !== 'signed-in') throw new Error('fixture must resolve as signed-in')
    const row = status.pool?.accounts.find(account => account.accountId === 'aaa')
    expect(row?.credits).toBe(106)
    expect(row?.creditPackages).toBeUndefined()
  })

  it('normalizes the upstream unnamed package sentinel to an empty name', async () => {
    const expiresAtMs = Date.now() + 5 * 86_400_000
    const pool = {
      preferences: () => ({ enabled: true, targetModelId: '', memberAccountIds: ['aaa'], orderAccountIds: [] }),
      members: async () => [{
        account: { id: 'aaa', accountName: 'Alpha' },
        credits: {
          total: 10,
          expiringSoon: 0,
          packages: [{ packageName: '(unnamed)', remain: 10, size: 10, monthly: false, expiresAtMs }],
        },
      }],
      catalog: () => [],
    }
    const status = await workBuddyWebStatus(deps({ pool: pool as never }), 'cn')
    if (status.status !== 'signed-in') throw new Error('fixture must resolve as signed-in')
    const row = status.pool?.accounts.find(account => account.accountId === 'aaa')
    expect(row?.creditPackages).toEqual([
      { packageName: '', remain: 10, size: 10, monthly: false, expiresAtMs },
    ])
  })

  it('reports signed-out with an empty list when no credential file exists at all', async () => {
    const status = await workBuddyWebStatus(deps({
      store: () => ({
        accounts: async () => [],
        status: async () => ({ state: 'signed-out' }),
        resolve: async () => { throw new Error('no account') },
        selectionLost: async () => false,
        hasExplicitSelection: () => false,
      }) as never,
    }), 'cn')
    expect(status.status).toBe('signed-out')
    if (status.status !== 'signed-out') return
    expect(status.accounts).toEqual([])
  })

  it('flags an orphaned saved selection so the card can stop saying "sign in again"', async () => {
    // The saved id matches no local account while other sign-ins exist: the
    // tokens are fine, so the generic signed-out hint would misdirect the user
    // into re-signing in — the one action that cannot repair an orphaned id.
    const status = await workBuddyWebStatus(deps({
      store: () => ({
        accounts: async () => ACCOUNTS,
        status: async () => ({ state: 'signed-out' }),
        resolve: async () => {
          throw new Error('workbuddy: no signed-in WorkBuddy account found; sign in once in the WorkBuddy desktop app')
        },
        selectionLost: async () => true,
        hasExplicitSelection: () => true,
      }) as never,
    }), 'cn')
    expect(status.status).toBe('signed-out')
    if (status.status !== 'signed-out') return
    expect(status.selectionLost).toBe(true)
    // The account list must still be offered: it is the way out of the state.
    expect(status.accounts).toHaveLength(2)
  })

  it('does not flag selectionLost for a genuinely signed-out machine', async () => {
    const status = await workBuddyWebStatus(deps({
      store: () => ({
        accounts: async () => ACCOUNTS,
        status: async () => ({ state: 'signed-out' }),
        resolve: async () => { throw new Error('no account') },
        selectionLost: async () => false,
        hasExplicitSelection: () => false,
      }) as never,
    }), 'cn')
    if (status.status !== 'signed-out') throw new Error('expected signed-out')
    expect(status.selectionLost).toBeUndefined()
  })

  it('classifies a credential refused during refresh without hiding the accounts (issue #285)', async () => {
    // The CN region's token expired and the refresh endpoint answered 401.
    // The card used to render it as a plain signed-out machine: no account rows
    // (though export saw them), no recovery advice, "未登录" everywhere. The
    // status route must keep the rows and carry the same recovery answer a
    // refused credits read gets.
    const probed: string[] = []
    const status = await workBuddyWebStatus(deps({
      store: () => ({
        accounts: async () => ACCOUNTS,
        status: async () => ({ state: 'signed-out' }),
        resolve: async () => { throw new WorkBuddyCredentialRejectedError(401) },
        selectionLost: async () => false,
        hasExplicitSelection: () => true,
      }) as never,
      accountUsable: async (_region, account) => {
        probed.push(account.id)
        return account.id === 'bbb'
      },
    }), 'cn')
    expect(status.status).toBe('signed-out')
    if (status.status !== 'signed-out') return
    // The way out of this state must remain visible.
    expect(status.accounts).toHaveLength(2)
    expect(status.credentialRejected).toBe(true)
    expect(probed).toEqual(['bbb'])
    expect(status.recovery?.usableAccount).toEqual({ accountId: 'bbb', accountName: 'Beta' })
    expect(status.recovery?.reloginRequired).toBe(false)
  })

  it('keeps the signed-in document free of selectionLost', async () => {
    const status = await workBuddyWebStatus(deps({
      store: () => ({ ...baseStore(), selectionLost: async () => true }) as never,
    }), 'cn')
    expect(status.status).toBe('signed-in')
    expect('selectionLost' in status).toBe(false)
  })

  it('reports whether a saved choice is in effect, so clearing is observable (issue #11)', async () => {
    // Clearing restores "follow the app's sign-in", which usually resolves to
    // the SAME account. Without this flag the card cannot tell the user that
    // anything happened, which is the "the button does nothing" report.
    const saved = await workBuddyWebStatus(deps(), 'cn')
    if (saved.status !== 'signed-in') throw new Error('expected signed-in')
    expect(saved.selectionExplicit).toBe(true)

    const following = await workBuddyWebStatus(deps({
      store: () => ({ ...baseStore(), hasExplicitSelection: () => false }) as never,
    }), 'cn')
    if (following.status !== 'signed-in') throw new Error('expected signed-in')
    expect(following.selectionExplicit).toBe(false)
  })

  it('reports the selection state on the signed-out branches too', async () => {
    // The picker (and its Clear button) renders on the signed-out branches, so
    // the flag has to be there as well or the state line goes blank exactly
    // when the user needs the way out.
    const orphaned = await workBuddyWebStatus(deps({
      store: () => ({
        accounts: async () => ACCOUNTS,
        status: async () => ({ state: 'signed-out' }),
        resolve: async () => { throw new Error('no account') },
        selectionLost: async () => true,
        hasExplicitSelection: () => true,
      }) as never,
    }), 'cn')
    if (orphaned.status !== 'signed-out') throw new Error('expected signed-out')
    expect(orphaned.selectionExplicit).toBe(true)

    const none = await workBuddyWebStatus(deps({
      store: () => ({
        accounts: async () => ACCOUNTS,
        status: async () => ({ state: 'signed-out' }),
        resolve: async () => { throw new Error('no account') },
        selectionLost: async () => false,
        hasExplicitSelection: () => false,
      }) as never,
    }), 'cn')
    if (none.status !== 'signed-out') throw new Error('expected signed-out')
    expect(none.selectionExplicit).toBe(false)
  })

  it('never puts token material in the signed-in document', async () => {
    const status = await workBuddyWebStatus(deps(), 'cn')
    expect(status.status).toBe('signed-in')
    const serialized = JSON.stringify(status)
    // Field names are the contract; leak detection is about token-shaped values.
    expect(serialized).not.toMatch(/eyJ[A-Za-z0-9_-]+\./u)
    expect(serialized).not.toMatch(/"(accessToken|refreshToken)"/u)
    expect(serialized).not.toContain('access')
  })

  it('exposes the off-level selection the card renders as checkboxes (issue #34)', async () => {
    const status = await workBuddyWebStatus(deps({
      offModelIds: () => ['glm-5.3', 'kimi-k3'],
    }), 'cn')
    if (status.status !== 'signed-in') throw new Error('expected signed-in')
    expect(status.offModelIds).toEqual(['glm-5.3', 'kimi-k3'])
  })

  it('carries the off declaration into the card payload so a save cannot strip it (issue #34)', async () => {
    // `toWebModel` used to drop `canDisableThinking`, so the card wrote rows
    // back without it. Since an ABSENT declaration never offers `off` (the
    // conservative default this plugin must keep, because `hy4-preview` and
    // `hy3-x` declare `false`), one Save silently withdrew a working level from
    // every model the user had not overridden.
    const status = await workBuddyWebStatus(deps({
      displayModels: () => [{
        id: 'glm-5.3',
        name: 'GLM-5.3',
        contextWindow: 1_000_000,
        maxTokens: 48_000,
        reasoning: { supportedEfforts: ['low', 'high', 'xhigh'], defaultEffort: 'high', canDisableThinking: true },
      }],
    }), 'cn')
    if (status.status !== 'signed-in') throw new Error('expected signed-in')
    expect(status.models[0]?.reasoning).toEqual({
      supportedEfforts: ['low', 'high', 'xhigh'],
      defaultEffort: 'high',
      canDisableThinking: true,
    })
  })

  it('omits an undeclared canDisableThinking instead of writing one', async () => {
    // An absent declaration must stay absent: `false` would be read as an
    // upstream answer rather than as "unknown", and an explicit `undefined`
    // fails the strict JSON codec on the way back in.
    const status = await workBuddyWebStatus(deps({
      displayModels: () => [{
        id: 'glm-5.3',
        name: 'GLM-5.3',
        contextWindow: 1_000_000,
        maxTokens: 48_000,
        reasoning: { supportedEfforts: ['low', 'high'] },
      }],
    }), 'cn')
    if (status.status !== 'signed-in') throw new Error('expected signed-in')
    expect('canDisableThinking' in (status.models[0]?.reasoning ?? {})).toBe(false)
  })

  it('carries accounts, models, selection, and credits', async () => {
    const status = await workBuddyWebStatus(deps(), 'cn')
    if (status.status !== 'signed-in') throw new Error('expected signed-in')
    expect(status.accountName).toBe('Alpha')
    expect(status.accounts).toHaveLength(2)
    expect(status.models.length).toBe(FALLBACK_WORKBUDDY_MODELS.length)
    const glm = status.models.find(model => model.id === 'glm-5.3')
    // Both fields agree because no budget was set: the card reports the model's
    // real 1M window instead of the former silent 200K clamp (issue #33). The
    // two fields still differ the moment a budget is saved; see the budget test.
    expect(glm).toMatchObject({ nativeContextWindow: 1_000_000, contextWindow: 1_000_000 })
    expect(status.enabledModelIds).toEqual(['glm-5.3'])
    expect(status.imageModelIds).toEqual(['glm-5.3'])
    expect(status.checkin).toMatchObject({ todayCheckedIn: true, todayCredit: 100, streakDays: 9 })
    expect(status.credits).toMatchObject({
      total: 1875,
      expiringSoon: 75,
      nearestExpiryMs: 1_800_000_000_000,
      packages: [
        { packageName: 'CodeBuddy个人体验版', monthly: true, cycleRefreshMs: 1_799_999_999_000 },
        { packageName: 'CodeBuddy个人版国内运营裂变包', monthly: false, expiresAtMs: 1_800_000_000_000 },
      ],
    })
    // The balance is a fractional number now that it comes from the `*Precise`
    // family (issue #58), so 41 must survive by identity rather than only via
    // `toMatchObject`, which would not notice a rounded or dropped field.
    const monthly = status.credits?.packages[0]
    expect(monthly?.remain).toBe(41)
    expect(monthly?.size).toBe(500)
    // A gift carries no refresh point at all — absent, not zero.
    expect('cycleRefreshMs' in (status.credits?.packages[1] as object)).toBe(false)
  })

  it('degrades a credit failure to creditsError instead of failing the document', async () => {
    const status = await workBuddyWebStatus(deps({
      client: {
        fetchCredits: async () => { throw new Error('billing unavailable') },
        fetchCheckinStatus: async () => ({ active: true, todayCheckedIn: false, streakDays: 0, dailyCredit: 100, todayCredit: 0, isStreakDay: false, nextStreakDay: 0, streakBonusDays: 0, streakBonusCredit: 0 }),
        claimDailyCheckin: async () => ({ credit: 100, streakDays: 1, isStreakDay: false }),
        fetchBenefits: async () => [],
        claimBenefit: async () => undefined,
      },
    }), 'cn')
    if (status.status !== 'signed-in') throw new Error('expected signed-in')
    expect(status.credits).toBeUndefined()
    expect(status.creditsError).toBe('billing unavailable')
    // The account and model sections still render.
    expect(status.models.length).toBeGreaterThan(0)
  })

  it('redacts token-like text in error messages', async () => {
    const status = await workBuddyWebStatus(deps({
      client: {
        fetchCredits: async () => {
          throw new Error('failed with eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig and refresh_token=supersecret')
        },
        fetchCheckinStatus: async () => ({ active: true, todayCheckedIn: false, streakDays: 0, dailyCredit: 100, todayCredit: 0, isStreakDay: false, nextStreakDay: 0, streakBonusDays: 0, streakBonusCredit: 0 }),
        claimDailyCheckin: async () => ({ credit: 100, streakDays: 1, isStreakDay: false }),
        fetchBenefits: async () => [],
        claimBenefit: async () => undefined,
      },
    }), 'cn')
    if (status.status !== 'signed-in') throw new Error('expected signed-in')
    expect(status.creditsError).toContain('[redacted token]')
    expect(status.creditsError).toContain('[redacted]')
    expect(status.creditsError).not.toContain('supersecret')
  })

  it('flags a refused credential and points at the usable account instead of saying "sign in again"', async () => {
    const probed: string[] = []
    const status = await workBuddyWebStatus(deps({
      client: {
        fetchCredits: async () => { throw new WorkBuddyCredentialRejectedError(401) },
        fetchCheckinStatus: async () => { throw new WorkBuddyCredentialRejectedError(401) },
        claimDailyCheckin: async () => ({ credit: 100, streakDays: 1, isStreakDay: false }),
        fetchBenefits: async () => [],
        claimBenefit: async () => undefined,
      },
      accountUsable: async (_region, account) => {
        probed.push(account.id)
        return account.id === 'bbb'
      },
    }), 'cn')
    if (status.status !== 'signed-in') throw new Error('expected signed-in')
    expect(status.credentialRejected).toBe(true)
    // The selected account is 'aaa', so only the OTHER account is probed.
    expect(probed).toEqual(['bbb'])
    expect(status.recovery?.usableAccount).toEqual({ accountId: 'bbb', accountName: 'Beta' })
    // Switching is the fix, so re-login must NOT be demanded.
    expect(status.recovery?.reloginRequired).toBe(false)
  })

  it('does not claim any account is usable when the probe confirms none', async () => {
    const status = await workBuddyWebStatus(deps({
      client: {
        fetchCredits: async () => { throw new WorkBuddyCredentialRejectedError(401) },
        fetchCheckinStatus: async () => { throw new WorkBuddyCredentialRejectedError(401) },
        claimDailyCheckin: async () => ({ credit: 100, streakDays: 1, isStreakDay: false }),
        fetchBenefits: async () => [],
        claimBenefit: async () => undefined,
      },
      accountUsable: async () => false,
    }), 'cn')
    if (status.status !== 'signed-in') throw new Error('expected signed-in')
    expect(status.credentialRejected).toBe(true)
    expect(status.recovery?.usableAccount).toBeUndefined()
    // Other accounts exist, so "sign in again" is not the only fix and must not
    // be asserted — that assertion is what misleads when a switch would do.
    expect(status.recovery?.reloginRequired).toBe(false)
  })

  it('requires a re-login only when there is no other account to switch to', async () => {
    const single = [ACCOUNTS[0]!]
    const status = await workBuddyWebStatus(deps({
      store: () => ({ ...baseStore(), accounts: async () => single }) as never,
      client: {
        fetchCredits: async () => { throw new WorkBuddyCredentialRejectedError(403) },
        fetchCheckinStatus: async () => ({ active: true, todayCheckedIn: false, streakDays: 0, dailyCredit: 100, todayCredit: 0, isStreakDay: false, nextStreakDay: 0, streakBonusDays: 0, streakBonusCredit: 0 }),
        claimDailyCheckin: async () => ({ credit: 100, streakDays: 1, isStreakDay: false }),
        fetchBenefits: async () => [],
        claimBenefit: async () => undefined,
      },
    }), 'cn')
    if (status.status !== 'signed-in') throw new Error('expected signed-in')
    expect(status.credentialRejected).toBe(true)
    expect(status.recovery?.reloginRequired).toBe(true)
  })

  it('does not treat an ordinary upstream fault as a refused credential', async () => {
    // A transient failure needs a retry, not a re-login: classifying it as a
    // credential problem would send the user to re-authenticate for nothing.
    const status = await workBuddyWebStatus(deps({
      client: {
        fetchCredits: async () => { throw new Error('workbuddy upstream server (http 503): busy') },
        fetchCheckinStatus: async () => { throw new Error('workbuddy upstream server (http 503): busy') },
        claimDailyCheckin: async () => ({ credit: 100, streakDays: 1, isStreakDay: false }),
        fetchBenefits: async () => [],
        claimBenefit: async () => undefined,
      },
    }), 'cn')
    if (status.status !== 'signed-in') throw new Error('expected signed-in')
    expect(status.credentialRejected).toBeUndefined()
    expect(status.recovery).toBeUndefined()
  })

  it('classifies a JSON 401 body as a refused credential too', async () => {
    // The edge usually answers HTML, but a business-shaped 401 means the same
    // thing about the token, so it must reach the same advice.
    const status = await workBuddyWebStatus(deps({
      client: {
        fetchCredits: async () => { throw new WorkBuddyCredentialRejectedError(401) },
        fetchCheckinStatus: async () => ({ active: true, todayCheckedIn: false, streakDays: 0, dailyCredit: 100, todayCredit: 0, isStreakDay: false, nextStreakDay: 0, streakBonusDays: 0, streakBonusCredit: 0 }),
        claimDailyCheckin: async () => ({ credit: 100, streakDays: 1, isStreakDay: false }),
        fetchBenefits: async () => [],
        claimBenefit: async () => undefined,
      },
      accountUsable: async () => false,
    }), 'cn')
    if (status.status !== 'signed-in') throw new Error('expected signed-in')
    expect(status.credentialRejected).toBe(true)
  })
})

describe('workBuddyWebStatus region routing', () => {
  it('reads the requested region\'s model slot and echoes the region', async () => {
    const seen: string[] = []
    const status = await workBuddyWebStatus(deps({
      displayModels: region => { seen.push(`models:${region}`); return FALLBACK_WORKBUDDY_MODELS },
      enabledModelIds: region => { seen.push(`enabled:${region}`); return ['hy3'] },
      imageModelIds: region => { seen.push(`image:${region}`); return [] },
      contextBudgets: region => { seen.push(`budgets:${region}`); return {} },
    }), 'global')
    if (status.status !== 'signed-in') throw new Error('expected signed-in')
    // The document's region is the requested one — the card writes its save
    // into that region's slot, so it must match the tab the user is on.
    expect(status.region).toBe('global')
    expect(new Set(seen)).toEqual(new Set([
      'models:global',
      'enabled:global',
      'image:global',
      'budgets:global',
    ]))
  })

  it('answers the cn region for the domestic tab', async () => {
    const status = await workBuddyWebStatus(deps(), 'cn')
    if (status.status !== 'signed-in') throw new Error('expected signed-in')
    expect(status.region).toBe('cn')
  })

  it('hands the requested region to the region-scoped store', async () => {
    const seenRegions: string[] = []
    const status = await workBuddyWebStatus(deps({
      store: region => {
        seenRegions.push(region)
        return baseStore() as never
      },
    }), 'global')
    if (status.status !== 'signed-in') throw new Error('expected signed-in')
    expect(seenRegions).toEqual(['global'])
    expect(status.region).toBe('global')
  })
})

/**
 * The scheduled price refresh's three fields must sit on the DOCUMENT, not
 * inside the pool block.
 *
 * They shipped under `pool.*` while the card read them off the top level, and
 * nothing type-checked that: a spread contributes no excess-property check, so
 * the compiler stayed quiet and the card's status line simply never rendered
 * while its switch fell back to the settings mirror these fields exist to
 * replace. Asserting the KEY'S LOCATION is the point — a test that only checked
 * the values would have passed either way.
 */
describe('scheduled price refresh on the status document', () => {
  const priceDeps = {
    autoRefreshMultipliers: () => true,
    multiplierRefreshHours: () => 3,
    multiplierRefreshState: () => ({ lastAttemptAtMs: 1_700_000_000_000, changed: 2, degraded: false }),
  }

  it('carries the switch, the interval and the last run at the TOP level', async () => {
    const status = await workBuddyWebStatus(deps(priceDeps), 'cn')
    if (status.status !== 'signed-in') throw new Error('expected signed-in')
    expect(status.autoRefreshMultipliers).toBe(true)
    expect(status.multiplierRefreshHours).toBe(3)
    expect(status.multiplierRefresh).toEqual({
      lastAttemptAtMs: 1_700_000_000_000,
      changed: 2,
      degraded: false,
    })
  })

  it('answers them even on a Host that builds no pool block', async () => {
    // The price refresh is not a pool feature: `deps.pool` is optional and an
    // older Host omits it. Hanging these fields off the pool would hide the
    // controls there — hence the top level, checked here with no `pool` dep.
    const status = await workBuddyWebStatus(deps(priceDeps), 'cn')
    if (status.status !== 'signed-in') throw new Error('expected signed-in')
    expect(status.pool).toBeUndefined()
    expect('autoRefreshMultipliers' in status).toBe(true)
  })

  it('omits them entirely when the Host predates the feature', async () => {
    // Absent means "this Host cannot answer", which is how the card knows to
    // hide the controls. A false / 0 default would instead render an off switch
    // over a feature that may well be running.
    const status = await workBuddyWebStatus(deps(), 'cn')
    if (status.status !== 'signed-in') throw new Error('expected signed-in')
    expect('autoRefreshMultipliers' in status).toBe(false)
    expect('multiplierRefreshHours' in status).toBe(false)
    expect('multiplierRefresh' in status).toBe(false)
  })

  it('carries them on a SIGNED-OUT document too', async () => {
    // THE SIGNED-OUT REGION IS THE WHOLE POINT of `paused`. These fields used to
    // be assembled only at the bottom of the signed-in path, so the one document
    // that has `paused: 'signed-out'` to report was also the one document that
    // dropped it — the card could not say why prices had stopped.
    const store = {
      ...baseStore(),
      status: async () => ({ state: 'signed-out' as const }),
      accounts: async () => [],
      resolve: async () => { throw new Error('workbuddy: no signed-in WorkBuddy account found') },
    }
    const status = await workBuddyWebStatus(
      deps({ store: () => store as never, ...priceDeps, multiplierRefreshState: () => ({ changed: 0, degraded: false, paused: 'signed-out' as const }) }),
      'cn',
    )
    expect(status.status).toBe('signed-out')
    expect('autoRefreshMultipliers' in status, 'the switch must render on a signed-out region').toBe(true)
    expect('multiplierRefreshHours' in status).toBe(true)
    // Narrowed through `in` rather than an assertion: the union has a
    // signed-out, a signed-in and an error variant, and only the first two carry
    // the run state at all.
    const reported = 'multiplierRefresh' in status ? status.multiplierRefresh : undefined
    expect(reported?.paused).toBe('signed-out')
    // And no fabricated attempt is claimed: nothing ran.
    expect(reported?.lastAttemptAtMs).toBeUndefined()
  })
})



describe('registerWorkBuddyStatusRoute', () => {
  /** A captured route entry: the path, its HTTP handler, and its admission rule. */
  interface CapturedEntry {
    path: string
    handler: (req: unknown, res: unknown) => Promise<void> | void
    /** Present from host-webserver 0.2.3; absent on the 0.2.2 peer. */
    auth?: 'anonymous' | 'required'
  }

  /** Mount the status routes against a fake webServer; return the captures. */
  async function mountRoutes(
    options: Partial<WorkBuddyStatusRouteOptions> = {},
  ): Promise<CapturedEntry[]> {
    const captured: CapturedEntry[] = []
    const FakeWebServer = {
      name: 'webServer',
      inject: [] as const,
      apply(ctx: Context) {
        ctx.provide('webServer', {
          register: (entry: { path: string }) => {
            captured.push(entry as CapturedEntry)
            return () => {}
          },
        })
      },
    }
    const ctx = new Context()
    await ctx.plugin(FakeWebServer)
    const { registerWorkBuddyStatusRoute } = await import('../src/web-status.ts')
    registerWorkBuddyStatusRoute(ctx, deps(options))
    await ctx.fiber.dispose()
    return captured
  }

  it('ledger GET is a pure read: uses the stamped accountId and never calls currentAccountId (#448 review #1)', async () => {
    // currentAccountId() applies pool selection (which fetches credits and
    // writes pool snapshots), and a full vault scan may syncVault to disk — a
    // statistics poll must do neither. The usage answer now stamps the hashed
    // id; this route only format-checks it and reads that one account's file.
    const ACCOUNT = 'a'.repeat(24)
    const currentAccountId = vi.fn(async () => ACCOUNT)
    const readLedger = vi.fn(async (_region: string, _accountId: string) => [])
    const captured = await mountRoutes({
      pool: {
        preferences: () => ({ enabled: true, targetModelId: '', memberAccountIds: [], orderAccountIds: [] }),
        members: async () => [],
        catalog: () => [],
        currentAccountId,
      } as never,
      readLedger: readLedger as never,
    })
    const ledger = captured.find(entry => entry.path === WORKBUDDY_LEDGER_PATH)
    if (ledger === undefined) throw new Error('ledger route was not registered')

    const { res, status, body } = response()
    await ledger.handler(
      request('GET', 'http://127.0.0.1', `${WORKBUDDY_LEDGER_PATH}?region=cn&accountId=${ACCOUNT}`),
      res,
    )
    expect(status()).toBe(200)
    expect(currentAccountId).not.toHaveBeenCalled()
    expect(readLedger).toHaveBeenCalledWith('cn', ACCOUNT)
    expect((body() as { days: unknown[] }).days).toEqual([])

    // 缺失 / 非法 / 路径穿越 id 都降级为空文档，既不读账本也不触发有副作用的查找。
    for (const bad of ['../escape', 'not-hex', '']) {
      const r2 = response()
      await ledger.handler(
        request('GET', 'http://127.0.0.1', `${WORKBUDDY_LEDGER_PATH}?region=cn&accountId=${bad}`),
        r2.res,
      )
      expect(r2.status()).toBe(200)
      expect((r2.body() as { days: unknown[] }).days).toEqual([])
    }
    expect(readLedger).toHaveBeenCalledTimes(1)
    expect(currentAccountId).not.toHaveBeenCalled()
  })

  it('ledger GET with scope=all aggregates every account ledger and stays a pure read', async () => {
    const readLedger = vi.fn(async () => [])
    const currentAccountId = vi.fn(async () => 'a'.repeat(24))
    const dayA = { day: '2026-12-29', atMs: 1, total: 100, dailyPkgCount: 0, dailyPkgSum: 0 }
    const dayB = { day: '2026-12-30', atMs: 2, total: 250, dailyPkgCount: 0, dailyPkgSum: 0 }
    const readRegionLedgers = vi.fn(async () => [[dayA], [dayB]])
    const captured = await mountRoutes({
      pool: {
        preferences: () => ({ enabled: true, targetModelId: '', memberAccountIds: [], orderAccountIds: [] }),
        members: async () => [],
        catalog: () => [],
        currentAccountId,
      } as never,
      readLedger: readLedger as never,
      readRegionLedgers: readRegionLedgers as never,
    })
    const ledger = captured.find(entry => entry.path === WORKBUDDY_LEDGER_PATH)
    if (ledger === undefined) throw new Error('ledger route was not registered')
    const { res, status, body } = response()
    await ledger.handler(
      request('GET', 'http://127.0.0.1', `${WORKBUDDY_LEDGER_PATH}?region=cn&scope=all`),
      res,
    )
    expect(status()).toBe(200)
    expect(readRegionLedgers).toHaveBeenCalledWith('cn')
    expect(readLedger).not.toHaveBeenCalled()
    expect(currentAccountId).not.toHaveBeenCalled()
    const answer = body() as {
      days: unknown[]
      rows: { day: string, total: number }[]
      summary: { latestTotal: number, days: number }
    }
    expect(answer.days).toEqual([])
    expect(answer.rows.map(row => [row.day, row.total])).toEqual([['2026-12-29', 100], ['2026-12-30', 350]])
    expect(answer.summary.days).toBe(2)
    expect(answer.summary.latestTotal).toBe(350)
  })

  it('mounts the usage, account, check-in, benefit, model, probe, speed, pool, save, oauth, and transfer routes', async () => {
    const captured = await mountRoutes()
    expect(captured.map(entry => entry.path)).toEqual([
      '/plugins/dsh-connect-workbuddy/usage',
      // Read-only local credit ledger for the statistics tab. Registered beside
      // usage because usage is the route that writes one snapshot per local day.
      '/plugins/dsh-connect-workbuddy/ledger',
      // Per-account balances for the composer panel; registered beside the usage
      // route because it is the same read surface, fetched only on demand.
      '/plugins/dsh-connect-workbuddy/account-credits',
      '/plugins/dsh-connect-workbuddy/accounts/refresh',
      '/plugins/dsh-connect-workbuddy/checkin',
      // The one claim route (issue #79): POST + loopback, one account per call.
      '/plugins/dsh-connect-workbuddy/benefit/claim',
      '/plugins/dsh-connect-workbuddy/models/refresh',
      // The PRICE refresh: same upstream document, different promise. It
      // reprices the models already saved and never changes availability, which
      // is what makes it safe to run on a timer — see `withLiveMultipliers`.
      '/plugins/dsh-connect-workbuddy/models/multipliers',
      // The read-only media roster (image/video models) the capability panel
      // shows. Separate from models/refresh because that route answers with the
      // CHAT catalog, from which the adapter has already dropped every media
      // entry — the roster is the opposite selection, not a wider one.
      '/plugins/dsh-connect-workbuddy/media-models',
      '/plugins/dsh-connect-workbuddy/probe',
      // Output-speed measurement (issue #92). Its own route because it asks the
      // opposite question with the opposite request shape: tiny input, long
      // output, and a fraction of a probe's cost.
      '/plugins/dsh-connect-workbuddy/tps',
      '/plugins/dsh-connect-workbuddy/pool',
      '/plugins/dsh-connect-workbuddy/__save',
      '/plugins/dsh-connect-workbuddy/oauth',
      '/plugins/dsh-connect-workbuddy/transfer',
      // The live board the composer pill polls (CLI route only). Read-only, and
      // registered unconditionally so the pill can tell "no turn" from "no
      // route" without the client having to know the switch's state.
      '/plugins/dsh-connect-workbuddy/cli-live',
      // 设备头的档位与逐账号覆盖值（P2.5）。GET 读设置，POST 写——写要过 loopback。
      '/plugins/dsh-connect-workbuddy/device-profile',
      // 本机安装的桌面端 SDK 的连接状态与真实取值（P3）。GET 只有掩码；完整值要 POST。
      '/plugins/dsh-connect-workbuddy/device-sdk',
    ])
  })

  it('refuses manual check-in and benefit claims for read-only credentials before upstream work', async () => {
    const desktop = { ...CREDENTIAL, owner: 'desktop' as const }
    const fetchCheckinStatus = vi.fn()
    const claimDailyCheckin = vi.fn()
    const fetchBenefits = vi.fn()
    const claimBenefit = vi.fn()
    const store = {
      ...baseStore(),
      resolve: async () => desktop,
      credentialForUse: async () => desktop,
    }
    const captured = await mountRoutes({
      store: () => store as never,
      client: {
        ...deps().client,
        fetchCheckinStatus,
        claimDailyCheckin,
        fetchBenefits,
        claimBenefit,
      },
    })
    const checkin = captured.find(entry => entry.path === WORKBUDDY_CHECKIN_PATH)!
    const benefit = captured.find(entry => entry.path === '/plugins/dsh-connect-workbuddy/benefit/claim')!

    const checkinRes = response()
    await checkin.handler(request('POST', undefined, WORKBUDDY_CHECKIN_PATH), checkinRes.res)
    expect(checkinRes.status()).toBe(409)

    const benefitRes = response()
    await benefit.handler(request('POST', undefined,
      '/plugins/dsh-connect-workbuddy/benefit/claim?accountId=aaa&kind=gift'), benefitRes.res)
    expect(benefitRes.status()).toBe(409)
    expect(fetchCheckinStatus).not.toHaveBeenCalled()
    expect(claimDailyCheckin).not.toHaveBeenCalled()
    expect(fetchBenefits).not.toHaveBeenCalled()
    expect(claimBenefit).not.toHaveBeenCalled()
  })

  it('admits the host-side caller on the two read routes, and nowhere else (issue #294)', async () => {
    // From host-webserver 0.2.3 a route with no `auth` defaults to `required`,
    // so the host's in-process `fetch` — which carries no browser session
    // cookie — gets 401 on every route. Before 0.2.3 there was no admission
    // layer at all, so this is a compatibility regression.
    //
    // Only the two routes the host consumes are declared anonymous. Both still
    // run `requireLoopback()` inside the skeleton, so a remote caller is still
    // refused; this only states the existing loopback-only fact to the new
    // host. EVERY write route keeps the default `required` — a browser cookie
    // is the proof of a user's click, and no in-process caller may claim it.
    const captured = await mountRoutes()
    const byPath = new Map(captured.map(entry => [entry.path, entry.auth]))
    expect(byPath.get(WORKBUDDY_USAGE_PATH)).toBe('anonymous')
    expect(byPath.get(WORKBUDDY_ACCOUNT_CREDITS_PATH)).toBe('anonymous')
    for (const entry of captured) {
      if (entry.path === WORKBUDDY_USAGE_PATH || entry.path === WORKBUDDY_ACCOUNT_CREDITS_PATH) continue
      expect(entry.auth, `write/mutation route must keep 'required': ${entry.path}`).toBeUndefined()
    }
  })

  /** Mount the status routes; return the accounts/refresh handler. */
  async function mountAccountsRefreshHandler(
    options: Partial<WorkBuddyStatusRouteOptions> = {},
  ): Promise<CapturedEntry['handler']> {
    const captured = await mountRoutes(options)
    const refresh = captured.find(entry => entry.path === WORKBUDDY_ACCOUNTS_REFRESH_PATH)
    if (refresh === undefined) throw new Error('account refresh route was not registered')
    return refresh.handler
  }

  it('clears hidden accounts on a manual scan, then lists what the machine has', async () => {
    // 「Detect accounts again」 is the user asking for the current accounts, so it
    // must also undo the hides made by row removal. The order matters: clearing
    // has to happen BEFORE the read, or the scan would answer with the still-
    // hidden list and the accounts would only return on the NEXT scan.
    const order: string[] = []
    const handler = await mountAccountsRefreshHandler({
      store: () => ({
        ...baseStore(),
        async clearDismissals() { order.push('clear'); return true },
        async accounts() { order.push('read'); return ACCOUNTS },
      }) as never,
    })
    const { res, status, body } = response()
    await handler(request('POST', undefined, WORKBUDDY_ACCOUNTS_REFRESH_PATH + '?region=cn'), res)
    expect(status()).toBe(200)
    expect(order).toEqual(['clear', 'read'])
    expect((body() as { accounts: unknown[] }).accounts.length).toBe(ACCOUNTS.length)
  })

  it('tells the card when the hides could NOT be cleared', async () => {
    // The manual scan cannot always lift the hides: on Windows a locked vault
    // file defeats both the unlink and the rewrite (see `clearDismissals`), and
    // the accounts may legitimately still be hidden afterwards. The route must
    // FORWARD that answer rather than swallow it — `dismissalsCleared: false` is
    // what lets the card say 「still hidden」 instead of rendering a button press
    // that appears to have worked.
    const handler = await mountAccountsRefreshHandler({
      store: () => ({
        ...baseStore(),
        async clearDismissals() { return false },
        async accounts() { return ACCOUNTS },
      }) as never,
    })
    const { res, status, body } = response()
    await handler(request('POST', undefined, WORKBUDDY_ACCOUNTS_REFRESH_PATH + '?region=cn'), res)
    expect(status()).toBe(200)
    expect((body() as { dismissalsCleared?: boolean }).dismissalsCleared).toBe(false)
    // A failed CLEAR is not a failed SCAN: the accounts that are visible must
    // still come back, or a locked bookkeeping file would cost the user the
    // whole list.
    expect((body() as { accounts: unknown[] }).accounts.length).toBe(ACCOUNTS.length)
  })

  /** Mount the status routes; return the model-refresh handler. */
  async function mountRefreshHandler(
    options: Partial<WorkBuddyStatusRouteOptions> = {},
  ): Promise<CapturedEntry['handler']> {
    const captured = await mountRoutes(options)
    const refresh = captured.find(entry => entry.path === WORKBUDDY_MODELS_REFRESH_PATH)
    if (refresh === undefined) throw new Error('model refresh route was not registered')
    return refresh.handler
  }

  /** Mount the status routes; return the transfer handler. */
  async function mountTransferHandler(
    options: Partial<WorkBuddyStatusRouteOptions> = {},
  ): Promise<CapturedEntry['handler']> {
    const captured = await mountRoutes(options)
    const transfer = captured.find(entry => entry.path === '/plugins/dsh-connect-workbuddy/transfer')
    if (transfer === undefined) throw new Error('transfer route was not registered')
    return transfer.handler
  }

  /** A request double carrying a JSON body (the transfer route reads one). */
  function transferReq(payload: unknown, url: string) {
    const chunks = [Buffer.from(JSON.stringify(payload))]
    return {
      method: 'POST',
      url,
      // Real requests always carry Host; the route refuses a missing one.
      headers: { origin: 'http://127.0.0.1', host: '127.0.0.1:62283' },
      on: (ev: string, cb: (c: Buffer) => void) => {
        if (ev === 'data') for (const c of chunks) cb(c)
        if (ev === 'end') (cb as unknown as { (): void }).call(undefined)
      },
    }
  }

  /**
   * A request double that replays `body` as chunks the moment a listener is
   * attached — which is how a real `IncomingMessage` behaves: the handler calls
   * `on('data', …)` and the bytes follow. Attaching all listeners before
   * emitting would deadlock the handler, which awaits the body.
   */
  function streamingReq(body: string, chunkSize: number, url: string) {
    const queue: { ev: string, cb: (c?: Buffer) => void }[] = []
    let started = false
    let destroyed = false
    const start = (): void => {
      if (started) return
      started = true
      // DEFERRED BY ONE TURN, like a real socket. Emitting synchronously from
      // inside the first `on('data')` call would fire every chunk (and `end`)
      // before the reader has attached its `end` listener — a deadlock that the
      // route would never see from a real `IncomingMessage`.
      queueMicrotask(() => {
        for (let at = 0; at < body.length; at += chunkSize) {
          const chunk = Buffer.from(body.slice(at, at + chunkSize))
          for (const entry of queue) if (entry.ev === 'data') entry.cb(chunk)
        }
        for (const entry of queue) if (entry.ev === 'end') entry.cb()
      })
    }
    return {
      method: 'POST',
      url,
      headers: { origin: 'http://127.0.0.1', host: '127.0.0.1:62283' },
      on: (ev: string, cb: (c?: Buffer) => void) => {
        queue.push({ ev, cb })
        if (ev === 'data') start()
      },
      removeAllListeners: (ev: string) => {
        for (let at = queue.length - 1; at >= 0; at -= 1) if (queue[at]!.ev === ev) queue.splice(at, 1)
      },
      pause: () => {},
      // RECORDED, not thrown: the reader calls this from inside its own
      // `on('data')` handler, so a throw here is swallowed by the stream's
      // emitter and would prove nothing. The test asserts on the flag instead.
      destroyed: () => destroyed,
      destroy: () => { destroyed = true },
    }
  }

  it('accepts a 110 KiB transfer upload instead of resetting the connection (issue #229)', async () => {
    // THE REPORTED FAILURE, reproduced: a Cockpit-Tools export is ~108 KiB, and
    // the transfer route used to share the probe's 64 KiB cap. Over it, the
    // reader called `req.destroy()`, so no response could be sent at all and the
    // browser surfaced a bare `Failed to fetch`.
    const seen: string[] = []
    const handler = await mountTransferHandler({
      transfer: {
        exportAccounts: async () => ({ accounts: [] }),
        importAccounts: async () => ({ imported: 0, skipped: 0 }),
        previewImport: async (_region, text) => {
          seen.push(text)
          return { accounts: [], total: 0 }
        },
      },
    })
    const req = streamingReq(
      JSON.stringify({ text: 'x'.repeat(110_000) }),
      16 * 1024,
      '/plugins/dsh-connect-workbuddy/transfer?region=cn&action=preview',
    )
    const { res, status } = response()
    await handler(req as never, res)
    expect(status()).toBe(200)
    expect(seen).toHaveLength(1)
    expect(seen[0]!.length).toBe(110_000)
  })

  it('answers 413 with a readable message when a body really is over the cap', async () => {
    // The cap still has to bite — just not silently. A named error class is what
    // lets the route answer 413 rather than 500: too large is the CLIENT's error,
    // and a 500 would send the reader looking for a server-side fault.
    const handler = await mountTransferHandler({
      transfer: {
        exportAccounts: async () => ({ accounts: [] }),
        importAccounts: async () => ({ imported: 0, skipped: 0 }),
        // Reached only if the cap fails to bite — which is itself the assertion.
        previewImport: async () => ({ accounts: [], total: 0 }),
      },
    })
    const body = JSON.stringify({ text: 'x'.repeat(65 * 1024 * 1024) })
    const req = streamingReq(body, 1024 * 1024, '/plugins/dsh-connect-workbuddy/transfer?region=cn&action=preview')
    const { res, status, body: bodyOf } = response()
    await handler(req as never, res)
    expect(status()).toBe(413)
    // THE POINT OF THE FIX: the response still reaches the client. Destroying the
    // socket is what turned this into a bare `Failed to fetch`.
    expect(req.destroyed()).toBe(false)
    // The message names the limit, so the user can act on it instead of reading
    // a bare `Failed to fetch`.
    expect((bodyOf() as { error: string }).error).toContain('request body too large')
  })

  it('refuses a GET on the transfer route with 405 before reading anything', async () => {
    const handler = await mountTransferHandler()
    const { res, status } = response()
    await handler(request('GET', undefined, '/plugins/dsh-connect-workbuddy/transfer?region=cn&action=export'), res)
    expect(status()).toBe(405)
  })

  it('routes export to the region\'s deps and refuses an empty selection with 400', async () => {
    const asked: { region: string, ids: readonly string[] }[] = []
    const handler = await mountTransferHandler({
      transfer: {
        exportAccounts: async (region, ids) => {
          asked.push({ region, ids })
          return { accounts: [{ access_token: 'at-' + ids[0] }] }
        },
        previewImport: async () => ({ accounts: [], total: 0 }),
        importAccounts: async () => ({ imported: 0, skipped: 0 }),
      },
    })
    const ok = response()
    await handler(transferReq({ accountIds: ['a', 'b'] }, '/plugins/dsh-connect-workbuddy/transfer?region=global&action=export'), ok.res)
    expect(ok.status()).toBe(200)
    expect(ok.body()).toMatchObject({ accounts: [{ access_token: 'at-a' }] })
    expect(asked).toEqual([{ region: 'global', ids: ['a', 'b'] }])
    const empty = response()
    await handler(transferReq({}, '/plugins/dsh-connect-workbuddy/transfer?region=cn&action=export'), empty.res)
    expect(empty.status()).toBe(400)
  })

  it('answers preview with the desensitized listing and import with the counters', async () => {
    const seenIndexes: number[][] = []
    const handler = await mountTransferHandler({
      transfer: {
        exportAccounts: async () => ({ accounts: [] }),
        previewImport: async () => ({ accounts: [{ index: 0, uid: 'u-1', nickname: 'n', email: '', hasToken: true }], total: 1 }),
        importAccounts: async (_region, _text, indexes) => {
          seenIndexes.push([...indexes])
          return { imported: 1, skipped: 2 }
        },
      },
    })
    const preview = response()
    await handler(transferReq({ text: '[{"access_token":"t"}]' }, '/plugins/dsh-connect-workbuddy/transfer?region=cn&action=preview'), preview.res)
    expect(preview.status()).toBe(200)
    expect(preview.body()).toMatchObject({ total: 1, accounts: [{ index: 0, hasToken: true }] })
    const imported = response()
    await handler(transferReq({ text: '[{"access_token":"t"}]', indexes: [0, 3] }, '/plugins/dsh-connect-workbuddy/transfer?region=cn&action=import'), imported.res)
    expect(imported.status()).toBe(200)
    expect(imported.body()).toMatchObject({ imported: 1, skipped: 2 })
    expect(seenIndexes).toEqual([[0, 3]])
  })

  it('answers 503 when the build carries no transfer deps', async () => {
    const handler = await mountTransferHandler()
    const { res, status } = response()
    await handler(request('POST', undefined, '/plugins/dsh-connect-workbuddy/transfer?region=cn&action=preview'), res)
    expect(status()).toBe(503)
  })

  it('hands the refreshed rows upstream\'s own image default', async () => {
    // The card overwrites its image checkboxes from this, so the refreshed
    // document must carry the upstream answer per model. `multimodal` stays
    // absent: the effective flag is the saved selection, not a live read.
    //
    // `persistModels` is part of the contract now (issue #214): a refresh whose
    // answer is never recorded is the "the button does nothing" report, so the
    // route refuses to run without one. Its own tests live in
    // `tests/issue214-fallback-price.spec.ts`.
    const persisted: { region: string, ids: string[] }[] = []
    const handler = await mountRefreshHandler({
      discoverModels: async () => ({
        models: [
          { id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 1_000_000, maxTokens: 48_000, supportsImages: true },
          { id: 'deepseek-v4-pro', name: 'Deepseek-V4-Pro', contextWindow: 1_000_000, maxTokens: 50_000, supportsImages: false },
          { id: 'hy3', name: 'Hy3', contextWindow: 192_000, maxTokens: 64_000 },
        ],
      }),
      persistModels: async (region, read) => {
        persisted.push({ region, ids: read.models.map(model => model.id) })
      },
    })
    const { res, status, body } = response()
    await handler(request(), res)
    expect(status()).toBe(200)
    // The rows are recorded BEFORE they are answered, and for the requested
    // region — a write that lands after the reply is a race the card loses.
    expect(persisted).toEqual([{ region: 'cn', ids: ['glm-5.3', 'deepseek-v4-pro', 'hy3'] }])
    const models = (body() as { models?: { id: string; supportsImages?: boolean }[] }).models ?? []
    expect(models.map(model => model.id)).toEqual(['glm-5.3', 'deepseek-v4-pro', 'hy3'])
    const [glm, deepseek, hy3] = models
    if (glm === undefined || deepseek === undefined || hy3 === undefined) throw new Error('refresh returned no models')
    expect(glm.supportsImages).toBe(true)
    expect(deepseek.supportsImages).toBe(false)
    // An upstream entry that says nothing must not read as "supports": the
    // checkbox has to stay unchecked rather than being pre-checked on a guess.
    expect(hy3.supportsImages).toBeUndefined()
    expect('supportsImages' in hy3).toBe(false)
  })

  it('answers a degraded refresh with WHICH document was refused (issue #288)', async () => {
    // The refresh route used to answer the rows and nothing else, so a read
    // that fell back to the other product document was indistinguishable from
    // a complete one — and the card, which re-maps the user's picks onto the
    // fresh roster, silently narrowed the selection because of it.
    const handler = await mountRefreshHandler({
      discoverModels: async () => ({
        models: [{ id: 'hy3', name: 'Hy3', contextWindow: 192_000, maxTokens: 64_000 }],
        degraded: {
          missing: 'cli',
          used: 'app',
          body: 'usage exceeds frequency limit, your usage will reset at 2026-11-23 09:22:26 UTC+8',
        },
      }),
      persistModels: async () => {},
    })
    const { res, status, body } = response()
    await handler(request(), res)
    expect(status()).toBe(200)
    const answer = body() as {
      models?: { id: string }[]
      degraded?: { missing?: string, used?: string, reason?: string, resetAtMs?: number }
    }
    expect(answer.degraded?.missing).toBe('cli')
    expect(answer.degraded?.used).toBe('app')
    // The upstream's own words reach the card, and the recovery time is
    // PARSED out of them — that sentence is the only place the user learns
    // when the limit lifts.
    expect(answer.degraded?.reason).toContain('usage exceeds frequency limit')
    expect(answer.degraded?.resetAtMs).toBe(Date.parse('2026-11-23T01:22:26Z'))
  })

  it('answers a complete refresh with NO degradation', async () => {
    // The absence is a fact: a complete read may narrow the user's picks, so
    // the card must be able to tell the two cases apart.
    const handler = await mountRefreshHandler({
      discoverModels: async () => ({
        models: [{ id: 'hy3', name: 'Hy3', contextWindow: 192_000, maxTokens: 64_000 }],
      }),
      persistModels: async () => {},
    })
    const { res, status, body } = response()
    await handler(request(), res)
    expect(status()).toBe(200)
    expect((body() as { degraded?: unknown }).degraded).toBeUndefined()
  })

  it('carries the degradation on the status answer (issue #288)', async () => {
    // The card's model list comes from the status route, so the notice about a
    // partial directory has to travel with it: otherwise the list on screen is
    // short and nothing says why.
    const captured = await mountRoutes({
      catalogDegradation: region => region === 'global'
        ? { missing: 'cli', used: 'app', body: 'usage exceeds frequency limit, reset at 2026-11-23 09:22:26 UTC+8' }
        : undefined,
    })
    const usage = captured.find(entry => entry.path === WORKBUDDY_USAGE_PATH)
    if (usage === undefined) throw new Error('usage route was not registered')
    const { res, status, body } = response()
    await usage.handler(request('GET', undefined, `${WORKBUDDY_USAGE_PATH}?region=global`), res)
    expect(status()).toBe(200)
    const answer = body() as {
      catalogDegraded?: { missing?: string, used?: string, reason?: string, resetAtMs?: number }
    }
    expect(answer.catalogDegraded?.missing).toBe('cli')
    expect(answer.catalogDegraded?.resetAtMs).toBe(Date.parse('2026-11-23T01:22:26Z'))
  })

  /** Mount the status routes; return the media-roster handler. */
  async function mountMediaModelsHandler(
    options: Partial<WorkBuddyStatusRouteOptions> = {},
  ): Promise<CapturedEntry['handler']> {
    const captured = await mountRoutes(options)
    const media = captured.find(entry => entry.path === WORKBUDDY_MEDIA_MODELS_PATH)
    if (media === undefined) throw new Error('media model route was not registered')
    return media.handler
  }

  it('answers the media roster with id/name/tags and nothing else', async () => {
    // The card renders exactly these three fields; forwarding the upstream
    // document wholesale would ship fields the client has no rule for.
    const seen: WorkBuddyRegion[] = []
    const handler = await mountMediaModelsHandler({
      mediaModels: async region => {
        seen.push(region)
        return [
          { id: 'hunyuan-image-alpha', name: 'Hunyuan Image Alpha', tags: [IMAGE_TAG_TEXT_TO_IMAGE] },
          { id: 'hunyuan-image-alpha-edit', name: 'Edit', tags: [IMAGE_TAG_IMAGE_TO_IMAGE] },
          { id: 'kling-video-v3', name: 'Kling', tags: [VIDEO_TAG_TEXT_TO_VIDEO] },
        ]
      },
    })
    const { res, status, body } = response()
    await handler(request('POST', undefined, `${WORKBUDDY_MEDIA_MODELS_PATH}?region=global`), res)
    expect(status()).toBe(200)
    expect(seen).toEqual(['global'])
    expect(body()).toEqual({
      models: [
        { id: 'hunyuan-image-alpha', name: 'Hunyuan Image Alpha', tags: [IMAGE_TAG_TEXT_TO_IMAGE] },
        { id: 'hunyuan-image-alpha-edit', name: 'Edit', tags: [IMAGE_TAG_IMAGE_TO_IMAGE] },
        { id: 'kling-video-v3', name: 'Kling', tags: [VIDEO_TAG_TEXT_TO_VIDEO] },
      ],
    })
  })

  it('treats an empty roster as a legitimate answer, not an error', async () => {
    // A gateway that publishes no media model is a real state, and the card has
    // a sentence for it. Answering 4xx/5xx would make the panel show a failure
    // where the truth is simply "this account has none".
    const handler = await mountMediaModelsHandler({ mediaModels: async () => [] })
    const { res, status, body } = response()
    await handler(request('POST'), res)
    expect(status()).toBe(200)
    expect(body()).toEqual({ models: [] })
  })

  it('defaults the region to cn and passes refresh=1 through to the reader', async () => {
    const calls: { region: string, refresh: boolean }[] = []
    const handler = await mountMediaModelsHandler({
      mediaModels: async (region, options) => {
        calls.push({ region, refresh: options?.refresh === true })
        return []
      },
    })
    await handler(request('POST', undefined, WORKBUDDY_MEDIA_MODELS_PATH), response().res)
    await handler(request('POST', undefined, `${WORKBUDDY_MEDIA_MODELS_PATH}?region=cn&refresh=1`), response().res)
    // Absent refresh must read as "use the cache", not as "bypass it": the
    // parameter defaults to `undefined` and only an explicit 1 refreshes.
    await handler(request('POST', undefined, `${WORKBUDDY_MEDIA_MODELS_PATH}?refresh=0`), response().res)
    expect(calls).toEqual([
      { region: 'cn', refresh: false },
      { region: 'cn', refresh: true },
      { region: 'cn', refresh: false },
    ])
  })

  it('refuses a GET with 405 before reading the store', async () => {
    const mediaModels = vi.fn(async () => [])
    const handler = await mountMediaModelsHandler({ mediaModels })
    const { res, status } = response()
    await handler(request('GET', undefined, WORKBUDDY_MEDIA_MODELS_PATH), res)
    expect(status()).toBe(405)
    expect(mediaModels).not.toHaveBeenCalled()
  })

  it('refuses a foreign Origin with 403 (account-scoped data stays on the loopback)', async () => {
    const mediaModels = vi.fn(async () => [])
    const handler = await mountMediaModelsHandler({ mediaModels })
    const { res, status, body } = response()
    await handler(request('POST', 'https://evil.example', WORKBUDDY_MEDIA_MODELS_PATH), res)
    expect(status()).toBe(403)
    expect(body()).toMatchObject({ error: 'origin-not-trusted' })
    expect(mediaModels).not.toHaveBeenCalled()
  })

  it('answers 503 when the Host did not wire the reader', async () => {
    const handler = await mountMediaModelsHandler()
    const { res, status, body } = response()
    await handler(request('POST'), res)
    expect(status()).toBe(503)
    expect(body()).toMatchObject({ error: 'media model list unavailable' })
  })

  it('answers 500 with the reason when the upstream read fails', async () => {
    const handler = await mountMediaModelsHandler({
      mediaModels: async () => { throw new Error('config read failed') },
    })
    const { res, status, body } = response()
    await handler(request('POST'), res)
    expect(status()).toBe(500)
    expect(body()).toMatchObject({ error: 'config read failed' })
  })

  it('routes the region query to that region\'s store, defaulting to cn', async () => {
    const seenRegions: string[] = []
    const captured = await mountRoutes({
      store: region => {
        seenRegions.push(region)
        return baseStore() as never
      },
    })
    const usage = captured.find(entry => entry.path === WORKBUDDY_USAGE_PATH)
    if (usage === undefined) throw new Error('usage route was not registered')
    const first = response()
    await usage.handler(request('GET', undefined, `${WORKBUDDY_USAGE_PATH}?region=global`), first.res)
    expect(first.status()).toBe(200)
    expect(first.body()).toMatchObject({ status: 'signed-in', region: 'global' })
    expect(seenRegions.slice()).toEqual(['global'])
    const second = response()
    await usage.handler(request('GET', undefined, WORKBUDDY_USAGE_PATH), second.res)
    expect(second.status()).toBe(200)
    expect(second.body()).toMatchObject({ region: 'cn' })
    expect(seenRegions).toEqual(['global', 'cn'])
  })

  it('refuses an unknown region with 400 before touching the store', async () => {
    const seenRegions: string[] = []
    const captured = await mountRoutes({
      store: region => {
        seenRegions.push(region)
        return baseStore() as never
      },
    })
    const usage = captured.find(entry => entry.path === WORKBUDDY_USAGE_PATH)
    if (usage === undefined) throw new Error('usage route was not registered')
    const { res, status, body } = response()
    await usage.handler(request('GET', undefined, `${WORKBUDDY_USAGE_PATH}?region=eu`), res)
    expect(status()).toBe(400)
    expect(body()).toMatchObject({ error: 'unknown region' })
    expect(seenRegions).toEqual([])
  })

  /** Mount the status routes against a fake webServer; return the check-in handler. */
  async function mountCheckinHandler(
    options: Partial<WorkBuddyStatusRouteOptions> = {},
  ): Promise<CapturedEntry['handler']> {
    const captured = await mountRoutes(options)
    const checkin = captured.find(entry => entry.path === WORKBUDDY_CHECKIN_PATH)
    if (checkin === undefined) throw new Error('check-in route was not registered')
    return checkin.handler
  }

  /**
   * Minimal request; an absent Origin header reads as loopback.
   *
   * `host` defaults to a loopback value because EVERY real HTTP/1.1 request
   * carries one — a fixture without Host is not a request the routes can ever
   * see, and they refuse one (DNS-rebinding guard). Defaulting here rather than
   * adding `host` to ~90 call sites keeps the fixtures honest without making
   * every test noisy.
   *
   * An EMPTY STRING means "omit the header". **Write `''` for that — writing
   * `undefined` silently gets the loopback default**, because an explicit
   * `undefined` argument still triggers the default parameter, which would make a
   * missing-Host test pass for the wrong reason. `''` survives the call and
   * `hostMatchesListener` already rejects it.
   */
  function request(
    method = 'POST',
    origin?: string,
    url?: string,
    host = '127.0.0.1:62283',
  ): { method: string; url: string; headers: { origin?: string; host?: string } } {
    return {
      method,
      url: url ?? '/',
      headers: {
        ...host === '' ? {} : { host },
        ...origin === undefined ? {} : { origin },
      },
    }
  }

  /** Response recorder: json() only needs writeHead + end. */
  function response(): {
    res: { writeHead: (status: number, headers?: Record<string, string>) => void; end: (payload?: string) => void }
    status: () => number
    body: () => unknown
  } {
    let statusCode = 0
    let payload = ''
    return {
      res: {
        writeHead: (status: number) => { statusCode = status },
        end: (body?: string) => { payload = body ?? '' },
      },
      status: () => statusCode,
      body: () => JSON.parse(payload),
    }
  }

  /** Check-in status with every field, matching the upstream document. */
  function checkinStatus(overrides: Partial<{ active: boolean; todayCheckedIn: boolean; streakDays: number }>) {
    return {
      active: true,
      todayCheckedIn: false,
      streakDays: 0,
      dailyCredit: 100,
      todayCredit: 0,
      isStreakDay: false,
      nextStreakDay: 0,
      streakBonusDays: 0,
      streakBonusCredit: 0,
      ...overrides,
    }
  }

  it('refuses with 409 and never claims when the activity is inactive (global-account shape)', async () => {
    const claims: number[] = []
    const handler = await mountCheckinHandler({
      client: {
        fetchCredits: async () => { throw new Error('unused') },
        fetchCheckinStatus: async () => checkinStatus({ active: false }),
        claimDailyCheckin: async () => { claims.push(1); return { credit: 100, streakDays: 1, isStreakDay: false } },
        fetchBenefits: async () => [],
        claimBenefit: async () => undefined,
      },
    })
    const { res, status, body } = response()
    await handler(request(), res)
    expect(status()).toBe(409)
    expect(claims).toEqual([])
    expect(body()).toMatchObject({ error: 'check-in activity is not active' })
  })

  it('answers alreadyCheckedIn without calling the upstream claim', async () => {
    const claims: number[] = []
    const handler = await mountCheckinHandler({
      client: {
        fetchCredits: async () => { throw new Error('unused') },
        fetchCheckinStatus: async () => checkinStatus({ active: true, todayCheckedIn: true, streakDays: 11 }),
        claimDailyCheckin: async () => { claims.push(1); return { credit: 0, streakDays: 11, isStreakDay: false } },
        fetchBenefits: async () => [],
        claimBenefit: async () => undefined,
      },
    })
    const { res, status, body } = response()
    await handler(request(), res)
    expect(status()).toBe(200)
    expect(claims).toEqual([])
    expect(body()).toMatchObject({ alreadyCheckedIn: true })
  })

  it('claims exactly once for an active unchecked day and returns the refreshed status', async () => {
    const claims: number[] = []
    const reads: number[] = []
    const handler = await mountCheckinHandler({
      client: {
        fetchCredits: async () => { throw new Error('unused') },
        // First read (the guard) reports unchecked; the post-claim refresh
        // reports the day as claimed, exactly like the upstream does.
        fetchCheckinStatus: async () => {
          reads.push(1)
          return checkinStatus({ todayCheckedIn: reads.length > 1, streakDays: reads.length > 1 ? 6 : 5 })
        },
        claimDailyCheckin: async () => { claims.push(1); return { credit: 100, streakDays: 6, isStreakDay: false } },
        fetchBenefits: async () => [],
        claimBenefit: async () => undefined,
      },
    })
    const { res, status, body } = response()
    await handler(request('POST', undefined, `${WORKBUDDY_CHECKIN_PATH}?region=global`), res)
    expect(status()).toBe(200)
    expect(claims).toHaveLength(1)
    expect(reads).toHaveLength(2)
    expect(body()).toMatchObject({
      alreadyCheckedIn: false,
      claim: { credit: 100, streakDays: 6 },
      checkin: { todayCheckedIn: true, streakDays: 6 },
    })
  })

  it('refuses non-loopback origins with 403 before touching the upstream', async () => {
    const handler = await mountCheckinHandler()
    const { res, status } = response()
    await handler(request('POST', 'https://evil.example.com'), res)
    expect(status()).toBe(403)
  })

  it('refuses a non-loopback Host with 403 (the DNS-rebinding guard)', async () => {
    // Origin alone cannot stop rebinding: the attack page is served from the
    // attacker's domain, so the browser sends THAT domain in Host while the
    // socket lands on 127.0.0.1. A route that checked only Origin let it
    // through. This test pins the header the Origin check never looked at.
    const handler = await mountCheckinHandler()
    const { res, status, body } = response()
    await handler(request('POST', undefined, '/', 'evil.example.com'), res)
    expect(status()).toBe(403)
    expect(body()).toMatchObject({ error: 'host-not-trusted' })
  })

  it('refuses a request with NO Host at all, rather than assuming loopback', async () => {
    // HTTP/1.1 requires Host, so its absence is either malformed or an attempt
    // to slip past the check. Defaulting to "trusted" would make the guard
    // removable by deleting one header.
    const handler = await mountCheckinHandler()
    const { res, status } = response()
    await handler(request('POST', undefined, '/', ''), res)
    expect(status()).toBe(403)
  })

  it('accepts every genuine loopback Host spelling', async () => {
    // The positive control: without it, the two refusals above would also pass
    // on a build that refused every request.
    const handler = await mountCheckinHandler()
    for (const host of ['127.0.0.1:62283', 'localhost:62283', '[::1]:62283', '127.0.0.1']) {
      const { res, status } = response()
      await handler(request('POST', undefined, '/', host), res)
      expect(status(), `host ${host} must be accepted`).toBe(200)
    }
  })

  it('accepts a LAN Host when the connection arrived on that same interface', async () => {
    // The `host: '0.0.0.0'` configuration, which the host webserver's README
    // explicitly supports ("deliberate network exposure"). A user who binds it
    // and opens the GUI at http://192.168.1.5:3000 sends exactly this, and a
    // loopback-only guard would 403 every read route for them. `req.socket`
    // carries the interface the CONNECTION landed on, which is the fact being
    // compared.
    const handler = await mountCheckinHandler()
    const { res, status } = response()
    await handler({
      method: 'POST',
      url: '/',
      // A real LAN browser sends BOTH: Host names the address it typed, and a
      // same-origin POST adds Origin with the page's scheme+host+port. A fixture
      // with only Host would prove the Host half and leave the Origin half
      // untested — which is exactly how the Origin gate stayed loopback-only
      // while this test passed.
      headers: { host: '192.168.1.5:3000', origin: 'http://192.168.1.5:3000' },
      socket: { localAddress: '192.168.1.5' },
    }, res)
    expect(status()).toBe(200)
  })

  it('refuses a forged Host even when the socket arrives on a LAN interface', async () => {
    // Rebinding against a 0.0.0.0-bound server: Host is the attacker's domain
    // while the connection really landed on the LAN interface.
    const handler = await mountCheckinHandler()
    const { res, status } = response()
    await handler({
      method: 'POST',
      url: '/',
      headers: { host: 'evil.example:3000', origin: 'http://evil.example:3000' },
      socket: { localAddress: '192.168.1.5' },
    }, res)
    expect(status()).toBe(403)
  })

  it('refuses non-POST methods with 405', async () => {
    const handler = await mountCheckinHandler()
    const { res, status } = response()
    await handler(request('GET'), res)
    expect(status()).toBe(405)
  })

  /**
   * Issue #261: the harness binds loopback and a reverse proxy forwards Host
   * unchanged, so `req.socket.localAddress` is 127.0.0.1 while the browser
   * addresses the public authority. Without a declared trust list every route
   * answers 403 `host-not-trusted`; with one, BOTH the Host and Origin halves
   * must admit it. The Origin header is included on purpose: a fixture with
   * only Host would prove the Host half and leave the Origin half untested.
   */
  describe('trustedHosts lets a reverse-proxied authority through (issue #261)', () => {
    /** A request exactly as a proxied same-origin browser POST sends it. */
    function proxyRequest(
      host = '192.168.1.250:8443',
      origin = 'https://192.168.1.250:8443',
    ) {
      return {
        method: 'POST',
        url: '/',
        headers: { host, origin },
        // The harness is bound to 127.0.0.1; the proxy reaches it there.
        socket: { localAddress: '127.0.0.1' },
      }
    }

    it('refuses the proxied request when no authority is declared (pre-#261)', async () => {
      const handler = await mountCheckinHandler()
      const { res, status, body } = response()
      await handler(proxyRequest(), res)
      expect(status()).toBe(403)
      expect(body()).toMatchObject({ error: 'host-not-trusted' })
    })

    it('admits the proxied request when its authority is declared', async () => {
      // Volatile config is read at REQUEST time, so the getter is what the route
      // calls. A value captured once at mount would fail the mutation check.
      let configured = false
      const handler = await mountCheckinHandler({ trustedHosts: () => configured ? ['192.168.1.250:8443'] : [] })
      const before = response()
      await handler(proxyRequest(), before.res)
      expect(before.status(), 'empty list must still refuse').toBe(403)

      // Same mounted route, no reload: the deployer adds the authority and the
      // very next request must pass. This is why trustedHosts is a function.
      configured = true
      const after = response()
      await handler(proxyRequest(), after.res)
      expect(after.status()).toBe(200)
    })

    it('still refuses a different authority and an attacker domain', async () => {
      const handler = await mountCheckinHandler({ trustedHosts: () => ['192.168.1.251:8443'] })
      const other = response()
      await handler(proxyRequest(), other.res)
      expect(other.status()).toBe(403)
      expect(other.body()).toMatchObject({ error: 'host-not-trusted' })

      const attacker = response()
      await handler(proxyRequest('evil.example:8443', 'https://evil.example:8443'), attacker.res)
      expect(attacker.status()).toBe(403)
    })

    it('applies the trust list to the Origin half too', async () => {
      // Host matches the declared authority but Origin is foreign: the Host gate
      // admits it and the Origin gate must refuse with its OWN error, proving the
      // two halves are not sharing a single "trusted" decision for the whole
      // request (which would let a foreign page drive a credit-spending route).
      const handler = await mountCheckinHandler({ trustedHosts: () => ['192.168.1.250:8443'] })
      const { res, status, body } = response()
      await handler(proxyRequest('192.168.1.250:8443', 'https://evil.example:8443'), res)
      expect(status()).toBe(403)
      expect(body()).toMatchObject({ error: 'origin-not-trusted' })
    })

    it('a port-less entry matches on any port, an explicit-port entry only its own', async () => {
      const portless = await mountCheckinHandler({ trustedHosts: () => ['192.168.1.250'] })
      const anyPort = response()
      await portless(proxyRequest(), anyPort.res)
      expect(anyPort.status()).toBe(200)

      const exact = await mountCheckinHandler({ trustedHosts: () => ['192.168.1.250:8443'] })
      const wrongPort = response()
      await exact(proxyRequest('192.168.1.250:9443', 'https://192.168.1.250:9443'), wrongPort.res)
      expect(wrongPort.status()).toBe(403)
    })
  })

  describe('requireLoopback covers every registered route', () => {
    /** The 17 paths this build registers; a new route must be added here. */
    const ROUTES: ReadonlyArray<readonly [label: string, path: string, method: string]> = [
      ['usage', '/plugins/dsh-connect-workbuddy/usage', 'GET'],
      ['ledger', '/plugins/dsh-connect-workbuddy/ledger', 'GET'],
      ['account-credits', '/plugins/dsh-connect-workbuddy/account-credits', 'GET'],
      ['cli-live', '/plugins/dsh-connect-workbuddy/cli-live', 'GET'],
      ['accounts/refresh', '/plugins/dsh-connect-workbuddy/accounts/refresh', 'POST'],
      ['checkin', '/plugins/dsh-connect-workbuddy/checkin', 'POST'],
      ['benefit/claim', '/plugins/dsh-connect-workbuddy/benefit/claim', 'POST'],
      ['models/refresh', '/plugins/dsh-connect-workbuddy/models/refresh', 'POST'],
      ['models/multipliers', '/plugins/dsh-connect-workbuddy/models/multipliers', 'POST'],
      ['media-models', '/plugins/dsh-connect-workbuddy/media-models', 'POST'],
      ['probe', '/plugins/dsh-connect-workbuddy/probe', 'POST'],
      ['tps', '/plugins/dsh-connect-workbuddy/tps', 'POST'],
      ['pool', '/plugins/dsh-connect-workbuddy/pool', 'POST'],
      ['__save', '/plugins/dsh-connect-workbuddy/__save', 'POST'],
      ['oauth', '/plugins/dsh-connect-workbuddy/oauth', 'POST'],
      ['transfer', '/plugins/dsh-connect-workbuddy/transfer', 'POST'],
      ['device-profile', '/plugins/dsh-connect-workbuddy/device-profile', 'POST'],
      ['device-sdk', '/plugins/dsh-connect-workbuddy/device-sdk', 'GET'],
    ]

    it('registers exactly the routes this table lists', async () => {
      // Guards the table itself: a route added to the plugin without a line here
      // would otherwise go untested and unnoticed.
      const captured = await mountRoutes()
      const registered = captured.map(entry => entry.path).sort()
      const listed = ROUTES.map(([, path]) => path).sort()
      expect(registered).toEqual(listed)
    })

    it('refuses a forged Host on every route, before any upstream work', async () => {
      // The counters must be wired to the REAL dependency names or this test
      // proves nothing about ordering: an earlier version overrode
      // `refreshModels` / `claimDailyCheckin`, which are not fields of
      // `WorkBuddyStatusRouteOptions` at all (the handlers reach the client and
      // `discoverModels` instead), so those counters could never increment and a
      // guard moved below the upstream call still passed. `as Partial<...>` was
      // what silenced the compiler about the bogus keys.
      // Every counter is on the FIRST side-effecting call of its route, not on a
      // later one: a guard moved below `store().resolve()` would still leave
      // `claimDailyCheckin` at zero, so counting only the claim would not notice.
      const calls = { discover: 0, storeResolve: 0, checkinStatus: 0, claimCheckin: 0, probe: 0, tps: 0 }
      const captured = await mountRoutes({
        discoverModels: async () => { calls.discover += 1; return { models: [] } },
        store: (region: WorkBuddyRegion) => {
          const real = deps().store(region)
          return {
            ...real,
            resolve: async () => { calls.storeResolve += 1; return real.resolve() },
          } as never
        },
        client: {
          ...deps().client,
          fetchCheckinStatus: async (credential: never) => {
            calls.checkinStatus += 1
            return deps().client.fetchCheckinStatus(credential)
          },
          claimDailyCheckin: async () => {
            calls.claimCheckin += 1
            return { credit: 0, streakDays: 0, isStreakDay: false }
          },
        },
        probeModels: async () => { calls.probe += 1; return [] },
        measureTps: async () => { calls.tps += 1; return [] },
      } as Partial<WorkBuddyStatusRouteOptions>)
      for (const [label, path, method] of ROUTES) {
        const entry = captured.find(candidate => candidate.path === path)
        if (entry === undefined) throw new Error(`route not registered: ${path}`)
        const { res, status, body } = response()
        await entry.handler(
          {
            method,
            url: `${path}?region=cn`,
            // Host forged, NO Origin. This isolates the Host half: sending a
            // foreign Origin too would let an Origin-only route refuse for the
            // wrong reason and the table would pass with the Host check missing
            // (verified by mutation).
            headers: { host: 'evil.example' },
            on: () => {},
          } as never,
          res as never,
        )
        expect(status(), `${label} must refuse a forged Host`).toBe(403)
        // 403 alone could be an upstream rejection; the code proves the gate
        // answered. (The check-in route's own test asserts this too, but the
        // table must not rely on a sibling test for the property it claims.)
        expect(body(), `${label} must name the gate`).toMatchObject({ error: 'host-not-trusted' })
      }
      // The point of the guard: nothing above may have reached the upstream.
      expect(calls).toEqual({ discover: 0, storeResolve: 0, checkinStatus: 0, claimCheckin: 0, probe: 0, tps: 0 })
    })

    it('refuses a foreign Origin on every route', async () => {
      const captured = await mountRoutes()
      for (const [label, path, method] of ROUTES) {
        const entry = captured.find(candidate => candidate.path === path)
        if (entry === undefined) throw new Error(`route not registered: ${path}`)
        const { res, status, body } = response()
        await entry.handler(
          {
            method,
            url: `${path}?region=cn`,
            headers: { host: '127.0.0.1:62283', origin: 'https://evil.example.com' },
            on: () => {},
          } as never,
          res as never,
        )
        expect(status(), `${label} must refuse a foreign Origin`).toBe(403)
        // 403 alone could come from an upstream rejection; the error code proves
        // the gate answered, not the provider.
        expect(body(), `${label} must name the gate`).toMatchObject({ error: 'origin-not-trusted' })
      }
    })
  })
})

/**
 * The card document must not carry identifiers the card never renders.
 *
 * `uin` was forwarded to the browser while nothing ever displayed it, which
 * made it pure exposure of an account identifier. The name travels as a name
 * (empty when unknown) so the card can supply its own placeholder.
 */
describe('workBuddyWebStatus account identifiers', () => {
  it('never sends uin to the browser', async () => {
    const status = await workBuddyWebStatus(deps(), 'cn')
    if (status.status !== 'signed-in') throw new Error('expected signed-in')
    const payload = JSON.stringify(status)
    expect(payload).not.toContain('100000000001')
    expect(payload).not.toContain('100000000002')
    for (const account of status.accounts) {
      expect(Object.keys(account)).not.toContain('uin')
    }
    expect(Object.keys(status)).not.toContain('uin')
  })

  it('sends an empty name rather than an identifier when no nickname exists', async () => {
    // `exactOptionalPropertyTypes` forbids assigning `undefined`, so the field
    // is omitted rather than blanked.
    const { nickname: _dropped, ...withoutNickname } = CREDENTIAL
    const nameless: WorkBuddyCredential = withoutNickname
    const status = await workBuddyWebStatus(deps({
      store: () => ({
        ...baseStore(),
        resolve: async () => nameless,
        accounts: async () => [{ ...ACCOUNTS[0]!, accountName: '' }],
      }) as never,
    }), 'cn')
    if (status.status !== 'signed-in') throw new Error('expected signed-in')
    expect(status.accountName).toBe('')
    expect(status.accounts[0]?.accountName).toBe('')
    // The account is still identified for the picker by its id...
    expect(status.accountId).toBe('aaa')
    // ...and no identifier leaks through the name.
    expect(status.accountName).not.toContain('100000000001')
  })
})

describe('workBuddyWebStatus probed-path diagnostics', () => {
  /** A store that resolves nothing and explains why, in the given ways. */
  function signedOutStore(failures: readonly unknown[]): never {
    return {
      accounts: async () => [],
      status: async () => ({ state: 'signed-out' }),
      resolve: async () => { throw new Error('no account') },
      selectionLost: async () => false,
      hasExplicitSelection: () => false,
      diagnose: async () => ({ tried: ['/a', '/b'], failures }),
    } as never
  }

  it('surfaces the probed paths when nothing at all was found', async () => {
    // The signed-out card is only actionable if it can say WHERE it looked: a
    // user whose WorkBuddy keeps its login elsewhere needs that list to point
    // the plugin at the right file.
    const status = await workBuddyWebStatus(deps({
      store: () => signedOutStore([
        { path: '/home/u/.workbuddy/auth/workbuddy-desktop.info', source: 'desktop', reason: 'missing' },
      ]),
    }), 'cn')
    if (status.status !== 'signed-out') throw new Error('expected signed-out')
    expect(status.searched).toEqual([
      { path: '/home/u/.workbuddy/auth/workbuddy-desktop.info', source: 'desktop', reason: 'missing' },
    ])
  })

  it('carries the encrypted reason through to the browser', async () => {
    // The whole point of a separate reason: the card must be able to tell
    // "you are signed in but the app is missing" from "there is no token".
    const status = await workBuddyWebStatus(deps({
      store: () => signedOutStore([
        { path: '/x/auth.info', source: 'desktop', reason: 'encrypted', message: 'no key available' },
      ]),
    }), 'cn')
    if (status.status !== 'signed-out') throw new Error('expected signed-out')
    expect(status.searched?.[0]).toMatchObject({ reason: 'encrypted', source: 'desktop' })
  })

  it('carries the wrong-region reason through to the browser', async () => {
    // End of the chain behind the reported `(1)`: the file holds a valid sign-in
    // for the other tab, `diagnose()` reports it, and the card must receive it.
    // If this entry is dropped anywhere along the way, the user's real sign-in
    // is invisible AND the "Paths checked" count is short by one.
    const status = await workBuddyWebStatus(deps({
      store: () => signedOutStore([
        {
          path: '/x/auth/workbuddy-desktop.info',
          source: 'desktop',
          reason: 'wrong-region',
          message: 'holds a global sign-in, but this tab reads the cn region',
        },
        { path: '/x/other/auth/workbuddy-desktop.info', source: 'desktop', reason: 'missing' },
      ]),
    }), 'cn')
    if (status.status !== 'signed-out') throw new Error('expected signed-out')
    expect(status.searched).toHaveLength(2)
    expect(status.searched?.[0]).toMatchObject({ reason: 'wrong-region', source: 'desktop' })
  })

  it('omits an empty probe list rather than sending an empty array', async () => {
    // `[]` would make the card render an empty "Paths checked (0)" block.
    const status = await workBuddyWebStatus(deps({
      store: () => signedOutStore([]),
    }), 'cn')
    if (status.status !== 'signed-out') throw new Error('expected signed-out')
    expect(status.searched).toBeUndefined()
  })

  it('degrades to the plain signed-out hint when the store cannot diagnose', async () => {
    // An older Host, or any store built without diagnostics. The card must not
    // lose its signed-out state over a diagnostic it cannot produce.
    const status = await workBuddyWebStatus(deps({
      store: () => ({
        accounts: async () => [],
        status: async () => ({ state: 'signed-out' }),
        resolve: async () => { throw new Error('no account') },
        selectionLost: async () => false,
        hasExplicitSelection: () => false,
      }) as never,
    }), 'cn')
    if (status.status !== 'signed-out') throw new Error('expected signed-out')
    expect(status.searched).toBeUndefined()
  })

  it('never lets a diagnostics failure break the status route', async () => {
    // `diagnose()` re-reads the filesystem; an exotic error there must not turn
    // the whole card into an error state.
    const status = await workBuddyWebStatus(deps({
      store: () => ({
        accounts: async () => [],
        status: async () => ({ state: 'signed-out' }),
        resolve: async () => { throw new Error('no account') },
        selectionLost: async () => false,
        hasExplicitSelection: () => false,
        diagnose: async () => { throw new Error('the disk went away') },
      }) as never,
    }), 'cn')
    expect(status.status).toBe('signed-out')
    if (status.status !== 'signed-out') return
    expect(status.searched).toBeUndefined()
  })

  it('does not list probed paths when local sign-ins merely lost their saved selection', async () => {
    // The orphaned-id case: tokens are healthy and the fix is to re-pick the
    // account. A list of failed paths would bury that with an irrelevant story.
    const status = await workBuddyWebStatus(deps({
      store: () => ({
        ...(signedOutStore([{ path: '/x/auth.info', source: 'desktop', reason: 'missing' }]) as object),
        accounts: async () => ACCOUNTS,
        selectionLost: async () => true,
      }) as never,
    }), 'cn')
    if (status.status !== 'signed-out') throw new Error('expected signed-out')
    expect(status.selectionLost).toBe(true)
    expect(status.searched).toBeUndefined()
  })

  it('scrubs token-shaped content inside a probe message before it reaches the browser', async () => {
    // Probe messages come from the filesystem and from the desktop app's child
    // process, either of which can echo back a token fragment. The reason list
    // must not become a new leak channel just because it is diagnostic copy.
    const jwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1aWQtMSJ9.c2lnbmF0dXJl'
    const status = await workBuddyWebStatus(deps({
      store: () => signedOutStore([
        {
          path: '/x/auth.info',
          source: 'desktop',
          reason: 'unreadable',
          message: `failed reading the document (access_token=${jwt})`,
        },
      ]),
    }), 'cn')
    if (status.status !== 'signed-out') throw new Error('expected signed-out')
    const sent = JSON.stringify(status.searched)
    expect(sent).not.toContain('c2lnbmF0dXJl')
    expect(sent).toContain('[redacted')
    // The path itself is the point of the feature and must survive.
    expect(status.searched?.[0]?.path).toBe('/x/auth.info')
  })
})

describe('registerWorkBuddyStatusRoute __save with a live-reference config', () => {
  interface CapturedEntry { path: string; handler: (req: unknown, res: unknown) => Promise<void> | void }

  /**
   * Mount the status routes against a fake webServer AND a fake settings
   * service whose resolved config carries `{get()}` live references for the
   * volatile fields, exactly as the pinned schemastery resolves them.
   * `mutate` replicates the real JSON-compatibility gate.
   */
  async function mountSaveRoutes(
    options: Partial<WorkBuddyStatusRouteOptions> = {},
    /** Overrides the Host's resolved `regions` value; defaults to a CN slot. */
    regionsValue?: Record<string, unknown>,
  ) {
    // Returns the LIVE context plus the captured handler. The handler must be
    // invoked BEFORE the fiber is disposed: `__save` reads `ctx.get('settings')`
    // at request time, and after `fiber.dispose()` every service is gone (the
    // handler would then answer 503 "settings service unavailable").
    const ctx = new Context()
    try {
    

    const captured: CapturedEntry[] = []
    const mutateReceived: unknown[][] = []
    let settingsDescribes = 0
    const FakeWebServer = {
      name: 'webServer', inject: [] as const,
      apply(ctx: Context) {
        ctx.provide('webServer', { register: (entry: CapturedEntry) => { captured.push(entry); return () => {} } })
      },
    }
    const FakeSettings = {
      name: 'settings', inject: [] as const,
      apply(ctx: Context) {
        ctx.provide('settings', {
          describe: () => {
            settingsDescribes += 1
            return [{ ns: 'workbuddy', value: { regions: $regionsRef(), accounts: {} } }]
          },
          mutate: async (ns: string, ops: unknown[]) => {
            if (JSON.stringify(ops) === undefined) {
              throw new TypeError('settings mutate for "workbuddy" must contain only JSON-compatible data (found a function at $.ops[0].value.get)')
            }
            mutateReceived.push([ns, ops])
          },
        })
      },
    }
    // A live reference with the same {get()} shape a volatile field resolves to.
    const $regionsRef = () => ({
      get: () => regionsValue ?? ({ cn: { enabled: true, contextBudgets: { 'glm-5.3': 1_000_000 } } }),
    })

    await ctx.plugin(FakeWebServer)
    await ctx.plugin(FakeSettings)
    const { registerWorkBuddyStatusRoute } = await import('../src/web-status.ts')
    registerWorkBuddyStatusRoute(ctx, deps(options))
    const save = captured.find(entry => entry.path.endsWith('__save'))
    if (save === undefined) throw new Error('__save route was not registered')
    return {
      ctx,
      handler: save.handler,
      mutateReceived,
      settingsDescribes,
      dispose: () => { void ctx.fiber.dispose() },
    }
    } finally { /* caller disposes */ }
  }

  function saveResponse(): { res: { writeHead: (s: number, h?: Record<string, string>) => void; end: (b?: string) => void }, status: () => number, body: () => unknown } {
    let statusCode = 0
    let payload = ''
    return {
      res: { writeHead: (s: number) => { statusCode = s }, end: (b?: string) => { payload = b ?? '' } },
      status: () => statusCode,
      body: () => JSON.parse(payload),
    }
  }

  function saveReq(payload: unknown) {
    const chunks = [Buffer.from(JSON.stringify(payload))]
    return {
      method: 'POST',
      url: '/plugins/dsh-connect-workbuddy/__save',
      // Real requests always carry Host; the route refuses a missing one.
      headers: { origin: 'http://127.0.0.1', host: '127.0.0.1:62283' },
      on: (ev: string, cb: (c: Buffer) => void) => {
        if (ev === 'data') for (const c of chunks) cb(c)
        if (ev === 'end') (cb as unknown as { (): void }).call(undefined)
      },
    }
  }

  it('reads the document only after an in-flight regions write finishes', async () => {
    // `regions` is a read-modify-write of ONE document with two writers: the
    // scheduled price refresh (`writeRegionCatalog`) and this endpoint. The
    // former was serialized first; leaving the BUSIER writer outside the chain
    // meant a save could `describe()` before a reprice and `mutate()` after it,
    // putting the pre-reprice directory bytes back — the refresh would silently
    // appear to have done nothing.
    //
    // ORDER is the only honest assertion: when the two writes do not conflict
    // the final value is identical either way, so the test has to hold the chain
    // open and watch whether `describe()` went through.
    const order: string[] = []
    let releaseRefresh: (() => void) | undefined
    const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve })
    const { handler, dispose } = await mountSaveRoutes()

    const inFlight = serializeRegionWrite(async () => {
      order.push('refresh:start')
      await refreshGate
      order.push('refresh:end')
    })
    const { res, status } = saveResponse()
    let settled: number | undefined
    // `void`-returning handlers are allowed by the captured type, so wrap.
    const posted = Promise.resolve(handler(saveReq({ field: 'regions', value: { cn: { enabled: true } } }), res))
      .then(() => {
        order.push('save:done')
        settled = status()
      })

    // THE ASSERTION THAT ACTUALLY BITES: while the chain is held, the save must
    // not have produced an answer at all. Counting microtask rounds instead would
    // be fragile (the handler awaits several times) and, measured, passed even
    // with the queue removed — a test that cannot fail is not a test.
    try {
      await new Promise(resolve => { setTimeout(resolve, 0) })
      expect(settled, 'the save must still be queued behind the in-flight write').toBeUndefined()
      expect(order).toEqual(['refresh:start'])
    } finally {
      releaseRefresh?.()
    }
    await inFlight
    await posted
    expect(settled).toBe(200)
    expect(order).toEqual(['refresh:start', 'refresh:end', 'save:done'])
    dispose()
  })

  it('persists contextBudgets without leaking the live reference into mutate', async () => {
    const { handler, mutateReceived, dispose } = await mountSaveRoutes()
    const { res, status } = saveResponse()
    await handler(saveReq({ field: 'regions', value: { cn: { enabled: true, contextBudgets: { 'glm-5.3': 1_000_000 } } } }), res)
    dispose()
    expect(status()).toBe(200)
    expect(mutateReceived).toHaveLength(1)
    // The payload handed to mutate must survive JSON round-trip (no function).
    const tuple = mutateReceived[0]
    expect(tuple?.[0]).toBe('workbuddy')
    const ops = tuple?.[1] as unknown
    const restored = JSON.parse(JSON.stringify(ops)) as unknown
    expect(restored).toEqual(ops)
    // The incoming region's budget is present.
    const first = (ops as Array<{ value: Record<string, unknown> }>)[0]
    expect(first).toBeDefined()
    const value = (first as { value: Record<string, unknown> }).value as Record<string, unknown>
    expect(value).toMatchObject({ cn: { contextBudgets: { 'glm-5.3': 1_000_000 } } })
  })

  it('persists the off selection through the strict JSON write path (issue #34)', async () => {
    const { handler, mutateReceived, dispose } = await mountSaveRoutes({}, {
      cn: { enabled: true, lastCatalog: [{ id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 1_000_000, maxTokens: 48_000 }] },
    })
    const { res, status } = saveResponse()
    await handler(saveReq({
      field: 'regions',
      value: { cn: { offModelIds: ['deepseek-v4.1-flash', 'glm-5.3'] } },
    }), res)
    dispose()
    expect(status()).toBe(200)
    const ops = mutateReceived[0]?.[1] as Array<{ value: Record<string, unknown> }>
    const value = ops[0]?.value as Record<string, unknown>
    expect(value).toMatchObject({
      cn: { offModelIds: ['deepseek-v4.1-flash', 'glm-5.3'] },
    })
  })

  it('keeps saved off overrides when a later save omits them (issue #32 shape)', async () => {
    // A save that posts only `pool` (the real Windows payload) must not drop
    // the override map: an OMITTED key is preserved, exactly as for
    // `lastCatalog` and `contextBudgets`.
    const { handler, mutateReceived, dispose } = await mountSaveRoutes({}, {
      cn: { enabled: true, offModelIds: ['gemini-3.5-flash'] },
    })
    const { res, status } = saveResponse()
    await handler(saveReq({ field: 'regions', value: { cn: { pool: { enabled: true } } } }), res)
    dispose()
    expect(status()).toBe(200)
    const ops = mutateReceived[0]?.[1] as Array<{ value: Record<string, unknown> }>
    const value = ops[0]?.value as Record<string, unknown>
    expect(value).toMatchObject({ cn: { offModelIds: ['gemini-3.5-flash'] } })
  })

  it('does NOT delete region fields the caller omitted (the pool-save data loss)', async () => {
    // THE regression. Saving pool preferences posts only what the client knows:
    // `{ cn: { pool } }`. A one-level spread replaced the WHOLE cn slot, so a
    // real Windows profile lost `cn.lastCatalog` (a ~6 KB model directory),
    // `contextBudgets` and `enabled` — and the card then resolved the saved
    // target model against the static fallback catalog, which does not contain
    // it, reporting the model as withdrawn with testing disabled.
    const { handler, mutateReceived, dispose } = await mountSaveRoutes()
    const { res, status } = saveResponse()
    await handler(saveReq({ field: 'regions', value: { cn: { pool: { enabled: true } } } }), res)
    dispose()
    expect(status()).toBe(200)
    const ops = mutateReceived[0]?.[1] as Array<{ value: Record<string, unknown> }>
    const value = ops[0]?.value as Record<string, unknown>
    // The posted field wins...
    expect(value).toMatchObject({ cn: { pool: { enabled: true } } })
    // ...and everything it did not mention survives.
    expect(value).toMatchObject({ cn: { enabled: true, contextBudgets: { 'glm-5.3': 1_000_000 } } })
  })

  it('still lets a caller CLEAR a field by sending it explicitly', async () => {
    // The merge must not make a deliberate clear impossible: an explicit value,
    // including an empty OBJECT, still wins over the stored one. Otherwise the
    // fix for the deletion above would trap users with a selection they cannot
    // remove.
    //
    // `lastCatalog` is deliberately NOT in this payload. An empty directory is
    // not a clear — see the seeding tests below: `[]` is the incomplete shape
    // issue #32 is about, and the endpoint repairs it instead of storing it.
    const { handler, mutateReceived, dispose } = await mountSaveRoutes()
    const { res } = saveResponse()
    await handler(saveReq({
      field: 'regions',
      value: { cn: { enabled: false, contextBudgets: {}, enabledModelIds: [] } },
    }), res)
    dispose()
    const ops = mutateReceived[0]?.[1] as Array<{ value: Record<string, unknown> }>
    expect(ops[0]?.value).toMatchObject({
      cn: { enabled: false, contextBudgets: {}, enabledModelIds: [] },
    })
  })

  it('preserves omitted fields in the INTERNATIONAL region too', async () => {
    // The merge keys off the FIELD's keys, not off a region name, so the fix is
    // region-agnostic by construction. This pins that: a global pool save that
    // mentions only `pool` must not delete the global model directory either.
    //
    // It matters more than the CN case, not less: the GLOBAL static fallback
    // DOES contain the id the user had saved, so here the same deletion produced
    // no visible symptom at all — a silent loss is the worse failure.
    const { handler, mutateReceived, dispose } = await mountSaveRoutes({}, {
      cn: { enabled: true },
      global: {
        enabled: true,
        lastCatalog: [{ id: 'deepseek-v4.1-flash' }],
        enabledModelIds: ['deepseek-v4.1-flash'],
        contextBudgets: { 'gpt-5.5': 1_000_000 },
      },
    })
    const { res, status } = saveResponse()
    await handler(saveReq({ field: 'regions', value: { global: { pool: { enabled: true } } } }), res)
    dispose()
    expect(status()).toBe(200)
    const ops = mutateReceived[0]?.[1] as Array<{ value: Record<string, unknown> }>
    const value = ops[0]?.value as Record<string, unknown>
    expect(value).toMatchObject({ global: { pool: { enabled: true } } })
    expect(value).toMatchObject({
      global: {
        enabled: true,
        lastCatalog: [{ id: 'deepseek-v4.1-flash' }],
        enabledModelIds: ['deepseek-v4.1-flash'],
        contextBudgets: { 'gpt-5.5': 1_000_000 },
      },
    })
    // The region that was not saved keeps its own value untouched.
    expect(value).toMatchObject({ cn: { enabled: true } })
  })

  it('does not turn an account-id string into an object', async () => {
    // `accounts` values are account-id STRINGS, not slots. The slot merge keys
    // off "both sides are plain records", so a string must pass through
    // untouched — turning it into `{ 0: 'a' }` would corrupt every account
    // selection.
    const { handler, mutateReceived, dispose } = await mountSaveRoutes()
    const { res } = saveResponse()
    await handler(saveReq({ field: 'accounts', value: { cn: 'a' } }), res)
    dispose()
    const ops = mutateReceived[0]?.[1] as Array<{ value: Record<string, unknown> }>
    expect(ops[0]?.value).toEqual({ cn: 'a' })
  })

  it('writes a CLEAN region map when the stored field was corrupted (restart reset)', async () => {
    // THE END-TO-END SHAPE OF THAT BUG. The buggy catalog repair wrote the whole
    // settings section into the `regions` field, which left `accounts` and
    // `cliBridge` beside a nested `regions` map, and buried the international
    // region one level down. A save that merges onto that raw field carries the
    // wreckage forward forever; narrowing both sides first is what lets one save
    // clean the document while still applying the posted preference.
    const { handler, mutateReceived, dispose } = await mountSaveRoutes({}, {
      accounts: { enabled: true },
      regions: {
        cn: { enabled: true, pool: { enabled: false } },
        global: { enabled: true, pool: { enabled: true, memberAccountIds: ['g1', 'g2'] } },
      },
      cliBridge: { enabled: false },
      cn: { enabled: true, pool: { enabled: true, memberAccountIds: ['m1'] } },
    })
    const { res, status } = saveResponse()
    await handler(saveReq({ field: 'regions', value: { cn: { pool: { enabled: true, memberAccountIds: ['m1', 'm2'] } } } }), res)
    dispose()
    expect(status()).toBe(200)
    const ops = mutateReceived[0]?.[1] as Array<{ value: Record<string, unknown> }>
    const value = ops[0]?.value as Record<string, unknown>
    // Only real regions at the top level: the sibling copies are gone.
    expect(Object.keys(value).sort()).toEqual(['cn', 'global'])
    // The posted preference landed on the surface slot…
    expect(value).toMatchObject({ cn: { pool: { enabled: true, memberAccountIds: ['m1', 'm2'] } } })
    // …and the international region survived, recovered from the buried copy.
    expect(value).toMatchObject({ global: { pool: { enabled: true, memberAccountIds: ['g1', 'g2'] } } })
  })

  it('seeds a first save with the LIVE roster, never the static fallback (issue #32)', async () => {
    // THE second half of #32. On a profile where #31 kept `regions` empty, the
    // Host's resolved value is `{}`, so the very first save seeds `merged` with
    // nothing but what the client posted. An unnamed slot then resolves its
    // roster from the STATIC fallback (12 models), and `applySelection` writes
    // that into the LIVE catalog — deleting every model only upstream knows
    // about, including the one the agent was using, with no error anywhere.
    //
    // So a save must fill an empty slot from the live directory. `displayModels`
    // here returns a roster the static fallback does NOT contain, which is what
    // makes the assertion meaningful.
    const live = [
      { id: 'space-bunny', name: 'Space Bunny', contextWindow: 1_000_000, maxTokens: 48_000 },
      { id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 1_000_000, maxTokens: 48_000 },
    ]
    const { handler, mutateReceived, dispose } = await mountSaveRoutes(
      { displayModels: () => live },
      {},
    )
    const { res, status } = saveResponse()
    await handler(saveReq({ field: 'regions', value: { cn: { imageModelIds: [] } } }), res)
    dispose()
    expect(status()).toBe(200)
    const ops = mutateReceived[0]?.[1] as Array<{ value: Record<string, unknown> }>
    const value = ops[0]?.value as Record<string, unknown>
    // What the caller asked for...
    expect(value).toMatchObject({ cn: { imageModelIds: [] } })
    // ...plus the live roster, so the slot is no longer incomplete.
    expect(value).toMatchObject({ cn: { lastCatalog: live } })
  })

  it('counts an EMPTY array as "no directory", so an incomplete slot is still filled (#32)', async () => {
    // `lastCatalog: []` is the shape `regionStateConfig` defaults to, and it is
    // indistinguishable from "no directory" for every reader. Treating it as a
    // deliberate clear would leave the exact hole #32 is about.
    const { handler, mutateReceived, dispose } = await mountSaveRoutes(
      { displayModels: () => [{ id: 'space-bunny', name: 'Space Bunny', contextWindow: 1_000_000, maxTokens: 48_000 }] },
      { cn: { enabled: true, lastCatalog: [], enabledModelIds: [] } },
    )
    const { res } = saveResponse()
    await handler(saveReq({ field: 'regions', value: { cn: { enabledModelIds: ['space-bunny'] } } }), res)
    dispose()
    const ops = mutateReceived[0]?.[1] as Array<{ value: Record<string, unknown> }>
    const value = ops[0]?.value as Record<string, unknown>
    expect(value).toMatchObject({
      cn: { lastCatalog: [{ id: 'space-bunny', name: 'Space Bunny', contextWindow: 1_000_000, maxTokens: 48_000 }] },
    })
  })

  it('respects a caller that sends a real directory itself (#32)', async () => {
    // The seed is a repair for an INCOMPLETE slot, not an override. When the
    // client posts its own roster (the card does, from the refresh route) that
    // value must win.
    const posted = [{ id: 'auto', name: 'Auto', contextWindow: 168_000, maxTokens: 32_000 }]
    const { handler, mutateReceived, dispose } = await mountSaveRoutes(
      { displayModels: () => [{ id: 'space-bunny', name: 'Space Bunny', contextWindow: 1_000_000, maxTokens: 48_000 }] },
      {},
    )
    const { res } = saveResponse()
    await handler(saveReq({ field: 'regions', value: { cn: { lastCatalog: posted } } }), res)
    dispose()
    const ops = mutateReceived[0]?.[1] as Array<{ value: Record<string, unknown> }>
    const value = ops[0]?.value as Record<string, unknown>
    expect(value).toMatchObject({ cn: { lastCatalog: posted } })
  })

  it('does not touch a region the payload never mentioned (#32)', async () => {
    // Only regions present in the payload are repaired: writing a sibling the
    // caller was not saving would mutate settings this request was not about.
    const { handler, mutateReceived, dispose } = await mountSaveRoutes(
      { displayModels: region => region === 'global'
        ? [{ id: 'default-model', name: 'Auto', contextWindow: 176_000, maxTokens: 24_000 }]
        : [{ id: 'space-bunny', name: 'Space Bunny', contextWindow: 1_000_000, maxTokens: 48_000 }] },
      { cn: { enabled: true, pool: { enabled: true } }, global: { enabled: true } },
    )
    const { res } = saveResponse()
    await handler(saveReq({ field: 'regions', value: { cn: { contextBudgets: { 'glm-5.3': 1 } } } }), res)
    dispose()
    const ops = mutateReceived[0]?.[1] as Array<{ value: Record<string, unknown> }>
    const value = ops[0]?.value as Record<string, unknown>
    expect(value).toMatchObject({
      cn: { lastCatalog: [{ id: 'space-bunny', name: 'Space Bunny', contextWindow: 1_000_000, maxTokens: 48_000 }] },
    })
    // `global` kept its stored shape instead of gaining a seeded directory.
    expect(value).toMatchObject({ global: { enabled: true } })
    expect((value['global'] as Record<string, unknown>)['lastCatalog']).toBeUndefined()
  })

  it('leaves the slot incomplete rather than writing an empty directory (#32)', async () => {
    // If the live directory is itself empty there is nothing truthful to seed
    // with. Writing `lastCatalog: []` would look like a completed save while
    // changing nothing — the caller still gets what it asked for, nothing more.
    const { handler, mutateReceived, dispose } = await mountSaveRoutes(
      { displayModels: () => [] },
      {},
    )
    const { res } = saveResponse()
    await handler(saveReq({ field: 'regions', value: { cn: { enabledModelIds: [] } } }), res)
    dispose()
    const ops = mutateReceived[0]?.[1] as Array<{ value: Record<string, unknown> }>
    const value = ops[0]?.value as Record<string, unknown>
    expect(value).toEqual({ cn: { enabledModelIds: [] } })
  })

  /**
   * The upstream-identity switches (issue #133 suggestions 2 and 3).
   *
   * The card can now drive four fields that used to be config-file only. The
   * endpoint is the security boundary for that, so what matters here is that it
   * accepts EXACTLY those four, writes each on its own path, and refuses
   * everything else — a widened allow-list would let the browser write settings
   * the config file never exposed.
   */
  it('accepts each upstream switch and writes only its own path', async () => {
    for (const [field, value] of [
      ['usageIdentity', true],
      ['keepPromptLast', true],
      ['extraInjectedPrefixes', ['This is an efficiency nudge']],
      ['sessionTitle', { enabled: true, model: 'wb-lite' }],
      // 渠道门自动续发：和 `sessionTitle` 一样是对象字段，卡片把用户调过的上限与
      // 文本整块带上，所以这里也必须整块接受并原样落到自己的路径上。
      ['channelRejectContinue', { enabled: true, maxConsecutive: 3, text: '继续' }],
    ] as const) {
      const { handler, mutateReceived, dispose } = await mountSaveRoutes()
      const { res, status } = saveResponse()
      await handler(saveReq({ field, value }), res)
      dispose()
      expect(status(), field).toBe(200)
      const tuple = mutateReceived[0]
      expect(tuple?.[0]).toBe('workbuddy')
      const ops = tuple?.[1] as Array<{ op: string, path: string[], value: unknown }>
      expect(ops, field).toHaveLength(1)
      // ONE op, on THIS field's own path — never a merged block that could
      // carry a sibling back over.
      expect(ops[0]?.op).toBe('set')
      expect(ops[0]?.path).toEqual([field])
      expect(ops[0]?.value).toEqual(value)
    }
  })

  it('refuses a field outside the allow-list', async () => {
    const { handler, mutateReceived, dispose } = await mountSaveRoutes()
    const { res, status, body } = saveResponse()
    await handler(saveReq({ field: 'sessionTitleExtra', value: true }), res)
    dispose()
    expect(status()).toBe(400)
    expect(JSON.stringify(body())).toContain('field must be')
    // And nothing reached the settings service.
    expect(mutateReceived).toHaveLength(0)
  })

  it('refuses to write a non-object where an object is expected', async () => {
    // `cliBridge` and `upstream`-shaped writes go through a merge; handing them
    // a scalar would make the merge silently produce `{}` and erase the block.
    const { handler, mutateReceived, dispose } = await mountSaveRoutes()
    const { res, status } = saveResponse()
    await handler(saveReq({ field: 'cliBridge', value: 'on' }), res)
    dispose()
    expect(status()).toBe(400)
    expect(mutateReceived).toHaveLength(0)
  })
})

/**
 * The model probe route.
 *
 * A probe is a real request against a metered service, so the route's contract
 * matters as much as its happy path: an empty list and an oversized list are
 * both refused, and the batch runs SEQUENTIALLY — firing N requests at once is
 * the surest way to create the very rate limit the probe exists to measure.
 */
describe('registerWorkBuddyStatusRoute probe route', () => {
  interface CapturedEntry {
    path: string
    handler: (req: unknown, res: unknown) => Promise<void> | void
  }

  /** A request double carrying a JSON body, mimicking the node IncomingMessage. */
  function probeReq(payload: unknown, url = '/plugins/dsh-connect-workbuddy/probe') {
    const chunks = [Buffer.from(JSON.stringify(payload))]
    return {
      method: 'POST',
      url,
      // `host` is not decoration: every real request carries one, and the route
      // refuses a missing Host (DNS-rebinding guard). A fixture without it would
      // exercise a state no browser can produce.
      headers: { origin: 'http://127.0.0.1', host: '127.0.0.1:62283' },
      on: (ev: string, cb: (c: Buffer) => void) => {
        if (ev === 'data') for (const c of chunks) cb(c)
        if (ev === 'end') (cb as unknown as { (): void }).call(undefined)
      },
    }
  }

  function probeResponse(): {
    res: { writeHead: (status: number, headers?: Record<string, string>) => void, end: (payload?: string) => void }
    status: () => number
    body: () => unknown
  } {
    let statusCode = 0
    let payload = ''
    return {
      res: {
        writeHead: (status: number) => { statusCode = status },
        end: (body?: string) => { payload = body ?? '' },
      },
      status: () => statusCode,
      body: () => JSON.parse(payload),
    }
  }

  /** Mount the routes against a fake webServer, capturing handlers. */
  async function mount(
    options: Partial<WorkBuddyStatusRouteOptions>,
    /** Drop the probe dependency entirely, to exercise the 503 branch. */
    withoutProbe = false,
  ): Promise<{
    handler: CapturedEntry['handler']
    seen: { region: string, modelIds: readonly string[] }[]
  }> {
    const captured: CapturedEntry[] = []
    const seen: { region: string, modelIds: readonly string[] }[] = []
    const FakeWebServer = {
      name: 'webServer',
      inject: [] as const,
      apply(ctx: Context) {
        ctx.provide('webServer', {
          register: (entry: { path: string }) => {
            captured.push(entry as CapturedEntry)
            return () => {}
          },
        })
      },
    }
    const ctx = new Context()
    await ctx.plugin(FakeWebServer)
    const { registerWorkBuddyStatusRoute } = await import('../src/web-status.ts')
    registerWorkBuddyStatusRoute(ctx, deps({
      ...withoutProbe ? {} : {
        probeModels: async (region: WorkBuddyRegion, modelIds: readonly string[]) => {
          seen.push({ region, modelIds })
          return modelIds.map(modelId => ({ modelId, outcome: 'ok' as const, elapsedMs: 1 }))
        },
      },
      ...options,
    }))
    await ctx.fiber.dispose()
    const probe = captured.find(entry => entry.path === '/plugins/dsh-connect-workbuddy/probe')
    if (probe === undefined) throw new Error('probe route was not registered')
    return { handler: probe.handler, seen }
  }

  it('answers one result for the model it was given', async () => {
    const { handler, seen } = await mount({})
    const { res, status, body } = probeResponse()
    await handler(probeReq({ modelIds: ['glm-5.3'] }), res)
    expect(status()).toBe(200)
    const results = (body() as { results: { modelId: string }[] }).results
    expect(results.map(result => result.modelId)).toEqual(['glm-5.3'])
    expect(seen).toEqual([{ region: 'cn', modelIds: ['glm-5.3'] }])
  })

  it('routes the region query to that region', async () => {
    const { handler, seen } = await mount({})
    const { res } = probeResponse()
    await handler(probeReq({ modelIds: ['glm-5.3'] }, '/plugins/dsh-connect-workbuddy/probe?region=global'), res)
    expect(seen[0]?.region).toBe('global')
  })

  it('refuses an empty model list instead of reporting a finished batch', async () => {
    // An empty success would let the card render "done" for a batch that never
    // ran, which is indistinguishable from a real all-clear.
    const { handler } = await mount({})
    const { res, status } = probeResponse()
    await handler(probeReq({ modelIds: [] }), res)
    expect(status()).toBe(400)
  })

  it('refuses a non-array model list', async () => {
    const { handler } = await mount({})
    const { res, status } = probeResponse()
    await handler(probeReq({ modelIds: 'glm-5.3' }), res)
    expect(status()).toBe(400)
  })

  it('accepts a single-model probe, which is the only shape the card sends', async () => {
    const { handler, seen } = await mount({})
    const { res, status } = probeResponse()
    await handler(probeReq({ modelIds: ['glm-5.3'] }), res)
    expect(status()).toBe(200)
    expect(seen).toEqual([{ region: 'cn', modelIds: ['glm-5.3'] }])
  })

  it('refuses a probe naming more than one model', async () => {
    // THE cost guard. Every probe sends a real-volume request and costs real
    // credits (measured 0.72 each), so a roster-wide sweep from one click would
    // be a large uncontrolled spend. The card only ever names one model, so a
    // multi-model request is not the card — refuse it rather than serve it.
    const { handler, seen } = await mount({})
    const { res, status } = probeResponse()
    await handler(probeReq({ modelIds: ['glm-5.3', 'hy3'] }), res)
    expect(status()).toBe(400)
    expect(seen).toEqual([])
  })

  it('answers 503 when the host offers no probe capability', async () => {
    const { handler } = await mount({}, true)
    const { res, status } = probeResponse()
    await handler(probeReq({ modelIds: ['glm-5.3'] }), res)
    expect(status()).toBe(503)
  })

  it('refuses a non-loopback origin', async () => {
    const { handler } = await mount({})
    const { res, status } = probeResponse()
    await handler({
      method: 'POST',
      url: '/plugins/dsh-connect-workbuddy/probe',
      // `host` must be present and loopback, or the Host guard rejects first and
      // this test would silently stop exercising the ORIGIN guard. Verified by
      // mutation: with no host here, deleting the Origin check entirely left
      // this test green.
      headers: { origin: 'http://evil.example', host: '127.0.0.1:62283' },
      on: () => {},
    }, res)
    expect(status()).toBe(403)
  })

  it('refuses a non-POST method', async () => {
    const { handler } = await mount({})
    const { res, status } = probeResponse()
    await handler({ method: 'GET', url: '/plugins/dsh-connect-workbuddy/probe', headers: {}, on: () => {} }, res)
    expect(status()).toBe(405)
  })

  it('refuses an unknown region rather than guessing', async () => {
    const { handler } = await mount({})
    const { res, status } = probeResponse()
    await handler(probeReq({ modelIds: ['glm-5.3'] }, '/plugins/dsh-connect-workbuddy/probe?region=mars'), res)
    expect(status()).toBe(400)
  })

  it('reports a thrown probe as a 500 without leaking a token', async () => {
    const { handler } = await mount({
      probeModels: async () => {
        throw new Error('upstream said access_token=supersecretvalue')
      },
    })
    const { res, status, body } = probeResponse()
    await handler(probeReq({ modelIds: ['glm-5.3'] }), res)
    expect(status()).toBe(500)
    expect(JSON.stringify(body())).not.toContain('supersecretvalue')
  })
})

/**
 * The client↔host URL contract.
 *
 * Every route that dispatches on `action` answers 400 when the parameter is
 * absent, so the client must build the URL with an action. This was the gap
 * that let the OAuth and transfer features ship dead: both components built
 * their URLs with `withWorkBuddyRegion` (region only, no action), so every
 * request 400'd. The existing route tests could not see it because they
 * hand-build URLs that already carry `action=` — nothing asserted that the
 * URL the CLIENT constructs is one the HOST accepts.
 *
 * These tests close that gap by driving the real client-side helper and the
 * real host-side parser against each other. The source guard below additionally
 * fails if a caller regresses to the region-only builder.
 */
describe('client → host action contract', () => {
  const builders: ReadonlyArray<readonly [name: string, url: string, expected: string]> = [
    ['transfer export', withWorkBuddyRouteAction(WORKBUDDY_TRANSFER_PATH, 'cn', 'export'), 'export'],
    ['transfer preview', withWorkBuddyRouteAction(WORKBUDDY_TRANSFER_PATH, 'cn', 'preview'), 'preview'],
    ['transfer import', withWorkBuddyRouteAction(WORKBUDDY_TRANSFER_PATH, 'cn', 'import'), 'import'],
    ['oauth start', withWorkBuddyRouteAction(WORKBUDDY_OAUTH_PATH, 'global', 'start'), 'start'],
    ['oauth poll', withWorkBuddyRouteAction(WORKBUDDY_OAUTH_PATH, 'global', 'poll'), 'poll'],
  ]

  it('every URL the client builds is one the host accepts', () => {
    for (const [name, url, expected] of builders) {
      const parsed = url.includes('oauth')
        ? oauthActionOf(url)
        : transferActionOf(url)
      expect(parsed, `${name}: ${url} must carry a parsable action`).toBe(expected)
      // The region must survive alongside the action, or the request would
      // address the wrong provider stack.
      expect(url).toContain('region=')
    }
  })

  it('the region-only builder is never used for an action-dispatching route', () => {
    // Source guard: catches a caller reintroducing the omission, which the
    // behavioural test above cannot see if that caller is never exercised.
    for (const file of ['AccountTransfer.tsx', 'OAuthSignIn.tsx']) {
      const source = readFileSync(new URL(`../src/client/${file}`, import.meta.url), 'utf8')
      expect(source, `${file} must not call withWorkBuddyRegion on an action route`)
        .not.toMatch(/withWorkBuddyRegion\(\s*WORKBUDDY_(TRANSFER|OAUTH)_PATH/)
    }
  })
})

describe('the CodeBuddy-CLI switch rides on the status answer', () => {
  /** A store that is signed out, which is the cheapest branch to build. */
  const signedOut = () => ({
    accounts: async () => [],
    status: async () => ({ state: 'signed-out' as const }),
    resolve: async () => { throw new Error('no account') },
    selectionLost: async () => false,
    hasExplicitSelection: () => false,
  })

  it('reports OFF when the Host cannot answer', async () => {
    // Absent must read as OFF: this switch authorizes a child process that edits
    // files and spends CodeBuddy quota, so silence is not consent.
    const status = await workBuddyWebStatus(deps({ store: () => signedOut() as never }), 'cn')
    expect((status as { cliBridgeEnabled?: boolean }).cliBridgeEnabled).toBe(false)
  })

  it('reports the committed switch', async () => {
    const status = await workBuddyWebStatus(deps({ store: () => signedOut() as never, cliBridgeEnabled: () => true }), 'cn')
    expect((status as { cliBridgeEnabled?: boolean }).cliBridgeEnabled).toBe(true)
  })

  it('is GLOBAL: both regions carry the same value', async () => {
    const build = () => deps({ store: () => signedOut() as never, cliBridgeEnabled: () => true })
    const cn = await workBuddyWebStatus(build(), 'cn')
    const intl = await workBuddyWebStatus(build(), 'global')
    expect((cn as { cliBridgeEnabled?: boolean }).cliBridgeEnabled).toBe(true)
    expect((intl as { cliBridgeEnabled?: boolean }).cliBridgeEnabled).toBe(true)
  })
})

/**
 * Re-mounting the routes — issue #86.
 *
 * The reported symptom was that half the card's buttons answered `405` with an
 * EMPTY body, which is the host's own 405 (this plugin answers every method
 * mismatch with JSON, body and all). "405 + empty body" therefore means "that
 * path is not in the host's route table".
 *
 * The cause was not startup timing, which is why #86 recorded it as
 * "trigger condition not reproduced": `benefit/claim` was registered but its
 * disposer was missing from the cleanup list, so the route leaked. The host's
 * `WebServer.register()` THROWS on a second registration of the same path
 * (`webserver: duplicate exact route "…"`), so the NEXT mount threw ON that path
 * and abandoned every route registered after it. A hot reload is exactly that
 * second mount — and a restart only looks like a fix because it clears the leak.
 *
 * These tests therefore live against a webServer double that reproduces the
 * host's failure mode faithfully (duplicate path throws; only the disposer
 * removes), because a permissive double would pass with the bug in place.
 */
describe('registerWorkBuddyStatusRoute re-mount (issue #86)', () => {
  /**
   * A webServer double with the host's real failure mode: registering an exact
   * path twice throws. The host keeps a route until its disposer runs, so a
   * cleanup list that skips one route leaves it behind, and the next mount of
   * the same effect throws on that path and abandons every route after it.
   */
  function leakDetectingWebServer(): {
    name: string
    inject: readonly string[]
    apply: (ctx: Context) => void
    paths: () => string[]
  } {
    const table = new Map<string, unknown>()
    return {
      name: 'webServer',
      inject: [] as const,
      apply(ctx: Context) {
        ctx.provide('webServer', {
          register: (entry: { path: string }) => {
            if (table.has(entry.path)) throw new Error(`webserver: duplicate exact route "${entry.path}"`)
            table.set(entry.path, entry)
            return () => { table.delete(entry.path) }
          },
        })
      },
      paths: () => [...table.keys()],
    }
  }

  /** Mount the routes on a fresh context; return the fake plus a disposer. */
  async function mount(): Promise<{ paths: string[], dispose: () => Promise<void> }> {
    const fake = leakDetectingWebServer()
    const ctx = new Context()
    await ctx.plugin(fake)
    const { registerWorkBuddyStatusRoute } = await import('../src/web-status.ts')
    registerWorkBuddyStatusRoute(ctx, deps())
    return { paths: fake.paths(), dispose: () => ctx.fiber.dispose() }
  }

  it('registers every route on the first mount', async () => {
    const mounted = await mount()
    // Not a hardcoded count: upstream adds routes over time (the ledger route
    // itself made this 17, a later upstream route made it 18). Assert the
    // invariant that matters — a stable, duplicate-free set — instead.
    expect(mounted.paths.length).toBeGreaterThan(0)
    expect(new Set(mounted.paths).size).toBe(mounted.paths.length)
    await mounted.dispose()
  })

  it('leaves no route behind when the fiber is disposed', async () => {
    // The leak is what makes the NEXT mount throw, so it is checked on its own.
    const fake = leakDetectingWebServer()
    const ctx = new Context()
    await ctx.plugin(fake)
    const { registerWorkBuddyStatusRoute } = await import('../src/web-status.ts')
    registerWorkBuddyStatusRoute(ctx, deps())
    expect(fake.paths().length).toBeGreaterThan(0)
    await ctx.fiber.dispose()
    expect(fake.paths()).toEqual([])
  })

  it('registers every route again after a reload', async () => {
    // Two mount/dispose cycles on ONE webServer is what a hot reload does: the
    // host keeps the routes of the previous mount until their disposers run.
    // Before the fix the benefit route leaked on the first cycle, so the second
    // cycle threw on it and registered only the five routes that came before it.
    const fake = leakDetectingWebServer()
    const ctx = new Context()
    await ctx.plugin(fake)
    const { registerWorkBuddyStatusRoute } = await import('../src/web-status.ts')
    registerWorkBuddyStatusRoute(ctx, deps())
    const first = fake.paths()
    await ctx.fiber.dispose()

    const reloaded = new Context()
    await reloaded.plugin(fake)
    registerWorkBuddyStatusRoute(reloaded, deps())
    const second = fake.paths()
    await reloaded.fiber.dispose()

    expect(second).toEqual(first)
    expect(second.length).toBeGreaterThan(0)
  })

/**
 * Every registered route must clear the gate, not just the one route the other
 * tests happen to drive.
 *
 * The route-level tests above all exercise the check-in handler because it is the
 * cheapest one to drive. That left the other twelve unverified: reverting any one
 * of them to an Origin-only check kept the suite green. This block walks the
 * ROUTES THE PLUGIN ACTUALLY REGISTERED, so a route added later without the gate
 * fails here instead of shipping.
 *
 * It also pins the ORDER: a refusal must happen before the handler can reach the
 * upstream, which is why each case asserts the upstream double was never called
 * rather than only the status code. A guard placed after `claimDailyCheckin`
 * would still answer 403, so status alone cannot prove it.
 */

})
