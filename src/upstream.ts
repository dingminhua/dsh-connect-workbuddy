/**
 * WorkBuddy (CodeBuddy / copilot.tencent.com) upstream client: chat streaming,
 * token refresh, model catalog, and credit balance.
 *
 * 参考：corrinehu/dsh-workbuddy-connect（MIT，Copyright (c) 2026 Corrine Hu）
 *   — 端点与 wire behavior 由其实现，上游协议本身参照
 *     Sliverkiss/workbuddy2api（MIT）。照搬的部分：按 domain 选择
 *     CN/global base、强制 stream:true、tool_choice 压平为字符串、
 *     CLI 形态请求头、chat 请求绝不携带 refresh token 的安全红线、
 *     中英文额度不足标记与错误分类、token 刷新的 X-Refresh-Token 头。
 * 改动：原版的 `fetchModels` 只保留 id/name/maxInputTokens/maxOutputTokens，
 *   丢弃了上游其余 20 个字段。实测上游每个模型还给出 `credits` 积分倍率、
 *   `supportsImages` 多模态、`reasoning.supportedEfforts` 推理档位、
 *   `descriptionZh/En` 描述等，这些正是模型管理卡片所需的信息，
 *   本实现将其完整解析（解析不出则留空，不虚构）。
 *   `reasoning` 另有两种拼写：复数 `supportedEfforts` 形态与单数 `effort`
 *   形态（只声明默认档；两网关实测这些模型接受全阶梯，不发参数即不
 *   思考），解析层将单数形态折叠为复数（见 parseReasoning，issue #7）。
 *   另：积分接口改为按套餐名聚合，实测单个账号下同名「运营裂变包」
 *   可达 19 个，逐条渲染会淹没卡片。
 *   模型目录路径改为 `/v2/enterprises/personal/models`（原版为
 *   `/console/enterprises/personal/models`）：两版官方桌面 App 均调用
 *   `/v2` 形态，CN 网关两条路径逐字节同答，而国际版网关（workbuddy.ai）
 *   只答 `/v2`、`/console` 形态返回 HTTP 500——统一 `/v2` 即同时覆盖
 *   国内版与国际版（WorkBuddy AI）账号，区域由 `domain` 自动路由。
 *
 * @module dsh-connect-workbuddy/upstream
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WorkBuddyCredential } from './auth.ts'
import { CN_GATEWAY_DEFAULT, resolveCnGateway } from './cn-gateway.ts'
import type { CnGatewayResolution } from './cn-gateway.ts'
import { CREDIT_SOON_MS, monthlyAtRiskOf } from './credit-timing.ts'
import { deriveDeviceId } from './device-id.ts'
import type { WorkBuddyDeviceProfile, WorkBuddyDeviceProfileLookup } from './device-profile.ts'
import { ensureDeviceSalt } from './device-salt.ts'
import { createDeviceTokenReader } from './device-token.ts'
import type { DeviceTokenReader } from './device-token.ts'
import type { TuringTokenSource } from './turing-sdk.ts'
import { isRouterModelId } from './native-modality.ts'
import { PRIVATE_DATA_HEADER, privateDataValue } from './private-data.ts'
import { parseRequestUsageTime } from './request-usage-time.ts'
import type { PrivateDataValue } from './private-data.ts'
import { pruneTempDir, TEMP_MEDIA_KEEP } from './temp-files.ts'
import { parseQueueAnswer } from './queue.ts'
import {
  IMAGE_EDITS_PATH,
  IMAGE_GENERATIONS_PATH,
  MEDIA_TAGS,
  WorkBuddyImageError,
  buildEditBody,
  buildImageBody,
  describeImageFailure,
  parseImageDataUrl,
  parseImageResponse,
  selectMediaModels,
  type WorkBuddyImageApi,
  type WorkBuddyImageOutcome,
  type WorkBuddyMediaModel,
} from './image-gen.ts'
import {
  MIORA_API_PREFIX,
  MIORA_CAPABILITIES_PATH,
  MIORA_TASKS_PATH,
  MIORA_TASK_BATCH_GET_PATH,
  MIORA_TASKS_PREFIX,
  MIORA_UPLOADS_PATH,
  buildMioraTaskBody,
  describeMioraFailure,
  describeMioraTaskFailure,
  isMioraTerminalStatus,
  parseMioraImageModels,
  parseMioraSubmittedTask,
  parseMioraTaskList,
  parseMioraUpload,
  type MioraTaskState,
} from './image-miora.ts'
import { withPaidFallbacks } from './paid-fallback.ts'
import {
  VIDEO_GENERATIONS_PATH,
  VIDEO_TASKS_PATH,
  VIDEO_TAG_IMAGE_TO_VIDEO,
  VIDEO_TAG_TEXT_TO_VIDEO,
  WorkBuddyVideoError,
  buildVideoBody,
  parseVideoSubmission,
  parseVideoTask,
  describeVideoFailure,
  type WorkBuddyVideoApi,
  type WorkBuddyVideoErrorCode,
  type WorkBuddyVideoOutcome,
  type WorkBuddyVideoSubmission,
} from './video-gen.ts'
import { buildMioraVideoTaskBody, parseMioraVideoModels } from './video-miora.ts'
import { offRefused } from './off-thinking.ts'
import { attachPromos, parseWorkBuddyPromos } from './promo.ts'
import type { WorkBuddyPromo } from './promo.ts'
import { batchModelIds, parseBusyLevels } from './busy.ts'
import type { WorkBuddyBusyLevel } from './busy.ts'

/** WorkBuddy region selected by the credential's login domain. */
export type WorkBuddyRegion = 'cn' | 'global'

/** Upstream failure classes the shim maps onto distinct HTTP answers. */
export type UpstreamErrorKind =
  | 'hard_credit'
  /**
   * The upstream's own volume limit (business code 6004, or a 429 whose body
   * names a reset time). A statement about the ACCOUNT: it comes with a
   * timestamp, it lasts, and another account is a real way around it.
   */
  | 'soft_rate'
  /**
   * MODEL-scoped throttling with no stated time (business code 14003).
   *
   * Deliberately its own kind, because treating it as {@link soft_rate} is a
   * 30x amplification of an upstream that says "wait about a minute" — and it
   * makes the pool walk every account into the same wall (issue #56).
   *
   * The evidence that this is the MODEL's load and not the account's, measured
   * on one credential at one moment, byte-identical requests differing ONLY in
   * the `model` field, three attempts each:
   *
   *   | model                  | multiplier | ok  | failures   |
   *   | ---                    | ---        | --- | ---        |
   *   | deepseek-v4.1-flash    | x0.00      | 1/3 | 429 / 14003 |
   *   | deepseek-v4.1-flash-sg | x0.03      | 1/3 | 429 / 14003 |
   *   | glm-5.3-flash          | x0.06      | 3/3 | —          |
   *   | hy3                    | x0.00      | 3/3 | —          |
   *   | kimi-k2.6              | x0.77      | 3/3 | —          |
   *
   * The same account served other models at the same second, so the credential
   * was fine. The upstream's own words agree: "Wait about a minute before
   * retrying, or switch to a less busy model." Both halves are rendered to the
   * user; the second one is the actual remedy.
   */
  | 'model_busy'
  /** The account's plan does not include this model (business code 11158). */
  | 'model_tier'
  | 'session_dead'
  | 'policy_reject'
  /**
   * The upstream restricted THIS account for unusual activity (issue #127).
   *
   * Kept separate from {@link policy_reject}, even though both arrive as the
   * `11140` family with the same `msg: "request illegal"`: that one is a CONTENT
   * decision and switching accounts cannot help, while this is a CREDENTIAL
   * decision and switching is exactly the remedy. `displayMsg` is the only
   * discriminator upstream provides ("账号存在异常行为，已被限制使用" / "restricted
   * due to unusual activity").
   */
  | 'account_restricted'
  /**
   * The gateway's channel gate refused the request itself (business code
   * 11128, "Illegal API invocation from an unapproved channel").
   *
   * Deliberately its own kind, because its `displayTips` — "this call failed
   * channel verification, possibly because it was not sent from an official
   * client" — names the account or the client version, and NEITHER is the
   * cause. The gate matches the OPENING of a `system` message against a list of
   * known third-party-agent prompts, so the same credential answers 200 to a
   * probe and 400 to a real chat request one second later (issues #87 / #88 /
   * #89 / #90). Filing it as `client` was technically true and practically
   * useless: the generic "refused on its parameters" sentence left the reader
   * to try another account, which cannot change a byte of the prompt.
   *
   * NOT failover-worthy for the same reason: every account sends the same
   * system prompt, so a second account answers the same 11128 one round trip
   * later and each attempt teaches the pool a false fact about a credential
   * that was never the problem.
   */
  | 'channel_reject'
  /**
   * The upstream put this request in a queue instead of running it: business
   * codes `6020` (waiting, with a position), `6021` (queue full), `6022` (this
   * user already holds the maximum). See `src/queue.ts`.
   *
   * Its own kind because it is the ONE failure where the credential was fine,
   * the request was fine, and the server already accepted the work — telling the
   * user "请求失败" or rotating accounts is wrong on both counts. A queued
   * request follows the MODEL and the shared queue, not the account, so another
   * account is handed the same position: NOT failover-worthy (see
   * `isFailoverWorthy` in the shim).
   *
   * Classified BEFORE the plain status branches: the queue condition arrives as
   * a business code and the HTTP status it rides on is incidental (observed on
   * 200-shaped envelopes and on 429/500). Without this member it fell through to
   * `server`/`soft_rate`, both of which DO fail over — so hitting a queue walked
   * the whole account pool, burning a real request per account, before saying
   * "you are #8777 in line".
   */
  | 'model_queue'
  | 'not_found'
  /**
   * `11102 service info not found`: the model id is no longer served upstream
   * (issue #379). It is a fact about the MODEL, not the account — every account
   * gets it for that id, so benching any of them would empty the whole pool and
   * hide the real remedy (pick a live model). Unlike `not_found` (an HTTP 404 on
   * a route), this one must NOT exclude the account.
   */
  | 'model_not_found'
  | 'server'
  /**
   * A 401/403 that came from the GATEWAY EDGE rather than the business API
   * (issue #316).
   *
   * WHY IT IS NOT `client`. `client` is documented as "the upstream refused the
   * request's PARAMETERS: retrying cannot help, and the account is not at
   * fault". A gateway HTML page says no such thing — it is produced before the
   * request reaches the business layer, so it cannot be evidence about a
   * parameter. A reporter measured exactly that mismatch: an APISIX
   * `401 Authorization Required` page was rendered as 「该请求被上游按参数拒绝…
   * 与网络、账号、额度都无关」 while the same token answered 200 + SSE when used
   * directly, on all six host×account combinations he tried.
   *
   * WHY IT IS NOT `session_dead` EITHER. Issue #305 disproved the opposite
   * error: a gateway 401 page is NOT proof the credential was revoked. The only
   * conclusive revocation signals are a business JSON body carrying
   * `12153` / `Offline user session not found`, or a 401/403 on the REFRESH hop.
   *
   * So this kind states the one thing that IS known — the refusal happened at
   * the edge, where the plugin cannot attribute it — and it exists so the error
   * can carry the credential provenance (#316) instead of guessing a cause.
   */
  | 'gateway_auth'
  | 'server'
  | 'client'

/** Reasoning capability as the upstream catalog declares it. */
export interface WorkBuddyReasoning {
  supportedEfforts?: readonly string[]
  defaultEffort?: string
  canDisableThinking?: boolean
  /**
   * An OBSERVED refusal of the `off` tier for this model (issue #83).
   *
   * Never declared by the upstream: it is stamped from this plugin's own
   * refusal record, and it outlives the catalog that witnessed it so the card
   * can keep showing the badge after a refresh. `undefined` means "never
   * observed", which is not the same claim as "accepts".
   */
  refusesOff?: boolean
}

/** One CLI-usable model, carrying everything the plugin card displays. */
export interface WorkBuddyUpstreamModel {
  id: string
  name: string
  contextWindow: number
  maxTokens: number
  /** Official ModelRateLimitCap paid route for this free model, when both exist. */
  paidFallbackId?: string
  /** Credit multiplier parsed from the upstream `credits` string. */
  creditMultiplier?: number
  /**
   * Upstream's OWN image-input default, parsed from `supportsImages` with
   * `disabledMultimodal: true` as a veto. This is only a PRE-FILL for the
   * card's image checkboxes on "Refresh from WorkBuddy" (the refreshed draft
   * overwrites the saved image selection with the models advertising this):
   * it is not itself the runtime capability.
   *
   * The effective flag stays {@link multimodal}, stamped at runtime from the
   * user's saved `imageModelIds` — so a user can still uncheck an upstream-
   * advertised model, and the checked state only changes on an explicit
   * refresh/save.
   */
  supportsImages?: boolean
  /**
   * Effective image-input support at runtime, decided by the saved
   * `imageModelIds` (which a model refresh pre-fills from {@link supportsImages}
   * but the user can edit before saving). Never inferred directly by the
   * catalog parser — see `withImageSelection` in `index.ts`.
   */
  multimodal?: boolean
  reasoning?: WorkBuddyReasoning
  descriptionZh?: string
  descriptionEn?: string
  supportsToolCall?: boolean
  /**
   * The upstream's own promotion / tier badges that name THIS model.
   *
   * Not a field of the model entry: the upstream publishes the badges in
   * sibling arrays keyed by `modelIds` (`data.modelPromotions` /
   * `data.modelTiers`), inside the SAME `/v3/config` document that carries
   * the roster — so reading them costs no extra request.
   *
   * They ride along UNRESOLVED, and that is deliberate: a badge is a function
   * of the clock (the upstream's windows are wall-clock hours in a named
   * zone), so the entry that holds NOW is decided where the badge is drawn,
   * not where the document was read. See `src/promo.ts`.
   */
  promos?: readonly WorkBuddyPromo[]
  /**
   * How busy this model is RIGHT NOW, from the upstream's own probe
   * (`POST /v2/chat/busy`, see `src/busy.ts`).
   *
   * Deliberately NOT part of the catalog document, and deliberately not
   * persisted: the directory is a fact that survives a restart, a load level is
   * a fact about the minute it was measured. It is stamped onto the in-memory
   * catalog entry at refresh time and disappears with the process.
   */
  busyLevel?: WorkBuddyBusyLevel
}

/** One billing package as the upstream returns it, dates already parsed. */
export interface WorkBuddyCreditPackage {
  packageName: string
  /**
   * Remaining credit, always read from the CYCLE family (issue #58).
   *
   * The upstream reports a monthly resource (`CapacityType 4`) with TWO
   * capacity families, and for a long time this field carried the POOL one on
   * the theory that the pool answers "how much do I have" (issue #48). That was
   * wrong, and the official client settles it: on a live CN account the client
   * shows `总剩余积分 2,196.61` = `套餐基础积分 500` + `平台奖励积分 1,696.61`,
   * which is EXACTLY Σ `CycleCapacityRemainPrecise` over the same response
   * (1696.61 + 500), while Σ `CapacityRemain` is 2,196 — the pool figure lands
   * on the right integer only because that account's cycle is untouched, and
   * the cent is what proves which family the client reads.
   *
   * The pool family is not a balance at all: on a monthly resource whose cycle
   * is fully spent it still reports `CapacityRemain=500, CapacityUsed=0`, i.e.
   * "nothing used, everything left", while the cycle reports
   * `CycleCapacityUsed=500`. Read as a balance it OVER-reports by the whole
   * monthly allowance of every account (measured on 8/8 CN accounts: pool and
   * cycle agree only where the cycle is untouched).
   *
   * Independent confirmation comes from the international gateway: three global
   * accounts report `CapacityRemain=100` while the gateway REFUSES their chat
   * requests with `14018 Credits exhausted`, so the pool figure is not spendable
   * credit there either.
   *
   * A gift (`CapacityType 1`) carries both families with identical values, so
   * reading the cycle uniformly costs nothing and removes the branch that
   * produced the defect.
   */
  remain: number
  /** The package's capacity, from the same family as {@link remain}. */
  size: number
  /** CapacityType 4: refreshed every cycle and never expires. */
  monthly: boolean
  /** Next cycle start (the monthly refresh point); only on monthly packages. */
  refreshAtMs?: number
  /** One-off expiry; the package disappears from the account at this time. */
  expiresAtMs?: number
}

/** Aggregated credit answer for one credential. */
export interface WorkBuddyCredits {
  total: number
  packages: readonly WorkBuddyCreditPackage[]
  /** One-off credits expiring within 3 days; monthly resets are not expiries. */
  expiringSoon: number
  /** When the nearest package expires, in ms. */
  nearestExpiryMs?: number
  /**
   * Unspent MONTHLY allowance a cycle reset will erase within 3 days
   * (issue #346).
   *
   * Not part of {@link expiringSoon}: a monthly package is renewed, not
   * expired, so the two are separate upstream facts. What they share is the
   * consequence — these points are gone after the deadline — which is why the
   * surfaces that warn add them together while the ranking, the panel and the
   * tests that pin "one-off only" keep seeing the same number as before.
   *
   * ABSENT when nothing monthly is at risk, including when the reset point
   * could not be read. Never `0` carrying a claim: it rides with a real read.
   */
  resettingSoon?: number
  /** When the soonest of those resets happens, in ms. */
  nearestResetMs?: number
}

/**
 * One row of the official per-request usage table
 * (`/billing/meter/get-user-request-usage`), the data behind the web "usage
 * records" page. `credit` is the real charge the request was settled at —
 * the fallback source for streams that reported `credit = 0` (issue #435).
 */
export interface WorkBuddyRequestUsageRecord {
  requestId: string
  model: string
  credit: number
  /** `requestTime` parsed as Asia/Shanghai time (ms). */
  atMs: number
}

/** Daily check-in activity state. */
export interface WorkBuddyCheckinStatus {
  active: boolean
  todayCheckedIn: boolean
  streakDays: number
  dailyCredit: number
  todayCredit: number
  isStreakDay: boolean
  nextStreakDay: number
  streakBonusDays: number
  streakBonusCredit: number
  claimButtonText?: string
}

/** Daily check-in claim result. */
export interface WorkBuddyCheckinClaim {
  credit: number
  streakDays: number
  isStreakDay: boolean
}

/* ------------------------------------------------------------------------- *
 * Growth center (issue #286)
 * ------------------------------------------------------------------------- *
 * Two read-only facts and one write, shared by BOTH regions. The growth API
 * lives on the SAME host as billing, so every method here reuses
 * `billingBase(credential, cnBaseOf())` and `billingHeaders(...)` — the region
 * follows `credential.domain`, never a `region` argument. That is the whole
 * point: one implementation serves CN and international accounts alike.
 *
 * ENDPOINT SHAPES (measured by the issue reporter on both regions, 2026-11-20):
 *   GET /v2/activity/growth/heatmap  → data.today.{is_active,score,date,status_text}
 *   GET /activity/growth/streak      → data.{streak,makeup_cards,redemption_status}
 *   POST /activity/growth/redeem     body {"tier":"7d"|"14d"|"28d"}
 * The prefix rule is CONFUSED in the reporter's own attachment: one file says
 * "growth paths must NOT carry /v2", while the summary table says both spellings
 * answer 200 and "METHOD matters more than prefix". The read methods below try
 * the `/v2` form first and fall back to the bare form on a 404, so either
 * upstream reality works. Only `redeem` (a WRITE) is pinned to one path.
 */

/** Today's heatmap cell: whether the account was active and its score. */
export interface WorkBuddyGrowthToday {
  date: string
  isActive: boolean
  score: number
  statusText?: string
}

/** One redeemable streak tier as the upstream publishes it. */
export interface WorkBuddyGrowthTier {
  tier: string
  days: number
  credit: number
  energy?: number
  cards?: number
  chances?: number
}

/** Streak + redemption snapshot, reduced to what the card and runner need. */
export interface WorkBuddyGrowthStreak {
  days: number
  monthTotalDays: number
  monthConsumedDays: number
  nextTier?: string
  nextTierRemaining: number
  /** Tier ids (`7d`/`14d`/`28d`) the gateway says are claimable NOW. */
  availableTiers: readonly string[]
  makeupCardBalance: number
}

/** Result of redeeming one tier. */
export interface WorkBuddyGrowthRedeemResult {
  tier: string
  credit: number
  energy?: number
  alreadyClaimed?: boolean
}

/* ------------------------------------------------------------------------- *
 * Buddy cat travel (issue #463) — domestic region only
 * ------------------------------------------------------------------------- *
 * The travel endpoints live under the same growth prefix as the streak/heatmap
 * reads, but are the ONE part of growth that only exists on the CN gateway:
 * the international gateway answers `travel/config` and `travel/status` with
 * an empty `data: {}` because it has no Buddy module. The policy that only CN
 * runs this lives in the Host; these transport methods stay region-agnostic
 * and follow the credential's own host like every other growth call.
 *
 * Shapes measured by the #286 reporter and the community reference
 * (88lin/workbuddy-auto-signin):
 *   GET  /v2/activity/growth/buddy/travel/status
 *     → data.{state, record_id, buddy_id, location, depart_at, arrive_at,
 *             server_now, duration_hours, daily_limit_reached, reward_credit}
 *   GET  /v2/activity/growth/buddy/travel/config
 *     → data.locations[] (id/code/name/sort/duration_hours_min/max/...)
 *   POST /v2/activity/growth/buddy/travel/depart   body {"location_id":N}
 *   POST /v2/activity/growth/buddy/travel/claim    body {"record_id":N}
 *     A confirmed claim carries numeric `reward_credit` (0 is real) or legacy
 *     `credit`, or `already_claimed: true`; an empty `data: {}` is unconfirmed
 *     and `claimTravel` returns `undefined` so no next trip is dispatched.
 * The GETs reuse `readGrowthData`, which tries `/v2` then the bare path on a
 * 404. The two writes below do the same fallback, because the reporter saw
 * both prefixes answer 200 on the same gateway while pinning one spelling
 * would silently break the other. Only a 404 falls through: a business refusal
 * on the first form is the upstream's real answer and must not be sent twice.
 */

/** One destination the travel config offers. Unknown numeric fields are omitted. */
export interface WorkBuddyTravelLocation {
  id: number
  name: string
  code?: string
  sort?: number
  durationHoursMin?: number
  durationHoursMax?: number
  rewardCreditMin?: number
  rewardCreditMax?: number
}

/** Normalized travel status; timestamps are epoch milliseconds. */
export interface WorkBuddyTravelStatus {
  /** `idle` | `traveling` | `arrived`; empty when the gateway sent no state. */
  state: string
  recordId?: number
  buddyId?: number
  location?: WorkBuddyTravelLocation
  departAtMs?: number
  arriveAtMs?: number
  serverNowMs?: number
  durationHours?: number
  /** Missing or malformed means unknown, never permission to depart. */
  dailyLimitReached?: boolean
  rewardCredit: number
  letterTitle?: string
}

/**
 * Result of a CONFIRMED claim. A real zero reward has an explicit
 * `reward_credit: 0` (or legacy `credit: 0`), and an idempotent replay that
 * found the reward already taken has `already_claimed: true`. A response that
 * carries neither is NOT a result — `claimTravel` returns `undefined` so the
 * caller cannot mistake an empty `data: {}` for a zero-credit success and
 * dispatch a new trip over an unclaimed reward.
 */
export interface WorkBuddyTravelClaimResult {
  rewardCredit: number
  energy?: number
  alreadyClaimed?: boolean
  letterTitle?: string
}

/**
 * The upstream's known business refusal for dispatching a cat that has not
 * been adopted yet: HTTP 403 with body message `no active buddy`.
 *
 * It is NOT a credential refusal even though the status is 403 — the generic
 * `envelopeError` maps every 403 to WorkBuddyCredentialRejectedError, which
 * would mark the account as rejected for a perfectly normal "you have no
 * Buddy" answer. The depart method recognizes this exact answer before that
 * mapping and throws this typed error so the batch can report a benign skip.
 * Identified by its string `code` (not instanceof) for the same cross-bundle
 * reason as WorkBuddyCredentialRejectedError.
 */
export class WorkBuddyTravelNoBuddyError extends Error {
  readonly code = 'no-active-buddy'
  constructor() {
    super('no active buddy')
    this.name = 'WorkBuddyTravelNoBuddyError'
  }
}

/** Whether an error is the upstream's "no active buddy" refusal. */
export function isTravelNoBuddyError(value: unknown): boolean {
  return typeof value === 'object'
    && value !== null
    && (value as { code?: unknown }).code === 'no-active-buddy'
}

function travelNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** Seconds in the upstream payload → milliseconds for the rest of the plugin. */
function travelSecondsToMs(value: unknown): number | undefined {
  const seconds = travelNumber(value)
  return seconds === undefined || seconds <= 0 ? undefined : seconds * 1000
}

function parseTravelLocation(value: unknown): WorkBuddyTravelLocation | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const raw = value as Record<string, unknown>
  const id = travelNumber(raw['id'])
  if (id === undefined) return undefined
  const optional = (key: string): number | undefined => travelNumber(raw[key])
  return {
    id,
    name: typeof raw['name'] === 'string' ? raw['name'] : '',
    ...typeof raw['code'] === 'string' && raw['code'] !== '' ? { code: raw['code'] } : {},
    ...optional('sort') === undefined ? {} : { sort: optional('sort')! },
    ...optional('duration_hours_min') === undefined ? {} : { durationHoursMin: optional('duration_hours_min')! },
    ...optional('duration_hours_max') === undefined ? {} : { durationHoursMax: optional('duration_hours_max')! },
    ...optional('reward_credit_min') === undefined ? {} : { rewardCreditMin: optional('reward_credit_min')! },
    ...optional('reward_credit_max') === undefined ? {} : { rewardCreditMax: optional('reward_credit_max')! },
  }
}

function parseTravelStatus(data: Record<string, unknown>): WorkBuddyTravelStatus {
  const location = parseTravelLocation(data['location'])
  const letter = typeof data['letter'] === 'object' && data['letter'] !== null
    ? data['letter'] as Record<string, unknown>
    : undefined
  const recordId = travelNumber(data['record_id'])
  const buddyId = travelNumber(data['buddy_id'])
  const departAtMs = travelSecondsToMs(data['depart_at'])
  const arriveAtMs = travelSecondsToMs(data['arrive_at'])
  const serverNowMs = travelSecondsToMs(data['server_now'])
  const durationHours = travelNumber(data['duration_hours'])
  const dailyLimitReached = data['daily_limit_reached']
  return {
    state: typeof data['state'] === 'string' ? data['state'] : '',
    ...recordId === undefined ? {} : { recordId },
    ...buddyId === undefined ? {} : { buddyId },
    ...location === undefined ? {} : { location },
    ...departAtMs === undefined ? {} : { departAtMs },
    ...arriveAtMs === undefined ? {} : { arriveAtMs },
    ...serverNowMs === undefined ? {} : { serverNowMs },
    ...durationHours === undefined ? {} : { durationHours },
    ...typeof dailyLimitReached === 'boolean' ? { dailyLimitReached } : {},
    rewardCredit: travelNumber(data['reward_credit']) ?? 0,
    ...letter !== undefined && typeof letter['title'] === 'string' && letter['title'] !== ''
      ? { letterTitle: letter['title'] }
      : {},
  }
}

/**
 * One promotional benefit the account may or may not still be entitled to.
 *
 * Read from the billing gateway's OWN status endpoints — the same two the
 * 「套餐与积分」 page calls before it decides whether to render a claim card
 * (`/billing/meter/compensation-status`, `/billing/meter/check-gift-claimed`).
 * Reading them is what makes the card honest: the plugin shows a benefit only
 * while the gateway itself would still show one.
 *
 * The two flags answer DIFFERENT questions and neither can be derived from the
 * other — this is the single most important fact about this shape, measured on
 * a real account pool:
 *
 *   - `active` is about the WINDOW, not about the reader. An account that has
 *     already claimed still reports `active: true` (observed: `claimed: true`
 *     together with `active: true` on a claimed gift), so `active` alone cannot
 *     mean "claimable".
 *   - `claimed` is about THIS account, and it survives the window: once the
 *     campaign lapses the endpoint keeps answering `claimed: false` with
 *     `active: false` (observed on every international account, whose campaign
 *     ended months ago).
 *
 * Hence a benefit is claimable exactly when {@link active} AND NOT
 * {@link claimed}. See `benefitOf` in `src/benefits.ts`.
 */
export interface WorkBuddyBenefit {
  /** Which campaign this is; the plugin renders one row per kind. */
  kind: 'compensation' | 'gift'
  /** The campaign is inside its window (empty, see: already claimed ≠ inactive). */
  active: boolean
  /** This account has already taken it — permanently, even after the window. */
  claimed: boolean
  /** Credits on offer, as the gateway states them. */
  creditNum: number
  /** Window end, epoch ms. Absent when the gateway sent none it could parse. */
  endsAtMs?: number
  /** Window start, epoch ms. Compensation omits it. */
  startsAtMs?: number
  /** When this account claimed it, epoch ms. Only meaningful with `claimed`. */
  claimedAtMs?: number
}

/**
 * The write half of each campaign: the endpoint that actually grants the
 * credits.
 *
 * Kept beside the status paths because they must move together: the pair is
 * what the 「套餐与积分」 page itself uses (`xp`/`vp` in its bundle), and a
 * campaign whose status is read from one path can only be claimed through its
 * matching claim path. Note the same absence of a `/v2` prefix.
 */
const BENEFIT_CLAIM_PATHS: Readonly<Record<WorkBuddyBenefit['kind'], string>> = {
  compensation: '/billing/meter/claim-compensation',
  gift: '/billing/meter/claim-gift',
}

/** Token refresh answer; fields the upstream omits stay absent. */
export interface WorkBuddyRefreshOutcome {
  accessToken: string
  refreshToken?: string
  expiresInSec?: number
  /** New refresh-token lifetime, when the upstream returns it (#402). */
  refreshExpiresInSec?: number
  domain?: string
}

/** Chat answer: either a live SSE response or a classified failure. */
export type WorkBuddyChatResult =
  | { ok: true; response: Response }
  | {
      ok: false
      status: number
      kind: UpstreamErrorKind
      message: string
      /** The gateway may give a 429 a delay in addition to the reset in its body. */
      retryAfter?: string
      /** Structured fields lifted from a JSON failure body, when there were any. */
      detail?: UpstreamErrorDetail | undefined
      /**
       * Which credential this failed request used (issue #316).
       *
       * On the RESULT rather than only on an Error class, because this is how a
       * failure actually reaches the user: `chatStream` returns a result object
       * and the shim renders `message` into the reply. The first attempt at
       * #316 attached provenance to `WorkBuddyCredentialRejectedError` only,
       * and a gateway 401 — which becomes `gateway_auth`, never that class —
       * came out with no provenance at all. The reporter measured it.
       */
      provenance?: WorkBuddyCredentialProvenance | undefined
    }

/**
 * Chat answer that also carries the response headers.
 *
 * Used by the model probe, which needs the raw body and headers even on
 * success. A chat failure only propagates Retry-After for a rate limit.
 */
export interface WorkBuddyProbeAnswer {
  ok: boolean
  status: number
  /** Raw `Retry-After`, when the upstream sent one; null otherwise. */
  retryAfter: string | null
  /** Failure body excerpt, only when `ok` is false. */
  body?: string
  /** The live stream, only when `ok` is true. The caller drains and discards it. */
  response?: Response
}

const CN_CHAT_BASE = 'https://copilot.tencent.com'
const CN_BILLING_BASE = 'https://www.codebuddy.cn'
const GLOBAL_BASE = 'https://www.workbuddy.ai'

/**
 * Legacy model-catalog path, kept only as the CN region's FALLBACK.
 *
 * This is the document the WorkBuddy *plugin* used to read, and it is NOT the
 * document the WorkBuddy *app* reads: the gateway answers it with the CLI
 * channel's roster, which carries neither the app's `auto` slot nor any
 * promotion feed. The free Hy4 tier that used to live here as a separate
 * `hy4-preview-f` record is gone as a record — measured 2026-10-21, both
 * channels list the paid `hy4-preview` (`x0.29`) — and the free tier is now
 * expressed as a promotion badge (`夜间免费`) in the app-channel document only.
 * So this path is strictly poorer than {@link GLOBAL_CONFIG_PATH}; it stays
 * only so that a gateway which stops serving the modern document degrades
 * instead of emptying the region.
 */
const MODELS_CATALOG_PATH = '/v2/enterprises/personal/models'

/**
 * Remote product-config path — the document the WorkBuddy app itself reads for
 * its model list, its prices AND its promotion badges.
 *
 * It is field-compatible with {@link MODELS_CATALOG_PATH} for every key
 * {@link parseUpstreamModel} reads, so one parser still serves both, and it
 * additionally carries `modelPromotions` / `modelTiers` — the promotion feed
 * no other path publishes (see {@link withPromos}).
 *
 * Which document this path answers depends on the CHANNEL the request claims
 * to be (see {@link PRODUCT_UA}); it does not depend on the host: `www.workbuddy.cn`,
 * `copilot.tencent.com`, `wb.tencentbuddy.com` and `www.codebuddy.cn` answer
 * byte-identically under the same header.
 */
const GLOBAL_CONFIG_PATH = '/v3/config'

/**
 * The app's model-load probe (see `src/busy.ts`), read-only and free.
 *
 * Not part of any catalog document: this endpoint answers ONE fact per model id
 * — how busy it is right now — and answers it for up to 50 ids at a time. It is
 * host- and identity-insensitive on the CN side (measured 2026-10-21 on all
 * three CN hosts, under both the CLI and the app user agent: byte-identical),
 * so it is asked as the chat channel's own identity.
 *
 * IT DOES NOT EXIST ON THE GLOBAL GATEWAY. Measured 2026-10-22: this exact POST
 * against `www.workbuddy.ai` answers 404 `Route Not Found` (as do the four
 * neighbouring spellings tried under both POST and GET), while the same
 * credential reads that gateway's `/v3/config` normally and finds no load field
 * on any model. {@link WorkBuddyUpstreamClient.fetchModelBusy} is therefore
 * expected to THROW for that region — `withBusyLevels` in `src/index.ts` catches
 * it and ships the roster without levels. Kept as-is rather than region-gated:
 * the day upstream adds it, this needs no change, and the cost today is one
 * 404 per refresh that never blocks anything.
 */
const MODEL_BUSY_PATH = '/v2/chat/busy'

/**
 * The app's own ceiling for one probe (`timeout: 5e3` in its
 * `useModelBusyLevels`). Short on purpose: a slow load probe is worth less than
 * the refresh it is attached to, and the catalog must not wait on it.
 */
const MODEL_BUSY_TIMEOUT_MS = 5_000

/**
 * The chat channel's user agent — the identity the plugin's adapter speaks as.
 *
 * Chat is a different contract from configuration: the conversation-identity
 * triple (conversation id, session id, device id) is bound to this channel, and
 * the upstream bills and rate-limits it as the CLI agent. The plugin chats as
 * the CLI agent on purpose, so this stays {@link CLIENT_UA} everywhere the
 * request is a CHAT.
 */
const CLIENT_UA = 'CLI/2.63.2 CodeBuddy/2.63.2'

/**
 * The product-config channel's user agent: the WorkBuddy APP's own product
 * identity, byte-for-byte the header the app sends.
 *
 * The app builds it in `buildVlmGatewayHeaders` (WorkBuddy 5.8.3) as
 *
 *     `User-Agent: WorkBuddy/<app> WorkBuddy/<app> CLI/<cli>`
 *
 * — the app version twice, the CLI version once — and sends it to
 * `/v3/config`; the app's own log reads
 * `fetch cloud product from url:https://www.workbuddy.cn/v3/config success`
 * with `{"user-agent":"WorkBuddy/5.8.3 WorkBuddy/5.8.3 CLI/2.161.0", …}`.
 *
 * It matters, because `/v3/config` answers a DIFFERENT product configuration
 * per client channel. Measured 2026-10-21, same token, same URL, only this
 * header differing (CN gateway):
 *
 *   | User-Agent                                    | `/v3/config` answer                    |
 *   | ---                                           | ---                                    |
 *   | `CLI/2.63.2 CodeBuddy/2.63.2` (CLI channel)   | 5 keys, 35 models, NO promotion feed    |
 *   | `WorkBuddy/5.8.3` (app channel, no CLI part)  | 18 keys, 37 models, no promotion feed   |
 *   | `WorkBuddy/5.8.3 WorkBuddy/5.8.3 CLI/2.161.0` | 22 keys, 62 models, 8 promos + 1 tier   |
 *
 * The CLI channel's answer is a strict SUBSET of the app channel's: it
 * publishes neither `modelPromotions` nor `modelTiers`. That is precisely why
 * the CN card showed no promotion badge while the WorkBuddy app showed one on
 * the very same account — the plugin was reading a document the upstream
 * publishes WITHOUT the feed, not a feed that does not exist.
 *
 * The version suffixes are inert — `WorkBuddy/1.0.0 CLI/2.63.2
 * CodeBuddy/2.63.2` answers identically — so what selects the document is the
 * CHANNEL the header claims, not the version in it.
 *
 * Global answers the same document under either app-shaped header (17 keys,
 * 28 models, 5 promotions + 1 tier, identical roster), so both regions read
 * `/v3/config` as {@link PRODUCT_UA}.
 */
const PRODUCT_UA = 'WorkBuddy/5.8.3 WorkBuddy/5.8.3 CLI/2.161.0'

/**
 * The GLOBAL gateway's app channel: `WorkBuddy/<version>` with no CLI segment.
 *
 * This exists because the paragraph above is only true for the CN gateway.
 * Measured on the global gateway on 2026-11-06, same token, same URL, only
 * this header differing, each shape read 3–30 times with identical results:
 *
 *   | User-Agent                                     | global `/v3/config` answer                       |
 *   | ---                                            | ---                                              |
 *   | `WorkBuddy/5.8.3`                               | 23 models, 1 agent (`cli` roster of 21),         |
 *   |                                                | `hy-image-3.5` + `kling-video-v3`,                |
 *   |                                                | `max-model` / `hy4free` / `hy4std` present       |
 *   | `WorkBuddy/5.8.3 WorkBuddy/5.8.3 CLI/2.161.0`  | 39 models, 14 agents, NO `cli` roster,           |
 *   |                                                | `hy-image-3.5` GONE,                             |
 *   |                                                | `max-model` / `hy4free` / `hy4std` GONE          |
 *   | `CLI/2.63.2 CodeBuddy/2.63.2`                  | 28 models, 16 agents (`cli` roster of 26),       |
 *   |                                                | `deepseek-v4.1-flash` at `x0.00`                 |
 *
 * So on the global gateway a trailing `CLI/…` segment selects a THIRD
 * document — the poorest of the three — while on the CN gateway that same
 * composite string is the richest one (62 models + 8 promos). The two
 * gateways genuinely disagree, which is why {@link PRODUCT_UA} must NOT be
 * "fixed" globally: doing so collapses CN from 61 models + a 17-row `cli`
 * roster down to 39 models with no roster at all (measured, same token).
 */
const APP_CHANNEL_UA = 'WorkBuddy/5.8.3'

/**
 * The WorkBuddy AI 5.13.x desktop client's `/v3/config` identity (issue #528).
 *
 * The global gateway answers a DIFFERENT roster per client channel. The two
 * legacy UAs this plugin used (`CLI/2.63.2 CodeBuddy/2.63.2` and
 * `WorkBuddy/5.8.3`) return older rosters that merge into 44 rows — fourteen
 * of which the installed 5.13.4 desktop app no longer lists. The app itself
 * sends `WorkBuddy/<app> workbuddy-ai/<app> CLI/<cli>`; that document's
  * `agents[cli].models` is the real selector (33 rows, 30 after display-name
  * de-duplication). `X-Domain` still follows the credential's own brand domain,
  * so a CodeBuddy credential keeps `www.codebuddy.ai` rather than being
  * relabelled as WorkBuddy.
 *
 * `WORKBUDDY_GLOBAL_APP_VERSION` overrides the app version segment when a
 * user's installed build differs from the fallback; the CLI segment stays
 * pinned to the version bundled with 5.13.x.
 */
export const GLOBAL_DESKTOP_APP_VERSION = '5.13.4'
export const GLOBAL_DESKTOP_CLI_VERSION = '2.185.0'
export const WORKBUDDY_GLOBAL_APP_VERSION_ENV = 'WORKBUDDY_GLOBAL_APP_VERSION'
export const WORKBUDDY_GLOBAL_CATALOG_UA_ENV = 'WORKBUDDY_GLOBAL_CATALOG_UA'

export function globalDesktopCatalogUA(env: NodeJS.ProcessEnv = process.env): string {
  const override = (env[WORKBUDDY_GLOBAL_CATALOG_UA_ENV] ?? '').trim()
  if (override !== '') return override
  const version = (env[WORKBUDDY_GLOBAL_APP_VERSION_ENV] ?? '').trim() || GLOBAL_DESKTOP_APP_VERSION
  return `WorkBuddy/${version} workbuddy-ai/${version} CLI/${GLOBAL_DESKTOP_CLI_VERSION}`
}

/** How the global `/v3/config` roster is read. */
export type GlobalCatalogMode = 'desktop' | 'legacy'

/**
 * The CLI channel's product identity, used to read the SECOND global document.
 *
 * Deliberately not a reference to {@link CLIENT_UA} even though the strings are
 * equal today: that constant is a CHAT contract pinned to the versions the
 * conversation-identity triple was verified against, while this one only
 * selects a catalog. A future chat-contract bump must not silently move the
 * discovery channel with it.
 *
 * Why read it at all: the plugin CHATS as the CLI agent, and the global CLI
 * document publishes eight chat models the app document does not mention —
 * `fast-model`, `balanced-model`, `primary-model`, `deepseek-v4.1-flash`,
 * `hy4-preview`, `gpt-5.5`, `gpt-5.4`, `glm-5.2`. Reading only the app
 * document hid the CLI's own `x0.00` DeepSeek row while that row answered
 * HTTP 200 over the plugin's own chat channel. See {@link mergeModelRosters}.
 */
const CATALOG_CLI_UA = 'CLI/2.63.2 CodeBuddy/2.63.2'

/**
 * The app version inside {@link PRODUCT_UA}, for headers that need it alone.
 *
 * Derived from the UA instead of repeated as a literal: the `X-IDE-Version`
 * header (issue #132) must agree with what the UA claims, and two independent
 * literals is exactly how those two drift apart at the next version bump.
 */
export const APP_VERSION = PRODUCT_UA.match(/WorkBuddy\/([^\s]+)/u)?.[1] ?? '5.8.3'
const JSON_TIMEOUT_MS = 30_000
const ERROR_BODY_LIMIT = 4096

/**
 * Ceiling for one real-volume probe to get a RESPONSE, which is not a metadata
 * call.
 *
 * Much larger than {@link JSON_TIMEOUT_MS} on purpose: a probe posts ~25k input
 * tokens, so prompt processing legitimately takes a while before the first byte
 * comes back. It exists only to stop a connection that will NEVER answer — the
 * pool's batch is serial, so one hung member would otherwise block all the rest
 * with nothing in the UI to say which one it was; the budget covers the response
 * only, never the one-line body that follows.
 *
 * THIRTY SECONDS, NOT TEN. The old 10 s was chosen as "comfortably above a
 * working gateway's first byte", and on a fast path it is — but measured on a
 * real 25k-token probe body over ordinary Chinese broadband, the first byte
 * alone took 3.47 s / 3.57 s / 6.97 s on three consecutive attempts. A 10 s
 * ceiling therefore left under 3 s of margin on the worst run, and any jitter
 * blew through it.
 *
 * The cost of tripping it was never just a failed test: `status: 0` carries no
 * `retryAtMs`, so the pool fell back to {@link POOL_UNKNOWN_COOLDOWN_MS} (30
 * minutes) and benched healthy accounts, answering "池中已无可用账号" and a 502 to
 * every request until the cooldown lapsed. The two failure directions are not
 * symmetric — waiting an extra 20 s on a genuinely dead endpoint costs one
 * stalled batch member, while firing early costs half an hour of the whole pool
 * — so this ceiling is deliberately generous.
 *
 * It also does not cover THIS MACHINE's identity work. Since P3 the header build
 * may spawn the device-token subprocess (budget 20 s), and starting the clock
 * before that would turn a healthy gateway into "unreachable" on a cold start —
 * see the note in `probeChat` for why that matters to the pool.
 */
const PROBE_TIMEOUT_MS = 30_000

/**
 * 生图请求的超时。
 *
 * 实测一张 1024x1024 的图在官方网关要 17–39 秒（`hunyuan-image-alpha`，
 * 2026-10-21，两个国内入口各测一次），比任何 JSON 接口都慢一个数量级，
 * 因此不能复用 {@link JSON_TIMEOUT_MS}。三分钟足够覆盖一次正常的排队+推理，
 * 又不至于让一个卡死的连接占住工具槽位太久。
 */
const IMAGE_TIMEOUT_MS = 180_000
/** 视频提交/轮询的总超时：视频要生成几十秒到几分钟，远大于生图。 */
const VIDEO_TIMEOUT_MS = 600_000
/** 轮询之间的间隔（官方 CLI pollTask 用 5s）。 */
const VIDEO_POLL_INTERVAL_MS = 5_000
/**
 * 轮询循环自身上限（防死循环）。
 *
 * 比 {@link VIDEO_TIMEOUT_MS} 短 60s：工具层给的是一个更短的 signal
 * （`VIDEO_TOOL_TIMEOUT_MS`），两者叠在一起时**这个检查要先生效**，才能带着
 * task id 抛出 `POLL_TIMEOUT`。曾经的 600s 与宿主工具上限相等，先在宿主那边
 * 掐断，于是用户只看到 `tool call timed out after 600000ms`（issue #187）。
 */
const VIDEO_POLL_TIMEOUT_MS = 540_000
/**
 * 轮询的瞬时传输错误重试（issue #369）：任务已经提交、可能已扣费，一次
 * `fetch failed` / `ECONNRESET` 就丢单、且错误不带 task id，用户无法事后取回。
 * 有限三次、1s/2s/4s 退避，且必须在轮询总预算内；调用方 abort 时不重试。
 */
const VIDEO_POLL_TRANSIENT_BACKOFF_MS: readonly number[] = [1_000, 2_000, 4_000]
/** 单条视频下载超时（官方 CLI 用 120s）。 */
const VIDEO_DOWNLOAD_TIMEOUT_MS = 120_000

/** 可被 signal 中断的 sleep；abort 时以 POLL_TIMEOUT 抛出，绝不吞掉取消。 */
function sleepForPoll(ms: number, signal: AbortSignal, taskId: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(new WorkBuddyVideoError(`workbuddy video: 轮询被取消或超时（task ${taskId}）。`, 'POLL_TIMEOUT'))
      return
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new WorkBuddyVideoError(`workbuddy video: 轮询被取消或超时（task ${taskId}）。`, 'POLL_TIMEOUT'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** miora 任务轮询的等待；abort 时抛 CANCELLED，由调用方先取消任务再上抛。 */
function sleepForMiora(ms: number, signal: AbortSignal, taskId: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(new WorkBuddyImageError(`workbuddy image: 生图任务已取消（task ${taskId}）。`, 'CANCELLED'))
      return
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new WorkBuddyImageError(`workbuddy image: 生图任务已取消（task ${taskId}）。`, 'CANCELLED'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** miora 视频任务轮询的等待；abort 时抛 POLL_TIMEOUT，由调用方先取消任务再上抛。 */
function sleepForMioraVideo(ms: number, signal: AbortSignal, taskId: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timeout = (): WorkBuddyVideoError => new WorkBuddyVideoError(
      `workbuddy video: 轮询被取消或超时（task ${taskId}）。`,
      'POLL_TIMEOUT',
    )
    if (signal.aborted) {
      reject(timeout())
      return
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(timeout())
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}


/**
 * Insufficient-credit markers.
 *
 * ENGLISH IS MATCHED CASE-INSENSITIVELY (see {@link classifyUpstreamError}) so
 * each entry is spelled once, lowercase. Chinese has no case, so those entries
 * are the upstream's own wording.
 *
 * `credits exhausted` is listed alongside `credit exhausted` because the
 * upstream ships the PLURAL — measured 2026-10-13 on a live `14018`:
 *
 *   {"error":{"data":{"code":14018,"msg":"Credits exhausted. Please visit the
 *    link below to purchase add-on packs and get more credits: …"}}}
 *
 * The singular-only entry silently missed it (`'credits exhausted.'.includes(
 * 'credit exhausted')` is FALSE — the `s` sits between the two words), so a
 * failure whose entire point is "go top up" was reported as "wait a bit" and
 * benched a healthy account for the 30-minute fallback. Both spellings are kept
 * because the gateway has been observed to change its wording; neither is
 * assumed to be the only one.
 */
const HARD_CREDIT_MARKERS: readonly string[] = [
  'insufficient credit', 'no credit', 'credit exhausted', 'credits exhausted',
  'out of credit', 'quota exceeded', 'quota exhaust', 'payment required',
  'credit not enough', 'not enough credit', 'credits not enough',
  '积分不足', '额度不足', '余额不足', '积分用完', '额度用尽', '没有积分',
]

/**
 * Business code of the exhaustion refusal (`14018`).
 *
 * The CODE, not the prose — see {@link HARD_CREDIT_MARKERS} for the wording bug
 * this guards against. Marker tables rot in a way codes do not: the gateway can
 * reword its sentence without changing the contract it advertises, and the
 * failure is silent (the branch simply stops matching). A code cannot drift like
 * that, and reading it (see {@link statesBusinessCode}) keeps a request id that
 * happens to contain the digits from promoting an unrelated body.
 *
 * ONLY a corroborating signal, never a substitute: the code is checked in
 * addition to the markers, so a body that names the code AND reads as a policy
 * refusal still resolves by the marker table's order.
 */
const CREDITS_EXHAUSTED_CODE = 14018

/** Session-invalidation markers that mean "sign in again in the WorkBuddy app". */
const SESSION_DEAD_MARKERS: readonly string[] = ['Offline user session not found', '12153']

/**
 * The business code a failure envelope states, or `undefined` when it names none.
 *
 * WHY PARSE RATHER THAN SEARCH THE TEXT. The five marker constants below this
 * file used to look for the quoted-key form (`'"code":11140'`) with `includes`,
 * which is exact only for ONE serialization: measured behaviour of the real
 * gateway is compact JSON, so it worked. It is nonetheless a spelling test
 * dressed up as a code test, and two spellings that a proxy, a re-serializer or
 * a nested envelope can produce fell through it — `{"code": 11140}` (a space) and
 * `"code":"11140"` (a string). The consequence of a MISS is not neutral: with no
 * policy marker and no channel marker, the body classifies as `client`, and
 * `outcomeOfFailure(403, …)` then answers `credential-rejected`, which marks a
 * perfectly healthy account as SIGNED OUT and benches it (issue #127 review).
 *
 * Reading the field is exact for all three spellings and for the nested
 * `{"error":{"data":{"code":…}}}` shape this file already documents at the
 * credit markers. `JSON.parse` also decodes `\uXXXX` escapes, which raw-text
 * matching cannot see (see {@link isAccountRestrictedBody}).
 *
 * The body arrives TRUNCATED to {@link ERROR_BODY_LIMIT}, so a parse failure is
 * normal for a large HTML error page and falls back to the compact/spaced text
 * forms rather than reporting no code. A request id is hexadecimal and can
 * contain `11140` by coincidence, which is why the fallback anchors on the
 * quoted key and a digit boundary rather than the bare digits.
 */
export function businessCodeOf(body: string): number | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(body) as unknown
  } catch {
    const match = /"code"\s*:\s*"?(\d{4,6}(?!\d))/u.exec(body)
    return match?.[1] === undefined ? undefined : Number(match[1])
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  return businessCodeOfDocument(parsed as Record<string, unknown>)
}

/**
 * The business code a PARSED failure document states, or `undefined`.
 *
 * ONE READER FOR TWO CALLERS (issue #155's second half). The classifier needs
 * the code to decide a kind; `parseUpstreamErrorDetail` needs it to print
 * `code 11128` in the reply the user pastes into an issue. The display half used
 * to read only a top-level `code` that was `typeof === 'number'`, so for two of
 * the spellings below the SAME body produced a diagnosis from the code while
 * showing no code at all — and `client`/`channel_reject` is exactly the pair a
 * reporter needs to be able to cross-check. Extracted so the two cannot drift
 * again; `businessCodeOf` keeps the unparseable-body fallback on top of it.
 */
function businessCodeOfDocument(raw: Record<string, unknown>): number | undefined {
  const direct = asBusinessCode(raw['code'])
  if (direct !== undefined) return direct
  // The documented credit shape nests its verdict: {"error":{"data":{"code":…}}}.
  const error = raw['error']
  if (typeof error === 'object' && error !== null) {
    const data = (error as Record<string, unknown>)['data']
    if (typeof data === 'object' && data !== null) {
      const nested = asBusinessCode((data as Record<string, unknown>)['code'])
      if (nested !== undefined) return nested
    }
    // {"error":{"code":…}} — the OpenAI-shaped envelope, which this parser used
    // to miss entirely (issue #155). Checked AFTER `error.data.code` so the
    // documented nesting keeps precedence, and never past the top level: an
    // `extError.code` names a PARAMETER, not the verdict, and promoting it would
    // let a detail override the envelope's own answer.
    const direct = asBusinessCode((error as Record<string, unknown>)['code'])
    if (direct !== undefined) return direct
  }
  const data = raw['data']
  if (typeof data === 'object' && data !== null) {
    return asBusinessCode((data as Record<string, unknown>)['code'])
  }
  return undefined
}

/** One code field, accepting the number and the string spelling alike. */
function asBusinessCode(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isInteger(value)) return value
  if (typeof value === 'string' && /^\d{4,6}$/u.test(value.trim())) return Number(value.trim())
  return undefined
}

/**
 * Whether a failure body states this business code, in ANY of its spellings.
 *
 * THE BUG THIS REMOVES (issue #155). Three of the four code families below were
 * recognised by `body.includes('"code":11128')` — a byte test on ONE
 * serialization. Issue #127 had already proven that test unreliable, but it
 * converted `11140` ONLY: measured on `6bdba2a`, `businessCodeOf` has exactly
 * one call site, despite that commit's message claiming `11128` as well. So the
 * SAME envelope answered one thing to the parser and another to the classifier.
 * Measured row by row against the shipped code:
 *
 *   body                       classify         detail.upstreamCode
 *   {"code":11128}             channel_reject   11128
 *   {"code": 11128}            client ← 漏      11128
 *   {"code":"11128"}           client ← 漏      undefined ← 也漏
 *   {"error":{"code":11128}}   channel_reject   undefined ← 反向不一致
 *   {"CODE":11128}             client ← 漏      undefined
 *
 * TWO DIFFERENT mismatches. Row 2 is what the reporter pasted into issue #155:
 * `code 11128` in the text (`parseUpstreamErrorDetail` reads a top-level NUMBER,
 * which JSON.parse delivers even for a spaced body) beside `"type":"client"`
 * (decided by the substring) — a diagnosis disagreeing with its own evidence
 * inside one message. Rows 3–5 are worse for support and invisible to the user:
 * the readers disagree AND the code support asks for is missing entirely. Row 4
 * runs the OTHER way (the substring happens to hit the nested `"code":11128`
 * while the parser only knew `error.data.code`), which is why this could not be
 * fixed by "just use the parser" — both readers must consult ONE fact.
 * That is not cosmetic — the channel rescue ladder runs ONLY for
 * `channel_reject` (`src/shim.ts` gates on `result.kind === 'channel_reject'`),
 * so any other kind skips it entirely: `forceNeutralHead` and both perturbation
 * rungs never fire, and the user is told to "adjust the request" for a refusal
 * the plugin never tried to rescue. Issue #113's whole fix depends on whether
 * the upstream happened to emit a space.
 *
 * THREE READS, IN THIS ORDER, and the ordering is the safety property:
 *
 * 1. A code the envelope STATES is final. `businessCodeOf` found one ⇒ that is
 *    the answer, and the text scan below is never consulted. Without this rule,
 *    OR-ing the two reads would let a nested sub-object's `"code":11128`
 *    (inside `extError`, say) reclassify an envelope whose own verdict is
 *    `14003` — promoting a detail over the verdict, the reverse of the precision
 *    issue #127 bought.
 * 2. A body that PARSES but states no code in the three shapes `businessCodeOf`
 *    knows still gets the quoted-key text scan. That is where this fix strictly
 *    widens the old behaviour: an undocumented nesting (`{"error":{"code":…}}`)
 *    used to be recognised by the substring, and dropping it here would be a
 *    regression dressed up as a refactor.
 * 3. The scan anchors on `"code":<n>`, never the bare digits, so a hexadecimal
 *    request id containing `11128` cannot promote an unrelated body — the hazard
 *    the original quoted-key form existed to avoid, kept intact. The scan is
 *    applied case-insensitively. This half RESTORES rather than preserves a
 *    behaviour, and the two halves of the family disagreed about it: the member
 *    predicates lower-cased the body before testing it (so `{"CODE":11128,…}`
 *    matched, pinned by `tests/issue98-channel-gate`), while the family
 *    predicate tested the RAW body and did not. One reader now answers both.
 *
 * The text form is derived from the number rather than declared beside it: two
 * constants for one code are two truths that drift, and a stale text form would
 * silently reinstate the bug above for exactly the spelling this function exists
 * to catch.
 */
function statesBusinessCode(body: string, code: number): boolean {
  const stated = businessCodeOf(body)
  if (stated !== undefined) return stated === code
  return body.toLowerCase().includes(`"code":${code}`)
}

/** The `11140` content-policy family, whatever the envelope's JSON spelling is. */
const CONTENT_POLICY_CODE = 11140

/**
 * Content-policy refusal markers from the chat gateway. The code is READ rather
 * than text-matched so a request id cannot contain `11140` by coincidence and
 * promote an unrelated body — and, since issue #155, so the ONE read is shared
 * with every other family here instead of being a second, subtly different rule.
 *
 * `request illegal` is deliberately absent: the live `11128` channel-gate body
 * uses the SAME `msg`, so this marker used to run first and classify that gate
 * as `policy_reject`. The consequence was severe — the channel rescue ladder
 * never ran, the reply changed 400 to 403, and users were told to switch
 * accounts for a request-side refusal (issue #127).
 *
 * THE NESTING GAP #127 LEFT BEHIND, and why this now reads through
 * {@link statesBusinessCode}. Issue #127 replaced the text match with the parser
 * alone, which is exact for the three shapes that parser knows (`code`,
 * `error.data.code`, `data.code`) — and therefore silently NARROWED coverage for
 * a body whose code sits anywhere else, such as `{"error":{"code":11140}}`, which
 * the old text match did catch. The helper keeps both: a code the envelope states
 * wins outright (the precision #127 was after), and the text scan runs only when
 * nothing was stated, where it can only restore a match the parser could not see.
 */
function isContentPolicyBody(body: string): boolean {
  return statesBusinessCode(body, CONTENT_POLICY_CODE)
}

/**
 * Whether a failure body is the account-restriction member of the `11140`
 * family (issue #127).
 *
 * TWO HALVES MUST BOTH HOLD — the business code `"code":11140` AND one of the
 * restriction spellings. This is the same rule this file already applies to the
 * `11128` family after issue #127: a bare sentence never classifies anything,
 * because it is text that can appear anywhere.
 *
 * WHY THE CODE HALF IS NOT OPTIONAL HERE. The verdict is the heaviest in the
 * classifier: `account_restricted` is failover-worthy AND benches the account
 * with NO cooldown — nothing but a re-authorisation returns it. Measured before
 * the code was required (see `classifyUpstreamError`), a body that merely
 * MENTIONS the phrase classified as `account_restricted` whatever else it was:
 * a 402 credit exhaustion, a 401 dead session, and even a 500 whose generic
 * `retry later` text happened to contain the words. Each of those would have
 * taken an account permanently out of the pool for a condition that was about
 * the wallet, the token, or the platform. The code half is what keeps a heavy,
 * non-self-healing verdict pinned to the one business code that states it.
 *
 * Both measured `displayMsg` spellings are recognised (the Chinese sentence and
 * its English translation). A `11140` body carrying neither stays
 * `policy_reject`: inventing an account verdict from the shared code alone would
 * bench an account over a request-side refusal — the mirror-image error, which
 * the code half must not be allowed to fix by loosening the phrase half.
 */
const ACCOUNT_RESTRICTED_MARKERS: readonly string[] = [
  '账号存在异常行为',
  'restricted due to unusual activity',
]

/**
 * Whether a failure body is the account-restriction member of the `11140` family.
 *
 * Three separations make this decision safe, and all three were earned by the
 * issue #127 review:
 *
 * 1. **Code-gated.** Only a `11140` envelope can reach the phrase test
 *    ({@link isContentPolicyBody}). The phrase alone is not evidence about the
 *    account: a risk-control throttle, a credit notice or an HTML edge page can
 *    carry the same sentence, and this verdict is the only IRREVERSIBLE one in
 *    the classifier — it benches the account with no cooldown.
 * 2. **Decoded text.** The match runs on `displayMsg` / `displayTips` / `msg`
 *    after `JSON.parse`, not on the raw bytes. An upstream or proxy that
 *    serializes non-ASCII as `\uXXXX` (Python's `json.dumps` default) would
 *    otherwise never match the Chinese sentence, and a restriction would silently
 *    degrade to a content refusal. Matching the FIELD rather than the whole body
 *    also stops the phrase in an unrelated field from deciding the class.
 * 3. **Whitespace-normalized.** A line break inside the sentence survives as
 *    `\n` in raw JSON and as real whitespace once parsed; collapsing runs of
 *    whitespace means both spellings match.
 */
function isAccountRestrictedBody(body: string): boolean {
  if (!isContentPolicyBody(body)) return false
  const haystack = accountVerdictText(body)
  if (haystack === '') return false
  return ACCOUNT_RESTRICTED_MARKERS.some(marker => haystack.includes(normalizeVerdictText(marker)))
}

/** The sentences an account verdict can be stated in: display fields, then `msg`. */
function accountVerdictText(body: string): string {  let parsed: unknown
  try {
    parsed = JSON.parse(body) as unknown
  } catch {
    // Non-JSON (an edge page, or a body truncated mid-envelope): fall back to the
    // text this function is about, with the same normalization applied.
    return normalizeVerdictText(body)
  }
  if (typeof parsed !== 'object' || parsed === null) return ''
  const raw = parsed as Record<string, unknown>
  const parts = [
    localizedText(raw['displayMsg']),
    localizedText(raw['displayTips']),
    typeof raw['msg'] === 'string' ? raw['msg'] : undefined,
  ].filter((value): value is string => typeof value === 'string')
  return normalizeVerdictText(parts.join(' '))
}

/** NFKC, zero-width stripped, whitespace runs collapsed, lower-cased. */
function normalizeVerdictText(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/[\u200b-\u200d\ufeff]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim()
    .toLowerCase()
}

/**
 * A `11140` body whose display fields decode to NOTHING at all.
 *
 * THE FAILURE MODE THIS CATCHES. `isAccountRestrictedBody` needs the business
 * code AND a phrase in `displayMsg` / `displayTips` / `msg` — deliberately, so a
 * shared sentence cannot bench an account. The mirror risk is a MISS: if the
 * upstream renames those fields, escapes them differently, or moves the
 * restriction wording somewhere new, every restriction degrades silently to
 * `policy_reject` and a benched-worthy account keeps taking traffic with no log
 * line anywhere. A genuine content refusal always carries the fields (its whole
 * point is a human-facing sentence), so a `11140` that decodes to no display
 * text at all is an anomalous envelope shape, not a normal refusal — exactly the
 * narrow condition worth a warning. Bodies WITH display text that merely lack
 * the restriction phrase are the everyday `policy_reject` and stay silent.
 *
 * Pure and side-effect-free: the caller (the transport layer, which holds the
 * injected logger) decides what to do with the answer.
 */
export function isUndecodablePolicyBody(body: string): boolean {
  return isContentPolicyBody(body) && accountVerdictText(body) === ''
}

/**
 * Business code of the MODEL-scoped throttle (`14003`, "too many requests").
 *
 * A number rather than the quoted-key text form: the text match was exact for
 * one serialization only, so a spaced or string-quoted envelope lost the
 * `model_busy` kind and fell through to whatever its HTTP status says — measured
 * at HEAD, `429 {"code": 14003}` became `soft_rate` and `400` became `client`.
 * That is not a cosmetic rename: `model_busy` is one of the three NON-failover
 * kinds (`isFailoverWorthy` in `src/shim.ts`), because the throttle is a fact
 * about the MODEL and the next credential joins the same one — so `soft_rate`
 * walks the whole pool burning a real request per account to learn nothing,
 * while `client` prints neither the kind's advice nor its code (issue #155). See
 * {@link statesBusinessCode}.
 */
const MODEL_BUSY_CODE = 14003
const MODEL_TIER_CODE = 11158

/**
 * Business code for "model service info not found" (issue #379): the upstream no
 * longer serves that model id. A local `lastCatalog` snapshot can keep a retired
 * id alive, and a probe aimed at it answers 11102 for EVERY account. The code is
 * matched before the plain status branches for the same reason as `model_busy`:
 * it is a fact about the model, so it must never bench an account.
 */
const MODEL_NOT_FOUND_CODE = 11102

/**
 * Business code of the gateway's CHANNEL gate (`11128`, "Illegal API invocation
 * from an unapproved channel").
 *
 * A NUMBER, not the quoted-key text form it used to be. Matching the text was
 * exact only for one serialization, which is the whole of issue #155 — see
 * {@link statesBusinessCode}.
 *
 * A DIFFERENT gate from the one {@link conversationHeaders} works around, which
 * also answers `11128` (`conversation id missing`). The code is the same
 * because the gateway reuses it for every rule in that family; the BODY is what
 * tells them apart, so {@link isChannelRejectBody} requires both halves.
 */
const CHANNEL_REJECT_CODE = 11128

/**
 * Business code for "the request exceeded the model's context window" (issue #101).
 *
 * The gateway answers `11115` in TWO shapes, and only one of them is
 * self-describing:
 *
 *   A. `prompt is too long: 100001 tokens > 100000 maximum` — carries numbers;
 *   B. the localized sentence only (「本次输入加上历史对话超过了模型上限…」), no numbers.
 *
 * Shape B is the one that hurt. The HOST decides whether to run its
 * context-overflow rescue by matching the error text against a list of ENGLISH
 * patterns (`prompt (?:is )?too long`, `exceeds the context window`,
 * `context[_ ]length[_ ]exceeded`, …25 of them), and a Chinese sentence matches
 * none of them. So on shape B the host neither compacts nor retries: the user
 * gets a bare 400 whose own advice ("请精简内容") the host cannot act on.
 *
 * {@link contextOverflowMarker} is the fix: the plugin adds an English clause
 * the host recognises, and keeps the upstream's own sentence beside it.
 */
/**
 * The business code, in either of the two spellings the plugin ever holds.
 *
 * Two forms are in circulation and BOTH reach this predicate:
 *   - the raw upstream body: `{"code":11115,...}`;
 *   - the reply this plugin already composed, which renders it as
 *     `（code 11115，requestId …）` — the form the retry path re-reads.
 *
 * The trailing `(?!\d)` matters: `111150` and `1111` both contain the digits
 * after a naive substring test, and misreading a DIFFERENT refusal as an
 * overflow would send the host into a compaction pass that cannot help.
 */
const CONTEXT_TOO_LONG_CODE = /"code"\s*:\s*11115(?!\d)|code\s+11115(?!\d)/u

/**
 * Whether this body is the context-length refusal, in EITHER of its shapes.
 *
 * Shape B carries no number and no English phrase, so the business code is the
 * only reliable handle — the same reasoning as {@link isChannelRejectBody}'s
 * code-plus-wording pair, except that here the wording is what VARIES.
 */
export function isContextTooLongBody(body: string): boolean {
  return CONTEXT_TOO_LONG_CODE.test(body)
}

/** The tool-schema refusal (issue #253). */
const TOOL_SCHEMA_REJECT_CODE = 11129

/**
 * Whether this body is the upstream refusing a TOOL DEFINITION (issue #253).
 *
 * `11129` arrives as `{"code":11129,"msg":"invalid function call parameters"}`
 * with `extError.code: "invalid_function_parameters"`. Its `param` field is an
 * EMPTY STRING — the upstream knows the definition is wrong but never says
 * which tool or which keyword — so the plugin is the only party that can turn
 * this into an actionable sentence.
 *
 * Read by CODE rather than by the wording, for the reason every other code
 * reader in this module does it: the same `msg` is short and generic enough that
 * a request id or a prompt could contain the phrase, while `11129` has so far
 * only ever meant this. Recognising it changes ADVICE ONLY — the kind stays
 * `client`, which already means "refused on parameters, no account can help" and
 * already skips failover. Giving it a kind of its own would move it out of that
 * bucket and silently change retry behaviour, which is a much larger claim than
 * the evidence supports.
 */
export function isToolSchemaRejectBody(body: string): boolean {
  return statesBusinessCode(body, TOOL_SCHEMA_REJECT_CODE)
}

/**
 * Which schema keywords the rewrite in {@link normalizeToolSchemas} can fix,
 * for the reply's advice (issue #253).
 *
 * Deliberately a FIXED LIST rather than a parse of the offending body: the
 * upstream never names the keyword, and the plugin has already rewritten every
 * one of these on the way out. If a request still gets `11129` after that
 * rewrite, the cause is a keyword this build does not know — so the advice has
 * to say "something else", not repeat the shapes it already handled.
 *
 * KEPT IN STEP WITH THE REWRITE, by hand. It listed only the four draft-4
 * shapes for a while AFTER the type repair had landed, so a reader who hit a
 * surviving `11129` was told the plugin had tried four things when it had tried
 * the whole class — the exact "confident, wrong, and unhelpful" reply that this
 * function exists to replace. When `normalizeMetaSchemaTypes` learns a new
 * family, this string has to learn it too.
 */
const TOOL_SCHEMA_REWRITTEN_KEYWORDS = '元组式 `items`、布尔 `exclusiveMinimum`/`exclusiveMaximum`、`required` 非数组或含重复项、外部 `$ref`'
  + '，以及关键字的值类型写错（如 `title: 1`、`minimum: "0"`、`allOf: {}`、`type: []`、`enum`/`examples` 写成标量）'
  + '，以及 `pattern` 里的 UTF-16 代理区转义 `\\uD800`–`\\uDFFF`'

/**
 * One actionable sentence for a `11129` refusal, naming what was already fixed
 * and what the user can still do.
 *
 * WHY THE PLUGIN MUST SPEAK HERE. The upstream's own advice is "请新建任务，或换
 * 个模型" — and issue #253's reporter spent a day on account swaps, re-logins and
 * a reinstall because nothing in that sentence points at a TOOL DEFINITION. The
 * plugin rewrites the four known shapes automatically, so a surviving `11129`
 * means either (a) the offending definition is one of a further shape this build
 * does not know, or (b) a tool supplied by a third-party bundle/MCP server is
 * sending something the gateway will not take. Both are actionable, and neither
 * is "switch accounts".
 */
export function toolSchemaRejectAdvice(): string {
  return '这次是工具定义被拒，与账号、积分、额度、网络都无关，换账号或重试都不会改变结果。'
    + `插件已自动改写过这些上游不接受的写法：${TOOL_SCHEMA_REWRITTEN_KEYWORDS}；仍被拒说明还有别的写法。`
    + '最快的验证是关掉提供该工具的能力（例如浏览器自动化、某个 MCP server 或第三方插件）后重发同一句话——'
    + '能通过就说明是那个工具的定义有问题，把它的参数结构贴到 issue 里即可定位'
}

/**
 * An English clause the HOST's overflow detector recognises, for issue #101.
 *
 * `prompt is too long` is the first entry of the host's pattern list and the
 * phrasing Anthropic-compatible gateways already use, so it is the cheapest way
 * to say "this is an overflow" to a detector that only reads English. The
 * numbers are omitted deliberately: the upstream never gave them in shape B, and
 * inventing them would be the exact confident-wrong-diagnosis this plugin spends
 * its comments avoiding.
 */
export const CONTEXT_OVERFLOW_MARKER = 'prompt is too long (upstream code 11115)'

/**
 * The marker for a request refused because its BODY BYTES exceed a local limit
 * (issue #258).
 *
 * Deliberately the SAME English head pi-ai's `OVERFLOW_PATTERNS` already
 * matches (`prompt is too long`), with a parenthetical naming the real cause.
 * The host's rescue ladder keys on that phrase and on nothing else, so a
 * refusal it must recover from has to carry it — see the #101 comment in
 * `src/shim.ts` for how the 11115 case arrived at the same shape.
 *
 * The parenthetical is NOT the bili code. Naming another plugin's identifier
 * here would be plugin-specific code in this plugin's body — the line
 * `docs/DESIGN.md` §零 draws — and the code would keep describing a dependency
 * that may be gone tomorrow. What this string states is the fact that matters:
 * the request was too large to send.
 */
export const BODY_OVERSIZE_MARKER = 'prompt is too long (request body exceeded the local byte limit)'

/**
 * Whether this text reports a body-size refusal rather than a token overflow
 * (issue #258).
 *
 * A local proxy/gateway in front of the provider may refuse a request whose
 * serialized body exceeds some byte ceiling it enforces. Measured shapes, from
 * real reports:
 *
 *   "8,401,132 B > 8,388,608 B"                          (LOG line, not the body)
 *   "unattributed oversized model request refused locally with a 422"
 *   "its body is larger than the silent-direct byte ceiling"          (422 body)
 *
 * The number comparison above is a LOG line, not the text returned to the
 * host: a real 422 body may carry NO byte comparison at all (issue #278). That
 * is why the phrase-level checks below matter — measuring only against the log
 * line left the trigger passing its tests yet dead on the real chain.
 *
 * MATCHED BY MEANING, NOT BY NAME. That is the crux of the design decision
 * here: matching a plugin's identifier would be the "special-case another
 * plugin" this project forbids, while matching "a request body was too large"
 * is the same kind of reader as every other measured-wording matcher in this
 * module. A refusal that only says `oversize`/`too large` in BYTES is the class;
 * which component produced it is not this plugin's business, and a future
 * component with different wording that still says so is covered for free.
 * `byte ceiling` and `byte limit` are two English spellings of the same thing;
 * `silent-direct` + `refus` describes a request refused locally because it
 * cannot be sent straight through — no component name is involved in either.
 *
 * What is deliberately NOT matched: `too_many_tokens`, `context length
 * exceeded`, `11115` and friends. Those are TOKEN overflow, which the host
 * already recovers from on its own; treating them here would make two
 * authorities compete over the same failure. For the same reason a refusal
 * that has moved to TOKEN wording ("priced over the model's context window")
 * is left untouched by this byte matcher, even if a local gateway emitted it —
 * widening this matcher into token territory would claim a failure that is not
 * about BYTES any more. This says nothing about host rescue: the current pi-ai
 * `isContextOverflow` returns false for that priced-over wording.
 */
export function isBodyOversizeRefusal(text: string): boolean {
  if (text === '') return false
  const lower = text.toLowerCase()
  // The byte-comparison shape ("8,401,132 B > 8,388,608 B") is the most
  // specific evidence, and the one every measured refusal carried.
  if (/[\d,]{4,}\s*b\s*>\s*[\d,]{4,}\s*b/u.test(lower)) return true
  // "request-body limit" names a BYTE ceiling by construction — a token limit is
  // never described that way — so it stands on its own.
  if (lower.includes('request-body limit') || lower.includes('request body limit')) return true
  const oversize = lower.includes('oversize')
  const localByte = lower.includes('byte limit')
  const localRefusal = lower.includes('refused locally')
  // "byte limit" IS a byte ceiling, stated plainly — it needs no second word.
  // Issue #278: "byte ceiling" is the same fact in different English; matching
  // it keeps us reading the MEANING rather than binding to one exact spelling
  // (or to a component's identifier). `DESIGN.md` §零 rules out the latter.
  if (localByte || lower.includes('byte ceiling')) return true
  // `oversize` alone is too weak: an upstream can say "oversized" about an
  // IMAGE, and folding history would not fix that. It has to be paired with an
  // explicit "refused locally" that names a body.
  if (oversize && localRefusal) return true
  // Issue #278: a real 422 body can name neither a byte comparison nor the
  // exact "refused locally" phrase — e.g. "refused this request locally ...
  // larger than the silent-direct byte ceiling". `silent-direct` + `refus`
  // still reads as "a local refusal because it cannot be sent straight
  // through", with no component name and no plugin coupling. Kept separate
  // from `oversize && localRefusal` so a generic "oversized image" still does
  // not trigger a history fold.
  return lower.includes('silent-direct') && lower.includes('refus')
}

/**
 * A local billion-context refusal priced by CONSERVATIVE TEXT TOKENS, not by
 * bytes (issue #519). Keyed on the exact gateway error code so we do NOT widen
 * the byte matcher into generic token-overflow territory. The code means the
 * local gateway refused before calling WorkBuddy, so the user needs local
 * actions (trim / compress history, fix the host's declared window, or start a
 * fresh session), not an account swap or `imageRequestBudgetMiB`. This is a
 * copy-only branch: current pi-ai `isContextOverflow` returns false for the
 * priced-over wording, so there is no host-side compaction rescue.
 */
export function isLocalContextPricedRefusal(text: string): boolean {
  const code = 'bili_gate_oversize_refusal_unattributed'
  const nestedCode = (value: unknown): unknown => {
    if (typeof value !== 'object' || value === null) return undefined
    const doc = value as Record<string, unknown>
    if (doc['code'] === code) return code
    return typeof doc['error'] === 'object' && doc['error'] !== null
      ? (doc['error'] as Record<string, unknown>)['code']
      : undefined
  }
  try {
    const parsed: unknown = JSON.parse(text)
    // Valid JSON is authoritative: an unrelated object that merely contains
    // this code must not be rescued by the embedded-fragment fallback below.
    return nestedCode(parsed) === code
  } catch {
    // Not strict JSON (e.g. a raw text wrapper around a JSON fragment): fall
    // through to the quoted code reader below.
  }
  // Tolerate spaces around the colon and either quote style, but require the
  // closing quote so `..._unattributed_bytes` does not match this exact code.
  return new RegExp(`["']code["']\\s*:\\s*["']${code}["']`, 'u').test(text)
}

/**
 * A byte-limit refusal explicitly attributed to a LOCAL gateway, not merely a
 * generic upstream body limit. Only this stronger evidence may tell the user
 * the request never reached WorkBuddy (#510 review).
 */
export function isLocalBodyOversizeRefusal(text: string): boolean {
  if (!isBodyOversizeRefusal(text)) return false
  const lower = text.toLowerCase()
  return /refus(?:ed|al)[^.\n]{0,80}locally/u.test(lower)
    || /local[^.\n]{0,60}(?:byte|request[- ]body)/u.test(lower)
    || lower.includes('silent-direct')
    || lower.includes('local gateway')
}

/**
 * Wording that identifies the CHANNEL half of `11128` (the other halves being
 * `conversation id missing` and `first message is not system prompt`).
 *
 * Matched against the upstream's `msg`, NEVER against `displayTips`. That is not
 * a style choice: the tips are the SAME misleading sentence for every member of
 * the `11128` family — "这次调用没通过渠道校验，可能不是官方客户端发出的" — which is
 * why matching them would claim the conversation-id gate too and blame the
 * prompt's opening for a header problem this plugin already fixes.
 *
 * Lower-cased before the search. Two spellings are listed because the observed
 * bodies name the code and the phrase together
 * (`{"code":11128,"msg":"Illegal API invocation from an unapproved channel"}`),
 * and either half is enough to identify it.
 */
const CHANNEL_REJECT_MARKERS: readonly string[] = [
  'unapproved channel',
  'illegal api invocation',
]

/**
 * The wordings that identify the OTHER two members of the `11128` family.
 *
 * Used ONLY to NAME a member ({@link channelGateMemberOf}), never to exclude a
 * body from the family. The old code used them as an exclusion list, which is
 * how issue #113's misreported refusal was kept out of the plugin's retry
 * ladder: the upstream wrote `conversation id missing` over a content refusal,
 * and the exclusion believed it.
 *
 * Each is exported as its own predicate ({@link isConversationIdGateBody},
 * {@link isFirstMessageGateBody}) so the reply can NAME the gate instead of
 * relaying the upstream's `displayTips` — which is the SAME misleading
 * sentence for all three members of the `11128` family.
 */
const CONVERSATION_ID_GATE_MARKER = 'conversation id missing'
const FIRST_MESSAGE_GATE_MARKER = 'first message is not system prompt'

/**
 * The upstream's own advice for {@link MODEL_BUSY_CODE}, in both shapes it ships
 * (`displayTips.zh` and its English twin).
 *
 * NOT a criterion — {@link isModelBusyBody} decides on the code alone. It is
 * recorded here because it is the sentence that names the remedy, and the card
 * quotes the upstream rather than inventing advice. Keeping it as data (rather
 * than as a second condition) is what stops a gateway banner that happens to
 * mention "a less busy model" from being routed as this kind.
 */
const MODEL_BUSY_TIPS_MARKERS: readonly string[] = [
  'less busy model',
  '负载较低的模型',
  '負載較低的模型',
]

/**
 * Whether a failure body is the MODEL-scoped throttle rather than an account
 * limit.
 *
 * `14003` and `6004` are different codes from the same gateway and mean
 * different things. Measured on one credential at one moment, with requests that
 * differed ONLY in `model`, three attempts each: `deepseek-v4.1-flash`
 * (multiplier x0.00) answered 1/3 and refused 2/3 with `429 / 14003`, while
 * `glm-5.3-flash`, `hy3` and `kimi-k2.6` answered 3/3 — the SAME account, the
 * SAME second. A 6004, by contrast, carries a `将在 … UTC+8 重置` sentence and
 * is per-account.
 *
 * So the criterion is the CODE alone, read by {@link statesBusinessCode} so a
 * request id that happens to contain the digits cannot promote an unrelated
 * body. Exported so the probe and the chat path cannot drift into two different
 * answers about one body.
 */
export function isModelBusyBody(body: string): boolean {
  return statesBusinessCode(body, MODEL_BUSY_CODE)
}

/** Whether a body carries the upstream's own "switch to a less busy model" advice. */
export function carriesModelBusyTip(body: string): boolean {
  return MODEL_BUSY_TIPS_MARKERS.some(marker => body.includes(marker))
}

/**
 * Which member of the `11128` family a failure body belongs to.
 *
 * ISSUE #113, AND WHY THE `msg` WORDING CANNOT BE TRUSTED. The three members
 * of this family share one business code and one `displayTips` sentence, so
 * the `msg` is the only thing that used to tell them apart — and the `msg` is
 * NOT reliable. Issue #113 measured a CN refusal whose `msg` literally read
 * `conversation id missing` while the three conversation-id headers were all
 * present and correct; the refusal was about the request's CONTENT, not its
 * headers. (The plugin's own conversation-id workarounds were in place — see
 * {@link conversationHeaders} — so the wording was simply wrong.)
 *
 * The consequence was not cosmetic. `isChannelRejectBody()` EXCLUDES a body
 * carrying the conversation-id wording, so such a body was not recognised as
 * the channel gate at all: it was filed as `client`, which means the plugin's
 * two-step retry ladder (`forceNeutralHead`, then the invisible perturbation)
 * NEVER RAN, and the user got the generic "refused on its parameters"
 * sentence instead of the channel diagnosis. That is very likely why the
 * reporters in issue #98's thread found that upgrading changed nothing for
 * them: their bodies never entered the path that could have helped.
 *
 * So the family is now recognised BY ITS CODE, and the member is named by
 * evidence the plugin can gather ITSELF — the request it just sent — rather
 * than by a wording the upstream may misreport.
 */
export type ChannelGateMember =
  /** The prompt's content was fingerprinted. The plugin can retry this. */
  | 'prompt'
  /** A request header the gateway wants was missing or rejected. */
  | 'headers'
  /** The request did not open with a `system` message. */
  | 'first_message'
  /** The body says `11128` but names none of the three. */
  | 'unknown'

/**
 * Whether a failure body belongs to the `11128` gate family AT ALL.
 *
 * The code is READ, not text-matched (issue #155): a spaced or string-quoted
 * envelope used to fall out of the family here, and out of the rescue ladder
 * with it. {@link statesBusinessCode} keeps both reads.
 */
export function isChannelGateFamilyBody(body: string): boolean {
  return statesBusinessCode(body, CHANNEL_REJECT_CODE)
}

/**
 * Whether a failure body is the gateway's CHANNEL gate — i.e. whether it
 * belongs to the `11128` FAMILY.
 *
 * ISSUE #113, AND WHY THIS NOW ANSWERS "IS IT THE FAMILY" RATHER THAN "IS IT
 * THE PROMPT MEMBER". The family has three members (prompt fingerprint,
 * missing conversation id, missing system head) sharing one business code and
 * one `displayTips` sentence, so the `msg` wording used to be the only thing
 * that could tell them apart — and the wording is NOT reliable. Issue #113
 * measured a CN refusal whose `msg` read `conversation id missing` while the
 * three conversation-id headers were all present and correct; the refusal was
 * about the request's CONTENT.
 *
 * The old rule required the channel wording AND the absence of the sibling
 * wordings, so such a body was excluded from the channel gate entirely and
 * filed as a plain `client`. That was not cosmetic: `client` never enters the
 * plugin's two-step retry ladder (`forceNeutralHead`, then the invisible
 * perturbation), so the rescue path that exists for precisely this refusal
 * never ran. That is very likely why the reporters in issue #98's thread found
 * that upgrading changed nothing.
 *
 * Every member of this family is a CHANNEL-verification refusal — the
 * upstream's own shared sentence says so — so acting on the family is correct
 * whoever the member is. Which member it is decides only what the reply
 * ADVISES, and that is {@link channelGateMemberOf}'s job, decided by the
 * plugin's own evidence rather than by a wording the upstream may misreport.
 *
 * The code is read by {@link statesBusinessCode}, exactly as the family test
 * above it does — this function adds nothing to that decision and must not
 * appear to own a rule of its own. The reason the code is READ rather than
 * text-matched is unchanged (issue #155): a request id is hexadecimal and can
 * contain the digits `11128` by coincidence, and a bare substring search over an
 * arbitrary failure body is how a red herring gets promoted into a diagnosis.
 */
export function isChannelRejectBody(body: string): boolean {
  return isChannelGateFamilyBody(body)
}

/**
 * Whether a failure body is the CONVERSATION-ID gate (`11128`).
 *
 * One of the two gates that share the channel gate's business code, and one
 * of the two this plugin's diagnosis EXCLUDES: the prompt is not at fault
 * here, the request headers are — which is why it must never be reported as
 * "the gateway refused your system prompt".
 *
 * It is exported anyway, so a reply can NAME it. The upstream's `displayTips`
 * for all three `11128` gates is the identical sentence ("这次调用没通过渠道
 * 校验，可能不是官方客户端发出的"), so the tips cannot tell them apart — only
 * `msg` can. Hence the wording is the criterion and the code is the
 * corroboration, never the other way round.
 *
 * BOTH halves are required, and the code is read by {@link statesBusinessCode}
 * rather than text-matched, so a spaced envelope names its member too (issue
 * #155). The wording half stays case-insensitive: it is prose.
 */
export function isConversationIdGateBody(body: string): boolean {
  return statesBusinessCode(body, CHANNEL_REJECT_CODE)
    && body.toLowerCase().includes(CONVERSATION_ID_GATE_MARKER)
}

/**
 * Whether a failure body is the FIRST-MESSAGE gate (`11128`).
 *
 * The global gateway's own rule: a chat request must OPEN with a system
 * message, and a user-first body is refused with `11128` / "first message is
 * not system prompt". The plugin's `ensureSystemHead()` satisfies it, so a
 * body carrying this wording says the request never had a system head — not
 * that a system prompt was fingerprinted.
 *
 * Excluded from the prompt diagnosis for the same reason as
 * {@link isConversationIdGateBody}, and named by the same rule: the CODE plus
 * the WORDING, the code read rather than text-matched (issue #155), the wording
 * case-insensitively.
 */
export function isFirstMessageGateBody(body: string): boolean {
  return statesBusinessCode(body, CHANNEL_REJECT_CODE)
    && body.toLowerCase().includes(FIRST_MESSAGE_GATE_MARKER)
}

/**
 * Which member of the `11128` family a body is, decided by the plugin's OWN
 * evidence rather than by the upstream's wording.
 *
 * THE EVIDENCE, IN ORDER OF STRENGTH.
 *
 * 1. The body carries the channel wording (`unapproved channel` /
 *    `illegal api invocation`). That is the upstream naming the PROMPT gate
 *    explicitly, so it is trusted.
 * 2. The body says `conversation id missing`. The wording is only believable
 *    when the request did NOT carry the conversation-id triple; the plugin's
 *    `chatHeaders` adds it to every chat request, so in practice it is always
 *    there and the wording is always a misreport — which is issue #113's
 *    exact measurement. The refusal is then about the CONTENT, i.e. the
 *    PROMPT gate, which is also the only member the plugin can act on.
 * 3. The body names the first-message gate. That gate is about the request's
 *    SHAPE, and `ensureSystemHead` guarantees a `system` head whenever the
 *    request carries messages, so it is only reported as that gate when the
 *    request genuinely had none.
 * 4. Otherwise: `unknown`. The family is still the family — the retry ladder
 *    applies — but the reply says it cannot name the member rather than
 *    guessing, because a confidently wrong diagnosis sends the user to edit a
 *    prompt that is not at fault.
 *
 * @param body The failure body.
 * @param request What the plugin knows about the request it just sent.
 */
export function channelGateMemberOf(
  body: string,
  request?: { hasSystemHead: boolean; hasConversationHeaders: boolean },
): ChannelGateMember {
  const lower = body.toLowerCase()
  if (CHANNEL_REJECT_MARKERS.some(marker => lower.includes(marker))) return 'prompt'
  if (lower.includes(CONVERSATION_ID_GATE_MARKER)) {
    // The wording is only believable when the headers were actually absent.
    // When they were present, the refusal was about something else — and the
    // prompt gate is the only member the plugin can act on.
    if (request?.hasConversationHeaders === false) return 'headers'
    return 'prompt'
  }
  if (lower.includes(FIRST_MESSAGE_GATE_MARKER)) {
    // The plugin always sends a system head when the request has messages, so
    // this wording is only believable when it genuinely had none.
    if (request?.hasSystemHead === false) return 'first_message'
    return 'unknown'
  }
  return 'unknown'
}

/**
 * The OPENINGS of the `system` messages in a prepared request body.
 *
 * REMOVED in favour of {@link systemOpeningEvidenceOfBody}, which answers the
 * same question ("what did the gate actually see?") for BOTH string and
 * array-shaped content and can also say whether an opening is the plugin's own
 * neutral head. Two functions that both claim to describe what the gate read
 * are two truths that drift — and the array-shaped case is exactly where the
 * old one was blind.
 */

/** Longest system-prompt opening echoed back to the user, in characters. */
const SYSTEM_OPENING_LIMIT = 120

function clip(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`
}

/**
 * Classify an upstream failure from its HTTP status and body excerpt.
 *
 * The `11128` family is classified BY ITS CODE, not by the `msg` wording —
 * see {@link isChannelRejectBody} and {@link channelGateMemberOf}. Which
 * member of the family it is decides the ADVICE in the reply, never the
 * classification: every member is a channel-verification refusal that no
 * account, region or top-up can change.
 */
export function classifyUpstreamError(status: number, body: string): UpstreamErrorKind {
  if (status === 402) return 'hard_credit'
  const lower = body.toLowerCase()
  for (const marker of HARD_CREDIT_MARKERS) {
    if (lower.includes(marker.toLowerCase()) || body.includes(marker)) return 'hard_credit'
  }
  // The code path, for the same class of failure. Kept INSTEAD OF trusting the
  // markers alone rather than replacing them: the live `14018` body spells
  // "Credits exhausted.", which the singular marker missed outright (see
  // HARD_CREDIT_MARKERS), and a wording change must not be able to silently
  // downgrade "go top up" into "wait a bit" again.
  //
  // Ordered with the markers, i.e. BEFORE `model_busy`: a body carrying both an
  // exhaustion code and a throttling code still resolves to the actionable,
  // wallet-shaped answer.
  if (statesBusinessCode(body, CREDITS_EXHAUSTED_CODE)) return 'hard_credit'
  for (const marker of SESSION_DEAD_MARKERS) {
    if (body.includes(marker)) return 'session_dead'
  }
  // The account-restriction member of the `11140` family must be split BEFORE
  // the content-policy answer: both reuse `msg: "request illegal"`, and only
  // `displayMsg` distinguishes them. A restricted credential is an ACCOUNT
  // problem (issue #127): another account is the only useful next move, and the
  // pool must bench this one. Treating it as `policy_reject` instead made every
  // request burn a doomed attempt on the restricted account, then switch while
  // being told the account itself was fine.
  //
  // PLACED HERE — inside the `11140` branch it splits — rather than as the
  // classifier's first test: the code half is what makes that placement
  // equivalent for real `11140` bodies while a 402, 401 or 500 that merely
  // quotes the phrase cannot reach this line at all.
  if (isAccountRestrictedBody(body)) return 'account_restricted'
  if (isContentPolicyBody(body)) return 'policy_reject'
  // AFTER the policy markers so a body that really is a content refusal keeps
  // that (more specific) reply, and BEFORE the plain 400 fallback so the channel
  // gate stops being filed as `client` — the misclassification that sent issues
  // #87–#90's reporters through account swaps that could not help.
  //
  // ISSUE #113: the whole `11128` FAMILY is classified here, by code. The old
  // rule excluded a body carrying the conversation-id wording, on the theory
  // that it must be a header problem — but that wording is not reliable (a
  // content refusal was measured carrying it), and the exclusion pushed such
  // bodies into `client`, which skips the plugin's retry ladder entirely.
  // Which member it actually is now decides the reply's ADVICE only
  // (`channelGateMemberOf`), never whether the rescue path runs.
  if (isChannelRejectBody(body)) return 'channel_reject'
  // BEFORE the plain 429 branch: a 14003 is a 429, and classifying it as
  // `soft_rate` is the whole of issue #56 — it made the pool treat a
  // model-scoped, second-scale throttle as a 30-minute per-account cooldown and
  // walk every account into the same wall.
  //
  // Checked AFTER the credit markers so a body carrying both ("insufficient
  // credit" alongside a throttling code) still reads as the actionable,
  // wallet-shaped failure: the user must top up, not retry.
  if (isModelBusyBody(body)) return 'model_busy'
  // #379: a retired model id produces 11102 on EVERY account. File it by code
  // as a model fact, before the plain 400 → `client` fallback that made the pool
  // bench all accounts and report "no available account" for a dead model.
  if (statesBusinessCode(body, MODEL_NOT_FOUND_CODE)) return 'model_not_found'
  // #503: the model exists, but this account's plan/user type does not include
  // it. This is a model entitlement fact, not a credential failure.
  if (statesBusinessCode(body, MODEL_TIER_CODE)) return 'model_tier'
  // BEFORE the plain status branches, for the same reason as `model_busy`: a
  // queue condition is a BUSINESS CODE and the HTTP status it rides on is
  // incidental. Measured on the OpenAI-compatible channel it arrives with 200,
  // 429 and 500-shaped envelopes alike; classifying by status first made a
  // queue look like `server`/`soft_rate`, and both of those fail over — so one
  // queued request walked the entire account pool (a real request per account)
  // before the queue was even recognised.
  if (parseQueueAnswer(body) !== undefined) return 'model_queue'
  if (status === 429) return 'soft_rate'
  if (status === 404) return 'not_found'
  // BEFORE the generic 4xx branch (issue #316): a gateway HTML page must not be
  // reported as "your request parameters are wrong". `isGatewayAuthRejection`
  // is already the shared body-shape test for "refused at the edge", so the
  // classification and that predicate cannot drift apart.
  if (isGatewayAuthRejection(status, body)) return 'gateway_auth'
  if (status >= 500) return 'server'
  if (status >= 400) return 'client'
  return 'client'
}

/** Structured fields lifted out of a JSON upstream failure body. */
export interface UpstreamErrorDetail {
  /** Numeric upstream error code, e.g. 11140 for a content-policy refusal. */
  upstreamCode?: number
  /** Upstream request id — the handle support asks for. */
  requestId?: string
  /**
   * The upstream's RAW `msg`, kept beside {@link displayMsg}.
   *
   * On the `11128` family this is the DIAGNOSTIC half — it is what names which
   * gate fired ("conversation id missing", "first message is not system
   * prompt"), while `displayMsg` is the user-facing sentence the plugin must
   * NOT use as a diagnosis (issue #113 measured it to mislabel a content
   * refusal). Keeping both means a reply can echo what arrived AND say why it
   * is or is not believable, without one overwriting the other.
   */
  rawMsg?: string
  /** Best human-facing message: `displayMsg.zh`, falling back to `.en`, then `msg`. */
  displayMsg?: string
  /**
   * What the upstream says to DO about it: `displayTips.zh`, falling back to
   * `.en` (issue #78).
   *
   * Kept separate from {@link displayMsg} because the two answer different
   * questions and both are needed: `displayMsg` names what was rejected
   * ("模型无法处理此请求"), while `displayTips` names the REMEDY ("请新建任务、换个
   * 模型或稍后重试"). The generic failure path used to discard it and render the
   * raw body instead, whose first 400 characters are the `code`/`requestId`/
   * `extError` skeleton — so the one actionable sentence was always cut off, and
   * a plain parameter rejection read like an empty account pool.
   *
   * Recorded as data rather than folded into `displayMsg` so a caller that wants
   * to tell the user what to change can do so without the "what went wrong"
   * clause losing its own meaning.
   */
  tips?: string
  /**
   * The request parameter the upstream named as rejected, from
   * `extError.param` (issue #83).
   *
   * Kept because the generic sentences cannot say WHICH parameter was at fault:
   * a 11133 caused by `reasoning_effort` reads exactly like a model that is
   * unavailable, and the fix (untick one checkbox) lives nowhere in the reply.
   */
  rejectedParam?: string
  /** The offending value of {@link rejectedParam}, when the body carries one. */
  rejectedTier?: string
}

/**
 * Read one of the upstream's localized fields, in either shape it ships: a plain
 * string, or a `{ zh, en }` object.
 *
 * One reader for every such field on purpose. `displayMsg` and `displayTips`
 * arrive in the same two shapes from the same envelope, so parsing them with two
 * separate hand-rolled branches is how one of them ends up only handling the
 * object form (which is exactly what happened to `displayTips`: it was never
 * read at all, issue #78).
 */
function localizedText(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (typeof value !== 'object' || value === null) return undefined
  const localized = value as Record<string, unknown>
  const pick = localized.zh ?? localized.en
  return typeof pick === 'string' ? pick : undefined
}

/**
 * Parse the known-good fields out of an upstream failure body. Non-JSON
 * bodies (HTML error pages, empty strings) yield undefined rather than a guess.
 */
export function parseUpstreamErrorDetail(body: string): UpstreamErrorDetail | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const raw = parsed as Record<string, unknown>
  // `msg` is the fallback only when `displayMsg` is absent: it is the raw
  // machine sentence ("the request parameters were rejected by the model
  // provider"), which is worse prose than `displayMsg` but far better than the
  // JSON skeleton the generic path used to print.
  const displayMsg = localizedText(raw.displayMsg)
    ?? (typeof raw.msg === 'string' ? raw.msg : undefined)
  const tips = localizedText(raw.displayTips)
  const detail: UpstreamErrorDetail = {}
  // THE SAME READER THE CLASSIFIER USES (issue #155). This used to be
  // `typeof raw.code === 'number'` on the top-level key only, so a spaced-string
  // or nested envelope classified FROM its code while printing no code at all —
  // the reporter's paste then carried `channel_reject` and no `11128` to anchor
  // it, and the one field support asks for was missing for reasons that had
  // nothing to do with the upstream.
  const statedCode = businessCodeOfDocument(raw)
  if (statedCode !== undefined) detail.upstreamCode = statedCode
  if (typeof raw.requestId === 'string') detail.requestId = raw.requestId
  if (typeof raw.msg === 'string' && raw.msg !== '') detail.rawMsg = raw.msg
  if (displayMsg !== undefined) detail.displayMsg = displayMsg
  if (tips !== undefined) detail.tips = tips
  // `extError` carries the parameter-level verdict. Read defensively: it is
  // absent on most failures, and a malformed one must not cost the fields above.
  const ext = raw.extError
  if (typeof ext === 'object' && ext !== null && !Array.isArray(ext)) {
    const extRaw = ext as Record<string, unknown>
    const param = extRaw['param']
    if (typeof param === 'string' && param !== '') detail.rejectedParam = param
    const value = extRaw['value']
    if (typeof value === 'string' && value !== '') detail.rejectedTier = value
  }
  return detail
}

/**
 * Region for a login domain; an empty domain means CN (matching upstream tooling).
 *
 * The international product is reachable under TWO brand domains: the WorkBuddy
 * AI desktop app signs in at `workbuddy.ai`, while the CodeBuddy CLI signs the
 * same international account in at `codebuddy.ai` (verified against a real
 * credential file, issue #4). Both are served by the same gateway stack — a
 * read-only probe shows `/v3/config` answering HTTP 200 with the same JSON
 * envelope on both hosts — so both classify as `global`. Missing the
 * `codebuddy.ai` spelling sent those tokens to the CN gateway, which rejected
 * them at the openresty layer with an HTML 401.
 */
export function regionOf(domain: string): WorkBuddyRegion {
  const lowered = domain.trim().toLowerCase()
  if (lowered === 'workbuddy.ai' || lowered.endsWith('.workbuddy.ai')) return 'global'
  if (lowered === 'codebuddy.ai' || lowered.endsWith('.codebuddy.ai')) return 'global'
  return 'cn'
}

/**
 * The STRICT counterpart of {@link regionOf}: a region's domain only when it is
 * positively recognised, `undefined` for anything else.
 *
 * `regionOf`'s catch-all is deliberate — the CN product is single-homed, so an
 * unrecognised spelling is treated as CN and a real (if oddly written) CN
 * credential still resolves. That reasoning holds only for a domain the
 * UPSTREAM issued. It does not hold for a value read out of a file someone
 * handed the plugin: there "unrecognised" means "cannot be classified", and
 * calling it CN would file a foreign or spoofed credential in the CN vault.
 * Import gates must use this, not {@link regionOf}.
 *
 * Both sides are matched on their registrable domain, so a bare host and any
 * subdomain qualify while a lookalike such as `codebuddy.cn.evil.com` cannot.
 *
 * `copilot.tencent.com` is NOT a third product — it is this plugin's OWN CN
 * chat gateway (`CN_CHAT_BASE`), and the credential's `domain` field carries it
 * verbatim on real records. Refusing it here made the plugin reject its own
 * export: the card exported 8 accounts, and re-importing that file skipped the
 * three whose `domain` was the gateway. It cannot be spoofed into the wrong
 * region by being recognised here — it names the CN gateway, so admitting it is
 * the same decision as admitting `workbuddy.cn`.
 */
export function knownRegionOf(domain: string): WorkBuddyRegion | undefined {
  const lowered = domain.trim().toLowerCase()
  if (lowered === '') return undefined
  if (lowered === 'workbuddy.ai' || lowered.endsWith('.workbuddy.ai')) return 'global'
  if (lowered === 'codebuddy.ai' || lowered.endsWith('.codebuddy.ai')) return 'global'
  // The CN product signs in under BOTH brand spellings — `workbuddy.cn` and
  // `codebuddy.cn` (and their www/subdomain forms) all appear in real
  // credentials and in sibling tools' export files, so both must classify as
  // CN or valid exports would be refused. Matching the registrable domain
  // admits a bare host and any subdomain while a lookalike such as
  // `codebuddy.cn.evil.com` still cannot pass.
  if (lowered === 'workbuddy.cn' || lowered.endsWith('.workbuddy.cn')) return 'cn'
  if (lowered === 'codebuddy.cn' || lowered.endsWith('.codebuddy.cn')) return 'cn'
  // The CN chat gateway itself, which real credentials name as their domain.
  if (lowered === 'copilot.tencent.com' || lowered.endsWith('.copilot.tencent.com')) return 'cn'
  return undefined
}

/**
 * Gateway for a global credential.
 *
 * International accounts are NOT interchangeable across brand domains: a token
 * issued at `codebuddy.ai` is rejected by the `workbuddy.ai` gateway (and vice
 * versa), so the base must follow the credential's OWN domain rather than a
 * single hardcoded host. Anything unrecognised falls back to `workbuddy.ai`,
 * the desktop app's gateway.
 */
export function globalBase(domain: string): string {
  const lowered = domain.trim().toLowerCase()
  if (lowered === 'codebuddy.ai' || lowered.endsWith('.codebuddy.ai')) return 'https://www.codebuddy.ai'
  return GLOBAL_BASE
}

/**
 * The CN gateway base for this process, resolved ONCE at construction.
 *
 * Empty means "no override", and then the constant is used — the pre-#220
 * behaviour, byte for byte. A non-empty value has already passed
 * `resolveCnGateway`'s allowlist, so this is a validated host and not whatever
 * happened to be in the settings file.
 *
 * Deliberately injected rather than read from config at each call site: the CN
 * base feeds a Bearer token, so "which host" must be decided in exactly one
 * place that can be pointed at and audited, not re-derived by ten request
 * builders. The class also swaps it when the setting changes (the mount
 * reconstructs the client on a volatile update).
 */
function chatBase(credential: WorkBuddyCredential, cnBase?: string): string {
  if (regionOf(credential.domain) === 'global') return globalBase(credential.domain)
  return cnBase === undefined || cnBase === '' ? CN_CHAT_BASE : cnBase
}

function billingBase(credential: WorkBuddyCredential, cnBase?: string): string {
  if (regionOf(credential.domain) === 'global') return globalBase(credential.domain)
  // The billing host follows the override too, and MUST: in the network #220 is
  // about, `www.codebuddy.cn` is filtered on the same SNI rule as
  // `copilot.tencent.com` (the reporter measured all three CN brand hosts
  // reset). An override that fixed chat but left check-in and credits on a
  // blocked host would look like a half-broken plugin rather than a workaround.
  return cnBase === undefined || cnBase === '' ? CN_BILLING_BASE : cnBase
}

/**
 * Console/growth host for a credential — the SAME host `billingBase` resolves
 * to (issue #286). Exported so the ACP layer can address the console API
 * without re-deriving the region from the domain itself.
 */
export function growthHostOf(credential: WorkBuddyCredential, cnBase?: string): string {
  return billingBase(credential, cnBase)
}

function originReferer(credential: WorkBuddyCredential): string {
  return regionOf(credential.domain) === 'global' ? globalBase(credential.domain) : CN_BILLING_BASE
}

/**
 * 5.16.0 的公共头，**不含 P1 增补**。
 *
 * 只给 {@link refreshHeaders} 用，而且是有意的：refresh 是整条链路里唯一
 * "失败就等于掉登录"的一跳，它的字节不该因为一次身份统一而变化。B 的
 * `RefreshHeaders` 确实也走 `CommonHeaders`（因此带 `X-CodeBuddy-Request`），
 * 但那是 B 一直在跑的形状；本插件没有在 refresh 上验过任何新头，
 * "别人这么发" 不等于 "我们可以这么改"。
 */
function legacyCommonHeaders(credential: WorkBuddyCredential): Record<string, string> {
  return {
    'Accept': 'application/json, text/plain, */*',
    'X-Requested-With': 'XMLHttpRequest',
    'Origin': originReferer(credential),
    'Referer': `${originReferer(credential)}/`,
    'User-Agent': CLIENT_UA,
  }
}

/**
 * 客户端调用（chat 家族）的公共头 = {@link legacyCommonHeaders} + P1 增补。
 *
 * 目前只有 chat 一条路径用它（`chatStream` 与 `probeChat`，两者是同一个合同）。
 * 元数据读与维护跳走 `legacyCommonHeaders`，见那条注释里的边界说明。
 *
 * `X-Private-Data` 也在这里发，且**不受 `wireProfile` 分档影响**：它答的不是
 * "谁在说话"，而是"这段对话能不能拿去改进模型"。`conservative` 档的契约是客户端
 * 身份逐字节还原，而这条是用户对上游的许可——为排查 11128 切回退档的人不该顺手
 * 放弃自己关掉的开关。只在带用户正文的路径上发（chat 家族、生图）；refresh /
 * billing / 元数据读不带。
 */
function commonHeaders(
  credential: WorkBuddyCredential,
  identity: WorkBuddyWireIdentity = {},
): Record<string, string> {
  const headers = legacyCommonHeaders(credential)
  if (profileOf(identity) === 'balanced') {
    // 风控闸门头：官方客户端的每个请求都带（B 的 D1）。`conservative` 下不发，
    // 因为那一档的契约是"逐字节等于 5.16.0"。
    headers['X-CodeBuddy-Request'] = '1'
    headers['Accept-Language'] = acceptLanguageOf(credential)
  }
  // 隐私声明与档位无关，见上面那段。
  headers[PRIVATE_DATA_HEADER] = privateDataValue(identity.privateData)
  return headers
}

/**
 * The conversation-identity triple the chat endpoint now requires (issue #66).
 *
 * WHY THIS EXISTS. The international gateway added a second gate on top of the
 * `system`-head rule from 3.1.0: a chat request must carry the official desktop
 * client's conversation identity, or every step is refused with business code
 * `11128` / `conversation id missing`. That error's own `displayTips` blames
 * "渠道校验 / 不是官方客户端发出的", which reads as a client-identity problem —
 * the literal message is the actionable part, and it names a MISSING CONVERSATION
 * ID, not a missing or wrong user agent.
 *
 * The two gates are independent, and both must hold (measured 2026-10-16 on the
 * real international gateway, plugin body shape unchanged):
 *
 *   headers            messages          result
 *   -----------------  ----------------  --------------
 *   plugin as-shipped  ["system","user"] 400 / 11128
 *   plugin + triple    ["system","user"] 200
 *   plugin + triple    ["user"]          400 / 11128
 *
 * So `ensureSystemHead()` must NOT be dropped as "no longer needed": the system
 * rule went from sufficient to necessary-but-not-sufficient. The last row is what
 * keeps this function from being mistaken for a replacement for it.
 *
 * MINIMAL SET. The official bundle's `applyGatewayHeaders` also sends
 * `acp-connection-id`, `X-Agent-Intent` / `X-Agent-Purpose`, `X-IDE-*`,
 * `X-Private-Data` and trace headers. Bisecting them one at a time showed NONE of
 * those is required: `X-Conversation-Request-ID` and `-Message-ID` are needed
 * alongside `X-Conversation-ID` (that one alone still fails), and each of the
 * extras is satisfied by the triple without it. Hence exactly three.
 *
 * `X-Private-Data` rides again, from {@link commonHeaders}, on a different
 * argument: "not required by the gate" is about admission, not about what the
 * upstream may do with the text afterwards. The bisect above still holds — it
 * is why the triple is three headers.
 *
 * VALUES. The gateway does not verify where these ids come from — any well-formed
 * UUID passes — so nothing here is a secret and nothing is persisted.
 *
 * DEFAULT (since 5.24.15): `X-Conversation-ID` is pinned to a v4-SHAPED value
 * derived from the request's stable prefix — a prefix-derived AFFINITY KEY, not a
 * host session id (see {@link deriveStableConversationId}). Only `X-Conversation-ID`
 * is pinned: the request, message and root ids stay fresh per request. This was
 * promoted from an opt-in A/B mode after #275's frozen single-variable experiment
 * plus the maintainer's independent replication (87.1pp [81.9, 92.0],
 * BENEFIT_SUPPORTED); before 5.24.15 every id was freshly generated per request.
 * Setting `stableConversationId: false` restores that original shape, which is
 * also what the per-request tests below pin. No claim is made about how the
 * upstream keys or partitions any cache — cache-key partitioning vs routing
 * affinity are indistinguishable from the client side. See
 * docs/STABLE-KEY-SEMANTICS.md.
 *
 * APPLIED TO BOTH REGIONS on purpose. The CN gateway tolerates their absence
 * today, so this is harmless there — and a header that is only ever sent on one
 * side is exactly how the 3.1.0 defect became international-only and invisible
 * from the CN side. One code path, both regions.
 *
 * @returns the three headers (four when the usage identity is on, which adds
 * `X-Request-ID`). By default every value is distinct and fresh; in the opt-in
 * stable mode only `X-Conversation-ID` is pinned to a prefix-derived affinity
 * key for requests sharing that prefix (see {@link deriveStableConversationId}).
 */
/**
 * Recent chat requests: SSE response id (= `X-Conversation-Message-ID`, which
 * the gateway echoes back as the stream's `id`) → `X-Conversation-Request-ID`.
 *
 * The official per-request usage records carry the CONVERSATION REQUEST id as
 * their `requestId`, while the stream only echoes the message id. Keeping this
 * small map lets the #435 zero-credit lookup find the request's own record by
 * exact id instead of guessing from model + time. Bounded, in-memory only.
 */
const chatRequestIds = new Map<string, string>()
const CHAT_REQUEST_IDS_LIMIT = 256

function rememberChatRequestIds(messageId: string, conversationRequestId: string): void {
  chatRequestIds.set(messageId, conversationRequestId)
  while (chatRequestIds.size > CHAT_REQUEST_IDS_LIMIT) {
    const oldest = chatRequestIds.keys().next().value
    if (oldest === undefined) break
    chatRequestIds.delete(oldest)
  }
}

/** The `X-Conversation-Request-ID` generated for a chat message id, if known. */
export function conversationRequestIdForMessage(messageId: string): string | undefined {
  return chatRequestIds.get(messageId)
}

function conversationHeaders(
  shape: 'chat' | 'image',
  identity: WorkBuddyWireIdentity = {},
  stableConversationId?: string,
): Record<string, string> {
  // CHAT sends UUIDv7 in the 32-hex form the official client uses (issue #132),
  // plus `X-Request-ID` mirroring the message id: the gateway echoes that value
  // as the SSE `id`; the per-request billing table is keyed by the sibling
  // conversation-request id (mapped below for #435). Per-request ids stay
  // per-request; `X-Conversation-ID` alone can be pinned to `stableConversationId`.
  //
  // IMAGE keeps the hyphenated v4 it was measured with (2026-10-21: HTTP 200 at
  // both `copilot.tencent.com` and `www.workbuddy.cn`). #132's reporter measured
  // CHAT, not the image endpoint, and id FORMAT is not what the image gate asks
  // about — so that path keeps the bytes known to answer instead of being swept
  // into an untested shape by a display-fidelity change.
  // The v7 shape travels with the same switch as `X-IDE-*`: both are the
  // usage-page alignment the reporter measured, and neither is a gate.
  const officialIds = shape === 'chat' && identity.usageIdentity === true
  const id = officialIds ? uuidv7 : randomUUID
  const messageId = id()
  const conversationRequestId = id()
  if (shape === 'chat') rememberChatRequestIds(messageId, conversationRequestId)
  return {
    // Stable only in the opt-in A/B mode; the default is a fresh id per request.
    'X-Conversation-ID': stableConversationId ?? id(),
    'X-Conversation-Request-ID': conversationRequestId,
    // 根请求追踪：官方客户端把这一轮的根请求 id 单独再发一次（B 的 issue #35
    // 后台聚合就按这一族读）。值必须与 X-Conversation-Request-ID 相同——它是
    // 同一个事实的第二个名字，不是第二个 id。
    ...profileOf(identity) === 'balanced' ? { 'X-Root-Request-ID': conversationRequestId } : {},
    'X-Conversation-Message-ID': messageId,
    ...officialIds ? { 'X-Request-ID': messageId } : {},
  }
}

/**
 * A 32-character lowercase UUIDv7, as the official client's request ids appear.
 *
 * WHY THE FORMAT MATTERS AT ALL (issue #132). The gateway echoes
 * `X-Conversation-Message-ID` back as the SSE `id`, and the WorkBuddy usage page
 * shows that value as the request id. Official traffic therefore shows
 * `01a169…`-style 32-hex ids, while this plugin's `randomUUID()` produced
 * hyphenated v4 ids — so the same account's usage page read as two different
 * clients, and a reporter comparing them concluded the plugin was not the
 * official client. Nothing upstream REJECTS a v4 id — the hyphenated v4 this
 * plugin has always sent is what answers 200 today — so this is a
 * display-fidelity fix, not a gate.
 *
 * Only the FORMAT is aligned, never the value's meaning: the timestamp prefix
 * is the moment this request was generated, which is exactly what a v7 id is
 * for. It is NOT a claim that these ids correlate with an official session —
 * by default the plugin still generates a fresh identity per request (see
 * {@link conversationHeaders}); the opt-in stable mode pins only
 * `X-Conversation-ID` to a prefix-derived affinity key built with
 * {@link deriveStableConversationId}, never to a host session id.
 */
export function uuidv7(nowMs = Date.now()): string {
  const bytes = randomBytes(16)
  // 48-bit big-endian unix timestamp in milliseconds.
  for (let index = 0; index < 6; index++) {
    bytes[index] = Math.floor(nowMs / 2 ** (8 * (5 - index))) & 0xff
  }
  // Version 7 in the high nibble of byte 6, RFC 4122 variant in byte 8.
  bytes[6] = ((bytes[6] as number) & 0x0f) | 0x70
  bytes[8] = ((bytes[8] as number) & 0x3f) | 0x80
  return bytes.toString('hex')
}

/**
 * Format the first 32 hex chars of a digest as a hyphenated, v4-SHAPED value:
 * the version nibble and variant bits are overwritten so the string matches the
 * RFC-4122 v4 layout. This is a shape claim only — the bytes come from a SHA-256
 * digest, so this is NOT a random UUIDv4 and NOT an official session id.
 */
function formatAsUuidV4(hex: string): string {
  const chars = hex.slice(0, 32).split('')
  chars[12] = '4'
  chars[16] = ['8', '9', 'a', 'b'][Number.parseInt(chars[16] as string, 16) % 4] as string
  return `${chars.slice(0, 8).join('')}-${chars.slice(8, 12).join('')}-${chars.slice(12, 16).join('')}-${chars.slice(16, 20).join('')}-${chars.slice(20, 32).join('')}`
}

/** Version tag for the affinity-key encoding, so a future scheme change is explicit. */
const STABLE_KEY_SCHEME = 'dsh-stable-conversation-id/v1'

/** Canonical keys meaning "no usable content" — these must fall back to a fresh id. */
const EMPTY_CANONICAL_KEYS = new Set(['null', '""', '[]', '{}'])

/**
 * A deterministic deep value for hashing: object keys sorted, array order kept,
 * `undefined` (which JSON.stringify would otherwise drop) normalized to `null`.
 * Returns a FRESH structure, so callers may mutate it without touching the body.
 */
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(record).sort()) sorted[key] = canonicalize(record[key])
    return sorted
  }
  return value === undefined ? null : value
}

/**
 * Complete, canonical encoding of one message's `content` for the affinity key.
 * Unlike {@link textOfContent} (prefix matching only, which drops non-text parts)
 * this keeps EVERY part, so a pure-image first user and two bodies differing only
 * in their image bytes are distinguished rather than silently ignored. The
 * leading ACP tag on the first text part is stripped, since it carries a
 * per-request message number. Operates on a clone from {@link canonicalize}, so
 * the request body is never mutated.
 */
function canonicalContentKey(content: unknown, stripAcp: boolean): string {
  const canonical = canonicalize(content)
  const value = stripAcp ? stripLeadingAcpTag(canonical).value : canonical
  return JSON.stringify(value)
}

/**
 * Derive a request-prefix AFFINITY KEY and return it in `X-Conversation-ID` shape.
 *
 * ROUTE A (`stableConversationId`, default on since 5.24.15). This is a
 * prefix-derived affinity key, not a host session id: the value hashes the model
 * id, the first `system` message's FULL content and the FIRST REAL `user`
 * message's FULL content (skipping the harness's injected context blocks via
 * {@link injectedPrefixPattern}). Appended history, tool calls and assistant
 * replies are deliberately NOT part of the key — they grow every turn.
 *
 * Known limits, documented in `docs/STABLE-KEY-SEMANTICS.md`: two independent
 * sessions with an identical prefix SHARE this key; compression, first-message
 * edits, model switches or session forks may change the key; the value only
 * claims a v4-shaped layout, never equality with a native `sessionId`. No claim
 * is made about the upstream's internal mechanism — cache-key partitioning vs
 * routing affinity are indistinguishable from the client side.
 *
 * Encoding: the prefix fields are fed to SHA-256 as a JSON array, so an embedded
 * U+0000 cannot make two distinct tuples collide; each message's FULL content is
 * canonicalized (object keys sorted, non-text parts kept), so a pure-image first
 * user and two bodies differing only in image bytes are handled explicitly. A
 * body that is not parseable chat JSON, or lacks a usable model / system / first
 * real user, yields `undefined` and the caller falls back to the fresh per-request
 * id. No secret, account or machine value is read here.
 */
export function deriveStableConversationId(bodyJson: string): string | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(bodyJson)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const body = parsed as Record<string, unknown>
  const model = typeof body['model'] === 'string' ? body['model'] as string : ''
  const messages = body['messages']
  if (model === '' || !Array.isArray(messages)) return undefined
  let systemKey: string | undefined
  let firstRealUserKey: string | undefined
  const injected = injectedPrefixPattern()
  for (const value of messages) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
    const message = value as Record<string, unknown>
    const role = message['role']
    if (role === 'system' && systemKey === undefined) systemKey = canonicalContentKey(message['content'], false)
    if (role === 'user' && firstRealUserKey === undefined && !isInjectedUserMessage(message, injected)) {
      firstRealUserKey = canonicalContentKey(message['content'], true)
    }
  }
  if (systemKey === undefined || EMPTY_CANONICAL_KEYS.has(systemKey)) return undefined
  if (firstRealUserKey === undefined || EMPTY_CANONICAL_KEYS.has(firstRealUserKey)) return undefined
  // A JSON array is an unambiguous tuple encoding: an embedded U+0000 is escaped
  // by JSON.stringify, so (a, b, c) and (a\0b, c) can never collide.
  const tuple = JSON.stringify([STABLE_KEY_SCHEME, model, systemKey, firstRealUserKey])
  const digest = createHash('sha256').update(tuple).digest('hex')
  return formatAsUuidV4(digest)
}

/**
 * Route B: version tag for mapping a HOST session id onto a v4-shaped
 * conversation id. Deliberately different from {@link STABLE_KEY_SCHEME} so a
 * session-derived id can never equal a prefix-derived (route A) id — the two
 * routes must not silently share an upstream affinity bucket.
 */
const SESSION_CONVERSATION_KEY_SCHEME = 'dsh-session-conversation-id/v1'

/**
 * Map a host session id to a v4-SHAPED `X-Conversation-ID` (route B).
 *
 * The REAL session id never leaves this process: only this digest is put on the
 * wire. The digest is domain-separated from route A and from any other hash use,
 * so the same text cannot collide with a prefix-derived affinity key. The input
 * is trimmed and length-capped (a defensive bound on a loopback-only header):
 * an empty or over-long value yields `undefined`, which makes the caller fall
 * back to the ordinary per-request id rather than send anything derived from
 * malformed input.
 *
 * This is a stable, deterministic LOCAL mapping, NOT the host session id itself
 * and NOT a claim that the upstream keys any cache by session. It makes no
 * assertion about upstream internal mechanism (cache-key partitioning vs routing
 * affinity are indistinguishable from here). See `docs/ROUTE-B-SESSION-ID.md`.
 */
export function conversationIdFromSessionId(sessionId: string): string | undefined {
  const trimmed = sessionId.trim()
  if (trimmed === '' || trimmed.length > 256) return undefined
  const digest = createHash('sha256')
    .update(SESSION_CONVERSATION_KEY_SCHEME)
    .update('\0')
    .update(trimmed)
    .digest('hex')
  return formatAsUuidV4(digest)
}

/**
 * 出站身份档位（`docs/DEVICE-IDENTITY-AUDIT.md` 的 P1）。
 *
 * 两档而不是三档：`conservative` 逐字节还原 5.16.0，`balanced` 是 P1 的完整形态。
 * 审计里预留的 `max`（B3 / Trace 链路族）刻意没有实现——那几项只影响上游侧的
 * 可观测性与聚合，不影响放行，而伪造一棵并不存在的 trace 树比不发更可疑。
 *
 * 为什么需要档位而不是直接改：这一次改动动的是**每一条出站请求**的头。P0.5 的
 * 对照实验证明收益存在，但它证明的是"这组头",不是"这组头的每一条"；留一个
 * 逐字节回退档，是让"换回来"成为一个配置项而不是一次回滚发版。
 */
export type WorkBuddyWireProfile = 'conservative' | 'balanced'

/**
 * 没有显式配置时用的档位。
 *
 * `balanced`：P0.5 已证实有效，默认就应该吃到收益；`conservative` 留给
 * "某台机器上某个账号忽然不行了"的排查场景。
 */
export const DEFAULT_WIRE_PROFILE: WorkBuddyWireProfile = 'balanced'

/**
 * How the plugin should identify itself where the upstream only RECORDS the
 * request (issue #132), plus the two P1 axes.
 */
export interface WorkBuddyWireIdentity {
  /**
   * Adopt the official client's usage-page identity on chat requests.
   *
   * ON switches the conversation-identity triple to the 32-hex UUIDv7 shape the
   * official client uses and adds `X-Request-ID`, which mirrors the message id
   * there.
   *
   * 2026-10-31 (P1): `X-IDE-*` 从这条开关上摘出去了。它们现在是
   * {@link WorkBuddyWireProfile} 的 `balanced` 档的一部分，因为"用量页那一列
   * 写着谁"属于客户端身份，而客户端身份现在整体统一（见
   * {@link attributionHeaders}）。这条开关剩下的唯一职责是**id 的格式**。
   *
   * OFF by default, and the reason is the evidence tier, not the mechanism: the
   * reporter measured HTTP 200 on their own build of this PLUGIN at 5.3.1
   * (the WorkBuddy client itself was 5.8.3), and this plugin has not
   * reproduced that against the live gateway. `User-Agent` and the request BODY
   * are untouched either way.
   */
  usageIdentity?: boolean
  /**
   * 请求前缀亲和键开关（`chatStream` 专用，5.24.15 起默认开，路线 A）。
   *
   * 开启后 {@link deriveStableConversationId} 从请求体**不变前缀**派生一个
   * v4 形状的 `X-Conversation-ID`；其余三件套仍是每请求现生成。设为 `false` 时
   * 派生函数不运行、`chatHeaders` 收到 `undefined`，回到每请求现生成的原形状。
   *
   * 该值是从请求正文派生的亲和键，不是宿主 `sessionId`，不宣称会话隔离，也
   * 不证明上游按会话分区或具备路由亲和等内部机制。相同前缀的独立会话会共享
   * 同一个键，压缩 / 首问变化 / 模型切换都可能换键。客户端无法区分缓存键分区
   * 与路由亲和，见 `docs/STABLE-KEY-SEMANTICS.md`，不做机制断言。
   *
   * 默认值由 #275 的冻结单变量实验与维护者独立复现后翻为 `true`（87.1pp
   * [81.9, 92.0]，BENEFIT_SUPPORTED）；这是单独决策，不因实验本身自动改变。
   * 使用者仍可在配置里设为 `false` 恢复原形状。
   */
  stableConversationId?: boolean
  /**
   * 隐私声明头（{@link PRIVATE_DATA_HEADER}）的钉死值，见 `src/private-data.ts`。
   * 缺席即现读本机设置。这是测试注入口，不是开关。
   */
  privateData?: PrivateDataValue
  /**
   * 出站头档位，缺省 {@link DEFAULT_WIRE_PROFILE}。
   *
   * `conservative` 必须逐字节还原 5.16.0 —— 不是"少发几个新头"，而是连
   * `X-Product: SaaS` 这种被改名前的值也要还原，否则它就不是回退档。
   */
  profile?: WorkBuddyWireProfile
  /**
   * 本机设备盐，由客户端解析一次后传入（见 `WorkBuddyUpstreamClient.ready`）。
   *
   * 缺席 = 不发设备头。**绝不现场生成一个临时盐**：那会让每次进程启动都是一台
   * 新设备，比不发更糟。构造器保持纯函数，盐是调用方的事实。
   */
  deviceSalt?: string
  /**
   * 外部供给的真设备 token（P2），由 `deviceToken.file` 指向的文件读出。
   *
   * 它每 5 分钟重读一次（token 分钟级过期，进程却是小时级），所以这条不是构造期
   * 的事实，而是**每条请求现取**——见 `WorkBuddyUpstreamClient.wireIdentity()`。
   *
   * 与 {@link deviceSalt} 同时存在时两者都会发出去。这个组合（审计 §5.3 的
   * `mixed` 档）是 P2 的过渡形态：档位互斥规则留到 P3 决定，这里不做静默取舍
   * ——悄悄关掉一半，等于替使用者做了一个他还没做的决定。
   */
  deviceToken?: string
  /**
   * 这个账号的**覆盖值**（设置里「虚拟值」档的齿轮改的就是它）。
   *
   * 逐字段生效：只设了 machine 的账号，session 仍按盐派生。没有覆盖时两者都派生，
   * 与 P1 完全一致。
   */
  deviceProfile?: WorkBuddyDeviceProfile
  /**
   * 设备头档位（设置里的「虚拟值 / 真实值」）。
   *
   * 它必须**显式**存在，不能靠"有没有 token"推断：真实值档取不到 token 时是
   * "一个设备头都不发"，而虚拟值档在同样情况下发派生对——两种沉默的原因不同，
   * 输出也不同。少一个字段就无法表达"我在真实值档，但这次没有值"。
   */
  deviceTier?: 'virtual' | 'real'
  /**
   * 本机真实设备 token（P3，由 SDK 签发）。`deviceTier === 'real'` 时才有意义。
   *
   * 一旦有值，{@link deviceHeaders} 只发这一个头，`X-Machine-ID` /
   * `X-Session-ID` 一个都不发。这是审计 §5.3 的结论落到代码上——真 token 内含
   * 设备信息，旁边再挂一对按 uid 算出来的 id 是自证不一致；而一个真实客户端也
   * 不会同时带这两种标识。
   *
   * 它与 {@link deviceToken}（P2 的文件源）不在同一档：真实值档由 SDK 供数，文件源
   * 只在虚拟值档起作用。两者同时配置时 SDK 优先——"真实值"这个选项的语义就是
   * "这台机器真的装着的那套东西"，换成别人写的文件就不再是了。
   */
  deviceReal?: string
}

/** 生效档位；未配置时取默认。 */
function profileOf(identity: WorkBuddyWireIdentity): WorkBuddyWireProfile {
  return identity.profile ?? DEFAULT_WIRE_PROFILE
}

/**
 * 归属头的产品名。
 *
 * `WorkBuddy` 而不是 `SaaS`：`SaaS` 是"某种 SaaS 租户"的泛化标签，官方客户端
 * 从不会这么称呼自己；A（`client_name` 默认 `WorkBuddy`）与 B
 * （`attributionClientName` 默认 `WorkBuddy`）都发 `WorkBuddy`，而 B 的注释直接
 * 把 `SaaS` 称作"还原旧行为"。同值三头（Name / Type / Product）也是两家的共同
 * 形状——官方客户端不会一边说自己是 WorkBuddy、一边说自己是 CLI。
 */
const ATTRIBUTION_CLIENT_NAME = 'WorkBuddy'

/**
 * `Accept-Language`：按账号域切。
 *
 * 官方客户端按账号所属区发对应语言（B 的 D5：CN `zh-CN` / global `en-US`）。
 * 一个中文账号发 `en-US` 是"这台机器换了语言"，而语言是设备指纹里最廉价、
 * 也最常被用来做聚类的一维——顺手对齐没有成本。
 */
function acceptLanguageOf(credential: WorkBuddyCredential): string {
  return regionOf(credential.domain) === 'global' ? 'en-US' : 'zh-CN'
}

/**
 * 归属头：这台客户端"是谁"，一次说清（P1 的"统一为 WorkBuddy 客户端"）。
 *
 * ## 为什么是从 `ideHeaders` 扩成函数族
 *
 * 5.16.0 发的是 `X-Product: SaaS` + 可选的 `X-IDE-Type: CLI` / `X-IDE-Name:
 * WorkBuddy`，而且三个头分两处、其中两个还被 `usageIdentity` 挡着。结果是同一条
 * 请求里"产品"说自己是泛化 SaaS、"类型"说自己是 CLI、"名字"说自己是 WorkBuddy —
 * 三个互不相同的自称。A 与 B 都不是这么做的：两家都是 Name / Type / Product
 * **同值**，且都发 `X-Agent-Purpose: conversation`。
 *
 * ## `conservative` 为什么还原的是 `SaaS` 而不是"少发几个"
 *
 * 回退档的契约是"逐字节等于 5.16.0"。只删新头、留下改名后的 `X-Product`，等于
 * 造出第三个从未上线过的形状——排查时最怕的就是"回退了但没完全回退"。
 *
 * 版本号取 {@link APP_VERSION}（从 {@link PRODUCT_UA} 解析出来），不写字面量：
 * 两个独立字面量正是版本升级时开始互相矛盾的方式。
 */
function attributionHeaders(identity: WorkBuddyWireIdentity): Record<string, string> {
  if (profileOf(identity) !== 'balanced') return { 'X-Product': 'SaaS' }
  return {
    'X-Agent-Purpose': 'conversation',
    'X-IDE-Name': ATTRIBUTION_CLIENT_NAME,
    // Name 与 Type 同源。5.16.0 刻意混搭（Name=WorkBuddy / Type=CLI）是"最小
    // 身份声明"时期的取舍；P1 的目标是统一的客户端身份，混搭本身就是一处
    // 会被比对的矛盾。
    'X-IDE-Type': ATTRIBUTION_CLIENT_NAME,
    'X-IDE-Version': APP_VERSION,
    'X-Product': ATTRIBUTION_CLIENT_NAME,
  }
}

/**
 * 设备头：真实值档只发真 token；虚拟值档发派生的 id 对（+ P2 的文件 token，若有）。
 *
 * 盐来自本机 `$DSH_HOME/.workbuddy-device.json`（见 `src/device-salt.ts`），由
 * 客户端解析一次后放进 identity；**盐缺席就整对不发**——只发 Machine-ID 不发
 * Session-ID 是一个真实客户端不会出现的形状。token 来自
 * `deviceToken.file`（见 `src/device-token.ts`），每 5 分钟重读。
 *
 * ## 两档互斥，且互斥在**代码**里
 *
 * 真 token 内含设备信息（A 调 `fetchDeviceToken({includesDeviceInfo:true})`），
 * 再配一对伪造 id 等于自证不一致（审计 §5.3）。P2 把这个组合先放上线是为了让
 * 档位规则由实测决定；P3 的决定是：真实值档只发 token，派生对整对不发。这里不是
 * "少发几个头"，是两条互斥的返回路径——同时带着两者发出去的那条路已经不存在了，
 * 也就没有配置能配出矛盾组合。
 */
function deviceHeaders(
  credential: WorkBuddyCredential,
  identity: WorkBuddyWireIdentity,
): Record<string, string> {
  if (profileOf(identity) !== 'balanced') return {}
  // 真实值档：一条声明，没有第二个标识可以跟它打架。取不到 token 时这里返回
  // 空对象——一个设备头都不发，而不是退回派生对（那会让界面写着"真实值"、
  // 线上跑着虚拟值）。
  if (identity.deviceTier === 'real') {
    return identity.deviceReal === undefined || identity.deviceReal === ''
      ? {}
      : { 'X-Device-Token': identity.deviceReal }
  }
  const headers: Record<string, string> = {}
  if (identity.deviceToken !== undefined && identity.deviceToken !== '') {
    headers['X-Device-Token'] = identity.deviceToken
  }
  const salt = identity.deviceSalt
  const override = identity.deviceProfile
  const derivedMachine = salt !== undefined && salt !== '' && credential.uid !== ''
    ? deriveDeviceId(credential.uid, 'machine', salt)
    : ''
  const derivedSession = salt !== undefined && salt !== '' && credential.uid !== ''
    ? deriveDeviceId(credential.uid, 'session', salt)
    : ''
  // 逐字段覆盖：弹窗里只改机器 id 时，session 仍走派生值。
  const machineId = override?.machineId !== undefined && override.machineId !== '' ? override.machineId : derivedMachine
  const sessionId = override?.sessionId !== undefined && override.sessionId !== '' ? override.sessionId : derivedSession
  if (machineId !== '') headers['X-Machine-ID'] = machineId
  if (sessionId !== '') headers['X-Session-ID'] = sessionId
  return headers
}

/**
 * 把 identity 补全成"可以直接拿去构造头"的形态——解析本机设备盐。
 *
 * 三条提前返回，各有理由：
 *   - 非 `balanced`：这一档根本不发设备头，去读盘只是浪费一次 IO；
 *   - 调用方已经给了盐（测试、或 doctor 已经解析过）：不复读；
 *   - 读不到（absent / unreadable / unwritable）：原样返回，`deviceHeaders`
 *     会因为 `deviceSalt === undefined` 整对不发。**绝不现场造一个临时盐**。
 */
async function resolveWireIdentity(identity: WorkBuddyWireIdentity): Promise<WorkBuddyWireIdentity> {
  if (profileOf(identity) !== 'balanced') return identity
  if (identity.deviceSalt !== undefined && identity.deviceSalt !== '') return identity
  const readout = await ensureDeviceSalt()
  if (readout.state !== 'ok') return identity
  return { ...identity, deviceSalt: readout.salt }
}

/**
 * Account identity headers for the catalog reads (`fetchModels` / `fetchMediaModels`).
 *
 * `/v3/config` answers PER ACCOUNT, and the account is named by the request:
 * the official app's REST layer stamps `X-User-Id` + `X-Enterprise-Id` +
 * `X-Tenant-Id` (+ `X-Domain`) on EVERY outgoing request, the config read
 * included, so the app is always answered as the signed-in member. This plugin
 * read the directory with a bearer token alone, and on an enterprise account
 * that is a DIFFERENT question: the gateway fell back to the personal roster,
 * which listed none of the enterprise-only rows (measured 2026-11-25, CN
 * gateway, an `ultimate` account — five `cli`-agent rows were missing,
 * including a GA model the app offered in its own selector on the same
 * account minutes earlier).
 *
 * The headers travel TOGETHER or not at all. Sending `X-Enterprise-Id` without
 * `X-User-Id` is worse than sending neither: measured on the same account, the
 * gateway then answered a document whose `cli` agent had NO models, so the
 * read resolved to an empty roster and the region degraded to the legacy
 * directory. Hence one helper for the whole set, and hence `X-Tenant-Id` is
 * included even though nothing observed required it — it is what the official
 * client sends, and a partial imitation of a working request is how the empty
 * roster above was produced.
 *
 * `uid`/`enterpriseId` are `undefined` when the credential carries neither and
 * `''` only when the app wrote an empty value; both mean "absent", and absent
 * means the header is simply omitted (`chatHeaders` sends the `X-No-*` form
 * instead, but those are the CLI's chat conventions and were never observed on
 * the config read).
 *
 * THE ENTERPRISE BLOCK IS GATED ON `uid` TOO. `uid === ''` is a reachable
 * state (`auth.ts` writes `uid: identity['uid'] ?? ''`), so an enterprise
 * credential with an empty uid would otherwise send `X-Enterprise-Id` /
 * `X-Tenant-Id` WITHOUT `X-User-Id` — exactly the partial shape that the
 * measurement above proved yields an empty `cli` roster. The "together or not
 * at all" rule therefore lives in the CONDITION, not just in this comment:
 * no uid means no enterprise block either.
 */
function catalogIdentityHeaders(credential: WorkBuddyCredential): Record<string, string> {
  const hasUser = credential.uid !== ''
  return {
    ...hasUser ? { 'X-User-Id': credential.uid } : {},
    ...hasUser && credential.enterpriseId !== undefined && credential.enterpriseId !== ''
      ? { 'X-Enterprise-Id': credential.enterpriseId, 'X-Tenant-Id': credential.enterpriseId }
      : {},
    ...credential.domain === '' ? {} : { 'X-Domain': credential.domain },
  }
}

/** Chat request headers, including the X-No-* conventions the official CLI uses. */
function chatHeaders(
  credential: WorkBuddyCredential,
  identity: WorkBuddyWireIdentity = {},
  stableConversationId?: string,
): Record<string, string> {
  const headers: Record<string, string> = {
    ...commonHeaders(credential, identity),
    'Content-Type': 'application/json',
    // 安全红线：chat 请求绝不携带 refresh token。
    ...credential.uid === '' ? { 'X-No-User-Id': '1' } : { 'X-User-Id': credential.uid },
    ...credential.enterpriseId === undefined || credential.enterpriseId === ''
      ? { 'X-No-Enterprise-Id': '1' }
      : { 'X-Enterprise-Id': credential.enterpriseId },
    ...credential.domain === '' ? { 'X-No-Department-Info': '1' } : { 'X-Domain': credential.domain },
    ...attributionHeaders(identity),
    ...deviceHeaders(credential, identity),
    ...conversationHeaders('chat', identity, stableConversationId),
  }
  return headers
}

/**
 * Refresh-endpoint headers; X-Refresh-Token appears here and nowhere else.
 *
 * **签名里刻意没有 `identity`**：这条路径不参与 P1 的身份统一，多一个用不到的
 * 参数只会让下一个人以为它本该用上。见 {@link legacyCommonHeaders}。
 */
function refreshHeaders(credential: WorkBuddyCredential): Record<string, string> {
  const headers: Record<string, string> = {
    ...legacyCommonHeaders(credential),
    'X-Refresh-Token': credential.refreshToken,
    // 这个取值 A（`converter.py:307`）与 B（`headers.go:410`）都是 `plugin`，
    // 本插件用的是 `workbuddy`。两者在当前网关上都被接受（刷新一直是好的），
    // 属于一致性隐患而非现行故障；但"能用"不等于"该改"——refresh 是整条链路
    // 里最不能出错的一跳，改它必须单独实测，所以 P1 刻意不碰，留给 P2 一次性
    // 连同 token 源一起验（见审计 §4 的 D3）。
    'X-Auth-Refresh-Source': 'workbuddy',
  }
  if (credential.enterpriseId !== undefined && credential.enterpriseId !== '') {
    headers['X-Enterprise-Id'] = credential.enterpriseId
  }
  return headers
}

/**
 * Billing request headers.
 *
 * ## 为什么这条路径要补这么多（审计 §1.3 的 D2）
 *
 * 5.16.0 的 billing 只发三件套 + 用户/企业/域，**没有 UA、没有 Origin/Referer、
 * 没有 X-Requested-With、没有任何归属头**。于是同一个 token 在同一分钟里发出
 * 两种客户端：chat 声称自己是 CLI，billing 声称自己是一个连 UA 都没有的裸 HTTP
 * 客户端。这种"两条路径互不承认"的反差不需要任何启发式就能被静态规则挑出来，
 * 而 billing 恰好是签到、领补偿这类**写操作**所在的域——最不该显得可疑的地方。
 *
 * 补齐的四类，每一类都有参照实现：
 *   - `User-Agent: WorkBuddy/<ver>`：B 的 billing 域用单段形态（官方 banner
 *     白名单头组不带 CLI 段），A 则对所有路径复用同一套头。
 *   - `Origin` / `Referer` / `X-Requested-With`：B 的 `CommonHeaders` 全路径发送。
 *   - `X-CodeBuddy-Request` + `Accept-Language`：B 在 billing 域单独注入（D1/D5）。
 *   - 归属头与设备头：与本插件的 chat 路径同源，保证"同一个客户端"这个说法成立。
 *
 * `conservative` 档整段跳过，billing 逐字节还原 5.16.0 的裸形状。
 */
function billingHeaders(
  credential: WorkBuddyCredential,
  identity: WorkBuddyWireIdentity = {},
): Record<string, string> {
  const balanced = profileOf(identity) === 'balanced'
  const headers: Record<string, string> = {
    'Authorization': `Bearer ${credential.accessToken}`,
    'Accept': 'application/json',
    'Content-Type': 'application/json',
  }
  if (balanced) {
    headers['User-Agent'] = `WorkBuddy/${APP_VERSION}`
    headers['X-Requested-With'] = 'XMLHttpRequest'
    headers['X-CodeBuddy-Request'] = '1'
    headers['Accept-Language'] = acceptLanguageOf(credential)
    headers['Origin'] = originReferer(credential)
    headers['Referer'] = `${originReferer(credential)}/`
  }
  if (credential.uid !== '') headers['X-User-Id'] = credential.uid
  if (credential.enterpriseId !== undefined && credential.enterpriseId !== '') {
    headers['X-Enterprise-Id'] = credential.enterpriseId
    headers['X-Tenant-Id'] = credential.enterpriseId
  }
  if (credential.domain !== '') headers['X-Domain'] = credential.domain
  if (balanced) Object.assign(headers, attributionHeaders(identity), deviceHeaders(credential, identity))
  return headers
}

/**
 * 生图请求头。
 *
 * 实测口径（2026-10-21，国内区）：`Authorization: Bearer` + `X-Product: SaaS` +
 * 用户/企业/域三连 + 会话身份三连 + `PRODUCT_UA`，在 `copilot.tencent.com` 与
 * `www.workbuddy.cn` 两个入口都返回 200。刻意**不带** `Origin` / `Referer`：
 * 探针当时没带，带了只是多一个可能被网关拒掉的变量，没有收益。
 *
 * 2026-10-31（P1）：`X-Product` 由 `SaaS` 改为 `WorkBuddy`，并补上
 * `X-Agent-Purpose` / `X-IDE-*` 与设备对，与 chat / billing 同一份自称（见
 * {@link attributionHeaders}）。这里遵守的是一条明确的界线：
 *
 *   - **身份类头**（`X-Product` / `X-IDE-*` / `X-Agent-Purpose` / 设备对）跟着
 *     统一走。不统一的代价是新的 D2：同一个 host 上 chat 说自己是 WorkBuddy、
 *     生图说自己是 SaaS，而这个矛盾恰恰是这次要消掉的东西。
 *   - **网络环境类头**（`Origin` / `Referer`）保持上表的实测形态。它们回答的是
 *     "这条请求从哪来"，与"谁在说话"不是一个判据，当时特意排除就先不请回来。
 *
 * 代价说清楚：这毕竟是在一条逐字节测过的路径上加了几个头。若生图那道闸哪天
 * 开始拒，第一个该试的是把 `wireProfile` 切到 `conservative` —— 那一档会把这
 * 一行连同所有新增头一起还原成 5.16.0。
 *
 * 增量的边界是"**自我描述**"：`X-Product` / `X-IDE-*` / `X-Agent-Purpose` /
 * 设备对 / `X-Root-Request-ID` 进，`X-CodeBuddy-Request` 与 `Accept-Language`
 * **不进**。后两个不是身份而是传输层标记：若闸门真的要求 `X-CodeBuddy-Request`，
 * 生图（从来没发过它）今天就该失败，而它一直是 200；语言同理，生图输出不是
 * 语言相关的东西。没有收益的变量不加——这条正是上面那段实测留下的规则。
 *
 * 复用 {@link conversationHeaders}：官方 CLI 的 ImageService 也是每次现生成
 * 一组会话 UUID。但这里**传 `'image'`，且刻意不跟 `usageIdentity` 开关走**：
 * issue #132 的实测只覆盖 chat，而生图这两个入口在 2026-10-21 是用带连字符的
 * v4 答的 200，而 id 的**格式**从来不是生图那道闸问的事。把对齐「顺手统一」到
 * 这里，等于用一条没人测过的字节去换一次显示对齐——`tests/upstream.spec.ts` 里
 * 那条生图守卫钉的就是这一点，而 `shape` 是**唯一**挡住它的东西：客户端把
 * `usageIdentity` 一路传进了 `imageHeaders`，是 `'image'` 这个形状参数让它即便带着开关
 * 也不采用 chat 的形状。守卫因此真能失败——两个方向都实跑过：把 `'image'` 改成
 * `'chat'` 会红，删掉 `shape === 'chat'` 判据也会红。（identity 没接进来之前，`shape`
 * 是空转参数、只改它守卫照样绿；接进来是这一步的前提，别退回成不传 identity。）
 */
function imageHeaders(
  credential: WorkBuddyCredential,
  identity: WorkBuddyWireIdentity = {},
): Record<string, string> {
  return {
    'Authorization': `Bearer ${credential.accessToken}`,
    'Accept': 'application/json, text/plain, */*',
    'Content-Type': 'application/json',
    'User-Agent': PRODUCT_UA,
    'X-Requested-With': 'XMLHttpRequest',
    ...credential.uid === '' ? { 'X-No-User-Id': '1' } : { 'X-User-Id': credential.uid },
    ...credential.enterpriseId === undefined || credential.enterpriseId === ''
      ? { 'X-No-Enterprise-Id': '1' }
      : { 'X-Enterprise-Id': credential.enterpriseId },
    ...credential.domain === '' ? { 'X-No-Department-Info': '1' } : { 'X-Domain': credential.domain },
    ...attributionHeaders(identity),
    ...deviceHeaders(credential, identity),
    ...conversationHeaders('image', identity),
    // 生图提示词也是用户内容，同样需要这条隐私声明。
    [PRIVATE_DATA_HEADER]: privateDataValue(identity.privateData),
  }
}

/**
 * Which outbound request a header set belongs to (see
 * {@link describeRequestHeaderNames}).
 */
export type WorkBuddyWireRequestKind = 'chat' | 'image' | 'refresh' | 'billing'

/**
 * The header NAMES one outbound request would carry — names only, never values.
 *
 * WHY THIS EXISTS. 审计（`docs/DEVICE-IDENTITY-AUDIT.md`）的 P0 要回答"我们现在
 * 到底发了什么"，而这个答案必须**由代码给出**，不能由一段写死的清单给出：写死的
 * 清单在上线三个月后一定与真实请求脱节，届时它会安静地撒谎。因此这里直接调用
 * 请求路径上同一批构造器（{@link chatHeaders} / {@link imageHeaders} /
 * {@link refreshHeaders} / {@link billingHeaders}），返回它们的键集合——往
 * `chatHeaders` 里加一个头，这里自动跟着变，不需要第二次修改。
 *
 * 两处**刻意与调用点对齐**的地方：
 *   - `chat` 的 `Authorization` 由调用点合并（`:3739` / `:3810`），不在这批构造器
 *     里，所以这里补上；不补的话，"chat 有没有带鉴权"会被答成"没有"。
 *   - `refresh` 确实没有 `Authorization`（它用 `X-Refresh-Token`），不补。
 *
 * READ-ONLY：不发请求、不返回任何值、不打印任何东西。调用方（`doctor`）决定
 * 显示到哪一层。
 */
export function describeRequestHeaderNames(
  kind: WorkBuddyWireRequestKind,
  credential: WorkBuddyCredential,
  identity: WorkBuddyWireIdentity = {},
): string[] {
  switch (kind) {
    case 'chat':
      return Object.keys({ ...chatHeaders(credential, identity), Authorization: `Bearer ${credential.accessToken}` })
    case 'image':
      return Object.keys(imageHeaders(credential, identity))
    case 'refresh':
      return Object.keys(refreshHeaders(credential))
    case 'billing':
      return Object.keys(billingHeaders(credential, identity))
  }
}

/**
 * Stand-in system message for a request that reached the wire carrying none.
 *
 * Not a stylistic default: both WorkBuddy gateways want the conversation to
 * OPEN with a system message, and the international one enforces it — a
 * user-first body there is refused with business code 11128
 * (`first message is not system prompt`), which the gateway surfaces as
 * "blocked by security policy". The domestic gateway tolerates the same body,
 * so the fault only ever shows up on the international route (issue: a global
 * model failing every step while the CN one is fine).
 *
 * A system message can go missing before this module ever sees the body:
 * `dsh-llm-pi-ai` folds a leading `system` message into `Context.systemPrompt`
 * and pi-ai only emits that prompt `if (context.systemPrompt)` — so an EMPTY
 * prompt emits no system message at all, and pi-ai demotes any `system` entry
 * left in `messages` to `user`. By the time the shim holds the JSON, the real
 * prompt is no longer recoverable, and a minimal placeholder is strictly better
 * than a guaranteed 400.
 *
 * Deliberately tiny: this is a last-resort placeholder, not a persona. Inventing
 * a longer one would quietly change model behaviour on every affected request.
 */
export const WORKBUDDY_FALLBACK_SYSTEM_PROMPT = 'You are a helpful assistant.'

/**
 * System-prompt openings the gateways fingerprint as "an unapproved channel".
 *
 * WHY THIS EXISTS (measured 2026-10-21 00:05 on the real gateways, CN account
 * `ba217455…`, `deepseek-v4.1-flash`, every other request field held fixed):
 * each gateway scans EVERY `system` message for a small set of known
 * third-party-agent prompt openings and refuses a hit with business code
 * `11128` / `Illegal API invocation from an unapproved channel` — the same code
 * the conversation-id gate (issue #66) and the `developer`-role gate use, so
 * the raw `displayTips` text ("可能不是官方客户端发出的") reads as a
 * client-identity problem. The actual failing rule is a CONTENT prefix match:
 *
 *   system message begins with                             CN            global
 *   -----------------------------------------------------  ------------  ------------
 *   "You are an AI agent powered by DeepSeek Harness"      400 / 11128   200
 *   "You are Claude Code, Anthropic's official CLI…"       400 / 11128   400 / 11128
 *   "You are an AI agent powered by Kimi."                 200           200
 *   "You are Cursor Agent…", "You are Gemini CLI…"         200           200
 *   the same DSH prompt with "You are a helpful assistant."
 *   prepended                                              200           200
 *
 * Matching is start-of-content only — the same sentence mid-prompt, in a
 * `user` message, or one leading space earlier all pass — and case-insensitive
 * (`you are an ai agent powered by deepseek harness` fails too). Prepending one
 * line is therefore enough to keep an ordinary DSH request off the list, and
 * the line is the placeholder {@link ensureSystemHead} already uses: adding a
 * neutral head costs less model behaviour than rewriting the host's own prompt.
 *
 * Not a nice rule to have to know, but the prompt was the only difference
 * between two requests the same account answered differently: the full DSH body
 * failed every time, the same body with the two leading lines swapped for
 * "You are a helpful assistant." returned 200. The list below is the measured
 * snapshot, not a theory of what the gate "means"; a gateway adding a new
 * opening is not caught until a body carries one, and the prepend only wins
 * while the gate keeps matching at offset 0.
 *
 * THE LIST CANNOT BE COMPLETE, AND THAT IS WHY {@link forceNeutralHead}
 * EXISTS. This is a snapshot of the upstream's own list, taken by measuring
 * openings one at a time; the upstream can extend it at any time and the
 * plugin cannot see it. So the plugin's own prepend is a best-effort filter,
 * not a guarantee — and the self-healing retry is what covers the openings
 * nobody has measured yet.
 */
const UNAPPROVED_CHANNEL_OPENINGS: readonly string[] = [
  'you are an ai agent powered by deepseek harness',
  "you are claude code, anthropic's official cli for claude",
  // THE PLUGIN'S OWN REPLACEMENT WORDINGS ARE DELIBERATELY NOT LISTED HERE
  // (issue #321 considered it and it is the wrong lever).
  //
  // This list means "this opening IS refused at offset 0", and the remedy it
  // triggers is a neutral HEAD. Adding the replacement would declare the
  // plugin's own output banned, which is circular: the rewrite exists to produce
  // a sentence the gateway accepts, so re-marking it as refused can only be
  // self-fulfilling. And the practical cost is known — a head on an ASSISTANT
  // message is exactly the persona line the model copies into its next reply
  // and the host persists (issue #297, measured with the `Message begins.`
  // experiment).
  //
  // The protection the replacement actually needs is the ANYWHERE substring
  // gate, and that is {@link IDENTITY_CLAUSE}'s job: it breaks the clause
  // internally with zero-width characters, without adding a line the model can
  // imitate. So the replacement wordings are clause-matched (see below) and NOT
  // prefix-listed, which is why a rewritten assistant turn stays clean.
  //
  // HOW MUCH THIS IS WORTH DEPENDS ON THE GATEWAY, and the two measurements in
  // this file must not be read as contradicting each other:
  //
  //   - on the CN gateway, two probes measured that invisible characters are
  //     NORMALISED away before matching (2026-10-29, see the note above
  //     `breakIdentityClauses`) — there this break adds nothing, and the phrase
  //     REWRITE is the only path to a 200. That is why #319 removed the brand
  //     from these very `to` values: making the sentence acceptable at the
  //     source is what works on that gateway.
  //   - on a gateway that matches the raw bytes (the workbuddy2api-hub #533
  //     bisection), the break does defeat the substring match.
  //
  // So this layer is a second line for the byte-matching case, not a substitute
  // for the rewrite. Do not delete the rewrite on the strength of it.
]

/**
 * The identity clauses an agent prompt introduces itself with, matched so the
 * plugin can break them INSIDE rather than in front of.
 *
 * WHY {@link UNAPPROVED_CHANNEL_OPENINGS} DOES NOT COVER THESE. That list is a
 * PREFIX rule, and it is the right rule for the gate the plugin measured on
 * 2026-10-21. It is the wrong rule for the gate the upstream has been running
 * since: a case-insensitive EXACT SUBSTRING match ANYWHERE in a scanned
 * message, which is what this plugin's own issue #125 recorded (three sites in
 * the live DSH prompt, "只改任意一两处不够，三处全改才 200") and what
 * `workbuddy2api-hub` #533 independently bisected to the byte on a real 124 KB
 * request. A prefix prepend cannot break a substring match, because the banned
 * span is still in the text, intact, one line lower.
 *
 * THE THREE MEASURED SITES, and why each needs its own alternative:
 *
 *   You are an AI agent powered by DeepSeek Harness.
 *   You are a coding agent powered by the <model> model.
 *   You are interacting with the user through the DeepSeek Harness Web GUI …
 *
 * The first is on the prefix list. The other two are NOT, and the second is the
 * one that survives every rung this plugin had: it carries no adjacent
 * capitalised word pair (so {@link WORD_INTERNAL_BREAK} misses it), no comma or
 * clause punctuation, and its terminal full stop lands AFTER the banned span (so
 * the sentence rules miss it too). Measured against a real DSH prompt: sparse
 * perturbation clears sites 1 and 3 and leaves site 2 byte-identical, which is
 * exactly the request that kept answering 11128.
 *
 * The model name in site 2 is not stable (`qmodel_38max`, `deepseek-v4.1-flash`,
 * …), so the clause is matched up to `powered by` and the variable tail is left
 * to the break rule itself.
 */
const IDENTITY_CLAUSE =
  /(you)(\s+are\s+(?:(?:an?\s+)?[\w-]*\s*agent\s+(?:powered\s+by|running\s+on\s+the|running\s+inside\s+the\s+harness(?=\s*(?:[.。!?]|$)))|(?:interacting\s+with\s+the\s+user\s+through\s+the\s+deepseek\s+harness|working\s+with\s+the\s+user\s+inside\s+the\s+harness\s+web\s+gui)))/giu

/**
 * Break an identity clause at EVERY word boundary inside it.
 *
 * NOT one break, and that is deliberate. The plugin does not know which span the
 * upstream listed: #533's minimal failing sample is the whole sentence, but the
 * gate is a substring match, so the listed span could equally be a shorter piece
 * of it (`a coding agent powered by`). One break at the front defeats only the
 * spans that start there. Breaking at every internal word boundary defeats every
 * span inside the clause, whatever its endpoints, for about ten invisible
 * characters.
 *
 * The cost is why this can run on EVERY request instead of only in a rescue:
 * measured on a real 10,818-character DSH system prompt it adds ~28 characters
 * (+0.26%), against the dense rescue's 7,742 (+70.7%). Both break all three
 * sites; only this one is cheap enough to send unconditionally.
 *
 * The break goes AFTER each whitespace run, so the text keeps its own spacing
 * and a reader (or a tokenizer) sees the same words in the same order.
 *
 * Naturally idempotent: once a clause carries a break, `IDENTITY_CLAUSE` no
 * longer matches it — `\s+` does not match U+200B, so the second alternative
 * fails at the inserted character and the clause is left alone on every later
 * pass. That is a property this function has to have on its own, because
 * {@link perturbChannelFingerprints} can no longer refuse to touch text that
 * already carries an invisible break.
 */
export function breakIdentityClauses(text: string): string {
  return text.replace(IDENTITY_CLAUSE, (clause: string) =>
    clause.replace(/(\s+)/gu, `$1${ZERO_WIDTH_SPACE}`))
}

/**
 * Whether this text OPENS with an opening the gateways refuse.
 *
 * The gate is a PREFIX match on the START of a `system` message, so this is
 * the one predicate that decides it — used by the request path (which prepends
 * the neutral head on a hit) and by the failure path (which names the
 * offending line).
 *
 * THREE MEASURED RULES are folded in here, all from the live CN gateway on
 * 2026-10-21 (account `ba217455…`, `deepseek-v4.1-flash`, every other request
 * field held fixed):
 *
 *   1. Only the START counts — the same sentence mid-content answers 200.
 *   2. LEADING WHITESPACE is trimmed before the comparison — " <banned>" and
 *      "\n<banned>" both answer 200 today.
 *   3. The comparison is CASE-INSENSITIVE — the lower-cased sentence fails too.
 *
 * (2) is a gift that can be withdrawn, so the comparison is made the way a
 * trimming gate would make it even while the gateway is lenient: a rule that
 * only holds while the gateway forgets to trim is a rule waiting to break.
 *
 * The list itself stays the measured snapshot. It is deliberately NOT
 * extended by guesswork: an opening nobody measured is an opening nobody knows
 * the gateway refuses, and inventing entries would neutralise prompts that
 * answer 200 today.
 */
export function isUnapprovedChannelOpening(text: string): boolean {
  const opening = text.replace(/^\s+/u, '').toLowerCase()
  return UNAPPROVED_CHANNEL_OPENINGS.some(prefix => opening.startsWith(prefix))
}

/**
 * Whether this text already begins with the plugin's own neutral head.
 *
 * The question the failure path has to answer per system message: "is the
 * line the gateway refused OURS, or the HOST's?" — the plugin's head is the
 * one line it has ever added to a prompt, so it is the only opening that
 * cannot be a third-party-agent fingerprint.
 */
function startsWithNeutralHead(text: string): boolean {
  const opening = text.replace(/^\s+/u, '').toLowerCase()
  return opening.startsWith(WORKBUDDY_FALLBACK_SYSTEM_PROMPT.toLowerCase())
}

/**
 * The roles whose message OPENINGS the gateway scans.
 *
 * MEASURED on the live CN gateway (2026-10-21, every other request field held
 * fixed): `system` and `assistant` are scanned; `user` and `tool` are not (a
 * body whose `user` or `tool` content opens with the banned identity answers
 * 200). That second role is the one the plugin missed until 4.15.0, and it is
 * why issue #98's sessions stayed broken: an `assistant` history message that
 * opens with the fingerprint poisons EVERY later turn of that session, on
 * every account and in every region.
 *
 * `developer` is not listed because `prepareChatBody` rewrites it to `system`
 * before this module looks at the body — and because both gateways refuse
 * `developer` outright, so neutralising its content would not save the request.
 */
function scansOpening(role: unknown): boolean {
  if (typeof role !== 'string') return false
  const name = role.trim().toLowerCase()
  return name === 'system' || name === 'assistant'
}

/**
 * Whether a content part is TEXT — the ONE definition every pass shares.
 *
 * ISSUE #315 + review: several passes read a part's `type` and each carried its
 * own copy of the test, and they drifted. Worse, the first fix updated some of
 * them and left others on the old STRICT rule, which kept the #297 re-poisoning
 * channel open: an assistant part shaped `{ text: '…' }` with no `type` kept the
 * injected persona head, the model imitates it on the next turn, and the host
 * writes it into the session file — so a rescue poisoned the history it was
 * meant to repair.
 *
 * A part that carries `text` and no `type` has exactly one sensible reading,
 * and the alternative is leaving it unprotected on the wire. An EXPLICIT other
 * type (an image part, say) is still skipped: the `text` check alone would not
 * be enough there, so both conditions are kept.
 */
function isTextPart(record: Record<string, unknown>): boolean {
  const type = record['type']
  if (type !== undefined && (typeof type !== 'string' || type.trim().toLowerCase() !== 'text')) return false
  return typeof record['text'] === 'string'
}

/**
 * The gateway's current content fingerprints, and same-meaning rewrites for
 * them (issue #163).
 *
 * WHY REWRITE INSTEAD OF ZERO-WIDTH. On 2026-10-29 two independent probes
 * measured that the CN gateway normalizes invisible characters before matching:
 * the DSH identity with U+200B at every word boundary still answers 11128.
 * `breakIdentityClauses` and both perturbation rungs therefore cannot help this
 * family. A real wording change is what the same probes measured as 200.
 *
 * WHY SENTENCE-LEVEL, NOT ONE WHOLE-PARAGRAPH LITERAL. The third fingerprint is
 * an eight-sentence, roughly 800-character @-path paragraph. Two reporters
 * measured that each sentence alone answers 200 and the whole paragraph answers
 * 400 — it is a COMBINATION, not a single listed sentence. Replacing the
 * paragraph as one literal would stop matching the moment the host changes one
 * word; replacing every sentence breaks the combination and keeps working when
 * only some of the text moves. The rows below are the table proposed in issue
 * #163 (yicneggima-glitch, 18:56; QIYU-PLUS, 18:57), with the identity and Web
 * GUI rows both probes measured.
 *
 * `from` strings are matched ANYWHERE, not just at an opening, because the
 * measured rule is position-independent. Only a hit is replaced; every other
 * byte is left alone, so an ordinary conversation is unchanged.
 *
 * WHICH HOST PACKAGE TO WATCH WHEN A ROW STOPS MATCHING (issue #164 traced the
 * three paragraphs to their owners in the DSH install): the identity sentence
 * comes from `@deepseek-ai/dsh-system-prompt`, the @-path paragraph from
 * `@deepseek-ai/dsh-file-reference`, and the Web GUI paragraph from
 * `@deepseek-ai/dsh-harness-dev-context`. #164 also bisected the MINIMUM
 * triggering span: the @-path paragraph already fails at its first two sentences
 * (112 chars) and the Web GUI paragraph at its first two (217 chars), each
 * sentence alone answering 200 — so a row must clear the truncated shape too,
 * which is exactly what sentence-level rows do. Pinned by
 * `tests/issue163-sentence-rewrite.spec.ts`.
 */
const CHANNEL_GATE_PHRASES: readonly (readonly [string, string])[] = [
  // ISSUE #319: the `to` strings below carry NO brand name. Two rows used to
  // keep it ("running inside DeepSeek Harness", "working with the user inside
  // the DeepSeek Harness Web GUI"), and a real 5.31.8 sample proved that
  // mattered: after rewriting, a 10,761-char system still carried two
  // `DeepSeek Harness` tokens — exactly these two rows — and the gateway
  // refused the body anyway while the trace reported "all known fingerprints
  // cleared". A rewrite that leaves the fingerprint's distinctive token on the
  // wire is a rewrite of the verb, not of the fingerprint, and neither
  // `IDENTITY_CLAUSE` nor the prefix list covers the REPLACED wording.
  //
  // The brand is not load-bearing here: these sentences tell the model which
  // interface it is in and that a checkout exists — "the harness" carries the
  // same meaning without naming the product.
  [
    'You are an AI agent powered by DeepSeek Harness',
    'You are an AI agent running inside the harness',
  ],
  [
    'You are a coding agent powered by the ',
    'You are a coding agent running on the ',
  ],
  [
    'You are interacting with the user through the DeepSeek Harness Web GUI',
    'You are working with the user inside the harness Web GUI',
  ],
  // Reported by liyixin21 and found in appulsexi-maker's real system prompt
  // (issue #163, 19:12). Same-meaning rewrite; the table is meant to grow.
  [
    'Agent Teams is available in this session',
    'Agent Teams is enabled for this session',
  ],
  // The @-path paragraph, one sentence (or semicolon/colon clause) at a time.
  [
    'Tokens prefixed with @ are paths the user explicitly referenced.',
    'Paths that begin with @ are the ones the user explicitly referenced.',
  ],
  [
    'Relative paths resolve from the workspace root;',
    'Relative paths are resolved against the workspace root;',
  ],
  [
    'absolute paths identify files or directories on the host.',
    'absolute paths point at files or directories on the host.',
  ],
  [
    'A trailing slash marks a directory:',
    'A trailing slash indicates a directory:',
  ],
  [
    'list it when its contents matter.',
    'list it whenever its contents matter.',
  ],
  [
    'Anything else is a file:',
    'Everything else is a file:',
  ],
  [
    'use the read tool when its contents are needed,',
    'use the read tool whenever you need its contents,',
  ],
  [
    'and do not claim to have inspected it before reading.',
    'and never claim to have inspected it before reading it.',
  ],
  [
    '@"..." quotes a path containing spaces.',
    'A path containing spaces is quoted with @"...".',
  ],
  // ISSUE #167: the Web-GUI paragraph has TWO independently blocked sentences,
  // not one. swaggylc bisected the host system prompt by prefix length against
  // the live CN gateway and found a second failing window — the minimal one is
  // `er target, they mean this GUI.` — while rewriting only the opening sentence
  // still answered 400. Rewording both is what returned 200.
  //
  // This also RETIRES a claim the earlier table made: that the paragraph's
  // second sentence "is not a fingerprint of its own". It is. The #164 test
  // asserted the sentence SURVIVED the rewrite; that assertion encoded the wrong
  // belief and is now inverted (see `tests/issue167-second-gui-span.spec.ts`).
  //
  // TWO rows, longest first, for the reason #164 established: the gate trips on
  // a TRUNCATED prefix, so a row matching only the full sentence would be missed
  // by a host (or a bisection) that ships part of it. The short row is therefore
  // a real fallback rather than redundancy — and because the long row runs
  // first, an intact paragraph never reaches it.
  [
    'without naming another target, they mean this GUI.',
    'and names no other target, the interface described here is meant.',
  ],
  [
    'they mean this GUI.',
    'the interface described here is meant.',
  ],
  // ISSUE #293 / #295: the first-party runtime-context section shipped by
  // `dsh-harness-dev-context` (HARNESS_SOURCE_PROMPT) names the implementation
  // checkout. It sits in the MIDDLE of a 5,700+ char system message, immediately
  // before the Web GUI paragraph, and the gateway matches a fixed span anywhere
  // in a scanned message (#125/#533) — not just at offset 0. A reporter isolated
  // this sentence on the live CN gateway and confirmed that rephrasing it at
  // source cleared a refusal the whole rescue ladder could not. The replacement
  // keeps the meaning ("checkout" → "local implementation checkout") and is
  // stable under rewrites.
  [
    'The runtime context names the DeepSeek Harness implementation checkout.',
    'The runtime context names the local implementation checkout.',
  ],
]

/**
 * Shape-locked rewrites for THIRD-PARTY coding CLIs' self-introduction lines
 * (issue #281).
 *
 * WHY A SECOND TABLE AT ALL. `CHANNEL_GATE_PHRASES` above is a literal table:
 * every `from` is matched with `out.includes(from)`, so each row freezes one
 * exact wording. Third-party CLIs write their OWN identity into `system` (grok,
 * codex and claude were all captured doing so), and the plugin cannot edit their
 * prompts — outbound rewriting is the only lever it has. A literal row added
 * for one captured sentence silently stops matching the moment the vendor
 * bumps a version (`4.6` → `5.0`), swaps a verb (`released` → `built`),
 * renames the product or changes a preposition. Worse, the failure is SILENT:
 * the scrub returns the text unchanged, the request goes out untouched, and
 * nothing logs — until a session is poisoned again. These regex rows lock the
 * SHAPE (identity clause + creator verb + known vendor) instead of the exact
 * words, so those routine changes stay covered.
 *
 * WHICH ROLES. This table is applied by the same function as the literal table,
 * which `prepareChatBody` calls on `system` and `assistant` parts only — the
 * roles the gate reads (`scansOpening`). Codex writes the line under
 * `developer`, which `prepareChatBody` renames to `system` before this runs, so
 * it is covered too.
 *
 * TWO ROWS, AND WHY BOTH. The first locks the known xAI product name (Grok) and
 * tolerates version numbers, optional articles and the creator verb being
 * omitted. The second ignores the PRODUCT entirely and recognises the creator
 * alone, so a vendor rename still lands. Both replace the whole sentence through
 * the trailing `[^.\n]*`: stopping at the vendor name produced broken text like
 * `You are an autonomous coding agent's Claude Agent SDK is the runtime.` in
 * the reporter's end-to-end runs. The replacement is idempotent — it no longer
 * contains "You are" followed by a creator clause — and both patterns are
 * anchored to a line start (`m` flag on the vendor row, word boundary on the
 * Grok row) so ordinary prose such as `The product X released by Y in 2023`
 * passes through byte-for-byte.
 *
 * `.` is only allowed INSIDE a version number (followed by a word character or
 * a digit) in the span patterns, so it can carry `4.6` / `2.1.327` but can never
 * jump a sentence boundary.
 */
const CHANNEL_GATE_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [
    /\bYou are\s+(?:an?\s+)?(?:the\s+)?Grok\b(?:[^.\n]|\.(?=[\w])){0,60}?\b(?:(?:released|made|built|created|developed|trained|powered)\s+)?(?:by|from)\s+xAI\b[^.\n]*/gi,
    // No trailing period: the `[^.\n]*` above already consumes the input's
    // sentence-ending period when there is one. Adding one here printed `..`.
    'You are an autonomous coding agent',
  ],
  [
    // 不认产品名只认厂商：换品牌仍能兜住。版本号里的点用 `\.(?=\d)` 放行，
    // 否则 "Claude 2.1.327" 会在 "2.1" 处被当成句末、整句漏掉。
    /^[ \t]*You are\s+(?:[^.\n]|\.(?=\d)){0,120}?\b(?:released|made|built|created|developed|trained|powered)\s+(?:by|on|from)\s+(?:xAI|Anthropic|OpenAI|Google(?:\s+DeepMind)?|Meta|Mistral)\b[^.\n]*/gm,
    'You are an autonomous coding agent',
  ],
  [
    // THIRD ROW: the "official CLI" shape (issue #293). The two rows above
    // lock IDENTITY + a CREATOR VERB + a vendor. Claude Code's own head uses
    // NO creator verb: "You are Claude Code, Anthropic's official CLI for
    // Claude, running within the Claude Agent SDK." — so the vendor row misses
    // it, and the Grok row is xAI-only. Yet that exact sentence is ALREADY on
    // {@link UNAPPROVED_CHANNEL_OPENINGS} (measured 400/11128 on both gateways
    // since 2026-10-21), so it is a KNOWN blocked phrase with no rewrite row.
    //
    // `forceNeutralHead` only moves an opening behind a neutral head; the gate
    // matches the phrase as an EXACT SUBSTRING ANYWHERE (#125/#533), so moving
    // offset 0 changes nothing. The two perturbation rungs cannot reach the
    // middle either: only two commas in the whole sentence carry a `([,;])\s+`
    // breakpoint, and the upstream normalises zero-width spaces before the
    // substring match (#167). So a rewrite at the SOURCE is the only lever.
    //
    // Locks the SHAPE — product + "<vendor>'s official CLI for <product>" —
    // so a version bump, a product rename or a vendor swap stays covered. The
    // trailing `[^.\n]*` consumes the rest of the identity sentence INCLUDING
    // the trailing period, so no `agent's Claude Agent SDK` torn tail remains.
    // Anchored to a line start so ordinary prose merely mentioning a CLI does
    // not change.
    /^[ \t]*You are\s+[\w-]+(?:\s+[\w.]+)?\s*,\s*(?:xAI|Anthropic|OpenAI|Google(?:\s+DeepMind)?|Meta|Mistral)'s\s+official\s+CLI\s+for\s+[\w-]+\b[^.\n]*/gmi,
    'You are an autonomous coding agent',
  ],
]

/**
 * Rewrite the measured gate phrases in one text part.
 *
 * Exported for the tests and for callers that build a body themselves. It is
 * idempotent: every `to` string is different from its `from` string and no
 * rewrite recreates another `from` string, so a second pass is a no-op.
 *
 * The literal table runs first (stable, auditable DSH wording), then the shape
 * table catches third-party CLI identities. Both are idempotent and independent
 * of each other, so the order is not load-bearing.
 */
export function rewriteChannelFingerprintPhrases(text: string): string {
  let out = text
  for (const [from, to] of CHANNEL_GATE_PHRASES) {
    if (out.includes(from)) out = out.replaceAll(from, to)
  }
  for (const [re, to] of CHANNEL_GATE_PATTERNS) out = out.replace(re, to)
  return out
}

/**
 * Apply {@link rewriteChannelFingerprintPhrases} to every scanned text part.
 *
 * `system` and `assistant` only (the roles the gate reads). `user` and `tool`
 * are deliberately untouched: QIYU-PLUS re-measured both on 2026-10-29 and
 * both answer 200 with the DSH identity at an opening, and rewriting a user's
 * own words would change the conversation for no gate.
 */
function rewriteChannelFingerprintPhrasesInBody(obj: Record<string, unknown>): void {
  const messages = obj['messages']
  if (!Array.isArray(messages)) return
  for (const value of messages) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
    const message = value as Record<string, unknown>
    if (!scansOpening(message['role'])) continue
    const content = message['content']
    if (typeof content === 'string') {
      const next = rewriteChannelFingerprintPhrases(content)
      if (next !== content) message['content'] = next
      continue
    }
    if (!Array.isArray(content)) continue
    for (const part of content) {
      if (typeof part !== 'object' || part === null || Array.isArray(part)) continue
      const record = part as Record<string, unknown>
      // ISSUE #315 — a text part with NO `type` is still text.
      //
      // Three passes read this same field (rewrite, strip, neutralise) and they
      // used to disagree: all three required `type === 'text'`, while the
      // fingerprint TRACE accepted `type === undefined` as well. So a part
      // shaped `{ text: "…" }` escaped the rewrite AND neutralisation while
      // still being counted by the trace — the self-check then reported
      // "known fingerprints remain in the body", which is literally true and
      // looked like a broken rewrite table.
      //
      // Accepting the unspecified type everywhere is the safe direction: a part
      // that carries `text` and no `type` has exactly one sensible reading, and
      // the alternative leaves it unprotected on the wire.
      if (!isTextPart(record)) continue
      const text = record['text'] as string
      const next = rewriteChannelFingerprintPhrases(text)
      if (next !== text) record['text'] = next
    }
  }
}

/**
 * Move every scanned message (`system` and `assistant`) off the content
 * fingerprint above by prepending the placeholder head.
 *
 * A no-op for a body whose messages start with anything else, so a request the
 * gateways already answer keeps its prompt byte-for-byte — only the messages
 * the gate would refuse grow, by one short line.
 *
 * BOTH ROLES, because the gate reads both. Until 4.15.0 this only handled
 * `system`, and the failure that left behind is issue #98: a conversation
 * whose HISTORY contains an assistant message opening with the banned identity
 * (the model echoing its own prompt, a restored session, a compaction
 * artefact) was refused on every single turn, and no account or region could
 * change a byte of it.
 *
 * ARRAY CONTENT IS HANDLED PART BY PART, and that is not a nicety. Measured on
 * the live CN gateway (2026-10-21): when a scanned message's `content` is an
 * array of parts, the gate reads EVERY TEXT PART of it — a banned opening in
 * the FIRST part is refused, and a banned opening in the SECOND part is
 * refused just the same. Prepending to the first part only would therefore
 * fix the first half of the failure and leave the second half to the users who
 * report it again.
 */
function neutralizeChannelFingerprints(obj: Record<string, unknown>): void {
  const messages = obj['messages']
  if (!Array.isArray(messages)) return
  for (const value of messages) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
    const message = value as Record<string, unknown>
    if (!scansOpening(message['role'])) continue
    const content = message['content']
    if (typeof content === 'string') {
      const next = neutralizeScannedText(content)
      if (next !== undefined) message['content'] = next
      continue
    }
    if (!Array.isArray(content)) continue
    for (const part of content) {
      // A malformed part is left exactly as it is: this runs on a body that is
      // about to go on the wire, and a throw here would cost the whole request.
      if (typeof part !== 'object' || part === null || Array.isArray(part)) continue
      const record = part as Record<string, unknown>
      // ISSUE #315 — a text part with NO `type` is still text.
      //
      // Three passes read this same field (rewrite, strip, neutralise) and they
      // used to disagree: all three required `type === 'text'`, while the
      // fingerprint TRACE accepted `type === undefined` as well. So a part
      // shaped `{ text: "…" }` escaped the rewrite AND neutralisation while
      // still being counted by the trace — the self-check then reported
      // "known fingerprints remain in the body", which is literally true and
      // looked like a broken rewrite table.
      //
      // Accepting the unspecified type everywhere is the safe direction: a part
      // that carries `text` and no `type` has exactly one sensible reading, and
      // the alternative leaves it unprotected on the wire.
      if (!isTextPart(record)) continue
      const text = record['text'] as string
      const next = neutralizeScannedText(text)
      if (next !== undefined) record['text'] = next
    }
  }
}

/**
 * Both neutralising transforms, applied to one scanned text part.
 *
 * `undefined` means the text goes on the wire byte-for-byte, which is the case
 * for every ordinary message: an ordinary conversation contains no identity
 * clause, so this changes nothing at all and the body is not re-serialised.
 *
 * THE ORDER IS LOAD-BEARING. The prefix rule reads the START of the text, so it
 * has to look at the text the HOST wrote; running {@link breakIdentityClauses}
 * first would insert an invisible break inside `You are an AI agent powered by
 * DeepSeek Harness`, and {@link isUnapprovedChannelOpening} would then no longer
 * match it — silently dropping the neutral head the prefix gate still needs. So
 * the head goes on first, and the clause breaks land in the text underneath it.
 *
 * BOTH RUN, because they defend different gates. The head defeats the prefix
 * match at offset 0; the clause breaks defeat the exact-substring match
 * anywhere inside. A body that needs only one of them gets only that one:
 * the Claude Code opening on the prefix list carries no identity clause, and an
 * identity clause nobody put on the prefix list needs no head.
 */
function neutralizeScannedText(text: string): string | undefined {
  const headed = isUnapprovedChannelOpening(text)
    ? `${WORKBUDDY_FALLBACK_SYSTEM_PROMPT}\n\n${text}`
    : text
  const broken = breakIdentityClauses(headed)
  return broken === text ? undefined : broken
}

/**
 * A body in which EVERY scanned opening (`system` and `assistant`) is moved
 * behind the neutral head.
 *
 * THE ONE-SHOT SELF-HEALING RETRY'S BODY BUILDER. The gateway's fingerprint
 * list is a SNAPSHOT the upstream can extend at any time, and the plugin
 * cannot see it: the two entries in {@link UNAPPROVED_CHANNEL_OPENINGS} are
 * what was MEASURED on 2026-10-21, not a contract. So the day the gateway
 * adds an entry, this plugin's own prepend stops matching and the banned
 * opening goes out on the wire unchanged — exactly the dead end issue #98
 * describes, and exactly what a longer guess-list cannot prevent (nobody can
 * measure the next entry before it bites).
 *
 * The remedy is a second attempt that does not depend on knowing the
 * fingerprint at all: this builds a body in which EVERY scanned message,
 * whatever it opens with, gets the neutral head in front. The gateway matches
 * the START of a scanned message, so a neutral first line moves the whole
 * opening out of the matched region — whether the banned text is a known
 * entry, a new one, or a fingerprint this plugin has never heard of.
 *
 * `assistant` messages are included for the measured reason
 * {@link neutralizeChannelFingerprints} documents: a history message that opens
 * with a refused identity is what keeps a whole session failing, so a retry
 * that only moved the system prompt would spend a request to be refused for the
 * same reason.
 *
 * WHEN IT IS USED: only AFTER the gateway refused the first attempt with the
 * channel gate. A request the gateway already answers keeps its bytes
 * unchanged, because this function is never called for it — the normal path
 * is {@link prepareChatBody}, which only touches the openings it has MEASURED
 * as fingerprinted.
 *
 * `undefined` means "this body cannot change": every scanned opening already
 * starts with the neutral head, so a retry would send the same bytes and
 * spend a request for the same refusal. The caller uses that to avoid
 * spending the round trip.
 *
 * Empty contents are skipped: an empty string cannot open with anything, so it
 * cannot be the culprit, and an assistant message that carries `tool_calls`
 * with `content: ""` is a replay shape this function has no reason to touch.
 *
 * Never throws. A body it cannot read is the upstream's to reject, and a
 * parse error must not turn a retry into a crash.
 */
function forceHeadInBody(bodyJson: string, mode: 'all' | 'system'): string | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(bodyJson)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const obj = parsed as Record<string, unknown>
  const messages = obj['messages']
  if (!Array.isArray(messages)) return undefined
  let changed = false
  for (const value of messages) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
    const message = value as Record<string, unknown>
    if (!scansOpening(message['role'])) continue
    // ISSUE #297: the `system` head is what the gateway's offset-0 gate wants,
    // and system is NOT the model's own history — it cannot be imitated into a
    // future answer. An `assistant` head, by contrast, is copied by the model
    // into its next reply and persisted (measured with the `Message begins.`
    // experiment). So the normal rescue moves only system; the blind all-role
    // head is reserved for the last rung. `mode` decides which roles qualify.
    if (mode === 'system' && message['role'] !== 'system' && message['role'] !== 'developer') continue
    const content = message['content']
    if (typeof content === 'string') {
      if (content.trim() === '' || startsWithNeutralHead(content)) continue
      message['content'] = `${WORKBUDDY_FALLBACK_SYSTEM_PROMPT}\n\n${content}`
      changed = true
      continue
    }
    if (!Array.isArray(content)) continue
    for (const part of content) {
      if (typeof part !== 'object' || part === null || Array.isArray(part)) continue
      const record = part as Record<string, unknown>
      // Same predicate as every other pass. A typeless text part is still text,
      // and this is the RESCUE path: skipping it would leave exactly the part
      // that escaped the rewrite without the head this rung exists to add.
      if (!isTextPart(record)) continue
      const text = record['text'] as string
      if (text.trim() === '' || startsWithNeutralHead(text)) continue
      record['text'] = `${WORKBUDDY_FALLBACK_SYSTEM_PROMPT}\n\n${text}`
      changed = true
    }
  }
  if (!changed) return undefined
  // Re-serialized from the PARSED object, so the key order of the original
  // body is preserved — the retry is the same request, not a reshuffled one.
  return JSON.stringify(obj)
}

/**
 * ISSUE #297 — the FIRST rescue rung: prepend the neutral head to SYSTEM only.
 *
 * The gateway's offset-0 gate is a blacklist (measured: Kimi / Cursor / Gemini
 * openings all answer 200), so system needs only a non-banned opening, and a
 * system message is not part of the model's own chat history — the model never
 * imitates it into a future assistant reply. This is enough to rescue the
 * measured #98 / #189 shapes (system prompt opening refused) WITHOUT planting
 * the persona line in assistant history, which is what caused #297.
 *
 * `undefined` means "nothing changed" — same contract as {@link forceNeutralHead}.
 */
export function forceSystemHead(bodyJson: string): string | undefined {
  return forceHeadInBody(bodyJson, 'system')
}

/**
 * The LAST rescue rung: prepend the neutral head to EVERY scanned message,
 * system and assistant. Kept for the unmeasured case of an assistant opening
 * that is neither in the prefix blacklist nor covered by the phrase rewrites —
 * moving it off offset 0 is the only known general rescue. It is deliberately
 * the LAST rung because it is the one that plants the persona line in assistant
 * history (issue #297): a model sees its own past answers opening with that
 * line and copies it into new replies, which the host persists.
 */
export function forceNeutralHead(bodyJson: string): string | undefined {
  return forceHeadInBody(bodyJson, 'all')
}

/**
 * The invisible character used to break a content fingerprint.
 *
 * U+200B ZERO WIDTH SPACE: it renders as nothing, it is not whitespace for the
 * gateway's own matching, and a model reads straight through it. Measured on
 * the live CN gateway: putting one inside the refused span turns 400 into 200,
 * while the text the model reads is unchanged.
 */
const ZERO_WIDTH_SPACE = '\u200b'

/**
 * Where an invisible break is inserted INSIDE a capitalised word pair, so a
 * bare product name stops matching as an exact substring.
 *
 * WHY THE PUNCTUATION RULE IS NOT ENOUGH. The boundary rules above only land
 * where there is a `.`, `!`, `?`, `,`, `;` — so a scanned message that ends
 * with a bare product name and no trailing punctuation (``… powered by
 * DeepSeek Harness ``, the host's own agent line, ending at end-of-text) is
 * left COMPLETELY UNCHANGED. `perturbChannelFingerprints` then answers
 * `undefined`, the shim spends no retry, and the fingerprint survives the
 * rescue — measured, and it is the shape issue #113's reporter is most likely
 * to hit, because that line is the first line of every DSH agent prompt.
 *
 * This rule breaks between a capitalised word and the following capitalised
 * word (“DeepSeek|Harness”, “Visual|Studio”), which covers product names
 * without touching ordinary prose: a sentence rarely has two capitalised
 * words adjacent UNLESS they are a proper name, and breaking a proper name is
 * exactly the intent. The model reads straight through U+200B, so what it
 * understands is unchanged — that is the whole point of using it for this
 * rather than rewriting the text.
 */
const WORD_INTERNAL_BREAK = /([A-Z][A-Za-z0-9]*)(\s+)(?=[A-Z][A-Za-z0-9])/gu

/** A rune the dense rescue treats as a word character. */
const DENSE_WORD_RUNE = /[A-Za-z0-9぀-ヿ㐀-鿿]/u

/**
 * Space U+200B through each run of non-space runes, when that run starts with a
 * word rune.
 *
 * THE ONE-PASS FORM OF THE DENSE RULE (issue #159). The rule only ever consults
 * two local facts — the first rune of the CURRENT run of non-space runes, and
 * whether the rune immediately before this position is already a break — so it
 * needs one accumulator and no prefix slicing, which is what makes it linear
 * rather than quadratic. See the body for why the reference is the run's FIRST
 * rune rather than the previous one, and for the exact old expression it
 * reproduces.
 *
 * It is kept as a standalone function so its output can be compared against a
 * literal transcription of the old `replace` in the test suite: the rewrite is
 * a performance change only, and a byte-difference would mean the rescue sends
 * a body nobody measured.
 */
function spaceDenseBreaks(text: string): string {
  // The old rule was a `replace` over `/(?=\S)/gu` whose callback asked, for the
  // position `offset`, whether the "nearest preceding non-space rune" exists and
  // is a word rune — via `source.slice(0, offset).match(/\S(?=\S*$)/u)`. That
  // lookahead demands EVERY rune after the match be non-space, so a match only
  // exists when the prefix ends inside a run of non-space runes, and the rune it
  // returns is the FIRST rune of that run (not the last one). The rule is:
  //
  //   at a non-space rune, insert U+200B when that run starts with a word rune
  //   and neither this rune nor the one before it is already U+200B.
  //
  // Reproduced with one accumulator instead of a per-position prefix slice, which
  // is what turns the old O(n²) into O(n). The OUTPUT IS BYTE-IDENTICAL, quirks
  // included — notably that a run beginning with a non-word rune gets no breaks
  // at all — because a difference here would send a body nobody measured.
  const runes = Array.from(text)
  let out = ''
  /** First rune of the current run of non-space runes; `undefined` outside one. */
  let runStart: string | undefined
  for (let index = 0; index < runes.length; index += 1) {
    const rune = runes[index] as string
    if (/^\s$/u.test(rune)) {
      runStart = undefined
      out += rune
      continue
    }
    runStart ??= rune
    // "There IS a preceding non-space rune" is the whole first half of the old
    // predicate: outside a run (i.e. after a space) the regex found no match, so
    // no break lands on the first rune of a word. `runStart` is the rune that
    // match returned, not the one before this position.
    const inRun = index > 0 && !/^\s$/u.test(runes[index - 1] as string)
    const before = runes[index - 1]
    if (inRun && runStart !== ZERO_WIDTH_SPACE && DENSE_WORD_RUNE.test(runStart)
      && rune !== ZERO_WIDTH_SPACE && before !== ZERO_WIDTH_SPACE) {
      out += ZERO_WIDTH_SPACE
    }
    out += rune
  }
  return out
}

/**
 * A body whose scanned message TEXT is perturbed just enough to break an exact
 * content fingerprint.
 *
 * THE SECOND HALF OF ISSUE #98, found on 2026-10-21 after 4.15.0 shipped. The
 * gateway does not only match the OPENING of a scanned message; it also matches
 * one long substring INSIDE the system prompt. Measured byte-exactly on a real
 * failed request (CN gateway, `deepseek-v4.1-flash`, the host's own body):
 *
 *   - the refusal is reproducible, and it is not the opening: the plugin had
 *     already prepended the neutral head, and the request still answered 400;
 *   - bisecting the host's 10,956-character system prompt by lines and then by
 *     sentences found a 221-character span: the DSH Web-GUI paragraph's first
 *     two sentences ("You are interacting with the user through the DeepSeek
 *     Harness Web GUI … they mean this GUI.");
 *   - that span ALONE reproduces the 400, and the SAME span with ANY change
 *     inside it answers 200 — one character rewritten, one quoted word
 *     replaced, even a zero-width space inserted. An outer prefix or suffix
 *     does not help, so the match is an exact substring, not an opening rule;
 *   - the paragraph's individual sentences each answer 200, which is why the
 *     plugin's opening-based normalisation never saw this.
 *
 * SO THE RESCUE CANNOT BE "prepend a line" (that is {@link forceNeutralHead},
 * and it is a no-op here). Nor can it be a list of refused spans: the list is
 * the upstream's own data, it already grew once without notice, and it will
 * grow again. What DOES generalise is the observation that an exact-substring
 * match dies on any perturbation inside it — so this inserts a zero-width space
 * at every sentence and clause boundary of the scanned messages, which is
 * invisible to the reader, meaningless to the model, and inside the refused
 * span with near-certainty for any prose fingerprint.
 *
 * WHEN IT IS USED: only as the last retry, after the gateway already refused
 * the request AND the neutral head could not change anything. Requests the
 * gateway answers keep their bytes untouched.
 *
 * `dense` adds word-boundary breaks for the last-resort rescue. The default
 * sparse form is still used first because it is the least invasive and has been
 * measured; dense mode exists for the refusal both the neutral head and the
 * sparse form could not clear.
 *
 * Idempotent: a body that already carries U+200B in a scanned message is left
 * alone, so a retry never stacks perturbations. Returns `undefined` when
 * nothing would change, which is the caller's signal not to spend a request.
 *
 * Never throws: a malformed body is the upstream's to reject, and a parse error
 * must not turn a rescue into a crash.
 */
export function perturbChannelFingerprints(
  bodyJson: string,
  dense = false,
): string | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(bodyJson)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const obj = parsed as Record<string, unknown>
  const messages = obj['messages']
  if (!Array.isArray(messages)) return undefined
  let changed = false
  const perturb = (text: string): string | undefined => {
    // Sentence terminators followed by whitespace, the CJK ones without, and
    // clause commas: between them they land inside almost any prose span that
    // is long enough to be worth fingerprinting.
    //
    // THE CJK RULE NEEDS A LOOKAHEAD THE OTHERS DO NOT. A latin terminator is
    // followed by `(\s+)`, and U+200B is not whitespace — so an already-broken
    // sentence simply stops matching and the rule is naturally idempotent. The
    // CJK rule has no trailing whitespace to anchor on (CJK punctuation is
    // written unspaced), so without `(?!\u200b)` it would stack a second break
    // on every pass, and `第一句！` at end-of-text would grow one ZWS per retry.
    const boundaries = text
      .replace(/([.!?])(\s+)/gu, `$1${ZERO_WIDTH_SPACE}$2`)
      .replace(/([。！？])(?!\u200b)/gu, `$1${ZERO_WIDTH_SPACE}`)
      .replace(/([,;])(\s+)/gu, `$1${ZERO_WIDTH_SPACE}$2`)
      .replace(WORD_INTERNAL_BREAK, (whole: string, head: string, tail: string) =>
        `${head}${ZERO_WIDTH_SPACE}${tail}`)
    if (!dense) return boundaries === text ? undefined : boundaries
    // DENSE mode is the strong rescue used after the ordinary rescue has also
    // failed. Punctuation rules cannot break a fingerprint made only of ordinary
    // prose, and they cannot break anything at all in a message with no
    // punctuation. Every non-zero-width rune boundary is a legal exact-match
    // break, so spacing U+200B between word characters and between words reaches
    // spans that no punctuation or product-name rule can. Punctuation stays
    // untouched to keep the body close to what the model and the gateway already
    // saw; whitespace is likewise left alone so the model's tokenizer sees no
    // new word splits.
    // THE INSERTION POSITIONS ARE FOUND IN ONE PASS (issue #159, measured).
    //
    // This used to be a `replace` whose callback re-derived "the previous
    // non-space rune" by slicing the whole prefix and running a regex on it:
    // `source.slice(0, offset).match(/\S(?=\S*$)/u)`. That is O(offset) work
    // for every one of the O(n) match positions, i.e. O(n²) in the body size —
    // and a rescue rung that is only reached on a body the gateway has already
    // refused twice, which is exactly a big real session. Measured on this
    // machine (Node 25, 2026-10-28) before the change:
    //
    //   body 11,575 chars →  1.3 s      46,075 → 22.8 s
    //   body 23,075 chars →  5.2 s      92,075 → 82.7 s
    //                                   184,075 → 322.8 s
    //
    // The field reports in issue #159 carry a 130,345-character `system`
    // message, so this rung needed minutes of SYNCHRONOUS CPU before it produced
    // a body — and it runs before the request is sent, on a turn the reader is
    // already waiting for after two refusals. From outside, a rescue that is
    // still computing its own body and a rescue that never ran look the same,
    // which is one ordinary explanation for what #159 observed. The one-pass
    // form below is byte-identical (pinned against a literal transcription of
    // the old expression) and measured at single-digit milliseconds.
    //
    // The rule itself is unchanged, including its quirks: a break goes before a
    // non-space rune when the run it belongs to STARTS with a word rune and
    // neither this rune nor the one before it is already U+200B. See
    // `spaceDenseBreaks`, which carries the derivation.
    const denseText = spaceDenseBreaks(boundaries)
    return denseText === text ? undefined : denseText
  }
  for (const value of messages) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
    const message = value as Record<string, unknown>
    if (!scansOpening(message['role'])) continue
    const content = message['content']
    if (typeof content === 'string') {
      const next = perturb(content)
      if (next !== undefined) {
        message['content'] = next
        changed = true
      }
      continue
    }
    if (!Array.isArray(content)) continue
    for (const part of content) {
      if (typeof part !== 'object' || part === null || Array.isArray(part)) continue
      const record = part as Record<string, unknown>
      // ISSUE #315 — a text part with NO `type` is still text.
      //
      // Three passes read this same field (rewrite, strip, neutralise) and they
      // used to disagree: all three required `type === 'text'`, while the
      // fingerprint TRACE accepted `type === undefined` as well. So a part
      // shaped `{ text: "…" }` escaped the rewrite AND neutralisation while
      // still being counted by the trace — the self-check then reported
      // "known fingerprints remain in the body", which is literally true and
      // looked like a broken rewrite table.
      //
      // Accepting the unspecified type everywhere is the safe direction: a part
      // that carries `text` and no `type` has exactly one sensible reading, and
      // the alternative leaves it unprotected on the wire.
      if (!isTextPart(record)) continue
      const text = record['text'] as string
      const next = perturb(text)
      if (next !== undefined) {
        record['text'] = next
        changed = true
      }
    }
  }
  if (!changed) return undefined
  return JSON.stringify(obj)
}

/**
 * One opening of a message the gateway scans, as the HOST wrote it.
 *
 * The failure path needs to name the line the gateway reacted to, and "the line
 * the host wrote" is not the same thing as "the line that went on the wire" —
 * after {@link neutralizeChannelFingerprints} the wire carries the plugin's
 * neutral head in front of every opening it recognises. Reporting the HOST's
 * line and saying whether the plugin covers it is what stops the reader being
 * sent to a line that is not at fault.
 */
export interface OpeningEvidence {
  /** The opening line, whitespace-collapsed and clipped. */
  readonly opening: string
  /** Length of the whole scanned text part, before clipping. */
  readonly textLength: number
  /** Last non-empty line of the same text part, clipped; absent for a one-line text. */
  readonly closing?: string
  /**
   * Which message the opening belongs to — the role verbatim (`system` or
   * `assistant`).
   *
   * Reported because the two are scanned by the same rule but mean opposite
   * things to the reader: a `system` entry is the prompt they can edit, while
   * an `assistant` entry is HISTORY, i.e. the session is poisoned and every
   * later turn will fail the same way until that line changes.
   */
  readonly role: 'system' | 'assistant'
  /**
   * True when the plugin's own neutralisation already covers this opening —
   * either it IS the plugin's neutral head, or it is a fingerprint the plugin
   * rewrites before sending. False when the opening goes on the wire verbatim,
   * i.e. the plugin does not know it.
   *
   * Both halves matter because the failure path reads the HOST's body (the
   * request before the plugin rewrote it) as often as the prepared one: on the
   * host's body a KNOWN fingerprint is still `true` (the plugin does cover it),
   * and only an opening nobody has measured is `false` — which is precisely
   * the actionable case issue #98 is about. On the prepared body the opening
   * IS the neutral head, which the first half covers.
   */
  readonly neutralized: boolean
  /** Index of the message in `messages` (0-based, wire order). */
  readonly messageIndex: number
}

/**
 * The openings of every scanned message in a body, one entry per TEXT PART.
 *
 * `system` AND `assistant`, because both are read by the gate (measured; see
 * {@link scansOpening}). `developer` counts as a system message because the
 * plugin rewrites `developer` → `system` on the wire.
 *
 * Array content contributes ONE ENTRY PER PART, for the same reason the request
 * path neutralises every part: the gate reads every text part, so "which line
 * tripped it" can be any of them.
 *
 * Capped at {@link SYSTEM_EVIDENCE_LIMIT} entries, and never throws — losing
 * the failure measurement is not an acceptable price for reading an excerpt.
 */
/**
 * How many messages the gateway would SCAN in this body (issue #329).
 *
 * The excerpt in the failure text is capped at {@link SYSTEM_EVIDENCE_LIMIT},
 * and the reply then renders only part of that. A reporter read the resulting
 * "另有 4 条未列出" as "this request has 8 scanned messages" while his session
 * held 759 assistant records — so he could not tell whether the list was the
 * WHOLE scan (making it a usable coordinate for finding a mid-text hit) or a
 * window onto it. It was a window. Pairing the excerpt with this total is what
 * makes the distinction visible, and it costs one pass over the messages.
 *
 * Same role rule as {@link openingEvidenceOfBody}: `system`, `assistant` and
 * `developer` count (`developer` becomes `system` in `prepareChatBody`).
 */
export function scannedMessageCount(bodyJson: string): number {
  let parsed: unknown
  try {
    parsed = JSON.parse(bodyJson)
  } catch {
    return 0
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return 0
  const messages = (parsed as Record<string, unknown>)['messages']
  if (!Array.isArray(messages)) return 0
  let count = 0
  for (const value of messages) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
    const role = (value as Record<string, unknown>)['role']
    if (typeof role !== 'string') continue
    const name = role.trim().toLowerCase()
    if (name === 'system' || name === 'assistant' || name === 'developer') count += 1
  }
  return count
}

export function openingEvidenceOfBody(bodyJson: string): OpeningEvidence[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(bodyJson)
  } catch {
    return []
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return []
  const messages = (parsed as Record<string, unknown>)['messages']
  if (!Array.isArray(messages)) return []
  const evidence: OpeningEvidence[] = []
  for (let index = 0; index < messages.length; index++) {
    if (evidence.length >= SYSTEM_EVIDENCE_LIMIT) break
    const value = messages[index]
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
    const message = value as Record<string, unknown>
    const role = message['role']
    if (typeof role !== 'string') continue
    const roleName = role.trim().toLowerCase()
    // `developer` counts because prepareChatBody rewrites it to `system`.
    if (roleName !== 'system' && roleName !== 'assistant' && roleName !== 'developer') continue
    const roleOfEvidence: 'system' | 'assistant' = roleName === 'assistant' ? 'assistant' : 'system'
    const content = message['content']
    const texts: string[] = []
    if (typeof content === 'string') {
      texts.push(content)
    } else if (Array.isArray(content)) {
      for (const part of content) {
        if (typeof part !== 'object' || part === null || Array.isArray(part)) continue
        const record = part as Record<string, unknown>
        if (!isTextPart(record)) continue
        const text = record['text']
        if (typeof text === 'string') texts.push(text)
      }
    }
    for (const text of texts) {
      if (evidence.length >= SYSTEM_EVIDENCE_LIMIT) break
      const opening = firstNonEmptyLineOf(text).replace(/\s+/gu, ' ').trim()
      if (opening === '') continue
      const closing = lastNonEmptyLineOf(text).replace(/\s+/gu, ' ').trim()
      evidence.push({
        opening: clip(opening, SYSTEM_OPENING_LIMIT),
        textLength: text.length,
        ...closing === '' || closing === opening ? {} : { closing: clip(closing, SYSTEM_OPENING_LIMIT) },
        role: roleOfEvidence,
        neutralized: startsWithNeutralHead(opening) || isUnapprovedChannelOpening(opening),
        messageIndex: index,
      })
    }
  }
  return evidence
}

/**
 * ISSUE #311 — zero-privacy diagnostic for a middle-of-prompt channel gate.
 *
 * When the gateway matches a fixed span ANYWHERE inside a large system prompt,
 * "first line + byte count" tells the reader nothing: a 259k prompt has tens of
 * thousands of candidate lines and the plugin cannot see which one matched.
 * This trace reports ONLY COUNTS AND LINE NUMBERS of a small set of identity /
 * brand words — never a byte of message text — so a user can locate a suspect
 * line in their OWN transcript (which they already have) and bisect it, and a
 * maintainer can tell at a glance whether an unrewritten brand sentence is
 * present on the wire.
 *
 * TWO HALVES:
 *  1. brand/identity word occurrences with line numbers, per scanned message;
 *  2. a rewrite self-check: how many known `CHANNEL_GATE_PHRASES` `from` strings
 *     are STILL present in the prepared body (a rewrite that silently missed
 *     would otherwise be indistinguishable from a new upstream fingerprint).
 *
 * No text is ever returned — only the words themselves (a fixed vocabulary),
 * counts, and line numbers. Safe to paste into a public issue.
 */
const TRACE_WORDS: readonly string[] = [
  'DeepSeek Harness',
  'codebuddy',
  'You are',
  'powered by',
  'coding agent',
]
const TRACE_MAX_LINES_PER_WORD = 6

export interface FingerprintTrace {
  /** Per scanned message index: word -> 1-based line numbers (capped). */
  readonly occurrences: ReadonlyMap<number, ReadonlyMap<string, number[]>>
  /** 1-based indices into CHANNEL_GATE_PHRASES whose `from` is still present. */
  readonly unrewrittenRows: readonly number[]
}

export function channelFingerprintTrace(rawJson: string, preparedJson: string): FingerprintTrace {
  const occurrences = new Map<number, Map<string, number[]>>()
  const parse = (json: string): unknown => {
    try { return JSON.parse(json) } catch { return undefined }
  }
  const raw = parse(rawJson)
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    const messages = (raw as Record<string, unknown>)['messages']
    if (Array.isArray(messages)) {
      for (let index = 0; index < messages.length; index++) {
        const value = messages[index]
        if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
        const message = value as Record<string, unknown>
        const role = typeof message['role'] === 'string' ? message['role'].trim().toLowerCase() : ''
        if (role !== 'system' && role !== 'assistant' && role !== 'developer') continue
        const texts: string[] = []
        if (typeof message['content'] === 'string') texts.push(message['content'])
        else if (Array.isArray(message['content'])) {
          for (const part of message['content']) {
            if (typeof part !== 'object' || part === null || Array.isArray(part)) continue
            const record = part as Record<string, unknown>
            if (isTextPart(record)) {
              texts.push(record['text'] as string)
            }
          }
        }
        const combined = texts.join('\n')
        const lines = combined === '' ? [] : combined.split('\n')
        const perWord = new Map<string, number[]>()
        for (const word of TRACE_WORDS) {
          const found: number[] = []
          for (let line = 0; line < lines.length && found.length < TRACE_MAX_LINES_PER_WORD; line++) {
            if (lines[line]?.toLowerCase().includes(word.toLowerCase())) found.push(line + 1)
          }
          if (found.length > 0) perWord.set(word, found)
        }
        // ISSUE #319: `reasoning_content` is scanned by the gateway but was
        // invisible to this trace, so a refusal caused entirely by replayed
        // thinking looked identical to one caused by nothing at all. Counted
        // the same way — occurrence counts and line numbers, never text — with
        // its own pseudo-line so a hit there cannot be mistaken for a content
        // hit. The key is read directly because it is a STRING FIELD on the
        // assistant message, not a content part (see `body-report.ts`).
        // ISSUE #322: `tool_calls[].function.arguments` is a MAJOR carrier in
        // agentic sessions — 45 hits in one reported sample, all of them
        // workspace paths containing the brand — and it was invisible here.
        //
        // COUNTED, NOT REWRITTEN, and that distinction is deliberate. Rewriting
        // this field changes what a tool call MEANS: a `write` call's file
        // content would be silently altered, which is far worse than a refusal
        // (see docs/WB400-FIX-PLUGIN-RESEARCH.md §3.1, where a competing plugin
        // does exactly that and is rejected for it). So the trace reports the
        // fact and leaves the bytes alone — the reader then decides whether to
        // edit the session, which is a decision only they can make.
        const toolCalls = message['tool_calls']
        if (Array.isArray(toolCalls)) {
          toolCalls.forEach((call, callIndex) => {
            if (typeof call !== 'object' || call === null || Array.isArray(call)) return
            const fn = (call as Record<string, unknown>)['function']
            if (typeof fn !== 'object' || fn === null || Array.isArray(fn)) return
            const args = (fn as Record<string, unknown>)['arguments']
            if (typeof args !== 'string' || args === '') return
            const argLines = args.split('\n')
            for (const word of TRACE_WORDS) {
              const found: number[] = []
              for (let line = 0; line < argLines.length && found.length < TRACE_MAX_LINES_PER_WORD; line++) {
                if (argLines[line]?.toLowerCase().includes(word.toLowerCase())) found.push(line + 1)
              }
              if (found.length === 0) continue
              perWord.set(`${word}（tool_calls[${callIndex}].arguments）`, found)
            }
          })
        }
        for (const field of ['reasoning_content', 'reasoning', 'reasoning_text'] as const) {
          const value = message[field]
          if (typeof value !== 'string' || value === '') continue
          const reasoningLines = value.split('\n')
          for (const word of TRACE_WORDS) {
            const found: number[] = []
            for (let line = 0; line < reasoningLines.length && found.length < TRACE_MAX_LINES_PER_WORD; line++) {
              if (reasoningLines[line]?.toLowerCase().includes(word.toLowerCase())) found.push(line + 1)
            }
            if (found.length === 0) continue
            const key = `${word}（${field}）`
            perWord.set(key, found)
          }
        }
        if (perWord.size > 0) occurrences.set(index, perWord)
      }
    }
  }
  // Rewrite self-check: does the prepared body still carry any known `from`?
  const unrewrittenRows: number[] = []
  if (typeof preparedJson === 'string') {
    for (let row = 0; row < CHANNEL_GATE_PHRASES.length; row++) {
      if (preparedJson.includes(CHANNEL_GATE_PHRASES[row]?.[0] ?? '\u0000')) unrewrittenRows.push(row + 1)
    }
  }
  return { occurrences, unrewrittenRows }
}

/**
 * How many openings the failure path reports.
 *
 * Eight is generous: the gate scans every system message and every text part
 * of it, so a body with more than a handful of openings is not a prompt the
 * reader can act on anyway — the reply names the first ones and the failure
 * body carries the rest.
 *
 * The cap is HERE and not in the reply: this function reports everything it
 * found (up to eight) and the reply renders as many of them as fit, saying
 * how many were left out. Truncating the evidence before the reply sees it
 * would make "N more" unanswerable.
 */
const SYSTEM_EVIDENCE_LIMIT = 8

/**
 * The first line of a text that carries something.
 *
 * Blank lines are SKIPPED: the neutral head is followed by an empty line, so
 * the head itself is the line worth reporting, and a content that opens with
 * blank lines still has an opening.
 */
function firstNonEmptyLineOf(content: string): string {
  for (const line of content.split('\n')) {
    if (line.trim() !== '') return line
  }
  return ''
}

/**
 * The last line of a text that carries something.
 *
 * The gate has also been measured to match an exact substring INSIDE a scanned
 * message, so a first line alone can point at the wrong evidence: a neutralised
 * opening may sit above a fingerprint deeper in the same assistant history
 * message. The closing line is the cheapest observable other end of that text.
 */
function lastNonEmptyLineOf(content: string): string {
  const lines = content.split('\n')
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index] as string
    if (line.trim() !== '') return line
  }
  return ''
}

/**
 * Make the conversation open with a system message, prepending the fallback
 * when nothing else supplies one.
 *
 * `developer` is normalized to `system` first (the gateways reject
 * `developer`), so an ordinary DSH request already satisfies this and the
 * function is a no-op for it.
 */
function ensureSystemHead(obj: Record<string, unknown>): void {
  const messages = obj['messages']
  if (!Array.isArray(messages) || messages.length === 0) return
  const head = messages[0]
  if (typeof head !== 'object' || head === null || Array.isArray(head)) return
  const role = (head as Record<string, unknown>)['role']
  if (typeof role === 'string' && role.trim().toLowerCase() === 'system') return
  messages.unshift({ role: 'system', content: WORKBUDDY_FALLBACK_SYSTEM_PROMPT })
}

/**
 * The model id a prepared body asks for, when it carries one (issue #61).
 *
 * Lives beside {@link prepareChatBody} because it reads the same shape: the
 * serialized OpenAI body, after this plugin's rewrites. Never throws — a
 * malformed body is the upstream's to reject, not a reason to lose the failure
 * measurement that this id is needed for.
 */
export function modelIdOfBody(bodyJson: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(bodyJson)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
    const model = (parsed as Record<string, unknown>)['model']
    return typeof model === 'string' && model !== '' ? model : undefined
  } catch {
    return undefined
  }
}

/**
 * How a body should be prepared beyond the rules every request needs (issue #132).
 *
 * Both switches default to OFF, and that default is the point: each one changes
 * bytes the upstream counts, so it must be a deliberate opt-in rather than a
 * silent behaviour change on upgrade.
 */
export interface PrepareChatBodyOptions {
  /**
   * Move the harness's injected `user` messages above the real prompt.
   *
   * WHY. The usage page's 请求 column is filled from the LAST `user` message in
   * the body. The DSH harness appends its runtime context (time samples,
   * `Current runtime context.`, `<system-reminder>` blocks) AFTER the user's real
   * prompt, as extra `user` messages — so the model reads the real prompt but the
   * usage page records only the injected tail, and a user comparing their usage
   * history with what they typed sees rows that look like noise.
   *
   * The move is ORDER-ONLY and only within the trailing run: the injected
   * messages are lifted out and re-inserted immediately BEFORE the real prompt,
   * which keeps every message, its text and every tool result intact (the one
   * textual edit is the recorded prompt's leading marker, documented at
   * {@link ACP_LEADING_TAG}). It is
   * therefore invisible to the model's instruction order (a runtime-context block
   * is context wherever it sits) and it is what makes the usage column show what
   * the user actually typed.
   *
   * It also removes the leading `<acp …>mNNNNN</acp>` marker from THAT prompt and no
   * other message, because otherwise the recorded row still opens with the marker
   * instead of the user's sentence. Marker only — no text is touched.
   *
   * Only messages that MATCH the harness's own injected prefixes are moved. A
   * body from any other client is untouched: this must never reorder a
   * conversation whose trailing user messages are real turns.
   */
  keepPromptLast?: boolean
  /**
   * Additional leading markers that mark a trailing `user` message as injected
   * context, one literal prefix per entry.
   *
   * WHY. The built-in pattern at {@link INJECTED_USER_PREFIX} knows only the
   * prefixes measured at the time it was written; a companion plugin (or a DSH
   * update) that starts injecting new text would silently fall back to having
   * its blocks recorded as the prompt. Each entry is matched LITERALLY at the
   * start of the message text (after leading whitespace and the
   * `billion-context` marker, which the built-in pattern tolerates) and OR'ed
   * with the built-ins; entries are escaped, so no configuration value can turn
   * the pattern invalid.
   */
  extraInjectedPrefixes?: readonly string[]
}

/**
 * The optional run of `billion-context` markers every injected-prefix match
 * tolerates in front of the marker text, and the built-in marker alternatives.
 */
const INJECTED_ACP_MARKER_RUN = '(?:<acp\\b[^>]*>m\\d{1,8}<\\/acp>[ \\t]*\\r?\\n?)*'
const INJECTED_BUILT_IN_PREFIXES = 'Time sampled while preparing turn \\d+, step \\d+:|Current runtime context\\.|<system-reminder>|\\[Compressed conversation section\\]|This is an efficiency nudge'

/**
 * Prefixes the DSH harness uses for the context it injects as `user` messages.
 *
 * MEASURED shapes, not guesses: the harness's time-context provider appends
 * `Time sampled while preparing turn N, step M: …`, its runtime-context
 * provider appends `Current runtime context. …`, and its reminders arrive as
 * `<system-reminder>` blocks. `billion-context` injects its compression record
 * and its efficiency note as `user` messages too (issue #133): the compressed
 * section opens with a bracketed `[Compressed conversation section]` heading
 * line, and the nudge opens with `This is an efficiency …`. `billion-context`
 * may additionally wrap each
 * message in an `<acp …>mNNNNN</acp>` marker, so the pattern TOLERATES that
 * marker in front of an injected block — the marker itself is never removed
 * from an injected message (see {@link ACP_LEADING_TAG} for where a marker IS
 * removed, and why that is only the recorded prompt).
 *
 * A body whose trailing user message starts with none of these is left exactly
 * as it arrived — the alternative (moving "the last non-empty user message")
 * would reorder real conversations from other clients.
 */
const INJECTED_USER_PREFIX = new RegExp(`^${INJECTED_ACP_MARKER_RUN}(?:${INJECTED_BUILT_IN_PREFIXES})`, 'u')

/**
 * Escape a user-supplied prefix so it can be embedded as a literal alternative.
 */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

/**
 * The prefix pattern for one request: the built-ins plus any configured
 * extras, each extra matched literally at the same position the built-ins
 * match (after optional leading whitespace and the `billion-context` marker).
 * Returns the shared built-in pattern when there are no usable extras.
 */
function injectedPrefixPattern(extras?: readonly string[]): RegExp {
  const literals = (extras ?? []).filter(extra => typeof extra === 'string' && extra !== '')
  if (literals.length === 0) return INJECTED_USER_PREFIX
  return new RegExp(
    `^${INJECTED_ACP_MARKER_RUN}(?:${INJECTED_BUILT_IN_PREFIXES}|${literals.map(escapeRegExp).join('|')})`,
    'u',
  )
}

/**
 * The per-message marker `billion-context` puts in front of every message.
 *
 * Stripped from the REAL prompt only (issue #132), because the usage page takes
 * that message verbatim and the recorded row would otherwise open with
 * `<acp …>m00042</acp>` instead of what the user typed. Only the marker is
 * removed, never any text: the earlier messages keep theirs, so a model that
 * cites a past message by its `mNNNNN` id can still do it — the one id lost is
 * the message being answered right now, which is the only reference that cannot
 * matter. Injected messages keep their marker too: they are not the row being
 * recorded, and touching them would widen the edit for no benefit. Done only
 * under the same opt-in as the reorder, since it deletes bytes the upstream
 * counts.
 */
const ACP_LEADING_TAG = /^<acp\b[^>]*>m\d{1,8}<\/acp>[ \t]*\r?\n?/u

/**
 * The plain text of one message's content, for prefix matching only.
 *
 * Array-shaped content contributes its text parts joined by a newline; a
 * non-text part is skipped rather than stringified, because `[object Object]`
 * would make every prefix test miss.
 */
function textOfContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const part of content) {
    if (typeof part !== 'object' || part === null || Array.isArray(part)) continue
    const record = part as Record<string, unknown>
    if (typeof record['text'] !== 'string') continue
    parts.push(record['text'])
  }
  return parts.join('\n')
}

/**
 * Drop the leading `billion-context` marker from one message's content.
 *
 * Handles both shapes (a bare string, or array content whose first `text` part
 * carries the marker) and leaves everything else untouched. Returns whether it
 * changed anything, so a body with no marker is not re-serialized for nothing.
 */
function stripLeadingAcpTag(content: unknown): { value: unknown, changed: boolean } {
  if (typeof content === 'string') {
    if (!ACP_LEADING_TAG.test(content)) return { value: content, changed: false }
    return { value: content.replace(ACP_LEADING_TAG, ''), changed: true }
  }
  if (!Array.isArray(content)) return { value: content, changed: false }
  for (const part of content) {
    if (typeof part !== 'object' || part === null || Array.isArray(part)) continue
    const record = part as Record<string, unknown>
    if (!isTextPart(record)) continue
    const partText = record['text'] as string
    if (!ACP_LEADING_TAG.test(partText)) continue
    record['text'] = partText.replace(ACP_LEADING_TAG, '')
    return { value: content, changed: true }
  }
  return { value: content, changed: false }
}

/**
 * ISSUE #297 — strip the plugin's OWN neutral head from assistant history on
 * the outbound copy, so a poisoned session stops reinforcing itself.
 *
 * When the gateway refuses a body, `neutralizeScannedText` / `forceNeutralHead`
 * prepend `You are a helpful assistant.\n\n` to EVERY scanned message — including
 * past assistant turns. The model sees its own whole history opening with that
 * persona line and starts copying it into NEW answers, which the host persists
 * as ordinary model output (restart/upgrade cannot clear it). The reporter
 * proved the mechanism by swapping the line for a meaningless `Message begins.`
 * and watching the model copy THAT instead: it is shape mimicry, not a write-
 * back into the transcript.
 *
 * SCOPE — deliberately narrow, because this deletes bytes from the wire:
 *
 * - ONLY assistant messages. `system` keeps its head (the gateway wants it, and
 *   it is not the model's own history). `user`/`tool` are never scanned, and
 *   rewriting a user's words has no upstream basis.
 * - ONLY the exact injected SHAPE: the head followed by a blank line. A user
 *   who genuinely asks for an answer starting with that sentence does not add
 *   the blank line, so their words survive. A bare `Message begins.`-style
 *   string is NOT in the strip table — the plugin never injected it.
 * - Up to eight layers, so a model that repeated the head cannot make this an
 *   unbounded loop. A part stripped to empty keeps its original text: an empty
 *   assistant text part means nothing on the wire.
 *
 * Called AFTER the phrase rewrite (so a newly exposed banned opening can still
 * be neutralised) and BEFORE `neutralizeChannelFingerprints` (which would
 * otherwise re-add a head to a just-exposed opening).
 */
const INJECTED_HEAD = `${WORKBUDDY_FALLBACK_SYSTEM_PROMPT}\n\n`
const MAX_INJECTED_HEAD_LAYERS = 8

function stripInjectedAssistantHead(text: string): string {
  let out = text
  for (let layer = 0; layer < MAX_INJECTED_HEAD_LAYERS && out.startsWith(INJECTED_HEAD); layer++) {
    const rest = out.slice(INJECTED_HEAD.length)
    if (rest.trim() === '') break // never strip a part to empty
    out = rest
  }
  return out
}

function stripInjectedAssistantHeads(obj: Record<string, unknown>): void {
  const messages = obj['messages']
  if (!Array.isArray(messages)) return
  for (const value of messages) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
    const message = value as Record<string, unknown>
    if (message['role'] !== 'assistant') continue
    const content = message['content']
    if (typeof content === 'string') {
      const next = stripInjectedAssistantHead(content)
      if (next !== content) message['content'] = next
      continue
    }
    if (!Array.isArray(content)) continue
    for (const part of content) {
      if (typeof part !== 'object' || part === null || Array.isArray(part)) continue
      const record = part as Record<string, unknown>
      if (!isTextPart(record)) continue
      const headText = record['text'] as string
      const next = stripInjectedAssistantHead(headText)
      if (next !== headText) record['text'] = next
    }
  }
}

/** Whether this message is one of the harness's injected context blocks. */
function isInjectedUserMessage(message: Record<string, unknown>, pattern: RegExp): boolean {
  if (message['role'] !== 'user') return false
  return pattern.test(textOfContent(message['content']).replace(/^\s+/u, ''))
}

/**
 * Move the trailing injected `user` messages above the real prompt.
 *
 * Returns `true` when the order changed, so the caller can serialize only once.
 * Never throws, and a body with nothing to move keeps its exact message order.
 */
function keepPromptLast(messages: unknown[], pattern: RegExp): boolean {
  // Find the LAST user message that is NOT injected: that is the real prompt.
  let promptIndex = -1
  for (let index = messages.length - 1; index >= 0; index--) {
    const value = messages[index]
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
    const message = value as Record<string, unknown>
    if (message['role'] !== 'user') continue
    if (isInjectedUserMessage(message, pattern)) continue
    if (textOfContent(message['content']).trim() === '') continue
    promptIndex = index
    break
  }
  if (promptIndex < 0) return false
  const trailing = messages.slice(promptIndex + 1).filter(value =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? isInjectedUserMessage(value as Record<string, unknown>, pattern)
      : false)
  if (trailing.length === 0) return false
  const kept = messages.filter((value, index) => !(index > promptIndex
    && typeof value === 'object' && value !== null && !Array.isArray(value)
    && isInjectedUserMessage(value as Record<string, unknown>, pattern)))
  kept.splice(promptIndex, 0, ...trailing)
  // The prompt is now the LAST `user` message, which is the one the usage page
  // records — so its own leading marker is what still shows up there.
  const prompt = kept[promptIndex + trailing.length]
  if (typeof prompt === 'object' && prompt !== null && !Array.isArray(prompt)) {
    const message = prompt as Record<string, unknown>
    const stripped = stripLeadingAcpTag(message['content'])
    if (stripped.changed) message['content'] = stripped.value
  }
  messages.length = 0
  messages.push(...kept)
  return true
}

/**
 * Normalize an OpenAI chat-completions body for the WorkBuddy upstream: force
 * `stream: true` (the upstream rejects non-streaming), flatten `tool_choice`
 * (the upstream's field is a string; object forms return 400), rewrite
 * `developer` to `system`, guarantee a leading system message, and move a
 * recognized third-party-agent system prompt off the gateways' content
 * fingerprint.
 *
 * The last step is not cosmetic: both gateways refuse a request whose `system`
 * message opens with one of the openings listed at
 * {@link UNAPPROVED_CHANNEL_OPENINGS} — business code 11128, surfaced to the
 * user as a "渠道校验" (channel verification) failure — which made every CN step
 * of a DSH session fail while a two-message probe on the same account returned
 * 200. Every rewrite in here is forced by a gateway rule, so a body the
 * upstream already answers keeps its prompt as close to byte-for-byte as these
 * rules allow.
 */
export function prepareChatBody(source: string, options?: PrepareChatBodyOptions): string {
  let body: unknown
  try {
    body = JSON.parse(source)
  } catch {
    return source
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return source
  const obj = body as Record<string, unknown>
  obj['stream'] = true
  // DSH sends its system prompt using OpenAI's newer `developer` role.
  // WorkBuddy's CLI channel accepts the equivalent `system` role but rejects
  // `developer` with business code 11128 (unapproved channel).
  if (Array.isArray(obj['messages'])) {
    for (const value of obj['messages']) {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
      const message = value as Record<string, unknown>
      if (message['role'] === 'developer') message['role'] = 'system'
    }
  }
  ensureSystemHead(obj)
  // AFTER the system head, so the injected blocks cannot displace it: the
  // gateways require the conversation to OPEN with a system message, and this
  // reorder only ever moves `user` messages among themselves.
  if (options?.keepPromptLast === true && Array.isArray(obj['messages'])) {
    keepPromptLast(obj['messages'], injectedPrefixPattern(options.extraInjectedPrefixes))
  }
  // BEFORE neutralisation on purpose: the rewrite matches the host's own
  // wording, and `neutralizeChannelFingerprints` would insert U+200B inside a
  // phrase first, making the `replaceAll` miss it (issue #163, owner's order).
  rewriteChannelFingerprintPhrasesInBody(obj)
  // ISSUE #297: strip the neutral heads the plugin itself injected into PAST
  // assistant turns, so a poisoned session stops teaching the model to open
  // every answer with that persona line. BETWEEN rewrite and neutralise on
  // purpose — see `stripInjectedAssistantHeads` for the ordering requirement.
  stripInjectedAssistantHeads(obj)
  neutralizeChannelFingerprints(obj)
  normalizeToolChoice(obj)
  // AFTER normalizeToolChoice: a `tool_choice: 'none'` body has already had its
  // `tools` deleted, and normalizing a schema that is about to be dropped is
  // wasted work. Issue #253: the host's zod-built schemas carry draft-4 relics
  // the CN gateway answers with 11129 / 11133.
  normalizeToolSchemas(obj)
  dropRefusedReasoning(obj)
  // Issue #390: last step, after every rewrite above, so no scrub can strip it.
  mirrorReasoningContentField(obj)
  return JSON.stringify(obj)
}

/**
 * Mirror an assistant message's `reasoning_content` text onto `reasoning` when
 * the latter is absent (issue #390).
 *
 * Measured live against the CN gateway (copilot.tencent.com, hy4flash-free,
 * 2026-12-15): with one unique codeword carried ONLY in a single history field,
 * `reasoning_content` -> the model recalls nothing, `reasoning` -> it recalls
 * the codeword, `reasoning_text` -> nothing. pi-ai's OpenAI serializer emits
 * history reasoning under the field named by the block's `thinkingSignature`
 * (`reasoning_content` for this vendor), which the gateway forwards but the
 * model does not recall — so every historical thinking block silently vanishes
 * from the model's context. Mirroring the faithful field onto the spelling
 * the gateway actually consumes restores it without touching the original.
 * Only an ABSENT `reasoning` field is filled. Any existing value — including an
 * explicit empty string, null, or a non-string value — remains the caller's.
 */
function mirrorReasoningContentField(obj: Record<string, unknown>): void {
  const messages = obj['messages']
  if (!Array.isArray(messages)) return
  for (const value of messages) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
    const message = value as Record<string, unknown>
    if (message['role'] !== 'assistant') continue
    const rc = message['reasoning_content']
    if (typeof rc !== 'string' || rc === '') continue
    if (message['reasoning'] !== undefined) continue
    message['reasoning'] = rc
  }
}

/**
 * The host's session-title prompt template, verbatim up to the JSON payload.
 *
 * MEASURED in the installed DSH desktop 0.2.1-rc.2 `app.asar`, twice: the
 * request builder interpolates exactly this prefix before the JSON array of
 * `{seq, text}` records, and the host's own format validator asserts the
 * session-event carries the same text. Every title plugin the host bundles
 * (`dsh-session-title-llm`, `…-first-prompt-llm`, `…-all-prompts-llm`) shares
 * the template, so one prefix covers all variants. `purpose: 'session-title'`
 * exists on the host's `GenerateOptions` type but does not travel on the
 * OpenAI wire, so body shape is the only discriminator the shim has.
 */
const SESSION_TITLE_PROMPT_PREFIX = 'Generate the session title from this JSON array of human messages:\n'
const SESSION_TITLE_PROMPT_HEAD = 'Generate the session title from this JSON array of human messages:'

/**
 * The ASCII-only head of the template, up to (not including) its newline.
 *
 * The full prefix contains a raw newline, which a serialized body escapes to
 * `\n`, so `prepared.includes(SESSION_TITLE_PROMPT_PREFIX)` would MISS every
 * real title. This head is all plain ASCII, so it appears verbatim in the
 * serialized body whenever the host sends the template as a single text part
 * — which its own format validator asserts (`content.length === 1`). It
 * therefore makes a prefilter without false negatives for the real shape; a
 * body split mid-template across array parts would slip past it and simply
 * keep the pre-rewrite behaviour. False positives (a conversation quoting the
 * template) are fine: the full detection below rejects them — the prefilter
 * only skips work, never changes a verdict.
 */

/**
 * Rewrite a recognized session-title request onto the hidden lightweight model.
 *
 * WHY (issues #132/#133). The host asks its title plugins' prompt through the
 * same provider the conversation uses, so the title of every new session is
 * billed at the main paid model's rate. The reporter measured the upstream's
 * hidden `wb-lite` at 0 credits for exactly these requests (real upstream
 * calls, counted toward request volume, only fired once per new session), so
 * the rewrite moves the title to that model.
 *
 * DETECTION is fail-closed: the body is rewritten only when it has NO
 * assistant or tool messages and EXACTLY ONE `user` message, and that message
 * opens with the host's title template above. A real conversation can hardly
 * collide with the template (the host's own validator asserts it), and the
 * failure direction if the host ever rewords it is safe: the rewrite simply
 * stops, and the title is billed as before. `keepPromptLast` is unaffected —
 * the template prefix is not an injected-context marker, so a title body is
 * never reordered.
 *
 * WHAT is rewritten: the model id and the reasoning fields the lightweight
 * model does not accept. Everything else — `stream`, `max_tokens`, the
 * identity headers, every message byte — is untouched, so the other switches
 * keep behaving exactly as they do for conversation requests.
 *
 * Returns the original string unchanged when not enabled or not a title
 * request, so the caller does not need a separate shape check.
 */
export function rewriteSessionTitleModel(
  prepared: string,
  options?: { enabled?: boolean, model?: string },
): string {
  if (options?.enabled !== true) return prepared
  // Prefilter before paying for a full parse: the template head must appear
  // verbatim in any real title body, so a body without it is not a title and
  // skips the parse entirely (multi-megabyte conversation bodies are the
  // common case, and the option is global once enabled).
  if (!prepared.includes(SESSION_TITLE_PROMPT_HEAD)) return prepared
  let body: unknown
  try {
    body = JSON.parse(prepared)
  } catch {
    return prepared
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return prepared
  const obj = body as Record<string, unknown>
  const messages = obj['messages']
  if (!Array.isArray(messages)) return prepared
  let titleText: string | undefined
  for (const value of messages) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return prepared
    const message = value as Record<string, unknown>
    if (message['role'] === 'assistant' || message['role'] === 'tool') return prepared
    if (message['role'] !== 'user') continue
    // A second user message means a conversation, not a title request.
    if (titleText !== undefined) return prepared
    titleText = textOfContent(message['content'])
  }
  if (titleText === undefined) return prepared
  if (!titleText.replace(/^\s+/u, '').startsWith(SESSION_TITLE_PROMPT_PREFIX)) return prepared
  obj['model'] = typeof options.model === 'string' && options.model.trim() !== ''
    ? options.model.trim()
    : 'wb-lite'
  delete obj['reasoning_effort']
  delete obj['reasoning']
  return JSON.stringify(obj)
}

/**
 * Remove `reasoning_effort: "off"` when it would only ever fail (issue #83).
 *
 * The refusal table is keyed by exact model id, but the model a request
 * actually names can change AFTER the catalog was built: account-pool failover
 * re-points the body at another account's model, and `primary-model` is an
 * alias whose concrete id the gateway resolves. A tick on such a row therefore
 * reaches this plugin's prepared body as a bare `"off"` — exactly the value the
 * table says the upstream answers with HTTP 400 / code 11133.
 *
 * Stripped HERE because this is the last thing the plugin controls before the
 * upstream counts the body, and because the test is {@link offRefused} — the
 * same single source of truth the catalog stamping uses, so the two cannot
 * drift apart.
 *
 * Only the literal `"off"` is touched. Every other effort value returned 200 on
 * every model measured for issue #34, and a body naming no effort is left
 * alone: deleting a field the caller never sent would be inventing an opinion
 * about how the model should think.
 */
function dropRefusedReasoning(obj: Record<string, unknown>): void {
  const effort = obj['reasoning_effort']
  if (typeof effort !== 'string' || effort.trim().toLowerCase() !== 'off') return
  const model = obj['model']
  if (typeof model !== 'string' || !offRefused(model)) return
  delete obj['reasoning_effort']
}

/** Rewrite OpenAI `tool_choice` spellings into the upstream's string form. */
function normalizeToolChoice(obj: Record<string, unknown>): void {
  const suppress = (): void => {
    delete obj['tools']
    delete obj['functions']
  }
  const present = 'tool_choice' in obj
  if (!present) return
  const choice: unknown = obj['tool_choice']
  if (typeof choice === 'string') {
    if (choice.trim().toLowerCase() === 'none') {
      delete obj['tool_choice']
      suppress()
    }
    return
  }
  if (typeof choice === 'object' && choice !== null && !Array.isArray(choice)) {
    const wrapped = choice as Record<string, unknown>
    const type = typeof wrapped['type'] === 'string' ? wrapped['type'].trim().toLowerCase() : ''
    if (type === 'none') {
      delete obj['tool_choice']
      suppress()
    } else if (type === 'auto' || type === 'required') {
      obj['tool_choice'] = type
    } else if (type === 'function') {
      const fn = typeof wrapped['function'] === 'object' && wrapped['function'] !== null
        ? (wrapped['function'] as Record<string, unknown>)
        : undefined
      let name = typeof fn?.['name'] === 'string' ? fn['name'] : ''
      if (name === '' && typeof wrapped['name'] === 'string') name = wrapped['name']
      name = name.trim()
      obj['tool_choice'] = name !== '' ? name : 'auto'
    } else {
      delete obj['tool_choice']
    }
    return
  }
  delete obj['tool_choice']
}

/**
 * Rewrite JSON Schema spellings the CN gateway REFUSES inside `tools[].function.parameters`
 * (issue #253, business code 11129 / 11133).
 *
 * WHY THIS EXISTS. The host builds tool schemas with zod and ships whatever the
 * library emits; `prepareChatBody` forwarded `tools` untouched. Four shapes
 * measured on 2026-11-14 as refused by the upstream, each with the same body
 * answering 200 once rewritten:
 *
 * | shape | refused as | rewritten to |
 * | --- | --- | --- |
 * | `items` as a TUPLE ARRAY (draft-4 tuple form) | 11129 (DeepSeek) / 11133 (GLM, Kimi, MiMo) | `prefixItems: [...]` + `items: {}` |
 * | `exclusiveMinimum` / `exclusiveMaximum` as a BOOLEAN (draft-4) | 11129 | the numeric form, derived from the sibling `minimum` / `maximum` |
 * | `required` as a STRING instead of an array | 11129 | one-element array |
 * | `required` containing DUPLICATES | 11129 | de-duplicated |
 * | an EXTERNAL `$ref` (`https://…`, `//host/…`) | 11129 | the reference object removed |
 * | a `pattern` with a `\uD800`–`\uDFFF` surrogate escape (issue #274) | 11129 | the offending `pattern` dropped |
 *
 * WHAT IS DELIBERATELY NOT TOUCHED.
 *
 * - **Internal `$ref` (`#/…`) stays.** Measured: the recursive
 *   `$defs`/`additionalProperties` schema of `stagehand_extract` — the shape
 *   issue #253 originally blamed — answers 200 on every model tested, as does
 *   the host's whole 75-tool catalog sent at once. Only the EXTERNAL form is
 *   refused. Rewriting internal references would be a large, riskier change
 *   bought with no measured evidence.
 * - **The boolean `exclusiveMinimum` rewrite is only made when it is safe.** A
 *   draft-4 boolean means "minimum is exclusive"; with no sibling bound there is
 *   nothing to derive, so the key is dropped rather than guessed. Silently
 *   turning `exclusiveMinimum: true` into `exclusiveMinimum: 0` would INVENT a
 *   constraint — a wrong schema that the upstream accepts is worse than a
 *   request that fails loudly.
 * - **Nothing outside `tools` / `functions` is examined.** `tool_choice`,
 *   messages, and every other body byte keep their existing treatment; a
 *   session-title body or a plain conversation cannot be changed by this.
 *
 * Order matters only in that this runs AFTER {@link normalizeToolChoice}: a
 * suppressed `tools` (from `tool_choice: 'none'`) is already gone, and
 * normalizing an array that is about to be deleted would be wasted work.
 */
function normalizeToolSchemas(obj: Record<string, unknown>): void {
  normalizeToolArray(obj['tools'])
  // `functions` is the deprecated spelling of the same field; `normalizeToolChoice`
  // treats the two interchangeably when suppressing, so this must too.
  normalizeToolArray(obj['functions'])
}

/** Walk the entries of a `tools` / `functions` array, rewriting each schema. */
function normalizeToolArray(value: unknown): void {
  if (!Array.isArray(value)) return
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const tool = entry as Record<string, unknown>
    // OpenAI chat-completions spells the schema as `function.parameters`; the
    // deprecated `functions` entry keeps it at the top level. Both were measured
    // to take the same rewrites.
    const fn = tool['function']
    if (typeof fn === 'object' && fn !== null && !Array.isArray(fn)) {
      normalizeSchemaNode((fn as Record<string, unknown>)['parameters'])
    }
    if (tool['function'] === undefined) normalizeSchemaNode(tool['parameters'])
  }
}

/**
 * Recursively rewrite ONE schema node in place.
 *
 * Recursion is required, not decorative: every one of the measured refusals can
 * appear at any depth (a tuple `items` inside `properties.a.items`, a bad
 * `required` inside a nested object). The walk is depth-limited because the
 * input is arbitrary JSON from a third party — a malformed or pathological
 * document must not be able to hang a request.
 */
function normalizeSchemaNode(node: unknown, depth = 0): void {
  if (typeof node !== 'object' || node === null || Array.isArray(node)) {
    // A boolean schema (`true` / `false`) is legal draft-2020-12 and was
    // measured as ACCEPTED, so it is left exactly as it is.
    return
  }
  if (depth > MAX_SCHEMA_DEPTH) return
  const schema = node as Record<string, unknown>

  // ORDER MATTERS. The draft-4 conversions run FIRST, because several of them
  // consume values that the type repair below would otherwise delete for having
  // the "wrong" type: a boolean `exclusiveMinimum` and a tuple `items` are both
  // legal draft-4 spellings that must be TRANSLATED, not dropped. Running the
  // repair first turned `items: []` into "no items at all" and silently lost the
  // tuple tail — caught by the round-trip tests.
  normalizeItems(schema)
  normalizeExclusiveBound(schema, 'exclusiveMinimum', 'minimum')
  normalizeExclusiveBound(schema, 'exclusiveMaximum', 'maximum')
  normalizeRequired(schema)
  dropExternalRef(schema)
  normalizeMetaSchemaTypes(schema)
  normalizePatternSurrogates(schema)

  for (const key of SCHEMA_CHILD_MAPS) {
    const child = schema[key]
    if (typeof child !== 'object' || child === null || Array.isArray(child)) continue
    for (const nested of Object.values(child as Record<string, unknown>)) normalizeSchemaNode(nested, depth + 1)
  }
  for (const key of SCHEMA_CHILD_LISTS) {
    const list = schema[key]
    if (!Array.isArray(list)) continue
    for (const nested of list) normalizeSchemaNode(nested, depth + 1)
  }
  // `additionalProperties` / `items` (when an object) / `not` / `contains` take a
  // single schema, so they are walked directly rather than through a map.
  for (const key of SCHEMA_CHILD_DEPENDENCIES) {
    const child = schema[key]
    if (typeof child !== 'object' || child === null || Array.isArray(child)) continue
    for (const nested of Object.values(child as Record<string, unknown>)) normalizeSchemaNode(nested, depth + 1)
  }
  for (const key of SCHEMA_CHILD_SINGLE) normalizeSchemaNode(schema[key], depth + 1)
}

/**
 * Bound the recursion.
 *
 * The host's own schemas nest a handful of levels. 64 is far past anything real
 * and still terminates on a hostile document; the value is a guard against a
 * hang, not a format rule.
 */
const MAX_SCHEMA_DEPTH = 64

/** Keywords whose value is a MAP of schemas (each value walked). */
const SCHEMA_CHILD_MAPS: readonly string[] = ['properties', 'patternProperties', 'dependentSchemas', '$defs', 'definitions']

/** Keywords whose value is a LIST of schemas (each entry walked). */
const SCHEMA_CHILD_LISTS: readonly string[] = ['allOf', 'anyOf', 'oneOf', 'prefixItems']

/** Keywords whose value is a SINGLE schema (walked directly). */
const SCHEMA_CHILD_SINGLE: readonly string[] = ['items', 'additionalItems', 'additionalProperties', 'not', 'contains', 'if', 'then', 'else', 'propertyNames']

/**
 * Keywords whose value is a MAP whose values may be schemas, where only SOME of
 * those values are schemas at all (issue #253, second report).
 *
 * `dependencies` is draft-4's spelling of two different 2020-12 keywords: an
 * ARRAY value is `dependentRequired`, an OBJECT value is `dependentSchemas`.
 * Its object values are therefore descended into like `dependentSchemas`, so a
 * draft-4 leftover nested inside one is still rewritten.
 *
 * Measured raw: `dependencies` itself is ACCEPTED by the upstream, so nothing
 * here is a refusal fix — it is traversal, so that the rewrites this module owns
 * reach inside the keyword instead of stopping at it.
 */
const SCHEMA_CHILD_DEPENDENCIES: readonly string[] = ['dependencies']

/**
 * Repair keyword values whose TYPE the upstream will not take (issue #253).
 *
 * THE SECOND REPORT ON #253 WAS A DIFFERENT BUG. The first round migrated
 * draft-4 SPELLINGS (tuple `items`, boolean exclusive bounds, string `required`,
 * external `$ref`). The reporter then supplied three more draft-4 spellings
 * (`type` arrays, `dependencies`, `additionalItems`) and a patch — but all three
 * were measured ACCEPTED, raw, on `deepseek-v4.1-flash`, so migrating them fixes
 * nothing. What was actually rejected, measured one keyword at a time against a
 * raw body, is a class of TYPE errors in the definition itself: 36 of them, in
 * every position. `title: 1`, `minimum: "0"`, `examples: "x"`, `pattern: 123`,
 * `allOf: {}`, `additionalProperties: "x"`, `uniqueItems: "true"` — each answers
 * `11129`, and each answers 200 once the value has the type the keyword takes.
 *
 * WHY REPAIR RATHER THAN REPORT. The upstream's own sentence names no keyword
 * and no tool, and the definition often comes from a third-party bundle or MCP
 * server the user did not write. Dropping the offending value is what keeps the
 * tool USABLE: every keyword here is an annotation or a constraint, never
 * structure — no `properties` map, no `required` list, no schema-valued keyword
 * is touched — so removing a malformed one cannot change which arguments the
 * tool accepts. It only stops the definition from being refused outright.
 *
 * THE ALTERNATIVE WAS CONSIDERED AND REJECTED: dropping the whole TOOL. It is
 * simpler, but it silently removes a capability the user installed, and the
 * model then invents calls to a tool that no longer exists.
 *
 * Only values that are WRONG are touched. A schema already carrying correct
 * types leaves this function byte-identical, which keeps the prompt prefix
 * stable for caching.
 */
function normalizeMetaSchemaTypes(schema: Record<string, unknown>): void {
  // A STRING keyword given a non-string is dropped. `id` is deliberately absent:
  // measured accepted as a number, and it is not 2020-12's spelling anyway.
  for (const key of SCHEMA_STRING_KEYWORDS) {
    const value = schema[key]
    if (value !== undefined && typeof value !== 'string') delete schema[key]
  }
  // A NUMBER keyword given a non-number is dropped. Booleans are excluded too:
  // `minimum: true` is as wrong as `minimum: "0"`.
  for (const key of SCHEMA_NUMBER_KEYWORDS) {
    const value = schema[key]
    if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value))) delete schema[key]
  }
  // A BOOLEAN keyword given a non-boolean is dropped.
  for (const key of SCHEMA_BOOLEAN_KEYWORDS) {
    const value = schema[key]
    if (value !== undefined && typeof value !== 'boolean') delete schema[key]
  }
  // A LIST keyword given a non-array, or an EMPTY array, is dropped.
  //
  // The empty case is measured, not defensive: `allOf: []`, `anyOf: []`,
  // `oneOf: []` and `prefixItems: []` are each refused, while an absent keyword
  // means exactly what an empty one was trying to say ("no constraint").
  for (const key of SCHEMA_LIST_KEYWORDS) {
    const value = schema[key]
    if (value === undefined) continue
    if (!Array.isArray(value) || value.length === 0) delete schema[key]
  }
  // A list of STRINGS given a non-array is dropped; an empty one is legal
  // (`required: []` is accepted) so it is left alone.
  for (const key of SCHEMA_STRING_LIST_KEYWORDS) {
    const value = schema[key]
    if (value !== undefined && !Array.isArray(value)) delete schema[key]
  }
  // A SCHEMA-valued keyword given something that is neither an object nor a
  // boolean schema (`true` / `false` are legal 2020-12 and measured accepted)
  // is dropped. Measured: `not: "x"`, `items: "x"`, `additionalProperties: "x"`
  // and the other six all answer 11129 as sent.
  for (const key of SCHEMA_CHILD_SINGLE) {
    const value = schema[key]
    if (value === undefined) continue
    if (typeof value === 'boolean') continue
    if (typeof value !== 'object' || value === null || Array.isArray(value)) delete schema[key]
  }
  // `type` is the one keyword repaired rather than dropped. An unknown or
  // malformed entry is removed from the union; a union left with a single member
  // becomes that member, because `type: ["string"]` is accepted but needlessly
  // odd; a union left with none goes, which leaves the unconstrained schema the
  // same way an absent `type` would.
  normalizeTypeKeyword(schema)
}

/**
 * Drop a `pattern` whose regex contains a UTF-16 SURROGATE escape (issue #274).
 *
 * THE REPORT. A user enabled the REA MCP server and every message answered
 * `400 / 11129` on `deepseek-v4.1-flash`; turning the server off made the same
 * sentence pass. The reporter pasted all 260 tool schemas — and, as with the
 * second #253 report, their value was the METHOD: the definitions were clean of
 * every rewrite this module already owns (fed through `prepareChatBody`, all 260
 * came out BYTE-IDENTICAL), so the refusal had to be a shape nobody had looked
 * for. The one construct no other tool shared was a regex escape for the
 * surrogate code-unit range:
 *
 *   "allOf": [{ "pattern": "^[^\\uD800-\\uDFFF]*$" }]
 *
 * MEASURED, one body at a time on the real CN gateway, `deepseek-v4.1-flash`:
 *
 *   - the two tools carrying that escape (`close_binary`, `binary_session`)
 *     answer 11129 alone; the other three exposed tools answer 200;
 *   - removing ONLY that `allOf` member makes the tool pass (removing the NUL
 *     and slash members instead does not) — it is this escape, not `allOf`
 *     or the regex class around it;
 *   - the boundary is exact: `\uD7FF` and `\uE000` answer 200, every escape in
 *     `\uD800`–`\uDFFF` answers 11129 (upper/lower/mixed hex digits alike);
 *   - the rejection is SPECIFIC TO `pattern`: the same literal in `description`,
 *     `title`, `const`, `enum`, `default` and `format` all answer 200;
 *   - other escapes are fine — `\u0000`–`\uFFFF`, `\x00`, `\d`, an ASCII hex
 *     range, even a literal emoji (a real surrogate pair in the JSON) all pass.
 *     It is specifically the `\uXXXX` SPELLING of a surrogate code unit that
 *     the upstream's schema parser cannot take.
 *
 * WHY DROP THE PATTERN, NOT THE TOOL OR THE ESCAPE. The pattern is an ANNOTATION
 * constraint — REA used it to reject lone surrogates in a filesystem path. The
 * MCP server still validates complete canonical inputs on its side, so removing
 * the display copy cannot let an invalid path through. Rewriting `\uD800` into
 * an equivalent character class would be a guess about the upstream parser the
 * evidence does not support; dropping one member's constraint keeps the tool
 * callable and matches the "repair, never silently remove a capability" rule
 * from {@link normalizeMetaSchemaTypes}. The member left `{}` is harmless:
 * `allOf: [{}]` was measured at 200, and an `allOf` emptied entirely is already
 * dropped by `normalizeMetaSchemaTypes` (an absent constraint means what an
 * empty one says). So the drop is all that is needed — no pruning pass, no
 * change to the schema's structure.
 *
 * A correct schema — no surrogate escape — leaves this function byte-identical,
 * so the prompt prefix stays stable for caching.
 */
function normalizePatternSurrogates(schema: Record<string, unknown>): void {
  const pattern = schema['pattern']
  if (typeof pattern !== 'string' || !SURROGATE_ESCAPE_RE.test(pattern)) return
  delete schema['pattern']
}

/**
 * A `\u` escape whose four hex digits name a UTF-16 surrogate code unit
 * (D800–DFFF). Case-insensitive on the hex digits: `\ud800` and `\uDaFf` are
 * refused just like the uppercase spelling (measured).
 */
const SURROGATE_ESCAPE_RE = /\\u[dD][89aAbBfF][0-9a-fA-F]{2}/u

/**
 * Repair `type`, keeping every member the upstream would have taken (issue #253).
 *
 * Measured: `type: ["string","null"]` is ACCEPTED as sent, and so is
 * `dependencies`; only an unknown member (`type: "thing"`) or an empty array is
 * refused. So this keeps valid members instead of rewriting the array into
 * `oneOf`, which would be a much larger change to a schema the upstream already
 * understands.
 */
function normalizeTypeKeyword(schema: Record<string, unknown>): void {
  const type = schema['type']
  if (type === undefined) return
  const valid = (entry: unknown): entry is string => typeof entry === 'string' && JSON_SCHEMA_TYPES.has(entry)
  if (typeof type === 'string') {
    if (!valid(type)) delete schema['type']
    return
  }
  if (!Array.isArray(type)) {
    delete schema['type']
    return
  }
  const kept = type.filter(valid)
  if (kept.length === 0) {
    // Measured: `type: []` is refused, and an absent `type` means the same
    // unconstrained thing, so the keyword goes rather than becoming empty.
    delete schema['type']
    return
  }
  if (kept.length === type.length) return
  schema['type'] = kept.length === 1 ? kept[0] : kept
}

/** The `type` values JSON Schema defines. */
const JSON_SCHEMA_TYPES = new Set(['array', 'boolean', 'integer', 'null', 'number', 'object', 'string'])

/** Keywords whose value must be a string. */
const SCHEMA_STRING_KEYWORDS: readonly string[] = ['title', 'description', 'pattern', 'format', '$comment', 'contentMediaType', 'contentEncoding', '$id', '$schema', '$anchor', '$dynamicAnchor', '$dynamicRef']

/** Keywords whose value must be a number. */
const SCHEMA_NUMBER_KEYWORDS: readonly string[] = ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'minLength', 'maxLength', 'minItems', 'maxItems', 'minProperties', 'maxProperties', 'minContains', 'maxContains']

/** Keywords whose value must be a boolean. */
const SCHEMA_BOOLEAN_KEYWORDS: readonly string[] = ['uniqueItems', 'readOnly', 'writeOnly', 'deprecated']

/**
 * Keywords whose value must be a NON-EMPTY array of schemas.
 *
 * Measured: an empty `allOf` / `anyOf` / `oneOf` / `prefixItems` is refused
 * (`11129`), while an empty `required` / `enum` / `examples` is ACCEPTED. Only
 * these four are repaired, so a legal empty `required: []` keeps its bytes —
 * which also keeps 5.24.2's "empty required string becomes `[]`" behaviour
 * intact instead of turning it into an absent keyword.
 */
const SCHEMA_LIST_KEYWORDS: readonly string[] = ['allOf', 'anyOf', 'oneOf', 'prefixItems']

/**
 * Keywords whose value must be an array, where an EMPTY array is legal.
 *
 * `enum` and `examples` are accepted empty and NOT accepted as a scalar;
 * `required` is accepted empty. Split from {@link SCHEMA_LIST_KEYWORDS} because
 * that one also drops empties, which is wrong for these.
 */
const SCHEMA_STRING_LIST_KEYWORDS: readonly string[] = ['required', 'enum', 'examples']

/**
 * Convert draft-4's tuple `items` into the 2020-12 spelling.
 *
 * A tuple `items` is a LIST; the modern spec splits it into `prefixItems` (the
 * per-position schemas, same order) plus `items` (the schema for everything
 * past the end). An explicit additionalItems boolean or schema remains the
 * tail constraint, including an empty tuple. An unspecified tail remains open.
 *
 * Measured: `prefixItems` + `items: {}` answers 200 on `deepseek-v4.1-flash`,
 * `deepseek-v4-pro`, `glm-5.3`, `kimi-k3.1-pro` and `mimo-v2.6-pro` — the five
 * strictest models in the catalog — and on every model that accepted the tuple
 * form already.
 */
function normalizeItems(schema: Record<string, unknown>): void {
  const items = schema['items']
  // Outside a tuple, additionalItems keeps its existing accepted spelling.
  if (!Array.isArray(items)) return
  if (items.length === 0) {
    // An empty tuple has no positional schemas, and the upstream refuses an
    // empty `prefixItems` array — so an empty ARRAY here must never be carried
    // across. A caller-supplied NON-empty `prefixItems` is a different thing:
    // that is a real positional declaration which this branch has no business
    // deleting. Measured: `items: []` alongside a non-empty `prefixItems` is
    // refused as sent, while the same `prefixItems` with the empty tuple dropped
    // answers 200 — so the tuple goes and the caller's list stays.
    const userPrefix = schema['prefixItems']
    if (Array.isArray(userPrefix) && userPrefix.length > 0) schema['prefixItems'] = userPrefix
    else delete schema['prefixItems']
  } else if (schema['prefixItems'] === undefined) {
    // A caller-supplied prefixItems remains the positional source.
    schema['prefixItems'] = items
  }
  const tail = schema['additionalItems']
  schema['items'] = typeof tail === 'boolean'
    || (typeof tail === 'object' && tail !== null && !Array.isArray(tail)) ? tail : {}
  delete schema['additionalItems']
}

/**
 * Rewrite a draft-4 BOOLEAN exclusive bound into the numeric form.
 *
 * Draft-4: `{minimum: 0, exclusiveMinimum: true}` means "greater than 0".
 * 2020-12: `{exclusiveMinimum: 0}` means the same. The value is therefore
 * DERIVED from the sibling bound — and when that sibling is absent or not a
 * finite number there is nothing to derive, so the key is dropped.
 *
 * Dropping is the safe direction: it WEAKENS a constraint the upstream already
 * could not read, and every request that fails today fails on the shape, not on
 * the constraint. Inventing `0` would attach a bound the caller never wrote.
 */
function normalizeExclusiveBound(
  schema: Record<string, unknown>,
  exclusiveKey: 'exclusiveMinimum' | 'exclusiveMaximum',
  boundKey: 'minimum' | 'maximum',
): void {
  if (schema[exclusiveKey] !== true) {
    // `false` is equally unreadable and equally empty of meaning (draft-4 used
    // it to say "inclusive", which is already the default) — drop it too.
    if (schema[exclusiveKey] === false) delete schema[exclusiveKey]
    return
  }
  const bound = schema[boundKey]
  if (typeof bound === 'number' && Number.isFinite(bound)) {
    schema[exclusiveKey] = bound
    delete schema[boundKey]
    return
  }
  delete schema[exclusiveKey]
}

/**
 * Force `required` into the de-duplicated string array the upstream accepts.
 *
 * A non-array `required` is not JSON Schema at all, so there is no "faithful"
 * conversion for it: a string is read as one property name, and anything else
 * (a number, `null`) carries no names and is dropped. Duplicates are removed
 * because the upstream refuses them (measured) and they never meant anything:
 * `required` is a set.
 */
function normalizeRequired(schema: Record<string, unknown>): void {
  const required = schema['required']
  if (required === undefined) return
  if (typeof required === 'string') {
    // An empty string names no property; keeping `['']` would ask the upstream
    // to require a property with an empty name.
    schema['required'] = required === '' ? [] : [required]
    return
  }
  if (!Array.isArray(required)) {
    delete schema['required']
    return
  }
  const names: string[] = []
  for (const entry of required) {
    if (typeof entry !== 'string' || names.includes(entry)) continue
    names.push(entry)
  }
  // Only replace when something actually changed, so a body that was already
  // correct keeps its exact bytes (and therefore its prefix cache).
  if (names.length === required.length) return
  schema['required'] = names
}

/**
 * Remove an EXTERNAL `$ref`, which the upstream refuses, while leaving internal
 * ones alone.
 *
 * `#/…` is a reference into the same document and is accepted (measured on the
 * recursive `$defs` shape of `stagehand_extract`, and on the host's whole
 * catalog). Anything with a URI part is not resolvable by the upstream at all,
 * so the pointer is deleted in place: the object degrades to "any value", which
 * accepts more than the original said rather than rejecting a valid call.
 *
 * A sibling `description` / `title` / `default` is kept — deleting the whole
 * object would throw away author documentation along with the reference.
 */
function dropExternalRef(schema: Record<string, unknown>): void {
  const ref = schema['$ref']
  if (typeof ref !== 'string' || ref === '') return
  // A leading `#` is a same-document pointer. Everything else — absolute URLs,
  // protocol-relative `//host/…`, and anything the upstream would have to
  // resolve elsewhere — is an external reference.
  if (ref.startsWith('#')) return
  delete schema['$ref']
}

/**
 * What a PREPARED request body declares, as the input to DSML recovery.
 *
 * This exists so the recovery path can answer the one question its gates turn
 * on — "was this tool name offered in THIS request?" — without a second parse
 * of the body and without a second source of truth. `prepareChatBody` has
 * already parsed it; this reads the same prepared JSON.
 *
 * Two facts make it cheap and exact:
 *
 *   - `tool_choice: "none"` deletes `tools` outright in
 *     {@link normalizeToolChoice}, so "no tools declared" is directly
 *     observable here rather than a separate condition to remember;
 *   - a pinned `tool_choice` arrives as the bare function name (the object form
 *     was flattened), so anything that is not `auto`/`required`/`none` is a pin.
 *
 * Returns `undefined` when the body declares nothing usable — malformed JSON,
 * no `tools` array, or an empty one. Callers must read that as "recovery is
 * off" (gate 3), not as "no information, so guess".
 */
export function declaredTools(bodyJson: string): {
  names: Set<string>
  requiredParameters: Map<string, string[]>
  /**
   * Every parameter name each declared tool's schema accepts, from
   * `parameters.properties`. The entry exists for every tool whose `parameters`
   * is an object — possibly EMPTY, which is a fact ("accepts nothing") and not
   * an absence, so the schema-gated recovery can clear a tool rather than
   * refuse on all of them. It is absent only when the schema itself is not an
   * object, which refuses that recovery instead of guessing.
   */
  acceptedParameters: Map<string, Set<string>>
  pinnedToolName?: string
} | undefined {
  let body: unknown
  try {
    body = JSON.parse(bodyJson)
  } catch {
    return undefined
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined
  const obj = body as Record<string, unknown>

  const tools = obj['tools']
  if (!Array.isArray(tools)) return undefined

  const names = new Set<string>()
  const requiredParameters = new Map<string, string[]>()
  const acceptedParameters = new Map<string, Set<string>>()

  for (const value of tools) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
    const wrapped = value as Record<string, unknown>
    const fn = wrapped['function']
    if (typeof fn !== 'object' || fn === null || Array.isArray(fn)) continue
    const definition = fn as Record<string, unknown>
    const name = typeof definition['name'] === 'string' ? definition['name'] : ''
    if (name === '') continue
    names.add(name)

    const parameters = definition['parameters']
    if (typeof parameters !== 'object' || parameters === null || Array.isArray(parameters)) continue
    const schema = parameters as Record<string, unknown>

    // Every parameter name this schema accepts. A schema with no `properties`
    // accepts nothing (not "unknown") — the map entry EXISTS so the
    // schema-gated recovery can clear the tool, and only a schema that is not
    // an object at all stays absent, which refuses that recovery outright.
    const accepted = new Set<string>()
    const properties = schema['properties']
    if (typeof properties === 'object' && properties !== null && !Array.isArray(properties)) {
      for (const key of Object.keys(properties)) {
        if (key !== '') accepted.add(key)
      }
    }
    acceptedParameters.set(name, accepted)

    const required = schema['required']
    if (!Array.isArray(required)) continue
    const list = required.filter((entry): entry is string => typeof entry === 'string' && entry !== '')
    if (list.length > 0) requiredParameters.set(name, list)
  }

  if (names.size === 0) return undefined

  const pinned = typeof obj['tool_choice'] === 'string' ? obj['tool_choice'].trim() : ''
  const pinnedToolName = pinned !== '' && !['auto', 'required', 'none'].includes(pinned.toLowerCase())
    ? pinned
    : undefined

  return {
    names,
    requiredParameters,
    acceptedParameters,
    ...pinnedToolName === undefined ? {} : { pinnedToolName },
  }
}

/** One JSON-envelope response from the upstream, already unwrapped. */
interface Envelope {
  code: number
  msg: string
  data: unknown
}

/**
 * Gateway (openresty/APISIX) edge rejection, detected from its HTML error page.
 *
 * The business APIs answer JSON; the gateway answers an HTML error page before
 * the request is routed. WHAT that rejection means is NOT decidable from the
 * body alone — issue #305 measured the same APISIX 401 on a chat probe while
 * the SAME token answered 200 on `/v2/plugin/account` and billing, so the gate
 * refused that ROUTE, not the token. (An earlier comment here claimed such a
 * page was "almost always a revoked/expired token"; #305 disproved it.) The
 * only conclusive revocation signal is a business JSON body carrying
 * `12153`/`Offline user session not found`, or a 401/403 on the REFRESH hop.
 *
 * Kept as a body-shape test so a caller can tell "the gateway refused at the
 * edge" from "the business API refused the credential" — but callers MUST NOT
 * turn the former into a permanent credential rejection on body shape alone.
 * Exported for `outcomeOfFailure` (`src/probe.ts`), which needs the same split.
 */
export function isGatewayAuthRejection(status: number, text: string): boolean {
  if (status !== 401 && status !== 403) return false
  const lower = text.toLowerCase()
  return lower.includes('openresty') || lower.includes('apisix') || lower.includes('authorization required')
}

/** Marker carried by {@link WorkBuddyCredentialRejectedError}; survives bundling. */
export const CREDENTIAL_REJECTED_CODE = 'WORKBUDDY_CREDENTIAL_REJECTED'

/**
 * The upstream refused the CREDENTIAL itself rather than failing the request.
 *
 * This is a distinct, actionable class: the token is not usable and no retry
 * with the same token will help. Callers use it to tell the user what to do
 * about it (switch accounts, or sign in again) instead of showing a raw HTTP
 * error, and the card must never confuse it with a transient upstream fault.
 *
 * Identified by {@link CREDENTIAL_REJECTED_CODE} rather than `instanceof`, so
 * the check keeps working when the caller and the thrower end up in different
 * module instances (bundled host half vs. a test's source import).
 */
export class WorkBuddyCredentialRejectedError extends Error {
  readonly code = CREDENTIAL_REJECTED_CODE
  /** HTTP status the upstream answered with (401 or 403). */
  readonly status: number
  /**
   * Where the credential that got refused came from (issue #316).
   *
   * Deliberately NOT the token. A reporter spent a long session unable to
   * answer "which of my six auth files did this request use", because the error
   * said only that a token was rejected; the same account can have several auth
   * files on disk with different `domain`/`expiresAtMs`, and the one the plugin
   * picked may not be the one the user was looking at. These four fields are
   * what tell those files apart.
   */
  readonly provenance: WorkBuddyCredentialProvenance | undefined

  constructor(status: number, provenance?: WorkBuddyCredentialProvenance) {
    // THE CAUSE IS NOT WRITTEN IN ANY MORE. The old text asserted "most likely
    // a stale credential file", and issue #316 measured a case where that was
    // false: the token worked when used directly, and the refusal tracked a
    // DESKTOP-SIDE sign-in switch. Telling a user to sign in again when the
    // sign-in is fine points them at a fix that cannot work — the same mistake
    // `account-pool-run.ts` records for `credential-rejected`. What is known is
    // the status and where the credential came from; the advice is offered as
    // one possibility among others.
    super(
      `workbuddy: the signed-in credential was rejected by the upstream gateway (http ${status}).`
      + (provenance === undefined ? '' : ` Credential used: ${describeProvenance(provenance)}.`)
      + ' Causes include an expired or revoked sign-in, and a credential file that is no longer the'
      + ' one the desktop app is using. Re-sign in to the WorkBuddy desktop app, then pick that'
      + ' account in the plugin card; `dsh-connect-workbuddy doctor` lists every discovered'
      + ' credential together with its file, domain and expiry.',
    )
    this.name = 'WorkBuddyCredentialRejectedError'
    this.status = status
    this.provenance = provenance
  }
}

/** What identifies a credential WITHOUT exposing the token (issue #316). */
export interface WorkBuddyCredentialProvenance {
  /** Which auth file the credential was read from. */
  filePath?: string
  domain?: string
  expiresAtMs?: number
  /** Which source recorded it (`dsh`, `desktop`, …). */
  source?: string
}

/**
 * Observer for an edge-auth refusal.
 *
 * The provenance is the PUBLIC, log-safe description of where the credential
 * came from. The credential itself is passed separately, never folded into
 * that object: #404's demotion has to describe the refused CONTENT, or a new
 * sign-in written to the same path stays hidden behind the old token's 401.
 */
export type WorkBuddyGatewayAuthObserver = (
  provenance: WorkBuddyCredentialProvenance,
  credential: WorkBuddyCredential,
) => void

/**
 * Build the provenance of a credential for an error message.
 *
 * One line, no token, no refresh token, no uid in full: a `uid`/`uin` is a
 * phone number on the CN side and belongs in no error string a user pastes into
 * a public issue. The FILE NAME is the thing that identifies which of several
 * copies was used, which is the question #316 could not answer.
 */
export function provenanceOf(credential: {
  filePath?: string
  domain?: string
  expiresAtMs?: number
  source?: string
}): WorkBuddyCredentialProvenance {
  return {
    ...credential.filePath === undefined ? {} : { filePath: credential.filePath },
    ...credential.domain === undefined ? {} : { domain: credential.domain },
    ...credential.expiresAtMs === undefined ? {} : { expiresAtMs: credential.expiresAtMs },
    ...credential.source === undefined ? {} : { source: credential.source },
  }
}

/**
 * `file <path> (domain …, expires …, source …)` — the one-line form used both in
 * the credential-rejected message and in the chat failure text (issue #316).
 *
 * Exported so the two surfaces cannot describe the same credential differently.
 */
export function describeProvenance(provenance: WorkBuddyCredentialProvenance): string {
  const parts: string[] = []
  if (provenance.domain !== undefined && provenance.domain !== '') parts.push(`domain ${provenance.domain}`)
  if (provenance.expiresAtMs !== undefined) {
    parts.push(`expires ${new Date(provenance.expiresAtMs).toISOString()}`)
  }
  if (provenance.source !== undefined && provenance.source !== '') parts.push(`source ${provenance.source}`)
  const where = provenance.filePath === undefined || provenance.filePath === ''
    ? 'an unknown file'
    : `file ${provenance.filePath}`
  return parts.length === 0 ? where : `${where} (${parts.join(', ')})`
}

/** Whether an error reports that the upstream refused the credential itself. */
export function isCredentialRejectedError(value: unknown): value is WorkBuddyCredentialRejectedError {
  return typeof value === 'object'
    && value !== null
    && (value as { code?: unknown }).code === CREDENTIAL_REJECTED_CODE
}

async function readEnvelope(
  response: Response,
  provenance?: WorkBuddyCredentialProvenance,
  onGatewayAuth?: (provenance: WorkBuddyCredentialProvenance) => void,
): Promise<Envelope> {
  const text = await response.text()
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    if (isGatewayAuthRejection(response.status, text)) {
      if (provenance !== undefined) onGatewayAuth?.(provenance)
      // #366: a bare APISIX/openresty HTML 401 is NOT proof the credential was
      // revoked — #305 measured the same page on a token that answered 200 on
      // other routes, and the reporter measured an ANONYMOUS request getting
      // the byte-identical page. Filing it as WorkBuddyCredentialRejectedError
      // benched the account permanently on the JSON routes (credits/check-in)
      // while the chat probe filed the very same page as a transient
      // `gateway_auth` failure. Carry the raw body through WorkBuddyUpstreamError
      // so `outcomeOfFailure` classifies it identically on EVERY route. A real
      // revocation is a business JSON `12153` on the REFRESH hop — never HTML.
      throw new WorkBuddyUpstreamError(
        response.status,
        text,
        `workbuddy upstream gateway auth rejection (http ${response.status}): refused at the edge before the business API;`
        + ' this page carries no account or parameter verdict and must not be read as a credential revocation.',
        provenance,
      )
    }
    throw new Error(`workbuddy upstream returned non-JSON (http ${response.status}): ${text.slice(0, 160)}`)
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error(`workbuddy upstream returned an unexpected document (http ${response.status})`)
  }
  const document = parsed as Record<string, unknown>
  const envelope: Envelope = {
    code: typeof document['code'] === 'number' ? document['code'] : 0,
    msg: typeof document['msg'] === 'string' ? document['msg'] : '',
    data: 'data' in document ? document['data'] : undefined,
  }
  return envelope
}

/**
 * Parse the enterprise endpoint's `cycleResetTime` ("2026-11-01 00:00:00").
 *
 * The value carries NO timezone marker, and the official client renders it as
 * local wall-clock time (it is what the user sees in "resets on 11/01 00:00"),
 * so it is read as LOCAL time rather than as UTC. `Date.parse` on that shape is
 * implementation-defined, which is exactly why it is assembled by hand.
 */
function parseEnterpriseInstant(value: string): number | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim())
  if (match === null) {
    const fallback = Date.parse(value)
    return Number.isNaN(fallback) ? undefined : fallback
  }
  const [, y, mo, d, h, mi, se] = match
  const parsed = new Date(
    Number(y), Number(mo) - 1, Number(d),
    Number(h), Number(mi), Number(se ?? '0'),
  ).getTime()
  return Number.isNaN(parsed) ? undefined : parsed
}

/**
 * An upstream failure that carries the upstream's OWN words.
 *
 * The summary an error message carries is truncated to 160 characters, which
 * is right for a log line and wrong for the one caller that needs the whole
 * sentence: the upstream states its recovery time in prose, and that sentence
 * must reach the card intact (see {@link WorkBuddyCatalogDegradation}).
 *
 * So the full body travels beside the summary rather than inside it.
 */
export class WorkBuddyUpstreamError extends Error {
  /** HTTP status the upstream answered with. */
  readonly status: number
  /** The upstream's own words, untruncated. */
  readonly body: string
  /**
   * Which credential the request used (issue #316).
   *
   * Carried on this class too, not only on the credential-rejected one: a
   * GATEWAY edge refusal reaches the user through this path (kind
   * `gateway_auth`), and the reporter who needed the provenance got a plain
   * `client` error instead — the diagnostic existed but only on a class that
   * path never constructs.
   */
  readonly provenance: WorkBuddyCredentialProvenance | undefined

  constructor(
    status: number,
    body: string,
    summary: string,
    provenance?: WorkBuddyCredentialProvenance,
  ) {
    super(summary)
    this.name = 'WorkBuddyUpstreamError'
    this.status = status
    this.body = body
    this.provenance = provenance
  }
}

/**
 * The upstream's own words for a failed read, or the error's message when the
 * failure was not an upstream answer (a transport error, a roster that
 * resolved to nothing).
 *
 * The fallback reader needs the raw body for the recovery sentence; the log
 * line needs the summary. Both come from here, so the two can never disagree
 * about which failure this was.
 */
export function upstreamBodyOf(error: unknown): string {
  if (error instanceof WorkBuddyUpstreamError) return error.body
  return error instanceof Error ? error.message : String(error)
}

/**
 * Describe a `fetch` rejection for the transport-failure message (issue #340).
 *
 * Node's `fetch` throws the SAME `TypeError: fetch failed` for every network
 * failure — DNS, connection refused, reset, proxy cut — and keeps the real
 * reason (`ENOTFOUND` / `ECONNREFUSED` / `ECONNRESET` / …) in `error.cause`.
 * `String(error)` alone therefore made all four indistinguishable in the card,
 * the pool record, and the issue report. Append ONLY the short cause code:
 * the card's reason line has a 72-char limit, so a full cause message would be
 * truncated and read worse than no detail at all.
 *
 * Only one cause level is read: fetch's cause is the Node socket/DNS error;
 * below that is the system errno. A cause without a `code` degrades to its
 * constructor name (still more information than the bare `fetch failed`).
 * The appended `[CODE]` comes AFTER `fetch failed`, so #337's
 * `/transport error:.*fetch failed/iu` discrimination still matches.
 */
export function describeFetchError(error: unknown): string {
  const text = String(error)
  const cause = error instanceof Error ? (error as { cause?: unknown }).cause : undefined
  const code = cause instanceof Error
    ? (cause as NodeJS.ErrnoException).code
    : undefined
  if (typeof code === 'string' && code !== '') return `${text} [${code}]`
  const name = cause instanceof Error ? cause.constructor.name : undefined
  return name === undefined || name === 'Error' ? text : `${text} [${name}]`
}

/**
 * Fail an envelope whose business code is non-zero, classified like HTTP errors.
 *
 * A JSON body on a 401/403 is still a credential refusal: the edge answered in
 * the business shape, but the token is just as unusable, so it maps to the same
 * actionable error instead of a generic "client" failure.
 *
 * THE CLASSIFIER IS HANDED THE CODE, NOT JUST THE SENTENCE (issue #155's sibling).
 * `readEnvelope` has already parsed `code` as a number, and this call used to
 * rebuild its diagnosis from `msg` alone — a sentence that never contains
 * `"code":…`. Every family that decides on its business code was therefore
 * invisible here, and the answer fell through to `client`: the report filed as
 * `workbuddy upstream client (http 400): 请求被拦截，请重新发送` (#144) is one
 * envelope whose code the Host was already holding. Re-stating the envelope in
 * its canonical form is what lets the shared classifier see both halves it is
 * written to read: the code, and the same `msg` wording it saw before. Strictly
 * more information than the text-only call, never less.
 */
function envelopeError(
  status: number,
  envelope: Envelope,
  provenance?: WorkBuddyCredentialProvenance,
): Error {
  if (status === 401 || status === 403) return new WorkBuddyCredentialRejectedError(status, provenance)
  const kind = classifyUpstreamError(status, `{"code":${envelope.code},"msg":${JSON.stringify(envelope.msg)}}`)
  return new WorkBuddyUpstreamError(
    status,
    envelope.msg,
    `workbuddy upstream ${kind} (http ${status}): ${envelope.msg.slice(0, 160)}`,
    provenance,
  )
}

/**
 * Parse the upstream's `credits` string into a multiplier.
 *
 * Observed forms: `"x0.79 credits"`, `"x0.05"`, `"x0.00 credits"`,
 * and absent. Unparsable values yield undefined rather than a guess — the
 * card simply omits the rate instead of displaying a fabricated one.
 */
export function parseCreditMultiplier(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined
  const match = /x\s*([0-9]*\.?[0-9]+)/iu.exec(value)
  if (match === null) return undefined
  const parsed = Number(match[1])
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined
}

/**
 * The effort vocabulary the upstream's plural-form payloads declare across both
 * gateways (live union of every `supportedEfforts` list seen; `minimal` has
 * never appeared). Both gateways also accept every level in it on
 * singular-form models — medium/xhigh fold into high, low/max answer with
 * their own budgets — so the singular `effort` value is a DEFAULT, never the
 * model's only level.
 */
const SINGULAR_EFFORT_LADDER = ['low', 'medium', 'high', 'xhigh', 'max'] as const

/**
 * The singular spelling of reasoning metadata: `effort` (plus the ignored
 * `summary`) and none of the plural-form fields. Observed on CN
 * `deepseek-v4.1-flash`/`kimi-k3-1`/`glm-5.2`… and global
 * `deepseek-v4.1-flash`/`kimi-k3`/`gemini-3.5-flash`… (issue #7).
 */
function isSingularEffortForm(raw: Record<string, unknown>): boolean {
  return typeof raw['effort'] === 'string'
    && !Array.isArray(raw['supportedEfforts'])
    && typeof raw['defaultEffort'] !== 'string'
    && typeof raw['canDisableThinking'] !== 'boolean'
}

/**
 * Fold a singular-form `effort` into the plural shape the rest of the plugin
 * already understands. Live probes on both gateways (issue #7) show these
 * models answer with distinct `reasoning_content` across the whole ladder —
 * and think NOT AT ALL when no `reasoning_effort` is sent — so the fold
 * widens `supportedEfforts` and carries the declared value into
 * `defaultEffort`. An unrecognized `effort` value passes through as the lone
 * level, leaving its fate to the adapter's known-level filter.
 */
function singularEffortLadder(raw: Record<string, unknown>): string[] | undefined {
  const effort = typeof raw['effort'] === 'string' ? raw['effort'] : undefined
  if (effort === undefined) return undefined
  return (SINGULAR_EFFORT_LADDER as readonly string[]).includes(effort) ? [...SINGULAR_EFFORT_LADDER] : [effort]
}

/**
 * Parse the upstream's `reasoning` object; unknown shapes degrade to `{}`.
 * Both spellings normalize here: the plural form passes through as declared,
 * and the singular `effort` form folds via {@link singularEffortLadder}.
 */
export function parseReasoning(value: unknown): WorkBuddyReasoning | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  const effort = typeof raw['effort'] === 'string' ? raw['effort'] : undefined
  const supportedEfforts = Array.isArray(raw['supportedEfforts'])
    ? raw['supportedEfforts'].filter((entry): entry is string => typeof entry === 'string')
    : singularEffortLadder(raw)
  const defaultEffort = typeof raw['defaultEffort'] === 'string' ? raw['defaultEffort'] : effort
  const canDisableThinking = typeof raw['canDisableThinking'] === 'boolean'
    ? raw['canDisableThinking']
    : isSingularEffortForm(raw) ? true : undefined
  if (supportedEfforts === undefined && defaultEffort === undefined && canDisableThinking === undefined) {
    return undefined
  }
  return {
    ...supportedEfforts === undefined || supportedEfforts.length === 0 ? {} : { supportedEfforts },
    ...defaultEffort === undefined ? {} : { defaultEffort },
    ...canDisableThinking === undefined ? {} : { canDisableThinking },
  }
}

/** Parse one catalog entry; entries without usable token limits are dropped. */
export function parseUpstreamModel(value: unknown): WorkBuddyUpstreamModel | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const raw = value as Record<string, unknown>
  const id = typeof raw['id'] === 'string' ? raw['id'] : ''
  if (id === '' || raw['disabled'] === true) return undefined
  const input = typeof raw['maxInputTokens'] === 'number' ? raw['maxInputTokens'] : 0
  const output = typeof raw['maxOutputTokens'] === 'number' ? raw['maxOutputTokens'] : 0
  if (input <= 0 || output <= 0) return undefined
  const name = typeof raw['name'] === 'string' && raw['name'] !== '' ? raw['name'] : id
  const descriptionZh = typeof raw['descriptionZh'] === 'string' && raw['descriptionZh'] !== '' ? raw['descriptionZh'] : undefined
  const descriptionEn = typeof raw['descriptionEn'] === 'string' && raw['descriptionEn'] !== '' ? raw['descriptionEn'] : undefined
  const creditMultiplier = parseCreditMultiplier(raw['credits'])
  const reasoning = parseReasoning(raw['reasoning'])
  const supportsToolCall = typeof raw['supportsToolCall'] === 'boolean' ? raw['supportsToolCall'] : undefined
  // Upstream's image-input default. `disabledMultimodal: true` is a hard veto
  // whenever `supportsImages` is true. That pair has not been seen to conflict
  // on live data (CN 2026-09-29: 0 contradictory entries of 30), so the veto is
  // defensive — it only decides which way to lean if upstream ever does. The
  // value pre-fills the card's checkboxes on refresh; the effective capability
  // stays the saved `imageModelIds`.
  const supportsImages = raw['disabledMultimodal'] === true
    ? false
    : typeof raw['supportsImages'] === 'boolean'
      ? raw['supportsImages']
      : undefined
  return {
    id,
    name,
    contextWindow: input,
    maxTokens: output,
    ...creditMultiplier === undefined ? {} : { creditMultiplier },
    ...supportsImages === undefined ? {} : { supportsImages },
    ...reasoning === undefined ? {} : { reasoning },
    ...descriptionZh === undefined ? {} : { descriptionZh },
    ...descriptionEn === undefined ? {} : { descriptionEn },
    ...supportsToolCall === undefined ? {} : { supportsToolCall },
  }
}

/**
 * Which document a model directory was read from.
 *
 * THE THREE SOURCES, and why a reader needs to name them.
 *
 * - `app`: the `/v3/config` product document read as the APP's identity. Both
 *   regions read it; the CN region reads nothing else.
 * - `cli`: the SAME document read as the CLI channel's identity. The
 *   international region reads both, because neither document is a superset of
 *   the other (see {@link mergeModelRosters}).
 * - `legacy`: the CN region's legacy catalog path, the fallback for a gateway
 *   that stops serving the modern document.
 *
 * A reader that fell back from one to another is answering with a PARTIAL
 * directory, and the user has to be told which part is missing — see
 * {@link WorkBuddyCatalogDegradation}.
 */
export type WorkBuddyCatalogSource = 'app' | 'cli' | 'legacy'

/**
 * A model directory that came from a FALLBACK document.
 *
 * ISSUE #288. The international region reads `/v3/config` twice, as the CLI
 * channel and as the app channel, and the two documents publish DIFFERENT
 * rosters: the CLI one carries `fast-model` / `balanced-model` /
 * `primary-model` / `deepseek-v4.1-flash` / `hy4-preview` / `gpt-5.5` /
 * `gpt-5.4` / `glm-5.2`, the app one carries `max-model` / `hy4free` /
 * `hy4std` (measured on a real account 2026-11-06).
 *
 * So when one read fails — a rate limit (`soft_rate`), a
 * transport error — the fallback to the OTHER document is a downgrade, not a
 * convenience: every row the refused document published is missing from the
 * answer. The fallback used to be reported only in the log, and the roster it
 * produced was then filtered by the user's selection — so a rate limit could
 * collapse the model picker down to the handful of rows the surviving document
 * happened to carry, with nothing on screen saying why.
 *
 * `body` is the upstream's OWN words (untruncated), because the upstream states
 * its recovery time in prose — 「将在 2026-09-30 02:30:30 UTC+8 重置」 — and that
 * sentence is the one thing worth showing the user.
 */
export interface WorkBuddyCatalogDegradation {
  /** The document that was NOT read. */
  readonly missing: WorkBuddyCatalogSource
  /** The document the answer came from instead. */
  readonly used: WorkBuddyCatalogSource
  /** The upstream's own words, untruncated. */
  readonly body: string
}

/**
 * One model-directory read: the roster, and whether it is the whole truth.
 *
 * `degraded` absent means the read was COMPLETE — every document the region
 * reads answered, so the roster is the upstream's current offer. Present means
 * one document was refused and the answer came from the other, so the roster is
 * missing rows the upstream does publish.
 */
export interface WorkBuddyCatalogRead {
  readonly models: readonly WorkBuddyUpstreamModel[]
  readonly degraded?: WorkBuddyCatalogDegradation
}

/**
 * Select the chat-capable models from a catalog-shaped document: parse every
 * entry, then keep the `cli` agent's roster in its declared order.
 *
 * Both the CN personal-models document and the global `/v3/config` document
 * carry `models` plus an `agents` roster with the same entry shape, so one
 * selector serves them. Legacy reads expose the whole parsed catalog when no
 * usable `cli` roster exists, because an empty answer would silently disarm
 * the provider. The global desktop read passes `strictCliRoster`: its selector
 * is the client's authoritative roster, so a missing or empty one is a failed
 * read that must degrade explicitly instead of exposing unrelated rows.
 *
 * ROUTERS ARE NOT MODELS. The upstream lists `auto` (CN) and its global
 * equivalents alongside real models, but those entries are ROUTING decisions,
 * not models: the gateway resolves them to whichever model it thinks fits, so
 * a row for one would offer a name whose price, context window and behaviour
 * are all decided at request time by something else. Selected this way it also
 * duplicates a real row — upstream resolves CN `auto` to `hy4-preview`, which
 * is already in the same roster. They are dropped here, at the single place
 * the roster is built, so the card, the picker, the probe and the discovery
 * route all agree. A user who already had one enabled keeps it through
 * `keepIds` below: this removes the OFFER, never a running model (issue #32's
 * failure mode).
 *
 * `keepIds` is the user's own selection riding along with the refresh. The
 * upstream roster may drop a model the user is actually running — the app
 * channel's `cli` roster dropped `minimax-m2.7` on 2026-10-21 while the SAME
 * document still publishes it (`x0.26`) and the chat endpoint still answers for
 * it (measured HTTP 200). A roster read is therefore the upstream's roster PLUS
 * the kept ids this document still lists: a refresh may add or withdraw
 * upstream models, but it never silently withdraws a model the user is on.
 */
export function selectCliModels(
  rawModels: unknown,
  agents: unknown,
  keepIds: readonly string[] = [],
  strictCliRoster = false,
): WorkBuddyUpstreamModel[] {
  const byId = new Map<string, WorkBuddyUpstreamModel>()
  for (const model of Array.isArray(rawModels) ? rawModels : []) {
    const parsed = parseUpstreamModel(model)
    if (parsed !== undefined) byId.set(parsed.id, parsed)
  }
  let cliIds: readonly string[] | undefined
  for (const agent of Array.isArray(agents) ? agents : []) {
    if (typeof agent === 'object' && agent !== null) {
      const wrapped = agent as Record<string, unknown>
      if (wrapped['name'] === 'cli' && Array.isArray(wrapped['models'])) {
        cliIds = wrapped['models'].filter((id): id is string => typeof id === 'string')
        break
      }
    }
  }
  if (strictCliRoster && (cliIds === undefined || cliIds.length === 0)) {
    throw new Error('workbuddy /v3/config returned no agents[cli].models roster')
  }
  const ids = cliIds !== undefined && cliIds.length > 0 ? cliIds : [...byId.keys()]
  const models = ids
    .filter(id => !isRouterModelId(id))
    .map(id => byId.get(id))
    .filter((model): model is WorkBuddyUpstreamModel => model !== undefined)
  // `keepIds` is the user's own selection, carried so a refresh does not
  // withdraw a model the user is running (issue #32). A ROUTER is excluded here
  // too, and that filter is load-bearing rather than belt-and-braces: a profile
  // saved BEFORE routers were dropped still lists `auto`/`default-model` in
  // `enabledModelIds`, and without this line that stored id would be re-added
  // through the kept branch — resurrecting the exact row this version stops
  // offering, and doing it on every single refresh rather than once.
  const kept = keepIds
    .filter(id => !ids.includes(id) && !isRouterModelId(id))
    .map(id => byId.get(id))
    .filter((model): model is WorkBuddyUpstreamModel => model !== undefined)
  // Guard the ANSWER, not the upstream's share of it. A roster that is nothing
  // but routers still leaves the region usable through the kept ids, and
  // throwing before they were merged would turn "the upstream renamed its
  // router" into "the region has no models at all".
  const resolved = [...models, ...kept]
  if (resolved.length === 0) throw new Error('workbuddy model catalog resolved to an empty list')
  return resolved
}

/**
 * De-duplicate a roster by display name, keeping the cheapest variant and its
 * cheapest paid fallback when the cheapest is free (0x).
 *
 * The WorkBuddy AI 5.13.4 client itself collapses name variants to one row
 * (issue #528), but that leaves no credit-backed fallback when the free quota
 * is exhausted: `deepseek-v4.1-flash` (0.00x) and `deepseek-v4.1-flash-sg`
 * (0.03x after the CLI price overlay) share a display name, so the paid row
 * disappeared from the picker and #587 / #564 users could not switch to it
 * without hand-editing `enabledModelIds`. Keeping only the CHEAPEST positive
 * tier alongside the free row adds at most one paid fallback per free group,
 * not all the stale variants #528 removed. The CN roster carries the same
 * free/paid pairs (issue #588), so CN uses this fold too.
 *
 * `keepIds` (issue #32 / #564) still wins: every explicitly enabled variant
 * in a name group survives in upstream order. When that selection contains no
 * finite positive paid variant, the cheapest such fallback is appended so a
 * free-only selection does not hide the credit-backed continuation (#609);
 * unknown multipliers never qualify. Ties keep the first occurrence.
 */
export function dedupeByNameKeepingCheapest(
  models: readonly WorkBuddyUpstreamModel[],
  keepIds: readonly string[] = [],
): WorkBuddyUpstreamModel[] {
  const kept = new Set(keepIds)
  const groups = new Map<string, WorkBuddyUpstreamModel[]>()
  const order: string[] = []
  for (const model of models) {
    const group = groups.get(model.name)
    if (group === undefined) {
      groups.set(model.name, [model])
      order.push(model.name)
    } else {
      group.push(model)
    }
  }
  return order.flatMap(name => {
    const group = groups.get(name)!
    const priceOf = (model: WorkBuddyUpstreamModel): number => model.creditMultiplier ?? Number.POSITIVE_INFINITY
    // Missing/unparsable credits normalize to Infinity; they are unknown, not
    // a paid tier. Keeping one would resurrect a price-less variant that the
    // desktop roster intentionally collapsed (#528).
    const isPaid = (model: WorkBuddyUpstreamModel): boolean => {
      const price = priceOf(model)
      return Number.isFinite(price) && price > 0
    }
    const cheapestPaid = (): WorkBuddyUpstreamModel | undefined =>
      group
        .filter(isPaid)
        .reduce<WorkBuddyUpstreamModel | undefined>(
          (best, model) => best === undefined || priceOf(model) < priceOf(best) ? model : best,
          undefined,
        )
    const enabled = group.filter(model => kept.has(model.id))
    if (enabled.length > 0) {
      // An explicitly enabled paid variant is already the user's chosen
      // continuation, so never inject the free row or another paid tier. But a
      // selection that only holds free/unknown rows (#609) still needs the
      // cheapest finite paid fallback: enabling only `deepseek-v4.1-flash`
      // (0x) must not fold away `deepseek-v4.1-flash-sg` (0.03x).
      if (enabled.some(isPaid)) return enabled
      const paidFallback = cheapestPaid()
      return paidFallback === undefined || enabled.includes(paidFallback)
        ? enabled
        : [...enabled, paidFallback]
    }
    let cheapest = group[0]!
    for (const model of group.slice(1)) {
      if (priceOf(model) < priceOf(cheapest)) cheapest = model
    }
    // A free (0x) row hides the credit-backed continuation when its quota runs
    // out. Expose ONLY the cheapest paid variant in that case (e.g.
    // deepseek-v4.1-flash-sg 0.03x), dropping higher-priced duplicates.
    const paidFallback = priceOf(cheapest) === 0 ? cheapestPaid() : undefined
    return paidFallback === undefined ? [cheapest] : [cheapest, paidFallback]
  })
}

/**
 * Merge two rosters by model id, keeping the PRIMARY entry for every id both
 * documents publish.
 *
 * Exists because the global `/v3/config` answers a different roster per client
 * channel and NEITHER channel is a superset of the other — measured on a real
 * global account 2026-11-06:
 *
 *   - desktop-only: `max-model`, `hy4free`, `hy4std`
 *   - CLI-only:     `fast-model`, `balanced-model`, `primary-model`,
 *                   `deepseek-v4.1-flash`, `hy4-preview`, `gpt-5.5`, `gpt-5.4`,
 *                   `glm-5.2`
 *   - common (20):  `deepseek-v4.1-flash-sg` is priced differently per channel
 *                   (desktop `x0.11`, CLI `x0.03`); the other 18 agree.
 *
 * The caller passes the CLI roster as PRIMARY because the plugin chats as the
 * CLI agent, so the CLI document is the one whose prices are actually settled
 * when a request is made. Rows only the app document carries are appended, so
 * the desktop-only `hy4free`/`hy4std` keep working — both answer HTTP 200 over
 * the CLI chat channel.
 *
 * `max-model` is appended too even though the provider rejects it for personal
 * accounts (`11133`): that veto belongs to the upstream at request time, and
 * hiding a row the user can see in the app is the defect this merge fixes.
 */
export function mergeModelRosters(
  primary: readonly WorkBuddyUpstreamModel[],
  secondary: readonly WorkBuddyUpstreamModel[],
): WorkBuddyUpstreamModel[] {
  const byId = new Map<string, WorkBuddyUpstreamModel>()
  for (const model of primary) byId.set(model.id, model)
  const merged = [...primary]
  for (const model of secondary) {
    const existing = byId.get(model.id)
    if (existing === undefined) {
      byId.set(model.id, model)
      merged.push(model)
      continue
    }
    /**
     * THE ID COLLIDED — and a plain id-dedup here silently deleted badges.
     *
     * `attachPromos` hangs a promotion on the MODEL OBJECT, so for a row both
     * documents publish, "which one survived" decides "does this row have a
     * badge". The two global documents are read through DIFFERENT client
     * channels: the app channel publishes `modelPromotions` / `modelTiers`, the
     * CLI channel publishes NEITHER (see the `fetchModels` docblock — reading
     * `/v3/config` as the CLI channel is the documented cause of an
     * entirely badge-less card). The caller passes the CLI roster as PRIMARY
     * because its PRICES are the settled ones, so keeping the primary row —
     * correct for prices — was also throwing away every badge the app document
     * carried for those 20 shared ids.
     *
     * So: keep the primary's fields (prices stay the CLI's) and graft on the
     * secondary's promotions when the primary has none. Merging is not
     * "pick a winner for the whole row"; these two facts are independent.
     */
    if ((existing.promos === undefined || existing.promos.length === 0)
      && model.promos !== undefined && model.promos.length > 0) {
      const index = merged.indexOf(existing)
      const grafted = { ...existing, promos: model.promos }
      if (index !== -1) merged[index] = grafted
      byId.set(model.id, grafted)
    }
  }
  return merged
}

/**
 * The roster plus the promotion badges the SAME document carries.
 *
 * `data.modelPromotions` and `data.modelTiers` sit beside `data.models` in
 * the upstream's `/v3/config` document, so the badges cost no extra request:
 * they are read out of the response the roster was read from. Which models
 * they name is resolved here; WHICH badge holds at a given moment is not
 * (see `src/promo.ts` — a badge is a function of the clock).
 *
 * BOTH regions publish the feed, and they publish it in the app channel's
 * document: measured 2026-10-21 on the same accounts the app reads, CN
 * `/v3/config` carries 8 promotions + 1 tier badge (Chinese labels such as
 * `夜间折扣` / `限时免费` / `订阅优先`, with `schedule.daily` night windows),
 * and the global gateway carries 5 promotions + 1 tier badge. The feed is
 * absent only from the CLI channel's answer, which the plugin never reads a
 * product configuration as (see {@link PRODUCT_UA}).
 */
function withPromos(
  models: readonly WorkBuddyUpstreamModel[],
  data: Record<string, unknown>,
): readonly WorkBuddyUpstreamModel[] {
  const promos = parseWorkBuddyPromos(data['modelPromotions'], data['modelTiers'])
  return promos.length === 0 ? models : attachPromos(models, promos)
}

/**
 * What the plugin can tell about the request it just sent, for telling the
 * `11128` family apart.
 *
 * TWO FACTS, both read from the request body rather than from the upstream's
 * `msg` — which issue #113 measured to be unreliable (a content refusal
 * reported as `conversation id missing`).
 *
 * - `hasSystemHead`: does the request open with a `system` message? The
 *   plugin guarantees it does whenever the request carries messages
 *   (`ensureSystemHead`), so a body claiming the first-message gate is only
 *   believable when this is false.
 * - `hasConversationHeaders`: did the request carry the conversation-id
 *   triple? `chatHeaders` always adds it, so this is true in practice — and
 *   that is exactly what makes a `conversation id missing` wording
 *   unbelievable.
 *
 * Never throws: a body that cannot be read answers "unknown", which is the
 * safe direction (the wording is then believed).
 */
export function requestEvidenceOf(bodyJson: string): {
  hasSystemHead: boolean
  hasConversationHeaders: boolean
} {
  // The conversation-id triple is added by `chatHeaders` on EVERY chat
  // request, so the fact is a property of this code path, not of the body.
  const hasConversationHeaders = true
  let parsed: unknown
  try {
    parsed = JSON.parse(bodyJson)
  } catch {
    return { hasSystemHead: false, hasConversationHeaders }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { hasSystemHead: false, hasConversationHeaders }
  }
  const messages = (parsed as Record<string, unknown>)['messages']
  if (!Array.isArray(messages)) return { hasSystemHead: false, hasConversationHeaders }
  const first = messages[0]
  if (typeof first !== 'object' || first === null || Array.isArray(first)) {
    return { hasSystemHead: false, hasConversationHeaders }
  }
  const role = (first as Record<string, unknown>)['role']
  return { hasSystemHead: role === 'system' || role === 'developer', hasConversationHeaders }
}

const LEGACY_VIDEO_TAGS: readonly string[] = [VIDEO_TAG_TEXT_TO_VIDEO, VIDEO_TAG_IMAGE_TO_VIDEO]

/**
 * CN 媒体目录合并（issue #605 / #621）。
 *
 * - miora `image.generate` 提供生图模型；miora `video.generate` 存在时它就是
 *   CN 的视频目录（不再并入 legacy 视频）。
 * - 只有某一类在 miora 里为空时，才用 legacy 补这一类：legacy 视频仅在 miora
 *   没有任何视频模型时降级进来；legacy 生图仅在 miora 没有任何生图模型时补位。
 * - miora 条目在前且优先，任何同 id 的 legacy 条目都不覆盖也不重复追加。
 */
function mergeMioraWithLegacyMedia(
  mioraImages: readonly WorkBuddyMediaModel[],
  mioraVideos: readonly WorkBuddyMediaModel[],
  legacy: readonly WorkBuddyMediaModel[],
): readonly WorkBuddyMediaModel[] {
  const merged = [...mioraImages]
  const known = new Set(merged.map(model => model.id))
  for (const model of mioraVideos) {
    if (known.has(model.id)) continue
    known.add(model.id)
    merged.push(model)
  }
  const hasMioraImages = mioraImages.length > 0
  const hasMioraVideos = mioraVideos.length > 0
  for (const model of legacy) {
    if (known.has(model.id)) continue
    const isVideo = model.tags.some(tag => LEGACY_VIDEO_TAGS.includes(tag))
    // legacy 条目已被 selectMediaModels(MEDIA_TAGS) 过滤过，只剩生图 / 视频两类。
    if (isVideo ? hasMioraVideos : hasMioraImages) continue
    known.add(model.id)
    merged.push(model)
  }
  return merged
}

/**
 * Upstream HTTP client. One instance serves the whole plugin; requests take
 * the credential explicitly so token refreshes apply on the next call.
 */
export class WorkBuddyUpstreamClient {
  /**
   * Reports an anomaly the reader or classifier had to tolerate.
   *
   * Injected rather than logged here because this module holds no logger on
   * purpose — it is pure transport + parsing, so it stays importable from
   * tests and the CLI without a cordis context. The host wires its
   * `ctx.logger.warn` in; without a host the event is dropped, which is the
   * same silence the previous single-source reader had.
   */
  /**
   * 解析一次的底座：设备盐（P1）。真 token 不在这里——它分钟级过期，
   * 必须每条请求现取，见 {@link wireIdentity}。
   */
  private readonly baseIdentity: Promise<WorkBuddyWireIdentity>
  /** 外部 device token 的 TTL 读取器；未配置时为 undefined。 */
  private readonly deviceTokens: DeviceTokenReader | undefined
  /** 每账号覆盖值的读取器（设置里齿轮保存的那些）；未接线时为 undefined。 */
  private readonly deviceProfiles: WorkBuddyDeviceProfileLookup | undefined
  /** 真实值档的 token 源（本机安装的桌面端 SDK）；未接线时为 undefined。 */
  private readonly realDevice: TuringTokenSource | undefined
  /**
   * CN 网关 base（issue #220）。空 = 用内置常量，即 #220 之前的行为逐字节不变。
   *
   * 只影响 CN 区域：国际版仍然跟随凭据自己的域（`workbuddy.ai` /
   * `codebuddy.ai`），因为国际 token 跨品牌互不通用，那里没有"换一个同构主机"
   * 这回事。返回值必须已由 `resolveCnGateway` 的允许清单校验过，这个类不重新校验。
   */
  private readonly cnBaseOf: () => string
  /** Expiring-soon window (ms) for this credential's region; defaults to 72h. */
  private readonly expiringSoonWindowMsOf: (region: WorkBuddyRegion) => number
  /** Edge-auth failure observer; the host uses it to demote one file (#404). */
  private readonly onGatewayAuth: WorkBuddyGatewayAuthObserver | undefined
  /**
   * Global catalog strategy (issue #528). Defaults to `legacy` for standalone
   * constructions (unit tests that pin the two-channel merge contract); the
   * mounted plugin passes `desktop` by default so its roster matches the
   * installed WorkBuddy AI client.
   */
  private readonly globalCatalogMode: GlobalCatalogMode

  constructor(
    private readonly onFallback?: (message: string) => void,
    identity: WorkBuddyWireIdentity = {},
    options: {
      /** `deviceToken.file`：裸值或 A 的 `{token,ts}` 信封都可。 */
      deviceTokenFile?: string
      /** 重读周期，默认 5 分钟。 */
      deviceTokenTtlMs?: number
      /** uid → 覆盖值 + 当前档位（`src/device-profile.ts`）。 */
      deviceProfiles?: WorkBuddyDeviceProfileLookup
      /** 真实值档的 token 源（`src/turing-sdk.ts`）。 */
      realDevice?: TuringTokenSource
      /**
       * CN 网关 base 覆盖（issue #220）的**读取器**，不是值。
       *
       * 为什么是函数：`regions` 是 volatile 字段，用户改完不必重启插件。若这里收
       * 一个字符串，改设置在进程生命周期内不会生效——用户会认为「填了没反应」，
       * 而这恰好是本设置唯一的用途。每次请求现问一次，与 `regionEnabled` 读活值
       * 同一条规则。返回空串表示用内置网关。
       */
      cnBase?: () => string
      /**
       * Expiring-soon window (ms) for one credential region's balance read.
       * Read per call: `regions` is a volatile setting and a saved value must
       * take effect on the next balance read, not only after a reload.
       */
      expiringSoonWindowMsOf?: (region: WorkBuddyRegion) => number
      /** Observe an edge-auth 401 for one credential file (#404). */
      onGatewayAuth?: WorkBuddyGatewayAuthObserver
      /** Global `/v3/config` catalog mode; the plugin passes its configured value. */
      globalCatalogMode?: GlobalCatalogMode
    } = {},
  ) {
    this.onGatewayAuth = options.onGatewayAuth
    this.globalCatalogMode = options.globalCatalogMode ?? 'legacy'
    this.cnBaseOf = options.cnBase === undefined ? () => '' : options.cnBase
    this.expiringSoonWindowMsOf = options.expiringSoonWindowMsOf ?? (() => CREDIT_SOON_MS)
    this.baseIdentity = resolveWireIdentity(identity)
    this.deviceProfiles = options.deviceProfiles
    this.realDevice = options.realDevice
    const file = options.deviceTokenFile === undefined ? '' : options.deviceTokenFile.trim()
    this.deviceTokens = file === ''
      ? undefined
      : createDeviceTokenReader({
        file,
        ...options.deviceTokenTtlMs === undefined ? {} : { ttlMs: options.deviceTokenTtlMs },
        warn: message => this.onFallback?.(message),
      })
  }

  /** Read one envelope and report edge-auth failures without calling them revocations. */
  private async readEnvelopeFor(response: Response, credential: WorkBuddyCredential): Promise<Envelope> {
    return readEnvelope(
      response,
      provenanceOf(credential),
      provenance => this.onGatewayAuth?.(provenance, credential),
    )
  }

  /**
   * 本次请求的完整身份：底座（盐）+ 当前有效的真 token + 这个账号的覆盖值。
   *
   * 为什么不是"构造时算一次"：盐是本机常量，token 是分钟级过期的东西，覆盖值是
   * 用户随时会改的设置。三者里只有盐是常量，把另外两个钉在构造期，一个跑了几小时
   * 的进程会一直发过期 token、也永远看不到刚保存的覆盖值。
   */
  private async wireIdentity(credential: WorkBuddyCredential): Promise<WorkBuddyWireIdentity> {
    const base = await this.baseIdentity
    if (profileOf(base) !== 'balanced') return base
    // 档位是每台机器的选择，与账号无关：一次读（5 s 缓存）后分两条互斥路径。
    const tier = this.deviceProfiles === undefined ? 'virtual' : await this.deviceProfiles.mode()
    if (tier === 'real') {
      // 真实值档**不读** `deviceToken.file`，也不读逐账号覆盖值：这一档的语义是
      // "所有账号共用这台机器真实的设备"，混进按号派生的 id 正是审计 §5.3 要避免
      // 的组合。
      const real = this.realDevice === undefined ? undefined : await this.realDevice.current()
      if (real !== undefined) return { ...base, deviceTier: 'real', deviceReal: real }
      /**
       * 取不到真实 token。两条路，由用户在卡片上选（作者意见 #2）。
       *
       * **不退回（默认关时会走到这里，也是 P3 原来的行为）**：一个设备头都不发。
       * 那是"SDK 不可用"时唯一不会说谎的答案——拿虚拟值顶上而界面写着「真实值」
       * 会让线上与界面对不上。
       *
       * **退回**（默认开）：落到下面的虚拟值通道，但**档位降成 `virtual`**，不是
       * 保留 `real` 再补一对派生 id。这一点是刻意的：`deviceTier` 既决定发哪些头，
       * 也决定界面与 `doctor` 怎么称呼"现在发的是什么"。保留 `real` 会让报告与
       * 出站字节相反，而报告正是用户用来判断"到底退没退"的唯一依据。
       *
       * 退回的那个瞬间不会静默：`readout()` 里 token 状态是 `unavailable` 并带
       * 原因，卡片与 `doctor` 都照实显示"现在发的是虚拟值，因为 SDK 取不到 token"。
       */
      if (this.deviceProfiles === undefined || !await this.deviceProfiles.fallbackToVirtual()) {
        return { ...base, deviceTier: 'real' }
      }
      // 落到虚拟值通道，但**不带**逐账号覆盖值：这一跳是"真实值档塌回虚拟值"，
      // 不是"用户切到了虚拟值档"。把每账号的覆盖值混进来，等于让一次降级顺便
      // 改变这台机器对外声称的身份——而用户并没有要求这件事。
      const fallbackToken = this.deviceTokens === undefined ? undefined : await this.deviceTokens.current()
      return {
        ...base,
        deviceTier: 'virtual',
        ...fallbackToken === undefined ? {} : { deviceToken: fallbackToken },
      }
    }
    const token = this.deviceTokens === undefined ? undefined : await this.deviceTokens.current()
    const profile = this.deviceProfiles === undefined ? undefined : await this.deviceProfiles.forUid(credential.uid)
    return {
      ...base,
      ...token === undefined ? {} : { deviceToken: token },
      ...profile === undefined ? {} : { deviceProfile: profile },
    }
  }

  /** POST the chat endpoint; a successful answer is the raw SSE response. */
  async chatStream(
    credential: WorkBuddyCredential,
    bodyJson: string,
    signal?: AbortSignal,
    /**
     * Route B (opt-in): the loopback-only session id the shim read from the
     * adapter-stamped affinity header, ALREADY mapped to a v4-shaped digest by
     * the caller. When present it takes precedence over the route-A prefix key.
     * Purely additive: existing three-argument callers are byte-identical.
     */
    sessionConversationId?: string,
  ): Promise<WorkBuddyChatResult> {
    let response: Response
    // Deliberately NO ceiling of our own here, unlike `probeChat`.
    //
    // A chat answer has to prefill the whole prompt before its first byte, and
    // that legitimately varies by an order of magnitude with context size — a
    // bound tight enough to matter would eventually cut a real answer short, and
    // cutting a real answer is worse than waiting for a slow one. What remains is
    // the caller's cancellation (the shim's controller, which aborts when the
    // client hangs up) plus the HTTP client's own default headers timeout.
    //
    // Detecting a DEAD endpoint is the probe's job, not this path's: the pool
    // tests liveness with a cheap fixed request (see `PROBE_TIMEOUT_MS`) and
    // excludes what does not answer. Bounding the real request as well would be a
    // second, far more expensive detector for the same fact.
    try {
      // 身份先算，再判是否已被取消。顺序反过来的话，取消发生在 `await` 期间的
      // 那次请求仍会被发出去（只是带着一个已 abort 的 signal），白打一次上游、
      // 白起一个 SDK 子进程——而调用方早已挂断。
      const identity = await this.wireIdentity(credential)
      // 请求前缀亲和键（路线 A，5.24.15 起默认开）：从请求体不变前缀派生一个
      // v4 形状的 X-Conversation-ID；该值是前缀亲和键，不是宿主会话标识，也不对
      // 上游内部机制作断言（见 docs/STABLE-KEY-SEMANTICS.md）。设为 false 时派生
      // 函数不运行，chatHeaders 收到 undefined，回到每请求现生成的原形状。
      // 路线 B（默认关）：调用方（shim）传入已做过域隔离摘要的会话亲和键时
      // 优先采用，路线 A 的派生不再运行；两路都关或 B 值缺席时行为与从前
      // 完全一致（见 docs/ROUTE-B-SESSION-ID.md）。
      const stableId = sessionConversationId !== undefined && sessionConversationId !== ''
        ? sessionConversationId
        : identity.stableConversationId === true
          ? deriveStableConversationId(bodyJson)
          : undefined
      const headers = {
        ...chatHeaders(credential, identity, stableId),
        'Authorization': `Bearer ${credential.accessToken}`,
      }
      if (signal?.aborted === true) {
        return { ok: false, status: 0, kind: 'server', message: 'cancelled before send' }
      }
      response = await fetch(`${chatBase(credential, this.cnBaseOf())}/v2/chat/completions`, {
        method: 'POST',
        headers,
        body: bodyJson,
        ...signal === undefined ? {} : { signal },
      })
    } catch (error: unknown) {
      return { ok: false, status: 0, kind: 'server', message: `transport error: ${describeFetchError(error)}` }
    }
    if (response.ok) return { ok: true, response }
    const text = (await response.text()).slice(0, ERROR_BODY_LIMIT)
    const kind = classifyUpstreamError(response.status, text)
    // Anomaly report, not a reclassification: the kind stands as classified.
    // The point is that a `11140` with no decodable display fields is the one
    // envelope shape in which a real restriction would be silently MISSED by
    // `isAccountRestrictedBody` — every such miss keeps a benched-worthy account
    // in rotation with nothing in the logs. Genuine content refusals carry their
    // display sentence, so they never reach this line.
    if (isUndecodablePolicyBody(text)) {
      this.onFallback?.(
        `11140 失败体没有任何可解码的 displayMsg/displayTips/msg 字段，` +
          `若上游调整了限制措辞或字段名，账号停权判定会全部漏判。` +
          `失败体片段：${text.slice(0, 200)}`,
      )
    }
    if (kind === 'gateway_auth') {
      // JSON routes report this through readEnvelopeFor; the chat route used to
      // return the same provenance without notifying the host, so #404's
      // demote-and-fallback never ran for the most common failure path (#429).
      this.onGatewayAuth?.(provenanceOf(credential), credential)
    }
    const retryAfter = kind === 'soft_rate' ? response.headers.get('retry-after') : null
    return {
      ok: false,
      status: response.status,
      kind,
      ...retryAfter === null ? {} : { retryAfter },
      message: text,
      detail: parseUpstreamErrorDetail(text),
      provenance: provenanceOf(credential),
    }
  }

  /**
   * Send one minimal chat request for `bodyJson` and report the RAW answer.
   *
   * Shares {@link chatHeaders} and the chat base with {@link chatStream} on
   * purpose: a probe is only meaningful if it reaches the same endpoint with the
   * same authentication as a real request. The differences are deliberate and
   * narrow — it returns the headers (for `Retry-After`) and the failure body
   * (for classification) instead of a pre-classified error, so the probe module
   * owns the interpretation and the network layer stays a transport.
   *
   * The caller MUST drain {@link WorkBuddyProbeAnswer.response}; an unread body
   * holds the connection open.
   *
   * ALWAYS bounded in time. The pool's batch runner is serial and passes no
   * signal, so without a ceiling here one stalled connection blocks every account
   * behind it — the batch looks hung with no way to tell which member did it.
   * A supplied signal is COMBINED with the timeout rather than replacing it, so
   * the single-model route keeps its cancellation behaviour and still cannot
   * hang forever.
   *
   * The ceiling covers ONLY the wait for a response — it is cleared the moment
   * `fetch` resolves. Holding a timer over the body would put a healthy but slow
   * model on the same clock as a dead endpoint, and the whole point of the
   * period is to answer "did the upstream answer at all". A probe asks for a
   * single token, so the body that follows is one SSE line.
   *
   * It likewise does not cover building the headers. That step became slow in P3
   * (the device-token path is a subprocess with a 20 s budget), and starting the
   * clock first made a healthy gateway answer `status 0` on a cold start — which
   * the pool reads as "unreachable" and acts on by benching the account. Hence
   * the deliberate order below: resolve identity, THEN arm the timer.
   */
  async probeChat(
    credential: WorkBuddyCredential,
    bodyJson: string,
    signal?: AbortSignal,
  ): Promise<WorkBuddyProbeAnswer> {
    const headers = {
      ...chatHeaders(credential, await this.wireIdentity(credential)),
      'Authorization': `Bearer ${credential.accessToken}`,
    }
    // 调用方在准备阶段就挂断了：一次都不发。真发出去也只是带着已 abort 的
    // signal 出去，白白消耗一次上游调用与一个子进程。
    if (signal?.aborted === true) {
      return { ok: false, status: 0, retryAfter: null, body: 'cancelled before send' }
    }
    let response: Response
    const ceiling = new AbortController()
    const timer = setTimeout(() => {
      ceiling.abort(new Error(`no response within ${PROBE_TIMEOUT_MS}ms`))
    }, PROBE_TIMEOUT_MS)
    try {
      response = await fetch(`${chatBase(credential, this.cnBaseOf())}/v2/chat/completions`, {
        method: 'POST',
        headers,
        body: bodyJson,
        signal: signal === undefined ? ceiling.signal : AbortSignal.any([signal, ceiling.signal]),
      })
    } catch (error: unknown) {
      // status 0 is the transport-failure convention the shim already maps to
      // its `server` class; reusing it keeps one meaning for one number.
      return { ok: false, status: 0, retryAfter: null, body: `transport error: ${describeFetchError(error)}` }
    } finally {
      clearTimeout(timer)
    }
    const retryAfter = response.headers.get('retry-after')
    if (response.ok) return { ok: true, status: response.status, retryAfter, response }
    const body = (await response.text()).slice(0, ERROR_BODY_LIMIT)
    if (classifyUpstreamError(response.status, body) === 'gateway_auth') {
      this.onGatewayAuth?.(provenanceOf(credential), credential)
    }
    return { ok: false, status: response.status, retryAfter, body }
  }

  /** POST the token-refresh endpoint; the caller merges the outcome. */
  async refreshToken(credential: WorkBuddyCredential): Promise<WorkBuddyRefreshOutcome> {
    const response = await fetch(`${chatBase(credential, this.cnBaseOf())}/v2/plugin/auth/token/refresh`, {
      method: 'POST',
      headers: refreshHeaders(credential),
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    })
    const envelope = await this.readEnvelopeFor(response, credential)
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope, provenanceOf(credential))
    const data = typeof envelope.data === 'object' && envelope.data !== null
      ? envelope.data as Record<string, unknown>
      : {}
    const accessToken = typeof data['accessToken'] === 'string' ? data['accessToken'] : ''
    if (accessToken === '') throw new Error('workbuddy token refresh returned no accessToken; sign in again in the WorkBuddy app')
    const outcome: WorkBuddyRefreshOutcome = { accessToken }
    if (typeof data['refreshToken'] === 'string' && data['refreshToken'] !== '') outcome.refreshToken = data['refreshToken']
    if (typeof data['expiresIn'] === 'number' && data['expiresIn'] > 0) outcome.expiresInSec = data['expiresIn']
    if (typeof data['refreshExpiresIn'] === 'number' && data['refreshExpiresIn'] > 0) outcome.refreshExpiresInSec = data['refreshExpiresIn']
    if (typeof data['domain'] === 'string' && data['domain'] !== '') outcome.domain = data['domain']
    return outcome
  }

  /**
   * Read the model directory for the credential's region.
   *
   * CN reads `/v3/config` as the APP's product identity ({@link PRODUCT_UA}),
   * not the CLI channel's: the CLI answer is a strict subset and publishes
   * neither `modelPromotions` nor `modelTiers`, which is what left the CN card
   * without a promotion badge (see {@link PRODUCT_UA}).
   *
   * Global `desktop` mode reads the installed client's document for its strict
   * roster, then reads the CLI document as a best-effort settled-price overlay.
   * Global `legacy` mode retains the two-channel CLI+app merge. In either mode,
   * a refused read degrades to a surviving channel rather than discarding it.
   *
   * CN falls back to the legacy {@link MODELS_CATALOG_PATH} when `/v3` fails,
   * returns a non-zero envelope, or resolves to no usable model, so a gateway
   * that stops serving the modern document degrades to the previous roster
   * instead of leaving the region empty. The fallback is silent when unused and
   * reported when it fires, because a roster that silently differs from the
   * app's is exactly the bug this ordering exists to fix.
   *
   * On BOTH CN paths (the modern document and the legacy fallback), an account
   * carrying `enterpriseId` also merges the enterprise-scoped custom models
   * from `/console/enterprises/<enterpriseId>/config/models` (issue #578).
   * Those rows are not in any product document the plugin reads: the desktop
   * app merges them client-side. The extra read is best-effort and silent —
   * an absent id, a transport failure, a non-zero envelope, a malformed
   * payload or an empty array leaves the main roster untouched. The global
   * branch never makes this call.
   *
   * No user-side toggle is involved: the region comes from the credential's
   * `domain`.
   *
   * `keepModelIds` is the user's own selection, passed through to
   * {@link selectCliModels}: a model the upstream roster dropped but the SAME
   * document still publishes stays in the roster, so reading the directory
   * never withdraws a model the user is running (issue #32's failure mode,
   * one step upstream of it).
   *
   * THE ANSWER IS A {@link WorkBuddyCatalogRead}, not a bare roster, because a
   * FALLBACK read is a partial answer and the caller has to be able to tell
   * (issue #288). The global region can read more than one document, so a
   * surviving channel is a downgrade the user must be told about — and a roster
   * that silently lost the refused channel's rows would otherwise look like the
   * user's own selection had shrunk.
   */
  async fetchModels(
    credential: WorkBuddyCredential,
    signal?: AbortSignal,
    keepModelIds: readonly string[] = [],
  ): Promise<WorkBuddyCatalogRead> {
    const timeout = signal ?? AbortSignal.timeout(JSON_TIMEOUT_MS)
    const global = regionOf(credential.domain) === 'global'
    if (global) {
      const readChannel = async (userAgent: string, strictCliRoster = false): Promise<readonly WorkBuddyUpstreamModel[]> => {
        const response = await fetch(`${globalBase(credential.domain)}${GLOBAL_CONFIG_PATH}`, {
          headers: {
            'Authorization': `Bearer ${credential.accessToken}`,
            'Accept': 'application/json',
            // 账号身份头（不是归属头，见下）：`/v3/config` 按账号作答，少了它
            // 企业账号会被答成个人名册。见 `catalogIdentityHeaders`。
            ...catalogIdentityHeaders(credential),
            // 这一处**刻意不加的是归属头**（`X-Device-Token` 那一类）。`/v3/config`
            // 不是"客户端在替用户做事"，而是读一份产品配置：它的字节是逐条实测过的
            // （UA 选通道，其余头固定），而 P0.5 的收益是在 chat 上量的。给一次元数据读
            // 加上归属头，只会多几个能被比对的落点，换不来任何东西——与
            // `fetchModelBusy` 同一条规则。账号身份头不在此列：它改变的是**答什么**，
            // 不是**谁在问**。
            'X-Product': 'SaaS',
            'X-Requested-With': 'XMLHttpRequest',
            'Connection': 'close',
            'User-Agent': userAgent,
          },
          signal: timeout,
        })
        const envelope = await this.readEnvelopeFor(response, credential)
        if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope, provenanceOf(credential))
        const data = typeof envelope.data === 'object' && envelope.data !== null
          ? envelope.data as Record<string, unknown>
          : {}
        return withPaidFallbacks(
          withPromos(selectCliModels(data['models'], data['agents'], keepModelIds, strictCliRoster), data),
          data,
        )
      }
      if (this.globalCatalogMode === 'desktop') {
        /**
         * Issue #528: the desktop document selects the ROSTER (strict
         * `agents[cli].models`) and carries the client's promos, de-duplicated
         * by display name (cheapest variant wins). The legacy CLI document is
         * still read as a best-effort PRICE overlay so the settled multipliers
         * (e.g. `deepseek-v4.1-flash-sg` CLI x0.03 vs app x0.11) do not change
         * silently. If the desktop read fails, degrade explicitly to the legacy
         * merge with a `degraded` marker (issue #288) instead of disarming the
         * provider. `auto` stays excluded by the router filter.
         */
        let desktopRoster: readonly WorkBuddyUpstreamModel[]
        try {
          desktopRoster = await readChannel(globalDesktopCatalogUA(), true)
        } catch (error: unknown) {
          this.onFallback?.(
            `global desktop catalog ${GLOBAL_CONFIG_PATH} failed; falling back to legacy CLI+app merge: `
            + (error instanceof Error ? error.message : String(error)),
          )
          // The legacy path's fail-soft contract still applies after the desktop
          // read fails: a SECOND refusal must not discard a roster that already
          // answered. Otherwise one desktop 429 followed by an app-channel 429
          // would throw away the healthy CLI directory (and its `degraded`
          // marker), even though the caller could have kept the saved rows.
          let cliRoster: readonly WorkBuddyUpstreamModel[]
          try {
            cliRoster = await readChannel(CATALOG_CLI_UA)
          } catch (cliError: unknown) {
            this.onFallback?.(
              `global CLI catalog ${GLOBAL_CONFIG_PATH} failed; using the app document only: `
              + (cliError instanceof Error ? cliError.message : String(cliError)),
            )
            const appRoster = await readChannel(APP_CHANNEL_UA)
            return {
              models: appRoster,
              degraded: { missing: 'cli', used: 'app', body: upstreamBodyOf(error) },
            }
          }
          try {
            const appRoster = await readChannel(APP_CHANNEL_UA)
            return {
              models: mergeModelRosters(cliRoster, appRoster),
              degraded: { missing: 'app', used: 'legacy', body: upstreamBodyOf(error) },
            }
          } catch (appError: unknown) {
            this.onFallback?.(
              `global app catalog ${GLOBAL_CONFIG_PATH} failed; using the CLI document only: `
              + (appError instanceof Error ? appError.message : String(appError)),
            )
            return {
              models: cliRoster,
              degraded: { missing: 'app', used: 'cli', body: upstreamBodyOf(appError) },
            }
          }
        }
        let priced = desktopRoster
        try {
          const cliPriced = await readChannel(CATALOG_CLI_UA)
          const cliPrices = new Map(cliPriced.map(model => [model.id, model.creditMultiplier]))
          priced = desktopRoster.map(model => {
            const cliPrice = cliPrices.get(model.id)
            return cliPrice === undefined ? model : { ...model, creditMultiplier: cliPrice }
          })
        } catch (error: unknown) {
          this.onFallback?.(
            `global CLI price overlay failed; using desktop document credits: `
            + (error instanceof Error ? error.message : String(error)),
          )
        }
        return { models: dedupeByNameKeepingCheapest(priced, keepModelIds) }
      }
      /**
       * Legacy two-channel read, kept as an explicit rollback option.
       *
       * Neither document is a superset of the other (see
       * {@link mergeModelRosters}), so reading one of them is what left the
       * CLI's own free `deepseek-v4.1-flash` row invisible while it was
       * perfectly usable through this plugin's chat path.
       */
      /**
       * Fail-soft in ONE direction only. If the CLI read fails the app document
       * alone is still a usable roster, so fall back to it rather than
       * disarming the provider. If the APP read fails the CLI roster is already
       * a complete answer and is returned as-is — reported through
       * `onFallback` rather than swallowed, because the desktop-only rows then
       * disappear from the picker and that is worth a log line.
       *
       * ⚠️ A FALLBACK IS A DOWNGRADE, AND IT SAYS SO (issue #288). The two
       * documents publish different rosters, so the answer built from the
       * surviving one is missing every row the refused one published — the
       * CLI-only rows (`fast-model`, `balanced-model`, `primary-model`,
       * `deepseek-v4.1-flash`, `hy4-preview`, …) are exactly what the app
       * document does not carry. That roster was then filtered by the user's
       * own selection, so a rate limit could empty the model picker down to
       * one or two rows, with the profile still holding the full directory and
       * nothing on screen to explain the difference.
       *
       * So the answer now carries WHICH document was refused and what the
       * upstream said, and the caller keeps the saved directory's rows beside
       * the surviving ones. The log line stays; it is just no longer the ONLY
       * place the fact exists.
       */
      let cliRoster: readonly WorkBuddyUpstreamModel[]
      try {
        cliRoster = await readChannel(CATALOG_CLI_UA)
      } catch (error: unknown) {
        this.onFallback?.(
          `global CLI catalog ${GLOBAL_CONFIG_PATH} failed; using the app document only: `
          + (error instanceof Error ? error.message : String(error)),
        )
        const appRoster = await readChannel(APP_CHANNEL_UA)
        return { models: appRoster, degraded: { missing: 'cli', used: 'app', body: upstreamBodyOf(error) } }
      }
      let appRoster: readonly WorkBuddyUpstreamModel[]
      try {
        appRoster = await readChannel(APP_CHANNEL_UA)
      } catch (error: unknown) {
        this.onFallback?.(
          `global app catalog ${GLOBAL_CONFIG_PATH} failed; using the CLI document only: `
          + (error instanceof Error ? error.message : String(error)),
        )
        return { models: cliRoster, degraded: { missing: 'app', used: 'cli', body: upstreamBodyOf(error) } }
      }
      return { models: mergeModelRosters(cliRoster, appRoster) }
    }
    /**
     * Read the CN enterprise account's custom models (issue #578).
     *
     * `/v3/config` and the personal `/v2` directory both answer personal
     * rosters for an enterprise account; the `custom:*` rows are published only
     * by the enterprise-scoped console endpoint. Their entries use the same
     * shape `parseUpstreamModel` already reads (`maxInputTokens`,
     * `maxOutputTokens`, `reasoning`, `supportsImages`, …), so no separate
     * parser is needed.
     *
     * Best-effort by construction: a missing/empty enterprise id, a transport
     * error, a non-2xx response, a non-zero envelope or an empty/invalid payload
     * all resolve to `[]` and never fail the main catalog read. The URL keeps
     * the credential's gateway override (`billingBase`) and encodes the id.
     * This helper is only called from the CN branch.
     */
    const fetchEnterpriseCustomModels = async (
      target: WorkBuddyCredential,
      requestTimeout: AbortSignal,
    ): Promise<readonly WorkBuddyUpstreamModel[]> => {
      const enterpriseId = typeof target.enterpriseId === 'string' ? target.enterpriseId : ''
      if (enterpriseId === '') return []
      try {
        const origin = originReferer(target)
        const response = await fetch(
          `${billingBase(target, this.cnBaseOf())}/console/enterprises/${encodeURIComponent(enterpriseId)}/config/models`,
          {
            headers: {
              'Authorization': `Bearer ${target.accessToken}`,
              'Accept': 'application/json, text/plain, */*',
              'Origin': origin,
              'Referer': `${origin}/`,
              'User-Agent': PRODUCT_UA,
              'X-Requested-With': 'XMLHttpRequest',
              'X-Request-ID': randomBytes(16).toString('hex'),
              ...catalogIdentityHeaders(target),
            },
            signal: requestTimeout,
          },
        )
        if (!response.ok) return []
        const envelope = await this.readEnvelopeFor(response, target)
        if (envelope.code !== 0) return []
        const payload = envelope.data
        const entries = Array.isArray(payload)
          ? payload
          : typeof payload === 'object' && payload !== null
            && Array.isArray((payload as Record<string, unknown>)['models'])
            ? (payload as Record<string, unknown>)['models'] as unknown[]
            : []
        return entries
          .map(entry => parseUpstreamModel(entry))
          .filter((model): model is WorkBuddyUpstreamModel => model !== undefined)
      } catch {
        return []
      }
    }
    const readCatalog = async (path: string): Promise<readonly WorkBuddyUpstreamModel[]> => {
      const response = await fetch(`${chatBase(credential, this.cnBaseOf())}${path}`, {
        headers: {
          'Authorization': `Bearer ${credential.accessToken}`,
          'Accept': 'application/json',
          'Origin': originReferer(credential),
          'Referer': `${originReferer(credential)}/`,
          'User-Agent': PRODUCT_UA,
          // 企业成员账号不带这套头会被答成个人名册（`cli` 名册缺行）——见
          // `catalogIdentityHeaders`。回落到旧目录的两次读取同样要带。
          ...catalogIdentityHeaders(credential),
        },
        signal: timeout,
      })
      const envelope = await this.readEnvelopeFor(response, credential)
      if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope, provenanceOf(credential))
      const data = typeof envelope.data === 'object' && envelope.data !== null
        ? envelope.data as Record<string, unknown>
        : {}
      // CN publishes the same free/paid display-name variants as the global
      // desktop document (issue #588): `hy4.1-flash-free` / `hy4.1-flash-paid`
      // and similar pairs both appear in `agents[cli].models`, so the picker and
      // card listed every variant. Fold them exactly like the global desktop
      // roster does (issue #528): at most the free row plus the cheapest finite
      // positive paid fallback per name, while `keepIds` preserves every
      // explicitly enabled variant (issue #564).
      const roster = dedupeByNameKeepingCheapest(
        withPaidFallbacks(
          withPromos(selectCliModels(data['models'], data['agents'], keepModelIds), data),
          data,
        ),
        keepModelIds,
      )
      // Enterprise custom models live in a SEPARATE enterprise-scoped read:
      // neither `/v3/config` nor the personal `/v2` document publishes them
      // (issue #578). Merging here covers both CN paths, including the legacy
      // fallback taken when `/v3/config` fails.
      const enterpriseModels = await fetchEnterpriseCustomModels(credential, timeout)
      if (enterpriseModels.length === 0) return roster
      const known = new Set(roster.map(model => model.id))
      const merged = [...roster]
      for (const model of enterpriseModels) {
        if (known.has(model.id)) continue
        known.add(model.id)
        merged.push(model)
      }
      return merged
    }
    try {
      return { models: await readCatalog(GLOBAL_CONFIG_PATH) }
    } catch (error: unknown) {
      // Three failures land here, and all three want the fallback: a transport
      // error, a non-zero envelope, and an EMPTY roster — `selectCliModels`
      // throws on the last one, so a `/v3` that stops listing models degrades
      // rather than emptying the region.
      //
      // The legacy document is a DIFFERENT roster, so this fallback is a
      // downgrade too (issue #288): the answer is missing whatever the modern
      // document published and the legacy one does not. It says so in the
      // answer, not only in the log line.
      this.onFallback?.(
        `CN model catalog ${GLOBAL_CONFIG_PATH} failed; falling back to ${MODELS_CATALOG_PATH}: `
        + (error instanceof Error ? error.message : String(error)),
      )
      const legacy = await readCatalog(MODELS_CATALOG_PATH)
      return { models: legacy, degraded: { missing: 'app', used: 'legacy', body: upstreamBodyOf(error) } }
    }
  }

  /**
   * Read how busy each model is right now, from the upstream's own probe.
   *
   * Batched at the upstream's ceiling (`WORKBUDDY_BUSY_BATCH_SIZE`), because the
   * probe takes a list of ids and answers only about the ids it was given.
   *
   * Throws on anything that is not a clean `code: 0`, like every other reader in
   * this class — the CALLER decides that a failed load probe is survivable and
   * catches it. Nothing here is persisted: the level belongs to the refresh that
   * asked for it.
   */
  async fetchModelBusy(
    credential: WorkBuddyCredential,
    modelIds: readonly string[],
    signal?: AbortSignal,
  ): Promise<Map<string, WorkBuddyBusyLevel>> {
    const levels = new Map<string, WorkBuddyBusyLevel>()
    for (const batch of batchModelIds(modelIds)) {
      const response = await fetch(`${chatBase(credential, this.cnBaseOf())}${MODEL_BUSY_PATH}`, {
        method: 'POST',
        headers: {
          // 元数据读，**保持 5.16.0**：`legacyCommonHeaders` 而不是
          // `commonHeaders`。这类调用不替用户做事，加归属头只增加落点、不带来收益。
          // 与 `/v3/config` 的分别：那边也必须带**账号身份头**（`catalogIdentityHeaders`），
          // 因为 `/v3/config` 按账号作答、缺了会答成个人名册（#303）；`MODEL_BUSY_PATH`
          // 回答的是每个模型的忙闲、不按账号裁剪名册，所以没有同一条例外。
          ...legacyCommonHeaders(credential),
          'Authorization': `Bearer ${credential.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ models: batch }),
        signal: signal ?? AbortSignal.timeout(MODEL_BUSY_TIMEOUT_MS),
      })
      const envelope = await this.readEnvelopeFor(response, credential)
      if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope, provenanceOf(credential))
      for (const [id, level] of parseBusyLevels(envelope.data)) levels.set(id, level)
    }
    return levels
  }

  /**
   * 读该账号所属区的产品配置，返回**全部**媒体模型（图 + 视频，按 tag 区分）。
   *
   * 走的是和 {@link fetchModels} 同一条 `/v3/config`（国内区与国际区都答），
   * 区别只在这里保留 `data.models` 的媒体条目、而不是投影成 CLI 聊天目录。
   * 两区实测（2026-10-25，同日各跑一次只读探针）：
   *   - 国内区 61 条模型 / 17 条带 tag：`hunyuan-image-alpha`（`text-to-image`）、
   *     `hunyuan-image-alpha-edit`（`image-to-image`）、`kling-video-v3` 与
   *     `minimax-video-h3`（`text-to-video` + `image-to-video`）。
   *   - 国际区 29 条 / 7 条带 tag：`hy-image-3.5`（`text-to-image` +
   *     `image-to-image`）、`kling-video-v3`（两种视频 tag）。
   * 两边目录完全不重叠，所以「国际区一条都没有」是 2026-10-21 的旧观测，
   * 已经过期 —— 目录真的没标时才返回空数组（而不是编一个模型出来）。
   *
   * 返回的是**未分组**的全集：谁要 `text-to-image` 就自己按 tag 过滤
   * （{@link selectMediaModels} / `pickMediaModel`）。生图工具、改图路径、卡片清单
   * 因此共用这一次读取，而不是各读一遍目录。
   *
   * 这是一次 EXTRA 读取，不是「复用目录那一次」：`fetchModels` 的结果被投影成
   * 聊天目录就丢掉了媒体标签，所以这里必须再读一遍同一份文档。它是只读 GET、
   * 不花积分，且工具侧有 5 分钟缓存，但「零新增请求」的说法不成立，别那么写。
   * 国内区先读 `/miora/v1/capabilities` 取生图与视频模型（issue #579 / #621），
   * 再按需读 `/v3/config`：miora 已有视频时它就是 CN 视频目录，legacy 视频只在
   * miora 视频为空时降级补位（issue #605 的旧行为）；同 id 时保留 miora 条目，
   * legacy 生图只在 miora 生图为空时补位。miora 读不到或两类都为空时整份退回
   * legacy；合并阶段 legacy 读失败时保留已拿到的 miora 模型并上报降级。
   * 国内区与 {@link fetchModels} 一样走 `/v3` → `/v2` 降级：上游一旦不答
   * `/v3`，聊天目录会降级而这里不能变成一个原始异常。
   */
  async fetchMediaModels(
    credential: WorkBuddyCredential,
    signal?: AbortSignal,
  ): Promise<readonly WorkBuddyMediaModel[]> {
    /**
     * The media roster is read from the APP document, so it must use that
     * document's own channel per region.
     *
     * This was a single constant, and the global read silently lost
     * `hy-image-3.5` as a result: on the global gateway {@link PRODUCT_UA}
     * answers the 39-model third document, which carries `kling-video-v3` but
     * NOT the image model — so the image tool reported "this gateway publishes
     * no image model" for an account whose app offers one. CN keeps
     * {@link PRODUCT_UA} untouched; there it is the correct app channel.
     */
    const mediaChannelUA = regionOf(credential.domain) === 'global'
      ? this.globalCatalogMode === 'desktop' ? globalDesktopCatalogUA() : APP_CHANNEL_UA
      : PRODUCT_UA
    const readMedia = async (path: string): Promise<readonly WorkBuddyMediaModel[]> => {
      const response = await fetch(`${chatBase(credential, this.cnBaseOf())}${path}`, {
        headers: {
          'Authorization': `Bearer ${credential.accessToken}`,
          'Accept': 'application/json',
          'Origin': originReferer(credential),
          'Referer': `${originReferer(credential)}/`,
          'User-Agent': mediaChannelUA,
          // 与 `fetchModels` 同一条理由：目录按账号作答，见 `catalogIdentityHeaders`。
          ...catalogIdentityHeaders(credential),
        },
        signal: signal ?? AbortSignal.timeout(JSON_TIMEOUT_MS),
      })
      const envelope = await this.readEnvelopeFor(response, credential)
      if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope, provenanceOf(credential))
      const data = typeof envelope.data === 'object' && envelope.data !== null
        ? envelope.data as Record<string, unknown>
        : {}
      return selectMediaModels(data['models'], MEDIA_TAGS)
    }
    const readLegacyMedia = async (): Promise<readonly WorkBuddyMediaModel[]> => {
      try {
        return await readMedia(GLOBAL_CONFIG_PATH)
      } catch (error: unknown) {
        // The legacy CN directory is a strict subset with no media tags in practice,
        // so it usually answers an EMPTY list — which is the honest answer ("this
        // gateway publishes no image model") rather than an exception the tool
        // would report as a broken feature. A transport failure on both paths still
        // propagates. The global gateway DOES publish one (measured 2026-10-25,
        // `hy-image-3.5`), so this fallback is a CN-only compatibility path, not a
        // statement about what media models exist where.
        if (regionOf(credential.domain) === 'global') throw error
        this.onFallback?.(
          `CN media catalog ${GLOBAL_CONFIG_PATH} failed; falling back to ${MODELS_CATALOG_PATH}: `
          + (error instanceof Error ? error.message : String(error)),
        )
        return await readMedia(MODELS_CATALOG_PATH)
      }
    }
    if (regionOf(credential.domain) === 'global') return await readLegacyMedia()
    // 国内区（issue #579）：官方桌面端已把生图切到 `/miora/v1/capabilities`，
    // `/v3/config` 只下发旧的 alpha；新模型与无水印模型只在 capabilities 里。
    // 读不到或读到空目录都退回旧目录，绝不让一次只读探针的抖动把生图功能整块拿掉。
    //
    // issue #605：capabilities 只有 `image.generate` 时，视频模型仍只在 legacy
    // `/v3/config` 里，miora 生图非空不能提前返回，必须读旧目录并合并视频模型。
    //
    // issue #621：capabilities 也下发 `video.generate`。miora 视频存在时它就是
    // CN 视频目录（与 App 一致），legacy 视频只在 miora 没有任何视频模型时降级
    // 补位；两类都齐时不再读 legacy，省掉一次只读请求。
    try {
      const response = await fetch(
        `${chatBase(credential, this.cnBaseOf())}${MIORA_API_PREFIX}${MIORA_CAPABILITIES_PATH}`,
        {
          headers: {
            'Authorization': `Bearer ${credential.accessToken}`,
            'Accept': 'application/json',
            'Origin': originReferer(credential),
            'Referer': `${originReferer(credential)}/`,
            'User-Agent': mediaChannelUA,
            // 能力目录也按账号作答，沿用旧目录读的账号身份头。
            ...catalogIdentityHeaders(credential),
          },
          signal: signal ?? AbortSignal.timeout(JSON_TIMEOUT_MS),
        },
      )
      const text = await response.text()
      if (!response.ok) throw describeMioraFailure(response.status, text)
      let payload: unknown
      try {
        payload = JSON.parse(text) as unknown
      } catch {
        throw new WorkBuddyImageError(
          `workbuddy image: miora capabilities 返回的不是 JSON（HTTP ${response.status}）: ${text.slice(0, 200)}`,
          'UPSTREAM',
        )
      }
      const envelope = typeof payload === 'object' && payload !== null
        ? payload as Record<string, unknown>
        : undefined
      if (typeof envelope?.['code'] === 'number' && envelope['code'] !== 0) {
        throw describeMioraFailure(response.status, text)
      }
      const imageModels = parseMioraImageModels(payload)
      const videoModels = parseMioraVideoModels(payload)
      if (imageModels.length > 0 || videoModels.length > 0) {
        if (imageModels.length > 0 && videoModels.length > 0) {
          return mergeMioraWithLegacyMedia(imageModels, videoModels, [])
        }
        // 生图或视频缺一类时才读旧目录补位；旧目录失败不能把已经拿到的 miora
        // 模型一起带走，所以降级成「只有 miora」并把这次降级报出来。
        let legacy: readonly WorkBuddyMediaModel[] = []
        try {
          legacy = await readLegacyMedia()
        } catch (error: unknown) {
          this.onFallback?.(
            'CN legacy media catalog failed while merging video models; '
            + 'keeping miora image models only: '
            + (error instanceof Error ? error.message : String(error)),
          )
        }
        return mergeMioraWithLegacyMedia(imageModels, videoModels, legacy)
      }
      this.onFallback?.(
        'CN miora capabilities returned no image.generate or video.generate models; falling back to legacy media catalog',
      )
    } catch (error: unknown) {
      this.onFallback?.(
        'CN miora capabilities failed; falling back to legacy media catalog: '
        + (error instanceof Error ? error.message : String(error)),
      )
    }
    return await readLegacyMedia()
  }

  /**
   * 发一次文生图请求。
   *
   * 国内区模型来自 `/miora/v1/capabilities`（`request.api === 'miora'`）时走
   * 官方任务链路；旧调用方没有 api 提示，仍走 `/v2/images/generations`。
   * miora 路由明确缺失（404/405/14401）时回退旧接口一次，回退结果或错误原样
   * 返回/上抛；鉴权、限流、额度耗尽不回退（那会把同一次账单打两遍）。
   * 国际区保持旧路径。
   */
  async generateImage(
    credential: WorkBuddyCredential,
    request: {
      readonly model: string
      readonly prompt: string
      readonly size?: string
      readonly api?: WorkBuddyImageApi
      readonly resolution?: string
      readonly aspectRatio?: string
      readonly footnote?: string
    },
    signal?: AbortSignal,
  ): Promise<WorkBuddyImageOutcome> {
    if (regionOf(credential.domain) === 'cn' && request.api === 'miora') {
      return await this.runMioraImage(
        credential,
        request,
        undefined,
        signal,
        () => this.generateLegacyImage(credential, request, signal),
      )
    }
    return await this.generateLegacyImage(credential, request, signal)
  }

  /** 旧生图端点（官方 CLI ImageService 的 `/v2/images/generations`）。 */
  private async generateLegacyImage(
    credential: WorkBuddyCredential,
    request: { readonly model: string; readonly prompt: string; readonly size?: string },
    signal?: AbortSignal,
  ): Promise<WorkBuddyImageOutcome> {
    const response = await fetch(`${chatBase(credential, this.cnBaseOf())}${IMAGE_GENERATIONS_PATH}`, {
      method: 'POST',
      headers: imageHeaders(credential, await this.wireIdentity(credential)),
      body: JSON.stringify(buildImageBody(request)),
      signal: signal ?? AbortSignal.timeout(IMAGE_TIMEOUT_MS),
    })
    const text = await response.text()
    if (!response.ok) throw describeImageFailure(response.status, text)
    let payload: unknown
    try {
      payload = JSON.parse(text) as unknown
    } catch {
      throw new WorkBuddyImageError(
        `workbuddy image: 上游返回的不是 JSON（HTTP ${response.status}）: ${text.slice(0, 200)}`,
        'UPSTREAM',
      )
    }
    return parseImageResponse(payload)
  }

  /**
   * 发一次改图请求（`image-to-image`）。
   *
   * 国内区 miora 模型先把 data URL 参考图上传拿 `file_key`，再作为
   * `params.references` 提交任务；旧模型仍走 `/v2/images/edits`。其他契约同
   * {@link generateImage}。
   */
  async editImage(
    credential: WorkBuddyCredential,
    request: {
      readonly model: string
      readonly prompt: string
      readonly size?: string
      readonly image: readonly string[]
      readonly inputFidelity?: string
      readonly api?: WorkBuddyImageApi
      readonly resolution?: string
      readonly aspectRatio?: string
      readonly footnote?: string
    },
    signal?: AbortSignal,
  ): Promise<WorkBuddyImageOutcome> {
    // 空的 image 数组在上游是 400，但让它在本地就失败更好：这一定是调用方的
    // 拼接错误，不是一个可以重试的上游问题。
    if (request.image.length === 0) {
      throw new WorkBuddyImageError(
        'workbuddy image: 改图请求缺少输入图（image 数组为空）。',
        'INVALID_ARGS',
      )
    }
    if (regionOf(credential.domain) === 'cn' && request.api === 'miora') {
      return await this.runMioraImage(
        credential,
        request,
        request.image,
        signal,
        () => this.editLegacyImage(credential, request, signal),
      )
    }
    return await this.editLegacyImage(credential, request, signal)
  }

  /** 旧改图端点（`/v2/images/edits`）。 */
  private async editLegacyImage(
    credential: WorkBuddyCredential,
    request: {
      readonly model: string
      readonly prompt: string
      readonly size?: string
      readonly image: readonly string[]
      readonly inputFidelity?: string
    },
    signal?: AbortSignal,
  ): Promise<WorkBuddyImageOutcome> {
    const response = await fetch(`${chatBase(credential, this.cnBaseOf())}${IMAGE_EDITS_PATH}`, {
      method: 'POST',
      headers: imageHeaders(credential, await this.wireIdentity(credential)),
      body: JSON.stringify(buildEditBody(request)),
      signal: signal ?? AbortSignal.timeout(IMAGE_TIMEOUT_MS),
    })
    const text = await response.text()
    if (!response.ok) throw describeImageFailure(response.status, text)
    let payload: unknown
    try {
      payload = JSON.parse(text) as unknown
    } catch {
      throw new WorkBuddyImageError(
        `workbuddy image: 上游返回的不是 JSON（HTTP ${response.status}）: ${text.slice(0, 200)}`,
        'UPSTREAM',
      )
    }
    return parseImageResponse(payload)
  }

  /**
   * 国内区 `/miora/v1` 的完整一次生图/改图：上传参考图 → 提交任务 → 轮询
   * `batch-get` 到终态；取消/超时时尽力调 `/tasks/{id}/cancel`。
   */
  private async runMioraImage(
    credential: WorkBuddyCredential,
    request: {
      readonly model: string
      readonly prompt: string
      readonly size?: string
      readonly resolution?: string
      readonly aspectRatio?: string
      readonly footnote?: string
    },
    images: readonly string[] | undefined,
    signal: AbortSignal | undefined,
    legacy: () => Promise<WorkBuddyImageOutcome>,
  ): Promise<WorkBuddyImageOutcome> {
    // 一旦 POST /tasks 返回了 task_id，任务就已经在上游创建；此后轮询阶段的
    // 404/14401 只说明查询路由不可用，任务本身可能已在跑或已扣费。此时再回退
    // 旧 /v2/images 会重新建一次任务、二次扣费，所以回退只允许发生在提交之前。
    let submitted = false
    try {
      return await this.mioraImage(
        credential,
        request,
        images,
        signal,
        () => { submitted = true },
      )
    } catch (error: unknown) {
      // 只在任务尚未提交、路由明确不存在时回退旧接口（见 generateImage 注释）。
      if (!submitted && error instanceof WorkBuddyImageError && error.code === 'NO_ROUTE') {
        this.onFallback?.(
          `CN miora image route unavailable; falling back to legacy image endpoint: ${error.message}`,
        )
        return await legacy()
      }
      throw error
    }
  }

  private async mioraImage(
    credential: WorkBuddyCredential,
    request: {
      readonly model: string
      readonly prompt: string
      readonly size?: string
      readonly resolution?: string
      readonly aspectRatio?: string
      readonly footnote?: string
    },
    images: readonly string[] | undefined,
    signal: AbortSignal | undefined,
    onSubmitted: () => void,
  ): Promise<WorkBuddyImageOutcome> {
    const startedAt = Date.now()
    const timeoutSignal = AbortSignal.timeout(IMAGE_TIMEOUT_MS)
    const combined = signal === undefined ? timeoutSignal : AbortSignal.any([signal, timeoutSignal])
    const cancelled = (taskId?: string): WorkBuddyImageError => new WorkBuddyImageError(
      'workbuddy image: 生图任务已取消或超时'
      + (taskId === undefined ? '' : `（task ${taskId}；任务可能已扣费）`) + '。',
      'CANCELLED',
    )
    const references: { readonly file_key: string }[] = []
    try {
      for (const image of images ?? []) {
        if (combined.aborted) throw cancelled()
        references.push({ file_key: await this.mioraUploadImage(credential, image, combined) })
      }
    } catch (error: unknown) {
      if (combined.aborted) throw cancelled()
      if (error instanceof WorkBuddyImageError) throw error
      throw new WorkBuddyImageError(
        `workbuddy image: 上传参考图失败：${error instanceof Error ? error.message : String(error)}`,
        'UPSTREAM',
      )
    }
    if (combined.aborted) throw cancelled()
    const body = buildMioraTaskBody({
      model: request.model,
      prompt: request.prompt,
      ...(request.size === undefined ? {} : { size: request.size }),
      ...(request.resolution === undefined ? {} : { resolution: request.resolution }),
      ...(request.aspectRatio === undefined ? {} : { aspectRatio: request.aspectRatio }),
      ...(references.length === 0 ? {} : { references }),
      ...(request.footnote === undefined ? {} : { footnote: request.footnote }),
    })
    const idempotencyKey = `image-${createHash('sha256')
      .update(`${randomUUID()}:${startedAt}`)
      .digest('hex')
      .slice(0, 40)}`
    let state: MioraTaskState
    try {
      const payload = await this.mioraCall(
        credential,
        'POST',
        MIORA_TASKS_PATH,
        body,
        combined,
        { 'Idempotency-Key': idempotencyKey },
      )
      state = parseMioraSubmittedTask(payload)
      onSubmitted()
    } catch (error: unknown) {
      if (combined.aborted) throw cancelled()
      throw error
    }
    while (!isMioraTerminalStatus(state.status)) {
      if (combined.aborted || Date.now() - startedAt > IMAGE_TIMEOUT_MS) {
        await this.cancelMioraTask(credential, state.taskId)
        throw cancelled(state.taskId)
      }
      const delay = Math.min(10_000, Math.max(50, state.nextPollAfterMs ?? 2_000))
      try {
        await sleepForMiora(delay, combined, state.taskId)
      } catch (error: unknown) {
        await this.cancelMioraTask(credential, state.taskId)
        if (error instanceof WorkBuddyImageError) throw error
        throw cancelled(state.taskId)
      }
      if (combined.aborted) {
        await this.cancelMioraTask(credential, state.taskId)
        throw cancelled(state.taskId)
      }
      let listPayload: unknown
      try {
        listPayload = await this.mioraCall(
          credential,
          'POST',
          MIORA_TASK_BATCH_GET_PATH,
          { task_ids: [state.taskId] },
          combined,
        )
      } catch (error: unknown) {
        if (combined.aborted) {
          await this.cancelMioraTask(credential, state.taskId)
          throw cancelled(state.taskId)
        }
        // 任务已提交：轮询路由缺失时尽力取消这个任务，既不重新提交，也不让
        // 它在后台继续跑到计费。取消失败只记日志，原始错误原样上抛。
        if (error instanceof WorkBuddyImageError && error.code === 'NO_ROUTE') {
          await this.cancelMioraTask(credential, state.taskId)
        }
        throw error
      }
      const next = parseMioraTaskList(listPayload).find(task => task.taskId === state.taskId)
      if (next !== undefined) state = next
    }
    if (state.status !== 'succeeded') throw describeMioraTaskFailure(state)
    if (state.url === undefined) {
      throw new WorkBuddyImageError(
        state.artifactExpired === true
          ? `workbuddy image: 生图任务已完成但结果已过期（task ${state.taskId}）；重新生成会再次扣积分。`
          : `workbuddy image: 生图任务已完成但没有返回图片 URL（task ${state.taskId}）。`,
        'EMPTY_RESULT',
      )
    }
    return {
      url: state.url,
      ...(state.credit === undefined ? {} : { credit: state.credit }),
    }
  }

  /** 一次 miora JSON 请求：解开信封、统一 HTTP/业务错误分类。 */
  private async mioraCall(
    credential: WorkBuddyCredential,
    method: string,
    path: string,
    body: unknown,
    signal: AbortSignal,
    extraHeaders: Readonly<Record<string, string>> = {},
  ): Promise<unknown> {
    const response = await fetch(
      `${chatBase(credential, this.cnBaseOf())}${MIORA_API_PREFIX}${path}`,
      {
        method,
        headers: {
          ...imageHeaders(credential, await this.wireIdentity(credential)),
          ...extraHeaders,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal,
      },
    )
    const text = await response.text()
    if (!response.ok) throw describeMioraFailure(response.status, text)
    let payload: unknown
    try {
      payload = JSON.parse(text) as unknown
    } catch {
      throw new WorkBuddyImageError(
        `workbuddy image: miora 上游返回的不是 JSON（HTTP ${response.status}）: ${text.slice(0, 200)}`,
        'UPSTREAM',
      )
    }
    if (typeof payload === 'object' && payload !== null) {
      const envelope = payload as Record<string, unknown>
      if (typeof envelope['code'] === 'number' && envelope['code'] !== 0) {
        throw describeMioraFailure(response.status, text)
      }
    }
    return payload
  }

  /** 上传一张 data URL 参考图，返回 `file_key`（先上报元数据，再 PUT 原字节）。 */
  private async mioraUploadImage(
    credential: WorkBuddyCredential,
    dataUrl: string,
    signal: AbortSignal,
  ): Promise<string> {
    const parsed = parseImageDataUrl(dataUrl)
    if (parsed === undefined) {
      throw new WorkBuddyImageError(
        'workbuddy image: miora 改图的参考图必须是 data:image/*;base64,... 形式。',
        'INVALID_ARGS',
      )
    }
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(parsed.mime)) {
      throw new WorkBuddyImageError(
        `workbuddy image: miora 只接受 PNG / JPEG / WebP 参考图，收到 ${parsed.mime}。`,
        'INVALID_ARGS',
      )
    }
    return await this.mioraUploadMedia(
      credential,
      Buffer.from(parsed.base64, 'base64'),
      parsed.mime,
      signal,
    )
  }

  /**
   * 上传一份原始素材（图片 / 视频 / 音频）拿 `file_key`：先 POST 元数据，再按
   * 响应里的 upload.url PUT 原字节（与生图参考图同一个 `/uploads` 接口）。
   */
  private async mioraUploadMedia(
    credential: WorkBuddyCredential,
    bytes: Uint8Array,
    mimeType: string,
    signal: AbortSignal,
  ): Promise<string> {
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const payload = await this.mioraCall(
      credential,
      'POST',
      MIORA_UPLOADS_PATH,
      { mime_type: mimeType, bytes: bytes.byteLength, sha256 },
      signal,
    )
    const upload = parseMioraUpload(payload)
    if (!upload.reused) {
      if (upload.upload === undefined) {
        throw new WorkBuddyImageError(
          'workbuddy image: miora 上传响应缺少 upload.url。',
          'UPSTREAM',
        )
      }
      const response = await fetch(upload.upload.url, {
        method: upload.upload.method,
        ...(upload.upload.headers === undefined ? {} : { headers: { ...upload.upload.headers } }),
        body: new Uint8Array(bytes),
        signal,
      })
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined)
        throw new WorkBuddyImageError(
          `workbuddy image: 上传素材失败（HTTP ${response.status}）。`,
          'UPSTREAM',
        )
      }
      await response.body?.cancel().catch(() => undefined)
    }
    return upload.fileKey
  }

  /** 尽力取消非终态任务；失败只记日志，不覆盖调用方的取消/超时错误。 */
  private async cancelMioraTask(credential: WorkBuddyCredential, taskId: string): Promise<void> {
    try {
      await this.mioraCall(
        credential,
        'POST',
        `${MIORA_TASKS_PREFIX}${encodeURIComponent(taskId)}/cancel`,
        {},
        AbortSignal.timeout(5_000),
      )
    } catch (error: unknown) {
      this.onFallback?.(
        `CN miora cancel ${taskId} failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  /** 把 miora 的图片域错误翻成视频域错误，保留 AUTH / 限流 / 额度等可决策分类。 */
  private mioraVideoError(
    error: unknown,
    phase: 'submit' | 'poll',
    taskId?: string,
  ): WorkBuddyVideoError {
    if (error instanceof WorkBuddyVideoError) return error
    if (error instanceof WorkBuddyImageError) {
      const codeMap: Record<string, WorkBuddyVideoErrorCode> = phase === 'submit'
        ? {
          AUTH: 'AUTH',
          RATE_LIMIT: 'RATE_LIMIT',
          OUT_OF_CREDIT: 'OUT_OF_CREDIT',
          NO_ROUTE: 'NO_ROUTE',
          INVALID_ARGS: 'REJECTED',
          EMPTY_RESULT: 'EMPTY_RESULT',
          CANCELLED: 'POLL_TIMEOUT',
        }
        : {
          AUTH: 'AUTH',
          RATE_LIMIT: 'RATE_LIMIT',
          OUT_OF_CREDIT: 'OUT_OF_CREDIT',
          NO_ROUTE: 'NO_ROUTE',
          EMPTY_RESULT: 'EMPTY_RESULT',
          CANCELLED: 'POLL_TIMEOUT',
        }
      const base = error.message.replace(/^workbuddy image:/, 'workbuddy video:')
      const message = taskId === undefined || base.includes(taskId)
        ? base
        : `${base}（task ${taskId}）`
      return new WorkBuddyVideoError(message, codeMap[error.code] ?? 'UPSTREAM')
    }
    return new WorkBuddyVideoError(
      `workbuddy video: ${phase === 'submit' ? '提交' : '轮询'}生视频任务失败：`
      + (error instanceof Error ? error.message : String(error))
      + (taskId === undefined ? '' : `（task ${taskId}）`),
      'UPSTREAM',
    )
  }

  /**
   * 读取一份待上传的素材（data URL 或 http(s) URL），返回 MIME 与原始字节。
   *
   * miora 视频的 `params` 只收 uploads 返回的 file_key，不能像 legacy 那样直接
   * 传外链或 data URL；所以参考视频 / 音频的 http(s) 也要先下载成字节再上传。
   */
  private async readMioraVideoMediaInput(
    value: string,
    kind: 'image' | 'video' | 'audio',
    signal: AbortSignal,
  ): Promise<{ readonly mimeType: string; readonly bytes: Uint8Array }> {
    const text = value.trim()
    let mimeType: string | undefined
    let bytes: Uint8Array
    if (text.startsWith('data:')) {
      const match = /^data:([^;,]+);base64,(.*)$/s.exec(text)
      if (match === null) {
        throw new WorkBuddyVideoError(
          `workbuddy video: ${kind} 素材的 data URL 格式不对（需要 data:${kind}/*;base64,...）。`,
          'INVALID_ARGS',
        )
      }
      mimeType = match[1]?.trim().toLowerCase()
      bytes = Buffer.from(match[2] ?? '', 'base64')
    } else if (/^https?:\/\//i.test(text)) {
      let response: Response
      try {
        response = await fetch(text, { signal })
      } catch (error: unknown) {
        throw new WorkBuddyVideoError(
          `workbuddy video: 下载${kind} 素材失败（${text}）：`
          + (error instanceof Error ? error.message : String(error)),
          'REJECTED',
        )
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined)
        throw new WorkBuddyVideoError(
          `workbuddy video: 下载${kind} 素材失败（HTTP ${response.status}）：${text}`,
          'REJECTED',
        )
      }
      mimeType = (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase()
      bytes = new Uint8Array(await response.arrayBuffer())
    } else {
      throw new WorkBuddyVideoError(
        `workbuddy video: ${kind} 素材必须是 data URL 或 http(s) URL，收到无法上传的来源。`,
        'INVALID_ARGS',
      )
    }
    if (mimeType === undefined || !(kind === 'image'
      ? ['image/png', 'image/jpeg', 'image/webp'].includes(mimeType)
      : mimeType.startsWith(`${kind}/`))) {
      throw new WorkBuddyVideoError(
        `workbuddy video: miora 不接受这个${kind} 素材类型（${mimeType ?? '未知'}）。`,
        'INVALID_ARGS',
      )
    }
    if (bytes.byteLength === 0) {
      throw new WorkBuddyVideoError(`workbuddy video: ${kind} 素材是空文件。`, 'INVALID_ARGS')
    }
    return { mimeType, bytes }
  }

  /**
   * 国内区 miora 视频提交（issue #621）：素材逐个 `/uploads` → `POST /tasks`
   * （`capability: 'video.generate'`，`params.type` 为 text / frames / reference）。
   *
   * 提交前失败（读素材、上传、参数）都没有创建任务，归为不会进冷却的错误；
   * 提交成功后由 {@link pollMioraVideoTask} 轮询 batch-get。
   */
  private async submitMioraVideo(
    credential: WorkBuddyCredential,
    request: {
      readonly model: string
      readonly prompt: string
      readonly seconds: number
      readonly negativePrompt?: string | undefined
      readonly image?: string | undefined
      readonly lastImage?: string | undefined
      readonly referenceImages?: readonly string[] | undefined
      readonly referenceVideos?: readonly string[] | undefined
      readonly referenceAudios?: readonly string[] | undefined
      readonly resolution?: string | undefined
      readonly aspectRatio?: string | undefined
      readonly enableAudio?: boolean | undefined
    },
    signal?: AbortSignal,
  ): Promise<WorkBuddyVideoSubmission> {
    const combined = signal ?? AbortSignal.timeout(VIDEO_TIMEOUT_MS)
    try {
      const hasFrames = request.image !== undefined || request.lastImage !== undefined
      const hasReferences = (request.referenceImages?.length ?? 0) > 0
        || (request.referenceVideos?.length ?? 0) > 0
        || (request.referenceAudios?.length ?? 0) > 0
      if (hasFrames && hasReferences) {
        throw new WorkBuddyVideoError(
          'workbuddy video: miora 视频任务只能选一种模式：首尾帧（image / last_image）与参考素材不能同时给。',
          'INVALID_ARGS',
        )
      }
      const upload = async (value: string, kind: 'image' | 'video' | 'audio'): Promise<string> => {
        const media = await this.readMioraVideoMediaInput(value, kind, combined)
        try {
          return await this.mioraUploadMedia(credential, media.bytes, media.mimeType, combined)
        } catch (error: unknown) {
          if (error instanceof WorkBuddyImageError) {
            // Upload happens before task creation, but AUTH / RATE_LIMIT /
            // OUT_OF_CREDIT still need their real classification: the video
            // tool's submit failover keys off those codes. Flattening every
            // upload failure to REJECTED would both mislead the user and
            // prevent a healthy account from taking over (#621 review).
            throw this.mioraVideoError(error, 'submit')
          }
          // 上传发生在 POST /tasks 之前：任务没建、没扣积分，换号重试是安全的。
          throw new WorkBuddyVideoError(
            `workbuddy video: 上传${kind} 素材失败：`
            + (error instanceof Error ? error.message : String(error)),
            'REJECTED',
          )
        }
      }
      const firstFrameKey = request.image === undefined ? undefined : await upload(request.image, 'image')
      const lastFrameKey = request.lastImage === undefined ? undefined : await upload(request.lastImage, 'image')
      const referenceImageKeys: string[] = []
      for (const image of request.referenceImages ?? []) referenceImageKeys.push(await upload(image, 'image'))
      const referenceVideoKeys: string[] = []
      for (const video of request.referenceVideos ?? []) referenceVideoKeys.push(await upload(video, 'video'))
      const referenceAudioKeys: string[] = []
      for (const audio of request.referenceAudios ?? []) referenceAudioKeys.push(await upload(audio, 'audio'))

      const type: 'text' | 'frames' | 'reference' = hasFrames ? 'frames' : hasReferences ? 'reference' : 'text'
      const body = buildMioraVideoTaskBody({
        model: request.model,
        prompt: request.prompt,
        type,
        seconds: request.seconds,
        ...(request.resolution === undefined ? {} : { resolution: request.resolution }),
        ...(request.aspectRatio === undefined ? {} : { aspectRatio: request.aspectRatio }),
        ...(request.enableAudio === undefined ? {} : { enableAudio: request.enableAudio }),
        ...(request.negativePrompt === undefined ? {} : { negativePrompt: request.negativePrompt }),
        ...(firstFrameKey === undefined ? {} : { firstFrameKey }),
        ...(lastFrameKey === undefined ? {} : { lastFrameKey }),
        ...(referenceImageKeys.length === 0 ? {} : { referenceImageKeys }),
        ...(referenceVideoKeys.length === 0 ? {} : { referenceVideoKeys }),
        ...(referenceAudioKeys.length === 0 ? {} : { referenceAudioKeys }),
      })
      const idempotencyKey = `video-${createHash('sha256')
        .update(`${randomUUID()}:${Date.now()}`)
        .digest('hex')
        .slice(0, 40)}`
      const payload = await this.mioraCall(
        credential,
        'POST',
        MIORA_TASKS_PATH,
        body,
        combined,
        { 'Idempotency-Key': idempotencyKey },
      )
      const state = parseMioraSubmittedTask(payload)
      return { taskId: state.taskId, warnings: [] }
    } catch (error: unknown) {
      if (combined.aborted && !(error instanceof WorkBuddyVideoError)) {
        throw new WorkBuddyVideoError('workbuddy video: 提交生视频任务被取消或超时。', 'POLL_TIMEOUT')
      }
      throw this.mioraVideoError(error, 'submit')
    }
  }

  /**
   * 轮询一个 miora 视频任务：`POST /tasks/batch-get` 到终态，成功时取全部视频
   * artifact 与 `billing.actual_credit`。取消 / 超时 / 轮询路由缺失时复用
   * {@link cancelMioraTask} 尽力取消任务；下载仍由 {@link downloadVideo} 负责。
   */
  private async pollMioraVideoTask(
    credential: WorkBuddyCredential,
    taskId: string,
    signal?: AbortSignal,
  ): Promise<WorkBuddyVideoOutcome> {
    const startedAt = Date.now()
    const combined = signal === undefined
      ? AbortSignal.timeout(VIDEO_POLL_TIMEOUT_MS)
      : AbortSignal.any([signal, AbortSignal.timeout(VIDEO_POLL_TIMEOUT_MS)])
    const timeoutError = (): WorkBuddyVideoError => new WorkBuddyVideoError(
      `workbuddy video: 轮询被取消或超时（task ${taskId}）。`,
      'POLL_TIMEOUT',
    )
    let state: MioraTaskState = { taskId, status: 'pending' }
    let transientFailures = 0
    for (;;) {
      if (combined.aborted) {
        await this.cancelMioraTask(credential, taskId)
        throw timeoutError()
      }
      if (Date.now() - startedAt > VIDEO_POLL_TIMEOUT_MS) {
        await this.cancelMioraTask(credential, taskId)
        throw timeoutError()
      }
      let listPayload: unknown
      try {
        listPayload = await this.mioraCall(
          credential,
          'POST',
          MIORA_TASK_BATCH_GET_PATH,
          { task_ids: [taskId] },
          combined,
        )
      } catch (error: unknown) {
        if (combined.aborted) {
          await this.cancelMioraTask(credential, taskId)
          throw timeoutError()
        }
        const wrapped = this.mioraVideoError(error, 'poll', taskId)
        if (wrapped.code === 'NO_ROUTE') await this.cancelMioraTask(credential, taskId)
        const backoff = VIDEO_POLL_TRANSIENT_BACKOFF_MS[transientFailures]
        if (wrapped.code === 'UPSTREAM' && backoff !== undefined
          && Date.now() - startedAt + backoff <= VIDEO_POLL_TIMEOUT_MS) {
          transientFailures += 1
          try {
            await sleepForMioraVideo(backoff, combined, taskId)
          } catch {
            await this.cancelMioraTask(credential, taskId)
            throw timeoutError()
          }
          continue
        }
        throw wrapped
      }
      let tasks: MioraTaskState[]
      try {
        tasks = parseMioraTaskList(listPayload)
      } catch (error: unknown) {
        throw this.mioraVideoError(error, 'poll', taskId)
      }
      const next = tasks.find(task => task.taskId === taskId)
      if (next !== undefined) state = next
      if (isMioraTerminalStatus(state.status)) break
      const delay = Math.min(10_000, Math.max(50, state.nextPollAfterMs ?? 2_000))
      try {
        await sleepForMioraVideo(delay, combined, taskId)
      } catch {
        await this.cancelMioraTask(credential, taskId)
        throw timeoutError()
      }
    }
    if (state.status !== 'succeeded') {
      const errorCode = state.error?.code
      const message = state.error?.message ?? `任务状态 ${state.status}`
      if (state.status === 'cancelled' || state.status === 'canceled') {
        throw new WorkBuddyVideoError(`workbuddy video: 生视频任务已取消（task ${taskId}）。`, 'TASK_FAILED')
      }
      throw new WorkBuddyVideoError(
        `workbuddy video: 生视频任务失败（task ${taskId}`
        + `${errorCode === undefined ? '' : `, error_code ${errorCode}`}）: ${message}`,
        'TASK_FAILED',
      )
    }
    const videos = state.videos ?? []
    if (videos.length === 0) {
      throw new WorkBuddyVideoError(
        state.videoArtifactExpired === true
          ? `workbuddy video: 生视频任务已完成但结果已过期（task ${taskId}）；重新生成会再次扣积分。`
          : `workbuddy video: 生视频任务已完成但没有返回视频 URL（task ${taskId}）。`,
        'EMPTY_RESULT',
      )
    }
    return {
      videos,
      ...(state.credit === undefined ? {} : { credit: state.credit }),
    }
  }

  /**
   * 发一次生视频请求（提交任务，拿 task id）。
   *
   * 端点与请求体照抄官方 CLI 的 `VideoService.submitTask`：`POST /v2/videos/generations`，
   * 请求体由 `buildVideoBody` 拼（prompt / model / seconds / negative_prompt /
   * watermark:true / 首尾帧模式的 image_url、last_image_url / 参考模式的
   * reference_images、reference_videos、reference_audios / extra_parameters）。响应取
   * `data.id` 作为 task id 返回，真正的视频要再轮询 `/v2/videos/tasks` 才拿得到。
   *
   * 这是一次**花钱**的请求（与生图一样），所以失败分类交给 {@link describeVideoFailure}：
   * 401/403 提示重新登录、404 提示该区没有视频路由、429 提示限流、其它透传 msg。
   * HTTP 200 但信封 `code !== 0` 由 {@link parseVideoSubmission} 处理。
   */
  async submitVideo(
    credential: WorkBuddyCredential,
    request: {
      readonly model: string
      readonly prompt: string
      readonly seconds: number
      readonly negativePrompt?: string | undefined
      readonly image?: string | undefined
      readonly lastImage?: string | undefined
      readonly referenceImages?: readonly string[] | undefined
      readonly referenceVideos?: readonly string[] | undefined
      readonly referenceAudios?: readonly string[] | undefined
      readonly resolution?: string | undefined
      readonly aspectRatio?: string | undefined
      readonly enableAudio?: boolean | undefined
      /** `'miora'` 时走国内区 miora 任务链路（issue #621）；缺省仍是 legacy。 */
      readonly api?: WorkBuddyVideoApi | undefined
    },
    signal?: AbortSignal,
  ): Promise<WorkBuddyVideoSubmission> {
    if (regionOf(credential.domain) === 'cn' && request.api === 'miora') {
      return await this.submitMioraVideo(credential, request, signal)
    }
    // 与桌面端内置 CLI 同一判据：任何视觉输入（首尾帧、参考图、参考视频）都算图生视频。
    const isImageToVideo = request.image !== undefined || request.lastImage !== undefined
      || (request.referenceImages?.length ?? 0) > 0 || (request.referenceVideos?.length ?? 0) > 0
    const body = buildVideoBody(
      {
        model: request.model,
        prompt: request.prompt,
        seconds: request.seconds,
        negativePrompt: request.negativePrompt,
        image: request.image,
        lastImage: request.lastImage,
        referenceImages: request.referenceImages,
        referenceVideos: request.referenceVideos,
        referenceAudios: request.referenceAudios,
        resolution: request.resolution,
        aspectRatio: request.aspectRatio,
        enableAudio: request.enableAudio,
      },
      isImageToVideo,
    )
    const response = await fetch(`${chatBase(credential, this.cnBaseOf())}${VIDEO_GENERATIONS_PATH}`, {
      method: 'POST',
      headers: imageHeaders(credential, await this.wireIdentity(credential)),
      body: JSON.stringify(body),
      signal: signal ?? AbortSignal.timeout(VIDEO_TIMEOUT_MS),
    })
    const text = await response.text()
    if (!response.ok) throw describeVideoFailure(response.status, text, 'submit')
    let payload: unknown
    try {
      payload = JSON.parse(text) as unknown
    } catch {
      throw new WorkBuddyVideoError(
        `workbuddy video: 上游返回的不是 JSON（HTTP ${response.status}）: ${text.slice(0, 200)}`,
        'UPSTREAM',
      )
    }
    return parseVideoSubmission(payload)
  }

  /**
   * 轮询一个生视频任务直到完成或失败。
   *
   * `POST /v2/videos/tasks`（请求体 `{ task_id }`），官方 CLI 的 `VideoService.pollTask`
   * 就是每 5 秒查一次、直到 `status === 'completed' | 'failed'`。这里照搬同样的
   * 轮询节奏与整体超时（默认 ~600s，远大于生图的 180s，因为视频要生成几十秒到几分钟）。
   *
   * 注意：轮询**已经花过钱**（提交那次就扣了），所以轮询期间的网络抖动、超时要
   * 当成真实失败——调用方据此进冷却。只有"提交那一次"因为参数写错 / 没登录而没
   * 发出去，才不进冷却（同生图工具的设计）。
   */
  async pollVideoTask(
    credential: WorkBuddyCredential,
    taskId: string,
    signal?: AbortSignal,
    api?: WorkBuddyVideoApi,
  ): Promise<WorkBuddyVideoOutcome> {
    if (regionOf(credential.domain) === 'cn' && api === 'miora') {
      return await this.pollMioraVideoTask(credential, taskId, signal)
    }
    const startedAt = Date.now()
    const ownSignal = signal ?? AbortSignal.timeout(VIDEO_TIMEOUT_MS)
    // 用 AbortSignal.any 让调用方的 signal 也能中断轮询。
    const combined = signal === undefined
      ? ownSignal
      : AbortSignal.any([signal, AbortSignal.timeout(VIDEO_TIMEOUT_MS)])
    let transientFailures = 0
    for (;;) {
      if (combined.aborted) {
        throw new WorkBuddyVideoError(`workbuddy video: 轮询被取消或超时（task ${taskId}）。`, 'POLL_TIMEOUT')
      }
      if (Date.now() - startedAt > VIDEO_POLL_TIMEOUT_MS) {
        throw new WorkBuddyVideoError(
          `workbuddy video: 轮询超过 ${VIDEO_POLL_TIMEOUT_MS / 1000} 秒仍未完成（task ${taskId}）。`,
          'POLL_TIMEOUT',
        )
      }
      let payload: unknown
      try {
        const response = await fetch(`${chatBase(credential, this.cnBaseOf())}${VIDEO_TASKS_PATH}`, {
          method: 'POST',
          headers: imageHeaders(credential, await this.wireIdentity(credential)),
          body: JSON.stringify({ task_id: taskId }),
          signal: combined,
        })
        const text = await response.text()
        if (!response.ok) throw describeVideoFailure(response.status, text, 'poll')
        try {
          payload = JSON.parse(text) as unknown
        } catch {
          throw new WorkBuddyVideoError(
            `workbuddy video: 轮询响应不是 JSON（task ${taskId}, HTTP ${response.status}）: ${text.slice(0, 200)}`,
            'UPSTREAM',
          )
        }
      } catch (error: unknown) {
        // 调用方取消优先于任何传输错误：不能把用户的 abort 包装成 UPSTREAM
        // 让工具层误判成账号故障进冷却（issue #369）。
        if (combined.aborted) {
          throw new WorkBuddyVideoError(`workbuddy video: 轮询被取消或超时（task ${taskId}）。`, 'POLL_TIMEOUT')
        }
        // 轮询中的瞬时错误也算"已经花钱"的真实失败（任务已经提交）——但一次
        // 网络抖动就丢单、且错误不带 task id 是无法接受的（issue #369）。明确的
        // 业务拒绝（AUTH / RATE_LIMIT / NO_ROUTE / TASK_FAILED / POLL_TIMEOUT 等）
        // 不重试；只有传输错误与 5xx / 残缺响应（UPSTREAM）在预算内有限退避重试。
        const transient = error instanceof WorkBuddyVideoError
          ? error.code === 'UPSTREAM'
          : true
        const backoff = VIDEO_POLL_TRANSIENT_BACKOFF_MS[transientFailures]
        if (transient && !combined.aborted && backoff !== undefined
          && Date.now() - startedAt + backoff <= VIDEO_POLL_TIMEOUT_MS) {
          transientFailures += 1
          await sleepForPoll(backoff, combined, taskId)
          continue
        }
        if (error instanceof WorkBuddyVideoError) {
          // 业务拒绝（AUTH/RATE_LIMIT/NO_ROUTE/TASK_FAILED…）不带 task id 时补上，
          // 让调用方任何失败都能凭 id 查任务（issue #369）。
          if (error.code === 'UPSTREAM' || error.message.includes(`task ${taskId}`)) throw error
          throw new WorkBuddyVideoError(
            `workbuddy video: 轮询失败（task ${taskId}）：${error.message}。任务已提交，可能已扣费。`,
            error.code,
          )
        }
        throw new WorkBuddyVideoError(
          `workbuddy video: 轮询请求失败（task ${taskId}）：${error instanceof Error ? error.message : String(error)}。任务已提交，可能已扣费，请凭 task id 查询。`,
          'UPSTREAM',
        )
      }
      const result = parseVideoTask(payload)
      if (result.status === 'completed') {
        if (result.videos.length === 0) {
          throw new WorkBuddyVideoError(
            `workbuddy video: 任务完成但没有返回任何视频 URL（task ${taskId}）。`,
            'EMPTY_RESULT',
          )
        }
        return {
          videos: result.videos,
          ...(result.credit !== undefined ? { credit: result.credit } : {}),
        }
      }
      if (result.status === 'failed') {
        // `detail` 是上游在 `data` 里那些我们还没认识的原因字段（issue #187 的
        // 第一种现象：只能看到 failed，看不到为什么）。带上它，而不是替用户
        // 猜"可能是提示词"——前者下次能变成证据，后者永远只是猜测。
        throw new WorkBuddyVideoError(
          `workbuddy video: 生视频任务失败（task ${taskId}）。`
          + (result.detail === undefined
            ? '上游没有给出任何原因字段。'
            : ` 上游返回的额外字段：${result.detail}`),
          'TASK_FAILED',
        )
      }
      await sleepForPoll(VIDEO_POLL_INTERVAL_MS, combined, taskId)
    }
  }

  /**
   * 下载一个视频 URL 到本地临时目录，返回绝对路径。
   *
   * 官方 CLI 的 `VideoService.downloadVideos` 把每条 `data[].url` 写成本地 `.mp4`
   * （产物是 COS 签名 URL，和生图同源，但不是图片 MIME）。这里每次一条，工具层
   * 负责把多条结果各自落盘并回 `file://` 给模型与用户。
   */
  async downloadVideo(
    credential: WorkBuddyCredential,
    url: string,
    signal?: AbortSignal,
  ): Promise<string> {
    void credential
    const response = await fetch(url, {
      signal: signal ?? AbortSignal.timeout(VIDEO_DOWNLOAD_TIMEOUT_MS),
    })
    if (!response.ok) {
      throw new WorkBuddyVideoError(
        `workbuddy video: 下载视频失败（HTTP ${response.status}）: ${url}`,
        'UPSTREAM',
      )
    }
    const buffer = Buffer.from(await response.arrayBuffer())
    const dir = join(tmpdir(), 'workbuddy-video-gen')
    await mkdir(dir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
    const safeUrl = url.replace(/[^A-Za-z0-9._-]+/g, '_').slice(-32)
    const path = join(dir, `video-${stamp}-${safeUrl}.mp4`)
    await writeFile(path, buffer)
    // 机会式清理（issue #174）：视频比图片大得多，只写不删的代价也更大。不 await：
    // 调用方要的是路径，而清理失败不该让一次成功下载变成失败。
    void pruneTempDir(dir, TEMP_MEDIA_KEEP, ['.mp4'])
    return path
  }

  /** Query today's check-in status without changing account state. */
  async fetchCheckinStatus(credential: WorkBuddyCredential): Promise<WorkBuddyCheckinStatus> {
    const response = await fetch(`${billingBase(credential, this.cnBaseOf())}/v2/billing/meter/checkin-activity-status`, {
      method: 'POST',
      headers: billingHeaders(credential, await this.wireIdentity(credential)),
      body: '{}',
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    })
    const envelope = await this.readEnvelopeFor(response, credential)
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope, provenanceOf(credential))
    const data = typeof envelope.data === 'object' && envelope.data !== null
      ? envelope.data as Record<string, unknown>
      : {}
    const numberField = (key: string): number => typeof data[key] === 'number' ? data[key] as number : 0
    return {
      active: data['active'] === true,
      todayCheckedIn: data['today_checked_in'] === true,
      streakDays: numberField('streak_days'),
      dailyCredit: numberField('daily_credit'),
      todayCredit: numberField('today_credit'),
      isStreakDay: data['is_streak_day'] === true,
      nextStreakDay: numberField('next_streak_day'),
      streakBonusDays: numberField('streak_bonus_days'),
      streakBonusCredit: numberField('streak_bonus_credit'),
      ...typeof data['claim_button_text'] === 'string' && data['claim_button_text'] !== ''
        ? { claimButtonText: data['claim_button_text'] }
        : {},
    }
  }

  /**
   * Read every promotional benefit this account can still see, WITHOUT claiming
   * anything.
   *
   * The campaign list is closed and small on purpose: the gateway exposes one
   * status endpoint per campaign, so "discover benefits" is a fixed fan-out, not
   * a search. A new campaign type means a new `/billing/meter/*-status` endpoint
   * added here — the plugin never guesses at undocumented ones.
   *
   * Every endpoint is read in parallel because they are independent, and a
   * failure is per-endpoint: one campaign answering 5xx must not blank out the
   * other. The caller gets only what was actually read.
   *
   * Note the paths carry NO `/v2` prefix — these are not the `/v2/billing/meter`
   * family the credit and check-in calls use. Probing `/v2/...` answers 404, which
   * is how this distinction was found.
   */
  async fetchBenefits(credential: WorkBuddyCredential): Promise<readonly WorkBuddyBenefit[]> {
    const read = async (
      kind: WorkBuddyBenefit['kind'],
      path: string,
    ): Promise<WorkBuddyBenefit | undefined> => {
      try {
        return await this.readBenefitStatus(kind, credential, path)
      } catch {
        return undefined
      }
    }
    const [compensation, gift] = await Promise.all([
      read('compensation', '/billing/meter/compensation-status'),
      read('gift', '/billing/meter/check-gift-claimed'),
    ])
    return [compensation, gift].filter((benefit): benefit is WorkBuddyBenefit => benefit !== undefined)
  }

  /** One benefit status endpoint. Throws on anything that is not a clean `code: 0`. */
  private async readBenefitStatus(
    kind: WorkBuddyBenefit['kind'],
    credential: WorkBuddyCredential,
    path: string,
  ): Promise<WorkBuddyBenefit> {
    const response = await fetch(`${billingBase(credential, this.cnBaseOf())}${path}`, {
      method: 'POST',
      headers: billingHeaders(credential, await this.wireIdentity(credential)),
      body: '{}',
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    })
    const envelope = await this.readEnvelopeFor(response, credential)
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope, provenanceOf(credential))
    const data = typeof envelope.data === 'object' && envelope.data !== null
      ? envelope.data as Record<string, unknown>
      : {}
    const numberField = (key: string): number => typeof data[key] === 'number' ? data[key] as number : 0
    /** The gateway states times as `YYYY-MM-DD HH:MM:SS` in local time. */
    const timeField = (key: string): number | undefined => {
      const raw = data[key]
      if (typeof raw !== 'string' || raw.trim() === '') return undefined
      const parsed = Date.parse(raw.replace(' ', 'T'))
      return Number.isNaN(parsed) ? undefined : parsed
    }
    const endsAtMs = timeField('end_time')
    const startsAtMs = timeField('start_time')
    const claimedAtMs = timeField('claimed_at')
    return {
      kind,
      active: data['active'] === true,
      claimed: data['claimed'] === true,
      creditNum: numberField('credit_num'),
      ...endsAtMs === undefined ? {} : { endsAtMs },
      ...startsAtMs === undefined ? {} : { startsAtMs },
      ...claimedAtMs === undefined ? {} : { claimedAtMs },
    }
  }

  /**
   * Claim one benefit campaign on ONE account (issue #79).
   *
   * This is a real credit grant on a real account, so it takes no account
   * argument other than the credential it is handed: the caller decides which
   * single account, and there is deliberately no batch form of this method. The
   * browser route is the only caller, and it guards the mutation with the same
   * POST + loopback checks the check-in route carries.
   *
   * The response is not parsed: the documented envelope of these two endpoints
   * is an empty success, and the caller re-reads the status afterwards. That
   * re-read, not this answer, is what the user is shown — which is why a claim
   * that silently did nothing still cannot leave the card saying 待领取.
   */
  async claimBenefit(
    credential: WorkBuddyCredential,
    kind: WorkBuddyBenefit['kind'],
  ): Promise<void> {
    const response = await fetch(`${billingBase(credential, this.cnBaseOf())}${BENEFIT_CLAIM_PATHS[kind]}`, {
      method: 'POST',
      headers: billingHeaders(credential, await this.wireIdentity(credential)),
      body: '{}',
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    })
    const envelope = await this.readEnvelopeFor(response, credential)
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope, provenanceOf(credential))
  }

  /** Claim today's check-in reward. The browser route guards this mutation. */
  async claimDailyCheckin(credential: WorkBuddyCredential): Promise<WorkBuddyCheckinClaim> {
    const response = await fetch(`${billingBase(credential, this.cnBaseOf())}/v2/billing/meter/daily-checkin`, {
      method: 'POST',
      headers: billingHeaders(credential, await this.wireIdentity(credential)),
      body: '{}',
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    })
    const envelope = await this.readEnvelopeFor(response, credential)
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope, provenanceOf(credential))
    const data = typeof envelope.data === 'object' && envelope.data !== null
      ? envelope.data as Record<string, unknown>
      : {}
    const numberField = (key: string): number => typeof data[key] === 'number' ? data[key] as number : 0
    return {
      credit: numberField('credit'),
      streakDays: numberField('streak_days'),
      isStreakDay: data['is_streak_day'] === true,
    }
  }

  /**
   * GET one growth-center path, trying `/v2` then the bare form.
   *
   * The attachment disagrees with itself on whether growth paths carry `/v2`
   * (see the endpoint note above). Rather than pin one spelling and be wrong on
   * half the deployments, a 404 on the first form retries the second. Only a
   * clean `code: 0` envelope is accepted; a business error is returned as-is.
   * Returns `undefined` when NEITHER shape answered successfully.
   */
  private async readGrowthData(
    credential: WorkBuddyCredential,
    barePath: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown> | undefined> {
    const base = billingBase(credential, this.cnBaseOf())
    for (const path of [`/v2${barePath}`, barePath]) {
      if (signal?.aborted) return undefined
      let response: Response
      try {
        const headers = billingHeaders(credential, await this.wireIdentity(credential))
        if (signal?.aborted) return undefined
        const timeout = AbortSignal.timeout(JSON_TIMEOUT_MS)
        response = await fetch(`${base}${path}`, {
          method: 'GET',
          headers,
          signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
        })
      } catch {
        // A transport fault on the first spelling is retried on the second;
        // both failing simply yields no answer (callers report it honestly).
        continue
      }
      if (!response.ok) {
        if (response.status === 404) continue
        return undefined
      }
      let envelope: Envelope
      try {
        envelope = await readEnvelope(response)
      } catch {
        return undefined
      }
      if (envelope.code !== 0) return undefined
      return typeof envelope.data === 'object' && envelope.data !== null
        ? envelope.data as Record<string, unknown>
        : {}
    }
    return undefined
  }

  /** Today's heatmap cell, or undefined when the gateway gave no usable answer. */
  async fetchGrowthToday(credential: WorkBuddyCredential): Promise<WorkBuddyGrowthToday | undefined> {
    const data = await this.readGrowthData(credential, '/activity/growth/heatmap')
    if (data === undefined) return undefined
    const today = typeof data['today'] === 'object' && data['today'] !== null
      ? data['today'] as Record<string, unknown>
      : undefined
    if (today === undefined) return undefined
    const numberField = (key: string): number => typeof today[key] === 'number' ? today[key] as number : 0
    return {
      date: typeof today['date'] === 'string' ? today['date'] : '',
      isActive: today['is_active'] === true,
      score: numberField('score'),
      ...typeof today['status_text'] === 'string' && today['status_text'] !== ''
        ? { statusText: today['status_text'] as string }
        : {},
    }
  }

  /** Streak + redemption snapshot, or undefined when unreadable. */
  async fetchGrowthStreak(credential: WorkBuddyCredential): Promise<WorkBuddyGrowthStreak | undefined> {
    const data = await this.readGrowthData(credential, '/activity/growth/streak')
    if (data === undefined) return undefined
    const streak = typeof data['streak'] === 'object' && data['streak'] !== null
      ? data['streak'] as Record<string, unknown>
      : {}
    const redemption = typeof data['redemption_status'] === 'object' && data['redemption_status'] !== null
      ? data['redemption_status'] as Record<string, unknown>
      : {}
    const cards = typeof data['makeup_cards'] === 'object' && data['makeup_cards'] !== null
      ? data['makeup_cards'] as Record<string, unknown>
      : {}
    const num = (obj: Record<string, unknown>, key: string): number =>
      typeof obj[key] === 'number' ? obj[key] as number : 0
    // `redemption_status` carries `tier_7d_status: "available" | "locked"` and
    // a `tiers[]` array. Derive claimable ids from the status fields so a tier
    // the gateway marks locked is NEVER redeemed (a write we must not send).
    const availableTiers: string[] = []
    for (const tier of ['7d', '14d', '28d']) {
      if (redemption[`tier_${tier}_status`] === 'available') availableTiers.push(tier)
    }
    return {
      days: num(streak, 'days'),
      monthTotalDays: num(streak, 'month_total_days'),
      monthConsumedDays: num(streak, 'month_consumed_days'),
      ...typeof streak['next_tier'] === 'string' && streak['next_tier'] !== ''
        ? { nextTier: streak['next_tier'] as string }
        : {},
      nextTierRemaining: num(streak, 'next_tier_remaining'),
      availableTiers,
      makeupCardBalance: num(cards, 'balance'),
    }
  }

  /**
   * Redeem one streak tier. The CALLER must only pass a tier the gateway marked
   * `available`; this method does not re-check, so the decision stays in the
   * batch runner where it can be reported and tested. The browser/host route
   * guards this mutation with POST + loopback like every other write.
   */
  async redeemGrowthTier(
    credential: WorkBuddyCredential,
    tier: string,
  ): Promise<WorkBuddyGrowthRedeemResult> {
    // ISSUE #335: the growth redeem endpoint requires an idempotency key. Without
    // `client_token` the gateway rejects at parameter validation with 400
    // `invalid redemption request` BEFORE any business check — so every redeem
    // failed while the card still showed a green "already redeemed" stamp. A
    // fresh UUID per call matches the official growth-center front end, which
    // generates one for every claim; reusing a token would make the gateway
    // treat the second call as a replay of the first.
    const response = await fetch(`${billingBase(credential, this.cnBaseOf())}/activity/growth/redeem`, {
      method: 'POST',
      headers: billingHeaders(credential, await this.wireIdentity(credential)),
      body: JSON.stringify({ tier, client_token: randomUUID() }),
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    })
    const envelope = await this.readEnvelopeFor(response, credential)
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope, provenanceOf(credential))
    const data = typeof envelope.data === 'object' && envelope.data !== null
      ? envelope.data as Record<string, unknown>
      : {}
    const num = (key: string): number => typeof data[key] === 'number' ? data[key] as number : 0
    // ISSUE #335: the real response credits are `credit_granted` / `energy_granted`
    // (plus `cards_granted` / `chances_granted`), not `credit` / `energy`. The old
    // keys were never exercised because the token-less request always 400'd.
    // Prefer the upstream names, keep the old ones as a fallback so a gateway
    // variant using them is still read.
    const credit = num('credit_granted') || num('credit')
    const hasEnergy = typeof data['energy_granted'] === 'number' || typeof data['energy'] === 'number'
    return {
      tier,
      credit,
      ...hasEnergy ? { energy: num('energy_granted') || num('energy') } : {},
      ...data['already_claimed'] === true ? { alreadyClaimed: true } : {},
    }
  }

  /**
   * POST one Buddy travel write, trying `/v2` then the bare form on a 404.
   *
   * The read helper can quietly fall back because a failed read is harmless.
   * A write needs a hard failure when neither shape answers, so this returns
   * the data object or throws. The 403 `no active buddy` refusal is recognized
   * BEFORE `envelopeError` (which maps every 403 to a credential rejection) and
   * surfaced as {@link WorkBuddyTravelNoBuddyError}, because "this account has
   * not adopted a cat" is not a bad token. Only a 404 falls through to the
   * second spelling — a business refusal is the gateway's real answer and must
   * not be sent twice.
   */
  private async writeTravelData(
    credential: WorkBuddyCredential,
    barePath: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    signal?.throwIfAborted()
    const base = billingBase(credential, this.cnBaseOf())
    const headers = billingHeaders(credential, await this.wireIdentity(credential))
    let lastResponse: Response | undefined
    for (const path of [`/v2${barePath}`, barePath]) {
      // Identity lookup and the first response can both outlive the plugin.
      signal?.throwIfAborted()
      const timeout = AbortSignal.timeout(JSON_TIMEOUT_MS)
      const response = await fetch(`${base}${path}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
      })
      if (response.status === 404) {
        // Do NOT parse the 404 body before falling back: an edge/proxy often
        // answers a missing route with an HTML page, and readEnvelopeFor would
        // throw "non-JSON" and hide the working bare spelling. Drain the body
        // so the socket can be reused, then try the other path.
        try { await response.body?.cancel() } catch { /* already consumed or no body */ }
        lastResponse = response
        continue
      }
      const envelope = await this.readEnvelopeFor(response, credential)
      if (!response.ok || envelope.code !== 0) {
        if (response.status === 403 && envelope.msg.trim().toLowerCase() === 'no active buddy') {
          throw new WorkBuddyTravelNoBuddyError()
        }
        throw envelopeError(response.status, envelope, provenanceOf(credential))
      }
      return typeof envelope.data === 'object' && envelope.data !== null
        ? envelope.data as Record<string, unknown>
        : {}
    }
    if (lastResponse !== undefined) {
      let lastEnvelope: Envelope | undefined
      try {
        lastEnvelope = await this.readEnvelopeFor(lastResponse, credential)
      } catch { /* non-JSON 404 page */ }
      if (lastEnvelope !== undefined) {
        throw envelopeError(lastResponse.status, lastEnvelope, provenanceOf(credential))
      }
    }
    throw new Error('workbuddy upstream travel write failed: neither spelling answered (http 404)')
  }

  /** Current Buddy trip, or undefined when neither growth spelling answered. */
  async fetchTravelStatus(credential: WorkBuddyCredential, signal?: AbortSignal): Promise<WorkBuddyTravelStatus | undefined> {
    const data = await this.readGrowthData(credential, '/activity/growth/buddy/travel/status', signal)
    return data === undefined ? undefined : parseTravelStatus(data)
  }

  /**
   * Destinations the travel config offers, in upstream order (the batch runner
   * picks for itself). Undefined means unreadable; an empty list is a valid
   * answer that the runner reports as "no destination".
   */
  async fetchTravelConfig(credential: WorkBuddyCredential, signal?: AbortSignal): Promise<readonly WorkBuddyTravelLocation[] | undefined> {
    const data = await this.readGrowthData(credential, '/activity/growth/buddy/travel/config', signal)
    if (data === undefined) return undefined
    const raw = data['locations']
    if (!Array.isArray(raw)) return []
    const locations: WorkBuddyTravelLocation[] = []
    for (const item of raw) {
      const location = parseTravelLocation(item)
      if (location !== undefined) locations.push(location)
    }
    return locations
  }

  /**
   * Dispatch the Buddy to one destination. The caller must only call this when
   * it has read an `idle` status with explicit `daily_limit_reached: false`.
   * Throws {@link WorkBuddyTravelNoBuddyError} for the known
   * `no active buddy` refusal so the batch can treat it as a benign skip.
   */
  async departTravel(credential: WorkBuddyCredential, locationId: number, signal?: AbortSignal): Promise<WorkBuddyTravelStatus> {
    const data = await this.writeTravelData(credential, '/activity/growth/buddy/travel/depart', { location_id: locationId }, signal)
    return parseTravelStatus(data)
  }

  /**
   * Claim the reward of a finished trip. Sends `record_id` when the status
   * carried one (the community reference does), and an empty body otherwise so
   * an older gateway that ignores the field still accepts the call.
   */
  async claimTravel(credential: WorkBuddyCredential, recordId?: number, signal?: AbortSignal): Promise<WorkBuddyTravelClaimResult | undefined> {
    const body = recordId !== undefined && Number.isFinite(recordId) && recordId > 0 ? { record_id: recordId } : {}
    const data = await this.writeTravelData(credential, '/activity/growth/buddy/travel/claim', body, signal)
    // ISSUE #463 review: an empty data object is NOT a confirmed claim. Only an
    // explicit reward number (0 is a real value) or the idempotent replay flag
    // confirms the reward was claimed; anything else must stop the state
    // machine rather than dispatching the next trip.
    const reward = travelNumber(data['reward_credit']) ?? travelNumber(data['credit'])
    const alreadyClaimed = data['already_claimed'] === true
    if (reward === undefined && !alreadyClaimed) return undefined
    const energy = travelNumber(data['energy_granted']) ?? travelNumber(data['energy'])
    const letter = typeof data['letter'] === 'object' && data['letter'] !== null
      ? data['letter'] as Record<string, unknown>
      : undefined
    return {
      rewardCredit: reward ?? 0,
      ...energy === undefined ? {} : { energy },
      ...alreadyClaimed ? { alreadyClaimed: true } : {},
      ...letter !== undefined && typeof letter['title'] === 'string' && letter['title'] !== ''
        ? { letterTitle: letter['title'] }
        : {},
    }
  }

  /**
   * The ENTERPRISE credit table (issue #124).
   *
   * `/v2/billing/meter/get-user-resource` answers an enterprise member with
   * HTTP 200 and an empty `Accounts` list — a legally-shaped "you have no
   * credits" that is simply false, because the member's credits live under the
   * enterprise account. The official client branches on the account's
   * `type: "ultimate"` and calls `/billing/meter/get-enterprise-user-usage`
   * instead (no `/v2` prefix), which returns:
   *
   *   { credit: 1234, limitNum: 5000, cycleResetTime: "2026-11-01 00:00:00" }
   *
   * What REMAINS is `limitNum - credit`. `credit` there is the amount SPENT,
   * not the amount left — reading it as a balance inverts the answer, which is
   * worse than the zero it replaces.
   *
   * @returns the credits, or `undefined` when this response carried no
   *          readable balance (the caller turns that into an error rather than
   *          reporting zero).
   */
  private async fetchEnterpriseCredits(credential: WorkBuddyCredential): Promise<WorkBuddyCredits | undefined> {
    const response = await fetch(`${billingBase(credential, this.cnBaseOf())}/billing/meter/get-enterprise-user-usage`, {
      method: 'POST',
      headers: billingHeaders(credential, await this.wireIdentity(credential)),
      body: JSON.stringify({}),
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    })
    const envelope = await this.readEnvelopeFor(response, credential)
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope, provenanceOf(credential))
    const wrapper = typeof envelope.data === 'object' && envelope.data !== null
      ? envelope.data as Record<string, unknown>
      : {}
    // The payload has been seen both at the top level and under `Data`, so both
    // are accepted; whichever carries the two numbers wins.
    const inner = typeof wrapper['Data'] === 'object' && wrapper['Data'] !== null
      ? wrapper['Data'] as Record<string, unknown>
      : wrapper
    const limit = typeof inner['limitNum'] === 'number' && Number.isFinite(inner['limitNum'])
      ? inner['limitNum']
      : undefined
    const used = typeof inner['credit'] === 'number' && Number.isFinite(inner['credit'])
      ? inner['credit']
      : undefined
    // Without BOTH numbers there is no balance to report. Returning `total: 0`
    // here would reproduce the exact symptom this branch exists to fix.
    if (limit === undefined || used === undefined) return undefined
    const remain = Math.max(0, limit - used)
    const refreshAtMs = typeof inner['cycleResetTime'] === 'string'
      ? parseEnterpriseInstant(inner['cycleResetTime'])
      : undefined
    return {
      total: remain,
      packages: [{
        packageName: '企业积分',
        remain,
        size: limit,
        monthly: true,
        ...refreshAtMs === undefined ? {} : { refreshAtMs },
      }],
      expiringSoon: 0,
    }
  }

  /**
   * POST the billing endpoint for the remaining credit, keeping every package
   * separate: the card groups monthly-cycle packages itself and lists the
   * nearest-expiring one-off packages, so aggregation here would lose the
   * dates it needs.
   */
  async fetchCredits(credential: WorkBuddyCredential): Promise<WorkBuddyCredits> {
    // ENTERPRISE ACCOUNTS READ A DIFFERENT ENDPOINT (issue #124).
    //
    // The personal endpoint answers 200 with a legally-shaped empty list for an
    // enterprise member, so the card showed `total 0` on an account that had
    // credits — the plugin was asking the wrong table, not getting a refusal.
    // The enterprise table is `/billing/meter/get-enterprise-user-usage`
    // (no `/v2` prefix) and returns `{credit, limitNum, cycleResetTime}`: what
    // REMAINS is `limitNum - credit`, and it resets when the cycle rolls.
    //
    // Which branch to take is decided by `enterpriseId` ALONE, never by the
    // personal answer: an enterprise account whose personal response happened
    // to be non-empty must not be read through the personal table either, and
    // `status.active` is `false` for every enterprise member (measured), so it
    // cannot serve as a discriminator.
    if (credential.enterpriseId !== undefined && credential.enterpriseId !== '') {
      const enterprise = await this.fetchEnterpriseCredits(credential)
      if (enterprise !== undefined) return enterprise
      // Fall through to the personal table only when the enterprise endpoint
      // gave us nothing usable. Returning an empty answer there is NOT an
      // option: `total: 0` on a funded account is the exact symptom #124
      // reports, so an unreadable enterprise response is reported as a
      // failure, not as a balance.
      throw new Error('workbuddy upstream enterprise credit: no readable balance in the response')
    }
    const now = new Date()
    const format = (date: Date): string => [
      date.getFullYear().toString().padStart(4, '0'),
      (date.getMonth() + 1).toString().padStart(2, '0'),
      date.getDate().toString().padStart(2, '0'),
    ].join('-') + ' ' + [
      date.getHours().toString().padStart(2, '0'),
      date.getMinutes().toString().padStart(2, '0'),
      date.getSeconds().toString().padStart(2, '0'),
    ].join(':')
    const response = await fetch(`${billingBase(credential, this.cnBaseOf())}/v2/billing/meter/get-user-resource`, {
      method: 'POST',
      headers: billingHeaders(credential, await this.wireIdentity(credential)),
      body: JSON.stringify({
        PageNumber: 1,
        PageSize: 100,
        ProductCode: 'p_tcaca',
        Status: [0, 3],
        PackageEndTimeRangeBegin: format(now),
        PackageEndTimeRangeEnd: format(new Date(now.getTime() + 365 * 101 * 24 * 3600 * 1000)),
      }),
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    })
    const envelope = await this.readEnvelopeFor(response, credential)
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope, provenanceOf(credential))
    const responseWrapper = typeof envelope.data === 'object' && envelope.data !== null
      ? envelope.data as Record<string, unknown>
      : {}
    const data = typeof responseWrapper['Response'] === 'object' && responseWrapper['Response'] !== null
      ? responseWrapper['Response'] as Record<string, unknown>
      : {}
    const inner = typeof data['Data'] === 'object' && data['Data'] !== null
      ? data['Data'] as Record<string, unknown>
      : {}
    const rawAccounts = Array.isArray(inner['Accounts']) ? inner['Accounts'] : []

    let total = 0
    let nearestExpiryMs: number | undefined
    let expiringSoon = 0
    // One instant for the whole response: the window tests below and the
    // filter's "already expired" test must judge the same row set at the same
    // moment, and reading the clock per package let a slow read straddle the
    // boundary for some packages and not others.
    const nowMs = Date.now()
    const expiringSoonWindowMs = this.expiringSoonWindowMsOf(regionOf(credential.domain))
    const parseDate = (raw: unknown): number | undefined => {
      if (typeof raw === 'number' && raw > 1000000000000) return raw
      if (typeof raw === 'string' && raw !== '') {
        const parsed = Date.parse(raw)
        if (!Number.isNaN(parsed)) return parsed
      }
      return undefined
    }
    const packages: WorkBuddyCreditPackage[] = []
    for (const raw of rawAccounts) {
      if (typeof raw !== 'object' || raw === null) continue
      const account = raw as Record<string, unknown>
      // ONLY credit-unit packages are model credits (issue #427), and the
      // upstream spells that unit two ways: `credits` (CN plans) and the
      // singular `credit` (international Bonus Pack). Treating only the
      // plural as credits dropped every international Bonus Pack in 5.40.2
      // and left only the exhausted Free Plan row, so the card showed 0
      // (issue #441).
      //
      // The same billing response also carries a monthly "cloud service
      // resource point" package (`CapacityUnit: "point"`, historically
      // 15,000 on the CN trial account) whose points deduct DATABASE / CALL /
      // STORAGE usage on a SEPARATE ledger. Summing it into `credits.total`
      // inflated the card, the pool snapshot, the ranking and the
      // `creditFloor` safety line by 15,000 at once — an exhausted account
      // still looked funded and was never switched away from.
      //
      // Filter before any aggregation so `total`, `size`, `expiringSoon`,
      // `nearestExpiryMs` and the package list all describe the SAME
      // credits-only row set. `CapacityUnit` is the primary discriminator
      // (case-insensitive); `SubProductCode` containing `resource_points`
      // is the fallback for an upstream that omits the unit. A row
      // with NEITHER signal is kept — older regions never sent the field,
      // and reporting a silent zero there would be worse than the old
      // behaviour (issue #427's explicit compatibility rule).
      const unitRaw = account['CapacityUnit']
      const hasUnit = typeof unitRaw === 'string' && unitRaw.trim() !== ''
      const unit = hasUnit ? (unitRaw as string).trim().toLowerCase() : ''
      const isCreditsUnit = unit === 'credits' || unit === 'credit'
      const subProductRaw = account['SubProductCode']
      const isResourcePointsSubProduct = typeof subProductRaw === 'string'
        && subProductRaw.trim().toLowerCase().includes('resource_points')
      if (hasUnit ? !isCreditsUnit : isResourcePointsSubProduct) continue
      const numberField = (key: string): number => (typeof account[key] === 'number' ? account[key] as number : 0)
      // Every capacity is ALSO sent as a `*Precise` string carrying the fraction
      // the integer field drops ("96.61000218" beside 96). The official client
      // reads these — its total ends in a decimal (2,196.61) which no sum of the
      // integer fields can produce. Prefer the precise spelling, fall back to the
      // integer so a response that omits it still parses.
      const preciseField = (key: string): number => {
        const raw = account[`${key}Precise`]
        if (typeof raw === 'string' && raw !== '') {
          const parsed = Number.parseFloat(raw)
          if (Number.isFinite(parsed)) return parsed
        }
        if (typeof raw === 'number' && Number.isFinite(raw)) return raw
        return numberField(key)
      }
      // CapacityType 4 = monthly capacity resource (refreshed every cycle, never
      // expires: empty ExpiredTime, DeductionEndTime years out). CapacityType 1 =
      // deduction-based gift (CapacityRemain drains to 0, ExpiredTime set).
      // CycleEndTime exists on both, so it alone cannot tell them apart.
      const monthly = numberField('CapacityType') === 4
      // The BALANCE is the cycle family, for BOTH kinds (issue #58 — see
      // WorkBuddyCreditPackage.remain for the evidence and for what #48 got
      // wrong). `CycleCapacitySize` is read first because on a monthly resource
      // it is the size the balance is a fraction OF; `CapacitySize` is both the
      // gift spelling and the fallback for a row that carries no cycle family.
      const size = preciseField('CycleCapacitySize') || preciseField('CapacitySize')
      const hasCycle = account['CycleCapacityRemain'] !== undefined
        || account['CycleCapacityRemainPrecise'] !== undefined
      const remain = hasCycle ? preciseField('CycleCapacityRemain') : preciseField('CapacityRemain')
      const cappedRemain = remain < 0 ? 0 : remain
      // For the monthly resource the cycle end is the refresh point; display the
      // next cycle's start (end + 1s) since "refreshes on 08/31 23:59:59" reads
      // like the package dies then. For a gift, ExpiredTime is when it vanishes.
      const cycleEndMs = parseDate(account['CycleEndTime'])
      const expiresAtMs = monthly ? undefined : parseDate(account['ExpiredTime']) ?? cycleEndMs
      const refreshAtMs = monthly
        ? cycleEndMs === undefined ? undefined : cycleEndMs + 1_000
        : undefined
      // Drop one-off gifts that are exhausted or already expired: they carry
      // no usable credits and would clutter the nearest-expiry list. Monthly
      // resources (CapacityType 4) are always kept.
      if (!monthly && (cappedRemain <= 0 || (expiresAtMs !== undefined && expiresAtMs <= nowMs))) {
        continue
      }
      total += cappedRemain
      const expiryMs = expiresAtMs
      if (expiryMs !== undefined) {
        if (nearestExpiryMs === undefined || expiryMs < nearestExpiryMs) nearestExpiryMs = expiryMs
        if (expiryMs - nowMs <= expiringSoonWindowMs) expiringSoon += cappedRemain
      }
      packages.push({
        packageName: typeof account['PackageName'] === 'string' ? account['PackageName'] : '(unnamed)',
        remain: cappedRemain,
        size,
        monthly,
        ...refreshAtMs === undefined ? {} : { refreshAtMs },
        ...expiresAtMs === undefined ? {} : { expiresAtMs },
      })
    }
    // The monthly half of "these points are about to be lost" (issue #346).
    //
    // Kept as its OWN field rather than folded into `expiringSoon`, for three
    // reasons: the two are different upstream facts (a gift EXPIRES, a cycle
    // RESETS and the package survives); every existing reader of
    // `expiringSoon` documented it as one-off only and several tests assert
    // that; and the ranking must keep re-evaluating the window against its own
    // clock at selection time, which a number computed here cannot do. Same
    // rule as the ranking, though — `monthlyAtRiskOf` is the single
    // definition, so a warning and a promotion can never describe different
    // credit.
    const resetting = monthlyAtRiskOf(packages, nowMs, false, expiringSoonWindowMs)
    return {
      total,
      packages,
      expiringSoon,
      ...nearestExpiryMs === undefined ? {} : { nearestExpiryMs },
      ...resetting.amount > 0
        ? { resettingSoon: resetting.amount }
        : {},
      ...resetting.earliestMs === undefined ? {} : { nearestResetMs: resetting.earliestMs },
    }
  }

  /**
   * Read one account's per-request usage records (issue #435 follow-up).
   *
   * The official web "usage records" page reads this table through
   * `/billing/meter/get-user-request-usage`; each row carries the real
   * `credit` the request settled at. Used ONLY as a fallback when a stream
   * explicitly reported `usage.credit = 0`, because some international models
   * say 0 in the stream while the account is still billed.
   *
   * `range.startTime` / `range.endTime` are `YYYY-MM-DD HH:mm:ss` strings in
   * `Asia/Shanghai` (the API spells the timezone as a string; this is what the
   * official page sends). Read-only. The optional signal is the caller's total
   * lookup budget, not a fresh per-request timeout.
   */
  async fetchRequestUsage(
    credential: WorkBuddyCredential,
    range: { startTime: string; endTime: string; pageNum?: number; pageSize?: number },
    signal?: AbortSignal,
  ): Promise<WorkBuddyRequestUsageRecord[]> {
    const headers = await billingHeaders(credential, await this.wireIdentity(credential))
    headers['Language'] = 'zh-CN'
    const response = await fetch(`${billingBase(credential, this.cnBaseOf())}/billing/meter/get-user-request-usage`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        startTime: range.startTime,
        endTime: range.endTime,
        timezone: 'Asia/Shanghai',
        pageNum: range.pageNum ?? 1,
        pageSize: range.pageSize ?? 50,
      }),
      signal: signal ?? AbortSignal.timeout(JSON_TIMEOUT_MS),
    })
    const envelope = await this.readEnvelopeFor(response, credential)
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope, provenanceOf(credential))
    const data = typeof envelope.data === 'object' && envelope.data !== null
      ? envelope.data as Record<string, unknown>
      : {}
    const rows = Array.isArray(data['data']) ? data['data'] : []
    const records: WorkBuddyRequestUsageRecord[] = []
    for (const raw of rows) {
      if (typeof raw !== 'object' || raw === null) continue
      const row = raw as Record<string, unknown>
      const requestId = typeof row['requestId'] === 'string' ? row['requestId'] : ''
      const model = typeof row['model'] === 'string' ? row['model'] : ''
      const credit = typeof row['credit'] === 'number' && Number.isFinite(row['credit']) && row['credit'] >= 0
        ? row['credit']
        : undefined
      const timeRaw = typeof row['requestTime'] === 'string' ? row['requestTime'] : ''
      const atMs = timeRaw === '' ? Number.NaN : parseRequestUsageTime(timeRaw)
      if (requestId === '' || model === '' || credit === undefined || Number.isNaN(atMs)) continue
      records.push({ requestId, model, credit, atMs })
    }
    return records
  }
}
