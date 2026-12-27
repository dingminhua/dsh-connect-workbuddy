// @vitest-environment jsdom
/**
 * Account tools are scoped to the region that STARTED their work.
 *
 * A tab switch must not hand an old login id, preview or confirmation to the
 * other region. These tests execute the real components across a prop change:
 * the old region scope is unmounted, its in-flight requests are aborted, and
 * a response that still lands late cannot repaint the new region.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StrictMode, act } from 'react'
import { AccountTransfer } from '../src/client/AccountTransfer.tsx'
import { OAuthSignIn } from '../src/client/OAuthSignIn.tsx'
import { OAUTH_POLL_INTERVAL_MS } from '../src/status-paths.ts'
import { mount, stubFetch, t } from './pool-render-helpers.tsx'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function answer(body: unknown, status = 200): Response {
  return {
    ok: status < 400,
    status,
    json: async () => body,
  } as Response
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

function StrictOAuthSignIn(props: Parameters<typeof OAuthSignIn>[0]): ReturnType<typeof OAuthSignIn> {
  return <StrictMode><OAuthSignIn {...props} /></StrictMode>
}

describe('OAuth sign-in is bound to its starting region', () => {
  it('does not let StrictMode preflight abort a request started after mount', async () => {
    vi.stubGlobal('open', vi.fn(() => null))
    const calls = stubFetch(url => url.includes('action=start')
      ? {
          body: {
            loginId: 'L-cn',
            verificationUri: 'https://www.codebuddy.cn/login?state=cn-state',
            expiresIn: 600,
          },
        }
      : { body: { done: false } })

    const view = await mount(StrictOAuthSignIn, { t, region: 'cn' })
    await view.click(view.button('row.oauthStart'))
    await view.settle()

    expect(calls[0]?.init?.signal, 'the start fetch must carry its own live controller').toBeDefined()
    expect(calls[0]?.init?.signal?.aborted, 'StrictMode cleanup must not poison the real mount').toBe(false)
    expect(view.text()).toContain('row.oauthWaiting')
    await view.unmount()
  })

  it('allows one login at a time and closes the popup when that login is cancelled', async () => {
    const popups: { closed: boolean, opener: unknown, location: { href: string }, close: () => void }[] = []
    const open = vi.fn(() => {
      const popup = {
        closed: false,
        opener: null as unknown,
        location: { href: '' },
        close() { popup.closed = true },
      }
      popups.push(popup)
      return popup
    })
    vi.stubGlobal('open', open)
    let starts = 0
    const calls = stubFetch(url => {
      if (!url.includes('action=start')) return { body: { done: false } }
      starts += 1
      return {
        body: {
          loginId: `L-${starts}`,
          verificationUri: `https://www.codebuddy.cn/login?state=state-${starts}`,
          expiresIn: 600,
        },
      }
    })

    const view = await mount(OAuthSignIn, { t, region: 'cn' })
    await view.click(view.button('row.oauthStart'))
    await view.settle()

    const startButton = view.button('row.oauthStart')
    expect(startButton.disabled, 'a waiting login already owns the start button').toBe(true)
    await view.click(startButton)
    await view.settle()
    expect(calls.filter(call => call.url.includes('action=start'))).toHaveLength(1)

    await view.click(view.button('row.oauthCancel'))
    expect(popups[0]?.closed, 'cancel must close the browser page it opened').toBe(true)

    expect(view.button('row.oauthStart').disabled).toBe(false)
    await view.click(view.button('row.oauthStart'))
    await view.settle()
    expect(calls.filter(call => call.url.includes('action=start'))).toHaveLength(2)
    await view.unmount()
  })

  it('aborts a delayed start and closes its popup after a tab switch', async () => {
    const popup = {
      closed: false,
      opener: null as unknown,
      location: { href: '' },
      close() { this.closed = true },
    }
    vi.stubGlobal('open', vi.fn(() => popup))

    let resolveStart: ((response: Response) => void) | undefined
    let startSignal: AbortSignal | undefined
    let starts = 0
    const fetchMock = vi.fn((input: unknown, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('action=start')) {
        starts += 1
        if (starts === 1) {
          startSignal = init?.signal ?? undefined
          return new Promise<Response>(resolve => { resolveStart = resolve })
        }
        return Promise.resolve(answer({
          loginId: 'L-global',
          verificationUri: 'https://www.workbuddy.ai/login?state=global-state',
          expiresIn: 600,
        }))
      }
      return Promise.resolve(answer({ done: false }))
    })
    vi.stubGlobal('fetch', fetchMock)

    const view = await mount(OAuthSignIn, { t, region: 'cn' })
    await view.click(view.button('row.oauthStart'))
    await flushMicrotasks()
    expect(startSignal).toBeDefined()
    expect(startSignal?.aborted).toBe(false)

    await view.update({ t, region: 'global' })
    expect(startSignal?.aborted, 'the CN start request must be cancelled').toBe(true)
    expect(popup.closed, 'the CN sign-in page must not remain open').toBe(true)

    await act(async () => {
      resolveStart?.(answer({
        loginId: 'L-cn',
        verificationUri: 'https://www.codebuddy.cn/login?state=cn-state',
        expiresIn: 600,
      }))
      await Promise.resolve()
    })
    await flushMicrotasks()

    expect(view.text()).not.toContain('row.oauthWaiting')
    expect(view.container.querySelector('.dsm-workbuddy-transfer-dialog')).toBeNull()

    await view.click(view.button('row.oauthStartGlobal'))
    await view.settle()
    const lastStart = fetchMock.mock.calls
      .map(([input]) => String(input))
      .filter(url => url.includes('action=start'))
      .at(-1)
    expect(lastStart).toContain('region=global')
    expect(view.html()).toContain('https://www.workbuddy.ai/login?state=global-state')
    await view.unmount()
  })

  it('stops polling the old login id after switching tabs', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('open', vi.fn(() => null))
    const calls = stubFetch(url => url.includes('action=start')
      ? {
          body: {
            loginId: 'L-cn',
            verificationUri: 'https://www.codebuddy.cn/login?state=cn-state',
            expiresIn: 600,
          },
        }
      : { body: { done: false } })

    const view = await mount(OAuthSignIn, { t, region: 'cn' })
    await view.click(view.button('row.oauthStart'))
    await flushMicrotasks()
    expect(view.text()).toContain('row.oauthWaiting')

    await view.update({ t, region: 'global' })
    expect(view.text()).not.toContain('row.oauthWaiting')
    await act(async () => { await vi.advanceTimersByTimeAsync(OAUTH_POLL_INTERVAL_MS * 2) })
    await flushMicrotasks()

    expect(calls.some(call => call.url.includes('action=poll')), 'no poll may survive the switch').toBe(false)
    await view.unmount()
  })
})

describe('account import is bound to its preview region', () => {
  it('removes a loaded preview so it cannot be confirmed on the new tab', async () => {
    const calls = stubFetch(url => url.includes('action=preview')
      ? {
          body: {
            accounts: [{ index: 0, uid: '100000000001', nickname: '账号A', email: '', hasToken: true }],
            total: 1,
          },
        }
      : { body: {} })

    const view = await mount(AccountTransfer, { t, region: 'cn', accounts: [] })
    const input = view.container.querySelector<HTMLInputElement>('input[type=file]')
    expect(input).not.toBeNull()
    Object.defineProperty(input!, 'files', {
      value: [{ text: async () => '{"accounts":[]}' }],
      configurable: true,
    })
    await act(async () => {
      input!.dispatchEvent(new window.Event('change', { bubbles: true }))
      await Promise.resolve()
    })
    await view.settle()
    expect(view.text()).toContain('账号A')

    await view.update({ t, region: 'global', accounts: [] })
    expect(view.container.querySelector('.dsm-workbuddy-transfer-dialog')).toBeNull()
    expect(view.buttons().some(button => (button.textContent ?? '').includes('row.transferImportConfirm'))).toBe(false)
    expect(calls.some(call => call.url.includes('action=import'))).toBe(false)
    await view.unmount()
  })

  it('discards a preview and aborts its in-flight request after switching regions', async () => {
    let resolvePreview: ((response: Response) => void) | undefined
    const previewSignals: (AbortSignal | undefined)[] = []
    let previews = 0
    const fetchMock = vi.fn((input: unknown, init?: RequestInit) => {
      const url = String(input)
      if (!url.includes('action=preview')) return Promise.resolve(answer({}))
      previews += 1
      previewSignals.push(init?.signal ?? undefined)
      if (previews === 1) return new Promise<Response>(resolve => { resolvePreview = resolve })
      return Promise.resolve(answer({
        accounts: [{ index: 0, uid: '100000000001', nickname: '', email: '', hasToken: true }],
        total: 1,
      }))
    })
    vi.stubGlobal('fetch', fetchMock)

    const view = await mount(AccountTransfer, { t, region: 'cn', accounts: [] })
    const cnInput = view.container.querySelector<HTMLInputElement>('input[type=file]')
    expect(cnInput).not.toBeNull()
    Object.defineProperty(cnInput!, 'files', {
      value: [{ text: async () => '{"accounts":[]}' }],
      configurable: true,
    })
    await act(async () => {
      cnInput!.dispatchEvent(new window.Event('change', { bubbles: true }))
      await Promise.resolve()
    })
    await view.settle()
    expect(previewSignals[0]?.aborted).toBe(false)

    await view.update({ t, region: 'global', accounts: [] })
    expect(previewSignals[0]?.aborted, 'the CN preview request must be cancelled').toBe(true)
    expect(view.container.querySelector('.dsm-workbuddy-transfer-dialog')).toBeNull()

    await act(async () => {
      resolvePreview?.(answer({
        accounts: [{ index: 0, uid: '100000000001', nickname: 'CN Preview', email: '', hasToken: true }],
        total: 1,
      }))
      await Promise.resolve()
    })
    await view.settle()
    expect(view.text()).not.toContain('CN Preview')

    const globalInput = view.container.querySelector<HTMLInputElement>('input[type=file]')
    expect(globalInput).not.toBeNull()
    Object.defineProperty(globalInput!, 'files', {
      value: [{ text: async () => '{"accounts":[]}' }],
      configurable: true,
    })
    await act(async () => {
      globalInput!.dispatchEvent(new window.Event('change', { bubbles: true }))
      await Promise.resolve()
    })
    await view.settle()

    expect(String(fetchMock.mock.calls[1]?.[0])).toContain('region=global')
    expect(view.text()).toContain('row.transferPreviewTotal')
    await view.unmount()
  })
})
