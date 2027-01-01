/**
 * The account pool's card section.
 *
 * 参考：`WorkBuddyCard.tsx` 的既有写法 —— 草稿态 + dirty 标记 + 「保存/放弃」、
 *   60 秒轮询、`writeField` 验证写入，全部沿用；样式类名继续用
 *   `dsm-workbuddy-*` 前缀，好让这一块与卡片其余部分共用同一套外观语言。
 * 改动：把「账号池」这一整块独立成模块。原因是它有三条别的区块没有的规则，
 *   放在卡片里会被淹没：
 *
 *   1. **一种状态、两套写入。** 偏好（启用、目标模型、成员）走草稿 + 保存
 *      （保存成功才丢弃草稿）；**测试结果**是运行时事实，由 Host 在批量测试后
 *      自动落盘，绝不经这个保存按钮。把它们混在一起，一次「保存」就会用旧草稿
 *      覆盖刚测出的结果。
 *   2. **免费模型可能不存在。** 国内版静态目录不带倍率，所以「自动挑免费模型」
 *      在国内版首次刷新前会挑到空。此时**不回退到收费模型**，而是如实说明并
 *      停用测试按钮。
 *   3. **签到只在有它的区域出现。** 海外区域没有签到，按钮与那一列都不渲染；
 *      Host 侧同样拒绝该动作，免得留下一个界面看不见、接口却还能打的死角。
 *
 * @module dsh-connect-workbuddy/client/AccountPool
 */

import { resolveRequestUrl } from './request-url.ts'
import { applyManualOrder } from './manual-order'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createElement as h } from 'react'
import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  WORKBUDDY_BENEFIT_CLAIM_PATH,
  WORKBUDDY_GITHUB_URL,
  WORKBUDDY_PLAN_URL,
  WORKBUDDY_POOL_ACCOUNT_PARAM,
  WORKBUDDY_POOL_PATH,
  withWorkBuddyRegion,
  withWorkBuddyRegionAndAction,
} from '../status-paths.ts'
import type {
  WorkBuddyWebPool,
  WorkBuddyWebPoolModel,
  WorkBuddyWebPoolAccount,
  WorkBuddyWebPoolCheckinRow,
  WorkBuddyWebPoolTestRow,
  WorkBuddyWebProbeOutcome,
  WorkBuddyWebRegion,
} from '../status-paths.ts'
import type { TravelRow as WorkBuddyWebPoolTravelRow } from '../growth-travel.ts'
import { exclusionText } from './exclusion-text.ts'
import { availabilityLine, formatShortClock, outcomeOk, probeReasonText, stateColor } from './account-state.ts'
import { formatCredits } from './credit-format.ts'
import { lapsingOf } from './credit-lapse.ts'
import { credentialOwnerText, credentialValidity, credentialValidityText } from './credential-validity.ts'
import { BusyOverlay } from './BusyOverlay.tsx'
import { CreditDetailButton } from './CreditDetailButton.tsx'
import { DeviceModeBlockedDialog, DeviceProfileDialog } from './DeviceProfileDialog.tsx'
import type { RealTierAvailability, WorkBuddyDeviceDerived, WorkBuddyDeviceMode, WorkBuddyDeviceProfile } from './device-profile.ts'
import type { WorkBuddySettingsKey } from './locales.ts'
import type { Translate } from './searched-paths.ts'
import { readNdjson } from './ndjson.ts'
import { inlineProbeReason } from './probe-reason.ts'
import { probeAgeText, probeSourceText } from './probe-age.ts'
import { PROBE_INPUT_TOKEN_CHOICES } from '../probe.ts'
import {
  announcedBatchCount,
  draftBaseFor,
  effectiveMemberIds,
  ghostMembers as ghostMemberLabels,
  ghostNameList,
  poolFailureText,
  usableMemberIds,
  allMembersBlockedByModel,
} from './pool-state.ts'
import { isFileContentionWriteError, writePoolPreferences } from './account-selection.ts'
import type { WorkBuddyAccountScope } from './account-selection.ts'
import { regionsMapOf } from '../status-paths.ts'
import { AccountAliasEditor } from './AccountAliasEditor.tsx'
import { accountDisplayLabel, accountDisplayLabels } from './account-labels.ts'

/** One line in the pool's activity log. */
interface PoolLogEntry {
  atMs: number
  text: string
  tone: 'ok' | 'warn' | 'error' | 'info'
}

/** The preferences the card edits as a draft. */
export interface PoolPreferences {
  enabled: boolean
  cascadeGuard: boolean
  autoWaitForReset: boolean
  targetModelId: string
  /**
   * Tokens each test probe sends; `0` means the host's measured default.
   *
   * Spelled `0` rather than optional so the controlled `<select>` has a real
   * value to bind: a dropdown whose current value is `undefined` falls back to
   * showing its first option, which would claim "10K" for a user who never
   * chose a size. The host accepts `0` as "default" for exactly this reason.
   */
  probeInputTokens: number
  /**
   * The account ids checked into this pool.
   *
   * An explicit opt-in with NO default: the batch actions claim rewards and
   * spend credits on real accounts, so membership is the user's decision rather
   * than a consequence of which sign-ins exist on this machine. An unchecked
   * account is listed but never touched.
   */
  memberAccountIds: readonly string[]
  /**
   * Credit safety line (issue #376): skip an account whose last-read balance is
   * below this value. `0` (draft value for an unset/older profile) disables it.
   * Draft field — takes effect on Save, like every other pool preference.
   */
  creditFloor: number
  /**
   * Expiring-soon window in days (default 3; 0 disables the at-risk preference).
   * Draft field — takes effect on Save, like every other pool preference.
   */
  expiringSoonDays: number
  /**
   * Manual priority order for member ids.
   *
   * Unlike membership, ORDER matters: the pool spends these in sequence, so a
   * swapped pair is a real edit. Empty means "no manual ordering — let the credit
   * policy decide", which is exactly what an older profile that never persisted
   * this field reads as.
   */
  orderAccountIds: readonly string[]
  /**
   * Whether the plugin claims the daily check-in by itself (issue #191).
   *
   * A DRAFT field like the rest: it takes effect on Save, so the switch never
   * claims a background job is running before the write landed.
   */
  autoCheckin: boolean
  /** Auto-redeem claimable growth tiers (issue #286). Draft, opt-in. */
  growthRedeem: boolean
  /** Auto-light "active today" via ACP (issue #286). Draft, opt-in. */
  growthActivity: boolean
  /** Auto-advance domestic Buddy cat travel (issue #463). Draft, opt-in. */
  growthTravel: boolean
  /**
   * Refresh this region's logins EARLY while they are close to expiring. Draft, opt-OUT.
   *
   * A peer of the three reward switches, not a sub-option of check-in: it covers
   * every renewable pool member (consumer and enterprise alike) in its
   * background pass and runs on its own clock, so it keeps working on days when
   * the rewards were already settled. Desktop and imported credentials are
   * read-only; legacy unknown records are renewable. The on-use gate is region-wide, including
   * manually selected non-pool accounts. Off stops early renewal on every path
   * in this region; an expired plugin login is still refreshed on demand.
   */
  refreshCredentials: boolean
  /**
   * Per-account test model, keyed by account id (issue #61).
   *
   * A MAP rather than a scalar because `6004` is an account × model condition:
   * the model a test must use is the one the user actually chats with on THAT
   * account. An absent entry means "follow `targetModelId`", so a profile that
   * never uses this setting behaves exactly as before.
   */
}

export interface AccountPoolProps {
  t: Translate
  region: WorkBuddyWebRegion
  /**
   * The pool state to render. A real Host answer is used normally; in
   * `managementOnly` mode this is the caller's neutral account projection
   * because a signed-out document carries no pool block.
   */
  pool?: WorkBuddyWebPool
  /**
   * Render only the account roster and its add/remove actions.
   *
   * A signed-out document carries the local accounts but no pool answer. When
   * this component has never seen that answer for the region, inventing a
   * complete pool would display defaults as if they were the saved
   * configuration — and on an older Host it would expose a feature the Host
   * does not have. The management-only view keeps the one operation the
   * signed-out user certainly needs (removing a bad local account) without
   * claiming anything about pool preferences.
   */
  managementOnly?: boolean
  settingsScope?: WorkBuddyAccountScope
  /**
   * Whether the SAME card's other save (the model list) is in flight.
   *
   * Both saves write into one region slot, and the Host's `__save` merges
   * PER-REGION — so two saves running at once can interleave on a stale slot
   * and the later write can revert the earlier one while both report success.
   * While one is in flight the other's button is disabled, which makes the
   * race impossible rather than merely unlikely.
   */
  siblingBusy?: boolean
  /**
   * Reports whether THIS section's save is in flight, so the model list's save
   * can be held off for the same reason. Fired on change and on unmount with
   * `false`.
   */
  onBusyChange?: (busy: boolean) => void
  /**
   * Re-read this machine's local sign-ins.
   *
   * Lives here because the pool's member table is where accounts are managed:
   * a new sign-in shows up as a row to tick, so "look again" belongs beside the
   * rows rather than in the card's status header. The compact never-opened
   * signed-out screen keeps its own copy; the management-only view renders
   * this one beside the roster it is refreshing.
   */
  onRescan?: () => void
  /** A rescan is in flight; the button reports it rather than looking inert. */
  rescanning?: boolean
  /**
   * Switch the account that serves this region.
   *
   * Rendered ONLY while the pool is off: that is the mode where the user's own
   * choice is what serves, so it is the only mode where changing it means
   * anything. With the pool on the ranking decides, and a picker would be a
   * control that changes nothing — which is exactly why it was removed from the
   * card header. It lives in this section so account handling stays in one place.
   */
  onSelectAccount?: (accountId: string) => void
  /** A selection write is in flight; the picker is held until it lands. */
  selectingAccount?: boolean
  /**
   * Called after a successful save. The `pool` prop comes from the usage
   * route, so without a re-read the card would render the PREVIOUS pool state
   * while the draft was already discarded — the save would look like it did
   * nothing until the next poll.
   *
   * THE DRAFT IS NOT HELD UNTIL THE RE-READ SUCCEEDS (5.8.0, issue #131). It
   * used to be: the sections kept the draft until this promise resolved `true`,
   * and `false` meant "stale, keep it". That was the bug — the re-read depends on
   * a network round trip that can be slow or fail, and the settings were already
   * written and verified by then, so a slow refresh held a permanent "saving…"
   * spin over work that had landed.
   *
   * The 5.8.0 contract is: the draft is discarded IMMEDIATELY after the VERIFIED
   * write, and this callback only drives the DISPLAY refresh. `false` therefore
   * means "stored, but the panel could not re-read it" and is surfaced as its own
   * status line (`row.poolSavedStaleRefresh`), never as a save failure — it must
   * not reuse `row.poolSaveFailed`, because "保存失败" was demonstrably untrue
   * there. The accepted trade is a short window in which the rows still show the
   * pre-save values; the alternative (locking the button on a failed refresh) is
   * worse and was the reported defect.
   */
  onSaved?: () => void | Promise<boolean>
  /**
   * Called after a batch action (check in / test) has changed the Host's state.
   *
   * A batch claims credits and writes probe results, but the panel's numbers
   * come from the usage route — so without a re-read the card kept showing the
   * credits from BEFORE the check-in until the next 60-second poll, and a
   * freshly measured probe outcome stayed invisible. The pool section does not
   * own that fetch, so it asks the card for it, exactly as a save does.
   *
   * RETURNS A PROMISE when the caller can report when the fresh snapshot has
   * landed. A row removal keeps its veil up until then: the row is still on
   * screen while the re-read is in flight, and dismissing the veil before the
   * fresh props arrive is precisely what made a delete look like it had not
   * happened. For a removal, resolving `false` means the read failed after the
   * Host committed the write; resolving `true` means the fresh snapshot was
   * applied. The legacy synchronous `void` and `Promise<void>` forms resolve
   * with no outcome and remain unobserved, because treating every void promise
   * as a failure would break callers that only signal completion.
   */
  onRefresh?: () => void | Promise<void | boolean>
  /**
   * Account-ADDING and account-MIGRATION controls, rendered inside the pool
   * settings block, ABOVE the preference rows.
   *
   * They live here rather than in the card header because both are account
   * management, and the pool's member table is where accounts are managed.
   * They sit above the "preferences, saved on save" note on purpose: QR
   * sign-in and import/export take effect IMMEDIATELY and have no draft, so
   * under that note they would imply a Save button that does nothing for them.
   *
   * Passed as ready-made nodes so this section does not own their state: each
   * component already keeps its own phase. The compact never-opened signed-out
   * screen renders the same pair directly; after the workspace opens, this
   * section owns it, including the management-only view.
   */
  accountTools?: ReactNode
  /** Session/subtask defaults, rendered inside the advanced settings block. */
  sessionAccount?: ReactNode
  /**
   * 设备头档位与每账号覆盖值（`src/client/device-profile.ts`）。
   *
   * 四个一起可选：一个没有挂 `/device-profile` 路由的 Host 不会传它们，这时
   * 切换项与齿轮整块都不渲染——显示一个点不动的控件，比不显示更糟。
   */
  deviceMode?: WorkBuddyDeviceMode
  deviceProfiles?: Readonly<Record<string, WorkBuddyDeviceProfile>>
  /**
   * 「真实值」档在这台机器上能不能真的工作（Host 判定）。
   *
   * 缺席 = 老 Host 没这一项，此时**不禁用**任何东西：读不到就替用户做决定，会让
   * 一个本来可用的功能在旧宿主上凭空消失。
   */
  realTier?: RealTierAvailability
  /**
   * accountId → 留空时真正会发出的那一对 id（Host 算好送来）。
   *
   * 缺席时弹窗只说"派生值不可用"，不会凭空给一个数字：显示一个和线上不一致的
   * id，比不显示危险得多。
   */
  deviceDerived?: Readonly<Record<string, WorkBuddyDeviceDerived>>
  onDeviceModeChange?: (mode: WorkBuddyDeviceMode) => void | Promise<unknown>
  /**
   * 保存一个账号的覆盖值。`''` 表示清空该项（回到派生值）。
   *
   * 抛错表示没写成功：面板会把消息留在弹窗里并让它保持打开，用户不必重填。
   */
  onSaveDeviceProfile?: (accountId: string, values: { machineId: string, sessionId: string }) => Promise<void>
}

/** How many activity lines are kept; the oldest are dropped. */
const LOG_LIMIT = 60

/**
 * Activity logs, kept per region OUTSIDE the component.
 *
 * The card unmounts its whole body when collapsed (`WorkBuddyCard.tsx:832`
 * renders it only while `open`), and again whenever a poll briefly leaves the
 * region unsigned-in. Component state therefore lost the entire log on every
 * collapse. Holding it here keeps the history across remounts and across tab
 * switches.
 */
const logStore = new Map<WorkBuddyWebRegion, readonly PoolLogEntry[]>()

type RefreshOutcome = 'unobserved' | 'applied' | 'failed'

const NO_ACCOUNT_IDS: ReadonlySet<string> = new Set()

/**
 * Await the parent's display refresh without conflating it with the write that
 * preceded it.
 *
 * Production wraps `refreshUsage` into a boolean because that function reports
 * failure by resolving `undefined`. A rejection is still an observable refresh
 * failure. The legacy fire-and-forget and `Promise<void>` forms deliberately
 * remain "unobserved": callers that only signal completion must not turn a
 * completed write into a reported failure.
 */
async function observeRefresh(onRefresh: AccountPoolProps['onRefresh']): Promise<RefreshOutcome> {
  if (onRefresh === undefined) return 'unobserved'
  let pending: void | Promise<void | boolean>
  try {
    pending = onRefresh()
  } catch {
    return 'failed'
  }
  if (pending === undefined) return 'unobserved'
  try {
    const result = await pending
    return result === false
      ? 'failed'
      : result === true ? 'applied' : 'unobserved'
  } catch {
    return 'failed'
  }
}

/**
 * Whether two id sets are equal, ignoring order.
 *
 * The membership compare must not depend on click order: re-selecting the same
 * accounts in a different sequence is not an edit, and treating it as one would
 * light up "unsaved changes" for a no-op.
 */
function sameIds(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  const wanted = new Set(right)
  return left.every(id => wanted.has(id))
}

/**
 * Whether two id lists are equal IN ORDER.
 *
 * Unlike `sameIds`, position matters: manual priority is order-sensitive, so a
 * swapped pair is a real change and must light up "unsaved changes". A set
 * comparison here would treat reordering as a no-op and drop the user's sort.
 */
function sameOrder(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  return left.every((id, index) => id === right[index])
}

function formatNumber(value: number): string {
  return formatCredits(value)
}

/**
 * One small line-icon for a day-state stamp (issue #286): check = checked in,
 * gift = tier redeemed, bolt = active today. Drawn inline with `currentColor`
 * so the green CSS token carries through; `aria-hidden` because the wrapping
 * span already carries role=img + aria-label + title tooltip.
 */
function dayStateIcon(kind: 'check' | 'gift' | 'bolt'): ReturnType<typeof h> {
  const shared = {
    width: 12,
    height: 12,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.6,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true,
    focusable: 'false',
  }
  if (kind === 'check') {
    return h('svg', shared, h('path', { d: 'M3 8.5l3.2 3.2L13 5' }))
  }
  if (kind === 'gift') {
    return h('svg', shared,
      h('rect', { x: 2.5, y: 6.5, width: 11, height: 7, rx: 1 }),
      h('path', { d: 'M2 6.5h12M8 6.5V13.5' }),
      h('path', { d: 'M8 6.5C6 6.5 5 6 5 4.8c0-.9.9-1.5 1.8-1.2C8 4 8 6.5 8 6.5zM8 6.5c2 0 3-.5 3-1.7 0-.9-.9-1.5-1.8-1.2C8 4 8 6.5 8 6.5z' }),
    )
  }
  return h('svg', shared, h('path', { d: 'M9 2L4 9h3.2L6.5 14 12 7H8.8L9 2z' }))
}

function formatClock(value: number): string {
  return new Intl.DateTimeFormat(undefined, {
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(value))
}

/**
 * The pool section.
 *
 * Renders nothing without a pool projection. The card normally omits it on an
 * older Host with no pool feature; `managementOnly` is the deliberate exception
 * for a signed-out account roster, where the caller supplies a neutral
 * projection so delete controls survive without displaying invented preferences.
 */
export function AccountPool(props: AccountPoolProps): ReturnType<typeof h> | null {
  const { t, region, pool, managementOnly, settingsScope, siblingBusy, onBusyChange, onSaved, onRefresh, onRescan, rescanning, onSelectAccount, selectingAccount, accountTools, sessionAccount } = props
  const { deviceMode, deviceProfiles, deviceDerived, onDeviceModeChange, onSaveDeviceProfile, realTier } = props
  /**
   * 「真实值」能不能用。`undefined`（老 Host 没这一项）必须落到 `true`——读不到就
   * 禁用等于替用户取消一个可能可用的功能。
   */
  const realTierUsable = realTier === undefined ? true : realTier.state === 'available'
  /** 当前正停在「真实值」但它已经不可用：把说明换成"用不了"，而不是宣传语。 */
  const modeHintBlocked = realTierUsable === false && deviceMode === 'real'
  const [draft, setDraft] = useState<PoolPreferences | null>(null)
  /**
   * Alias values written from this page, applied immediately until the Host
   * catches up. `base` is the prop value at write time: while the Host still
   * reports that value the override stays visible; once it reports the stored
   * value (or any newer external value) the override retires (#541).
   * `null` = cleared (fall back to the full name / numbered default).
   */
  const [aliasOverrides, setAliasOverrides] = useState<Record<string, { value: string | null; base: string | undefined }>>({})
  // Which account row currently has its alias popconfirm open, and where the
  // pencil button sits in the viewport. One at a time, anchored to that button.
  const [aliasEditing, setAliasEditing] = useState<{
    accountId: string
    anchor: { top: number; left: number; bottom: number; right: number }
  } | undefined>(undefined)
  const aliasTriggerRef = useRef<HTMLButtonElement | null>(null)
  const aliasWasOpen = useRef(false)
  const [aliasBusy, setAliasBusy] = useState(false)
  const closeAlias = useCallback((): void => {
    setAliasEditing(undefined)
    setAliasBusy(false)
  }, [])
  useEffect(() => {
    setAliasOverrides({})
    aliasTriggerRef.current = null
    setAliasBusy(false)
    setAliasEditing(undefined)
  }, [region])
  useEffect(() => {
    if (aliasWasOpen.current && aliasEditing === undefined) {
      const trigger = aliasTriggerRef.current
      aliasTriggerRef.current = null
      if (trigger !== null && trigger.isConnected) trigger.focus()
    }
    aliasWasOpen.current = aliasEditing !== undefined
  }, [aliasEditing])
  useEffect(() => {
    if (aliasEditing === undefined) return
    const close = (): void => { if (!aliasBusy) closeAlias() }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      if (aliasBusy) {
        event.stopImmediatePropagation()
        return
      }
      close()
    }
    const onOutside = (event: Event): void => {
      const target = event.target
      if (target instanceof Element && (
        target.closest('.dsm-workbuddy-pool-alias-popover') !== null
        || target.closest('.dsm-workbuddy-pool-alias-edit') !== null
      )) return
      if (aliasBusy) {
        // A save owns the popover until it settles. Blocking the outside
        // pointer/click also keeps a region switch or row action from
        // unmounting the only surface that can show the eventual error.
        event.preventDefault()
        event.stopPropagation()
        return
      }
      close()
    }
    window.addEventListener('resize', close)
    window.addEventListener('scroll', close, true)
    window.addEventListener('keydown', onKey)
    document.addEventListener('pointerdown', onOutside, true)
    document.addEventListener('click', onOutside, true)
    return () => {
      window.removeEventListener('resize', close)
      window.removeEventListener('scroll', close, true)
      window.removeEventListener('keydown', onKey)
      document.removeEventListener('pointerdown', onOutside, true)
      document.removeEventListener('click', onOutside, true)
    }
  }, [aliasEditing, aliasBusy, closeAlias])
  useEffect(() => {
    setAliasOverrides(previous => {
      let changed = false
      const next = { ...previous }
      for (const [accountId, override] of Object.entries(previous)) {
        const current = pool?.accounts.find(account => account.accountId === accountId)?.alias
        if (current === override.base) continue
        delete next[accountId]
        changed = true
      }
      return changed ? next : previous
    })
  }, [pool?.accounts])
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | undefined>(undefined)
  // A stale re-read after a VERIFIED write — a different fact from a failed
  // save, and it must not borrow the 「保存失败：」 framing (issue #131).
  const [staleNotice, setStaleNotice] = useState<string | undefined>(undefined)
  const [busy, setBusy] = useState<'checkin' | 'test' | 'growth-redeem' | 'growth-activity' | 'travel' | undefined>(undefined)
  const [actionError, setActionError] = useState<string | undefined>(undefined)
  /**
   * A committed write whose consequence could not yet be reconciled with the
   * parent's snapshot. Keyed by region because an in-flight removal may finish
   * after the user has switched tabs. This is a warning, not an action failure.
   */
  const [actionNoticeByRegion, setActionNoticeByRegion] =
    useState<Partial<Record<WorkBuddyWebRegion, string>>>({})
  /**
   * Account rows whose removal the Host already accepted, but which the stale
   * `pool` prop can still contain until a successful refresh arrives.
   *
   * Keeping the ids locally is what prevents a committed delete from turning
   * back into a clickable row when only the follow-up usage read failed. A new
   * pool document for the SAME region is the Host's newer truth and retires
   * that region's overlay. Storage is per region so switching tabs neither
   * leaks a hidden id into the other pool nor forgets the old pool's overlay.
   */
  const [removedAccountIdsByRegion, setRemovedAccountIdsByRegion] =
    useState<Partial<Record<WorkBuddyWebRegion, ReadonlySet<string>>>>({})
  const removedAccountIds = removedAccountIdsByRegion[region] ?? NO_ACCOUNT_IDS
  const actionNotice = actionNoticeByRegion[region]
  const observedPool = useRef<{ region: WorkBuddyWebRegion; pool: WorkBuddyWebPool | undefined } | undefined>(undefined)
  // Seeded from the shared store so a remount continues the same history.
  const [log, setLog] = useState<readonly PoolLogEntry[]>(() => logStore.get(region) ?? [])
  // The two pools keep separate histories; switching tabs swaps which one is
  // shown rather than mixing them (the card promised they are independent).
  useEffect(() => {
    setLog(logStore.get(region) ?? [])
  }, [region])
  useEffect(() => {
    const previous = observedPool.current
    observedPool.current = { region, pool }
    // A tab switch observes a pool that was already loaded. Only a changed
    // document for the same active region is evidence that the parent applied
    // a fresh usage snapshot; it must not erase the overlay just because two
    // regions have different props.
    if (previous === undefined || previous.region !== region || previous.pool === pool) return
    setRemovedAccountIdsByRegion(current => {
      if (current[region] === undefined) return current
      const next = { ...current }
      delete next[region]
      return next
    })
    setActionNoticeByRegion(current => {
      if (current[region] === undefined) return current
      const next = { ...current }
      delete next[region]
      return next
    })
  }, [pool, region])
  // Which region the drafts belong to. Switching tabs must not carry one
  // region's unsaved edits onto the other, and the two pools are independent.
  const [draftRegion, setDraftRegion] = useState<WorkBuddyWebRegion | undefined>(undefined)
  // The ordering rule is reference material, not a setting: collapsed by
  // default so it cannot push the actual controls below the fold. Held in
  // component state rather than in the saved draft, because opening it is not
  // something the user would ever want to "save", and it must survive the
  // re-renders that a pool refresh causes.
  const [orderRulesOpen, setOrderRulesOpen] = useState(false)
  /**
   * 设备头编辑器：哪个账号、是否在保存、上一次失败的原因。
   *
   * `undefined` = 弹窗关着。分开存 `saving`/`error` 而不是塞进同一个对象，是因为
   * 保存失败时弹窗必须**保持打开**并保留用户填的值——关掉再重开一次，填写内容
   * 就全没了。
   */
  const [deviceEditing, setDeviceEditing] = useState<{ accountId: string, name: string } | undefined>(undefined)
  const [deviceSaving, setDeviceSaving] = useState(false)
  const [deviceError, setDeviceError] = useState<string | undefined>(undefined)
  const [deviceBlockedOpen, setDeviceBlockedOpen] = useState(false)
  const [deviceModeBusy, setDeviceModeBusy] = useState(false)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const activeRegion = useRef(region)
  useLayoutEffect(() => { activeRegion.current = region })

  // Labels for every surface in this section (#541): full upstream name, or
  // 「alias · full name」 when a private alias is set; numbered fallback only
  // when the upstream name is empty. Aliases from a just-saved edit overlay
  // the props until the next usage read arrives.
  const mergedAccounts: WorkBuddyWebPoolAccount[] = (pool?.accounts ?? []).map(account => {
    const override = aliasOverrides[account.accountId]
    if (override === undefined) return account
    // Empty string = cleared; the label helper treats it as no alias.
    return { ...account, alias: override.value ?? '' }
  })
  const visibleAccounts = mergedAccounts.filter(account => !removedAccountIds.has(account.accountId))
  const accountLabels = accountDisplayLabels(
    mergedAccounts.map(account => ({
      id: account.accountId,
      accountName: account.accountName,
      ...account.alias === undefined ? {} : { alias: account.alias },
      ...account.ordinal === undefined ? {} : { ordinal: account.ordinal },
    })),
    t,
  )
  const labelFor = (accountId: string | undefined, fallbackName?: string): string =>
    accountDisplayLabel(accountLabels, accountId, fallbackName, t)
  const labelsRef = useRef(accountLabels)
  useLayoutEffect(() => { labelsRef.current = accountLabels })
  /** Current label for callbacks created earlier in the render (log rows etc.). */
  const labelForRow = (accountId: string | undefined, fallbackName: string | undefined): string => {
    if (accountId !== undefined) {
      const found = labelsRef.current.get(accountId)
      if (found !== undefined && found !== '') return found
    }
    const name = typeof fallbackName === 'string' ? fallbackName.trim() : ''
    return name === '' ? t('row.accountUnnamed') : name
  }

  const saved: PoolPreferences = {
    enabled: pool?.enabled ?? false,
    cascadeGuard: pool?.cascadeGuard !== false,
    autoWaitForReset: pool?.autoWaitForReset === true,
    // Read the RAW stored preference from the settings scope, not the Host's
    // resolved `pool.targetModelId`.
    //
    // WHY: in automatic mode the Host resolves a model to TEST with (the model
    // in use, or a free stand-in) and reports it as `targetModelId`, while the
    // persisted preference is `''`. Using that resolved id as the draft baseline
    // made the controlled select render a concrete model for a profile saved as
    // automatic, and made the draft dirty again right after every save — so
    // "automatic" could never be saved: the card showed a model, the disk held
    // '', and the next save wrote the model back.
    //
    // The scope is the same source `writePoolPreferences` commits to, so the
    // baseline now matches what was actually persisted. Falls back to the Host
    // value when the scope is unavailable (a read-only card still renders) and
    // keeps the STALE id when the saved model has left the catalog: reading that
    // as '' would show "auto" while the disk holds the old id, and the next save
    // would silently destroy the user's choice. Carrying the stale id keeps the
    // display, the draft and the disk in agreement; the explicit "switch back
    // to automatic" button is what clears it, as a deliberate act.
    targetModelId: (() => {
      const regionState = regionsMapOf(settingsScope?.getSnapshot().value)[region]
      const stored = typeof regionState === 'object' && regionState !== null && !Array.isArray(regionState)
        ? (regionState as { pool?: { targetModelId?: unknown } }).pool
        : undefined
      const persisted = stored?.targetModelId
      if (typeof persisted === 'string') return persisted
      return pool?.targetModelId || pool?.staleTargetModelId || ''
    })(),
    // `0` (unset) is carried as-is rather than resolved to 25000 here: the
    // dropdown needs to show "默认" for someone who never chose, and writing the
    // resolved number back on the next save would silently convert "I never
    // touched this" into "I chose this".
    probeInputTokens: pool?.probeInputTokens ?? 0,
    memberAccountIds: pool?.memberAccountIds ?? [],
    // #376: absent/older profile reads as 0 = safety line disabled.
    creditFloor: pool?.creditFloor ?? 0,
    // Default 3 is the former fixed 72-hour window; an older host omits the field.
    expiringSoonDays: pool?.expiringSoonDays ?? 3,
    // Defaults to empty (no manual ordering) when the host has never persisted
    // one: an empty order means "let the credit policy decide" — the same
    // semantics as an older profile that predates manual sorting.
    orderAccountIds: pool?.orderAccountIds ?? [],
    // Absent reads as OFF: this switch authorises a real WRITE on the user's
    // account, so "the host could not answer" must never become "on".
    autoCheckin: pool?.autoCheckin === true,
    growthRedeem: pool?.growthRedeem === true,
    growthActivity: pool?.growthActivity === true,
    growthTravel: pool?.growthTravel === true,
    // `!== false`, not `=== true`: this one is opt-OUT, so an absent key (an
    // older Host, or a profile written before the field existed) must read as
    // ON — the same value the config schema defaults to.
    refreshCredentials: pool?.refreshCredentials !== false,
    // Copied verbatim (issue #61), including entries whose model has left the
    // catalog: the host keeps them for the same reason, and dropping one here
    // would make the next Save delete the user's choice.
  }
  // The draft only applies to the tab it was made on.
  const active: PoolPreferences = draftRegion === region && draft !== null ? draft : saved
  /**
   * Whether the pool is RUNNING right now, which is the SAVED value.
   *
   * `active` is the user's draft and only becomes reality at Save. Using it for
   * the parts that DESCRIBE the running pool made the card state a mode that had
   * not taken effect yet: flipping the switch off (unsaved) revealed the manual
   * picker while the pool was still ranking every request, so the picker showed
   * the rotated account as "in use" and a selection made there was overridden by
   * the very pool the user was looking at — the "shows A, bills B" trap this
   * section keeps guarding against. The mirror case was milder but the same
   * class of wrong: turning the pool ON (unsaved) hid the picker while the manual
   * account was still the one being billed.
   *
   * Everything that reports pool state reads this; only the switch itself (its
   * controlled value) and `dirty` read the draft, because those two ARE about
   * the pending edit.
   */
  const poolRunning = saved.enabled
  const dirty = draftRegion === region && draft !== null && (
    draft.enabled !== saved.enabled
    || draft.cascadeGuard !== saved.cascadeGuard
    || draft.autoWaitForReset !== saved.autoWaitForReset
    || draft.targetModelId !== saved.targetModelId
    || draft.probeInputTokens !== saved.probeInputTokens
    // By content, key-sorted: a re-picked model is a change, and so is a
    // cleared one — the latter is an ABSENT key on both sides only if the user
    // never set it, which is why this compares entries rather than sizes.
    // Order-insensitive: the user's clicks decide the set, not its ordering,
    // so re-checking the same accounts in a different order is not a change.
    || !sameIds(draft.memberAccountIds, saved.memberAccountIds)
    || draft.creditFloor !== saved.creditFloor
    || draft.expiringSoonDays !== saved.expiringSoonDays
    // Order IS a change for the manual sort: swapping two priorities is editing
    // even though the set is untouched. `sameOrder` compares positionally; the
    // set-based `sameIds` must NOT be reused here (it would swallow a reorder).
    || !sameOrder(draft.orderAccountIds, saved.orderAccountIds)
    // A real edit: the switch authorises a background WRITE on the user's
    // accounts, so flipping it must go through Save like every other field here
    // rather than taking effect on the click.
    || draft.autoCheckin !== saved.autoCheckin
    || draft.growthRedeem !== saved.growthRedeem
    || draft.growthActivity !== saved.growthActivity
    || draft.growthTravel !== saved.growthTravel
    || draft.refreshCredentials !== saved.refreshCredentials
  )

  /**
   * The automatic check-in's progress, or nothing.
   *
   * Read from the SAVED switch, not the draft: this describes what the runner is
   * doing, and a draft that says "on" has not started anything yet. Showing
   * progress for a switch that is not saved would claim a job was running.
   *
   * The headline is a chip beside the switch title, like the pool's mode chip.
   * Retry and failure details stay below the hint: they are sentences rather
   * than a short state and would make the title row jump when they appear.
   */
  const autoCheckinStatus = (() => {
    if (!saved.autoCheckin) return null
    const today = pool?.autoCheckinToday
    if (today === undefined) return null
    // Three states, three sentences: everything done, partway, and "there are
    // retries owed". The last one is the only place a user learns the job is
    // still trying rather than silently stuck.
    const headline = today.pending === 0 && today.done === today.total
      ? t('row.poolAutoCheckinDone', { total: String(today.total) })
      : t('row.poolAutoCheckinToday', { done: String(today.done), total: String(today.total) })
    const notes = today.pending === 0 && today.lastError === undefined
      ? null
      : h('div', { className: 'dsm-workbuddy-pool-auto-checkin-status' },
        today.pending === 0
          ? null
          : h('span', { className: 'dsm-workbuddy-pool-auto-checkin-pending' },
              t('row.poolAutoCheckinPending', { count: String(today.pending) })),
        today.lastError === undefined
          ? null
          : h('span', { className: 'dsm-workbuddy-pool-auto-checkin-error' },
              t('row.poolAutoCheckinFailed', { message: today.lastError })),
      )
    return {
      badge: h('span', { className: 'dsm-workbuddy-pool-checkin-badge' }, headline),
      notes,
    }
  })()

  /**
   * Membership that actually resolves to a local sign-in — what a batch runs on.
   *
   * The HOST computes this and sends it, so the card cannot drift from the
   * batch's real behaviour. Counting the raw saved list is what let the UI
   * claim "已选 1 / 共 1" and enable both buttons while the batch ran on ZERO
   * accounts and reported success.
   *
   * Derived locally as a FALLBACK for the case where the user has edited the
   * draft (the Host's answer describes the SAVED state) or an older Host omits
   * the field.
   */
  const listedIds = new Set((pool?.accounts ?? []).map(account => account.accountId))
  // Manual priority order for the DISPLAYED member rows. `active` is the draft
  // when the user is mid-edit, so this follows it (see `savedEffective` note
  // below). Explicit ids that are no longer members are dropped; members with no
  // explicit rank append in their original list order.
  const orderIds: string[] = (() => {
    const members = active.memberAccountIds.filter(id => listedIds.has(id))
    const explicit = active.orderAccountIds.filter(id => members.includes(id))
    const rest = members.filter(id => !explicit.includes(id))
    return [...explicit, ...rest]
  })()
  // The user has pinned at least one member explicitly — the sign that they are
  // sorting manually rather than letting the credit policy pick the order.
  const orderIsManual = active.orderAccountIds.some(id => active.memberAccountIds.includes(id))
  const savedEffective = pool?.effectiveMemberAccountIds ?? []
  const effectiveMembers = effectiveMemberIds({
    savedEffective,
    draftMembers: active.memberAccountIds,
    listedIds,
    dirty,
  })
  /**
   * Saved ids with no matching sign-in; surfaced rather than silently ignored.
   *
   * Named from the Host's last-measured map (issue #60): the id alone told the
   * user nothing, because nothing on screen shows ids. `pool.memberNames` can
   * only be absent for an older Host or an account never measured, and the
   * helper then falls back to an id prefix instead of a blank.
   */
  const ghostMembers = ghostMemberLabels(active.memberAccountIds, listedIds, pool?.memberNames ?? {}, t('row.accountUnnamed'))

  /**
   * Pool MEMBERS that can serve right now.
   *
   * Judged over members only. Using the whole account table made the "no usable
   * account" warning unreachable: unchecked rows are listed for the user to opt
   * into and never carry `excludedBy`, so any unchecked sign-in kept the count
   * above zero — exactly when every member was limited and the explanation was
   * most needed.
   */
  const usableMemberSet = new Set(usableMemberIds(pool?.accounts ?? [], effectiveMembers, active.memberAccountIds))
  const usable = (pool?.accounts ?? []).filter(account => usableMemberSet.has(account.accountId))
  // Membership edits also need the bound settings scope, because they are
  // saved through the same verified write path as the other preferences.
  const canEditPool = settingsScope !== undefined

  // Report this section's save state so the sibling save can hold off: two
  // in-flight saves into one region slot can interleave and revert each other
  // (see the `siblingBusy` prop note), so the card serializes them.
  useEffect(() => {
    onBusyChange?.(saving)
    return () => { onBusyChange?.(false) }
  }, [onBusyChange, saving])

  const appendLog = useCallback((text: string, tone: PoolLogEntry['tone']): void => {
    setLog(previous => {
      const next = [{ atMs: Date.now(), text, tone }, ...previous].slice(0, LOG_LIMIT)
      logStore.set(region, next)
      // Async row/batch work can finish after the user switches tabs. Keep the
      // history under its originating region, but never paint it into the
      // currently visible log of another region; the region effect above will
      // load that entry after the user switches back.
      return activeRegion.current === region ? next : previous
    })
  }, [region])

  /**
   * The latest saved preferences, for callbacks that must not capture a stale
   * copy.
   *
   * `saved` is rebuilt on every render, so putting it in a `useCallback` dep
   * list would rebuild the callback every render (making the memo pointless),
   * while listing individual fields by hand is exactly what caused the
   * data-loss defect this ref fixes: a field added later
   * (`memberAccountIds`) was missing from the list, so the callback kept a
   * stale base and checking one account silently dropped another.
   *
   * A ref gives both properties at once — a STABLE callback identity and a
   * base read at call time. It is synced in a LAYOUT effect, which flushes
   * synchronously after commit and BEFORE the browser paints: a user event
   * cannot be processed before a frame is painted, so by the time any click
   * reaches `editDraft` the ref is current. (A plain `useEffect` would leave a
   * window between paint and its flush; a render-phase write would be unsafe
   * under concurrent rendering, where a discarded pass could leave the ref
   * holding values from a tree that never committed.)
   *
   * Seeded with the initial value so the very first interaction, before any
   * effect has run, still reads real preferences.
   */
  const savedRef = useRef(saved)
  useLayoutEffect(() => { savedRef.current = saved })

  /** Read by `editDraft` so it can refuse edits mid-save without rebuilding. */
  const savingRef = useRef(saving)
  useLayoutEffect(() => { savingRef.current = saving })

  const editDraft = useCallback((edit: (current: PoolPreferences) => PoolPreferences): void => {
    // Refuse edits while a save is in flight. A successful save DISCARDS the
    // draft, so an edit made during the round trip would be silently thrown away
    // when the write landed — the user would see their change vanish with no
    // error. Controls are disabled during the save too; this guards the paths
    // that do not go through a disabled control.
    if (savingRef.current) return
    setDraftRegion(region)
    setDraft(previous => {
      // Resolved inside the updater, so the fallback is the newest saved
      // preferences rather than the ones captured when this callback was made.
      return edit(draftBaseFor(previous, draftRegion, region, savedRef.current))
    })
  }, [draftRegion, region])

  const discard = useCallback((): void => {
    setDraft(null)
    setDraftRegion(undefined)
    setSaveError(undefined)
    setStaleNotice(undefined)
  }, [])

  /** Save the pool preferences through the plugin's VERIFIED write path. */
  const save = useCallback(async (): Promise<void> => {
    if (settingsScope === undefined || !dirty || draft === null) return
    setSaving(true)
    setSaveError(undefined)
    setStaleNotice(undefined)
    try {
      // Loading is deliberately bounded by the verified settings write, not by
      // the upstream usage refresh. `refreshUsage` may wait on a billing route
      // with a 30-second per-account timeout, and keeping the Save button in
      // 「保存中…」 for that long made a completed save look stuck (issue #131).
      await writePoolPreferences(settingsScope, region, draft)
      if (mounted.current) setSaving(false)
      // The verified write is the commit point: busy clears and the draft is
      // discarded IMMEDIATELY, before the refresh starts (issue #131). Keeping
      // the draft until the parent's re-read resolved is what left the button in
      // 「保存中…」 on a slow or failed usage read — data already on disk. The
      // accepted trade is a short window where the rows show pre-save values.
      discard()
      // The refresh is display-only: it is allowed to resolve undefined/throw
      // without turning a successful save into an error or restoring a draft
      // that the Host has already persisted. A stale re-read is reported on its
      // own channel, never as a save failure.
      const refreshed = await onSaved?.()
      if (refreshed === false && mounted.current) setStaleNotice(t('row.poolSavedStaleRefresh'))
    } catch (error: unknown) {
      // Only a failed settings write reaches here. The draft is the only copy
      // of the user's edits, so it must be kept for a retry.
      if (mounted.current) {
        const reason = error instanceof Error ? error.message : t('row.requestFailed')
        // A contention refusal needs the remedy appended: the raw message names
        // a temp file and no cause. See `isFileContentionWriteError`.
        setSaveError(isFileContentionWriteError(error) ? `${reason}${t('row.saveContentionHint')}` : reason)
        setSaving(false)
      }
    }
  }, [dirty, discard, draft, onSaved, region, settingsScope, t])

  /**
   * Drop one ghost member from the draft.
   *
   * A DRAFT edit, not a write: membership is one of the preferences the Save
   * button commits, and a control that wrote straight through would leave the
   * panel claiming "unsaved changes" for an edit it had already persisted. The
   * ghost rows therefore behave exactly like unchecking a listed account, which
   * is the behaviour the old copy ("save again to drop them") described but
   * gave the user no way to perform — the ids had no rows to uncheck.
   */
  const removeGhost = useCallback((accountId: string): void => {
    editDraft(current => ({
      ...current,
      memberAccountIds: current.memberAccountIds.filter(id => id !== accountId),
    }))
  }, [editDraft])

  /** Check or uncheck one account in this pool. */
  const toggleMember = useCallback((accountId: string, next: boolean): void => {
    editDraft(current => {
      const set = new Set(current.memberAccountIds)
      if (next) set.add(accountId)
      else set.delete(accountId)
      return { ...current, memberAccountIds: [...set] }
    })
  }, [editDraft])

  /**
   * Move one member one step up (`-1`) or down (`+1`) in the manual priority.
   *
   * The FIRST click is "the user starts sorting manually": it persists the WHOLE
   * currently-visible order into the draft, not just the one swapped pair. A
   * click that wrote only the moved id would leave the other rows unsorted (and
   * `orderIsManual` false), so the draft and the tables they power stay in sync.
   * `delta` is restricted to ±1 — a single swap per click — which is what makes
   * the first/last rows' extra buttons (rather than fields) correct.
   */
  const moveMember = useCallback((accountId: string, delta: -1 | 1): void => {
    editDraft(current => {
      // The visible order, derived exactly like the render-side `orderIds` (which
      // this deliberately mirrors): explicit ids first, un-pinned members appended
      // in original order. Deriving it from `current` here — not a render-scoped
      // `orderIds` — keeps the callback free of that per-render value's identity.
      const listed = new Set((pool?.accounts ?? []).map(account => account.accountId))
      const members = current.memberAccountIds.filter(id => listed.has(id))
      const explicit = current.orderAccountIds.filter(id => members.includes(id))
      const rest = members.filter(id => !explicit.includes(id))
      const visible = [...explicit, ...rest]
      const index = visible.indexOf(accountId)
      if (index < 0) return current
      const to = index + delta
      if (to < 0 || to >= visible.length) return current
      const next = [...visible]
      next.splice(index, 1)
      next.splice(to, 0, accountId)
      return { ...current, orderAccountIds: next }
    })
  }, [editDraft, pool])

    /** Check every listed account, or none of them. */
  const selectAll = useCallback((next: boolean): void => {
    editDraft(current => ({
      ...current,
      memberAccountIds: next ? (pool?.accounts ?? []).map(account => account.accountId) : [],
    }))
  }, [editDraft, pool])

  /**
   * Hand the order back to the credit policy (issue #240).
   *
   * WHY THIS MUST EXIST. Once any member is listed in `orderAccountIds`, the
   * ranking puts the manual order ahead of every credit key, and nothing else
   * ever clears that list — there was no control that did, so a single stray
   * click on ↑ pinned the pool to that order forever. The reporter's complaint
   * ("I can only fix it by hand-sorting") is that state: they wanted the
   * automatic policy back and the card offered no way to ask for it.
   *
   * `[]` rather than deleting the field: the Host treats an empty list and an
   * absent one identically (`rankPool` reads it as "not listed = sorted last",
   * and the credit keys then decide everything), and an explicit empty array
   * round-trips through the settings schema without relying on how a missing
   * key is merged. Membership is untouched — this clears the ORDER only, which
   * is the same separation the two fields exist to keep.
   */
  const setSortManual = useCallback((manual: boolean): void => {
    editDraft(current => {
      const here = current.memberAccountIds.filter(id => (pool?.accounts ?? [])
        .some(account => account.accountId === id))
      if (!manual) {
        // 自动排序: drop the order and let every credit key decide again. Only
        // the ORDER is touched — membership is a separate decision and clearing
        // it here would silently empty the pool.
        return current.orderAccountIds.some(id => here.includes(id))
          ? { ...current, orderAccountIds: [] }
          : current
      }
      // 手动排序: keep the order the user is looking at. When none is saved yet,
      // the visible sequence IS the intent, so materialise it explicitly rather
      // than leaving the list empty — an empty list would render as "automatic"
      // and the switch would bounce straight back.
      const visible = [...current.orderAccountIds.filter(id => here.includes(id)),
        ...here.filter(id => !current.orderAccountIds.includes(id))]
      return {
        ...current,
        orderAccountIds: sameOrder(visible, current.orderAccountIds) ? current.orderAccountIds : visible,
      }
    })
  }, [editDraft, pool])

  /** Run one batch action against the Host. */
  const runAction = useCallback(async (action: 'checkin' | 'test' | 'growth-redeem' | 'growth-activity' | 'travel'): Promise<void> => {
    setBusy(action)
    setActionError(undefined)
    // Count what the batch will ACTUALLY run on — the same set the Host itself
    // resolves (`effective ?? saved`). Counting the raw saved list was the last
    // surviving exit of the H-5 defect: a ghost-only pool logged "checking in 1
    // account(s)" and was then refused with 409 having touched nothing. Counting
    // the DRAFT-derived set would be the opposite error, announcing unsaved
    // edits the Host will not run.
    //
    // Read through `pool` rather than the `saved` object literal above, even
    // though the two are equal. `saved` is rebuilt on every render, so a
    // callback that closed over it would need it in its dependency array and
    // would be recreated constantly; worse, `useCallback`'s deps here are
    // `[appendLog, pool, region, t]`, so reading ANY draft-dependent binding
    // (`active`, `dirty`, `effectiveMembers`, `ghostMembers`) from this body
    // would silently use a stale render's value. Reading `pool` — which IS a
    // dependency — keeps this callback's inputs complete and makes that trap
    // impossible rather than merely unlikely.
    const memberCount = announcedBatchCount({
      savedEffective: pool?.effectiveMemberAccountIds,
      savedMembers: pool?.memberAccountIds ?? [],
    })
    appendLog(
      action === 'checkin'
        ? t('row.poolLogCheckinStart', { count: memberCount })
        : action === 'growth-redeem'
          ? t('row.poolLogGrowthRedeemStart', { count: memberCount })
          : action === 'growth-activity'
            ? t('row.poolLogGrowthActivityStart', { count: memberCount })
            : action === 'travel'
              ? t('row.poolLogTravelStart', { count: memberCount })
              : t('row.poolLogTestStart', { count: memberCount, model: pool?.targetModelId ?? '' }),
      'info',
    )
    /**
     * One test row into the activity log.
     *
     * Shared by the STREAMED shape (a line per account) and the whole-batch
     * shape (an older Host's single document), so the two can never report the
     * same measurement differently — the failure mode this file's history is
     * mostly made of.
     */
    const logTestRow = (row: WorkBuddyWebPoolTestRow): void => {
      // Tolerate a malformed row instead of dereferencing it blind: one bad
      // entry used to throw a TypeError out of the whole loop, which the outer
      // catch turned into a batch error — so the remaining rows were never
      // reported and no completion line was written.
      const outcome = row?.result?.outcome
      if (outcome === undefined) {
        appendLog(t('row.poolLogTestRowMalformed', {
          accountName: labelForRow(row?.accountId, row?.accountName),
        }), 'warn')
        return
      }
      appendLog(t('row.poolLogTestRow', {
        accountName: labelForRow(row.accountId, row.accountName),
        outcome: probeReasonText(t, row.result),
      }), outcomeOk(outcome) ? 'ok' : 'warn')
    }
    try {
      const response = await fetch(resolveRequestUrl(withWorkBuddyRegionAndAction(WORKBUDDY_POOL_PATH, region, action)), {
        method: 'POST',
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
      })
      // The TEST route answers with NDJSON, one line per account, so each result
      // can be reported as it lands. Check-in still answers in one document, and
      // an older Host sends the whole batch as JSON — hence the content-type
      // check rather than assuming either shape.
      //
      // Both shapes converge on ONE success tail — the refresh call and the
      // completion logs sit after this if/else, not inside each arm. The refresh
      // is structurally pinned to a single site on the success path, because a
      // second one is how a failed batch ends up re-reading the usage too.
      let failed = false
      const streamed = (response.headers.get('content-type') ?? '').includes('ndjson')
      if (streamed) {
        if (!response.ok) {
          throw new Error(poolFailureText(t, { status: response.status }))
        }
        // Read the whole stream even after unmount: dropping the reader would
        // leave the Host writing into a socket nobody drains.
        let sawRow = false
        await readNdjson(response.body, line => {
          const row = line['row'] as WorkBuddyWebPoolTestRow | undefined
          if (row !== undefined) {
            sawRow = true
            // Rows arrive one at a time, so this is the per-account progress the
            // batch never used to give. Skip the DOM work once unmounted; the
            // reader above still has to drain.
            if (mounted.current) logTestRow(row)
            return
          }
          const reason = line['reason']
          if (typeof reason === 'string') {
            // The status is committed by the first line, so a mid-batch failure
            // arrives HERE rather than as a non-2xx response.
            failed = true
            const message = poolFailureText(t, {
              status: 200,
              reason,
              error: typeof line['error'] === 'string' ? line['error'] : undefined,
            })
            if (mounted.current) {
              setActionError(message)
              appendLog(t('row.poolLogBatchFailed', { message }), 'error')
            }
          }
        })
        if (!mounted.current) return
        // No completion line for a stream that errored, and none for one that
        // reported nothing at all: both would announce a batch that did not run.
        if (!failed && sawRow) appendLog(t('row.poolLogTestDone'), 'ok')
      } else {
        const body = await response.json().catch(() => undefined) as
          | { rows?: unknown, error?: string, modelId?: string, reason?: string }
          | undefined
        if (!response.ok) {
          // `poolFailureText` owns the three-tier rule (localized cause → the
          // Host's own words → a message keyed on the status). It lives in the
          // browser-free module so every tier, including the status one, is
          // pinned by a test — a rule kept here could not be.
          throw new Error(poolFailureText(t, {
            status: response.status,
            reason: body?.reason,
            error: body?.error,
            // See the row call sites: a non-JSON body means the route itself is
            // missing, not that the Host refused the method (issue #86).
            bodyUnreadable: body === undefined,
          }))
        }
        if (!mounted.current) return
        if (action === 'growth-redeem' || action === 'growth-activity') {
          for (const row of (body?.rows ?? []) as WorkBuddyWebPoolCheckinRow[]) {
            const name = labelForRow(row.accountId, row.accountName)
            if (row.status === 'claimed') {
              appendLog(t(action === 'growth-redeem' ? 'row.poolLogGrowthRedeemDone' : 'row.poolLogGrowthActivityDone', {
                accountName: name,
                credit: row.credit === undefined ? '' : ` +${row.credit}`,
              }), 'ok')
            } else if (row.status === 'already') {
              appendLog(t('row.poolLogGrowthAlready', { accountName: name }), 'info')
            } else if (row.status === 'skipped') {
              const skipped = t('row.poolLogGrowthSkipped', { accountName: name })
              appendLog(row.message === undefined || row.message === '' ? skipped : `${skipped}：${row.message}`, 'info')
            } else {
              appendLog(t('row.poolLogGrowthFailed', { accountName: name, message: row.message ?? t('row.requestFailed') }), 'error')
            }
          }
          appendLog(t(action === 'growth-redeem' ? 'row.poolLogGrowthRedeemBatchDone' : 'row.poolLogGrowthActivityBatchDone'), 'ok')
        } else if (action === 'travel') {
          // CN cat-travel rows (issue #463). Rows carry structured facts
          // (status / location / server ETA / credit) and the card renders
          // them in the active locale, exactly like the two growth batches.
          const etaText = (row: WorkBuddyWebPoolTravelRow): string =>
            row.remainingMs !== undefined
              ? t('row.poolTravelEtaMinutes', { minutes: String(Math.max(1, Math.round(row.remainingMs / 60_000))) })
              : row.arriveAtMs !== undefined
                ? formatShortClock(row.arriveAtMs)
                : t('row.poolTravelEtaUnknown')
          for (const row of (body?.rows ?? []) as WorkBuddyWebPoolTravelRow[]) {
            const name = labelForRow(row.accountId, row.accountName)
            const location = row.location === undefined || row.location === ''
              ? t('row.poolTravelUnknownPlace')
              : row.location
            const eta = etaText(row)
            const credit = String(row.credit ?? 0)
            if (row.status === 'departed') {
              appendLog(t('row.poolLogTravelDeparted', { accountName: name, location, eta }), 'ok')
            } else if (row.status === 'claimed') {
              if (row.location !== undefined && row.location !== '') {
                appendLog(t('row.poolLogTravelClaimedAndDeparted', { accountName: name, credit, location, eta }), 'ok')
              } else if (row.message !== undefined && row.message !== '') {
                appendLog(t('row.poolLogTravelClaimedNote', { accountName: name, credit, message: row.message }), 'ok')
              } else {
                appendLog(t('row.poolLogTravelClaimed', { accountName: name, credit }), 'ok')
              }
            } else if (row.status === 'traveling') {
              appendLog(t('row.poolLogTravelTraveling', { accountName: name, location, eta }), 'info')
            } else if (row.status === 'skipped') {
              if (row.reason === 'no-active-buddy') {
                appendLog(t('row.poolLogTravelNoBuddy', { accountName: name }), 'info')
              } else if (row.reason === 'daily-limit-reached') {
                appendLog(t('row.poolLogTravelDailyLimit', { accountName: name }), 'info')
              } else {
                appendLog(t('row.poolLogGrowthSkipped', { accountName: name }), 'info')
              }
            } else {
              appendLog(t('row.poolLogTravelFailed', {
                accountName: name,
                message: row.message ?? t('row.requestFailed'),
              }), 'error')
            }
          }
          appendLog(t('row.poolLogTravelBatchDone'), 'ok')
        } else if (action === 'checkin') {
          for (const row of (body?.rows ?? []) as WorkBuddyWebPoolCheckinRow[]) {
            if (row.status === 'claimed') {
              appendLog(t('row.poolLogCheckinClaimed', {
                accountName: labelForRow(row.accountId, row.accountName),
                credit: String(row.credit ?? 0),
              }), 'ok')
            } else if (row.status === 'already') {
              appendLog(t('row.poolLogCheckinAlready', {
                accountName: labelForRow(row.accountId, row.accountName),
              }), 'info')
            } else if (row.status === 'skipped') {
              // Read-only or upstream-unsupported account: neutral wording,
              // nothing is wrong with the account itself.
              appendLog(row.message === undefined || row.message === ''
                ? t('row.poolLogCheckinSkipped', {
                    accountName: labelForRow(row.accountId, row.accountName),
                  })
                : row.message, 'info')
            } else {
              appendLog(t('row.poolLogCheckinFailed', {
                accountName: labelForRow(row.accountId, row.accountName),
                message: row.message ?? t('row.requestFailed'),
              }), 'error')
            }
          }
          appendLog(t('row.poolLogCheckinDone'), 'ok')
        } else {
          // An older Host (or a non-streaming answer): every row arrives at once.
          // Same reporter as the streamed path, so the log reads identically.
          for (const row of (body?.rows ?? []) as WorkBuddyWebPoolTestRow[]) logTestRow(row)
          appendLog(t('row.poolLogTestDone'), 'ok')
        }
      }
      // A failed stream is not a success: re-reading would mask the error the
      // log just reported, which is exactly what this placement forbids.
      if (failed) return
      // The batch has changed credits and probe state on the Host, but the
      // numbers on screen come from the usage route. Re-read it here, or the
      // panel keeps showing pre-check-in credits until the next 60s poll and a
      // fresh probe outcome stays invisible.
      onRefresh?.()
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : t('row.requestFailed')
      if (mounted.current) {
        setActionError(message)
        // Also write it INTO the log. The error used to render only outside the
        // log, leaving readers of the activity list with a dangling "started N
        // accounts" and no indication that nothing ran.
        appendLog(t('row.poolLogBatchFailed', { message }), 'error')
      }
    } finally {
      if (mounted.current) setBusy(undefined)
    }
  }, [appendLog, onRefresh, pool, region, t])

  /** The account whose per-row action is in flight; gates every row's buttons. */
  const [rowBusyAccountId, setRowBusyAccountId] = useState<string | undefined>(undefined)
  /**
   * Which per-row action is running, for the veil's scenario line.
   *
   * A removal and a test both set `rowBusyAccountId`, but they mean different
   * things to the person watching ("this account is going away" versus "this
   * account is being measured") — and the veil exists precisely to say which.
   */
  const [rowBusyAction, setRowBusyAction] = useState<'test' | 'remove' | 'claim' | undefined>(undefined)

  /**
   * Test ONE account from its row.
   *
   * Same Host rule as the batch (testOne reuses the batch's probe), the same
   * log vocabulary, and the same refresh-after — a row result must read exactly
   * like the batch result it replaces.
   */
  const runRowTest = useCallback(async (accountId: string): Promise<void> => {
    setRowBusyAccountId(accountId)
    setRowBusyAction('test')
    setActionError(undefined)
    const url = withWorkBuddyRegionAndAction(WORKBUDDY_POOL_PATH, region, 'test')
      + '&' + WORKBUDDY_POOL_ACCOUNT_PARAM + '=' + encodeURIComponent(accountId)
    try {
      const response = await fetch(resolveRequestUrl(url), {
        method: 'POST',
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
      })
      const body = await response.json().catch(() => undefined) as
        | { rows?: WorkBuddyWebPoolTestRow[], reason?: string, error?: string }
        | undefined
      if (!response.ok) {
        throw new Error(poolFailureText(t, {
          status: response.status,
          reason: body?.reason,
          error: body?.error,
          // No JSON at all means the request never reached a plugin handler: every
          // route here answers in JSON, its own 405 included (issue #86).
          bodyUnreadable: body === undefined,
        }))
      }
      if (!mounted.current) return
      const row = body?.rows?.[0]
      if (row === undefined) {
        setActionError(t('row.poolLogTestRowMalformed', { accountName: labelForRow(accountId, undefined) }))
        return
      }
      const outcome = row.result?.outcome
      if (outcome === undefined) {
        appendLog(t('row.poolLogTestRowMalformed', {
          accountName: labelForRow(accountId, row.accountName),
        }), 'warn')
      } else {
        appendLog(t('row.poolLogTestRow', {
          accountName: labelForRow(accountId, row.accountName),
          outcome: probeReasonText(t, row.result),
        }), outcomeOk(outcome) ? 'ok' : 'warn')
      }
      onRefresh?.()
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : t('row.requestFailed')
      if (mounted.current) {
        setActionError(message)
        appendLog(t('row.poolLogBatchFailed', { message }), 'error')
      }
    } finally {
      if (mounted.current) {
        setRowBusyAccountId(undefined)
        setRowBusyAction(undefined)
      }
    }
  }, [appendLog, onRefresh, region, t])

  /**
   * RE-TEST THE ONE ACCOUNT WHOSE STATED COOLDOWN HAS RUN OUT — by itself, once.
   *
   * The row used to print 「被限流 · 限流时段已过 · 重新测试以确认」: a verdict, a
   * note that the verdict had expired, and a chore for the reader, in one line
   * that contradicted itself. The owner's answer was that the plugin should
   * simply measure that single account rather than write such a sentence, so
   * this does exactly that: one account, one request, no click.
   *
   * WHY AN EFFECT rather than a decision taken while rendering: `runRowTest` is
   * async and writes state, and a render must never start requests. Running after
   * the snapshot has been painted means the row first shows the honest
   * 「恢复时间已到 · 待复核」, which the new measurement then replaces.
   *
   * ONCE PER ACCOUNT PER MOUNT. The old record keeps being rendered until the new
   * one lands, so without `autoRetested` every re-render in that window would
   * fire another test, and a pool of limited accounts would hammer the upstream.
   * A FAILED re-test is final too: the row keeps its stale record instead of
   * looping on a route that is refusing.
   *
   * ONE AT A TIME. Any write in flight — a batch, a removal, another row's test —
   * returns early; the next candidate is picked on the render after the previous
   * one has flipped its own probe. Firing them together would race the refresh
   * each of them triggers (the same reason the batch is serialized).
   */
  const autoRetested = useRef(new Set<string>())
  const [retryClock, setRetryClock] = useState(0)
  useEffect(() => {
    if (!mounted.current || pool === undefined || !active.enabled) return
    const now = Date.now()
    const nextRetryAtMs = pool.accounts.reduce((nearest, account) => {
      if (!active.memberAccountIds.includes(account.accountId) || autoRetested.current.has(account.accountId)) return nearest
      const probe = account.probe
      if (probe === undefined || probe.retryAtMs === undefined || probe.retryAtMs <= now) return nearest
      if (probe.outcome !== 'rate-limited' && probe.outcome !== 'model-busy'
        && probe.outcome !== 'unavailable' && probe.outcome !== 'failed') return nearest
      return Math.min(nearest, probe.retryAtMs)
    }, Number.POSITIVE_INFINITY)
    if (!Number.isFinite(nextRetryAtMs)) return
    // Browser/Node clamp delays above 2^31-1ms to 1ms. A long upstream
    // Retry-After would otherwise spin: timer fires immediately, the cooldown
    // is still in the future, and the effect schedules the same overflow again.
    const delay = Math.min(Math.max(0, nextRetryAtMs - now) + 25, 0x7fffffff)
    const timer = setTimeout(() => { setRetryClock(value => value + 1) }, delay)
    return () => { clearTimeout(timer) }
  }, [active.enabled, active.memberAccountIds, pool, retryClock])
  useEffect(() => {
    if (!mounted.current || pool === undefined || !active.enabled) return
    if (rowBusyAccountId !== undefined || busy !== undefined) return
    // The manual 测试 button is disabled in exactly these two states (see the
    // row's `testDisabled`), so firing here would run a probe the user has been
    // told cannot run.
    if (pool.targetModelSource === 'none' || pool.targetModelSource === 'stale') return
    const now = Date.now()
    for (const account of pool.accounts) {
      // Members only: an unchecked row is listed for the user to opt into, and
      // spending a measurement on it would be work nobody asked for.
      if (!active.memberAccountIds.includes(account.accountId)) continue
      const probe = account.probe
      if (probe === undefined || probe.retryAtMs === undefined) continue
      // Only the two WAIT-AND-SEE cooldowns are re-measured, and this is the same
      // rule `availabilityLine` states: an `ok` record never waits, whatever
      // instant came with it (an `ok` probe carries the monthly quota reset), and
      // an exhausted quota or a rejected credential is not cleared by waiting —
      // Credit recovery is confirmed by a balance read after check-in, top-up
      // or package refresh, rather than a paid model probe on a timer.
      if (probe.outcome !== 'rate-limited' && probe.outcome !== 'model-busy'
        && probe.outcome !== 'unavailable' && probe.outcome !== 'failed') continue
      // A cooldown that still RUNS is not this state: the row already states its
      // countdown (「… 之后可再用」), and the number it states is the upstream's own
      // answer. Re-testing it now would spend a request to learn what the row is
      // already saying, and would hammer upstream on every render.
      if (probe.retryAtMs > now) continue
      if (autoRetested.current.has(account.accountId)) continue
      // Marked BEFORE the request, because the request is what takes time: the
      // re-render at `setRowBusyAccountId` happens before the await settles, and
      // a check taken afterwards would leave a window with no entry in the set.
      autoRetested.current.add(account.accountId)
      void runRowTest(account.accountId)
      return
    }
  }, [active.enabled, active.memberAccountIds, busy, pool, retryClock, rowBusyAccountId, runRowTest])

  /**
   * Claim ONE benefit on ONE account, from its row (issue #79).
   *
   * Always a single account and a single campaign: there is no batch entry
   * point, because a claim spends a real entitlement that cannot be undone. The
   * row is the unit of consent, so the row is the only way to ask for it.
   *
   * The Host re-reads the campaign before AND after the write, so the message
   * here reports what the gateway says now rather than what was requested. The
   * refresh afterwards is what actually removes the 待领取 line: the card has no
   * optimistic update, so a claim that silently did nothing cannot leave a stale
   * line claiming credits were taken.
   */
  const runRowClaim = useCallback(async (
    accountId: string,
    accountName: string,
    kind: 'compensation' | 'gift',
    title: string,
    creditNum: number,
  ): Promise<void> => {
    const name = labelForRow(accountId, accountName)
    setRowBusyAccountId(accountId)
    setRowBusyAction('claim')
    setActionError(undefined)
    // Not withWorkBuddyRegionAndAction: that helper appends `&action=<pool action>`,
    // and the claim route takes no action — it is addressed by accountId + kind.
    const url = withWorkBuddyRegion(WORKBUDDY_BENEFIT_CLAIM_PATH, region)
      + '&' + WORKBUDDY_POOL_ACCOUNT_PARAM + '=' + encodeURIComponent(accountId)
      + '&kind=' + encodeURIComponent(kind)
    try {
      const response = await fetch(resolveRequestUrl(url), {
        method: 'POST',
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
      })
      const body = await response.json().catch(() => undefined) as
        | { reason?: string, error?: string }
        | undefined
      if (!response.ok) {
        throw new Error(poolFailureText(t, {
          status: response.status,
          reason: body?.reason,
          error: body?.error,
          // No JSON at all means the request never reached a plugin handler: every
          // route here answers in JSON, its own 405 included (issue #86).
          bodyUnreadable: body === undefined,
        }))
      }
      if (!mounted.current) return
      appendLog(t('row.poolLogBenefitClaimed', {
        accountName: name,
        title,
        count: formatNumber(creditNum),
      }), 'ok')
      // AWAIT the re-read, for the same reason removal below does: the row keeps
      // rendering the OLD snapshot until the new usage lands, and the claim pill
      // is only cleared by that snapshot. Returning before it arrived cleared the
      // busy flag while the card still showed a live 「领取」 pill, so a claim
      // that succeeded looked like it had not — inviting a second click the route
      // then refuses as already-claimed.
      await onRefresh?.()
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : t('row.requestFailed')
      if (mounted.current) {
        setActionError(message)
        appendLog(t('row.poolLogBenefitFailed', { accountName: name, message }), 'error')
      }
    } finally {
      if (mounted.current) {
        setRowBusyAccountId(undefined)
        setRowBusyAction(undefined)
      }
    }
  }, [appendLog, onRefresh, region, t])

  /**
   * Remove ONE account from its row, via the Host.
   *
   * The Host dismisses the account (and deletes its vault entry when it has
   * one), so the row stays gone across rescans. The desktop app is not signed
   * out. The message below still distinguishes the two cases, because "there
   * was no plugin-stored copy" is worth saying: it tells the user the account
   * comes from the app itself rather than from an OAuth sign-in or an import.
   */
  const runRowRemove = useCallback(async (accountId: string, accountName: string): Promise<void> => {
    const name = labelForRow(accountId, accountName)
    setRowBusyAccountId(accountId)
    setRowBusyAction('remove')
    setActionError(undefined)
    setActionNoticeByRegion(current => {
      if (current[region] === undefined) return current
      const next = { ...current }
      delete next[region]
      return next
    })
    const url = withWorkBuddyRegionAndAction(WORKBUDDY_POOL_PATH, region, 'remove')
      + '&' + WORKBUDDY_POOL_ACCOUNT_PARAM + '=' + encodeURIComponent(accountId)
    try {
      const response = await fetch(resolveRequestUrl(url), {
        method: 'POST',
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
      })
      const body = await response.json().catch(() => undefined) as
        | { removed?: boolean, error?: string, reason?: string }
        | undefined
      if (!response.ok) {
        throw new Error(poolFailureText(t, {
          status: response.status,
          reason: body?.reason,
          error: body?.error,
          // No JSON at all means the request never reached a plugin handler: every
          // route here answers in JSON, its own 405 included (issue #86).
          bodyUnreadable: body === undefined,
        }))
      }
      if (!mounted.current) return
      // From here on the Host has committed the dismissal. Even when the
      // follow-up read fails, the stale row must not come back as clickable:
      // a second POST would describe a delete that already succeeded.
      setRemovedAccountIdsByRegion(current => ({
        ...current,
        [region]: new Set(current[region] ?? NO_ACCOUNT_IDS).add(accountId),
      }))
      appendLog(
        body?.removed === true
          ? t('row.poolRowRemoved', { accountName: name })
          : t('row.poolRowRemoveDesktopOnly', {
              accountName: name,
            }),
        body?.removed === true ? 'ok' : 'info',
      )
      // Keep the veil until the re-read settles. An explicit false or rejection
      // is a display-refresh problem after a verified removal, so report it on
      // that channel instead of entering the catch block that says the action
      // itself failed and nothing ran. Legacy void/undefined results are
      // unobserved and do not manufacture a failure.
      const refreshed = await observeRefresh(onRefresh)
      if (refreshed === 'failed' && mounted.current) {
        const notice = t('row.poolRowRemovedStaleRefresh', { accountName: name })
        setActionNoticeByRegion(current => ({ ...current, [region]: notice }))
        appendLog(notice, 'warn')
      }
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : t('row.requestFailed')
      if (mounted.current) {
        setActionError(message)
        appendLog(t('row.poolLogBatchFailed', { message }), 'error')
      }
    } finally {
      if (mounted.current) {
        setRowBusyAccountId(undefined)
        setRowBusyAction(undefined)
      }
    }
  }, [appendLog, onRefresh, region, t])

  if (pool === undefined) return null
  if (managementOnly === true) {
    return h('section', { className: 'dsm-workbuddy-pool' },
      rowBusyAction === 'remove'
        ? h(BusyOverlay, {
            visible: true,
            message: t('row.poolRowRemoving'),
            hint: t('row.veilHintList'),
          })
        : null,
      h('div', { className: 'dsm-workbuddy-pool-head' },
        h('h3', { className: 'dsm-workbuddy-pool-title' }, t('row.panelAccounts')),
        onRescan === undefined
          ? null
          : h('button', {
              type: 'button',
              className: 'dsm-btn dsm-btn-outline',
              disabled: rescanning === true,
              onClick: onRescan,
            }, rescanning === true ? t('row.accountsScanning') : t('row.accountsRescan')),
      ),
      accountTools === undefined
        ? null
        : h('div', { className: 'dsm-workbuddy-pool-tools' }, accountTools),
      actionError === undefined
        ? null
        : h('p', { className: 'dsm-workbuddy-pool-error', role: 'alert' }, actionError),
      // The management-only shell short-circuits before the full pool render,
      // but post-commit refresh feedback belongs to the same operation here.
      actionNotice === undefined
        ? null
        : h('p', { className: 'dsm-workbuddy-pool-warn', role: 'status' }, actionNotice),
      h('div', { className: 'dsm-workbuddy-pool-members' },
        ...visibleAccounts.map(account => h('div', {
          key: account.accountId,
          style: {
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '12px',
            minWidth: 0,
            padding: '10px 0',
            borderTop: '1px solid var(--dsw-alias-border-l1, #777)',
          },
        },
          h('span', {
            style: { minWidth: 0, flex: '1', overflowWrap: 'anywhere' },
          }, labelFor(account.accountId, account.accountName)),
          h('button', {
            type: 'button',
            className: 'dsm-btn dsm-btn-outline dsm-workbuddy-pool-small-btn',
            disabled: rowBusyAccountId !== undefined,
            title: t('row.poolRowRemoveHint'),
            'aria-label': t('row.poolRowRemoveAria', {
              accountName: labelFor(account.accountId, account.accountName),
            }),
            onClick: () => { void runRowRemove(account.accountId, account.accountName) },
          }, t('row.poolRowRemove')),
        )),
      ),
    )
  }

  /**
   * Where the target model came from, and which model it is.
   *
   * Shown INSIDE the 「目标 test model」 setting row (as its description line)
   * rather than as a note under the buttons, which is where it used to be — one
   * of two places that stated the target model, the other being the header
   * subtitle. Both are gone from the header, so this is now the single place the
   * provenance is stated, right beside the control it describes.
   *
   * Returns null when there is nothing to say, so the caller can fall back to the
   * static explanation instead of rendering an empty "current:" prefix.
   */
  // "Which model, and did I choose it?" — but ONLY when the answer is not
  // already on screen. The picker sits directly beside this sentence and shows
  // the very same id, so `preferred` said the same thing twice in one row of
  // pixels; `stale` gets a whole warning block of its own below. What survives
  // is `free`, the one case the picker cannot express: the pool picked a model
  // the user never chose.
  // Issue #330: `observed` says the same kind of thing `free` used to — the id
  // shown was NOT chosen by the user — so it gets the same sentence. The wording
  // differs because the MEANING changed: the model is not "an auto-picked free
  // one" any more, it is the one their chats are actually using.
  const targetProvenance = pool.targetModelSource === 'free'
    ? t('row.poolTargetCurrentFree', { model: pool.targetModelId ?? '' })
    : pool.targetModelSource === 'observed'
      ? t('row.poolTargetCurrentObserved', { model: pool.targetModelId ?? '' })
      : null

  /**
   * The account the next request will start from.
   *
   * Read from the Host's `current` flag rather than re-derived here: the Host
   * owns the selection, and a browser-side guess is how the card would start
   * disagreeing with the account actually billed.
   */
  const currentAccount = pool.accounts.find(account => account.current)
  const currentName = currentAccount === undefined
    ? undefined
    : labelFor(currentAccount.accountId, currentAccount.accountName)

  /**
   * The manual-mode picker: shown ONLY with the pool off, and it is the whole of
   * "manual mode" — with the pool off nothing else chooses who is billed.
   *
   * It lives in the HEAD line, sharing one slot with the 「current: X」 badge,
   * instead of in a row of its own further down. That row said the same account
   * name for the third time on one screen (badge, picker, member row), and the
   * repetition is what made the page read as generated rather than designed.
   * The two states are the two halves of one question — "who serves?" — so they
   * get one place to answer it: a picker when the answer is yours, a badge when
   * the pool decides.
   */
  const manualPicker = !poolRunning && onSelectAccount !== undefined && pool.accounts.length > 0
    ? h('label', { className: 'dsm-workbuddy-pool-head-pick' },
        h('span', { className: 'dsm-workbuddy-pool-head-pick-label' }, t('row.poolManualAccountLabel')),
        h('select', {
          className: 'dsm-workbuddy-pool-select dsm-workbuddy-pool-account-select',
          value: currentAccount?.accountId ?? '',
          disabled: selectingAccount === true,
          onChange: (event: { currentTarget: { value: string } }) => {
            onSelectAccount(event.currentTarget.value)
          },
        },
          // "No account in effect" is a real state (an orphaned saved id, a
          // failed refresh). Without a matching option the control would
          // silently display the first account — the same "looks fine, but is
          // not what runs" confusion this card keeps having to avoid.
          pool.accounts.some(account => account.current)
            ? null
            : h('option', { value: '', disabled: true }, t('row.poolManualAccountNone')),
          ...pool.accounts.map(account =>
            h('option', { key: account.accountId, value: account.accountId },
              labelFor(account.accountId, account.accountName))),
        ),
      )
    : null

  /**
   * The full ordering rule, collapsed — pure reference text.
   *
   * It used to sit between 「本池包含的账号」 and the first account row, which put
   * a paragraph of explanation ahead of the accounts it explains and pushed the
   * table down. Reference text belongs BELOW the data it describes; here it is,
   * at the top of 「更多设置」, next to the controls it explains.
   *
   * A <details>/<summary> pair rather than a stateful button: it is
   * keyboard-operable and screen-reader-expanded natively, and cannot fall out
   * of sync with what is on screen. `open` is controlled so a background refresh
   * cannot collapse a section the user just opened.
   */
  const orderRules = h('details', {
    className: 'dsm-workbuddy-pool-order-rules',
    open: orderRulesOpen,
    onToggle: (event: { currentTarget: { open: boolean } }) => setOrderRulesOpen(event.currentTarget.open),
  },
    h('summary', { className: 'dsm-workbuddy-pool-order-rules-summary' },
      t('row.poolOrderRulesTitle')),
    h('div', { className: 'dsm-workbuddy-pool-order-rules-body' },
      h('p', { className: 'dsm-workbuddy-pool-note' }, t('row.poolOrderRulesIntro')),
      h('ol', { className: 'dsm-workbuddy-pool-order-rules-list' },
        ...ORDER_RULE_KEYS.map(key => h('li', { key }, t(key))),
      ),
      h('p', { className: 'dsm-workbuddy-pool-order-rules-why' }, t('row.poolOrderWhy')),
      h('p', { className: 'dsm-workbuddy-pool-note' }, t('row.poolOrderBadgeNote')),
    ),
  )

  /**
   * 切换设备头档位。**即时生效**，不走草稿：这个开关决定每一行那个齿轮是否可用，
   * 如果它要等一次「保存」才生效，用户会先看到齿轮没反应、再去找保存按钮。
   */
  const changeDeviceMode = async (mode: WorkBuddyDeviceMode): Promise<void> => {
    if (onDeviceModeChange === undefined || deviceModeBusy || mode === deviceMode) return
    setDeviceModeBusy(true)
    setActionError(undefined)
    try {
      await onDeviceModeChange(mode)
    } catch (error: unknown) {
      if (mounted.current) setActionError(error instanceof Error ? error.message : t('row.requestFailed'))
    } finally {
      if (mounted.current) setDeviceModeBusy(false)
    }
  }

  /** 保存一个账号的覆盖值；失败时让弹窗留着、把原因放在里面。 */
  const saveDeviceProfileFor = async (
    accountId: string,
    values: { machineId: string, sessionId: string },
  ): Promise<void> => {
    if (onSaveDeviceProfile === undefined) return
    setDeviceSaving(true)
    setDeviceError(undefined)
    try {
      await onSaveDeviceProfile(accountId, values)
      if (mounted.current) setDeviceEditing(undefined)
    } catch (error: unknown) {
      // 失败不关弹窗：关掉就等于把用户刚填的两个 36 位十六进制扔掉。
      if (mounted.current) setDeviceError(error instanceof Error ? error.message : t('row.requestFailed'))
    } finally {
      if (mounted.current) setDeviceSaving(false)
    }
  }

  /**
   * 弹窗的派生值那一块。
   *
   * 三种情况必须分开，因为它们对用户的含义完全不同：
   * - 有值 → 直接显示"留空会发这个"；
   * - 整块缺席 → Host 没算（旧版本、或本机没有设备盐），这时一个头都不发；
   * - 有这块但这行没有 → 这个账号没有 uid，算不出来，同样不发设备头。
   * 合成一句"暂无"会把"本机不可用"和"这个账号不可用"混成同一件事。
   */
  const derivedPropsFor = (accountId: string): {
    derived?: WorkBuddyDeviceDerived
    derivedNote?: 'row.deviceDerivedUnavailable' | 'row.deviceDerivedNoUid'
  } => {
    if (deviceDerived === undefined) return { derivedNote: 'row.deviceDerivedUnavailable' }
    const entry = deviceDerived[accountId]
    return entry === undefined ? { derivedNote: 'row.deviceDerivedNoUid' } : { derived: entry }
  }

  // The automation board shows every switch at once. These counts only
  // summarise how many are on; they never gate or hide a control.
  const automationFlags = [
    pool.checkinSupported && active.autoCheckin,
    active.refreshCredentials,
    active.growthRedeem,
    active.growthActivity,
    pool.travelSupported === true && active.growthTravel,
    region === 'cn' && active.cascadeGuard,
    region === 'cn' && active.autoWaitForReset,
  ]
  const automationEnabledCount = automationFlags.filter(Boolean).length
  const automationTotalCount = 3
    + (pool.checkinSupported ? 1 : 0)
    + (pool.travelSupported === true ? 1 : 0)
    + (region === 'cn' ? 2 : 0)

  /** One labelled switch in the automation board. */
  const renderToggle = (input: {
    field: string
    label: string
    hint: string
    checked: boolean
    disabled: boolean
    onChange: (next: boolean) => void
    badge?: ReactNode
    children?: ReactNode
  }): ReturnType<typeof h> => h('div', {
    key: input.field,
    className: 'dsm-workbuddy-pool-switchrow dsm-workbuddy-pool-toggle',
  },
    h('label', { className: 'sw' },
      h('input', {
        type: 'checkbox',
        'aria-label': input.label,
        checked: input.checked,
        disabled: input.disabled,
        onChange: (event: { currentTarget: { checked: boolean } }) => input.onChange(event.currentTarget.checked),
      }),
      h('span', { className: 'sw-track' }),
    ),
    h('div', { className: 'dsm-workbuddy-pool-toggle-copy' },
      h('div', { className: 'dsm-workbuddy-pool-toggle-head' },
        h('b', { className: 'dsm-workbuddy-pool-modebar-label' }, input.label),
        input.badge ?? null,
      ),
      h('p', { className: 'dsm-workbuddy-pool-note' }, input.hint),
      input.children ?? null,
    ),
  )

  return h('section', { className: 'dsm-workbuddy-pool' },
    // The row veil: a removal writes the Host state, and the table only
    // changes once the re-read lands. That gap is what the user used to sit
    // through in silence, reading a still-listed account as "the delete did
    // nothing". A test keeps no veil — it changes no row membership, and its
    // result already has its own line in the log.
    rowBusyAction === 'remove'
      ? h(BusyOverlay, {
          visible: true,
          message: t('row.poolRowRemoving'),
          hint: t('row.veilHintList'),
        })
      : null,
    // Saving gets the same veil as every other write in this section.
    //
    // `saving` already spans the whole operation and not merely the write: it
    // is set before `writePoolPreferences` and cleared in the `finally`, after
    // `onSaved()` has awaited the re-read (see `save`). So the veil comes down
    // exactly when the panel shows the stored values — which is the same rule
    // the removal veil follows, and the reason this needs no extra state.
    saving
      ? h(BusyOverlay, {
          visible: true,
          message: t('row.poolSaving'),
          hint: t('row.veilHintList'),
        })
      : null,
    // The header is the title plus ONE answer to "who is serving?".
    //
    // The subtitle ("4 accounts in this region · target model X") and the
    // paragraph beside the badge are both GONE. Neither was wrong, but both
    // stated things the rest of the block already shows: the account count is
    // the member table's row count, and the target model is the value of the
    // 「target test model」 control right below — including where that value came
    // from. Two extra lines of prose above the first control is a lot of reading
    // before anything can be acted on.
    h('div', { className: 'dsm-workbuddy-pool-head' },
      h('h3', { className: 'dsm-workbuddy-pool-title' }, t('row.poolTitle')),
      // The free-model quota caveat, in the gap beside the heading (moved here
      // on request; before that it sat under the region pair, and briefly above
      // the model list).
      //
      // WHY BESIDE THE HEADING. It is a CAVEAT that applies to the whole tab —
      // every account below serves the same gateways, so the limit is a property
      // of the panel rather than of one row, one account or one model. Sitting
      // on the heading's own line makes it read as a note ON this section
      // instead of as a paragraph that interrupts whatever follows it. It is the
      // space that was empty anyway: the heading is short and the serving-account
      // badge is pushed to the right edge.
      //
      // BOLD, and deliberately not an error banner: it corrects the assumption
      // that ×0 means unlimited (issue #56), and the behaviour it states is
      // normal product behaviour rather than a failure.
      h('p', { className: 'dsm-workbuddy-free-quota-warn' }, t('row.tabFreeQuotaWarn')),
      // One slot, not two. With the pool off this is the picker — the name is
      // there because the control carries it, so a badge repeating it would be
      // the same fact twice in one row of pixels. With the pool on there is
      // nothing to pick, so the slot falls back to the badge: the pool's whole
      // job is deciding who gets billed, and a row tint alone answers "who is it
      // right now" only for someone already looking.
      manualPicker !== null
        ? manualPicker
        : currentName === undefined
          ? null
          : h('span', { className: 'dsm-workbuddy-pool-current-badge' },
              t('row.poolCurrentHeader', { account: currentName })),
    ),

    // The mode switch, FIRST.
    //
    // It used to live at the bottom of the panel, inside the settings card —
    // about 400px below the batch buttons it governs, and below the table whose
    // every column changes meaning with it (「未入池」 only matters when the pool
    // is what picks). This page has exactly two modes, "the plugin picks" and
    // "you pick"; the control that selects between them has to come before the
    // mode-specific controls, not after all of them.
    //
    // It deliberately keeps the `dsm-workbuddy-pool-settings` class: that is the
    // settings-GROUP style (bordered, stacked rows), and the component tests
    // locate the pool switch as the first checkbox inside it.
    h('div', { className: 'dsm-workbuddy-pool-settings dsm-workbuddy-pool-modebar' },
      h('div', { className: 'dsm-workbuddy-pool-modebar-row' },
        h('label', { className: 'sw' },
          h('input', {
            type: 'checkbox',
            checked: active.enabled,
            disabled: !canEditPool,
            onChange: (event: { currentTarget: { checked: boolean } }) => {
              const next = event.currentTarget.checked
              editDraft(current => ({ ...current, enabled: next }))
            },
          }),
          h('span', { className: 'sw-track' }),
        ),
        h('b', { className: 'dsm-workbuddy-pool-modebar-label' }, t('row.poolEnabled')),
        // The RUNNING mode, not the draft: the switch shows the pending edit and
        // the dirty chip beside it says the edit is pending, so this chip is free
        // to answer the different question — "what is the pool doing right now?".
        // Reading the draft here would label the page 「自动挑号」 while the saved
        // pool was still off and the manual picker below was still in charge,
        // which is the "shows A, bills B" trap this section keeps guarding
        // against (see `poolRunning`).
        h('span', { className: 'dsm-workbuddy-pool-modebar-state' },
          poolRunning ? t('row.poolModeAuto') : t('row.poolModeManual')),
        // Unsaved state sits beside the switch because the switch is the first
        // thing a user can dirty. It used to sit on the settings card's heading,
        // i.e. below everything it warned about.
        dirty ? h('span', { className: 'dsm-workbuddy-pool-dirty' }, t('row.poolDirty')) : null,
      ),
      // ONE line, and only one: the same paragraph used to appear twice — once
      // under the batch buttons and again under the switch at the bottom — which
      // read as a developer comment that had leaked into the page, and made the
      // page look longer than it is. The ranking rules it used to summarise have
      // their own disclosure in the member block, where the ordering is actually
      // edited; a second copy here would be the same duplication in a new place.
      h('p', { className: 'dsm-workbuddy-pool-note' }, t('row.poolEnabledHint')),

      // THE AUTOMATIC CHECK-IN (issue #191).
      //
      // Beside the pool switch because it is the same kind of decision — "the
      // plugin may act on these accounts by itself" — and because the accounts
      // it acts on are exactly the ones checked below it. Only on a region with
      // a check-in at all: the international gateway has none, and offering a
      // switch whose only outcome is a predictable refusal is worse than
      // omitting it.
      h('div', { className: 'dsm-workbuddy-pool-automation' },
        h('div', { className: 'dsm-workbuddy-pool-automation-head' },
          h('span', { className: 'dsm-workbuddy-pool-automation-title' }, t('row.poolAutomationTitle')),
          h('span', { className: 'dsm-workbuddy-pool-automation-meta' },
            t('row.poolAutomationSummary', { count: automationEnabledCount, total: automationTotalCount })),
        ),
        h('div', { className: 'dsm-workbuddy-pool-automation-groups' },
          h('h5', { className: 'dsm-workbuddy-pool-automation-group-title dsm-workbuddy-pool-daily' },
            t('row.poolAutomationDaily')),
          h('h5', { className: 'dsm-workbuddy-pool-automation-group-title dsm-workbuddy-pool-protect' },
            t('row.poolAutomationProtection')),
      pool.checkinSupported
        ? h('div', { className: 'dsm-workbuddy-pool-auto-checkin dsm-workbuddy-pool-daily dsm-workbuddy-pool-checkin-block' },
            renderToggle({
              field: 'autoCheckin',
              label: t('row.poolAutoCheckin'),
              hint: t('row.poolAutoCheckinHint'),
              checked: active.autoCheckin,
              disabled: !canEditPool,
              onChange: next => editDraft(current => ({ ...current, autoCheckin: next })),
              // Only present once the runner has something to report.
              ...autoCheckinStatus === null ? {} : { badge: autoCheckinStatus.badge, children: autoCheckinStatus.notes },
            }),
          )
        : null,
      // GROWTH CENTER (issue #286): two opt-in background jobs, BOTH regions,
      // plus the CN-only cat-travel switch (issue #463). Same DOM shape as
      // the check-in switch, same "draft until Save" rule. Kept separate from
      // check-in because the growth API exists in both regions — the
      // international account has no check-in but DOES have these rewards.
      // The travel switch is rendered only when the Host reports the region
      // supports it (CN); a global card never offers a control that could only
      // be refused.
      h('div', { className: 'dsm-workbuddy-pool-auto-checkin dsm-workbuddy-pool-daily dsm-workbuddy-pool-growth' },
        renderToggle({
          field: 'growthRedeem',
          label: t('row.poolGrowthRedeem'),
          hint: t('row.poolGrowthRedeemHint'),
          checked: active.growthRedeem,
          disabled: !canEditPool,
          onChange: next => editDraft(current => ({ ...current, growthRedeem: next })),
        }),
        renderToggle({
          field: 'growthActivity',
          label: t('row.poolGrowthActivity'),
          hint: t('row.poolGrowthActivityHint'),
          checked: active.growthActivity,
          disabled: !canEditPool,
          onChange: next => editDraft(current => ({ ...current, growthActivity: next })),
        }),
        pool.travelSupported === true
          ? renderToggle({
              field: 'growthTravel',
              label: t('row.poolGrowthTravel'),
              hint: t('row.poolGrowthTravelHint'),
              checked: active.growthTravel,
              disabled: !canEditPool,
              onChange: next => editDraft(current => ({ ...current, growthTravel: next })),
            })
          : null,
      ),
      // CREDENTIAL RENEWAL: a PEER of the three reward jobs, not a sub-option of
      // any of them. Reward capability is decided by the upstream activity status,
      // not by a stale enterpriseId hint (#504), while renewal is about keeping a
      // credential sendable, which every renewable pool member needs;
      // desktop/import credentials stay read-only. Its own clock, so it also keeps running on days when
      // every reward was already settled. Off disables EARLY refresh on every
      // path of this region (the background pass and use-driven hand-outs
      // alike); an expired plugin login still refreshes on demand when next used.
      // Same DOM shape and the same "draft until Save" rule keep the four
      // switches one visual family.
      //
      // Daily blocks come before protection blocks, and the grid packs densely:
      // the international pool has no check-in block, so a sparse cursor left
      // its growth block one row below the protection column instead of filling
      // the empty slot beside it.
      h('div', { className: 'dsm-workbuddy-pool-auto-checkin dsm-workbuddy-pool-protect' },
        renderToggle({
          field: 'refreshCredentials',
          label: t('row.poolRefreshCredentials'),
          hint: t('row.poolRefreshCredentialsHint'),
          checked: active.refreshCredentials,
          disabled: !canEditPool,
          onChange: next => editDraft(current => ({ ...current, refreshCredentials: next })),
        }),
      ),
      // Keep the saved choices editable even while inactive, so a user can
      // configure the pool and its cooldown policy in a single Save.
      region === 'cn' ? h('div', { className: 'dsm-workbuddy-pool-cascade dsm-workbuddy-pool-protect' },
        ...([
          ['cascadeGuard', 'row.poolCascadeGuard', 'row.poolCascadeGuardHint'],
          ['autoWaitForReset', 'row.poolAutoWaitForReset', 'row.poolAutoWaitForResetHint'],
        ] as const).map(([field, label, hint]) => renderToggle({
          field,
          label: t(label),
          hint: t(hint),
          checked: active[field],
          disabled: !canEditPool || saving,
          onChange: next => editDraft(current => ({ ...current, [field]: next })),
        })),
      ) : null,
        ),
      ),
    ),

    // "In use" and "in the pool" are orthogonal, and the row cannot say both
    // without looking self-contradictory: a green 「当前使用」 badge next to a grey
    // 「未入池」 on the same line, under a count of 「已选 0 / 1」, reads as a bug.
    // It is not — the account is serving right now and is not a rotation member —
    // but the explanation has to exist SOMEWHERE, so it goes here, in one line,
    // only in the state that needs it.
    poolRunning && currentAccount !== undefined && !effectiveMembers.includes(currentAccount.accountId)
      ? h('p', { className: 'dsm-workbuddy-pool-note dsm-workbuddy-pool-serving-note' },
          t('row.poolServingOutside', { account: currentName ?? '' }))
      : null,

    // The manual picker is NOT here any more: it moved into the header line,
    // where it shares one slot with the 「current: X」 badge (see `manualPicker`).
    // Two controls, one question — stating "who serves" in the title row and
    // again in a row of its own further down was the third repetition of the
    // same account name on one screen.

    // (The long "what the switch does" paragraph that used to stand here is
    // gone: the same text was rendered twice on one screen — here and under the
    // settings card's switch — and the switch it explained is now the first
    // control on the page, with a one-line hint beside it.)

    // Failover needs somewhere to go. With every member measured unusable (or
    // none checked at all) a failure is reported instead of retried, so say so
    // rather than leaving the user to infer it from a failed request.
    //
    // TWO verdicts, and the difference is the whole point of issue #64. When
    // every member is blocked by the SAME model, the generic "no usable account"
    // sentence names the wrong suspect: the accounts are healthy, and the user's
    // first instinct — switch accounts — is the one action that cannot help.
    // The model-wide branch is checked FIRST so it wins; the generic one stays
    // for the mixed and account-level cases it describes correctly.
    // ...
    // Gated on "there ARE members": with nothing checked, "no usable account"
    // names the wrong cause and sends the user hunting for a blocked account
    // when the actual fix is to tick a box. That case now gets the inline hint
    // beside the batch buttons instead.
    poolRunning && effectiveMembers.length > 0 && usable.length === 0
      ? allMembersBlockedByModel(pool?.accounts ?? [], effectiveMembers, active.memberAccountIds)
        ? h('p', { className: 'dsm-workbuddy-pool-warn', role: 'status' },
            `${t('row.poolModelWideBusy')} ${t('row.poolModelWideBusyHint')}`)
        : h('p', { className: 'dsm-workbuddy-pool-warn', role: 'status' },
            `${t('row.poolNoCandidate')} ${t('row.poolNoCandidateHint')}`)
      : null,

    // Membership is chosen here, explicitly. The header carries the select-all
    // control so "include everything" is one click, while the default stays
    // empty — checking nothing must never silently mean "all of them".
    h('div', { className: 'dsm-workbuddy-pool-members' },
      h('div', { className: 'dsm-workbuddy-pool-members-head' },
        h('div', null,
          h('h4', {
            className: 'dsm-workbuddy-pool-members-title',
            title: t('row.poolMembersHint'),
          }, t('row.poolMembersTitle')),
        ),
        h('div', { className: 'dsm-workbuddy-pool-members-actions' },
          h('span', { className: 'dsm-workbuddy-pool-hint' }, t('row.poolSelectedCount', {
            count: effectiveMembers.length,
            total: pool.accounts.length,
          })),
          h('button', {
            type: 'button',
            className: 'dsm-btn dsm-btn-outline dsm-workbuddy-pool-small-btn',
            disabled: pool.accounts.length === 0 || !canEditPool,
            onClick: () => selectAll(true),
          }, t('row.poolSelectAll')),
          h('button', {
            type: 'button',
            className: 'dsm-btn dsm-btn-outline dsm-workbuddy-pool-small-btn',
            disabled: effectiveMembers.length === 0 || !canEditPool,
            onClick: () => selectAll(false),
          }, t('row.poolSelectNone')),
          /**
           * HOW THIS POOL ORDERS ITS ACCOUNTS — a two-state switch (issue #240).
           *
           * Both states are always rendered, with the active one pressed, because
           * the pair IS the explanation: "自动排序 / 手动排序" told the user which
           * mode they were in only after they had already guessed. A single
           * "reset" button (the first attempt at this) said nothing at all in the
           * automatic state — it simply vanished, so the card never stated which
           * of the two policies was in force.
           *
           * Choosing 自动排序 clears the manual order; choosing 手动排序 keeps the
           * order currently on screen and marks the draft manually ordered. That
           * is why "manual" needs no separate list to seed: the rows the user is
           * looking at ARE the order they are choosing, and `orderIds` already
           * derives it from the visible sequence.
           */
          h('span', {
            className: 'dsm-workbuddy-pool-sortseg',
            role: 'group',
            'aria-label': t('row.poolSortModeTitle'),
          },
            ...([false, true] as const).map(manual => h('button', {
              key: manual ? 'manual' : 'auto',
              type: 'button',
              className: `dsm-workbuddy-pool-sortseg-btn${orderIsManual === manual ? ' dsm-workbuddy-pool-sortseg-on' : ''}`,
              'aria-pressed': orderIsManual === manual,
              // Manual ordering is only meaningful with something to order: an
              // empty pool would switch to a mode whose arrows do not exist.
              disabled: !canEditPool || (manual && effectiveMembers.length === 0),
              title: manual ? t('row.poolSortManualTitle') : t('row.poolSortAutoTitle'),
              onClick: () => { void setSortManual(manual) },
            }, manual ? t('row.poolSortManual') : t('row.poolSortAuto'))),
          ),
        ),
      ),
      // The batch bar sits HERE — under the member heading, above the rows —
      // because every button on it acts on the set that heading describes: the
      // 「已选 N / M」 count and 全选 / 全不选 are one line above, and the
      // checkboxes they count are in the table one line below. It used to stand
      // ABOVE the whole member block, where it read as a page-level toolbar and
      // had the buttons asking "act on WHICH accounts?" a full block before the
      // control that answers it.
      //
      // Two clusters, one row: on the left, things done TO the accounts you
      // checked; on the right, re-reading which accounts exist at all.
      //
      // The batch buttons are MANUAL actions, so they are deliberately NOT gated on
      // the pool switch: the switch decides whether the plugin picks the serving
      // account by itself, not whether the user may act on the accounts they
      // checked. Gating them on the switch made "switch the pool off" mean "you can
      // no longer check in or test anything", which is the opposite of what the
      // switch is for — and left a user with no manual path at all.
      h('div', { className: 'dsm-workbuddy-pool-actions' },
        h('div', { className: 'dsm-workbuddy-pool-actions-group' },
          pool.checkinSupported
            ? h('button', {
                type: 'button',
                className: 'dsm-btn dsm-btn-primary',
                // Disabled with an EMPTY pool: the buttons act on checked accounts
                // only, so a pool with nothing checked has nothing to run.
                disabled: busy !== undefined || effectiveMembers.length === 0,
                onClick: () => { void runAction('checkin') },
              }, busy === 'checkin' ? t('row.poolCheckingIn') : t('row.poolCheckinAll'))
            : null,
          h('button', {
            type: 'button',
            className: 'dsm-btn dsm-btn-outline',
            disabled: busy !== undefined
              // Same criterion as the check-in button beside it. This one still
              // counted the SAVED list, so a ghost id (a member whose sign-in is
              // gone) left the button enabled while the batch ran on zero accounts
              // — and the log then announced a test that never happened. The two
              // buttons act on the same set and must gate on the same set.
              || effectiveMembers.length === 0
              // Refuse BOTH unresolvable-target states. Previously only 'none' was
              // checked, so a saved id that had dropped out of the catalog enabled
              // this button and the Host ran a batch against a model the region no
              // longer offers.
              || pool.targetModelSource === 'none'
              || pool.targetModelSource === 'stale',
            title: pool.targetModelSource === 'none'
              ? t('row.poolTargetNone')
              : pool.targetModelSource === 'stale' ? t('row.poolTargetStale', { model: pool.staleTargetModelId ?? '' }) : undefined,
            onClick: () => { void runAction('test') },
          }, busy === 'test' ? t('row.poolTesting') : t('row.poolTestAll')),
          // Growth "run now" buttons (issue #286). Both regions, both manual —
          // deliberately NOT gated on the opt-in switches: a click is the user
          // explicitly asking to run it once, which is independent of the timer.
          h('button', {
                type: 'button',
                className: 'dsm-btn dsm-btn-outline',
                disabled: busy !== undefined || effectiveMembers.length === 0,
                title: t('row.poolGrowthRedeemRunHint'),
                onClick: () => { void runAction('growth-redeem') },
          }, busy === 'growth-redeem' ? t('row.poolGrowthRedeemRunning') : t('row.poolGrowthRedeemRun')),
          h('button', {
                type: 'button',
                className: 'dsm-btn dsm-btn-outline',
                disabled: busy !== undefined || effectiveMembers.length === 0,
                title: t('row.poolGrowthActivityRunHint'),
                onClick: () => { void runAction('growth-activity') },
          }, busy === 'growth-activity' ? t('row.poolGrowthActivityRunning') : t('row.poolGrowthActivityRun')),
          pool.travelSupported === true
            ? h('button', {
                    type: 'button',
                    className: 'dsm-btn dsm-btn-outline',
                    disabled: busy !== undefined || effectiveMembers.length === 0,
                    title: t('row.poolTravelRunHint'),
                    onClick: () => { void runAction('travel') },
              }, busy === 'travel' ? t('row.poolTravelRunning') : t('row.poolTravelRun'))
            : null,
          // The Host answers a batch only when it is done, so there is no per-row
          // progress to report. The line therefore states the one thing that IS
          // true while it runs — accounts are being handled one at a time — instead
          // of naming an account that may not be the one in flight.
          busy !== undefined
            ? h('span', { className: 'dsm-workbuddy-pool-hint' }, t('row.poolBusyHint'))
            // Why both buttons are dead, right where the user is looking. This
            // sentence used to be an amber banner under the member table — a whole
            // screen away from the buttons it explained, and it made the only
            // coloured thing on the page a footnote instead of an error.
            : effectiveMembers.length === 0
              ? h('span', { className: 'dsm-workbuddy-pool-hint' }, t('row.poolNoneSelectedHint'))
              : null,
        ),
        // Re-reading the local sign-ins. Beside the member table rather than in the
        // card header: a sign-in that appeared externally shows up as a new row to
        // tick, so this is the control that makes it appear.
        onRescan === undefined
          ? null
          : h('div', { className: 'dsm-workbuddy-pool-actions-group' },
              h('button', {
                type: 'button',
                className: 'dsm-btn dsm-btn-outline',
                disabled: rescanning === true,
                onClick: onRescan,
              }, rescanning === true ? t('row.accountsScanning') : t('row.accountsRescan')),
            ),
      ),

      // The ordering rules are NOT here any more: this is reference text, and it
      // used to sit between the member heading and the first account row, so a
      // collapsed disclosure line was the last thing read before the accounts
      // themselves — annotation before data. It now lives at the top of 「更多
      // 设置」, below everything actionable (see `orderRules`).

      // 设备头档位：它同时决定"这台机器对外声称自己是谁"和每一行那个齿轮能不能
      // 用，所以必须贴着账号表——埋进「更多设置」会让齿轮看起来时好时坏。
      //
      // 「真实值」在已知取不到 token 的平台上**禁用**：一个能点、点了没用、只能靠
      // 降级兜底的选项比不提供更差——用户以为切过去了，状态行却一直空着。判定由
      // Host 给（`realTier`），界面不猜平台：mac 上 SDK 能发现、probe 也答 ready，
      // 坏的是取 token 那一环，光看平台名判断不出"装了没装"。
      deviceMode === undefined || onDeviceModeChange === undefined
        ? null
        : h('div', {
            className: 'dsm-workbuddy-device-mode',
            title: modeHintBlocked
              ? t('row.deviceModeRealUnsupported')
              : deviceMode === 'real' ? t('row.deviceModeHintReal') : t('row.deviceModeHintVirtual'),
          },
            h('span', { className: 'dsm-workbuddy-device-mode-title' }, t('row.deviceModeTitle')),
            h('span', {
              className: 'dsm-workbuddy-device-mode-seg',
              role: 'group',
              'aria-label': t('row.deviceModeTitle'),
            },
              ...(['virtual', 'real'] as const).map(mode => {
                const blocked = mode === 'real' && realTierUsable === false
                return h('button', {
                  key: mode,
                  type: 'button',
                  className: `dsm-workbuddy-device-seg-btn${deviceMode === mode ? ' dsm-workbuddy-device-seg-on' : ''}`,
                  'aria-pressed': deviceMode === mode,
                  disabled: deviceModeBusy || blocked,
                  title: blocked ? t('row.deviceModeRealUnsupported') : undefined,
                  onClick: () => { void changeDeviceMode(mode) },
                }, t(mode === 'virtual' ? 'row.deviceModeVirtual' : 'row.deviceModeReal'))
              }),
            ),
          ),

      h('div', { className: `dsm-workbuddy-pool-table${pool.checkinSupported ? ' dsm-workbuddy-pool-table-checkin' : ''}` },
        // No column header (#313): the two-line grid read as a broken header in
        // the card. The values are self-describing (checkbox + name, credits
        // figure, verdict line, buttons), so the table goes straight to rows.
        ...(() => {
          const ordered = sortAccountsByOrder(visibleAccounts, orderIds)
          // `memberSeen` counts how many member rows we've emitted so far, 0-based
          // among members (not among all rows). The first/last member row needs to
          // know where it sits to disable the ↑ on the first and ↓ on the last.
          let memberSeen = 0
          let memberTotal = 0
          for (const account of ordered) {
            if (active.memberAccountIds.includes(account.accountId)) memberTotal += 1
          }
          return ordered.map(account => {
            const isMember = active.memberAccountIds.includes(account.accountId)
            const left = isMember ? memberSeen : -1
            const right = isMember ? memberTotal - 1 - memberSeen : -1
            if (isMember) memberSeen += 1
            return renderAccountRow({
              t,
              account,
              displayName: labelFor(account.accountId, account.accountName),
              checked: isMember,
              canEdit: canEditPool,
              checkinSupported: pool.checkinSupported,
              onEditAlias: (anchor, trigger) => {
                if (aliasBusy) return
                if (aliasEditing?.accountId === account.accountId) {
                  closeAlias()
                  return
                }
                aliasTriggerRef.current = trigger
                setAliasEditing({ accountId: account.accountId, anchor })
              },
              aliasEditing: aliasEditing?.accountId === account.accountId,
              aliasEditDisabled: aliasBusy,
              ...aliasEditing?.accountId === account.accountId && typeof document !== 'undefined' ? {
                aliasEditor: createPortal(h(AccountAliasEditor, {
                  key: `alias-${account.accountId}`,
                  t,
                  region,
                  account,
                  anchor: aliasEditing.anchor,
                  onChanged: (accountId, alias) => {
                    const base = pool?.accounts.find(entry => entry.accountId === accountId)?.alias
                    setAliasOverrides(previous => ({ ...previous, [accountId]: { value: alias, base } }))
                  },
                  ...onRefresh === undefined ? {} : { onRefresh },
                  onBusyChange: setAliasBusy,
                  onClose: closeAlias,
                }), document.body),
              } : {},
              onToggle: next => toggleMember(account.accountId, next),
              // Per-row actions, right side of the row. A `busy` row gates ITS OWN
              // buttons only: see the rowBusyAccountId note in renderAccountRow.
              busy: rowBusyAccountId === account.accountId,
              rowBusy: rowBusyAccountId !== undefined,
              rowBusyAction,
              /** The pill also needs to know WHICH row is busy, not just that one is. */
              claimBusy: rowBusyAccountId === account.accountId,
              testDisabled: pool.targetModelSource === 'none' || pool.targetModelSource === 'stale',
              targetHint: pool.targetModelSource === 'none'
                ? t('row.poolTargetNone')
                : pool.targetModelSource === 'stale' ? t('row.poolTargetStale', { model: pool.staleTargetModelId ?? '' }) : undefined,
              // Compared against the SAVED resolution (`pool.targetModelId`), not
              // the draft: a model the user is merely considering must not make
              // every row suddenly reprint its model id.
              poolModelId: pool.targetModelId ?? '',
              onTest: () => { void runRowTest(account.accountId) },
              onRemove: () => { void runRowRemove(account.accountId, account.accountName) },
              // 齿轮只在 Host 真的能保存时才出现；「真实值」档下置灰但仍可点，
              // 点了弹出"为什么"。两条路都通向一次说明，而不是一个死按钮。
              ...onSaveDeviceProfile === undefined ? {} : {
                onEditDevice: () => {
                  if (deviceMode === 'real') {
                    setDeviceBlockedOpen(true)
                    return
                  }
                  setDeviceError(undefined)
                  setDeviceEditing({ accountId: account.accountId, name: labelFor(account.accountId, account.accountName) })
                },
              },
              deviceGearBlocked: deviceMode === 'real',
              // Per-campaign claim, passed through as a factory: the button is
              // rendered only for benefits that are actually claimable, and the
              // row supplies the campaign so one route serves both kinds.
              onClaim: (kind, title, creditNum) => {
                void runRowClaim(account.accountId, account.accountName, kind, title, creditNum)
              },
              // Manual-sort props (see renderAccountRow): the 1-based rank among
              // members, whether ordering is manual, and whether this row's move
              // arrows are enabled. First member's ↑ and last member's ↓ are
              // disabled but still rendered so rows never shift position.
              orderIndex: isMember && orderIsManual ? left + 1 : undefined,
              orderIsManual,
              // The DRAFT's `enabled`, not the saved one (`pool.enabled`). The
              // arrows live in the membership block, which the user builds up in
              // the draft: tick an account, order it, then press Save once. Gating
              // on the SAVED switch made the arrows not exist until a save the
              // user had no reason to suspect was required — the order looked
              // impossible to set, and the next Save then had nothing to write.
              // Still the draft, never a claim about the running pool:
              // `poolRunning` (saved) remains the single source for what is live.
              // Arrows exist only where they can act: manual mode. Gating on
              // `orderIsManual` rather than merely on membership is what makes
              // the two modes visually distinct — automatic shows the dashed
              // badge and nothing else.
              moveEnabled: active.enabled && isMember && canEditPool && orderIsManual,
              onMoveUp: () => { void moveMember(account.accountId, -1) },
              onMoveDown: () => { void moveMember(account.accountId, 1) },
              moveUpDisabled: left <= 0,
              moveDownDisabled: right <= 0,
            })
          })
        })(),
      ),
      // (The empty-pool amber banner that stood here is gone — the same fact is
      // stated inline beside the two disabled buttons, which is where the user
      // hits it. A second, louder copy 300px below only made the page look
      // broken in two places.)
      // State the discrepancy instead of silently ignoring the stale ids: the
      // user's saved list still contains them, and they need to know why the
      // pool behaves as if they were absent — and WHICH they are (issue #60).
      ghostMembers.length === 0
        ? null
        : h('div', { className: 'dsm-workbuddy-pool-ghosts' },
            h('p', { className: 'dsm-workbuddy-pool-warn', role: 'status' },
              t('row.poolGhostMembers', {
                count: ghostMembers.length,
                names: ghostNameList(ghostMembers),
              })),
            // One removable chip per ghost. This is the "corresponding mark" the
            // warning never had: the ids have no row in the table above (that
            // roster is local sign-ins, and a ghost is precisely the member that
            // is not in it), so without this the user could see that something
            // was wrong but had nowhere to act.
            h('ul', { className: 'dsm-workbuddy-pool-ghost-list' },
              ghostMembers.map(ghost => h('li', { key: ghost.id, className: 'dsm-workbuddy-pool-ghost' },
                h('span', { className: 'dsm-workbuddy-pool-ghost-name' }, ghost.label),
                h('button', {
                  type: 'button',
                  className: 'dsm-workbuddy-pool-ghost-remove',
                  title: t(ghost.named ? 'row.poolGhostRemoveNamed' : 'row.poolGhostRemoveUnnamed', {
                    account: ghost.label,
                  }),
                  'aria-label': t('row.poolGhostRemove', { account: ghost.label }),
                  disabled: saving,
                  onClick: () => { removeGhost(ghost.id) },
                }, '✕'))))),
      dirty && !sameIds(active.memberAccountIds, saved.memberAccountIds)
        ? h('p', { className: 'dsm-workbuddy-pool-dirty' }, t('row.poolUnsavedMembers'))
        : null,
    ),

    pool.targetModelSource === 'none'
      ? h('p', { className: 'dsm-workbuddy-pool-warn', role: 'status' },
          `${t('row.poolTargetNone')} ${t('row.poolTargetNoneHint')}`)
      : null,
    // The saved target is no longer offered. Reported rather than silently
    // swapped for the free model: testing something the user did not choose
    // would be its own defect.
    pool.targetModelSource === 'stale'
      ? h('div', { className: 'dsm-workbuddy-pool-conflict' },
          h('span', { className: 'dsm-workbuddy-pool-conflict-main' },
            h('b', null, t('row.poolTargetStale', { model: pool.staleTargetModelId ?? '' })),
            h('span', null, t('row.poolTargetStaleHint')),
          ),
          h('button', {
            type: 'button',
            className: 'dsm-btn dsm-btn-outline',
            disabled: !canEditPool,
            onClick: () => { editDraft(current => ({ ...current, targetModelId: '' })) },
          }, t('row.poolTargetStaleClear')),
        )
      : null,

    actionError === undefined ? null
      : h('p', { className: 'dsm-workbuddy-pool-error', role: 'alert' }, actionError),
    actionNotice === undefined ? null
      : h('p', { className: 'dsm-workbuddy-pool-warn', role: 'status' }, actionNotice),

    renderSettings({
      t, pool, active, dirty, saving, siblingBusy: siblingBusy === true,
      saveError, staleNotice, settingsScope,
      onEdit: editDraft, onSave: () => { void save() }, onDiscard: discard,
      appendLog, targetProvenance, orderRules,
      ...sessionAccount === undefined ? {} : { sessionAccount },
      ...accountTools === undefined ? {} : { accountTools },
    }),

    h('details', { className: 'dsm-workbuddy-pool-log-disclosure' },
      h('summary', { className: 'dsm-workbuddy-pool-log-summary' },
        h('span', null, t('row.poolLogTitle')),
        log.length === 0
          ? null
          : h('span', { className: 'dsm-workbuddy-pool-log-count' }, t('row.poolLogCount', { count: log.length })),
      ),
      renderLog({ t, log, busy: busy !== undefined, onClear: () => { logStore.set(region, []); setLog([]) } }),
    ),

    // 设备参数弹窗挂在 section 末尾：它是 fixed 定位的遮罩，DOM 位置不影响呈现，
    // 挂在这里能保证它盖在整段内容之上（而不是被下面的表格挤开）。
    deviceEditing === undefined
      ? null
      : h(DeviceProfileDialog, {
          t,
          accountName: deviceEditing.name,
          // 已保存的值：只有被覆盖过的那一项才非空，另一项留空即"继续派生"。
          saved: {
            machineId: deviceProfiles?.[deviceEditing.accountId]?.machineId ?? '',
            sessionId: deviceProfiles?.[deviceEditing.accountId]?.sessionId ?? '',
          },
          // 这个账号留空时到底会发什么：按 uid 派生，所以同一台机器上不同账号
          // 必然不同。算不出来时只给一句原因，不给一个假的值。
          ...derivedPropsFor(deviceEditing.accountId),
          saving: deviceSaving,
          ...deviceError === undefined ? {} : { error: deviceError },
          onCancel: () => {
            setDeviceEditing(undefined)
            setDeviceError(undefined)
          },
          onSave: values => { void saveDeviceProfileFor(deviceEditing.accountId, values) },
        }),
    deviceBlockedOpen ? h(DeviceModeBlockedDialog, { t, onClose: () => setDeviceBlockedOpen(false) }) : null,
  )
}

/** An account's display name by id, or undefined when it is not listed. */
function nameOf(accountId: string, pool: WorkBuddyWebPool | undefined): string | undefined {
  const account = pool?.accounts.find(entry => entry.accountId === accountId)
  return account === undefined ? undefined : account.accountName
}

/** One account's row. */
function renderAccountRow(input: {
  t: Translate
  account: WorkBuddyWebPoolAccount
  /** Alias-aware label: 「alias · full name」 / full name / numbered default. */
  displayName: string
  checked: boolean
  canEdit: boolean
  /** Whether this region has a check-in at all; the column is omitted when not. */
  checkinSupported: boolean
  /** Toggle the inline alias editor for this row. */
  onEditAlias: (anchor: { top: number; left: number; bottom: number; right: number }, trigger: HTMLButtonElement) => void
  aliasEditing: boolean
  aliasEditDisabled: boolean
  /** Editor mounted inside this row only while open. */
  aliasEditor?: ReactNode
  onToggle: (next: boolean) => void
  /**
   * A per-row action is in flight for THIS row: its own buttons gate on it.
   *
   * Deliberately NOT "any row is busy". Gating every row on a single global flag
   * made one claim repaint every other row's pill as 「领取中…」, which reads as
   * one click claiming the whole pool — the opposite of what this row-level
   * button means (issue #79). Only this row's pill may say it is claiming.
   */
  busy: boolean
  /** SOME row has an action in flight; the toolbar-level actions gate on it. */
  rowBusy: boolean
  /** The region cannot name a target model; the test button says why. */
  testDisabled: boolean
  targetHint: string | undefined
  /**
   * The model the pool would measure with RIGHT NOW.
   *
   * Every row shares one test model, so printing it on every row restated the
   * same id N times and pushed each row onto a third line. The row prints a
   * model only when its own measurement used a DIFFERENT one — which is the
   * only case where the reader has something to learn.
   */
  poolModelId: string
  /** Run a single-account test against THIS account's target model. */
  onTest: () => void
    /** Forget this account's plugin-stored credential. */
  onRemove: () => void
  /**
   * Claim one campaign on THIS account. Rendered per claimable benefit, so the
   * campaign kind and its wording travel with the click instead of being
   * re-derived from the row at claim time.
   */
  onClaim: (kind: 'compensation' | 'gift', title: string, creditNum: number) => void
  /** Which per-row action is in flight, so the claim button can name its state. */
  rowBusyAction: 'test' | 'remove' | 'claim' | undefined
  /** This row's own claim is the action in flight (never another row's). */
  claimBusy: boolean
  /** 1-based rank among members; undefined when not a member / not manually ordered. */
  orderIndex: number | undefined
  /** Whether the pool order is user-pinned (vs the credit policy picking it). */
  orderIsManual: boolean
  /** The ↑/↓ buttons render only when the pool is enabled AND this row is checked. */
  moveEnabled: boolean
  onMoveUp: () => void
  onMoveDown: () => void
  /** First member's ↑ (and last member's ↓) stay visible but disabled, so rows never shift. */
  moveUpDisabled: boolean
  moveDownDisabled: boolean
  /**
   * 打开这个账号的设备参数弹窗；undefined = 这台 Host 没有设备设置路由，
   * 整颗齿轮不渲染（而不是渲染一个点了没反应的）。
   */
  onEditDevice?: () => void
  /**
   * 「真实值」档下齿轮置灰。
   *
   * 仍然是 `<button>` 而不是 `disabled`：置灰表达"现在用不了"，点击表达"为什么"。
   * 一个真正 disabled 的按钮点不动，用户只会以为界面坏了。
   */
  deviceGearBlocked: boolean
}): ReturnType<typeof h> {
  const {
    t, account, displayName, checked, canEdit, checkinSupported, onEditAlias, aliasEditing, aliasEditDisabled, aliasEditor, onToggle, busy, rowBusy, testDisabled,
    targetHint, onTest, onRemove, onClaim, rowBusyAction, claimBusy, orderIndex, orderIsManual, moveEnabled,
    onMoveUp, onMoveDown, moveUpDisabled, moveDownDisabled, poolModelId,
    onEditDevice, deviceGearBlocked,
  } = input
  const name = displayName
  const excluded = exclusionText(t, account.excludedBy)
  // What is about to be lost, from the ONE rule the composer row and the card
  // banner share (`credit-lapse.ts`, issue #346): one-off expiries plus monthly
  // resets, `undefined` when the balance was never read or nothing is lapsing.
  const lapse = lapsingOf(account.credits, account)
  const probe = account.probe
  /**
   * Would the exclusion label say what line two already says?
   *
   * Both facts come from the SAME measurement: `excludedBy` is derived from the
   * probe, so for every outcome that doubles as an exclusion reason (rate-limited,
   * model-busy, out-of-credit, credential-rejected, account-restricted,
   * unavailable, not-found, failed) the label is a second copy of the verdict a
   * few pixels away. Comparing the REASON CODE, not the translated string: the
   * string comparison this replaces covered only `rate-limited`, so 「模型繁忙 ·
   * … · 模型繁忙」 and 「积分用尽 · … · 积分用尽」 still printed the verdict twice —
   * and it would have silently un-fixed itself on the next wording change.
   *
   * With no probe at all the label is not duplicated but REUSED: `availabilityLine`
   * falls back to exactly this text.
   */
  const excludedRepeatsVerdict = excluded === undefined
    || probe === undefined
    || probe.outcome === account.excludedBy
  // The sentence comes from the SHARED rule (`account-state.ts`) so the
  // composer credits panel prints the identical words for the identical
  // measurement.
  //
  // `undefined` has TWO meanings, and they must not collapse into one: no
  // measurement at all ("never tested"), and a measurement whose cooldown has
  // expired, which deliberately states nothing because its verdict is stale and
  // the pool has already put the account back among its candidates. Rendering the
  // second as 「未测试」 would be a new falsehood — the account WAS tested, and the
  // provenance line beside it still dates that test.
  const availability = { ...account, checkinSupported }
  const measuredButSilent = probe !== undefined && availabilityLine(t, availability) === undefined
  const outcomeLine = availabilityLine(t, availability)
    ?? (probe === undefined ? t('row.poolNeverTested') : undefined)
  // The reason worth inlining, from the ONE rule both tables share (see
  // `probe-reason.ts`). It is absent for a limited account — whose body just
  // repeats the reset time printed beside it — and shortened otherwise, because
  // "the request was cancelled" versus "the network is down" is the question
  // this table exists to answer. The full text stays as a tooltip below.
  //
  const reason = probe === undefined ? undefined : inlineProbeReason(probe.outcome, probe.message)
  // HOW OLD and WHO WROTE IT, on their OWN line below the outcome.
  //
  // A second line rather than more " · " joins on the first: the outcome line
  // already carries up to three facts, and appending two more made a single
  // dense run that readers scanned past. These two answer a different question
  // ("is this current, and what wrote it?") from the outcome line ("what does
  // the pool think?"), so they get their own row.
  //
  // They are what make an unexpected value explainable: the same account is
  // written by the "test" batch AND by any failing live request, and they
  // overwrite each other. Without them the table showed a bare outcome with no
  // way to tell "a live request really failed just now" from "the record went
  // back to something older" — the exact confusion this line exists to remove.
  //
  // An unknown source (a record written before the field existed) says so
  // instead of guessing, because the row the user is asking about is the worst
  // possible place to print a confident wrong answer.
  const age = probe === undefined ? undefined : probeAgeText(t, probe.atMs, Date.now())
  // The writer, reduced to ONE pill: its text and the class that carries its
  // meaning. `undefined` means "nothing to say" (no measurement at all), which
  // the renderer distinguishes from the dashed "source unknown" pill a
  // pre-existing record gets.
  const probeLabel = probe === undefined
    ? undefined
    : probe.source === undefined
      ? { text: t('row.poolProbeSourceUnknown'), className: 'dsm-workbuddy-pool-prov-tag dsm-workbuddy-pool-prov-unknown' }
      : probe.source === 'live-request'
        ? { text: t('row.poolProbeSourceLive'), className: 'dsm-workbuddy-pool-prov-tag dsm-workbuddy-pool-prov-live' }
        : { text: t('row.poolProbeSourceTest'), className: 'dsm-workbuddy-pool-prov-tag' }
  // The relative wait ("约 1 小时后") used to be appended HERE, by this call site
  // only — which is why the composer panel showed the instant without it. It is
  // now part of `availabilityLine`, so both surfaces get it from one place and
  // cannot disagree about what "01:32 之后可再用" means.
  const probeLine = [outcomeLine, reason]
    .filter(part => part !== undefined && part !== '')
    .join(' · ')

  // How long this sign-in lasts. Read from the two timestamps the Host already
  // sends, so the block is a REFORMATTING of an existing fact rather than a new
  // measurement: a row with no readable credential renders nothing here, and one
  // whose issuance time is missing says so instead of drawing an invented bar.
  const validity = credentialValidity(account.credentialExpiresAtMs, account.credentialIssuedAtMs, Date.now())
  const validityText = validity === undefined ? undefined : credentialValidityText(t, validity)
  const owner = account.credentialOwner ?? 'unknown'
  const ownerText = credentialOwnerText(t, owner)
  const hasOwner = account.credentialOwner !== undefined

  return h('div', {
    className: `dsm-workbuddy-pool-row${account.current ? ' dsm-workbuddy-pool-row-current' : ''}`,
    key: account.accountId,
  },
    h('span', { className: 'dsm-workbuddy-pool-account' },
      h('label', { className: 'dsm-workbuddy-pool-check' },
        h('input', {
          type: 'checkbox',
          checked,
          disabled: !canEdit,
          'aria-label': t('row.poolSelectAria', { accountName: name }),
          onChange: (event: { currentTarget: { checked: boolean } }) => onToggle(event.currentTarget.checked),
        }),
      ),
      h('span', {
        className: 'dsm-workbuddy-usage-dot',
        style: { background: stateColor(account) },
      }),
      h('span', { className: 'dsm-workbuddy-pool-account-name' },
        h('b', null, name),
        // Manual-sort badge + ↑/↓ buttons. Shown only for a CHECKED row: an
        // unchecked account is not in the pool, so there is nothing to order.
        // SAFETY: a numeric rank is shown ONLY when `orderIsManual` is true —
        // never for a credit-policy-ordered pool, whose "order" reshuffles every
        // refresh and would make a `第 1 位` lie. The non-manual state gets the
        // dashed "自动排序" badge instead.
        checked
          ? h('span', { className: 'dsm-workbuddy-pool-order' },
              // A SPAN, not a disabled <button>. The badge only DESCRIBES the
              // order; rendering it as an inert button would tell assistive
              // technology and the user that a control exists there, and it
              // would also join the row's button list, so "the pool has exactly
              // two move arrows" could no longer be stated as a count.
              orderIsManual
                ? h('span', {
                    className: 'dsm-workbuddy-pool-rank',
                    title: t('row.poolRankManualTitle'),
                  }, t('row.poolRankLabel', { rank: orderIndex ?? 0 }))
                : h('span', {
                    className: 'dsm-workbuddy-pool-rank dsm-workbuddy-pool-rank-auto',
                    title: t('row.poolRankAutoTitle'),
                  }, t('row.poolRankAuto')),
              // Move arrows render ONLY in manual mode (issue #240). In
              // automatic order there is nothing for them to express: the rows
              // are sorted by the credit keys, so an arrow would either do
              // nothing visible or silently switch the pool to manual — the
              // user-visible complaint that prompted this was a screenshot of
              // four rows all reading 「自动排序」 with arrows beside them.
              //
              // First/last still RENDER in manual mode (disabled), so rows never
              // shift when the edge is reached.
              moveEnabled
                ? h('span', { className: 'dsm-workbuddy-pool-move' },
                    h('button', {
                      type: 'button',
                      className: 'dsm-workbuddy-pool-move-btn',
                      title: t('row.poolMoveUpTitle'),
                      'aria-label': t('row.poolMoveUpAria', { accountName: name }),
                      disabled: moveUpDisabled,
                      onClick: onMoveUp,
                    }, '↑'),
                    h('button', {
                      type: 'button',
                      className: 'dsm-workbuddy-pool-move-btn',
                      title: t('row.poolMoveDownTitle'),
                      'aria-label': t('row.poolMoveDownAria', { accountName: name }),
                      disabled: moveDownDisabled,
                      onClick: onMoveDown,
                    }, '↓'),
                  )
                : null,
            )
          : null,
        // Which account is serving, in WORDS. The row tint alone is a 7%-opacity
        // background: enough to spot when you already know to look, and no help
        // at all when the question is "which one is it?".
        account.current
          ? h('span', { className: 'dsm-workbuddy-pool-current-tag' }, t('row.poolCurrentBadge'))
          : null,
        // Stated in words ONLY for the accounts that are NOT in the pool.
        //
        // 「已在池中」 on a row whose checkbox is already ticked (and whose row is
        // already tinted) said "in the pool" a third time and cost every member
        // another line of name-block text. Absence is the half that needs words:
        // an empty box with empty credit and probe columns is otherwise
        // indistinguishable from a member whose data has not arrived yet.
        checked
          ? null
          : h('span', { className: 'dsm-workbuddy-pool-not-member' }, t('row.poolNotMember')),
        h('button', {
          type: 'button',
          className: `dsm-workbuddy-pool-alias-edit${aliasEditing ? ' dsm-workbuddy-pool-alias-edit-on' : ''}`,
          title: t('row.accountAliasesHint'),
          'aria-label': t('row.accountAliasEditAria', { accountName: name }),
          'aria-expanded': aliasEditing,
          'aria-haspopup': 'dialog',
          disabled: aliasEditDisabled,
          onClick: (event: { currentTarget: HTMLButtonElement }) => {
            onEditAlias(event.currentTarget.getBoundingClientRect(), event.currentTarget)
          },
        },
          h('svg', { width: 12, height: 12, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true', focusable: 'false' },
            h('path', {
              d: 'M10.8 2.6l2.6 2.6-7.6 7.6-3.2.6.6-3.2 7.6-7.6zM9.6 3.8l2.6 2.6',
              stroke: 'currentColor',
              strokeWidth: 1.4,
              strokeLinecap: 'round',
              strokeLinejoin: 'round',
            }),
          ),
        ),
      ),
    ),
    // THE VALIDITY BLOCK, in the row's own middle column so it never competes
    // with the identity line or the credits for horizontal space. Line one is
    // the count, the date and the bar; line two is when it was last issued.
    validity === undefined && !hasOwner
      ? null
      : h('span', {
      className: 'dsm-workbuddy-pool-validity'
        + (validity?.expired === true ? ' dsm-workbuddy-pool-validity-expired' : validity?.urgent === true ? ' dsm-workbuddy-pool-validity-urgent' : ''),
    },
      validity === undefined || validityText === undefined
        ? null
        : h('span', { className: 'dsm-workbuddy-pool-validity-line' },
            h('span', { className: 'dsm-workbuddy-pool-validity-head' }, validityText.head),
            h('span', { className: 'dsm-workbuddy-pool-validity-date' }, validity.expiresLabel),
            // The bar is drawn ONLY when the proportion is known. An empty
            // shell next to a date would read as "0% left" on an account that
            // is fine, which is the one misreading this block must not cause.
            validity.remaining === undefined
              ? null
              : h('span', {
                  className: 'dsm-workbuddy-pool-validity-bar',
                  role: 'img',
                  'aria-label': validityText.head,
                }, h('span', {
                  className: 'dsm-workbuddy-pool-validity-fill',
                  style: { width: `${Math.round(validity.remaining * 100)}%` },
                })),
          ),
      h('span', { className: 'dsm-workbuddy-pool-validity-meta' },
        validityText === undefined
          ? null
          : h('span', { className: 'dsm-workbuddy-pool-validity-issued' }, validityText.issued),
        h('span', {
          className: `dsm-workbuddy-pool-validity-owner dsm-workbuddy-pool-validity-owner-${owner}`,
          title: ownerText.hint,
          'data-credential-owner': owner,
        }, ownerText.label),
      ),
    ),
    h('span', { className: 'dsm-workbuddy-pool-credits' },
      // The NOT-checked-in hint belongs with the credits, BEFORE the figure:
      // the success stamps live here too (issue #286), and the check-in cell is
      // a different track (middle of line two, after the verdict). Once 5.40.0
      // added the validity column between them, that cell ended a whole column
      // away from the number it describes, and the user saw 「未签到」 detached.
      // Only the pending text moves: the unread dash and the enterprise label
      // stay in the check-in cell, which is sized for the longer label.
      checkinSupported && account.checkedInToday === false
        ? h('span', { className: 'dsm-workbuddy-pool-not-checked' }, t('row.poolNotCheckedIn'))
        : null,
      account.credits === undefined
        ? h('span', null, '—')
        // #352: the credits figure still carries a hover-only lookup of the
        // next one-off expiry (how much, when), however far out. It is now a
        // button whose click opens the package breakdown; the title keeps the
        // expiry lookup and adds the detail hint. This is a QUERY, not a
        // warning — no second line on the row (5.20.22), just a title.
        : h(CreditDetailButton, {
            t,
            accountName: name,
            credit: account.credits,
            packages: account.creditPackages,
            ...account.nextExpiry === undefined ? {} : { nextExpiry: account.nextExpiry },
          }),
      // The credits figure, and ONLY a warning worth acting on.
      //
      // A plain expiry date used to sit here too ("最近积分包 11/27 03:46 过期").
      // It was removed by request: on every row it is a date months out that no
      // one is deciding anything with, and it cost the credits cell a second line
      // on all of them. The amount that is about to lapse still prints — that one
      // IS actionable — and the absolute date is now reachable by hovering the
      // figure itself (#352), without a trip to the web usage page.
      //
      // The amount is the SUM of one-off expiries and monthly resets (issue
      // #346). The pool ranks by a reset as a deadline since #344, so printing
      // only the one-off half let a row that had just been promoted to first
      // place for its monthly allowance say nothing was lapsing. The two stay
      // separate on the wire; the row prints what is actually at stake.
      lapse === undefined
        ? null
        : h('span', {
            className: 'dsm-workbuddy-pool-soon',
            // The date is hover-only by the 5.20.22 decision; the split says
            // WHICH deadline this is, because "expires" and "resets" call for
            // the same action but are not the same upstream fact.
            ...lapse.earliestMs === undefined
              ? {}
              : { title: t(lapse.monthly > 0 ? 'row.poolCreditSoonReset' : 'row.poolCreditSoonExpiry', { when: formatShortClock(lapse.earliestMs) }) },
          },
            t('row.poolCreditSoon', { count: formatNumber(lapse.amount) })),
      // All three day-state stamps together beside the credits (issue #286), as
      // ICONS with no text: ✔ check-in, 🎁 redeemed, ⚡ active. Each carries a
      // `title` tooltip so hover still says what it means (reusing the existing
      // label strings — no new translations). Only successful states appear; an
      // untouched account shows nothing. Icons are aria-labelled for screen
      // readers even though the visual text is gone.
      account.checkedInToday === true || account.growthRedeemedToday === true || account.growthActiveToday === true
        ? h('span', { className: 'dsm-workbuddy-pool-daystamps' },
            account.checkedInToday === true
              ? h('span', {
                  className: 'dsm-workbuddy-pool-daystamp',
                  title: t('row.poolCheckedIn'),
                  role: 'img',
                  'aria-label': t('row.poolCheckedIn'),
                }, dayStateIcon('check'))
              : null,
            account.growthRedeemedToday === true
              ? h('span', {
                  className: 'dsm-workbuddy-pool-daystamp',
                  title: t('row.poolGrowthRedeemed'),
                  role: 'img',
                  'aria-label': t('row.poolGrowthRedeemed'),
                }, dayStateIcon('gift'))
              : null,
            account.growthActiveToday === true
              ? h('span', {
                  className: 'dsm-workbuddy-pool-daystamp',
                  title: t('row.poolGrowthActive'),
                  role: 'img',
                  'aria-label': t('row.poolGrowthActive'),
                }, dayStateIcon('bolt'))
              : null,
          )
        : null,
      // Claimable benefits (issue #79). Rendered ONLY when there is at least one:
      // a claimed campaign and a lapsed one both arrive here ABSENT, so the line
      // disappears by itself once nothing is left to take — that absence is the
      // requested behaviour, not an omission.
      //
      // Each entry carries its OWN claim button, because the button is the unit
      // of consent: one click spends one account's entitlement and nothing else.
      // A row-wide or pool-wide "claim all" is deliberately absent — the pool can
      // hold a dozen accounts, and a single click that silently spends all of
      // them is not a decision this card may make for the user.
      account.enterprise === true || account.benefits === undefined || account.benefits.length === 0
        ? null
        : h('span', { className: 'dsm-workbuddy-pool-benefits' },
            account.benefits.map((benefit, index) => h('span', {
              key: benefit.kind,
              className: benefit.urgent
                ? 'dsm-workbuddy-pool-benefit dsm-workbuddy-pool-benefit-urgent'
                : 'dsm-workbuddy-pool-benefit',
            },
              // Separator BETWEEN entries, so it can never dangle.
              index === 0 ? null : h('span', { className: 'dsm-workbuddy-pool-prov-sep' }, '·'),
              // An urgent window counts days; a comfortable one states just the
              // amount, because "{n} days left" on a long window is noise. A
              // window ending today says 今天截止 rather than "还剩 0 天".
              h('span', { className: 'dsm-workbuddy-pool-benefit-tag' }, benefit.urgent
                ? benefit.daysLeft === undefined || benefit.daysLeft === 0
                  ? t('row.poolBenefitDueToday', { title: benefit.title, count: formatNumber(benefit.creditNum) })
                  : t('row.poolBenefitUrgent', {
                      title: benefit.title,
                      count: formatNumber(benefit.creditNum),
                      days: formatNumber(benefit.daysLeft),
                    })
                : t('row.poolBenefitClaimable', { title: benefit.title, count: formatNumber(benefit.creditNum) })),
              h('button', {
                type: 'button',
                className: 'dsm-btn dsm-btn-outline dsm-workbuddy-pool-small-btn dsm-workbuddy-pool-benefit-btn',
                // Gated on a write in flight ANYWHERE in the card, because a second
                // write fired while the first is still landing would race the
                // refresh. But the LABEL is gated on this row alone: a shared label
                // state made one click repaint the whole table as 「领取中…」, which
                // reads as a pool-wide claim (issue #79).
                disabled: rowBusy,
                title: t('row.poolBenefitHint', { url: WORKBUDDY_PLAN_URL }),
                'aria-label': t('row.poolBenefitClaimAria', { title: benefit.title, count: formatNumber(benefit.creditNum) }),
                onClick: () => onClaim(benefit.kind, benefit.title, benefit.creditNum),
              }, h('span', null,
                claimBusy && rowBusyAction === 'claim'
                  ? t('row.poolBenefitClaiming')
                  : t('row.poolBenefitClaim'))),
            )),
          ),
    ),
    // The full upstream text stays on the element as a tooltip even when the
    // line above suppressed it as redundant. Suppressing it inline must not mean
    // "unreachable": a rate-limited row still has the upstream's exact wording
    // one hover away, requestId included.
    h('span', {
      className: 'dsm-workbuddy-pool-probe',
      ...probe?.message === undefined ? {} : { title: probe.message },
    },
      // ONE LINE, not two: the verdict and the moment it was measured are one
      // sentence ("被限流 · … 之后可再用 · 测试于 11/07 17:36"). As separate rows
      // they read as two unrelated statements, and the second one was nothing but
      // a timestamp costing a whole line of height. The owner asked for these two
      // on one line and for the whole row to be exactly three; the provenance row
      // below is the third and last.
      h('span', { className: 'dsm-workbuddy-pool-probe-line' },
        // NOTHING to assert on an elapsed cooldown: see `availabilityLine`. The
        // verdict is stale, the instant is behind us, and the re-check is the
        // card's own job — so the cell keeps only the timestamp, which is still
        // true and still answers "how old is this reading".
        measuredButSilent ? null : h('span', { className: 'dsm-workbuddy-pool-probe-main' }, probeLine),
        // Why this account is out of the running, and when it was last measured —
        // state about the ACCOUNT, so it belongs on the state line beside the
        // verdict rather than up on the identity line wedged against the name.
        //
        // SUPPRESSED WHEN IT WOULD REPEAT THE VERDICT. `excludedBy: 'rate-limited'`
        // and a rate-limited probe both say 「被限流」, and the state line would then
        // print it twice, a few pixels apart. The verdict on this line is the more
        // precise one (it carries the reset time), so the coarse exclusion label is
        // dropped in exactly that case. Every other exclusion reason — out of
        // credit, credential rejected, account restricted — is a fact the verdict
        // does NOT state, so those still print.
        excludedRepeatsVerdict || excluded === undefined
          ? null
          // A separator, because this is a SECOND fact rather than a continuation
          // of the verdict: without it the line read as one run-on sentence
          // (「… 约 60 分钟后模型繁忙」) once the two fragments shared a line. The
          // old layout hid that by putting them in separate cells.
          : h('span', { className: 'dsm-workbuddy-pool-probe-sep' }, '·'),
        excludedRepeatsVerdict ? null : h('span', { className: 'dsm-workbuddy-pool-excluded' }, excluded),
        // The timestamp ALWAYS follows the verdict, whichever of the two above
        // was printed: it dates the measurement the line reports, and dropping it
        // whenever an exclusion label appeared left the row with a verdict and no
        // date — the same "when was this measured?" gap the merge was meant to
        // close. Muted and smaller than the verdict: it is the timestamp OF the
        // verdict, not a second finding.
        //
        // The separator is conditional on there being something BEFORE it, and
        // that is the silent-row case: an elapsed cooldown prints no verdict, so an
        // unconditional separator left the line starting with a dangling 「·」 —
        // measured, and it reads as a rendering bug precisely where the row is
        // trying to say nothing.
        probe === undefined || measuredButSilent && excludedRepeatsVerdict
          ? null
          : h('span', { className: 'dsm-workbuddy-pool-probe-sep' }, '·'),
        probe === undefined
          ? null
          : h('span', { className: 'dsm-workbuddy-pool-tested-at' }, t('row.poolTestedAt', { at: formatShortClock(probe.atMs) })),
      ),
      // The provenance row renders ONLY when there is something to say: an
      // untested account has no measurement to date, and an empty second line
      // would add height to every row while explaining nothing.
      probeLabel === undefined && age === undefined ? null : h('span', { className: 'dsm-workbuddy-pool-probe-prov' },
        // The writer is a PILL, not plain text, because it is the one readable
        // distinction on this line: "hit by a live request" explains a change the
        // user otherwise reads as a bug. Colouring it by that meaning is what
        // makes the row scannable — a neutral "tested" and a loud "hit by a live
        // request" must not look alike.
        probeLabel === undefined
          ? null
          : h('span', { className: probeLabel.className }, probeLabel.text),
        // The separator lives BETWEEN the two parts, so it can never dangle when
        // one side is absent.
        probeLabel === undefined || age === undefined
          ? null
          : h('span', { className: 'dsm-workbuddy-pool-prov-sep' }, '·'),
        age === undefined ? null : h('span', { className: 'dsm-workbuddy-pool-prov-age' }, age),
        // WHICH MODEL the verdict above is about (issue #61) — printed ONLY when
        // this row was measured against something other than the pool's current
        // test model. The pool has exactly one test model, so repeating it here
        // was pure duplication: the same id on every row, three times on screen
        // counting the picker and its provenance sentence, and it was the longest
        // run on the line, which is what wrapped rows onto a third line.
        //
        // The #61 concern still holds in the case it is actually about: a verdict
        // measured before the model changed must not look like it applies to the
        // current one. That case is exactly `modelId !== poolModelId`, and it is
        // still stated — including "unknown", which differs from any named model.
        //
        // The separator is part of this branch, so line three reads as a list
        // (pill · age · model) instead of letting the model note run into the age
        // with nothing but the flex gap between them — measured, 「2 小时前 未记录
        // 模型」 read as one doubled fragment rather than two facts.
        probe !== undefined && probe.modelId !== poolModelId
          ? [
              h('span', { key: 'sep', className: 'dsm-workbuddy-pool-prov-sep' }, '·'),
              h('span', { key: 'model', className: 'dsm-workbuddy-pool-prov-model' },
                probe.modelId === undefined
                  ? t('row.poolProbeModelUnknown')
                  : t('row.poolProbeModel', { model: probe.modelId })),
            ]
          : null,
      ),
    ),
    // LINE TWO, between the verdict and the actions — and AFTER the probe in the
    // DOM, not before. It used to be emitted first (its old grid area was on the
    // identity line), which meant a screen reader reached 「已签到」 before the
    // verdict it belongs with while the eye met it after. Now the DOM order is the
    // visual order on that line: verdict → check-in → buttons.
    // The check-in cell stays as a GRID CELL (the template names its area), but
    // the successful 已签到 stamp now lives with the other two in the credits
    // column — the user asked for all three state stamps together, beside the
    // credits. The pending 「未签到」 hint sits there as well, before the figure.
    // What remains here is only the unread dash. enterpriseId is not an
    // authoritative check-in capability flag (#504).
    checkinSupported
      ? h('span', { className: 'dsm-workbuddy-pool-checkin' },
          account.checkedInToday === undefined
            ? h('span', { className: 'dsm-workbuddy-pool-unknown', title: t('row.poolNeverTested') },
                t('row.poolCheckinUnknown'))
            : null,
        )
      : null,
    // Per-row actions, LAST cell of the row: test this one account, and forget
    // this account's plugin-stored credential. The test reuses the batch's
    // probe (one measurement, one vocabulary); the removal deletes ONLY the
    // vault entry — a desktop sign-in reappears on the next rescan, which the
    // log message states instead of a silent no-op.
    //
    // WHY THE LAST CELL. These used to sit INSIDE the account cell, pushed to
    // its right edge, because a separate actions track put three small buttons on
    // a line of their own below the credits. Moving them back into the account
    // cell wedged them between the name and the credits, so the reader met the
    // buttons before the facts they act on. The row has ONE form at every width
    // now (no stacked variant), and as its last cell the buttons share the
    // verdict line, right-aligned: who it is (line 1) → what state it is in
    // (line 2) → what you can do about it (line 2, at the end).
    h('span', { className: 'dsm-workbuddy-pool-row-actions' },
      // 设备参数入口。放在「测试」左边：它改的是"这个账号以什么身份出现"，
      // 与"它现在能不能用"是同一层的问题，两个按钮挨着才读得通。
      onEditDevice === undefined
        ? null
        : h('button', {
            type: 'button',
            className: `dsm-btn dsm-btn-outline dsm-workbuddy-pool-small-btn dsm-workbuddy-device-gear${deviceGearBlocked ? ' dsm-workbuddy-device-gear-off' : ''}`,
            'aria-disabled': deviceGearBlocked ? true : undefined,
            title: deviceGearBlocked ? t('row.deviceGearBlockedHint') : t('row.deviceGearHint'),
            'aria-label': t('row.deviceGearAria', { accountName: name }),
            onClick: onEditDevice,
          }, '⚙'),
      h('button', {
        type: 'button',
        className: 'dsm-btn dsm-btn-outline dsm-workbuddy-pool-small-btn',
        disabled: rowBusy || testDisabled,
        title: testDisabled ? targetHint : undefined,
        onClick: onTest,
      }, t('row.poolRowTest')),
      h('button', {
        type: 'button',
        className: 'dsm-btn dsm-btn-outline dsm-workbuddy-pool-small-btn',
        disabled: rowBusy,
        title: t('row.poolRowRemoveHint'),
        'aria-label': t('row.poolRowRemoveAria', { accountName: name }),
        onClick: onRemove,
      }, t('row.poolRowRemove')),
    ),
    aliasEditor ?? null,
  )
}

/** The preference editor plus its save/discard actions. */
function renderSettings(input: {
  t: Translate
  pool: WorkBuddyWebPool
  active: PoolPreferences
  dirty: boolean
  saving: boolean
  /**
   * The card's other save is in flight. Both sections write into one region
   * slot, and the Host merges per-region — concurrent saves could interleave
   * on a stale base and revert each other, so the two saves are serialized.
   */
  siblingBusy: boolean
  saveError: string | undefined
  /** A verified save whose re-read came back stale — reported, not an error. */
  staleNotice: string | undefined
  settingsScope: WorkBuddyAccountScope | undefined
  onEdit: (edit: (current: PoolPreferences) => PoolPreferences) => void
  onSave: () => void
  onDiscard: () => void
  appendLog: (text: string, tone: PoolLogEntry['tone']) => void
  /**
   * Where the target model came from, already localized — or null when the Host
   * had nothing to report. Passed in rather than recomputed here because the
   * source lives on the pool snapshot this renderer does not own.
   */
  targetProvenance: string | null
  accountTools?: ReactNode
  sessionAccount?: ReactNode
  /**
   * The collapsed 「本池如何挑选账号」 reference block, already built by the panel
   * that owns the disclosure state. Passed in so this renderer stays a pure
   * function of its input — the open/closed state is component state, and a
   * second copy of it here would drift.
   */
  orderRules: ReactNode
}): ReturnType<typeof h> {
  const {
    t, pool, active, dirty, saving, siblingBusy,
    saveError, staleNotice, settingsScope,
    onEdit, onSave, onDiscard, targetProvenance, accountTools, sessionAccount, orderRules,
  } = input
  const canEdit = settingsScope !== undefined

  return h('div', { className: 'dsm-workbuddy-pool-settings-wrap' },
    // Account tools FIRST — ABOVE the 「更多设置」 heading, not under it.
    //
    // They used to sit just inside that block, above its note, on the argument
    // that one bordered area should hold "everything about accounts". That read
    // is wrong in the one place it matters: everything under this heading is a
    // DRAFT that only takes effect when 「保存」 is pressed (the note under the
    // heading says so), while signing in and importing apply immediately. A
    // control that acts at once must not live inside a block that promises "点保存
    // 才生效" — a user who reads the note first waits for a button that was never
    // needed, and one who clicks first is surprised the table changed on its own.
    // Above the heading, the dashed border and the absence of a save button say
    // the truth: these are actions, the rows below are preferences.
    accountTools === undefined ? null : h('div', { className: 'dsm-workbuddy-pool-tools' }, accountTools),
    // A SUBHEADING, not a second page title. This block is "the rest of the
    // settings" — a target model and a probe size — not the panel's main event,
    // so it must not compete with 「账号池」 at the top. The unsaved-changes chip
    // that used to hang here now lives beside the switch, where the first
    // editable control is.
    h('div', { className: 'dsm-workbuddy-pool-card-head' },
      h('h4', { className: 'dsm-workbuddy-pool-card-title' }, t('row.poolSettingsTitle')),
    ),
    sessionAccount === undefined ? null : sessionAccount,
    // The icon style is NOT here any more: it decides what the plugin looks like in
    // the sidebar and the page header, which is what the plugin MAY DO on the
    // user's behalf rather than how its account pool is configured — the same
    // distinction that puts the switch groups on the 能力 tab. It also applied
    // itself on the click with no Save button, and this block's own note promises
    // 「点保存才生效」, so the two contradicted each other a few pixels apart.
    // Reference text, at the top of the settings block and OUT of the member
    // block: it explains the badges and arrows in the table above, so it belongs
    // under the data rather than in front of it.
    orderRules,
    h('p', { className: 'dsm-workbuddy-pool-note' }, t('row.poolSettingsHint')),

      h('div', { className: 'dsm-workbuddy-pool-settings' },
      // The 「启用账号池」 switch is NOT here any more: it is the page's mode
      // selector and now stands directly under the title (see the mode bar). What
      // remains below are the two settings a manual TEST needs, which is why they
      // stay reachable with the pool off.
      h('div', { className: 'dsm-workbuddy-pool-set' },
        h('span', { className: 'dsm-workbuddy-pool-set-copy' },
          h('b', null, t('row.poolTargetLabel')),
          // The provenance leads, so the answer to "which model is it, and did I
          // choose it?" is read before the static explanation of how auto works.
          h('span', null,
            targetProvenance === null ? null : `${targetProvenance} `,
            t('row.poolTargetHint')),
        ),
        h('span', { className: 'dsm-workbuddy-pool-set-ctl' },
          h('select', {
            className: 'dsm-workbuddy-pool-select',
            value: active.targetModelId,
            // Not gated on the switch: the manual test needs this choice in both
            // modes, and with the pool off the test is the ONLY way to measure an
            // account — disabling its model picker would make that impossible.
            disabled: !canEdit,
            onChange: (event: { currentTarget: { value: string } }) => {
              const value = event.currentTarget.value
              onEdit(current => ({ ...current, targetModelId: value }))
            },
          },
            h('option', { value: '' }, t('row.poolTargetAutoOption')),
            // A saved id that is no longer in the catalog needs its OWN option.
            // Without it the controlled select has no matching option, so the
            // browser falls back to displaying the first one ("auto") while the
            // stored value stays the old id — the display and the value diverge,
            // and the next save writes the stale id back. Disabled so it can
            // never be re-picked, and shown so the user sees what is saved.
            active.targetModelId !== '' && !(pool.catalog ?? []).some(m => m.id === active.targetModelId)
              ? h('option', { value: active.targetModelId, disabled: true },
                  t('row.poolTargetStaleOption', { model: active.targetModelId }))
              : null,
            // The catalog's own models, so a manual choice comes from something
            // that exists. The multiplier rides in the label because knowing
            // whether a choice costs credits is the whole point of choosing.
            ...(pool.catalog ?? []).map(model => h('option', {
              value: model.id,
              key: model.id,
            }, model.creditMultiplier === undefined
              ? model.name
              : `${model.name} (x${model.creditMultiplier.toFixed(2)})`)),
          ),
        ),
      ),
      // The probe size, as its own row under the model picker.
      //
      // Directly beneath the model because the two together define what a test
      // actually sends, and the choice only makes sense against the measured
      // 20k~30k rate-limit threshold the hint describes — a user cannot judge
      // "30K" without being told what it is compared against.
      h('div', { className: 'dsm-workbuddy-pool-set' },
        h('span', { className: 'dsm-workbuddy-pool-set-copy' },
          h('b', null, t('row.poolProbeSizeLabel')),
          h('span', null, t('row.poolProbeSizeHint')),
        ),
        h('span', { className: 'dsm-workbuddy-pool-set-ctl' },
          h('select', {
            className: 'dsm-workbuddy-pool-select',
            // Bound as a STRING because a DOM select's value always is one; the
            // numeric value is parsed on change. `'0'` is the default option, so
            // a user who never chose keeps seeing "默认" rather than a number.
            value: String(active.probeInputTokens),
            // Not gated on the pool switch, for the same reason the model picker
            // is not: testing is the only way to measure an account with the
            // pool off, and this setting exists to serve that measurement.
            disabled: !canEdit,
            onChange: (event: { currentTarget: { value: string } }) => {
              const parsed = Number.parseInt(event.currentTarget.value, 10)
              // A non-numeric option value falls back to the default rather than
              // writing NaN, which would serialise as `null` and then read back
              // as "unset" — the same meaning, but only by accident.
              const next = Number.isFinite(parsed) ? parsed : 0
              onEdit(current => ({ ...current, probeInputTokens: next }))
            },
          },
            h('option', { value: '0' }, t('row.poolProbeSizeDefault')),
            // Driven by the shared list, so the menu and the host's coercion
            // rule can never disagree about which sizes exist.
            ...PROBE_INPUT_TOKEN_CHOICES.map(tokens => h('option', {
              value: String(tokens),
              key: String(tokens),
            }, t('row.poolProbeSizeOption', { tokens: String(tokens / 1000) }))),
          ),
        ),
      ),
      // #376: credit safety line — an account whose last-read balance is below
      // this value is skipped when picking who serves, so it is not drained to
      // the point the upstream SMSs the user. 0 disables it.
      h('div', { className: 'dsm-workbuddy-pool-set' },
        h('span', { className: 'dsm-workbuddy-pool-set-copy' },
          h('b', null, t('row.poolCreditFloorLabel')),
          h('span', null, t('row.poolCreditFloorHint')),
        ),
        h('span', { className: 'dsm-workbuddy-pool-set-ctl' },
          h('input', {
            className: 'dsm-workbuddy-pool-num',
            type: 'number',
            min: '0',
            step: '1',
            value: String(active.creditFloor),
            disabled: !canEdit,
            onChange: (event: { currentTarget: { value: string } }) => {
              const parsed = Number.parseInt(event.currentTarget.value, 10)
              // Negative / non-numeric → 0 (disabled). A floor is never negative.
              const next = Number.isFinite(parsed) && parsed > 0 ? parsed : 0
              onEdit(current => ({ ...current, creditFloor: next }))
            },
          }),
        ),
      ),
      // Expiring-soon window in days: the same window decides which one-off
      // packages count as expiring soon and which monthly resets count as at risk.
      h('div', { className: 'dsm-workbuddy-pool-set' },
        h('span', { className: 'dsm-workbuddy-pool-set-copy' },
          h('b', null, t('row.poolExpiringWindowLabel')),
          h('span', null, t('row.poolExpiringWindowHint')),
        ),
        h('span', { className: 'dsm-workbuddy-pool-set-ctl' },
          h('input', {
            className: 'dsm-workbuddy-pool-num',
            type: 'number',
            min: '0',
            max: '365',
            step: '1',
            value: String(active.expiringSoonDays ?? 3),
            disabled: !canEdit,
            onChange: (event: { currentTarget: { value: string } }) => {
              const parsed = Number.parseInt(event.currentTarget.value, 10)
              const next = Number.isFinite(parsed) ? Math.max(0, Math.min(parsed, 365)) : 0
              onEdit(current => ({ ...current, expiringSoonDays: next }))
            },
          }),
        ),
      ),
    ),

    // Same shape as the model section's action row, deliberately: the two are
    // the card's two "commit your edits" rows, and a user who learns where the
    // buttons are in one should not have to look in the other. Encouragement
    // (the star link) leads on the left, the buttons sit on the right.
    //
    // Nothing between them, matching the model row. There WAS a status line
    // ("change any setting above to save it" / "you have unsaved changes"), and
    // it was redundant twice over: the Save button's own enabled state already
    // distinguishes the two cases, and a line that only appears while dirty made
    // the row reflow on every edit.
    h('div', { className: 'dsm-workbuddy-pool-save-bar' },
      h('a', {
        className: 'dsm-workbuddy-usage-cheer',
        href: WORKBUDDY_GITHUB_URL,
        target: '_blank',
        rel: 'noopener noreferrer',
      },
        t('row.cheer'),
        h('span', { className: 'dsm-workbuddy-usage-cheer-star', 'aria-hidden': 'true' }, '★'),
      ),
      h('div', { className: 'dsm-workbuddy-pool-save-buttons' },
        h('button', {
          type: 'button',
          className: 'dsm-btn dsm-btn-outline',
          disabled: !dirty || saving || siblingBusy,
          onClick: onDiscard,
        }, t('row.poolDiscard')),
        h('button', {
          type: 'button',
          className: 'dsm-btn dsm-btn-primary',
          disabled: !dirty || saving || siblingBusy || !canEdit,
          onClick: onSave,
        }, saving ? t('row.poolSaving') : t('row.poolSaved')),
      ),
    ),

    saveError === undefined
      ? null
      : h('p', { className: 'dsm-workbuddy-pool-error', role: 'alert' },
          t('row.poolSaveFailed', { message: saveError })),

    // The stale re-read must not be framed as a failed save: the setting IS
    // written and verified, so prefixing it with 「保存失败」 told the user the
    // opposite of what had happened (issue #131). Neutral `role="status"`.
    staleNotice === undefined
      ? null
      : h('p', { className: 'dsm-workbuddy-pool-warn', role: 'status' }, staleNotice),
  )
}

/** The activity log. */
function renderLog(input: {
  t: Translate
  log: readonly PoolLogEntry[]
  /** A batch is running, so the log is still being appended to. */
  busy: boolean
  onClear: () => void
}): ReturnType<typeof h> {
  const { t, log, busy, onClear } = input
  return h('div', { className: 'dsm-workbuddy-pool-log' },
    log.length === 0
      ? null
      : h('div', { className: 'dsm-workbuddy-pool-log-head' },
          h('button', {
            type: 'button',
            className: 'dsm-btn dsm-btn-outline dsm-workbuddy-pool-log-clear',
            // Disabled while a batch runs: it would keep appending as the batch
            // progressed, so the clear would look like it had not worked.
            disabled: busy === true,
            onClick: onClear,
          }, t('row.poolLogClear')),
        ),
    log.length === 0
      ? h('div', { className: 'dsm-workbuddy-pool-log-empty' }, t('row.poolLogEmpty'))
      : h('div', { className: 'dsm-workbuddy-pool-log-body' },
          ...log.map((entry, index) => h('div', {
            className: 'dsm-workbuddy-pool-log-row',
            // `atMs` alone can repeat within a batch, so the index is needed
            // for uniqueness; the list is prepend-only, which is what makes
            // that stable enough (no reorder, no duplicate keys).
            key: `${entry.atMs}-${index}`,
          },
            h('span', { className: 'dsm-workbuddy-pool-log-time' }, formatClock(entry.atMs)),
            h('span', { className: `dsm-workbuddy-pool-log-text dsm-workbuddy-pool-log-${entry.tone}` }, entry.text),
          )),
        ),
  )
}

/**
 * Sort accounts by the manual priority order, without losing stability.
 *
 * Helpers/rows are rendered in this order so a click on ↑/↓ reorders the row
 * immediately (client-side), before any save + host round-trip. Ids in `orderIds`
 * that are not actually members are skipped; members not listed fall back to the
 * END in their original relative order.
 *
 * The sort is STABLE: two ids with the same priority rank keep their original
 * array order. A `rank` lookup returns `orderIds.length` as the sentinel for
 * "not ordered", which is larger than any real rank, so unlisted members sort
 * after every listed one. An EMPTY `orderIds` short-circuits: the input order is
 * already the answer, and we avoid building the rank map / comparator for the
 * common (never-sorted) case.
 *
 * TWO subtleties that a naive rank comparator gets wrong, both of which would
 * make the table visibly wrong:
 *
 * - DUPLICATE ids keep the FIRST occurrence's rank (`if (!rank.has(id))`).
 *   Overwriting instead would let a stray duplicate silently push the account
 *   it names to the duplicate's later position, so the row would drift away
 *   from the badge that claims to describe it.
 * - The sort key is the PAIR (rank, original index), not rank alone. Ranks are
 *   unique per id, but the `Infinity` fallback is shared by every unlisted
 *   account, and `Array.prototype.sort` is NOT guaranteed stable across engines
 *   for arbitrary inputs; relying on it would let the unlisted tail reshuffle
 *   between renders. Breaking the tie on the original index makes the result a
 *   pure function of the input, which is what stops the table from jittering
 *   when the same snapshot arrives twice.
 */
/**
 * The ordering rules, in EXACTLY the comparator's priority order.
 *
 * Kept as one table rather than inline literals so the order is a single thing
 * a reader can compare against `src/account-pool.ts` — the rule text and the
 * code must never drift, and a flat list makes that diff trivial. Typed as
 * `WorkBuddySettingsKey` so a renamed or removed locale key is a compile error
 * instead of a raw key rendered to the user.
 */
const ORDER_RULE_KEYS = [
  'row.poolOrderRuleUsable',
  'row.poolOrderRuleExpiring',
  'row.poolOrderRuleManual',
  'row.poolOrderRuleNearestExpiry',
  'row.poolOrderRuleExpiringAmount',
  'row.poolOrderRuleTotal',
  'row.poolOrderRuleFreshness',
  'row.poolOrderRuleId',
] as const satisfies readonly WorkBuddySettingsKey[]

export function sortAccountsByOrder(
  accounts: readonly WorkBuddyWebPoolAccount[],
  orderIds: readonly string[],
): WorkBuddyWebPoolAccount[] {
  // Delegates to the shared implementation. The composer credits panel lists
  // the same accounts, and when each surface owned its own sort the two
  // disagreed — the pool showed the manual order while the panel showed
  // whatever the Host returned. One implementation makes that unrepresentable.
  return applyManualOrder(accounts.map(account => ({ id: account.accountId, account })), orderIds)
    .map(entry => entry.account)
}
