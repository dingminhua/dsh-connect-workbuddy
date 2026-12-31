/**
 * 卡片「统计」分区：把 Host 每日写入的积分账本渲染成概览数字与日表格。
 *
 * ## 为什么组件自己不轮询
 *
 * 快照是 Host 在读 usage 文档时顺手写下的（见 `src/ledger-store.ts`），
 * 浏览器多读一次账本不会让快照变新。定时器因此放在卡片刷新 usage 的那条链路上，
 * 这里只在「挂载 / 切区域 / 用户点刷新」这三种真实的读取时机取数 ——
 * 一个自说自话的定时器只会让这个只读面板反复请求同一份文档。
 *
 * ## 为什么用 AbortController + latest-wins
 *
 * 切区域和手动刷新可以让多个请求同时在飞，返回顺序没有保证。旧区域的慢响应若
 * 后到，会把新区域的表覆盖成另一组数据。这里既 abort 掉上一个请求，又用递增的
 * 序号挡住「已 abort 但仍带回结果」的响应，保证最后一次发起的读取胜出。
 *
 * ## 文案与颜色
 *
 * 所有可见文本都走 `t('row.ledger*')`，颜色只用宿主的 `--dsw-alias-*`
 * 主题变量，不写死任何背景色，也不写任何账号 / 路径真值。
 *
 * @module dsh-connect-workbuddy/client/WorkBuddyLedgerPanel
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { createElement as h } from 'react'
import type { ReactElement } from 'react'
import type { WorkBuddyRegion } from '../upstream.ts'
import {
  WORKBUDDY_POOL_ACCOUNT_PARAM,
  WORKBUDDY_LEDGER_PATH,
  WORKBUDDY_LEDGER_SCOPE_ALL,
  WORKBUDDY_LEDGER_SCOPE_PARAM,
} from '../status-paths.ts'
import type { WorkBuddyLedgerAnswer } from '../status-paths.ts'
import { withWorkBuddyRegion } from '../status-paths.ts'
import type { Translate } from './searched-paths.ts'
import { resolveRequestUrl } from './request-url.ts'

/** 表格只显示最近这么多天，避免账本变长后把卡片撑成一面墙。 */
const VISIBLE_ROWS = 30

export interface WorkBuddyLedgerPanelProps {
  region: WorkBuddyRegion
  t: Translate
  /** 全局 fetch 注入进来，便于测试替换。 */
  fetcher: (url: string, init?: RequestInit) => Promise<Response>
  /** 本次 usage 文档计费账号的 hashed id；Host 据此纯读对应账本，不经有副作用的账号查找。 */
  accountId?: string
  disabled?: boolean
}

/**
 * 数字按宿主区域格式分组显示。
 *
 * 最多保留两位小数而不是取整：上游的余额本身带小数（实测 2069.62），取整会让
 * 面板显示 2070，与输入框胶囊里的实时读数对不上——用户看到的第一件事就是「这两
 * 个数为什么不一样」。整数仍然显示为整数（`600` 而非 `600.00`），因为签到领取
 * 与天数本来就是整数值。
 */
function formatAmount(value: number): string {
  return new Intl.NumberFormat(undefined, {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  }).format(value)
}

/** 变化量带符号：正数显式 +，负数用 -，零不加号。 */
function formatDelta(value: number): string {
  if (value > 0) return `+${formatAmount(value)}`
  if (value < 0) return `-${formatAmount(Math.abs(value))}`
  return formatAmount(0)
}

/**
 * 过期时间按宿主区域显示成日期，不写死时区或格式。
 *
 * `expiresAtMs` 是绝对时间戳，交给 `Intl` 用浏览器本地时区渲染，这样「11月25日
 * 过期」对用户来说就是他所在时区的 11月25日，而不是某个服务器时区的日期。
 */
function formatExpiryDate(expiresAtMs: number): string {
  return new Intl.DateTimeFormat(undefined, {
    year: 'numeric', month: 'long', day: 'numeric',
  }).format(new Date(expiresAtMs))
}

/** 概览区的一格：文案标签 + 数值。 */
function SummaryCell(props: { label: string, value: string }): ReactElement {
  return (
    <div className="dsm-workbuddy-ledger-summary-cell">
      <span className="dsm-workbuddy-ledger-summary-label">{props.label}</span>
      <span className="dsm-workbuddy-ledger-summary-value">{props.value}</span>
    </div>
  )
}

export function WorkBuddyLedgerPanel(props: WorkBuddyLedgerPanelProps): ReactElement {
  const { region, t, fetcher, accountId } = props
  const disabled = props.disabled === true
  /** `undefined` = 还没取回任何数据，和「取回的空账本」严格区分。 */
  const [answer, setAnswer] = useState<WorkBuddyLedgerAnswer | undefined>(undefined)
  /** `all` aggregates every local account ledger in the region; `current` is the stamped account only. */
  const [scope, setScope] = useState<'all' | 'current'>('all')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | undefined>(undefined)
  /** 每次发起读取都递增；只有最新一次的结果可以落地。 */
  const generation = useRef(0)

  const load = useCallback(async (signal: AbortSignal): Promise<void> => {
    const mine = ++generation.current
    setLoading(true)
    setError(undefined)
    try {
      // PR #448 review #1: send the hashed id the usage answer stamped so the
      // Host can answer with a pure `readLedger`. Without it (older Host) the
      // route degrades to an empty document; encoding keeps the query well-formed.
      const base = withWorkBuddyRegion(WORKBUDDY_LEDGER_PATH, region)
      const url = scope === 'all'
        ? `${base}&${WORKBUDDY_LEDGER_SCOPE_PARAM}=${WORKBUDDY_LEDGER_SCOPE_ALL}`
        : accountId === undefined
          ? base
          : `${base}&${WORKBUDDY_POOL_ACCOUNT_PARAM}=${encodeURIComponent(accountId)}`
      const response = await fetcher(resolveRequestUrl(url), { signal })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const data: WorkBuddyLedgerAnswer = await response.json() as WorkBuddyLedgerAnswer
      // 区域切换后旧请求的响应才回来：它已经不是当前区域的数据，直接丢弃。
      if (signal.aborted || mine !== generation.current) return
      setAnswer(data)
    } catch (cause: unknown) {
      if (signal.aborted || mine !== generation.current) return
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (mine === generation.current) setLoading(false)
    }
  }, [fetcher, region, accountId, scope])

  useEffect(() => {
    if (disabled) {
      generation.current += 1
      setLoading(false)
      setError(undefined)
      setAnswer(undefined)
      return undefined
    }
    // 切区/切账号后先清掉旧答案：usage 文档的 hashed id 变了，在下一份账本回来
    // 之前旧账号的表格不该继续显示（评审建议项：loading 期间不得短暂显示旧 answer）。
    setAnswer(undefined)
    const controller = new AbortController()
    void load(controller.signal)
    return () => { controller.abort() }
  }, [disabled, load])

  const refresh = (): void => {
    if (disabled) return
    const controller = new AbortController()
    void load(controller.signal)
  }

  const rows = answer?.rows.slice(-VISIBLE_ROWS) ?? []
  const days = answer?.summary.days ?? 0
  const empty = answer !== undefined && days === 0

  return (
    <div className="dsm-workbuddy-ledger">
      <style>{`
        .dsm-workbuddy-ledger{display:flex;flex-direction:column;gap:12px;font-size:12px;line-height:18px}
        .dsm-workbuddy-ledger-head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
        .dsm-workbuddy-ledger-title{margin:0;font-size:14px;font-weight:600;line-height:20px;color:var(--dsw-alias-label-primary,#e6e6e6)}
        .dsm-workbuddy-ledger-refresh{appearance:none;cursor:pointer;border:1px solid var(--dsw-alias-border-l2,#3a3d45);border-radius:8px;padding:3px 10px;font:inherit;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#c6c9d0);background:var(--dsw-alias-bg-layer-3,#2a2c33)}
        .dsm-workbuddy-ledger-refresh:hover:not(:disabled){color:var(--dsw-alias-label-primary,#e6e6e6);border-color:var(--dsw-alias-label-dimmed,#777)}
        .dsm-workbuddy-ledger-refresh:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:1px}
        .dsm-workbuddy-ledger-refresh:disabled{cursor:not-allowed;opacity:.6}
        .dsm-workbuddy-ledger-scopes{display:inline-flex;border:1px solid var(--dsw-alias-border-l2,#3a3d45);border-radius:8px;padding:2px;gap:2px;background:var(--dsw-alias-bg-layer-2,#232529)}
        .dsm-workbuddy-ledger-scope{appearance:none;cursor:pointer;border:0;border-radius:6px;padding:2px 8px;font:inherit;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#c6c9d0);background:transparent}
        .dsm-workbuddy-ledger-scope[aria-pressed="true"]{color:var(--dsw-alias-label-primary,#e6e6e6);background:var(--dsw-alias-bg-layer-3,#2a2c33);font-weight:600}
        .dsm-workbuddy-ledger-scope:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:1px}
        .dsm-workbuddy-ledger-scope:disabled{cursor:not-allowed;opacity:.6}
        .dsm-workbuddy-ledger-summary{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:1px;border:1px solid var(--dsw-alias-border-l2,#36373b);border-radius:10px;overflow:hidden;background:var(--dsw-alias-border-l1,rgba(127,127,127,.24))}
        .dsm-workbuddy-ledger-summary-cell{display:flex;flex-direction:column;gap:2px;padding:10px 12px;background:var(--dsw-alias-bg-layer-2,#232529)}
        .dsm-workbuddy-ledger-summary-label{color:var(--dsw-alias-label-tertiary,#999);font-size:11px;line-height:16px}
        .dsm-workbuddy-ledger-summary-value{color:var(--dsw-alias-label-primary,#e6e6e6);font-size:16px;font-weight:600;line-height:22px;font-variant-numeric:tabular-nums}
        .dsm-workbuddy-ledger-expiries{border:1px solid var(--dsw-alias-border-l2,#36373b);border-radius:10px;padding:10px 12px;background:var(--dsw-alias-bg-layer-2,#232529)}
        .dsm-workbuddy-ledger-expiries-title{font-size:11px;line-height:16px;font-weight:600;color:var(--dsw-alias-label-tertiary,#999);margin-bottom:6px}
        .dsm-workbuddy-ledger-expiries-list{margin:0;padding-left:18px;color:var(--dsw-alias-label-secondary,#c6c9d0);font-size:12px;line-height:19px;font-variant-numeric:tabular-nums}
        .dsm-workbuddy-ledger-expiries-empty{margin:0;color:var(--dsw-alias-label-tertiary,#999);font-size:12px;line-height:18px}
        .dsm-workbuddy-ledger-empty{margin:0;padding:12px;border:1px dashed var(--dsw-alias-border-l2,#36373b);border-radius:10px;color:var(--dsw-alias-label-tertiary,#999)}
        .dsm-workbuddy-ledger-disabled{margin:0;padding:12px;border:1px dashed var(--dsw-alias-border-l2,#36373b);border-radius:10px;color:var(--dsw-alias-label-tertiary,#999)}
        .dsm-workbuddy-ledger-error{margin:0;color:var(--dsw-alias-state-error-primary,#ef4444);white-space:pre-line}
        .dsm-workbuddy-ledger-table-wrap{border:1px solid var(--dsw-alias-border-l2,#36373b);border-radius:10px;overflow:auto;background:var(--dsw-alias-bg-layer-2,#232529)}
        .dsm-workbuddy-ledger-table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}
        .dsm-workbuddy-ledger-table th,.dsm-workbuddy-ledger-table td{padding:6px 10px;text-align:right;white-space:nowrap;border-top:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.24))}
        .dsm-workbuddy-ledger-table th:first-child,.dsm-workbuddy-ledger-table td:first-child{text-align:left}
        .dsm-workbuddy-ledger-table thead th{position:sticky;top:0;background:var(--dsw-alias-bg-layer-3,#2a2c33);color:var(--dsw-alias-label-tertiary,#999);font-size:11px;font-weight:600;line-height:16px}
        .dsm-workbuddy-ledger-table tbody td{color:var(--dsw-alias-label-secondary,#c6c9d0);font-size:12px;line-height:18px}
        .dsm-workbuddy-ledger-delta-up{color:var(--dsw-alias-state-success-primary,#22a06b)}
        .dsm-workbuddy-ledger-delta-down{color:var(--dsw-alias-state-error-primary,#ef4444)}
      `}</style>
      <div className="dsm-workbuddy-ledger-head">
        <h3 className="dsm-workbuddy-ledger-title">{t('row.ledgerTitle')}</h3>
        <div
          className="dsm-workbuddy-ledger-scopes"
          role="group"
          aria-label={t('row.ledgerScopeLabel')}
          title={t('row.ledgerScopeHint')}
        >
          <button
            type="button"
            className="dsm-workbuddy-ledger-scope"
            aria-pressed={scope === 'all'}
            disabled={disabled}
            onClick={() => { setScope('all') }}
          >
            {t('row.ledgerScopeAll')}
          </button>
          <button
            type="button"
            className="dsm-workbuddy-ledger-scope"
            aria-pressed={scope === 'current'}
            disabled={disabled || accountId === undefined}
            onClick={() => { setScope('current') }}
          >
            {t('row.ledgerScopeCurrent')}
          </button>
        </div>
        <button
          type="button"
          className="dsm-workbuddy-ledger-refresh"
          disabled={disabled || loading}
          onClick={refresh}
        >
          {t('row.ledgerRefresh')}
        </button>
      </div>
      {disabled
        ? <p className="dsm-workbuddy-ledger-disabled">{t('row.ledgerDisabledHint')}</p>
        : null}
      {error !== undefined
        ? <p className="dsm-workbuddy-ledger-error" role="alert">{t('row.ledgerError', { message: error })}</p>
        : null}
      {empty
        ? <p className="dsm-workbuddy-ledger-empty">{t('row.ledgerEmpty')}</p>
        : answer !== undefined
          ? <>
              <div className="dsm-workbuddy-ledger-summary">
                <SummaryCell label={t('row.ledgerEarned')} value={formatAmount(answer.summary.earnedTotal)} />
                <SummaryCell label={t('row.ledgerSpent')} value={formatAmount(answer.summary.spentTotal)} />
                <SummaryCell label={t('row.ledgerExpiredTotal')} value={formatAmount(answer.summary.expiredTotal)} />
                <SummaryCell label={t('row.ledgerBalance')} value={formatAmount(answer.summary.latestTotal)} />
                <SummaryCell label={t('row.ledgerDays')} value={formatAmount(answer.summary.days)} />
              </div>
              {(() => {
                // 临期明细：当前账号来自最新一天的快照（账本每天只留一条）；全部账号
                // 的汇总回答把各账号最新快照的到期条目合并进 `answer.expiries`。
                // 上游按过期时间升序给好，这里直接用；没有临期包时给一句明确的话，而不是空白。
                const latest = answer.days[answer.days.length - 1]
                const expiries = answer.expiries ?? latest?.expiries ?? []
                return (
                  <div className="dsm-workbuddy-ledger-expiries">
                    <div className="dsm-workbuddy-ledger-expiries-title">{t('row.ledgerExpiryTitle')}</div>
                    {expiries.length === 0
                      ? <p className="dsm-workbuddy-ledger-expiries-empty">{t('row.ledgerExpiryNone')}</p>
                      : <ul className="dsm-workbuddy-ledger-expiries-list">
                          {expiries.map((e, index) => (
                            <li key={`${e.expiresAtMs}-${index}`}>
                              {t('row.ledgerExpiryRow', {
                                credits: formatAmount(e.remain),
                                date: formatExpiryDate(e.expiresAtMs),
                              })}
                            </li>
                          ))}
                        </ul>}
                  </div>
                )
              })()}
              {rows.length > 0
                ? <div className="dsm-workbuddy-ledger-table-wrap">
                    <table className="dsm-workbuddy-ledger-table">
                      <thead>
                        <tr>
                          <th scope="col">{t('row.ledgerDay')}</th>
                          <th scope="col">{t('row.ledgerEarn')}</th>
                          <th scope="col">{t('row.ledgerSpend')}</th>
                          <th scope="col">{t('row.ledgerExpired')}</th>
                          <th scope="col">{t('row.ledgerTotal')}</th>
                          <th scope="col">{t('row.ledgerDelta')}</th>
                          {scope === 'current' ? <th scope="col">{t('row.ledgerStreak')}</th> : null}
                        </tr>
                      </thead>
                      <tbody>
                        {rows.map(row => {
                          const deltaClass = row.delta > 0
                            ? ' dsm-workbuddy-ledger-delta-up'
                            : row.delta < 0
                              ? ' dsm-workbuddy-ledger-delta-down'
                              : ''
                          return (
                            <tr key={row.day}>
                              <td>{row.day}</td>
                              <td>{formatAmount(row.earned)}</td>
                              <td>{formatAmount(row.spent)}</td>
                              <td>{formatAmount(row.expired)}</td>
                              <td>{formatAmount(row.total)}</td>
                              <td className={deltaClass.trim() === '' ? undefined : deltaClass}>{formatDelta(row.delta)}</td>
                              {scope === 'current'
                                ? <td>{row.streakDays === undefined ? '' : formatAmount(row.streakDays)}</td>
                                : null}
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                : null}
            </>
          : null}
    </div>
  )
}
