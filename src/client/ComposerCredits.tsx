/**
 * Credit readout for the composer row (`conversation.input.right`, rendered
 * immediately before the model picker).
 *
 * 参考：dingminhua/dsh-connect-trae（MIT，Copyright (c) 2026 LaoDing）
 *   — 该项目的 `client/ComposerPoints.tsx`：读数形态（`<区域> · <余额>`）、
 *     点击弹出锚定面板、面板内是**账号表格**（点行即切换账号）、刷新按钮
 *     放在面板里而不是读数上、每账号读数**只在面板打开时抓**、5 分钟定时器、
 *     失败保留上次数值。本文件把「只有国内版」扩成「两个区域都支持」：那边
 *     的国际版是订阅制、没有可比数字，本插件的国际版有真实余额，所以按当前
 *     选中模型所属的区域显示，并在读数上标明是 WB CN 还是 WB AI。
 *
 * Shows the selected region's general credit balance, but ONLY while the
 * session's selected model belongs to this plugin (the gate decides that).
 *
 * The row itself is a bare clickable readout — `WB CN · 1,072` — with NO
 * refresh control: the manual refresh lives in the panel, because the row is
 * shared with the shell's own permission/agent/model controls and every extra
 * control there costs space that is not ours. Clicking it opens an anchored
 * panel: a TABLE with one row per account in that region and its balance, where
 * a row click switches to it.
 *
 * Two deliberate choices in that panel:
 *
 *  - Per-account figures are fetched ONLY while the panel is open. The 5-minute
 *    readout must not multiply its upstream reads by the account count — a
 *    healthy balance should not pay for a table nobody is looking at.
 *  - A row whose balance could not be read shows `—`, never `0`. The endpoint
 *    omits the field in that case precisely so this component cannot render a
 *    wrong claim about the account.
 */
import { resolveRequestUrl } from './request-url.ts'
import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useAnchoredPosition, useDismissOnOutsidePointer } from './popover.ts'
import { applyManualOrder, readOrderAccountIds } from './manual-order'
import {
  availabilityLine,
  availabilityMark,
  formatShortClock,
  stateTone,
  testRowOf,
  withTestRow,
} from './account-state.ts'
import type { AccountStateInput } from './account-state.ts'
import {
  WORKBUDDY_ACCOUNT_CREDITS_PATH,
  WORKBUDDY_POOL_PATH,
  WORKBUDDY_USAGE_PATH,
  SESSION_ACCOUNT_BALANCE_PATH,
  WORKBUDDY_POLL_INTERVALS_MS,
  WORKBUDDY_DEFAULT_POLL_INTERVAL_MS,
  withWorkBuddyRegion,
  withWorkBuddyRegionAndAction,
} from '../status-paths.ts'
import { readNdjson } from './ndjson.ts'
import { normalizeNewModelIds } from './new-model-ids.ts'
import { writeAccountSlot } from './account-selection.ts'
import { poolFailureText } from './pool-state.ts'
import { formatCredits } from './credit-format.ts'
import { lapsingOf } from './credit-lapse.ts'
import { WORKBUDDY_COMPOSER_CSS } from './styles.ts'
import type { WorkBuddySessionBalance, WorkBuddyWebAccountCredit, WorkBuddyWebModel, WorkBuddyWebRegion, WorkBuddyWebUsage } from '../status-paths.ts'
import type { WorkBuddySettingsKey } from './locales.ts'
import type { WorkBuddyCardInjected } from './WorkBuddyCard.tsx'
import { accountDisplayLabel, accountDisplayLabels } from './account-labels.ts'
import { subscribeSessionAccountChanged } from './session-account-events.ts'
import { observeHostCompactComposer } from './compact-composer.ts'

/**
 * Inject the readout's styles into the document head, once, on module load.
 *
 * Same idempotent pattern as the card's injection, and for the same reason: the
 * classes are attached to DOM this component owns, and `WORKBUDDY_CARD_CSS` only
 * loads when the settings card does — which is not guaranteed on a host where
 * the card is never rendered. The referring project shipped exactly that bug
 * (the trigger rendered as a default button box and the panel, without
 * `position: fixed`, had its measured left/top ignored and appeared nowhere).
 */
if (typeof document !== 'undefined') {
  const cssId = 'dsh-connect-workbuddy/composer-credits.css'
  if (!document.querySelector(`style[data-plugin-css="${cssId}"]`)) {
    const styleTag = document.createElement('style')
    styleTag.dataset.plugin = 'dsh-connect-workbuddy'
    styleTag.dataset.pluginCss = cssId
    styleTag.textContent = WORKBUDDY_COMPOSER_CSS
    document.head.appendChild(styleTag)
  }
}

/**
 * Automatic refresh period for the READOUT. Five minutes, matching a credit
 * balance's actual rate of change: it moves on the scale of model calls, not
 * seconds, and each read is a read-only upstream call.
 */
export const COMPOSER_CREDITS_REFRESH_INTERVAL_MS = 300_000

/**
 * The FALLBACK refresh period for the panel's per-account table.
 *
 * The panel no longer owns a cadence: it reads `pollIntervalMs` off the usage
 * document, which is the same number the pool card arms. That is the fix for the
 * original complaint — two surfaces disagreeing about one account — and it is
 * strictly better than the old arrangement, where this constant happened to
 * equal the card's hard-coded 60 s and only STAYED equal as long as nobody
 * changed either one.
 *
 * This value is what the timer uses before any document has landed (the panel
 * opened on a cold card), and it is deliberately the Host's default so the first
 * interval is never armed at something like `0`.
 *
 * The trade-off that made the old 60 s worth arguing for still exists and is now
 * the USER's call: the table renders each account's `excludedBy`, whose shortest
 * cooldown is the model-scoped two-minute throttle (`MODEL_BUSY_COOLDOWN_MS`).
 * At the 5-minute default that mark can lag the upstream by up to five minutes —
 * acceptable because the card behind it now reports the same staleness instead
 * of contradicting it, and anyone who wants tighter feedback can pick 1 minute.
 */
export const COMPOSER_ACCOUNT_REFRESH_INTERVAL_MS = WORKBUDDY_DEFAULT_POLL_INTERVAL_MS

/** Localized copy injected by the browser-plugin registration. */
export interface ComposerCreditsInjected {
  t: (key: WorkBuddySettingsKey, params?: Record<string, unknown>) => string
}

export interface ComposerCreditsProps extends Partial<ComposerCreditsInjected> {
  /**
   * Provider route of the session's selected model, or undefined while the
   * projection has not landed. The readout renders nothing unless this is one
   * of {@link WORKBUDDY_COMPOSER_PROVIDERS}.
   */
  provider?: string
  /** Which region's credits to read when the provider is this plugin's. */
  region?: WorkBuddyWebRegion
  /**
   * Live session id supplied by the session-scoped slot. When present the
   * readout shows THIS session's selected balance (manual preferred / automatic
   * binding / followed global account) and never falls back to another
   * session's or the global account's number. Absent for legacy/direct renders.
   */
  session?: string
  /**
   * Settings scope from the configForms mirror. Present whenever a row click
   * should switch accounts; without it the table still renders but the rows are
   * inert, because a panel that switches nothing must not pretend to.
   */
  settingsScope?: WorkBuddyCardInjected['settingsScope']
  /**
   * Open this plugin's FULL page, or answer `false` when the host offers no route
   * to it.
   *
   * A CALLBACK rather than a panel id, because the route is a Host service
   * (`layout.selectPanel`) that only the entry may touch — this module must not
   * import browser-only DSH packages. The target is the plugin's own `main`
   * panel, so the call needs no other bundle's private key, and the entry
   * registers that panel unconditionally for exactly this button.
   *
   * Absent means "no route known", and the button is not rendered at all: a menu
   * entry that cannot do what it says is worse than one that is not there.
   */
  onOpenSettings?: () => boolean
}

/**
 * Provider routes whose credit balance this readout can show, mapped to the
 * region to read it from.
 *
 * BOTH regions, unlike the referring project: its international side is
 * subscription-based and has no comparable balance, while WorkBuddy's
 * international accounts do carry one, so there is a real number to show on
 * either side. Mirrors `WORKBUDDY_PROVIDERS` on the host side; duplicated here
 * because the client bundle must not import the host entry.
 */
export const WORKBUDDY_COMPOSER_PROVIDERS: Readonly<Record<string, WorkBuddyWebRegion>> = {
  'workbuddy': 'cn',
  'workbuddy-global': 'global',
}

/** The credit total out of one usage document, or undefined. */
function creditsOf(usage: WorkBuddyWebUsage): number | undefined {
  if (usage.status !== 'signed-in') return undefined
  return usage.credits?.total
}

/** Local state for the session-scoped balance read; `key` pins it to one session+region. */
interface SessionBalanceState {
  key: string
  value?: WorkBuddySessionBalance
  failed: boolean
}

/** Structural check of the protected session-balance wire document. */
function isSessionBalance(value: unknown): value is WorkBuddySessionBalance {
  if (typeof value !== 'object' || value === null) return false
  const row = value as Record<string, unknown>
  if (row['status'] !== 'ready' && row['status'] !== 'pending' && row['status'] !== 'unavailable') return false
  if (row['mode'] !== 'manual' && row['mode'] !== 'auto' && row['mode'] !== 'follow') return false
  if (typeof row['choice'] !== 'string') return false
  if (row['status'] === 'ready') {
    return typeof row['accountId'] === 'string' && typeof row['credits'] === 'number' && Number.isFinite(row['credits'])
  }
  return true
}

/**
 * The "· N 新模型" ids out of one usage document, in first-sighted order.
 *
 * The filters live in `normalizeNewModelIds`, shared with the host picker's row
 * marker, so the two surfaces cannot disagree about which models are new.
 *
 * Three filters, none of them optional:
 * 1. Not a signed-in document answers `[]` rather than throwing — a Host that
 *    predates the feature, or a degraded document, must cost the pill its
 *    credits readout, and it must not cost it a crash.
 * 2. A non-string, or an id that is only whitespace, is dropped.
 * 3. Duplicates are dropped. The Host already dedupes, but the client must not
 *    trust a peer: a duplicated id would turn "2 新模型" into two rows naming
 *    the same model and stop the count meaning anything.
 */
function newModelIdsOf(usage: WorkBuddyWebUsage | undefined): string[] {
  if (usage === undefined || usage.status !== 'signed-in') return []
  return normalizeNewModelIds(usage.newModelIds)
}

/**
 * The display name for a first-seen id, or the id itself when the catalog does
 * not list it — a model that left the roster can still be inside the new
 * window, and showing its id is a lie-free answer to "which model".
 */
function modelNameOf(models: readonly WorkBuddyWebModel[], id: string): string {
  const found = models.find(model => model.id === id)
  return found === undefined || found.name.trim() === '' ? id : found.name
}

/**
 * The Host's per-region readout switch off a usage document, when it carries one.
 *
 * The `error` variant has no data at all, so it can only ever answer `undefined`
 * — "the Host did not say", which leaves the settings scope in charge.
 */
export function hostCreditsShownOf(usage: WorkBuddyWebUsage | undefined): boolean | undefined {
  if (usage === undefined || usage.status === 'error') return undefined
  const value = usage.showCreditsInMainUi
  return typeof value === 'boolean' ? value : undefined
}

/** The Host's original-composer answer, when the usage document carries one. */
export function hostCompactComposerOf(usage: WorkBuddyWebUsage | undefined): boolean | undefined {
  if (usage === undefined || usage.status === 'error') return undefined
  return typeof usage.compactComposer === 'boolean' ? usage.compactComposer : undefined
}

/**
 * Whether this region's usage document allows the "· N 新模型" segment.
 *
 * OPT-IN, so this is the mirror image of {@link hostCreditsShownOf}: absent
 * means NO. "New" means first seen by this machine, not newly listed upstream,
 * so on a fresh install it would announce the entire roster — a number that is
 * true by construction and reads as a defect. See `showNewModelsInMainUi` in the
 * schema for the full argument.
 *
 * The `error` variant answers `false` rather than `undefined`: with no document
 * there is no roster, hence no new models, hence nothing to announce anyway.
 */
export function hostNewModelsShownOf(usage: WorkBuddyWebUsage | undefined): boolean {
  if (usage === undefined || usage.status === 'error') return false
  return usage.showNewModelsInMainUi === true
}

/**
 * A same-day instant, as the READER's locale writes it.
 *
 * The locale is `undefined` — the reader's, not a fixed one — so an English UI
 * shows `11:59 PM` rather than the Chinese convention's `23:59`. It used to
 * hardcode `'zh-CN'`, which meant the English interface printed a Chinese-style
 * time. Ported from dsh-connect-trae (issue #71).
 *
 * Only for instants that are the same day as the reader: a bare clock time on
 * a timestamp from another day is a different question (and a different
 * design), which is why this is not reused for anything but "now".
 */
function formatClock(value: number): string {
  return new Date(value).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
}

/**
 * The dot's classes, one per tone.
 *
 * Written out in full instead of `\`…-dot-${tone}\`` on purpose: the panel's
 * CSS-contract test harvests class names from this file with
 * /dsm-workbuddy-composer-[a-z-]+/ and a template literal would contribute a
 * dangling "…-dot-" prefix that no rule defines.
 */
const DOT_CLASS = {
  ok: 'dsm-workbuddy-composer-panel-dot dsm-workbuddy-composer-panel-dot-ok',
  error: 'dsm-workbuddy-composer-panel-dot dsm-workbuddy-composer-panel-dot-error',
  unknown: 'dsm-workbuddy-composer-panel-dot dsm-workbuddy-composer-panel-dot-unknown',
} as const

/**
 * The dot class for one row: green when the account can serve, red when it cannot.
 *
 * The rule the owner settled on, after three rounds of this: colour answers
 * "can it be used", and the row's second line answers "is it the one I am
 * using". Those two questions used to share one channel — an earlier revision
 * painted green only on the selected account, which made every usable row grey
 * and the list read as one live row among dead ones ("这样无法知道当前用的是什么"):
 * true about selection, false about usability, and the panel is opened mainly to
 * ask the second question.
 *
 * So green is now the ordinary state of a usable account, selected or not, and
 * "当前选用" is printed under the name of the selected one. Red carries the
 * refusal — including a stated rate limit, which used to be amber; amber read as
 * "mostly fine", and an account that cannot answer this message is not fine.
 *
 * Grey is reserved for an account nobody has measured yet. Painting it green
 * would assert a health nobody checked, and red would assert a failure nobody
 * saw; the absence of a reading is its own state.
 */
function dotClass(account: AccountStateInput): string {
  const tone = stateTone(account)
  if (tone === 'ok') return DOT_CLASS.ok
  if (tone === 'warn' || tone === 'error') return DOT_CLASS.error
  return DOT_CLASS.unknown
}

/**
 * The row's second line, from the facts that belong in it.
 *
 * Two independent ones: whether this is the account serving the tab, and — when
 * it cannot serve — why, with the wait but never the absolute instant. Joined
 * with the same separator the rest of this panel uses, and dropped entirely when
 * there is nothing to say, so a plain usable row stays one line tall.
 */
function detailLine(...parts: Array<string | undefined>): string | undefined {
  const kept = parts.filter((part): part is string => part !== undefined && part !== '')
  return kept.length === 0 ? undefined : kept.join(' · ')
}

export function ComposerCredits(props: ComposerCreditsProps) {
  const { t, provider, region, settingsScope, onOpenSettings, session } = props
  if (t === undefined) throw new Error('Composer credits readout requires its translation function')
  const owned = provider === undefined ? undefined : WORKBUDDY_COMPOSER_PROVIDERS[provider]
  const activeRegion = region ?? owned
  const activeRegionRef = useRef(activeRegion)
  activeRegionRef.current = activeRegion
  const sessionBalanceKey = activeRegion === undefined || session === undefined
    ? undefined
    : `${activeRegion}\u0000${session}`

  const [usage, setUsage] = useState<WorkBuddyWebUsage | undefined>(undefined)
  /**
   * The refresh cadence, taken from the SAME document the card polls.
   *
   * The panel used to hold its own 60s constant, and that was the whole reason
   * the two surfaces could contradict each other about one account: the card
   * re-ranked every minute while a panel opened at a different cadence drew a
   * frozen verdict. Sharing the Host's value means there is one cadence to
   * reason about, and changing it in the card changes it here too.
   *
   * An absent value (the panel opened before any document landed) falls back to
   * the same default the Host uses, so the first timer is never armed at 0.
   */
  const refreshIntervalMs = (() => {
    // `in` rather than a plain read: the union's `{ status: 'error' }` variant
    // carries no data at all, and a failed re-read must not decide the cadence.
    const raw = usage !== undefined && 'pollIntervalMs' in usage ? usage.pollIntervalMs : undefined
    return typeof raw === 'number' && WORKBUDDY_POLL_INTERVALS_MS.includes(raw)
      ? raw
      : WORKBUDDY_DEFAULT_POLL_INTERVAL_MS
  })()
  const [accountCredits, setAccountCredits] = useState<WorkBuddyWebAccountCredit[] | undefined>(undefined)
  const [switchingId, setSwitchingId] = useState<string | undefined>(undefined)
  /**
   * A test batch is running.
   *
   * Its OWN flag, not shared with `failed`/`inFlight`: a batch is one serial
   * probe per account (a minute for a big pool) while a credits read is one
   * round trip. Sharing a flag would either freeze the readout for a minute or
   * let a press be swallowed as "already refreshing".
   */
  const [testing, setTesting] = useState(false)
  /** The batch's failure, in the user's language; `failed` is for reads. */
  const [testError, setTestError] = useState<string | undefined>(undefined)
  const [failed, setFailed] = useState(false)
  /**
   * The full-page button could not reach the page on this host.
   *
   * Its own flag, not `failed`, because the two render DIFFERENT sentences: this
   * one says the host offers no route to the page, which is not the same claim as
   * "the credits read failed", and sharing a flag would print one over the other.
   */
  const [settingsFailed, setSettingsFailed] = useState(false)
  const [lastRefresh, setLastRefresh] = useState<number | undefined>(undefined)
  const [open, setOpen] = useState(false)
  const inFlight = useRef<{ region: WorkBuddyWebRegion, signal: AbortSignal | undefined, task: Promise<void> } | undefined>(undefined)
  /** A batch is running; guards a second press that lands before `setTesting`. */
  const testingRef = useRef(false)
  /** Account-table reads in flight; see `fetchAccountCredits`. */
  const accountsInFlight = useRef(0)
  /** Which account-table read is the newest; see `fetchAccountCredits`. */
  const accountsReadGeneration = useRef(0)
  /** Session-scoped balance state + latest-wins request generation. */
  const [sessionBalanceState, setSessionBalanceState] = useState<SessionBalanceState | undefined>(undefined)
  const sessionBalanceKeyRef = useRef<string | undefined>(sessionBalanceKey)
  sessionBalanceKeyRef.current = sessionBalanceKey
  const sessionBalanceSeq = useRef(0)
  const sessionBalanceInFlight = useRef<{ key: string; controller: AbortController } | undefined>(undefined)
  const mounted = useRef(true)
  const rootRef = useRef<HTMLSpanElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  /** Whether the panel was opened BY the "· N 新模型" button (so it answers the
   *  question the reader just asked, instead of just opening on the table). */
  const [revealed, setRevealed] = useState(false)
  const newRowRef = useRef<HTMLParagraphElement | null>(null)

  /**
   * The "· N 新模型" button is an affordance for the reader who wants to know
   * WHICH models: it opens the panel and brings the new-model row into view.
   *
   * The Host owns the model picker and offers this plugin no API to open it or
   * steer its selection, so the honest answer is the panel's own row — the one
   * surface in the pill that names them. The rows themselves are marked "新" in
   * the picker by `WorkBuddyModelLabel`, reading the same ids.
   *
   * The row is focused (not just scrolled) because that is what a screen reader
   * needs to keep its place; it is pulled out of the tab order so Tab does not
   * stop on it.
   */
  useEffect(() => {
    if (!open) {
      if (revealed) setRevealed(false)
      return
    }
    if (!revealed) return
    const row = newRowRef.current
    if (row === null) return
    try {
      row.scrollIntoView({ block: 'nearest' })
    } catch {
      // Scrolling is the enhancement; the focus below is the contract. A test
      // environment (jsdom) does not implement `scrollIntoView`, and the row
      // must still be reachable there.
    }
    row.focus()
  }, [open, revealed])

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const position = useAnchoredPosition({
    open: open && activeRegion !== undefined,
    anchorRef: rootRef,
    panelRef,
    // Above the trigger: the composer sits at the bottom of the window, so a
    // downward panel would open off-screen.
    side: 'top',
    gap: 8,
    margin: 12,
  })
  useDismissOnOutsidePointer(rootRef, open, setOpen, panelRef)

  const fetchUsage = useCallback(async (signal?: AbortSignal, force = false): Promise<void> => {
    if (activeRegion === undefined || signal?.aborted || activeRegionRef.current !== activeRegion) return
    // A completed read can satisfy another caller in the same region. A read
    // cancelled by closing/opening the panel cannot: wait for its cleanup, then
    // start the replacement instead of silently losing the immediate refresh.
    // Explicit account changes force a new read after the write: an older
    // in-flight response still describes the account selected before that action.
    while (inFlight.current !== undefined) {
      const pending = inFlight.current
      await pending.task
      if (signal?.aborted || activeRegionRef.current !== activeRegion) return
      if (!force && pending.region === activeRegion && pending.signal?.aborted !== true) return
    }
    const task = (async (): Promise<void> => {
      try {
        const response = await fetch(resolveRequestUrl(withWorkBuddyRegion(WORKBUDDY_USAGE_PATH, activeRegion)), {
          headers: { accept: 'application/json' },
          credentials: 'same-origin',
          ...signal === undefined ? {} : { signal },
        })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const value = await response.json() as WorkBuddyWebUsage
        if (!mounted.current || signal?.aborted === true || activeRegionRef.current !== activeRegion) return
        observeHostCompactComposer(activeRegion, value.status === 'error' ? undefined : value.compactComposer)
        setUsage(value)
        setLastRefresh(Date.now())
        setFailed(false)
      } catch {
        // A failed refresh keeps the previously displayed reading.
        if (mounted.current && signal?.aborted !== true && activeRegionRef.current === activeRegion) setFailed(true)
      }
    })()
    inFlight.current = { region: activeRegion, signal, task }
    try {
      await task
    } finally {
      inFlight.current = undefined
    }
  }, [activeRegion])

  /**
   * Every account's balance in the region — one upstream read per account.
   *
   * Paid only while the panel is open (see the note at the top of this file).
   * A failure keeps whatever we already have rather than clearing it: the table
   * falls back to the usage document's account list, so a failed figure must not
   * remove the switch.
   *
   * `force` distinguishes the TWO callers, and the distinction is the point:
   *
   *  - the panel's timer passes nothing, so a tick that arrives while a read is
   *    still in flight is SKIPPED. The panel is asking "has anything changed?",
   *    and a read already on its way answers that.
   *  - a deliberate action (the refresh button, or `switchTo` re-reading after a
   *    write) passes `force: true`, because it must actually happen. Skipping it
   *    would be the same defect this file is fixing: a control that reports "the
   *    table is current" without having asked. It also claims the newest
   *    generation, so its answer is the one that lands.
   *
   * Latest-wins rather than a queue: responses can resolve out of order, and a
   * slow tick started earlier must not overwrite the press that superseded it —
   * which would silently re-draw a mark the press had just cleared.
   */
  const fetchAccountCredits = useCallback(async (signal?: AbortSignal, force?: boolean): Promise<boolean> => {
    if (activeRegion === undefined || signal?.aborted || activeRegionRef.current !== activeRegion) return false
    if (!force && accountsInFlight.current > 0) return false
    const generation = ++accountsReadGeneration.current
    accountsInFlight.current += 1
    try {
      const response = await fetch(resolveRequestUrl(withWorkBuddyRegion(WORKBUDDY_ACCOUNT_CREDITS_PATH, activeRegion)), {
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
        ...signal === undefined ? {} : { signal },
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const data = await response.json() as { accounts?: unknown }
      if (!mounted.current || signal?.aborted === true || activeRegionRef.current !== activeRegion) return false
      // Superseded while in flight: applying now would restore rows a newer read
      // has already replaced.
      if (generation !== accountsReadGeneration.current) return false
      if (Array.isArray(data.accounts)) {
        setAccountCredits(data.accounts as WorkBuddyWebAccountCredit[])
        // The footer's clock moves for THIS read too. It answers "when did the
        // panel last ask the upstream about credits?", and this route is a
        // credits read — reporting only the usage read's time would let a table
        // that just refreshed sit under a timestamp that never changes, which is
        // the same "is this stale?" question the frozen marks raised.
        setLastRefresh(Date.now())
      }
      return true
    } catch {
      // A failed read retains the previous rows; the usage read can still run.
      return true
    } finally {
      accountsInFlight.current -= 1
    }
  }, [activeRegion])

  /**
   * Read THIS session's selected balance for this region from the protected
   * session-balance route. One account per request: manual preference, automatic
   * binding, or the global account a following session would bill next. Never
   * enumerates every account and never changes any selection.
   *
   * Latest-wins: a forced action (session account change, global switch, panel
   * refresh) aborts a previous read and claims the newest generation, so an
   * older response from the previous choice/session/region cannot overwrite it.
   * A plain timer tick is skipped while a read for the same key is in flight.
   * Any failure becomes the explicit unavailable state rather than keeping a
   * stale balance from the previous choice.
   */
  const fetchSessionBalance = useCallback(async (signal?: AbortSignal, force = false): Promise<void> => {
    const key = sessionBalanceKey
    if (activeRegion === undefined || session === undefined || key === undefined) return
    if (signal?.aborted === true || sessionBalanceKeyRef.current !== key) return
    if (!force && sessionBalanceInFlight.current?.key === key) return
    sessionBalanceInFlight.current?.controller.abort()
    const controller = new AbortController()
    const abort = (): void => controller.abort()
    signal?.addEventListener('abort', abort, { once: true })
    sessionBalanceInFlight.current = { key, controller }
    const generation = ++sessionBalanceSeq.current
    const accepted = (): boolean => mounted.current && !controller.signal.aborted
      && sessionBalanceKeyRef.current === key && generation === sessionBalanceSeq.current
    try {
      const response = await fetch(resolveRequestUrl(withWorkBuddyRegion(SESSION_ACCOUNT_BALANCE_PATH, activeRegion)), {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ session }),
        signal: controller.signal,
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const value = await response.json() as unknown
      if (!isSessionBalance(value)) throw new Error('session-balance')
      if (!accepted()) return
      setSessionBalanceState({ key, value, failed: false })
    } catch {
      if (!accepted()) return
      setSessionBalanceState({ key, failed: true })
    } finally {
      signal?.removeEventListener('abort', abort)
      if (sessionBalanceInFlight.current?.controller === controller) sessionBalanceInFlight.current = undefined
    }
  }, [activeRegion, session, sessionBalanceKey])

  /** Drop the displayed session balance immediately and cancel any read for it. */
  const clearSessionBalance = useCallback((): void => {
    sessionBalanceSeq.current += 1
    sessionBalanceInFlight.current?.controller.abort()
    sessionBalanceInFlight.current = undefined
    setSessionBalanceState(undefined)
  }, [])

  // Fetch usage on mount and whenever the region changes, then keep it fresh.
  // The timer starts only after the first fetch settles, so a slow upstream
  // cannot stack overlapping reads.
  //
  // A region the HOST reports as hidden — or as using the original composer —
  // gets exactly one read and no timer: the read is what tells us it is hidden,
  // and re-reading a readout that must not render would be a background poll for
  // nothing. Should the Host flip the flag back on, the gate's Host subscription
  // (or a remount) brings us back.
  const hostHidden = hostCreditsShownOf(usage) === false || hostCompactComposerOf(usage) === true
  useEffect(() => {
    // While open, the panel owns the usage cadence so two timers cannot read
    // the same document every five minutes. Closing restores the readout timer.
    if (owned === undefined || hostHidden || open) return undefined
    let cancelled = false
    let timer: number | undefined
    const controller = new AbortController()
    void fetchUsage(controller.signal).finally(() => {
      if (cancelled) return
      timer = window.setInterval(() => { void fetchUsage(controller.signal) }, COMPOSER_CREDITS_REFRESH_INTERVAL_MS)
    })
    return () => {
      cancelled = true
      if (timer !== undefined) window.clearInterval(timer)
      controller.abort()
    }
  }, [owned, hostHidden, open, fetchUsage])

  // Session-scoped selected balance: fetched on mount, on session/region change,
  // and every five minutes while the panel is closed. The panel owns the cadence
  // while open (its refresh loop reads it beside the table and usage document).
  // A new session/region never renders the previous key's value: the key check
  // in render hides it immediately, this effect drops it from state, and the
  // cleanup invalidates any in-flight response from the old key.
  useEffect(() => {
    if (sessionBalanceKey === undefined || activeRegion === undefined || session === undefined || hostHidden || open) return undefined
    setSessionBalanceState(previous => previous === undefined || previous.key === sessionBalanceKey ? previous : undefined)
    let cancelled = false
    let timer: number | undefined
    const controller = new AbortController()
    void fetchSessionBalance(controller.signal, true).finally(() => {
      if (cancelled) return
      timer = window.setInterval(() => { void fetchSessionBalance() }, COMPOSER_CREDITS_REFRESH_INTERVAL_MS)
    })
    return () => {
      cancelled = true
      if (timer !== undefined) window.clearInterval(timer)
      // The fetch links its OWN inner AbortController to this outer signal, so
      // comparing controllers would never match. Abort the actual in-flight
      // read and release the slot here; the generation bump rejects its late
      // response even if a transport settles after the abort.
      controller.abort()
      sessionBalanceSeq.current += 1
      sessionBalanceInFlight.current?.controller.abort()
      sessionBalanceInFlight.current = undefined
    }
  }, [sessionBalanceKey, activeRegion, session, hostHidden, open, fetchSessionBalance])

  // The session menu's choice change and a global switch both invalidate the
  // displayed balance immediately; wait for the protected refresh instead of
  // showing the previous account's number under the new marker.
  useEffect(() => {
    if (session === undefined || activeRegion === undefined) return undefined
    return subscribeSessionAccountChanged(detail => {
      if (detail.region !== activeRegion) return
      if (detail.session !== undefined && detail.session !== session) return
      clearSessionBalance()
      void fetchSessionBalance(undefined, true)
    })
  }, [session, activeRegion, clearSessionBalance, fetchSessionBalance])

  /**
   * Per-account figures are read on OPEN, then kept fresh while the panel stays
   * open.
   *
   * The on-open read is what makes the table useful immediately. The TIMER is
   * the fix for the complaint that started this: with an open-only read, a panel
   * left open showed a frozen snapshot of every account's `excludedBy`, while
   * the pool card behind it re-ranked every 60 s. The two then disagreed about
   * the same account — the panel drawing no mark where the card said 模型繁忙 —
   * and neither surface was wrong on its own data, which is what made it so hard
   * to read.
   *
   * The timer starts only AFTER the first read settles, so a slow upstream
   * cannot stack overlapping reads (the same shape the readout's own effect
   * uses). Aborted on close: the panel pays one read per minute only while it is
   * actually on screen.
   */
  useEffect(() => {
    if (!open || activeRegion === undefined) return undefined
    let cancelled = false
    let timer: number | undefined
    const controller = new AbortController()
    // 余额和状态来自两个接口，必须在同一轮轮询中更新，避免正余额仍配旧失败提示。
    let refreshing = false
    const refreshPanel = async (force = false): Promise<void> => {
      if (refreshing || cancelled) return
      refreshing = true
      try {
        const completed = await fetchAccountCredits(controller.signal, force)
        if (completed && !cancelled) await fetchUsage(controller.signal)
        if (!cancelled) await fetchSessionBalance(controller.signal, true)
      } finally {
        refreshing = false
      }
    }
    // Opening or changing region replaces any cancelled previous table read.
    void refreshPanel(true).finally(() => {
      if (cancelled) return
      timer = window.setInterval(
        () => { void refreshPanel() },
        refreshIntervalMs,
      )
    })
    return () => {
      cancelled = true
      if (timer !== undefined) window.clearInterval(timer)
      controller.abort()
    }
  }, [open, activeRegion, fetchAccountCredits, fetchUsage, fetchSessionBalance, refreshIntervalMs])

  // Escape closes the panel, matching the neighbouring popovers.
  useEffect(() => {
    if (!open) return undefined
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => { document.removeEventListener('keydown', onKeyDown) }
  }, [open])

  /**
   * Switch to another account, then re-read both the usage document and the
   * table so the marker, the readout and the panel all move together.
   *
   * Goes through the shared `writeAccountSlot`, which is read-back checked and
   * carries the host-endpoint-first path: `set()` resolving is not proof the
   * write landed, and a refused write must report failure instead of showing a
   * marker on an account that was never selected.
   */
  const switchTo = async (accountId: string): Promise<void> => {
    if (settingsScope === undefined || settingsScope.getSnapshot().writable !== true) return
    if (activeRegion === undefined || switchingId !== undefined) return
    const currentId = accountCredits?.find(account => account.selected)?.id
      ?? (usage?.status === 'signed-in' ? usage.accountId : undefined)
    if (accountId === currentId) return
    setSwitchingId(accountId)
    setFailed(false)
    // Capture the scope this switch started in: if the user changes session or
    // region while the global write is in flight, a failed write must not mark
    // the NEW session's balance unavailable.
    const balanceKeyAtSwitch = sessionBalanceKeyRef.current
    // Switching the global account invalidates a following session's displayed
    // balance at once; the re-read below fills the new account's figure.
    clearSessionBalance()
    try {
      await writeAccountSlot(settingsScope, activeRegion, accountId)
      await fetchUsage(undefined, true)
      // `true`: the row this user clicked must come back re-read. Skipping this
      // because a tick was in flight would leave the marker (and the balance)
      // describing the account the panel was showing BEFORE the switch.
      await fetchAccountCredits(undefined, true)
      await fetchSessionBalance(undefined, true)
    } catch {
      if (mounted.current && sessionBalanceKeyRef.current === balanceKeyAtSwitch) {
        setFailed(true)
        if (balanceKeyAtSwitch !== undefined) {
          setSessionBalanceState({ key: balanceKeyAtSwitch, failed: true })
        }
      }
    } finally {
      if (mounted.current) setSwitchingId(undefined)
    }
  }

  /**
   * The header's REFRESH control: probe every account in this region.
   *
   * Named for the reader's outcome (this table, brought up to date) while the
   * work underneath is a probe batch. The distinction is not cosmetic: "refresh"
   * sounds like a free re-read of what the Host already knows, and what the Host
   * already knows is exactly the stale measurement we are trying to replace. The
   * hint says "probes each account" so the cost is not a surprise.
   *
   * THE ROW COLOURS ARE WHAT THIS PRODUCES. The dots and the "被限流 · 约 N 小时后"
   * lines in the table are not read from the upstream on every poll — they are
   * the last MEASUREMENT the Host persisted. Until something probes an account,
   * there is nothing to report and every row looks usable. That is why this
   * lives beside the settings control rather than in the pool card alone: this
   * table is where the reader sees the state, so this is where the question "is
   * this still true?" gets asked.
   *
   * The batch is SERIAL on the Host (one probe per account, with a gap), so it
   * streams NDJSON and each row is folded in the moment it lands. Waiting for
   * the whole stream would leave the row the user is watching wrong for as long
   * as the SLOWEST account takes — the dead-looking panel the streamed shape
   * exists to avoid. The re-read in `finally` then confirms the same facts from
   * the Host's own store, so the fold is a shortcut, never the record.
   */
  const testEveryAccount = useCallback(async (): Promise<void> => {
    if (activeRegion === undefined || testingRef.current) return
    testingRef.current = true
    if (mounted.current) {
      setTesting(true)
      setTestError(undefined)
      setFailed(false)
    }
    try {
      const response = await fetch(resolveRequestUrl(withWorkBuddyRegionAndAction(WORKBUDDY_POOL_PATH, activeRegion, 'test')), {
        method: 'POST',
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
      })
      let failure: string | undefined
      // Same content-type test the card uses: the streamed shape commits its
      // status on the first line, so a mid-batch failure arrives as a LINE, not
      // as a non-2xx response.
      if ((response.headers.get('content-type') ?? '').includes('ndjson')) {
        if (!response.ok) {
          failure = poolFailureText(t, { status: response.status })
        } else {
          await readNdjson(response.body, line => {
            const row = testRowOf(line)
            if (row !== undefined) {
              if (mounted.current) {
                setUsage(previous => (previous === undefined ? previous : withTestRow(previous, row, Date.now())))
              }
              return
            }
            const reason = line['reason']
            if (typeof reason !== 'string') return
            failure = poolFailureText(t, {
              status: 200,
              reason,
              error: typeof line['error'] === 'string' ? line['error'] : undefined,
            })
          })
        }
      } else {
        const body = await response.json().catch(() => undefined) as
          | { error?: string, reason?: string }
          | undefined
        if (!response.ok) {
          failure = poolFailureText(t, { status: response.status, reason: body?.reason, error: body?.error })
        }
      }
      if (mounted.current && failure !== undefined) setTestError(failure)
    } catch {
      // A transport failure. The rows keep their previous measurements rather
      // than being blanked: nothing was learned about them.
      if (mounted.current) setTestError(t('composer.refreshAccountsFailed'))
    } finally {
      testingRef.current = false
      if (mounted.current) setTesting(false)
      // `true`: a press must reach the upstream even if a timer tick is in
      // flight, and it claims the newest generation so its answer lands.
      await Promise.all([fetchUsage(undefined, true), fetchAccountCredits(undefined, true), fetchSessionBalance(undefined, true)])
    }
  }, [activeRegion, fetchUsage, fetchAccountCredits, fetchSessionBalance, t])

  /**
   * The header's page control: open this plugin's full page, then close.
   *
   * CLOSING IS PART OF THE JOB. The panel is portaled to `document.body` and
   * floats over the composer; navigating the centre column does not remove it, so
   * leaving it open would park a credits table on top of the page the user just
   * asked for. It is not reopened on return — a popover that comes back by itself
   * after navigation is a popover the user cannot get rid of.
   *
   * `false` (no route on this host) sets the panel's own error line rather than
   * doing nothing: a press that changes nothing on screen is indistinguishable
   * from a broken button, and the honest answer here is "this host has no way
   * there".
   */
  const openSettings = (): void => {
    const opened = onOpenSettings === undefined ? false : onOpenSettings()
    if (!opened) {
      setFailed(false)
      setSettingsFailed(true)
      return
    }
    setSettingsFailed(false)
    setOpen(false)
  }

  // Not this plugin's model: render nothing at all, so the composer row is
  // untouched while another provider is in use.
  //
  // The gate already filters, so in the shipped wiring this branch never fires.
  // It stays because this is a public component: a caller that forgets to check
  // must not get a WorkBuddy balance rendered next to another provider's model.
  if (owned === undefined) return null

  /**
   * The Host's own answer for this region, when the document carries one.
   *
   * The Host is the AUTHORITY on whether this readout is wanted, exactly as the
   * card's `creditsShownOn` treats it — and here it is also the fix for a defect
   * shipped in 4.3.0 (issue #46): the gate's decision rests on the settings
   * scope, which on a host whose describe mirror lands late was bound to a
   * namespace nothing serves. Every read of that scope is then `undefined`, and
   * the opt-out rule (`!== false`) reads "shown" forever — so unticking the
   * checkbox wrote correctly and changed nothing on screen.
   *
   * Checked AFTER the fetch rather than before it because the answer only
   * arrives with the document. The cost is one usage read for a readout the user
   * may have hidden, against a persistent wrong number on screen.
   */
  if (hostCreditsShownOf(usage) === false) return null
  if (hostCompactComposerOf(usage) === true) return null

  const signedIn = usage?.status === 'signed-in' ? usage : undefined
  const total = signedIn === undefined ? undefined : creditsOf(signedIn)
  // Issue #285: a rejected token leaves the region in `signed-out` with its
  // account list still attached (the accounts are on disk and exportable). That
  // is NOT "未登录" — telling the user so contradicted the account table the
  // settings card and export dialog both showed. Paint the account rows and a
  // short, honest explanation instead of the generic signed-out empty state.
  const signedOutDocument = usage !== undefined && usage.status === 'signed-out' ? usage : undefined
  const credentialRejected = signedOutDocument?.credentialRejected === true
  const signedOut = signedOutDocument !== undefined && !credentialRejected
  const valueText = total === undefined ? '—' : formatCredits(total)
  const label = t(activeRegion === 'cn' ? 'composer.pointsCn' : 'composer.pointsGlobal')
  // Session-scoped selected balance (only when the slot supplied a live session).
  // The displayed state is pinned to the current session+region key, so a value
  // from a previous session/region can never be rendered even for one frame
  // while the new read is in flight.
  const sessionScoped = session !== undefined && activeRegion !== undefined
  const sessionBalanceCurrent = sessionScoped && sessionBalanceKey !== undefined && sessionBalanceState?.key === sessionBalanceKey
    ? sessionBalanceState
    : undefined
  const sessionBalanceView = sessionBalanceCurrent?.value
  const sessionBalanceFailed = sessionBalanceCurrent?.failed === true || sessionBalanceView?.status === 'unavailable'
  const sessionBalancePending = sessionBalanceView?.status === 'pending'
  const sessionBalanceReady = sessionBalanceView?.status === 'ready'
  const sessionCredits = sessionBalanceReady && typeof sessionBalanceView?.credits === 'number'
    ? sessionBalanceView.credits
    : undefined
  const sessionPhase: 'loading' | 'pending' | 'unavailable' | 'manual' | 'auto' | 'follow' | undefined = !sessionScoped
    ? undefined
    : sessionBalanceCurrent === undefined
      ? 'loading'
      : sessionBalanceFailed
        ? 'unavailable'
        : sessionBalancePending
          ? 'pending'
          : sessionBalanceReady
            ? sessionBalanceView?.mode
            : 'unavailable'
  const sessionModeText = sessionBalanceReady && sessionBalanceView !== undefined
    ? t(sessionBalanceView.mode === 'manual'
      ? 'composer.sessionManual'
      : sessionBalanceView.mode === 'auto' ? 'composer.sessionAuto' : 'composer.sessionFollow')
    : undefined
  // Trigger value: in session scope NEVER fall back to the global usage total —
  // that number belongs to another account when the session picked its own.
  const triggerValueText = !sessionScoped
    ? valueText
    : sessionBalanceFailed
      ? t('composer.sessionUnavailable')
      : sessionBalancePending
        ? t('composer.sessionPending')
        : sessionCredits !== undefined ? formatCredits(sessionCredits) : '—'

  // The "· N 新模型" segment: which ids of this region's roster THIS machine
  // first saw inside the new-model window, as names. Rendered ONLY when
  // non-empty — a permanently-on "0 新模型" is background noise, and the value
  // is entirely in the rounds where there is something to say.
  // GATED AT THE SOURCE, not at each render site: the pill segment, the panel
  // section and the note all read these three values, so an empty list here
  // turns the whole feature off in one place and leaves no surface able to
  // disagree with another. `rosterSeenNote` is gated too — it exists only to
  // explain the history behind this segment, so it is noise when the segment
  // itself is off.
  const newModelsShown = hostNewModelsShownOf(usage)
  const newModelIds = newModelsShown ? newModelIdsOf(usage) : []
  const newModelNames = newModelIds.map(id => modelNameOf(signedIn?.models ?? [], id))
  // The trigger's hover answer: the first few names, then an ellipsis. Names,
  // not ids, because the count in the pill is a number and this is the one place
  // a reader can learn WHICH.
  const newModelTooltip = newModelNames.length === 0
    ? undefined
    : `${t('composer.newModelsTitle')}${newModelNames.slice(0, 3).join(t('composer.newModelsSep'))}${newModelNames.length > 3 ? '…' : ''}`
  // Present only when the on-disk first-sighting history is in a version this
  // build cannot read, so "no new models" is never the story for a file that was
  // simply not read.
  const rosterSeenNote = newModelsShown ? signedIn?.rosterSeenVersionNote : undefined

  /**
   * The table's rows: every account in this region, with its balance.
   *
   * The endpoint's answer is authoritative (it carries the figures). Before it
   * lands — or if it fails — fall back to the usage document's account list so
   * the switches are reachable immediately, showing `—` for the figure rather
   * than a spinner the user has to wait on.
   */
  const selectedId = accountCredits?.find(account => account.selected)?.id
    ?? (signedIn === undefined ? undefined : signedIn.accountId)
  const documentAccounts = signedIn?.accounts ?? signedOutDocument?.accounts ?? []
  // Full upstream name, or 「alias · full name」 (#541); never a masked name.
  const labelAccounts = documentAccounts.map(account => {
    const credit = accountCredits?.find(row => row.id === account.id)
    return {
      id: account.id,
      accountName: credit?.accountName ?? account.accountName,
      ...(credit?.alias ?? account.alias) === undefined ? {} : { alias: credit?.alias ?? account.alias },
      ...(credit?.ordinal ?? account.ordinal) === undefined ? {} : { ordinal: credit?.ordinal ?? account.ordinal },
    }
  })
  const accountLabels = accountDisplayLabels(labelAccounts, t)
  const accountLabelOf = (id: string | undefined, fallbackName: string | undefined): string =>
    accountDisplayLabel(accountLabels, id, fallbackName, t)
  const sourceRows: WorkBuddyWebAccountCredit[] = accountCredits
    ?? (documentAccounts.length === 0
      ? []
      : documentAccounts.map(account => ({
          id: account.id,
          accountName: account.accountName,
          ...account.alias === undefined ? {} : { alias: account.alias },
          ...account.ordinal === undefined ? {} : { ordinal: account.ordinal },
          selected: account.selected,
        })))
  const rows: WorkBuddyWebAccountCredit[] = sourceRows.map(row => {
    // The session's selected account is rendered from the SAME session read
    // the trigger used, so the trigger and its marked row cannot disagree
    // about one account's balance. Other rows keep the table's own figure.
    if (sessionScoped && sessionBalanceView?.accountId !== undefined && row.id === sessionBalanceView.accountId
      && sessionCredits !== undefined && row.credits !== sessionCredits) {
      return { ...row, credits: sessionCredits }
    }
    if (row.credits !== undefined) return row
    // The globally selected account's balance is already in the usage document
    // the legacy readout rendered; fall back to it when the table carried no
    // figure so the table cannot show "—" beside a number for the same account.
    if (row.id !== selectedId || total === undefined) return row
    return { ...row, credits: total }
  })
  const canSwitch = settingsScope !== undefined && settingsScope.getSnapshot().writable === true
  // Follow the same manual priority order the pool card shows. Read straight
  // from the settings snapshot rather than through a new prop: the order is
  // already persisted there, and threading it through the slot registration
  // would give the two surfaces independent sources — which is exactly how they
  // drifted apart. `getSnapshot()` is called at render time so a save made in
  // the pool card is picked up the next time this panel renders.
  //
  // The pool DOCUMENT wins when it carries an order, because that is the very
  // field the card sorts by. Reading the settings snapshot alone would let the
  // two lists disagree during the window where a save has reached the Host but
  // not the settings scope (and forever, on a Host that never reports it).
  // The settings scope stays as the fallback: it is all an older Host provides.
  const poolOrder = usage?.status === 'signed-in' ? usage.pool?.orderAccountIds : undefined
  const manualOrder = poolOrder !== undefined && poolOrder.length > 0
    ? poolOrder
    : settingsScope === undefined
      ? []
      : readOrderAccountIds(settingsScope.getSnapshot().value, activeRegion)
  const orderedRows = applyManualOrder(rows, manualOrder)
  // Keyed by account id, from the SAME document the pool card renders. Absent
  // when this Host has no pool support, in which case the credits row's own
  // `excludedBy` is all there is to go on.
  const poolById = new Map(
    (usage?.status === 'signed-in' ? usage.pool?.accounts ?? [] : []).map(account => [account.accountId, account]),
  )

  return (
    <span ref={rootRef} className="dsm-workbuddy-composer-credits">
      <button
        type="button"
        className="dsm-workbuddy-composer-credits-trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        data-session-mode={sessionPhase}
        onClick={() => { setOpen(!open) }}
      >
        {label} · {triggerValueText}
        {sessionModeText === undefined
          ? null
          : <span className="dsm-workbuddy-composer-credits-mode"> · {sessionModeText}</span>}
      </button>
      {newModelNames.length === 0
        ? null
        : (
          <button
            type="button"
            className="dsm-workbuddy-composer-credits-new"
            aria-haspopup="dialog"
            aria-expanded={open}
            title={newModelTooltip}
            onClick={() => { setRevealed(true); setOpen(true) }}
          >
            · {newModelNames.length} {t('composer.newModels')}
          </button>
        )}
      {open && createPortal(
        <div
          ref={panelRef}
          className="dsm-workbuddy-composer-panel"
          style={position ?? { visibility: 'hidden', left: 0, top: 0 }}
          role="dialog"
          aria-label={t('composer.panelTitle')}
        >
          <div className="dsm-workbuddy-composer-panel-head">
            <span className="dsm-workbuddy-composer-panel-title">
              {t(activeRegion === 'cn' ? 'composer.panelTitleCn' : 'composer.panelTitleGlobal')}
            </span>
            {/* Right-aligned: refresh, then settings. ONE wrapper owns
                `margin-left:auto` so the header stays title … [controls] and a
                host with no settings route (no button) still pins nothing oddly. */}
            <span className="dsm-workbuddy-composer-panel-actions">
              {/* Refresh sits LEFT of settings: it acts on the table below (a
                  local, repeatable action), while settings leaves the panel
                  entirely. Destructive/navigating controls go last so a press
                  meant for "bring this up to date" cannot land on "leave". */}
              <button
                type="button"
                className="dsm-workbuddy-composer-panel-refresh"
                // A running batch is its own disabled state; a credits read and
                // an account switch block it too, because all three write the
                // same table.
                disabled={testing || switchingId !== undefined}
                title={t('composer.refreshHint')}
                aria-label={t('composer.refreshHint')}
                onClick={() => { void testEveryAccount() }}
              >
                {/* A circular arrow that SPINS while the batch runs: a disabled
                    button with an unchanged label reads as a broken one, and a
                    serial batch is long enough that "did my press land?" is a
                    real question. `aria-hidden` because the label below already
                    names the action and the button carries an aria-label. */}
                <svg
                  className={testing
                    ? 'dsm-workbuddy-composer-panel-refresh-icon dsm-workbuddy-composer-panel-refresh-icon-spin'
                    : 'dsm-workbuddy-composer-panel-refresh-icon'}
                  viewBox="0 0 16 16"
                  width="12"
                  height="12"
                  fill="none"
                  aria-hidden="true"
                  focusable="false"
                >
                  <path
                    d="M13.3 8a5.3 5.3 0 1 1-1.55-3.75"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                  />
                  <path
                    d="M13.4 2.2v2.9h-2.9"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
                <span className="dsm-workbuddy-composer-panel-refresh-label">
                  {testing ? t('composer.refreshing') : t('composer.refresh')}
                </span>
              </button>
              {onOpenSettings === undefined
                ? null
                : (
                  <button
                    type="button"
                    className="dsm-workbuddy-composer-panel-settings"
                    title={t('composer.openSettingsHint')}
                    onClick={openSettings}
                  >
                    {/* A gear, because the label is one word and a one-word
                        underlined link reads as body text that happens to be
                        clickable. `aria-hidden`: the button's own text already
                        names it, so the icon must not be announced twice. */}
                    <svg
                      className="dsm-workbuddy-composer-panel-settings-icon"
                      viewBox="0 0 16 16"
                      width="12"
                      height="12"
                      fill="none"
                      aria-hidden="true"
                      focusable="false"
                    >
                      {/* 1.5px stroke, not 1.3: measured at 11px the gear's
                          teeth blurred into a grey disc, so the icon read as a
                          smudge next to the label. 12px + 1.5 keeps the teeth
                          legible at this size — the shape is the affordance. */}
                      <path
                        d="M8 10.2a2.2 2.2 0 1 0 0-4.4 2.2 2.2 0 0 0 0 4.4Z"
                        stroke="currentColor"
                        strokeWidth="1.5"
                      />
                      <path
                        d="M12.9 9.6a1.2 1.2 0 0 0 .24 1.32l.04.04a1.4 1.4 0 1 1-1.98 1.98l-.04-.04a1.2 1.2 0 0 0-1.32-.24 1.2 1.2 0 0 0-.72 1.1v.12a1.4 1.4 0 1 1-2.8 0v-.07a1.2 1.2 0 0 0-.78-1.1 1.2 1.2 0 0 0-1.32.24l-.04.04a1.4 1.4 0 1 1-1.98-1.98l.04-.04a1.2 1.2 0 0 0 .24-1.32 1.2 1.2 0 0 0-1.1-.72h-.12a1.4 1.4 0 1 1 0-2.8h.07a1.2 1.2 0 0 0 1.1-.78 1.2 1.2 0 0 0-.24-1.32l-.04-.04a1.4 1.4 0 1 1 1.98-1.98l.04.04a1.2 1.2 0 0 0 1.32.24h.05a1.2 1.2 0 0 0 .72-1.1v-.12a1.4 1.4 0 1 1 2.8 0v.07a1.2 1.2 0 0 0 .72 1.1 1.2 1.2 0 0 0 1.32-.24l.04-.04a1.4 1.4 0 1 1 1.98 1.98l-.04.04a1.2 1.2 0 0 0-.24 1.32v.05a1.2 1.2 0 0 0 1.1.72h.12a1.4 1.4 0 1 1 0 2.8h-.07a1.2 1.2 0 0 0-1.1.72Z"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                    <span className="dsm-workbuddy-composer-panel-settings-label">
                      {t('composer.openSettings')}
                    </span>
                  </button>
                )}
            </span>
          </div>
          {sessionScoped
            ? (
              <p className="dsm-workbuddy-composer-panel-session" role="status" data-session-mode={sessionPhase}>
                <span className="dsm-workbuddy-composer-panel-session-label">{t('composer.sessionLabel')}</span>
                <span className="dsm-workbuddy-composer-panel-session-value">
                  {sessionBalanceCurrent === undefined
                    ? '—'
                    : sessionBalanceFailed
                      ? t('composer.sessionUnavailable')
                      : sessionBalancePending
                        ? t('composer.sessionPending')
                        : sessionBalanceReady
                          ? `${accountLabelOf(sessionBalanceView?.accountId, sessionBalanceView?.accountName)} · ${sessionModeText ?? ''}`
                          : '—'}
                </span>
                <span className="dsm-workbuddy-composer-panel-session-hint">{t('composer.globalSwitchHint')}</span>
              </p>
            )
            : null}
          {settingsFailed
            ? <p className="dsm-workbuddy-composer-panel-error" role="status">{t('composer.openSettingsFailed')}</p>
            : null}
          {testError === undefined
            ? null
            : <p className="dsm-workbuddy-composer-panel-error" role="status">{testError}</p>}
          {signedOut
            ? <p className="dsm-workbuddy-composer-panel-empty">{t('composer.signedOut')}</p>
            : rows.length === 0
              ? <p className="dsm-workbuddy-composer-panel-empty">{t('composer.noAccounts')}</p>
              : (
                <>
                {credentialRejected
                  ? <p className="dsm-workbuddy-composer-panel-empty">
                      {signedOutDocument?.recovery?.usableAccount === undefined
                        ? t('composer.credentialRejectedReLogin')
                        : t('composer.credentialRejectedSwitch', {
                            accountName: accountLabelOf(
                              signedOutDocument.recovery.usableAccount.accountId,
                              signedOutDocument.recovery.usableAccount.accountName,
                            ),
                          })}
                    </p>
                  : null}
                <table className="dsm-workbuddy-composer-panel-table">
                  <thead>
                    <tr>
                      <th scope="col">{t('composer.account')}</th>
                      <th scope="col" className="dsm-workbuddy-composer-panel-num">{t('composer.credits')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {orderedRows.map(row => {
                      const current = row.id === selectedId
                      const displayName = accountLabelOf(row.id, row.accountName)
                      // Availability comes from the POOL document, when this
                      // session has one. That is the same array the pool card
                      // renders, so the dot and the wording below are derived
                      // from one object rather than two readings of one fact.
                      // The credits endpoint's own `excludedBy` is the fallback
                      // for a Host without pool support.
                      const poolRow = poolById.get(row.id)
                      // "Which row is live?" comes from the SAME document as the
                      // state, when that document exists: the pool card marks its
                      // current row from `pool.accounts[].current`, and reading the
                      // credits endpoint's `selected` flag instead would let the
                      // green dot and the highlighted card row point at two
                      // different accounts. `current` (the selected-id form) stays
                      // for the switch button, which must agree with what the
                      // credits endpoint reports it can switch from.
                      //
                      // PREFERRED, not merged: when the two disagree the pool
                      // document wins, because it is the object the state beside
                      // the dot came from. OR-ing them would mark two rows live at
                      // once — which is how a "which one is in use?" question gets
                      // a wrong answer at exactly the moment it matters.
                      //
                      // AND `live` IS WHAT PAINTS THE ROW. The row highlight and
                      // the switch button used `current` while the text used
                      // `live`, so the two could visibly disagree: with the pool
                      // rotating, the highlight sat on the serving account and
                      // 「当前选用」 on the saved one (reported). One question, one
                      // answer — everything on this row reads `live`; `current`
                      // survives only where it is genuinely about the OTHER
                      // question (which account this endpoint reports it can
                      // switch FROM), i.e. the button's disabled state.
                      const live = poolRow === undefined ? current : poolRow.current
                      const availability = {
                        ...(poolRow ?? { excludedBy: row.excludedBy, probe: undefined }),
                        checkinSupported: usage?.status === 'signed-in' && usage.pool?.checkinSupported === true,
                      }
                      // Why this account cannot serve right now, in the same
                      // WHAT the row prints, and what it only whispers.
                      //
                      // Printed: the reason and the wait — "被限流 · 约 6 小时后".
                      // The absolute instant used to be printed here too, between
                      // the two, and the owner asked for it to go: at that width
                      // the line read as a log entry ("被限流 · 10/19, 01:32 之后
                      // 可再用 · 约 6 小时后") next to a column that is only trying
                      // to show a balance, and the date was the part nobody needed
                      // to act on.
                      //
                      // Kept, not deleted: the row's `title` still carries the
                      // full sentence from `availabilityLine` — absolute instant
                      // included — so hovering still answers "when exactly". The
                      // dot alone could not: it is aria-hidden, and a colour is
                      // not a reason.
                      const usable = stateTone(availability) === 'ok'
                      // Printed: "当前选用" for the selected row, and/or the reason
                      // it cannot serve, in the short form ("被限流 · 约 6 小时后").
                      //
                      // TWO spans, not one line: these two facts are different
                      // kinds of message and the owner asked for the selection to
                      // be green. In one span both inherited the mark's amber, so
                      // "当前选用" — a statement of fact, not a problem — was
                      // painted in the problem colour. Each gets its own class
                      // and its own tone; the separator is drawn in CSS so the
                      // plain-text reading of the line is unchanged.
                      // In session scope the live row is the GLOBAL selection; label it
                      // 「全局选用」 so it cannot contradict the session marker beside it.
                      const currentMark = live ? t(sessionScoped ? 'composer.globalCurrent' : 'composer.current') : undefined
                      const reasonMark = usable ? undefined : availabilityMark(t, availability)
                      // The credits that are about to lapse (issues #263, #346).
                      //
                      // Still keyed off an AMOUNT and nothing else: absent
                      // whenever the balance itself is absent — an account
                      // nobody measured must not claim "nothing is lapsing" —
                      // and a bare date never triggers it, because the nearest
                      // deadlines span ALL packages, so a row with nothing
                      // lapsing can still carry one. Printing a warning off
                      // that would be the removed plain date line all over
                      // again (5.20.22).
                      //
                      // The amount is now the SUM of one-off expiries and
                      // monthly resets, from the shared rule in `credit-lapse`
                      // (#346): the card's banner and the pool row print the
                      // same figure for the same account, and the ranking's own
                      // reason for promoting an account is finally visible
                      // here too.
                      const lapsed = lapsingOf(row.credits, row)
                      const lapsing = lapsed === undefined
                        ? undefined
                        : t('row.poolCreditSoon', { count: formatCredits(lapsed.amount) })
                      // The instant goes into the title ONLY. On the row it was
                      // a second line of date on every account — the exact thing
                      // 5.20.22 took back out of the pool table. The amount is
                      // what is actionable; the date answers "when", and that
                      // question is asked by hovering.
                      const soonest = lapsed?.earliestMs === undefined
                        ? undefined
                        : t('composer.creditSoonHint', { time: formatShortClock(lapsed.earliestMs) })
                      // Whispered: the same facts with the absolute instant, so
                      // hovering still answers "when exactly" and a screen reader
                      // on the row header hears the whole sentence.
                      // #352: a hover-only lookup of the next one-off expiry,
                      // however far out — a query, never a warning, so a months-away
                      // date never turns into a visible banner.
                      const nextExpiryHint = row.nextExpiry === undefined
                        ? undefined
                        : t('row.nextExpiryHint', {
                            amount: formatCredits(row.nextExpiry.amount),
                            time: formatShortClock(row.nextExpiry.atMs),
                          })
                      // Which rule picked this row for THIS session: manual
                      // preference, automatic binding, or followed global. Same
                      // wording the trigger renders, so the two surfaces mark
                      // the same account with the same fact.
                      const sessionMark = sessionScoped && sessionBalanceView?.accountId !== undefined
                        && row.id === sessionBalanceView.accountId
                        ? sessionBalanceFailed
                          ? t('composer.sessionUnavailable')
                          : sessionBalanceReady ? sessionModeText : undefined
                        : undefined
                      const spoken = detailLine(
                        currentMark,
                        sessionMark,
                        usable ? undefined : availabilityLine(t, availability),
                        soonest,
                        nextExpiryHint,
                      )
                      const whoLabel = spoken === undefined
                        ? displayName
                        : `${displayName} — ${spoken}`
                      return (
                        <tr
                          key={row.id}
                          className={live ? 'dsm-workbuddy-composer-panel-row-current' : undefined}
                          title={spoken}
                        >
                          <th scope="row" aria-label={whoLabel}>
                            <button
                              type="button"
                              className="dsm-workbuddy-composer-panel-switch"
                              disabled={!canSwitch || switchingId !== undefined || live}
                              title={t('composer.switchTo', { account: displayName })}
                              aria-label={t('composer.switchTo', { account: displayName })}
                              onClick={() => { void switchTo(row.id) }}
                            >
                              <span className={dotClass(availability)} aria-hidden="true" />
                              <span className="dsm-workbuddy-composer-panel-who">
                                <span className="dsm-workbuddy-composer-panel-name">{displayName}</span>
                                {currentMark === undefined && sessionMark === undefined && reasonMark === undefined
                                  ? null
                                  : (
                                      <span className="dsm-workbuddy-composer-panel-mark">
                                        {currentMark === undefined
                                          ? null
                                          : <span className="dsm-workbuddy-composer-panel-mark-current">{currentMark}</span>}
                                        {sessionMark === undefined
                                          ? null
                                          : <span className="dsm-workbuddy-composer-panel-mark-session">{sessionMark}</span>}
                                        {reasonMark === undefined
                                          ? null
                                          : <span className="dsm-workbuddy-composer-panel-mark-reason">{reasonMark}</span>}
                                      </span>
                                    )}
                              </span>
                            </button>
                          </th>
                          <td className="dsm-workbuddy-composer-panel-num">
                            {row.credits === undefined ? '—' : formatCredits(row.credits)}
                            {/* On its OWN line, under the figure: the column is
                                right-aligned and tabular, so stacking keeps
                                every balance flush in one column with its
                                warning beneath, instead of the figure being
                                pushed left by a neighbour's text. */}
                            {lapsing === undefined
                              ? null
                              : <span className="dsm-workbuddy-composer-panel-soon">{lapsing}</span>}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
                </>
              )}
          <div className="dsm-workbuddy-composer-panel-foot">
            <span>
              {t('composer.lastRefresh')} {lastRefresh === undefined ? '—' : formatClock(lastRefresh)}
            </span>
          </div>
          {newModelNames.length === 0 && rosterSeenNote === undefined
            ? null
            : (
                <div className="dsm-workbuddy-composer-panel-new">
                  {newModelNames.length === 0
                    ? null
                    : (
                        <>
                          <p
                            ref={newRowRef}
                            tabIndex={-1}
                            aria-label={`${t('composer.newModelsTitle')}${newModelNames.join(t('composer.newModelsSep'))}`}
                            className={revealed
                              ? 'dsm-workbuddy-composer-panel-new-row dsm-workbuddy-composer-panel-new-row-revealed'
                              : 'dsm-workbuddy-composer-panel-new-row'}
                          >
                            <span className="dsm-workbuddy-composer-panel-new-label">{t('composer.newModelsRow')}</span>
                            <span className="dsm-workbuddy-composer-panel-new-list">{newModelNames.join(t('composer.newModelsSep'))}</span>
                          </p>
                          <p className="dsm-workbuddy-composer-panel-note">{t('composer.newModelsNote')}</p>
                        </>
                      )}
                  {rosterSeenNote === undefined ? null : <p className="dsm-workbuddy-composer-panel-note">{rosterSeenNote}</p>}
                </div>
              )}
          {failed ? <p className="dsm-workbuddy-composer-panel-error" role="status">{t('composer.refreshFailed')}</p> : null}
          {/* The batch's own line, not `failed`: a probe that was refused is a
              different claim from "the credits read failed", and sharing the
              flag would print one over the other. */}
          {testError === undefined
            ? null
            : <p className="dsm-workbuddy-composer-panel-error" role="status">{testError}</p>}
        </div>,
        document.body,
      )}
    </span>
  )
}
