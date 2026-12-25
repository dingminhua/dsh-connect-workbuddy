/**
 * 账号行积分数字的积分包明细弹窗。
 *
 * 行里显示的是余额合计，点击后给出「这笔钱由哪几个包组成」：每个包的名称、
 * 月度/一次性类型、到期或下次刷新时间，以及剩余/总额。数据来自 Host 在同一个
 * 积分读数里已经带回的 packages，不在点击时另发请求——另读一次可能与行内数字
 * 不一致，而用户刚点的正是那个数字。
 *
 * 列表按「行里实际显示的日期」从近到远稳定排序：月度包没有到期日，用下次
 * 刷新时间参与排序；没有时间的包放最后。相等时间用原始下标做 tie-break，确保
 * 排序是稳定的，而不是听引擎对相同 key 的任意排列。
 *
 * @module dsh-connect-workbuddy/client/CreditDetailButton
 */

import { useEffect, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import { createPortal } from 'react-dom'
import type { WorkBuddyWebCreditPackage } from '../status-paths.ts'
import { formatShortClock } from './account-state.ts'
import { formatCredits } from './credit-format.ts'
import type { Translate } from './searched-paths.ts'

interface CreditDetailButtonProps {
  t: Translate
  /** Shown in the title and aria-label; the row's fallback name is already resolved. */
  accountName: string
  credit: number
  packages?: readonly WorkBuddyWebCreditPackage[] | undefined
  /** The row's existing hover-only next-expiry lookup (#352). */
  nextExpiry?: { amount: number, atMs: number } | undefined
}

/** The date this package shows on screen, used only for ordering. */
function shownTimeMs(pack: WorkBuddyWebCreditPackage): number {
  const at = pack.monthly ? pack.cycleRefreshMs : pack.expiresAtMs
  return at === undefined || !Number.isFinite(at) ? Number.POSITIVE_INFINITY : at
}

export function CreditDetailButton({ t, accountName, credit, packages, nextExpiry }: CreditDetailButtonProps): ReactElement {
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!open) return undefined
    // The portal is mounted before this effect runs, so the close button is a
    // safe initial focus target. The cleanup returns focus to the row trigger
    // for every close path (×, Escape, backdrop, or the row disappearing).
    closeRef.current?.focus()
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        setOpen(false)
        return
      }
      if (event.key !== 'Tab') return
      const dialog = dialogRef.current
      if (dialog === null) return
      const focusable = Array.from(dialog.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ))
      if (focusable.length === 0) {
        event.preventDefault()
        dialog.focus()
        return
      }
      const first = focusable[0]!
      const last = focusable[focusable.length - 1]!
      const active = document.activeElement
      if (active === null || !dialog.contains(active)) {
        event.preventDefault()
        const target = event.shiftKey ? last : first
        target.focus()
        return
      }
      if (event.shiftKey) {
        if (active === first) {
          event.preventDefault()
          last.focus()
        }
      } else if (active === last) {
        event.preventDefault()
        first.focus()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      triggerRef.current?.focus()
    }
  }, [open])

  const all = packages === undefined ? [] : packages
  const sorted = all
    .map((pack, index) => ({ pack, index }))
    .sort((left, right) => {
      const leftAt = shownTimeMs(left.pack)
      const rightAt = shownTimeMs(right.pack)
      if (leftAt !== rightAt) return leftAt < rightAt ? -1 : 1
      return left.index - right.index
    })
    .map(entry => entry.pack)

  const titleParts: string[] = []
  if (nextExpiry !== undefined) {
    titleParts.push(t('row.nextExpiryHint', {
      amount: formatCredits(nextExpiry.amount),
      time: formatShortClock(nextExpiry.atMs),
    }))
  }
  titleParts.push(t('row.creditDetailHint'))
  const title = titleParts.join(' · ')

  const packMeta = (pack: WorkBuddyWebCreditPackage): string => {
    const type = pack.monthly ? t('row.creditDetailMonthly') : t('row.creditDetailOneOff')
    const stamp = pack.monthly
      ? pack.cycleRefreshMs === undefined
        ? undefined
        : t('row.creditDetailResets', { when: formatShortClock(pack.cycleRefreshMs) })
      : pack.expiresAtMs === undefined
        ? undefined
        : t('row.creditDetailExpires', { when: formatShortClock(pack.expiresAtMs) })
    return stamp === undefined ? type : `${type} · ${stamp}`
  }

  const packAmount = (pack: WorkBuddyWebCreditPackage): string =>
    formatCredits(pack.remain) + (pack.size > 0 ? ` / ${formatCredits(pack.size)}` : '')

  const valueText = formatCredits(credit)

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="dsm-workbuddy-pool-credit-btn"
        title={title}
        aria-label={t('row.creditDetailTriggerAria', { accountName, credit: valueText })}
        onClick={() => { setOpen(true) }}
      >
        {valueText}
      </button>
      {open
        ? createPortal(
            <div
              className="dsm-workbuddy-device-backdrop dsm-workbuddy-credit-detail-backdrop"
              role="presentation"
              onClick={event => {
                if (event.target === event.currentTarget) setOpen(false)
              }}
            >
              <div
                ref={dialogRef}
                className="dsm-workbuddy-device-dialog dsm-workbuddy-credit-detail-dialog"
                role="dialog"
                aria-modal="true"
                aria-label={t('row.creditDetailAria', { accountName })}
                tabIndex={-1}
              >
                <div className="dsm-workbuddy-credit-detail-head">
                  <h4 className="dsm-workbuddy-credit-detail-title">{t('row.creditDetailTitle')}</h4>
                  <button
                    ref={closeRef}
                    type="button"
                    className="dsm-workbuddy-credit-detail-close"
                    title={t('row.creditDetailClose')}
                    aria-label={t('row.creditDetailClose')}
                    onClick={() => { setOpen(false) }}
                  >×</button>
                </div>
                <p className="dsm-workbuddy-credit-detail-sub">
                  {t('row.creditDetailAccount', { accountName })}
                </p>
                <div className="dsm-workbuddy-credit-detail-total">
                  <span>{t('row.creditDetailBalance')}</span>
                  <b>{valueText}</b>
                </div>
                {sorted.length === 0
                  ? <p className="dsm-workbuddy-credit-detail-empty">{t('row.creditDetailEmpty')}</p>
                  : (
                      <>
                        <p className="dsm-workbuddy-credit-detail-count">
                          {t(sorted.length === 1 ? 'row.creditDetailPackCountOne' : 'row.creditDetailPackCount', { count: sorted.length })}
                        </p>
                        <div className="dsm-workbuddy-credit-detail-list">
                          {sorted.map((pack, index) => (
                            <div className="dsm-workbuddy-credit-detail-row" key={`${pack.packageName}-${index}`}>
                              <span className="dsm-workbuddy-credit-detail-copy">
                                <span className="dsm-workbuddy-credit-detail-name">
                                  {pack.packageName !== '' ? pack.packageName : t('row.creditDetailUnnamedPack')}
                                </span>
                                <span className="dsm-workbuddy-credit-detail-meta">{packMeta(pack)}</span>
                              </span>
                              <span className="dsm-workbuddy-credit-detail-amount">{packAmount(pack)}</span>
                            </div>
                          ))}
                        </div>
                      </>
                    )}
              </div>
            </div>,
            document.body,
          )
        : null}
    </>
  )
}
