// @vitest-environment jsdom
/**
 * #541 — user-visible alias behaviour, rendered through the real components
 * and the real zh/en copy: account page editor (save/clear/validation),
 * 「alias · full name」 labels, unmasked upstream names, numbered fallback in
 * management order, and the session/subtask account menus.
 */
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AccountPool } from '../src/client/AccountPool.tsx'
import { AccountChoices, AccountMenu, resetSessionAccountCache } from '../src/client/SessionAccount.tsx'
import { en, zh } from '../src/client/locales.ts'
import { WORKBUDDY_ACCOUNT_CSS } from '../src/client/account-styles.ts'
import { WORKBUDDY_CARD_CSS } from '../src/client/styles.ts'
import { accountOf, fakeScope, mount, poolOf, stubFetch } from './pool-render-helpers.tsx'

afterEach(() => { vi.unstubAllGlobals() })
beforeEach(() => { resetSessionAccountCache() })

function translator(locale: Record<string, string>): (key: string, params?: Record<string, unknown>) => string {
  return (key, params) => {
    let text = locale[key] ?? key
    for (const [name, value] of Object.entries(params ?? {})) text = text.replaceAll(`{${name}}`, String(value))
    return text
  }
}
const zhT = translator(zh as unknown as Record<string, string>)
const enT = translator(en as unknown as Record<string, string>)

const ID_1 = 'a'.repeat(24)
const ID_2 = 'b'.repeat(24)

const ACCOUNTS = [
  accountOf({ accountId: ID_1, accountName: '账号A', ordinal: 1, current: true, member: true }),
  accountOf({ accountId: ID_2, accountName: '账号B', ordinal: 2, current: false, member: true }),
]

function poolProps(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    t: zhT,
    region: 'cn',
    settingsScope: fakeScope({}),
    pool: poolOf({
      enabled: false,
      memberAccountIds: [ID_1, ID_2],
      effectiveMemberAccountIds: [ID_1, ID_2],
      accounts: ACCOUNTS,
    }),
    onSelectAccount: vi.fn(),
    ...overrides,
  }
}

function rowNames(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll('.dsm-workbuddy-pool-account-name b')).map(node => node.textContent ?? '')
}

function aliasRows(container: HTMLElement): HTMLElement[] {
  return Array.from(container.ownerDocument.querySelectorAll<HTMLElement>('.dsm-workbuddy-pool-alias-popover'))
}

/** The last matching rule is the one that wins the cascade for these selectors. */
function lastRuleOf(css: string, selector: string): string {
  let index = -1
  let last = -1
  while ((index = css.indexOf(selector, index + 1)) >= 0) last = index
  expect(last, `${selector} disappeared from the stylesheet`).toBeGreaterThanOrEqual(0)
  return css.slice(last, css.indexOf('}', last))
}

function accountRow(container: HTMLElement, name: string): HTMLElement {
  const row = Array.from(container.querySelectorAll<HTMLElement>('.dsm-workbuddy-pool-row'))
    .find(candidate => (candidate.querySelector('.dsm-workbuddy-pool-account-name b')?.textContent ?? '').includes(name))
  if (row === undefined) throw new Error(`account row not found: ${name}`)
  return row
}

async function openAliasEditor(m: Awaited<ReturnType<typeof mount>>, name: string): Promise<HTMLElement> {
  const trigger = accountRow(m.container, name).querySelector<HTMLButtonElement>('.dsm-workbuddy-pool-alias-edit')
  if (trigger === null) throw new Error(`alias edit trigger not found: ${name}`)
  await m.click(trigger)
  await m.settle()
  const row = aliasRows(m.container)[0]
  if (row === undefined) throw new Error(`alias editor did not open: ${name}`)
  return row
}

describe('#541 account page aliases', () => {
  it('shows full upstream names unmasked and “alias · full name” when an alias is set', async () => {
    const m = await mount(AccountPool, poolProps({
      pool: poolOf({
        enabled: false,
        memberAccountIds: [ID_2, ID_1],
        effectiveMemberAccountIds: [ID_2, ID_1],
        accounts: [
          accountOf({ accountId: ID_2, accountName: '账号B', ordinal: 2, current: false, member: true }),
          accountOf({ accountId: ID_1, accountName: '账号A', alias: '工作', ordinal: 1, current: true, member: true }),
        ],
      }),
    }))
    // Pool table keeps its own order (B then A), labels follow alias rules.
    expect(rowNames(m.container)).toEqual(['账号B', '工作 · 账号A'])
    expect(m.text()).not.toContain('***')
    // The manual picker shows the same alias-aware labels in pool order.
    const options = Array.from(m.container.querySelectorAll<HTMLOptionElement>('.dsm-workbuddy-pool-account-select option'))
    expect(options.map(option => option.textContent)).toEqual(['账号B', '工作 · 账号A'])
    // Alias editing is embedded in the account's own row, not a second list.
    expect(aliasRows(m.container)).toHaveLength(0)
    const editor = await openAliasEditor(m, '账号A')
    expect(aliasRows(m.container)).toHaveLength(1)
    expect(editor.closest('.dsm-workbuddy-pool-row')).toBeNull()
    expect(accountRow(m.container, '账号A').querySelector('.dsm-workbuddy-pool-alias-edit')?.getAttribute('aria-expanded')).toBe('true')
    expect(editor.textContent).toContain('登录账号：账号A')
    // The inline editor never carries the internal id (not even as an
    // attribute); the surrounding picker may use it only as an option value.
    const editorHtml = editor.outerHTML
    expect(editorHtml).not.toContain(ID_1)
    expect(editorHtml).not.toContain(ID_2)
    expect(m.text()).not.toContain(ID_1)
    expect(m.text()).not.toContain(ID_2)
    await m.click(editor.querySelector('.dsm-workbuddy-pool-alias-cancel') as Element)
    expect(aliasRows(m.container)).toHaveLength(0)
    await m.unmount()

    // With the pool on, the current badge uses the same label.
    const active = await mount(AccountPool, poolProps({
      pool: poolOf({
        enabled: true,
        memberAccountIds: [ID_1],
        effectiveMemberAccountIds: [ID_1],
        accounts: [accountOf({ accountId: ID_1, accountName: '账号A', alias: '工作', ordinal: 1, current: true, member: true })],
      }),
    }))
    expect(active.container.querySelector('.dsm-workbuddy-pool-current-badge')?.textContent).toContain('工作 · 账号A')
    await active.unmount()
  })

  it('falls back to the management-list number only for an empty upstream name', async () => {
    const m = await mount(AccountPool, poolProps({
      pool: poolOf({
        enabled: false,
        memberAccountIds: [ID_2, ID_1],
        effectiveMemberAccountIds: [ID_2, ID_1],
        // Pool order is B then A; ordinals come from the account-management list.
        accounts: [
          accountOf({ accountId: ID_2, accountName: '', ordinal: 2, current: false, member: true }),
          accountOf({ accountId: ID_1, accountName: '', ordinal: 1, current: true, member: true }),
        ],
      }),
    }))
    expect(rowNames(m.container)).toEqual(['账号 2', '账号 1'])
    const editor = await openAliasEditor(m, '账号 1')
    expect(editor.textContent).toContain('登录账号：账号 1')
    expect(editor.closest('.dsm-workbuddy-pool-row')).toBeNull()
    await m.unmount()

    const english = await mount(AccountPool, poolProps({
      t: enT,
      pool: poolOf({
        enabled: false,
        memberAccountIds: [ID_2, ID_1],
        effectiveMemberAccountIds: [ID_2, ID_1],
        accounts: [
          accountOf({ accountId: ID_2, accountName: '', ordinal: 2, current: false, member: true }),
          accountOf({ accountId: ID_1, accountName: '', ordinal: 1, current: true, member: true }),
        ],
      }),
    }))
    expect(rowNames(english.container)).toEqual(['Account 2', 'Account 1'])
    expect(english.container.querySelector('[aria-label="Edit alias for Account 1"]')).not.toBeNull()
    const englishEditor = await openAliasEditor(english, 'Account 1')
    expect(englishEditor.textContent).toContain('Signed-in account: Account 1')
    const englishButtons = Array.from(englishEditor.querySelectorAll('button')).map(button => button.textContent)
    expect(englishButtons).toContain('Save alias')
    expect(englishButtons).toContain('Clear alias')
    expect(englishButtons).toContain('Cancel')
    await english.unmount()
  })

  it('saves the trimmed alias via the protected route, updates every label and clears back to the full name', async () => {
    const onRefresh = vi.fn(async () => true)
    let mode: 'save' | 'clear' = 'save'
    const calls = stubFetch((url, init) => {
      expect(url).toContain('/plugins/dsh-connect-workbuddy/account-alias')
      expect(url).toContain('region=cn')
      expect(init.method).toBe('POST')
      const body = JSON.parse(init.body)
      if (mode === 'clear') {
        expect(body).toEqual({ accountId: ID_1, alias: null })
        return { body: { accountId: ID_1, alias: null } }
      }
      expect(body).toEqual({ accountId: ID_1, alias: '工作' })
      return { body: { accountId: ID_1, alias: '工作' } }
    })
    const m = await mount(AccountPool, poolProps({ onRefresh }))
    let editor = await openAliasEditor(m, '账号A')
    let input = editor.querySelector<HTMLInputElement>('.dsm-workbuddy-pool-alias-input')
    if (input === null) throw new Error('alias input missing')
    expect(input.getAttribute('aria-label')).toBe('“账号A”的别名')
    await m.typeInto(input, '  工作  ')
    await m.click(editor.querySelector('.dsm-workbuddy-pool-alias-save') as Element)
    await m.settle()
    expect(calls).toHaveLength(1)
    expect(rowNames(m.container)).toEqual(['工作 · 账号A', '账号B'])
    expect(onRefresh).toHaveBeenCalledTimes(1)
    // Saving closes the inline editor and leaves the row itself updated.
    expect(aliasRows(m.container)).toHaveLength(0)
    // The same label reaches the manual account picker.
    const selectedOption = m.container.querySelector<HTMLOptionElement>('.dsm-workbuddy-pool-account-select option:checked')
    expect(selectedOption?.textContent).toBe('工作 · 账号A')

    mode = 'clear'
    editor = await openAliasEditor(m, '账号A')
    input = editor.querySelector<HTMLInputElement>('.dsm-workbuddy-pool-alias-input') as HTMLInputElement
    expect(input.value).toBe('工作')
    await m.click(editor.querySelector('.dsm-workbuddy-pool-alias-clear') as Element)
    await m.settle()
    expect(calls).toHaveLength(2)
    expect(rowNames(m.container)).toEqual(['账号A', '账号B'])
    expect(aliasRows(m.container)).toHaveLength(0)
    await m.unmount()
  })

  it('shows the stored collision number returned by the Host and allows clearing it', async () => {
    stubFetch(() => ({ body: { accountId: ID_1, alias: '工作 2' } }))
    const m = await mount(AccountPool, poolProps())
    let editor = await openAliasEditor(m, '账号A')
    const input = editor.querySelector<HTMLInputElement>('.dsm-workbuddy-pool-alias-input') as HTMLInputElement
    await m.typeInto(input, '工作')
    await m.click(editor.querySelector('.dsm-workbuddy-pool-alias-save') as Element)
    await m.settle()
    expect(rowNames(m.container)).toEqual(['工作 2 · 账号A', '账号B'])
    expect(aliasRows(m.container)).toHaveLength(0)
    editor = await openAliasEditor(m, '账号A')
    expect(editor.querySelector<HTMLInputElement>('.dsm-workbuddy-pool-alias-input')?.value).toBe('工作 2')
    await m.unmount()
  })

  it('retires a local alias override when a newer Host value arrives', async () => {
    stubFetch(() => ({ body: { accountId: ID_1, alias: '工作' } }))
    const props = poolProps()
    const m = await mount(AccountPool, props)
    const editor = await openAliasEditor(m, '账号A')
    const input = editor.querySelector<HTMLInputElement>('.dsm-workbuddy-pool-alias-input') as HTMLInputElement
    await m.typeInto(input, '工作')
    await m.click(editor.querySelector('.dsm-workbuddy-pool-alias-save') as Element)
    await m.settle()
    expect(rowNames(m.container)).toEqual(['工作 · 账号A', '账号B'])

    await m.update(poolProps({
      pool: poolOf({
        enabled: false,
        memberAccountIds: [ID_1, ID_2],
        effectiveMemberAccountIds: [ID_1, ID_2],
        accounts: [
          accountOf({ accountId: ID_1, accountName: '账号A', alias: '旅行', ordinal: 1, current: true, member: true }),
          accountOf({ accountId: ID_2, accountName: '账号B', ordinal: 2, current: false, member: true }),
        ],
      }),
    }))
    expect(rowNames(m.container)).toEqual(['旅行 · 账号A', '账号B'])
    await m.unmount()
  })

  it('rejects invalid input client-side with localized copy and sends no request', async () => {
    const calls = stubFetch(() => ({ body: { accountId: ID_1, alias: 'never' } }))
    const m = await mount(AccountPool, poolProps())
    const row = await openAliasEditor(m, '账号A')
    const input = row.querySelector<HTMLInputElement>('.dsm-workbuddy-pool-alias-input') as HTMLInputElement
    const save = row.querySelector('.dsm-workbuddy-pool-alias-save') as HTMLButtonElement
    await m.typeInto(input, 'x'.repeat(33))
    await m.click(save)
    expect(calls).toHaveLength(0)
    expect(row.querySelector('[role="alert"]')?.textContent).toBe('最多 32 个可见字符。')
    await m.typeInto(input, 'a\u202Eb')
    await m.click(save)
    expect(calls).toHaveLength(0)
    expect(row.querySelector('[role="alert"]')?.textContent).toBe('不允许双向文本覆盖字符。')
    await m.typeInto(input, 'a\u0000b')
    await m.click(save)
    expect(calls).toHaveLength(0)
    expect(row.querySelector('[role="alert"]')?.textContent).toBe('不允许控制字符或不可见字符。')
    await m.unmount()

    // English wording for the same guard.
    const english = await mount(AccountPool, poolProps({ t: enT }))
    const enRow = await openAliasEditor(english, '账号A')
    const enInput = enRow.querySelector<HTMLInputElement>('.dsm-workbuddy-pool-alias-input') as HTMLInputElement
    await english.typeInto(enInput, 'a\u202Eb')
    await english.click(enRow.querySelector('.dsm-workbuddy-pool-alias-save') as Element)
    expect(enRow.querySelector('[role="alert"]')?.textContent).toBe('Bidirectional override characters are not allowed.')
    await english.unmount()
  })

  it('maps Host validation/account errors to localized alerts', async () => {
    stubFetch((_url, init) => {
      const body = JSON.parse(init.body) as { accountId: string }
      if (body.accountId === ID_1) return { status: 400, body: { error: 'invalid-account-alias', reason: 'control' } }
      return { status: 404, body: { error: 'account-not-found' } }
    })
    const m = await mount(AccountPool, poolProps())
    let row = await openAliasEditor(m, '账号A')
    const input1 = row.querySelector<HTMLInputElement>('.dsm-workbuddy-pool-alias-input') as HTMLInputElement
    await m.typeInto(input1, '工作')
    await m.click(row.querySelector('.dsm-workbuddy-pool-alias-save') as Element)
    await m.settle()
    expect(row.querySelector('[role="alert"]')?.textContent).toBe('不允许控制字符或不可见字符。')
    row = await openAliasEditor(m, '账号B')
    const input2 = row.querySelector<HTMLInputElement>('.dsm-workbuddy-pool-alias-input') as HTMLInputElement
    await m.typeInto(input2, '工作')
    await m.click(row.querySelector('.dsm-workbuddy-pool-alias-save') as Element)
    await m.settle()
    expect(row.querySelector('[role="alert"]')?.textContent).toBe('该账号已不在本机登录列表中。')
    await m.unmount()
  })

  it('closes the popconfirm when the page behind it is clicked', async () => {
    stubFetch(() => ({ body: {} }))
    const m = await mount(AccountPool, poolProps())
    const editor = await openAliasEditor(m, '账号A')
    expect(editor.closest('.dsm-workbuddy-pool-row')).toBeNull()
    await m.click(document.body)
    expect(aliasRows(m.container)).toHaveLength(0)
    await m.unmount()
  })

  it('keeps an in-flight save open through Escape, outside clicks, scroll and resize, then shows its failure', async () => {
    let rejectFetch: ((error: Error) => void) | undefined
    vi.stubGlobal('fetch', vi.fn(() => new Promise((_resolve, reject) => { rejectFetch = reject })))
    const m = await mount(AccountPool, poolProps())
    try {
      const trigger = accountRow(m.container, '账号A').querySelector<HTMLButtonElement>('.dsm-workbuddy-pool-alias-edit')
      if (trigger === null) throw new Error('alias trigger missing')
      const editor = await openAliasEditor(m, '账号A')
      const input = editor.querySelector<HTMLInputElement>('.dsm-workbuddy-pool-alias-input')
      if (input === null) throw new Error('alias input missing')
      await m.typeInto(input, '工作')
      await m.click(editor.querySelector('.dsm-workbuddy-pool-alias-save') as Element)
      expect(trigger.disabled, 'the pencil cannot toggle the popover while its write is pending').toBe(true)

      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
        window.dispatchEvent(new Event('scroll'))
        window.dispatchEvent(new Event('resize'))
        document.body.dispatchEvent(new Event('pointerdown', { bubbles: true, cancelable: true }))
        document.body.dispatchEvent(new Event('click', { bubbles: true, cancelable: true }))
      })
      expect(aliasRows(m.container), 'none of the close paths may unmount the failure surface').toHaveLength(1)

      await act(async () => { rejectFetch?.(new Error('offline')) })
      await m.settle()
      expect(editor.querySelector('[role="alert"]')?.textContent).toContain('无法保存别名：offline')
      expect(trigger.disabled).toBe(false)
    } finally { await m.unmount() }
  })

  it('returns keyboard focus to the pencil after Escape closes the popover', async () => {
    stubFetch(() => ({ body: {} }))
    const m = await mount(AccountPool, poolProps())
    try {
      const trigger = accountRow(m.container, '账号A').querySelector<HTMLButtonElement>('.dsm-workbuddy-pool-alias-edit')
      if (trigger === null) throw new Error('alias trigger missing')
      await openAliasEditor(m, '账号A')
      await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
      await m.settle()
      expect(aliasRows(m.container)).toHaveLength(0)
      expect(document.activeElement).toBe(trigger)
    } finally { await m.unmount() }
  })
})

describe('#613 alias popover viewport geometry', () => {
  const originalWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth')
  const originalHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight')

  afterEach(() => {
    vi.restoreAllMocks()
    if (originalWidth !== undefined) Object.defineProperty(window, 'innerWidth', originalWidth)
    if (originalHeight !== undefined) Object.defineProperty(window, 'innerHeight', originalHeight)
  })

  function setViewport(width: number, height: number): void {
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width })
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: height })
  }

  function rect(overrides: Partial<DOMRect>): DOMRect {
    const left = overrides.left ?? 0
    const top = overrides.top ?? 0
    const width = overrides.width ?? 0
    const height = overrides.height ?? 0
    const right = overrides.right ?? left + width
    const bottom = overrides.bottom ?? top + height
    return {
      x: left,
      y: top,
      left,
      top,
      right,
      bottom,
      width,
      height,
      toJSON: () => ({}),
    } as DOMRect
  }

  /** jsdom has no layout engine, so give the rendered popover a height. */
  function stubPopoverHeight(getHeight: () => number): void {
    const original = HTMLElement.prototype.getBoundingClientRect
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('dsm-workbuddy-pool-alias-popover')) {
        return rect({ width: 320, height: getHeight() })
      }
      return original.call(this)
    })
  }

  async function openAt(
    m: Awaited<ReturnType<typeof mount>>,
    name: string,
    anchor: { top: number; bottom: number; left?: number; right?: number },
  ): Promise<HTMLElement> {
    const trigger = accountRow(m.container, name).querySelector<HTMLButtonElement>('.dsm-workbuddy-pool-alias-edit')
    if (trigger === null) throw new Error(`alias trigger missing: ${name}`)
    const left = anchor.left ?? 100
    const right = anchor.right ?? 120
    trigger.getBoundingClientRect = () => rect({
      top: anchor.top,
      bottom: anchor.bottom,
      left,
      right,
      width: right - left,
      height: anchor.bottom - anchor.top,
    })
    await m.click(trigger)
    await m.settle()
    const popover = aliasRows(m.container)[0]
    if (popover === undefined) throw new Error(`alias popover missing: ${name}`)
    return popover
  }

  function topOf(popover: HTMLElement): number {
    return Number.parseFloat(popover.style.top)
  }

  it('clamps a top placement into the viewport when the anchor is below it', async () => {
    stubFetch(() => ({ body: {} }))
    setViewport(1024, 600)
    const m = await mount(AccountPool, poolProps())
    try {
      const popover = await openAt(m, '账号A', { top: 900, bottom: 920, left: 100, right: 120 })
      expect(popover.getAttribute('data-placement')).toBe('top')
      expect(topOf(popover)).toBe(600 - 178 - 8)
      expect(topOf(popover) + 178).toBeLessThanOrEqual(600 - 8)
    } finally { await m.unmount() }
  })

  it('clamps a bottom placement into the viewport when the anchor is above it', async () => {
    stubFetch(() => ({ body: {} }))
    setViewport(1024, 600)
    const m = await mount(AccountPool, poolProps())
    try {
      const popover = await openAt(m, '账号A', { top: -300, bottom: -280, left: 100, right: 120 })
      expect(popover.getAttribute('data-placement')).toBe('bottom')
      expect(topOf(popover)).toBe(8)
    } finally { await m.unmount() }
  })

  it('uses the measured height, re-measures after the alert appears and clamps again', async () => {
    let popoverHeight = 178
    stubPopoverHeight(() => popoverHeight)
    stubFetch(() => ({ body: {} }))
    setViewport(1024, 400)
    const m = await mount(AccountPool, poolProps())
    try {
      const popover = await openAt(m, '账号A', { top: 80, bottom: 100, left: 20, right: 40 })
      expect(popover.getAttribute('data-placement')).toBe('bottom')
      expect(topOf(popover)).toBe(106)
      const input = popover.querySelector<HTMLInputElement>('.dsm-workbuddy-pool-alias-input')
      if (input === null) throw new Error('alias input missing')
      await m.typeInto(input, 'x'.repeat(33))
      popoverHeight = 300
      await m.click(popover.querySelector('.dsm-workbuddy-pool-alias-save') as Element)
      expect(popover.querySelector('[role="alert"]')).not.toBeNull()
      expect(popover.getAttribute('data-placement')).toBe('bottom')
      expect(topOf(popover)).toBe(92)
      expect(topOf(popover) + 300).toBeLessThanOrEqual(400 - 8)
    } finally { await m.unmount() }
  })

  it('re-clamps on resize while a save is in flight and keeps the save lock intact', async () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})))
    setViewport(1024, 600)
    const m = await mount(AccountPool, poolProps())
    try {
      const popover = await openAt(m, '账号A', { top: 500, bottom: 520, left: 100, right: 120 })
      expect(popover.getAttribute('data-placement')).toBe('top')
      expect(topOf(popover)).toBe(316)
      const input = popover.querySelector<HTMLInputElement>('.dsm-workbuddy-pool-alias-input')
      if (input === null) throw new Error('alias input missing')
      await m.typeInto(input, '工作')
      await m.click(popover.querySelector('.dsm-workbuddy-pool-alias-save') as Element)
      expect(input.disabled).toBe(true)
      expect((popover.querySelector('.dsm-workbuddy-pool-alias-save') as HTMLButtonElement).disabled).toBe(true)

      setViewport(1024, 400)
      await act(async () => {
        window.dispatchEvent(new Event('resize'))
        window.dispatchEvent(new Event('scroll'))
      })
      expect(aliasRows(m.container)).toHaveLength(1)
      expect(topOf(popover)).toBe(400 - 178 - 8)
      expect(topOf(popover) + 178).toBeLessThanOrEqual(400 - 8)
      expect(input.disabled).toBe(true)
      expect((popover.querySelector('.dsm-workbuddy-pool-alias-save') as HTMLButtonElement).disabled).toBe(true)
    } finally { await m.unmount() }
  })
})

describe('account stylesheet bundle and final cascade', () => {
  it('includes the account-layout stylesheet in the real exported bundle', () => {
    expect(WORKBUDDY_CARD_CSS).toContain(WORKBUDDY_ACCOUNT_CSS)
  })

  it('uses the final account-tab cascade for both current badges', () => {
    // The compact account tab intentionally replaces the legacy filled-green
    // badges with a subtle success tint and normal text ink. Assert the LAST
    // matching rule: checking the first occurrence only proved that the old
    // rule still existed while the newer override could be changed freely.
    for (const selector of [
      '.dsm-workbuddy-pool-current-badge{',
      '.dsm-workbuddy-pool-account-name .dsm-workbuddy-pool-current-tag{',
    ]) {
      const rule = lastRuleOf(WORKBUDDY_CARD_CSS, selector)
      expect(rule, `${selector} lost the success tint`).toContain('var(--wb-success)')
      expect(rule, `${selector} ink is not the final text token`).toContain('color:var(--wb-text)')
      expect(rule, `${selector} fell back to the legacy white ink`).not.toContain('color:#fff')
      expect(rule, `${selector} still carries the pale-blue tint`).not.toContain('rgba(86,134,254,.16)')
    }
  })
})

function menuOf(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    main: 'follow',
    child: 'inherit',
    choice: 'follow',
    pool: true,
    accounts: [
      { id: ID_1, accountName: '账号A', alias: '工作', ordinal: 1, label: 'legacy-masked' },
      { id: ID_2, accountName: '账号B', ordinal: 2, label: 'legacy-masked' },
    ],
    ...overrides,
  }
}

function menuOwner(provider: string, model: string, session = 'session-cache-key') {
  return {
    session,
    t: zhT,
    locked: false,
    dismiss: vi.fn(),
    reportFailure: vi.fn(),
    useProjection: () => ({ next: { provider, model } }),
  }
}

describe('#541 session and subtask account options', () => {
  it('shows full names and alias · full name in the main session menu and subtask defaults', async () => {
    stubFetch(() => ({ body: menuOf() }))
    const m = await mount(AccountChoices as any, { region: 'cn', t: zhT })
    await m.settle()
    const selects = Array.from(m.container.querySelectorAll('select'))
    expect(selects).toHaveLength(2)
    for (const select of selects) {
      const labels = Array.from(select.querySelectorAll('option')).map(option => option.textContent)
      expect(labels).toContain('工作 · 账号A')
      expect(labels).toContain('账号B')
      expect(labels).not.toContain('legacy-masked')
      expect(labels.join('|')).not.toContain('***')
    }
    // Subtask select still offers inheritance alongside the aliased accounts.
    expect(Array.from(selects[1]?.querySelectorAll('option') ?? []).map(option => option.textContent)).toContain('继承父会话')
    await m.unmount()
  })

  it('shows the alias-aware choice in the composer main-session menu and its radio options', async () => {
    stubFetch(() => ({ body: menuOf({ choice: ID_1, served: ID_2 }) }))
    const owner = {
      session: 'session-1',
      t: zhT,
      locked: false,
      dismiss: vi.fn(),
      reportFailure: vi.fn(),
      useProjection: () => ({ next: { provider: 'workbuddy', model: 'hy4flash-free' } }),
    }
    const m = await mount(AccountMenu as any, owner)
    await m.settle()
    const trigger = m.button('会话账号')
    expect(trigger).toBeTruthy()
    expect(trigger.textContent).toContain('工作 · 账号A')
    await m.click(trigger)
    await m.settle()
    const items = Array.from(m.container.querySelectorAll('[role="menuitemradio"]')).map(node => node.textContent)
    expect(items).toContain('工作 · 账号A')
    expect(items).toContain('账号B')
    expect(m.text()).toContain('上次使用')
    expect(m.text()).toContain('账号B')
    await m.unmount()
  })

  it('falls back to Account N in English when the upstream name is empty', async () => {
    stubFetch(() => ({ body: menuOf({
      accounts: [
        { id: ID_1, accountName: '', ordinal: 1, label: 'legacy' },
        { id: ID_2, accountName: '', ordinal: 2, label: 'legacy' },
      ],
    }) }))
    const m = await mount(AccountChoices as any, { region: 'cn', t: enT })
    await m.settle()
    const labels = Array.from(m.container.querySelectorAll('select option')).map(option => option.textContent)
    expect(labels).toContain('Account 1')
    expect(labels).toContain('Account 2')
    expect(labels).toContain('Inherit parent')
    expect(labels).not.toContain('legacy')
    await m.unmount()
  })

  it('disables unavailable accounts and shows their local availability reason', async () => {
    stubFetch(() => ({ body: menuOf({
      choice: 'follow',
      accounts: [
        {
          id: ID_1,
          accountName: '账号A',
          ordinal: 1,
          available: false,
          availability: {
            available: false,
            reason: 'rate-limited',
            retryAtMs: Date.now() + 60_000,
            tokenExpiresAtMs: Date.now() + 86_400_000,
            poolMember: true,
            readOnly: false,
          },
        },
        {
          id: ID_2,
          accountName: '账号B',
          ordinal: 2,
          available: true,
          availability: {
            available: true,
            tokenExpiresAtMs: Date.now() + 86_400_000,
            credits: 42,
            poolMember: true,
            readOnly: true,
            readOnlyReason: 'desktop',
          },
        },
      ],
    }) }))
    const owner = {
      session: 'session-1',
      t: zhT,
      locked: false,
      dismiss: vi.fn(),
      reportFailure: vi.fn(),
      useProjection: () => ({ next: { provider: 'workbuddy', model: 'hy4flash-free' } }),
    }
    const m = await mount(AccountMenu as any, owner)
    await m.settle()
    const trigger = m.button('会话账号')
    expect(trigger.textContent).toContain('跟随全局')
    await m.click(trigger)
    await m.settle()
    const unavailable = Array.from(m.container.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'))
      .find(button => button.textContent?.includes('账号A')) as HTMLButtonElement
    expect(unavailable.disabled).toBe(true)
    expect(unavailable.textContent).toContain('冷却至')
    const available = Array.from(m.container.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'))
      .find(button => button.textContent?.includes('账号B')) as HTMLButtonElement
    expect(available.disabled).toBe(false)
    expect(available.textContent).toContain('42 积分')
    expect(available.textContent).toContain('只读：桌面端凭据')
    await m.unmount()
  })

  it('paints the session-account row immediately while its first read is in flight', async () => {
    let resolveFetch: ((value: unknown) => void) | undefined
    vi.stubGlobal('fetch', vi.fn(() => new Promise(resolve => { resolveFetch = resolve })))
    const owner = {
      session: 'session-pending',
      t: zhT,
      locked: false,
      dismiss: vi.fn(),
      reportFailure: vi.fn(),
      useProjection: () => ({ next: { provider: 'workbuddy', model: 'hy4flash-free' } }),
    }
    const m = await mount(AccountMenu as any, owner)
    const trigger = m.container.querySelector<HTMLButtonElement>('.dsm-workbuddy-session-trigger')
    expect(trigger, 'the fourth row must exist before the read resolves').not.toBeNull()
    expect(trigger?.getAttribute('aria-busy')).toBe('true')
    expect(trigger?.textContent).toContain('加载中')
    resolveFetch?.({
      ok: true,
      status: 200,
      json: async () => menuOf({ choice: 'follow' }),
    })
    await m.settle()
    expect(trigger?.getAttribute('aria-busy')).toBeNull()
    expect(trigger?.textContent).toContain('跟随全局')
    await m.unmount()
  })

  it('reuses the last answer when the composer menu is reopened', async () => {
    stubFetch(() => ({ body: menuOf({ choice: ID_1 }) }))
    const owner = {
      session: 'session-cache',
      t: zhT,
      locked: false,
      dismiss: vi.fn(),
      reportFailure: vi.fn(),
      useProjection: () => ({ next: { provider: 'workbuddy', model: 'hy4flash-free' } }),
    }
    const first = await mount(AccountMenu as any, owner)
    await first.settle()
    expect(first.container.querySelector('.dsm-workbuddy-session-trigger')?.textContent).toContain('工作 · 账号A')
    await first.unmount()

    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})))
    const reopened = await mount(AccountMenu as any, owner)
    const trigger = reopened.container.querySelector<HTMLButtonElement>('.dsm-workbuddy-session-trigger')
    expect(trigger?.getAttribute('aria-busy')).toBeNull()
    expect(trigger?.textContent).toContain('工作 · 账号A')
    await reopened.unmount()
  })

  it('does not reuse a CN answer for the same session and model in the global region', async () => {
    stubFetch(() => ({ body: menuOf({ choice: ID_1 }) }))
    const first = await mount(AccountMenu as any, menuOwner('workbuddy', 'model-shared'))
    await first.settle()
    expect(first.container.querySelector('.dsm-workbuddy-session-trigger')?.textContent).toContain('工作 · 账号A')
    await first.unmount()

    const pending = vi.fn((_url: string, _init?: RequestInit) => new Promise(() => {}))
    vi.stubGlobal('fetch', pending)
    const global = await mount(AccountMenu as any, menuOwner('workbuddy-global', 'model-shared'))
    await global.settle()
    const trigger = global.container.querySelector<HTMLButtonElement>('.dsm-workbuddy-session-trigger')
    expect(trigger?.getAttribute('aria-busy')).toBe('true')
    expect(trigger?.textContent).toContain('加载中')
    expect(trigger?.textContent).not.toContain('工作 · 账号A')
    expect(String(pending.mock.calls[0]?.[0])).toContain('region=global')
    await global.unmount()
  })

  it('does not reuse an answer across models in the same session and region', async () => {
    stubFetch(() => ({ body: menuOf({ choice: ID_1 }) }))
    const first = await mount(AccountMenu as any, menuOwner('workbuddy', 'model-one'))
    await first.settle()
    expect(first.container.querySelector('.dsm-workbuddy-session-trigger')?.textContent).toContain('工作 · 账号A')
    await first.unmount()

    const pending = vi.fn((_url: string, _init?: RequestInit) => new Promise(() => {}))
    vi.stubGlobal('fetch', pending)
    const second = await mount(AccountMenu as any, menuOwner('workbuddy', 'model-two'))
    await second.settle()
    const trigger = second.container.querySelector<HTMLButtonElement>('.dsm-workbuddy-session-trigger')
    expect(trigger?.getAttribute('aria-busy')).toBe('true')
    expect(trigger?.textContent).toContain('加载中')
    expect(trigger?.textContent).not.toContain('工作 · 账号A')
    expect(JSON.parse(String(pending.mock.calls[0]?.[1]?.body))).toMatchObject({ model: 'model-two' })
    await second.unmount()
  })

  it('exposes a menu popup and supports arrow, Home, End and Escape keyboard navigation', async () => {
    stubFetch(() => ({ body: menuOf({ choice: ID_1, served: ID_2 }) }))
    const m = await mount(AccountMenu as any, menuOwner('workbuddy', 'model-keyboard', 'session-keyboard'))
    try {
      await m.settle()
      const trigger = m.container.querySelector<HTMLButtonElement>('.dsm-workbuddy-session-trigger')
      if (trigger === null) throw new Error('session trigger missing')
      trigger.focus()
      await act(async () => { trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })) })
      const popup = m.container.querySelector<HTMLElement>('.dsm-workbuddy-session-submenu')
      expect(popup?.getAttribute('role')).toBe('menu')
      expect(trigger.getAttribute('aria-haspopup')).toBe('menu')
      const items = Array.from(popup?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? [])
      expect(items.length).toBeGreaterThan(1)
      expect(document.activeElement).toBe(items[0])

      await act(async () => { document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })) })
      expect(document.activeElement).toBe(items[1])
      await act(async () => { document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true })) })
      expect(document.activeElement).toBe(items[items.length - 1])
      await act(async () => { document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true })) })
      expect(document.activeElement).toBe(items[0])
      await act(async () => { document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
      expect(m.container.querySelector('.dsm-workbuddy-session-submenu')).toBeNull()
      expect(document.activeElement).toBe(trigger)
    } finally { await m.unmount() }
  })
})
