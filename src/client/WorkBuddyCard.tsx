/**
 * WorkBuddy credits & models card contributed to Harness Plugin configuration.
 *
 * 参考：dingminhua/dsh-connect-trae（MIT，Copyright (c) 2026 LaoDing）
 *   — 卡片的整体结构（折叠外壳 / 账号状态行 / 账号下拉 / 积分区 / 模型表 /
 *     操作按钮行）、模块加载时注入一次 `<style>` 的写法、
 *     草稿态（draftModels/draftEnabledIds）与 dirty 标记的保存流程、
 *     60 秒轮询与 AbortController 清理，均来自该项目的 TraeUsageCard。
 *   折叠卡片外壳与 `settings.plugin.item` 槽位形态来自
 *   dingminhua/dsh-subagent-default-model（MIT）。
 * 改动：
 *   0. 折叠箭头改用纯 CSS caret（理由见 styles.ts）：两版宿主的图标命名族
 *      不同，静态导入必挂一边。此前沿用的 `IconChevronDownOutline14` 已
 *      随该改动移除，故不再计入上方参考项。
 *   1. 积分区改为「合计 + 按套餐名聚合的进度条」，因为实测单个账号下
 *      同名套餐可达 19 个，逐条渲染会淹没卡片（原项目按上游条目直出）；
 *   2. 模型行补上 WorkBuddy 上游给出的积分倍率、多模态与推理档位；
 *   3. 移除与 WorkBuddy 上游无关的 1M 变体勾选；
 *   4. 双 provider 化后卡片顶部为「国内版 / 国际版」tab 栏 —— 每个 tab
 *      是一个独立供应商（workbuddy / workbuddy-global），账号、积分、
 *      模型目录与草稿完全按区域隔离，切 tab 不丢另一侧未保存的草稿。
 *
 * @module dsh-connect-workbuddy/client/WorkBuddyCard
 */

import { resolveRequestUrl } from './request-url.ts'
import { formatSpent } from './credit-format.ts'
import { lapsingOf } from './credit-lapse.ts'
import { Component, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createElement as h } from 'react'
import { AccountChoices } from './SessionAccount.tsx'
import { AutoReviewAccountPicker } from './AutoReviewAccountPicker.tsx'
import { accountDisplayLabel, accountDisplayLabels } from './account-labels.ts'
import type { ErrorInfo, ReactElement, ReactNode } from 'react'
import {
  nextRegionCnBase,
  nextRegionCreditLedger,
  nextRegionCreditPosition,
  nextRegionCompactComposer,
  nextRegionAutoPaidFallback,
  nextRegionCreditsShown,
  nextRegionNewModelsShown,
  nextRegionMultiplierRefresh,
  nextRegionEnabled,
  nextRegionImageToolEnabled,
  nextRegionPreferredVideoModels,
  nextRegionVideoToolEnabled,
  regionCnBaseOf,
  regionCompactComposerOf,
  regionAutoPaidFallbackOf,
  regionCreditsShownOf,
  regionNewModelsShownOf,
  regionMultiplierRefreshOf,
  regionMultiplierRefreshHoursOf,
  regionEnabledOf,
  regionImageToolEnabledOf,
  nextRegionPreferredImageModel,
  regionPreferredImageModelOf,
  regionPreferredVideoModelsOf,
  regionVideoToolEnabledOf,
  WORKBUDDY_ACCOUNTS_REFRESH_PATH,
  WORKBUDDY_CHECKIN_PATH,
  WORKBUDDY_DEVICE_PROFILE_PATH,
  WORKBUDDY_DEVICE_SDK_PATH,
  WORKBUDDY_MEDIA_MODELS_PATH,
  WORKBUDDY_MODELS_REFRESH_PATH,
  WORKBUDDY_MULTIPLIERS_REFRESH_PATH,
  WORKBUDDY_GITHUB_URL,
  WORKBUDDY_PROBE_PATH,
  WORKBUDDY_TPS_PATH,
  WORKBUDDY_REGIONS,
  WORKBUDDY_USAGE_PATH,
  toPersistedWorkBuddyModel,
  withWorkBuddyRegion,
  withWorkBuddyRegionFastDetail,
  WORKBUDDY_POLL_INTERVALS_MS,
} from '../status-paths.ts'
import { WORKBUDDY_MULTIPLIER_REFRESH_HOURS } from '../multiplier-schedule.ts'
import type {
  WorkBuddyCreditPosition,
  WorkBuddyWebAccount,
  WorkBuddyWebCatalogDegradation,
  WorkBuddyWebMediaModel,
  WorkBuddyWebModel,
  WorkBuddyWebPool,
  WorkBuddyWebPoolAccount,
  WorkBuddyWebProbeResult,
  WorkBuddyWebTpsResult,
  WorkBuddyWebRegion,
  WorkBuddyWebSearchPath,
  WorkBuddyWebUsage,
} from '../status-paths.ts'
import { channelRejectContinueOf, cliBridgeEffortOf, cliBridgeEnabledOf, cliBridgeModelOf, cliBridgeRegionOrderOf, extraInjectedPrefixesOf, isFileContentionWriteError, sessionTitleOf, sidebarPanelEnabledOf, upstreamSwitchOf, writeAccountSlot, writeCliBridgeEnabled, writeCliBridgeEffort, writeCliBridgeModel, writeCliBridgeRegionOrder, writeRegionCnBase, writeRegionCompactComposer, writeRegionAutoPaidFallback, writeRegionCreditLedger, writeRegionCreditPosition, writeRegionCreditsShown, writeRegionMultiplierRefresh, writeRegionNewModelsShown, writeRegionEnabled, writeRegionImageToolEnabled, writeRegionPreferredImageModel, writeRegionPreferredVideoModels, writeRegionVideoToolEnabled, writeRegionModels, writeSidebarPanelEnabled, webSearchEnabledOf, writeWebSearchEnabled, writePollIntervalMs, pollIntervalMsOf, writeUpstreamSwitch } from './account-selection.ts'
import { resolveCnGateway } from '../cn-gateway.ts'
// The watermark-free model id is shared with the tool on purpose: if the picker
// and the tool disagreed about which id means "no watermark", the card would
// offer a choice the tool then silently ignores (issue #241).
import { IMAGE_MODEL_NO_WATERMARK } from '../image-gen.ts'
import { setSidebarPanelWanted } from './panel-switch.ts'
import { hostCompactComposerOf, observeHostCompactComposer, setHostCompactComposer } from './compact-composer.ts'
import { AccountPool } from './AccountPool.tsx'
import { DeviceSdkPanel } from './DeviceSdkPanel.tsx'
import { WorkBuddyLedgerPanel } from './WorkBuddyLedgerPanel.tsx'
import { fetchDeviceSettings, putDeviceMode, putDeviceProfile } from './device-profile.ts'
import type { WorkBuddyDeviceMode, WorkBuddyDeviceSettings } from './device-profile.ts'
import { OAuthSignIn } from './OAuthSignIn.tsx'
import { AccountTransfer } from './AccountTransfer.tsx'
// `createLatestWins` is the same tested latest-wins factory the Host uses for
// rotation, imported rather than re-implemented: the rule has one definition
// and one set of tests.
import { createLatestWins } from '../account-pool.ts'
// Issue #215: the budget tier the radios light up must be the tier the backend
// derives, so it comes from the backend's own function rather than a second
// copy of the rule in the browser.
import { effectiveContextBudget } from '../catalog.ts'
import { imageDefaultFor, nativeModalityOf } from '../native-modality.ts'
import { defaultEffortFor, selectableEfforts } from '../default-effort.ts'
import { selectPromoBadge, selectPromoMultiplier } from '../promo.ts'
import { busyIcon } from './busy-icon.tsx'
import { promoBadgeColor, promoBadgeLabel, promoBadgeTooltip, uiLanguage } from './promo-badge.ts'
import { inlineProbeReason } from './probe-reason.ts'
import { remainingText } from './remaining.ts'
import { availabilityLine, formatShortClock } from './account-state.ts'
import { IconStylePreference, PluginIcon } from './plugin-icon.tsx'
import { observeStickyLayout } from './series-layout.ts'
import { WORKBUDDY_CARD_CSS } from './styles.ts'
import { searchReasonLabel, searchedView, signedOutNotice, signedOutText } from './searched-paths.ts'
import type { Translate } from './searched-paths.ts'

/**
 * #448 第四轮 review #4：统计面板的 fetcher 必须是稳定引用。
 *
 * WorkBuddyLedgerPanel 的 `load` useCallback 把 fetcher 列进依赖，effect 又依赖
 * load。若在 JSX 里写 `fetcher={(url, init) => fetch(url, init)}`，父组件每次
 * render 都会造一个新函数 → 面板把上一次请求 abort、清空数据、重新 GET。
 * 模块级单例让引用恒定；`fetch` 仍在调用时才解析全局，测试用 stubGlobal 注入
 * 的 fetch 依然生效。
 */
const ledgerFetcher = (url: string, init?: RequestInit): Promise<Response> => fetch(url, init)

/** Localized copy injected by the browser-plugin registration. */
export interface WorkBuddyCardInjected {
  t: Translate
  /**
   * Optional by design: a host line that provides neither settings surface
   * (or a probe before the mirror populates) leaves this undefined, and the
   * card renders read-only — saving is the only capability that needs it.
   */
  settingsScope?: {
    getSnapshot(): { status: string; value?: unknown; writable: boolean }
    subscribe(listener: () => void): () => void
    /** Whether the Host accepted the write (0.1.7); `void` on the 0.1.5 line. */
    set(field: string, value: unknown): Promise<boolean | void>
  }
}

/**
 * Which of the three surfaces this component is drawing.
 *
 * - `card` — the collapsed plugin card on the Plugins page (`view` toggles it).
 * - `page` — the optional sidebar panel's full page: the card with its own
 *   back-to-conversation control.
 * - `settings` — a section inside the Settings panel. The shell owns the panel
 *   chrome (title, close button, scrolling column), so this surface drops BOTH
 *   the collapse affordance and the back control; only the content remains.
 *
 * The three differ in chrome, never in data: the same stores, the same polling
 * and the same four sub-tabs serve all of them, so a behaviour can never drift
 * between surfaces.
 */
export type WorkBuddySurface = 'card' | 'page' | 'settings'

/**
 * Props delivered by the Plugin configuration slot / the Settings section.
 *
 * The slot keys this card registers against (`settings.section`, `main`,
 * `sidebar.panellist`) are not enumerated in the 0.1.7 `SlotMap` types — they
 * exist at runtime, but the shipped type table does not list them — so the
 * props are typed from the injected surface rather than `PropsRuntime<'…'>`.
 * The card also receives the host's `view` ('summary' | 'page') where the slot
 * projects one.
 */
export type WorkBuddyCardProps =
  Partial<WorkBuddyCardInjected>
  & { view?: string; surface?: WorkBuddySurface; backToConversation?: () => void }

/**
 * The refresh cadence when the Host does not say.
 *
 * The Host answers with the SAVED interval on every document (see
 * `pollIntervalMs`), and that is what the card actually arms — this constant is
 * only the fallback for an older Host that cannot answer, so it stays a plain
 * number rather than a second source of truth.
 *
 * It is NOT a module-level `POLL_INTERVAL_MS` any more: the value is a setting
 * now, and a constant that the timer did not read would be exactly the kind of
 * duplicate that drifts from the control it describes.
 */
const FALLBACK_POLL_INTERVAL_MS = 5 * 60_000

/**
 * Retry cadence for a status read that FAILED.
 *
 * The failed read used to be terminal: `status.status === 'error'` made
 * `hasAccounts` false, which gated both the 60s poll and the open effect, so a
 * single transient failure (a WebView fetch rejected while the DSH web process
 * was restarting) left "Failed to fetch" on screen until the card was closed
 * and reopened. Backoff doubles from BASE up to MAX and resets on the first
 * read that lands; nothing is armed while the card is collapsed.
 */
const STATUS_RETRY_BASE_MS = 3_000
const STATUS_RETRY_MAX_MS = 30_000

/**
 * The two codes the Host's loopback gate writes into a 403 body (issue #261).
 *
 * These are the ONLY 403 causes the card's usage route can produce: the gate
 * runs before any handler (see `requireLoopback` in `src/web-status.ts`), so a
 * 403 with a different or missing body means something else — an older Host, a
 * proxy, a truncated response — and must keep the generic advice. Naming the
 * cause here is what lets the card say "signing in again will not help" instead
 * of the generic (and, for this failure, false) "sign back in to WorkBuddy".
 *
 * `message` stays `HTTP 403` regardless: that string is the existing diagnostic
 * contract for `row.usageErrorHint` / `row.requestFailedHint` and is asserted by
 * tests. The gate code is carried in a SEPARATE state, not folded into it.
 */
type GateRefusal = 'host-not-trusted' | 'origin-not-trusted'

function gateRefusalOf(value: unknown): GateRefusal | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const code = (value as { error?: unknown }).error
  return code === 'host-not-trusted' || code === 'origin-not-trusted' ? code : undefined
}

/**
 * The reasoning tiers the local CodeBuddy CLI accepts for its `--effort` flag.
 *
 * Kept in sync with `EFFORT_LEVELS` in `src/cli-bridge/tool.ts` by hand: that
 * module imports the node runtime, so the client bundle cannot share the
 * constant — a drifted list here would offer a tier the CLI rejects.
 */
const CLI_BRIDGE_EFFORT_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

/**
 * The credential-region orders the quick-adjust picker offers for the CLI
 * route's `regionOrder`.
 *
 * The Host builds exactly two regions — `cn` and `global` (see
 * `REGION_KEYS` in `src/index.ts`), so every meaningful order of that pair
 * fits in these four presets: a preference, a reversed preference, or a
 * single-region lock. `''` (uncommitted) renders as the CLI's own default
 * order, CN first.
 */
const CLI_BRIDGE_REGION_ORDERS = ['cn,global', 'global,cn', 'cn', 'global'] as const

/**
 * Tooltip for one model's image checkbox. The box is pre-checked only for
 * models the vendored vendor table documents as natively multimodal, so the
 * two other outcomes need to say WHY they are off — otherwise a documented
 * text-only model and an unverified one look identically broken next to their
 * checked siblings.
 */
/**
 * The media roster from the Host's JSON, tolerantly.
 *
 * Anything that is not a row with a string id and a name is DROPPED, never
 * rendered: this is a read-only list, and a half-shaped entry is not worth an
 * exception that would take down the whole card. A Host older than the route
 * (or any other answer without `models`) yields an empty list, which the block
 * shows as "this tab publishes none" instead of as a failure.
 */
function readMediaRoster(value: unknown): readonly WorkBuddyWebMediaModel[] | undefined {
  const models = (value as { models?: unknown } | null | undefined)?.models
  if (!Array.isArray(models)) return undefined
  const rows: WorkBuddyWebMediaModel[] = []
  for (const entry of models as readonly unknown[]) {
    const record = entry as {
      id?: unknown
      name?: unknown
      tags?: unknown
      image?: { api?: unknown } | null
    } | null
    if (record === null || typeof record !== 'object') continue
    if (typeof record.id !== 'string' || record.id === '') continue
    const tags = Array.isArray(record.tags)
      ? (record.tags as readonly unknown[]).filter((tag): tag is string => typeof tag === 'string')
      : []
    const imageApi = record.image?.api === 'miora'
      ? 'miora'
      : record.image?.api === 'legacy' ? 'legacy' : undefined
    rows.push({
      id: record.id,
      name: typeof record.name === 'string' ? record.name : record.id,
      tags,
      ...(imageApi === undefined ? {} : { imageApi }),
    })
  }
  return rows
}

function imageCheckboxHint(model: { id: string }, t: Translate): string {
  switch (nativeModalityOf(model.id)) {
    case 'multimodal': return t('row.modelImage')
    case 'text': return t('row.modelImageText')
    default: return t('row.modelImageUnverified')
  }
}

/**
 * The upstream's own promotion badge for one model, or nothing.
 *
 * Drawn from the model's UNRESOLVED promo list at RENDER time, because a badge
 * is a function of the clock: the upstream's promotions run on wall-clock
 * hours in a named zone, so a badge chosen when the document was read would
 * keep claiming the night after the night is over. The card re-renders at
 * least once a minute while it is open (it polls the usage route), so a
 * window edge is picked up within a minute without a second timer.
 *
 * The chip says what the UPSTREAM says — its label, its colour, its hover
 * copy — and adds nothing of its own: a badge the user cannot trace back to
 * the upstream's feed is worse than no badge.
 *
 * One badge per model: the upstream's `priority` orders the entries that name
 * a model, and a model row is one line wide — two badges would push the
 * model name out of the row.
 */
function promoChip(model: WorkBuddyWebModel): ReactElement | null {
  const promo = selectPromoBadge(model.promos, Date.now())
  if (promo === undefined) return null
  const language = uiLanguage()
  const color = promoBadgeColor(promo)
  const tooltip = promoBadgeTooltip(promo, language)
  // A custom property cannot be written as an object literal in React's
  // `CSSProperties` type, so the style is built as a plain record first.
  const style: Record<string, string> | undefined = color === undefined
    ? undefined
    : { '--dsm-workbuddy-promo-color': color }
  return (
    <span
      className="dsm-workbuddy-model-promo"
      title={tooltip === '' ? undefined : tooltip}
      style={style}
    >
      {promoBadgeLabel(promo, language)}
    </span>
  )
}

/**
 * The multiplier to DRAW for a model right now (issue #120).
 *
 * A "night discount" badge used to sit next to the full price: the badge was
 * resolved against the clock while the number beside it was the catalog's
 * static figure. The discount lives in the same upstream entry, so both are
 * answered against the same clock — a promotion that is running and carries a
 * readable `replace` discount wins; otherwise the catalog figure stands.
 */
function effectiveRate(model: WorkBuddyWebModel): number | undefined {
  return selectPromoMultiplier(model.promos, Date.now()) ?? model.creditMultiplier
}

/** One region's unsaved model edits; switching tabs never drops these. */
interface WorkBuddyDraft {
  models: WorkBuddyWebModel[]
  enabledIds: Set<string>
  imageIds: Set<string>
  /** Model ids whose `off` thinking level is offered (issue #34). */
  offIds: Set<string>
  contextBudgets: Record<string, number>
  /**
   * The chosen DEFAULT thinking tier per model (issue #179).
   *
   * An absent key is a real value here — "follow the upstream's own
   * `defaultEffort`" — so removal (not an empty string) is what the picker's
   * first option writes. Keeping `''` in the map would persist a tier the model
   * does not declare and make the runtime fall back silently.
   */
  defaultThinkingEfforts: Record<string, string>
  /**
   * The refresh this draft came from was a DEGRADED read (issue #288): one
   * product document was refused and the other one answered, so the rows the
   * refused document published are missing from the answer.
   *
   * `null` means "the last refresh was COMPLETE" and `undefined` means "no
   * refresh has produced this draft" — two different facts, so they are two
   * different values. A draft that was never refreshed must not claim the
   * directory was complete.
   */
  degraded?: WorkBuddyWebCatalogDegradation | null
  /**
   * The model ids this draft carried over from the previous list because the
   * degraded refresh did not return them (issue #288).
   *
   * They are the upstream's offer — the refused document still publishes them
   * — so dropping them would shrink the user's directory, and a later save
   * would write the shrunken list back over the saved one. Naming them is
   * what lets the card say WHICH rows are from the saved snapshot.
   */
  carriedIds: readonly string[]
}

/** Inject or refresh the shared card CSS for the current client bundle. */
if (typeof document !== 'undefined') {
  const cssId = 'dsh-connect-workbuddy/client.css'
  const existing = document.querySelector<HTMLStyleElement>(`style[data-plugin-css="${cssId}"]`)
  if (existing !== null) {
    existing.textContent = WORKBUDDY_CARD_CSS
  } else {
    const styleTag = document.createElement('style')
    styleTag.dataset.plugin = 'dsh-connect-workbuddy'
    styleTag.dataset.pluginCss = cssId
    styleTag.textContent = WORKBUDDY_CARD_CSS
    document.head.appendChild(styleTag)
  }
}

/**
 * One probed path, with its cause. The presentation rules — which entries are
 * worth showing up front, and how a reason is labelled — live in
 * `./searched-paths.ts` so they are unit-testable without a DOM.
 */
function renderSearchedItem(
  item: WorkBuddyWebSearchPath,
  t: Translate,
): ReactElement {
  return (
    <li key={`${item.source}:${item.path}`}>
      <code>{item.path}</code>
      <span className={`dsm-workbuddy-searched-reason${item.reason === 'encrypted' ? ' dsm-workbuddy-searched-reason-encrypted' : item.reason === 'wrong-region' ? ' dsm-workbuddy-searched-reason-wrong-region' : ''}`}>
        {searchReasonLabel(item, t)}
        {item.message === undefined ? null : ` · ${item.message}`}
      </span>
    </li>
  )
}

/**
 * The probed-path list behind a signed-out card.
 *
 * Collapsed by default because it is a diagnostic, not a headline. The
 * interesting failures (encrypted / invalid / unreadable) are listed up front;
 * the merely-absent candidates — most of them, on any normal machine — sit
 * behind a second toggle, so the one entry that explains the failure is not
 * buried under a dozen "not found" lines. When nothing interesting was found
 * the absent list IS the explanation, so it opens directly.
 *
 * An `encrypted` failure deliberately adds NO notice of its own. It used to,
 * because the paragraph above still said "sign in once in the desktop app" —
 * the one action that cannot work when the credential exists but is encrypted.
 * `signedOutNotice` now answers that cause in the paragraph itself, so a second
 * copy here would restate it: the paragraph states the situation, this list
 * supplies the detail, and the per-entry label already says what each path is.
 */
function SearchedPaths(
  { items, t }: { items: readonly WorkBuddyWebSearchPath[], t: Translate },
): ReactElement {
  const view = searchedView(items)
  // Only an explicit click is remembered. Initializing state from the derived
  // value instead would freeze the first answer: this card re-probes every 60
  // seconds, so a machine that first reported only absent paths and later
  // reported an encrypted file would keep the findings hidden.
  const [explicitOpen, setExplicitOpen] = useState<boolean | undefined>(undefined)
  const showMissing = explicitOpen ?? view.missingOpen
  return (
    <details className="dsm-workbuddy-searched">
      <summary>{t('row.searchedTitle')} ({view.total})</summary>
      <p className="dsm-workbuddy-searched-hint">{t('row.searchedHint')}</p>
      <ul className="dsm-workbuddy-searched-list">
        {view.interesting.map(item => renderSearchedItem(item, t))}
        {showMissing ? view.missing.map(item => renderSearchedItem(item, t)) : null}
      </ul>
      {showMissing || view.missing.length === 0
        ? null
        : <button
          type="button"
          className="dsm-workbuddy-searched-more"
          onClick={() => { setExplicitOpen(true) }}
        >
          {t('row.searchedMore', { count: view.missing.length })}
        </button>}
    </details>
  )
}

function formatNumber(value: number): string {
  return new Intl.NumberFormat(undefined, {
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  }).format(value)
}

/**
 * Compact package-date rendering with time, e.g. `08/25 14:44`.
 *
 * `hourCycle: 'h23'` is what makes that example TRUE. Without it `Intl` defers
 * to the browser locale, and en-US produced `08/25, 02:44 PM` — 12-hour, with a
 * comma the template never asked for. `h23` (not `hour12: false`) keeps midnight
 * at `00:00` instead of `24:00`, and matches DSH's own clock cycle.
 */
function formatDate(value: number): string {
  return new Intl.DateTimeFormat(undefined, {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(value))
}

function formatCapacity(value: number | undefined, unknown: string): string {
  if (value === undefined) return unknown
  if (value >= 1_000_000 && value % 1_000_000 === 0) return `${value / 1_000_000}M`
  if (value >= 1_000 && value % 1_000 === 0) return `${value / 1_000}K`
  return formatNumber(value)
}

function dotStyle(status: WorkBuddyWebUsage['status']): Record<string, string> {
  const color = status === 'signed-in'
    ? 'var(--dsw-alias-state-success-primary, #22a06b)'
    : status === 'error'
      ? 'var(--dsw-alias-state-error-primary, #d92d20)'
      : 'var(--dsw-alias-label-dimmed, #9aa0a6)'
  return { background: color }
}

/**
 * Build the account-management view from a signed-out usage document.
 *
 * A rejected or otherwise unusable credential is still an account the user must
 * be able to inspect and remove. The signed-out document carries that roster,
 * but not the pool block: `AccountPool` deliberately renders nothing without
 * one. This adapter supplies the management shell without inventing balances,
 * probes, or a usable batch target. Preferences are retained from the last
 * signed-in snapshot when one exists; a first-load broken credential gets a
 * neutral projection consumed by `AccountPool`'s management-only view, which
 * deliberately renders no pool preferences rather than presenting defaults as
 * if they were the user's saved configuration.
 */
function accountManagementPool(
  accounts: readonly WorkBuddyWebAccount[],
  previous?: WorkBuddyWebPool,
): WorkBuddyWebPool {
  const previousRows = new Map((previous?.accounts ?? []).map(account => [account.accountId, account]))
  const ids = new Set(accounts.map(account => account.id))
  const rows: WorkBuddyWebPoolAccount[] = accounts.map((account, index) => {
    const previousRow = previousRows.get(account.id)
    const credentialOwner = account.credentialOwner ?? previousRow?.credentialOwner
    const enterprise = account.enterprise ?? previousRow?.enterprise
    const ordinal = account.ordinal ?? previousRow?.ordinal ?? index + 1
    return {
      accountId: account.id,
      accountName: account.accountName,
      ...account.alias === undefined ? {} : { alias: account.alias },
      ...credentialOwner === undefined ? {} : { credentialOwner },
      ...enterprise === undefined ? {} : { enterprise },
      ...account.tokenExpiresAtMs > 0 ? { credentialExpiresAtMs: account.tokenExpiresAtMs } : {},
      current: account.selected,
      // Membership is configuration, not proof of a usable credential. Keep it
      // for rows that still exist, while effectiveMemberAccountIds below stays
      // empty so a batch action cannot run without a resolved sign-in.
      member: previousRow?.member ?? false,
      ordinal,
    }
  })
  const base: WorkBuddyWebPool = previous ?? {
    enabled: false,
    checkinSupported: false,
    targetModelSource: 'none',
    accounts: [],
  }
  const keepKnown = (values: readonly string[] | undefined): readonly string[] =>
    (values ?? []).filter(id => ids.has(id))
  const {
    autoCheckinToday: _autoCheckinToday,
    growthRedeemToday: _growthRedeemToday,
    growthActivityToday: _growthActivityToday,
    targetModelId: _targetModelId,
    staleTargetModelId: _staleTargetModelId,
    ...saved
  } = base
  return {
    ...saved,
    targetModelSource: 'none',
    memberAccountIds: keepKnown(base.memberAccountIds),
    effectiveMemberAccountIds: [],
    orderAccountIds: keepKnown(base.orderAccountIds),
    accounts: rows,
    catalog: [],
  }
}

/**
 * The sentence a probe result gets, and how it should be coloured.
 *
 * The cooldown wording is the part that had to be got right. The upstream names
 * a "use again" time in two situations that describe a WAIT: a `Retry-After`
 * header, and the reset sentence it writes into its own failure BODY (where this
 * service actually puts it — its 429s carry no rate-limit header at all). So a
 * limited result WITHOUT either must say that plainly. Substituting a locally
 * invented countdown would be the single most misleading thing this feature
 * could do: it would look like an upstream answer while being a guess, and the
 * user would wait for a moment that means nothing.
 *
 * `out-of-credit` is deliberately NOT in that list any more. The monthly package
 * refresh point is a fact about the PACKAGE's cycle, not the earliest moment the
 * account can serve: check-in and top-ups replenish credits whenever they land.
 * Rendering it as a countdown told users to wait three weeks for credits that
 * could arrive today, so this row now borrows the pool's replenishment wording
 * from `availabilityLine` — one rule for the account row and the model row, so
 * the two cannot print different stories about the same measurement.
 */
/**
 * ` · 约 1 小时后` for a future instant, or `''` when there is none.
 *
 * Kept beside {@link probeResultView} rather than inlined so the "append only
 * when non-empty" rule cannot drift between the two outcomes that still carry a
 * stated WAIT (rate-limited, model-busy). The absolute instant stays the primary
 * text: it is the upstream's own answer, and the relative form is a convenience
 * derived from it.
 */
function retrySuffix(t: Translate, untilMs: number | undefined, nowMs: number): string {
  if (untilMs === undefined) return ''
  const remaining = remainingText(t, untilMs, nowMs)
  return remaining === '' ? '' : ` · ${remaining}`
}

/**
 * Render one measured speed, or why there is none (issue #92).
 *
 * The timestamp is PART of the value, not decoration: speed changes with load,
 * and a number without its moment is indistinguishable from a fresh one. When the
 * measurement could not be timed the row says so and names the reason — never a
 * zero, and never a guess extrapolated from `elapsedMs`, which for some runs is
 * time-to-first-token and for others a whole-request duration.
 */
export function tpsResultView(
  result: WorkBuddyWebTpsResult,
  t: Translate,
  measuredAtMs: number | undefined,
): { text: string, tone: 'ok' | 'warn' | 'bad' } {
  const stamp = measuredAtMs === undefined ? '' : ` · ${t('row.tpsMeasuredAt', { at: formatDate(measuredAtMs) })}`
  if (result.outcome === 'skipped') {
    return { text: `${result.message ?? t('row.probeSkipped')}${stamp}`, tone: 'warn' }
  }
  if (result.tokensPerSecond === undefined) {
    const reason = result.reason === 'few-chunks'
      ? 'row.tpsNoSample'
      : result.reason === 'no-usage'
        ? 'row.tpsNoUsage'
        : 'row.tpsAllFailed'
    return {
      text: result.samples > 0 && result.reason !== undefined
        ? `${t(reason)}${stamp}`
        : `${t('row.tpsAllFailed')}${stamp}`,
      tone: 'bad',
    }
  }
  const speed = result.samples < TPS_EXPECTED_RUNS
    ? t('row.tpsPartial', { tps: String(result.tokensPerSecond), samples: String(result.samples) })
    : result.timeToFirstTokenMs === undefined
      ? t('row.tpsValue', { tps: String(result.tokensPerSecond) })
      : t('row.tpsValueTtft', {
        tps: String(result.tokensPerSecond),
        ttft: (result.timeToFirstTokenMs / 1000).toFixed(1),
      })
  const cost = result.credit === undefined ? '' : ` · ${t('row.tpsCredit', { credit: String(result.credit) })}`
  return { text: `${speed}${cost}${stamp}`, tone: result.samples < TPS_EXPECTED_RUNS ? 'warn' : 'ok' }
}

/** Runs a complete measurement takes; below this the row says "n runs". */
const TPS_EXPECTED_RUNS = 3

export function probeResultView(
  result: WorkBuddyWebProbeResult,
  t: Translate,
  nowMs: number = Date.now(),
): { text: string, tone: 'ok' | 'warn' | 'bad' } {
  switch (result.outcome) {
    case 'ok': {
      const elapsed = result.elapsedMs === undefined ? undefined : `${String(result.elapsedMs / 1000)}s`
      return {
        text: elapsed === undefined ? t('row.probeOk') : t('row.probeOkMs', { ms: elapsed }),
        tone: 'ok',
      }
    }
    case 'rate-limited':
      return {
        text: result.retryAtMs === undefined
          ? t('row.probeRateLimitedUnknown')
          : t('row.probeRateLimitedAt', { at: formatDate(result.retryAtMs) })
            + retrySuffix(t, result.retryAtMs, nowMs),
        tone: 'warn',
      }
    case 'model-busy':
      // Its own state, never "被限流": the account is fine and switching it
      // would not help. `retryAtMs` here comes from the upstream's stated
      // MAGNITUDE ("about a minute", `retrySource: 'upstream-tips'`) rather than
      // a timestamp, which is why the label says what the failure actually is
      // instead of implying the upstream printed a time it never printed.
      return {
        text: result.retryAtMs === undefined
          ? t('row.probeModelBusyUnknown')
          : t('row.probeModelBusyAt', { at: formatDate(result.retryAtMs) })
            + retrySuffix(t, result.retryAtMs, nowMs),
        tone: 'warn',
      }
    case 'out-of-credit':
      // The stored monthly refresh is not an earliest recovery date. Reuse the
      // pool wording; a model result has no account-specific check-in evidence.
      return {
        text: `✗ ${availabilityLine(t, { probe: result }, nowMs)}`,
        tone: 'bad',
      }
    case 'credential-rejected': return { text: t('row.probeCredentialRejected'), tone: 'bad' }
    case 'account-restricted': return { text: t('row.probeAccountRestricted'), tone: 'bad' }
    case 'policy-rejected': return { text: t('row.probePolicyRejected'), tone: 'bad' }
    // `warn`, not `bad`: nothing about the account is wrong, and the row's own
    // job is to keep the user from reading this as "this account is broken".
    // The label says the remedy lives in the prompt.
    case 'channel-rejected': return { text: t('row.probeChannelRejected'), tone: 'warn' }
    // #379: `warn`, not `bad` — the model id is retired upstream, every account
    // would get the same answer, and the remedy is to pick a live test model.
    case 'model-not-found': return { text: t('row.probeModelNotFound'), tone: 'warn' }
    case 'model-tier': return { text: t('row.probeModelTier'), tone: 'warn' }
    case 'not-found': return { text: t('row.probeNotFound'), tone: 'bad' }
    case 'unavailable': return { text: t('row.probeUnavailable'), tone: 'bad' }
    // #537: prefer the Host's specific reason ("chat probe skipped so the
    // WorkBuddy app is not signed out") over the generic fallback, so the test
    // button does not imply the user's whole account is unusable or that they
    // must re-login in the WorkBuddy app just to run a diagnostic.
    case 'skipped': {
      const fallback = t('row.probeSkipped')
      return {
        text: result.message === undefined || result.message === ''
          ? fallback
          : `${fallback} · ${result.message}`,
        tone: 'warn',
      }
    }
    default:
      return {
        text: result.status === undefined
          ? t('row.probeFailed')
          : t('row.probeFailedStatus', { status: String(result.status) }),
        tone: 'bad',
      }
  }
}

/**
 * The model row's probe verdict. Kept as a component so the actual DOM can be
 * tested: the old inline renderer appended `inlineProbeReason` even after the
 * Host message had already become the main text, printing the same English
 * sentence twice (issue #537 review).
 */
export function ProbeResultLine({ result, t }: {
  result: WorkBuddyWebProbeResult
  t: Translate
}): ReturnType<typeof h> {
  const view = probeResultView(result, t)
  const reason = result.outcome === 'skipped'
    ? undefined
    : inlineProbeReason(result.outcome, result.message)
  return h('p', {
    className: `dsm-workbuddy-model-probe-result dsm-workbuddy-model-probe-result-${view.tone}`,
    role: 'status',
    // The full upstream text stays reachable even when the visible line is
    // localized or shortened.
    ...result.message === undefined ? {} : { title: result.message },
  }, view.text, reason === undefined ? null : ' · ' + reason)
}

/**
 * The configuration area's own crash face (issue #139).
 *
 * WHY THIS EXISTS. The host wraps every slot entry in its own
 * `SlotErrorBoundary`, and that boundary's failure face is an EMPTY
 * `<div data-slot-error>` (`dsh-client-ui-renderer`). So a render-time throw
 * anywhere inside this card does not look like an error — it looks like the
 * plugin never installed: the header stays, the whole configuration area
 * vanishes, and the only trace is one `console.error` line. That is precisely
 * how issue #139 was reported ("配置区整块消失"), and it is why the reporter
 * could not tell a real crash from a missing card.
 *
 * WHAT IT BUYS. The same catch, with a face that says what happened: the
 * message goes on screen, so a report can quote it without opening devtools.
 * It does NOT hide the error — `componentDidCatch` still logs it, so the
 * console keeps the full stack the host would have printed anyway.
 *
 * SCOPE: the BODY only, never the header. A user whose configuration crashed
 * must still be able to collapse and re-expand the card, and the header is
 * pure static markup — it cannot be the thing that threw.
 *
 * LIMITS, stated so nobody expects more than React gives: a boundary catches
 * errors thrown during RENDER, in lifecycle methods, and in constructors. It
 * does NOT catch throws from event handlers, timers, or promise callbacks —
 * so an async failure still surfaces the way it did before (inline error text
 * or the console), which is the correct behaviour for those paths.
 */
class CardBodyBoundary extends Component<
  { readonly t: Translate; readonly children: ReactNode },
  { readonly failed: boolean; readonly message: string | undefined }
> {
  state: { readonly failed: boolean; readonly message: string | undefined } = {
    failed: false,
    message: undefined,
  }

  static getDerivedStateFromError(error: unknown): { failed: boolean; message: string | undefined } {
    // A `SlotAssemblyError` means the SHELL is miswired (a missing provider),
    // and the host's own boundary deliberately rethrows it rather than
    // degrading. Swallowing it here would turn a loud wiring fault into a
    // quiet "configuration failed", so it is rethrown on purpose.
    if (error instanceof Error && error.name === 'SlotAssemblyError') throw error
    return { failed: true, message: error instanceof Error ? error.message : String(error) }
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    try {
      console.error('[dsh-connect-workbuddy] configuration area failed to render:', error, info.componentStack)
    } catch { /* a host without console must still draw the face */ }
  }

  render(): ReactNode {
    if (!this.state.failed) return this.props.children
    return (
      <div className="dsm-workbuddy-usage">
        <p className="dsm-workbuddy-usage-error">
          {this.props.t('row.cardCrashed')}
        </p>
        {this.state.message === undefined
          ? null
          : <p className="dsm-workbuddy-usage-error dsm-workbuddy-diag-mono">{this.state.message}</p>}
        <p className="dsm-workbuddy-diag-hint">{this.props.t('row.cardCrashedHint')}</p>
      </div>
    )
  }
}

/**
 * Render WorkBuddy sign-in state, credits, and model selection as one card.
 *
 * The body is wrapped in {@link CardBodyBoundary} INSIDE the render, not here:
 * the header must keep working when the body throws (see that class).
 */
export function WorkBuddyCard(props: WorkBuddyCardProps) {
  // The boundary needs a translation function to draw its face; the body
  // already refuses to render without one, so this throws the same error the
  // body would have thrown — just before the boundary could swallow it.
  if (props.t === undefined) throw new Error('WorkBuddy plugin card requires its translation function')
  return h(WorkBuddyCardBody, props)
}

function WorkBuddyCardBody({ t, settingsScope, view, surface, backToConversation }: WorkBuddyCardProps) {
  if (t === undefined) throw new Error('WorkBuddy plugin card requires its translation function')
  const pageSurface = surface === 'page'
  // The Settings shell owns the panel chrome, so this surface is content only:
  // no collapse header (the reader arrived at a page, not a card) and no back
  // control (there is no conversation panel to go back to behind a dialog).
  const settingsSurface = surface === 'settings'
  // A page surface is always expanded; only the card chrome toggles. The
  // collapse button is not rendered in page mode, so `setCardOpen` is unused there
  // — keeping a single `open` value lets the polling effects stay untouched.
  const [cardOpen, setCardOpen] = useState(view === 'page')
  const open = pageSurface || settingsSurface || cardOpen
  /** The region whose tab is on screen; each tab is its own provider stack. */
  const [activeRegion, setActiveRegion] = useState<WorkBuddyWebRegion>('cn')
  /**
   * Last-known usage per region, so tab dots survive tab switches.
   *
   * EMPTY until a real document lands (issue #77). It used to be seeded with a
   * `signed-out` placeholder, which was then rendered: for as long as the usage
   * route took to answer — and that wait is exactly what #77 reports — a user
   * with several signed-in accounts was told they were not signed in, with a
   * "detect accounts" button as the only way out. An absent region now renders
   * the loading line instead, and the first paint itself arrives from the
   * `detail=fast` document (local state only, no upstream call), so the rows
   * appear before anything billing-side has answered.
   */
  const [statusByRegion, setStatusByRegion] = useState<Partial<Record<WorkBuddyWebRegion, WorkBuddyWebUsage>>>({})
  /**
   * Regions whose account-management workspace has already opened.
   *
   * A signed-out document with no accounts is deliberately one compact screen.
   * Once this component has shown accounts for a region, however, deleting the
   * last one must not tear down the navigation around the action the user just
   * performed. Keeping this per region preserves that history without making a
   * different, never-used region inherit it.
   */
  const [openedAccountWorkspaces, setOpenedAccountWorkspaces] =
    useState<Partial<Record<WorkBuddyWebRegion, true>>>({})
  /**
   * Last signed-in pool snapshot, per region.
   *
   * A signed-out document lists accounts but carries no pool block. Retaining
   * only this configuration lets `AccountPool` stay mounted across the final
   * deletion while its rows come from the current account list (and therefore
   * disappear immediately). Volatile balances and probes are never copied into
   * that signed-out view by {@link accountManagementPool}.
   */
  const lastPoolByRegion = useRef<Partial<Record<WorkBuddyWebRegion, WorkBuddyWebPool>>>({})
  /**
   * Last signed-out account roster, per region.
   *
   * A failed usage read replaces a signed-out snapshot with the bare error
   * variant, which intentionally carries no accounts. The management workspace
   * still owns the operation that triggered that read (for example a committed
   * delete), so keep the last roster separately: the pool and its add/import /
   * export tools must stay mounted while the error banner offers a retry. A
   * later successful signed-out answer replaces this roster; another region
   * never inherits it.
   */
  const lastSignedOutAccountsByRegion =
    useRef<Partial<Record<WorkBuddyWebRegion, readonly WorkBuddyWebAccount[]>>>({})
  /**
   * The Host's loopback gate refused THIS card's own request (403, issue #261).
   *
   * Card-level, not per-region: the gate refuses every plugin route before any
   * handler runs, so one flag covers both tabs. It is the two codes from
   * `gateRefusalOf`, not a boolean — the remedies differ (Host authority vs a
   * foreign page), so the copy has to say which one it is. Kept out of
   * `statusByRegion` because a refusal is a property of the REQUEST, not of a
   * region's account state, and a later successful read clears it.
   */
  const [gateRefused, setGateRefused] = useState<GateRefusal | undefined>(undefined)
  /**
   * Which of the card's three sections is on screen.
   *
   * The section tabs exist because the card grew into one 3,500 px column that
   * carried two unrelated jobs: operating an account (who serves, how much is
   * left, which order) and editing the catalog (which models, what context
   * budget, which reasoning tiers). They even commit differently — an account
   * change lands on the click, a catalog change is a draft until saved — so a
   * single column put the save button three screens away from what it saves.
   *
   * Only the ACTIVE section is visible; the others stay MOUNTED (the `hidden`
   * attribute), so switching back never refetches, a half-filled draft
   * survives, and the pool keeps its log.
   */
  /* `capabilities` is a section of its own, not a corner of `accounts`: the
   * switches it holds authorize SPEND and tool registration, they commit on the
   * click (there is no Save button anywhere near them), and each is expected to
   * grow sub-options — a working directory for the CLI route, a per-image price
   * cap, an image size. Those have nowhere to go in a flat list under the tab
   * bar, where every added control competes with the account table for the same
   * screen.
   */
  const [panel, setPanel] = useState<'accounts' | 'models' | 'capabilities' | 'diag' | 'ledger' | 'sdk'>('accounts')
  const [busy, setBusy] = useState(false)
  const [settingsRevision, setSettingsRevision] = useState(0)
  /** Per-region unsaved model edits; a draft on one tab is never dropped by
   * switching to the other tab, only by that tab's discard/save. */
  const [drafts, setDrafts] = useState<Partial<Record<WorkBuddyWebRegion, WorkBuddyDraft>>>({})
  const [saving, setSaving] = useState(false)
  /** Save failure surfaced next to the buttons; cleared by the next attempt. */
  const [saveError, setSaveError] = useState<string | undefined>(undefined)
  /**
   * The price refresh's own busy/error pair, shared by its two entry points.
   *
   * Deliberately separate from `busy`, which the full directory refresh owns:
   * the two actions make different promises, and one being in flight must not
   * make the other's button look like it is doing something.
   */
  const [multiplierBusy, setMultiplierBusy] = useState(false)
  const [multiplierError, setMultiplierError] = useState<string | undefined>(undefined)
  const [switchingAccount, setSwitchingAccount] = useState(false)
  /**
   * The region's MEDIA model roster (read-only), keyed by region.
   *
   * NOT part of `statusByRegion`: the usage document is the editable model
   * directory, and folding media rows into it would put them in the saved
   * `lastCatalog` — where the adapter would offer an image model as a chat
   * model. It is a separate, cheap, read-only read that only the capability
   * panel needs.
   */
  const [mediaByRegion, setMediaByRegion] = useState<Partial<Record<WorkBuddyWebRegion, readonly WorkBuddyWebMediaModel[]>>>({})
  const [mediaError, setMediaError] = useState<string | undefined>(undefined)
  const [mediaBusy, setMediaBusy] = useState(false)
  /**
   * Whether the account pool's save is in flight. Both sections write into one
   * region slot and the Host merges per-region, so two concurrent saves can
   * interleave on a stale base and revert each other while both report success
   * — the two save buttons are serialized to make that impossible.
   */
  const [poolBusy, setPoolBusy] = useState(false)
  /**
   * 设备头设置：`undefined` = 还没读到 / 这台 Host 没有这条路由。
   *
   * 两种"没有值"必须合并成同一个信号（不渲染控件），因为卡片无论哪种情况都不该
   * 显示一个点不动的开关；区别只在实现上：前者下一轮轮询会补上，后者永远不会。
   */
  const [deviceSettings, setDeviceSettings] = useState<WorkBuddyDeviceSettings | undefined>(undefined)
  /** A refused account write (silently unpersisted settings on a locked file). */
  const [accountError, setAccountError] = useState<string | undefined>(undefined)
  /** Region whose on/off checkbox write is in flight, so its box can't race. */
  const [togglingRegion, setTogglingRegion] = useState<WorkBuddyWebRegion | undefined>(undefined)
  /**
   * Region whose SIDEBAR-credit checkbox write is in flight.
   *
   * Tracked separately from {@link togglingRegion} because they are different
   * fields of the same region slot: one in-flight write must not disable the
   * other control, and both must stay serialized against the SAVE writers.
   */
  const [togglingCredits, setTogglingCredits] = useState<WorkBuddyWebRegion | undefined>(undefined)
  /**
   * Which region's new-model-segment flag is being written right now.
   *
   * Tracked separately from {@link togglingCredits} for the same reason those
   * are separate from `togglingRegion`: they are different fields of one region
   * slot, so one in-flight write must not disable the other control while both
   * stay serialized against the SAVE writers.
   */
  const [togglingNewModels, setTogglingNewModels] = useState<WorkBuddyWebRegion | undefined>(undefined)
  /** Region whose original-composer preference is being written. */
  const [togglingCompactComposer, setTogglingCompactComposer] = useState<WorkBuddyWebRegion | undefined>(undefined)
  const [togglingAutoPaidFallback, setTogglingAutoPaidFallback] = useState<WorkBuddyWebRegion | undefined>(undefined)
  /**
   * Which video-model pin is being written right now: the tag string, or
   * undefined.
   *
   * A SEPARATE state from {@link togglingCredits} for the same reason those two
   * switches keep separate busy flags: the pin lives in a different field of the
   * same region slot, so one in-flight write must not disable the other control.
   */
  const [pinningVideoModel, setPinningVideoModel] = useState<string | undefined>(undefined)
  /**
   * The image-model picker's in-flight marker (issue #241).
   *
   * Separate from {@link pinningVideoModel} for the same reason that one is
   * separate from {@link togglingCredits}: the two write different fields of the
   * same region slot, so one pending write must not disable the other control.
   */
  const [pinningImageModel, setPinningImageModel] = useState<boolean>(false)
  /**
   * The OPTIONAL CodeBuddy CLI route switch (global: one switch, one budget).
   *
   * `undefined` until the first Host answer arrives, so the box renders the
   * committed value instead of guessing — the same rule as `creditsShownOn`.
   */
  const [cliBridgeOn, setCliBridgeOn] = useState<boolean | undefined>(undefined)
  const [cliBridgeBusy, setCliBridgeBusy] = useState(false)
  /**
   * The OPTIONAL sidebar-row switch (PR #188).
   *
   * `undefined` until the first Host answer arrives, so the box renders the
   * committed value instead of guessing — the same rule as `cliBridgeOn`.
   */
  const [sidebarPanelOn, setSidebarPanelOn] = useState<boolean | undefined>(undefined)
  const [sidebarPanelBusy, setSidebarPanelBusy] = useState(false)
  /** WorkBuddy web-search opt-in (issue #332); undefined = read committed settings. */
  const [webSearchOn, setWebSearchOn] = useState<boolean | undefined>(undefined)
  const [webSearchBusy, setWebSearchBusy] = useState(false)
  /** This card's own successful write of the refresh interval, if any. */
  const [pollIntervalOn, setPollIntervalOn] = useState<number | undefined>(undefined)
  const [pollIntervalBusy, setPollIntervalBusy] = useState(false)
  /**
   * The CN gateway editor's draft (issue #220). `undefined` = "not edited", so
   * the field shows the SAVED value and a background refresh cannot overwrite
   * what the user is typing — the same rule the model drafts follow.
   */
  const [cnBaseDraft, setCnBaseDraft] = useState<string | undefined>(undefined)
  const [cnBaseSaving, setCnBaseSaving] = useState(false)
  const [cnBaseError, setCnBaseError] = useState<string | undefined>(undefined)
  const [cnBaseNotice, setCnBaseNotice] = useState<string | undefined>(undefined)
  /**
   * The quick-adjust pins of the CLI route (model, effort, region order) made
   * by THIS card instance.
   *
   * Each is `undefined` until the user changes its picker here: the value
   * then renders from the Host's answer (the authoritative mirror) and falls
   * back to the settings snapshot only when the Host cannot say — the same
   * rule as `cliBridgeOn`. A failed write reverts to `undefined`, so the
   * picker shows the COMMITTED value again instead of one that never landed.
   */
  const [cliBridgeModel, setCliBridgeModel] = useState<string | undefined>(undefined)
  const [cliBridgeModelBusy, setCliBridgeModelBusy] = useState(false)
  const [cliBridgeEffort, setCliBridgeEffort] = useState<string | undefined>(undefined)
  const [cliBridgeEffortBusy, setCliBridgeEffortBusy] = useState(false)
  const [cliBridgeRegionOrder, setCliBridgeRegionOrder] = useState<string | undefined>(undefined)
  const [cliBridgeRegionOrderBusy, setCliBridgeRegionOrderBusy] = useState(false)
  /**
   * The upstream-identity switches the user flipped in this session.
   *
   * `undefined` means "not touched here, read the committed settings"; a flipped
   * value wins until the next snapshot agrees (same rule as `cliBridgeOn`). Each
   * switch has its own busy flag so flipping one does not disable the others —
   * they are independent writes, and a shared flag would make the card feel
   * frozen while one of them is in flight.
   */
  const [usageIdentityOn, setUsageIdentityOn] = useState<boolean | undefined>(undefined)
  const [usageIdentityBusy, setUsageIdentityBusy] = useState(false)
  const [keepPromptLastOn, setKeepPromptLastOn] = useState<boolean | undefined>(undefined)
  const [keepPromptLastBusy, setKeepPromptLastBusy] = useState(false)
  const [sessionTitleOn, setSessionTitleOn] = useState<boolean | undefined>(undefined)
  const [sessionTitleBusy, setSessionTitleBusy] = useState(false)
  const [channelRejectContinueOn, setChannelRejectContinueOn] = useState<boolean | undefined>(undefined)
  const [channelRejectContinueBusy, setChannelRejectContinueBusy] = useState(false)
  const [dropAllThinkingOn, setDropAllThinkingOn] = useState<boolean | undefined>(undefined)
  const [dropAllThinkingBusy, setDropAllThinkingBusy] = useState(false)
  /**
   * Probe results, keyed by region then model id.
   *
   * Kept per region for the same reason drafts are: the two tabs are separate
   * provider stacks, so a test run on one tab must not be clobbered — or shown —
   * as the other tab's answer.
   */
  const [probes, setProbes] = useState<Partial<Record<WorkBuddyWebRegion, Record<string, WorkBuddyWebProbeResult>>>>({})
  /** Model ids with a probe in flight, so each row's button can disable itself. */
  const [probing, setProbing] = useState<Record<string, boolean>>({})
  /** Probe failure that is not attributable to one model (a dead route, say). */
  const [probeError, setProbeError] = useState<string | undefined>(undefined)
  /**
   * The active region's probe results, mirrored into a ref.
   *
   * The sweep loop reads each verdict as soon as it lands, and state read inside
   * an async loop is the value captured when the loop STARTED — so counting from
   * `probes` would tally the previous run's answers. The ref is updated in the
   * same place the state is, so the two cannot drift.
   */
  const probesRef = useRef<Record<string, WorkBuddyWebProbeResult>>({})
  /** Progress of an in-flight sweep, or undefined when none is running. */
  const [sweeping, setSweeping] = useState<{ done: number, total: number } | undefined>(undefined)
  /**
   * Measured output speed per model (issue #92), keyed by model id.
   *
   * Kept in its own map, NOT merged into `probes`: a speed run says nothing about
   * availability and an availability run says nothing about speed, so one map
   * holding both would let a fresh speed reading overwrite a stale availability
   * verdict (or the reverse) with no field to tell them apart.
   *
   * Deliberately survives a region switch's re-render but is NOT persisted: a
   * speed number is only meaningful with the moment it was taken, and a stored
   * one would be indistinguishable from a fresh measurement. The row prints the
   * time beside it for the same reason.
   */
  const [tpsResults, setTpsResults] = useState<Record<string, WorkBuddyWebTpsResult>>({})
  /** Which speed runs are in flight, so the row and the sweep button can spin. */
  const [tpsProbing, setTpsProbing] = useState<Record<string, boolean>>({})
  /** Progress of a speed sweep, so the button can show "n/m" instead of hanging. */
  const [tpsSweeping, setTpsSweeping] = useState<{ done: number, total: number } | undefined>(undefined)
  /** When each model's speed was measured, in ms; printed beside the number. */
  const [tpsMeasuredAt, setTpsMeasuredAt] = useState<Record<string, number>>({})
  /** The last sweep's tally, cleared when the next one starts. */
  const [sweepSummary, setSweepSummary] = useState<string | undefined>(undefined)
  /** Page-like surfaces use this node as the anchor for their scroll observer. */
  const pageRef = useRef<HTMLDivElement | null>(null)
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  useEffect(() => settingsScope?.subscribe(() => { setSettingsRevision(value => value + 1) }), [settingsScope])

  /**
   * Sticky tabs and save bars describe the scrollport that actually moves them.
   *
   * The standalone page scrolls itself; the Settings surface leaves overflow
   * visible and delegates scrolling to the host column. `observeStickyLayout`
   * resolves that ancestor, listens for reflow as well as scrolling, and returns
   * the cleanup React needs when the surface unmounts or StrictMode replays the
   * effect.
   */
  useEffect(() => {
    if ((!pageSurface && !settingsSurface) || pageRef.current === null) return
    return observeStickyLayout(pageRef.current)
  }, [pageSurface, settingsSurface])

  /**
   * Per-region latest-wins guard for the usage fetch.
   *
   * Two refreshes can overlap — the 60s poll, a save, a batch action, the
   * account re-scan — and they are plain `fetch`es with no ordering guarantee.
   * Without a guard the SLOWER response wins, so a snapshot taken before a
   * check-in could land after one taken after it and overwrite the newer
   * credits. The guard makes "the last request started" the one that is applied,
   * whatever order the responses arrive in.
   *
   * Keyed by region, not global: the card deliberately fetches BOTH regions at
   * once (`for (const region of WORKBUDDY_REGIONS)` below), so a single shared
   * counter would make each of those two calls cancel the other and leave one
   * tab permanently stale.
   *
   * The rule itself is the tested `createLatestWins` factory, not a second
   * implementation written here.
   *
   * `begin()` returns a probe that reports **stale**: `true` once a newer call
   * has claimed the same region (see `src/account-pool.ts`). So the variable is
   * named `stale` and the bail-out is `if (stale())` — the same polarity as the
   * Host's rotation guard in `src/index.ts`. Naming it `fresh` and writing
   * `if (!fresh())` inverts the poll: every response that is NOT superseded —
   * i.e. every response in the single-fetch case — gets discarded, and the card
   * renders its placeholder forever. That defect shipped once; the polarity is
   * now pinned by a rendered assertion rather than by the spelling of the
   * identifier.
   */
  const usageGuard = useRef(createLatestWins<WorkBuddyWebRegion>())

  const refreshUsage = useCallback(async (
    region: WorkBuddyWebRegion,
    signal?: AbortSignal,
  ): Promise<WorkBuddyWebUsage | undefined> => {
    // Claimed BEFORE the fetch: any request that starts later supersedes this
    // one, even if this one's response arrives after it.
    const stale = usageGuard.current.begin(region)
    // The 403 gate cause, if this response carried one. Applied only when this
    // request is still the freshest, below — a stale answer must not set (or
    // clear) a card-level flag that a newer request owns.
    let gateCause: GateRefusal | undefined
    try {
      const response = await fetch(resolveRequestUrl(withWorkBuddyRegion(WORKBUDDY_USAGE_PATH, region)), {
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
        ...signal === undefined ? {} : { signal },
      })
      const value: unknown = await response.json().catch(() => undefined)
      if (!response.ok) {
        // The loopback gate answers 403 with a STRUCTURED cause in the body
        // (`host-not-trusted` / `origin-not-trusted`). `message` stays `HTTP 403`
        // for the existing error contract; the cause is carried separately so
        // the render can replace the generic (and here false) "sign back in"
        // advice with the one thing that actually helps. Any other 403 keeps
        // the generic path — see `gateRefusalOf`.
        gateCause = gateRefusalOf(value)
        throw new Error(`HTTP ${response.status}`)
      }
      const usage = value as WorkBuddyWebUsage
      // Superseded while in flight: applying now would clobber a newer snapshot.
      if (stale()) return undefined
      observeHostCompactComposer(region, usage.status === 'error' ? undefined : usage.compactComposer)
      if (mounted.current && signal?.aborted !== true) {
        // A read that landed proves the gate is no longer refusing this card.
        setGateRefused(undefined)
        setStatusByRegion(prev => ({ ...prev, [region]: usage }))
      }
      return usage
    } catch (error: unknown) {
      // The error path is guarded too: a stale failure would otherwise replace
      // a newer successful snapshot with an error banner.
      if (stale()) return undefined
      if (mounted.current && signal?.aborted !== true) {
        setGateRefused(gateCause)
        const message = error instanceof Error ? error.message : t('row.requestFailed')
        // Do NOT collapse the region into the union's `{ status: 'error' }`
        // variant when we already have data. That variant carries NO fields —
        // no `accounts`, `pool`, `credits` or `models` — and the whole panel
        // body is gated on `status === 'signed-in'`, so replacing a healthy
        // snapshot with it blanks the account picker, the credits panel, the
        // model directory AND the account pool because one refresh failed. A
        // user midway through editing pool settings would watch their panel
        // vanish after pressing Save, which reads as data loss.
        //
        // Keeping the last good snapshot with a `refreshError` overlay shows
        // the same information the failure would have hidden, plus the reason —
        // the pattern `creditsError` and `checkinError` already use per section.
        setStatusByRegion(prev => {
          const previous = prev[region]
          if (previous !== undefined && previous.status === 'signed-in') {
            return { ...prev, [region]: { ...previous, refreshError: message } }
          }
          // Nothing to preserve: this region never loaded, so the bare error
          // state is the honest answer (it drives the sign-in guidance).
          return { ...prev, [region]: { status: 'error', message } }
        })
      }
      return undefined
    }
  }, [t])

  /**
   * FIRST PAINT (issue #77): the same usage document, built from LOCAL state
   * only — no billing request, no per-account check-in read.
   *
   * Why this exists. The card used to paint nothing until ONE monolithic
   * document landed, and that document's tail awaited an upstream call per
   * account (credits for every pool member, check-in for every account, plus
   * the selected account's own two). Each of those has a 30-second timeout and
   * no retry, so a slow or throttled upstream stacked the waits and the panel
   * stayed empty for the reported 30–60 seconds — showing a "not signed in"
   * placeholder the whole time, because that is what an absent document
   * rendered as.
   *
   * The Host answers `detail=fast` from the credential store, the local pool
   * roster and the measurement caches, so this is one local round trip. It
   * carries the whole account table (the row list lives in the `pool` block),
   * which is the part the user came for; credits, check-in and the selected
   * account's live figures arrive with the full document that follows.
   *
   * Deliberately a SEPARATE callback instead of a `detail` argument on
   * `refreshUsage`: the ordering guard inside that callback is pinned by a
   * source test that counts its writes and freshness checks, and a second
   * write path in there would either break the pin or hide a real regression
   * behind it. Here the rules are simple and independent — this response never
   * downgrades a region that has already answered in full.
   */
  const refreshUsageFast = useCallback(async (
    region: WorkBuddyWebRegion,
    signal?: AbortSignal,
  ): Promise<void> => {
    const stale = usageGuard.current.begin(region)
    try {
      const response = await fetch(resolveRequestUrl(withWorkBuddyRegionFastDetail(WORKBUDDY_USAGE_PATH, region)), {
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
        ...signal === undefined ? {} : { signal },
      })
      if (!response.ok) return
      const value: unknown = await response.json().catch(() => undefined)
      const usage = value as WorkBuddyWebUsage | undefined
      if (usage === undefined) return
      // Superseded while in flight: a newer request owns this region now.
      if (stale()) return
      observeHostCompactComposer(region, usage.status === 'error' ? undefined : usage.compactComposer)
      if (!mounted.current || signal?.aborted === true) return
      setStatusByRegion(prev => {
        const previous = prev[region]
        // A later first paint never REPLACES a region that already answered in
        // full: the fast document is the poorer one (it deliberately carries no
        // credits and no live pool figures), so writing it over a complete
        // snapshot would blank columns that were already on screen. Only a
        // region with nothing — or with a bare error from an attempt that never
        // loaded — takes the fast paint.
        if (previous !== undefined && previous.status === 'signed-in') return prev
        return { ...prev, [region]: usage }
      })
    } catch {
      // A failed first paint is not an error state: it is simply no paint yet,
      // and the full document is already on its way. The loading line stays up
      // until one of them lands.
    }
  }, [])

  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    // The FIRST-PAINT fetch runs before the full one (issue #77), for every
    // region and in parallel: the account table appears after one local round
    // trip instead of after the billing reads. The full document is then issued
    // as before, and because it begins its own generation after the fast one
    // has landed, the two cannot invalidate each other — the fast answer is
    // applied while it is still the newest request for that region.
    void (async () => {
      await Promise.all(WORKBUDDY_REGIONS.map(async region => {
        await refreshUsageFast(region, controller.signal)
      }))
      // The card was closed (or the tab switched) while the first paint was in
      // flight: the cleanup aborted this generation, so do not start the
      // expensive one against a dead signal.
      if (controller.signal.aborted) return
      // BOTH regions, not just the active tab: both switches are always rendered
      // in the tab bar, and the Host is where `regionOn` reads their state from.
      // Fetching only the active region left the other switch on the mirror
      // fallback until its tab was clicked — which is exactly the stale source
      // this card is trying to stop trusting.
      for (const region of WORKBUDDY_REGIONS) {
        void refreshUsage(region, controller.signal)
      }
    })()
    return () => { controller.abort() }
  }, [open, activeRegion, refreshUsage, refreshUsageFast])

  /**
   * The document this tab is rendering, or `undefined` before ANY has landed.
   *
   * The distinction is the point of issue #77: an absent document used to be
   * rendered as the `signed-out` placeholder below, so for the whole time the
   * usage route was out the card told a signed-in user they were not signed in
   * and offered "detect accounts" as the only remedy. `loading` now gates that
   * branch, and the placeholder is only a safe shape for the reads below it.
   */
  const loaded: WorkBuddyWebUsage | undefined = statusByRegion[activeRegion]
  const loading = loaded === undefined
  const status: WorkBuddyWebUsage = loaded
    ?? { status: 'signed-out', accounts: [], selectionExplicit: false }
  /**
   * Whether the ACTIVE region has a usable sign-in.
   *
   * This is ONE fact, not a synonym for "there are accounts" or "show the
   * section workspace". A rejected credential can leave a locally readable
   * account roster behind, and that roster still needs its management controls.
   */
  const signedIn = status.status === 'signed-in'
  /**
   * The refresh cadence to arm, from the Host's answer.
   *
   * Read off the ACTIVE region's document, which is the one the timer refreshes.
   * An absent or unrecognized value falls back to 5 minutes — the same coercion
   * the Host applies, so a hand-edited profile cannot make the card poll faster
   * than the setting allows.
   */
  const pollIntervalMs = (() => {
    // `in` rather than a plain read: the union's `{ status: 'error' }` variant
    // carries no data at all, and a failed re-read must not decide the cadence.
    const raw = 'pollIntervalMs' in status ? status.pollIntervalMs : undefined
    return typeof raw === 'number' && WORKBUDDY_POLL_INTERVALS_MS.includes(raw)
      ? raw
      : FALLBACK_POLL_INTERVAL_MS
  })()

  /**
   * Whether the ACTIVE region knows of any account at all.
   *
   * This is the poll's precondition in place of `status === 'signed-in'`. The
   * signed-in flag means "a credential resolves", which is false for a region
   * whose accounts exist but none is usable yet — exactly the state an import
   * or a fresh OAuth sign-in creates. Polling on it meant those regions never
   * refreshed, so the list stayed empty until the card was reopened.
   */
  const hasAccounts = status.status !== 'error' && status.accounts.length > 0
  /**
   * Whether the current snapshot proves that account management has something
   * to show: either a usable credential or at least one known local account.
   */
  const canManageAccounts = signedIn || hasAccounts
  /**
   * Whether the section workspace has opened for this region in this mount.
   *
   * The second half is the lifecycle bit. A live account count alone would
   * unmount the tabs and pool at the exact moment the final account is deleted,
   * losing the navigation and the operation state that surrounded that action.
   * It is scoped per region so a never-used signed-out region keeps the compact
   * first-run screen.
   */
  const accountWorkspaceOpened =
    canManageAccounts || openedAccountWorkspaces[activeRegion] === true
  /**
   * A panel selected before the credential stopped resolving cannot remain the
   * visible destination once its tab is disabled. Accounts and global
   * capabilities work without a credential; every data-backed section falls
   * back to accounts until sign-in resolves again.
   */
  const activePanel = signedIn || panel === 'accounts' || panel === 'capabilities'
    ? panel
    : 'accounts'
  const signedInPool = signedIn ? status.pool : undefined
  const signedOutAccounts = status.status === 'signed-out' ? status.accounts : undefined

  useEffect(() => {
    if (signedOutAccounts === undefined) return
    lastSignedOutAccountsByRegion.current = {
      ...lastSignedOutAccountsByRegion.current,
      [activeRegion]: signedOutAccounts,
    }
  }, [activeRegion, signedOutAccounts])

  useEffect(() => {
    if (!open || !canManageAccounts) return
    setOpenedAccountWorkspaces(previous =>
      previous[activeRegion] === true
        ? previous
        : { ...previous, [activeRegion]: true })
  }, [open, activeRegion, canManageAccounts])

  useEffect(() => {
    if (signedInPool === undefined) return
    lastPoolByRegion.current = {
      ...lastPoolByRegion.current,
      [activeRegion]: signedInPool,
    }
  }, [activeRegion, signedInPool])

  useEffect(() => {
    // Gate on HAVING AN ACCOUNT, not on `signed-in`. A region whose only
    // accounts were just imported or just signed in through OAuth is not
    // `signed-in` (no credential resolves yet), so gating on that status left
    // the very case the import/sign-in produces with no poll at all — the new
    // account could only appear after the card was closed and reopened. An
    // account list is the real precondition for wanting a refresh.
    if (!open || !hasAccounts) return
    const controller = new AbortController()
    const timer = window.setInterval(
      () => { void refreshUsage(activeRegion, controller.signal) },
      pollIntervalMs,
    )
    return () => {
      window.clearInterval(timer)
      controller.abort()
    }
  }, [open, activeRegion, refreshUsage, status.status, pollIntervalMs])

  /**
   * 设备头设置：卡片打开时读一次。
   *
   * 不跟 60 秒轮询走：这份文档只在用户自己点开关或保存齿轮时变，定时重读只是
   * 每分钟多一次请求。每次写完都把 Host 的返回值直接放进状态（见下面两个
   * handler），所以这个标签页看到的永远是最新写入的那一份。
   */
  useEffect(() => {
    if (!open) return
    let cancelled = false
    void (async () => {
      try {
        const settings = await fetchDeviceSettings(WORKBUDDY_DEVICE_PROFILE_PATH)
        if (!cancelled && mounted.current) setDeviceSettings(settings)
      } catch {
        // 读失败当作"这台 Host 没有这条路由"：不渲染控件，也不打扰用户——
        // 设备参数是可选功能，读不到它不该在卡片上留下一行红字。
      }
    })()
    return () => { cancelled = true }
  }, [open])

  /** 切档：Host 是唯一真源，所以用它的返回值覆盖本地状态，而不是猜一个。 */
  const changeDeviceMode = async (mode: WorkBuddyDeviceMode): Promise<void> => {
    const settings = await putDeviceMode(WORKBUDDY_DEVICE_PROFILE_PATH, mode)
    if (mounted.current) setDeviceSettings(settings)
  }

  /** 保存一个账号的覆盖值。抛错由 AccountPool 接住并留在弹窗里。 */
  const saveDeviceProfile = async (
    accountId: string,
    values: { machineId: string, sessionId: string },
  ): Promise<void> => {
    const settings = await putDeviceProfile(WORKBUDDY_DEVICE_PROFILE_PATH, accountId, values)
    if (mounted.current) setDeviceSettings(settings)
  }

  /**
   * Recover from a failed status read without a close/reopen.
   *
   * Keyed on the document identity (`loaded`), not on `status.status`: every
   * failed read writes a FRESH `{ status: 'error' }` object, so the identity
   * changes and the next attempt is armed. A successful read replaces it with a
   * new object too, which resets the counter through the branch below.
   */
  const statusRetries = useRef(0)
  useEffect(() => {
    if (!open || status.status !== 'error') {
      statusRetries.current = 0
      return
    }
    const delay = Math.min(STATUS_RETRY_MAX_MS, STATUS_RETRY_BASE_MS * 2 ** statusRetries.current)
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      statusRetries.current += 1
      void refreshUsage(activeRegion, controller.signal)
    }, delay)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [open, activeRegion, refreshUsage, loaded])


  /**
   * Re-detect the local sign-ins and refresh the panel.
   *
   * This deliberately writes NO account selection. It used to persist whatever
   * row the store reported as "selected" whenever that differed from the saved
   * value, which had two harmful effects: with no explicit choice it turned the
   * documented default (follow the app's current sign-in) into a permanent
   * explicit binding — so a later sign-in in the app was no longer followed —
   * and with an orphaned saved id it silently re-bound the region to a
   * different account, which is the silent switch that the strict
   * no-fallback rule exists to prevent. Re-detecting and re-picking are
   * separate actions now; the picker and Clear button own the selection.
   */
  const rescanAccounts = async (): Promise<void> => {
    setBusy(true)
    setAccountError(undefined)
    try {
      const response = await fetch(resolveRequestUrl(withWorkBuddyRegion(WORKBUDDY_ACCOUNTS_REFRESH_PATH, activeRegion)), {
        method: 'POST', headers: { accept: 'application/json' }, credentials: 'same-origin',
      })
      const body = await response.json() as { accounts?: { id: string }[]; dismissalsCleared?: boolean }
      if (!response.ok || !Array.isArray(body.accounts)) throw new Error(`HTTP ${response.status}`)
      // The Host VERIFIES that the hides are gone (see `clearDismissals`) and
      // says so; `false` means a locked vault file defeated both the unlink and
      // the rewrite. Without this line the card showed a successful scan while
      // the account the user was trying to recover stayed hidden — the button
      // silently not doing what its own tooltip promises.
      //
      // Absent means a Host that predates the flag, which is not a failure.
      if (body.dismissalsCleared === false) setAccountError(t('row.rescanHidesKept'))
      await refreshUsage(activeRegion)
    } catch (error: unknown) {
      if (mounted.current) setAccountError(error instanceof Error ? error.message : t('row.requestFailed'))
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  const switchAccount = async (accountId: string): Promise<void> => {
    if (settingsScope === undefined) return
    setSwitchingAccount(true)
    setAccountError(undefined)
    try {
      // Verified write: `set()` resolving does not prove the value was stored
      // (see `writeAccountSlot`), and a silently dropped switch would leave the
      // picker showing one account while another one serves.
      await writeAccountSlot(settingsScope, activeRegion, accountId)
      await refreshUsage(activeRegion)
    } catch (error: unknown) {
      if (mounted.current) setAccountError(error instanceof Error ? error.message : t('row.requestFailed'))
    } finally {
      if (mounted.current) setSwitchingAccount(false)
    }
  }

  /**
   * Whether one region's provider is switched on.
   *
   * The HOST's answer wins, because on this deployment it is the only writer
   * that lands: the switch goes through the plugin's Host save endpoint (that
   * endpoint is the only writer that cannot drop the sibling region), and a
   * write made there does NOT update the browser settings mirror. Reading the
   * mirror therefore left the checkbox stuck ON after a successful disable —
   * "不能正确取消国际版/国内版" — even though `enabled: false` was already in
   * the profile configuration. The Host sends the committed value it derives
   * from its own config (`status.enabled`, see `deps.regionEnabled`), so the
   * card renders that.
   *
   * The mirror stays as the FALLBACK: a host that predates the field, or a
   * status that has not loaded yet, still renders from the stored document
   * rather than guessing. Both rules are the same opt-out rule (only an
   * explicit `false` disables), so the two sources cannot disagree — only one
   * of them can be stale.
   */
  const regionOn = (item: WorkBuddyWebRegion): boolean => {
    // The `error` arm of the union carries no `enabled` in its TYPE (the Host
    // still fills it at runtime), so the field is read through a narrow probe
    // rather than widening the union for one consumer.
    const usage = statusByRegion[item] as { enabled?: unknown } | undefined
    const fromHost = usage?.enabled
    if (typeof fromHost === 'boolean') return fromHost
    return regionEnabledOf(settingsScope?.getSnapshot().value, item)
  }
  const activeRegionOn = regionOn(activeRegion)

  /**
   * Whether one region's sidebar credit line is shown — for the ACTIVE tab.
   *
   * Prefers the Host's answer, exactly like {@link regionOn} and for the same
   * measured reason: on the affected 0.1.7 deployment the browser's settings
   * mirror never picks up this plugin's writes, so a checkbox reading the mirror
   * rendered its previous value after a successful save and looked impossible to
   * turn off ("关闭不了"). The Host is the authority; the mirror is only a
   * fallback for a Host line that predates the field.
   */
  const creditsShownOn = (item: WorkBuddyWebRegion): boolean => {
    const usage = statusByRegion[item] as { showCreditsInMainUi?: unknown } | undefined
    const fromHost = usage?.showCreditsInMainUi
    if (typeof fromHost === 'boolean') return fromHost
    return regionCreditsShownOf(settingsScope?.getSnapshot().value, item)
  }

  /** Verified Host cache first, usage document second, settings mirror last. */
  const compactComposerOn = (item: WorkBuddyWebRegion): boolean => {
    const cached = hostCompactComposerOf(item)
    if (typeof cached === 'boolean') return cached
    const usage = statusByRegion[item] as { compactComposer?: unknown } | undefined
    if (typeof usage?.compactComposer === 'boolean') return usage.compactComposer
    return regionCompactComposerOf(settingsScope?.getSnapshot().value, item)
  }

  /** Host answer first; this opt-in can spend credits, so absent is OFF. */
  const autoPaidFallbackOn = (item: WorkBuddyWebRegion): boolean => {
    const usage = statusByRegion[item] as { autoPaidFallback?: unknown } | undefined
    if (typeof usage?.autoPaidFallback === 'boolean') return usage.autoPaidFallback
    return regionAutoPaidFallbackOf(settingsScope?.getSnapshot().value, item)
  }

  /**
   * Whether this region's composer pill may show its "· N 新模型" segment.
   *
   * Host answer first, settings mirror second — same measured reason as
   * {@link creditsShownOn}. Both sources read this flag OPT-IN (`=== true`):
   * "new" means first seen by THIS machine, so on a fresh install it would
   * announce the entire roster, and an absent value must not become consent.
   * See `showNewModelsInMainUi` in the schema.
   */
  const newModelsShownOn = (item: WorkBuddyWebRegion): boolean => {
    const usage = statusByRegion[item] as { showNewModelsInMainUi?: unknown } | undefined
    if (typeof usage?.showNewModelsInMainUi === 'boolean') return usage.showNewModelsInMainUi
    return regionNewModelsShownOf(settingsScope?.getSnapshot().value, item)
  }

  /**
   * Whether the model may call the image tool in this region.
   *
   * Read off the Host's answer first, like {@link creditsShownOn} and for the
   * same measured reason — the browser mirror is stale for this namespace on the
   * affected 0.1.7 deployments, and here a stale `true` would be worse than a
   * dead checkbox: it would claim the spending capability is on.
   */
  const imageToolOn = (item: WorkBuddyWebRegion): boolean => {
    const usage = statusByRegion[item] as { imageToolEnabled?: unknown } | undefined
    if (typeof usage?.imageToolEnabled === 'boolean') return usage.imageToolEnabled
    return regionImageToolEnabledOf(settingsScope?.getSnapshot().value, item)
  }

  /**
   * Whether the model may call the video tool in this region. Mirrors
   * imageToolOn: read off the Host answer first, so a stale mirror cannot
   * leave the spending capability on. Absent is NOT consent.
   */
  const videoToolOn = (item: WorkBuddyWebRegion): boolean => {
    const usage = statusByRegion[item] as { videoToolEnabled?: unknown } | undefined
    if (typeof usage?.videoToolEnabled === 'boolean') return usage.videoToolEnabled
    return regionVideoToolEnabledOf(settingsScope?.getSnapshot().value, item)
  }

  /**
   * Whether the Host records the credit ledger in this region. Same read
   * preference as the other opt-ins, but with a stricter absent rule: ONLY an
   * explicit `true` from the Host turns the ledger on. Unlike switches whose
   * browser mirror is authoritative on affected deployments, this statistic is
   * a privacy opt-in — a stale mirror or an older Host that cannot answer must
   * never briefly show a ledger the user turned off (absent = OFF).
   */
  const creditLedgerOn = (item: WorkBuddyWebRegion): boolean => {
    const usage = statusByRegion[item] as { creditLedgerEnabled?: unknown } | undefined
    return usage?.creditLedgerEnabled === true
  }

  /**
   * The video model pinned for one mode tag in this region, or `''` for "no pin".
   *
   * Same read order as {@link videoToolOn} and for the same measured reason: the
   * Host's answer first, because this namespace's browser mirror is stale on the
   * affected 0.1.7 deployments — a picker reading the mirror alone would keep
   * showing a pin the tool no longer uses.
   *
   * `''` rather than `undefined` because that is what the `<select>` needs for its
   * "default" row; the write path turns it back into "remove the key".
   */
  const preferredVideoModelOf = (item: WorkBuddyWebRegion, tag: string): string => {
    const usage = statusByRegion[item] as { preferredVideoModels?: unknown } | undefined
    const fromHost = usage?.preferredVideoModels
    if (typeof fromHost === 'object' && fromHost !== null) {
      const pinned = (fromHost as Record<string, unknown>)[tag]
      if (typeof pinned === 'string') return pinned
    }
    return regionPreferredVideoModelsOf(settingsScope?.getSnapshot().value, item)[tag] ?? ''
  }

  /**
   * The text-to-image model this region generates with, or `''` for "follow the
   * catalog" (issue #241).
   *
   * Same read order as {@link preferredVideoModelOf} and for the same measured
   * reason: the Host's answer first, because this namespace's browser mirror is
   * stale on the affected deployments, and a picker rendering the mirror alone
   * would show a watermark-free choice the tool does not honour.
   */
  const preferredImageModelOf = (item: WorkBuddyWebRegion): string => {
    const usage = statusByRegion[item] as { preferredImageModel?: unknown } | undefined
    if (typeof usage?.preferredImageModel === 'string') return usage.preferredImageModel
    return regionPreferredImageModelOf(settingsScope?.getSnapshot().value, item)
  }

  /**
   * Switch one region's provider off or on. The write carries the region's
   * whole slot through untouched — only `enabled` changes — so the user's
   * directory, model picks, image opt-ins and budgets survive a round trip.
   * The Host withdraws or restores the provider route on the next `onChange`,
   * which is what actually removes it from DSH's model picker.
   *
   * Goes through `writeRegionEnabled` rather than calling `scope.set()`
   * directly: on the affected 0.1.7 deployments that scope settles without
   * storing anything, so a direct write appeared to succeed and then silently
   * reverted. The helper adds the landed-check and the Host-endpoint fallback
   * that every other settings write already had.
   */
  const toggleRegion = async (item: WorkBuddyWebRegion, enabled: boolean): Promise<void> => {
    if (settingsScope === undefined) return
    setTogglingRegion(item)
    try {
      // `nextRegionEnabled` unwraps the settings section itself and returns the
      // bare `regions` map, which is the whole-slot merge this write starts from.
      // The mirror is only a merge base for the SLOT; the write itself lands in
      // the Host (see `writeField`), which preserves the sibling region.
      const regions = nextRegionEnabled(settingsScope.getSnapshot().value, item, enabled) as Record<string, unknown>
      const slot = regions[item]
      await writeRegionEnabled(
        settingsScope,
        item,
        enabled,
        typeof slot === 'object' && slot !== null ? slot as Record<string, unknown> : {},
      )
      // Re-read the Host so the switch renders the value that was just
      // committed. The write does not touch the browser mirror, and the Host is
      // what `regionOn` now reads, so without this refresh the checkbox keeps
      // showing its previous state and the toggle looks dead even though it
      // landed — the "不能正确取消" report.
      await refreshUsage(item)
    } catch (error: unknown) {
      // Surface the reason instead of leaving the switch silently unmoved.
      if (mounted.current) setAccountError(error instanceof Error ? error.message : t('row.requestFailed'))
    } finally {
      if (mounted.current) setTogglingRegion(undefined)
    }
  }

  /**
   * Show or hide one region's sidebar credit line.
   *
   * This is the SECOND control for that line: the sidebar row also carries an
   * `×` that writes the same `regions.<region>.showCreditsInMainUi` flag, and
   * both go through the same landed-checked writer, so they can never disagree.
   * The checkbox stays because the sidebar is not always rendered (collapsed
   * rail, or a host that never mounts the footer slot).
   *
   * Writes the region's WHOLE slot — unchanged except for this one flag — so a
   * hide never drops the directory, model picks, budgets or pool preferences
   * that live alongside it.
   */
  /**
   * WHERE the active region's credit readout sits (issue #62).
   *
   * Read off the Host's usage answer, like {@link creditsShownOn} and for the
   * same measured reason: the browser's settings mirror for this namespace is
   * documented as stale on the affected 0.1.7 deployments, so a control reading
   * it would keep showing the previous seat after a successful write. Absent
   * means `composer`, which is what the Host resolves for a profile written
   * before the setting existed.
   */
  const creditPositionOn = (item: WorkBuddyWebRegion): WorkBuddyCreditPosition => {
    const usage = statusByRegion[item] as { creditPosition?: unknown } | undefined
    return usage?.creditPosition === 'stats' ? 'stats' : 'composer'
  }

  /**
   * Move one region's credit readout between its two seats.
   *
   * Same shape as {@link toggleCredits}: whole region slot in, landed check,
   * then a Host re-read. The re-read is load-bearing here for the same reason —
   * the control renders the Host's answer, so without it the picker keeps
   * showing the seat it had and the change looks like it did nothing.
   */
  const changeCreditPosition = async (item: WorkBuddyWebRegion, position: WorkBuddyCreditPosition): Promise<void> => {
    if (settingsScope === undefined) return
    setTogglingCredits(item)
    try {
      const regions = nextRegionCreditPosition(settingsScope.getSnapshot().value, item, position) as Record<string, unknown>
      const slot = regions[item]
      await writeRegionCreditPosition(
        settingsScope,
        item,
        position,
        typeof slot === 'object' && slot !== null ? slot as Record<string, unknown> : {},
      )
      await refreshUsage(item)
    } catch (error: unknown) {
      if (mounted.current) setAccountError(error instanceof Error ? error.message : t('row.requestFailed'))
    } finally {
      if (mounted.current) setTogglingCredits(undefined)
    }
  }

  const toggleNewModels = async (item: WorkBuddyWebRegion, shown: boolean): Promise<void> => {
    if (settingsScope === undefined) return
    setTogglingNewModels(item)
    try {
      const regions = nextRegionNewModelsShown(settingsScope.getSnapshot().value, item, shown) as Record<string, unknown>
      const slot = regions[item]
      await writeRegionNewModelsShown(
        settingsScope,
        item,
        shown,
        typeof slot === 'object' && slot !== null ? slot as Record<string, unknown> : {},
      )
      // Re-read for the same measured reason as `toggleCredits`: the checkbox
      // renders the Host's answer, and the browser mirror is stale for this
      // namespace on the affected deployments.
      await refreshUsage(item)
    } catch (error: unknown) {
      if (mounted.current) setAccountError(error instanceof Error ? error.message : t('row.requestFailed'))
    } finally {
      if (mounted.current) setTogglingNewModels(undefined)
    }
  }

  const toggleCompactComposer = async (item: WorkBuddyWebRegion, compact: boolean): Promise<void> => {
    if (settingsScope === undefined) return
    setTogglingCompactComposer(item)
    try {
      const regions = nextRegionCompactComposer(settingsScope.getSnapshot().value, item, compact) as Record<string, unknown>
      const slot = regions[item]
      await writeRegionCompactComposer(
        settingsScope,
        item,
        compact,
        typeof slot === 'object' && slot !== null ? slot as Record<string, unknown> : {},
      )
      // The write is verified. Publish it before the background re-read so a
      // failed refresh cannot leave the old Host cache outranking the new value.
      setHostCompactComposer(item, compact)
      await refreshUsage(item)
    } catch (error: unknown) {
      if (mounted.current) setAccountError(error instanceof Error ? error.message : t('row.requestFailed'))
    } finally {
      if (mounted.current) setTogglingCompactComposer(undefined)
    }
  }

  const toggleAutoPaidFallback = async (item: WorkBuddyWebRegion, enabled: boolean): Promise<void> => {
    if (settingsScope === undefined) return
    setTogglingAutoPaidFallback(item)
    try {
      const regions = nextRegionAutoPaidFallback(settingsScope.getSnapshot().value, item, enabled) as Record<string, unknown>
      const slot = regions[item]
      await writeRegionAutoPaidFallback(
        settingsScope,
        item,
        enabled,
        typeof slot === 'object' && slot !== null ? slot as Record<string, unknown> : {},
      )
      await refreshUsage(item)
    } catch (error: unknown) {
      if (mounted.current) setAccountError(error instanceof Error ? error.message : t('row.requestFailed'))
    } finally {
      if (mounted.current) setTogglingAutoPaidFallback(undefined)
    }
  }

  /**
   * Commit the scheduled price-refresh settings for one region.
   *
   * One handler for both controls (the switch and the interval) because they
   * live in one slot and one write keeps them from disagreeing — the same
   * reason `writeRegionMultiplierRefresh` takes both fields.
   *
   * `patch` carries ONLY the field the user just touched, so flipping the
   * switch cannot overwrite an interval picked a moment earlier: `undefined`
   * omits the key from the write and the Host's merge keeps what the slot
   * already holds.
   *
   * Re-reads the Host afterwards for the same measured reason `toggleCredits`
   * does: the controls render the Host's answer, and the browser settings
   * mirror is stale for this namespace on affected deployments.
   */
  const changeMultiplierRefresh = async (
    item: WorkBuddyWebRegion,
    patch: { autoRefreshMultipliers?: boolean, multiplierRefreshHours?: number },
  ): Promise<void> => {
    if (settingsScope === undefined) return
    setMultiplierBusy(true)
    setMultiplierError(undefined)
    try {
      const regions = nextRegionMultiplierRefresh(settingsScope.getSnapshot().value, item, patch) as Record<string, unknown>
      const slot = regions[item]
      await writeRegionMultiplierRefresh(
        settingsScope,
        item,
        patch,
        typeof slot === 'object' && slot !== null ? slot as Record<string, unknown> : {},
      )
      await refreshUsage(item)
    } catch (error: unknown) {
      if (mounted.current) {
        setMultiplierError(error instanceof Error ? error.message : t('row.requestFailed'))
      }
    } finally {
      if (mounted.current) setMultiplierBusy(false)
    }
  }

  const toggleCredits = async (item: WorkBuddyWebRegion, shown: boolean): Promise<void> => {
    if (settingsScope === undefined) return
    setTogglingCredits(item)
    try {
      const regions = nextRegionCreditsShown(settingsScope.getSnapshot().value, item, shown) as Record<string, unknown>
      const slot = regions[item]
      await writeRegionCreditsShown(
        settingsScope,
        item,
        shown,
        typeof slot === 'object' && slot !== null ? slot as Record<string, unknown> : {},
      )
      // Re-read the Host so the checkbox renders the value that was just
      // committed. This is load-bearing, not a refresh for its own sake: the
      // checkbox reads `showCreditsInMainUi` off the Host's usage answer (the
      // browser mirror is stale for this namespace), so without this re-read the
      // box keeps showing its previous state and the toggle looks dead even
      // though it landed — the "关闭不了" report.
      await refreshUsage(item)
    } catch (error: unknown) {
      if (mounted.current) setAccountError(error instanceof Error ? error.message : t('row.requestFailed'))
    } finally {
      if (mounted.current) setTogglingCredits(undefined)
    }
  }

  /**
   * Whether the CLI route is mounted.
   *
   * Host answer first, settings mirror second, for the same measured reason as
   * `imageToolOn`: this namespace's browser mirror goes stale on the affected
   * deployments, and here a stale `true` would claim a spending capability is on.
   */
  const cliBridgeSwitchedOn = (): boolean => {
    if (cliBridgeOn !== undefined) return cliBridgeOn
    const fromHost = (statusByRegion[activeRegion] as { cliBridgeEnabled?: unknown } | undefined)?.cliBridgeEnabled
    if (typeof fromHost === 'boolean') return fromHost
    return cliBridgeEnabledOf(settingsScope?.getSnapshot().value)
  }

  /**
   * Flip the global CLI-route switch.
   *
   * The Host rebuilds only this route on the change (`cliBridge` is volatile),
   * so no provider stack is disposed and no in-flight request is interrupted.
   * Re-reads the usage afterwards so the box shows the COMMITTED value.
   */
  const toggleCliBridge = async (enabled: boolean): Promise<void> => {
    if (settingsScope === undefined) return
    setCliBridgeBusy(true)
    try {
      await writeCliBridgeEnabled(settingsScope, enabled)
      if (mounted.current) setCliBridgeOn(enabled)
      await refreshUsage(activeRegion)
    } catch (error: unknown) {
      if (mounted.current) setAccountError(error instanceof Error ? error.message : t('row.requestFailed'))
    } finally {
      if (mounted.current) setCliBridgeBusy(false)
    }
  }

  /**
   * Whether the optional WorkBuddy web-search provider is switched on (#332).
   * Host answer first, mirror second, like the CLI/sidebar switches: a stale
   * browser mirror must not claim a provider is registered when it is not.
   */
  const webSearchSwitchedOn = (): boolean => {
    if (webSearchOn !== undefined) return webSearchOn
    const fromHost = (statusByRegion[activeRegion] as { webSearchEnabled?: unknown } | undefined)?.webSearchEnabled
    if (typeof fromHost === 'boolean') return fromHost
    return webSearchEnabledOf(settingsScope?.getSnapshot().value)
  }

  /** #400: the switch is on, but the host provider write failed. */
  const webSearchTakeoverFailed = (): boolean =>
    (statusByRegion[activeRegion] as { webSearchTakeover?: unknown } | undefined)?.webSearchTakeover === 'failed'

  /** Flip the global WorkBuddy web-search switch; volatile, no reload. */
  const toggleWebSearch = async (enabled: boolean): Promise<void> => {
    if (settingsScope === undefined) return
    setWebSearchBusy(true)
    try {
      await writeWebSearchEnabled(settingsScope, enabled)
      if (mounted.current) setWebSearchOn(enabled)
      await refreshUsage(activeRegion)
    } catch (error: unknown) {
      if (mounted.current) setAccountError(error instanceof Error ? error.message : t('row.requestFailed'))
    } finally {
      if (mounted.current) setWebSearchBusy(false)
    }
  }

  /**
   * Whether the OPTIONAL sidebar row is switched on (PR #188).
   *
   * Read Host-first, mirror-second, for the same measured reason as
   * `cliBridgeSwitchedOn`: the browser's settings mirror is stale for this
   * namespace on the affected 0.1.7 deployments. `=== true` on both — absent is
   * not consent, and this switch claims a global sidebar seat.
   */
  const sidebarPanelSwitchedOn = (): boolean => {
    if (sidebarPanelOn !== undefined) return sidebarPanelOn
    const fromHost = (statusByRegion[activeRegion] as { sidebarPanelEnabled?: unknown } | undefined)?.sidebarPanelEnabled
    if (typeof fromHost === 'boolean') return fromHost
    return sidebarPanelEnabledOf(settingsScope?.getSnapshot().value)
  }

  /**
   * Flip the sidebar-row switch.
   *
   * Published to the entry's opt-in store on success, because the row is built
   * from slot ENTRY METADATA and therefore cannot decide its own visibility —
   * see `panel-switch.ts`. Publishing only AFTER the write is verified keeps the
   * two from disagreeing: the row never appears for a value the Host refused.
   */
  /**
   * The refresh interval, read from the status document first and the settings
   * snapshot second.
   *
   * The document is the fresher of the two (the Host answers with the value it
   * actually stored), but the settings snapshot is what a save is verified
   * against, and it is also the only thing available before the first document
   * lands. Reading both, in that order, means the picker never shows a value the
   * timer is not using.
   */
  const pollIntervalValue = (): number => {
    // This card's own successful write wins: it is the only source that is
    // certain to be current the instant a save returns, while the settings
    // mirror is documented as unreliable for this namespace.
    if (pollIntervalOn !== undefined) return pollIntervalOn
    const fromSettings = pollIntervalMsOf(settingsScope?.getSnapshot().value)
    // Then the Host's answer, which is what the TIMER is actually using — a
    // picker showing anything else would be describing a cadence nobody runs.
    if ('pollIntervalMs' in status
      && typeof status.pollIntervalMs === 'number'
      && WORKBUDDY_POLL_INTERVALS_MS.includes(status.pollIntervalMs)) {
      return status.pollIntervalMs
    }
    return fromSettings
  }

  const changePollInterval = async (intervalMs: number): Promise<void> => {
    if (settingsScope === undefined) return
    setPollIntervalBusy(true)
    try {
      await writePollIntervalMs(settingsScope, intervalMs)
      if (mounted.current) setPollIntervalOn(intervalMs)
      // Re-read so the new cadence is visible in the very document the timer
      // will next read — a save that only changed local state would leave the
      // card polling at the OLD interval until the next unrelated refresh.
      await refreshUsage(activeRegion)
    } catch (error: unknown) {
      if (mounted.current) setAccountError(error instanceof Error ? error.message : t('row.requestFailed'))
    } finally {
      if (mounted.current) setPollIntervalBusy(false)
    }
  }

  const toggleSidebarPanel = async (enabled: boolean): Promise<void> => {
    if (settingsScope === undefined) return
    setSidebarPanelBusy(true)
    try {
      await writeSidebarPanelEnabled(settingsScope, enabled)
      if (mounted.current) setSidebarPanelOn(enabled)
      setSidebarPanelWanted(enabled)
      await refreshUsage(activeRegion)
    } catch (error: unknown) {
      if (mounted.current) setAccountError(error instanceof Error ? error.message : t('row.requestFailed'))
    } finally {
      if (mounted.current) setSidebarPanelBusy(false)
    }
  }

  /**
   * The three upstream-identity switches, read the same three-level way the CLI
   * switch is: this card's own successful write, then the settings snapshot.
   *
   * Deliberately NOT reading them from the status document: these are
   * plugin-wide request-shape switches that the Host does not report per region,
   * and inventing a status field for them would create a second source of truth
   * for a value the settings document already owns.
   */
  const usageIdentityValue = (): boolean =>
    usageIdentityOn ?? upstreamSwitchOf(settingsScope?.getSnapshot().value, 'usageIdentity')

  const keepPromptLastValue = (): boolean =>
    keepPromptLastOn ?? upstreamSwitchOf(settingsScope?.getSnapshot().value, 'keepPromptLast')

  const sessionTitleValue = (): { enabled: boolean, model: string } => {
    const committed = sessionTitleOf(settingsScope?.getSnapshot().value)
    return sessionTitleOn === undefined ? committed : { ...committed, enabled: sessionTitleOn }
  }

  /** The custom injected prefixes in effect, used only to REPORT their count. */
  const extraInjectedPrefixes = (): string[] =>
    extraInjectedPrefixesOf(settingsScope?.getSnapshot().value)

  /**
   * The auto-continue block after a channel-gate refusal (see
   * `src/channel-continue.ts`), read the three-level way the other switches are.
   *
   * The cap and the text are read from the committed document rather than
   * mirrored in card state: only `enabled` has a control here, so a local copy of
   * the other two would be a second source of truth for values this card can
   * only READ.
   */
  const channelRejectContinueValue = (): { enabled: boolean, maxConsecutive: number, text: string } => {
    const committed = channelRejectContinueOf(settingsScope?.getSnapshot().value)
    return channelRejectContinueOn === undefined ? committed : { ...committed, enabled: channelRejectContinueOn }
  }

  /**
   * The reasoning-redaction switch (issue #213).
   *
   * Same three-level resolution as every other switch: this card's own verified
   * write, then the committed snapshot. No Host mirror, because this one has no
   * status-document field — it does not change any number the card displays.
   */
  const dropAllThinkingValue = (): boolean => {
    if (dropAllThinkingOn !== undefined) return dropAllThinkingOn
    const raw = settingsScope?.getSnapshot().value as Record<string, unknown> | undefined
    return raw?.['dropAllThinking'] === true
  }

  /**
   * Flip one upstream-identity switch.
   *
   * No `refreshUsage` afterwards, unlike the CLI switch: these change the shape
   * of the NEXT request, not any value the usage document currently reports, so
   * re-reading the usage would only cost an upstream round-trip (the exact
   * stall #131 was about) for a number that cannot have moved.
   */
  const toggleUpstreamSwitch = async (
    field: 'usageIdentity' | 'keepPromptLast' | 'sessionTitle' | 'channelRejectContinue' | 'dropAllThinking',
    enabled: boolean,
  ): Promise<void> => {
    if (settingsScope === undefined) return
    const setBusy = field === 'usageIdentity'
      ? setUsageIdentityBusy
      : field === 'keepPromptLast'
        ? setKeepPromptLastBusy
        : field === 'sessionTitle'
          ? setSessionTitleBusy
          : field === 'channelRejectContinue' ? setChannelRejectContinueBusy : setDropAllThinkingBusy
    const setOwn = field === 'usageIdentity'
      ? setUsageIdentityOn
      : field === 'keepPromptLast'
        ? setKeepPromptLastOn
        : field === 'sessionTitle'
          ? setSessionTitleOn
          : field === 'channelRejectContinue' ? setChannelRejectContinueOn : setDropAllThinkingOn
    setBusy(true)
    try {
      // `sessionTitle` and `channelRejectContinue` are the two switches whose
      // field is an OBJECT: preserve their committed companions instead of
      // writing the transport shape away. Both carry values with no control on
      // this card (the title's target model, the cap and text here), so a bare
      // boolean would erase settings the user can only edit in the config file.
      const value = field === 'sessionTitle'
        ? { ...sessionTitleOf(settingsScope.getSnapshot().value), enabled }
        : field === 'channelRejectContinue'
          ? { ...channelRejectContinueOf(settingsScope.getSnapshot().value), enabled }
          : enabled
      await writeUpstreamSwitch(settingsScope, field, value)
      if (mounted.current) setOwn(enabled)
    } catch (error: unknown) {
      if (mounted.current) setAccountError(error instanceof Error ? error.message : t('row.requestFailed'))
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  /**
   * The pinned model / effort of the CLI route, rendered the same way the
   * switch is: this card's own successful write first, then the Host's answer
   * (the authoritative mirror), then the settings snapshot. `''` is a real
   * value on every level: "nothing is pinned, the CLI runs on its own
   * default".
   */
  const cliBridgeModelValue = (): string => {
    if (cliBridgeModel !== undefined) return cliBridgeModel
    const fromHost = (statusByRegion[activeRegion] as { cliBridgeModel?: unknown } | undefined)?.cliBridgeModel
    if (typeof fromHost === 'string') return fromHost
    return cliBridgeModelOf(settingsScope?.getSnapshot().value)
  }

  const cliBridgeEffortValue = (): string => {
    if (cliBridgeEffort !== undefined) return cliBridgeEffort
    const fromHost = (statusByRegion[activeRegion] as { cliBridgeEffort?: unknown } | undefined)?.cliBridgeEffort
    if (typeof fromHost === 'string') return fromHost
    return cliBridgeEffortOf(settingsScope?.getSnapshot().value)
  }

  /**
   * Pin the model the local CLI runs on (or `''` for "back to the CLI's
   * default").
   *
   * The write is the same two-writer order as the switch; on a refusal the
   * optimistic value is REVERTED so the picker renders the committed value
   * again, and the error surfaces through the card's shared error line.
   */
  const pickCliBridgeModel = async (model: string): Promise<void> => {
    if (settingsScope === undefined) return
    setCliBridgeModelBusy(true)
    try {
      await writeCliBridgeModel(settingsScope, model)
      if (mounted.current) setCliBridgeModel(model)
    } catch (error: unknown) {
      if (mounted.current) {
        setCliBridgeModel(undefined)
        setAccountError(error instanceof Error ? error.message : t('row.requestFailed'))
      }
    } finally {
      if (mounted.current) setCliBridgeModelBusy(false)
    }
  }

  /**
   * Pin the reasoning effort the local CLI runs on, same write-and-revert
   * rule as {@link pickCliBridgeModel}.
   */
  const pickCliBridgeEffort = async (effort: string): Promise<void> => {
    if (settingsScope === undefined) return
    setCliBridgeEffortBusy(true)
    try {
      await writeCliBridgeEffort(settingsScope, effort)
      if (mounted.current) setCliBridgeEffort(effort)
    } catch (error: unknown) {
      if (mounted.current) {
        setCliBridgeEffort(undefined)
        setAccountError(error instanceof Error ? error.message : t('row.requestFailed'))
      }
    } finally {
      if (mounted.current) setCliBridgeEffortBusy(false)
    }
  }

  /**
   * The credential-region order of the CLI route, rendered with the same
   * write-first rule. Unlike the model and effort pins, `''` is NOT a
   * meaningful committed value here: it means "nothing pinned", and the route
   * then runs on the CLI's own default order — CN first. The picker therefore
   * shows that default instead of an empty answer.
   */
  const cliBridgeRegionOrderValue = (): string => {
    if (cliBridgeRegionOrder !== undefined) return cliBridgeRegionOrder
    const fromHost = (statusByRegion[activeRegion] as { cliBridgeRegionOrder?: unknown } | undefined)?.cliBridgeRegionOrder
    const committed = typeof fromHost === 'string' && fromHost !== ''
      ? fromHost
      : cliBridgeRegionOrderOf(settingsScope?.getSnapshot().value)
    return committed !== '' ? committed : 'cn,global'
  }

  /**
   * Pin the credential-region order the local CLI walks, same
   * write-and-revert rule as {@link pickCliBridgeModel}.
   */
  const pickCliBridgeRegionOrder = async (regionOrder: string): Promise<void> => {
    if (settingsScope === undefined) return
    setCliBridgeRegionOrderBusy(true)
    try {
      await writeCliBridgeRegionOrder(settingsScope, regionOrder)
      if (mounted.current) setCliBridgeRegionOrder(regionOrder)
    } catch (error: unknown) {
      if (mounted.current) {
        setCliBridgeRegionOrder(undefined)
        setAccountError(error instanceof Error ? error.message : t('row.requestFailed'))
      }
    } finally {
      if (mounted.current) setCliBridgeRegionOrderBusy(false)
    }
  }

  const toggleImageTool = async (item: WorkBuddyWebRegion, enabled: boolean): Promise<void> => {
    if (settingsScope === undefined) return
    setTogglingCredits(item)
    try {
      const regions = nextRegionImageToolEnabled(settingsScope.getSnapshot().value, item, enabled) as Record<string, unknown>
      const slot = regions[item]
      await writeRegionImageToolEnabled(
        settingsScope,
        item,
        enabled,
        typeof slot === 'object' && slot !== null ? slot as Record<string, unknown> : {},
      )
      // Re-read the Host so the box renders the committed value, for the same
      // measured reason as `toggleCredits`: this namespace's browser mirror is
      // written by the Host endpoint and does not come back through `scope.set`.
      await refreshUsage(item)
    } catch (error: unknown) {
      if (mounted.current) setAccountError(error instanceof Error ? error.message : t('row.requestFailed'))
    } finally {
      if (mounted.current) setTogglingCredits(undefined)
    }
  }

  const toggleVideoTool = async (item: WorkBuddyWebRegion, enabled: boolean): Promise<void> => {
    if (settingsScope === undefined) return
    setTogglingCredits(item)
    try {
      const regions = nextRegionVideoToolEnabled(settingsScope.getSnapshot().value, item, enabled) as Record<string, unknown>
      const slot = regions[item]
      await writeRegionVideoToolEnabled(
        settingsScope,
        item,
        enabled,
        typeof slot === 'object' && slot !== null ? slot as Record<string, unknown> : {},
      )
      // Re-read the Host so the box renders the committed value, for the same
      // measured reason as toggleImageTool: this namespace's browser mirror is
      // written by the Host endpoint and does not come back through scope.set.
      await refreshUsage(item)
    } catch (error: unknown) {
      if (mounted.current) setAccountError(error instanceof Error ? error.message : t('row.requestFailed'))
    } finally {
      if (mounted.current) setTogglingCredits(undefined)
    }
  }

  /**
   * Toggle this region's credit-ledger opt-in from the statistics tab. Same
   * shape as toggleImageTool: merge the one flag, verify the write landed, and
   * re-read the Host so the checkbox shows the committed value, not the stale
   * browser mirror.
   */
  const toggleCreditLedger = async (item: WorkBuddyWebRegion, enabled: boolean): Promise<void> => {
    if (settingsScope === undefined) return
    setTogglingCredits(item)
    try {
      const regions = nextRegionCreditLedger(settingsScope.getSnapshot().value, item, enabled) as Record<string, unknown>
      const slot = regions[item]
      await writeRegionCreditLedger(
        settingsScope,
        item,
        enabled,
        typeof slot === 'object' && slot !== null ? slot as Record<string, unknown> : {},
      )
      await refreshUsage(item)
    } catch (error: unknown) {
      if (mounted.current) setAccountError(error instanceof Error ? error.message : t('row.requestFailed'))
    } finally {
      if (mounted.current) setTogglingCredits(undefined)
    }
  }

  /**
   * Pin (or clear) one region's video model for one mode tag.
   *
   * `undefined` means "no pin": the picker's default row, which the tool reads as
   * "take the first model of that group". Both directions go through the same
   * landed-checked write as every other settings control, then re-read the Host —
   * a pin that reverted silently would leave the user believing the tool would
   * use a model it never picks.
   */
  const pinVideoModel = async (
    item: WorkBuddyWebRegion,
    tag: string,
    modelId: string | undefined,
  ): Promise<void> => {
    if (settingsScope === undefined) return
    setPinningVideoModel(tag)
    try {
      const regions = nextRegionPreferredVideoModels(settingsScope.getSnapshot().value, item, tag, modelId) as Record<string, unknown>
      const slot = regions[item]
      await writeRegionPreferredVideoModels(
        settingsScope,
        item,
        tag,
        modelId,
        typeof slot === 'object' && slot !== null ? slot as Record<string, unknown> : {},
      )
      await refreshUsage(item)
    } catch (error: unknown) {
      if (mounted.current) setAccountError(error instanceof Error ? error.message : t('row.requestFailed'))
    } finally {
      if (mounted.current) setPinningVideoModel(undefined)
    }
  }

  /**
   * Pick (or clear) this region's text-to-image model (issue #241).
   *
   * `undefined` means "follow the catalog": the tool then takes the group's
   * first model, which is the watermarked-but-cheaper one. Both directions go
   * through the same landed-checked write as the video pin and then re-read the
   * Host — a choice that reverted silently would leave the user believing their
   * images come out watermark-free when the tool still uses the other model.
   */
  const pinImageModel = async (
    item: WorkBuddyWebRegion,
    modelId: string | undefined,
  ): Promise<void> => {
    if (settingsScope === undefined) return
    setPinningImageModel(true)
    try {
      const regions = nextRegionPreferredImageModel(settingsScope.getSnapshot().value, item, modelId) as Record<string, unknown>
      const slot = regions[item]
      await writeRegionPreferredImageModel(
        settingsScope,
        item,
        modelId,
        typeof slot === 'object' && slot !== null ? slot as Record<string, unknown> : {},
      )
      await refreshUsage(item)
    } catch (error: unknown) {
      if (mounted.current) setAccountError(error instanceof Error ? error.message : t('row.requestFailed'))
    } finally {
      if (mounted.current) setPinningImageModel(false)
    }
  }

  /**
   * Read the active region's media roster. Read-only and free (the same GET the
   * image tool performs), so it is safe to run whenever the capability panel is
   * shown; `refresh` bypasses the Host's 5-minute cache for the explicit
   * button, because a user who just enabled an image model upstream should not
   * have to wait out a TTL to see it.
   *
   * A failure lands in `mediaError` INSIDE the block and nowhere else: it must
   * not touch `statusByRegion`, or one unreachable roster would replace the
   * whole panel with an error screen.
   */
  const loadMediaModels = useCallback(async (
    region: WorkBuddyWebRegion,
    refresh: boolean,
    signal?: AbortSignal,
  ): Promise<void> => {
    try {
      const url = refresh
        ? `${withWorkBuddyRegion(WORKBUDDY_MEDIA_MODELS_PATH, region)}&refresh=1`
        : withWorkBuddyRegion(WORKBUDDY_MEDIA_MODELS_PATH, region)
      const response = await fetch(resolveRequestUrl(url), {
        method: 'POST',
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
        ...signal === undefined ? {} : { signal },
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const models = readMediaRoster(await response.json().catch(() => undefined))
      if (models === undefined) throw new Error(`HTTP ${response.status}`)
      if (!mounted.current || signal?.aborted === true) return
      setMediaByRegion(prev => ({ ...prev, [region]: models }))
      setMediaError(undefined)
    } catch (error: unknown) {
      if (!mounted.current || signal?.aborted === true) return
      // The message only: `row.mediaModelsError` supplies the sentence.
      setMediaError(error instanceof Error ? error.message : t('row.requestFailed'))
    }
  }, [t])
  /**
   * Regions whose media roster has already been asked for, so showing the
   * capability panel does not re-read the roster on every render — and so a
   * FAILED read is not retried in a loop. The explicit "re-read" button is the
   * only thing that asks twice, because a user who just enabled a model
   * upstream is the one case where a fresh answer is the point.
   */
  const mediaRequested = useRef(new Set<WorkBuddyWebRegion>())

  /**
   * Read the media roster once per region, when the capability panel is opened.
   *
   * Lazy rather than alongside the usage fetch: the roster is only visible in
   * this one panel, and the usage fetch runs for BOTH regions on every open. If
   * the secret store happens to hold a credential for the region the user is not
   * looking at, an eager read would spend a request nobody asked for.
   */
  useEffect(() => {
    if (!open || panel !== 'capabilities' || !hasAccounts) return
    if (mediaRequested.current.has(activeRegion)) return
    mediaRequested.current.add(activeRegion)
    const controller = new AbortController()
    void loadMediaModels(activeRegion, false, controller.signal)
    return () => { controller.abort() }
  }, [open, panel, activeRegion, hasAccounts, loadMediaModels])

  const refreshModels = async (): Promise<void> => {
    setBusy(true)
    try {
      const response = await fetch(resolveRequestUrl(withWorkBuddyRegion(WORKBUDDY_MODELS_REFRESH_PATH, activeRegion)), {
        method: 'POST',
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
      })
      const body = await response.json() as { models?: WorkBuddyWebModel[], degraded?: WorkBuddyWebCatalogDegradation }
      if (!response.ok || !Array.isArray(body.models)) throw new Error(`HTTP ${response.status}`)
      const fresh = body.models
      const freshIds = new Set(fresh.map(model => model.id))
      // A DEGRADED refresh (issue #288): one product document was refused and
      // the other one answered, so the answer is missing every row the refused
      // document published. Those rows are still the upstream's offer, so they
      // are CARRIED OVER from the current list and the user's picks are NOT
      // narrowed — a rate limit must not quietly shrink the selection, and a
      // later save must not write the shrunken list back over the saved
      // directory.
      const degraded = body.degraded
      const carried = degraded === undefined
        ? []
        : visibleModels.filter(model => !freshIds.has(model.id))
      // Re-map the user's CURRENT enabled choices and context budgets onto the
      // fresh catalog by model id, so renames and additions never silently lose
      // them. The IMAGE checkboxes are deliberately OVERWRITTEN with the
      // VENDOR-VERIFIED default: only models documented natively multimodal are
      // pre-checked (`imageDefaultFor`). NOT the platform's `supportsImages`
      // flag — that one is true for nearly the whole roster, including
      // text-only models, so it is not a capability answer. The user can still
      // adjust the boxes before saving; only another refresh re-syncs.
      const stillEnabled = degraded === undefined
        ? [...activeEnabledIds].filter(id => freshIds.has(id))
        : [...activeEnabledIds]
      const upstreamImages = fresh
        .filter(model => imageDefaultFor(model))
        .map(model => model.id)
      const stillBudgets: Record<string, number> = {}
      for (const id of freshIds) {
        const budget = activeContextBudgets[id]
        if (typeof budget === 'number') stillBudgets[id] = budget
      }
      // Same shape rule for the default tiers (issue #179): keep the picks whose
      // model survived the refresh, drop the rest so a re-added model starts on
      // its upstream default instead of on a tier the roster no longer has.
      const stillEfforts: Record<string, string> = {}
      for (const id of freshIds) {
        const effort = activeDefaultEfforts[id]
        if (typeof effort === 'string' && effort !== '') stillEfforts[id] = effort
      }
      setDrafts(prev => ({
        ...prev,
        [activeRegion]: {
          // The carried rows keep their place in the list, after the fresh ones:
          // they are the upstream's offer, just not in this answer.
          models: [...fresh, ...carried],
          enabledIds: new Set(stillEnabled),
          imageIds: new Set(upstreamImages),
          // The `off` answers are CARRIED FORWARD, not re-synced from upstream:
          // they exist precisely because the upstream declaration is wrong for
          // these models (issue #34), so re-deriving them from a refresh would
          // undo the user's correction. Only the directory is replaced.
          // The `off` selection is carried forward, not re-synced from upstream:
          // it exists precisely because the upstream declaration is wrong for
          // some models (issue #34), so re-deriving it from a refresh would undo
          // the user's correction. Only the directory is replaced.
          offIds: new Set(activeOffIds),
          contextBudgets: stillBudgets,
          // The effort picks are carried forward for the models that still
          // exist, for the same reason the `off` answers are: they are the
          // user's decisions, and a refresh only replaces the DIRECTORY. A
          // model the new roster dropped keeps no entry, so a re-added model
          // starts on the upstream default rather than on a stale pick.
          defaultThinkingEfforts: stillEfforts,
          // `null` for a complete refresh: the two states are different facts,
          // so they are two different values (see the draft type).
          degraded: degraded ?? null,
          carriedIds: carried.map(model => model.id),
        },
      }))
    } catch (error: unknown) {
      // Same merge-not-replace rule as the usage fetch above: a failed model
      // refresh must not wipe the pool, credits and account list.
      if (mounted.current) setStatusByRegion(prev => ({
        ...prev,
        [activeRegion]: {
          ...prev[activeRegion],
          status: 'error',
          message: error instanceof Error ? error.message : t('row.requestFailed'),
        } as WorkBuddyWebUsage,
      }))
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  /**
   * Re-read the upstream PRICES for the open region — the manual half of the
   * scheduled refresh.
   *
   * Deliberately NOT a variant of `refreshModels`: that one replaces the DRAFT
   * with a fresh roster (adding and withdrawing rows, re-seeding the image
   * boxes, reshaping the selection). This one changes nothing about
   * availability — the Host rewrites only the multipliers and promotion badges
   * of the rows it already has — so no model appears or disappears.
   *
   * WHAT HAPPENS TO A DIRTY DRAFT. Nothing: the draft keeps the prices it was
   * opened with, because a reprice must not silently edit rows the user is in
   * the middle of editing. The next refresh of the card reads the repriced
   * directory, and the status line says what this run changed.
   */
  const refreshMultipliers = async (): Promise<void> => {
    setMultiplierBusy(true)
    setMultiplierError(undefined)
    try {
      const response = await fetch(resolveRequestUrl(withWorkBuddyRegion(WORKBUDDY_MULTIPLIERS_REFRESH_PATH, activeRegion)), {
        method: 'POST',
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
      })
      const body = await response.json() as { changed?: number, degraded?: boolean, error?: string }
      if (!response.ok || typeof body.changed !== 'number') {
        throw new Error(body.error ?? `HTTP ${response.status}`)
      }
      // Re-read the Host so the status line and the price labels both show what
      // was just written. Same load-bearing re-read the credit toggles perform:
      // the card renders the Host's answer, not its own guess.
      await refreshUsage(activeRegion)
    } catch (error: unknown) {
      if (mounted.current) {
        setMultiplierError(error instanceof Error ? error.message : t('row.requestFailed'))
      }
    } finally {
      if (mounted.current) setMultiplierBusy(false)
    }
  }

  void settingsRevision
  // The card renders the last-refreshed directory (`status.models`), never a
  // stale saved snapshot. Enabled flags come from the user's stored selection,
  // re-mapped onto the current catalog by model id.
  const draft = drafts[activeRegion]
  const visibleModels = draft?.models ?? (status.status === 'signed-in' ? status.models : [])
  /**
   * Whether the model directory on screen is a PARTIAL answer (issue #288).
   *
   * The DRAFT wins when there is one: its list came from the last refresh, so
   * the refresh's own answer is the one that describes it — including the
   * "this refresh was complete" case, which the Host's older status answer
   * cannot be trusted for (it may not have polled since).
   *
   * Without a draft the Host's answer is the source: it is the same fact the
   * runtime roster was built from, so the card and the picker agree.
   *
   * `undefined` means "nothing to report" — NOT "the directory is complete",
   * which the plugin never claims.
   */
  const catalogDegraded = draft === undefined
    ? (status.status === 'signed-in' ? status.catalogDegraded : undefined)
    : draft.degraded ?? undefined
  /**
   * The model ids the current list carries from the saved snapshot because the
   * last refresh was degraded (issue #288).
   */
  const carriedModelIds = draft?.carriedIds ?? []
  /**
   * The same rows, by the NAME the list shows them under.
   *
   * The notice must name what the reader sees: a notice that says
   * `fast-model` beside a row that says `Fast` is two names for one thing, and
   * two names for one thing is how a reader learns to trust neither. The id is
   * the fallback for a row that is no longer in the list.
   */
  const carriedModelNames = carriedModelIds.map(id =>
    visibleModels.find(model => model.id === id)?.name ?? id)
  /**
   * The LIVE load levels, keyed by model id.
   *
   * Read off the Host's answer rather than from the model list: the list is the
   * SAVED roster the user edits, and a saved roster has no load level in it
   * (load is a fact about this minute, not a setting — `src/busy.ts`). A model
   * the probe did not answer for simply has no entry, and draws nothing.
   */
  const busyLevels = status.status === 'signed-in' ? status.busyLevels ?? {} : {}
  const savedEnabledIds = status.status === 'signed-in' ? new Set(status.enabledModelIds) : new Set<string>()
  const activeEnabledIds = draft?.enabledIds ?? savedEnabledIds
  const savedImageIds = status.status === 'signed-in' ? new Set(status.imageModelIds) : new Set<string>()
  const activeImageIds = draft?.imageIds ?? savedImageIds
  // The `off` level (issue #34): `offModelIds` is the saved set of models that
  // offer it; a row not in the set has it withdrawn.
  const savedOffIds = status.status === 'signed-in' ? new Set(status.offModelIds) : new Set<string>()
  const activeOffIds = draft?.offIds ?? savedOffIds
  const configured = settingsScope?.getSnapshot().value
  // Context budgets come from the Host's own answer, NOT from the browser
  // settings mirror. On the affected 0.1.7 deployment that mirror never picks
  // up this plugin's writes (a save made through the Host endpoint leaves it
  // stale), so reading it here made a successful save look like it reverted —
  // the "save did nothing" report.
  const savedContextBudgets = status.status === 'signed-in' ? (status.contextBudgets ?? {}) : {}
  // The default thinking tier per model (issue #179), read from the Host for
  // exactly the reason the budgets above are: this endpoint's own writes never
  // refresh the browser mirror, so a saved pick would render as reverted.
  const savedDefaultEfforts = status.status === 'signed-in' ? (status.defaultThinkingEfforts ?? {}) : {}
  void configured
  void settingsRevision
  const activeContextBudgets = draft?.contextBudgets ?? savedContextBudgets
  const activeDefaultEfforts = draft?.defaultThinkingEfforts ?? savedDefaultEfforts
  const dirty = draft !== undefined
  /**
   * Whether the card's inputs accept edits.
   *
   * Deliberately NOT the settings scope's own `writable` flag: on the affected
   * DSH 0.1.7 deployment that flag stays false (the scope initialises it false
   * and only raises it once its mirror loads as a Host-backed form), which left
   * every input `disabled` — clicking them did nothing at all. Writes no longer
   * depend on that flag: `writeField` tries the scope and falls back to the
   * plugin's own Host endpoint, which performs the mutate in the Host process.
   * A bound scope is therefore all that is required to accept an edit.
   */
  const canWrite = settingsScope !== undefined

  /**
   * The scheduled price-refresh controls, read off the HOST'S answer.
   *
   * Host first, settings mirror second, for the same measured reason as the
   * credit switches: this namespace's mirror goes stale on affected
   * deployments, so a control reading only the mirror kept rendering the old
   * state after a write that had landed.
   *
   * `!== false` for the switch (opt-OUT, matching the schema default) and the
   * 6-hour default for the interval, so a Host built before this field existed
   * renders exactly what a fresh profile gets.
   */
  const autoRefreshMultipliers = 'autoRefreshMultipliers' in status
    ? status.autoRefreshMultipliers !== false
    : regionMultiplierRefreshOf(settingsScope?.getSnapshot().value, activeRegion)
  const multiplierRefreshHoursValue = (() => {
    const raw = 'multiplierRefreshHours' in status ? status.multiplierRefreshHours : undefined
    if (typeof raw === 'number' && WORKBUDDY_MULTIPLIER_REFRESH_HOURS.includes(raw)) return raw
    const fromSettings = regionMultiplierRefreshHoursOf(settingsScope?.getSnapshot().value, activeRegion)
    return fromSettings !== undefined && WORKBUDDY_MULTIPLIER_REFRESH_HOURS.includes(fromSettings)
      ? fromSettings
      : 6
  })()
  const multiplierRefreshState = 'multiplierRefresh' in status ? status.multiplierRefresh : undefined
  /**
   * The one-line report under the controls.
   *
   * Three DIFFERENT states, deliberately worded differently, because they mean
   * different things and the user acts on them differently:
   *   - never run → say nothing at all (a line claiming "0 changed" before the
   *     first tick is a claim nothing made);
   *   - failed → the reason, so it can be acted on;
   *   - ran → when, and how many rows moved, flagged when the read was partial.
   */
  const multiplierStatusLine = (() => {
    if (multiplierError !== undefined) {
      return { tone: 'bad' as const, text: t('row.multiplierRefreshFailed', { message: multiplierError }) }
    }
    if (multiplierRefreshState === undefined) return undefined
    // THE DISTINCTIONS ARE THE POINT, and they are checked in this order:
    //
    //   1. a 429 came with a time, so it is not a failure to explain but a wait
    //      to state — and it must not compete with the generic error line;
    //   2. "not signed in" is not an error at all (see `paused` on the state
    //      type) and gets neutral wording, never the red one;
    //   3. everything else is the ordinary last-run report.
    //
    // `lastAttemptAtMs` is optional precisely because (2) has no attempt behind
    // it, so it is read only after those two branches have been ruled out.
    if (multiplierRefreshState.rateLimitedUntilMs !== undefined) {
      return {
        tone: 'warn' as const,
        text: t('row.multiplierRefreshRateLimited', {
          at: formatShortClock(multiplierRefreshState.rateLimitedUntilMs),
        }),
      }
    }
    if (multiplierRefreshState.paused !== undefined && multiplierRefreshState.lastAttemptAtMs === undefined) {
      return { tone: 'muted' as const, text: t('row.multiplierRefreshPaused') }
    }
    if (multiplierRefreshState.lastAttemptAtMs === undefined) return undefined
    const at = formatShortClock(multiplierRefreshState.lastAttemptAtMs)
    if (multiplierRefreshState.lastError !== undefined) {
      return {
        tone: 'bad' as const,
        text: t('row.multiplierRefreshLastFailed', { at, message: multiplierRefreshState.lastError }),
      }
    }
    if (multiplierRefreshState.degraded) {
      return { tone: 'warn' as const, text: t('row.multiplierRefreshPartial', { at }) }
    }
    return {
      tone: 'ok' as const,
      text: multiplierRefreshState.changed === 0
        ? t('row.multiplierRefreshUnchanged', { at })
        : t('row.multiplierRefreshChanged', { at, count: multiplierRefreshState.changed }),
    }
  })()


  const editDraft = (edit: (current: WorkBuddyDraft) => WorkBuddyDraft): void => {
    setDrafts(prev => ({
      ...prev,
      [activeRegion]: edit(prev[activeRegion] ?? {
        models: [...visibleModels],
        enabledIds: new Set(activeEnabledIds),
        imageIds: new Set(activeImageIds),
        offIds: new Set(activeOffIds),
        contextBudgets: { ...activeContextBudgets },
        defaultThinkingEfforts: { ...activeDefaultEfforts },
        // The list came from the Host's answer, so the Host's degradation is
        // the one that describes it (issue #288). `null` when there is nothing
        // to report — which is NOT the same as "the directory is complete", so
        // the value is kept as it is rather than folded into a boolean.
        degraded: status.status === 'signed-in' ? status.catalogDegraded ?? null : null,
        carriedIds: [],
      }),
    }))
  }

  const toggleModel = (modelId: string): void => {
    editDraft(current => {
      const next = new Set(current.enabledIds)
      if (!next.delete(modelId)) next.add(modelId)
      return { ...current, enabledIds: next }
    })
  }

  const toggleImage = (modelId: string): void => {
    editDraft(current => {
      const next = new Set(current.imageIds)
      if (!next.delete(modelId)) next.add(modelId)
      return { ...current, imageIds: next }
    })
  }

  /**
   * Flip one row's `off` answer (issue #34).
   *
   * Writes an EXPLICIT answer in both directions, so the built-in rule is only
   * consulted while the user has no opinion. That is also why there is no
   * "reset" control: once an answer matches the rule, the two are
   * indistinguishable in effect, and the tooltip already names the override.
   */
  // Models on the reviewed refusal table, plus the ones whose `off` tier this
  // process actually saw refused (issue #83). The checkbox stays visible but
  // disabled: hiding it would make a saved tick invisible, and the user would
  // have no way to discover why compaction kept failing.
  const offBlocked = (model: WorkBuddyWebModel): boolean =>
    model.reasoning?.offRefused === true || model.reasoning?.refusesOff === true

  const toggleOff = (modelId: string): void => {
    editDraft(current => {
      const next = new Set(current.offIds)
      if (!next.delete(modelId)) next.add(modelId)
      return { ...current, offIds: next }
    })
  }

  /**
   * Set one model's DSH context budget, or CLEAR it.
   *
   * `undefined` means "no cap — use the model's native window", and it is
   * written as the ABSENCE of the key rather than as a stored number equal to
   * the window. That distinction is the whole of issue #215: a stored
   * `{ id: 1000000 }` and an absent entry both resolve to 1,000,000 today, but
   * only the absent one keeps following the model if the upstream ever raises
   * its window. It is also what makes the "native" radio mean one thing —
   * "no budget" — instead of sometimes meaning "a budget that happens to equal
   * the window".
   *
   * The key is DELETED rather than assigned `undefined`: an explicit
   * `undefined` survives `structuredClone` and the settings write path's strict
   * JSON codec rejects the whole save (see `setDefaultThinkingEffort`, which
   * follows the same rule for the same reason).
   */
  const setContextBudget = (modelId: string, budget: number | undefined): void => {
    editDraft(current => {
      const next = { ...current.contextBudgets }
      if (budget === undefined) delete next[modelId]
      else next[modelId] = budget
      return { ...current, contextBudgets: next }
    })
  }

  /**
   * Choose one model's default thinking tier (issue #179).
   *
   * `''` — the picker's first option — means "follow the upstream default", and
   * is written as the ABSENCE of the key rather than as an empty string. The
   * stored map is the whole answer the runtime reads, so an `''` entry would
   * persist a tier nothing declares and then silently fall back; deleting the
   * key keeps "no opinion" representable, which is what lets a future upstream
   * change to `defaultEffort` take effect for this model.
   */
  const setDefaultThinkingEffort = (modelId: string, effort: string): void => {
    editDraft(current => {
      const next = { ...current.defaultThinkingEfforts }
      if (effort === '') delete next[modelId]
      else next[modelId] = effort
      return { ...current, defaultThinkingEfforts: next }
    })
  }

  const discardModels = (): void => {
    setDrafts(prev => {
      const next = { ...prev }
      delete next[activeRegion]
      return next
    })
  }

  /**
   * Probe ONE model (the route refuses more than one — see `web-status.ts`,
   * where the cap is the gate that keeps a whole-roster sweep from becoming a
   * single unaccounted spend). The HOST owns the request: the browser half sends
   * only a model id and gets an outcome back, because the credential must never
   * cross to the page.
   *
   * The plural name is historical: this used to post a whole list in one request
   * before 3.0.0 removed the batch button. It is kept because callers that
   * already hold a list (the two sweep buttons below) can still express "test
   * these" without a second code path — it just sends them one at a time.
   *
   * Probing is deliberately independent of `dirty`: a test answers "does this
   * model work right now", which is true of the SAVED selection and the draft
   * alike, and blocking it on unsaved edits would make the button dead exactly
   * when the user is deciding what to keep.
   */
  const probeModels = async (modelIds: readonly string[]): Promise<void> => {
    if (modelIds.length === 0) return
    setProbeError(undefined)
    setProbing(previous => {
      const next = { ...previous }
      for (const id of modelIds) next[id] = true
      return next
    })
    try {
      const response = await fetch(resolveRequestUrl(withWorkBuddyRegion(WORKBUDDY_PROBE_PATH, activeRegion)), {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ modelIds }),
      })
      const body = await response.json().catch(() => undefined) as
        | { results?: WorkBuddyWebProbeResult[]; error?: string }
        | undefined
      if (!response.ok || !Array.isArray(body?.results)) {
        throw new Error(body?.error ?? `HTTP ${String(response.status)}`)
      }
      if (!mounted.current) return
      const landedResults = body.results as WorkBuddyWebProbeResult[]
      // Mirror into the ref FIRST: the sweep loop reads verdicts from it, and a
      // state update is not observable until React re-renders.
      probesRef.current = { ...probesRef.current }
      for (const result of landedResults) probesRef.current[result.modelId] = result
      setProbes(previous => {
        const regionResults = { ...(previous[activeRegion] ?? {}) }
        for (const result of landedResults) {
          regionResults[result.modelId] = result
        }
        return { ...previous, [activeRegion]: regionResults }
      })
    } catch (error: unknown) {
      if (mounted.current) setProbeError(error instanceof Error ? error.message : t('row.requestFailed'))
    } finally {
      if (mounted.current) {
        // Clear the in-flight markers for exactly the rows this run touched, so
        // a concurrent single-row test on another model keeps its spinner.
        setProbing(previous => {
          const next = { ...previous }
          for (const id of modelIds) delete next[id]
          return next
        })
      }
    }
  }

  /**
   * ONE-CLICK availability sweep over several models (issue #61 follow-up, by
   * request of the maintainer after comparing with the sibling `trae` plugin).
   *
   * WHY IT IS A CLIENT-SIDE LOOP. The route accepts exactly ONE model id and
   * refuses more, and that cap is deliberate: it is what stops a stale bundle or
   * a hand-rolled client from turning one click into an unaccounted spend over a
   * whole roster (3.0.0's reason for deleting the original batch button). A
   * sweep is therefore expressed the way trae expresses it — one model per
   * request, from here — which keeps that gate intact and has a second benefit
   * the host-side batch never had: each row's verdict appears the moment it is
   * known, instead of the card sitting blank until the slowest model answers.
   *
   * COST is stated in the button's own hint rather than in a confirmation
   * dialog: a probe sends a real-volume request, so a sweep over a whole catalog
   * spends real credit (measured 0.01 per probe at the current default size, on
   * this machine — see the hint text). The user asked for the hint form, and it
   * matches the sibling plugin.
   *
   * SEQUENTIAL, not parallel: a probe exists to discover rate limits, and firing
   * a roster's worth of requests at once is the surest way to create one — the
   * same reason the host's own loop was serial.
   *
   * STOPS ON THE FIRST AUTH FAILURE: a rejected credential answers identically
   * for every remaining model, so continuing would only spend credit to collect
   * the same answer again. Other failures (a rate limit on one model) do NOT
   * stop the sweep — that is information about that model, and stopping would
   * hide it.
   *
   * The summary counts what the run actually established, so a stopped or
   * failed sweep cannot read as a complete green roster.
   */
  const sweepModels = async (modelIds: readonly string[]): Promise<void> => {
    if (modelIds.length === 0) return
    setProbeError(undefined)
    setSweepSummary(undefined)
    setSweeping({ done: 0, total: modelIds.length })
    let available = 0
    let measured = 0
    try {
      for (const [index, modelId] of modelIds.entries()) {
        if (!mounted.current) return
        await probeModels([modelId])
        const result = probesRef.current[modelId]
        measured += 1
        if (result?.outcome === 'ok') available += 1
        if (result?.outcome === 'credential-rejected') {
          // Every remaining model would answer the same way; the summary below
          // says "N of M measured" so the shortfall is visible, not silent.
          if (mounted.current) setProbeError(t('row.modelsTestAuth'))
          break
        }
        if (mounted.current) setSweeping({ done: index + 1, total: modelIds.length })
      }
      if (mounted.current) setSweepSummary(t('row.modelsTestDone', { available, total: measured }))
    } finally {
      if (mounted.current) setSweeping(undefined)
    }
  }

  /** Sweep the models this region has ENABLED (the current draft's selection). */
  const sweepEnabledModels = (): void => {
    void sweepModels(visibleModels.filter(model => activeEnabledIds.has(model.id)).map(model => model.id))
  }

  /**
   * Measure OUTPUT SPEED for one or more models (issue #92).
   *
   * One model per request, like every other spending route: the upstream route
   * refuses more than one id, and that cap is what keeps a stale bundle from
   * turning a click into an unaccounted spend over a whole roster. The loop for a
   * sweep therefore lives here, not on the Host.
   *
   * A failed model does NOT abort the sweep. Unlike an availability sweep — where
   * a rejected credential answers identically for every remaining model and
   * continuing only spends credit to hear the same answer — a speed failure is
   * specific to that model, so stopping would hide the one thing the sweep was
   * asked to find out.
   */
  const measureTpsFor = async (modelIds: readonly string[]): Promise<void> => {
    if (modelIds.length === 0) return
    setTpsProbing(previous => {
      const next = { ...previous }
      for (const id of modelIds) next[id] = true
      return next
    })
    try {
      for (const [index, modelId] of modelIds.entries()) {
        if (!mounted.current) return
        try {
          const response = await fetch(resolveRequestUrl(withWorkBuddyRegion(WORKBUDDY_TPS_PATH, activeRegion)), {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({ modelIds: [modelId] }),
          })
          const body = await response.json().catch(() => undefined) as
            | { results?: WorkBuddyWebTpsResult[]; error?: string }
            | undefined
          if (!response.ok || !Array.isArray(body?.results)) {
            throw new Error(body?.error ?? `HTTP ${String(response.status)}`)
          }
          if (!mounted.current) return
          const landed = body.results[0]
          if (landed !== undefined) {
            setTpsResults(previous => ({ ...previous, [landed.modelId]: landed }))
            setTpsMeasuredAt(previous => ({ ...previous, [landed.modelId]: Date.now() }))
          }
        } catch (error: unknown) {
          if (!mounted.current) return
          setProbeError(error instanceof Error ? error.message : t('row.requestFailed'))
        } finally {
          if (mounted.current) {
            setTpsProbing(previous => {
              const next = { ...previous }
              delete next[modelId]
              return next
            })
          }
        }
        if (mounted.current) setTpsSweeping({ done: index + 1, total: modelIds.length })
      }
    } finally {
      if (mounted.current) setTpsSweeping(undefined)
    }
  }

  /**
   * Whether ANY speed run is in flight, for the sweep button's disabled state.
   *
   * NOT `tpsProbing !== undefined`. `tpsProbing` is a record that is ALWAYS an
   * object, so that comparison is permanently true and the button was
   * permanently disabled — the defect this corrects. The other two sweep buttons
   * compare `sweeping !== undefined` because `sweeping` really is an
   * `{done,total} | undefined` pair; this map has no such absent state, so the
   * emptiness of its keys is what "busy" means.
   */
  const tpsBusy = Object.keys(tpsProbing).length > 0

  /**
   * Sweep speed for the models this region has ENABLED.
   *
   * Enabled-only rather than the whole catalog: a speed run is three real
   * requests, so covering a 20-model roster would cost 60 requests to learn
   * something about 18 models the user does not use.
   */
  const sweepTpsEnabledModels = (): void => {
    void measureTpsFor(visibleModels.filter(model => activeEnabledIds.has(model.id)).map(model => model.id))
  }

  const saveModels = async (): Promise<void> => {
    if (settingsScope === undefined) return
    if (status.status !== 'signed-in') return
    setSaving(true)
    setSaveError(undefined)
    try {
      // Save this region's raw directory plus the pure selection. The Host
      // derives the runtime catalog from these on save/restart, so re-opening
      // the card re-reads WorkBuddy's current catalog instead of a stale
      // snapshot. The CN app and the international app expose different
      // rosters, so the write targets the slot keyed by the signed-in account's
      // region: the other region's picks are never touched.
      // toPersistedWorkBuddyModel strips the card-only fields BY KEY: explicit
      // `undefined` values are rejected by the settings write's strict JSON
      // codec, which used to fail the whole save silently.
      //
      // Verified write, because a save DISCARDS the draft: if the write did not
      // persist, throwing the user's edits away while reporting success would
      // be unrecoverable — the draft is the only copy. `writeRegionModels`
      // MERGES onto the existing region slot, so this save cannot delete the
      // pool preferences living in that same slot; `enabled` is still passed
      // explicitly because it is the committed value the card renders, and the
      // merge keeps whatever the slot already had for any field left absent.
      await writeRegionModels(settingsScope, status.region, {
        enabled: activeRegionOn,
        lastCatalog: visibleModels.map(toPersistedWorkBuddyModel),
        enabledModelIds: [...activeEnabledIds],
        imageModelIds: [...activeImageIds],
        // #168: the user has now EDITED the boxes, so this array is the whole
        // answer. Without this, an explicit untick of a verified-multimodal
        // model would be re-ticked by the Host's seed on the next read — undoing
        // a correction the user just made.
        imageSelectionExplicit: true,
        offModelIds: [...activeOffIds],
        contextBudgets: activeContextBudgets,
        // Issue #179: the whole map, sent complete. The slot merge is two levels
        // deep, so a nested dict is REPLACED rather than merged — sending a
        // partial one would delete the picks for every model it omits, and
        // "follow the upstream default" is expressed by absence, so an omitted
        // model must mean exactly that.
        defaultThinkingEfforts: activeDefaultEfforts,
      })
      // Loading stops with the WRITE. Refreshing usage awaits the upstream
      // billing route, which can wait on a 30-second per-account timeout, so
      // including it in the save's loading state told a user their edits were
      // still saving long after the verified write had landed (issue #131).
      // The refresh may still fail, but that is a display freshness problem:
      // the saved draft stays committed and the next poll repairs the figures.
      if (mounted.current) setSaving(false)
      discardModels()
      void refreshUsage(activeRegion)
      return
    } catch (error: unknown) {
      // Drafts stay dirty on failure, so the button remains pressable for a
      // retry; the reason is shown instead of a silent unhandled rejection.
      // A contention refusal gets the remedy appended — the raw message names
      // only a temp file (see `isFileContentionWriteError`).
      if (mounted.current) {
        const reason = error instanceof Error ? error.message : t('row.requestFailed')
        setSaveError(isFileContentionWriteError(error) ? `${reason}${t('row.saveContentionHint')}` : reason)
      }
    } finally {
      if (mounted.current) setSaving(false)
    }
  }

  const title = t('row.title')
  /**
   * Show a name, or a placeholder when the desktop app recorded none.
   *
   * The Host sends `''` rather than an identifier, because a `uin`/`uid` shown
   * where a name belongs reads as "the plugin does not know who this is" — the
   * placeholder says the honest thing instead.
   */
  const nameOf = (value: string): string => value === '' ? t('row.accountUnnamed') : value
  /**
   * The roster owned by account management. A bare error has no roster of its
   * own; fall back to this region's last signed-out answer so a failed refresh
   * does not turn the still-mounted management tools into an empty shell.
   */
  const managementAccounts = status.status === 'error'
    ? lastSignedOutAccountsByRegion.current[activeRegion]
    : status.accounts
  /** Alias-aware labels for every account this document lists (#541). */
  const accountLabels = accountDisplayLabels((managementAccounts ?? []).map(account => ({
    id: account.id,
    accountName: account.accountName,
    ...account.alias === undefined ? {} : { alias: account.alias },
    ...account.ordinal === undefined ? {} : { ordinal: account.ordinal },
  })), t)
  const accountLabelOf = (id: string | undefined, fallbackName: string | undefined): string =>
    accountDisplayLabel(accountLabels, id, fallbackName, t)
  // Alias edits change menu labels in the session-account panel; remount it
  // when the Host's alias snapshot changes so its cached menu refetches (#541).
  const accountAliasKey = status.status === 'error'
    ? ''
    : status.accounts.map(account => `${account.id}:${account.alias ?? ''}`).join('|')
  /** The saved choice no longer matches a local sign-in (tokens are fine). */
  const selectionLost = status.status === 'signed-out' && status.selectionLost === true
  const selectionLostAccounts = status.status === 'signed-out' ? status.accounts : []
  /**
   * The vault directory could not be READ at all (issue #199).
   *
   * A permissions failure masquerades as "the account is gone": `syncVault`
   * skips the vault when its readdir fails, so the saved OAuth-only account
   * drops out of the list while the desktop scan's accounts remain. Without
   * this the card tells the user to re-sign-in, which cannot repair a DACL.
   * The raw error is shown because it names the actual failing operation.
   */
  const vaultUnreadable = status.status === 'signed-out' ? status.vaultUnreadable : undefined
  /**
   * The paths the Host probed, on the branch where nothing was found at all.
   * Absent on the legacy card payload (an older Host), so it defaults empty
   * rather than rendering an empty diagnostic.
   */
  const searched: readonly WorkBuddyWebSearchPath[]
    = status.status === 'signed-out' ? status.searched ?? [] : []
  /**
   * What the signed-out paragraph says, and whether to append the Host's raw
   * error. The rule lives in `./searched-paths.ts` because it is the fix for a
   * real duplication: `resolve()`'s message already enumerated every path, and
   * the list below enumerates them again with better reasons.
   */
  const notice = signedOutNotice({
    selectionLost,
    message: status.status === 'signed-out' ? status.message : undefined,
    searched,
    // Issue #285: a token refused DURING REFRESH is not "no sign-in found".
    // The generic hint sends the user to re-sign-in even when another healthy
    // local account would fix it. Suppress it here; the dedicated
    // credential-refused block below carries the accurate advice.
    credentialRejected: status.status === 'signed-out' && status.credentialRejected === true,
  })
  /**
   * Whether this region runs a saved choice, per the Host. `undefined` only on
   * the error branch, which renders no picker and therefore no state line.
   */
  const selectionExplicit = status.status === 'error' ? undefined : status.selectionExplicit

  /**
   * The credential-refused advice, shared by the signed-in and signed-out
   * branches (issue #285). A token can be refused either on a credits read of
   * an otherwise usable credential, or during `resolve()`'s refresh — the two
   * land on different `status` values but need the SAME remedy. Keeping one
   * JSX node is what stops the signed-out copy from drifting back to the
   * misleading "sign in once" while the signed-in copy says "switch account".
   */
  const credentialRejected = status.status !== 'error' && status.credentialRejected === true
  const rejectedAccountName = status.status === 'signed-in'
    ? accountLabelOf(status.accountId, status.accountName)
    : status.status === 'signed-out'
      ? accountLabelOf(
          status.accounts.find(account => account.selected)?.id,
          status.accounts.find(account => account.selected)?.accountName ?? '',
        )
      : ''
  const recovery = status.status === 'error' ? undefined : status.recovery
  // What this region's ACTIVE account is about to lose, from the rule all three
  // credit surfaces share (`credit-lapse.ts`, issue #346): one-off expiries plus
  // monthly resets, `undefined` when the balance was never read or nothing is
  // lapsing. Computed once here so the banner cannot drift from the pool rows.
  const lapse = status.status === 'signed-in'
    ? lapsingOf(status.credits?.total, status.credits ?? {})
    : undefined
  const credentialRefusedBlock = !credentialRejected ? null : (
    <section className="dsm-workbuddy-usage-error" role="alert">
      <strong>{t('row.credentialRejectedTitle')}</strong>
      <p>{t('row.credentialRejectedIntro', { accountName: nameOf(rejectedAccountName) })}</p>
      {recovery?.usableAccount !== undefined
        ? <p>{t('row.credentialRejectedSwitch', { accountName: accountLabelOf(recovery.usableAccount.accountId, recovery.usableAccount.accountName) })}</p>
        : recovery?.reloginRequired === true
          ? <p>{t('row.credentialRejectedRelogin')}</p>
          : <p>{t('row.credentialRejectedChoose')}</p>}
      {recovery?.usableAccount === undefined
        ? null
        : <button
            type="button"
            className="dsm-btn dsm-btn-outline"
            disabled={switchingAccount || !canWrite}
            onClick={() => {
              const target = recovery.usableAccount
              if (target !== undefined) void switchAccount(target.accountId)
            }}
          >
            {switchingAccount
              ? t('row.accountsScanning')
              : t('row.credentialRejectedSwitchAction', { accountName: accountLabelOf(recovery.usableAccount.accountId, recovery.usableAccount.accountName) })}
          </button>}
    </section>
  )

  /**
   * Account-adding and account-migration controls, defined ONCE and rendered
   * in every state. Once the account workspace has opened, the pool owns them
   * even when the current roster is empty, so deleting the last account cannot
   * move them elsewhere. Only the compact never-opened signed-out screen
   * renders them directly. Two JSX copies would be free to drift, and the
   * states are the same feature — a user who learns these controls in one must
   * find them in the same order in every other.
   */
  const accountTools = (
    <>
      <OAuthSignIn
        t={t}
        region={activeRegion}
        // A finished sign-in stores a credential the Host's snapshot predates;
        // re-read so the new account appears while the veil is still up.
        onAdded={() => refreshUsage(activeRegion)}
      />
      <AccountTransfer
        t={t}
        region={activeRegion}
        // An import writes vault entries the Host already had no snapshot of;
        // re-read so the new accounts join the table while the veil is still
        // up, instead of on some later poll the region may not even run.
        onChanged={() => refreshUsage(activeRegion)}
        // Keep the last signed-out roster available on a failed refresh. The
        // management pool stays mounted by design, and its transfer tools must
        // keep seeing the same accounts instead of silently becoming empty.
        accounts={(managementAccounts ?? []).map(account => ({ id: account.id, accountName: accountLabelOf(account.id, account.accountName) }))}
      />
    </>
  )

  const previousPool = lastPoolByRegion.current[activeRegion]
  /**
   * `AccountPool` receives a projection only after account management has
   * opened. A real signed-in answer is used unchanged. With a cached answer,
   * the signed-out projection retains that real configuration while replacing
   * the roster with the current (or last successfully read) account list.
   * Without any cached answer, the same neutral projection feeds the
   * component's management-only view: only account add/remove actions render,
   * never invented pool preferences.
   *
   * Keeping a projection available through the final deletion is what holds
   * one `AccountPool` instance mounted. With a cached answer it is the full
   * pool shell; without one it is the account-only shell. In both cases a
   * `pool === undefined` guard inside the component must not erase the
   * workspace around the action the user just completed. Memoizing the
   * projection also keeps its identity stable across local state updates: a
   * caller may use a changed object as evidence that a fresh Host snapshot
   * arrived, which a failed refresh is not.
   */
  const managementPool = useMemo(() => {
    if (signedIn) return signedInPool
    if (!accountWorkspaceOpened || managementAccounts === undefined) return undefined
    return accountManagementPool(managementAccounts, previousPool)
  }, [accountWorkspaceOpened, managementAccounts, previousPool, signedIn, signedInPool])
  /**
   * A first-load signed-out document carries no authority for pool preference
   * values. Its management-only view gets no scope at all; only a pool that
   * came from a real signed-in answer remains editable.
   */
  const managementSettingsScope = signedIn || previousPool !== undefined
    ? settingsScope
    : undefined
  const managementOnly =
    managementPool !== undefined && !signedIn && previousPool === undefined

  /**
   * WHERE the readout sits — a two-way choice, active tab's region only
   * (issue #62).
   *
   * It sits directly under the show/hide switch because the two answer one
   * question together ("show it, and where"), and because a user only reaches
   * for this when the default seat is unavailable — typically after installing
   * another plugin that occupies the composer row. Rendered as a `<select>`
   * rather than a pair of radios so it stays one compact row.
   *
   * LABEL LEFT, CONTROL RIGHT — the reverse of the first draft, which put the
   * select first. Under an always-visible caption the label is what the eye
   * scans for ("显示位置"), so it leads and the value follows; leading with the
   * control made it read as a second checkbox whose box happened to be a
   * dropdown. It also matches the reference settings screen, where the option
   * name sits left of its picker.
   *
   * Disabled with the region, exactly like the switch: a region that is off has
   * no readout to place.
   */
  const creditPositionPicker = (
    <select
      className="dsm-workbuddy-credit-position"
      value={activeRegionOn ? creditPositionOn(activeRegion) : 'composer'}
      disabled={!activeRegionOn || togglingCredits === activeRegion || !canWrite || saving || poolBusy}
      aria-label={t('row.creditPositionAria', { region: activeRegion === 'cn' ? t('row.tabCn') : t('row.tabGlobal') })}
      onChange={(event: { currentTarget: { value: string } }) => {
        void changeCreditPosition(activeRegion, event.currentTarget.value === 'stats' ? 'stats' : 'composer')
      }}
    >
      <option value="composer">{t('row.creditPositionComposer')}</option>
      <option value="stats">{t('row.creditPositionStats')}</option>
    </select>
  )

  /*
   * The caption under the picker, ALWAYS visible regardless of whether the
   * picker can be used.
   *
   * It states what the setting MEANS, not what its options say — the reference
   * card's caption works the same way, and it is the copy that makes the
   * indented control legible as a child of the switch rather than as a stray
   * row. Restating the option names only when the control is greyed out is what
   * the DISABLED caption below does; folding both duties into one string is why
   * an always-visible line would either repeat the options pointlessly or leave
   * a dead picker unexplained.
   */
  const creditPositionCaption = t('row.creditPositionHintInline')

  /* Shown only when the picker is inert. It names the CAUSE (the switch above)
     and the FIX, which the generic caption deliberately does not. */
  const creditPositionDisabledCaption = t('row.creditPositionDisabledHint')

  /*
   * THE CAPABILITY SWITCHES: what the plugin may DO for this tab (route work to
   * the local CLI, let the model buy an image) and what it may SHOW (the credit
   * readout and where it sits).
   *
   * Order is deliberate and is not by region: SPEND first, display last. The
   * first two cost credits without asking again; the last two only change what
   * is drawn.
   *
   * Placement history, because this block keeps drifting: it started as two
   * boxes side by side under the tab bar (read as ONE shared setting rather than
   * as this tab's), moved into the ACCOUNT POOL's heading row as `headerExtra`
   * (shared a baseline with 「账号池」 and pushed the serving-account badge off to
   * the far right), then became a headed section (its far-right control column
   * split each sentence into a label at one edge and a control at the other).
   * It now has a SECTION of its own — 「能力」 — because these are grants, not
   * account facts, and because each is due sub-options (a working directory for
   * the CLI route, a price cap or size for the image tool) that a flat list
   * competing with the account table had no room for.
   *
   * The layout inside is still the reference card's: a checkbox on a line that
   * commits on the click, the explanation UNDER its label, and the picker that
   * belongs to a switch indented to that switch's label.
   *
   * It renders OUTSIDE AccountPool (below), not through `headerExtra`, so it
   * survives a Host that reports no pool state instead of vanishing with the
   * section that happened to carry it.
   */
  /**
   * The image tool opt-in, rendered above the credit preferences.
   *
   * It sits first because it is the only preference here that authorizes SPEND
   * rather than display: the credit line is a readout, this one lets the model
   * buy an image without asking again. Shown on BOTH tabs: each gateway now
   * publishes its own `text-to-image` model (CN `hunyuan-image-alpha`,
   * international `hy-image-3.5`, measured 2026-10-25), so the global box is no
   * longer a control that can never do anything. The flag is per-region and the
   * tool uses whichever region is BOTH enabled and switched on (CN first), so
   * ticking it here only ever authorizes spending on THIS tab.
   */
  const imageToolPreference = (
    <label className="dsm-workbuddy-pref" title={t('row.imageToolHint')}>
      <input
        type="checkbox"
        /* Its OWN class, not the shared `.dsm-workbuddy-pref-check`: that class
           is the contract the credit-switch suite selects on ("exactly one
           switch"), and a second element carrying it makes every
           single-checkbox selector resolve to the wrong box. Same styling,
           carried by the mirrored rule in `styles.ts`. */
        className="dsm-workbuddy-image-tool-check"
        checked={activeRegionOn ? imageToolOn(activeRegion) : false}
        disabled={!activeRegionOn || togglingCredits === activeRegion || !canWrite || saving || poolBusy}
        onChange={(event: { target: { checked: boolean } }) => {
          void toggleImageTool(activeRegion, event.target.checked)
        }}
      />
      <span className="dsm-workbuddy-pref-copy">
        <span className="dsm-workbuddy-pref-label">{t('row.imageToolLabel')}</span>
        <span className="dsm-workbuddy-pref-hint">{t('row.imageToolHint')}</span>
      </span>
    </label>
  )
  /**
   * The video-tool opt-in. Same shape and same stakes as imageToolPreference:
   * per-region, off means the tool is NOT registered at all (not "registered
   * but refusing"), so a tick here only ever authorizes spending on THIS tab.
   * The tool is an async task that runs tens of seconds to minutes.
   */
  const videoToolPreference = (
    <label className="dsm-workbuddy-pref" title={t('row.videoToolHint')}>
      <input
        type="checkbox"
        /* Its OWN class (see imageToolPreference for why it must not be the
           shared dsm-workbuddy-pref-check class): a second element carrying
           that class would break the credit-switch suite selector. */
        className="dsm-workbuddy-video-tool-check"
        checked={activeRegionOn ? videoToolOn(activeRegion) : false}
        disabled={!activeRegionOn || togglingCredits === activeRegion || !canWrite || saving || poolBusy}
        onChange={(event: { target: { checked: boolean } }) => {
          void toggleVideoTool(activeRegion, event.target.checked)
        }}
      />
      <span className="dsm-workbuddy-pref-copy">
        <span className="dsm-workbuddy-pref-label">{t('row.videoToolLabel')}</span>
        <span className="dsm-workbuddy-pref-hint">{t('row.videoToolHint')}</span>
      </span>
    </label>
  )
  /**
   * What this region can actually draw. The IMAGE rows stay read-only; the
   * VIDEO rows are pinnable in `videoModelPreference` below.
   *
   * The roster used to be read-only because every tag group held exactly one
   * model in both regions (measured 2026-10-25), so a dropdown would have been a
   * choice of one. That stopped being true for VIDEO: CN publishes two models
   * per video tag (`kling-video-v3` and `minimax-video-h3`) — the very
   * "两个模型能不能挑" question. The pin therefore lives in its own block below,
   * and the roster keeps answering "can this tab draw at all, and with what".
   *
   * Indented like the position picker, because it is a property of the switch
   * above it rather than a fourth independent setting.
   */
  const mediaTagLabels: Record<string, string> = {
    'text-to-image': t('row.mediaTagTextToImage'),
    'image-to-image': t('row.mediaTagImageToImage'),
    'text-to-video': t('row.mediaTagTextToVideo'),
    'image-to-video': t('row.mediaTagImageToVideo'),
  }
  const activeMedia = mediaByRegion[activeRegion]
  /**
   * The per-mode video-model picker.
   *
   * Hidden unless the video tool is actually authorized on this tab
   * (`activeRegionOn && videoToolOn`): a pin only ever reaches the tool when that
   * region registers it, so showing the choice elsewhere would invite a decision
   * that changes nothing.
   *
   * One row per VIDEO tag, and only for tags this region's catalog still serves
   * — the tool cannot use a pin for a group that has no models. The "default"
   * row is not decoration: it is the only way back to "take the group's first
   * model", and clearing the pin DELETES the key rather than storing an empty
   * string (see `nextRegionPreferredVideoModels`).
   *
   * A pinned id the catalog no longer carries renders the "default" row too:
   * that is exactly what the tool does with it (falls back rather than failing),
   * so showing it honestly beats a select box displaying an option it does not
   * itself offer.
   */
  const videoModelTags = ['text-to-video', 'image-to-video'] as const
  const videoModelPreference = !(activeRegionOn && videoToolOn(activeRegion)) || activeMedia === undefined
    ? null
    : (
      <div className="dsm-workbuddy-pref dsm-workbuddy-media">
        <span className="dsm-workbuddy-pref-copy">
          <span className="dsm-workbuddy-pref-label">{t('row.videoModelLabel')}</span>
          <span className="dsm-workbuddy-pref-hint">{t('row.videoModelHint')}</span>
          {videoModelTags.map(tag => {
            const group = activeMedia.filter(model => model.tags.includes(tag))
            if (group.length === 0) return null
            const pinned = preferredVideoModelOf(activeRegion, tag)
            return (
              <label key={tag} className="dsm-workbuddy-media-row">
                <span className="dsm-workbuddy-media-tag">{mediaTagLabels[tag] ?? tag}</span>
                <select
                  className="dsm-workbuddy-video-model-select"
                  value={group.some(model => model.id === pinned) ? pinned : ''}
                  disabled={!canWrite || saving || poolBusy || pinningVideoModel !== undefined}
                  onChange={(event: { target: { value: string } }) => {
                    const next = event.target.value
                    void pinVideoModel(activeRegion, tag, next === '' ? undefined : next)
                  }}
                >
                  <option value="">{t('row.videoModelDefault')}</option>
                  {group.map(model => (
                    <option key={model.id} value={model.id}>{model.name}</option>
                  ))}
                </select>
              </label>
            )
          })}
        </span>
      </div>
    )
  /**
   * The image-model picker (issue #241).
   *
   * Only on the CN tab, and only once the image tool is authorized there: the
   * watermark-free model has no route on the international gateway (measured
   * 2026-11-12: `hunyuan-image-v3.0` → 400 / 14401 route config not found), so
   * offering it there would be a button that can only fail. Showing the picker
   * where the tool cannot be called at all would invite a decision that changes
   * nothing, same rule as `videoModelPreference`.
   *
   * The watermark-free entry is NOT in this region's catalog — it is the
   * official CLI's own hard-coded fallback — so it is appended here rather than
   * read from `activeMedia`. Everything about the cost lives in the hint: a user
   * who only wants "no watermark" must not have to discover the price tag after
   * spending 11.1 credits.
   */
  const imageModelPreference = activeRegion !== 'cn'
    // `activeRegion` is provably 'cn' past the first line, so reading the switch
    // and the stored choice through it cannot disagree with the tab being drawn.
    || !(activeRegionOn && imageToolOn(activeRegion))
    || activeMedia === undefined
    ? null
    : (() => {
        const picked = preferredImageModelOf(activeRegion)
        // 国内区新任务接口（issue #579）的目录本身就会下发自带无水印的模型；
        // 旧接口的 v3.0 路由已经 14401，不能再把这个失效选项塞到新目录后面。
        const usesMioraCatalog = activeMedia.some(model => model.imageApi === 'miora')
        const options: { readonly id: string, readonly name: string }[] = [
          // The catalog's own text-to-image entries first, in catalog order.
          ...activeMedia
            .filter(model => model.tags.includes('text-to-image'))
            .map(model => ({ id: model.id, name: model.name })),
          // Then the watermark-free one, unless the catalog already lists it.
          ...usesMioraCatalog || activeMedia.some(model => model.id === IMAGE_MODEL_NO_WATERMARK)
            ? []
            : [{ id: IMAGE_MODEL_NO_WATERMARK, name: t('row.imageModelWatermarkFree') }],
        ]
        if (options.length < 2) return null
        return (
          <div className="dsm-workbuddy-pref dsm-workbuddy-media">
            <span className="dsm-workbuddy-pref-copy">
              <span className="dsm-workbuddy-pref-label">{t('row.imageModelLabel')}</span>
              <span className="dsm-workbuddy-pref-hint">{t('row.imageModelHint')}</span>
              <label className="dsm-workbuddy-media-row">
                <select
                  className="dsm-workbuddy-image-model-select"
                  value={options.some(option => option.id === picked) ? picked : ''}
                  disabled={!canWrite || saving || poolBusy || pinningImageModel}
                  onChange={(event: { target: { value: string } }) => {
                    const next = event.target.value
                    void pinImageModel(activeRegion, next === '' ? undefined : next)
                  }}
                >
                  <option value="">{t('row.imageModelDefault')}</option>
                  {options.map(option => (
                    <option key={option.id} value={option.id}>{option.name}</option>
                  ))}
                </select>
              </label>
            </span>
          </div>
        )
      })()
  const mediaModelsPreference = (
    <div className="dsm-workbuddy-pref dsm-workbuddy-media">
      <span className="dsm-workbuddy-pref-copy">
        <span className="dsm-workbuddy-pref-lead">
          <span className="dsm-workbuddy-pref-label">{t('row.mediaModelsLabel')}</span>
          {/* Not `dsm-workbuddy-pref-indent`: that class belongs to the credit
              position picker and the suite resolves it with querySelector,
              which must keep landing on the picker. The roster is a block of
              its own anyway — it has a lead row, a hint and a list — so it is
              aligned by its own style rule instead of borrowing the picker's. */}
          <button
            type="button"
            className="dsm-btn dsm-btn-outline"
            disabled={mediaBusy || !activeRegionOn}
            onClick={() => {
              setMediaBusy(true)
              void loadMediaModels(activeRegion, true).finally(() => {
                if (mounted.current) setMediaBusy(false)
              })
            }}
          >
            {mediaBusy ? t('row.mediaModelsRefreshing') : t('row.mediaModelsRefresh')}
          </button>
        </span>
        <span className="dsm-workbuddy-pref-hint">{t('row.mediaModelsHint')}</span>
        {mediaError !== undefined
          ? <span className="dsm-workbuddy-media-error">{t('row.mediaModelsError', { message: mediaError })}</span>
          : activeMedia === undefined
            ? null
            : activeMedia.length === 0
              ? <span className="dsm-workbuddy-media-empty">{t('row.mediaModelsEmpty')}</span>
              : <ul className="dsm-workbuddy-media-list">
                  {activeMedia.map(model => (
                    <li key={model.id} className="dsm-workbuddy-media-row">
                      <span className="dsm-workbuddy-media-name">{model.name}</span>
                      <span className="dsm-workbuddy-media-id">{model.id}</span>
                      <span className="dsm-workbuddy-media-tags">
                        {model.tags.map(tag => (
                          <span key={tag} className="dsm-workbuddy-media-tag">
                            {mediaTagLabels[tag] ?? tag}
                          </span>
                        ))}
                      </span>
                    </li>
                  ))}
                </ul>}
      </span>
    </div>
  )

  /**
   * The CLI-route switch.
   *
   * GLOBAL, so it is not gated on the active tab's provider being on — the route
   * pulls its credential from whichever region still has a signed-in account.
   * Its own class (not `.dsm-workbuddy-pref-check`) for the same reason the image
   * box has one: the credit-switch suite's "exactly one switch" selector must
   * keep resolving to the credit box alone.
   */
  const cliBridgePreference = (
    <label className="dsm-workbuddy-pref" title={t('row.cliBridgeHint')}>
      <input
        type="checkbox"
        className="dsm-workbuddy-cli-bridge-check"
        checked={cliBridgeSwitchedOn()}
        disabled={!canWrite || saving || poolBusy || cliBridgeBusy}
        onChange={(event: { target: { checked: boolean } }) => {
          void toggleCliBridge(event.target.checked)
        }}
      />
      <span className="dsm-workbuddy-pref-copy">
        <span className="dsm-workbuddy-pref-label">{t('row.cliBridgeLabel')}</span>
        <span className="dsm-workbuddy-pref-hint">{t('row.cliBridgeHint')}</span>
      </span>
    </label>
  )

  /** The WorkBuddy web-search opt-in (issue #332). GLOBAL, own class like the
   *  other switches so the credit-switch suite's single-switch selector stays
   *  unambiguous. */
  const webSearchPreference = (
    <label className="dsm-workbuddy-pref" title={t('row.webSearchHint')}>
      <input
        type="checkbox"
        className="dsm-workbuddy-web-search-check"
        checked={webSearchSwitchedOn()}
        disabled={!canWrite || saving || poolBusy || webSearchBusy}
        onChange={(event: { target: { checked: boolean } }) => {
          void toggleWebSearch(event.target.checked)
        }}
      />
      <span className="dsm-workbuddy-pref-copy">
        <span className="dsm-workbuddy-pref-label">{t('row.webSearchLabel')}</span>
        <span className="dsm-workbuddy-pref-hint">{t('row.webSearchHint')}</span>
        {webSearchTakeoverFailed() ? (
          <span className="dsm-workbuddy-web-search-error">{t('row.webSearchTakeoverFailed')}</span>
        ) : null}
      </span>
    </label>
  )

  /**
   * The sidebar-row switch (PR #188).
   *
   * Its own class for the reason the CLI box has one: the credit-switch suite's
   * "exactly one switch" selector (`.dsm-workbuddy-pref-check`) must keep
   * resolving to the credit box alone.
   *
   * NOT gated on the active tab's provider: the row is a property of the whole
   * plugin, not of one region, and a signed-out card can still turn it on.
   */
  /**
   * The CN gateway override editor (issue #220).
   *
   * A DRAFT + explicit Save, unlike the switches above it: a host name is typed,
   * so committing per keystroke would write `https://w`, `https://wb`, … — six
   * settings writes and six `warn` log lines for one word. The switches commit on
   * the click precisely because a click IS a complete statement; a text field is
   * not.
   *
   * CN only. The international gateways follow the credential's own brand domain
   * (`workbuddy.ai` / `codebuddy.ai`), where an override against a host of a
   * DIFFERENT brand is rejected by the upstream — there is no "equivalent host"
   * to fall back to, so the control is absent on that tab rather than present and
   * unusable.
   *
   * The draft is validated HERE and not by the Host: the Host falls back to the
   * built-in gateway and logs, which keeps a running process correct but tells a
   * half-attending user nothing. Refusing the save with the specific rule it
   * broke ("not https" vs "not a CN brand") is what makes the setting findable.
   */
  const cnBaseSaved = regionCnBaseOf(settingsScope?.getSnapshot().value, 'cn')
  const cnBaseDraftValue = cnBaseDraft ?? cnBaseSaved
  const cnBaseDirty = cnBaseDraft !== undefined && cnBaseDraft.trim() !== cnBaseSaved.trim()
  const cnBasePreview = resolveCnGateway(cnBaseDraftValue)

  const saveCnBase = async (): Promise<void> => {
    if (settingsScope === undefined || cnBaseSaving) return
    const resolved = cnBasePreview
    if (!resolved.ok) {
      // Worded per rule, in the block itself: a single "invalid" would leave the
      // user guessing which of the three checks their value failed.
      setCnBaseError(
        resolved.reason === 'malformed'
          ? t('row.cnBaseInvalidMalformed')
          : resolved.reason === 'insecure' ? t('row.cnBaseInvalidInsecure') : t('row.cnBaseInvalidHost'),
      )
      return
    }
    setCnBaseSaving(true)
    setCnBaseError(undefined)
    try {
      const next = resolved.overridden ? resolved.base : ''
      await writeRegionCnBase(
        settingsScope,
        'cn',
        next,
        nextRegionCnBase(settingsScope.getSnapshot().value, 'cn', next),
      )
      if (mounted.current) {
        setCnBaseDraft(undefined)
        setCnBaseNotice(t(next === '' ? 'row.cnBaseCleared' : 'row.cnBaseSaved'))
      }
      await refreshUsage('cn')
    } catch (error: unknown) {
      if (mounted.current) setCnBaseError(error instanceof Error ? error.message : t('row.requestFailed'))
    } finally {
      if (mounted.current) setCnBaseSaving(false)
    }
  }

  const cnBasePreference = activeRegion !== 'cn'
    ? null
    : (
      <div className="dsm-workbuddy-cnbase" title={t('row.cnBaseHint')}>
        <label className="dsm-workbuddy-cnbase-row">
          <span className="dsm-workbuddy-pref-copy">
            <span className="dsm-workbuddy-pref-label">{t('row.cnBaseLabel')}</span>
            <span className="dsm-workbuddy-pref-hint">{t('row.cnBaseHint')}</span>
          </span>
          <input
            type="url"
            className="dsm-workbuddy-cnbase-input"
            value={cnBaseDraftValue}
            placeholder={t('row.cnBasePlaceholder')}
            disabled={!canWrite || saving || cnBaseSaving}
            spellCheck={false}
            autoComplete="off"
            onChange={(event: { target: { value: string } }) => {
              setCnBaseDraft(event.target.value)
              setCnBaseError(undefined)
              setCnBaseNotice(undefined)
            }}
          />
        </label>
        {cnBaseError !== undefined
          ? <p className="dsm-workbuddy-cnbase-error" role="alert">{cnBaseError}</p>
          : null}
        {cnBaseError === undefined && cnBaseNotice !== undefined
          ? <p className="dsm-workbuddy-cnbase-notice" role="status">{cnBaseNotice}</p>
          : null}
        {/* The Save pair appears only while there is something to save: a
            permanently visible pair of buttons under a field nobody edited turns
            a settings row into a form, and the section's own note says the other
            controls here commit on the click. */}
        {cnBaseDirty
          ? <div className="dsm-workbuddy-cnbase-actions">
              <button
                type="button"
                className="dsm-btn dsm-btn-outline"
                disabled={cnBaseSaving}
                onClick={() => { setCnBaseDraft(undefined); setCnBaseError(undefined); setCnBaseNotice(undefined) }}
              >
                {t('row.poolDiscard')}
              </button>
              <button
                type="button"
                className="dsm-btn dsm-btn-primary"
                disabled={cnBaseSaving}
                onClick={() => { void saveCnBase() }}
              >
                {cnBaseSaving ? t('row.poolSaving') : t('row.poolSaved')}
              </button>
            </div>
          : null}
      </div>
    )

  /**
   * The refresh cadence, as a five-option picker.
   *
   * It lives in the capability panel because it commits on the click like every
   * other control there — no Save button. A dropdown rather than a free number
   * because the offered set IS the validation: the same five values are what the
   * Host accepts, so the control cannot produce something the Host refuses.
   *
   * Placed last among the capability groups: it changes how often the plugin
   * ASKS, not what it may do, and it is the one control here whose effect is
   * purely about request volume.
   */
  const pollIntervalPreference = (
    <div className="dsm-workbuddy-prefs">
      <span className="dsm-workbuddy-pref-hint">{t('row.pollIntervalLead')}</span>
      <label className="dsm-workbuddy-pref dsm-workbuddy-upstream-pref" title={t('row.pollIntervalHint')}>
        <span className="dsm-workbuddy-pref-copy">
          <span className="dsm-workbuddy-pref-label">{t('row.pollIntervalLabel')}</span>
          <span className="dsm-workbuddy-pref-hint">{t('row.pollIntervalHint')}</span>
          <select
            className="dsm-workbuddy-credit-position"
            value={String(pollIntervalValue())}
            disabled={!canWrite || saving || poolBusy || pollIntervalBusy}
            aria-label={t('row.pollIntervalAria')}
            onChange={(event: { currentTarget: { value: string } }) => {
              const next = Number(event.currentTarget.value)
              if (!WORKBUDDY_POLL_INTERVALS_MS.includes(next)) return
              void changePollInterval(next)
            }}
          >
            <option value={String(60_000)}>{t('row.pollInterval1m')}</option>
            <option value={String(5 * 60_000)}>{t('row.pollInterval5m')}</option>
            <option value={String(10 * 60_000)}>{t('row.pollInterval10m')}</option>
            <option value={String(30 * 60_000)}>{t('row.pollInterval30m')}</option>
            <option value={String(60 * 60_000)}>{t('row.pollInterval60m')}</option>
          </select>
        </span>
      </label>
    </div>
  )

  const sidebarPanelPreference = (
    /* Wrapped in `.prefs` like every other group as of 5.20.0. It used to be a
       bare <label>, which made it the only one of the five blocks that was not a
       group — so it took the panel's 18px gap as a row rather than as a group,
       and its own single-row spacing came out different from the four above it. */
    <div className="dsm-workbuddy-prefs">
      <span className="dsm-workbuddy-pref-hint">{t('row.sidebarPanelLead')}</span>
      <label className="dsm-workbuddy-pref" title={t('row.sidebarPanelHint')}>
        <input
          type="checkbox"
          className="dsm-workbuddy-sidebar-panel-check"
          checked={sidebarPanelSwitchedOn()}
          disabled={!canWrite || saving || poolBusy || sidebarPanelBusy}
          onChange={(event: { target: { checked: boolean } }) => {
            void toggleSidebarPanel(event.target.checked)
          }}
        />
        <span className="dsm-workbuddy-pref-copy">
          <span className="dsm-workbuddy-pref-label">{t('row.sidebarPanelLabel')}</span>
          <span className="dsm-workbuddy-pref-hint">{t('row.sidebarPanelHint')}</span>
        </span>
      </label>
    </div>
  )

  /**
   * The two quick-adjust pins of the CLI route, rendered under its switch the
   * way the seat picker sits under its switch: indented, and only while the
   * switch is ON — the pickers configure the route the switch turned on, and
   * they disappear together with it.
   *
   * The model options are the active tab's LIVE catalog (`visibleModels`), so
   * they follow the upstream instead of a hardcoded list; a pinned value the
   * catalog does not list is still offered as its own option rather than
   * vanishing from the select. The effort options are the six CLI tiers,
   * narrowed to the pinned model's `reasoning.supportedEfforts` when that
   * model is in the catalog and names tiers the CLI knows.
   */
  const cliBridgeModelPinned = cliBridgeModelValue()
  const cliBridgeModelOptions = visibleModels.map(model => ({
    value: model.id,
    label: model.name !== model.id ? model.name : model.id,
  }))
  if (cliBridgeModelPinned !== '' && !cliBridgeModelOptions.some(option => option.value === cliBridgeModelPinned)) {
    cliBridgeModelOptions.push({ value: cliBridgeModelPinned, label: cliBridgeModelPinned })
  }

  const cliBridgeEffortPinned = cliBridgeEffortValue()
  const pinnedCliBridgeModel = visibleModels.find(model => model.id === cliBridgeModelPinned)
  const pinnedCliBridgeTiers = pinnedCliBridgeModel?.reasoning?.supportedEfforts
  const cliBridgeEffortLevels: string[] = ((): string[] => {
    if (pinnedCliBridgeTiers === undefined || pinnedCliBridgeTiers.length === 0) {
      return [...CLI_BRIDGE_EFFORT_LEVELS]
    }
    const known = CLI_BRIDGE_EFFORT_LEVELS.filter(level => (pinnedCliBridgeTiers as readonly string[]).includes(level))
    return known.length > 0 ? known : [...CLI_BRIDGE_EFFORT_LEVELS]
  })()
  if (cliBridgeEffortPinned !== '' && !cliBridgeEffortLevels.includes(cliBridgeEffortPinned)) {
    cliBridgeEffortLevels.push(cliBridgeEffortPinned)
  }

  const cliBridgeRegionOrderPinned = cliBridgeRegionOrderValue()
  const cliBridgeRegionOrderOptions: { value: string, label: string }[] = CLI_BRIDGE_REGION_ORDERS.map(order => ({
    value: order,
    label: order === 'cn,global'
      ? t('row.cliBridgeRegionOrderCnFirst')
      : order === 'global,cn'
        ? t('row.cliBridgeRegionOrderGlobalFirst')
        : order === 'cn'
          ? t('row.cliBridgeRegionOrderCnOnly')
          : t('row.cliBridgeRegionOrderGlobalOnly'),
  }))
  if (cliBridgeRegionOrderOptions.every(option => option.value !== cliBridgeRegionOrderPinned)) {
    cliBridgeRegionOrderOptions.push({ value: cliBridgeRegionOrderPinned, label: cliBridgeRegionOrderPinned })
  }

  const cliBridgePickers = (
    <div
      className="dsm-workbuddy-pref dsm-workbuddy-pref-indent"
      title={t('row.cliBridgePickersHint')}
    >
      <span className="dsm-workbuddy-pref-copy">
        <span className="dsm-workbuddy-pref-lead dsm-workbuddy-cli-bridge-pickers">
          <label className="dsm-workbuddy-cli-bridge-pick" title={t('row.cliBridgeModelHint')}>
            <span className="dsm-workbuddy-pref-label">{t('row.cliBridgeModelLabel')}</span>
            <select
              className="dsm-workbuddy-cli-bridge-select"
              value={cliBridgeModelPinned}
              disabled={!canWrite || saving || poolBusy || cliBridgeModelBusy || cliBridgeEffortBusy || cliBridgeRegionOrderBusy}
              aria-label={t('row.cliBridgeModelAria')}
              onChange={(event: { currentTarget: { value: string } }) => {
                void pickCliBridgeModel(event.currentTarget.value)
              }}
            >
              <option value="">{t('row.cliBridgeModelDefault')}</option>
              {cliBridgeModelOptions.map(option => (
                <option key={option.value} value={option.value}>{option.label}</option>
              ))}
            </select>
          </label>
          <label className="dsm-workbuddy-cli-bridge-pick" title={t('row.cliBridgeEffortHint')}>
            <span className="dsm-workbuddy-pref-label">{t('row.cliBridgeEffortLabel')}</span>
            <select
              className="dsm-workbuddy-cli-bridge-select"
              value={cliBridgeEffortPinned}
              disabled={!canWrite || saving || poolBusy || cliBridgeModelBusy || cliBridgeEffortBusy || cliBridgeRegionOrderBusy}
              aria-label={t('row.cliBridgeEffortAria')}
              onChange={(event: { currentTarget: { value: string } }) => {
                void pickCliBridgeEffort(event.currentTarget.value)
              }}
            >
              <option value="">{t('row.cliBridgeEffortDefault')}</option>
              {cliBridgeEffortLevels.map(level => (
                <option key={level} value={level}>{level}</option>
              ))}
            </select>
          </label>
          <label className="dsm-workbuddy-cli-bridge-pick" title={t('row.cliBridgeRegionOrderHint')}>
            <span className="dsm-workbuddy-pref-label">{t('row.cliBridgeRegionOrderLabel')}</span>
            <select
              className="dsm-workbuddy-cli-bridge-select"
              value={cliBridgeRegionOrderPinned}
              disabled={!canWrite || saving || poolBusy || cliBridgeModelBusy || cliBridgeEffortBusy || cliBridgeRegionOrderBusy}
              aria-label={t('row.cliBridgeRegionOrderAria')}
              onChange={(event: { currentTarget: { value: string } }) => {
                void pickCliBridgeRegionOrder(event.currentTarget.value)
              }}
            >
              {cliBridgeRegionOrderOptions.map(option => (
                <option key={option.value} value={option.value}>{option.label}</option>
              ))}
            </select>
          </label>
        </span>
        <span className="dsm-workbuddy-pref-hint">{t('row.cliBridgePickersHint')}</span>
      </span>
    </div>
  )

  /**
   * The upstream-identity switches (issue #133 suggestions 2 and 3).
   *
   * These govern what the gateway SEES and how it files the call, not which
   * provider serves it, so they sit in their own group with their own heading
   * instead of the preference list below (which is all about the card's own
   * display choices). Every one of them was already settable by hand in
   * `cordis.patch.yml`; this is only a UI route to the same fields.
   *
   * ONE shared hint about reloading, not one per switch: all four are sampled
   * when the plugin mounts into the shim, so the rule and its reason are the
   * same sentence for each, and repeating it four times would bury it.
   */
  const upstreamSwitches = (
    <div className="dsm-workbuddy-prefs">
      <span className="dsm-workbuddy-pref-hint">{t('row.upstreamHint')}</span>
      {([
        ['usageIdentity', 'row.usageIdentityLabel', 'row.usageIdentityHint', usageIdentityValue(), usageIdentityBusy, setUsageIdentityOn],
        ['keepPromptLast', 'row.keepPromptLastLabel', 'row.keepPromptLastHint', keepPromptLastValue(), keepPromptLastBusy, setKeepPromptLastOn],
        ['sessionTitle', 'row.sessionTitleLabel', 'row.sessionTitleHint', sessionTitleValue().enabled, sessionTitleBusy, setSessionTitleOn],
      ] as const).map(([field, labelKey, hintKey, on, busy, setOwn]) => (
        <label key={field} className="dsm-workbuddy-pref dsm-workbuddy-upstream-pref" title={t(hintKey)}>
          {/* A DISTINCT class, not `dsm-workbuddy-pref-check`: the credit-switch
              suite (and the layout contract it pins) reads every
              `.dsm-workbuddy-pref-check` in the card as "the one per-region
              display switch", so sharing that class would make these appear to
              be four credit switches. They are not region-scoped display
              preferences; they change the request the whole plugin sends. */}
          <input
            type="checkbox"
            className="dsm-workbuddy-upstream-check"
            checked={on}
            disabled={!canWrite || saving || poolBusy || busy}
            onChange={(event: { target: { checked: boolean } }) => {
              void toggleUpstreamSwitch(field, event.target.checked)
            }}
          />
          <span className="dsm-workbuddy-pref-copy">
            <span className="dsm-workbuddy-pref-label">{t(labelKey)}</span>
            <span className="dsm-workbuddy-pref-hint">{t(hintKey)}</span>
            {/* `sessionTitle` is the only one with a second value; it is shown
                rather than edited because the id is already configurable in
                `sessionTitle.model` and a free-text field here would be a
                second, unvalidated way to break the one thing this switch
                depends on. */}
            {field === 'sessionTitle' && on
              ? <span className="dsm-workbuddy-pref-hint">{t('row.sessionTitleModel')} {sessionTitleValue().model}</span>
              : null}
            {/* `extraInjectedPrefixes` has no control here ON PURPOSE: it is a
                list of literal strings, and a checkbox-shaped UI for it would be
                a worse editor than the config file it already lives in. It is
                REPORTED while it matters (only `keepPromptLast` reads it), so a
                user who added prefixes by hand can see they are in effect rather
                than wondering whether the plugin noticed. */}
            {field === 'keepPromptLast' && on && extraInjectedPrefixes().length > 0
              ? <span className="dsm-workbuddy-pref-hint">{t('row.extraPrefixesCount')} {extraInjectedPrefixes().length}</span>
              : null}
          </span>
        </label>
      ))}
    </div>
  )

  /**
   * The opt-in auto-continue after a channel-gate refusal.
   *
   * Its own group, NOT a row in {@link upstreamSwitches} above, because it
   * breaks that group's one shared promise: those four are sampled when the
   * plugin mounts and need a reload, while this one is read on every failure and
   * takes effect immediately. Hiding that difference behind a shared hint would
   * teach the user the wrong rule for exactly the switch where being wrong is
   * expensive — this one spends real requests.
   *
   * The cap and the text are REPORTED while the switch is on, not edited: both
   * already live in the config file, and the cap is the one number the user asked
   * to be exactly 3, so an unvalidated free-text field here would be a second way
   * to get it wrong.
   */
  const channelRejectContinuePreference = (
    <div className="dsm-workbuddy-prefs">
      <span className="dsm-workbuddy-pref-hint">{t('row.channelRejectHint')}</span>
      <label
        className="dsm-workbuddy-pref dsm-workbuddy-upstream-pref"
        title={t('row.channelRejectContinueHint')}
      >
        {/* This input carries ONLY its own class, deliberately NOT
            `dsm-workbuddy-upstream-check`: that class is the contract the
            upstream-switch suite reads to enumerate "the switches that need a
            reload", and this one is not in that set. */}
        <input
          type="checkbox"
          className="dsm-workbuddy-channel-continue-check"
          checked={channelRejectContinueValue().enabled}
          disabled={!canWrite || saving || poolBusy || channelRejectContinueBusy}
          onChange={(event: { target: { checked: boolean } }) => {
            void toggleUpstreamSwitch('channelRejectContinue', event.target.checked)
          }}
        />
        <span className="dsm-workbuddy-pref-copy">
          <span className="dsm-workbuddy-pref-label">{t('row.channelRejectContinueLabel')}</span>
          <span className="dsm-workbuddy-pref-hint">{t('row.channelRejectContinueHint')}</span>
          {channelRejectContinueValue().enabled
            ? (
              <span className="dsm-workbuddy-pref-hint">
                {t('row.channelRejectContinueLimit')} {String(channelRejectContinueValue().maxConsecutive)}
                {' · '}
                {t('row.channelRejectContinueText')} {channelRejectContinueValue().text}
              </span>
            )
            : null}
        </span>
      </label>
    </div>
  )

  /**
   * ISSUE #213: redact past reasoning from the request.
   *
   * Its own group rather than a row inside the channel-reject block, because the
   * two answer different failures: that switch RESENDS after a refusal, this one
   * removes the text that gets scanned in the first place. Grouping them would
   * imply they are alternatives of one feature.
   */
  const dropAllThinkingPreference = (
    <div className="dsm-workbuddy-prefs">
      <span className="dsm-workbuddy-pref-hint">{t('row.dropAllThinkingLead')}</span>
      <label
        className="dsm-workbuddy-pref dsm-workbuddy-upstream-pref"
        title={t('row.dropAllThinkingHint')}
      >
        {/* Only its own class, NOT `dsm-workbuddy-upstream-check`: that class is
            the contract the upstream-switch suite reads to enumerate "switches
            that need a reload", and this one takes effect on the next turn. */}
        <input
          type="checkbox"
          className="dsm-workbuddy-drop-thinking-check"
          checked={dropAllThinkingValue()}
          disabled={!canWrite || saving || poolBusy || dropAllThinkingBusy}
          onChange={(event: { target: { checked: boolean } }) => {
            void toggleUpstreamSwitch('dropAllThinking', event.target.checked)
          }}
        />
        <span className="dsm-workbuddy-pref-copy">
          <span className="dsm-workbuddy-pref-label">{t('row.dropAllThinkingLabel')}</span>
          <span className="dsm-workbuddy-pref-hint">{t('row.dropAllThinkingHint')}</span>
        </span>
      </label>
    </div>
  )

  const creditPreferences = (
    <div className="dsm-workbuddy-prefs">
      {/* Each of the three groups gets a LEAD LINE, and the reason is
          structural: only the upstream group had one, so the panel read as
          "a paragraph, a card, then three lists" with the middle list
          explaining itself and the other two not. The leads are not decoration —
          each states the ONE thing a user needs before touching the controls
          under it (what these change / that they need a reload / that this one
          spends a request). */}
      <span className="dsm-workbuddy-pref-hint">{t('row.modelToolsHint')}</span>
      {cliBridgePreference}
      {webSearchPreference}
      {/* The picker row is a property of the switch above it, like the seat
          row is a property of the credits switch: hidden while the route is
          off, where it would configure nothing. */}
      {cliBridgeSwitchedOn() ? cliBridgePickers : null}
      {imageToolPreference}
      {/* The image-model picker is a property of the image switch ABOVE it, so
          it renders immediately after that switch — not down with the video
          pin row. Rendering it beside the VIDEO pin made the image picker read
          as part of the video group (reported after 5.22.0: "怎么跑到视频的选项
          了"), because the two neighbours were the video switch and the video
          pins. The pairing is the explanation: each switch owns the picker that
          configures it, image first, video second. */}
      {imageModelPreference}
      {videoToolPreference}
      {/* Same rule as the image picker above: the pin row is a property of ITS
          switch, so it is hidden while that switch is off and sits directly
          under it. */}
      {videoModelPreference}
      {mediaModelsPreference}
      <label
        className="dsm-workbuddy-pref"
        title={t('row.autoPaidFallbackHint')}
      >
        <input
          type="checkbox"
          className="dsm-workbuddy-auto-paid-fallback-check"
          checked={activeRegionOn ? autoPaidFallbackOn(activeRegion) : false}
          disabled={!activeRegionOn || togglingAutoPaidFallback === activeRegion || !canWrite || saving || poolBusy}
          onChange={(event: { target: { checked: boolean } }) => {
            void toggleAutoPaidFallback(activeRegion, event.target.checked)
          }}
        />
        <span className="dsm-workbuddy-pref-copy">
          <span className="dsm-workbuddy-pref-label">{t('row.autoPaidFallback')}</span>
          <span className="dsm-workbuddy-pref-hint">{t('row.autoPaidFallbackHintInline')}</span>
        </span>
      </label>
      <label
        className="dsm-workbuddy-pref"
        title={t('row.compactComposerHint')}
      >
        <input
          type="checkbox"
          className="dsm-workbuddy-compact-composer-check"
          checked={activeRegionOn ? compactComposerOn(activeRegion) : false}
          disabled={!activeRegionOn || togglingCompactComposer === activeRegion || !canWrite || saving || poolBusy}
          onChange={(event: { target: { checked: boolean } }) => {
            void toggleCompactComposer(activeRegion, event.target.checked)
          }}
        />
        <span className="dsm-workbuddy-pref-copy">
          <span className="dsm-workbuddy-pref-label">{t('row.compactComposer')}</span>
          <span className="dsm-workbuddy-pref-hint">{t('row.compactComposerHintInline')}</span>
        </span>
      </label>
      <label
        className="dsm-workbuddy-pref"
        title={activeRegion === 'cn' ? t('row.showCreditsCnHint') : t('row.showCreditsGlobalHint')}
      >
        <input
          type="checkbox"
          className="dsm-workbuddy-pref-check"
          /* Same two rules as the first draft — the flag is forced OFF for a
             region that is off, and every writer of that region slot is
             serialized — kept HERE because this row owns the write. */
          checked={activeRegionOn ? creditsShownOn(activeRegion) : false}
          disabled={!activeRegionOn || togglingCredits === activeRegion || !canWrite || saving || poolBusy}
          onChange={(event: { target: { checked: boolean } }) => {
            void toggleCredits(activeRegion, event.target.checked)
          }}
        />
        <span className="dsm-workbuddy-pref-copy">
          <span className="dsm-workbuddy-pref-label">
            {activeRegion === 'cn' ? t('row.showCreditsCn') : t('row.showCreditsGlobal')}
          </span>
          <span className="dsm-workbuddy-pref-hint">{t('row.showCreditsHintInline')}</span>
        </span>
      </label>
      <label
        className="dsm-workbuddy-pref"
        title={t('row.showNewModelsHint')}
      >
        {/* A DISTINCT class, not `dsm-workbuddy-pref-check`: the credit-switch
            suite uses that class as its "the one per-region credit switch"
            selector, so a second element carrying it would make every
            single-checkbox selector in that suite resolve wrongly. Same rule
            the CLI bridge switch follows (see its own comment). */}
        <input
          type="checkbox"
          className="dsm-workbuddy-new-models-check"
          checked={activeRegionOn ? newModelsShownOn(activeRegion) : false}
          disabled={!activeRegionOn || togglingNewModels === activeRegion || !canWrite || saving || poolBusy}
          onChange={(event: { target: { checked: boolean } }) => {
            void toggleNewModels(activeRegion, event.target.checked)
          }}
        />
        <span className="dsm-workbuddy-pref-copy">
          <span className="dsm-workbuddy-pref-label">{t('row.showNewModels')}</span>
          <span className="dsm-workbuddy-pref-hint">{t('row.showNewModelsHintInline')}</span>
        </span>
      </label>
      {/* Indented to the checkbox's LABEL (15px box + 10px row gap), not to the
          card edge: the picker is a property of the switch above it, and an
          unindented row would read as a third, unrelated setting. */}
      <label
        className="dsm-workbuddy-pref dsm-workbuddy-pref-indent"
        title={t('row.creditPositionHint')}
      >
        <span className="dsm-workbuddy-pref-copy">
          <span className="dsm-workbuddy-pref-lead">
            <span className="dsm-workbuddy-pref-label">{t('row.creditPositionLabel')}</span>
            {creditPositionPicker}
          </span>
          <span className="dsm-workbuddy-pref-hint">
            {activeRegionOn ? creditPositionCaption : creditPositionDisabledCaption}
          </span>
        </span>
      </label>
    </div>
  )

  /**
   * The page header: the sidebar panel's own page, and the Settings section.
   *
   * Both are "a page about WorkBuddy" rather than a row in someone else's list,
   * so both say what this is in one line. They differ in exactly one control:
   * the sidebar page needs a way back to the conversation, while the Settings
   * section is inside a dialog the shell closes for you — a back arrow there
   * would point at a place the reader did not come from.
   */
  const pageHead = pageSurface || settingsSurface ? (
    <div className={settingsSurface ? 'dsm-workbuddy-page-head dsm-workbuddy-settings-head' : 'dsm-workbuddy-page-head'}>
      {pageSurface && backToConversation !== undefined
        ? (
            <button type="button" className="dsm-workbuddy-page-back" onClick={backToConversation}>
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path d="M10 3.5 5.5 8l4.5 4.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              <span>{t('nav.back')}</span>
            </button>
          )
        : null}
      <PluginIcon className="dsm-workbuddy-page-icon" />
      <span className="dsm-workbuddy-page-title">{title}</span>
      <span className="dsm-workbuddy-page-desc">{t('row.desc')}</span>
    </div>
  ) : null

  const cardBody = (
    <CardBodyBoundary t={t}>
      <div className="dsm-workbuddy-usage">
              <div className="dsm-workbuddy-tabs" role="tablist" aria-label={title}>
                {WORKBUDDY_REGIONS.map(region => {
                  const regionStatus = statusByRegion[region]
                  const regionOnState = regionOn(region)
                  return (
                    <div key={region} className="dsm-workbuddy-tab-cell">
                      <button
                        type="button"
                        role="tab"
                        aria-selected={region === activeRegion}
                        className={`dsm-workbuddy-tab${region === activeRegion ? ' dsm-workbuddy-tab-active' : ''}${regionOnState ? '' : ' dsm-workbuddy-tab-off'}`}
                        onClick={() => { setActiveRegion(region); setAccountError(undefined) }}
                      >
                        {regionStatus === undefined
                          ? null
                          : <span aria-hidden="true" className="dsm-workbuddy-tab-dot" style={dotStyle(regionStatus.status)} />}
                        {region === 'cn' ? t('row.tabCn') : t('row.tabGlobal')}
                      </button>
                      <label className="dsm-workbuddy-tab-switch" title={t('row.tabSwitchHint')}>
                        <input
                          type="checkbox"
                          checked={regionOnState}
                          /* Serialized with the two SAVE writers. All three
                             write the SAME region slot, and the Host's
                             `__save` merges PER REGION (`{ ...current,
                             ...incoming }`), so a toggle carrying a stale
                             snapshot can roll back a concurrent save — and vice
                             versa. Gating only two of the three left exactly
                             that window open. */
                          disabled={togglingRegion === region || !canWrite || saving || poolBusy}
                          aria-label={t('row.tabSwitchAria', { region: region === 'cn' ? t('row.tabCn') : t('row.tabGlobal') })}
                          onChange={(event) => { void toggleRegion(region, event.target.checked) }}
                        />
                      </label>
                    </div>
                  )
                })}
              </div>
              {/* What the two cells above ARE, stated once, directly under them.
                  It used to sit inside the accounts panel — below the section
                  tabs — where it read as a caption for 「账号 / 模型 / 能力」,
                  the row that is not what it describes. A description of the
                  region pair belongs against the region pair; and because it
                  now lives outside every panel it stays readable from all six
                  sections instead of disappearing with the first one. */}
              <p className="dsm-workbuddy-models-summary dsm-workbuddy-tab-hint">{t('row.tabHint')}</p>
              {/* THE CARD'S SECTIONS. Above them, the region pair is the
                  SCOPE (which provider's data this whole panel is about) and
                  scrolls with the content like any other header row.
                  「统计」(ledger) 是新增的第五个分栏（其后还有「SDK」共六个）：它只读 Host
                  每日写下的积分快照（不访问上游、不写盘），所以和「诊断」一样放在编辑类分栏之后。 */}
              {accountWorkspaceOpened
                ? <div className="dsm-workbuddy-panels" role="tablist" aria-label={t('row.panelAria')}>
                    <button
                      type="button"
                      role="tab"
                      id="dsm-workbuddy-tab-accounts"
                      aria-controls="dsm-workbuddy-panel-accounts"
                      aria-selected={activePanel === 'accounts'}
                      className={`dsm-workbuddy-panel-tab${activePanel === 'accounts' ? ' dsm-workbuddy-panel-tab-active' : ''}`}
                      onClick={() => { setPanel('accounts') }}
                    >
                      {t('row.panelAccounts')}
                    </button>
                    <button
                      type="button"
                      role="tab"
                      id="dsm-workbuddy-tab-models"
                      aria-controls="dsm-workbuddy-panel-models"
                      aria-selected={activePanel === 'models'}
                      className={`dsm-workbuddy-panel-tab${activePanel === 'models' ? ' dsm-workbuddy-panel-tab-active' : ''}`}
                      disabled={!signedIn}
                      onClick={() => { setPanel('models') }}
                    >
                      {t('row.panelModels')}
                    </button>
                    <button
                      type="button"
                      role="tab"
                      id="dsm-workbuddy-tab-capabilities"
                      aria-controls="dsm-workbuddy-panel-capabilities"
                      aria-selected={activePanel === 'capabilities'}
                      className={`dsm-workbuddy-panel-tab${activePanel === 'capabilities' ? ' dsm-workbuddy-panel-tab-active' : ''}`}
                      onClick={() => { setPanel('capabilities') }}
                    >
                      {t('row.panelCapabilities')}
                    </button>
                    <button
                      type="button"
                      role="tab"
                      id="dsm-workbuddy-tab-diag"
                      aria-controls="dsm-workbuddy-panel-diag"
                      aria-selected={activePanel === 'diag'}
                      className={`dsm-workbuddy-panel-tab${activePanel === 'diag' ? ' dsm-workbuddy-panel-tab-active' : ''}`}
                      disabled={!signedIn}
                      onClick={() => { setPanel('diag') }}
                    >
                      {t('row.panelDiag')}
                    </button>
                    {/* 「统计」是只读的积分账本视图，和诊断一样不含任何开关 ——
                        它只回答「赚了多少、花了多少、余额多少」，不改动任何设置。 */}
                    <button
                      type="button"
                      role="tab"
                      id="dsm-workbuddy-tab-ledger"
                      aria-controls="dsm-workbuddy-panel-ledger"
                      aria-selected={activePanel === 'ledger'}
                      className={`dsm-workbuddy-panel-tab${activePanel === 'ledger' ? ' dsm-workbuddy-panel-tab-active' : ''}`}
                      disabled={!signedIn}
                      onClick={() => { setPanel('ledger') }}
                    >
                      {t('row.panelLedger')}
                    </button>
                    {/* 「SDK」 sits with the other sections rather than inside
                        Diagnostics: this is the page a user opens to CONFIRM
                        something works (and to copy a value), which is the one
                        thing the read-only Diagnostics tab must not become. */}
                    <button
                      type="button"
                      role="tab"
                      id="dsm-workbuddy-tab-sdk"
                      aria-controls="dsm-workbuddy-panel-sdk"
                      aria-selected={activePanel === 'sdk'}
                      className={`dsm-workbuddy-panel-tab${activePanel === 'sdk' ? ' dsm-workbuddy-panel-tab-active' : ''}`}
                      disabled={!signedIn}
                      onClick={() => { setPanel('sdk') }}
                    >
                      {t('row.panelSdk')}
                    </button>
                  </div>
                : null}

              {/* ACCOUNTS — the default section: the account pool, the two
                  credit switches, and every notice about the credential, all at
                  the top instead of three screens down a single column. */}
              <div
                className="dsm-workbuddy-panel"
                role={accountWorkspaceOpened ? 'tabpanel' : undefined}
                id="dsm-workbuddy-panel-accounts"
                aria-labelledby={accountWorkspaceOpened ? 'dsm-workbuddy-tab-accounts' : undefined}
                /* The first empty signed-out screen has no tabs, so it must not
                   claim to be a tabpanel or hide content behind an unreachable
                   selection. Once the workspace opens, this panel participates
                   in the same accessible relationship as the other sections. */
                hidden={accountWorkspaceOpened && activePanel !== 'accounts'}
              >
              {!activeRegionOn
                ? <p className="dsm-workbuddy-tab-off-notice">{t('row.tabOffNotice')}</p>
                : null}
              {/* The credit/CLI/image preferences are NOT here any more: they
                  moved to their own 「能力」 section, which is where a control
                  that authorizes spending (or registers a tool) belongs. This
                  panel is about WHICH account serves the tab; those switches are
                  about WHAT the plugin may do with it, and every one of them is
                  expected to grow sub-options that had no room in a flat list
                  competing with the account table. */}
              {/* The signed-in status card is GONE: the account name and the
                  token expiry were both information the rest of the card already
                  carries, and this line was actively the wrong place for it.
                  With a pool, several accounts are signed in at once, so naming
                  one was never the whole truth; the pool block names the account
                  actually serving and its table lists every account with its
                  state. The token auto-renews, so its expiry is nothing the user
                  can act on — and when the credential genuinely breaks, the
                  dedicated panels below say so with a remedy.

                  What remains here is only text the user must ACT on: the
                  re-login hint for a failed region, and the orphaned-choice
                  notice. A region's health at a glance is still on its tab dot. */}
              {/* A gate refusal (issue #261) must NOT show "sign back in":
                  re-authenticating WorkBuddy cannot change the Host header the
                  Host refused. The dedicated gate block below says what to do. */}
              {gateRefused !== undefined
                ? null
                : status.status === 'error'
                  || (status.status === 'signed-in' && status.creditsError !== undefined)
                  // A refusal gets its own, specific advice in the panel below;
                  // the generic "sign in again" would contradict it.
                  ? status.status === 'signed-in' && status.credentialRejected === true
                    ? null
                    : <p className="dsm-workbuddy-usage-hint">{t('row.reloginHint')}</p>
                  : null}
              {/* The ACCOUNT-level failures: a rescan whose hides could not be
                  lifted, and an account switch that was refused. This state was
                  already written by both paths but never rendered, so a refused
                  write and a stuck-vault re-scan both read as clicks that did
                  nothing. Rendered here, once, above the panels it explains —
                  both call sites are on this card, and neither owns a status
                  area of its own. */}
              {accountError === undefined
                ? null
                : <p className="dsm-workbuddy-account-error" role="alert">{accountError}</p>}
              {selectionLost
                ? <div className="dsm-workbuddy-usage-hint">
                    <p>{t('row.selectionLostHint')}</p>
                    {selectionLostAccounts.length === 0
                      ? null
                      : <label className="dsm-workbuddy-selection-lost-picker">
                          <span>{t('row.selectionLostChoose')}</span>
                          <select
                            className="dsm-workbuddy-credit-position"
                            aria-label={t('row.selectionLostChoose')}
                            value=""
                            disabled={switchingAccount || !canWrite}
                            onChange={(event: { currentTarget: { value: string } }) => {
                              const next = event.currentTarget.value
                              if (next !== '') void switchAccount(next)
                            }}
                          >
                            <option value="" disabled>{t('row.selectionLostPlaceholder')}</option>
                            {selectionLostAccounts.map(account => (
                              <option key={account.id} value={account.id}>
                                {accountLabelOf(account.id, account.accountName)}
                              </option>
                            ))}
                          </select>
                        </label>}
                  </div>
                : null}
              {/* Issue #199: shown INSTEAD of blaming the account list. When
                  the vault is unreadable, "the saved account is gone" is not
                  just unhelpful — it is false; the accounts are on disk, this
                  process just may not read the folder. The raw error names the
                  failing operation so a paste into an issue is usable. */}
              {vaultUnreadable !== undefined
                ? <p className="dsm-workbuddy-account-error" role="alert">
                    {t('row.vaultUnreadableHint', { message: vaultUnreadable })}
                  </p>
                : null}
              {status.status === 'signed-in'
                ? <>
                    {credentialRefusedBlock}
                    {status.creditsError === undefined ? null
                      : <p className="dsm-workbuddy-usage-error">{t('row.creditsError', { message: status.creditsError })}</p>}
                    {/* Credits about to lapse, for the account this region is
                        USING (issue #263). `status.credits` is the SELECTED
                        account's billing answer, NOT a region total, so the
                        banner names it — an unlabelled figure sitting above a
                        table of several accounts would be read as the pool's.

                        The pool table already warns per member row
                        (`row.poolCreditSoon`), but an account outside the pool
                        has no row there, and the pool can be off entirely, so
                        this is the one place the fact is guaranteed to appear.

                        Keyed off an AMOUNT only (issues #263, #346). A bare
                        deadline never triggers it: the nearest deadlines span
                        ALL packages, so they can be present while nothing is
                        lapsing, and a banner built from one would announce a
                        loss that costs the user nothing. The amount is the sum
                        of one-off expiries and monthly resets — the same
                        figure the pool's rows print and the same one the
                        ranking acts on.
                        This is also the only place a DATE is printed: per-row
                        warnings stay amount-only by the 5.20.22 decision, and
                        here it appears once instead of on every row. */}
                    {lapse === undefined
                      ? null
                      : <p className="dsm-workbuddy-expiry" role="status">
                          <strong>
                            {t('row.creditExpirySoon', {
                              accountName: accountLabelOf(status.accountId, status.accountName),
                              count: formatNumber(lapse.amount),
                            })}
                          </strong>
                          {lapse.earliestMs === undefined
                            ? null
                            : <span className="dsm-workbuddy-expiry-detail">
                                {t('row.creditExpiryEarliest', { time: formatDate(lapse.earliestMs) })}
                              </span>}
                        </p>}
                    {status.refreshError === undefined ? null
                      : <p className="dsm-workbuddy-usage-error" role="alert">{t('row.requestFailedHint', { message: status.refreshError })}</p>}
                    {/* ISSUE #320: what THIS region's turns have cost. Users
                        asked to see the spend per turn instead of only the
                        account's running balance, which moves for reasons the
                        card cannot attribute (other devices, check-ins).
                        Rendered only when the Host reports it, so an older Host
                        shows an unmodified card. A turn the upstream did not
                        price is COUNTED separately rather than folded into the
                        average — a total that silently skipped them would look
                        exact and be wrong. */}
                    {status.turnCredits === undefined
                      || (status.turnCredits.turns === 0 && status.turnCredits.unknownTurns === 0)
                      ? null
                      : <p className="dsm-workbuddy-turn-credits" role="status">
                          {/* HIDDEN only when there is genuinely nothing to say.
                              Review caught the first version hiding this whole
                              row whenever `turns === 0` — which is exactly the
                              case `unknownTurns` exists for: a region where the
                              upstream never prices a turn. The user then saw no
                              row at all and concluded the feature did not exist,
                              instead of learning that N turns went unpriced. */}
                          {status.turnCredits.turns === 0
                            ? null
                            : t('row.turnCredits', {
                                total: formatSpent(status.turnCredits.total),
                                turns: status.turnCredits.turns,
                              })}
                          {/* NOT "本轮". `last` is the most recent turn that WAS
                              priced, so after an unpriced turn it is older than
                              the current one — saying "this turn" would be a
                              factual error about money. Review caught this. */}
                          {status.turnCredits.last === undefined
                            ? null
                            : <span className="dsm-workbuddy-turn-credits-last">
                                {t('row.turnCreditsLast', { last: formatSpent(status.turnCredits.last) })}
                              </span>}
                          {status.turnCredits.unknownTurns === 0
                            ? null
                            : <span className="dsm-workbuddy-turn-credits-unknown">
                                {t('row.turnCreditsUnknown', { count: formatNumber(status.turnCredits.unknownTurns) })}
                              </span>}
                        </p>}
                  </>
                : null}
              {/* Account choices read the resolved account flow and therefore
                  remain signed-in-only. The management pool below has the wider
                  lifecycle: a signed-out roster is still deletable, and its
                  cached shell stays mounted after the final row disappears. */}
              {managementPool === undefined
                ? signedIn
                  ? <>
                      <AccountChoices key={`${activeRegion}|${accountAliasKey}`} region={activeRegion} t={t} />
                      <AutoReviewAccountPicker
                        region={activeRegion}
                        t={t}
                        accounts={status.accounts}
                        hostValue={status.autoReviewAccountId}
                        {...settingsScope === undefined ? {} : { settingsScope }}
                        onChanged={() => { void refreshUsage(activeRegion) }}
                      />
                    </>
                  : null
                : (
                    <AccountPool
                      t={t}
                      region={activeRegion}
                      pool={managementPool}
                      {...signedIn
                        ? { sessionAccount: <>
                            <AccountChoices key={`${activeRegion}|${accountAliasKey}`} region={activeRegion} t={t} />
                            <AutoReviewAccountPicker
                              region={activeRegion}
                              t={t}
                              accounts={status.accounts}
                              hostValue={status.autoReviewAccountId}
                              {...managementSettingsScope === undefined ? {} : { settingsScope: managementSettingsScope }}
                              onChanged={() => { void refreshUsage(activeRegion) }}
                            />
                          </> }
                        : {}}
                      {...managementOnly ? { managementOnly: true } : {}}
                      {...managementSettingsScope === undefined ? {} : { settingsScope: managementSettingsScope }}
                      // Account DISCOVERY lives with the pool now: the pool's
                      // member table is where accounts are chosen, so re-reading
                      // the local sign-ins belongs beside it rather than in the
                      // card's status header — one place to manage accounts.
                      onRescan={() => { void rescanAccounts() }}
                      rescanning={busy}
                      // Manual account selection lives here too, and ONLY while
                      // the pool is OFF. With the pool off nothing else can pick
                      // the serving account — the ranking is out of the picture —
                      // so removing this from the card header without putting it
                      // here left the user with no way to choose at all. With the
                      // pool ON it is deliberately not rendered: the ranking
                      // decides the serving account, so a picker would be a
                      // control that changes nothing.
                      onSelectAccount={(accountId) => { void switchAccount(accountId) }}
                      selectingAccount={switchingAccount}
                      accountTools={accountTools}
                      siblingBusy={saving || togglingRegion !== undefined}
                      onBusyChange={setPoolBusy}
                      // Returns the promise so the pool section can AWAIT the
                      // display refresh that follows a verified write (A-8).
                      //
                      // The draft is NO LONGER held until this resolves (5.8.0,
                      // issue #131): it is discarded the moment the write
                      // verifies, because the re-read is a network round trip and
                      // "saving…" stayed on over settings that had already
                      // landed. So the boolean below drives the STALE NOTICE, not
                      // a draft decision — `refreshUsage` reports a failed fetch
                      // by RESOLVING (undefined) rather than throwing, so `true`
                      // here means "the snapshot was actually applied" and
                      // `false` means "stored, display not refreshed"; `false`
                      // renders `row.poolSavedStaleRefresh` and must not be
                      // reported as a save failure.
                      onSaved={async () => (await refreshUsage(activeRegion)) !== undefined}
                      // Hands the PROMISE back, not a fire-and-forget call: the
                      // pool keeps its row veil up until the fresh snapshot has
                      // landed (see the `onRefresh` prop note in AccountPool).
                      // `refreshUsage` signals failure by RESOLVING undefined,
                      // so translate it to the explicit boolean outcome the pool
                      // needs to distinguish a failed display refresh from the
                      // removal write that already committed.
                      onRefresh={async () => (await refreshUsage(activeRegion)) !== undefined}
                      // 设备头设置（「虚拟值 / 真实值」+ 每账号齿轮）。三件一起
                      // 只在 Host 真的回了设置时才传：一个没有这条路由的 Host
                      // 不该出现一个点不动的开关。
                      {...deviceSettings === undefined ? {} : {
                        deviceMode: deviceSettings.mode,
                        deviceProfiles: deviceSettings.accounts,
                        // 派生值随每次响应刷新：切档/保存后弹窗里显示的那一对必须
                        // 与下一条请求真正发出的一致，不能停在打开页面时那份快照。
                        ...deviceSettings.derived === undefined ? {} : { deviceDerived: deviceSettings.derived },
                        onDeviceModeChange: changeDeviceMode,
                        onSaveDeviceProfile: saveDeviceProfile,
                        // Host 判定的「真实值」可用性：界面不猜平台（mac 上 SDK 能发现、
                        // probe 也答 ready，坏的是取 token 那一环，光看平台名判断不出装没装）。
                        ...deviceSettings.realTier === undefined ? {} : { realTier: deviceSettings.realTier },
                      }}
                    />
                  )}
              </div>

              {accountWorkspaceOpened
                ? <div
                  className="dsm-workbuddy-panel"
                  role={accountWorkspaceOpened ? 'tabpanel' : undefined}
                  id="dsm-workbuddy-panel-models"
                  aria-labelledby={accountWorkspaceOpened ? 'dsm-workbuddy-tab-models' : undefined}
                  hidden={!signedIn || activePanel !== 'models'}
                >
                  {signedIn
                    ? <>
                    <section className="dsm-workbuddy-models" aria-label={t('row.modelsTitle')}>
                      {/* The model list no longer folds. It used to be a native
                          <details>: a header that toggled on click, with a
                          chevron and a "click to collapse" hint. The list is what
                          users came for, so collapsing it only ever hid the thing
                          they wanted — and it made this section the only one on
                          the card with a click-to-hide header, which reads as a
                          different kind of section rather than the same one. */}
                      <div className="dsm-workbuddy-models-fold">
                        <div className="dsm-workbuddy-models-head">
                          {/* NO "已启用 N 个" LINE UNDER THE TITLE (removed on
                              request). It restated a count the list itself makes
                              obvious — every row you can see is a row, and the
                              enabled ones are the unticked ones — so it was a
                              second line of chrome above the content. The count
                              is still readable from the rows, and the dirty
                              marker beside the title is untouched. */}
                          <div>
                            <div className="dsm-workbuddy-models-title-row">
                              <h3 className="dsm-workbuddy-models-title">
                                {t('row.modelsTitle')}
                                {dirty
                                  ? <span className="dsm-workbuddy-models-dirty">{t('row.modelsDirty')}</span>
                                  : null}
                              </h3>
                            </div>
                            {/* #371: say out loud that an empty selection is a
                                saved default, not "no models at all". */}
                            <p className="dsm-workbuddy-models-empty-hint">{t('row.modelsEmptyHint')}</p>
                          </div>
                          <div className="dsm-workbuddy-models-head-actions">
                            <button
                              type="button"
                              className="dsm-btn dsm-btn-outline"
                              disabled={busy}
                              onClick={() => { void refreshModels() }}
                            >
                              {busy ? t('row.modelsRefreshing') : t('row.modelsRefresh')}
                            </button>
                            {/* ONE sweep over the ENABLED models (the
                                "all models" variant was removed on request: it
                                spent credits on rows the user had deliberately
                                not enabled, and the same information is
                                reachable by enabling a model first). It stays
                                ONE model per request — the route refuses more,
                                and that cap is what keeps a sweep from being an
                                unaccounted spend — so the loop lives here rather
                                than in the Host. */}
                            <button
                              type="button"
                              className="dsm-btn dsm-btn-outline dsm-workbuddy-models-sweep"
                              disabled={busy || sweeping !== undefined || activeEnabledIds.size === 0}
                              title={t('row.modelsTestEnabledHint')}
                              onClick={sweepEnabledModels}
                            >
                              {sweeping === undefined
                                ? t('row.modelsTestEnabled')
                                : t('row.modelsTesting', { done: sweeping.done, total: sweeping.total })}
                            </button>
                            {/* Speed sweep (issue #92). A separate button from the
                                two above because it answers a different question
                                and costs a different amount: the availability
                                probes send 25k input tokens each, while a speed
                                run sends ~35 and asks for 256 back, so this is
                                roughly 30x cheaper per model yet still three real
                                requests. Keeping it separate means the cost hint
                                on each button stays true. */}
                            <button
                              type="button"
                              className="dsm-btn dsm-btn-outline dsm-workbuddy-models-sweep"
                              disabled={busy || tpsSweeping !== undefined || tpsBusy
                                || activeEnabledIds.size === 0}
                              title={t('row.tpsSweepEnabledHint')}
                              onClick={sweepTpsEnabledModels}
                            >
                              {tpsSweeping === undefined
                                ? t('row.tpsSweepEnabled')
                                : t('row.tpsTesting', { done: tpsSweeping.done, total: tpsSweeping.total })}
                            </button>
                            {/* THE PRICE REFRESH (the derivative of the button on
                                the left). Separate control rather than a variant
                                of it, because the two make different promises:
                                "Refresh from WorkBuddy" replaces the draft with a
                                fresh roster and may add or withdraw rows, while
                                this one only re-reads the prices of the rows
                                already saved — so it is safe to leave on a timer
                                and safe to press mid-edit. Free: one read-only
                                GET, no chat request, no credits. */}
                            <button
                              type="button"
                              className="dsm-btn dsm-btn-outline"
                              disabled={multiplierBusy}
                              title={t('row.multiplierRefreshHint')}
                              onClick={() => { void refreshMultipliers() }}
                            >
                              {multiplierBusy ? t('row.multiplierRefreshing') : t('row.multiplierRefresh')}
                            </button>
                          </div>
                        </div>
                      {/* THE SCHEDULE, under the buttons.
                          A switch and an interval rather than a single toggle:
                          "keep my prices current" is one decision, but how often
                          is a second one that depends on how long this harness
                          stays up — and it decides upstream request volume, so it
                          is a closed set the card cannot widen by hand. */}
                      <div className="dsm-workbuddy-multiplier-schedule">
                        <div className="dsm-workbuddy-pool-switchrow">
                          <label className="sw">
                            <input
                              type="checkbox"
                              checked={autoRefreshMultipliers}
                              disabled={!canWrite || multiplierBusy}
                              onChange={(event: { currentTarget: { checked: boolean } }) => {
                                // Capture synchronously: React nulls
                                // `currentTarget` before a queued updater runs.
                                const next = event.currentTarget.checked
                                void changeMultiplierRefresh(activeRegion, { autoRefreshMultipliers: next })
                              }}
                            />
                            <span className="sw-track" />
                          </label>
                          <b className="dsm-workbuddy-pool-modebar-label">{t('row.multiplierRefreshLabel')}</b>
                          {autoRefreshMultipliers
                            ? (
                                <label className="dsm-workbuddy-multiplier-interval">
                                  <span>{t('row.multiplierRefreshEvery')}</span>
                                  <select
                                    className="dsm-workbuddy-credit-position"
                                    value={String(multiplierRefreshHoursValue)}
                                    disabled={!canWrite || multiplierBusy}
                                    aria-label={t('row.multiplierRefreshIntervalAria')}
                                    onChange={(event: { currentTarget: { value: string } }) => {
                                      const next = Number(event.currentTarget.value)
                                      if (!WORKBUDDY_MULTIPLIER_REFRESH_HOURS.includes(next)) return
                                      void changeMultiplierRefresh(activeRegion, { multiplierRefreshHours: next })
                                    }}
                                  >
                                    {WORKBUDDY_MULTIPLIER_REFRESH_HOURS.map(hours => (
                                      <option key={hours} value={String(hours)}>
                                        {t('row.multiplierRefreshHours', { count: hours })}
                                      </option>
                                    ))}
                                  </select>
                                </label>
                              )
                            : null}
                        </div>
                        <p className="dsm-workbuddy-pool-note">{t('row.multiplierRefreshNote')}</p>
                        {/* The last run, and ONLY when there is one to report.
                            Four states, worded differently on purpose: never run
                            shows nothing, a 429 names the time it will retry,
                            an unsigned region says so without claiming a
                            failure, a failure shows why, and a run shows when
                            plus how many rows moved. */}
                        {multiplierStatusLine === undefined ? null
                          : (
                              <p
                                className={multiplierStatusLine.tone === 'bad'
                                  ? 'dsm-workbuddy-multiplier-status dsm-workbuddy-multiplier-status-bad'
                                  : multiplierStatusLine.tone === 'warn'
                                    ? 'dsm-workbuddy-multiplier-status dsm-workbuddy-multiplier-status-warn'
                                    : 'dsm-workbuddy-multiplier-status'}
                                role={multiplierStatusLine.tone === 'bad' ? 'alert' : 'status'}
                              >
                                {multiplierStatusLine.text}
                              </p>
                            )}
                      </div>
                      {probeError === undefined ? null
                        : <p className="dsm-workbuddy-model-probe-result dsm-workbuddy-model-probe-result-bad" role="alert">
                            {t('row.probeError', { message: probeError })}
                          </p>}
                      {/* The sweep's tally, under the buttons. Absent until a
                          sweep runs, so the section does not grow a line that
                          says nothing. */}
                      {sweepSummary === undefined ? null
                        : <p className="dsm-workbuddy-models-sweep-summary" role="status">{sweepSummary}</p>}
                      {/* THE DIRECTORY IS A PARTIAL ANSWER (issue #288).
                          Without this notice a rate limit that made one product
                          document unreadable looked exactly like "the upstream
                          only offers this one model" — and the user could not
                          tell which of the two they were looking at. The
                          upstream's own words are quoted, because the recovery
                          time is stated in them and nowhere else. */}
                      {catalogDegraded === undefined ? null
                        : (
                          <div className="dsm-workbuddy-models-degraded" role="status">
                            <p className="dsm-workbuddy-models-degraded-line">
                              {t('row.catalogDegraded', {
                                missing: t(catalogDegraded.missing === 'cli'
                                  ? 'row.catalogSourceCli'
                                  : catalogDegraded.missing === 'legacy'
                                    ? 'row.catalogSourceLegacy'
                                    : 'row.catalogSourceApp'),
                                used: t(catalogDegraded.used === 'cli'
                                  ? 'row.catalogSourceCli'
                                  : catalogDegraded.used === 'legacy'
                                    ? 'row.catalogSourceLegacy'
                                    : 'row.catalogSourceApp'),
                                reason: catalogDegraded.reason,
                              })}
                            </p>
                            {catalogDegraded.resetAtMs === undefined ? null
                              : (
                                <p className="dsm-workbuddy-models-degraded-line">
                                  {t('row.catalogDegradedReset', { at: formatShortClock(catalogDegraded.resetAtMs) })}
                                </p>
                              )}
                            {carriedModelIds.length === 0 ? null
                              : (
                                <p className="dsm-workbuddy-models-degraded-line">
                                  {t('row.catalogDegradedCarried', { models: carriedModelNames.join('、') })}
                                </p>
                              )}
                          </div>
                        )}
                      <div className="dsm-workbuddy-model-list">
                        {visibleModels.map(model => (
                          <div className={`dsm-workbuddy-model${activeEnabledIds.has(model.id) ? '' : ' dsm-workbuddy-model-disabled'}`} key={model.id}>
                            {/* THREE LINES PER MODEL (requested) — the name,
                                its switches, and the facts/actions.
                                It was two: one line carrying the checkbox, the
                                name, both switches, the budget select and two
                                buttons, then a line of metadata. In the 564px
                                Settings column that first line wrapped onto a
                                second one anyway, so the row was already three
                                lines tall — just broken at an arbitrary point,
                                with the budget select sometimes starting a line
                                of its own. Making the break explicit means each
                                line is a UNIT a reader can scan: what the model
                                is, how it behaves, what it costs. */}
                            <div className="dsm-workbuddy-model-head">
                              <label className="dsm-workbuddy-model-enabled">
                                <input
                                  type="checkbox"
                                  checked={activeEnabledIds.has(model.id)}
                                  disabled={!canWrite || saving}
                                  onChange={() => { toggleModel(model.id) }}
                                />
                                <span className="dsm-workbuddy-model-copy">
                                  <span className="dsm-workbuddy-model-name">
                                    {model.name}
                                    {effectiveRate(model) === undefined ? null
                                      // The SAME token the picker shows: the label slot
                                      // appends `x0.00` to the model name (see
                                      // `adapter.ts`), and a card saying `(0.00x)` would
                                      // make one number look like two. The 7px gap above
                                      // already separates it from the name, so no dot.
                                      : <span className="dsm-workbuddy-model-name-rate">x{effectiveRate(model)!.toFixed(2)}</span>}
                                  </span>
                                  {/* The upstream's own promotion badge, when one
                                      holds for this model right now. It sits NEXT
                                      to the name rather than inside it: the name
                                      truncates with an ellipsis, and a badge
                                      inside it would be cut off with the text. */}
                                  {promoChip(model)}
                                  {/* The upstream's LIVE load level, drawn as an
                                      icon. It sits NEXT to the name for the same
                                      reason the promo badge does: the name
                                      truncates, and a marker inside it would be
                                      cut off with the text. A level that is not
                                      worth drawing (or was not measured) draws
                                      nothing at all. */}
                                  {busyIcon(busyLevels[model.id], uiLanguage())}
                                </span>
                              </label>
                              {/* LINE 1, RIGHT HALF — the model's own
                                  behaviour: what it accepts, what it thinks at,
                                  and how much of its window it may use. It used
                                  to be a line of its own (line 2), which pushed
                                  the row to THREE lines and left the whole right
                                  side of line 1 empty. Sharing line 1 with the
                                  name costs nothing: the name is the only thing
                                  that grows, and it already ellipsizes.
                                  The actions (test / speed) stay on LINE 2 with
                                  the facts, because they act on the model
                                  rather than configure it. */}
                              <div className="dsm-workbuddy-model-controls">
                              <label
                                className="dsm-workbuddy-model-image"
                                title={imageCheckboxHint(model, t)}
                              >
                                <input
                                  type="checkbox"
                                  checked={activeImageIds.has(model.id)}
                                  disabled={!canWrite || saving}
                                  onChange={() => { toggleImage(model.id) }}
                                />
                                <span>{t('row.modelImage')}</span>
                              </label>
                              <label
                                className={`dsm-workbuddy-model-off${offBlocked(model) ? ' dsm-workbuddy-model-off-blocked' : ''}`}
                                title={offBlocked(model) ? t('row.modelOffRefusedHint') : t('row.modelOffHint')}
                              >
                                <input
                                  type="checkbox"
                                  checked={activeOffIds.has(model.id)}
                                  disabled={!canWrite || saving || offBlocked(model)}
                                  onChange={() => { toggleOff(model.id) }}
                                />
                                <span>{t('row.modelOff')}</span>
                                {/* The tick can be a leftover from an older build,
                                    and this build will not send the level anyway —
                                    so say so instead of leaving a checkbox that
                                    looks saved but cannot take effect (issue #83). */}
                                {offBlocked(model) ? <span className="dsm-workbuddy-model-off-flag">{t('row.modelOffRefused')}</span> : null}
                              </label>
                              {/* ONE SELECT, NOT A ROW OF RADIOS (requested).
                                  It was three radios — 200K / 500K / native —
                                  wrapping to a second line on a narrow column
                                  and reading as three independent switches when
                                  they are one choice.

                                  THE CORRECTNESS RULE IS UNCHANGED (issue #215).
                                  The selected option is still computed from
                                  `effectiveContextBudget()` — the same function
                                  the backend's window is derived from — so the
                                  control cannot claim a cap the host did not
                                  take. Only the SHAPE changed: three clickable
                                  targets became one, and the tiers stay exactly
                                  the ones the model can actually use. */}
                              <select
                                className="dsm-workbuddy-context-budget"
                                aria-label={t('row.contextBudget')}
                                value={String(effectiveContextBudget(model.nativeContextWindow, activeContextBudgets[model.id]))}
                                disabled={!canWrite || saving}
                                onChange={event => {
                                  const picked = Number(event.target.value)
                                  // Native is stored as `undefined`, not as the
                                  // window's number: storing the number would
                                  // stop following the model if the upstream
                                  // raises its window, and would make "native"
                                  // indistinguishable from a cap that happens to
                                  // equal it.
                                  setContextBudget(model.id, picked === model.nativeContextWindow ? undefined : picked)
                                }}
                              >
                                {/* Tiers are gated on the model's REAL window so
                                    an option above it is never offered: a 192K
                                    model would otherwise show a 500K choice that
                                    silently lowers nothing. Same gates as the
                                    radios had. */}
                                {model.nativeContextWindow > 200_000
                                  ? <option value={200_000}>200K</option>
                                  : null}
                                {model.nativeContextWindow > 500_000
                                  ? <option value={500_000}>500K</option>
                                  : null}
                                <option value={model.nativeContextWindow}>
                                  {formatCapacity(model.nativeContextWindow, t('row.modelUnknown'))}
                                </option>
                              </select>
                              </div>
                            </div>
                              {/* LINE 2 — what the model IS (window, output
                                  ceiling, thinking tier) on the left, and what
                                  an operator can DO to it on the right. The
                                  buttons act on the model rather than configure
                                  it, so they belong beside its facts rather than
                                  beside its switches. */}
                              <div className="dsm-workbuddy-model-details">
                                <div className="dsm-workbuddy-model-meta">
                                  <span>{t('row.modelContext', { context: formatCapacity(model.nativeContextWindow, t('row.modelUnknown')) })}</span>
                                  <span>{t('row.modelOutput', { output: formatCapacity(model.maxTokens, t('row.modelUnknown')) })}</span>
                                  {/* Issue #179: the tier the model runs on when a
                                      caller names none, chosen per model.

                                      This REPLACES the read-only 「推理强度: low / high /
                                      max」 line. That line disclosed the vocabulary;
                                      the picker discloses the same list AND is the
                                      setting, so one control now answers both
                                      questions instead of two surfaces restating
                                      each other.

                                      The vocabularies genuinely differ across the
                                      roster (`low/high/max` on deepseek, `high/xhigh`
                                      on glm-5.2), so the options are this model's
                                      own tiers, named exactly as the upstream names
                                      them — the same words every other client shows.

                                      The first option names the tier the runtime
                                      will actually use with no saved choice, so
                                      the label can never disagree with what the
                                      adapter advertises. */}
                                  {(() => {
                                    const efforts = selectableEfforts(model.reasoning)
                                    if (efforts.length === 0) return null
                                    const saved = activeDefaultEfforts[model.id]
                                    const chosen = typeof saved === 'string' && efforts.includes(saved) ? saved : ''
                                    // Name the tier this model will actually run
                                    // on if the user picks the FIRST option — i.e.
                                    // with the saved choice cleared. Resolved with
                                    // an EMPTY map on purpose: passing the saved
                                    // picks would describe the user's own choice
                                    // instead of the option they are reading, so
                                    // the label would say "Default (low)" on the
                                    // very row where `low` is a separate option.
                                    //
                                    // `defaultEffortFor` is the single source of
                                    // that answer (upstream default > this model's
                                    // own MIDDLE tier), so the card can never
                                    // claim a tier the adapter does not advertise
                                    // — or, for a model whose upstream declares no
                                    // default, show a bare "Default" while the
                                    // adapter silently dispatches the middle tier.
                                    const follow = defaultEffortFor(model)
                                    const followLabel = follow !== undefined
                                      ? t('row.modelEffortFollowNamed', { effort: follow })
                                      : t('row.modelEffortFollow')
                                    return (
                                      <label
                                        className="dsm-workbuddy-model-effort"
                                        title={t('row.modelEffortHint')}
                                      >
                                        <span>{t('row.modelEffortLabel')}</span>
                                        <select
                                          className="dsm-workbuddy-model-effort-select"
                                          value={chosen}
                                          disabled={!canWrite || saving}
                                          aria-label={t('row.modelEffortAria', { model: model.name })}
                                          onChange={(event: { currentTarget: { value: string } }) => {
                                            setDefaultThinkingEffort(model.id, event.currentTarget.value)
                                          }}
                                        >
                                          <option value="">{followLabel}</option>
                                          {efforts.map(level => (
                                            <option key={level} value={level}>{level}</option>
                                          ))}
                                        </select>
                                      </label>
                                    )
                                  })()}
                                </div>
                                <div className="dsm-workbuddy-model-actions-buttons">
                                {/* Test button. Deliberately NOT gated on `canWrite`
                                    or `saving`: a probe writes no settings, so it
                                    works on a read-only card and while a save is
                                    in flight. It IS gated on being signed in,
                                    because without a credential the only possible
                                    answer is "rejected".

                                    It sends a REAL-VOLUME request (see
                                    DEFAULT_PROBE_INPUT_TOKENS in src/probe.ts), because
                                    the upstream's 6004 throttle fires on request
                                    size: a tiny probe would report "usable" while
                                    every real request in a long conversation is
                                    refused. That also means it costs real
                                    credits, so it is per-model and manual only —
                                    there is deliberately no batch button. */}
                                <button
                                  type="button"
                                  className="dsm-btn dsm-btn-outline dsm-workbuddy-model-probe"
                                  disabled={probing[model.id] === true || status.status !== 'signed-in'}
                                  title={t('row.probeHint')}
                                  onClick={() => { void probeModels([model.id]) }}
                                >
                                  {probing[model.id] === true ? t('row.probing') : t('row.probe')}
                                </button>
                                {/* Speed, beside availability (issue #92). Its own
                                    button because the two answers are about
                                    different things: a model can be perfectly
                                    available and half the speed of its
                                    neighbour at the same credit multiplier. */}
                                <button
                                  type="button"
                                  className="dsm-btn dsm-btn-outline dsm-workbuddy-model-probe"
                                  disabled={tpsProbing[model.id] === true || status.status !== 'signed-in'}
                                  title={t('row.tpsHint')}
                                  onClick={() => { void measureTpsFor([model.id]) }}
                                >
                                  {tpsProbing[model.id] === true ? t('row.tpsMeasuring') : t('row.tpsMeasure')}
                                </button>
                                </div>
                              </div>
                              {(() => {
                                const result = probes[activeRegion]?.[model.id]
                                return result === undefined ? null : <ProbeResultLine result={result} t={t} />
                              })()}
                              {/* Speed sits on its OWN line, below the
                                  availability verdict: the two are independent
                                  facts and merging them into one <p> would make
                                  a fast-but-unavailable model read as one
                                  combined state that does not exist. */}
                              {(() => {
                                const measured = tpsResults[model.id]
                                if (measured === undefined) return null
                                const view = tpsResultView(measured, t, tpsMeasuredAt[model.id])
                                return (
                                  <p
                                    className={`dsm-workbuddy-model-probe-result dsm-workbuddy-model-probe-result-${view.tone}`}
                                    role="status"
                                  >
                                    {view.text}
                                  </p>
                                )
                              })()}
                          </div>
                        ))}
                      </div>
                      <p className="dsm-workbuddy-model-capability-note">{t('row.modelCapabilityPending')}</p>
                      <div className="dsm-workbuddy-model-actions">
                        <a
                          className="dsm-workbuddy-usage-cheer"
                          href={WORKBUDDY_GITHUB_URL}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          {t('row.cheer')}
                          <span className="dsm-workbuddy-usage-cheer-star" aria-hidden="true">★</span>
                        </a>
                        {saveError === undefined ? null
                          : <span className="dsm-workbuddy-model-save-error">{t('row.saveError', { message: saveError })}</span>}
                        <div className="dsm-workbuddy-model-actions-buttons">
                          <button type="button" className="dsm-btn dsm-btn-outline" disabled={!dirty || saving || poolBusy || togglingRegion !== undefined} onClick={discardModels}>
                            {t('row.discard')}
                          </button>
                          {/* #371: an empty selection is a MEANINGFUL saved state —
                              `deriveCatalog` reads an empty set as "all models,
                              including new ones from upstream". The old
                              `size === 0` guard made it impossible to save your
                              way back to that default, trapping the picker in a
                              non-empty selection forever. */}
                          <button type="button" className="dsm-btn dsm-btn-primary" disabled={!dirty || saving || poolBusy || togglingRegion !== undefined} onClick={() => { void saveModels() }}>
                            {saving ? t('row.saving') : t('row.save')}
                          </button>
                        </div>
                      </div>
                      </div>
                    </section>
                    </>
                    : null}
              </div>
                : null}
              {/* CAPABILITIES — what the plugin is allowed to DO, as opposed to
                  which account it does it with. Three switches, no Save button:
                  each one commits on the click, which is exactly why they cannot
                  sit inside a section whose note promises 「点保存才生效」.

                  These are global permissions, not properties of a resolved
                  credential. In the compact never-opened signed-out state there
                  is no tab bar and the section stays directly visible; once the
                  workspace has tabs, it becomes an ordinary selectable panel. */}
              <div
                className="dsm-workbuddy-panel"
                role={accountWorkspaceOpened ? 'tabpanel' : undefined}
                id="dsm-workbuddy-panel-capabilities"
                aria-labelledby={accountWorkspaceOpened ? 'dsm-workbuddy-tab-capabilities' : undefined}
                hidden={accountWorkspaceOpened && activePanel !== 'capabilities'}
              >
                <p className="dsm-workbuddy-panel-note">{t('row.panelCapabilitiesHint')}</p>
                {/* The CN gateway override, first: it is the only control here
                    that a user reaches for when NOTHING works, and burying it
                    under four switches is how the reporter of issue #220 spent a
                    day on the wrong layer. */}
                {cnBasePreference}
                {creditPreferences}
                {upstreamSwitches}
                {channelRejectContinuePreference}
                {dropAllThinkingPreference}
                {sidebarPanelPreference}
                {pollIntervalPreference}
                {/* WHAT THE PLUGIN LOOKS LIKE, as opposed to what it may do.
                    It lives in this panel rather than under 「更多设置」 because it
                    applies on the click with no Save button — the same contract as
                    the four switches above, and the opposite of the account pool's
                    settings block, whose note promises 「点保存才生效」.
                    Wrapped in `.prefs` so it takes the panel's group gap like every
                    other group instead of reading as a stray row. */}
                <div className="dsm-workbuddy-prefs">
                  <span className="dsm-workbuddy-pref-hint">{t('row.iconStyleLead')}</span>
                  <IconStylePreference t={t} />
                </div>
              </div>
              {/* DIAGNOSTICS — the third section, and the one that earns its tab
                  by holding nothing the other two already say: the facts a bug
                  report needs (which region, which host, which account, which
                  credential expiry, how big the catalog actually is) plus the
                  upstream's own error text rather than a summary of it. No
                  control lives here, on purpose. */}
              <div
                className="dsm-workbuddy-panel"
                role={accountWorkspaceOpened ? 'tabpanel' : undefined}
                id="dsm-workbuddy-panel-diag"
                aria-labelledby={accountWorkspaceOpened ? 'dsm-workbuddy-tab-diag' : undefined}
                hidden={!signedIn || activePanel !== 'diag'}
              >
                {status.status !== 'signed-in'
                  ? null
                  : <>
                      <div className="dsm-workbuddy-diag">
                        <div className="dsm-workbuddy-diag-row">
                          <span className="dsm-workbuddy-diag-label">{t('row.diagRegion')}</span>
                          <span className="dsm-workbuddy-diag-value">
                            {status.region === 'cn' ? t('row.tabCn') : t('row.tabGlobal')}
                          </span>
                        </div>
                        <div className="dsm-workbuddy-diag-row">
                          <span className="dsm-workbuddy-diag-label">{t('row.diagDomain')}</span>
                          <span className="dsm-workbuddy-diag-value dsm-workbuddy-diag-mono">
                            {status.domain === undefined || status.domain === ''
                              ? t('row.modelUnknown')
                              : status.domain}
                          </span>
                        </div>
                        {/* WHICH GATEWAY IS ACTUALLY IN FORCE (issue #220).
                            The row reports the RESOLVED value, not the saved
                            string: a saved value that failed validation still
                            routes to the built-in gateway, and a diagnostics
                            panel that echoed the unvalidated text would tell a
                            user their override is live when it is not. Only on
                            the CN tab — the international gateways follow the
                            credential's brand and have no override. */}
                        {status.region === 'cn'
                          ? <div className="dsm-workbuddy-diag-row">
                              <span className="dsm-workbuddy-diag-label">{t('row.diagCnBase')}</span>
                              <span className="dsm-workbuddy-diag-value dsm-workbuddy-diag-mono">
                                {(() => {
                                  const resolved = resolveCnGateway(regionCnBaseOf(settingsScope?.getSnapshot().value, 'cn'))
                                  return resolved.ok && resolved.overridden
                                    ? resolved.base
                                    : t('row.diagCnBaseDefault')
                                })()}
                              </span>
                            </div>
                          : null}
                        <div className="dsm-workbuddy-diag-row">
                          <span className="dsm-workbuddy-diag-label">{t('row.diagAccount')}</span>
                          <span className="dsm-workbuddy-diag-value">{accountLabelOf(status.accountId, status.accountName)}</span>
                        </div>
                        <div className="dsm-workbuddy-diag-row">
                          <span className="dsm-workbuddy-diag-label">{t('row.diagToken')}</span>
                          <span className="dsm-workbuddy-diag-value dsm-workbuddy-diag-mono">
                            {formatDate(status.tokenExpiresAtMs)}
                          </span>
                        </div>
                        {status.refreshExpiresAtMs === undefined ? null : (
                          <div className="dsm-workbuddy-diag-row">
                            <span className="dsm-workbuddy-diag-label">{t('row.diagRefreshToken')}</span>
                            <span className="dsm-workbuddy-diag-value dsm-workbuddy-diag-mono">
                              {formatDate(status.refreshExpiresAtMs)}
                            </span>
                          </div>
                        )}
                        <div className="dsm-workbuddy-diag-row">
                          <span className="dsm-workbuddy-diag-label">{t('row.diagCatalog')}</span>
                          <span className="dsm-workbuddy-diag-value">{formatNumber(status.models.length)}</span>
                        </div>
                        <div className="dsm-workbuddy-diag-row">
                          <span className="dsm-workbuddy-diag-label">{t('row.diagEnabled')}</span>
                          {/* #377: an empty saved selection means ALL models are
                              offered (deriveCatalog's contract), so a raw 0 here
                              contradicts the picker hint. Show the effective count. */}
                          <span className="dsm-workbuddy-diag-value">
                            {status.enabledModelIds.length === 0 && status.models.length > 0
                              ? t('row.diagEnabledAll', { count: formatNumber(status.models.length) })
                              : formatNumber(status.enabledModelIds.length)}
                          </span>
                        </div>
                        <div className="dsm-workbuddy-diag-row">
                          <span className="dsm-workbuddy-diag-label">{t('row.diagPool')}</span>
                          <span className="dsm-workbuddy-diag-value">
                            {status.pool?.enabled === true
                              ? t('row.diagPoolOn', { count: status.pool.accounts.length })
                              : t('row.diagPoolOff')}
                          </span>
                        </div>
                        <div className="dsm-workbuddy-diag-row">
                          <span className="dsm-workbuddy-diag-label">{t('row.diagFailures')}</span>
                          {(() => {
                            const failures: string[] = []
                            if (status.credentialRejected === true) failures.push(t('row.credentialRejectedTitle'))
                            if (status.refreshError !== undefined) failures.push(status.refreshError)
                            if (status.creditsError !== undefined) failures.push(status.creditsError)
                            // Issue #139: a promotion whose published hours could
                            // not be read draws NO badge and NO discount (see
                            // `promoWithinDailyWindow`), which is indistinguishable
                            // from "the promotion ended". Counting them here is what
                            // makes that visible instead of silent — and this is the
                            // symptom a future upstream format change will actually
                            // produce, not the render crash the report guessed at.
                            const unreadable = status.models.reduce(
                              (count, model) => count + (model.promos ?? []).filter(
                                promo => promo.schedule?.dailyUnusable === true,
                              ).length,
                              0,
                            )
                            if (unreadable > 0) failures.push(t('row.diagPromoUnreadable', { count: unreadable }))
                            // The upstream's OWN text, joined — not a rewritten
                            // sentence. This panel exists to be quoted.
                            return failures.length === 0
                              ? <span className="dsm-workbuddy-diag-value">{t('row.diagNoFailures')}</span>
                              : <span className="dsm-workbuddy-diag-value dsm-workbuddy-diag-bad dsm-workbuddy-diag-mono">
                                  {failures.join(' · ')}
                                </span>
                          })()}
                        </div>
                      </div>
                      <p className="dsm-workbuddy-diag-hint">{t('row.diagHint')}</p>
                    </>}
              </div>
              {/* STATISTICS — the read-only credit ledger. Mounted only when its
                  tab is open: unlike the account/diagnostic panels it fetches a
                  separate endpoint on mount, and a user who never opens it
                  should not pay for that request. */}
              <div
                className="dsm-workbuddy-panel"
                role={accountWorkspaceOpened ? 'tabpanel' : undefined}
                id="dsm-workbuddy-panel-ledger"
                aria-labelledby={accountWorkspaceOpened ? 'dsm-workbuddy-tab-ledger' : undefined}
                hidden={!signedIn || activePanel !== 'ledger'}
              >
                {activePanel === 'ledger'
                  ? <>
                      <label className="dsm-workbuddy-pref" title={t('row.creditLedgerHint')}>
                        <input
                          type="checkbox"
                          className="dsm-workbuddy-credit-ledger-check"
                          checked={creditLedgerOn(activeRegion)}
                          disabled={!activeRegionOn || togglingCredits === activeRegion || !canWrite || saving || poolBusy}
                          onChange={(event: { target: { checked: boolean } }) => {
                            void toggleCreditLedger(activeRegion, event.target.checked)
                          }}
                        />
                        <span className="dsm-workbuddy-pref-copy">
                          <span className="dsm-workbuddy-pref-label">{t('row.creditLedgerLabel')}</span>
                          <span className="dsm-workbuddy-pref-hint">{t('row.creditLedgerHint')}</span>
                        </span>
                      </label>
                      <WorkBuddyLedgerPanel
                        region={activeRegion}
                        t={t}
                        fetcher={ledgerFetcher}
                        {...status.status === 'signed-in' && status.creditLedgerAccountId !== undefined
                          ? { accountId: status.creditLedgerAccountId } : {}}
                        disabled={!signedIn || !creditLedgerOn(activeRegion)}
                      />
                    </>
                  : null}
              </div>
              {/* SDK — the real-device section. Mounted only when its tab is
                  open, unlike the panels above which stay mounted to keep their
                  state: this one's first render spawns a probe child process,
                  and a virtual-tier user who never opens it should never pay
                  for that. Hidden-on-503 is handled inside the panel. */}
              <div
                className="dsm-workbuddy-panel"
                role={accountWorkspaceOpened ? 'tabpanel' : undefined}
                id="dsm-workbuddy-panel-sdk"
                aria-labelledby={accountWorkspaceOpened ? 'dsm-workbuddy-tab-sdk' : undefined}
                hidden={!signedIn || activePanel !== 'sdk'}
              >
                {activePanel === 'sdk'
                  ? <DeviceSdkPanel
                      t={t}
                      path={WORKBUDDY_DEVICE_SDK_PATH}
                      settingsPath={WORKBUDDY_DEVICE_PROFILE_PATH}
                    />
                  : null}
              </div>
              {status.status === 'signed-out' && loading
                // NOT the signed-out branch: nothing has answered yet. Showing
                // "not signed in" here was issue #77 — a signed-in user with a
                // pool full of accounts was told to sign in, for as long as the
                // usage route took, and the only control on screen detected
                // accounts they already had. The line below is what a first
                // paint in flight looks like; the `detail=fast` document
                // normally replaces it within one local round trip.
                ? <>
                    <p className="dsm-workbuddy-usage-text" role="status">{t('row.accountsLoading')}</p>
                    {/*
                      Account tools — above all IMPORT — do not wait on the usage
                      document (issue #279). Import writes straight into the local
                      vault: it needs no decoded sign-in and no account to exist,
                      and on a fresh machine (Docker / Linux with no WorkBuddy
                      desktop app) it is the ONLY way to get an account in at all.
                      Hiding it for the whole loading window tied "can I import"
                      to "has the account read answered", which is the coupling
                      the reporter hit: the card sat on 正在加载账号… with no way
                      in. Rendered here in its OWN container; the signed-in and
                      signed-out-not-loading branches render the SAME node in
                      their own containers, and the three states are mutually
                      exclusive, so exactly one copy exists at any moment.
                    */}
                    <div className="dsm-workbuddy-pool-tools">{accountTools}</div>
                  </>
                : null}
              {status.status === 'signed-out' && !loading
                ? <>
                    <p className="dsm-workbuddy-usage-text">
                      {/* An orphaned saved id is NOT a signed-out machine: the
                          tokens are fine and re-signing in would not repair the
                          id. Say what actually helps (re-pick, or follow the app
                          again) instead of echoing the resolve() error, which
                          tells the user to sign in — the one action that cannot
                          fix this. The same goes for a wrong-region sign-in.
                          When a probed-path list follows, its paths ARE the
                          enumeration the resolve() error repeats, so the
                          paragraph states the situation and the list supplies
                          the detail. */}
                      {signedOutText(notice, t)}
                    </p>
                    {/* Issue #285: when the token was refused during REFRESH, the
                        region is still `signed-out` but its accounts are present.
                        Show the same switch/re-login advice the signed-in branch
                        uses, so a healthy local account becomes the one-click
                        fix instead of an invisible option behind "未登录". */}
                    {credentialRefusedBlock}
                    {/* The compact never-opened screen owns its rescan and
                        account tools directly. As soon as the management pool
                        renders, those controls belong to it: keeping both copies
                        would duplicate them when a credential breaks, and moving
                        them here again would make the final deletion jump the
                        toolbar out of the workspace whose state it is preserving. */}
                    {managementPool === undefined
                      ? <>
                          <div className="dsm-workbuddy-usage-account-actions">
                            <button
                              type="button"
                              className="dsm-btn dsm-btn-outline"
                              disabled={busy}
                              onClick={() => { void rescanAccounts() }}
                            >
                              {busy ? t('row.accountsScanning') : t('row.accountsRescan')}
                            </button>
                          </div>
                          <div className="dsm-workbuddy-pool-tools">{accountTools}</div>
                        </>
                      : null}
                    {searched.length > 0 ? <SearchedPaths items={searched} t={t} /> : null}
                  </>
                : null}
              {/* Issue #261: the Host's loopback gate refused this card's own
                  request. Rendered as a card-level block that is INDEPENDENT of
                  `status.status === 'error'`, so it also shows when a refresh
                  was refused while a healthy snapshot is still on screen (that
                  path writes `refreshError`, not the error variant). The generic
                  advice below — "sign back in", "the local service may have just
                  restarted" — is false for this cause, so the error block is
                  suppressed while this one is up. */}
              {gateRefused === undefined
                ? null
                : <div className="dsm-workbuddy-usage-error-block">
                    <p className="dsm-workbuddy-usage-error" role="alert">
                      <strong>{t('row.usageGateRefusedTitle')}</strong>
                    </p>
                    <p className="dsm-workbuddy-usage-hint">
                      {t(gateRefused === 'host-not-trusted'
                        ? 'row.usageGateHostRefused'
                        : 'row.usageGateOriginRefused')}
                    </p>
                    {/* The automatic retry (issue #170) will poll anyway, but a
                        user who just fixed their proxy/reverse-proxy deployment
                        wants an immediate answer, not a 3-second backoff. Same
                        button the generic error block offers. */}
                    <button
                      type="button"
                      className="dsm-btn dsm-btn-outline"
                      onClick={() => {
                        statusRetries.current = 0
                        void refreshUsage(activeRegion)
                      }}
                    >
                      {t('row.usageRetry')}
                    </button>
                  </div>}
              {status.status === 'error' && gateRefused === undefined
                ? <div className="dsm-workbuddy-usage-error-block">
                    <p className="dsm-workbuddy-usage-error" role="alert">
                      {t('row.usageErrorHint', {
                        message: status.message === '' ? t('row.requestFailed') : status.message,
                      })}
                    </p>
                    <button
                      type="button"
                      className="dsm-btn dsm-btn-outline"
                      onClick={() => {
                        statusRetries.current = 0
                        void refreshUsage(activeRegion)
                      }}
                    >
                      {t('row.usageRetry')}
                    </button>
                    {/*
                      Import is still available when the usage document FAILED
                      (issue #279). The failure is exactly the case where a user
                      has no readable account snapshot — and that is when a file
                      imported from another machine is most needed. Import does
                      not depend on the account read (it writes the vault), so
                      error must not be the one state that locks the door.
                    */}
                    <div className="dsm-workbuddy-pool-tools">{accountTools}</div>
                  </div>
                : null}
            </div>
          </CardBodyBoundary>
  )

  if (pageSurface || settingsSurface) {
    return (
      <div className={settingsSurface ? 'dsm-workbuddy-page dsm-workbuddy-settings' : 'dsm-workbuddy-page'} ref={pageRef}>
        {pageHead}
        <div className="dsm-workbuddy-page-body">{cardBody}</div>
      </div>
    )
  }

  return (
    <li className={`dsm-plugin-card${open ? ' dsm-plugin-card-open' : ''}`}>
      <button
        type="button"
        className="dsm-plugin-card-header"
        aria-expanded={open}
        aria-label={`${t(open ? 'row.collapse' : 'row.expand')}: ${title}`}
        onClick={() => { setCardOpen(!cardOpen) }}
      >
        <PluginIcon className="dsm-plugin-card-icon" />
        <span className="dsm-plugin-card-head">
          <span className="dsm-plugin-card-title">{title}</span>
          <span className="dsm-plugin-card-description">{t('row.desc')}</span>
        </span>
        <span aria-hidden="true" className={`dsm-plugin-card-chevron${open ? ' dsm-plugin-card-chevron-open' : ''}`} />
      </button>
      <div className="dsm-plugin-card-body" hidden={!open}>
        {open ? cardBody : null}
      </div>
    </li>
  )
}
