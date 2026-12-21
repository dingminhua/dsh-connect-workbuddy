// @vitest-environment jsdom
/**
 * 账号行积分明细按钮：点击打开弹窗、按「显示日期」稳定排序、无明细时如实说明。
 *
 * 这里只挂载按钮组件本身（弹窗通过 portal 进 document.body）：排序和关闭行为
 * 是组件自己的职责，Host 行投影由 `web-status.spec.ts` 另行覆盖。
 */
import { act } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { CreditDetailButton } from '../src/client/CreditDetailButton.tsx'
import { mount, t } from './pool-render-helpers.tsx'

const DAY = 86_400_000
let mounted: Awaited<ReturnType<typeof mount>> | undefined

afterEach(async () => {
  await mounted?.unmount()
  mounted = undefined
})

async function openDialog(packages: Parameters<typeof CreditDetailButton>[0]['packages']) {
  const m = await mount(CreditDetailButton, {
    t,
    accountName: '账号A',
    credit: 106,
    ...packages === undefined ? {} : { packages },
    nextExpiry: { amount: 20, atMs: Date.now() + DAY },
  })
  mounted = m
  const trigger = m.container.querySelector<HTMLButtonElement>('.dsm-workbuddy-pool-credit-btn')
  expect(trigger, '积分数字必须是可点击的按钮').not.toBeNull()
  expect(trigger?.textContent).toBe('106')
  expect(trigger?.getAttribute('title')).toContain('row.nextExpiryHint')
  expect(trigger?.getAttribute('title')).toContain('row.creditDetailHint')
  expect(document.body.querySelector('[role="dialog"]'), '点击前不应有弹窗').toBeNull()
  await m.click(trigger!)
  return m
}

describe('CreditDetailButton', () => {
  it('lists packages near-to-far by the date each row shows, with a stable tie-break', async () => {
    const now = Date.now()
    await openDialog([
      { packageName: 'later', remain: 80, size: 100, monthly: false, expiresAtMs: now + 30 * DAY },
      { packageName: 'tie-one', remain: 10, size: 20, monthly: false, expiresAtMs: now + 5 * DAY },
      { packageName: 'monthly', remain: 5, size: 50, monthly: true, cycleRefreshMs: now + DAY },
      { packageName: 'tie-two', remain: 20, size: 20, monthly: false, expiresAtMs: now + 5 * DAY },
      { packageName: 'unknown', remain: 1, size: 1, monthly: false },
    ])
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')
    expect(dialog?.getAttribute('aria-modal')).toBe('true')
    expect(dialog?.textContent).toContain('row.creditDetailBalance')
    expect(dialog?.textContent).toContain('row.creditDetailPackCount|count=5')
    const rows = Array.from(document.body.querySelectorAll<HTMLElement>('.dsm-workbuddy-credit-detail-row'))
    expect(rows.map(row => row.querySelector('.dsm-workbuddy-credit-detail-name')?.textContent)).toEqual([
      'monthly',
      'tie-one',
      'tie-two',
      'later',
      'unknown',
    ])
    // 月度包用「下次刷新」参与排序并显示；一次性包显示「到期」；无日期只显示类型。
    expect(rows[0]?.textContent).toContain('row.creditDetailMonthly')
    expect(rows[0]?.textContent).toContain('row.creditDetailResets')
    expect(rows[2]?.textContent).toContain('row.creditDetailOneOff')
    expect(rows[2]?.textContent).toContain('row.creditDetailExpires')
    expect(rows[4]?.textContent).toContain('row.creditDetailOneOff')
    expect(rows[4]?.textContent).not.toContain('row.creditDetailExpires')
  })

  it('closes from ×, Escape and a backdrop click', async () => {
    const m = await openDialog([{ packageName: 'p', remain: 1, size: 1, monthly: false, expiresAtMs: Date.now() + DAY }])
    const dialog = () => document.body.querySelector('.dsm-workbuddy-credit-detail-dialog')
    expect(dialog()).not.toBeNull()
    await m.click(document.body.querySelector('.dsm-workbuddy-credit-detail-close')!)
    expect(dialog()).toBeNull()
    await m.click(m.container.querySelector('.dsm-workbuddy-pool-credit-btn')!)
    expect(dialog()).not.toBeNull()
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })) })
    expect(dialog()).toBeNull()
    await m.click(m.container.querySelector('.dsm-workbuddy-pool-credit-btn')!)
    expect(dialog()).not.toBeNull()
    await m.click(document.body.querySelector('.dsm-workbuddy-credit-detail-backdrop')!)
    expect(dialog()).toBeNull()
  })

  it('says there are no details when the Host sent no package list', async () => {
    await openDialog(undefined)
    const dialog = document.body.querySelector('.dsm-workbuddy-credit-detail-dialog')
    expect(dialog?.querySelector('.dsm-workbuddy-credit-detail-empty')?.textContent).toBe('row.creditDetailEmpty')
    expect(dialog?.querySelectorAll('.dsm-workbuddy-credit-detail-row').length).toBe(0)
  })

  it('uses the singular package count and includes the visible balance in the trigger name', async () => {
    const m = await openDialog([{ packageName: 'only', remain: 1, size: 1, monthly: false }])
    const trigger = m.container.querySelector<HTMLButtonElement>('.dsm-workbuddy-pool-credit-btn')
    expect(trigger?.getAttribute('aria-label')).toContain('row.creditDetailTriggerAria')
    expect(trigger?.getAttribute('aria-label')).toContain('credit=106')
    const count = document.body.querySelector('.dsm-workbuddy-credit-detail-count')
    expect(count?.textContent).toContain('row.creditDetailPackCountOne')
    expect(count?.textContent).toContain('count=1')
  })

  it('uses the localized unnamed label when the Host sent an empty package name', async () => {
    await openDialog([{ packageName: '', remain: 1, size: 1, monthly: false }])
    expect(document.body.querySelector('.dsm-workbuddy-credit-detail-name')?.textContent)
      .toBe('row.creditDetailUnnamedPack')
  })

  it('traps keyboard focus in the dialog and restores it to the trigger on Escape', async () => {
    const m = await openDialog([{
      packageName: 'p', remain: 1, size: 1, monthly: false, expiresAtMs: Date.now() + DAY,
    }])
    const trigger = m.container.querySelector<HTMLButtonElement>('.dsm-workbuddy-pool-credit-btn')!
    const dialog = document.body.querySelector<HTMLElement>('.dsm-workbuddy-credit-detail-dialog')!
    const close = document.body.querySelector<HTMLButtonElement>('.dsm-workbuddy-credit-detail-close')!
    expect(document.activeElement, 'opening moves focus into the dialog').toBe(close)
    const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    await act(async () => { window.dispatchEvent(tab) })
    expect(tab.defaultPrevented, 'Tab at the last focusable is trapped').toBe(true)
    expect(document.activeElement).toBe(close)
    expect(dialog.contains(document.activeElement)).toBe(true)
    const back = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true })
    await act(async () => { window.dispatchEvent(back) })
    expect(back.defaultPrevented, 'Shift+Tab at the first focusable is trapped').toBe(true)
    expect(document.activeElement).toBe(close)
    const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    await act(async () => { window.dispatchEvent(esc) })
    expect(document.body.querySelector('.dsm-workbuddy-credit-detail-dialog'), 'Escape closes the dialog').toBeNull()
    expect(document.activeElement, 'closing returns focus to the trigger').toBe(trigger)
  })
})
