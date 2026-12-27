// @vitest-environment jsdom
/**
 * Session-scoped composer balance UI (session + cn/global):
 *  - manual preference renders the preferred account's balance and marker;
 *  - auto renders its actual binding; follow renders the global current account;
 *  - unbound/undetermined renders 待选择, failed reads render 不可用;
 *  - trigger and panel mark the same account with the same rule wording;
 *  - the panel's global switch stays global, clearly labelled;
 *  - session/region switches clear the old value immediately and stale async
 *    responses cannot overwrite the newer session/region/choice;
 *  - panel closed: no per-account polling; only the selected account is read.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ComposerCredits } from '../src/client/ComposerCredits.tsx'
import { AccountMenu } from '../src/client/SessionAccount.tsx'
import { zh } from '../src/client/locales.ts'
import { notifySessionAccountChanged, subscribeSessionAccountChanged } from '../src/client/session-account-events.ts'
import { mount, stubFetch } from './pool-render-helpers.tsx'

const ID_A = 'a'.repeat(24)
const ID_B = 'b'.repeat(24)

function translator(locale: Record<string, string>): (key: string, params?: Record<string, unknown>) => string {
  return (key, params) => {
    let text = locale[key] ?? key
    for (const [name, value] of Object.entries(params ?? {})) text = text.replaceAll(`{${name}}`, String(value))
    return text
  }
}
const zhT = translator(zh as unknown as Record<string, string>)

function usageOf(total: number, accountId = ID_A, accountName = '账号A'): Record<string, unknown> {
  return {
    status: 'signed-in',
    region: 'cn',
    accountId,
    accountName,
    tokenExpiresAtMs: Date.now() + 86_400_000,
    selectionExplicit: true,
    accounts: [
      { id: ID_A, accountName: '账号A', ordinal: 1, selected: accountId === ID_A },
      { id: ID_B, accountName: '账号B', ordinal: 2, selected: accountId === ID_B },
    ],
    models: [],
    enabledModelIds: [],
    imageModelIds: [],
    contextBudgets: {},
    credits: { total, expiringSoon: 0, packages: [] },
  }
}

function accountCreditsRows(selected = ID_A) {
  return [
    { id: ID_A, accountName: '账号A', ordinal: 1, selected: selected === ID_A, credits: 647 },
    { id: ID_B, accountName: '账号B', ordinal: 2, selected: selected === ID_B, credits: 132 },
  ]
}

function scopeOf(value: unknown, writable = true): any {
  return { getSnapshot: () => ({ status: 'ready', value, writable }), subscribe: () => () => {}, set: async () => true }
}

type Balance = Record<string, unknown>
const manualB: Balance = { status: 'ready', mode: 'manual', choice: ID_B, accountId: ID_B, accountName: '账号B', ordinal: 2, credits: 132 }
const autoB: Balance = { status: 'ready', mode: 'auto', choice: 'auto', accountId: ID_B, accountName: '账号B', ordinal: 2, credits: 132 }
const followA: Balance = { status: 'ready', mode: 'follow', choice: 'follow', accountId: ID_A, accountName: '账号A', ordinal: 1, credits: 647 }
const pendingAuto: Balance = { status: 'pending', mode: 'auto', choice: 'auto', reason: 'unbound' }

function props(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { t: zhT, provider: 'workbuddy', region: 'cn', session: 's1', settingsScope: scopeOf({ accounts: {} }), ...overrides }
}

const panelText = (): string => document.body.querySelector('.dsm-workbuddy-composer-panel')?.textContent ?? ''
const rowMarkOf = (name: string): string => {
  const row = Array.from(document.body.querySelectorAll('.dsm-workbuddy-composer-panel-table tbody tr'))
    .find(node => node.querySelector('.dsm-workbuddy-composer-panel-name')?.textContent === name)
  return row?.querySelector('.dsm-workbuddy-composer-panel-mark')?.textContent ?? ''
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const responseOf = (body: unknown, status = 200): Response => ({
  ok: status < 400,
  status,
  headers: { get: () => 'application/json' },
  json: async () => body,
  text: async () => JSON.stringify(body),
}) as unknown as Response

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.querySelectorAll('.dsm-workbuddy-composer-panel').forEach(node => { node.remove() })
})

describe('session-scoped composer balance: trigger + panel consistency', () => {
  it('manual preference renders the preferred balance (not the global one) and marks the same row', async () => {
    const calls = stubFetch((url) => ({
      body: url.includes('session-account-balance')
        ? manualB
        : url.includes('account-credits')
          ? { accounts: accountCreditsRows(ID_A) }
          : usageOf(647, ID_A),
    }))
    const m = await mount(ComposerCredits as any, props())
    await m.settle()
    // Trigger: preferred account's 132 + its rule marker; never global 647.
    expect(m.text()).toContain('132')
    expect(m.text()).toContain('会话首选')
    expect(m.text()).not.toContain('647')
    expect(m.container.querySelector('.dsm-workbuddy-composer-credits-trigger')?.getAttribute('data-session-mode')).toBe('manual')

    await m.click(m.buttons()[0] as Element)
    await m.settle()
    // Panel top line names the same account + rule; row B carries the same marker.
    expect(panelText()).toContain('会话账号')
    expect(panelText()).toContain('账号B')
    expect(panelText()).toContain('会话首选')
    expect(rowMarkOf('账号B')).toContain('会话首选')
    // The global in-use marker is relabelled when a session is in scope.
    expect(rowMarkOf('账号A')).toContain('全局选用')
    expect(panelText()).not.toContain('当前选用')
    // The original global switch action is kept and explicitly labelled global.
    const switchButton = Array.from(document.body.querySelectorAll<HTMLButtonElement>('.dsm-workbuddy-composer-panel-switch'))
      .find(button => button.textContent?.includes('账号B'))
    expect(switchButton?.getAttribute('aria-label')).toContain('切换全局账号到 账号B')
    expect(panelText()).toContain('点击账号行切换的是全局账号')
    // The session read carried the session id in its POST body.
    const sessionCall = calls.find(call => call.url.includes('session-account-balance'))
    expect(JSON.parse(String(sessionCall?.init?.body))).toEqual({ session: 's1' })
    await m.unmount()
  })

  it('auto shows its actual binding; an unbound auto shows 待选择 without falling back to the global number', async () => {
    const calls = stubFetch((url) => ({
      body: url.includes('session-account-balance') ? autoB : url.includes('account-credits') ? { accounts: accountCreditsRows(ID_A) } : usageOf(647, ID_A),
    }))
    const bound = await mount(ComposerCredits as any, props())
    await bound.settle()
    expect(bound.text()).toContain('132')
    expect(bound.text()).toContain('当前绑定')
    expect(bound.text()).not.toContain('647')
    await bound.click(bound.buttons()[0] as Element)
    await bound.settle()
    expect(rowMarkOf('账号B')).toContain('当前绑定')
    expect(rowMarkOf('账号A')).toContain('全局选用')
    await bound.unmount()

    vi.unstubAllGlobals()
    const unboundCalls = stubFetch((url) => ({
      body: url.includes('session-account-balance') ? pendingAuto : url.includes('account-credits') ? { accounts: accountCreditsRows(ID_A) } : usageOf(647, ID_A),
    }))
    const pending = await mount(ComposerCredits as any, props())
    await pending.settle()
    expect(pending.text()).toContain('待选择')
    expect(pending.text()).not.toContain('647')
    expect(pending.container.querySelector('.dsm-workbuddy-composer-credits-trigger')?.getAttribute('data-session-mode')).toBe('pending')
    await pending.click(pending.buttons()[0] as Element)
    await pending.settle()
    expect(panelText()).toContain('待选择')
    // No row is marked as the session's account while unbound.
    expect(document.body.querySelectorAll('.dsm-workbuddy-composer-panel-mark-session').length).toBe(0)
    // account-credits was paid only on panel open (never before), no extra table poll
    const creditsCalls = unboundCalls.filter(call => call.url.includes('account-credits')).length
    expect(creditsCalls).toBe(1)
    await pending.unmount()
  })

  it('follow shows the global current balance and marks the global row with both 全局选用 and 跟随全局', async () => {
    stubFetch((url) => ({
      body: url.includes('session-account-balance') ? followA : url.includes('account-credits') ? { accounts: accountCreditsRows(ID_A) } : usageOf(647, ID_A),
    }))
    const m = await mount(ComposerCredits as any, props())
    await m.settle()
    expect(m.text()).toContain('647')
    expect(m.text()).toContain('跟随全局')
    await m.click(m.buttons()[0] as Element)
    await m.settle()
    const mark = rowMarkOf('账号A')
    expect(mark).toContain('全局选用')
    expect(mark).toContain('跟随全局')
    expect(rowMarkOf('账号B')).toBe('')
    await m.unmount()
  })

  it('follow-global marks the pool current row, not the saved selection, and uses that same balance', async () => {
    const followB: Balance = {
      status: 'ready', mode: 'follow', choice: 'follow', accountId: ID_B,
      accountName: '账号B', ordinal: 2, credits: 132,
    }
    const usage = usageOf(647, ID_A)
    usage['pool'] = {
      orderAccountIds: [],
      accounts: [
        { accountId: ID_A, current: false },
        { accountId: ID_B, current: true },
      ],
    }
    stubFetch((url) => ({
      body: url.includes('session-account-balance')
        ? followB
        : url.includes('account-credits')
          // The table's `selected` flag still describes the saved global A;
          // the pool document above is authoritative about who is current.
          ? { accounts: accountCreditsRows(ID_A) }
          : usage,
    }))
    const m = await mount(ComposerCredits as any, props())
    await m.settle()
    expect(m.text()).toContain('132')
    expect(m.text()).toContain('跟随全局')
    expect(m.text()).not.toContain('647')
    await m.click(m.buttons()[0] as Element)
    await m.settle()
    expect(rowMarkOf('账号B')).toContain('全局选用')
    expect(rowMarkOf('账号B')).toContain('跟随全局')
    expect(rowMarkOf('账号A')).toBe('')
    await m.unmount()
  })

  it('renders 不可用 on a failed read and clears the old value on the refresh failure', async () => {
    let mode: 'ready' | 'fail' = 'ready'
    const calls = stubFetch((url) => {
      if (url.includes('session-account-balance')) {
        return mode === 'fail' ? { status: 500, body: { error: 'boom' } } : { body: manualB }
      }
      if (url.includes('account-credits')) return { body: { accounts: accountCreditsRows(ID_A) } }
      return { body: usageOf(647, ID_A) }
    })
    const m = await mount(ComposerCredits as any, props())
    await m.settle()
    expect(m.text()).toContain('132')
    expect(m.text()).toContain('会话首选')

    // Choice changed: the next read fails. The old 132 must not linger; the
    // state becomes explicitly unavailable (never the global 647).
    mode = 'fail'
    notifySessionAccountChanged('cn', 's1')
    await m.settle()
    expect(m.text()).toContain('不可用')
    expect(m.text()).not.toContain('132')
    expect(m.text()).not.toContain('647')
    expect(m.container.querySelector('.dsm-workbuddy-composer-credits-trigger')?.getAttribute('data-session-mode')).toBe('unavailable')
    expect(calls.filter(call => call.url.includes('session-account-balance')).length).toBeGreaterThanOrEqual(2)
    await m.unmount()

    // A first read that already fails is unavailable too, never the global usage number.
    vi.unstubAllGlobals()
    stubFetch((url) => ({
      body: url.includes('session-account-balance') ? {} : url.includes('account-credits') ? { accounts: accountCreditsRows(ID_A) } : usageOf(647, ID_A),
      ...(url.includes('session-account-balance') ? { status: 200 } : {}),
    }))
    const malformed = await mount(ComposerCredits as any, props())
    await malformed.settle()
    expect(malformed.text()).toContain('不可用')
    expect(malformed.text()).not.toContain('647')
    await malformed.unmount()
  })

  it('does not read the per-account table while the panel is closed; one selected-account read per trigger', async () => {
    const calls = stubFetch((url) => ({
      body: url.includes('session-account-balance') ? manualB : url.includes('account-credits') ? { accounts: accountCreditsRows(ID_A) } : usageOf(647, ID_A),
    }))
    const m = await mount(ComposerCredits as any, props())
    await m.settle()
    expect(calls.filter(call => call.url.includes('account-credits'))).toHaveLength(0)
    expect(calls.filter(call => call.url.includes('session-account-balance'))).toHaveLength(1)
    await m.click(m.buttons()[0] as Element)
    await m.settle()
    expect(calls.filter(call => call.url.includes('account-credits'))).toHaveLength(1)
    await m.unmount()
  })
})

describe('session-scoped balance: session/region switch and stale async guards', () => {
  it('switching session clears the old value immediately and ignores the old session\'s late response', async () => {
    const balances = new Map<string, ReturnType<typeof deferred<Balance>>>()
    let firstSignal: AbortSignal | undefined
    vi.stubGlobal('fetch', async (url: any, init: any) => {
      const target = String(url)
      if (target.includes('session-account-balance')) {
        const session = JSON.parse(String(init?.body ?? '{}')).session as string
        if (session === 's1') firstSignal = init.signal
        const entry = deferred<Balance>()
        balances.set(session, entry)
        return new Promise<Response>((resolve, reject) => {
          entry.promise.then(body => resolve(responseOf(body)), () => reject(new Error('x')))
        })
      }
      if (target.includes('account-credits')) return responseOf({ accounts: accountCreditsRows(ID_A) })
      return responseOf(usageOf(647, ID_A))
    })
    const m = await mount(ComposerCredits as any, props())
    await m.settle()
    // While s1's read is pending, the trigger shows a placeholder — NOT global 647.
    expect(m.text()).toContain('—')
    expect(m.text()).not.toContain('647')
    expect(m.container.querySelector('.dsm-workbuddy-composer-credits-trigger')?.getAttribute('data-session-mode')).toBe('loading')

    await m.update(props({ session: 's2' }))
    expect(firstSignal?.aborted).toBe(true)
    await m.settle()
    expect(balances.has('s2')).toBe(true)
    // Resolve s2 first, then the old s1 late: s1 must not overwrite s2.
    balances.get('s2')?.resolve({ ...autoB, credits: 222 })
    await m.settle()
    expect(m.text()).toContain('222')
    expect(m.text()).toContain('当前绑定')
    balances.get('s1')?.resolve({ ...manualB, credits: 999 })
    await m.settle()
    expect(m.text()).toContain('222')
    expect(m.text()).not.toContain('999')
    expect(m.text()).toContain('当前绑定')
    await m.unmount()
  })

  it('switching region clears the CN reading at once, requests global, and ignores the CN late response', async () => {
    const balances = new Map<string, ReturnType<typeof deferred<Balance>>>()
    vi.stubGlobal('fetch', async (url: any, init: any) => {
      const target = String(url)
      if (target.includes('session-account-balance')) {
        const region = target.includes('region=global') ? 'global' : 'cn'
        const entry = deferred<Balance>()
        balances.set(region, entry)
        return new Promise<Response>((resolve, reject) => {
          entry.promise.then(body => resolve(responseOf(body)), () => reject(new Error('x')))
        })
      }
      if (target.includes('account-credits')) return responseOf({ accounts: accountCreditsRows(ID_A) })
      return responseOf(usageOf(647, ID_A))
    })
    const m = await mount(ComposerCredits as any, props())
    await m.settle()
    balances.get('cn')?.resolve(manualB)
    await m.settle()
    expect(m.text()).toContain('132')

    await m.update(props({ provider: 'workbuddy-global', region: 'global' }))
    await m.settle()
    expect(balances.has('global')).toBe(true)
    // Old CN number is cleared while the global read is still pending.
    expect(m.text()).toContain('—')
    expect(m.text()).not.toContain('132')
    balances.get('global')?.resolve({ status: 'ready', mode: 'auto', choice: 'auto', accountId: ID_A, accountName: '账号A', ordinal: 1, credits: 555 })
    await m.settle()
    expect(m.text()).toContain('WB AI')
    expect(m.text()).toContain('555')
    // A late CN response after the region switch must be ignored.
    balances.get('cn')?.resolve({ ...manualB, credits: 132 })
    await m.settle()
    expect(m.text()).toContain('555')
    expect(m.text()).not.toContain('132')
    await m.unmount()
  })

  it('a session-menu choice change clears the old balance before the new read resolves', async () => {
    const balances: Array<ReturnType<typeof deferred<Balance>>> = []
    vi.stubGlobal('fetch', async (url: any, init: any) => {
      const target = String(url)
      if (target.includes('session-account-balance')) {
        const entry = deferred<Balance>()
        balances.push(entry)
        return new Promise<Response>((resolve, reject) => {
          entry.promise.then(body => resolve(responseOf(body)), () => reject(new Error('x')))
        })
      }
      if (target.includes('account-credits')) return responseOf({ accounts: accountCreditsRows(ID_A) })
      return responseOf(usageOf(647, ID_A))
    })
    const m = await mount(ComposerCredits as any, props())
    await m.settle()
    balances[0]?.resolve(manualB)
    await m.settle()
    expect(m.text()).toContain('132')

    notifySessionAccountChanged('cn', 's1')
    await m.settle()
    // Immediately cleared, before the replacement request answers.
    expect(m.text()).toContain('—')
    expect(m.text()).not.toContain('132')
    balances[1]?.resolve(followA)
    await m.settle()
    expect(m.text()).toContain('647')
    expect(m.text()).toContain('跟随全局')
    await m.unmount()
  })
})

describe('global switch stays global and session-menu integration', () => {
  it('clicking a panel row still switches the GLOBAL account and re-reads the followed balance', async () => {
    const posted: any[] = []
    let balanceReads = 0
    vi.stubGlobal('fetch', async (url: any, init: any) => {
      const target = String(url)
      if (target.includes('__save')) {
        const body = JSON.parse(String(init?.body ?? '{}'))
        posted.push(body)
        // The __save answer for the accounts field IS the field's stored map.
        return responseOf({ ok: true, value: { cn: ID_B } })
      }
      if (target.includes('session-account-balance')) {
        balanceReads += 1
        const entry = deferred<Balance>()
        // Expose each read so the test can resolve them in order.
        balanceQueue.push(entry)
        return new Promise<Response>((resolve, reject) => {
          entry.promise.then(body => resolve(responseOf(body)), () => reject(new Error('x')))
        })
      }
      if (target.includes('account-credits')) {
        const afterSwitch = posted.length > 0
        return responseOf({ accounts: accountCreditsRows(afterSwitch ? ID_B : ID_A) })
      }
      return responseOf(usageOf(posted.length > 0 ? 132 : 647, posted.length > 0 ? ID_B : ID_A, posted.length > 0 ? '账号B' : '账号A'))
    })
    const balanceQueue: Array<ReturnType<typeof deferred<Balance>>> = []
    const m = await mount(ComposerCredits as any, props())
    await m.settle()
    balanceQueue[0]?.resolve(followA)
    await m.settle()
    expect(m.text()).toContain('647')
    await m.click(m.buttons()[0] as Element)
    await m.settle()

    const rowButton = Array.from(document.body.querySelectorAll<HTMLButtonElement>('.dsm-workbuddy-composer-panel-switch'))
      .find(button => button.textContent?.includes('账号B'))
    expect(rowButton?.getAttribute('aria-label')).toContain('切换全局账号到 账号B')
    await m.click(rowButton as Element)
    await m.settle()
    // The write is still the global account slot.
    const save = posted.find(body => body.field === 'accounts')
    expect(save?.value.cn).toBe(ID_B)
    // While the post-switch session read is pending, the old 647 is cleared.
    expect(balanceReads).toBeGreaterThanOrEqual(2)
    expect(m.text()).toContain('—')
    expect(m.text()).not.toContain('647')
    balanceQueue.at(-1)?.resolve({ status: 'ready', mode: 'follow', choice: 'follow', accountId: ID_B, accountName: '账号B', ordinal: 2, credits: 132 })
    await m.settle()
    expect(m.text()).toContain('132')
    expect(m.text()).toContain('跟随全局')
    await m.unmount()
  })

  it('a failed global switch cannot mark another session unavailable', async () => {
    const save = deferred<Response>()
    let requested = false
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (String(url).includes('__save')) { requested = true; return save.promise }
      if (String(url).includes('session-account-balance')) {
        return responseOf(JSON.parse(String(init?.body)).session === 's1' ? followA : manualB)
      }
      if (String(url).includes('account-credits')) return responseOf({ accounts: accountCreditsRows() })
      return responseOf(usageOf(647, ID_A))
    })
    const m = await mount(ComposerCredits as any, props())
    try {
      await m.settle()
      await m.click(m.buttons()[0] as Element)
      await m.settle()
      const button = document.body.querySelector('.dsm-workbuddy-composer-panel-switch[aria-label*="账号B"]')
      await m.click(button as Element)
      expect(requested).toBe(true)
      await m.update(props({ session: 's2' }))
      await m.settle()
      expect(m.text()).toContain('132')
      save.reject(new Error('test refusal'))
      await m.settle()
      expect(m.text()).toContain('132')
      expect(m.text()).not.toContain('不可用')
    } finally { await m.unmount() }
  })

  it('the session account menu notifies the composer for the same session and region after saving', async () => {
    const menu = {
      main: 'follow', child: 'inherit', choice: ID_A, served: undefined, pool: true,
      accounts: [
        { id: ID_A, accountName: '账号A', ordinal: 1, available: true },
        { id: ID_B, accountName: '账号B', ordinal: 2, available: true },
      ],
    }
    let requested = menu.choice
    stubFetch((url, init) => {
      void url
      const body = JSON.parse(String(init?.body ?? '{}'))
      if (typeof body.value === 'string') requested = body.value
      return { body: { ...menu, choice: requested } }
    })
    const seen: Array<{ region: string; session?: string }> = []
    const unsubscribe = subscribeSessionAccountChanged(detail => { seen.push(detail) })
    const owner = {
      session: 'session-7', t: zhT, locked: false, dismiss: vi.fn(), reportFailure: vi.fn(),
      useProjection: () => ({ next: { provider: 'workbuddy', model: 'hy4flash-free' } }),
    }
    const m = await mount(AccountMenu as any, owner)
    await m.settle()
    // The trigger is a host-style menu row now: title and value are separate
    // spans, so its text has no separator between them.
    const trigger = m.container.querySelector<HTMLButtonElement>('.dsm-workbuddy-session-trigger')
    expect(trigger?.textContent).toContain('账号A')
    await m.click(trigger as Element)
    await m.settle()
    const option = Array.from(m.container.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'))
      .find(button => button.textContent?.includes('账号B'))
    await m.click(option as Element)
    await m.settle()
    expect(seen).toEqual([{ region: 'cn', session: 'session-7' }])
    unsubscribe()
    await m.unmount()
  })
})
