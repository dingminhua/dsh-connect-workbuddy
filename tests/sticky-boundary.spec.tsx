// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createElement as h } from 'react'
import { WorkBuddyCard } from '../src/client/WorkBuddyCard.tsx'
import {
  observeStickyLayout,
  seriesLayoutCss,
  stickyScrollRootOf,
  updateStickyTabs,
} from '../src/client/series-layout.ts'
import { fakeScope, mount, stubFetch, t } from './pool-render-helpers.tsx'

afterEach(() => { vi.unstubAllGlobals() })

function usageDocument(): Record<string, unknown> {
  return {
    status: 'signed-in',
    accountId: 'account-a',
    accountName: '账号A',
    region: 'cn',
    domain: 'www.workbuddy.cn',
    tokenExpiresAtMs: Date.now() + 86_400_000,
    selectionExplicit: true,
    accounts: [{ accountId: 'account-a', accountName: '账号A' }],
    models: [{ id: 'model-a', name: 'Model A', creditMultiplier: 1 }],
    enabledModelIds: ['model-a'],
    imageModelIds: [],
    contextBudgets: {},
    credits: { total: 100, expiringSoon: 0, packages: [] },
  }
}

describe('sticky save bar boundary', () => {
  it('accounts for the negative bottom offset used to cover page padding', () => {
    const page = document.createElement('div')
    page.style.overflow = 'auto'
    const bar = document.createElement('div')
    bar.className = 'dsm-workbuddy-pool-save-bar'
    bar.style.bottom = '-48px'
    page.append(bar)
    document.body.append(page)
    vi.spyOn(page, 'getBoundingClientRect').mockReturnValue({ bottom: 600, top: 0 } as DOMRect)
    vi.spyOn(bar, 'getBoundingClientRect').mockReturnValue({ bottom: 648 } as DOMRect)
    vi.spyOn(bar, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList)
    try {
      updateStickyTabs(page)
      expect(bar.dataset.saveStuck).toBe('true')
      vi.mocked(bar.getBoundingClientRect).mockReturnValue({ bottom: 500 } as DOMRect)
      updateStickyTabs(page)
      expect(bar.dataset.saveStuck).toBe('false')
    } finally {
      page.remove()
      vi.restoreAllMocks()
    }
  })

  it('measures the Settings surface against its host scrollport, not the non-scrolling page', () => {
    const host = document.createElement('div')
    host.style.overflowY = 'auto'
    const page = document.createElement('div')
    page.className = 'dsm-workbuddy-page dsm-workbuddy-settings'
    const tabs = document.createElement('div')
    tabs.className = 'dsm-workbuddy-panels'
    tabs.setAttribute('role', 'tablist')
    const bar = document.createElement('div')
    bar.className = 'dsm-workbuddy-pool-save-bar'
    page.append(tabs, bar)
    host.append(page)
    document.body.append(host)

    Object.defineProperty(host, 'scrollTop', { configurable: true, value: 12 })
    vi.spyOn(host, 'getBoundingClientRect').mockReturnValue({ top: 100, bottom: 600 } as DOMRect)
    vi.spyOn(tabs, 'getBoundingClientRect').mockReturnValue({ top: 100 } as DOMRect)
    vi.spyOn(bar, 'getBoundingClientRect').mockReturnValue({ bottom: 600 } as DOMRect)
    vi.spyOn(bar, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList)

    try {
      expect(stickyScrollRootOf(page)).toBe(host)
      updateStickyTabs(page)
      expect(page.dataset.tabsStuck).toBe('true')
      expect(bar.dataset.saveStuck).toBe('true')

      Object.defineProperty(host, 'scrollTop', { configurable: true, value: 0 })
      updateStickyTabs(page)
      expect(page.dataset.tabsStuck).toBe('false')
    } finally {
      host.remove()
      vi.restoreAllMocks()
    }
  })

  it('measures inside the scroll root border and scrollbar inset', () => {
    const host = document.createElement('div')
    host.style.overflowY = 'auto'
    const page = document.createElement('div')
    const tabs = document.createElement('div')
    tabs.className = 'dsm-workbuddy-panels'
    tabs.setAttribute('role', 'tablist')
    const bar = document.createElement('div')
    bar.className = 'dsm-workbuddy-pool-save-bar'
    page.append(tabs, bar)
    host.append(page)
    document.body.append(host)

    Object.defineProperty(host, 'scrollTop', { configurable: true, value: 12 })
    Object.defineProperty(host, 'clientTop', { configurable: true, value: 2 })
    Object.defineProperty(host, 'clientHeight', { configurable: true, value: 494 })
    Object.defineProperty(host, 'offsetHeight', { configurable: true, value: 500 })
    vi.spyOn(host, 'getBoundingClientRect').mockReturnValue({ top: 100, bottom: 600 } as DOMRect)
    vi.spyOn(tabs, 'getBoundingClientRect').mockReturnValue({ top: 102 } as DOMRect)
    vi.spyOn(bar, 'getBoundingClientRect').mockReturnValue({ bottom: 596 } as DOMRect)
    vi.spyOn(bar, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList)

    try {
      updateStickyTabs(page)
      expect(page.dataset.tabsStuck).toBe('true')
      expect(bar.dataset.saveStuck).toBe('true')
    } finally {
      host.remove()
      vi.restoreAllMocks()
    }
  })

  it('observes the resolved scroll ancestor and removes every listener on cleanup', () => {
    const host = document.createElement('div')
    host.style.overflowY = 'auto'
    const page = document.createElement('div')
    page.className = 'dsm-workbuddy-page dsm-workbuddy-settings'
    const tabs = document.createElement('div')
    tabs.className = 'dsm-workbuddy-panels'
    tabs.setAttribute('role', 'tablist')
    page.append(tabs)
    host.append(page)
    document.body.append(host)

    Object.defineProperty(host, 'scrollTop', { configurable: true, value: 0 })
    vi.spyOn(host, 'getBoundingClientRect').mockReturnValue({ top: 100, bottom: 600 } as DOMRect)
    const tabRect = vi.spyOn(tabs, 'getBoundingClientRect')
      .mockReturnValue({ top: 200 } as DOMRect)
    const stop = observeStickyLayout(page)

    try {
      expect(page.dataset.tabsStuck).toBe('false')
      Object.defineProperty(host, 'scrollTop', { configurable: true, value: 10 })
      tabRect.mockReturnValue({ top: 100 } as DOMRect)
      host.dispatchEvent(new Event('scroll'))
      expect(page.dataset.tabsStuck).toBe('true')

      stop()
      tabRect.mockReturnValue({ top: 200 } as DOMRect)
      host.dispatchEvent(new Event('scroll'))
      expect(page.dataset.tabsStuck).toBe('true')
    } finally {
      host.remove()
      vi.restoreAllMocks()
    }
  })

  it('re-arms a ResizeObserver cleanly across StrictMode-style cleanup', () => {
    const observers: TestResizeObserver[] = []
    class TestResizeObserver implements ResizeObserver {
      disconnectCount = 0

      constructor(_callback: ResizeObserverCallback) {
        observers.push(this)
      }

      observe(_target: Element, _options?: ResizeObserverOptions): void {}

      unobserve(_target: Element): void {}

      disconnect(): void {
        this.disconnectCount += 1
      }
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver)

    const host = document.createElement('div')
    host.style.overflowY = 'auto'
    const page = document.createElement('div')
    host.append(page)
    document.body.append(host)

    try {
      const firstCleanup = observeStickyLayout(page)
      firstCleanup()
      const secondCleanup = observeStickyLayout(page)
      secondCleanup()
      expect(observers).toHaveLength(2)
      expect(observers.map(observer => observer.disconnectCount)).toEqual([1, 1])
    } finally {
      host.remove()
      vi.restoreAllMocks()
    }
  })

  it('wires the Settings card to the host column that actually scrolls it', async () => {
    stubFetch(() => ({ body: usageDocument() }))
    const Host = () => h(
      'div',
      { style: { overflowY: 'auto' } },
      h(WorkBuddyCard as never, { t, settingsScope: fakeScope(), surface: 'settings' }),
    )
    const m = await mount(Host, {})
    let live = true

    try {
      await m.settle()
      const host = m.container.firstElementChild as HTMLElement
      const page = host.querySelector<HTMLElement>('.dsm-workbuddy-settings')
      const tabs = page?.querySelector<HTMLElement>('.dsm-workbuddy-panels')
      expect(page, 'the Settings card did not render').not.toBeNull()
      expect(tabs, 'the signed-in card rendered no sticky tab strip').not.toBeNull()

      Object.defineProperty(host, 'scrollTop', { configurable: true, value: 12 })
      vi.spyOn(host, 'getBoundingClientRect').mockReturnValue({ top: 100, bottom: 600 } as DOMRect)
      const tabRect = vi.spyOn(tabs as HTMLElement, 'getBoundingClientRect')
        .mockReturnValue({ top: 100 } as DOMRect)
      host.dispatchEvent(new Event('scroll'))

      expect(page?.dataset.tabsStuck).toBe('true')
      await m.unmount()
      live = false
      Object.defineProperty(host, 'scrollTop', { configurable: true, value: 0 })
      tabRect.mockReturnValue({ top: 200 } as DOMRect)
      host.dispatchEvent(new Event('scroll'))
      expect(page?.dataset.tabsStuck, 'unmount left the host scroll listener attached').toBe('true')
    } finally {
      if (live) await m.unmount()
      vi.restoreAllMocks()
    }
  })
})

describe('sticky layout surface contract', () => {
  const css = seriesLayoutCss('workbuddy')

  function rule(selector: string): string {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp(`${escaped}\\{([^}]*)\\}`, 'u').exec(css)?.[1] ?? ''
  }

  it('derives the independent page offsets from that page’s own padding', () => {
    const page = rule('.dsm-workbuddy-page')
    expect(page).toMatch(/--dsm-series-sticky-top:\s*-28px/u)
    expect(page).toMatch(/--dsm-series-save-bottom:\s*-48px/u)
    expect(page).toMatch(/--dsm-series-sticky-bleed:\s*20px/u)
    expect(rule('.dsm-workbuddy-page .dsm-workbuddy-pool-save-bar'))
      .toMatch(/bottom:var\(--dsm-series-save-bottom/u)
  })

  it('zeros every inherited sticky offset on the Settings surface', () => {
    const settings = rule('.dsm-workbuddy-settings')
    expect(settings).toMatch(/--dsm-series-sticky-top:\s*0px/u)
    expect(settings).toMatch(/--dsm-series-save-bottom:\s*0px/u)
    expect(settings).toMatch(/--dsm-series-sticky-bleed:\s*0px/u)
    expect(rule('.dsm-workbuddy-page[data-tabs-stuck="true"] .dsm-workbuddy-panels'))
      .toMatch(/var\(--dsm-series-sticky-bleed/u)
    expect(rule('.dsm-workbuddy-page .dsm-workbuddy-pool-save-bar[data-save-stuck="true"]'))
      .toMatch(/var\(--dsm-series-sticky-bleed/u)
  })

  it('keeps narrow-screen page padding and offsets off the Settings surface', () => {
    const narrow = css.slice(css.indexOf('@media(max-width:600px)'))
    expect(narrow).toContain('.dsm-workbuddy-page.dsm-workbuddy-page:not(.dsm-workbuddy-settings)')
    const narrowPage = /\.dsm-workbuddy-page\.dsm-workbuddy-page:not\(\.dsm-workbuddy-settings\)\{([^}]*)\}/u
      .exec(narrow)?.[1] ?? ''
    expect(narrowPage).toMatch(/padding:\s*20px 16px 32px/u)
    expect(narrowPage).toMatch(/--dsm-series-sticky-top:\s*-20px/u)
    expect(narrowPage).toMatch(/--dsm-series-save-bottom:\s*-32px/u)
    expect(narrow).not.toMatch(/\.dsm-workbuddy-page \.dsm-workbuddy-pool-save-bar\{[^}]*bottom:\s*-/u)
  })
})
