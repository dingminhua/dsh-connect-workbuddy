/**
 * WorkBuddy models for DeepSeek Harness, reusing the WorkBuddy desktop
 * app's sign-in. Registers TWO provider routes — `workbuddy` (domestic CN
 * gateway) and `workbuddy-global` (international workbuddy.ai gateway) —
 * each backed by its own region-scoped credential store, model catalog, and
 * loopback shim, so both regions serve simultaneously; streaming, tool calls,
 * compaction, and permissions stay Harness-owned.
 *
 * 参考：corrinehu/dsh-workbuddy-connect（MIT，Copyright (c) 2026 Corrine Hu）
 *   — 宿主的装配顺序（先起 shim，拿到端口后才构造 provider，
 *     再注册 adapter 与可配置 provider，最后异步刷新目录）由其设计并验证；
 *     `installSettingsSection` 的用法、webServer 为可选服务（无头 profile
 *     下宿主仍工作）的处理，亦沿用其做法。
 * 参考：dingminhua/dsh-connect-trae（MIT，Copyright (c) 2026 LaoDing）
 *   — 配置 schema 的字段划分（lastCatalog 目录 + enabledModelIds 勾选分离）、
 *     `displayModels` 与 `configuredModels` 的区分、
 *     `registerModelDiscovery` 与 `discoverModels` 返回草稿目录的做法，
 *     均来自该项目。
 * 改动：账号选择严格绑定用户显式选择的账号（不按积分自动切换），
 *   并移除与本项目上游无关的 1M 变体逻辑；双 provider 化后国内版与
 *   国际版各持一套 store/catalog/shim，区域由凭据域名隔离，
 *   设置卡片以 tab 区分两个供应商。
 *
 * @module dsh-connect-workbuddy
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { SettingsNamespace } from '@deepseek-ai/dsh-settings'
import type { AdapterRegistrationHandle, DirectoryRegistrationHandle } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-host-webserver'
import {
  credentialOwnerOf,
  isReadOnlyCredentialError,
  preferredAccountName,
  workbuddyAccountId,
  WorkBuddyCredentialStore,
  WorkBuddyReadOnlyCredentialError,
  type WorkBuddyCredential,
} from './auth.ts'
import { isRenewableCredentialOwner } from './credential-owner.ts'
import { accountAliases } from './account-alias-store.ts'
import { deriveCatalog, fallbackModelsFor, withoutRouters, WorkBuddyCatalog } from './catalog.ts'
import type { WorkBuddyContextBudget, WorkBuddyModelInfo } from './catalog.ts'
import {
  catalogFingerprint,
  isUnconfiguredFallbackSnapshot,
  repairedCatalog,
  resolveRoster,
  rosterOfRead,
  withLiveMultipliers,
} from './catalog-sync.ts'
import {
  clampedRateLimitPauseMs,
  emptyMultiplierRefreshState,
  isMultiplierRefreshDue,
  multiplierRefreshHoursOf,
  multiplierRefreshIntervalMs,
  multiplierRefreshFailed,
  multiplierRefreshPaused,
  multiplierRefreshSucceeded,
  nextMultiplierRefreshDelayMs,
  type MultiplierRefreshState,
} from './multiplier-schedule.ts'
import {
  clearRegionAccountSelection,
  healRegionsField,
  writeRegionCatalog,
  writeRegionRepricedCatalog,
  type HostSettingsService,
} from './catalog-write.ts'
import { createAccountUsabilityProbe } from './credential-recovery.ts'
import {
  createDeviceProfileLookup,
  describeDerivedDevices,
  readDeviceSettings,
  saveDeviceProfile,
  saveDeviceSdkSettings,
  setDeviceMode,
} from './device-profile.ts'
import type { WorkBuddyDeviceSettings } from './device-profile.ts'
import { createDeviceSdkPort, createTuringSdk } from './turing-sdk.ts'
import { WORKBUDDY_DEVICE_TOKEN_FILE_ENV } from './device-token.ts'
import { BENEFIT_CACHE_MS, claimableBenefits, type WorkBuddyBenefitView } from './benefits.ts'
import {
  createWorkBuddyAdapter,
  regionOfProvider,
  workBuddyDisplayName,
  workBuddyModelInput,
  WORKBUDDY_GLOBAL_PROVIDER,
  WORKBUDDY_PROVIDER,
  WORKBUDDY_PROVIDER_DISPLAY_NAMES,
  WORKBUDDY_PROVIDERS,
} from './adapter.ts'
import { resolveCnGateway } from './cn-gateway.ts'
import type { CnGatewayRejection } from './cn-gateway.ts'
import { createContextRescue } from './context-rescue.ts'
import type { RescueAgents, RescueCompaction, RescueTokenMeter } from './context-rescue.ts'
import {
  channelContinueSettingsOf,
  installChannelContinue,
  type ContinueAgent,
} from './channel-continue.ts'
import type { WorkBuddyAdapter, ForeignThinkingBlock } from './adapter.ts'
import { createWorkBuddyShim } from './shim.ts'
import {
  MEDIA_MODEL_TTL_MS,
  registerWorkBuddyImageTool,
  type ImageToolDeps,
  type ToolsServiceLike,
} from './image-tool.ts'
import { createOptionalToolSurface, type OptionalToolSurfaceActions } from './optional-tool-surface.ts'
import { registerWorkBuddyImageSkill } from './image-skill.ts'
import { registerWorkBuddyVideoSkill } from './video-skill.ts'
import type { SkillsServiceLike } from './runtime-skill.ts'
import { registerWorkBuddyVideoTool, type VideoToolDeps } from './video-tool.ts'
import {
  createWorkBuddySearchProvider,
  WORKBUDDY_SEARCH_PROVIDER_ID,
} from './web-search.ts'
import {
  applyProviderSetting,
  providerRestoreDecision,
  providerTakeoverDecision,
  SEARCH_PROVIDER_PATH,
  takeoverPlan,
  webEntry,
  type SettingsPathOp,
  type WebSettingsService as WebSettingsServiceLike,
} from './web-search-provider-setting.ts'
import {
  clearWebSearchTakeover,
  markWebSearchTakeoverApplied,
  readWebSearchTakeover,
  writeWebSearchTakeover,
} from './web-search-takeover-store.ts'
import { IMAGE_TAG_TEXT_TO_IMAGE } from './image-gen.ts'
import type { WorkBuddyMediaModel } from './image-gen.ts'
import {
  createCliBridgeRuntime,
  mountCommandSurface,
  mountToolSurface,
  type CliBridgeRuntime,
  type CliBridgeSettings,
} from './cli-bridge/mount.ts'
import type { DirectoryOf } from './cli-bridge/tool.ts'
import { readProjectedState } from './cli-bridge/services.ts'
import type {
  BridgeCommandsService,
  BridgeProjectionReader,
  BridgeToolsService,
} from './cli-bridge/services.ts'
import { recordBodyReport, type WorkBuddyBodyReportHandle, type WorkBuddyUsageCounts } from './body-report.ts'
import { cooldownOf, outcomeOfFailure, parseUpstreamResetAt, probeModel, redactUpstreamText, resolveProbeInputTokens } from './probe.ts'
import { createCascadeGuard } from './cascade-guard.ts'
import { chatPoolView, rateResetAt } from './cascade-policy.ts'
import { registerCascadeWait } from './cascade-wait.ts'
import { measureTps } from './tps.ts'
import type { UpstreamErrorKind, WorkBuddyCatalogRead } from './upstream.ts'
import {
  checkinAllAccounts,
  probeUpdatesOf,
  testAllAccounts,
} from './account-pool-run.ts'
import type {
  WorkBuddyPoolRunnerDeps,
  WorkBuddyPoolTarget,
} from './account-pool-run.ts'
import { exclusionOf } from './account-pool.ts'
import type { WorkBuddyPoolCredits, WorkBuddyPoolExclusion, WorkBuddyPoolMember, WorkBuddyPoolProbe } from './account-pool.ts'
import { resolveProbeModel } from './account-pool.ts'
import { oauthPoll, oauthStart } from './oauth.ts'
import { mergeTransferRecords, parseTransferFile, previewTransferFile, transferRecordOf } from './transfer.ts'
import {
  effectiveMembersOf,
  poolExclusionOf,
  rankPool,
  TRANSPORT_COOLDOWN_MS,
} from './account-pool.ts'
import { readPoolCredits, readPoolProbes, readPoolRotation, writePoolCredits, writePoolProbes, writePoolRotation, reconcilePoolCredits } from './account-pool-store.ts'
import {
  autoCheckinRegions,
  emptyAutoCheckinState,
  foldAttempt,
  isDue,
  nextDelayMs,
  pendingTargets,
  todaySummary,
  AUTO_CHECKIN_IDLE_MS,
} from './auto-checkin.ts'
import type { AutoCheckinState } from './auto-checkin.ts'
import { dayKeyFor } from './day-boundary.ts'
import {
  createStartupGate,
  STARTUP_DELAY_DEFAULT_SEC,
  STARTUP_DELAY_MAX_SEC,
  startupTaskKey,
} from './startup-stagger.ts'
import { readAutoCheckinState, writeAutoCheckinState } from './auto-checkin-store.ts'
import { localDay, pruneLedgerFiles, readLedger, readRegionLedgers, writeLedgerDay } from './ledger-store.ts'
import type { LedgerDay } from './ledger-store.ts'
import { buildRows, summarize } from './ledger-stats.ts'
import { doneTodayMap, isDoneToday, markDoneToday } from './daily-done-store.ts'
import { activateGrowth } from './growth-acp.ts'
import {
  activateGrowthAll,
  foldGrowthAttempt,
  growthPendingTargets,
  growthTodaySummary,
  redeemGrowthAll,
  settledGrowthIds,
} from './growth-run.ts'
import type { GrowthTarget } from './growth-run.ts'
import { readGrowthState, writeGrowthState } from './growth-state-store.ts'
import type { GrowthCapability } from './growth-state-store.ts'
import { runTravelAll, TRAVEL_IDLE_MS } from './growth-travel.ts'
import type { TravelRow, TravelTarget } from './growth-travel.ts'
import { createFileRosterSeenStore } from './roster-seen-store.ts'
import type { RosterSeenStore } from './roster-seen-store.ts'
import type { WorkBuddyShim } from './shim.ts'
import { WorkBuddyUpstreamClient, APP_VERSION, businessCodeOf, knownRegionOf, regionOf, growthHostOf, isTravelNoBuddyError, WorkBuddyUpstreamError, upstreamBodyOf } from './upstream.ts'
import type { WorkBuddyRegion } from './upstream.ts'
import { RequestUsageClaims, addSettledTurnCredit, lookupRequestUsageCredit, requestUsageIdForMessage } from './request-usage.ts'
import { attachBusyLevels } from './busy.ts'
import type { WorkBuddyBusyLevel } from './busy.ts'
import { registerWorkBuddyStatusRoute } from './web-status.ts'
import { accountSessionForRequest, accountSessionOf, sessionAccountCandidates, sessionAccounts, sessionBalanceTarget, sessionForAccountRoute, type AccountSession, type AccountSessionRegistry } from './session-accounts.ts'
import { accountSession } from './turn-credit-capture.ts'
import { sessionAccountAvailability } from './session-account-availability.ts'
import { assertTrustedAuthority } from './loopback.ts'
import { clearHostHeartbeat, writeHostHeartbeat, type WorkBuddyHostHeartbeatOwner } from './host-heartbeat.ts'

export {
  WORKBUDDY_GLOBAL_PROVIDER,
  WORKBUDDY_PROVIDER,
  WORKBUDDY_PROVIDER_DISPLAY_NAMES,
  WORKBUDDY_PROVIDERS,
  WORKBUDDY_STREAM_IDLE_TIMEOUT_MS,
  createWorkBuddyAdapter,
  regionOfProvider,
  workBuddyDisplayName,
  workBuddyModelInput,
  workBuddyThinkingLevelMap,
  type WorkBuddyAdapter,
} from './adapter.ts'
export { createWorkBuddyShim, type WorkBuddyShim } from './shim.ts'
export {
  deriveCatalog,
  fallbackModelsFor,
  FALLBACK_WORKBUDDY_MODELS,
  FALLBACK_WORKBUDDY_MODELS_GLOBAL,
  WorkBuddyCatalog,
  type WorkBuddyModelInfo,
} from './catalog.ts'
export {
  imageDefaultFor,
  NATIVE_MODALITY_BY_MODEL_ID,
  nativeModalityOf,
  type WorkBuddyNativeModality,
} from './native-modality.ts'
// Re-exported above for consumers, and imported here because the image-selection
// seeding (issue #168) is what applies the same table the card pre-ticks with.
import { imageDefaultFor, isRouterModelId } from './native-modality.ts'
import { defaultOffModelIds, offDefaultFor, lastRefusalFor, recordRefusal, REFUSES_OFF_MODEL_IDS, withEffectiveOff } from './off-thinking.ts'
export { defaultOffModelIds, offDefaultFor, REFUSES_OFF_MODEL_IDS, withEffectiveOff }
export {
  authFileName,
  defaultDesktopAuthCandidates,
  defaultDesktopAuthDirs,
  defaultDesktopAuthPath,
  ENCRYPTED_CREDENTIAL_CODE,
  hasEncryptedCredentialFields,
  isEncryptedCredentialError,
  legacyWorkbuddyOwnAuthPath,
  parseWorkBuddyAuth,
  READ_ONLY_CREDENTIAL_CODE,
  isReadOnlyCredentialError,
  WORKBUDDY_AUTH_FILE_ENV,
  WORKBUDDY_AUTH_FILENAME,
  workbuddyAccountId,
  WorkBuddyCredentialStore,
  WorkBuddyEncryptedCredentialError,
  WorkBuddyReadOnlyCredentialError,
  workbuddyOwnAuthPath,
  type WorkBuddyAccountChoice,
  type WorkBuddyAuthStatus,
  type WorkBuddyCandidateFailure,
  type WorkBuddyCredential,
  type WorkBuddyStoreOptions,
} from './auth.ts'
export {
  clearAtRestKeyCache,
  deriveAtRestKey,
  deriveAtRestKeyId,
  fetchAtRestKeyPayload,
  findWorkbuddyAppExecutable,
  isEncryptedFieldWrapper,
  isWorkbuddyBundle,
  macosBundleExecutable,
  macosNestedAppBundles,
  openEncryptedField,
  readAtRestKey,
  WORKBUDDY_APP_EXECUTABLE_ENV,
  workbuddyAppExecutableCandidates,
  type WorkBuddyEncryptedField,
} from './at-rest.ts'
export {
  classifyUpstreamError,
  CREDENTIAL_REJECTED_CODE,
  isCredentialRejectedError,
  parseCreditMultiplier,
  parseReasoning,
  parseUpstreamModel,
  prepareChatBody,
  deriveStableConversationId,
  conversationIdFromSessionId,
  modelIdOfBody,
  knownRegionOf,
  regionOf,
  WorkBuddyCredentialRejectedError,
  WorkBuddyUpstreamClient,
  type UpstreamErrorKind,
  type WorkBuddyChatResult,
  type WorkBuddyCreditPackage,
  type WorkBuddyCredits,
  type WorkBuddyReasoning,
  type WorkBuddyRefreshOutcome,
  type WorkBuddyUpstreamModel,
} from './upstream.ts'
export {
  createAccountUsabilityProbe,
  resolveCredentialRecovery,
  type WorkBuddyCredentialRecovery,
  type WorkBuddyProbeStore,
  type WorkBuddyRecoveryCandidate,
  type WorkBuddyUsabilityProbeOptions,
} from './credential-recovery.ts'
export {
  WORKBUDDY_HOST_HEARTBEAT_FILENAME,
  clearHostHeartbeat,
  isHeartbeatProcessAlive,
  processStartTimeMs,
  readHostHeartbeat,
  writeHostHeartbeat,
  workbuddyHostHeartbeatPath,
  type WorkBuddyHostHeartbeat,
  type WorkBuddyHostHeartbeatOwner,
} from './host-heartbeat.ts'
export { WORKBUDDY_CONNECT_VERSION } from './version.ts'
export {
  cooldownOf,
  creditOfStream,
  outcomeOfFailure,
  parseRetryAfter,
  probeModel,
  probeRequestBody,
  PROBE_INPUT_TOKEN_CHOICES,
  probeSucceeded,
  DEFAULT_PROBE_INPUT_TOKENS,
  PROBE_MAX_TOKENS,
  PROBE_SYSTEM_PROMPT,
  type WorkBuddyProbeClient,
  type WorkBuddyProbeOutcome,
  type WorkBuddyProbeResult,
} from './probe.ts'
export {
  registerWorkBuddyStatusRoute,
  workBuddyWebStatus,
  type WorkBuddyStatusRouteOptions,
} from './web-status.ts'
import {
  ACCOUNT_ALIAS_PATH,
  WORKBUDDY_ACCOUNTS_REFRESH_PATH,
  WORKBUDDY_CHECKIN_PATH,
  WORKBUDDY_MODELS_REFRESH_PATH,
  WORKBUDDY_MULTIPLIERS_REFRESH_PATH,
  WORKBUDDY_PROBE_PATH,
  WORKBUDDY_TPS_PATH,
  WORKBUDDY_REGION_PARAM,
  WORKBUDDY_REGIONS,
  WORKBUDDY_SETTINGS_NS,
  WORKBUDDY_USAGE_PATH,
  WORKBUDDY_POLL_INTERVALS_MS,
  WORKBUDDY_DEFAULT_POLL_INTERVAL_MS,
  regionOfStatusUrl,
  toPersistedWorkBuddyModel,
  withWorkBuddyRegion,
  regionEnabledOf,
  nextRegionEnabled,
  nextRegionSlots,
  // The shape of the `regions` field is not trustworthy in a profile written by
  // an older build (see `healedRegionsMap` in `src/status-paths.ts`): the Host's
  // read and the catalog repair's write both go through this narrowing, so one
  // rule heals both halves (the "restart reset" report).
  regionsMapOf,
  regionsFieldIsCorrupt,
  // 从 shared bridge 转出给消费者（`WorkBuddy.unwrapVolatileDeep`），本文件不直接用。
  unwrapVolatileDeep,
  type WorkBuddyWebAccount,
  type WorkBuddyWebCheckin,
  type WorkBuddyWebCredits,
  type WorkBuddyWebGrowthToday,
  type WorkBuddyWebModel,
  type WorkBuddyWebMultiplierRefresh,
  type WorkBuddyWebPackage,
  type WorkBuddyWebPoolExclusion,
  type WorkBuddyWebRegion,
  type WorkBuddyWebSearchPath,
  type WorkBuddyWebTpsResult,
  type WorkBuddyWebUsage,
  type WorkBuddyTransferExportAnswer,
  type WorkBuddyTransferImportAnswer,
  type WorkBuddyTransferPreview,
  type WorkBuddyTransferRecord,
  type WorkBuddyCreditPosition,
} from './status-paths.ts'
export {
  ACCOUNT_ALIAS_PATH,
  WORKBUDDY_ACCOUNTS_REFRESH_PATH,
  WORKBUDDY_CHECKIN_PATH,
  WORKBUDDY_MODELS_REFRESH_PATH,
  WORKBUDDY_MULTIPLIERS_REFRESH_PATH,
  WORKBUDDY_PROBE_PATH,
  WORKBUDDY_TPS_PATH,
  WORKBUDDY_REGION_PARAM,
  WORKBUDDY_REGIONS,
  WORKBUDDY_SETTINGS_NS,
  WORKBUDDY_USAGE_PATH,
  regionOfStatusUrl,
  toPersistedWorkBuddyModel,
  withWorkBuddyRegion,
  regionEnabledOf,
  nextRegionEnabled,
  nextRegionSlots,
  regionsMapOf,
  regionsFieldIsCorrupt,
  unwrapVolatileDeep,
}

/** WorkBuddy-backed web search provider (issue #332). */
export {
  createWorkBuddySearchProvider,
  WorkBuddyWebSearchError,
  WORKBUDDY_SEARCH_PROVIDER_ID,
  WORKBUDDY_SEARCH_PROVIDER_TITLE,
} from './web-search.ts'
export type {
  WebSearchProviderLike,
  WebSearchRequestLike,
  WebSearchResultLike,
  WebSearchSourceLike,
  WorkBuddySearchDeps,
} from './web-search.ts'

/** Stable Cordis plugin name. */
export const name = 'dsh-connect-workbuddy'

/** The model registry required before the provider can register. */
export const inject = ['llm', 'settings']

/**
 * Settings namespace for the plugin configuration card.
 *
 * (历史注记：0.1.5 线上插件自选命名空间并经 `installSection` 注册；自
 * 2.1.0 起只支持 0.1.7 线，该路径已移除。) 0.1.7 的 settings 服务自行推导
 * 命名空间 —— `describe()` 返回 `ns: entry.options.id`，即 Loader 条目 id
 * —— 因此插件不再能自选。此常量仅作为「宿主不暴露条目 id」时的回落值；
 * 实际生效值来自 {@link settingsNamespaceOf}。
 *
 * 这个区分不是装饰性的。宿主按**精确匹配**查表
 * （模型设置页的 `namespaces.get(entry.settingsNs)`），所以宣告
 * `workbuddy` 而宿主实际服务 `include:dsh-connect-workbuddy` 时，provider
 * 会被判为「未配置」：配置入口与模型发现双双静默失效。
 */

/**
 * The namespace the HOST actually serves this plugin under.
 *
 * `ctx.fiber.entry` is added by the Loader, not by Cordis itself, so it is not
 * in Cordis's public types and is absent on hosts that mount a plugin without a
 * Loader entry (a test harness, or `ctx.plugin()` called directly). Hence the
 * probe plus the documented fallback, mirroring the first-party plugins:
 * `const settingsNs = ctx.fiber.entry?.options.id ?? NS`.
 */
export function settingsNamespaceOf(ctx: unknown): SettingsNamespace {
  const id = (ctx as { fiber?: { entry?: { options?: { id?: unknown } } } })?.fiber?.entry?.options?.id
  return typeof id === 'string' && id !== '' ? id as SettingsNamespace : WORKBUDDY_SETTINGS_NS as SettingsNamespace
}

/** One region's model directory and the user's selection within it. */
export interface WorkBuddyRegionState {
  /**
   * Whether this region's provider is switched on. Opt-out: only an explicit
   * `false` disables it, so a config predating this switch keeps both providers
   * running. A disabled region is fully withdrawn from the harness — its adapter
   * route and its configurable-provider entry both hold zero routes, so it
   * disappears from DSH's model picker instead of lingering as an unselectable
   * row (see `syncRegionRegistration`).
   */
  enabled?: boolean
  /**
   * Whether this region re-reads the upstream prices on a timer (opt-OUT).
   *
   * Absent means ON. See `regionStateConfig`'s declaration for why this one is
   * opt-out while every other background job here is opt-in: it is a free GET
   * that changes nothing but the numbers already on screen.
   */
  autoRefreshMultipliers?: boolean
  /** How often that refresh runs, in hours. Absent means 6. */
  multiplierRefreshHours?: number
  /**
   * Whether this region's credit balance shows at the DSH sidebar foot.
   *
   * Per-region, independently switched: WB CN and WB AI are separate accounts
   * on separate gateways, so a user holding only one of them must be able to
   * show exactly that one. Opt-out — an absent value reads as ON, so a config
   * written before this switch existed keeps whatever the default was.
   */
  showCreditsInMainUi?: boolean
  /**
   * Whether this region uses the host's original compact composer (issue #577).
   * Absent means the enhanced composer, so every existing profile keeps its
   * current credit/account/model decorations until the user opts in.
   */
  compactComposer?: boolean
  /**
   * Whether a confirmed free-model 6004 may retry once on the official paid
   * counterpart. Opt-in: the retry can consume real credits.
   */
  autoPaidFallback?: boolean
  /**
   * Dedicated account for DSH `purpose: 'auto-review'` requests. Empty/absent
   * keeps the normal session/global route; a non-empty id locks auto-review to
   * that account without changing the main session's serving identity.
   */
  autoReviewAccountId?: string
  /**
   * Whether the composer pill shows its "· N 新模型" segment (opt-IN).
   *
   * Absent means OFF: "new" means first seen by this machine, so on a fresh
   * install the whole roster qualifies and the number means nothing.
   */
  showNewModelsInMainUi?: boolean
  /**
   * Whether the local credit ledger records daily snapshots (opt-IN).
   *
   * Absent means OFF: writing a ledger is a new local side effect, and a config
   * that predates this switch must keep behaving exactly as before (no file is
   * created). Only an explicit `true` starts recording. The statistics tab
   * stays readable either way — it is a READ of whatever is already on disk.
   */
  creditLedger?: boolean
  /**
   * Whether the model may call the image-generation tool here (opt-IN).
   *
   * Unlike the display opt-outs, an ABSENT value here means OFF. This switch
   * authorizes the model to spend real credits on its own, so an
   * upgrade — or a config whose value could not be read — must leave it off.
   */
  imageToolEnabled?: boolean
  /**
   * Same opt-IN shape as `imageToolEnabled`, but for the video-generation tool
   * (`workbuddy_draw_video`). Absent means OFF, for the same reason: the model
   * decides to spend, so an upgrade must never hand out a spending capability.
   */
  videoToolEnabled?: boolean
  /**
   * Which text-to-image model this region generates with (issue #241).
   *
   * Absent or `''` means "no choice" — the tool takes the catalog's first model
   * for that tag, so a config predating this field keeps its exact behaviour.
   * Set to `hunyuan-image-v3.0` to get output WITHOUT the "AI生成 WORKBUDD>"
   * watermark, at ~11.1 credits/image instead of ~6 and with a smaller maximum
   * size (2048 px edge, 1,048,576 px total).
   *
   * A free id rather than an enum, deliberately: the watermark-free model is not
   * in the upstream catalog (it is the official CLI's hard-coded fallback), and
   * a stale pick must degrade to "no choice" rather than fail a generation.
   */
  preferredImageModel?: string
  /**
   * The video model the user pinned in the card, keyed by video tag
   * (`text-to-video` / `image-to-video`), value is a model id from this
   * region's own catalog.
   *
   * Per-REGION and per-TAG on purpose: the two modes can be served by different
   * models (a catalog may carry a text-to-video-only row), and model ids do not
   * cross regions (CN publishes `kling-video-v3` and `minimax-video-h3`,
   * international only `kling-video-v3`). Absent or stale is NOT an error: the
   * tool falls back to the first model of the group, because a preference the
   * catalog no longer carries must not fail a generation the user asked for.
   */
  preferredVideoModels?: Record<string, string>
  /**
   * WHERE this region's credit readout sits (issue #62).
   *
   * Two seats, because the first one is not always available:
   *
   *   - `composer` — the composer row (`conversation.input.right`), shared
   *     with the shell's own controls. It is the closer, more glanceable seat,
   *     and it is the default so nothing moves for anyone who does not choose.
   *   - `stats` — the ambient dock below the composer card
   *     (`conversation.composer.dock`), where the shell renders its own
   *     round/step/token pills. That row is a LIST seat whose shipped occupant
   *     registers separately, so a third-party plugin that ALSO parks something
   *     in the composer row cannot crowd this readout out of existence.
   *
   * The report behind this (issue #62) was exactly that: with another plugin
   * installed, the readout vanished from the composer row. Making the seat a
   * choice is what keeps one plugin's presence from deciding another's.
   */
  creditPosition?: WorkBuddyCreditPosition
  /** The last-refreshed directory for this region; what the card displays. */
  lastCatalog?: WorkBuddyModelInfo[]
  /** The user's selection in this region, as model ids. */
  enabledModelIds?: string[]
  /**
   * Model ids the user opted into image input for this region.
   *
   * Every id here is honoured. What the SAVED array cannot express is the
   * difference between "I looked at this model and unticked it" and "this model
   * did not exist when the list was last refreshed" — so the runtime also adds
   * a model this build's vendor table classifies as verified-multimodal, UNLESS
   * {@link imageSelectionExplicit} says the user has edited these boxes. See
   * `effectiveImageIds` (issue #168); the seed never rewrites this array.
   */
  imageModelIds?: string[]
  /**
   * Whether the image boxes have been edited by a human (issue #168).
   *
   * `imageModelIds` alone cannot distinguish a DECISION from a leftover refresh
   * snapshot: the array is written both by the card's save (a judgement) and by
   * a catalog refresh (what the roster said on that day). Without that
   * distinction a model the roster gained after the last refresh was stamped
   * `multimodal: false` purely by its ABSENCE, `workBuddyModelInput` answered
   * `['text']`, and the host refused the attachment with
   * `MODEL_DOES_NOT_SUPPORT_IMAGES` — 「这个模型不支持图片」 — for a model the
   * plugin's own table calls verified-multimodal.
   *
   * `false`/absent means "nobody has chosen yet, so the table may fill the gaps";
   * a card save sets `true`, after which this array is the whole answer — which
   * is what keeps an explicit UNTICK of a verified-multimodal model from being
   * silently re-ticked on the next read.
   */
  imageSelectionExplicit?: boolean
  /**
   * Model ids whose `off` thinking level is offered (issue #34). Seeded from
   * the built-in rule (upstream declaration minus the models known to reject
   * `off`) when first read; the card's checkbox toggles membership.
   */
  offModelIds?: string[]
  /** Local DSH context budget per model in this region. */
  contextBudgets?: Record<string, WorkBuddyContextBudget>
  /**
   * The thinking tier each model runs on when a caller names none (issue #179).
   *
   * Keyed by model id because the vocabularies disagree across one roster (see
   * `regionStateConfig`'s declaration of the same field). An ABSENT key follows
   * the model's own upstream `defaultEffort` — the runtime answer is computed by
   * `defaultEffortFor` in `src/default-effort.ts`, which is the only place that
   * decides, and which refuses to name a tier the model does not declare.
   */
  defaultThinkingEfforts?: Record<string, string>
  /**
   * An alternative CN gateway host (issue #220).
   *
   * Only the CN region reads it; the international gateways follow the
   * credential's own brand domain and have no equivalent setting.
   *
   * EXISTS FOR ONE CASE: a corporate network that filters on the TLS
   * ClientHello's SNI. `copilot.tencent.com` is then reset before any HTTP is
   * sent (`ECONNRESET`, <100ms) while the WorkBuddy desktop app keeps working,
   * because the app reads a failover list from its own config and also uses
   * `wb.tencentbuddy.com`. Without this field the plugin is simply unusable on
   * such a network, and looks broken rather than filtered.
   *
   * The value is a HOST, validated against a closed allowlist by
   * `resolveCnGateway` (`src/cn-gateway.ts`) — never a free-form URL. That
   * allowlist is the security boundary, not a convenience: this base carries
   * `Authorization: Bearer <token>` on every CN request, so accepting an
   * arbitrary host would turn a settings file into a token-exfiltration
   * primitive. Empty/absent means the built-in gateway, i.e. the behaviour
   * before #220.
   */
  cnBase?: string
  /** This region's account-pool preferences (opt-in; see {@link WorkBuddyPoolPreferences}). */
  pool?: WorkBuddyPoolPreferences
}

/**
 * One region's account-pool preferences, as stored.
 *
 * Every field is a USER CHOICE, which is why the pool's measured facts are not
 * here: preferences are saved through the card's draft-and-discard path, and a
 * measurement living in the same slot would be rolled back by the next save.
 */
export interface WorkBuddyPoolPreferences {
  /**
   * Whether the pool is active for this region — which now means the
   * FAILOVER switch, not a credit ranking.
   *
   * Opt-in: default false. While on, an eligible failed chat request is
   * retried against the other usable members of this region's pool, in order,
   * until one serves it or none is left (see `src/shim.ts`). While off the
   * plugin behaves exactly as it did before the pool existed: the account the
   * user selected serves every request, and a failure is reported as-is.
   *
   * It deliberately does NOT change the SAVED selection: while on, the pool
   * picks the serving account for every request (`applyPoolSelection` ranks
   * the usable members and sets a per-request override), but that override is
   * per-request borrowing — turning the pool off hands every request back to
   * the account the user chose, and the card can keep reporting who really
   * served. (An older version of this comment said the pool "does NOT change
   * which account serves NEXT", which was wrong the moment `applyPoolSelection`
   * started ranking on every request; what never changes is the saved choice.)
   */
  enabled?: boolean
  /** CN only: stop failover on confirmed 6004 and coordinate across sessions. */
  cascadeGuard?: boolean
  /** Opt in to one cancellable retry after a guarded cooldown (at most five hours). */
  autoWaitForReset?: boolean
  /** Model id to test; `''` means auto-pick a free model from this region. */
  targetModelId?: string
  /**
   * Per-account override of {@link targetModelId}, keyed by account id (#61).
   *
   * `6004` is an ACCOUNT × MODEL condition, so "can this account serve" has no
   * single answer: the reporter measured two accounts where one model answered
   * and another returned `429 / 6004` in the same second. The region-wide target
   * stays the default — this map only says "for THIS account, test THAT model",
   * which is what makes the pool's verdict match the model the user is actually
   * chatting with. An id that is no longer in the catalog is reported as stale
   * rather than replaced, so no credits are spent on a model nobody chose.
   */
  /**
   * How much input a probe sends, in tokens — the pool's biggest single knob.
   *
   * The upstream's rate limit (6004) fires on request SIZE, and the threshold
   * was measured to sit between 20k and 30k tokens. The probe has to be sized
   * near where the user's REAL conversations land: too small and it reports
   * "usable" while every long conversation is refused (the exact false positive
   * that made this knob necessary), too large and it costs real credit on every
   * batch AND excludes accounts that would have served the shorter requests the
   * user actually sends.
   *
   * A fixed value therefore cannot be right for everyone — the right size is a
   * property of the user's own traffic, which only they know. `undefined` keeps
   * the measured default ({@link DEFAULT_PROBE_INPUT_TOKENS}), so an existing
   * profile is unaffected.
   */
  probeInputTokens?: number
  /**
   * The account ids checked into this region's pool.
   *
   * An EXPLICIT opt-in, and empty by default: the batch actions claim rewards
   * and spend credits on real accounts, so membership is the user's decision
   * rather than a consequence of which sign-ins happen to exist. Empty means
   * the pool covers nothing and both buttons stay disabled.
   */
  memberAccountIds?: string[]
  /**
   * Credit safety line (issue #376): an account whose last-read balance is below
   * this value is skipped at selection time, so it is not drained to the point
   * the upstream SMSs the user. `0`/absent disables it. Never inferred from a
   * failed balance read; a daily reset lifts it on the next snapshot.
   */
  creditFloor?: number
  /**
   * Expiring-soon window (days): one-off credits expiring and personal monthly
   * allowances resetting within this many days count as at-risk and are spent
   * first in automatic pool ordering. `0` disables it; absent defaults to 3
   * (the former fixed 72 hours); capped at 365.
   */
  expiringSoonDays?: number
  /**
   * The user's hand-ordered pool order, as a list of account ids.
   *
   * SEPARATE FROM MEMBERSHIP: this is purely a display/preference of what the
   * user wants the pool to prefer, and it is independent of which accounts are
   * checked in. An id here need not be in {@link memberAccountIds} — the
   * ranking only consults this order for accounts that are actually members,
   * and ids that are not listed simply sort last. Keeping them separate lets
   * the user reorder first and check accounts in later without the ordering
   * being destroyed by an unrelated membership edit (see `poolPreferencesOf`,
   * which must always carry this list through alongside membership). Ids that
   * no longer resolve to a listed account are dropped on transmit, never
   * silently merged into membership.
   */
  orderAccountIds?: string[]
  /**
   * Whether the plugin claims the daily check-in by itself (issue #191).
   *
   * OFF by default. Claiming a daily reward is a real WRITE on the user's
   * account, and this plugin deliberately shipped without an automatic
   * check-in so it would never make that decision on someone's behalf. The
   * reasoning still holds — what changed is that the user can now make that
   * decision once and have it honoured.
   *
   * Only the CN region has a check-in, so the card hides the switch elsewhere
   * and the runner refuses to start there.
   */
  autoCheckin?: boolean
  /**
   * Whether the plugin redeems claimable streak tiers automatically (issue #286).
   *
   * OFF by default, like `autoCheckin`: a redeem is a real WRITE on the account.
   * Unlike check-in it is available in BOTH regions — the growth-streak endpoint
   * answers `code 0` in each. Only tiers the gateway marks `available` are ever
   * redeemed, so a repeat run writes nothing.
   */
  growthRedeem?: boolean
  /**
   * Whether the plugin lights up "active today" through a console ACP session
   * (issue #286). OFF by default: one short model turn is sent PER account per
   * day, which spends a little credit. Idempotent — an already-active account
   * gets no session. Available in BOTH regions; it is the only growth reward the
   * international gateway still offers.
   */
  growthActivity?: boolean
  /**
   * Whether the plugin advances domestic Buddy cat travel automatically
   * (issue #463).
   *
   * OFF by default, like the other reward switches: claiming a trip reward and
   * dispatching a new trip are real WRITES on the account. Only CN has the
   * Buddy travel module — the international gateway answers an empty data
   * object — so the card hides this switch elsewhere and the Host neither arms
   * a timer nor accepts the manual action for global.
   *
   * The first phase is only the travel state machine (claim / dispatch /
   * observe). It never adopts a Buddy, opens the energy blind box, or touches
   * a trip that is already in flight.
   */
  growthTravel?: boolean
  /**
   * Whether the plugin refreshes this region's logins EARLY while they are close
   * to expiring.
   *
   * A PEER of the switches above, not a sub-option of any of them. Renewal
   * is about keeping an account usable, which is orthogonal to claiming a reward:
   * the background pass covers every renewable pool member — consumer AND
   * enterprise — and the on-use gate covers every renewable account in the
   * region. Desktop, imported, and unclassified legacy credentials stay
   * read-only.
   * It has its own clock so it keeps running on days when every reward was
   * already settled.
   *
   * OFF means no early refresh anywhere in this region; a truly expired
   * renewable login is still refreshed on demand when next needed. Opt-OUT
   * (absent means ON): a pass with nothing due is a local read, sends no
   * request and never spends credit.
   */
  refreshCredentials?: boolean
}

/** Plugin configuration. */
export interface Config {
  /**
   * Aggregate image request budget in MiB (#387). 0/absent keeps the route's
   * pinned-high defaults. Set to a measured safe cap (e.g. 5) when a local
   * gateway refuses large image-bearing requests before offload can fire.
   */
  imageRequestBudgetMiB?: number
  /**
   * Opt in to serving the optional image/video tool guides as DSH runtime
   * skills (OFF by default).
   *
   * When on and the skills service registers the guide, the tool switches to a
   * slim description pointing at `workbuddy-draw-image` / `workbuddy-draw-video`.
   * Enable only on a host where the model can actually load runtime skills in
   * every Agent scope: scoped restrictions or a same-name shadow of the loading
   * tool cannot be observed from this plugin, so the capability is explicit and
   * owned by the operator. Off, or any registration failure, keeps the legacy
   * full description so the model still receives every rule.
   */
  runtimeSkillGuides?: boolean
  /** Explicit WorkBuddy desktop auth-file path, overriding env and platform defaults. */
  authFile?: string
  /**
   * @deprecated Legacy single-slot account selector from before the dual
   * provider split. It is attributed to whichever region the account actually
   * belongs to (resolved once at startup from the local account scan); new
   * writes go to {@link Config.accounts}.
   */
  accountId?: string
  /**
   * Per-region account selections, keyed `cn` | `global`. Each region's tab
   * writes its own slot; tokens remain outside settings.
   */
  accounts?: Partial<Record<WorkBuddyRegion, string>>
  /**
   * Per-region model state, keyed `cn` | `global`. The CN app and the
   * international WorkBuddy AI app expose different rosters, so each keeps its
   * own directory and selection and switching accounts never drops the other
   * region's picks.
   */
  regions?: Partial<Record<WorkBuddyRegion, WorkBuddyRegionState>>
  /**
   * @deprecated Legacy single-slot fields from before the region split. They
   * predate international support and are read as the CN region's state when
   * `regions.cn` is absent; new writes go to `regions`.
   */
  lastCatalog?: WorkBuddyModelInfo[]
  /** @deprecated See {@link Config.lastCatalog}. */
  enabledModelIds?: string[]
  /** @deprecated See {@link Config.lastCatalog}. */
  imageModelIds?: string[]
  /** @deprecated See {@link Config.lastCatalog}. */
  contextBudgets?: Record<string, WorkBuddyContextBudget>
  /**
   * The optional CLI route: let the locally signed-in CodeBuddy CLI do the work
   * in a separate agent instead of proxying the gateway.
   *
   * It is OFF by default and completely independent of the provider stacks, so a
   * config that never mentions it behaves exactly as before. This is a
   * client-fingerprint workaround, not an account one — see `cli-bridge/runner`.
   */
  cliBridge?: CliBridgeSettings
  /**
   * 让 DSH 内置的 `web_search` 通过本插件登录的 WorkBuddy 账号检索（opt-IN）。
   *
   * 注册成一个新的 `ctx.web` 搜索 provider（id `dsh-connect-workbuddy-search`），
   * **不改写宿主的 `searchProvider` 配置**——用户在宿主的「网页搜索与获取」
   * 设置页把搜索提供方选成「WorkBuddy（本插件登录态）」才生效。这样与任何
   * 第三方搜索插件零冲突：id 不同、patch 不碰、开关关着时连 provider 都不注册。
   *
   * 默认关闭。开启时按用户当前选中的账号检索（按 `llmProvider` 选区），
   * token 失效时走凭据库的 owner 闸门：可续期来源刷新并写回本插件 vault，
   * 桌面来源只重读桌面文件，导入来源只读报错。绝不写桌面 App 的凭据文件。
   */
  webSearch?: {
    /** 是否注册这个 provider。absent / false 都不注册。 */
    enabled?: boolean
    /** 走慢速综述路径（带引用、10–60 秒），默认 false 走约 1 秒的结构化摘要。 */
    agentic?: boolean
    /** 综述回传上限字符，0 = 不截断；默认 30000。 */
    maxContentChars?: number
  }
  /**
   * Put the WorkBuddy panel in the DSH sidebar (opt-IN, PR #188).
   *
   * OFF by default, like every other optional surface this plugin adds: the
   * panel claims a GLOBAL seat (`sidebar.panellist` row + `main` page) that
   * every bundle shares, so switching it on is a decision about the user's
   * whole sidebar rather than a preference about this card. An absent value
   * therefore reads as off, and an upgrade must never re-arrange a sidebar
   * nobody asked to change.
   *
   * The settings card is unaffected either way: this only adds a second door to
   * the same content, and the Plugins page keeps the first one.
   */
  sidebarPanel?: boolean
  /**
   * When scanned messages are perturbed with invisible characters.
   *
   * `failure` (default) learns from a successful channel-gate rescue and starts
   * later requests with the learned form; `always` starts every request with
   * the dense form for a gateway whose plain attempt is a guaranteed refusal;
   * `off` keeps only the post-failure rescue ladder.
   */
  channelPerturbation?: 'off' | 'failure' | 'always'
  /**
   * 出站身份档位（`docs/DEVICE-IDENTITY-AUDIT.md` 的 P1）。
   *
   * `balanced`（默认）让每一条出站请求说同一种话：`X-Product` / `X-IDE-Name` /
   * `X-IDE-Type` 同值 `WorkBuddy`，加 `X-Agent-Purpose`、`X-CodeBuddy-Request`、
   * `Accept-Language`、`X-Root-Request-ID`，以及按账号派生的一对
   * `X-Machine-ID` / `X-Session-ID`；billing 域补齐 UA / Origin / Referer。
   *
   * `conservative` 逐字节还原 5.16.0：**连 `X-Product: SaaS` 这个改名前的值也还原**，
   * 因为"回退了但没完全回退"会造出第三个从未上线过的形状，排查时最误导人。
   *
   * 为什么默认已经是 `balanced`：P0.5 的对照实验（2026-10-31）证实这组头有效。
   * 留这一档不是为了默认值，是为了让"某台机器上某个账号忽然不行了"能先换档排除，
   * 而不必先回滚一个版本。
   */
  wireProfile?: 'conservative' | 'balanced'
  /**
   * Global `/v3/config` catalog strategy (issue #528). `desktop` (default)
   * uses the installed WorkBuddy AI 5.13.x UA and its strict `agents[cli].models`
   * roster, de-duplicated by display name, with the CLI document as a settled-
   * price overlay. `legacy` restores the older two-channel merge for rollback.
   */
  globalCatalogMode?: 'desktop' | 'legacy'
  /**
   * How often the card refreshes its account table, in milliseconds.
   *
   * One of 60000 / 300000 / 600000 / 1800000 / 3600000; absent reads as 5
   * minutes. This is the setting that decides the plugin's upstream request
   * volume (one credits read plus one check-in read per pooled account, per
   * refresh), and the composer account panel follows it.
   */
  pollIntervalMs?: number
  /**
   * Delay before the FIRST run of the non-urgent background jobs (issue #623).
   *
   * One global value because the startup burst spans both regions and every task
   * family: auto check-in, growth redeem/activity, Buddy travel, credential
   * renewal and the scheduled price refresh. Each task/region also gets a
   * deterministic three-second slot and additive random jitter in
   * `src/startup-stagger.ts`, so the first arms do not all land together.
   *
   * Only the first arm is gated. A manual button, a request path and a switch the
   * user flips later are untouched; `0` restores the old immediate start. The day
   * key is still computed when the tick EXECUTES, never when it is armed, so a
   * delayed check-in cannot claim yesterday's reward.
   */
  startupDelaySec?: number
  /**
   * SDK 功能的**总开关**（默认开）。
   *
   * 关掉之后：不发现 SDK 目录、不起取 token 的子进程、不后台预热——真实值档因此
   * 永远取不到 token。这是"我根本不想让这个插件碰桌面端的原生模块"的那条退路：
   * 在此之前这项能力是无条件启动的，一个只想用虚拟值档的人也照样每 10 分钟付一次
   * 子进程与一次风控取数。
   *
   * 与「取不到真实设备时退回虚拟值」不是一回事：那个管**取不到时怎么办**（落在设备
   * 设置文件里），这个管**要不要去取**。两者都关时真实值档零设备头；总开关关而回退
   * 开时，退到虚拟值。
   *
   * 关掉不影响虚拟值档：派生值全靠本机盐，与 SDK 无关。
   */
  deviceSdkEnabled?: boolean
  /**
   * 外部设备 token（`docs/DEVICE-IDENTITY-AUDIT.md` 的 P2）。
   *
   * 只收**文件**，不收内联字符串：token 是分钟级过期的，写在配置里的值十分钟后
   * 就是死值，只能靠人改配置——那条路只在一次性排障里成立。文件可以由 A 自己的
   * `.turing_token_cache.json`、一个 cron 或任何脚本刷新，插件按 `ttlMs` 重读。
   *
   * 文件支持两种形状：裸 token，或 A 的 `{"token":"v3:…","ts":…}` 信封。上限
   * 4 KB（A 实测 1210 字符，B 的 1 KB 上限会把它误杀成"没配"）。
   *
   * 读不到时**不发送该头**并记一条 warn，绝不回退成临时造一个 token。只在
   * `wireProfile: 'balanced'` 下生效——`conservative` 的契约是逐字节等于 5.16.0。
   */
  deviceToken?: {
    /**
     * token 文件的绝对路径（支持 `~`）。空 = 不启用。
     *
     * 指向 A 的缓存文件即可直接复用它的设备身份，不需要额外脚本。
     */
    file?: string
    /** 重读周期，默认 5 分钟。token 本身约 10 分钟过期。 */
    ttlMs?: number
  }
  /**
   * Adopt the official client's usage-page identity on chat requests (issue #132).
   *
   * 2026-10-31（P1）：`X-IDE-*` 从这里搬到了 {@link Config.wireProfile} 的
   * `balanced` 档（它属于"客户端是谁"，而那一层现在整体统一）。这条开关**现在
   * 只管 id 的格式**：把会话身份三连换成官方客户端用的 32 位十六进制 UUIDv7，并
   * 补一个镜像消息 id 的 `X-Request-ID`。Off by default：它是 reporter 测的、
   * 本插件未复现的显示对齐，不该成为某个账号开始失败的理由。
   */
  usageIdentity?: boolean
  /**
   * 会话 id 稳定化 A/B 开关，默认关；详见配置项 description 与 upstream.ts。
   * 开启后只固定 X-Conversation-ID，其余三件套仍每请求现生成。
   */
  stableConversationId?: boolean
  /**
   * Route B (opt-in): derive the upstream `X-Conversation-ID` from the HOST
   * session id instead of the request prefix. The session id travels from the
   * host through pi-ai to the loopback shim as session-affinity HEADERS, and the
   * shim/upstream turn it into a domain-separated digest — the real session id
   * never leaves the process. OFF by default; independent of route A. See
   * `docs/ROUTE-B-SESSION-ID.md`. No upstream mechanism is asserted.
   */
  sessionConversationId?: boolean
  /**
   * Move the harness's injected context above the real prompt (issue #132).
   *
   * The WorkBuddy usage page records the last `user` message as the request
   * text, and DSH appends its runtime context after the user's prompt — so the
   * usage column shows the injected block instead of what the user typed. The
   * reorder is order-only and matches only the harness's own injected prefixes.
   *
   * Off by default: it changes the message order the upstream counts, so it is
   * an explicit opt-in rather than a silent change on upgrade.
   */
  keepPromptLast?: boolean
  /**
   * Extra literal prefixes (issue #133) treated like the harness's injected
   * context markers when `keepPromptLast` is on, for injected blocks a
   * companion plugin produces that the built-in list does not recognize. Each
   * entry is matched literally at the start of a trailing `user` message.
   */
  extraInjectedPrefixes?: string[]
  /**
   * Drop foreign thinking blocks pi-ai would publish as prose (issue #147).
   *
   * When a session moves between providers, `dsh-llm-pi-ai` rebuilds the other
   * provider's assistant turns with `api: 'dsh-foreign'`, and pi-ai's
   * `isSameModel` then fails — so up to pi-ai 1.2 it did not DROP their
   * `thinking` blocks, it rewrote each one to plain `text`. The other model's
   * working notes therefore arrived as this turn's answer, and the model copied
   * that shape on every later turn. (pi-ai 1.3 discards such a block instead,
   * which is the same outcome this switch produces — see the note on
   * `dropForeignThinking` in `adapter.ts` for why the repair still runs
   * unconditionally.)
   *
   * On, those blocks are removed from the request instead: they carry no
   * `thinkingSignature` (the host builds them without one), so they could never
   * be replayed as reasoning anyway — their only possible contribution to the
   * wire was the prose they turned into. Text blocks and tool calls are
   * untouched, and so is every message's identity.
   *
   * OFF by default: it changes bytes the upstream counts, so it is an explicit
   * opt-in on the same rule as {@link Config.usageIdentity}.
   */
  dropForeignThinking?: boolean
  /**
   * Strip every historical thinking block from the request (issue #213).
   *
   * A reasoning REDACTION rather than a repair: the channel gate scans the text
   * we send, and past reasoning rides along as `reasoning_content` whenever a
   * block carries a signature. Costs the model its own earlier reasoning, so it
   * is off unless the user says otherwise.
   */
  dropAllThinking?: boolean
  /**
   * Move the host's session-title request onto the hidden lightweight model
   * (issues #132/#133). Off by default: it is a real upstream request either
   * way, and the rewrite changes which bucket it is billed against.
   */
  sessionTitle?: {
    /**
     * Whether title requests are re-pointed at {@link sessionTitle.model}.
     * The host still fires the request exactly once per new session; the
     * reporter measured the lightweight model at 0 credits for these calls
     * (request volume still counts, and the evidence is reporter-level, not
     * reproduced by this plugin).
     */
    enabled?: boolean
    /**
     * Target model for the rewritten title request. Defaults to `wb-lite`,
     * the hidden model the reporter measured; configurable in case the id
     * changes or a region exposes a different one.
     */
    model?: string
  }
  /**
   * 被网关渠道校验拦截（`channel_reject` / 11128）之后自动再发一次「继续」，
   * 可选、有上限。默认关闭。
   *
   * 这条失败**不换号也不重试**（`isFailoverWorthy` 刻意把它排除在外：网关匹配的
   * 是消息开头，换账号只会每个账号白烧一次请求），所以这一轮就此结束，用户看到的
   * 是「本轮运行失败400: … 被网关的渠道校验拦截 …」。固定指纹由 `prepareChatBody`
   * 的按句改词处理；这条开关只是**最后兜底**：只有被拒内容刚好随轮次变化的窄情况
   * 才可能靠新回合碰过去。固定 system 指纹每轮相同，重发也救不了（#163 实测）。
   *
   * 默认关闭的理由与 {@link Config.usageIdentity} 相同：它会在用户没有发消息的
   * 情况下花掉真实请求，属于必须显式授权的开销。上限默认 1 次：1 次救不了，3 次也
   * 救不了，旧默认 3 只会把同一个 400 付三遍。
   */
  channelRejectContinue?: {
    /**
     * 是否启用自动续发。只有显式 `true` 才算开启。
     */
    enabled?: boolean
    /**
     * 连续自动续发的次数上限（默认 1，夹在 1..10）。
     *
     * 「连续」是关键：一次成功回合、或者用户自己发了一条消息，计数立刻清零。
     * 所以上限拦的是「一直过不去就一直试」，而不是这个会话一生的总次数。
     */
    maxConsecutive?: number
    /**
     * 续发时发送的文本，默认「继续」。
     */
    text?: string
  }
  /**
   * 部署方为插件自身路由声明的可信 authority（issue #261）。默认空，见下方
   * schema 的说明：反代后面 DSH 绑回环、Host 是公网地址，插件的 Host/Origin
   * 闸门会全部 403；加一条白名单让宿主与插件对同一个 Host 的判定一致。
   * 元素是裸 `host[:port]`，在挂载时逐条校验；请求时读取，改动无需重载。
   */
  trustedHosts?: string[]
}

const modelConfig = z.object({
  id: z.string().required(),
  name: z.string().required(),
  contextWindow: z.number().step(1).min(1),
  maxTokens: z.number().step(1).min(1),
  paidFallbackId: z.string().required(false),
})

/**
 * One region's account-pool PREFERENCES.
 *
 * Only user choices live here. The pool's MEASURED facts (probe outcomes,
 * cooldowns, the account currently billed) are deliberately NOT part of this
 * schema — see `src/account-pool-store.ts`. The card saves preferences with a
 * draft-and-discard write, so storing measurements in the same slot would let
 * one "Save" press overwrite results the timer had just written.
 */
const poolConfig = z.object({
  enabled: z.boolean().default(false).description('Whether this region\'s account pool is active (opt-in). While on, an eligible failed chat request is retried against the other usable pool members before the error is reported.'),
  cascadeGuard: z.boolean().default(true).description('CN pool: pause this model across sessions after a confirmed 6004 instead of replaying the request.'),
  autoWaitForReset: z.boolean().default(false).description('CN cascade guard: wait up to 5 hours and retry once (opt-in).'),
  targetModelId: z.string().default('').description('Model id to test; empty means pick a zero-multiplier model from this region\'s catalog'),
  /**
   * Sizing of the test probe, as a token count the user picks from a fixed set.
   *
   * A closed set rather than a free number: each step is a meaningful position
   * relative to the measured 20k~30k threshold, and an arbitrary value would
   * invite a size that is neither safely under nor clearly over it. `0` (and any
   * unknown value) falls back to the measured default, so a profile written by
   * an older build — and one hand-edited to something odd — behaves identically.
   */
  probeInputTokens: z.number().step(1).default(0).description('Input tokens each test probe sends: 10000 / 20000 / 30000 / 50000 / 100000. Bigger probes catch a rate limit real conversations would hit, but cost more credit per test and may mark an account unusable for large requests only. 0 uses the measured default (25000)'),
  memberAccountIds: z.array(z.string()).default([]).description('Account ids checked into this pool (opt-in; empty means the pool covers nothing)'),
  /**
   * Credit safety line (issue #376). A member whose LAST READ balance is below
   * this value is skipped when picking an account, so it is not drained to the
   * point the upstream sends the user an SMS. `0` (the default) disables it.
   * Never guessed from a failed balance read; a daily reset (balance rises above
   * the line) lifts the exclusion on the next snapshot with no local bookkeeping.
   */
  creditFloor: z.number().min(0).default(0).description('Credit safety line: skip accounts whose last-read balance is below this value (0 disables). Applied at selection time only; never writes credential or probe state.'),
  /**
   * Expiring-soon window (days). `0` disables the at-risk preference; default
   * `3` is the former fixed 72 hours. Capped at 365 so a hand-edited profile
   * cannot widen the window into "everything is always at-risk".
   */
  expiringSoonDays: z.number().min(0).max(365).default(3).description('Expiring-soon window in days: one-off credits expiring and personal monthly allowances resetting within this window count as at-risk and are spent first in automatic pool ordering. 0 disables it (default 3 = 72 hours).'),
  /**
   * Whether the plugin claims the daily check-in by itself (opt-IN, default off).
   *
   * OFF BY DEFAULT, and that is the whole design (issue #191). Claiming a daily
   * reward is a real WRITE on the user's account, and this plugin shipped with no
   * automatic check-in precisely so it would never make that decision for
   * someone. The reasoning still holds — what changed is that the user can now
   * make the decision once and have it honoured.
   *
   * The alternative was worse than it looks: a missed day resets the streak to
   * zero (the reporter was at 32), and the claim costs no credits and is
   * idempotent upstream. So the trade is "one switch" against "a 32-day streak
   * lost to a weekend".
   *
   * Only the CN region has a check-in; the switch is hidden elsewhere and the
   * runner refuses to start there, so a hand-edited profile cannot make the
   * background path spend a request per account per day learning a refusal.
   */
  autoCheckin: z.boolean().default(false).description('Claim the daily check-in automatically for the accounts checked into this pool (opt-in). Idempotent: an account already checked in today is reported, never re-claimed. Only the CN region has a daily check-in.'),
  growthRedeem: z.boolean().default(false).description('Redeem claimable streak-growth tiers automatically (opt-in, both regions). Only tiers the gateway marks available are written; a locked tier is skipped. Idempotent across repeat runs.'),
  growthActivity: z.boolean().default(false).description('Light up "active today" via one console ACP session per account per day (opt-in, both regions). Spends a small amount of credit. Idempotent: an already-active account sends no session.'),
  growthTravel: z.boolean().default(false).description('Claim finished Buddy trips and dispatch idle Buddies again automatically (opt-in, CN only). Checked every 30 minutes. Never writes while a trip is traveling, never dispatches after a failed claim, and never bypasses the server daily quota. A Buddy not adopted yet is skipped.'),
  /**
   * Whether the plugin performs EARLY renewal of this region's credentials that
   * are close to expiry (opt-out, default on).
   *
   * A PEER OF THE THREE SWITCHES ABOVE, and the reason is the target set. The
   * three above all talk to the reward APIs, which a consumer account has and an
   * enterprise account does not (`enterprise` in `auth.ts` exists precisely to
   * say "no consumer check-in"). Renewal is about keeping a credential usable,
   * which every account needs — an enterprise account can serve a request and
   * its access token expires the same way. Hanging renewal off check-in would
   * have inherited that filter and left enterprise members to expire silently.
   *
   * WHAT THE SWITCH GATES. It is not just the background pass: the same
   * early-refresh window (`min(5 days, lifetime x 25%)`) is consulted by
   * `credentialForUse` / `resolve` on every hand-out. Turning the switch off
   * must therefore stop early renewal on EVERY path for this region — the
   * background pass, chat, credit reads, probes, check-in and growth batches
   * alike. The timer checks pool members; the store gate covers every account in
   * the region, including a manually selected non-pool account. A still-valid
   * token inside the window is used unchanged; once it is actually expired, the
   * next use still refreshes a renewable token on demand (that is recovery,
   * not early renewal). Desktop and imported owners are never refreshed.
   *
   * WHY IT NEEDS ITS OWN CLOCK. `credentialForUse` only runs when something else
   * already needed a credential, so without a wake-up source the plugin refreshes
   * a token only in the last moments before it dies — which is how a healthy
   * account became permanently `credential-rejected` after a single upstream
   * hiccup or after another client rotated its refresh token first.
   *
   * ON BY DEFAULT, a deliberate departure from the opt-in switches above.
   * The difference is what it spends: a pass where no credential is within its
   * margin is a local read, sends no upstream request, never spends credit, and
   * never changes which account serves a request.
   */
  refreshCredentials: z.boolean().default(true).description('Refresh plugin-owned logins early while they are close to expiry — within 5 days or a quarter of their lifetime, whichever comes first — whenever they are used; the background pass checks renewable pool members (opt-out). Desktop, imported, and unclassified legacy credentials are read-only and never refreshed. When off, no early refresh happens; an expired plugin-owned login is refreshed on demand the next time it is needed.'),
  orderAccountIds: z.array(z.string()).default([]).description('The user\'s hand-ordered pool order, as account ids. Independent of membership: an id need not be checked in (it only takes effect once the account is a member), and ids not listed sort last. Separate from memberAccountIds so reordering never conflicts with, or is destroyed by, a membership edit.'),
})

const regionStateConfig = z.object({
  enabled: z.boolean().default(true).description('Whether this region\'s provider is offered to DSH (opt-out; false withdraws it entirely)'),
  /**
   * Whether this region's credit line shows at the DSH sidebar foot.
   *
   * Per-REGION rather than one global switch, because the two sides are
   * independent providers the user may hold only one account on: a CN-only user
   * has nothing to read from the international line and vice versa, and a
   * single shared switch would force them to either show a permanently empty
   * row or lose the one that works.
   *
   * ON by default (opt-out). The configuration page is not reachable in every
   * host — a composition can omit the Settings shell, and even where it exists
   * the user has to know the page is there — so a feature that is off until
   * discovered would be off forever for those users. The line carries its own
   * `×` in the sidebar, which is reachable exactly where the feature renders.
   */
  showCreditsInMainUi: z.boolean().default(true).description('Show this region\'s remaining credits at the DSH sidebar foot (opt-out; the line carries its own hide button)'),
  /**
   * Restore the host's original composer appearance for this region (issue
   * #577). The enhanced composer is still the default, so an existing profile
   * keeps every credit/account/model decoration it already has. Turning this on
   * hides only the plugin's three composer decorations; it does not change the
   * provider, the account pool, the sidebar, or the per-reply credit footer.
   */
  compactComposer: z.boolean().default(false).description('Use the original compact composer for this region: hide the WorkBuddy credit pill, the session-account model-menu row, and WorkBuddy model-label badges. Model routing, the account pool, the sidebar, and reply-footer credits are unchanged.'),
  autoPaidFallback: z.boolean().default(false).description('When a free model returns 6004 before any output, retry once on the official ModelRateLimitCap paid counterpart with the same account. Off by default; the retry can consume credits.'),
  autoReviewAccountId: z.string().default('').description('Optional WorkBuddy account id used only for DSH auto-review requests. Empty follows the normal session/global account route; a dedicated account is never replaced by pool failover.'),
  /**
   * Whether this region re-reads the upstream PRICES on a timer (opt-OUT).
   *
   * ON BY DEFAULT, and unlike every other background feature in this file that
   * is the right default: this one sends a read-only GET that spends no credits,
   * and its entire value is that it acts before the user notices a stale number.
   * A user who never opens the card is exactly the one whose multipliers would
   * otherwise stay frozen at whatever the last full refresh saw.
   *
   * WHY A STALE MULTIPLIER MATTERS is not cosmetic: the account pool picks its
   * test target with `creditMultiplier === 0` (`src/account-pool.ts`), so a model
   * that stopped being free is still treated as free and gets probed with real
   * credits.
   *
   * It refreshes ONLY prices and promotions — never availability. See
   * `withLiveMultipliers` for why that separation is load-bearing.
   */
  autoRefreshMultipliers: z.boolean().default(true).description("Re-read this region's model credit multipliers and promotion badges every few hours (opt-out). Read-only and free — it sends no chat request — and it never adds or removes a model, so the model list and your selection stay exactly as saved. Its first pass also runs shortly after startup, staggered by startupDelaySec."),
  /**
   * How often that refresh runs, in HOURS, from a closed set.
   *
   * A closed set for the same reason as `pollIntervalMs`: this value decides
   * upstream request volume, so the offered set IS the validation and the card's
   * dropdown offers exactly these values. A hand-edited `0` would turn a
   * background convenience into a poll.
   */
  multiplierRefreshHours: z.union([
    z.const(1),
    z.const(3),
    z.const(6),
    z.const(12),
    z.const(24),
  ])
    .default(6)
    .description('How often the automatic price refresh runs: 1, 3, 6 (default), 12 or 24 hours. It also runs once shortly after the harness starts, delayed and staggered by startupDelaySec. Ignored while autoRefreshMultipliers is off.'),
  /**
   * Whether the composer pill carries its "· N 新模型" segment (opt-IN, default
   * off).
   *
   * WHY OFF BY DEFAULT. "New" here means *first seen by this machine*, not *new
   * upstream* — the plugin cannot observe when the upstream listed a model, only
   * when its own roster history first recorded the id. On a fresh install every
   * id is first-seen, so the very first refresh announces the entire roster as
   * new: a number that is true by construction, says nothing about the upstream,
   * and reads as a defect.
   *
   * It is a genuinely useful signal ONCE history exists, and it WAS already on,
   * so the people who want it would lose it to a silent change. Hence opt-in
   * rather than removal: the segment is worth having, it is just not worth
   * showing to someone who never asked for it. The same switch governs the "新"
   * mark on individual picker rows — both read one snapshot (see
   * `WorkBuddyModelLabel`), so the two surfaces cannot disagree.
   */
  showNewModelsInMainUi: z.boolean().default(false).description(
    'Show the "· N 新模型" segment (and the per-row "新" mark) in the composer. '
    + '"New" means first seen BY THIS MACHINE, not newly listed upstream — on a fresh '
    + 'install that is the whole roster. Off by default.',
  ),
  /**
   * Opt-IN, absent/false writes no ledger file. See `WorkBuddyRegionState.creditLedger`.
   */
  creditLedger: z.boolean().default(false).description(
    'Record a local daily credit snapshot for this region (opt-in, off by default). '
    + 'Read-only statistics; no nickname, uid, token or upstream response is stored. '
    + 'A one-way hashed account id (24 hex chars, the same id used for credential files) '
    + 'is used ONLY in the local file name to keep accounts separate — never in the file. '
    + 'Kept for at most 60 days in '
    + '$DSH_HOME/.workbuddy-ledger.<region>.<hashed-account-id>.json.',
  ),
  creditPosition: z.union([z.const('composer'), z.const('stats')]).default('composer').description('Where the credit readout sits: "composer" = the composer tool row (default), "stats" = the ambient row below the composer card, next to the shell\'s own token pills. Choose "stats" if another plugin occupies the composer row.'),
  lastCatalog: z.array(modelConfig).default([]),
  enabledModelIds: z.array(z.string()).default([]),
  imageModelIds: z.array(z.string()).default([]),
  /**
   * Which text-to-image model this region uses, as picked in the card (issue #241).
   *
   * An EMPTY string means "no choice": the tool takes the group's first model,
   * which is whatever the upstream catalog lists first (`hunyuan-image-alpha` in
   * the CN region as of 2026-11-12). Set it to `hunyuan-image-v3.0` for output
   * with no watermark.
   *
   * Why a free string and not an enum: the watermark-free model is NOT in the
   * `/v3/config` catalog — it is the official CLI's own hard-coded fallback — so
   * an enum would have to hard-code a vendor id list that can change without
   * this plugin being released. The tool validates it against the choices it can
   * actually offer (`imageModelChoices`) and falls back silently when the id is
   * stale, exactly like `preferredVideoModels`.
   */
  preferredImageModel: z.string().default('').description(
    'Text-to-image model for this region, picked in the card. Empty = the catalog\'s first model. '
    + 'Set "hunyuan-image-v3.0" for watermark-free output (CN region only; ~11.1 credits/image '
    + 'instead of ~6, and a smaller size limit).',
  ),
  /**
   * Alternative CN gateway host (issue #220); see the interface field of the
   * same name. Empty = the built-in gateway.
   *
   * A plain string rather than a `union` of the allowed hosts on purpose: the
   * allowlist lives in `src/cn-gateway.ts` and is enforced there with an
   * explicit reason the card can word ("not a known CN host" vs "not https").
   * Encoding it in the schema too would produce a validation error the settings
   * layer reports as a generic schema failure, and the user would be told their
   * value is invalid without being told which rule it broke.
   */
  cnBase: z.string().default('').description(
    'Alternative CN gateway host for networks that filter copilot.tencent.com by TLS SNI (issue #220). '
    + 'Must be an https URL on one of the CN brands: copilot.tencent.com, wb.tencentbuddy.com, '
    + 'www.workbuddy.cn, www.codebuddy.cn (any subdomain of those registrable domains). '
    + 'Empty keeps the built-in gateway. Chat, billing, catalog and check-in all follow it; '
    + 'Origin/Referer keep naming the CN web app. CONNECTION-LAYER failures only — set it after '
    + 'a filter, not to change your account or region.',
  ),
  /**
   * Whether the model may call the image-generation tool (opt-IN, default off).
   *
   * Per-REGION like the credit switches, and it now means the same thing on both
   * tabs: each region's catalog carries its own `text-to-image` model (CN
   * `hunyuan-image-alpha`, international `hy-image-3.5`; measured 2026-10-25,
   * see `docs/IMAGE_GEN.md`). Whichever region is switched on AND opted in owns
   * the tool; CN wins when both qualify (see `imageToolRegionOf`).
   *
   * Every other spending path in this plugin requires a human action: a chat
   * request is one the user sent, and the per-model "test" button is one the
   * user clicked. `workbuddy_draw_image` is the first capability where the
   * MODEL decides to spend — it calls the tool on its own, at about 5.71 credits
   * an image on CN and 0.03 on the international gateway (measured, not a price
   * list: the media catalog carries no cost, so the tool reports the
   * `usage.credit` the upstream actually settles), and there is no per-call
   * approval seam in the host to ask the user first (`needsApproval` /
   * `toolApproval` do not exist; verified against the shipped `app.asar`).
   *
   * So it is opt-in, the same way the account pool's credit-based rotation is
   * opt-in (3.0.0's reasoning): a feature that can move money on its own must be
   * one the user switched on, not one that arrives with an upgrade. Off also
   * means that region contributes nothing, and with no opted-in region at all
   * the tool is not REGISTERED, so the model never sees it and cannot attempt a
   * call that would be refused.
   */
  imageToolEnabled: z.boolean().default(false).description('Let the model call workbuddy_draw_image on its own (opt-in; an image costs ~5.71 credits on the CN gateway and ~0.03 on the international one, and there is no per-call approval). Off by default, and off means no region registers the tool at all.'),
  /**
   * Whether the model may call the video-generation tool (opt-IN, default off).
   * Per-REGION like `imageToolEnabled`, gated the same way: the region must be
   * switched on AND the user must opt in. CN wins when both qualify. A video
   * costs real credits per generation and the task runs tens of seconds to
   * minutes, so no per-call approval exists in the host — hence opt-in.
   */
  videoToolEnabled: z.boolean().default(false).description('Let the model call workbuddy_draw_video on its own (opt-in; a video is an async task that costs WorkBuddy credits and runs tens of seconds to minutes). Off by default, and off means no region registers the tool at all.'),
  /**
   * The video model pinned for one tag (`text-to-video` / `image-to-video`),
   * as a model id from THIS region's catalog.
   *
   * Written by the card's per-mode picker. The tool reads it only when the call
   * itself did not name a model, and falls back to the group's first model when
   * the pinned id is no longer in this region's directory — see
   * `preferredVideoModel` in `src/video-tool.ts`.
   */
  preferredVideoModels: z.dict(z.string()).default({}).description('Video model pinned per tag ("text-to-video"/"image-to-video"), as a model id from this region catalog. Used only when a tool call names no model.'),
  /**
   * Per-model override of whether thinking `off` is offered, keyed by model id
   * (issue #34). An ABSENT key means "use the built-in rule" — the upstream's
   * `canDisableThinking` declaration minus the ids known to refuse `off` (see
   * `src/off-thinking.ts`).
   *
   * Seeded from {@link defaultOffModelIds} on first read so the checkbox is
   * ticked correctly without the user having to save.
   */
  offModelIds: z.array(z.string()).default([]).description('Model ids whose "off" thinking level is offered; seeded from the built-in rule when first read.'),
  /**
   * Whether a human has edited the image boxes (issue #168). `false` lets the
   * vendor-verified table fill ids the saved array does not mention; `true`
   * makes `imageModelIds` the whole answer, so an explicit untick sticks.
   */
  imageSelectionExplicit: z.boolean().default(false),
  contextBudgets: z.dict(z.number().step(1).min(1)).default({}),
  /**
   * The thinking tier each model runs on when a caller names none (issue #179).
   *
   * Keyed by model id because the tier VOCABULARY is per model, not per route:
   * the live CN roster carries `low/high/max` (deepseek, glm-5.3), `high/xhigh`
   * (glm-5.2, deepseek-v4-pro), `low/medium/high` (step-5-preview) and five
   * tiers on `space-bunny` / `minimax-m3.1-flash`. A single route-wide default —
   * the `WORKBUDDY_DEFAULT_EFFORT` constant this replaces — therefore cannot be
   * right for more than a subset of the roster, and naming a tier a model does
   * not have is a hard `UNSUPPORTED_REASONING_EFFORT` (issue #90).
   *
   * An ABSENT key means "follow this model's own upstream `defaultEffort`",
   * which the great majority of the live catalog declares (measured 2026-10-30:
   * `high` on thirteen of fifteen, `max` on the two five-tier ones) — and where
   * the upstream declares none, "follow this model's own MIDDLE tier", never its
   * weakest one (qoder 518ecbb's rule; see `src/default-effort.ts`). That is NOT
   * the same as "no opinion": the adapter must still pin SOMETHING for the request
   * paths that name no tier, and issue #83 is the record of what happens when
   * that is left to pi-ai's level map — it filled in `off`, the upstream answers
   * 400 / 11133, and `/compact` failed.
   *
   * `off` is deliberately absent from this field's vocabulary: whether a model
   * offers `off` is `offModelIds`' decision (issue #34), and letting both own it
   * would give one question two answers that can disagree.
   */
  defaultThinkingEfforts: z.dict(z.string()).default({}),
  pool: poolConfig.default({}),
})

const accountSelectionConfig = z.object({
  cn: z.string().description('Selected domestic (CN) account id (never a token)'),
  global: z.string().description('Selected international account id (never a token)'),
})

/**
 * Mark a schema's field as volatile on the DSH lines that support it.
 *
 * `volatile()` exists from schemastery 3.18.3 (the DSH 0.1.7 line, which is the
 * only line whose settings write gate reads the marker). Older pinning (3.18.2,
 * the 0.1.5 line) has no such method, and the schema must stay byte-identical to
 * the unmarked original there: hand-writing `meta.volatile = true` would bypass
 * schemastery's own validateVolatileSchema checks and produce a schema no 0.1.5
 * consumer understands — so on that line this degrades to an identity no-op.
 *
 * Exported so BOTH arms are testable on any machine. The capability is decided
 * by whichever schemastery the dependency tree resolves, so without a seam the
 * no-op arm would silently stop being exercised the moment the pinned version
 * moved up — which is exactly how the volatile-path defect below went unseen.
 */
export function asVolatile<T>(schema: z<T>): z<T> {
  if (typeof (schema as unknown as { volatile?: () => z<T> }).volatile === 'function') {
    return (schema as unknown as { volatile: () => z<T> }).volatile()
  }
  return schema
}

function unwrapVolatile<T>(value: T): T {
  if (value !== null && typeof value === 'object' && 'get' in (value as object) && typeof (value as any).get === 'function') {
    return (value as any).get()
  }
  return value
}

/**
 * Deep copy of a config value with every `{get(): T}` live reference replaced
 * by the value it resolves to.
 *
 * {@link unwrapVolatile} only peels the ONE level a caller reads, which is all
 * the ordinary read paths need. Handing a config object to a settings service
 * is different: the service validates and `structuredClone`s the WHOLE object,
 * so a reference surviving anywhere inside it fails schema validation with a
 * message that names the field but not the cause —
 * `$.authFile expected string but got [object Object]`.
 *
 * That is exactly what happened on the 0.1.5 line once volatile marking became
 * active: `installSection` received the raw config, whose volatile fields were
 * live references, and every field it validated threw. The namespace never
 * registered, so the card's settings silently disappeared.
 *
 * The implementation now lives in the node-free host<->client bridge, because
 * the browser half needs the SAME unwrap before it spreads a resolved field —
 * spreading a live reference is `{get: <function>}`, which drops every sibling
 * region. It is imported and re-exported from here so the Host entry keeps
 * exposing it as part of its public API.
 */

const cliBridgeConfig = z.object({
  enabled: z.boolean().default(false).description(
    'Mount the optional CodeBuddy CLI route (tool codebuddy_ask + /codebuddy). Off by default; '
    + 'the provider stacks are unaffected either way.',
  ),
  binary: z.string().default('').description(
    'Absolute path to the CodeBuddy CLI JS entry (the package\'s bin/codebuddy, not its .cmd shim). '
    + 'Empty means auto-detect in the usual global npm/pnpm/yarn/volta/nvm/fnm locations. '
    + 'There is deliberately no fallback to whatever "codebuddy" is on PATH.',
  ),
  model: z.string().default('').description(
    'Model id passed as --model. Empty means the CLI\'s own configured default.',
  ),
  permissionMode: z.string().default('dontAsk').description(
    'Permission mode passed as --permission-mode: dontAsk (default: read tools allowed, writes refused, never blocks), '
    + 'plan / default / auto, acceptEdits (may edit files), or bypassPermissions (allows everything).',
  ),
  effort: z.string().default('').description(
    'Reasoning effort passed as --effort: minimal, low, medium, high, xhigh or max. Empty means unset.',
  ),
  maxTurns: z.number().step(1).min(1).default(10).description(
    'Agent turn budget for one bridged call. Clamped to 100.',
  ),
  timeoutSecs: z.number().step(1).min(1).default(900).description(
    'Wall-clock budget for one bridged call, in seconds. Clamped to 1800.',
  ),
  regionOrder: z.string().default('cn,global').description(
    'Credential region preference for the CLI, comma separated. Domestic tokens are accepted by '
    + 'copilot.tencent.com; global tokens are refused there with 401.',
  ),
  workingDir: z.string().default('').description(
    'Default working directory for a bridged call when the caller names none. Must exist and be a directory. '
    + 'Empty means a call has to name one (or come from a session that has one).',
  ),
  allowedDirs: z.string().default('').description(
    'Extra roots a bridged call may be pointed at, comma separated absolute paths. A call can always run '
    + 'inside its own session workspace; anything else has to be listed here. Empty means only the session workspace.',
  ),
  appendSystemPrompt: z.string().default('').description(
    'Extra system prompt appended to every bridged call. Passed as --append-system-prompt, never through a shell.',
  ),
  allowUnattended: z.boolean().default(false).description(
    'Allow a bridged call with no directory at all to run in a throwaway temp directory. '
    + 'Off by default: an agent that can edit files should not be aimed at a directory nobody chose.',
  ),
  maxReplyChars: z.number().step(1).min(1).default(60_000).description(
    'Reply length cap handed back to the model, in characters. Clamped to 400000.',
  ),
  injectResult: z.boolean().default(true).description(
    'Hand a successful /codebuddy result to the session model so the conversation knows about it. '
    + 'That wake-up costs a real DSH turn; set false to keep results purely local.',
  ),
  sessionContinuity: z.string().default('auto').description(
    'Whether a second /codebuddy (or codebuddy_ask) in the same session continues the previous CodeBuddy '
    + 'conversation: auto (default) resumes it via --session-id, off starts a fresh one every time. '
    + 'An explicit session_id argument always wins over this setting.',
  ),
  maxTurnsPerSessionHour: z.number().step(1).min(0).default(6).description(
    'Bridged calls allowed per hour in one session. 0 disables the limit.',
  ),
  maxTurnsPerHour: z.number().step(1).min(0).default(20).description(
    'Bridged calls allowed per hour across the whole process. 0 disables the limit.',
  ),
})

export const Config: z<Config> = z.object({
  // #387: tighter aggregate image-byte budget (MiB) for environments behind a
  // smaller per-request gateway cap (e.g. a local billion-context 8 MiB gate).
  // 0 (default) keeps the route's deliberately-pinned-high budgets byte-identical.
  // Volatile so retuning it needs no plugin reload; adapter profiles rebuild on
  // the next catalog invalidate (a settings save refreshes the catalog).
  imageRequestBudgetMiB: asVolatile(
    z.number().step(1).min(0).default(0).description('Aggregate image request budget in MiB, 0 = no override. Set to a measured safe cap (e.g. 5) when a local gateway refuses large image-bearing requests before IMAGE_OFFLOAD_REQUIRED can fire.'),
  ) as unknown as z<number>,
  runtimeSkillGuides: asVolatile(
    z.boolean().default(false).description('Use DSH runtime skills to carry the full guides of workbuddy_draw_image and workbuddy_draw_video (opt-in, OFF by default). When on and skills registration succeeds, the tools send slim descriptions pointing at the runtime skill; enable only when the model has the skill loading tool available in every Agent scope. Off or registration failure keeps the legacy full descriptions.'),
  ) as unknown as z<boolean>,
  authFile: asVolatile(z.string().description('WorkBuddy desktop auth file (defaults to the app\'s own location)')),
  accountId: z.string().description('Deprecated: pre-split account selector, attributed to its own region'),
  accounts: asVolatile(accountSelectionConfig.default({} as any).description('Per-region account selections, keyed cn | global')) as z<Partial<Record<WorkBuddyRegion, string>>>,
  regions: asVolatile(z.dict(regionStateConfig).default({}).description('Per-region model directory and selection, keyed cn | global')),
  lastCatalog: z.array(modelConfig).description('Deprecated: pre-region-split CN model directory') as z<WorkBuddyModelInfo[]>,
  enabledModelIds: z.array(z.string()).default([]).description('Deprecated: pre-region-split CN selection'),
  imageModelIds: z.array(z.string()).default([]).description('Deprecated: pre-region-split CN image opt-in'),
  contextBudgets: z.dict(z.number().step(1).min(1)).default({}).description('Deprecated: pre-region-split CN context budgets'),
  // Volatile: a user turning the route on or retuning its budget should not need
  // a full plugin reload (which disposes both provider stacks and drops every
  // in-flight request). The mount listens for `loader/volatile-update` and
  // rebuilds only when the serialized settings actually changed.
  cliBridge: asVolatile(
    cliBridgeConfig.default({} as any).description('Optional CodeBuddy CLI route; off by default and independent of the providers'),
  ) as unknown as z<CliBridgeSettings>,
  // Volatile: the provider registration follows the switch without a full
  // plugin reload (which would drop in-flight chat requests), and the search
  // path reads agentic/maxContentChars live on every call.
  webSearch: asVolatile(
    z.object({
      enabled: z.boolean().default(false).description('Register the WorkBuddy-backed web search provider. Off by default; the user still has to select it in the host web-search settings page.'),
      agentic: z.boolean().default(false).description('Use the slow cited-synthesis search (10-60s) instead of the fast structured snippets (~1s).'),
      maxContentChars: z.number().step(1).min(0).default(30_000).description('Cap on synthesis characters returned by agentic search; 0 = no cap.'),
    }).default({} as any).description('Make DSH web_search use the signed-in WorkBuddy account. Registers a new provider id and, when enabled, points the host searchProvider at it (restored on disable).'),
  ) as unknown as z<{ enabled?: boolean, agentic?: boolean, maxContentChars?: number }>,
  // Volatile for the same reason as the block above: the browser card's switch
  // writes it, and a full plugin reload (which disposes both provider stacks and
  // drops in-flight requests) would be a wildly disproportionate price for
  // adding one nav row.
  sidebarPanel: asVolatile(
    z.boolean()
      .default(false)
      .description('Add a WorkBuddy panel to the DSH sidebar: a nav row that opens the credits / accounts / model catalog as a full page. Off by default — the row claims a global sidebar seat shared by every bundle, and the Plugins page already reaches the same content.'),
  ) as unknown as z<boolean>,
  channelPerturbation: asVolatile(
    z.union([z.const('off'), z.const('failure'), z.const('always')])
      .default('failure')
      .description('When to perturb scanned messages with invisible characters: "off" only rescues after a channel-gate refusal, "failure" (default) learns from a successful rescue and starts later requests perturbed, "always" starts every request with the dense rescue for a gateway whose plain attempt is guaranteed to fail.'),
  ) as unknown as z<'off' | 'failure' | 'always'>,
  usageIdentity: asVolatile(
    z.boolean()
      .default(false)
      .description("Send the chat conversation ids in the official client's 32-hex UUIDv7 shape and add a mirroring X-Request-ID. Off by default — it is a display alignment measured by a reporter, not by this plugin, and the chat channel identity (User-Agent) and request body never change."),
  ) as unknown as z<boolean>,
  stableConversationId: asVolatile(
    z.boolean()
      .default(true)
      .description("路线 A（默认开）：把 X-Conversation-ID 固定为从请求体不变前缀派生的亲和键（其余三件套仍每请求现生成），以复用上游前缀缓存。该值不是宿主会话标识，不宣称会话隔离，也不证明上游按会话分区；相同前缀的独立会话会共享键。设为 false 则回到每请求现生成的默认形状。依据 #275 的冻结单变量实验与维护者独立复现（87.1pp [81.9,92.0]，BENEFIT_SUPPORTED）翻为默认开；实验口径与边界见 docs/STABLE-KEY-SEMANTICS.md。改动后需重载插件（配置在挂载时采样一次）。"),
  ) as unknown as z<boolean>,
  sessionConversationId: asVolatile(
    z.boolean()
      .default(false)
      .description("Route B (默认关): derive the upstream X-Conversation-ID from the HOST session id instead of the request prefix. The session id reaches the loopback shim as pi-ai session-affinity headers and is replaced by a domain-separated digest before anything is sent upstream — the real session id never leaves the process. Independent of route A; takes effect on the next request without a reload. See docs/ROUTE-B-SESSION-ID.md. No upstream cache-key or routing mechanism is asserted."),
  ) as unknown as z<boolean>,
  wireProfile: asVolatile(
    z.union([z.const('conservative'), z.const('balanced')])
      .default('balanced')
      .description('Outbound identity profile. "balanced" (default) makes every request claim the same client (WorkBuddy product/IDE/agent headers, X-CodeBuddy-Request, Accept-Language, X-Root-Request-ID, and a per-account X-Machine-ID/X-Session-ID pair) and gives the billing routes a User-Agent plus Origin/Referer. "conservative" restores the 5.16.0 bytes exactly, including X-Product: SaaS.'),
  ) as unknown as z<'conservative' | 'balanced'>,
  globalCatalogMode: asVolatile(
    z.union([z.const('desktop'), z.const('legacy')])
      .default('desktop')
      .description('Global /v3/config catalog strategy. "desktop" (default) takes the WorkBuddy AI 5.13.x desktop document\'s strict agents[cli].models roster, de-duplicated by display name (cheapest variant wins), and overlays settled CLI prices when available. "legacy" restores the older two-channel CLI+app merge for rollback.'),
  ) as unknown as z<'desktop' | 'legacy'>,
  /**
   * How often the card re-reads the usage document.
   *
   * GLOBAL, not per-region: the card polls ONE region at a time (whichever tab
   * is open), so a per-region value would be a setting the user edits per tab
   * while only one of them is ever in effect. The composer account panel reads
   * the same number, which is what keeps the two surfaces from disagreeing
   * about one account — the complaint that fixed the panel at 60s in the first
   * place.
   *
   * A CLOSED SET of five values rather than a free number: this interval decides
   * the plugin's upstream request volume, and a typo'd `0` or a hand-written
   * `1000` would turn a display refresh into a poll the upstream could rate
   * limit. The same five are what the dropdown offers, so the control and its
   * validation cannot drift apart.
   *
   * WHY THE DEFAULT MOVED OFF 60s: one refresh reads a credits document AND a
   * check-in status per pooled account, so a 4-account pool at 60s is ~11,520
   * requests a day for figures that move slowly. 5 minutes is a fifth of that
   * and still far finer than the 30-minute auto check-in heartbeat.
   */
  pollIntervalMs: asVolatile(
    z.union([
      z.const(60_000),
      z.const(5 * 60_000),
      z.const(10 * 60_000),
      z.const(30 * 60_000),
      z.const(60 * 60_000),
    ])
      .default(5 * 60_000)
      .description('How often the card refreshes its account table: 60000 (1 min), 300000 (5 min, default), 600000 (10 min), 1800000 (30 min) or 3600000 (60 min), in milliseconds. One refresh costs a credits read plus a check-in read per pooled account, so this is the setting that decides the plugin\'s upstream request volume. The composer account panel follows this value so the two surfaces cannot disagree about one account.'),
  ) as unknown as z<number>,
  startupDelaySec: asVolatile(
    z.number()
      .step(1)
      .min(0)
      .max(STARTUP_DELAY_MAX_SEC)
      .default(STARTUP_DELAY_DEFAULT_SEC)
      .description(`Delay in seconds before the first automatic check-in, growth, travel, credential-renewal and price-refresh pass after startup (default ${STARTUP_DELAY_DEFAULT_SEC}). Each task/region is additionally staggered by 3 seconds and jittered by 0-3 seconds; 0 disables the startup delay and restores immediate start. Manual actions, chat requests, and the check-in day boundary are unaffected.`),
  ) as unknown as z<number>,
  deviceSdkEnabled: asVolatile(
    z.boolean()
      .default(false)
      .description('Master switch for the real-device SDK. OFF by default, matching the default Virtual tier: turning it on makes the plugin discover the installed desktop SDK, fetch its device token in a background child process and keep it fresh. A capability that reaches into a third party\'s native modules on your machine should be opted into, and with the Virtual tier (the default) the token it fetches would never be sent anyway. On: discover, fetch, prewarm. Off: none of that — no discovery, no child process, no prewarming — so the Real tier has no token to send; the Virtual tier is unaffected (its ids derive from the local salt).'),
  ) as unknown as z<boolean>,
  deviceToken: asVolatile(
    z.object({
      file: z.string().default(''),
      ttlMs: z.number().step(1).min(1000).default(300_000),
    }).default({})
      .description('Optional X-Device-Token supplied by a file, re-read every ttlMs (default 5 min; the token itself expires in about 10). Accepts a bare token or an {"token":…} JSON envelope, so pointing it at workbuddy2openapi\'s .turing_token_cache.json works as-is. Empty file = off. Only used by wireProfile "balanced"; a token that cannot be read is skipped with a warning, never invented.'),
  ) as unknown as z<{ file: string, ttlMs: number }>,
  keepPromptLast: asVolatile(
    z.boolean()
      .default(false)
      .description("Move the harness-injected runtime context above the real prompt, so the " +
        "WorkBuddy usage page records what you actually typed instead of the injected block. " +
        "Message count and text are preserved; the one edit is the recorded prompt's own leading " +
        "<acp> marker. Off by default because it changes the message order the upstream counts."),
  ) as unknown as z<boolean>,
  extraInjectedPrefixes: asVolatile(
    z.array(z.string())
      .default([])
      .description('Extra literal prefixes (issue #133) treated like the harness-injected context markers when keepPromptLast is on — for blocks a companion plugin injects that the built-in list does not recognize. Each entry matches the start of a trailing user message; read only while keepPromptLast is enabled. Sampled when the plugin mounts: reload the plugin (or restart the host) after changing it.'),
  ) as unknown as z<string[]>,
  dropForeignThinking: asVolatile(
    z.boolean()
      .default(false)
      .description('Drop foreign thinking blocks that pi-ai would publish as prose (issue #147). ' +
        'CROSS-PROVIDER turns are dropped automatically: after a provider switch the other provider\'s ' +
        'unsigned thinking blocks can never be replayed, and pi-ai would flatten them into assistant prose ' +
        'that the gateway refuses with 11128 (issue #163\'s measured scene). This switch only widens the ' +
        'repair to a model switch inside one of this bundle\'s own routes. On, those blocks are removed ' +
        'from the request; text and tool calls are untouched. Off by default for the same-route leg ' +
        'because it changes bytes the upstream counts.'),
  ) as unknown as z<boolean>,
  dropAllThinking: asVolatile(
    z.boolean()
      .default(false)
      .description('Strip EVERY historical thinking block before the request goes out (issue #213). ' +
        'The channel gate scans the request text, and a 11128 report matched every banned opening against ' +
        'this session\'s own reasoning blocks: WorkBuddy answers reasoning in `reasoning_content`, pi-ai ' +
        'records that field name as the block signature and replays it under the same name, so past ' +
        'reasoning rides along in the request and is one of the things carrying the text the gate refuses. ' +
        'On, all thinking blocks are removed from the request; your messages, tool calls and ' +
        'the model\'s answers are untouched, but the model no longer sees its own earlier reasoning. ' +
        'OFF by default: that loss is real, so it is a deliberate answer to a 11128 you can match to ' +
        'reasoning text, not a default. Takes effect on the next turn, no reload.'),
  ) as unknown as z<boolean>,
  /**
   * Authorities the deployer declared trusted for the plugin's own routes
   * (issue #261). OFF (empty) by default, so nothing changes for a loopback or
   * LAN-bound deployment. Add the public authority when DSH sits behind a
   * reverse proxy that forwards Host unchanged: the harness binds a loopback
   * address, so `req.socket.localAddress` is always 127.0.0.1 and the card's
   * Host/Origin gate can never match `Host: <public authority>` — every route
   * would answer 403 `host-not-trusted` even though the harness's own `/api`
   * accepts that same Host via `--trusted-host`.
   *
   * Each entry is a bare `host[:port]` authority; a port-less entry matches the
   * hostname on any port, an explicit-port entry matches exactly that
   * authority. Values are validated by `assertTrustedAuthority` at mount so a
   * typo fails loudly instead of silently granting a hostname prefix. This is
   * NOT authentication (Host/Origin are forgeable) and does not weaken DNS
   * rebinding defense: an attacker's domain is not on the list, loopback and
   * the listener's own address are still accepted first, and `0.0.0.0`/`[::]`
   * are still refused.
   *
   * Volatile and read at REQUEST time: adding an authority must not require a
   * full plugin reload (which would drop in-flight requests) to take effect.
   */
  trustedHosts: asVolatile(
    z.array(z.string()).default([]).description(
      'Extra Host authorities the plugin\'s settings-card routes accept when DSH sits behind a reverse proxy (e.g. ["192.168.1.250:8443"] or ["dsh.example.com"]). Each entry is a bare host[:port]; a port-less entry matches that host on any port. Loopback, the listener\'s own address and the 0.0.0.0/[::] refusal are unchanged. Off by default. Takes effect without a reload.',
    ),
  ) as unknown as z<string[]>,
  sessionTitle: asVolatile(
    z.object({
      enabled: z.boolean().default(false),
      model: z.string().default('wb-lite'),
    }).default({})
      .description('Move the host session-title request onto a hidden lightweight model (issues #132/#133). The host fires one real upstream request per new session either way; enabled re-points it at `model` (default wb-lite, measured 0 credits by the reporter) instead of billing the main paid model. Request volume still counts, and the lightweight model is reporter-measured, not reproduced here. Sampled when the plugin mounts: reload the plugin (or restart the host) after changing it.'),
  ) as unknown as z<{ enabled: boolean, model: string }>,
  channelRejectContinue: asVolatile(
    z.object({
      enabled: z.boolean().default(false),
      maxConsecutive: z.number().step(1).min(1).max(10).default(1),
      text: z.string().default('继续'),
    }).default({})
      .description('LAST RESORT, not a fix for 11128. After the gateway refuses a turn with `channel_reject` (business code 11128), send 「继续」 once automatically. Off by default: it spends a real request without the user typing anything. Fixed system fingerprints are handled by prepareChatBody\'s sentence rewrites; they are byte-identical every turn, so resending only pays for the same 400 again. The narrow case this can help is content that changes between turns. `maxConsecutive` (default 1) counts CONSECUTIVE auto-sends: one successful turn, or one real user message, resets it. Subagent sessions are never touched. Live: the engine reads this on every failure, so no reload is needed.'),
  ) as unknown as z<{ enabled: boolean, maxConsecutive: number, text: string }>,
}) as unknown as z<Config>

/**
 * One region's saved model state. A config written before the region split has
 * only the flat fields: those were always captured from the CN endpoint (the
 * plugin had no international support), so they are read as the CN state and
 * only when no explicit CN slot exists. The global region never inherits them —
 * that inheritance is exactly the bug where a stale CN directory was
 * intersected with the international catalog and silently dropped the user's
 * picks.
 */
export function regionStateOf(config: Config, region: WorkBuddyRegion): WorkBuddyRegionState {
  // THROUGH `regionsMapOf`, not a bare lookup. The field is written by older
  // builds in a shape that buries the real region map one level down (the
  // "restart reset" report: the pool and the model selection looked unsaved
  // after every restart), and this one-level read is what turned that wreckage
  // into "the pool was never configured" — the Host's answer decides the pool
  // switch, the member list, the model selection and the directory.
  // `regionsMapOf` narrows the field, drops the sibling-field copies and
  // recovers a region that only survives deeper, so an already-corrupted
  // profile reads correctly BEFORE the repair write has cleaned it.
  const regions = regionsMapOf(config.regions)
  const stored = regions[region]
  // `null` counts as "no slot", exactly like `undefined`. schemastery's
  // `simplify()` serialises an EMPTY region slot as `null` (`{cn:{}}` →
  // `{cn:null}`), and a `null` reaching the return value makes every caller
  // throw on the first property read (`regionEnabled` dies on `.enabled`). It is
  // not reachable today — resolving a stored `null` slot expands it back into a
  // full default state — so this is defence, not a fix for an observed crash.
  if (stored !== undefined && stored !== null) return stored
  if (region !== 'cn') return {}
  const lastCatalog = unwrapVolatile(config.lastCatalog)
  const enabledModelIds = unwrapVolatile(config.enabledModelIds)
  const imageModelIds = unwrapVolatile(config.imageModelIds)
  const contextBudgets = unwrapVolatile(config.contextBudgets)
  return {
    ...lastCatalog === undefined ? {} : { lastCatalog },
    ...enabledModelIds === undefined ? {} : { enabledModelIds },
    ...imageModelIds === undefined ? {} : { imageModelIds },
    ...contextBudgets === undefined ? {} : { contextBudgets },
  }
}

/**
 * Whether one region's provider is switched on. Opt-out semantics: only an
 * explicit `false` disables it, so every config written before this switch
 * existed — including the pre-region-split flat fields, which never carry
 * `enabled` — keeps both providers running exactly as before. The card reads the
 * same rule through `regionEnabledOf`, so the two halves can never disagree
 * about a region's state.
 */
export function regionEnabled(config: Config, region: WorkBuddyRegion): boolean {
  return regionStateOf(config, region).enabled !== false
}

/**
 * One region's runtime stack. The two regions are fully parallel provider
 * stacks — separate credential stores, catalogs, and loopback shims — so the
 * domestic and international accounts serve simultaneously and a change on
 * one side (account switch, catalog refresh) never touches the other.
 */
interface WorkBuddyRegionStack {
  store: WorkBuddyCredentialStore
  catalog: WorkBuddyCatalog
  shim: WorkBuddyShim
  /** This region's first-sighting history, feeding the "· N 新模型" segment. */
  rosterSeen: RosterSeenStore
}

/** Every region, in card tab order. */
const REGION_KEYS: readonly WorkBuddyRegion[] = ['cn', 'global']

/**
 * 「真实值」档在这台机器上能不能真的工作，以及为什么不能。
 *
 * ## 为什么不让界面自己判断平台
 *
 * 客户端能拿到 `sdk.platform`，但**平台不是判据**。macOS 上 SDK 能被发现、
 * `probe` 也答 `ready`，真正坏掉的是取 token 那一环：SDK 向 dispatch 主队列
 * `dispatch_sync`，而纯 libuv 子进程永不排空那个队列（`sample` 栈实测，见
 * CHANGELOG 的「macOS 现状如实记录」）。于是「darwin → 禁用」会把一台**没装**
 * 桌面端的 mac 和一台装了的 mac 说成同一件事，而它们的用户该做的事完全不同。
 *
 * ## 为什么现在还写死
 *
 * 这是一个**已知的、非本平台的**缺陷，不是运行时可以测出来的：真去测就要起子进程
 * 等 15 秒超时，而这一页每次打开都会拉一次设置。写成常量意味着它是可以被人替换
 * 的显式声明，而不是散在三个组件里的 `if (platform === 'darwin')`。
 *
 * ⚠️ 修好 `dispatch_sync` 那条路之后，**这里必须跟着改**，否则界面会继续劝退一个
 * 已经能用的功能。修法不在本次范围（需要一个排空主队列的伴生原生模块）。
 *
 * `state`：
 *   - `available` —— 能取到 token，切成「真实值」就能用；
 *   - `broken` —— 这套 SDK 在本平台取不到 token，切过去只会降级，界面上应禁用
 *     并说明原因；
 *   - `unavailable` —— 本平台没有这条取链（不预期出现，留作兜底）。
 */
export function realTierAvailabilityFor(platform: string): {
  state: 'available' | 'broken' | 'unavailable'
  platform: string
} {
  return platform === 'darwin'
    ? { state: 'broken', platform: 'darwin' }
    : { state: 'available', platform }
}

const REAL_TIER_AVAILABILITY = realTierAvailabilityFor(process.platform)

/**
 * The region that owns the image tool right now, or `undefined` when no region
 * has it switched on.
 *
 * BOTH gates are required, and both are read live: the region's provider switch
 * must be ON (`regionEnabled`, opt-OUT) and the user must have opted IN to the
 * model spending credits there (`imageToolEnabled`, opt-IN). Absence of
 * `imageToolEnabled` is never consent.
 *
 * CN wins when both regions qualify, and that order is the only backward
 * compatible one: before the international gateway carried a `text-to-image`
 * model (measured 2026-10-25: `hy-image-3.5`) CN was the only region that could
 * ever be opted in, so a profile that opted in there keeps using CN even after
 * the global tab is switched on as well. That is exactly `REGION_KEYS`' order;
 * it is not incidental.
 */
export function imageToolRegionOf(config: Config): WorkBuddyRegion | undefined {
  for (const region of REGION_KEYS) {
    if (!regionEnabled(config, region)) continue
    if (regionStateOf(config, region).imageToolEnabled === true) return region
  }
  return undefined
}

/**
 * Region that owns the video tool right now, or `undefined` when no region has
 * it switched on. Mirrors `imageToolRegionOf` but reads `videoToolEnabled`
 * (the video-generation opt-in). Both gates required, read live: region provider
 * switch ON (`regionEnabled`, opt-OUT) and the user opted IN (`videoToolEnabled`,
 * opt-IN). CN wins when both qualify (see `REGION_KEYS`).
 */
export function videoToolRegionOf(config: Config): WorkBuddyRegion | undefined {
  for (const region of REGION_KEYS) {
    if (!regionEnabled(config, region)) continue
    if (regionStateOf(config, region).videoToolEnabled === true) return region
  }
  return undefined
}

/**
 * The account id a region should select, or `undefined` for the documented
 * default: follow whatever the WorkBuddy app is currently signed in as.
 *
 * Three inputs decide it, and the ORDER is the whole point:
 *
 * 1. `accounts[region] === ''` — the Clear sentinel. It means "the user
 *    dropped this region's choice", which is the opposite of the key being
 *    absent ("never configured"). It therefore terminates the lookup: falling
 *    through to the legacy `accountId` here would re-bind the very account the
 *    user just dropped, and would do it after clearing appeared to succeed.
 * 2. `accounts[region]` set to a real id — an explicit per-region choice.
 * 3. absent key, with the pre-split `accountId` belonging to this region —
 *    the legacy migration, attributed once at startup from the local scan.
 *
 * `legacyAccountRegion` is resolved asynchronously after the first
 * `applySelection` pass, so this is a pure function of it rather than a
 * closure over the stores: the same call answers both the early pass (no
 * attribution yet) and every later one.
 */
export function selectAccountFor(
  region: WorkBuddyRegion,
  value: Config,
  legacyAccountRegion: WorkBuddyRegion | undefined,
): string | undefined {
  const accounts = unwrapVolatile(value.accounts)
  const configured = accounts?.[region]
  if (configured === '') return undefined
  if (configured !== undefined) return configured
  const accountId = unwrapVolatile(value.accountId)
  return legacyAccountRegion === region ? accountId : undefined
}

/** Whether a region carries the Clear sentinel rather than a saved choice. */
export function regionCleared(value: Config, region: WorkBuddyRegion): boolean {
  // `accounts` is volatile on the 0.1.7 line: the stored value is a live
  // cosmokit reference whose `.get()` yields the plain record, so a raw
  // `value.accounts?.[region]` read is always undefined there and the Clear
  // sentinel would never be observed (issue #13's clear path).
  return unwrapVolatile(value.accounts)?.[region] === ''
}

/**
 * Which region owns the pre-split `accountId`, or `undefined` when it cannot
 * be attributed (the field is absent, or the account is gone from every local
 * sign-in list).
 *
 * Regions the user explicitly cleared are skipped, even when the saved account
 * IS among their local sign-ins. `selectAccountFor` already refuses to fall
 * back for a cleared region, so this cannot change what runs — but it keeps the
 * attribution honest about its own decision: the region that owns this id is
 * not the one the user just told the plugin to stop pinning, so the other
 * region must get the chance to claim it.
 *
 * `accountsFor` is injected so the sequential, stop-at-first-match scan is
 * testable without a filesystem.
 */
export async function legacyAttributionRegion(
  value: Config,
  accountsFor: (region: WorkBuddyRegion) => Promise<readonly { id: string }[]>,
): Promise<WorkBuddyRegion | undefined> {
  const id = value.accountId
  if (id === undefined) return undefined
  for (const region of REGION_KEYS) {
    if (regionCleared(value, region)) continue
    if ((await accountsFor(region)).some(account => account.id === id)) return region
  }
  return undefined
}

/**
 * Start both regions' loopback endpoints, register the `workbuddy` (CN) and
 * `workbuddy-global` (international) providers, and refresh each region's
 * model catalog from the upstream once that region's credentials allow it.
 * The static fallback catalogs serve from the first moment, so an offline
 * upstream never leaves a provider empty.
 */
export function apply(ctx: Context, config: Config): void {
  /**
   * 反代部署下插件自己路由的可信 Host（issue #261）。
   *
   * 在挂载期逐条校验「裸 authority」，拼错的值宁可让插件加载失败，也不要等请求
   * 时才 403、或悄悄授权一个 hostname 前缀（宿主自己的 `assertTrustedAuthority`
   * 是同一条边界）。但**读取**放在下面的 `trustedHosts()` 里、每次请求现读：
   * 这是个 volatile 字段，用户加一条白名单不该触发整插件重载（会丢在途请求）。
   */
  const trustedHosts = (): readonly string[] => {
    const value = unwrapVolatile(config.trustedHosts) ?? []
    return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []
  }
  for (const entry of trustedHosts()) assertTrustedAuthority(entry)
  // The CN catalog prefers `/v3/config` and falls back to the legacy document.
  // A fallback is worth a line in the log: it means the card's roster may no
  // longer match the app's prices, which is a user-visible difference rather
  // than a purely internal degradation.
  /**
   * 每账号的设备覆盖值（设置里齿轮改的那份）。
   *
   * 读盘缓存在 `device-profile.ts` 里是**模块级**的，所以这里、路由、以及客户端
   * 看到的永远是同一份；`saveDeviceProfile` 写完后会立即失效它，改完下一条请求
   * 就生效，不需要重启。
   */
  const deviceProfiles = createDeviceProfileLookup()
  /**
   * 真实设备参数的取链（P3）。
   *
   * **启动即预热**：`startAutoRefresh()` 立刻取一次，此后在 10 分钟 TTL 到期前自动
   * 换新。此前只有请求路径会调 `current()`，于是空闲进程的「SDK」分区永远停在
   * "已加载、没取过"——那与"SDK 坏了"在界面上长得一样，而这正是用户反馈的现象。
   *
   * 代价是一次子进程 + 一次取数，之后每 10 分钟一次；`stopAutoRefresh()` 挂在
   * `ctx.effect` 的清理上，插件卸载时定时器随之消失。
   *
   * `dirSource` 让卡片上填的目录**下一次观察就生效**（作者意见 #1）：句柄活到
   * 卸载，而设置随时会变，所以目录每次 `probe` 现问一次。`deviceProfiles` 读盘有
   * 5 秒缓存，保存会立即失效它。
   *
   * 总开关只留**一份活真值**。曾经这里写 `const flag = unwrapVolatile(...) === true`
   * 把布尔在 apply 期求值一次传给句柄，而 `readEnabled()` 却每次现读活引用——
   * volatile 字段就地修改、插件不重挂，于是「勾选框是开的、probe 永远答 disabled」。
   * 现在两处共用 `deviceSdkEnabled()`。句柄即使关掉也保留，因为端口仍要能回答
   * "这个功能被关掉了"（`disabled`），而不是给一块空白面板。
   *
   * `=== true`：`undefined`（老配置没有这一项）落到"关"，与 `default(false)` 一致。
   */
  const deviceSdkEnabled = (): boolean => unwrapVolatile(config.deviceSdkEnabled) === true
  const turing = createTuringSdk({
    productVersion: APP_VERSION,
    dirSource: () => deviceProfiles.sdkDir(),
    // getter 而非求值后的布尔：句柄活到卸载，设置随时会变。
    get enabled() { return deviceSdkEnabled() },
  })
  /** 让预热链跟随开关：开则补建（内部幂等），关则立即拆除。 */
  const syncDeviceSdk = (): void => {
    if (deviceSdkEnabled()) turing.startAutoRefresh()
    else turing.stopAutoRefresh()
  }
  syncDeviceSdk()
  ctx.effect(() => () => { turing.stopAutoRefresh() })

  /**
   * Announce a CN gateway override, ONCE per distinct value / failure.
   *
   * The reader runs on every CN request, so logging unconditionally would turn
   * one misconfiguration into a warn per request. Keyed on the VALUE rather than
   * a plain boolean, so fixing the setting and breaking it again both get said —
   * a user who is iterating on hosts needs to see each attempt acknowledged.
   */
  let announcedCnBase: string | undefined
  let announcedCnBaseFailure: string | undefined
  const warnCnBaseOnce = (base: string): void => {
    if (announcedCnBase === base) return
    announcedCnBase = base
    // Per-request failure text is deliberately part of it: an ECONNRESET here is
    // the whole point of the setting, and naming the host is what tells the user
    // which of their attempts is in force.
    ctx.logger.warn(`dsh-connect-workbuddy: CN gateway overridden to ${base} (issue #220). Chat, billing, catalog and check-in follow it; Origin/Referer still name the CN web app.`)
  }
  const warnCnBaseInvalidOnce = (reason: CnGatewayRejection, value: string): void => {
    const key = `${reason}:${value}`
    if (announcedCnBaseFailure === key) return
    announcedCnBaseFailure = key
    const why = reason === 'malformed'
      ? 'it is not an absolute URL'
      : reason === 'insecure'
        ? 'only https is accepted (a plaintext base would put the bearer token on the wire in clear)'
        : 'its host is not one of the CN brands (copilot.tencent.com, wb.tencentbuddy.com, workbuddy.cn, codebuddy.cn)'
    ctx.logger.warn(`dsh-connect-workbuddy: ignoring regions.cn.cnBase "${value}" — ${why}. Using the built-in CN gateway.`)
  }

  const client = new WorkBuddyUpstreamClient(
    message => {
      ctx.logger.warn(`dsh-connect-workbuddy: ${message}`)
    },
    {
      usageIdentity: unwrapVolatile(config.usageIdentity) === true,
      stableConversationId: unwrapVolatile(config.stableConversationId) === true,
      // 未配置时由 upstream 的 DEFAULT_WIRE_PROFILE 决定（`balanced`），这里
      // 不重复写一份默认值——两处默认值是它们开始分叉的方式。
      ...unwrapVolatile(config.wireProfile) === undefined
        ? {}
        : { profile: unwrapVolatile(config.wireProfile) },
    },
    (() => {
      // 设备 token 的文件源（P2）。空路径 = 不启用；读取器在客户端内部按 TTL
      // 重读，所以这里只传配置，不在这里读盘。
      //
      // 配置为空时回落到 `WORKBUDDY_DEVICE_TOKEN_FILE`——同一个值、两个读者
      // （插件读配置，`doctor` 只能读环境变量），因此不会出现两处不一致。
      const token = unwrapVolatile(config.deviceToken)
      const configured = typeof token?.file === 'string' ? token.file.trim() : ''
      const file = configured !== '' ? configured : (process.env[WORKBUDDY_DEVICE_TOKEN_FILE_ENV] ?? '').trim()
      return {
        deviceTokenFile: file,
        ...typeof token?.ttlMs === 'number' ? { deviceTokenTtlMs: token.ttlMs } : {},
        // 每账号覆盖值（设置里齿轮保存的那些）。请求路径按 uid 查，读盘有 5 秒
        // 缓存；保存会立刻失效那次缓存，所以改完下一条请求就生效。
        deviceProfiles,
        // 临期窗口（天）→ 毫秒：每次读余额现取当前配置，改设置后下一次额度读取即生效。
        expiringSoonWindowMsOf: region => (poolPreferencesOf(current(), region).expiringSoonDays ?? 3) * 86_400_000,
        // 国际版目录策略（issue #528）：默认 desktop，legacy 供回退。
        globalCatalogMode: unwrapVolatile(config.globalCatalogMode) === 'legacy' ? 'legacy' : 'desktop',
        // 真实值档的 token 源。档位由 `deviceProfiles.mode()` 决定：真实值档只
        // 认这一个源，虚拟值档完全不碰它（见 `wireIdentity`）。
        realDevice: turing.tokens,
        /**
         * CN 网关覆盖（issue #220）：**每次请求现读**，不是一个采样值。
         *
         * `regions` 是 volatile 字段，用户保存后不重启插件；这里若在构造期采样
         * 一次，改设置就只有重启才生效，而「填了没反应」正是本设置唯一的用途。
         *
         * 只对 CN 生效，且只有 `resolveCnGateway` 通过时才返回覆盖值：
         * 校验失败一律退回内置网关并记一条 warn。**退回而不是抛**，因为这条
         * 路径在每一请求上；但绝不静默——用户填了个不被接受的 host 却一直用着
         * 默认网关，会让他继续怀疑是网络，而不是自己填错。
         */
        cnBase: () => {
          const live = current()
          const raw = regionStateOf(live, 'cn').cnBase
          const resolved = resolveCnGateway(raw)
          if (resolved.ok) {
            if (resolved.overridden) warnCnBaseOnce(resolved.base)
            return resolved.overridden ? resolved.base : ''
          }
          warnCnBaseInvalidOnce(resolved.reason, resolved.value)
          return ''
        },
        // #404: an edge-auth 401 is not a revocation verdict. Demote only the
        // exact credential content that was refused so a same-account vault
        // copy can serve; once the app or a refresh replaces that file, the new
        // token must be read instead of being hidden by the old path's 401.
        onGatewayAuth: (provenance, credential) => {
          stacks[regionOf(provenance.domain ?? '')]?.store.demoteEdgeRejectedFile(
            provenance.filePath,
            credential.accessToken,
          )
        },
      }
    })(),
  )

  /**
   * Per-region, per-account benefit readings (issue #79).
   *
   * "Did this account check in today" is NOT cached here any more: it lives in
   * the persistent done-today memory (`daily-done-store`), so a fact observed
   * once is never re-read that day — not even after a restart. Benefit claim
   * state changes when a human acts on the web page or in the desktop app, not
   * spontaneously, so a per-poll read of two endpoints per account would be
   * thousands of requests a day to learn nothing. Its window is measured in
   * days, not hours.
   */
  const benefitStateCache: Partial<
    Record<WorkBuddyRegion, Record<string, {
      views: readonly WorkBuddyBenefitView[]
      atMs: number
    }>>
  > = {}


  // The namespace the host actually serves (see `settingsNamespaceOf`). On
  // 0.1.7 this is the Loader entry id, and the harness looks it up by EXACT
  // match — advertising anything else makes our provider read as unconfigured.
  const settingsNs = settingsNamespaceOf(ctx)

  const stacks = {} as Record<WorkBuddyRegion, WorkBuddyRegionStack>
  /** Monotonic per-region write generation: a manual catalog refresh invalidates
   *  the startup read still in flight, so it cannot land stale rates afterwards. */
  const catalogRefreshEpoch: Partial<Record<WorkBuddyRegion, number>> = {}
  const cascade = createCascadeGuard({ warn: text => ctx.logger.warn(text) })
  const hostService = <Service>(name: string): Service | undefined =>
    (ctx as unknown as { get(service: string): unknown }).get(name) as Service | undefined
  const lookupSession = (id: string) => accountSession(id) ?? accountSessionForRequest(id, {
    sessions: hostService<AccountSessionRegistry>('sessions'),
    agents: hostService<AccountSessionRegistry>('agents'),
  })
  const bindings = sessionAccounts(lookupSession)
  // Desktop may restore Sessions before this plugin mounts. Their
  // `session/created` event has already fired, so seed the immutable-header
  // index from the live registries; otherwise an id-only correlation on those
  // historical conversations cannot recompute its preference sidecar key
  // (#607). Best-effort: a host without either list keeps the old behavior.
  const seedKnownSessions = (): void => {
    const seen = new Set<string>()
    for (const registry of [
      hostService<AccountSessionRegistry>('sessions'),
      hostService<AccountSessionRegistry>('agents'),
    ]) {
      try {
        for (const value of registry?.list?.() ?? []) {
          const session = accountSessionOf(value)
          if (session === undefined || seen.has(session.id)) continue
          seen.add(session.id)
          void bindings.remember(session).catch(() => undefined)
        }
      } catch {
        // Older hosts do not expose a live list.
      }
    }
  }
  seedKnownSessions()
  // Private local account aliases (#541): state under DSH_HOME, never settings,
  // credentials or an upstream payload. One store instance shares its writer
  // queue across every region/route in this plugin instance.
  const aliasStore = accountAliases()
  const events = ctx as unknown as { on(name: string, listener: (session: AccountSession) => void): () => boolean }
  ctx.effect(() => events.on('session/created', session => {
    void bindings.created(session)?.catch(() => ctx.logger.warn('WorkBuddy session account initialization failed'))
  }))
  function guardFor(region: WorkBuddyRegion) {
    if (region !== 'cn') return undefined
    const pool = regionStateOf(current(), region).pool
    return pool?.enabled && pool.cascadeGuard !== false ? cascade : undefined
  }
  /**
   * Per-region credit accumulators (issue #320), HOISTED out of the loop below
   * so the usage route — built once, after the loop — can read every region's
   * figures. Declared here rather than inside the loop because the card asks by
   * region long after the shim was constructed.
   */
  const turnCreditsByRegion: Record<string, { total: number, turns: number, unknownTurns: number, last?: number }> = {}
  /**
   * The model each region's most recent chat request actually used (issue #330).
   *
   * WHY IT IS PUSHED RATHER THAN PULLED. Which model the user is on is HOST
   * session state; this plugin's config only knows which models are ENABLED.
   * The one place the truth appears is the request body, so the shim reports it
   * and this map remembers it per region.
   *
   * In memory on purpose, and that is a deliberate limitation: after a host
   * restart the map is empty until the first chat request, and the probe falls
   * back to the saved preference. Persisting it would mean a stale model could
   * outlive the session it was true in — and a probe that tests a model the user
   * is no longer on is exactly the bug being fixed here.
   */
  const lastRequestModelByRegion: Record<string, string> = {}
  /**
   * The model this region is following in automatic mode, persisted-first.
   *
   * WHY PERSISTED FIRST, and why this ordering is itself the fix. The map above
   * only records a model once a request has actually been SENT, so a model the
   * user has just picked in the composer stayed invisible to the pool until they
   * chatted on it — the pool kept testing the previous model. Picking a model
   * calls `agentDefaultModel.saveSelection()` IMMEDIATELY, so the persisted
   * default is the user's latest explicit choice and must win. The in-memory
   * last-request model remains the fallback for the cases the default cannot
   * answer: the deployment default belongs to another provider (e.g. a CN
   * default while inspecting the global pool), or the service is unavailable.
   *
   * It also removes the start-up gap the map always had: after a restart the map
   * is empty, and callers that ignored it fell back to `pickFreeModel()` — the
   * free model with the LARGEST context window, i.e. `deepseek-v4.1-flash` (1M)
   * in the global region rather than the `hy4flash-free` the user is on.
   *
   * The provider check is what keeps the two regions apart: a default of
   * `workbuddy` says nothing about which model the `workbuddy-global` pool
   * should test, and using it there would test a model that region may not offer.
   */
  const observedModelFor = (region: WorkBuddyRegion): string | undefined => {
    try {
      // Asked of the host per call rather than captured: plugin load order
      // decides when this service exists, and the answer must track a change
      // the user makes while the process is running.
      const defaults = (ctx as unknown as { get(service: string): unknown }).get('agentDefaultModel') as
        | { currentSelection?: () => { provider: string, model: string } }
        | undefined
      const selection = defaults?.currentSelection?.()
      if (
        selection !== undefined
        && selection.provider === WORKBUDDY_PROVIDERS[region]
        && typeof selection.model === 'string'
        && selection.model !== ''
      ) return selection.model
    } catch {
      // A Host without the service (or a selection it refuses to answer) is not
      // an error here: fall through to the in-memory observation.
    }
    const seen = lastRequestModelByRegion[region]
    return typeof seen === 'string' && seen !== '' ? seen : undefined
  }
  for (const region of REGION_KEYS) {
    // `authFile` is volatile on the 0.1.7 line: the raw config value is a live
    // cosmokit reference, and passing it through would hand the store a
    // reference object instead of a path.
    const authFile = unwrapVolatile(config.authFile)
    const store = new WorkBuddyCredentialStore({
      region,
      ...authFile === undefined ? {} : { desktopPath: authFile },
      refresh: credential => client.refreshToken(credential),
      onRefreshAudit: event => ctx.logger('workbuddy').info(
        `credential refresh ${event.outcome}: path=${event.reason} owner=${event.owner} source=${event.source} `
        + `account=${event.accountId} file=${event.file} expires=${event.expiresAtMs} early=${event.early}`,
      ),
      // The region's own early-renewal switch, read live by the credential store.
      earlyRefreshEnabled: () => poolPreferencesOf(current(), region).refreshCredentials,
    })
    const catalog = new WorkBuddyCatalog(region)
    // This region's OWN first-sighting history, the source of the composer
    // pill's "· N 新模型". Region-scoped like the credential and pool copies:
    // the two catalogs are separate, so a CN first-sighting says nothing about
    // the international roster, and they must never overwrite each other.
    const rosterSeen = createFileRosterSeenStore(region)
    /**
     * Where the next upstream `usage` should be written.
     *
     * The body report is two-phase (send, then charge), and the two phases are
     * wired through different callbacks, so the seam between them has to live
     * somewhere. `noop` rather than `undefined` keeps the usage path free of a
     * presence check on the hot request path — and a request whose report was
     * disabled resolves to the same noop, so nothing needs to know whether
     * reporting is on.
     */
    let pendingUsage: WorkBuddyBodyReportHandle = () => {}
    /**
     * Credits spent by turns that went through this region (issue #320).
     *
     * WHY THIS LIVES OUTSIDE THE BODY REPORT. The report is a diagnostic that is
     * OFF unless `WORKBUDDY_BODY_REPORT` is set, but a user asking "how much did
     * this turn cost" is asking about EVERY turn, not about a debugging session.
     * So the accumulator is independent: `onUpstreamUsage` fires on every
     * answered stream, and this counts the ones that carried a figure.
     *
     * `turns` counts ANSWERED TURNS THAT REPORTED A FIGURE, not turns in
     * general: the upstream does not always say, and dividing a total by a
     * larger denominator would understate every turn. `unknownTurns` keeps the
     * remainder visible so a total is never read as complete when it is not.
     *
     * In memory on purpose — this is a "what is happening right now" readout,
     * not accounting. Persisting it would create a second ledger that can
     * disagree with the account's own credit balance, which is the number that
     * actually matters for spending decisions.
     */
    const turnCredits = (turnCreditsByRegion[region] ??= { total: 0, turns: 0, unknownTurns: 0 })
    /**
     * #435 follow-up: the real charge of an international request whose stream
     * explicitly reported `credit = 0`. Attribution is exact-id only and shared
     * with ordinary positive streams, so a nearby or free request can never
     * inherit another row's charge.
     */
    const requestUsageClaims = new RequestUsageClaims()
    const lookupRequestCredit = async (
      credential: WorkBuddyCredential,
      modelId: string,
      startedAtMs: number,
      responseId?: string,
      signal?: AbortSignal,
    ): Promise<number | undefined> => {
      return lookupRequestUsageCredit({
        client,
        claims: requestUsageClaims,
        credential,
        region,
        modelId,
        startedAtMs,
        ...responseId === undefined ? {} : { responseId },
        ...signal === undefined ? {} : { signal },
      })
    }
    const shim = createWorkBuddyShim({
      store,
      client,
      catalog,
      logger: ctx.logger,
      channelPerturbation: unwrapVolatile(config.channelPerturbation) ?? 'failure',
      keepPromptLast: unwrapVolatile(config.keepPromptLast) === true,
      // Route B: a LIVE getter — the card can be toggled mid-session and the
      // next request picks it up, unlike route A's mount-time sample.
      sessionConversationId: () => unwrapVolatile(current().sessionConversationId) === true,
      extraInjectedPrefixes: unwrapVolatile(config.extraInjectedPrefixes) ?? [],
      sessionTitle: unwrapVolatile(config.sessionTitle) ?? {},
      /**
       * Pool routing, bound to THIS region.
       *
       * The region is captured in the closure rather than passed per call: each
       * region owns its own store, pool and shim, and routing that consulted the
       * other region's members would bill an account from a different account
       * pool than the one in play.
       *
       * `prepareAccount` runs before every request (so the ranking decides who
       * serves), `failoverAccount` runs after a failure (so the ranking decides
       * who to try next). Both are resolved lazily — they read pool plumbing
       * defined below — but never called before it exists: the shim only takes
       * traffic once the provider is registered, which happens after this whole
       * setup completes.
       */
      // What went upstream, in counts (issue #59). Off unless
      // `WORKBUDDY_BODY_REPORT` is set; the region is captured here because the
      // shim deliberately does not know about regions.
      //
      // The returned handle carries the upstream's `usage` back onto the SAME
      // line: the sent side is known before the request leaves, the charged side
      // only after the stream ends. One pending handle per region is enough
      // because a shim serves requests for one body at a time as far as this
      // diagnostic is concerned, and keeping the newest is the right tie-break —
      // a late measurement belongs to the most recently sent body.
      onRequestBody: (body, sourceBody) => {
        void recordBodyReport(region, body, {
          ...sourceBody === undefined ? {} : { sourceBodyJson: sourceBody },
          onError: error => ctx.logger.warn('dsh-connect-workbuddy: body report failed', error),
        })
          .then(attach => { pendingUsage = attach })
          .catch((error: unknown) => ctx.logger.warn('dsh-connect-workbuddy: body report failed', error))
      },
      // Issue #330: remember which model this region is actually using, so the
      // availability probe measures THAT one instead of a separate preference.
      onRequestModel: modelId => { lastRequestModelByRegion[region] = modelId },
      // #435 follow-up: some international models explicitly report
      // `usage.credit = 0` in the stream while the account is still billed.
      // The official per-request usage table carries the real charge, so a
      // zero-reported stream looks its figure up there.
      lookupRequestCredit,
      onCreditCorrection: credit => {
        // onUpstreamUsage already counted the stream's explicit zero. Add only
        // the settled delta so the card's total and last-turn figure agree with
        // the reply footer without double-counting positive streams.
        addSettledTurnCredit(turnCredits, credit)
      },
      onRequestUsageClaim: responseId => {
        const requestId = requestUsageIdForMessage(responseId)
        if (requestId !== undefined) requestUsageClaims.claim(requestId)
      },
      onUpstreamUsage: (usage, accountId) => {
        // Issue #320: count the turn's credits before handing the counts to the
        // body report, so the readout works whether or not reporting is on.
        if (usage !== undefined) {
          if (usage.credit !== undefined) {
            turnCredits.total += usage.credit
            turnCredits.turns += 1
            turnCredits.last = usage.credit
          } else {
            turnCredits.unknownTurns += 1
          }
        }
        pendingUsage?.(usage)
        // #411: shorten the balance blind spot after a billed turn. The helper
        // debounces per account and is a no-op unless a credit floor is set.
        if (accountId) schedulePoolCreditRefresh(region, accountId)
      },
      // #392: response-side reasoning counts complete the self-check. They are
      // attached to the same body-report line, independently of token usage.
      onStreamSummary: summary => { pendingUsage(undefined, summary) },
      // Remember a tier refusal so the model card can name it (issue #83). The
      // reply text is not enough: compaction reads the failure as a boolean and
      // renders "could not produce a useful summary", so this is the only route
      // the observation takes to a surface the user can see.
      reportRefusal: report => { recordRefusal(report) },
      cascadeGuard: () => guardFor(region),
      cascadeRetryAt: async modelId => (await chatCandidates(region, modelId)).retryAt,
      onSessionServed: (id, account) => bindings.served(region, id, account),
      paidFallbackFor: modelId => regionStateOf(current(), region).autoPaidFallback === true
        ? displayModels(current(), region).find(model => model.id === modelId)?.paidFallbackId
        : undefined,
      sessionRoute: async (session, modelId, signal, purpose) => {
        // DSH auto-review reuses the reviewed Session id but is a separate
        // caller with its own quota. A dedicated account must not inherit the
        // main session's preference, pool rotation, serving identity or
        // failover; empty configuration keeps the normal route below (#625).
        if (purpose === 'auto-review') {
          const dedicated = regionStateOf(current(), region).autoReviewAccountId ?? ''
          if (dedicated !== '') {
            signal.throwIfAborted()
            const routeAccounts = await stacks[region].store.accounts()
            const routeGuard = modelId ? guardFor(region) : undefined
            const availability = await sessionAccountAvailability({
              accounts: routeAccounts,
              probes: await readPoolProbes(region),
              credits: await readPoolCredits(region),
              resets: routeGuard && modelId
                ? await routeGuard.accountResets(modelId, routeAccounts.map(account => account.id))
                : undefined,
              poolEnabled: false,
              modelId,
            })
            if (availability.get(dedicated)?.available !== true) {
              throw new Error('Dedicated WorkBuddy auto-review account is unavailable')
            }
            const credential = await store.credentialForUse(dedicated).catch(() => undefined)
            if (credential === undefined || workbuddyAccountId(credential) !== dedicated) {
              throw new Error('Dedicated WorkBuddy auto-review account could not be resolved')
            }
            return { credential, confirm: async () => {}, accountLocked: true }
          }
        }
        // A correlation created without Host context carries only the id.
        // Recover the immutable Session header remembered from an earlier Host
        // observation (or the startup live-registry seed) before reading the
        // preference. Once recovered, follow / auto / explicit choices all use
        // the normal routing path below; an unknown header still fails closed
        // rather than guessing and bypassing an explicit binding (#607).
        if (session.header === undefined && session.meta === undefined) {
          const recovered = await bindings.recoverSession(session.id)
          if (recovered === undefined) {
            ctx.logger.warn(`dsh-connect-workbuddy: session ${session.id} has no recoverable header; refusing to guess its account route`)
            return null
          }
          session = recovered
        }
        const { choice, served, confirm } = await bindings.snapshot(region, session)
        if (choice === 'follow') return undefined
        const prefs = poolPreferencesOf(current(), region)
        if (prefs.enabled) {
          await refreshDepletedPoolCredits(region, signal)
          await ensurePoolCredits(region, signal)
        }
        const routeAccounts = await stacks[region].store.accounts()
        const routeGuard = modelId ? guardFor(region) : undefined
        const availability = await sessionAccountAvailability({
          accounts: routeAccounts,
          memberIds: new Set(prefs.memberAccountIds),
          probes: await readPoolProbes(region),
          credits: await readPoolCredits(region),
          resets: routeGuard && modelId
            ? await routeGuard.accountResets(modelId, routeAccounts.map(account => account.id))
            : undefined,
          poolEnabled: prefs.enabled,
          creditFloor: prefs.creditFloor,
          modelId,
        })
        let candidates: string[]
        if (choice === 'auto') {
          if (!prefs.enabled) {
            // Turning the pool off never enables rotation behind the user’s back.
            return undefined
          }
          const { members, retryAt } = await chatCandidates(region, modelId)
          if (retryAt !== undefined) return retryAt
          const rows = rankPool(members, Date.now(), prefs.orderAccountIds, store.rotatedAccount(), prefs.creditFloor, prefs.expiringSoonDays ?? 3)
          candidates = sessionAccountCandidates(choice, rows
            .filter(row => !row.excludedBy)
            .map(row => row.account.id), served, availability)
        } else {
          // A manual preference is a binding, not a hint. If it is no longer
          // eligible, fail closed instead of silently billing another account.
          candidates = sessionAccountCandidates(choice, [], served, availability)
        }
        for (const account of candidates) {
          signal.throwIfAborted()
          const credential = await store.credentialForUse(account).catch(() => undefined)
          if (credential && workbuddyAccountId(credential) === account) return { credential, confirm }
        }
        throw new Error('No eligible WorkBuddy session account')
      },
      prepareAccount: async (signal, modelId) => {
        await refreshDepletedPoolCredits(region, signal)
        if (!signal?.aborted) return applyPoolSelection(region, signal, modelId)
      },
      failoverAccount: (tried, modelId) => failoverAccountFor(region, tried, modelId),
      // Asked only after a request has ALREADY failed and the pool found nowhere
      // to go, so the reply can say why instead of only that it tried. It runs at
      // most once per failed request — never on a request that succeeded.
      //
      // Deliberately takes no argument from the shim: the explanation describes
      // the POOL's state, which the host can read directly, and threading the
      // tried ids through would duplicate a fact the host already holds.
      failoverShortfall: () => explainPoolShortfall(region),
      // Record what a live request learned, so the NEXT one starts from an
      // account that works instead of re-discovering this failure.
      onAccountFailure: (accountId, failure) => {
        void recordAccountFailure(region, accountId, failure)
      },
    })
    stacks[region] = { store, catalog, shim, rosterSeen }
  }

  // Answers "would switching to this account help?" after the upstream refuses
  // the selected credential. It reads a candidate credential WITHOUT touching
  // the live selection, so probing can never silently re-route billing.
  const accountUsabilityProbe = createAccountUsabilityProbe({
    store: region => stacks[region].store,
    client,
  })

  // Stamp the user's explicit image opt-in onto a model list. This is the ONLY
  // source of `multimodal`; upstream capability flags are never trusted. Applied
  // to every runtime catalog path (save, discovery, startup seed) so a model's
  // image capability is consistent across them.
  const withImageSelection = (
    models: readonly WorkBuddyModelInfo[],
    images: ReadonlySet<string>,
  ): readonly WorkBuddyModelInfo[] =>
    models.map(model => ({
      ...model,
      ...images.has(model.id) ? { multimodal: true } : { multimodal: false },
    }))

  /**
   * The image selection one region should be stamped with (issue #168).
   *
   * The saved array alone cannot answer "does this model take images?", because
   * it has two writers with different meanings: the user ticking a box (a
   * DECISION, to be kept forever) and a catalog refresh re-deriving the
   * vendor-verified defaults (a SNAPSHOT of the roster as it stood that day).
   * Stamping the snapshot marks every model the roster gained SINCE as
   * text-only, `workBuddyModelInput` then answers `['text']`, and the host
   * refuses the attachment outright — `Model "…" does not support image input`
   * (`MODEL_DOES_NOT_SUPPORT_IMAGES`) — for a model `imageDefaultFor`
   * classifies as verified-multimodal.
   *
   * So the two sides are UNIONED, each contributing exactly what it can know:
   *
   *   - the SAVED array states every model the user has ticked. A tick is
   *     honoured even where the vendor table disagrees (someone may know this
   *     account refuses images for that model).
   *   - the VENDOR TABLE states the models this build can vouch for, and is
   *     consulted only for ids the saved array says nothing about. That is what
   *     un-breaks a newcomer without touching a single decision already made.
   *
   * `imageSelectionExplicit` closes the one gap a union cannot: the array cannot
   * say whether an ABSENT id was unticked or simply did not exist yet. Once a
   * human has edited the boxes, absence is a decision again and the table stops
   * contributing at all.
   *
   * This keeps every existing shape working: an empty `imageModelIds` on a
   * never-edited region now means "the user has not chosen any" and is filled
   * from the verified list; a populated one keeps every id it carries. It is
   * deliberately NOT a hard gate on the flag alone, because the settings seam
   * (`ctx.settings.update`) is a public write path and
   * `tests/settings-integration.spec.ts` pins that writing `imageModelIds`
   * there must reach the adapter without a second "I edited it" call.
   */
  const effectiveImageIds = (
    state: ReturnType<typeof regionStateOf>,
    models: readonly WorkBuddyModelInfo[],
  ): ReadonlySet<string> => {
    const chosen = new Set(state.imageModelIds ?? [])
    if (state.imageSelectionExplicit === true) return chosen
    for (const model of models) {
      // `chosen.has` first: the saved array wins, so a model it names is never
      // added or dropped by the table.
      if (!chosen.has(model.id) && imageDefaultFor(model)) chosen.add(model.id)
    }
    return chosen
  }

  // Runtime catalog derives from the last-refreshed directory plus the user's
  // selection; an empty selection serves the whole directory so a never-
  // configured plugin still exposes models. Image input is the user's explicit
  // opt-in (`imageModelIds`) and never inferred from upstream capability flags.
  //
  // The roster to derive FROM is resolved in three steps, and the middle one is
  // what fixes issue #32. `state.lastCatalog?.length` alone treated "saved slot
  // with no directory" exactly like "never configured", so it served the STATIC
  // fallback roster — and `applySelection` then committed that over the live
  // catalog, deleting every model the live discovery had registered (the
  // user's in-use model disappeared mid-session, with no error). `liveModels`
  // is that region's currently-registered roster, passed in by `applySelection`
  // so a partial saved slot can DEMOTE to the live directory but never past it
  // to the static list. The static list stays the last resort, for the case it
  // was written for: an offline upstream with nothing discoverable at all.
  //
  // ISSUES #114 AND #115 CHANGE THE FIRST STEP. The saved directory used to
  // WIN over the live roster, which froze the roster at a stale snapshot
  // forever: a model the upstream added (`deepseek-v4.1-flash` on the CN
  // roster) could never reach the user, because the only thing that wrote
  // `lastCatalog` was the card's explicit save, and the card saved the SAVED
  // directory back. The saved directory is now the user's NAMES, and the live
  // roster is the CAPABILITIES — see `src/catalog-sync.ts`.
  const configuredModels = (
    value: Config,
    region: WorkBuddyRegion,
    liveModels: readonly WorkBuddyModelInfo[] = [],
  ): readonly WorkBuddyModelInfo[] => {
    const state = regionStateOf(value, region)
    // `keepLoadLevel` is ON: this is the RUNTIME roster, and the load badge
    // the model picker draws lives here. The card's directory drops it (see
    // `displayModels`), because load is never persisted.
    const roster = resolveRoster(state.lastCatalog ?? [], liveModels, region, { keepLoadLevel: true })
    // `canDisableThinking` must be carried into `lastCatalog` by the card's
    // save or the next load loses it and withdraws `off` from every model
    // (the same mechanism as `imageModelIds` / `multimodal`); so stamp the
    // effective value on top of the image stamp, then let the user's selection
    // decide the final answer.
    const declared = withImageSelection(
      deriveCatalog(roster, new Set(state.enabledModelIds ?? []), state.contextBudgets ?? {}),
      // #168: seeded from the vendor table while the user has never edited the
      // boxes. The SET is computed from the roster this call is about to serve,
      // not from the stored array, so a model the roster gained since the last
      // refresh is stamped on its own verified capability instead of on its
      // absence from a stale snapshot.
      effectiveImageIds(state, roster),
    )
    // A refusal observed at request time is an OBSERVATION about the model, so it
    // is stamped beside the table's verdict — the card shows both, and one
    // cannot be mistaken for the other (issue #83).
    const stamped = withEffectiveOff(declared, new Set(savedOffModelIds(state, declared)))
    return stamped.map(model => model.reasoning === undefined || lastRefusalFor(model.id) === undefined
      ? model
      : { ...model, reasoning: { ...model.reasoning, refusesOff: true } })
  }

  /**
   * The region's `off` selection as a Set (issue #34).
   *
   * `undefined` means "the user has never saved" — seed from the built-in rule
   * so the checkbox is ticked correctly on first read. An explicit `[]` means
   * the user UNticked everything and must stay empty: `regionStateOf` reads the
   * raw stored slot, so `undefined` and `[]` are distinguishable here, and
   * collapsing them would silently re-enable every model on the next load.
   */
  const savedOffModelIds = (
    state: ReturnType<typeof regionStateOf>,
    roster: readonly WorkBuddyModelInfo[],
  ): readonly string[] =>
    state.offModelIds ?? defaultOffModelIds(roster)
  // What the card displays: this region's last-refreshed directory, so the user
  // re-reads the current catalog rather than a stale saved snapshot. Same
  // three-step roster as `configuredModels` (issue #32): a saved slot that lost
  // its directory must show the LIVE catalog, not the static fallback, or the
  // card reports the user's in-use model as withdrawn ("已下架") while the
  // runtime is still serving it.
  //
  // ISSUES #114/#115: the saved directory no longer SUPPRESSES the live
  // roster. The card used to list the saved snapshot, so a stale snapshot
  // kept a newly added upstream model invisible AND kept a model with no
  // `reasoning` block listed with no thinking tiers. The live roster is now
  // merged OVER the saved one — the card shows what the upstream actually
  // offers, and the user's own models are still kept.
  const displayModels = (value: Config, region: WorkBuddyRegion): readonly WorkBuddyModelInfo[] => {
    const state = regionStateOf(value, region)
    // Routers are dropped at every read, not just in the fresh roster. A
    // `lastCatalog` saved by an earlier version still names `auto` /
    // `default-model`, and this snapshot is what the card lists — so without
    // the filter the row would survive the upgrade and only vanish at the next
    // refresh, which reads as "the fix did not work".
    //
    // ⚠️ ONLY WHEN THAT ROSTER IS REALLY LIVE (issue #214). `current()` is
    // seeded with the STATIC fallback table by the constructor, and
    // `resolveRoster` cannot tell a static list from an upstream answer (it
    // only sees a non-empty array). Passing it unconditionally made the built-in
    // table speak as the upstream:
    //
    //   - `overlayLiveCapabilities` gives the live side ownership of
    //     `creditMultiplier` / `reasoning` / `supportsImages`, so a table that
    //     declares one of those overrides the user's saved value. THIS IS THE
    //     #214 PRICE BUG; the table's captured rates are what actually did the
    //     damage, and they are gone (see `src/catalog.ts`).
    //   - `mergeRoster` lists the live roster FIRST and appends saved-only
    //     models, so the card's directory was led by a placeholder roster.
    //
    // `applySelection` was fixed for this in 5.18.0; this reader was not, which
    // is why the report survived the upgrade. The guard is now defence in depth
    // rather than the fix: the table asserts no live-owned field, so it is not
    // observable today (the regression test says so explicitly). It stays
    // because the next field someone adds to that table would otherwise
    // silently start overriding a saved value again — which is exactly how
    // this issue began.
    const live = stacks[region]?.catalog?.hasLiveRoster() === true
      ? stacks[region].catalog.current()
      : []
    // `keepLoadLevel` is OFF: this is the card's DIRECTORY, and the load level
    // is a fact about this minute that is deliberately never persisted (see
    // `src/busy.ts`). The card reads the level from a separate map instead —
    // `liveBusyLevels` — so two sources cannot disagree.
    return resolveRoster(state.lastCatalog ?? [], live, region)
  }

  /**
   * The load levels of the LIVE roster, keyed by model id.
   *
   * A SEPARATE read on purpose. `displayModels()` prefers the SAVED
   * `lastCatalog` (it is what the card edits), and a saved roster carries no
   * load level — load is not persisted, see `src/busy.ts`. So the card cannot
   * get the level from the model list it already has; it needs the live roster
   * beside it.
   *
   * Returning a MAP (not a merged roster) keeps the two apart: the card's list
   * stays the saved one the user edits, and the badge is a decoration that may
   * be absent for a model the probe did not answer for.
   */
  const liveBusyLevels = (region: WorkBuddyRegion): Record<string, WorkBuddyBusyLevel> => {
    const live = stacks[region]?.catalog?.current() ?? []
    const levels: Record<string, WorkBuddyBusyLevel> = {}
    for (const model of live) {
      if (model.busyLevel !== undefined) levels[model.id] = model.busyLevel
    }
    return levels
  }

  /**
   * The most recent request whose foreign thinking blocks were dropped
   * (issue #147).
   *
   * Process-local and last-wins, deliberately: this is DIAGNOSTIC state that
   * answers "why did my answer look like working notes", and it is only read by
   * the status endpoint. Persisting it would let a stale turn from yesterday
   * explain a session that has since been fixed — the whole point is that the
   * reader is looking at the turn that just happened. It forgets on restart,
   * which is the natural expiry for "what this process removed recently".
   *
   * Declared HERE rather than inside the adapter mount because the status route
   * is registered outside that callback and must be able to read it.
   */
  let latestForeignThinking: { blocks: readonly ForeignThinkingBlock[], atMs: number } | undefined

  let current = () => config
  let invalidateCatalog = (): void => {}
  registerCascadeWait(ctx, () => !!guardFor('cn') && regionStateOf(current(), 'cn').pool?.autoWaitForReset === true)

  /**
   * Issue #332: the plugin opt-in also points the host's `web.searchProvider`
   * at our provider. These are declared here (before both the search
   * registration block and the settings inject) so either can drive the sync.
   * `webSettings` stays undefined until the optional settings service appears.
   */
  let webSettings: (SettingsShapes & {
    describe?(): readonly { ns: string, revision: number, user?: Record<string, unknown>, base?: Record<string, unknown> }[]
    mutate?(ns: string, ops: readonly SettingsPathOp[], expectedRevision?: number): Promise<unknown>
  }) | undefined
  /** True only while WE own the host's searchProvider — gates restoration. */
  let hostProviderTakenOver = false
  /** Last takeover result, surfaced to the card so a silent failure cannot keep billing the old provider. */
  let webSearchTakeoverState: 'ok' | 'failed' | 'not-attempted' = 'not-attempted'
  let syncWorkBuddySearch = (): void => {}

  /**
   * 渠道门拒绝（`channel_reject` / 11128）之后的自动「继续」。
   *
   * 挂在这里而不是 adapter 里，理由是**它要的是一个新回合**：adapter 只看得到
   * 一次请求，`channel_reject` 在同一个请求内已经跑完三级救援阶梯，再在那一层
   * 重发就是把被拒的字节原样再送一遍。宿主把这一轮判死之后才追加 `turn/end`，
   * 而新回合会让宿主重新组装 surface —— 那才是 `docs/PINNED-11128-RETRY.md`
   * 里「把这条消息再发一次」真正做的事。
   *
   * 会花真实请求，所以开关默认关闭，且只在用户显式打开后才读配置（见
   * `channelContinueSettingsOf`：只有 `=== true` 算开启）。
   */
  const disposeChannelContinue = installChannelContinue({
    // 活值：用户拨动开关之后，下一次失败立刻按新值处置，不必重载插件。
    getConfig: () => {
      const block = unwrapVolatile(current().channelRejectContinue) as
        | { enabled?: unknown, maxConsecutive?: unknown, text?: unknown }
        | undefined
      return channelContinueSettingsOf(block?.enabled, block?.maxConsecutive, block?.text)
    },
    // 每次发送时现取 agent：用户可能在两次失败之间关掉了会话，而缓存的 agent
    // 引用会 followup 到一个已经不在的会话上。
    getAgent: sessionId => {
      const agents = (ctx as unknown as { get(service: string): unknown }).get('agents') as
        | { get(id: string): ContinueAgent | undefined }
        | undefined
      return agents?.get(sessionId)
    },
    log: message => { ctx.logger.warn(`dsh-connect-workbuddy: ${message}`) },
    // `session/event` 是宿主事件，本插件没有 `@deepseek-ai/dsh-session` 这条
    // peer 依赖（也不该有，只为一条监听引入它不划算）。鸭子类型的 cast 只在这
    // 一行，引擎本身因此可以在没有宿主包的测试里逐条验证。
    //
    // 返回值的真实类型是 `() => boolean`（「取消时它是否还在」），这里照实写：
    // 声明成 `() => void` 也是可赋值的，但那条断言会骗过将来的一次重构，让
    // 「退订失败」这个信息从类型上消失。
    onSessionEvent: listener =>
      (ctx as unknown as {
        on(name: string, handler: (session: unknown, event: unknown) => void): () => boolean
      }).on('session/event', listener),
  })
  ctx.effect(() => () => { disposeChannelContinue() })

  /**
   * REPAIR a region's saved directory against the live upstream roster.
   *
   * ISSUES #114 AND #115, THE PERSISTED HALF. The read side now serves the
   * live roster (see {@link resolveRoster}), but the SAVED directory would
   * still hold the stale snapshot — and the card's save writes the saved
   * directory back, so the stale snapshot would outlive the fix and could be
   * written back over the healed one. So the directory is repaired once, when
   * the live roster lands.
   *
   * WHAT IS WRITTEN: the live roster merged over the saved one, so a newly
   * added upstream model enters the directory and the user's own models stay.
   * `enabledModelIds` is NOT touched — the selection is its own field, and a
   * model leaving the upstream roster must not lose its tick.
   *
   * WHEN IT IS WRITTEN: only when the fingerprint actually differs, so a
   * profile that is already in agreement is never written to. Without that
   * guard every startup would write, and a write per startup is a write storm
   * on a profile the user opens often.
   *
   * THE FALLBACK-SNAPSHOT CASE. A directory that is byte-identical to the
   * static fallback table was never a user's selection — it is the plugin's
   * own placeholder that came back as if the user had chosen it (issue
   * #114's root cause). It is replaced by the live roster outright.
   *
   * FAIL-SOFT: a repair that cannot be written is not a reason to fail a
   * request. The read side is already correct without it, so the repair is
   * an optimisation that heals the profile, never a precondition.
   */
  const repairRegionCatalog = async (
    region: WorkBuddyRegion,
    live: readonly WorkBuddyModelInfo[],
    options: { readonly strict?: boolean } = {},
  ): Promise<void> => {
    if (live.length === 0) return
    const state = regionStateOf(current(), region)
    const saved = state.lastCatalog ?? []
    // A saved directory that is the static fallback table is not a selection.
    // The load level is dropped either way: it is a fact about this minute and
    // the saved directory must never carry one (`src/busy.ts`), and an
    // explicit `undefined` would fail the settings write's strict JSON codec.
    const repaired = (isUnconfiguredFallbackSnapshot(saved, region)
      ? withoutRouters(live)
      : repairedCatalog(saved, live)
    ).map(model => {
      if (model.busyLevel === undefined) return model
      const { busyLevel: _dropped, ...rest } = model
      return rest as WorkBuddyModelInfo
    })
    if (repaired.length === 0) return
    // The fingerprint compares what MATTERS (ids, capability fields), so a
    // directory that differs only in a load level or a promo badge is not
    // rewritten — those are not persisted anyway.
    //
    // A CORRUPTED FIELD IS WRITTEN EVEN WHEN THE DIRECTORY AGREES (the "restart
    // reset" report). The repair is also the only writer that replaces the whole
    // `regions` field with a freshly merged map, so it is the one place that can
    // clean out the sibling-field copies an older build wrote in. Gating that on
    // the model directory alone would leave every in-agreement profile dirty
    // forever — which is precisely the shape that made the pool look unsaved,
    // outliving the fix that stopped producing it. One write per corrupted
    // profile: after it lands, the field is clean and this branch stops firing.
    const directoryDiffers = catalogFingerprint(repaired) !== catalogFingerprint(saved)
    if (!directoryDiffers && !regionsFieldIsCorrupt(current().regions)) return
    try {
      await writeRegionCatalog(hostSettings(), settingsNs, region, repaired)
    } catch (error: unknown) {
      // STRICT means the caller PROMISED this write (issue #214). The refresh
      // route answers "here are the fresh prices, and they are recorded"; if the
      // recording failed, a 200 would be a lie the user acts on — they would
      // close the card believing the new rate was saved. Such a caller gets the
      // error and reports it, instead of a log line nobody reads.
      if (options.strict === true) throw error
      // The read side already serves the live roster, so a failed automatic
      // repair costs nothing but the profile's own tidiness. Log and move on.
      ctx.logger.warn(
        `dsh-connect-workbuddy: could not repair the ${region} model directory against the live roster`,
        error,
      )
    }
  }

  /**
   * The Host's settings service, or `undefined` when it is not available.
   *
   * Read through `ctx.get` at the moment of the write rather than sampled
   * once during `apply`: the service is optional on some hosts, and a
   * snapshot taken too early would be `undefined` forever.
   */
  const hostSettings = (): HostSettingsService | undefined =>
    (ctx as unknown as { get?: (name: string) => unknown }).get?.('settings') as HostSettingsService | undefined

  /**
   * Clean a `regions` field a previous version corrupted, once, at boot.
   *
   * The corruption itself is fixed at the source (`src/catalog-write.ts`) and the
   * read paths heal in memory, so a dirty profile is CORRECT long before this
   * runs — but it stays dirty in the file, and the next save would carry the
   * debris forward. The catalog repair writes the same clean shape, yet it only
   * runs when a live roster arrives: a disabled region, an unreachable upstream
   * or an empty answer would leave the wreckage in place for as long as those
   * conditions hold. This needs no upstream at all.
   *
   * FAIL-SOFT, exactly like the repair: the read side is already right, so a
   * write that cannot land costs tidiness and nothing else.
   */
  const healRegionsFieldIfCorrupt = async (): Promise<void> => {
    try {
      await healRegionsField(hostSettings(), settingsNs)
    } catch (error: unknown) {
      ctx.logger.warn(
        'dsh-connect-workbuddy: could not clean the shape of the regions setting',
        error,
      )
    }
  }

  /**
   * Legacy migration for the pre-split single `accountId`: its region is
   * resolved once from the local account scan and the selection is then
   * attributed to that region ONLY — the other region keeps its documented
   * default (follow the app's current sign-in) instead of silently inheriting
   * a selection that belongs to the other side of the split.
   */
  let legacyAccountRegion: WorkBuddyRegion | undefined
  const effectiveAccountFor = (region: WorkBuddyRegion, value: Config): string | undefined =>
    selectAccountFor(region, value, legacyAccountRegion)

  const discoverModels = async (
    region: WorkBuddyRegion,
    signal?: AbortSignal,
  ): Promise<WorkBuddyCatalogRead> => {
    const credential = await stacks[region].store.resolve()
    // The user's own selection rides along with the refresh. The upstream
    // roster may drop a model the user is running (the app channel's `cli`
    // roster dropped `minimax-m2.7` on 2026-10-21), and the runtime catalog
    // filters the roster by that selection — so without the kept ids a
    // refresh would silently withdraw the model the user is on, which is the
    // exact failure issue #32 was filed for. The document still publishes it
    // and the chat endpoint still answers for it, so it stays in the roster.
    //
    // ⚠️ THE KEEP CONTRACT IS PER DOCUMENT (issue #288). The kept ids are
    // re-added only when the SAME document still publishes them, so a read
    // that fell back to the other document drops the rows that document does
    // not carry. That is why the answer is a READ and not a bare roster: the
    // caller has to know the directory is partial.
    const keep = regionStateOf(current(), region).enabledModelIds ?? []
    return client.fetchModels(credential, signal, keep)
  }

  /**
   * The runtime roster an upstream read answers with.
   *
   * ISSUE #288. A DEGRADED read — one of the product documents was refused (a
   * rate limit, a transport error) and the other one answered — is NOT the
   * upstream's whole offer: it is missing every row the refused document
   * published. So the SAVED directory fills that gap, and the roster is the
   * union of the two — the same shape `applySelection` builds through
   * {@link resolveRoster}, and the same rule issue #32 states: a refresh must
   * never withdraw a model the user is on.
   *
   * The rule itself lives in {@link rosterOfRead}, next to the merge it uses,
   * so the runtime, the discovery answer and the card's refresh cannot drift
   * into answering three different things.
   */
  const rosterOfReadFor = (
    region: WorkBuddyRegion,
    read: WorkBuddyCatalogRead,
  ): readonly WorkBuddyModelInfo[] =>
    rosterOfRead(regionStateOf(current(), region).lastCatalog ?? [], read)
  /**
   * Record a refresh the card just asked for (issue #214).
   *
   * The reported bug, in one sentence: the refresh button was the only code
   * path that read the CURRENT upstream prices, and it discarded them. So the
   * fresh numbers were visible only inside the response to that one press —
   * the card went on rendering `displayModels()` (the saved directory) and the
   * runtime went on serving the catalog built at startup, which is why the
   * reporter saw 0.69 from `models/refresh` and 0.79 from `usage` on the same
   * host at the same moment.
   *
   * TWO WRITES, and they are deliberately different:
   *
   *   1. the live CATALOG, so the running provider and the picker's price
   *      labels follow the upstream immediately — this is the in-memory answer
   *      the user was looking at when they pressed the button;
   *   2. the saved DIRECTORY, through the Host's merge, so the price survives
   *      the settings card being closed and the harness being restarted.
   *
   * What is NOT written is the user's selection. `enabledModelIds`,
   * `imageModelIds`, `contextBudgets` and `defaultThinkingEfforts` remain the
   * card's DRAFT until Save — the card's own refresh handler re-maps them onto
   * the fresh rows and keeps them dirty, and the reporter's report shows the
   * draft list containing models that were not ticked. Committing them here
   * would turn one press of "refresh" into an unrequested "save".
   *
   * `origin: 'upstream'` on the catalog write is correct and load-bearing: this
   * roster IS a fresh upstream answer, which is what lets `hasLiveRoster()`
   * become true and every other reader stop mistaking the static table for the
   * upstream (see `displayModels`).
   */
  const persistRefreshedModels = async (
    region: WorkBuddyRegion,
    read: WorkBuddyCatalogRead,
  ): Promise<void> => {
    catalogRefreshEpoch[region] = (catalogRefreshEpoch[region] ?? 0) + 1
    const models = rosterOfReadFor(region, read)
    if (models.length === 0) return
    const state = regionStateOf(current(), region)
    // Derive the runtime roster from the SAME rules the startup refresh uses,
    // so a mid-session refresh and a restart land on the same catalog. Without
    // this the two writers would disagree about the image seed and the `off`
    // stamp, and which one you got would depend on whether you had pressed a
    // button since starting the harness.
    const next = withEffectiveOff(
      withImageSelection(
        deriveCatalog(models, new Set(state.enabledModelIds ?? []), state.contextBudgets ?? {}),
        effectiveImageIds(state, models),
      ),
      new Set(savedOffModelIds(state, models)),
    )
    // The degradation rides along with the roster (issue #288): a directory
    // read from the surviving document is a partial answer, and the card has
    // to be able to say so. `origin: 'upstream'` because this roster IS the
    // upstream's answer — a degraded one, but still the upstream's.
    stacks[region].catalog.set(next, 'upstream', read.degraded)
    invalidateCatalog()
    // The DIRECTORY. `repairRegionCatalog` is the one writer that knows the
    // merge (it preserves the other region and this slot's sibling fields,
    // drops the never-persisted `busyLevel`, and skips the write when the
    // fingerprint already agrees). Reusing it rather than writing here keeps
    // one definition of "what a correct directory looks like".
    //
    // The RAW answer goes in, not the derived roster: the repair merges the
    // saved directory over it, so the rows the refused document published are
    // kept with the capabilities they were saved with — a degraded read must
    // not shrink the directory either (issue #288).
    //
    // `strict` because THIS call is the answer to a user's click: the route
    // reports the fresh prices on the strength of this write, so a swallowed
    // failure would produce a 200 for a save that did not happen — the exact
    // class of bug being fixed here.
    await repairRegionCatalog(region, read.models, { strict: true })
  }

  /**
   * Re-read the upstream PRICES and apply them to what this region already has.
   *
   * THE DERIVATIVE OF A REFRESH, and the ONE implementation behind both callers:
   * the card's "refresh now" button and the background timer. One entry point
   * means the two cannot drift into answering different things.
   *
   * WHAT IT DOES NOT DO, and why that is the whole point: it never runs
   * `repairRegionCatalog`, never merges a roster, and never writes the user's
   * selection. {@link withLiveMultipliers} intersects the saved directory with
   * the live answer and touches only `creditMultiplier` / `promos`, so a
   * scheduled run cannot add a model to the picker, withdraw one the user is
   * running, or clear a tick.
   *
   * A DEGRADED READ IS STILL APPLIED, deliberately. When one product document is
   * refused (issue #288) the surviving one still publishes current prices for
   * every row it carries, and applying those is strictly better than keeping stale
   * ones. The models the refused document owned simply keep their saved values —
   * `withLiveMultipliers` skips ids the answer does not mention — and the answer
   * reports `degraded` so the card can say the refresh was partial instead of
   * claiming a complete one.
   *
   * THE RUNTIME CATALOG IS REPRICED TOO, and only when it holds a LIVE roster.
   * Re-deriving it from the saved directory would be wrong here: the runtime
   * roster may legitimately hold rows the saved directory does not (a model the
   * user never saved), and rebuilding it would withdraw them. Repricing it in
   * place changes exactly the same two fields and no rows.
   *
   * @returns how many SAVED rows changed, and whether the answer was partial.
   */
  const refreshMultipliersFor = async (
    region: WorkBuddyRegion,
    signal?: AbortSignal,
  ): Promise<{ readonly changed: number, readonly degraded: boolean }> => {
    const read = await discoverModels(region, signal)
    if (read.models.length === 0) return { changed: 0, degraded: read.degraded !== undefined }
    // #336 P1: read + reprice + write happen under ONE region lock. Reading
    // `saved` here and computing `repriced` before enqueuing used to race a
    // startup repair: a newly added model could land between the read and the
    // enqueued write, and the stale reprice would overwrite (drop) it.
    // The writer now re-reads the latest catalog inside the lock and returns
    // the actual changed count. Not `strict`: a scheduled refresh that could
    // not persist has still repriced the running process — a settings-file
    // problem must not fail a background tick.
    let changed = 0
    try {
      changed = await writeRegionRepricedCatalog(hostSettings(), settingsNs, region, read.models) ?? 0
    } catch (error: unknown) {
      ctx.logger.warn(
        `dsh-connect-workbuddy: could not save the ${region} repriced model directory`,
        error,
      )
    }
    const catalog = stacks[region].catalog
    if (catalog.hasLiveRoster()) {
      const runtime = catalog.current()
      if (runtime.length > 0) {
        const runtimeRepriced = withLiveMultipliers(runtime, read.models)
        if (runtimeRepriced !== runtime) {
          // `origin: 'derived'` — NOT `'upstream'`. This is a reprice of the
          // roster already on screen, not a new upstream answer: it must not
          // claim the roster is complete (a saved-only row is still in it) and
          // must not clear a degradation an earlier read established. `derived`
          // leaves both facts exactly as they were.
          catalog.set(runtimeRepriced, 'derived')
          invalidateCatalog()
        }
      }
    }
    return { changed, degraded: read.degraded !== undefined }
  }
  /**
   * The region's MEDIA models, cached briefly for the card's read-only roster.
   *
   * Two callers ask the same question — the image tool (to validate a model
   * argument) and the card's roster block (to SHOW what exists) — and both get
   * the same answer from the same free GET. The cache exists because the card
   * re-reads it on every settings render, not because the answer is expensive.
   *
   * Region-keyed, and a failure is NOT cached: a gateway hiccup must not make
   * the roster read "no models" for five minutes.
   */
  const mediaCaches = new Map<WorkBuddyRegion, { readonly at: number; readonly models: readonly WorkBuddyMediaModel[] }>()
  const readMediaModels = async (
    region: WorkBuddyRegion,
    options?: { readonly signal?: AbortSignal; readonly refresh?: boolean },
  ): Promise<readonly WorkBuddyMediaModel[]> => {
    const cached = mediaCaches.get(region)
    const now = Date.now()
    if (options?.refresh !== true && cached !== undefined && now - cached.at < MEDIA_MODEL_TTL_MS) {
      return cached.models
    }
    const credential = await stacks[region].store.resolve()
    const models = await client.fetchMediaModels(credential, options?.signal)
    mediaCaches.set(region, { at: Date.now(), models })
    return models
  }

  /**
   * Stamp each model's LIVE load level onto the runtime roster.
   *
   * Deliberately NOT part of {@link discoverModels}: that reader feeds the
   * settings card's "Refresh from WorkBuddy" draft, which is SAVED into
   * `lastCatalog` — and a saved load level is a lie the moment the settings page
   * is closed (`src/busy.ts`). So the level is stamped only on the path that
   * builds the RUNTIME catalog, and it dies with the process.
   *
   * Fail-soft on purpose: a refresh that cannot read the load probe still
   * delivers the roster. Losing a badge is nothing; losing the model list
   * because a 5-second probe timed out would be the same defect this plugin
   * spends most of its comments avoiding.
   */
  const withBusyLevels = async (
    region: WorkBuddyRegion,
    models: readonly WorkBuddyModelInfo[],
    signal?: AbortSignal,
  ): Promise<readonly WorkBuddyModelInfo[]> => {
    if (models.length === 0) return models
    try {
      const credential = await stacks[region].store.resolve()
      const levels = await client.fetchModelBusy(credential, models.map(model => model.id), signal)
      return levels.size === 0 ? models : attachBusyLevels(models, levels)
    } catch (error: unknown) {
      ctx.logger.warn(
        'dsh-connect-workbuddy: model load probe unavailable; refreshing the roster without load levels',
        error,
      )
      return models
    }
  }

  /**
   * Re-stamp the LIVE load levels onto a roster that was just recomputed.
   *
   * WHY A REPLAY NEEDS THIS. `configuredModels()` rebuilds the roster from the
   * SAVED `lastCatalog`, and a saved roster has no load level in it — load is
   * deliberately not persisted (`src/busy.ts`: a cached level is a lie the
   * moment the settings page closes). So every config change — switching
   * region, changing the model selection, toggling a level, moving an account —
   * used to wipe the badges that were on screen a second earlier, and the user
   * saw "极度拥堵" appear and then vanish without touching the upstream at all.
   *
   * The fix is to ask again rather than to remember: the probe is read-only,
   * free, and answers in ~190 ms for the whole roster. Keeping the level out
   * of disk is the point, so the honest place to get it back is the upstream.
   *
   * Fail-soft, like the other probe: a level that cannot be read is a missing
   * badge, never a missing model list.
   */
  const restampBusyLevels = async (
    region: WorkBuddyRegion,
    models: readonly WorkBuddyModelInfo[],
  ): Promise<readonly WorkBuddyModelInfo[]> => {
    if (models.length === 0) return models
    try {
      const credential = await stacks[region].store.resolve()
      const levels = await client.fetchModelBusy(credential, models.map(model => model.id))
      return levels.size === 0 ? models : attachBusyLevels(models, levels)
    } catch (error: unknown) {
      ctx.logger.warn(
        'dsh-connect-workbuddy: load probe unavailable while re-applying the selection; the roster keeps no load levels',
        error,
      )
      return models
    }
  }

  /** Push the current config into every region's store selection and catalog. */
  const applySelection = (value: Config): void => {
    const authFile = unwrapVolatile(value.authFile)
    for (const region of REGION_KEYS) {
      stacks[region].store.setDesktopPath(authFile)
      stacks[region].store.selectAccount(effectiveAccountFor(region, value))
      // Hand the region's CURRENT roster in as the fallback for a saved slot
      // that lost its directory: a partial save must not be able to replace a
      // live catalog with the static one (issue #32). Read before `set`, which
      // is what keeps this from observing the write it is about to make.
      //
      // ⚠️ ONLY when that roster is really live. `catalog.current()` returns the
      // static fallback until the first refresh lands, and `resolveRoster` cannot
      // tell a static list from a live one (it only sees a non-empty array). So
      // passing it unconditionally let a settings write that arrives BEFORE the
      // first refresh copy the static roster into the catalog as if it were
      // upstream — reopening issue #32 from the other side. `hasLiveRoster()`
      // is the discriminator; without a live roster the region's saved slot is
      // resolved on its own, which is the pre-refresh behaviour it wants anyway.
      const liveRoster = stacks[region].catalog.hasLiveRoster() ? stacks[region].catalog.current() : []
      stacks[region].catalog.set(configuredModels(value, region, liveRoster), 'derived')
    }
    invalidateCatalog()
    // The replay above rebuilt each roster from the SAVED directory, which
    // carries no load level (see `restampBusyLevels`). Ask the upstream again
    // so the badges survive a settings change instead of blinking out. This runs
    // AFTER the synchronous work on purpose: the roster must be published
    // first, so the model list is never held hostage to a probe.
    for (const region of REGION_KEYS) {
      void (async () => {
        // `origin: 'derived'` on purpose: this re-stamps load levels onto the
        // roster `applySelection` just derived; it is NOT a fresh upstream
        // answer. Marking it live would let the static fallback (which the
        // roster can still be, before the first refresh) claim to be live —
        // the same mistake the loop above was fixed for.
        const live = await restampBusyLevels(region, stacks[region].catalog.current())
        if (live.length === 0) return
        stacks[region].catalog.set(live, 'derived')
        invalidateCatalog()
      })()
    }
    syncRegionRegistration(value)
    // The image tool is gated on this same region switch, and the switch is a
    // volatile field: the loader only broadcasts it, it does not re-apply. So
    // the tool is registered/unregistered HERE, on the same call that moves the
    // routes, or it would follow a stale answer.
    syncImageTool(value)
    // The video tool is gated on the same region switch, for the same reason
    // as the image tool: the switch is volatile, so it must follow HERE.
    syncVideoTool(value)
    // The CLI route reads its settings the same way: `cliBridge` is volatile, so
    // turning it on arrives through this same call and the surfaces have to
    // follow here (they cannot re-apply).
    syncCliBridge(value)
    void refreshRegionUsability()
  }

  /**
   * Tell each catalog whether its region has ANY local sign-in, so a region the
   * user has no account for advertises nothing instead of a roster that can
   * only 401 (issue #12).
   *
   * `accounts()` is the right source rather than the SELECTED credential: an
   * orphaned saved id must not blank a region that still has other sign-ins to
   * fall back on, and a region the user deliberately cleared must come back to
   * life the moment its first account appears.
   *
   * Deliberately fire-and-forget and idempotent — it runs on every settings
   * change, and `setRegionUsable` reports whether anything moved so a
   * no-change pass costs nothing beyond the scan. A failed scan leaves the
   * previous answer alone (the catalog starts permissive), so a transient
   * filesystem error never blanks a working region.
   */
  const refreshRegionUsability = async (): Promise<void> => {
    for (const region of REGION_KEYS) {
      let accounts
      try {
        accounts = await stacks[region].store.accounts()
      } catch (error) {
        ctx.logger('workbuddy').warn('region usability scan failed for %s: %s', region, error)
        continue
      }
      const changed = stacks[region].catalog.setRegionUsable(accounts.length > 0)
      if (changed) invalidateCatalog()
    }
  }

  /**
   * Live registration handles per region, filled once the shim is listening.
   * A disabled region holds ZERO routes while staying registered: DSH allows
   * `replace([])` for exactly this case ("a settings section that emptied holds
   * zero routes while staying registered"), which is what makes the on/off
   * switch reversible without a restart. Withdrawing the adapter route is what
   * actually removes the region's models from DSH's model picker — hiding the
   * card tab alone would leave every model selectable.
   */
  const registration: Record<WorkBuddyRegion, {
    adapter?: AdapterRegistrationHandle
    directory?: DirectoryRegistrationHandle
  }> = { cn: {}, global: {} }

  /**
   * Publish each region's on/off state to the harness (issue #11-style region
   * switch). Both swaps are single synchronous sections, so no request can
   * observe a half-applied state, and `replace` announces itself through
   * `llm/adapters-updated`, which is what makes third-party consumers drop the
   * region too. No-op until the shim has registered; `applySelection` runs again
   * on every card write (and once more after registration completes), so a
   * toggle lands immediately.
   */
  const syncRegionRegistration = (value: Config): void => {
    // Each region owns its OWN adapter registration, so a per-region replace is
    // exactly that region's complete route set.
    for (const region of REGION_KEYS) {
      registration[region].adapter?.replace(regionEnabled(value, region) ? [WORKBUDDY_PROVIDERS[region]] : [])
    }
    // The directory is ONE registration holding BOTH entries: `replace` sets the
    // complete entry set, so it is called once with the full enabled list.
    // Replacing per region would make the last region win and silently drop the
    // other's entry — a disabled region would take its enabled sibling with it.
    registration.cn.directory?.replace(REGION_KEYS
      .filter(region => regionEnabled(value, region))
      .map(region => ({
        provider: WORKBUDDY_PROVIDERS[region],
        displayName: WORKBUDDY_PROVIDER_DISPLAY_NAMES[region],
        settingsNs,
        settingsPath: [],
        declared: false,
      })))
  }

  type ToolOptIn = 'imageToolEnabled' | 'videoToolEnabled'

  /**
   * 每次调用现挑区、现解析凭据：用户在两次调用之间换账号或关掉某区都要生效。
   * `optIn` 必须是该工具自己的逐区开关 —— 生图不能借用视频已授权的区，否则绕过
   * 用户按区做出的授权。
   */
  const toolCredential = (optIn: ToolOptIn) => async (): Promise<WorkBuddyCredential | undefined> => {
    const live = current()
    let readOnlyError: unknown
    for (const region of REGION_KEYS) {
      if (!regionEnabled(live, region)) continue
      if (regionStateOf(live, region)[optIn] !== true) continue
      // ISSUE #351: 媒体工具取凭据前和聊天请求一样按池排序选号。这样只发
      // 生图/生视频、从不发聊天的 profile 也会得到池选中的账号，而不是
      // 一直退回桌面 App 当前登录的那个（可能是 0 积分账号）。
      await applyPoolSelection(region).catch(() => undefined)
      try {
        return await stacks[region].store.resolve()
      } catch (error: unknown) {
        if (isReadOnlyCredentialError(error)) readOnlyError = error
        continue
      }
    }
    if (readOnlyError !== undefined) throw readOnlyError
    return undefined
  }

  /**
   * ISSUE #351: 媒体工具在「额度耗尽 / 限流」后换下一个池内账号。
   *
   * 先把这次失败写回账号池（这样下一次选号会避开它，和聊天路径同一套测量），
   * 再从池里挑一个没试过的账号。返回 undefined 表示没得换，工具就把原错误
   * 抛给用户。只由媒体工具的 deps 调用，不改聊天路径。
   */
  const mediaFailover = (optIn: ToolOptIn) => async (
    failed: WorkBuddyCredential,
    code: string,
    triedAccountIds: readonly string[] = [],
  ): Promise<WorkBuddyCredential | undefined> => {
    const region = regionOf(failed.domain)
    if (!regionEnabled(current(), region) || regionStateOf(current(), region)[optIn] !== true) {
      return undefined
    }
    const status = code === 'OUT_OF_CREDIT' ? 400 : 429
    const kind: UpstreamErrorKind = code === 'OUT_OF_CREDIT' ? 'hard_credit' : 'soft_rate'
    // message 带上可识别的 code，让 recordAccountFailure → outcomeOfFailure 判对
    // （out-of-credit / rate-limited），不要落进 failed/unavailable。
    const message = code === 'OUT_OF_CREDIT'
      ? 'code 14018: 额度用尽，请购买加量包'
      : 'HTTP 429: soft rate limit'
    // #358：账号池的账号标识是 vault id，不是 credential.uid（UUID）。用 uid 会让
    // recordAccountFailure 的 members 校验与 failoverAccountFor 的 tried 比对全部落空，
    // 池首失败账号永远换不走。与聊天路径统一用 workbuddyAccountId。
    const failedAccountId = workbuddyAccountId(failed)
    await recordAccountFailure(region, failedAccountId, { status, kind, message })
    // 传全部已试过的账号，避免两个都额度耗尽时 A→B→A 无限轮换。
    return failoverAccountFor(region, triedAccountIds)
  }

  /**
   * 可选媒体工具（生图 / 视频）的 Host 接线：tools 与 skills 两个服务都可能晚于
   * apply 出现，分别 inject，由 optional-tool-surface 的状态机统一协调工具定义与
   * runtime skill 的注册、回退与卸载。wanted 每次读活配置（volatile 字段只广播，
   * 不重挂 apply）。是否允许精简 description 由顶层能力开关
   * `runtimeSkillGuides` 显式决定（默认关）：本插件不检查其他插件或工具的注册，
   * 精简形态只在开关开启且 runtime skill 注册成功时使用。
   */
  const mountOptionalSurface = (options: {
    wanted: (value: Config) => boolean
    actions: OptionalToolSurfaceActions
  }): ((value: Config) => void) => {
    const surface = createOptionalToolSurface(options.actions)
    const sync = (value: Config): void => {
      surface.sync(options.wanted(value), unwrapVolatile(value.runtimeSkillGuides) === true)
    }
    ctx.inject(['tools'], (toolsCtx) => {
      const tools = (toolsCtx as unknown as { tools?: ToolsServiceLike }).tools
      if (tools === undefined) return
      surface.setTools(tools)
      sync(current())
      toolsCtx.effect(() => () => { surface.setTools(undefined) })
    })
    ctx.inject(['skills'], (skillsCtx) => {
      const skills = (skillsCtx as unknown as { skills?: SkillsServiceLike }).skills
      if (skills === undefined) return
      surface.setSkills(skills)
      sync(current())
      skillsCtx.effect(() => () => {
        surface.setSkills(undefined)
        sync(current())
      })
    })
    return sync
  }

  // 生图工具：任一「开着 + 显式授权」的区有生图模型就注册。两区单价不同，工具
  // 文案不写死价钱，回报上游结算里真实的 `data.usage.credit`。
  //
  // 它还有第二个表面：完整说明书放在 `workbuddy-draw-image` 运行时 skill 里。
  // 只有顶层能力开关 `runtimeSkillGuides` 显式开启（默认关）且 skills 注册成功
  // 时，工具才发精简 schema（每次请求都发的 2.1k tokens 降到约 165）；开关关闭、
  // skills 服务缺席、注册失败或被卸载时保留完整 description，模型仍能读到全部
  // 规则。能力开关由部署方确认模型侧可加载 runtime skill 后再开启。
  const imageToolDeps: ImageToolDeps = {
    resolveCredential: toolCredential('imageToolEnabled'),
    resolveNextCredential: mediaFailover('imageToolEnabled'),
    listMediaModels: (credential, signal) => client.fetchMediaModels(credential, signal),
    generateImage: (credential, request, signal) => client.generateImage(credential, request, signal),
    editImage: (credential, request, signal) => client.editImage(credential, request, signal),
    // 卡片上选的文生图模型（issue #241）。空串就是「没选」，工具按组内第一个走——
    // 与视频的钉住同一个读法，只是生图只有一个 tag 组，不必按 tag 存一张表。
    preferredImageModel: (credential, tag) => {
      if (tag !== IMAGE_TAG_TEXT_TO_IMAGE) return undefined
      const picked = regionStateOf(current(), regionOf(credential.domain)).preferredImageModel
      return picked === undefined || picked === '' ? undefined : picked
    },
    logger: ctx.logger,
  }
  const syncImageTool = mountOptionalSurface({
    wanted: value => imageToolRegionOf(value) !== undefined,
    actions: {
      registerTool: (tools, options) => registerWorkBuddyImageTool(tools, imageToolDeps, options),
      registerSkill: skills => registerWorkBuddyImageSkill(skills, ctx.logger),
    },
  })

  // 视频工具：执行层是 submitVideo→pollVideoTask→downloadVideo。完整说明书同样
  // 放在运行时 skill `workbuddy-draw-video` 里；只有 `runtimeSkillGuides` 显式
  // 开启且注册成功时才发精简 description，否则保留完整说明。视频 schema 的 12 个
  // 参数是固定下限，精简后约 335 tokens（原 766）。
  const videoToolDeps: VideoToolDeps = {
    resolveCredential: toolCredential('videoToolEnabled'),
    resolveNextCredential: mediaFailover('videoToolEnabled'),
    listMediaModels: (credential, signal) => client.fetchMediaModels(credential, signal),
    submitVideo: (credential, request, signal) => client.submitVideo(credential, request, signal),
    pollVideoTask: (credential, taskId, signal, api) => client.pollVideoTask(credential, taskId, signal, api),
    preferredVideoModel: (credential, tag) =>
      regionStateOf(current(), regionOf(credential.domain)).preferredVideoModels?.[tag],
    downloadVideo: (credential, url, signal) => client.downloadVideo(credential, url, signal),
    logger: ctx.logger,
  }
  const syncVideoTool = mountOptionalSurface({
    wanted: value => videoToolRegionOf(value) !== undefined,
    actions: {
      registerTool: (tools, options) => registerWorkBuddyVideoTool(tools, videoToolDeps, options),
      registerSkill: skills => registerWorkBuddyVideoSkill(skills, ctx.logger),
    },
  })

  /**
   * WorkBuddy-backed `web_search` provider (issue #332).
   *
   * 与 tools 服务一样，`web` 服务可能晚于本插件加载，所以用 `ctx.inject` 等它，
   * 而不是在 apply 期 `ctx.get()` 采样一次。开关是 volatile 字段，注册/注销跟随
   * `loader/volatile-update`，不触发整插件重载（那会丢在途聊天请求）。
   *
   * 开关打开时除注册 provider 外，还把宿主的 `web.searchProvider` 指向本插件
   * （用户在卡片上勾一下即可，不必再去设置页手选）；关闭或卸载时精确恢复原值，
   * 否则残留的 provider id 会让所有路由的 web_search 报 CONFIGURED_MISSING。
   */
  {
    let web: { registerSearchProvider(provider: ReturnType<typeof createWorkBuddySearchProvider>): () => void } | undefined
    let disposeSearch: (() => void) | undefined
    /** 防止两个 inject 回调并发时重复接管。 */
    let takeoverInFlight = false
    const provider = createWorkBuddySearchProvider({
      resolveCredential: async (llmProvider?: string): Promise<WorkBuddyCredential> => {
        const live = current()
        // `workbuddy-global` → global；`workbuddy` → cn；未指定时按 REGION_KEYS
        // 顺序取第一个已启用且有账号的区。
        const preferred: WorkBuddyRegion | undefined =
          llmProvider === WORKBUDDY_GLOBAL_PROVIDER ? 'global'
            : llmProvider === WORKBUDDY_PROVIDER ? 'cn'
              : undefined
        const order: readonly WorkBuddyRegion[] = preferred === undefined
          ? REGION_KEYS
          : [preferred, ...REGION_KEYS.filter(region => region !== preferred)]
        let readOnlyError: unknown
        for (const region of order) {
          if (!regionEnabled(live, region)) continue
          try {
            return await stacks[region].store.resolve()
          } catch (error: unknown) {
            if (isReadOnlyCredentialError(error)) readOnlyError = error
            continue
          }
        }
        if (readOnlyError !== undefined) throw readOnlyError
        throw new Error('dsh-connect-workbuddy: no signed-in WorkBuddy account is available for web search')
      },
      refreshToken: async (credential: WorkBuddyCredential): Promise<WorkBuddyCredential> => {
        // Search retries use the same owner gate and guarded vault write as
        // every other renewal path; a raw client.refreshToken() here would
        // rotate desktop/import refresh tokens and bypass persistence.
        // Read-only desktop credentials may still pick up a newer token the
        // desktop app wrote, without the plugin rotating anything.
        return await stacks[regionOf(credential.domain)].store.refreshAfterSessionDead(credential)
      },
      cnBase: () => {
        const resolved = resolveCnGateway(regionStateOf(current(), 'cn').cnBase)
        return resolved.ok && resolved.overridden ? resolved.base : ''
      },
      agentic: () => unwrapVolatile(current().webSearch)?.agentic === true,
      maxContentChars: () => unwrapVolatile(current().webSearch)?.maxContentChars ?? 30_000,
      logger: ctx.logger,
    })
    /**
     * 把宿主的搜索提供方指向本插件。写前先记下原值（只记一次），关掉时用它恢复。
     * `settings` 是可选服务：没来或不支持 describe/mutate 的宿主跳过，仅注册
     * provider（用户仍可在设置页手选），不影响其余能力。
     */
    const asWebSettings = (): WebSettingsServiceLike | undefined => {
      // 懒读取优先：和 writeDeviceSdkEnabled 一样直接问宿主，避免依赖
      // inject 回调是否执行过（settings 服务可能晚到或根本不注入）。
      const captured = ctx.get('settings') as unknown as SettingsShapes | undefined
      const raw = captured?.describe !== undefined ? captured : webSettings
      if (raw?.describe === undefined || raw.mutate === undefined) return undefined
      // 必须返回原对象：解构方法会丢掉 `this`，mutate 内部的
      // `this.ownerContext.configEditor` 会因此变成 undefined。
      return raw as unknown as WebSettingsServiceLike
    }
    /**
     * 把宿主的搜索提供方指向本插件。写前先记下原值（只记一次），关掉时用它恢复。
     * 在途期间只关心「开关此刻是否仍开启」，不使用调用代数：启动时同一个
     * `syncSearch()` 会被 inject/volatile-update 重复调用，代数会误伤正常接管（#413）。
     */
    const takeOverHostProvider = async (): Promise<void> => {
      // 只在 provider 真正注册成功后接管，避免「宿主已指向我们、provider 却没注册」
      // 的窗口让所有 web_search 报 CONFIGURED_MISSING。
      if (disposeSearch === undefined) return
      const settings = asWebSettings()
      if (settings === undefined || takeoverInFlight || hostProviderTakenOver) return
      takeoverInFlight = true
      try {
        const entry = webEntry(settings)
        const decision = providerTakeoverDecision(entry, WORKBUDDY_SEARCH_PROVIDER_ID)
        // 已经是我们的 id：可能是用户手工 pin，也可能是上次接管留下的。没有
        // 标记就无法区分，因此不夺取所有权、不改写；若已有标记，保留它供
        // 下次关闭/卸载时恢复（issue #394）。
        if (decision.kind === 'skip') {
          webSearchTakeoverState = entry?.user?.[SEARCH_PROVIDER_PATH[0]] === WORKBUDDY_SEARCH_PROVIDER_ID
            ? 'ok'
            : 'not-attempted'
          return
        }
        const plan = decision.restore
        // 先落标记再改写：没有持久标记就不接管，避免关掉/卸载时无法恢复。
        await writeWebSearchTakeover(plan)
        const applied = await applyProviderSetting(settings, takeoverPlan(WORKBUDDY_SEARCH_PROVIDER_ID))
        if (unwrapVolatile(current().webSearch)?.enabled !== true) {
          // 只有在途期间开关真的被关闭才回滚。重复 syncSearch() 不代表取消：
          // 启动时 inject 与 volatile-update 会同时调用，旧 generation 比较会把
          // 一次成功写入立刻撤销（#413）。
          if (applied) await applyProviderSetting(settings, plan)
          await clearWebSearchTakeover()
          webSearchTakeoverState = 'not-attempted'
          return
        }
        if (applied) {
          hostProviderTakenOver = true
          await markWebSearchTakeoverApplied().catch(error => {
            ctx.logger.warn('dsh-connect-workbuddy: could not mark web.searchProvider takeover as applied', error)
          })
          webSearchTakeoverState = 'ok'
        } else {
          await clearWebSearchTakeover()
          webSearchTakeoverState = 'failed'
        }
      } catch (error: unknown) {
        // #400: a thrown mutate used to leave the marker behind while the value
        // stayed unchanged. That stale marker made a later disposer restore a
        // provider the user had deliberately pinned by hand. Never leave ownership
        // without a successful write, and surface the failure to the card.
        await clearWebSearchTakeover().catch(() => undefined)
        webSearchTakeoverState = 'failed'
        const detail = error instanceof Error ? { name: error.name, message: error.message } : error
        ctx.logger.warn('dsh-connect-workbuddy: could not point web.searchProvider at the WorkBuddy search provider; select it manually in the host web-search settings', detail)
      } finally {
        takeoverInFlight = false
      }
    }
    /** 关掉开关 / 卸载时，只恢复本插件实际接管过的配置。 */
    const restoreHostProvider = async (): Promise<void> => {
      const settings = asWebSettings()
      if (settings === undefined) return
      try {
        const marker = await readWebSearchTakeover()
        if (marker === undefined) {
          // 没有标记 = 本插件没有可恢复的改写。用户手工 pin 自己的 id 也必须
          // 原样保留，不能按值猜测后删掉（issue #394）。
          hostProviderTakenOver = false
          webSearchTakeoverState = 'not-attempted'
          return
        }
        const enabled = unwrapVolatile(current().webSearch)?.enabled === true
        if (!marker.applied || (marker.legacy === true && enabled)) {
          // Pending marker = the host write threw (#400). Legacy marker while
          // the switch is on may be a user's manual pin from the 5.38.14 era;
          // never restore it during a normal enabled-session dispose.
          await clearWebSearchTakeover()
          hostProviderTakenOver = false
          webSearchTakeoverState = 'not-attempted'
          return
        }
        const entry = webEntry(settings)
        const decision = providerRestoreDecision(
          marker.plan,
          entry?.user?.[SEARCH_PROVIDER_PATH[0]],
          WORKBUDDY_SEARCH_PROVIDER_ID,
        )
        // 用户在我们接管后改成了别的 provider：尊重新值，不覆盖。
        if (decision.kind === 'apply') await applyProviderSetting(settings, decision.plan)
        await clearWebSearchTakeover()
        hostProviderTakenOver = false
        webSearchTakeoverState = 'not-attempted'
      } catch (error: unknown) {
        ctx.logger.warn('dsh-connect-workbuddy: could not restore web.searchProvider after disabling WorkBuddy search', error)
      }
    }
    const syncSearch = (): void => {
      const wanted = unwrapVolatile(current().webSearch)?.enabled === true
      if (wanted) {
        if (disposeSearch === undefined && web !== undefined) {
          try {
            disposeSearch = web.registerSearchProvider(provider)
          } catch (error: unknown) {
            ctx.logger.warn('dsh-connect-workbuddy: could not register the WorkBuddy search provider', error)
          }
        }
        if (!hostProviderTakenOver) void takeOverHostProvider()
        return
      }
      if (disposeSearch !== undefined) {
        disposeSearch()
        disposeSearch = undefined
      }
      // 关掉时恢复 / 启动自愈，无论 provider 是否已注册（settings 可能后到）。
      void restoreHostProvider()
    }
    ctx.inject(['web'], (webCtx) => {
      web = (webCtx as unknown as { web?: typeof web }).web
      if (web === undefined) return
      syncSearch()
      webCtx.effect(() => () => {
        disposeSearch?.()
        disposeSearch = undefined
        web = undefined
        void restoreHostProvider()
      })
    })
    // volatile 开关改动后跟随注册/注销，不重载插件。
    syncWorkBuddySearch = syncSearch
    syncWorkBuddySearch()
  }

  // Optional CLI route (`codebuddy_ask` + `/codebuddy`).
  //
  // Mounted the SAME way as the image tool above, and for the same reason: both
  // `tools` and `commands` are host services that can appear after this row, so
  // they are awaited with `ctx.inject` instead of sampled with `ctx.get()` once
  // during apply. Sampling looks identical until the day a Host (Desktop) loads
  // the surface later than the plugin, and then the entrance silently never
  // exists — there is no error, just an empty `/` command list.
  //
  // The runtime (normalized options + ONE shared turn gate) is rebuilt only when
  // the serialized settings actually change, which is what makes this safe to
  // run from the volatile-update listener: re-mounting on every unrelated
  // volatile write would reset the hourly budget the user is being held to.
  let cliTools: BridgeToolsService | undefined
  let cliCommands: BridgeCommandsService | undefined
  // Reads a session's LIVE working directory. Set when the Host publishes its
  // session projections and left undefined otherwise, which is exactly the
  // pre-projection behaviour (the ladder then reads the session header).
  let cliDirectoryOf: DirectoryOf | undefined
  // THE PROBE, not the value. The runtime snapshots `directoryOf` once at
  // `createCliBridgeRuntime`, but `sessionProjections` can arrive AFTER the
  // runtime was built on the tools/commands row — and `syncCliBridge` keys the
  // rebuild on the serialized settings only, so a settings-unchanged rebuild is a
  // no-op and the runtime would keep the `undefined` it captured at build time.
  // Wiring the mutable cell through a stable closure makes the runtime read the
  // CURRENT source on every turn, which is what kills the ordering dependency.
  // `null` from an unset cell is indistinguishable from "no projection service",
  // so the header fallback is unchanged.
  const cliDirectoryProbe: DirectoryOf = (session) => cliDirectoryOf?.(session) ?? null
  let cliRuntime: CliBridgeRuntime | undefined
  let cliRuntimeKey = ''
  let disposeCliTool: (() => void) | undefined
  let disposeCliCommand: (() => void) | undefined

  const disposeCliSurfaces = (): void => {
    disposeCliTool?.()
    disposeCliTool = undefined
    disposeCliCommand?.()
    disposeCliCommand = undefined
  }

  const syncCliBridge = (value: Config): void => {
    const settings = unwrapVolatile(value.cliBridge)
    // The key covers everything that changes behavior; anything else in the
    // settings object is derived from these fields anyway.
    const key = JSON.stringify(settings ?? {})
    if (key !== cliRuntimeKey) {
      cliRuntimeKey = key
      disposeCliSurfaces()
      cliRuntime?.deps.gate?.clear()
      cliRuntime = createCliBridgeRuntime(
        settings,
        REGION_KEYS.map(region => ({ region, store: stacks[region].store })),
        message => ctx.logger.warn(`dsh-connect-workbuddy: ${message}`),
        cliDirectoryProbe,
      )
    }
    if (cliRuntime === undefined) {
      disposeCliSurfaces()
      return
    }
    if (cliTools !== undefined && disposeCliTool === undefined) {
      disposeCliTool = mountToolSurface(cliRuntime, cliTools)
    }
    if (cliCommands !== undefined && disposeCliCommand === undefined) {
      disposeCliCommand = mountCommandSurface(cliRuntime, cliCommands)
    }
  }

  ctx.inject(['tools'], (toolsCtx) => {
    cliTools = (toolsCtx as unknown as { tools?: BridgeToolsService }).tools
    if (cliTools === undefined) return
    syncCliBridge(current())
    toolsCtx.effect(() => () => {
      // Only this surface: the other one may still be mounted on a fiber that
      // outlives this one, and tearing it down here would leave `cliTools`
      // unset but `disposeCliCommand` undefined, so nothing would re-mount it.
      disposeCliTool?.()
      disposeCliTool = undefined
      cliTools = undefined
    })
  })

  ctx.inject(['commands'], (commandsCtx) => {
    cliCommands = (commandsCtx as unknown as { commands?: BridgeCommandsService }).commands
    if (cliCommands === undefined) return
    syncCliBridge(current())
    commandsCtx.effect(() => () => {
      disposeCliCommand?.()
      disposeCliCommand = undefined
      cliCommands = undefined
    })
  })


  // The CLI route's directory source: the Host's session projections.
  //
  // WHY THIS INJECT EXISTS. The bridge used to default a turn's directory to
  // `agent.session.header.cwd`, which the Host documents as detached, deep-frozen
  // creation metadata — the directory the session was OPENED with, not the one it
  // is in now. The live directory is a session projection (key
  // `"workingDirectory"`, committed on every /cd), and it is what the Host itself
  // prints into the model's system prompt. Reading the projection here is what makes
  // /codebuddy and codebuddy_ask agree with the model about where the work is
  // happening.
  //
  // SAME REASON AS THE TWO INJECTS ABOVE: sessionProjections is a host service that
  // can appear after this row, so it is awaited rather than sampled once at apply
  // time. Sampling would lose it on Desktop exactly the way tools and commands were
  // being lost before.
  //
  // DEGRADATION IS THE POINT. A Host without this service leaves cliDirectoryOf
  // undefined, and the bridge then reads the session header — the pre-projection
  // behaviour, unchanged. Nothing here is load-bearing: no route disappears and no
  // turn is refused because of a missing projection.
  ctx.inject(['sessionProjections'], (projectionCtx) => {
    const reader = (projectionCtx as unknown as { sessionProjections?: BridgeProjectionReader })
      .sessionProjections
    // Either read face will do: `snapshot` is the current one, `stateOf` the
    // deprecated one a host older than DSH 0.2.2 may still be the only one
    // offering. `cliDirectoryOf` below decides per call, so a host that gains
    // `snapshot` in an upgrade starts using it without any code here changing.
    if (reader === undefined || (typeof reader.snapshot !== 'function' && typeof reader.stateOf !== 'function')) return

    /**
     * The one place the projection key is spelled out.
     *
     * It must match the Host's own registration — key
     * `"workingDirectory"`, stateVersion 1, in the Host's
     * @deepseek-ai/dsh-working-directory package. If the Host renames the key, this is
     * the line that has to follow, and the comment is what tells the next reader
     * where to look.
     *
     * Returns null for `"no committed directory"`, which is the same signal the header
     * path produces when it has nothing — so the ladder below it behaves identically.
     * NOTE what it deliberately does NOT do: fall back to the service's own default.
     * The Host's get() answers stateOf(...) ?? defaultDirectory, and that fallback is
     * the Host process's cwd, i.e. a directory nobody chose. Substituting it here would
     * quietly turn `"we do not know"` into `"use this one"`, which is the one change this
     * whole refactor must not make.
     */
    const WORKING_DIRECTORY_PROJECTION_KEY = 'workingDirectory'
    cliDirectoryOf = (session: unknown): string | null => {
      let state: unknown
      try {
        // `readProjectedState` prefers the documented read face (DSH 0.2.2+
        // `snapshot`) and falls back to the deprecated `stateOf` only on a Host
        // that has no `snapshot`. Both are synchronous and I/O-free; the only
        // difference is that `stateOf` prints a deprecation warning once per
        // key per process, which is why it is no longer the first choice.
        state = readProjectedState(reader, session, WORKING_DIRECTORY_PROJECTION_KEY)
      } catch {
        // A projection reader that throws is treated as one that does not exist: the
        // header fallback below still produces a usable directory.
        return null
      }
      if (typeof state !== 'string') return null
      const trimmed = state.trim()
      return trimmed === '' ? null : trimmed
    }

    // Nothing to rebuild: the runtime was wired with `cliDirectoryProbe`, which
    // reads THIS cell on every turn, so the source takes effect on the next call
    // whether the runtime existed before or after this service appeared. (The old
    // code called `syncCliBridge` here expecting a rebuild, but that path keys on
    // the serialized settings — unchanged — so it was a no-op and the projection
    // silently never reached an already-built runtime. The probe is the fix.)

    projectionCtx.effect(() => () => {
      cliDirectoryOf = undefined
    })
  })

  // Same-origin routes backing the Plugin-configuration card. `webServer`
  // can mount after this row, so wait reactively for it instead of sampling
  // ctx.get() once during apply (which silently loses all routes on Desktop).
  ctx.inject(['webServer'], (webCtx) => {
    /**
     * 池子里每个账号的 uid，用来算"留空时会发出什么"。
     *
     * 按 accountId 去重：同一个账号可能同时出现在两个区域的凭据目录里（用户
     * 两边都登录过），而它的设备身份只该有一个。`credentialFor` 每账号一次
     * 文件读，只在这条路由被打开/保存时发生，不在请求热路径上。
     */
    const deviceAccounts = async (): Promise<{ accountId: string, uid: string }[]> => {
      const entries: { accountId: string, uid: string }[] = []
      const seen = new Set<string>()
      for (const region of REGION_KEYS) {
        for (const account of await stacks[region].store.accounts()) {
          if (seen.has(account.id)) continue
          const credential = await stacks[region].store.credentialFor(account.id)
          if (credential === undefined || credential.uid === '') continue
          seen.add(account.id)
          entries.push({ accountId: account.id, uid: credential.uid })
        }
      }
      return entries
    }
    /**
     * 给设置补上派生值。读、切档、保存三条路都走它，三个响应因此永远同形。
     *
     * 派生值算不出来（本机没有设备盐）时整块缺席，而不是回一个空对象：缺席是
     * "这次没算"，空对象是"算过，一个都没有"，弹窗对这两种情况要说不同的话。
     */
    const withDerived = async (settings: WorkBuddyDeviceSettings): Promise<WorkBuddyDeviceSettings> => {
      // 派生值只是"给用户看"的附加物：列举账号时的一次 IO 失败不该让整条设置
      // 路由 500——那会让档位开关和齿轮一起打不开，而它们本来是可以用的。
      //
      // `realTier` 与派生值不同：它**永远**要带上，包括派生值算失败的那条路径。
      // 少了它，界面就退回"不禁用任何东西"，于是 mac 上那个点不动的「真实值」
      // 又会重新变得可点——而这正是这次要消掉的状态。
      try {
        const derived = await describeDerivedDevices(await deviceAccounts())
        return derived === undefined
          ? { ...settings, realTier: REAL_TIER_AVAILABILITY }
          : { ...settings, derived, realTier: REAL_TIER_AVAILABILITY }
      } catch {
        return { ...settings, realTier: REAL_TIER_AVAILABILITY }
      }
    }
    return registerWorkBuddyStatusRoute(webCtx, {
    sessionAccount: async (region, body) => {
      const pool = poolPreferencesOf(current(), region).enabled
      const allAccounts = await stacks[region].store.accounts()
      const prefs = poolPreferencesOf(current(), region)
      const modelId = typeof body['model'] === 'string' && body['model'].length <= 512 ? body['model'] : undefined
      const guard = modelId ? guardFor(region) : undefined
      const availability = await sessionAccountAvailability({
        accounts: allAccounts,
        memberIds: new Set(prefs.memberAccountIds),
        probes: await readPoolProbes(region),
        credits: await readPoolCredits(region),
        resets: guard && modelId ? await guard.accountResets(modelId, allAccounts.map(account => account.id)) : undefined,
        poolEnabled: pool,
        creditFloor: prefs.creditFloor,
        modelId,
      })
      // Default numbering follows the account-management list, never the pool
      // ranking or the filtered menu order (#541).
      const ordinalById = new Map(allAccounts.map((account, index) => [account.id, index + 1]))
      const aliases = await aliasStore.list(region).catch(() => ({} as Record<string, string>))
      const rows = pool ? await poolMemberAccounts(region) : allAccounts
      const accounts = rows.map(({ id, accountName }, index) => {
        const ordinal = ordinalById.get(id) ?? index + 1
        const alias = aliases[id]
        // Full, unmasked upstream name. `label` is the legacy pre-localized
        // field; the current client composes 「alias · full name」 from
        // accountName/alias/ordinal in the active locale.
        const label = alias !== undefined && accountName !== ''
          ? `${alias} · ${accountName}`
          : alias ?? (accountName !== '' ? accountName : `账号 ${ordinal}`)
        return {
          id,
          label,
          accountName,
          ordinal,
          available: availability.get(id)?.available === true,
          availability: availability.get(id),
          ...alias === undefined ? {} : { alias },
        }
      })
      return bindings.menu(region, body, accounts, pool)
    },
    /**
     * Per-session selected balance. Reads ONLY the one account the session's
     * own rule selects: a manual preference, the automatic binding, or the
     * global account the next followed request would bill. It never enumerates
     * the account list for balances and never changes global selection,
     * credentials or pool order.
     *
     * Follow-global resolves the same account as the request path and global
     * panel — NOT the session's historical `served` value — so a shared pool
     * rotation moves a following session's readout too. The resolver never
     * applies a rotation, fetches other balances or changes credentials.
     * Automatic keeps its actual binding and is pending until one exists.
     * Any unreadable preference/credential/balance is reported as unavailable
     * rather than silently answering with another account's number.
     */
    sessionBalance: async (region, body) => {
      const sessionId = body['session']
      if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 512) return undefined
      const session = sessionForAccountRoute(lookupSession, sessionId)
      if (!session) return { status: 'unavailable', mode: 'follow', choice: 'follow', reason: 'session-not-found' }
      let choice = 'follow'
      let served: string | undefined
      try {
        const snapshot = await bindings.snapshot(region, session)
        choice = snapshot.choice
        served = snapshot.served
      } catch {
        return { status: 'unavailable', mode: 'follow', choice: 'follow', reason: 'preference-unreadable' }
      }
      const base = {
        choice,
        ...served === undefined ? {} : { served },
      }
      let globalAccountId: string | undefined
      let globalReadFailed = false
      if (choice === 'follow') {
        // READ ONLY: resolve the account a followed request would bill with the
        // SAME pure selector used by the request path and the global panel. The
        // resolver reads the runtime override, fresh shared rotation/credits,
        // local probes and cooldowns; it never seeds balances, sets a runtime
        // rotation or writes the shared rotation file.
        try {
          const selection = await resolvePoolSelection(region)
          if (selection.retryAt !== undefined) globalReadFailed = true
          else globalAccountId = selection.accountId
        } catch {
          globalReadFailed = true
        }
      }
      const target = sessionBalanceTarget(choice, served, globalAccountId, globalReadFailed)
      if (target.status === 'pending') {
        return { status: 'pending', ...base, mode: target.mode, reason: target.reason ?? 'unbound' }
      }
      if (target.status === 'unavailable') {
        return { status: 'unavailable', ...base, mode: target.mode, reason: target.reason ?? 'preference-unreadable' }
      }
      const accountId = target.accountId as string
      const mode = target.mode
      let accounts
      try {
        accounts = await stacks[region].store.accounts()
      } catch {
        return { status: 'unavailable', ...base, mode, accountId, reason: 'accounts-unreadable' }
      }
      const index = accounts.findIndex(account => account.id === accountId)
      const account = index < 0 ? undefined : accounts[index]
      if (account === undefined) {
        return { status: 'unavailable', ...base, mode, accountId, reason: 'account-not-found' }
      }
      const aliases = await aliasStore.list(region).catch(() => ({} as Record<string, string>))
      const alias = aliases[accountId]
      const identity = {
        accountId,
        accountName: account.accountName,
        ...alias === undefined ? {} : { alias },
        ordinal: index + 1,
      }
      let credential
      try {
        credential = await stacks[region].store.credentialFor(accountId)
      } catch {
        credential = undefined
      }
      if (credential === undefined) {
        return { status: 'unavailable', ...base, mode, ...identity, reason: 'credential-unreadable' }
      }
      let credits
      try {
        credits = await client.fetchCredits(credential)
      } catch {
        credits = undefined
      }
      if (credits === undefined || typeof credits.total !== 'number' || !Number.isFinite(credits.total)) {
        return { status: 'unavailable', ...base, mode, ...identity, reason: 'credits-unreadable' }
      }
      return { status: 'ready', ...base, mode, ...identity, credits: credits.total, creditsAtMs: Date.now() }
    },
    accountAliases: {
      names: region => aliasStore.list(region),
      set: async (region, accountId, alias) => {
        const accounts = await stacks[region].store.accounts()
        if (!accounts.some(account => account.id === accountId)) return undefined
        const stored = await aliasStore.set(region, accountId, alias)
        return { accountId, alias: stored }
      },
    },
    store: region => stacks[region].store,
    client,
    // Issue #261: the deployer's trusted authorities, read at REQUEST time from
    // the volatile config slot. Host and Origin halves both receive this same
    // getter, so adding an authority takes effect without a plugin reload and the
    // two gates can never disagree about the list within one request.
    trustedHosts,
    // Verifies whether some OTHER local account is still accepted upstream, so
    // a refused credential can be answered with "switch accounts" instead of a
    // re-login instruction that would change nothing. Cached per account and
    // issuance time; only ever consulted after a rejection.
    accountUsable: accountUsabilityProbe,
    /**
     * The CLI route's live turns, for the composer readout.
     *
     * Read through `cliRuntime` rather than captured once: the runtime is rebuilt
     * whenever `cliBridge` settings change, and the board belongs to the runtime.
     * A captured board would keep answering for a runtime nothing drives any
     * more. Switched off means `undefined`, which the route reports as an empty
     * document.
     */
    cliLive: () => cliRuntime?.live.snapshot() ?? { turns: [], serverTime: Date.now() },
    /**
     * 设备头设置（「虚拟值 / 真实值」+ 每账号覆盖参数）。
     *
     * uid 由 Host 自己解：卡片只认识 accountId，而构头时需要 uid——让浏览器把
     * uid 传上来，等于把账号在网关侧的身份交给前端，没有必要。
     *
     * 每次响应都带一份 `derived`：**留空时真正会发出去的那一对 id**。弹窗把它
     * 显示在空输入框下面，于是"自动派生"不再是句承诺，而是一个能核对的值。
     * 派生用 uid（与 `deviceHeaders()` 同一份输入），所以界面上的值等于线上的值。
     */
    deviceSettings: {
      read: async () => withDerived(await readDeviceSettings()),
      setMode: async mode => withDerived(await setDeviceMode(mode)),
      saveAccount: async (accountId, values) => {
        for (const region of REGION_KEYS) {
          const credential = await stacks[region].store.credentialFor(accountId)
          if (credential !== undefined) {
            return withDerived(await saveDeviceProfile(accountId, { ...values, uid: credential.uid }))
          }
        }
        // 账号在本机已经不存在（凭据被清掉、或来自另一个 profile）：值照写，
        // 只是没有 uid，于是它不会影响任何请求，直到该账号重新出现并再次保存。
        return withDerived(await saveDeviceProfile(accountId, values))
      },
      saveSdk: values => saveDeviceSdkSettings(values),
    },
    /**
     * 真实设备参数（本机安装的桌面端 SDK）的状态与取值。
     *
     * `mode` 现读而不是缓存：切档与面板是同一屏的两件事，中间隔一次 5 秒缓存就会
     * 出现"已经切到真实值、面板还说虚拟值"的一屏。
     */
    deviceSdk: createDeviceSdkPort({
      sdk: turing,
      mode: async () => (await readDeviceSettings()).mode,
      /**
       * 总开关走插件配置（`Config.deviceSdkEnabled`），与 SDK 句柄的 `enabled`
       * getter 共用同一个 `deviceSdkEnabled()`，因此勾选框与 probe 不会分叉。
       */
      enabled: {
        read: async () => deviceSdkEnabled(),
        write: writeDeviceSdkEnabled,
      },
    }),
    /**
     * Why each of the region's accounts cannot serve right now, for the composer
     * panel's table.
     *
     * Runs the SAME `exclusionOf` the pool ranks by, against every account the
     * region knows — not only pool members. Deriving it any other way (a second
     * expiry comparison, or `probe.outcome` read raw) would let the panel call an
     * account rate-limited while the pool has already moved past its cooldown.
     */
    accountExclusions: async (region: WorkBuddyRegion) => {
      const accounts = await stacks[region].store.accounts()
      const probes = await readPoolProbes(region)
      const nowMs = Date.now()
      const out: Record<string, WorkBuddyWebPoolExclusion> = {}
      for (const account of accounts) {
        const probe = probes[account.id]
        const excludedBy = poolExclusionOf({
          account: {
            id: account.id,
            accountName: account.accountName,
            ...account.credentialOwner === undefined ? {} : { credentialOwner: account.credentialOwner },
            ...account.enterprise === true ? { enterprise: true } : {},
          },
          ...probe === undefined ? {} : { probe },
          tokenExpiresAtMs: account.tokenExpiresAtMs,
        }, nowMs)
        if (excludedBy !== undefined) out[account.id] = excludedBy
      }
      return out
    },
    /**
     * Local credit ledger, read by the statistics tab. `recordLedger` writes one
     * snapshot per local day from figures the usage route ALREADY fetched — never
     * an extra upstream request, and never from this read-only route.
     */
    // PR #448: key by the hashed accountId so switching accounts cannot mix
    // their daily snapshots. The id is a 24-hex hash (never a name/uin/token).
    readLedger: (region, accountId) => readLedger(region, accountId),
    readRegionLedgers: region => readRegionLedgers(region),
    // Opt-IN: a config predating `creditLedger` must write no file at all. The
    // gate lives HERE (the host assembly) rather than in web-status: the card
    // keeps calling the same dep, and a build without ledger support stays
    // untouched. The read side is NOT gated — already-recorded days stay visible.
    recordLedger: (region, accountId, snapshot) => regionStateOf(current(), region).creditLedger === true
      ? writeLedgerDay(region, accountId, snapshot)
      : Promise.resolve(),
    displayModels: region => displayModels(current(), region),
    // Issue #320: the running per-turn credit total for this region.
    turnCredits: region => turnCreditsByRegion[region],
    /**
     * The LIVE load levels, read beside the saved roster the card lists.
     *
     * The card's model list is the SAVED `lastCatalog`, which carries no load
     * level (load is not persisted — `src/busy.ts`), so the badge has to come
     * from the live roster instead.
     */
    busyLevels: region => liveBusyLevels(region),
    enabledModelIds: region => regionStateOf(current(), region).enabledModelIds ?? [],
    // #168: the card's model editor must show the SAME image ticks the runtime
    // is stamping. Reporting the raw stored array while the runtime seeds from
    // the vendor table would show an unticked box on a model that is actually
    // served as multimodal — and the next save would then write that mismatch
    // down as a decision.
    imageModelIds: region => [...effectiveImageIds(
      regionStateOf(current(), region),
      displayModels(current(), region),
    )],
    offModelIds: region => savedOffModelIds(regionStateOf(current(), region), displayModels(current(), region)),
    contextBudgets: region => regionStateOf(current(), region).contextBudgets ?? {},
    // Issue #179: the card picks a default tier per model, and the Host answers
    // with what it will actually DISPATCH, not what the browser mirror says.
    defaultThinkingEfforts: region => regionStateOf(current(), region).defaultThinkingEfforts ?? {},
    discoverModels,
    // Issue #214: the refresh route's answer is only useful if it is REMEMBERED.
    // Without this the press repainted the response and nothing else, so the
    // card — which renders `displayModels()` — kept showing the saved
    // directory's prices while the reply carried the upstream's.
    persistModels: persistRefreshedModels,
    /**
     * The card's "refresh prices now" action, and the SAME function the
     * background timer calls — one implementation, two entry points, so a manual
     * press and a scheduled tick cannot answer differently.
     *
     * Reports what happened rather than throwing away the outcome: `changed` is
     * how many saved rows were repriced (`0` — "the prices were already current"
     * — is a real answer the card shows), and `degraded` marks a PARTIAL upstream
     * answer (issue #288), where the rows the refused document published kept
     * their saved values.
     */
    refreshMultipliers: async (region: WorkBuddyRegion) => {
      const result = await refreshMultipliersFor(region)
      // Record the manual run in the same state the timer maintains, so the
      // card's "last refreshed" line reflects the press instead of claiming the
      // last scheduled time. `multiplierRefreshSucceeded` rather than a literal
      // so a manual press also CLEARS a backoff ladder and a 429 pause: the user
      // just proved the upstream answers, and leaving the timer in a wait the
      // evidence no longer supports would keep the schedule slower than reality.
      multiplierState[region] = multiplierRefreshSucceeded(result.changed, result.degraded, Date.now())
      return result
    },
    /**
     * What the last price refresh did, for the card's status line.
     *
     * Answers from the runner's own memory, so the card never has to guess, and
     * `undefined` when the switch is off or nothing has run yet — which the card
     * renders as no status line rather than as "0 rows changed".
     */
    multiplierRefreshState: (region: WorkBuddyRegion) => {
      if (!multiplierRefreshEnabled(region)) return undefined
      const state = multiplierState[region]
      if (state === undefined) return undefined
      // A PAUSED region has no attempt to report, and that is the answer: the
      // card gets `paused` alone instead of a fabricated timestamp. Without this
      // branch the untouched `lastAttemptAtMs` would be absent and the whole
      // state would vanish, leaving the user with no clue why prices stopped.
      if (state.lastAttemptAtMs === undefined) {
        return state.paused === undefined
          ? undefined
          : { changed: state.changed, degraded: state.degraded, paused: state.paused }
      }
      return {
        lastAttemptAtMs: state.lastAttemptAtMs,
        changed: state.changed,
        degraded: state.degraded,
        ...state.lastError === undefined ? {} : { lastError: state.lastError },
        // Reported as an ABSOLUTE time rather than a remaining count, so the
        // card's line does not need a clock of its own to stay right while the
        // user watches it. `paused` rides along because the two states are
        // mutually exclusive and the card prefers the specific one.
        ...state.rateLimitedUntilMs === undefined ? {} : { rateLimitedUntilMs: state.rateLimitedUntilMs },
        ...state.paused === undefined ? {} : { paused: state.paused },
      }
    },
    /**
     * The SAVED price-refresh choices, on the Host's answer.
     *
     * The card renders these controls, and this namespace's browser settings
     * mirror goes stale on affected deployments — the same measured reason the
     * credit switches travel here (see `showCreditsInMainUi`).
     */
    autoRefreshMultipliers: (region: WorkBuddyRegion) =>
      regionStateOf(current(), region).autoRefreshMultipliers !== false,
    multiplierRefreshHours: (region: WorkBuddyRegion) => multiplierRefreshHours(region),
    /**
     * Whether this region's directory is a PARTIAL answer (issue #288).
     *
     * Read off the catalog, which is the one place that knows: the upstream
     * read that produced the current roster is the only writer of the fact, and
     * a derivation keeps it. The card turns it into a notice, so a short model
     * list is never mistaken for the upstream's whole offer.
     */
    catalogDegradation: region => stacks[region].catalog.degradation(),
    /**
     * This region's first-sighting readout, the data behind the composer pill's
     * "· N 新模型" segment.
     *
     * READ-ONLY here: only the reconciler's `note` writes first-sighting
     * history, so no amount of polling by the pill or the card can change who
     * counts as new — the one property that keeps the marker honest.
     */
    rosterSeen: region => stacks[region].rosterSeen.readout(),
    mediaModels: readMediaModels,
    regionEnabled: region => regionEnabled(current(), region),
    /**
     * The region's committed sidebar-credit flag, read from the same config the
     * card writes. Exposed on the Host's answer because the browser settings
     * mirror goes stale for this namespace on the affected 0.1.7 deployments,
     * which made the switch look unable to turn the line off ("关闭不了").
     */
    showCreditsInMainUi: region => regionStateOf(current(), region).showCreditsInMainUi !== false,
    /** The committed original-composer preference; absent reads as enhanced. */
    compactComposer: region => regionStateOf(current(), region).compactComposer === true,
    autoPaidFallback: region => regionStateOf(current(), region).autoPaidFallback === true,
    autoReviewAccountId: region => regionStateOf(current(), region).autoReviewAccountId ?? '',
    /**
     * The region's committed new-model-segment flag, read from the same config
     * the card writes.
     *
     * `=== true`, the opposite reading to the line above and for the same reason
     * `imageToolEnabled` uses it: this one is opt-IN, so a missing or unreadable
     * value must mean "do not show it", never "assume the user wanted it".
     */
    showNewModelsInMainUi: region => regionStateOf(current(), region).showNewModelsInMainUi === true,
    /**
     * Whether the model may call the image tool here. Read from the committed
     * value like the flag above, and deliberately `=== true`: an absent setting
     * is NOT consent to let the model spend.
     */
    imageToolEnabled: region => regionStateOf(current(), region).imageToolEnabled === true,
    /** Whether the model may call the video tool here. Same opt-IN read as above. */
    videoToolEnabled: region => regionStateOf(current(), region).videoToolEnabled === true,
    /**
     * Whether the credit ledger is on here, for the statistics tab's switch.
     * Same opt-IN read: `=== true`, so a config predating the field stays OFF.
     */
    creditLedgerEnabled: region => regionStateOf(current(), region).creditLedger === true,
    /**
     * The video model pinned per tag in this region, for the card's per-mode
     * picker. Read from the committed value like the switches above: the picker
     * must render what the TOOL will actually use, not what the browser mirror
     * happens to hold.
     */
    preferredVideoModels: region => regionStateOf(current(), region).preferredVideoModels ?? {},
    /**
     * The text-to-image model chosen per region, for the card's picker (issue
     * #241). Read from the committed value like the switches above, so the
     * picker shows what the TOOL will actually use rather than the browser's
     * stale mirror of this namespace.
     */
    preferredImageModel: region => regionStateOf(current(), region).preferredImageModel ?? '',
    /**
     * Whether the optional CodeBuddy CLI route is mounted (`codebuddy_ask` tool
     * + `/codebuddy` command).
     *
     * GLOBAL, so it takes no region. `=== true` like `imageToolEnabled`, not
     * `!== false`: switching this on lets a child process edit files and spend
     * CodeBuddy quota, so an absent value must read as OFF rather than as
     * consent. `cliBridge` is a volatile field, hence the unwrap.
     */
    cliBridgeEnabled: () => unwrapVolatile(current().cliBridge)?.enabled === true,
    /**
     * Whether the optional DSH sidebar panel is switched on (PR #188).
     *
     * GLOBAL, so it takes no region. `=== true` like `cliBridgeEnabled`, not
     * `!== false`: the row claims a `sidebar.panellist` seat and a `main` page
     * that every installed bundle shares, so an absent value must read as "not
     * asked for" rather than as consent. Volatile, hence the unwrap.
     */
    sidebarPanelEnabled: () => unwrapVolatile(current().sidebarPanel) === true,
    /**
     * Whether the optional WorkBuddy-backed web search provider is on (#332).
     * GLOBAL, `=== true` like the siblings: an absent value must read as OFF so
     * an upgrade never registers a search provider nobody asked for.
     */
    webSearchEnabled: () => unwrapVolatile(current().webSearch)?.enabled === true,
    /** Last host searchProvider takeover result (#400), surfaced to the card. */
    webSearchTakeover: () => webSearchTakeoverState,
    /**
     * The card's refresh cadence, read live so a change takes effect on the
     * next poll rather than on a plugin reload.
     */
    pollIntervalMs: () => pollIntervalOf(current()),
    /**
     * The model / reasoning effort the optional CodeBuddy CLI route runs on.
     *
     * `cliBridge` is volatile, hence the unwrap; absent keys read as `''` —
     * "the CLI's own default" — because an empty pin is a COMMITTED value the
     * card's pickers can render, not a missing one.
     */
    cliBridgeModel: () => unwrapVolatile(current().cliBridge)?.model ?? '',
    cliBridgeEffort: () => unwrapVolatile(current().cliBridge)?.effort ?? '',
    cliBridgeRegionOrder: () => unwrapVolatile(current().cliBridge)?.regionOrder ?? '',
    /**
     * Whether the request path drops foreign thinking blocks (issue #147), read
     * live so the card's switch reflects the value the NEXT request will use
     * rather than the one captured at mount.
     */
    dropForeignThinking: () => unwrapVolatile(current().dropForeignThinking) === true,
    dropAllThinking: () => unwrapVolatile(current().dropAllThinking) === true,
    /**
     * What the last request had to drop, so the card can explain a turn that
     * arrived looking like working notes instead of leaving the user to conclude
     * the model broke. `undefined` until a request actually removes something —
     * an empty report would render as a permanent warning.
     */
    latestForeignThinking: () => latestForeignThinking,
    /**
     * WHERE the readout sits, resolved here rather than read from the browser
     * settings mirror, for the same measured reason as the flag above: on the
     * affected 0.1.7 deployments that mirror never picks up this plugin's
     * writes, and a control reading it would keep showing the old seat.
     */
    creditPosition: region => creditPositionOf(current(), region),
    /**
     * One minimal request per named model, through the region's own credential.
     *
     * Resolved here rather than in the route so the browser half never touches a
     * token: the route passes only model ids and receives only outcomes.
     *
     * `quotaRefreshAtMs` is the region's nearest monthly refresh point, read from
     * the SAME credit answer the card displays. It is recorded beside an
     * out-of-credit result as upstream EVIDENCE, not as a recovery deadline:
     * check-in and top-ups can replenish credits long before it, so the views
     * name the replenishment action instead of rendering a countdown, and the
     * pool does not release the account when the moment passes.
     */
    async probeModels(region, modelIds, options) {
      let credential
      try {
        credential = await stacks[region].store.resolve()
      } catch (error: unknown) {
        // No usable credential is a batch-wide, actionable answer: report it as
        // each requested model's outcome rather than failing the whole route, so
        // the card can show WHICH problem it hit.
        return modelIds.map(modelId => ({
          modelId,
          outcome: 'credential-rejected' as const,
          message: error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300),
        }))
      }
      if (!isRenewableCredentialOwner(credentialOwnerOf(credential))) {
        return modelIds.map(modelId => ({
          modelId,
          outcome: 'skipped' as const,
          status: 0,
          message: 'desktop/import credential is read-only; chat probe skipped so the WorkBuddy app is not signed out',
        }))
      }
      const quotaRefreshAtMs = await quotaRefreshOf(region, credential)
      const results = []
      for (const modelId of modelIds) {
        results.push(await guardedProbe(region, {
          client,
          credential,
          modelId,
          nowMs: Date.now(),
          ...quotaRefreshAtMs === undefined ? {} : { quotaRefreshAtMs },
          ...options?.signal === undefined ? {} : { signal: options.signal },
        }))
      }
      return results
    },
    /**
     * Output-speed measurement (issue #92), region-scoped like every other
     * spending path.
     *
     * Deliberately NOT routed through the probe's failover machinery: a speed
     * number describes the MODEL, and having the pool silently serve the run
     * from a different account would attach one account's rate limit (6004) to
     * another's measurement. The selected credential runs all three samples, so
     * "it failed" means this account could not measure it, which is the honest
     * answer.
     */
    async measureTps(region, modelIds, options) {
      let credential
      try {
        credential = await stacks[region].store.resolve()
      } catch (error: unknown) {
        // A missing credential is per-model, actionable information: report it
        // rather than failing the route, so the card can show WHY.
        const message = error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300)
        return modelIds.map(modelId => ({
          modelId,
          outcome: 'credential-rejected' as const,
          samples: 0,
          message,
        }))
      }
      if (!isRenewableCredentialOwner(credentialOwnerOf(credential))) {
        const message = 'desktop/import credential is read-only; speed probe skipped so the WorkBuddy app is not signed out'
        return modelIds.map(modelId => ({ modelId, outcome: 'skipped' as const, samples: 0, message }))
      }
      const results: WorkBuddyWebTpsResult[] = []
      for (const modelId of modelIds) {
        const sample = await measureTps({
          client,
          credential,
          modelId,
          ...options?.signal === undefined ? {} : { signal: options.signal },
        })
        results.push({
          modelId: sample.modelId,
          outcome: sample.tokensPerSecond === undefined ? 'failed' as const : 'ok' as const,
          ...sample.tokensPerSecond === undefined ? {} : { tokensPerSecond: sample.tokensPerSecond },
          ...sample.timeToFirstTokenMs === undefined ? {} : { timeToFirstTokenMs: sample.timeToFirstTokenMs },
          ...sample.outputTokens === undefined ? {} : { outputTokens: sample.outputTokens },
          samples: sample.samples,
          ...sample.reason === undefined ? {} : { reason: sample.reason },
          ...sample.credit === undefined ? {} : { credit: sample.credit },
        })
      }
      return results
    },
    // The card re-reads this on every poll and rescan, so a sign-in the user
    // performs after startup brings the region's models back without a restart.
    regionUsable(region, usable) {
      if (stacks[region].catalog.setRegionUsable(usable)) invalidateCatalog()
    },
    /**
     * The account pool, resolved per region.
     *
     * Region-scoped throughout: the CN and international pools are separate
     * stacks of accounts, so one region's pool can never rank or bill the
     * other's accounts.
     *
     * The pool decides who serves a FAILED request (see `failoverAccountFor`),
     * and it does so without writing `config.accounts[region]`: a retry borrows
     * another member's credential for that one request, leaving the record of
     * what the user picked — and the account the next request starts from —
     * untouched.
     */
    pool: {
      preferences: region => poolPreferencesOf(current(), region),
      members: region => poolMembersOf(region),
      /**
       * The first-paint member list (issue #77): local state only.
       *
       * This is `localPoolMembers`, i.e. the SAME list the request path already
       * consults — saved members, their last credit snapshot (if it is still
       * fresh), and their last probe result. No upstream call, so the card's
       * account table can paint before any billing endpoint answers; live
       * figures arrive with the full document a moment later.
       *
       * A member whose credit snapshot has expired simply carries no `credits`,
       * which the card renders as "—" rather than as zero.
       */
      localMembers: region => localPoolMembers(region),
      /**
       * The checked accounts that resolve to a local sign-in.
       *
       * A local scan only — no upstream calls — so the route's empty-pool guard
       * can use it on every batch. {@link poolMembersOf} is the expensive one
       * (it fetches credits per account) and is not suitable there.
       */
      effectiveMemberAccountIds: async region => {
        const saved = poolPreferencesOf(current(), region).memberAccountIds
        if (saved.length === 0) return []
        const accounts = await stacks[region].store.accounts()
        // SAVED order, because this is the list the card compares against the
        // user's own checks; the roster it renders is ordered separately.
        return effectiveMembersOf(saved, new Set(accounts.map(account => account.id)))
      },
      /**
       * Last measured display name per saved member id (issue #60).
       *
       * Answers the one question the card cannot answer itself: a saved member
       * whose sign-in is gone has no row in the roster, so the name the pool
       * once saw is the only thing that can identify it. Read from the runtime
       * probe store — no upstream call, and no credential touched.
       *
       * Best-effort, and deliberately NOT filtered to ghosts here: the route
       * knows which ids are unlisted (it built the roster) and names only
       * those, so this stays a plain lookup with one meaning.
       */
      memberNames: async (region: WorkBuddyRegion) => {
        const probes = await readPoolProbes(region)
        const aliases = await aliasStore.list(region).catch(() => ({} as Record<string, string>))
        const names: Record<string, string> = {}
        for (const [accountId, probe] of Object.entries(probes)) {
          const measured = probe.accountName
          const alias = aliases[accountId]
          if (alias !== undefined && measured !== undefined && measured !== '') names[accountId] = `${alias} · ${measured}`
          else if (measured !== undefined && measured !== '') names[accountId] = measured
          else if (alias !== undefined) names[accountId] = alias
        }
        for (const [accountId, alias] of Object.entries(aliases)) {
          if (names[accountId] === undefined) names[accountId] = alias
        }
        return names
      },
      /**
       * Local sign-ins the pool does NOT cover.
       *
       * Sent so the card can offer them to check in. Membership is an explicit
       * opt-in, and a user cannot opt in to an account the card never shows.
       */
      async otherAccounts(region) {
        const wanted = new Set(poolPreferencesOf(current(), region).memberAccountIds)
        const accounts = await stacks[region].store.accounts()
        return accounts
          .filter(account => !wanted.has(account.id))
          .map(account => ({
            id: account.id,
            accountName: account.accountName,
            ...account.credentialOwner === undefined ? {} : { credentialOwner: account.credentialOwner },
            ...account.enterprise === true ? { enterprise: true } : {},
            tokenExpiresAtMs: account.tokenExpiresAtMs,
            ...account.credentialIssuedAtMs === undefined ? {} : { tokenIssuedAtMs: account.credentialIssuedAtMs },
          }))
      },
      /**
       * Today's check-in state per account, for the pool table.
       *
       * Read per account through `credentialFor` (never `resolve`), so asking
       * about an account cannot change which one is billing. A per-account
       * failure is simply omitted, which the card renders as unknown.
       */
      async checkedInToday(region) {
        // Skip the read entirely when the pool is off: the card renders no pool
        // section in that state, so N upstream requests per poll would be pure
        // waste (and cost, on the upstream's side).
        if (region !== 'cn' || !poolPreferencesOf(current(), region).enabled) return {}
        const store = stacks[region].store
        const accounts = await store.accounts()
        const entries = await Promise.all(accounts.map(async account => {
          // Enterprise accounts do not support check-in; avoid that request.
          if (account.enterprise === true) return undefined
          // Once recorded done TODAY (by us or by the user in the official
          // client), never ask upstream again today — that is the whole point of
          // the day-done memory. Only an account with NO record is read, once.
          if (await isDoneToday('checkin', region, account.id)) {
            return [account.id, true] as const
          }
          const credential = await store.credentialForUse(account.id).catch(() => undefined)
          if (credential === undefined) return undefined
          const status = await client.fetchCheckinStatus(credential).catch(() => undefined)
          // Personal accounts can also have no active check-in campaign.
          if (status === undefined || !status.active) return undefined
          if (status.todayCheckedIn) {
            // The first observation of "done" is enough: persist it so no later
            // poll (nor a restart today) re-reads this account.
            await markDoneToday('checkin', region, [account.id])
          }
          return [account.id, status.todayCheckedIn] as const
        }))
        return Object.fromEntries(entries.filter(entry => entry !== undefined))
      },
      /**
       * Today's check-in state from the cells already measured this process.
       *
       * The first-paint counterpart (issue #77) of `checkedInToday`: it reads
       * `checkinStateCache` and nothing else, so painting the table never waits
       * on one request per account. An unmeasured account is absent, which the
       * card already renders as unknown rather than as "not checked in".
       */
      /**
       * Today's checked-in accounts for the first paint (issue #77).
       *
       * Reads the persistent done-today memory and NOTHING else: no upstream
       * request, so painting never blocks, and — unlike the old in-memory TTL
       * cache — it survives a restart within the same day. An account with no
       * record is absent, which the card already renders as unknown.
       */
      cachedCheckedInToday: region => doneTodayMap('checkin', region),
      /**
       * Claimable promotional benefits per account (issue #79).
       *
       * Only campaigns the account can STILL claim are returned — a claimed or
       * lapsed one is absent, which is what the issue asked for. Absent means
       * the card shows no benefit line at all.
       *
       * Two status reads per account, so it is cached for `BENEFIT_CACHE_MS` and
       * skipped entirely when the pool is off (same reasoning as
       * `checkedInToday`: no table, no request).
       */
      async benefits(region) {
        if (!poolPreferencesOf(current(), region).enabled) return {}
        const store = stacks[region].store
        const accounts = await store.accounts()
        const now = Date.now()
        const entries = await Promise.all(accounts.map(async account => {
          const cached = benefitStateCache[region]?.[account.id]
          if (cached !== undefined && now - cached.atMs < BENEFIT_CACHE_MS) {
            return [account.id, cached.views] as const
          }
          const credential = await store.credentialForUse(account.id).catch(() => undefined)
          if (credential === undefined) return undefined
          // Upstream's read endpoints advertise campaigns for enterprise/education
          // members while every WRITE answers `10001 企业账号不支持该操作`. The UI
          // must not present a button that is certain to fail (issue #129), so
          // these accounts simply have no claimable benefits.
          if (credential.enterpriseId !== undefined && credential.enterpriseId !== '') return [account.id, []] as const
          const read = await client.fetchBenefits(credential).catch(() => undefined)
          // A failed read is UNKNOWN, not "no benefits": caching an empty answer
          // would make one bad request look like a fully-claimed pool for half
          // an hour.
          if (read === undefined) return undefined
          const views = claimableBenefits(read, now)
          benefitStateCache[region] = {
            ...benefitStateCache[region],
            [account.id]: { views, atMs: now },
          }
          return [account.id, views] as const
        }))
        return Object.fromEntries(entries.filter(entry => entry !== undefined))
      },
      /**
       * Claimable benefits from the readings already taken this process.
       *
       * The first-paint counterpart of `benefits`, mirroring
       * `cachedCheckedInToday`: no request, so painting never blocks on two
       * calls per account. An unmeasured account is absent, not empty.
       */
      cachedBenefits(region) {
        if (!poolPreferencesOf(current(), region).enabled) return {}
        const now = Date.now()
        const state = benefitStateCache[region] ?? {}
        const cached: Record<string, readonly WorkBuddyBenefitView[]> = {}
        for (const [accountId, entry] of Object.entries(state)) {
          if (now - entry.atMs >= BENEFIT_CACHE_MS) continue
          cached[accountId] = entry.views
        }
        return cached
      },
      /**
       * Drop one account's cached benefit reading (issue #79).
       *
       * The claim route writes upstream itself, so this cache is the ONLY thing
       * that can keep answering "claimable" after a successful claim — and it was
       * never invalidated: the credits went up, the 领取 pill stayed for up to 30
       * minutes, and the claim looked like it had silently failed. That is the
       * exact symptom the user reported. `checkin` already deletes its entries
       * after a batch; this is the same rule for the claim.
       *
       * Deleting (rather than overwriting with the post-claim read) keeps the
       * ownership where it belongs: the route already made the authoritative
       * re-read, and the next `benefits()` refills this from live data.
       */
      invalidateBenefit(region, accountId) {
        const cached = benefitStateCache[region]
        if (cached !== undefined) delete cached[accountId]
      },
      async currentAccountId(region) {
        // The card and the session readout ask the SAME pure resolver as the
        // request path. Neither may apply a rotation just to paint a number.
        const selection = await resolvePoolSelection(region).catch((): PoolSelection => ({}))
        return selection.accountId
      },
      /**
       * Only the CN app rewards a daily check-in; the international region has
       * no equivalent here, so its card must not offer the action.
       */
      checkinSupported: region => region === 'cn',
      /**
       * What the background check-in has settled today (issue #191).
       *
       * Answers from the runner's in-memory state, which is the same object the
       * tick updates — so the card never has to guess which accounts a previous
       * attempt already handled. `undefined` when the switch is off or nothing
       * has run, which the card renders as "no status line" rather than "0 of N".
       */
      autoCheckinToday: region => {
        if (!autoCheckinEnabled(region)) return undefined
        const state = autoCheckinState[region]
        if (state === undefined) return undefined
        // The denominator came with the state, so this runs on the card's poll
        // without enumerating the credential store (see `scopeSize`).
        //
        // Day-checked (issue #232): a finished day is not rewritten until the
        // next tick, which can be up to `AUTO_CHECKIN_IDLE_MS` after midnight —
        // reporting yesterday's progress as today's is how the card came to say
        // 「今日：N 个全部已签」 while every row read 未签到.
        return todaySummary(state, Date.now(), region)
      },
      /**
       * Today's growth-job progress (issue #286), from the runner's own in-memory
       * state — same source the tick writes, so the card cannot drift from what
       * actually ran. `undefined` when the switch is off or nothing has run yet.
       */
      growthRedeemToday: region => growthTodayOf('growth-redeem', region),
      growthActivityToday: region => growthTodayOf('growth-activity', region),
      /**
       * Per-account growth completion for the row stamps (issue #286). Backed by
       * the runner's day state: an account is "done" once today's job addressed
       * it, regardless of whether it redeemed or was already active. No upstream
       * read, so it is safe on the card's poll.
       */
      // Read the PERSISTENT done-today map so the row stamps survive a restart —
      // same source as check-in, no upstream request on the card's poll. Also
      // UNION in the growth runner's own persisted day state: profiles upgraded
      // from before this store existed already have done accounts there but no
      // day-map entries, and their stamps must not vanish until the next tick.
      growthDoneAccountIds: async (region, cap) => {
        const map: Record<string, boolean> = { ...await doneTodayMap(cap, region) }
        const state = growthState[growthKey(cap, region)] ?? await readGrowthState(cap, region)
        if (state !== undefined && state.day === dayKeyFor(region, Date.now())) {
          for (const id of state.doneAccountIds) map[id] = true
        }
        return map
      },
      /**
       * Manual "run now" for a growth job (issue #286). Same batch + state as
       * the timer, but ignores the opt-in switch and the backoff clock: the user
       * asked for it now. Returns check-in-shaped rows for the shared log UI.
       */
      growthRun: async (region, action) => {
        const cap: GrowthCapability = action === 'growth-redeem' ? 'growth-redeem' : 'growth-activity'
        const key = growthKey(cap, region)
        const nowMs = Date.now()
        const today = dayKeyFor(region, nowMs)
        const stored = growthState[key] ?? await readGrowthState(cap, region)
        const state = stored === undefined || stored.day !== today
          ? emptyAutoCheckinState(today)
          : stored
        const accounts = await poolMemberAccounts(region)
        const all: GrowthTarget[] = accounts.map(account => ({
          accountId: account.id,
          accountName: account.accountName,
        }))
        const rows = await runGrowthBatch(cap, region, accounts
          .filter(account => isRenewableCredentialOwner(account.credentialOwner ?? 'desktop'))
          .map(account => ({ accountId: account.id, accountName: account.accountName })))
        // #378: a REDEEM that found no unlocked tier is `skipped`, not done —
        // the gateway's "today" is only counted after the activation tick, which
        // runs on its own timer and can land seconds after this one. Marking it
        // settled would burn the day's only attempt (issue #378). Leave it in
        // the pending set so the next 30-minute tick retries after activation.
        // Activity's `skipped` means "already active today" — that IS achieved,
        // so it stays settled.
        const settledIds = settledGrowthIds(rows, cap)
        // Manual batches must explain every checked account, including read-only
        // ones; filtering them out silently made the button look broken (#501).
        // Append after settling so a synthetic skip is never marked done today.
        rows.push(...accounts
          .filter(account => !isRenewableCredentialOwner(account.credentialOwner ?? 'desktop'))
          .map(account => ({
            accountId: account.id,
            accountName: account.accountName,
            status: 'skipped' as const,
            message: 'desktop/import credential is read-only; run growth actions in the WorkBuddy app or use plugin OAuth',
            reason: 'read-only' as const,
          })))
        // The card still shows a stable "已兑换/已点亮 X/Y" count: fold only the
        // genuinely settled accounts, never a skipped redeem.
        const folded = foldGrowthAttempt(state, settledIds, all.length, nowMs)
        growthState[key] = folded
        await writeGrowthState(cap, region, folded)
        // Persist the same settled set for the row stamps.
        await markDoneToday(cap, region, settledIds)
        return rows.map(row => ({
          accountId: row.accountId,
          accountName: row.accountName,
          status: row.status === 'done'
            ? 'claimed'
            : row.status === 'skipped' && row.reason === 'read-only'
              ? 'skipped'
              : row.status === 'skipped' ? 'already' : 'failed',
          ...row.credit === undefined ? {} : { credit: row.credit },
          ...row.message === undefined ? {} : { message: row.message },
          ...row.reason === undefined ? {} : { reason: row.reason },
        }))
      },
      /**
       * Manual "advance cat travel now" for every pooled CN account
       * (issue #463). Same batch as the background timer, but ignores the
       * opt-in switch: the user clicked, so it runs once now. Membership is
       * still the scope. The route rejects this on non-CN before reaching here.
       */
      travelSupported: region => region === 'cn',
      travelRun: async region => {
        const all: TravelTarget[] = (await poolMemberAccounts(region)).map(account => ({
          accountId: account.id,
          accountName: account.accountName,
        }))
        return runTravelBatch(region, all)
      },
      checkin: async region => {
        const rows = await checkinAllAccounts(
          await poolTargets(region),
          poolRunnerDeps(region),
        )
        // A successful claim (or an already-checked-in account) is done TODAY:
        // record it so the card shows the result at once and later polls never
        // re-read these accounts. Failed rows are left unrecorded and may be read
        // again next poll.
        await markDoneToday('checkin', region, rows
          .filter(row => row.status === 'claimed' || row.status === 'already')
          .map(row => row.accountId))
        if (rows.some(row => row.status !== 'failed')) {
          await poolMembersOf(region)
          await applyPoolSelection(region)
        }
        return rows
      },
      test: async (region, modelId, onRow) => {
        const rows = await testAllAccounts(
          await poolTargets(region),
          modelId,
          poolRunnerDeps(region),
          // Forwarded so the route can report each account as it lands. The
          // measurements are still persisted ONCE, after the whole batch: a
          // per-row write would interleave with a concurrent batch and re-read
          // the file on every account for nothing.
          onRow,
        )
        // Persist the measurements: they are what keeps failover off an account
        // that is known to be limited or rejected.
        await writePoolProbes(region, probeUpdatesOf(rows))
        return rows
      },
      catalog: region => displayModels(current(), region),
      /**
       * The model this region is FOLLOWING in automatic mode.
       *
       * `observedModelFor` is defined beside `lastRequestModelByRegion`, whose
       * doc explains why the persisted default must win over that in-memory map.
       * Exposed through the pool deps so `web-status.ts` — which cannot reach
       * this closure — resolves the target model exactly as `regionTargetModel`
       * does.
       */
      observedModel: region => observedModelFor(region),
      /**
       * Test ONE account against the region's target model.
       *
       * The per-row button's Host half. Reuses the batch's probe dependency
       * (same client, same probe size, same quota-refresh input) so a row
       * result and a batch result are the SAME measurement — only the
       * persistence is scoped to one id instead of every member.
       *
       * Returns undefined when the region cannot name a target model (the
       * same refusal the batch route reports as 409) — the card says so
       * rather than pretending a test ran.
       */
      testOne: async (region, accountId) => {
        const target = regionTargetModel(region)
        if (target === undefined) return undefined
        const store = stacks[region].store
        let credential: WorkBuddyCredential | undefined
        try {
          credential = await store.credentialForUse(accountId)
        } catch (error: unknown) {
          const accounts = await store.accounts().catch(() => [])
          return {
            accountId,
            accountName: accounts.find(account => account.id === accountId)?.accountName ?? '',
            result: {
              modelId: target,
              outcome: 'failed' as const,
              status: 0,
              message: error instanceof Error ? error.message : String(error),
            },
          }
        }
        if (credential === undefined) {
          return {
            accountId,
            accountName: '',
            result: {
              modelId: target,
              outcome: 'credential-rejected' as const,
              status: 0,
              message: 'no stored credential for this account',
            },
          }
        }
        const accounts = await store.accounts().catch(() => [])
        const accountName = accounts.find(account => account.id === accountId)?.accountName ?? ''
        const deps = poolRunnerDeps(region)
        const result = await deps.probe(credential, target)
        // Persist exactly like the batch does, scoped to the one id: the next
        // ranking, failover decision, and table render all read the same file.
        await writePoolProbes(region, probeUpdatesOf([{ accountId, accountName, result }]))
        return { accountId, accountName, result }
      },
      /**
       * Forget ONE account's plugin-stored credential (the vault entry; the
       * desktop app's files are never touched). The card rescans afterwards,
       * so the row disappears the moment the write lands.
       *
       * AND DROP THE REGION'S PERSISTED PIN, when this was the pinned account
       * (issue #155's second report). `removeAccount` forgets the selection in
       * memory only, so the next `applySelection` — a restart, or any settings
       * save — re-reads the dead id out of `accounts.<region>`, re-pins it, and
       * the tab returns to「已保存的账号在本机已不存在」with the card's advice
       * pointing at a list that state does not render. The clear is decided from
       * the settings document rather than from the store, and is scoped to the
       * one region that pinned this account: an unrelated removal must not move
       * anybody off the account they chose.
       *
       * FAIL-SOFT, like the field repair above: the credential is already gone by
       * the time this runs, so a settings write that cannot land must not be
       * reported as a failed removal — that would tell the user the account is
       * still there when it is not.
       */
      removeOne: async (region, accountId) => {
        const removed = await stacks[region].store.removeAccount(accountId)
        // An alias belongs to the account it named: deleting that account's
        // local entry must not leave a stale label behind if the same stable
        // id signs in again later (#541). Cleanup is best-effort — the
        // credential is already gone, so an alias-file failure is logged, not
        // reported as a failed removal — but always keyed to THIS region.
        try {
          await aliasStore.remove(region, accountId)
        } catch (error: unknown) {
          ctx.logger.warn('dsh-connect-workbuddy: account removed, but its local alias could not be cleaned up', error)
        }
        try {
          await clearRegionAccountSelection(
            hostSettings(),
            settingsNs,
            region,
            accountId,
            // Read the flat field as it is PERSISTED, not as the store holds it:
            // the pre-split profile pins through this key while `accounts` is
            // empty, and `selectAccountFor` falls back to it per region.
            unwrapVolatile(current().accountId),
            legacyAccountRegion,
          )
        } catch (error: unknown) {
          ctx.logger.warn(
            'dsh-connect-workbuddy: the account was removed, but the region could not be un-pinned from settings; the selection may reappear as orphaned after a restart',
            error,
          )
        }
        return removed
      },
    },
    /**
     * OAuth QR sign-in for this card. The session lives in `src/oauth.ts`
     * (in-process, keyed by loginId); the Host's only extra duty is
     * persisting the finished credential into the region's vault — the same
     * store the request path reads, so the account is selectable the moment
     * the poll answers.
     */
    oauth: {
      async start(region) {
        return oauthStart(region)
      },
      async poll(region, loginId) {
        const answer = await oauthPoll(loginId, region)
        if (!answer.done) return answer
        if ('error' in answer) return answer
        const store = stacks[region].store
        const accountId = await store.addOAuthAccount({
          accessToken: answer.account.accessToken,
          refreshToken: answer.account.refreshToken,
          expiresAtMs: answer.account.expiresAtMs,
          ...answer.account.refreshExpiresAtMs === undefined ? {} : { refreshExpiresAtMs: answer.account.refreshExpiresAtMs },
          domain: answer.account.domain,
          uid: answer.account.uid,
          ...answer.account.nickname === undefined ? {} : { nickname: answer.account.nickname },
          ...answer.account.uin === undefined ? {} : { uin: answer.account.uin },
          ...answer.account.enterpriseId === undefined ? {} : { enterpriseId: answer.account.enterpriseId },
        }).catch((error: unknown) => {
          throw new Error(
            'the account was signed in but could not be saved: '
            + (error instanceof Error ? error.message : String(error)),
          )
        })
        const accounts = await store.accounts().catch(() => [])
        const saved = accounts.find(account => account.id === accountId)
        return {
          done: true,
          accountId,
          accountName: saved?.accountName ?? answer.account.nickname ?? '',
        }
      },
    },
    /**
     * Batch credential export / import, in the transfer file format the
     * sibling credential managers share. The Host owns every byte of the
     * vault; the route only ferries parsed answers.
     */
    transfer: {
      async exportAccounts(region, accountIds): Promise<WorkBuddyTransferExportAnswer> {
        const store = stacks[region].store
        const accounts = await store.accounts().catch(() => [])
        const wanted = new Set(accountIds)
        const records: WorkBuddyTransferRecord[] = []
        for (const account of accounts) {
          if (!wanted.has(account.id)) continue
          const credential = await store.credentialForUse(account.id).catch(() => undefined)
          if (credential === undefined) continue
          records.push(transferRecordOf(credential, {
            auth: {
              accessToken: credential.accessToken,
              refreshToken: credential.refreshToken,
              expiresAt: credential.expiresAtMs > 0 ? Math.floor(credential.expiresAtMs / 1000) : 0,
              ...credential.refreshExpiresAtMs === undefined ? {} : { refreshExpiresAt: Math.floor(credential.refreshExpiresAtMs / 1000) },
              ...credential.lastRefreshAtMs === undefined ? {} : { lastRefreshTime: Math.floor(credential.lastRefreshAtMs / 1000) },
              domain: credential.domain,
            },
            account: {
              uid: credential.uid,
              ...credential.enterpriseId === undefined ? {} : { enterpriseId: credential.enterpriseId },
              ...credential.nickname === undefined ? {} : { nickname: credential.nickname },
              ...credential.uin === undefined ? {} : { uin: credential.uin },
            },
          }))
        }
        return { accounts: records }
      },
      async previewImport(region, text): Promise<WorkBuddyTransferPreview> {
        void region
        return previewTransferFile(text)
      },
      async importAccounts(region, text, indexes): Promise<WorkBuddyTransferImportAnswer> {
        // Parse FIRST so a malformed file fails the request before any vault
        // write, with the parse error as the message.
        const records = parseTransferFile(text)
        const { changes, imported, skipped } = mergeTransferRecords(
          records,
          indexes,
          region,
          domain => knownRegionOf(domain),
        )
        const store = stacks[region].store
        for (const [id, credential] of changes) {
          await store.addOAuthAccount(credential, 'import').catch(error => {
            throw new Error(
              'imported account ' + id + ' could not be stored: '
              + (error instanceof Error ? error.message : String(error)),
            )
          })
        }
        return { imported, skipped }
      },
    },
    })
  })

  /**
   * The region's nearest monthly quota refresh, or undefined when unknown.
   *
   * The monthly resource (`CapacityType 4`) is the one package that never
   * expires and resets on a cycle, so its `refreshAtMs` is the package's own
   * schedule. It is handed to a probe as EVIDENCE to store beside an
   * out-of-credit outcome — never as the moment the account becomes usable
   * again, because check-in and top-ups can land first. A failure to read it is
   * not an error: a probe that records no refresh point is still a useful probe.
   */
  const quotaRefreshOf = async (
    region: WorkBuddyRegion,
    credential: Awaited<ReturnType<WorkBuddyCredentialStore['resolve']>>,
  ): Promise<number | undefined> => {
    try {
      const credits = await client.fetchCredits(credential)
      const refreshes = credits.packages
        .filter(pack => pack.monthly && pack.refreshAtMs !== undefined)
        .map(pack => pack.refreshAtMs as number)
      return refreshes.length === 0 ? undefined : Math.min(...refreshes)
    } catch {
      return undefined
    }
  }

  /**
   * The next account to try for a request whose current account just failed,
   * or `undefined` when this region's pool has nobody left.
   *
   * Reads the pool's EXISTING measurements instead of probing: a request that
   * just failed must not spend further requests deciding who serves next (and a
   * probe of the target model would itself be billed). Candidates are this
   * region's checked-in members in rank order, minus everyone this request has
   * already tried, minus anyone a measurement says cannot serve right now — a
   * limited account whose stated cooldown has not elapsed, or one whose
   * credential the upstream rejected.
   *
   * The pool switch gates this: off means the user's account serves every
   * request and a failure is reported as-is, exactly as before the pool existed.
   *
   * Reads the candidate through `credentialForUse()` — refreshed on demand
   * (#373) but never `resolve()`: the saved selection and the store's runtime
   * rotation state stay untouched, so this is per-request borrowing rather
   * than a silent change of who pays. A token the local file says is expired
   * is refreshed first for renewable owners, never sent to the edge as-is;
   * expired read-only credentials already carry an exclusion from `rankPool`.
   *
   * Uses `localPoolMembers`, NOT `poolMembersOf`. This runs on the failure path
   * of a request the user is already waiting on, and `poolMembersOf` fetches
   * credits per member — so the expensive version turned one failed request into
   * N extra upstream calls before the retry even left. The doc above always said
   * "must not spend further requests"; the code used to contradict it. Credits
   * still steer the ranking when a recent snapshot exists, because
   * `localPoolMembers` reads the one the card's poll already paid for.
   */
  const failoverAccountFor = async (
    region: WorkBuddyRegion,
    triedAccountIds: readonly string[],
    modelId?: string,
  ): Promise<WorkBuddyCredential | undefined> => {
    if (!poolPreferencesOf(current(), region).enabled) return undefined
    await ensurePoolCredits(region)
    const tried = new Set(triedAccountIds)
    // The saved manual order, so failover honors the user's preference order
    // (issue #70's expiry guard still outranks it, inside `rankPool`).
    //
    // No `incumbentAccountId` here, deliberately (issue #347): this runs AFTER
    // the serving account failed, so the incumbent is by construction already in
    // `tried` and skipped below. Passing it would protect an account this
    // request has just abandoned.
    const prefs = poolPreferencesOf(current(), region)
    for (const row of rankPool((await chatCandidates(region, modelId)).members, Date.now(), prefs.orderAccountIds, undefined, prefs.creditFloor, prefs.expiringSoonDays ?? 3)) {
      // `excludedBy` carries the reason a measurement rules an account out.
      // Skipping on it is what makes "try until none is usable" mean usable
      // rather than merely "not yet tried": re-hitting an account the upstream
      // just limited would burn a round trip to learn what we already recorded.
      if (row.excludedBy !== undefined) continue
      if (tried.has(row.account.id)) continue
      const credential = await stacks[region].store.credentialForUse(row.account.id).catch(() => undefined)
      if (credential !== undefined) return credential
    }
    return undefined
  }

  /**
   * Why the pool left a failed request with nowhere to go, in one short clause.
   *
   * Runs ONLY after a request has already failed, so it may afford work the hot
   * path cannot — but it still reads local state only (the probe store and the
   * member list), because spending a network call to explain a failure would add
   * a second delay to a request the user is already waiting on.
   *
   * It counts rather than lists. The reply is one line inside an error message,
   * and enumerating accounts there would bury the advice; the card is where a
   * per-account breakdown belongs, and it already shows one.
   *
   * Returns `undefined` when the pool is OFF or has no members — in which case
   * there is no pool story to tell, and the shim renders its own sentence
   * without one. That is a real state, not a failure: the plugin supports
   * running with no pool at all.
   */
  const explainPoolShortfall = async (region: WorkBuddyRegion): Promise<{ message: string, transient: boolean } | undefined> => {
    if (!poolPreferencesOf(current(), region).enabled) return undefined
    const members = await localPoolMembers(region)
    if (members.length === 0) return undefined
    const nowMs = Date.now()
    const creditFloor = poolPreferencesOf(current(), region).creditFloor
    // The SAME verdict the ranking uses, asked the same way, so this explanation
    // cannot contradict the decision that produced the empty search (#376: the
    // safety line is part of that verdict, not a separate display-only fact).
    const excluded = members
      .map(member => ({
        id: member.account.id,
        excludedBy: poolExclusionOf(member, nowMs, creditFloor),
      }))
      .filter((entry): entry is { id: string, excludedBy: WorkBuddyPoolExclusion } => entry.excludedBy !== undefined)
    if (excluded.length === 0) {
      // Nothing is excluded, yet failover found no candidate: every member was
      // either already tried this request or has no resolvable credential. The
      // first is the common case and the honest one to report.
      if (members.length === 1) {
        return { message: '账号池仅有一个账号，本次请求已尝试该账号', transient: false }
      }
      return { message: '池中其余账号本次请求都已尝试过', transient: false }
    }
    // One clause per DISTINCT reason, with a count, so "三个账号都在冷却" reads
    // as one fact rather than three repetitions of the same sentence.
    const counts = new Map<WorkBuddyPoolExclusion, number>()
    for (const entry of excluded) counts.set(entry.excludedBy, (counts.get(entry.excludedBy) ?? 0) + 1)
    const parts = [...counts.entries()].map(([reason, count]) => `${String(count)} 个${poolExclusionClause(reason)}`)
    const transient = [...counts.keys()].some(reason =>
      reason === 'rate-limited' || reason === 'model-busy' || reason === 'unavailable' || reason === 'failed')
    return { message: `池中已无可用账号（${parts.join('、')}）`, transient }
  }

  /**
   * One exclusion reason as a short Chinese clause for
   * {@link explainPoolShortfall}.
   *
   * Separate from the card's own labels (`exclusion-text.ts` in the client half)
   * on purpose: those are standalone table cells ("被限流"), where these are
   * glued into a sentence and must read after a count ("1 个账号被限流"). Sharing
   * one string would force one of the two to read wrong.
   */
  function poolExclusionClause(reason: WorkBuddyPoolExclusion): string {
    switch (reason) {
      case 'credential-expired': return '账号登录已过期'
      case 'rate-limited': return '账号被限流'
      case 'out-of-credit': return '账号积分耗尽'
      case 'model-busy': return '账号撞上模型繁忙'
      case 'credential-rejected': return '账号登录已失效'
      case 'account-restricted': return '账号被上游限制使用'
      case 'not-found': return '账号已不存在'
      case 'below-credit-floor': return '账号积分低于安全线'
      case 'unavailable': return '账号暂时无法连接'
      case 'failed': return '账号请求失败'
      case 'unusable': return '账号不可用'
      default: return '账号不可用'
    }
  }

  /**
   * The last CREDITS reading per region, so a request can rank by balance
   * without fetching one.
   *
   * Credits are the ranking's second key, and they cost an upstream call per
   * member. Normal ranking reuses the last UI/check-in snapshot and omits stale
   * balances rather than fetching all members for each chat. The separate,
   * rate-limited recovery check reads only accounts with recorded credit
   * failures; it does not refresh this whole-pool ranking snapshot.
   */
  const creditsSnapshot: Partial<Record<WorkBuddyRegion, ReadonlyMap<string, WorkBuddyPoolCredits>>> = {}
  /** How long a credits reading may steer routing. */
  const CREDITS_SNAPSHOT_MS = 10 * 60_000

  /** Per-account reading times, so one fresh balance cannot mask another stale one. */
  const creditsSnapshotAt: Partial<Record<WorkBuddyRegion, ReadonlyMap<string, number>>> = {}

  /**
   * One region's pool members from LOCAL sources only: the credential store and
   * the probe store, plus the credits snapshot when it is fresh.
   *
   * The request path calls this on every chat completion, so it must not touch
   * the network. `poolMembersOf` refreshes all members on explicit UI/check-in
   * paths. Before a request, `refreshDepletedPoolCredits` separately checks only
   * recorded credit failures, at most once per minute, even with no card open.
   */
  async function localPoolMembers(
    region: WorkBuddyRegion,
    sharedCredits: Awaited<ReturnType<typeof readPoolCredits>> = {},
  ): Promise<WorkBuddyPoolMember[]> {
    const accounts = await poolMemberAccounts(region)
    const probes = await readPoolProbes(region)
    const now = Date.now()
    const credits = creditsSnapshot[region]
    const times = creditsSnapshotAt[region]
    return accounts.map(account => {
      const reading = credits?.get(account.id)
      const atMs = times?.get(account.id)
      const fresh = reading !== undefined && atMs !== undefined && now - atMs <= CREDITS_SNAPSHOT_MS
      const shared = sharedCredits[account.id]
      const sharedFresh = shared !== undefined && now - shared.atMs <= CREDITS_SNAPSHOT_MS
      // A cold reader has no in-memory snapshot. Prefer the freshest shared
      // reading WITHOUT copying it into the runtime cache: selection must be a
      // pure read, while the request path may still seed/fetch before resolving.
      const selected = sharedFresh && (!fresh || shared.atMs > (atMs ?? 0))
        ? shared
        : fresh ? { credits: reading, atMs } : undefined
      return {
        account: {
          id: account.id,
          accountName: account.accountName,
          ...account.credentialOwner === undefined ? {} : { credentialOwner: account.credentialOwner },
          ...account.enterprise === true ? { enterprise: true } : {},
        },
        ...selected === undefined ? {} : { credits: selected.credits },
        ...probes[account.id] === undefined ? {} : { probe: probes[account.id] as WorkBuddyPoolProbe },
        tokenExpiresAtMs: account.tokenExpiresAtMs,
        ...account.credentialIssuedAtMs === undefined ? {} : { tokenIssuedAtMs: account.credentialIssuedAtMs },
      }
    })
  }

  /** Routing uses the actual outgoing model, not the UI's last probe target. */
  async function chatCandidates(
    region: WorkBuddyRegion,
    modelId?: string,
    sharedCredits: Awaited<ReturnType<typeof readPoolCredits>> = {},
  ): Promise<{
    members: WorkBuddyPoolMember[], retryAt?: number
  }> {
    const members = await localPoolMembers(region, sharedCredits)
    const guard = modelId && guardFor(region)
    if (!guard || !modelId) return { members }
    const resets = await guard.accountResets(modelId, members.map(m => m.account.id))
    return chatPoolView(members, modelId, resets, Date.now(), poolPreferencesOf(current(), region).creditFloor)
  }

  /** A test may extend its own clock, never the pool backoff. A skipped test is not a measurement. */
  async function guardedProbe(
    region: WorkBuddyRegion, input: Parameters<typeof probeModel>[0], stopped?: Set<string>,
  ): ReturnType<typeof probeModel> {
    const guard = guardFor(region)
    const { modelId, credential } = input
    if (!guard) return probeModel(input)
    const id = workbuddyAccountId(credential)
    if (stopped?.has(modelId) || !await guard.canProbe(modelId, id)) {
      return { modelId, outcome: 'skipped', status: 0, message: '国内池冷却或等待对话恢复，已跳过本次测试。' }
    }
    const result = await probeModel(input)
    if (result.outcome === 'rate-limited' && result.message && businessCodeOf(result.message) === 6004) {
      stopped?.add(modelId)
      const now = Date.now()
      const retryAt = Math.max(result.retryAtMs ?? 0, parseUpstreamResetAt(result.message) ?? 0)
      await guard.limit(modelId, id, retryAt > now ? retryAt : rateResetAt(result.message, undefined, now), 'probe')
    }
    return result
  }

  /** Merge fresh balance readings into memory and the shared pool file (#411). */
  async function rememberPoolCredits(
    region: WorkBuddyRegion,
    readings: readonly { accountId: string, startedAtMs: number, credits: WorkBuddyPoolCredits }[],
  ): Promise<void> {
    if (readings.length === 0) return
    const updated = new Map(creditsSnapshot[region])
    const times = new Map(creditsSnapshotAt[region])
    for (const reading of readings) {
      if ((times.get(reading.accountId) ?? 0) <= reading.startedAtMs) {
        updated.set(reading.accountId, reading.credits)
        times.set(reading.accountId, reading.startedAtMs)
      }
    }
    creditsSnapshot[region] = updated
    creditsSnapshotAt[region] = times
    await writePoolCredits(region, readings.map(reading => ({
      accountId: reading.accountId,
      atMs: reading.startedAtMs,
      credits: reading.credits,
    })))
  }

  /**
   * Recover depleted members without blocking requests that already have a usable
   * account. Concurrent callers share one balance read per region and minute.
   * When every member is excluded, a caller may wait for recovery; disconnecting
   * releases that caller without cancelling evidence needed by other requests.
   * Positive readings update existing ranking balances without extending the
   * lifetime of unrelated cached readings or overwriting a newer UI snapshot.
   */
  const depletedRefreshAt: Partial<Record<WorkBuddyRegion, number>> = {}
  const depletedRefreshInFlight: Partial<Record<WorkBuddyRegion, Promise<void>>> = {}
  async function refreshDepletedPoolCredits(region: WorkBuddyRegion, signal?: AbortSignal): Promise<void> {
    if (!poolPreferencesOf(current(), region).enabled || signal?.aborted) return
    const members = await localPoolMembers(region)
    if (signal?.aborted) return
    let task = depletedRefreshInFlight[region]
    if (task === undefined && Date.now() >= (depletedRefreshAt[region] ?? 0)) {
      const depleted = members.filter(member => member.probe?.outcome === 'out-of-credit')
      if (depleted.length === 0) return
      depletedRefreshAt[region] = Date.now() + 60_000
      task = (async () => {
        const readings = await Promise.all(depleted.map(async member => {
          const credential = await stacks[region].store.credentialForUse(member.account.id).catch(() => undefined)
          if (credential === undefined) return undefined
          const startedAtMs = Date.now()
          const credits = await client.fetchCredits(credential).catch(() => undefined)
          return credits === undefined ? undefined : { accountId: member.account.id, startedAtMs, total: credits.total, credits }
        }))
        const completed = readings.filter(reading => reading !== undefined)
        await reconcilePoolCredits(region, completed)
        await rememberPoolCredits(region, completed)
      })().catch((error: unknown) => {
        ctx.logger.warn('dsh-connect-workbuddy: pool credit recovery failed', error)
      }).finally(() => { delete depletedRefreshInFlight[region] })
      depletedRefreshInFlight[region] = task
    }
    if (task === undefined || members.some(member => exclusionOf(member.probe, Date.now()) === undefined)) return
    if (signal === undefined) return task
    // Only the wait belongs to this request; the shared read can still help
    // another request after this client disconnects. Always remove the listener.
    await new Promise<void>(resolve => {
      const finish = (): void => {
        signal.removeEventListener('abort', finish)
        resolve()
      }
      signal.addEventListener('abort', finish, { once: true })
      if (signal.aborted) finish()
      void task.then(finish, finish)
    })
  }

  /**
   * Make the credit safety line effective before selection (#411).
   *
   * `localPoolMembers` is deliberately network-free, so a cold process used to
   * see `credits: undefined` for every member and fail open. When a floor is set
   * we first seed from the shared pool file, then fetch only missing/stale
   * balances. A region-level in-flight promise and a one-minute throttle keep
   * concurrent desktop/acp processes from stampeding the billing route.
   */
  const floorRefreshAt: Partial<Record<WorkBuddyRegion, number>> = {}
  const floorRefreshInFlight: Partial<Record<WorkBuddyRegion, Promise<void>>> = {}
  async function ensurePoolCredits(region: WorkBuddyRegion, signal?: AbortSignal): Promise<void> {
    const prefs = poolPreferencesOf(current(), region)
    if (!prefs.enabled || prefs.creditFloor <= 0 || signal?.aborted) return

    const shared = await readPoolCredits(region)
    const times = new Map(creditsSnapshotAt[region])
    const snapshot = new Map(creditsSnapshot[region])
    let seeded = false
    for (const [accountId, reading] of Object.entries(shared)) {
      if ((times.get(accountId) ?? 0) >= reading.atMs) continue
      snapshot.set(accountId, reading.credits)
      times.set(accountId, reading.atMs)
      seeded = true
    }
    if (seeded) {
      creditsSnapshot[region] = snapshot
      creditsSnapshotAt[region] = times
    }

    const members = await localPoolMembers(region)
    const missing = members.filter(member => member.credits === undefined)
    if (missing.length === 0 || signal?.aborted) return

    let task = floorRefreshInFlight[region]
    if (task === undefined && Date.now() >= (floorRefreshAt[region] ?? 0)) {
      floorRefreshAt[region] = Date.now() + 60_000
      task = (async () => {
        const readings = await Promise.all(missing.map(async member => {
          const credential = await stacks[region].store.credentialForUse(member.account.id).catch(() => undefined)
          if (credential === undefined) return undefined
          const startedAtMs = Date.now()
          const credits = await client.fetchCredits(credential).catch(() => undefined)
          return credits === undefined
            ? undefined
            : { accountId: member.account.id, startedAtMs, total: credits.total, credits }
        }))
        const completed = readings.filter(reading => reading !== undefined)
        await rememberPoolCredits(region, completed)
        await reconcilePoolCredits(region, completed)
      })().catch((error: unknown) => {
        ctx.logger.warn('dsh-connect-workbuddy: pool credit-floor refresh failed', error)
      }).finally(() => { delete floorRefreshInFlight[region] })
      floorRefreshInFlight[region] = task
    }
    if (task === undefined || signal === undefined) return task
    await new Promise<void>(resolve => {
      const finish = (): void => {
        signal.removeEventListener('abort', finish)
        resolve()
      }
      signal.addEventListener('abort', finish, { once: true })
      if (signal.aborted) finish()
      void task.then(finish, finish)
    })
  }

  /** Debounce post-request balance refreshes per account (#411). */
  const postCreditRefreshTimers: Partial<Record<WorkBuddyRegion, Map<string, ReturnType<typeof setTimeout>>>> = {}
  function schedulePoolCreditRefresh(region: WorkBuddyRegion, accountId: string): void {
    if (poolPreferencesOf(current(), region).creditFloor <= 0 || accountId === '') return
    const timers = postCreditRefreshTimers[region] ??= new Map()
    if (timers.has(accountId)) return
    const timer = setTimeout(() => {
      timers.delete(accountId)
      void (async () => {
        const credential = await stacks[region].store.credentialForUse(accountId).catch(() => undefined)
        if (credential === undefined) return
        const startedAtMs = Date.now()
        const credits = await client.fetchCredits(credential).catch(() => undefined)
        if (credits === undefined) return
        const reading = { accountId, startedAtMs, total: credits.total, credits }
        await rememberPoolCredits(region, [reading])
        await reconcilePoolCredits(region, [reading])
      })().catch((error: unknown) => {
        ctx.logger.warn('dsh-connect-workbuddy: post-request pool credit refresh failed', error)
      })
    }, 60_000)
    timer.unref?.()
    timers.set(accountId, timer)
  }

  /**
   * Record a failure a LIVE request hit, so the NEXT request starts from a
   * usable account.
   *
   * Without this the ranking only knew what the manual batch test had measured:
   * an account that had just answered 429 carried no measurement, so
   * `exclusionOf` returned "candidate" and the ranking kept picking it — every
   * request paid one failed round trip before failing over. Keeping traffic off
   * an account the upstream just refused is the pool's whole point
   * (`account-pool.ts` says exactly that about `rate-limited`), and it only
   * works if live failures count as measurements.
   *
   * Deliberately NOT recorded for `client` (HTTP 400): the upstream rejected the
   * REQUEST, which says nothing about the account, and recording it would
   * sideline a good account over a bad body.
   *
   * The reset time comes from the upstream's own words — the 429 body carries
   * 「将在 … 重置」 — which `cooldownOf` parses. Transient failures with no stated
   * time use the local short window; credit exhaustion requires balance evidence.
   *
   * The monthly package refresh is retained as upstream evidence, not as the
   * earliest recovery date: check-in and purchases can replenish credits sooner.
   * A later positive balance reading clears an older credit failure under the
   * store lock, without overwriting failures recorded during the query.
   *
   * The upstream's text is persisted alongside the outcome so the card can name
   * the reason. It is REDACTED first because this message is a raw upstream body:
   * without that, a failure containing a token-shaped string would write it into
   * a file on disk.
   */
  const recordAccountFailure = async (
    region: WorkBuddyRegion,
    accountId: string,
    failure: { status: number, kind: UpstreamErrorKind, message: string, modelId?: string, retryAtMs?: number },
  ): Promise<void> => {
    if (!poolPreferencesOf(current(), region).enabled) return
    if (failure.kind === 'client' || failure.kind === 'model_tier') return
    // ISSUE #337: a request that never reached the upstream (`status: 0`) used
    // to be dropped here entirely. A pool then kept picking the same account,
    // failing over on every turn, and injecting a "switched account" notice —
    // because the failure was never measured, so ranking always put it first.
    //
    // But not every `status: 0` is a network failure worth recording:
    // - `cancelled before send` is the user/host aborting, not the account;
    // - a wireIdentity/local-config error also surfaces as `transport error:`
    //   through the same catch. Neither should bench a healthy account.
    // Only a genuine `fetch failed` is recorded, with an explicit SHORT cooldown
    // (not the generic 30-minute fallback, which would bench on a momentary
    // blip). See {@link TRANSPORT_COOLDOWN_MS}.
    const transport = failure.status === 0
    if (transport) {
      const message = failure.message
      // `cancelled before send` carries no `transport error:` prefix, so the
      // prefix+substring test below already excludes it; kept as an explicit
      // guard so the intent survives a future change to upstream's wording.
      if (message === 'cancelled before send') return
      if (!/transport error:.*fetch failed/iu.test(message)) return
      // A momentary network blip must not DOWNGRADE a conclusive earlier verdict:
      // an out-of-credit row carries the upstream's monthly reset time, and a
      // credential-rejected / restricted row means "re-auth, waiting won't help".
      // Turning either into a 60s `unavailable` would drop that reset time and
      // briefly put a dead token back into rotation. mergePoolProbe replaces the
      // whole record when the update carries retryAtMs, which ours does.
      const existing = (await readPoolProbes(region))[accountId]
      if (existing !== undefined
        && (existing.outcome === 'out-of-credit'
          || existing.outcome === 'credential-rejected'
          || existing.outcome === 'account-restricted')) return
    }
    // Only accounts this pool covers. Membership is the explicit "yes, spend
    // this account's credits" tick, and a measurement steers routing.
    const members = poolPreferencesOf(current(), region).memberAccountIds
    if (members.length > 0 && !members.includes(accountId)) return
    const outcome = outcomeOfFailure(failure.status, failure.message)
    // Only for the outcome that HAS a real answer to look up. `quotaRefreshOf`
    // makes an upstream call, and a rate limit or a transport blip has no
    // refresh point to find — paying for that read would spend a request to
    // learn nothing.
    const quotaRefreshAtMs = outcome === 'out-of-credit'
      ? await stacks[region].store.credentialForUse(accountId)
        .then(credential => credential === undefined ? undefined : quotaRefreshOf(region, credential))
        .catch(() => undefined)
      : undefined
    const cooled = cooldownOf({
      outcome,
      retryAfter: null,
      nowMs: Date.now(),
      body: failure.message,
      ...quotaRefreshAtMs === undefined ? {} : { quotaRefreshAtMs },
    })
    // A transport failure has no upstream `retryAtMs`, so `cooldownOf` returns
    // none and ranking would fall back to POOL_UNKNOWN_COOLDOWN_MS (30 min).
    // Give it the explicit short window instead — enough to stop the next
    // request re-picking this account, short enough to heal quickly.
    const retryAtMs = transport
      ? Date.now() + TRANSPORT_COOLDOWN_MS
      : failure.retryAtMs ?? cooled.retryAtMs
    const message = failure.message === '' ? '' : redactUpstreamText(failure.message)
    await writePoolProbes(region, {
      [accountId]: {
        outcome,
        atMs: Date.now(),
        // Named explicitly, because this site OVERWRITES whatever the last
        // "test" measured. Without the label, a user who watched this account
        // measure `ok` and then found it limited had no way to tell "a live
        // request really hit the limit just now" from "the file went back to
        // an older value" — and the record kept no history to check.
        source: 'live-request',
        // WHICH model failed (issue #61). `6004` is account × model, so a live
        // failure on model A must not read as a statement about model B — nor
        // erase the fact that a different model once answered.
        ...failure.modelId === undefined ? {} : { modelId: failure.modelId },
        ...retryAtMs === undefined ? {} : { retryAtMs },
        ...message === '' ? {} : { message },
      },
    })
  }

  interface PoolSelection {
    accountId?: string
    /** The runtime/shared incumbent used for the stable-tie rule. */
    incumbent?: string
    retryAt?: number
  }

  /**
   * Resolve who the next request would bill WITHOUT changing selection state.
   *
   * Request routing, the global panel and the session balance readout all call
   * this one rule. It reads the runtime override, a fresh shared rotation and
   * the freshest local/shared credit snapshots, then applies the same probes,
   * model cooldowns and credit floor as routing. It never fetches balances,
   * renews credentials, calls `setRotatedAccount` or writes the shared file.
   *
   * With the pool off it reads the SAVED credential, ignoring any stale runtime
   * override left by an earlier pool-on period.
   */
  const resolvePoolSelection = async (region: WorkBuddyRegion, modelId?: string): Promise<PoolSelection> => {
    const store = stacks[region].store
    const prefs = poolPreferencesOf(current(), region)
    if (!prefs.enabled) {
      const credential = await store.savedCredential()
      return credential === undefined ? {} : { accountId: workbuddyAccountId(credential) }
    }

    // WHO IS SERVING RIGHT NOW, so a tie cannot flip the pool (issue #347).
    // Prefer this process's override; a new process adopts the last shared
    // decision so desktop/acp/headless do not all pick the same first account.
    let incumbent = store.rotatedAccount()
    if (incumbent === undefined) {
      const shared = await readPoolRotation(region)
      if (shared !== undefined && shared.accountId !== '' && Date.now() - shared.atMs <= CREDITS_SNAPSHOT_MS) {
        incumbent = shared.accountId
      }
    }
    const sharedCredits = await readPoolCredits(region)
    const { members, retryAt } = await chatCandidates(region, modelId, sharedCredits)
    if (retryAt !== undefined) return { retryAt }
    const winner = rankPool(
      members,
      Date.now(),
      prefs.orderAccountIds,
      incumbent,
      prefs.creditFloor,
      prefs.expiringSoonDays ?? 3,
    ).find(row => row.excludedBy === undefined)
    return {
      ...winner === undefined ? {} : { accountId: winner.account.id },
      ...incumbent === undefined ? {} : { incumbent },
    }
  }

  /**
   * Apply the pure resolver's result to this process and the shared rotation.
   *
   * Called once per chat request. The request path may first seed/fetch missing
   * credit-floor balances (#411); read-only surfaces deliberately skip that
   * network step and call `resolvePoolSelection` directly. With the pool OFF the
   * override is cleared so the user's saved choice is billed immediately.
   *
   * The override is runtime-only and never written to settings. Best-effort: a
   * failure leaves the previous state in effect, and the request still goes out
   * to the user's saved account when the pool is off.
   */
  const applyPoolSelection = async (region: WorkBuddyRegion, signal?: AbortSignal, modelId?: string): Promise<void | number> => {
    const store = stacks[region].store
    if (!poolPreferencesOf(current(), region).enabled) {
      store.setRotatedAccount(undefined)
      return
    }
    // A floor without a balance is not a safety line. Seed/fetch before ranking
    // so a cold desktop/acp process cannot fail open on every member (#411).
    await ensurePoolCredits(region, signal)
    if (signal?.aborted) return

    const selection = await resolvePoolSelection(region, modelId)
    if (selection.retryAt !== undefined) return selection.retryAt
    store.setRotatedAccount(selection.accountId)
    if ((selection.accountId ?? '') !== (selection.incumbent ?? '')) {
      void writePoolRotation(region, selection.accountId ?? '', Date.now())
    }
  }

  /**
   * One region's POOL members, each with its credits and last measurement.
   *
   * Only CHECKED accounts: an unchecked account is not a candidate to bill, so
   * it must not reach the ranking that decides who serves.
   *
   * Read through `credentialForUse()` — refreshed on demand (#373) but never
   * `resolve()` — so no account's selection state is touched: a batch must
   * measure every member without changing which one is billing. Credits are
   * fetched per account and a failure degrades to "unknown" for that row only
   * — one unreadable balance must not blank the whole pool.
   */
  async function poolMembersOf(region: WorkBuddyRegion): Promise<WorkBuddyPoolMember[]> {
    const store = stacks[region].store
    const accounts = await poolMemberAccounts(region)
    const recordedProbes = await readPoolProbes(region)
    const creditReadings: { accountId: string, startedAtMs: number, total: number, credits: WorkBuddyPoolCredits }[] = []
    const rows = await Promise.all(accounts.map(async account => {
      const credential = await store.credentialForUse(account.id).catch(() => undefined)
      const startedAtMs = Date.now()
      const credits = credential === undefined
        ? undefined
        : await client.fetchCredits(credential).catch(() => undefined)
      if (credits !== undefined) creditReadings.push({ accountId: account.id, startedAtMs, total: credits.total, credits })
      return {
        account: {
          id: account.id,
          accountName: account.accountName,
          ...account.credentialOwner === undefined ? {} : { credentialOwner: account.credentialOwner },
          ...account.enterprise === true ? { enterprise: true } : {},
        },
        // Keep package deadlines in the snapshot used by request routing:
        // ranking checks monthly refreshes against its own clock. The web
        // status still projects only the one-off expiry totals for display.
        ...credits === undefined ? {} : { credits },
        tokenExpiresAtMs: account.tokenExpiresAtMs,
        ...account.credentialIssuedAtMs === undefined ? {} : { tokenIssuedAtMs: account.credentialIssuedAtMs },
      }
    }))
    // 签到或充值后的正余额可以提前解除旧的月度等待记录；查询失败或仍为零时保留。
    // #305：正余额同样证伪了「token 被拒」——有余额就说明这次请求上游认了这把
    // token，那条 credential-rejected 应被清掉，不再 sticky。
    const probes = creditReadings.some(reading => {
      const outcome = recordedProbes[reading.accountId]?.outcome
      return outcome === 'out-of-credit' || outcome === 'credential-rejected'
    })
      ? await reconcilePoolCredits(region, creditReadings)
      : recordedProbes
    // Remember the balances for the REQUEST path, which cannot afford to fetch
    // them (`localPoolMembers`). Written here because this is the one place the
    // pool pays for a credits reading — the card's poll and every batch test run
    // through it — so the snapshot is exactly as fresh as the numbers the user
    // is looking at.
    await rememberPoolCredits(region, creditReadings)
    return rows.map(row => ({
      ...row,
      ...probes[row.account.id] === undefined ? {} : { probe: probes[row.account.id] as WorkBuddyPoolProbe },
    }))
  }

  /**
   * The model a per-row test would use right now: the SAME resolution the
   * batch route performs (`resolveProbeModel` over the region's displayed
   * catalog, the saved preference and the observed model — including a
   * per-account override, issue #61), so a row test and a batch test never
   * measure different models.
   * Undefined mirrors the route's 409 states.
   */
  const regionTargetModel = (region: WorkBuddyRegion): string | undefined =>
    // ISSUE #330: the model the user is ACTUALLY on wins over an arbitrary free
    // one, but never over an explicit saved preference. The precedence lives in
    // `resolveProbeModel` so it can be tested without a live shim, catalog
    // refresh or credentials — see its doc for why each step is ordered so.
    // `observedModelFor` (persisted-first) is the single source of that
    // observation, shared with the card through the pool deps.
    resolveProbeModel(
      displayModels(current(), region),
      poolPreferencesOf(current(), region).targetModelId,
      observedModelFor(region),
    ).modelId

  /** One region's pool preferences, with the schema's defaults applied. */
  /**
   * WHERE this region's credit readout sits (issue #62).
   *
   * A local reader rather than a schema default so a config written before the
   * setting existed reads as `composer` — the seat that was the only one, so an
   * upgrade moves nothing on screen.
   */
  const creditPositionOf = (config: Config, region: WorkBuddyRegion): WorkBuddyCreditPosition =>
    regionStateOf(config, region).creditPosition === 'stats' ? 'stats' : 'composer'

  /**
   * The card's refresh interval, coerced against the offered set.
   *
   * Coerced HERE rather than trusted from the config, for the same reason
   * `resolveProbeInputTokens` coerces its own: a hand-edited `cordis.patch.yml`
   * can carry any number, and `setInterval(…, 0)` would turn a display refresh
   * into a busy loop against the upstream. An unrecognized value falls back to
   * the default rather than to the smallest step — the safe direction for a
   * setting whose whole purpose is bounding request volume.
   */
  const pollIntervalOf = (config: Config): number => {
    const raw = unwrapVolatile(config.pollIntervalMs)
    return typeof raw === 'number' && WORKBUDDY_POLL_INTERVALS_MS.includes(raw)
      ? raw
      : WORKBUDDY_DEFAULT_POLL_INTERVAL_MS
  }

  const poolPreferencesOf = (config: Config, region: WorkBuddyRegion) => {
    const pool = regionStateOf(config, region).pool
    const probeInputTokens = pool?.probeInputTokens
    return {
      enabled: pool?.enabled === true,
      cascadeGuard: region === 'cn' && pool?.cascadeGuard !== false,
      autoWaitForReset: region === 'cn' && pool?.autoWaitForReset === true,
      targetModelId: pool?.targetModelId ?? '',
      // Passed through as a plain copy: the config value is a live cosmokit
      // reference on the 0.1.7 line, and handing that to a route would let a
      // settings mutation change what a running request resolves against.
      // Passed through RAW (not coerced here): `resolveProbeInputTokens` owns
      // that decision and is the only place that knows the offered set. Coercing
      // in two places is how a menu and its validation drift apart.
      //
      // Spread rather than assigned, because `exactOptionalPropertyTypes` makes
      // an explicit `undefined` a different thing from an absent key — and the
      // consumers of this type rely on absence meaning "never chose".
      ...probeInputTokens === undefined ? {} : { probeInputTokens },
      memberAccountIds: pool?.memberAccountIds ?? [],
      orderAccountIds: pool?.orderAccountIds ?? [],
      // #376: 0 (or absent on an older profile) disables the safety line.
      creditFloor: pool?.creditFloor ?? 0,
      // 缺省/非法值回落到旧的固定 3 天；上限 365，防止手改配置把窗口无限放宽。
      expiringSoonDays: typeof pool?.expiringSoonDays === 'number' && Number.isFinite(pool.expiringSoonDays) && pool.expiringSoonDays >= 0 ? Math.min(pool.expiringSoonDays, 365) : 3,
      // `=== true`, not `?? false`: an older profile has no key at all, and an
      // absent answer must read as OFF — this switch authorises a real WRITE.
      autoCheckin: pool?.autoCheckin === true,
      growthRedeem: pool?.growthRedeem === true,
      growthActivity: pool?.growthActivity === true,
      growthTravel: pool?.growthTravel === true,
      // `!== false`, not `=== true`: this switch is opt-OUT, so an absent key
      // (an older profile, or one written before the field existed) must read as
      // ON. Spelling it the other way would make the Host default it off while
      // the card's own default says on — the exact Host/card skew the wire type
      // documents.
      refreshCredentials: pool?.refreshCredentials !== false,
    }
  }

  /**
   * The accounts the user has checked into this region's pool.
   *
   * Membership is an EXPLICIT opt-in list, not "every local sign-in": the two
   * batch actions spend real credits and claim real rewards, so which accounts
   * they touch has to be the user's decision rather than a side effect of
   * having signed in on this machine. An account that is not checked is
   * untouched by check-in, testing, and rotation alike.
   */
  async function poolMemberAccounts(region: WorkBuddyRegion) {
    const saved = poolPreferencesOf(current(), region).memberAccountIds
    if (saved.length === 0) return []
    const accounts = await stacks[region].store.accounts()
    const byId = new Map(accounts.map(account => [account.id, account]))
    // The shared rule ANSWERS this question and this site only supplies the
    // store's order (see `effectiveMembersOf`'s contract) plus the id→row
    // lookup. The obvious shape — filter `accounts` by a set built from the
    // rule — is deceptive: it makes the delegation unobservable, because
    // `accounts.filter(id ∈ (store ∩ saved))` collapses to `accounts ∩ saved`
    // for ANY membership rule at all. That version passed every test while the
    // rule could have been deleted; the independent verification proved it. So
    // the rule's own output drives the result.
    return effectiveMembersOf(
      accounts.map(account => account.id),
      new Set(saved),
    ).flatMap(id => {
      const account = byId.get(id)
      return account === undefined ? [] : [account]
    })
  }

  /** The batch runner's view of one region's pool members. */
  async function poolTargets(region: WorkBuddyRegion): Promise<WorkBuddyPoolTarget[]> {
    const accounts = await poolMemberAccounts(region)
    return accounts.map(account => ({
      accountId: account.id,
      accountName: account.accountName,
      credentialOwner: account.credentialOwner ?? 'desktop',
      // Enterprise members have no consumer check-in (issue #124); the runner
      // skips them instead of spending a request on a refusal it can predict.
      ...account.enterprise === true ? { enterprise: true } : {},
    }))
  }

  /**
   * The two actions' shared dependency set.
   *
   * `credentialForUse` — never `resolve()` — is what makes a batch possible at
   * all: it fetches any account's credential WITHOUT changing the region's
   * selection, so testing every account cannot switch the account that bills
   * the user's live traffic. Unlike plain `credentialFor`, it refreshes an
   * EXPIRED token on demand (#373): a batch must never send a token the local
   * file already says is dead. The refresh writes that account's vault entry,
   * never the region's selected account.
   */
  function poolRunnerDeps(region: WorkBuddyRegion): WorkBuddyPoolRunnerDeps {
    const store = stacks[region].store
    // Scope the stop to this batch. Tests never advance the chat backoff.
    const stopped = new Set<string>()
    return {
      credentialFor: accountId => store.credentialForUse(accountId),
      fetchCheckinStatus: credential => client.fetchCheckinStatus(credential),
      claimDailyCheckin: credential => client.claimDailyCheckin(credential),
      probe: async (credential, modelId) => {
        if (!isRenewableCredentialOwner(credentialOwnerOf(credential))) {
          return {
            modelId,
            outcome: 'skipped',
            status: 0,
            message: 'desktop/import credential is read-only; chat probe skipped so the WorkBuddy app is not signed out',
          }
        }
        // The SAME quota-refresh input the single-model probe route passes.
        // Without it an exhausted account reports "the upstream gave no time",
        // so the card could not say when a drained account returns — and the
        // pool would re-test it blindly instead of waiting for the reset. The
        // read is best-effort: a probe without a cooldown is still a useful
        // probe (see `quotaRefreshOf`).
        const quotaRefreshAtMs = await quotaRefreshOf(region, credential)
        // The user's chosen probe size, coerced against the offered set. Read
        // HERE rather than captured when these deps were built, so changing the
        // setting takes effect on the very next test rather than the next reload.
        const inputTokens = resolveProbeInputTokens(
          poolPreferencesOf(current(), region).probeInputTokens,
        )
        return guardedProbe(region, {
          client,
          credential,
          modelId,
          nowMs: Date.now(),
          inputTokens,
          ...quotaRefreshAtMs === undefined ? {} : { quotaRefreshAtMs },
        }, stopped)
      },
    }
  }

  /**
   * One-shot startup gate shared by every background timer family (issue #623).
   *
   * `readBaseDelaySec` is live rather than a captured number: a saved
   * `startupDelaySec` must reach the first arm without a reload. The gate's
   * `delayFor` returns 0 for every later arm, so turning a switch on after launch
   * still starts immediately; see `src/startup-stagger.ts`.
   */
  const startupGate = createStartupGate(() => unwrapVolatile(current().startupDelaySec))

  /**
   * The automatic daily check-in (issue #191).
   *
   * A single timer per region, armed only when the user ticks the switch. The
   * rules live in `src/auto-checkin.ts` (pure) and the memory in
   * `src/auto-checkin-store.ts`; this block owns only the two things those
   * modules deliberately do not: a real clock and a real batch call.
   *
   * ## Why a re-arming one-shot instead of `setInterval`
   *
   * The interval is not constant: a failure walks a widening backoff, a finished
   * day idles, and a day rollover resets everything. `setInterval` can only
   * express a fixed period, so the delay is computed per tick and the timer is
   * re-armed from the tick's own `finally`. The alternative — a 30-minute
   * `setInterval` plus "is it due?" inside — would sleep past the short first
   * retries (30 s, 60 s) and make a transient fault look like a 30-minute outage.
   *
   * ## Why the timer never stops
   *
   * Even when the day is finished the timer re-arms at {@link AUTO_CHECKIN_IDLE_MS}.
   * A timer that stops after its first successful day cannot notice the next
   * CN midnight (Asia/Shanghai), so the feature would silently work exactly
   * once — the failure mode this whole design exists to avoid. The idle tick
   * costs no request: `isDue` answers "nothing pending" before any I/O.
   *
   * ## Why it is safe to run alongside a manual press
   *
   * `checkinAllAccounts` reads status first and reports `already` WITHOUT a
   * claim, so two overlapping runs cannot double-claim. The batch is also
   * serial, so the worst case is one redundant status request per account.
   */
  const autoCheckinTimers: Partial<Record<WorkBuddyRegion, ReturnType<typeof setTimeout>>> = {}
  /** In-memory mirror of the on-disk state, so a tick does not re-read the file. */
  const autoCheckinState: Partial<Record<WorkBuddyRegion, AutoCheckinState>> = {}
  /** Guards against a second tick landing while one is still running. */
  const autoCheckinRunning: Partial<Record<WorkBuddyRegion, boolean>> = {}

  /** Whether the user has asked for the background check-in on this region. */
  function autoCheckinEnabled(region: WorkBuddyRegion): boolean {
    if (!autoCheckinRegions().includes(region)) return false
    return poolPreferencesOf(current(), region).autoCheckin === true
  }

  /**
   * One tick: decide, run, fold, persist, re-arm.
   *
   * Deliberately never throws — a background feature that can take down `apply`
   * (or a later tick) over a disk error would be worse than not having it.
   */
  async function autoCheckinTick(region: WorkBuddyRegion): Promise<void> {
    if (autoCheckinRunning[region] === true) return
    autoCheckinRunning[region] = true
    try {
      // Read the switch EVERY tick, not once at `apply`: turning it off must
      // stop the next tick, and the settings object is live.
      if (!autoCheckinEnabled(region)) return
      const nowMs = Date.now()
      const today = dayKeyFor(region, nowMs)
      const stored = autoCheckinState[region] ?? await readAutoCheckinState(region)
      // A new day in the region's zone resets everything. `day` is the only
      // field that decides this, so the state cannot trust a stale
      // `doneAccountIds` across the CN (Asia/Shanghai) reset.
      const state = stored === undefined || stored.day !== today
        ? emptyAutoCheckinState(today)
        : stored
      autoCheckinState[region] = state
      const targets = pendingTargets(await poolTargets(region), state)
      if (!isDue(state, targets.length, nowMs)) {
        // Nothing owed right now. Re-arm and do NO I/O — this is the branch that
        // makes an idle day cost nothing.
        scheduleAutoCheckin(region, AUTO_CHECKIN_IDLE_MS)
        return
      }
      const rows = await checkinAllAccounts(targets, poolRunnerDeps(region))
      // Record successful claims as done today — same as the manual action — so
      // later polls never re-read them. Failed rows stay unrecorded.
      await markDoneToday('checkin', region, rows
        .filter(row => row.status === 'claimed' || row.status === 'already')
        .map(row => row.accountId))
      // Refresh balance evidence and selection immediately after check-in.
      if (rows.some(row => row.status !== 'failed')) {
        await poolMembersOf(region)
        await applyPoolSelection(region)
      }
      // `scopeSize` is the count this attempt was measured against: pending
      // targets PLUS whatever the day already settled, which is the honest
      // denominator for "N of M" even after a membership edit.
      const folded = foldAttempt(state, rows, nowMs, targets.length + state.doneAccountIds.length)
      autoCheckinState[region] = folded
      await writeAutoCheckinState(region, folded)
      const pending = pendingTargets(await poolTargets(region), folded).length
      scheduleAutoCheckin(region, nextDelayMs(folded, pending) ?? AUTO_CHECKIN_IDLE_MS)
    } catch (error: unknown) {
      // A throw here is OUR fault (a store read, a pool enumeration), not the
      // upstream's. Log it and re-arm on the slow clock so one bad tick cannot
      // stop the feature for the rest of the day.
      ctx.logger.warn(`dsh-connect-workbuddy: auto check-in tick failed (${region})`, error)
      scheduleAutoCheckin(region, AUTO_CHECKIN_IDLE_MS)
    } finally {
      autoCheckinRunning[region] = false
    }
  }

  /** Arm the next tick, replacing any pending one. */
  function scheduleAutoCheckin(region: WorkBuddyRegion, delayMs: number): void {
    const existing = autoCheckinTimers[region]
    if (existing !== undefined) clearTimeout(existing)
    const timer = setTimeout(() => { void autoCheckinTick(region) }, delayMs)
    // A pending check-in must not hold the host process open: this is a
    // convenience, and a host that is shutting down should not wait 30 minutes
    // for it. (Tests' fake timers have no `unref`.)
    timer.unref?.()
    autoCheckinTimers[region] = timer
  }

  /**
   * Arm or disarm every region to match the saved switches.
   *
   * Called once at `apply` and again on every settings change, so flipping the
   * switch takes effect without a restart. Disarming CLEARS the timer rather
   * than leaving it to notice: an off switch must stop the work immediately, not
   * at the next tick.
   */
  function syncAutoCheckin(): void {
    for (const region of autoCheckinRegions()) {
      if (autoCheckinEnabled(region)) {
        if (autoCheckinTimers[region] === undefined) {
          scheduleAutoCheckin(region, startupGate.delayFor(startupTaskKey('auto-checkin', region)))
        }
        continue
      }
      const timer = autoCheckinTimers[region]
      if (timer !== undefined) {
        clearTimeout(timer)
        delete autoCheckinTimers[region]
      }
    }
  }

  /** Stop every timer; called on unload. */
  function stopAutoCheckin(): void {
    for (const region of autoCheckinRegions()) {
      const timer = autoCheckinTimers[region]
      if (timer !== undefined) clearTimeout(timer)
      delete autoCheckinTimers[region]
    }
  }

  syncAutoCheckin()
  ctx.effect(() => () => { stopAutoCheckin() })

  /* ---------------------------------------------------------------------- *
   * Scheduled PRICE refresh: multipliers + promotion badges, per region.
   *
   * Same timer shape as auto check-in (a re-arming one-shot, because the delay
   * changes with the user's interval and with the outcome of each tick), but a
   * much simpler payload: the tick does ONE read-only GET and applies it to the
   * rows already saved. Nothing spends credits, nothing adds or withdraws a
   * model, and nothing writes the user's selection.
   *
   * WHY IT RUNS AT STARTUP. `lastAttemptAtMs` starts absent, and
   * `isMultiplierRefreshDue` answers "due" for that state — so the first tick
   * is owed as soon as the harness starts. That is not redundant with the
   * startup catalog read: the startup read is a FULL directory refresh whose
   * result is the runtime catalog, while this is the narrow "reprice what is
   * saved" answer whose outcome the card reports. Issue #623 moved this first
   * tick behind `startupDelaySec` plus the task/region slot and jitter, so it
   * still runs in the startup window without joining the burst; `0` restores
   * the immediate start.
   *
   * The state is IN MEMORY ONLY (`MultiplierRefreshState`): a restart
   * necessarily re-reads anyway, so a persisted timestamp would only let a new
   * process skip its own first refresh.
   * ---------------------------------------------------------------------- */
  const multiplierTimers: Partial<Record<WorkBuddyRegion, ReturnType<typeof setTimeout>>> = {}
  const multiplierState: Partial<Record<WorkBuddyRegion, MultiplierRefreshState>> = {}
  const multiplierRunning: Partial<Record<WorkBuddyRegion, boolean>> = {}
  /**
   * The interval the CURRENT timer was armed with.
   *
   * Needed because the tick reads the interval only when it runs: without this a
   * user who went from 24h to 1h would keep waiting out the old 24 hours.
   * Tracked per region because the two regions can hold different values.
   */
  const multiplierArmedHours: Partial<Record<WorkBuddyRegion, number>> = {}

  /** Whether the user asked for the scheduled price refresh on this region. */
  function multiplierRefreshEnabled(region: WorkBuddyRegion): boolean {
    return regionStateOf(current(), region).autoRefreshMultipliers !== false
  }

  /** The interval the user chose, coerced onto the offered set. */
  function multiplierRefreshHours(region: WorkBuddyRegion): number {
    return multiplierRefreshHoursOf(regionStateOf(current(), region).multiplierRefreshHours)
  }

  /**
   * One tick: decide, run, record, re-arm.
   *
   * Never throws — a background feature that could take down `apply` or a later
   * tick over a disk or network error would be worse than not having it.
   */
  async function multiplierRefreshTick(region: WorkBuddyRegion): Promise<void> {
    if (multiplierRunning[region] === true) return
    multiplierRunning[region] = true
    // THIS TIMER HAS ALREADY FIRED, so its handle is dead. Dropping it here —
    // before any branch can return — is what keeps every exit path honest, and it
    // is load-bearing rather than tidy: `syncMultiplierRefresh` treats a present
    // handle as "a tick is already scheduled" and skips arming. A branch that
    // returned without clearing it left a ghost behind, and the next switch-on
    // then saw `multiplierTimers[region] !== undefined` and armed nothing at all —
    // the timer never fired again for the rest of the session.
    delete multiplierTimers[region]
    delete multiplierArmedHours[region]
    try {
      // Read the switch EVERY tick, not once at `apply`: turning it off must
      // stop the next tick, and the settings object is live.
      //
      // NEITHER DISARMING BRANCH RE-ARMS. `syncMultiplierRefresh` is the only
      // thing that seeds a timer, and every switch that can reach these branches
      // is volatile, so it runs again the moment the user changes one — which is
      // the only event that could make another tick worth having. Re-arming here
      // instead is what produced the 0 ms spin: the due-delay helper answers 0
      // for a never-run state, so a region that was off before its FIRST tick
      // kept resetting a zero-length timer.
      if (!multiplierRefreshEnabled(region)) return
      const hours = multiplierRefreshHours(region)
      const state = multiplierState[region] ?? emptyMultiplierRefreshState()
      if (!isMultiplierRefreshDue(state, hours, Date.now())) {
        armMultiplierTimer(region, nextMultiplierRefreshDelayMs(state, hours, Date.now()))
        return
      }
      // A switched-off region advertises nothing to price, and its route is
      // withdrawn — the read would be pure waste. Nothing to re-arm either: see
      // the note above.
      if (!regionEnabled(current(), region)) return
      // The first tick is armed at `apply`, which runs BEFORE the shim's
      // listeners hold their port and before the credential store has scanned.
      // Waiting here rather than failing means the startup refresh warms up
      // instead of recording an error the card would show for six hours.
      await stacks[region].shim.ready
      // NOBODY SIGNED IN IS NOT A FAILURE. A region the user does not use still
      // carries `enabled: true` by default, so every cycle would throw
      // "no signed-in account" and the card would paint it red forever — the
      // report that produced this branch. Asking `current()` first separates the
      // two facts (`resolve()` throws for both "no account" and "the upstream
      // refused"), and an ENCRYPTED credential file is deliberately NOT skipped
      // here: that is a real problem the user must act on, and it surfaces from
      // `resolve()` below through the ordinary error path.
      const signedIn = await stacks[region].store.current() !== undefined
      if (!signedIn) {
        multiplierState[region] = multiplierRefreshPaused(state)
        // A HEARTBEAT, not a re-arm for an attempt: nothing is owed, but the
        // timer must come back or a later sign-in would never be noticed —
        // credentials live in files, and a file appearing sends no
        // `loader/volatile-update`. The normal interval keeps this at the
        // cadence the user chose rather than adding a second clock.
        armMultiplierTimer(region, multiplierRefreshIntervalMs(multiplierRefreshHours(region)))
        return
      }
      const attemptedAt = Date.now()
      let next: MultiplierRefreshState
      try {
        const result = await refreshMultipliersFor(region)
        next = multiplierRefreshSucceeded(result.changed, result.degraded, Date.now())
      } catch (error: unknown) {
        // A FAILED ATTEMPT STILL COUNTS AS AN ATTEMPT, so the next one is a
        // backoff step away instead of a spin. The reason rides along for the
        // card.
        //
        // A 429 becomes a PAUSE rather than a backoff step: the upstream named a
        // time in its response body, and guessing a shorter one would just ask
        // again to be refused. `clampedRateLimitPauseMs` owns the bounds,
        // including the case where the stated time is the MONTHLY quota reset
        // weeks out.
        next = multiplierRefreshFailed(
          state,
          error instanceof Error ? error.message : String(error),
          Date.now(),
          rateLimitPauseOf(error, attemptedAt, multiplierRefreshHours(region)),
        )
      }
      multiplierState[region] = next
      // RE-READ THE INTERVAL rather than reusing the one read at the top: this
      // tick awaited a network read, and the user can change the interval while
      // it is in flight. `armMultiplierTimer` records whatever it armed with, so
      // arming on a stale value would make the next `syncMultiplierRefresh`
      // believe the new interval was already in effect and leave it unapplied.
      if (!multiplierRefreshEnabled(region)) return
      armMultiplierTimer(region, nextMultiplierRefreshDelayMs(next, multiplierRefreshHours(region), Date.now()))
    } catch (error: unknown) {
      // A throw here is OUR fault (a settings read), not the upstream's: log it
      // and re-arm on the default interval so one bad tick cannot stop the
      // feature.
      ctx.logger.warn(`dsh-connect-workbuddy: multiplier refresh tick failed (${region})`, error)
      armMultiplierTimer(region, multiplierRefreshHoursOf(undefined) * 60 * 60_000)
    } finally {
      multiplierRunning[region] = false
    }
  }

  /**
   * How long a failed read should pause this region, when the upstream said.
   *
   * `undefined` for every failure that is not a 429 — a transport error, a
   * refused document, an empty roster — so those fall to the ordinary backoff
   * ladder. A 429 is different in kind: it is the upstream TELLING us when to
   * come back, and `parseUpstreamResetAt` is the same reader the probe path uses
   * for the identical body (`{"code":6004,"msg":"…将在 X 重置…"}`), so the two
   * features cannot disagree about what the gateway said.
   *
   * The stated time is passed through `clampedRateLimitPauseMs` rather than used
   * raw: this gateway's 429 body is also where the MONTHLY quota reset point can
   * appear, and honouring that verbatim was the difference between "wait five
   * minutes" and "wait until next month".
   */
  function rateLimitPauseOf(
    error: unknown,
    nowMs: number,
    hours: number,
  ): number | undefined {
    if (!(error instanceof WorkBuddyUpstreamError) || error.status !== 429) return undefined
    return clampedRateLimitPauseMs(
      parseUpstreamResetAt(upstreamBodyOf(error)),
      multiplierRefreshIntervalMs(hours),
      nowMs,
    )
  }

  /** Arm the next tick, replacing any pending one. */
  function armMultiplierTimer(region: WorkBuddyRegion, delayMs: number): void {
    const existing = multiplierTimers[region]
    if (existing !== undefined) clearTimeout(existing)
    const timer = setTimeout(() => { void multiplierRefreshTick(region) }, delayMs)
    // A pending refresh must not hold the host process open.
    timer.unref?.()
    multiplierTimers[region] = timer
    multiplierArmedHours[region] = multiplierRefreshHours(region)
  }

  /**
   * Arm or disarm every region to match the saved switches.
   *
   * Called once at `apply` and again on every settings change, so flipping the
   * switch or changing the interval takes effect without a restart. Disarming
   * CLEARS the timer rather than leaving it to notice.
   *
   * AN INTERVAL CHANGE RE-ARMS. The tick reads the interval only when it runs,
   * so a timer armed for 24 hours would honour the OLD value until it fired —
   * switching from 24h to 1h would appear to do nothing for a day. Re-arming on
   * the new interval is what makes the dropdown's effect immediate.
   */
  function syncMultiplierRefresh(): void {
    for (const region of REGION_KEYS) {
      if (multiplierRefreshEnabled(region)) {
        const hours = multiplierRefreshHours(region)
        if (multiplierTimers[region] === undefined) {
          armMultiplierTimer(region, startupGate.delayFor(startupTaskKey('multiplier-refresh', region)))
          continue
        }
        if (multiplierArmedHours[region] !== hours) {
          const state = multiplierState[region] ?? emptyMultiplierRefreshState()
          armMultiplierTimer(region, nextMultiplierRefreshDelayMs(state, hours, Date.now()))
        }
        continue
      }
      stopMultiplierTimer(region)
    }
  }

  /** Clear one region's pending tick, if any. */
  function stopMultiplierTimer(region: WorkBuddyRegion): void {
    const timer = multiplierTimers[region]
    if (timer !== undefined) clearTimeout(timer)
    delete multiplierTimers[region]
    delete multiplierArmedHours[region]
  }

  /** Stop every timer; called on unload. */
  function stopMultiplierRefresh(): void {
    for (const region of REGION_KEYS) stopMultiplierTimer(region)
  }

  syncMultiplierRefresh()
  ctx.effect(() => () => { stopMultiplierRefresh() })

  /* ---------------------------------------------------------------------- *
   * Background growth tasks (issue #286): streak redeem + active-today.
   *
   * Same timer shape as auto-check-in, but keyed by (capability, region) so the
   * three daily states — checked-in, active, redeemed — never overwrite one
   * another. Both capabilities run in BOTH regions; the two opt-in switches are
   * independent, and each capability's idempotency is enforced at the SOURCE:
   *   - redeem sends only tiers the gateway marked `available`;
   *   - activity reads the heatmap and sends NO ACP session when already active.
   * A per-day `doneAccountIds` is only a cost optimisation on top (skip accounts
   * this process already settled today), never the correctness guarantee.
   * ---------------------------------------------------------------------- */
  const growthTimers: Partial<Record<string, ReturnType<typeof setTimeout>>> = {}
  const growthState: Partial<Record<string, AutoCheckinState>> = {}
  const growthRunning: Partial<Record<string, boolean>> = {}
  const GROWTH_IDLE_MS = AUTO_CHECKIN_IDLE_MS
  const growthKey = (cap: GrowthCapability, region: WorkBuddyRegion): string => `${cap}:${region}`

  /** Today's summary for one growth job, for the card's status line. */
  function growthTodayOf(
    cap: GrowthCapability,
    region: WorkBuddyRegion,
  ): WorkBuddyWebGrowthToday | undefined {
    if (!growthEnabled(cap, region)) return undefined
    const state = growthState[growthKey(cap, region)]
    return growthTodaySummary(state, dayKeyFor(region, Date.now()))
  }

  /** Both growth capabilities apply to both regions — unlike check-in. */
  const GROWTH_REGIONS: readonly WorkBuddyRegion[] = ['cn', 'global']
  const GROWTH_CAPABILITIES: readonly GrowthCapability[] = ['growth-redeem', 'growth-activity']

  function growthEnabled(cap: GrowthCapability, region: WorkBuddyRegion): boolean {
    const prefs = poolPreferencesOf(current(), region)
    // #385: `enabled` is the ROUTING switch (who serves a request and how a
    // failure fails over), NOT the authorization for automation. The member
    // list (`memberAccountIds`) is saved and read independently of `enabled`
    // —`poolMemberAccounts` never checks it. Gating these two auto switches
    // on `enabled` made them silently never run while `autoCheckin` (which
    // has no such gate) still did: the same card showed three switches on and
    // only one working, with no explanation. Align with autoCheckin: the
    // opt-in switch alone decides. An empty member list still means no target
    // and no upstream call, so `enabled: false` + no members is a no-op.
    return cap === 'growth-redeem' ? prefs.growthRedeem : prefs.growthActivity
  }

  /** The ACP model for one region: its first advertised model, or a safe fallback. */
  function growthAcpModel(region: WorkBuddyRegion): string {
    const roster = displayModels(current(), region).filter(model => !isRouterModelId(model.id))
    return roster[0]?.id ?? (region === 'cn' ? 'hy3' : 'deepseek-v4.1-flash')
  }

  /**
   * Execute one growth batch over the given targets — the ONE implementation
   * both the background timer and the manual "run now" button call. Never throws
   * at the batch level; each account's problem is captured on its own row by the
   * runner. Returns the raw growth rows (done/skipped/failed).
   */
  async function runGrowthBatch(
    cap: GrowthCapability,
    region: WorkBuddyRegion,
    targets: readonly GrowthTarget[],
  ): Promise<ReturnType<typeof redeemGrowthAll>> {
    const store = stacks[region].store
    if (cap === 'growth-redeem') {
      return redeemGrowthAll(targets, {
        credentialFor: async id => {
          const credential = await store.credentialForUse(id)
          if (credential !== undefined && !isRenewableCredentialOwner(credentialOwnerOf(credential))) {
            throw new WorkBuddyReadOnlyCredentialError(credentialOwnerOf(credential) === 'desktop' ? 'desktop' : 'import')
          }
          return credential
        },
        readStreak: credential => client.fetchGrowthStreak(credential as WorkBuddyCredential),
        redeem: (credential, tier) => client.redeemGrowthTier(credential as WorkBuddyCredential, tier),
      })
    }
    const model = growthAcpModel(region)
    return activateGrowthAll(targets, async accountId => {
      const credential = await store.credentialForUse(accountId)
      if (credential === undefined) return { status: 'failed', reason: 'no stored credential' }
      if (!isRenewableCredentialOwner(credentialOwnerOf(credential))) {
        return { status: 'failed', reason: 'desktop/import credential is read-only; activate in the WorkBuddy app' }
      }
      // One host derivation for both the console API and its Origin/Referer,
      // following the credential's own region — never a region argument.
      const host = growthHostOf(credential)
      return activateGrowth({
        base: host,
        accessToken: credential.accessToken,
        origin: host,
        model,
        heatmap: async () => {
          const cell = await client.fetchGrowthToday(credential)
          return cell === undefined ? undefined : { isActive: cell.isActive, score: cell.score }
        },
      })
    })
  }

  /** Run one capability for one region across its pooled members. Never throws. */
  async function growthTick(cap: GrowthCapability, region: WorkBuddyRegion): Promise<void> {
    const key = growthKey(cap, region)
    if (growthRunning[key] === true) return
    growthRunning[key] = true
    try {
      if (!growthEnabled(cap, region)) return
      const nowMs = Date.now()
      const today = dayKeyFor(region, nowMs)
      const stored = growthState[key] ?? await readGrowthState(cap, region)
      const state = stored === undefined || stored.day !== today
        ? emptyAutoCheckinState(today)
        : stored
      growthState[key] = state
      const all: GrowthTarget[] = (await poolMemberAccounts(region))
        .filter(account => isRenewableCredentialOwner(account.credentialOwner ?? 'desktop'))
        .map(account => ({
        accountId: account.id,
        accountName: account.accountName,
      }))
      const targets = growthPendingTargets(all, state)
      if (targets.length === 0) {
        // Everyone was already settled today: nothing to retry, just keep the
        // idle heartbeat alive for the day rollover.
        scheduleGrowth(cap, region, GROWTH_IDLE_MS)
        return
      }
      const rows = await runGrowthBatch(cap, region, targets)
      // #378: a skipped REDEEM (no tier unlocked yet because the activation
      // tick has not landed) must NOT be filed as done — that burns the day's
      // only automatic attempt. The next 30-minute tick retries it. Activity's
      // skipped means already-active and stays settled. The card's displayed
      // "已兑换/已点亮 X/Y" is unchanged: it reads only the settled set.
      const settledIds = settledGrowthIds(rows, cap)
      const folded = foldGrowthAttempt(state, settledIds, all.length, nowMs)
      growthState[key] = folded
      await writeGrowthState(cap, region, folded)
      await markDoneToday(cap, region, settledIds)
      scheduleGrowth(cap, region, GROWTH_IDLE_MS)
    } catch (error: unknown) {
      ctx.logger.warn(`dsh-connect-workbuddy: growth tick failed (${cap}/${region})`, error)
      scheduleGrowth(cap, region, GROWTH_IDLE_MS)
    } finally {
      growthRunning[key] = false
    }
  }

  function scheduleGrowth(cap: GrowthCapability, region: WorkBuddyRegion, delayMs: number): void {
    const key = growthKey(cap, region)
    const existing = growthTimers[key]
    if (existing !== undefined) clearTimeout(existing)
    const timer = setTimeout(() => { void growthTick(cap, region) }, delayMs)
    timer.unref?.()
    growthTimers[key] = timer
  }

  function syncGrowth(): void {
    for (const cap of GROWTH_CAPABILITIES) {
      for (const region of GROWTH_REGIONS) {
        const key = growthKey(cap, region)
        if (growthEnabled(cap, region)) {
          if (growthTimers[key] === undefined) {
            scheduleGrowth(cap, region, startupGate.delayFor(startupTaskKey(cap, region)))
          }
          continue
        }
        const timer = growthTimers[key]
        if (timer !== undefined) {
          clearTimeout(timer)
          delete growthTimers[key]
        }
      }
    }
  }

  function stopGrowth(): void {
    for (const timer of Object.values(growthTimers)) clearTimeout(timer)
    for (const key of Object.keys(growthTimers)) delete growthTimers[key]
  }

  // The settings object is live; re-sync on every write just like auto-check-in.
  // Called once here and again from the settings-change path below.
  function refreshGrowthSchedules(): void { syncGrowth() }
  refreshGrowthSchedules()
  ctx.effect(() => () => { stopGrowth() })

  /* ---------------------------------------------------------------------- *
   * Buddy cat travel (issue #463) — CN-only sibling of the growth jobs.
   *
   * Same timer shape as the growth jobs, kept separate because travel is NOT
   * a once-a-day settlement: a trip lasts 1–4 hours and the reward must be
   * collected before the next dispatch, so the job runs on a recurring
   * heartbeat (the idle growth cadence, 30 minutes) for as long as the switch
   * is on. It is gated on the opt-in switch alone, exactly like check-in and
   * growth after #385 — pool.enabled is the routing switch, not consent for
   * automation, and an empty member list still means no targets and no
   * request.
   *
   * Only CN has the travel module: international accounts return an empty
   * data object, so this loop never arms there and a hand-edited profile
   * cannot make it spend requests per account on a refusal.
   * ---------------------------------------------------------------------- */
  const travelTimers: Partial<Record<WorkBuddyRegion, ReturnType<typeof setTimeout>>> = {}
  const travelRunning: Partial<Record<WorkBuddyRegion, boolean>> = {}
  // One lifetime per plugin instance. Disposal cancels manual and scheduled
  // batches, including the current account, and prevents timer re-arming.
  // A settings toggle controls only the clock, not this lifetime.
  const travelLifetime = new AbortController()
  const travelSignal = travelLifetime.signal
  const TRAVEL_REGIONS: readonly WorkBuddyRegion[] = ['cn']

  function travelEnabled(region: WorkBuddyRegion): boolean {
    if (region !== 'cn') return false
    return poolPreferencesOf(current(), region).growthTravel
  }

  /** One travel batch over the given targets — the ONE implementation both the timer and manual button call. */
  async function runTravelBatch(region: WorkBuddyRegion, targets: readonly TravelTarget[]): Promise<TravelRow[]> {
    const store = stacks[region].store
    return runTravelAll(targets, {
      signal: travelSignal,
      credentialFor: id => store.credentialForUse(id),
      readStatus: credential => client.fetchTravelStatus(credential as WorkBuddyCredential, travelSignal),
      readLocations: credential => client.fetchTravelConfig(credential as WorkBuddyCredential, travelSignal),
      depart: (credential, locationId) => client.departTravel(credential as WorkBuddyCredential, locationId, travelSignal),
      claim: (credential, recordId) => client.claimTravel(credential as WorkBuddyCredential, recordId, travelSignal),
      isNoBuddy: isTravelNoBuddyError,
    })
  }

  async function travelTick(region: WorkBuddyRegion): Promise<void> {
    if (travelSignal.aborted || travelRunning[region] === true) return
    travelRunning[region] = true
    try {
      if (!travelEnabled(region)) return
      const all: TravelTarget[] = (await poolMemberAccounts(region)).map(account => ({
        accountId: account.id,
        accountName: account.accountName,
      }))
      if (all.length > 0) await runTravelBatch(region, all)
    } catch (error: unknown) {
      ctx.logger.warn(`dsh-connect-workbuddy: travel tick failed (${region})`, error)
    } finally {
      travelRunning[region] = false
      // Re-arm only when the switch is STILL on and no pending timer exists.
      // A quick off→on can arm a fresh zero-delay timer while this tick is in
      // flight; that timer fires (clearing its registration below), sees
      // `travelRunning`, and returns — this line then keeps the heartbeat
      // alive. When the tick settles while the switch is off, arm NOTHING: a
      // timer armed during the off window would fire on the disabled early
      // return and leave a ghost registration that makes the next enable skip
      // scheduling forever.
      if (!travelSignal.aborted && travelEnabled(region) && travelTimers[region] === undefined) {
        scheduleTravel(region, TRAVEL_IDLE_MS)
      }
    }
  }

  function scheduleTravel(region: WorkBuddyRegion, delayMs: number): void {
    if (travelSignal.aborted) return
    const existing = travelTimers[region]
    if (existing !== undefined) clearTimeout(existing)
    const timer = setTimeout(() => {
      if (travelSignal.aborted) return
      // Clear the registration as soon as the timer fires, BEFORE any running
      // guard can return: a fired handle is not a pending timer, and leaving it
      // registered would make `travelTick`'s finally skip re-arming.
      if (travelTimers[region] === timer) delete travelTimers[region]
      void travelTick(region)
    }, delayMs)
    timer.unref?.()
    travelTimers[region] = timer
  }

  function syncTravel(): void {
    if (travelSignal.aborted) return
    for (const region of TRAVEL_REGIONS) {
      if (travelEnabled(region)) {
        if (travelTimers[region] === undefined) {
          scheduleTravel(region, startupGate.delayFor(startupTaskKey('travel', region)))
        }
        continue
      }
      const timer = travelTimers[region]
      if (timer !== undefined) {
        clearTimeout(timer)
        delete travelTimers[region]
      }
    }
  }

  function stopTravel(): void {
    travelLifetime.abort()
    for (const timer of Object.values(travelTimers)) clearTimeout(timer)
    for (const region of Object.keys(travelTimers) as WorkBuddyRegion[]) delete travelTimers[region]
  }

  function refreshTravelSchedules(): void { syncTravel() }
  refreshTravelSchedules()
  ctx.effect(() => () => { stopTravel() })

  /* ----------------------------------------------------------------------
   * Credential renewal: its own clock, as a peer of the reward jobs.
   *
   * WHY NOT A SUB-STEP of check-in. The reward jobs all talk to APIs a consumer
   * account owns, so they deliberately skip enterprise members (`enterprise` in
   * `auth.ts` means "no consumer check-in"). Renewal answers a different
   * question — "can this credential still be sent" — and every pool member needs
   * that answer, enterprise included. Hanging it off check-in would have
   * inherited the skip and let enterprise tokens expire in silence.
   *
   * WHY IT NEEDS ONE AT ALL. `credentialForUse` only runs when something else
   * already needed a credential, so without a wake-up source the only refresh
   * attempt lands in the final minutes before expiry. That is the whole defect:
   * one upstream hiccup, or another client having rotated the refresh token
   * first, then turns a healthy account into a permanent `credential-rejected`.
   *
   * WHY EVERY 30 MINUTES when the token lives 28 days. The interval is not what
   * decides whether a refresh happens — `refreshMarginMsFor` decides that per
   * account, and in the steady state a pass is a local file read that sends
   * nothing. The interval only bounds how late a refresh can be, and 30 minutes
   * matches the two reward heartbeats so the whole plugin wakes on one rhythm.
   *
   * The switch is per region and gates early renewal in the credential store
   * too: turning it off stops the next on-use early refresh immediately, not
   * only this timer. The timer still only covers pool members; the store gate
   * covers every hand-out path for the region (see `needsRefresh` in auth.ts).
   * -------------------------------------------------------------------- */
  const credentialTimers: Partial<Record<WorkBuddyRegion, ReturnType<typeof setTimeout>>> = {}
  const credentialRunning: Partial<Record<WorkBuddyRegion, boolean>> = {}

  /** The regions the renewal loop covers: both, like growth and unlike check-in. */
  const CREDENTIAL_REGIONS: readonly WorkBuddyRegion[] = ['cn', 'global']
  const CREDENTIAL_IDLE_MS = AUTO_CHECKIN_IDLE_MS

  function credentialRefreshEnabled(region: WorkBuddyRegion): boolean {
    // The opt-in switch alone decides, exactly as `growthEnabled` documents
    // (#385): `pool.enabled` is the ROUTING switch, and gating automation on it
    // is how the card once showed three switches on with only one working.
    //
    // A NON-EMPTY member list is required as well, and for a different reason: a
    // pass over zero members provably does nothing, so arming a timer for it is a
    // wake-up that can only re-arm itself. An empty list is a real state (a fresh
    // profile, or the user unchecked everyone), and the settings-change hook
    // re-syncs the moment it stops being empty.
    const prefs = poolPreferencesOf(current(), region)
    return prefs.refreshCredentials && prefs.memberAccountIds.length > 0
  }

  /**
   * One pass over one region's pool members. Never throws.
   *
   * `credentialForUse` is the whole job: it reads the credential, asks
   * `needsRefresh`, de-dupes a concurrent refresh of the same account and writes
   * the result back. Nothing here looks at the outcome — a refresh that cannot
   * succeed must not stop the rest of the pool, and `refreshNow` already leaves a
   * usable unexpired token in place when it fails.
   *
   * Members only, and only plugin-owned sessions are renewed. Desktop, imported,
   * and unclassified legacy credentials stay read-only even when checked into
   * the pool.
   */
  async function credentialRefreshTick(region: WorkBuddyRegion): Promise<void> {
    if (credentialRunning[region] === true) return
    credentialRunning[region] = true
    try {
      // Re-read the switch on EVERY tick, not once at `apply`: turning it off
      // must stop the work, and the settings object is live.
      if (!credentialRefreshEnabled(region)) return
      for (const member of await poolMemberAccounts(region)) {
        if (!isRenewableCredentialOwner(member.credentialOwner ?? 'desktop')) continue
        await stacks[region].store.credentialForUse(member.id, 'background').catch(() => undefined)
      }
      scheduleCredentialRefresh(region, CREDENTIAL_IDLE_MS)
    } catch (error: unknown) {
      // A background pass that takes down `apply` (or a later tick) over one bad
      // read would be worse than not having it. Re-armed here as well: a
      // transient failure must not be the reason the feature stops for good.
      ctx.logger.warn(`dsh-connect-workbuddy: credential renewal tick failed (${region})`, error)
      if (credentialRefreshEnabled(region)) scheduleCredentialRefresh(region, CREDENTIAL_IDLE_MS)
    } finally {
      // Deliberately NOT the re-arm site. Re-arming in `finally` would also fire
      // on the disabled early-return above, so a switched-off region would keep
      // waking forever to discover it is still switched off — the spin the
      // multiplier job already had to be fixed for. The two exit paths re-arm
      // themselves, and `syncCredentialRefresh` owns the armed/disarmed state.
      credentialRunning[region] = false
    }
  }

  function scheduleCredentialRefresh(region: WorkBuddyRegion, delayMs: number): void {
    const existing = credentialTimers[region]
    if (existing !== undefined) clearTimeout(existing)
    // `unref` for the same reason as the reward timers: a background job must
    // never be the thing keeping the host process alive.
    const timer = setTimeout(() => { void credentialRefreshTick(region) }, delayMs)
    timer.unref?.()
    credentialTimers[region] = timer
  }

  function syncCredentialRefresh(): void {
    for (const region of CREDENTIAL_REGIONS) {
      if (credentialRefreshEnabled(region)) {
        if (credentialTimers[region] === undefined) {
          scheduleCredentialRefresh(region, startupGate.delayFor(startupTaskKey('credential-refresh', region)))
        }
        continue
      }
      const timer = credentialTimers[region]
      if (timer !== undefined) {
        clearTimeout(timer)
        delete credentialTimers[region]
      }
    }
  }

  function stopCredentialRefresh(): void {
    for (const timer of Object.values(credentialTimers)) clearTimeout(timer)
    for (const key of Object.keys(credentialTimers)) delete credentialTimers[key as WorkBuddyRegion]
  }

  // Live settings: turning the switch off must stop the next pass, not the one
  // after it. Called once here and again from the settings-change path below.
  function refreshCredentialSchedules(): void { syncCredentialRefresh() }
  refreshCredentialSchedules()
  ctx.effect(() => () => { stopCredentialRefresh() })

  // Settings registration (0.1.7+ only).
  // `SettingsForms` dropped `installSection` entirely and exposes
  // `configure({auto}, owner)`; calling the removed method unconditionally made
  // `apply()` throw on 0.1.7 (`ctx.settings.installSection is not a function`)
  // and took down the WHOLE plugin. Since 2.1.0 the plugin supports DSH
  // 0.1.7-rc.1 and up only, so `configure` is the sole path and is called
  // unconditionally — the pre-0.1.7 `SettingsProvider.installSection` branch
  // is gone with the line it served.
  //
  // The call goes through a narrow local type rather than a blanket `any`: the
  // installed typings describe the 0.1.5 line only, so `configure` is not on
  // `SettingsProvider` and the event names below are not in `Events`. Naming
  // the shapes here keeps the widening honest and reviewable.
  interface SettingsShapes {
    configure: (presentation: { auto?: boolean }, owner?: unknown) => () => void
    /**
     * 写一个设置命名空间下的字段——卡片上那个 SDK 总开关用的就是它。
     *
     * 只在 0.1.7 起存在（`tests/settings-integration.spec.ts` 也是这么用的），
     * 所以这里是可选：老宿主上卡片会退化成只读（开关置灰），而不是让整个面板
     * 抛出。
     */
    update?: (ns: string, patch: Record<string, unknown>) => Promise<unknown>
    /** 0.2.x: volatile 字段的路径级写入 + 带 revision 的并发保护（issue #332）。 */
    describe?(): readonly { ns: string, revision: number, user?: Record<string, unknown>, base?: Record<string, unknown> }[]
    mutate?(ns: string, ops: readonly SettingsPathOp[], expectedRevision?: number): Promise<unknown>
  }

  // `inject` rather than a direct read: `settings` is an optional service, and
  // the callback runs once it is actually present. `configure` returns a
  // disposer that must be registered with the calling plugin's effects, or the
  // presentation policy leaks past disposal (the first-party plugins do the
  // same: `child.effect(() => child.settings.configure({ auto: false }, …))`).
  ctx.inject(['settings'], (sctx) => {
    const settings = sctx.settings as unknown as SettingsShapes
    ctx.effect(() => settings.configure({ auto: true }, ctx.fiber))
    // The search provider switch needs the same service to point the host's
    // `web.searchProvider` at us. Captured live; the callback may run after the
    // search registration block below has already been evaluated.
    webSettings = settings
    syncWorkBuddySearch()
  })

  /**
   * The one settings WRITE the card is allowed to make: the SDK master switch.
   *
   * Resolved lazily (not captured at mount) because `settings` is an optional
   * service and the card may ask before that service is present — a captured
   * `undefined` would make the switch permanently read-only on that host.
   * Returns `false` rather than throwing when the host has no `update`: the
   * panel renders the same switch either way, and a thrown error there would
   * surface as "saving failed" for a capability the host simply lacks.
   *
   * ⚠️ The namespace MUST be `settingsNs` — the Loader entry id the host
   * actually serves — never the declared `WORKBUDDY_SETTINGS_NS` fallback. The
   * settings service resolves an entry by EXACT id
   * (`entries().find(row => row.options.id === ns)`) and throws
   * `No configurable plugin entry "workbuddy"` for a name it does not serve.
   * Every other write path here already threads `settingsNs`
   * (`writeRegionCatalog`, `healRegionsField`, the `__save` route); this one
   * shipped with the bare constant, so on the live Desktop host — whose entry is
   * `include:dsh-connect-workbuddy` — the switch answered HTTP 500 and could
   * never be turned on.
   */
  const writeDeviceSdkEnabled = async (enabled: boolean): Promise<boolean> => {
    const host = ctx.get('settings') as unknown as SettingsShapes | undefined
    if (host?.update === undefined) return false
    await host.update(settingsNs, { deviceSdkEnabled: enabled })
    return true
  }

  // 0.1.7 hands volatile values back as live references and announces each
  // write on this event, so the card's selections are re-read after one. The
  // event does not exist on 0.1.5, which never emits it.
  ;(ctx as unknown as { on(name: string, listener: () => void): unknown })
    .on('loader/volatile-update', () => {
      applySelection(current())
      // The auto check-in switch lives in the same volatile region slot, so this
      // is also where turning it on or off takes effect — without a restart.
      syncAutoCheckin()
      // The two growth switches (issue #286) are volatile siblings; re-arm or
      // disarm their timers on the same update so a toggle takes effect at once.
      refreshGrowthSchedules()
      // The cat-travel switch (issue #463) is a volatile sibling too: toggling
      // it arms or disarms its CN timer immediately, with no restart.
      refreshTravelSchedules()
      // Credential renewal is a sibling too, with its own clock: same rule, the
      // switch has to bite on the next write rather than at the next restart.
      refreshCredentialSchedules()
      // The price-refresh switch and its interval are volatile siblings of the
      // same slot: turning either one changes when the next tick is armed.
      syncMultiplierRefresh()
      // 总开关同样是 volatile：不重挂，所以预热链要在这里跟随，否则关着启动的
      // 进程打开开关后永远没有定时器（只有一次请求才偶尔取到 token）。
      syncDeviceSdk()
      // 搜索 provider 的开关也是 volatile：开/关立即注册/注销，不重载插件。
      syncWorkBuddySearch()
    })

  // Initial wiring: selections, per-region catalogs from the saved state.
  applySelection(config)

  // Sweep stale per-account ledger files once at startup (#448 re-review #4).
  // `pruneLedgerDays` only runs on write, so an account that was deleted or went
  // idle left its file on disk forever; this anchors the 60-day retention to
  // TODAY across all files. Fire-and-forget: never blocks plugin load, never throws.
  void pruneLedgerFiles()

  // Attribute the legacy single-account selection to its own region once the
  // local scan can tell which one that is, then re-apply. Until this resolves
  // (or when no legacy field exists) both regions simply run their defaults.
  void (async () => {
    try {
      const region = await legacyAttributionRegion(current(), async candidate =>
        stacks[candidate].store.accounts())
      if (region === undefined) {
        // Either no legacy field, or the saved account vanished (the app
        // replaced its sign-in): both regions keep their defaults and the card
        // lets the user re-select.
        return
      }
      legacyAccountRegion = region
      applySelection(current())
    } catch {
      // Scan failure: keep defaults; the next card-driven scan converges.
    }
  })()

  let stopped = false
  let heartbeatWrite: Promise<WorkBuddyHostHeartbeatOwner | undefined> | undefined

  ctx.effect(() => async () => {
    stopped = true
    for (const region of REGION_KEYS) void stacks[region].shim.close()
    // A write already in progress settles before its own receipt is removed.
    // Startup failures that never wrote have no heartbeat to clear.
    const owner = await heartbeatWrite
    if (owner !== undefined) await clearHostHeartbeat(owner)
  })

  void Promise.all(REGION_KEYS.map(region => stacks[region].shim.ready))
    .then(async () => {
      if (stopped) return

      const adapters = {} as Record<WorkBuddyRegion, WorkBuddyAdapter>
      // The host services that can fold history are optional: a host without the
      // compaction bundle loaded simply has no `compaction` service, and the
      // rescue then reports "nothing folded" instead of failing a request.
      // Resolved per attempt rather than captured, because plugin load order
      // decides when each service exists.
      const contextRescue = createContextRescue(() => ({
        meter: hostService<RescueTokenMeter>('tokenMeter'),
        compaction: hostService<RescueCompaction>('compaction'),
        agents: hostService<RescueAgents>('agents'),
        log: (message: string, error?: unknown) => { ctx.logger.warn(message, error) },
      }))
      try {
        // Constructed only once the listeners hold their ports: a provider's
        // models read the shim origin at construction time.
        for (const region of REGION_KEYS) {
          adapters[region] = createWorkBuddyAdapter({
            shim: stacks[region].shim,
            store: stacks[region].store,
            catalog: stacks[region].catalog,
            resolveSession: id => {
              const sessions = hostService<AccountSessionRegistry>('sessions')
              const agents = hostService<AccountSessionRegistry>('agents')
              const found = accountSessionForRequest(id, { sessions, agents })
              if (found === undefined) {
                const present = (registry: AccountSessionRegistry | undefined): boolean => {
                  try { return accountSessionOf(registry?.get?.(id)) !== undefined } catch { return false }
                }
                ctx.logger.warn(
                  `dsh-connect-workbuddy: session lookup failed for ${id}; `
                  + `sessions=${sessions === undefined ? 'unavailable' : 'available'}, `
                  + `agents=${agents === undefined ? 'unavailable' : 'available'}, `
                  + `sessionFound=${present(sessions)}, agentFound=${present(agents)}`,
                )
              }
              return found
            },
            provider: WORKBUDDY_PROVIDERS[region],
            displayName: WORKBUDDY_PROVIDER_DISPLAY_NAMES[region],
            // #387: read live so a saved budget takes effect on the next
            // profile rebuild (a settings save refreshes the catalog).
            imageRequestBudgetMiB: () => unwrapVolatile(current().imageRequestBudgetMiB) ?? 0,
            resolveAttachments: () => ctx.get('attachments'),
            resolveContextRescue: () => contextRescue,
            /**
             * Issue #179: the per-model default tier, read LIVE for the same
             * reason as the switch below — the card saves it mid-session, and a
             * captured map would keep dispatching the old tier until a reload.
             *
             * `current()` rather than the captured `config` is what makes a save
             * take effect on the very next request; `applySelection` still runs
             * `invalidateCatalog()` on the same write, which is what re-publishes
             * the advertised `defaultEffort` to the host's model catalog.
             */
            defaultThinkingEfforts: () => regionStateOf(current(), region).defaultThinkingEfforts ?? {},
            // Read through `current()` (not the captured `config`) so the
            // switch applies to the NEXT request: the user turns it on while
            // looking at a working-notes turn, and a stale capture would make
            // that look like a broken toggle.
            dropForeignThinking: () => unwrapVolatile(current().dropForeignThinking) === true,
            dropAllThinking: () => unwrapVolatile(current().dropAllThinking) === true,
            // Route B: LIVE getter; see the shim's matching getter. Both use
            // `current()` so the model shape and the header reader never
            // disagree about whether the switch is on for a given request.
            sessionConversationId: () => unwrapVolatile(current().sessionConversationId) === true,
            onForeignThinking: blocks => {
              latestForeignThinking = { blocks, atMs: Date.now() }
              // NAME THE REASON THAT ACTUALLY APPLIED.
              //
              // This callback fires for all three repairs, so the message has to
              // be chosen by which one ran, not by which switches happen to be
              // off. Testing only `dropForeignThinking !== true` meant a user who
              // turned on the #213 redaction got a log line claiming a
              // cross-provider switch (#163) — a different cause with a different
              // fix, sending them to the wrong issue while the real reason (their
              // own switch) went unmentioned.
              if (unwrapVolatile(current().dropAllThinking) === true) {
                ctx.logger.warn(
                  `dsh-connect-workbuddy: dropped ${blocks.length} thinking block(s) `
                  + 'before a WorkBuddy request because the reasoning-redaction switch is on; see issue #213',
                )
              } else if (unwrapVolatile(current().dropForeignThinking) !== true) {
                // Cross-provider blocks are dropped even when the switch is off.
                // Name that edit in the log: it changes bytes the upstream would
                // otherwise count, and the user may be looking for the reason
                // their transcript lost the other provider's working notes.
                ctx.logger.warn(
                  `dsh-connect-workbuddy: dropped ${blocks.length} cross-provider thinking block(s) `
                  + 'before a WorkBuddy request (provider switch); see issue #163',
                )
              }
            },
          })
        }
        invalidateCatalog = () => {
          for (const region of REGION_KEYS) adapters[region].invalidate()
        }

        let releaseAdapterCn: (() => void) | undefined
        let releaseAdapterGlobal: (() => void) | undefined
        let releaseDirectory: (() => void) | undefined
        try {
          // Always register the route first: an empty INITIAL registration is
          // invalid (`INVALID_ADAPTER`), while `replace([])` on a live one is
          // explicitly legal. `syncRegionRegistration` below then withdraws the
          // route for a region the user has switched off, in the same synchronous
          // section, so nothing observes the transient route.
          releaseAdapterCn = registration.cn.adapter = ctx.llm.registerAdapter([WORKBUDDY_PROVIDER], adapters.cn.adapter)
          releaseAdapterGlobal = registration.global.adapter = ctx.llm.registerAdapter([WORKBUDDY_GLOBAL_PROVIDER], adapters.global.adapter)
          releaseDirectory = registration.cn.directory = ctx.llm.registerConfigurableProviders([
            {
              provider: WORKBUDDY_PROVIDER,
              displayName: WORKBUDDY_PROVIDER_DISPLAY_NAMES.cn,
              settingsNs,
              settingsPath: [],
              declared: false,
            },
            {
              provider: WORKBUDDY_GLOBAL_PROVIDER,
              displayName: WORKBUDDY_PROVIDER_DISPLAY_NAMES.global,
              settingsNs,
              settingsPath: [],
              declared: false,
            },
          ])
        } finally {
          if (releaseAdapterCn === undefined || releaseAdapterGlobal === undefined || releaseDirectory === undefined) {
            // Registration threw; release whichever half landed.
            releaseAdapterCn?.()
            releaseAdapterGlobal?.()
            releaseDirectory?.()
          }
        }
        try {
          ctx.effect(() => () => {
            releaseAdapterCn?.()
            releaseAdapterGlobal?.()
            releaseDirectory?.()
          })
        } catch {
          // The plugin was disposed during registration; release immediately —
          // the plugin-level disposer already closed the shims.
          releaseAdapterCn?.()
          releaseAdapterGlobal?.()
          releaseDirectory?.()
        }

        // Converge both regions on the saved on/off state: a region switched off
        // while the harness was down is withdrawn here, before the startup seed
        // below. `syncRegionRegistration` is a no-op for the freshly registered
        // routes until this very call populates their handles.
        syncRegionRegistration(current())

        ctx.llm.registerModelDiscovery(settingsNs, async (request, signal) => {
          const region = regionOfProvider(request.provider ?? '')
          if (region === undefined) return []
          // A switched-off region advertises nothing: its route is withdrawn, so
          // this is defence in depth against a stale model-picker refresh.
          if (!regionEnabled(current(), region)) return []
          const discovered = await discoverModels(region, signal)
          // A DEGRADED read is answered with the saved directory's rows beside
          // the surviving ones (issue #288) — otherwise a refused product
          // document could empty the model picker down to the handful of rows
          // the other document happens to carry, with nothing saying why.
          const roster = rosterOfReadFor(region, discovered)
          // Load levels are stamped on the RUNTIME roster only — see
          // `withBusyLevels` for why the settings draft stays free of them.
          const live = await withBusyLevels(region, roster, signal)
          const state = regionStateOf(current(), region)
          const next = withImageSelection(
            deriveCatalog(
              live,
              new Set(state.enabledModelIds ?? []),
              state.contextBudgets ?? {},
            ),
            // #168: a discovery read is exactly the path that reveals a NEW
            // model, so an unedited region must be seeded from the table here
            // rather than from the array a previous refresh wrote.
            effectiveImageIds(state, live),
          )
          return next.map(model => ({
            id: model.id,
            name: workBuddyDisplayName(model),
            contextWindow: model.contextWindow,
            maxTokens: model.maxTokens,
            inputModalities: workBuddyModelInput(model),
          }))
        })

        // The host bundle is live: write a heartbeat so the status CLI can
        // report host health without a browser. Cleared on disposal; a stale
        // heartbeat after a crash is detected by PID in the reader.
        const logger = ctx.logger
        heartbeatWrite = writeHostHeartbeat().catch((error: unknown) => {
          logger.error('dsh-connect-workbuddy: host heartbeat write failed', error)
          return undefined
        })
      } catch (error: unknown) {
        ctx.logger.error('dsh-connect-workbuddy: provider registration failed', error)
        return
      }

      // Seed each region's catalog from that region's selected account (or the
      // live sign-in default when nothing is selected yet).
      if (stopped) return

      // Heal the FIELD before anything depends on the other write paths: the
      // catalog repair below also cleans it, but only after a live roster lands
      // (so never for a disabled region, an offline start, or an empty answer).
      // The boot does not wait for it — the write only changes the file's shape,
      // and the read side is already healed in memory — but the repair below
      // DOES await it, because two full-field writers racing could otherwise
      // land the older directory last and undo the repair for this boot.
      const regionsFieldHealed = healRegionsFieldIfCorrupt()

      for (const region of REGION_KEYS) {
        // A switched-off region is skipped entirely: its route is withdrawn, so
        // the request would be pure waste — and skipping it is also what keeps a
        // disabled region from contributing an error to the log on every start.
        if (!regionEnabled(current(), region)) continue
        void (async () => {
          const startupEpoch = catalogRefreshEpoch[region] ?? 0
          try {
            const credential = await stacks[region].store.resolve()
            const read = await client.fetchModels(
              credential,
              undefined,
              regionStateOf(current(), region).enabledModelIds ?? [],
            )
            // A DEGRADED read is answered with the saved directory's rows
            // beside the surviving ones (issue #288): the refused document's
            // rows are still the upstream's offer, they are just not in this
            // answer. Without them a rate limit could leave the picker with
            // one row and nothing to explain it.
            const models = await withBusyLevels(region, rosterOfReadFor(region, read))
            // A manual refresh that started while this startup read was in
            // flight owns the catalog now; a stale startup answer must not
            // overwrite its newer rates (issue #214 race).
            if (stopped || (catalogRefreshEpoch[region] ?? 0) !== startupEpoch) return
            const state = regionStateOf(current(), region)
            // The degradation rides with the roster, so the card can say the
            // directory is partial (issue #288) instead of the user reading
            // the shrunken list as their own selection.
            stacks[region].catalog.set(withEffectiveOff(
              withImageSelection(
                deriveCatalog(models, new Set(state.enabledModelIds ?? []), state.contextBudgets ?? {}),
                // #168: the startup seed is the FIFTH writer of `multimodal` and
                // the one that decides what the picker shows for a whole
                // session. Seeding it from the stored array is what froze a
                // newly-added verified-multimodal model at `['text']`.
                effectiveImageIds(state, models),
              ),
              new Set(savedOffModelIds(state, models)),
            ), 'upstream', read.degraded)
            adapters[region].invalidate()
            // Record when THIS machine first saw each id of the roster that just
            // landed — the whole "· N 新模型" story. This is the ONLY writer of
            // that history; the usage route answering the pill is read-only, so
            // a panel poll can never change "who is new".
            //
            // A failure is a warning, NOT a reason to fall back to the static
            // list (the catalog above is already set), and it is logged with its
            // reason rather than silently answered as "no new models": those are
            // two entirely different facts.
            try {
              await stacks[region].rosterSeen.note(models.map(model => model.id))
            } catch (error: unknown) {
              ctx.logger.warn(`dsh-connect-workbuddy: ${region} first-sighting history not updated`, error)
            }
            // `lastCatalog` is deliberately NOT seeded here: it belongs to the
            // user's saved selection, written only by the card's explicit save
            // (via settingsScope). Until then the card shows the live fallback
            // directory and one press of "Refresh" captures the real one.
            //
            // BUT A STALE DIRECTORY IS REPAIRED (issues #114/#115). A directory
            // written by an older build — or one that a cold start seeded with
            // the static fallback table — would keep the roster frozen at that
            // snapshot, and the card's next save would write it back. So the
            // directory is healed against the roster that just landed. The
            // repair writes only when the fingerprint differs, so a profile
            // already in agreement is never touched.
            //
            // The shape heal goes first, so the directory this describes is the
            // CLEANED one: the repair reads the field through `describe()` right
            // before writing, and awaiting here is what keeps the two writers
            // from landing out of order.
            await regionsFieldHealed
            if ((catalogRefreshEpoch[region] ?? 0) !== startupEpoch) return
            // The RAW answer, not the derived roster: the repair merges the
            // saved directory over it, so a degraded read heals the directory
            // instead of shrinking it (issue #288).
            await repairRegionCatalog(region, read.models)
          } catch (error: unknown) {
            ctx.logger.warn(
              `dsh-connect-workbuddy: dynamic ${region} model catalog unavailable; serving the static fallback list`,
              error,
            )
          }
        })()
      }
    })
    .catch((error: unknown) => {
      ctx.logger.error('dsh-connect-workbuddy: loopback endpoint failed to start; providers not registered', error)
    })
}
