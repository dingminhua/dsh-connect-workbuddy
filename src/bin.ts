#!/usr/bin/env node
/**
 * Standalone status/diagnostics CLI for the dsh-connect-workbuddy bundle.
 *
 * 参考：corrinehu/dsh-workbuddy-connect（MIT，Copyright (c) 2026 Corrine Hu）
 *   — 三个子命令（`doctor` / `status` / `logout`）、`--json` 输出、
 *     `safeMessage` 脱敏、schemaVersion 字段、以及
 *     「宿主心跳 + 桌面端凭据文件 + 登录态」三项联合诊断的结构，
 *     均由该项目设计。
 * 改动：凭据诊断由单文件扩展为「目录扫描 + 按账号分组」，
 *     doctor 会列出发现的每个账号及其文件来源，便于确认多账号是否可用；
 *     另补 desktopAuthDir 字段。双 provider 化后，doctor/status 按
 *     区域（cn | global）分别报告各自的账号与登录态，logout 清除
 *     所有插件自有凭据副本（两个区域文件 + 旧单文件）。
 *
 * @module dsh-connect-workbuddy/bin
 */

import { realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  defaultDesktopAuthCandidates,
  defaultDesktopAuthDirs,
  legacyWorkbuddyOwnAuthPath,
  WORKBUDDY_AUTH_FILE_ENV,
  WORKBUDDY_VAULT_DIRNAME,
  WorkBuddyCredentialStore,
  workbuddyOwnAuthPath,
  workbuddyVaultDir,
} from './auth.ts'
import { WORKBUDDY_APP_EXECUTABLE_ENV, findWorkbuddyAppExecutableWithSource, readAtRestKey } from './at-rest.ts'
import type { WorkBuddyCredential } from './auth.ts'
import { describeDeviceState } from './device-state.ts'
import type { WorkBuddyDeviceReport } from './device-state.ts'
import { ensureDeviceSalt, readDeviceSalt } from './device-salt.ts'
import { readDeviceTokenFile, WORKBUDDY_DEVICE_TOKEN_FILE_ENV } from './device-token.ts'
import { readDeviceSettings } from './device-profile.ts'
import { createTuringSdk } from './turing-sdk.ts'
import { WorkBuddyUpstreamClient, CN_DESKTOP_APP_VERSION, DEFAULT_WIRE_PROFILE, describeRequestHeaderNames, isGatewayAuthRejection } from './upstream.ts'
import { resolveCnGateway, WORKBUDDY_CN_BASE_ENV } from './cn-gateway.ts'
import { cnGatewayProbeLines, probeCnGateways } from './cn-gateway-probe.ts'
import type { CnGatewayProbeEntry } from './cn-gateway-probe.ts'
import type { WorkBuddyRegion, WorkBuddyWireIdentity } from './upstream.ts'
import { FALLBACK_WORKBUDDY_MODELS, FALLBACK_WORKBUDDY_MODELS_GLOBAL } from './catalog.ts'
import { WORKBUDDY_CONNECT_VERSION } from './version.ts'
import { isHeartbeatProcessAlive, readHostHeartbeat, workbuddyHostHeartbeatPath } from './host-heartbeat.ts'
import { piAiRuntimeInfo } from './pi-ai-runtime.ts'
import { hostPeersInfo, resolveDshHome } from './host-peers.ts'
import { describeRosterSeenPayload, isKnownRosterSeenVersion, rosterSeenPath } from './roster-seen-store.ts'
import { inspectCredentialDirectory, protectCredentialDirectory } from './windows-acl.ts'
import type { CredentialAclReport } from './windows-acl.ts'

/**
 * One region's entry in `doctor`'s `credentialAcl` block (issue #183).
 *
 * Declared as a named type rather than inferred from an `Object.fromEntries`
 * result: the report is consumed field by field in both the JSON and the human
 * output, and an inferred `unknown` there would turn a missing field into a
 * compile error at the call site instead of at the definition.
 */
interface CredentialAclEntry {
  directory: string
  state: CredentialAclReport['state']
  unexpected?: string[]
  reason?: string
  protectError?: string
  /**
   * Why hardening refused this directory on purpose (issue #208).
   *
   * Kept apart from {@link protectError}: refusing to touch the Harness home is
   * the guard working, not a broken machine, so it must not produce the
   * "your vault could not be repaired, recover with takeown" hint.
   */
  protectSkipped?: string
}

type Action = 'doctor' | 'logout' | 'status'

/**
 * Version of the `doctor --json` document.
 *
 * 3 → 4: added `hostPeers` (issue #47). Consumers that switch on the version
 * see the field appear rather than having to guess whether its absence means
 * "old build" or "no peer".
 *
 * 4 → 5: added `rosterSeen`, so a first-sighting history that is corrupt or in
 * a version this build cannot read is REPORTED rather than silently answered as
 * "no new models".
 *
 * 5 → 6: added `credentialAcl` (issue #183). A store that could only ever ask
 * for `mode: 0o600` looked identical to one that enforced it; the new block
 * answers what the folder permissions actually ARE on this machine.
 *
 * 6 → 7: added `deviceIdentity` — which device headers are actually attached
 * (nothing before P1, the derived `X-Machine-ID` / `X-Session-ID` pair from P1
 * on) plus how many distinct virtual devices the pool would present. Added
 * because "the plugin has no device identity" was a fact only a source reader
 * could know; `doctor` is where it has to be visible
 * (docs/DEVICE-IDENTITY-AUDIT.md).
 *
 * 7 → 8: added `deviceIdentity.token` (P2). The field is absent when this CLI did
 * not inspect a token file at all — which is a different answer from "I looked
 * and found none", so a consumer must be able to tell them apart rather than
 * guess whether the absence means "old build" or "not configured".
 *
 * 8 → 9: added `deviceIdentity.tier` and `deviceIdentity.sdk` (P3). `tier` is
 * required because the same `onWire` list now has two explanations: in the real
 * tier it is one header and derived devices do not exist. Without it a consumer
 * reading `onWire: ['X-Device-Token']` cannot tell "real tier, working" from
 * "virtual tier with a file token".
 *
 * 9 → 10: `deviceIdentity.tierSent` / `deviceIdentity.fallbackToVirtual` (作者
 * 意见 #2). Once the real tier may fall back to the virtual device, `tier` alone
 * is no longer a description of the wire — it is the INTENT. Both fields appear
 * only when they diverge, so a consumer that only knows version 9 keeps working
 * for every machine that never turned the switch on, and a machine that did
 * becomes legible instead of self-contradictory.
 *
 * 10 → 11: added `regions.cn.cnGatewayProbe` (see `cn-gateway-probe.ts`). Present
 * only when the CN billing read was refused at the gateway EDGE, because only
 * then is "which host refused" a question worth answering; a healthy status must
 * not grow a block that says nothing.
 */
const JSON_SCHEMA_VERSION = 11

/** Both regions, in reporting order. */
const REGIONS: readonly WorkBuddyRegion[] = ['cn', 'global']

/**
 * Set to `1` to have `doctor` print the header NAME list each request path
 * would send. Names only — see the call site for why values are never printed.
 */
const HEADER_TRACE_ENV = 'WORKBUDDY_HEADER_TRACE'

/** 毫秒 → `42s` / `3m` / `2h5m`，只用于人读的诊断。 */
function describeAge(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.round(seconds / 60)
  if (minutes < 120) return `${minutes}m`
  return `${Math.floor(minutes / 60)}h${minutes % 60 === 0 ? '' : `${minutes % 60}m`}`
}

/**
 * The human form of the `deviceIdentity` block.
 *
 * Three lines on purpose: what is on the wire, whether an external token was
 * inspected at all, and how many distinct virtual devices the pool would
 * present. Collapsing them would let "3 accounts → 3 devices" read as "we send
 * three devices".
 *
 * The first line names the tier because `doctor` runs outside the plugin and
 * therefore cannot see the configured `wireProfile`: it renders the DEFAULT
 * tier. A user who set `conservative` will see `balanced` here — stated rather
 * than silently assumed, so the discrepancy is at least visible.
 */
function describeDeviceLines(device: WorkBuddyDeviceReport, accounts: number): string[] {
  const onWire = device.onWire.length === 0
    ? 'none — no X-Device-Token / X-Machine-ID / X-Session-ID is attached'
    : device.onWire.join(', ')
  /**
   * 档位这一句要能读出**分岔**（作者意见 #2）。
   *
   * 退回生效时用户设的是 real、线上发的是 virtual。只印 `device.tier` 会让这一行
   * 与后头的头名清单互相打脸（"real values: X-Machine-ID, X-Session-ID" 读起来像
   * bug）。所以分岔时就把它明写出来，并说出为什么——退回是用户自己开的开关。
   */
  const tierWords = device.tierSent === undefined
    ? `${device.tier} values`
    : `${device.tier} requested, ${device.tierSent} values (fell back: no real device token)`
  const head = `Device identity on the wire (${DEFAULT_WIRE_PROFILE} headers, ${tierWords}): ${onWire}`
  const salt = `${device.salt.state}${device.salt.reason === undefined ? '' : `: ${device.salt.reason}`} — ${device.salt.path}`
  // 真实值档下"派生设备"这一行不是事实：所有账号共用这台真机，一对算出来的 id
  // 既不会发出去，也不该出现在报告里。这一行换成一个明确的说明，而不是留空。
  // 退回时**例外**：那一档实际发的是派生对，所以照样要印。
  const derived = device.tierSent === 'real'
    ? 'Derived devices: not used in the real tier — every account shares this machine\'s real device'
    : accounts === 0
      ? `Derived devices: no signed-in account to derive from; salt ${salt}`
      : device.derived === undefined
        ? `Derived devices: unavailable; salt ${salt}`
        : `Derived devices: ${accounts} account(s) → ${device.derived.distinct} distinct, `
          + `sample machine=${device.derived.sample.machineId} session=${device.derived.sample.sessionId}; salt ${salt}`
  // 真 token（P2 的文件源）只在虚拟值档有意义；真实值档由 SDK 供数，那一行会
  // 写着"这里没查"却其实根本不该看，容易误导，所以按档位换文案。退回时同样例外：
  // 那一档此刻会真的去读文件源（`upstream.ts` 的退回分支），所以照常印。
  const token = device.tierSent === 'real'
    ? `Device token file: not consulted in the real tier (the SDK is the source there)`
    : device.token === undefined
      ? `Device token: not inspected here — set ${WORKBUDDY_DEVICE_TOKEN_FILE_ENV} to the same file the plugin reads`
      : `Device token: ${device.token.state}`
        + `${device.token.ageMs === undefined ? '' : `, written ${describeAge(device.token.ageMs)} ago`}`
        + `${device.token.reason === undefined ? '' : ` (${device.token.reason})`}`
        + ` — ${device.token.path}`
  const sdk = device.sdk === undefined
    ? []
    // path 为空串是"没发现本机装有桌面端 SDK"，直接打出来是一行 `(win32-x64 — )`
    // 的悬空破折号——换成一句人话。
    : [`Device SDK: ${device.sdk.state}${device.sdk.reason === undefined ? '' : `: ${device.sdk.reason}`} (${device.sdk.bundle} — ${device.sdk.path === '' ? 'no installed SDK found' : device.sdk.path})`
        + `; token ${device.sdk.token.state}`
        + `${device.sdk.token.length === 0 ? '' : ` (${device.sdk.token.length} chars)`}`
        + `${device.sdk.token.ageMs === undefined ? '' : `, fetched ${describeAge(device.sdk.token.ageMs)} ago`}`
        + `${device.sdk.token.reason === undefined ? '' : ` (${device.sdk.token.reason})`}`]
  return [head, token, ...sdk, derived]
}

/** Region labels for human output. */
const REGION_LABELS: Readonly<Record<WorkBuddyRegion, string>> = {
  cn: 'CN (domestic)',
  global: 'Global',
}

/** Remove token-like strings from an unexpected diagnostic message. */
function safeMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/gu, '[redacted token]')
    .replace(/(\b(?:code|token|refresh_token|access_token)=)[^&\s]+/giu, '$1[redacted]')
}

function printHelp(): void {
  process.stdout.write([
    'Usage: dsh-connect-workbuddy <doctor|status|logout> [--json]',
    '',
    '  doctor   secret-free sign-in and environment diagnostics',
    '  status   per-region sign-in state, remaining credit, and host-bundle health',
    '  logout   remove every plugin-owned credential copy (the desktop app keeps its sign-in)',
    '  --json   emit one secret-free JSON document (doctor/status only)',
    '',
  ].join('\n'))
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`)
}

/**
 * The CN gateway override as the CLI can see it (issue #220).
 *
 * `doctor` runs in its own process and never loads the plugin's settings, so the
 * card's field is invisible here. Without this, a user who fixed their network
 * would run `doctor` and get a report measured against the gateway their network
 * resets — a diagnostics tool lying about which host it probed.
 *
 * An invalid value is REPORTED and then ignored rather than silently dropped:
 * `doctor` is where a user goes to find out why nothing works, so "your
 * override was rejected because X" is exactly the answer they need.
 */
function cliCnBase(): string {
  const raw = (process.env[WORKBUDDY_CN_BASE_ENV] ?? '').trim()
  if (raw === '') return ''
  const resolved = resolveCnGateway(raw)
  if (!resolved.ok) {
    process.stderr.write(
      `warning: ignoring ${WORKBUDDY_CN_BASE_ENV}="${raw}" — ${
        resolved.reason === 'malformed' ? 'not an absolute URL'
          : resolved.reason === 'insecure' ? 'only https is accepted'
            : 'host is not one of the CN brands'
      }\n`,
    )
    return ''
  }
  return resolved.overridden ? resolved.base : ''
}

/** One region-scoped credential store (its own plugin-owned copy file). */
function makeStore(region: WorkBuddyRegion): WorkBuddyCredentialStore {
  const client = new WorkBuddyUpstreamClient(undefined, {}, { cnBase: cliCnBase })
  return new WorkBuddyCredentialStore({
    region,
    refresh: credential => client.refreshToken(credential),
    // Diagnostics must not rotate a desktop session just because its access
    // token is inside the early-refresh window. Truly expired/unknown-expiry
    // credentials still refresh on demand; valid ones are reported as-is.
    earlyRefreshEnabled: () => false,
  })
}

/** The region-unscoped store (reads every plugin-owned copy). */
function makeAnyStore(): WorkBuddyCredentialStore {
  const client = new WorkBuddyUpstreamClient(undefined, {}, { cnBase: cliCnBase })
  return new WorkBuddyCredentialStore({
    refresh: credential => client.refreshToken(credential),
    earlyRefreshEnabled: () => false,
  })
}

/** One region's first-sighting history, as `doctor` reports it. */
type RosterSeenDoctorSummary = {
  path: string
  present: boolean
  readable: boolean
  versionKnown?: boolean
  version?: number
  ids?: number
  fresh?: number
}

/**
 * Read one region's first-sighting history and describe its payload.
 *
 * Read-only: this CLI never writes history, so running `doctor` cannot change
 * who counts as new. The point is that a corrupt file or one written by a newer
 * build is REPORTED here — without this, both would surface as "no new models",
 * which is a statement about this machine's catalogue and never a file.
 */
async function describeRosterSeen(region: WorkBuddyRegion): Promise<RosterSeenDoctorSummary> {
  const path = rosterSeenPath(region)
  let raw: unknown = null
  try {
    raw = JSON.parse(await readFile(path, 'utf8')) as unknown
  } catch {
    // Missing file and malformed JSON are the same here: nothing recorded yet.
    raw = null
  }
  const described = describeRosterSeenPayload(raw)
  if (described === null) {
    return { path, present: raw !== null, readable: false }
  }
  const version = (raw as Record<string, unknown>)['version']
  return {
    path,
    present: true,
    readable: true,
    versionKnown: described.versionKnown,
    ...typeof version === 'number' ? { version } : {},
    ids: described.ids,
    fresh: described.fresh,
  }
}

async function doctor(jsonOutput: boolean): Promise<number> {
  const anyStore = makeAnyStore()
  const desktopPresent = await anyStore.desktopFilePresent()
  const heartbeat = await readHostHeartbeat()
  const hostAlive = heartbeat !== undefined && isHeartbeatProcessAlive(heartbeat)
  // Both the path AND how it was found: a registry hit and a default-layout hit
  // produce the same string, and only the source tells a user whether the
  // off-default-layout fallback is what saved them.
  const discoveredApp = findWorkbuddyAppExecutableWithSource()
  const appExecutable = discoveredApp?.executable
  /**
   * 可用性必须是**实测**的（issue #334）。
   *
   * 过去这里只写 `appExecutable !== undefined`，也就是"找到 exe 就算可用"。在
   * exe 找得到、密钥却取不到的机器上（WSL：`ELECTRON_RUN_AS_NODE` 在 interop
   * 边界上被丢掉），报告说 available，而解密每次都失败——一个不可能失败的诊断项
   * 没有诊断价值，还会把用户引向"去桌面端登录一次"这种无关的方向。
   *
   * 取密钥本身带进程级缓存（成功永久、失败 60 秒），所以正常路径上这次实测只是
   * 一次缓存读；只有第一次会多花约 130 ms。
   */
  const atRestAvailable = appExecutable === undefined
    ? false
    : await readAtRestKey().then(key => key !== undefined, () => false)
  const regionLists = await Promise.all(REGIONS.map(async region => ({
    region,
    accounts: await makeStore(region).accounts(),
  })))
  const anySignedIn = regionLists.some(({ accounts }) => accounts.length > 0)
  /**
   * Which pi-ai copy the PROVIDER resolves, and hence which context shape its
   * api consumes. This is the #24/#26 gate made visible: a legacy (0.85)
   * resolution while the DSH host normalizes with 0.87 is exactly the mixed
   * generation the adapter has to bridge, and the only way to SEE it is to
   * report it. `resolvedLocally: false` is the normal state of a market
   * install probed outside the host — inside DSH the host supplies pi-ai
   * (0.2.0+ ships 0.87.1, i.e. the pass-through branch). Nothing here reads
   * or reports key material.
   */
  const piAi = piAiRuntimeInfo()
  /**
   * Which atomic-write implementation this process would use (issue #47).
   *
   * The mirror of the `piAiRuntime` block below, for the same reason: the
   * plugin declares `@deepseek-ai/dsh-atomic-write` as a PEER, so inside a
   * booted host the host's copy is borrowed, while under `dsh plugin …
   * exec` the child resolves with stock Node rules and the peer is absent. A
   * missing peer used to be a load-time crash; it is now reported here so a
   * user can tell the two states apart without reading a stack trace.
   */
  const hostPeers = await hostPeersInfo()
  const rosterSeen = await Promise.all(REGIONS.map(async region => ({ region, summary: await describeRosterSeen(region) })))
  /**
   * Per-region folder permissions of the plaintext credential vault (issue #183).
   *
   * Computed BEFORE the report object because both the report AND its `hints`
   * read it, and a hint that reached back into the half-built report would be a
   * use-before-declaration. It also runs the repair, so `doctor` fixes an
   * exposed directory rather than only describing it.
   */
  const credentialAcl = await Promise.all(REGIONS.map(async region => {
    const directory = workbuddyVaultDir(region)
    // Harden the vault ROOT first (it is what carries the inherited
    // `Everyone: FullControl` from `~/.dsh`), then this region's directory.
    // `protectCredentialDirectory` also walks immediate subdirectories, so
    // hardening the root alone already covers both regions; the per-region call
    // stays because it is what the write path uses and is memoized anyway.
    const rootOutcome = await protectCredentialDirectory(dirname(directory))
    const outcome = await protectCredentialDirectory(directory)
    const acl = await inspectCredentialDirectory(directory)
    // Issue #208: a refusal is the guard working, so it is reported as
    // `protectSkipped` and never as `protectError` — the latter drives the
    // "recover with takeown" hint, which would be nonsense advice for a
    // directory the plugin deliberately left alone.
    const skipped = [rootOutcome, outcome].find(candidate => candidate.state === 'skipped')
    const failed = [outcome, rootOutcome].find(candidate => candidate.state === 'failed')
    const entry: CredentialAclEntry = {
      directory: acl.directory,
      state: acl.state,
      ...acl.weak === undefined ? {} : { unexpected: acl.weak },
      ...acl.reason === undefined ? {} : { reason: acl.reason },
      ...failed !== undefined && failed.state === 'failed'
        ? { protectError: failed.reason }
        : {},
      ...skipped !== undefined && skipped.state === 'skipped'
        ? { protectSkipped: skipped.reason }
        : {},
    }
    return [region, entry] as const
  }))
  /** Indexed by region so the human output cannot silently skip a missing one. */
  const credentialAclByRegion: Record<WorkBuddyRegion, CredentialAclEntry> = {
    cn: credentialAcl.find(([region]) => region === 'cn')![1],
    global: credentialAcl.find(([region]) => region === 'global')![1],
  }
  /**
   * 设备身份取证（审计 `docs/DEVICE-IDENTITY-AUDIT.md` §4 的 D1 / §5.4 的隔离性）。
   *
   * 只读地算出两件事：现在**有没有**设备头上了线，以及派生档会给池子里的每个号
   * 算出什么。唯一可能的写入是首次生成 `$DSH_HOME/.workbuddy-device.json`——
   * 没有盐就算不出"这个池子会不会塌成一台设备"，而这个答案离线推不出来。
   * 只在确有账号时生成：一台没登录的机器不该留下设备身份。
   *
   * 盐在这里读**一次**，同一份读数同时喂给报告和下面的头名清单。两处各读一次
   * 就可能读到两种状态（一次 absent、一次 ok），于是同一屏里自相矛盾。
   */
  const deviceCredentials = (await Promise.all(
    (await anyStore.accounts()).map(async account => anyStore.credentialFor(account.id)),
  )).filter((credential): credential is WorkBuddyCredential => credential !== undefined)
  const deviceSalt = deviceCredentials.length === 0 ? await readDeviceSalt() : await ensureDeviceSalt()
  /**
   * 外部设备 token（P2）。
   *
   * `doctor` 读不到插件配置，只能读环境变量——所以路径只有一种写法时两侧才一致
   * （见 `WORKBUDDY_DEVICE_TOKEN_FILE_ENV` 的注释）。没设就**不去猜**：报告里
   * 明确写"这里没查"，而不是假装"没有 token"。
   */
  const deviceTokenFile = (process.env[WORKBUDDY_DEVICE_TOKEN_FILE_ENV] ?? '').trim()
  const deviceToken = deviceTokenFile === '' ? undefined : await readDeviceTokenFile(deviceTokenFile)
  /**
   * 真实值档（P3）。
   *
   * 档位来自磁盘上的设备设置，不是猜的：同一台机器上插件与 `doctor` 读的是同一份
   * 文件。`probe` 只起一个 6 ms 的子进程读 `isSupported`，**不发网络请求**；只有
   * 真的处于真实值档时才去取一枚 token——那正是"SDK 现在能不能工作"的答案，
   * 而它恰好是排障时最想知道的。
   */
  const deviceSettings = await readDeviceSettings()
  const deviceTier = deviceSettings.mode
  const turing = createTuringSdk({
    // 与出站自称的桌面版本同源（desktop 档为 5.13.2），见 index.ts 的同处注释。
    productVersion: CN_DESKTOP_APP_VERSION,
    // 卡片上填的目录（作者意见 #1）：doctor 与插件读同一份设置，所以排障时
    // 两边看到的目录不会一个有一个没有。
    dirSource: async () => (await readDeviceSettings()).sdkDir,
  })
  const turingInfo = await turing.info()
  const turingToken = deviceTier === 'real' ? await turing.tokens.current() : undefined
  const turingReadout = turing.tokens.readout()
  const device = describeDeviceState(deviceCredentials, deviceSalt, deviceToken, {
    tier: deviceTier,
    sdk: turingInfo,
    token: turingReadout,
    ...turingToken === undefined ? {} : { value: turingToken },
    fallbackToVirtual: deviceSettings.sdkFallbackToVirtual,
  })
  const wireIdentity: WorkBuddyWireIdentity = deviceTier === 'real'
    ? { deviceTier: 'real', ...turingToken === undefined ? {} : { deviceReal: turingToken } }
    : {
        ...deviceSalt.state === 'ok' ? { deviceSalt: deviceSalt.salt } : {},
        ...deviceToken?.state === 'ok' ? { deviceToken: deviceToken.token } : {},
      }
  /**
   * `WORKBUDDY_HEADER_TRACE=1` 时的头名清单。
   *
   * 只打**名字**，从不打值：这份输出是要贴进 issue 的，而头里混着令牌、会话 id
   * 与派生设备 id。chat 与 billing 成对出现，是因为它们同 token 同分钟却曾经声称
   * 两种客户端（审计 §1.3 的 D2）——能被看见才谈得上验证"现在统一了"。
   */
  const probeCredential = deviceCredentials[0]
  const tracedHeaders = process.env[HEADER_TRACE_ENV] === '1' && probeCredential !== undefined
    ? (['chat', 'billing'] as const).map(kind => ({
      kind,
      names: describeRequestHeaderNames(kind, probeCredential, wireIdentity),
    }))
    : undefined
  const report = {
    schemaVersion: JSON_SCHEMA_VERSION,
    package: 'dsh-connect-workbuddy',
    version: WORKBUDDY_CONNECT_VERSION,
    node: process.version,
    piAiRuntime: {
      generation: piAi.generation,
      version: piAi.version ?? (piAi.resolvedLocally ? '(unreadable)' : '(host-provided)'),
      resolvedFrom: piAi.resolvedFrom ?? '(host-provided; not resolvable outside DSH)',
      resolvedLocally: piAi.resolvedLocally,
      adapterBehaviour: piAi.generation === 'legacy'
        ? 'folds 0.87 transcripts (system text + tool state) into the 0.85 context shape'
        : piAi.resolvedLocally
          ? 'passes provider contexts through unchanged'
          : 'passes provider contexts through unchanged (pi-ai comes from the DSH host; 0.2.0+ ships 0.87.1)',
    },
    hostPeers: {
      atomicWrite: hostPeers.atomicWrite,
      behaviour: hostPeers.atomicWrite === 'host'
        ? 'using @deepseek-ai/dsh-atomic-write from the DSH host'
        : 'using the built-in copy: the host peer did not resolve here, which is the normal state outside a booted DSH (e.g. `dsh plugin … exec`)',
    },
    desktopAuthFile: {
      path: anyStore.desktopAuthPath() ?? '(no platform default; set WORKBUDDY_AUTH_FILE)',
      dir: defaultDesktopAuthDirs()[0] ?? '(no platform default)',
      candidates: defaultDesktopAuthCandidates(),
      present: desktopPresent,
    },
    /**
     * Whether the encrypted-credential path is **可用**，实测口径。
     *
     * 桌面端在 Windows 构建上把 token 字段加密，打开它们需要同一个 App，所以
     * "装在哪"是必要条件——但不再是充要条件：exe 找得到、密钥却取不到的机器是
     * 存在的（WSL 上 `ELECTRON_RUN_AS_NODE` 过不了 interop 边界），旧口径会在那种
     * 机器上答 available，而解密每次都失败。现在 `available` 只在 `readAtRestKey()`
     * 真的推出密钥时为 true。密钥本身仍然**不**读进报告、不打印。
     */
    atRestDecryption: {
      appExecutable: appExecutable ?? `(not found; set ${WORKBUDDY_APP_EXECUTABLE_ENV})`,
      /**
       * Where the path came from. `registry` means the app is installed outside
       * the default layout and the Windows uninstall registration found it; the
       * absence of this field (older reports) is why the hint below can now name
       * the mechanism instead of telling every user to set the env var.
       */
      appExecutableSource: discoveredApp?.source,
      available: atRestAvailable,
    },
    ownAuthFiles: {
      cn: workbuddyOwnAuthPath('cn'),
      global: workbuddyOwnAuthPath('global'),
      legacy: legacyWorkbuddyOwnAuthPath(),
    },
    /**
     * Whether the plaintext credential vault is actually restricted (issue #183).
     *
     * The `mode: 0o600` the writer passes is a POSIX concept; on Windows the
     * DACL decides. Reporting it here is the difference between "we asked for
     * 0600" and "the token file is readable only by its owner" — the reporter
     * found out it was the former while believing the latter. Per region,
     * because the two directories are hardened independently.
     *
     * On POSIX every entry reads `not-windows` and no hint is emitted: `mode`
     * carries the same intent there, and warning every macOS user about a
     * Windows-only measure would be noise.
     */
    credentialAcl: {
      vaultDirectory: join(resolveDshHome(), WORKBUDDY_VAULT_DIRNAME),
      regions: Object.fromEntries(credentialAcl),
    },
    /**
     * 设备身份：现在发了什么（`onWire`，由真实构造器算出而非写死）与派生档会发
     * 什么。见 `docs/DEVICE-IDENTITY-AUDIT.md`。盐值本身永不出现，只报状态与路径。
     */
    deviceIdentity: {
      tier: device.tier,
      // 只在分岔时出现（tierSent === tier 是常态），与 device-state 的约定一致：
      // 人类可读行在 152 行直接读 tierSent，这两个字段是给 --json 消费者的同一事实。
      ...device.tierSent === undefined ? {} : { tierSent: device.tierSent },
      ...device.fallbackToVirtual === undefined ? {} : { fallbackToVirtual: device.fallbackToVirtual },
      onWire: device.onWire,
      salt: device.salt,
      ...device.token === undefined ? {} : { token: device.token },
      ...device.sdk === undefined ? {} : { sdk: device.sdk },
      ...device.derived === undefined ? {} : { derived: device.derived },
      ...tracedHeaders === undefined
        ? {}
        : { requestHeaders: Object.fromEntries(tracedHeaders.map(({ kind, names }) => [kind, names] as const)) },
    },
    hostHeartbeat: {
      path: workbuddyHostHeartbeatPath(),
      present: heartbeat !== undefined,
      ...heartbeat === undefined ? {} : { registeredAt: heartbeat.registeredAt, pid: heartbeat.pid },
      processAlive: hostAlive,
    },
    regions: Object.fromEntries(regionLists.map(({ region, accounts }) => [region, accounts.map(account => ({
      id: account.id,
      accountName: account.accountName,
      domain: account.domain === '' ? undefined : account.domain,
      source: account.source,
      selected: account.selected,
      tokenExpiresAt: new Date(account.tokenExpiresAtMs).toISOString(),
    }))])),
    fallbackModels: {
      cn: FALLBACK_WORKBUDDY_MODELS.length,
      global: FALLBACK_WORKBUDDY_MODELS_GLOBAL.length,
    },
    // The first-sighting histories behind the "· N 新模型" segment. Reported so
    // a file this build cannot read is VISIBLE: without this block it would
    // surface as "no new models", which is a statement about the catalogue.
    rosterSeen: Object.fromEntries(rosterSeen.map(({ region, summary }) => [region, summary])),
    hints: [
      ...anySignedIn ? [] : ['Sign in once in the WorkBuddy desktop app (either region), then run status again.'],
      ...desktopPresent ? [] : [`No WorkBuddy desktop auth file at the expected path; set ${WORKBUDDY_AUTH_FILE_ENV} if it lives elsewhere.`],
      ...appExecutable === undefined
        ? [`The WorkBuddy desktop app was not found, so encrypted credential fields cannot be opened. On Windows the install registration was already checked, so the app is either not installed or its uninstall entry is missing; set ${WORKBUDDY_APP_EXECUTABLE_ENV} to its executable if it is installed elsewhere.`]
        : [],
      ...hostAlive ? [] : ['Host bundle not running in this DSH profile (or the process exited). The browser card and providers are unavailable until DSH starts the plugin.'],
      ...piAi.generation === 'legacy' && piAi.resolvedLocally
        ? [`This plugin resolves pi-ai ${piAi.version ?? '(unreadable version)'} (the 0.85 context shape) while DSH 0.2.0+ hosts normalize with 0.87; the adapter bridges that gap, but if tools still misbehave, remove any nested pi-ai copy so the plugin resolves the host's.`]
        : [],
      ...rosterSeen.flatMap(({ region, summary }) => {
        if (!summary.readable) {
          return summary.present
            ? [`${REGION_LABELS[region]} first-sighting history is present but unreadable (${summary.path}); remove it to reseed on the next reconcile.`]
            : []
        }
        if (summary.versionKnown === false) {
          return [`${REGION_LABELS[region]} first-sighting history is version ${summary.version === undefined ? 'unknown' : summary.version}, which this build cannot read (${summary.path}); it is answered as empty, so the pill shows no new-model marker.`]
        }
        return []
      }),
      // Issue #183. Only machines where the ACL does NOT hold get a hint: a
      // POSIX host reports `not-windows` (mode already conveys the intent) and a
      // hardened Windows host reports `protected`, and neither is a problem the
      // user can act on.
      ...credentialAcl.flatMap(([region, entry]) => {
        if (entry.state !== 'exposed') return []
        const weak = entry.unexpected === undefined ? '' : ` (readable by ${entry.unexpected.join(', ')})`
        return [`The ${region} credential vault holds PLAINTEXT tokens but its folder permissions do not restrict them${weak}: ${entry.directory}. Re-run doctor to retry the repair, or fix it by hand with: icacls "${entry.directory}" /inheritance:r /grant:r "%USERNAME%:(OI)(CI)(F)" /grant:r "*S-1-5-18:(OI)(CI)(F)" /grant:r "*S-1-5-32-544:(OI)(CI)(F)"`]
      }),
      // Issue #199: the two states the original hint set ignored are the ones
      // that can LOCK the user out (as opposed to `exposed`, which only means
      // "too wide"). Say so, with the recovery that actually worked on the
      // reported machine.
      ...credentialAcl.flatMap(([region, entry]) => {
        if (entry.state !== 'failed' && entry.state !== 'unverified') return []
        const why = entry.reason === undefined ? '' : ` Reason: ${entry.reason}`
        return [`The ${region} credential vault ACL could NOT be verified or repaired this run${why}: ${entry.directory}. If the directory is suddenly unreadable (EPERM on stat/readdir), its owner is probably not your user account — recover with (elevated): takeown /F "${entry.directory}" /R /D Y && icacls "${entry.directory}" /reset /T, then re-run doctor.`]
      }),
      // Issue #208: a directory the guard REFUSED is reported, because a plugin
      // that silently declines to harden something should say so. It gets no
      // recovery instructions — nothing is broken and there is nothing to fix.
      ...credentialAcl.flatMap(([, entry]) => entry.protectSkipped === undefined ? [] : [entry.protectSkipped]),
    ],
  }
  if (jsonOutput) {
    printJson(report)
  } else {
    process.stdout.write([
      `WorkBuddy Connect ${WORKBUDDY_CONNECT_VERSION} on ${process.version}`,
      ...piAi.resolvedLocally
        ? [`pi-ai runtime: ${piAi.generation}${piAi.version === undefined ? '' : ` ${piAi.version}`} (${piAi.resolvedFrom}) — ${report.piAiRuntime.adapterBehaviour}`]
        : [`pi-ai runtime: ${piAi.generation}, host-provided (no local copy; DSH 0.2.0+ ships 0.87.1) — passes provider contexts through unchanged`],
      `Atomic writes: ${hostPeers.atomicWrite === 'host' ? 'host-provided (@deepseek-ai/dsh-atomic-write)' : 'built-in copy (host peer not resolvable here; normal outside a booted DSH)'}`,
      `Desktop auth file: ${report.desktopAuthFile.present ? 'present' : 'missing'} (${report.desktopAuthFile.path})`,
      `Encrypted-credential support: ${report.atRestDecryption.available ? 'available' : 'unavailable'} (${report.atRestDecryption.appExecutable}${report.atRestDecryption.appExecutableSource === undefined ? '' : `, via ${report.atRestDecryption.appExecutableSource}`})`,
      ...describeDeviceLines(device, deviceCredentials.length),
      ...tracedHeaders === undefined
        ? []
        : tracedHeaders.map(({ kind, names }) => `Headers (${kind}, ${names.length}): ${names.join(', ')}`),
      `Host bundle: ${hostAlive ? `running (pid ${heartbeat!.pid})` : heartbeat !== undefined ? 'stale heartbeat (process exited)' : 'not started'}`,
      ...regionLists.flatMap(({ region, accounts }) => [
        `${REGION_LABELS[region]} accounts: ${accounts.length} (own copy ${workbuddyOwnAuthPath(region)})`,
        ...accounts.map(account => `  - ${account.accountName === '' ? '(unnamed)' : account.accountName} (${account.id})${account.selected ? ' [selected]' : ''} expires ${new Date(account.tokenExpiresAtMs).toISOString()}`),
      ]),
      `Static fallback models: CN ${report.fallbackModels.cn}, Global ${report.fallbackModels.global}`,
      ...REGIONS.map(region => {
        const entry = credentialAclByRegion[region]
        const detail = entry.state === 'protected'
          ? 'owner / SYSTEM / Administrators only'
          : entry.state === 'not-windows'
            ? 'POSIX mode 0600 applies'
            : entry.state === 'exposed'
              ? `EXPOSED${entry.unexpected === undefined ? '' : ` to ${entry.unexpected.join(', ')}`}`
              : 'unverified'
        return `Credential vault ACL (${REGION_LABELS[region]}): ${entry.state} — ${detail} (${entry.directory})`
      }),
      ...REGIONS.map(region => {
        const summary = report.rosterSeen[region]
        if (summary === undefined) return `New-model history (${REGION_LABELS[region]}): not available`
        if (!summary.readable) return `New-model history (${REGION_LABELS[region]}): ${summary.present ? 'unreadable' : 'not started'} (${summary.path})`
        if (summary.versionKnown === false) return `New-model history (${REGION_LABELS[region]}): version ${summary.version === undefined ? 'unknown' : summary.version} not readable (${summary.path})`
        return `New-model history (${REGION_LABELS[region]}): ${summary.ids ?? 0} recorded, ${summary.fresh ?? 0} new`
      }),
      ...report.hints.map(hint => `Hint: ${hint}`),
      '',
    ].join('\n'))
  }
  return anySignedIn && desktopPresent ? 0 : 1
}

/** One region's sign-in and credit summary. */
async function regionStatus(region: WorkBuddyRegion): Promise<{
  region: WorkBuddyRegion
  status: 'signed-in' | 'signed-out'
  accessTokenExpires?: string
  nickname?: string
  domain?: string
  accountId?: string
  accountName?: string
  accountCount: number
  credits?: number
  creditsError?: string
  /** Present only when the CN billing read was refused at the gateway edge; see `cn-gateway-probe.ts`. */
  cnGatewayProbe?: CnGatewayProbeEntry[]
}> {
  const store = makeStore(region)
  const client = new WorkBuddyUpstreamClient(undefined, {}, { cnBase: cliCnBase })
  const authStatus = await store.status()
  const accounts = await store.accounts()
  const selected = accounts.find(account => account.selected)
  const base = {
    region,
    status: authStatus.state,
    ...authStatus.expiresAtMs === undefined ? {} : { accessTokenExpires: new Date(authStatus.expiresAtMs).toISOString() },
    ...authStatus.nickname === undefined ? {} : { nickname: authStatus.nickname },
    ...authStatus.domain === undefined || authStatus.domain === '' ? {} : { domain: authStatus.domain },
    ...selected === undefined ? {} : { accountId: selected.id, accountName: selected.accountName },
    accountCount: accounts.length,
  }
  if (authStatus.state !== 'signed-in') return base
  let credential: WorkBuddyCredential
  try {
    credential = await store.resolve()
  } catch (error: unknown) {
    return { ...base, credits: 0, creditsError: safeMessage(error) }
  }
  try {
    return { ...base, credits: (await client.fetchCredits(credential)).total }
  } catch (error: unknown) {
    return { ...base, credits: 0, creditsError: safeMessage(error), ...await cnGatewayProbe(region, error, credential) }
  }
}

/**
 * On a CN edge-auth rejection, ask every other allowlisted CN host whether the
 * refusal follows the host or the credential (see `cn-gateway-probe.ts`).
 *
 * Only an EDGE refusal is probed: a JSON 401/403 is a verdict on the credential
 * itself (`WorkBuddyCredentialRejectedError`), and re-asking three more hosts
 * with a credential the business API already rejected would only add noise to
 * the report. Duck-typed (`status` + `body`) rather than `instanceof`, for the
 * same reason `isCredentialRejectedError` checks a marker: the caller and the
 * thrower must agree even across module instances.
 *
 * The host that already answered is excluded — and WITHOUT an override that host
 * is the billing base (`www.codebuddy.cn`), not the chat default
 * (`copilot.tencent.com`): the billing call is the one that just failed, and the
 * probe must not re-ask it.
 */
async function cnGatewayProbe(
  region: WorkBuddyRegion,
  error: unknown,
  credential: WorkBuddyCredential,
): Promise<{ cnGatewayProbe?: CnGatewayProbeEntry[] }> {
  if (region !== 'cn') return {}
  if (typeof error !== 'object' || error === null) return {}
  const status = (error as { status?: unknown }).status
  const body = (error as { body?: unknown }).body
  if (typeof status !== 'number' || typeof body !== 'string') return {}
  if (!isGatewayAuthRejection(status, body)) return {}
  const resolved = resolveCnGateway(cliCnBase())
  const inUse = resolved.ok && resolved.overridden ? resolved.host : 'www.codebuddy.cn'
  return { cnGatewayProbe: await probeCnGateways({ credential, exclude: inUse }) }
}

async function status(jsonOutput: boolean): Promise<number> {
  const heartbeat = await readHostHeartbeat()
  const hostAlive = heartbeat !== undefined && isHeartbeatProcessAlive(heartbeat)
  const hostState = hostAlive ? 'running' : heartbeat !== undefined ? 'stale' : 'not-started'
  const fragments = await Promise.all(REGIONS.map(region => regionStatus(region)))
  const cn = fragments.find(fragment => fragment.region === 'cn')
  if (jsonOutput) {
    printJson({
      schemaVersion: JSON_SCHEMA_VERSION,
      package: 'dsh-connect-workbuddy',
      version: WORKBUDDY_CONNECT_VERSION,
      // Top-level fields mirror the CN region for pre-dual-provider readers.
      status: cn?.status === 'signed-in' ? 'signed-in' : 'signed-out',
      ...cn?.status === 'signed-in' ? {
        ...cn.accessTokenExpires === undefined ? {} : { accessTokenExpires: cn.accessTokenExpires },
        ...cn.nickname === undefined ? {} : { nickname: cn.nickname },
        ...cn.domain === undefined ? {} : { domain: cn.domain },
        ...cn.accountId === undefined ? {} : { accountId: cn.accountId, accountName: cn.accountName },
      } : {},
      regions: Object.fromEntries(fragments.map(fragment => [fragment.region, fragment])),
      hostBundle: hostState,
    })
    return fragments.some(fragment => fragment.status === 'signed-in') ? 0 : 1
  }
  process.stdout.write([
    ...fragments.flatMap(fragment => [
      `${REGION_LABELS[fragment.region]}: ${fragment.status === 'signed-in'
        ? `signed in${fragment.accountName === undefined ? '' : ` as ${fragment.accountName}`}`
        : 'signed out'}`,
      ...fragment.status === 'signed-in' && fragment.accessTokenExpires !== undefined
        ? [`  Access token expires ${fragment.accessTokenExpires} (refresh is automatic)`] : [],
      `  Local accounts: ${fragment.accountCount}`,
      ...fragment.creditsError !== undefined
        ? [`  Remaining credit: unavailable (${fragment.creditsError})`]
        : fragment.credits !== undefined
          ? [`  Remaining credit: ${fragment.credits}`]
          : [],
      ...cnGatewayProbeLines(fragment.cnGatewayProbe),
    ]),
    `Host bundle: ${hostAlive ? `running (pid ${heartbeat!.pid})` : hostState === 'stale' ? 'stale heartbeat (DSH process exited)' : 'not started in this profile'}`,
    'Client card: load failures are logged to the browser console only; the host providers are unaffected.',
    '',
  ].join('\n'))
  return fragments.some(fragment => fragment.status === 'signed-in') ? 0 : 1
}

/** Execute one boot-free command. */
export async function run(argv: readonly string[]): Promise<number> {
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
    printHelp()
    return 0
  }
  const [rawAction, ...flags] = argv
  const actions: readonly Action[] = ['doctor', 'logout', 'status']
  if (!actions.includes(rawAction as Action)) {
    process.stderr.write(`dsh-connect-workbuddy: expected doctor, logout, or status; got ${JSON.stringify(rawAction)}\n`)
    return 1
  }
  const action = rawAction as Action
  const jsonOutput = flags.includes('--json')
  const unknown = flags.filter(flag => flag !== '--json')
  if (unknown.length > 0 || (jsonOutput && action === 'logout')) {
    process.stderr.write(`dsh-connect-workbuddy: invalid options for ${action}: ${flags.join(' ')}\n`)
    return 1
  }
  try {
    switch (action) {
      case 'doctor':
        return await doctor(jsonOutput)
      case 'status':
        return await status(jsonOutput)
      case 'logout': {
        // The unscoped store's logout removes every plugin-owned copy:
        // both per-region files and the legacy single file.
        const store = makeAnyStore()
        await store.logout()
        process.stdout.write(`WorkBuddy Connect: removed the plugin-owned credential copies (${workbuddyOwnAuthPath('cn')}, ${workbuddyOwnAuthPath('global')}, ${legacyWorkbuddyOwnAuthPath()}); the desktop app's sign-in is untouched\n`)
        return 0
      }
    }
  } catch (error: unknown) {
    process.stderr.write(`dsh-connect-workbuddy: ${action} failed: ${safeMessage(error)}\n`)
    return 1
  }
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  process.exitCode = await run(process.argv.slice(2))
}
