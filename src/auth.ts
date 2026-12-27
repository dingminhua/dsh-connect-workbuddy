/**
 * WorkBuddy credential resolution.
 *
 * 参考：corrinehu/dsh-workbuddy-connect（MIT，Copyright (c) 2026 Corrine Hu）
 *   — 桌面端 auth 文件只读、刷新结果写入 $DSH_HOME 自有副本、按需刷新与
 *     单飞去重、刷新失败但 token 未过期则继续沿用旧 token。这些机制已在
 *     该项目验证，此处沿用。原版「双凭据取到期更晚者」已被 owner 策略
 *     取代：显式 plugin/import 会话权威，桌面端文件只作为只读来源或可更新
 *     的 desktop 缓存。
 * 改动：原版只解析单个 `workbuddy-desktop.info`。WorkBuddy 桌面端在
 *   同一 auth 目录留下带时间戳的备份文件（`workbuddy-desktop.<stamp>.info`），
 *   实测这些文件各自持有不同账号的可用凭据（本机 6 个文件 → 2 个账号）。
 *   本实现改为扫描整个 auth 目录，按 uin 去重为多个可选账号。跟随 App
 *   当前登录（live 文件）仍是默认行为；用户显式选择的账号被严格绑定，
 *   不因积分多少而切换，失效时也不会静默改选其他账号。
 *   另：store 可按区域（cn | global）限定可见账号 —— 国内版与国际版各持
 *   一个 store，账号、刷新、选择完全隔离；插件自有刷新副本也按区域分
 *   文件（`.workbuddy-auth.<region>.json`），双账号同时在线互不覆盖，
 *   旧的单文件 `.workbuddy-auth.json` 作为迁移源保留读取。
 *   另（issue #15）：`resolve()` 不再把「没登录」与「有登录但凭据读不出来」
 *   合并成同一句话。后者（加密字段 + 取不到密钥）改为抛
 *   `WorkBuddyEncryptedCredentialError`，给出「装 App / 用
 *   WORKBUDDY_APP_EXECUTABLE 指定」这条**可执行**的建议——对已登录的用户说
 *   「请重新登录一次」指向的是唯一无效的动作。判定只在失败路径上跑一次
 *   `diagnose()`，健康路径不付任何代价。
 *   另（issue #439）：凭据按 owner 决定能否续期。插件自己扫码持有（plugin）
 *   的会话可续期；桌面端、导入凭据，以及无法证明由插件签发的旧 vault 记录都只读。
 *   只有带 refreshedFrom 的旧记录才证明插件曾经签发过这对 token。显式 plugin/import
 *   的 vault 条目也不会被桌面扫描覆盖。
 *
 * @module dsh-connect-workbuddy/auth
 */

import { mkdir, readFile, readdir, rm, stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join, posix, resolve } from 'node:path'
// Host-first with a local fallback: a static peer import here is a load-time
// crash in the standalone CLI, because tsdown shares this module with
// `bin.ts`'s chunk. See `src/host-peers.ts` and issue #47.
import { resolveDshHome, withFileLock, writeFileAtomic } from './host-peers.ts'
import {
  clearAtRestKeyCache,
  deriveAtRestKeyId,
  encryptedFieldKeyId,
  isEncryptedFieldWrapper,
  openEncryptedField,
  readAtRestKey,
  WORKBUDDY_APP_EXECUTABLE_ENV,
} from './at-rest.ts'
import { protectCredentialDirectory } from './windows-acl.ts'
import { resolveHostEnvironment, type HostEnvironment } from './host-environment.ts'
import { isCredentialRejectedError, regionOf, type WorkBuddyRefreshOutcome, type WorkBuddyRegion } from './upstream.ts'
import {
  isAuthoritativeVaultOwner,
  isReadOnlyCredentialOwner,
  isRenewableCredentialOwner,
  isWorkBuddyCredentialOwner,
  type WorkBuddyCredentialOwner,
  type WorkBuddyReadOnlyCredentialOwner,
} from './credential-owner.ts'

/** Normalized WorkBuddy credential, timestamps in epoch milliseconds. */
export interface WorkBuddyCredential {
  accessToken: string
  refreshToken: string
  expiresAtMs: number
  refreshExpiresAtMs?: number
  domain: string
  uid: string
  enterpriseId?: string
  nickname?: string
  /**
   * The account's DISPLAY name, when the app publishes one (issue #124).
   *
   * For an enterprise member `nickname` is the LOGIN ALIAS, not a person's
   * name — a card showing it looks like it is managing somebody else's
   * account. The official client prefers this field, then the enterprise user
   * name, and only then the alias.
   *
   * Read from the desktop auth document when present. It is NOT always there
   * (the app writes only what it has), which is why the read order has three
   * steps rather than two.
   */
  displayName?: string
  /** The enterprise-side user name (`enterpriseUserName`), when published. */
  enterpriseUserName?: string
  uin?: string
  /** Which auth file this came from; refreshes are always `dsh`. */
  source: 'desktop' | 'dsh'
  /**
   * Which session owns this credential. ABSENT on legacy vault entries and
   * on credentials built by tests; read it through {@link credentialOwnerOf}.
   */
  owner?: WorkBuddyCredentialOwner
  /** Absolute path of the auth file this credential was read from. */
  filePath: string
  /**
   * Epoch ms the upstream last issued this token (`auth.lastRefreshTime`).
   *
   * This is the ONLY trustworthy freshness signal. `expiresAtMs` cannot be
   * used for ranking: when the upstream revokes a token it leaves the stored
   * `expiresAt` untouched, so a long-dead backup can claim a LATER expiry than
   * the live sign-in (observed on a real machine — a 2026-07-08 backup claimed
   * 2027-07-06 while the live file expired 2026-11-14, and only the live file
   * was accepted). Undefined when the document omits the field.
   */
  lastRefreshAtMs?: number
}

/**
 * Why one probed path did not yield an account.
 *
 * These are safe to surface: they carry paths and cause only, never token
 * material. `encrypted` is the WorkBuddy-specific one — a build whose token
 * fields are encrypted cannot be read at all unless the desktop app itself is
 * present to hand over its at-rest key, so "sign in again" is the wrong advice
 * for it (the user may be perfectly signed in).
 *
 * `wrong-region` is the second WorkBuddy-specific one, and it exists because of
 * a real bug: a region-scoped store filters out every credential that belongs to
 * the other region, so a candidate file holding a perfectly valid sign-in for
 * the other tab was dropped by exactly the same `continue` that drops malformed
 * files. The file then appeared in NO list at all — not an account (filtered by
 * region) and not a failure (it parsed) — so a card could name two paths while
 * its report listed one, and the user's actual, working sign-in was the one
 * made invisible. Reporting it is also the most useful answer we can give: the
 * user is signed in, and merely on the wrong tab.
 */
export interface WorkBuddyCandidateFailure {
  path: string
  source: 'desktop' | 'dsh'
  reason: 'missing' | 'unreadable' | 'invalid' | 'encrypted' | 'wrong-region'
  message?: string
}

/** Read-only sign-in summary for status and doctor output. */
export interface WorkBuddyAuthStatus {
  state: 'signed-in' | 'signed-out'
  expiresAtMs?: number
  refreshExpiresAtMs?: number
  nickname?: string
  domain?: string
  source?: 'desktop' | 'dsh'
}

/**
 * Marker for a credential that EXISTS but could not be decrypted.
 *
 * Identified by {@link ENCRYPTED_CREDENTIAL_CODE} rather than `instanceof`, so
 * the check keeps working when the thrower and the caller end up in different
 * module instances (bundled host half vs. a test's source import) — the same
 * convention `WorkBuddyCredentialRejectedError` uses.
 */
export const ENCRYPTED_CREDENTIAL_CODE = 'WORKBUDDY_ENCRYPTED_CREDENTIAL'

/**
 * The user IS signed in, but the credential file cannot be read.
 *
 * This exists because "signed out" and "signed in with an unreadable credential"
 * resolve to the same observable state — zero accounts — and were therefore
 * reported with the same message. That message told a correctly signed-in user
 * to sign in again, which cannot possibly help: from WorkBuddy 5.6.x the desktop
 * app encrypts its token fields, and reading them requires asking the installed
 * app for its key. If that app cannot be located, the fix is to point the plugin
 * at it (`WORKBUDDY_APP_EXECUTABLE`), never to sign in again.
 *
 * No token material is carried: only the paths and the environment variable.
 */
export class WorkBuddyEncryptedCredentialError extends Error {
  readonly code = ENCRYPTED_CREDENTIAL_CODE
  /** Files that hold an encrypted credential, for the user to recognize. */
  readonly paths: readonly string[]

  constructor(paths: readonly string[]) {
    const where = paths.length > 0 ? paths.join(', ') : 'the credential file'
    super(
      `workbuddy: your WorkBuddy sign-in is present but encrypted, so it cannot be read`
      + ` (${where}). The WorkBuddy desktop app must be present to hand over its key;`
      + ` install it, or set ${WORKBUDDY_APP_EXECUTABLE_ENV} to its executable if it lives elsewhere.`
      + ` Signing in again will not change this.`,
    )
    this.name = 'WorkBuddyEncryptedCredentialError'
    this.paths = paths
  }
}

/** Whether an error reports an unreadable (encrypted) credential. */
export function isEncryptedCredentialError(value: unknown): value is WorkBuddyEncryptedCredentialError {
  return typeof value === 'object'
    && value !== null
    && (value as { code?: unknown }).code === ENCRYPTED_CREDENTIAL_CODE
}

/** Marker carried by {@link WorkBuddyReadOnlyCredentialError}; survives bundling. */
export const READ_ONLY_CREDENTIAL_CODE = 'WORKBUDDY_READ_ONLY_CREDENTIAL'

/**
 * A read-only credential has expired and the plugin must not renew it.
 *
 * Desktop and imported sessions belong to their source: refreshing them here
 * would rotate the source's refresh token and sign the other client out
 * (#439). The error names the owner so the card and batch rows can tell the
 * user where to renew instead of suggesting a plugin-side refresh.
 */
export class WorkBuddyReadOnlyCredentialError extends Error {
  readonly code = READ_ONLY_CREDENTIAL_CODE
  readonly owner: WorkBuddyReadOnlyCredentialOwner

  constructor(owner: WorkBuddyReadOnlyCredentialOwner) {
    super(
      owner === 'desktop'
        ? 'workbuddy: this sign-in belongs to the WorkBuddy desktop app and is read-only here;'
          + ' sign in again in the desktop app, then retry'
        : 'workbuddy: this imported credential is read-only and cannot be refreshed;'
          + ' import a fresh credential, then retry',
    )
    this.name = 'WorkBuddyReadOnlyCredentialError'
    this.owner = owner
  }
}

/** Whether an error reports an expired credential the plugin may not refresh. */
export function isReadOnlyCredentialError(value: unknown): value is WorkBuddyReadOnlyCredentialError {
  return typeof value === 'object'
    && value !== null
    && (value as { code?: unknown }).code === READ_ONLY_CREDENTIAL_CODE
}

/** Constructor options; only {@link refresh} is required. */
export interface WorkBuddyStoreOptions {
  /** Explicit desktop auth-file path, overriding env and platform defaults. */
  desktopPath?: string
  /**
   * Explicit plugin-owned copy path, overriding the per-region default.
   * Injectable so the copy/refresh cycle is testable without a real machine.
   */
  ownPath?: string
  /**
   * Region this store serves. When set, only credentials whose login domain
   * maps to this region are discovered, selected, or refreshed — the two
   * regions' stores run side by side without seeing each other's accounts.
   */
  region?: WorkBuddyRegion
  /**
   * Legacy single-copy path read as a migration source; defaults to the
   * pre-dual-provider location. Injectable for tests.
   */
  legacyOwnPath?: string
  /**
   * The unified credential vault directory for this store. Defaults to the
   * per-region directory under the Harness home; injectable so the vault's
   * merge/scan behaviour is testable without touching a real machine.
   */
  vaultDir?: string
  /**
   * Auth directories to scan, overriding the platform defaults. Injectable so
   * the multi-account scan is testable without touching a real machine.
   */
  authDirs?: readonly string[]
  /** Performs the upstream token refresh. */
  refresh: (credential: WorkBuddyCredential) => Promise<WorkBuddyRefreshOutcome>
  /**
   * Token-free refresh audit. Diagnostics only: never include accessToken,
   * refreshToken, uid, nickname or the raw error body in the event.
   */
  onRefreshAudit?: (event: WorkBuddyRefreshAudit) => void
  /**
   * Upper bound on how long before expiry a credential is refreshed; default
   * five days.
   *
   * The effective threshold is `min(this, token lifetime x 25%)` — see
   * `refreshMarginMsFor` on the store. That ratio exists because a fixed margin
   * near the token lifetime (a few hours, say) would satisfy "close to expiry"
   * on every call and turn the threshold into "refresh every time".
   */
  refreshMarginMs?: number
  /**
   * Whether this store may refresh a STILL-VALID credential inside the
   * early-refresh window (the region's "自动刷新即将过期的登录" switch).
   *
   * Read live on every credential hand-out, so flipping the switch takes effect
   * immediately. Defaults to true (the switch is opt-out), matching the config
   * schema. With the switch off, a credential inside the margin is returned
   * as-is and only an ALREADY EXPIRED one is refreshed on demand: the switch
   * turns off early renewal, not the recovery of an expired login.
   *
   * This switch only applies to renewable owners. Desktop and imported
   * credentials are never refreshed regardless of this value.
   */
  earlyRefreshEnabled?: () => boolean
  /**
   * Resolves the desktop app's at-rest field key, used to open documents whose
   * token fields are encrypted (Windows builds). Defaults to asking the
   * installed app; injectable so the encrypted path is testable.
   */
  resolveAtRestKey?: () => Promise<Buffer | undefined>
}

/** Which credential path asked for a refresh (not a stack-trace caller). */
export type WorkBuddyRefreshReason = 'selected' | 'on-demand' | 'background' | 'session-dead'

/** Token-free refresh audit event (issue #477). */
export interface WorkBuddyRefreshAudit {
  outcome: 'started' | 'succeeded' | 'failed' | 'blocked' | 'skipped'
  reason: WorkBuddyRefreshReason
  owner: WorkBuddyCredentialOwner
  source: 'desktop' | 'dsh'
  /** Hashed account id, never uid/uin. */
  accountId: string
  /** Fixed source class; never a user-controlled filename or path. */
  file: 'desktop-live' | 'desktop-backup' | 'vault' | 'legacy-own' | 'custom'
  expiresAtMs: number
  lastRefreshAtMs?: number
  early: boolean
}

/** One selectable local account, token-free. */
/**
 * The name to SHOW for a credential (issue #124).
 *
 * The order matters and is not arbitrary: on an enterprise credential
 * `nickname` is the LOGIN ALIAS, so putting it first made the card look like it
 * was managing a stranger's account. The official client prefers the display
 * name, then the enterprise-side user name, and only then the alias.
 *
 * Blank spellings are skipped rather than preferred: the app writes `"   "` in
 * places, and rendering whitespace where a name belongs is worse than falling
 * through to the alias.
 *
 * Exported because the same order has to hold in the store's account list, the
 * pool rows and the composer panel — three sites that must not drift.
 */
export function preferredAccountName(fields: {
  displayName?: string
  enterpriseUserName?: string
  nickname?: string
}): string {
  for (const candidate of [fields.displayName, fields.enterpriseUserName, fields.nickname]) {
    if (candidate !== undefined && candidate.trim() !== '') return candidate
  }
  return ''
}

/**
 * Carry display names forward across a re-read of the same account.
 *
 * The desktop auth document is the only source for these fields and it does
 * not always publish them: a refresh that rewrites the document can drop
 * `displayName` while keeping the same sign-in. Replacing the whole record
 * would then silently fall back to the alias — the exact symptom #124 reports,
 * coming back on its own. So an absent field yields to the previous value and a
 * PRESENT one wins (it is the newer reading).
 */
export function mergeCredentialDisplayNames<T extends {
  displayName?: string
  enterpriseUserName?: string
  nickname?: string
}>(previous: T | undefined, next: T): T {
  if (previous === undefined) return next
  return {
    ...next,
    ...next.displayName === undefined && previous.displayName !== undefined
      ? { displayName: previous.displayName }
      : {},
    ...next.enterpriseUserName === undefined && previous.enterpriseUserName !== undefined
      ? { enterpriseUserName: previous.enterpriseUserName }
      : {},
    ...next.nickname === undefined && previous.nickname !== undefined
      ? { nickname: previous.nickname }
      : {},
  }
}

export interface WorkBuddyAccountChoice {
  /** Stable id derived from `uin` (or `uid` when uin is absent). */
  id: string
  /**
   * The account's human name, or `''` when the desktop app recorded none.
   *
   * Never an identifier: `uin`/`uid` are opaque numbers and UUIDs, and using one
   * as a display name reads as "the plugin does not know who this is". Callers
   * that render a name choose their own placeholder for the empty case.
   */
  accountName: string
  domain: string
  source: 'desktop' | 'dsh'
  /**
   * Session owner used by the card's source tag. Optional in the type so old
   * test fixtures that only carry `source` keep compiling; the store always
   * fills it from {@link credentialOwnerOf}.
   */
  credentialOwner?: WorkBuddyCredentialOwner
  tokenExpiresAtMs: number
  /**
   * Epoch ms the upstream issued the stored token (`auth.lastRefreshTime`).
   *
   * Carried so a surface can state how much of the credential's own lifetime is
   * left instead of comparing the expiry against a guess. Undefined when the
   * document omits the field — the caller must then fall back rather than treat
   * a missing value as "issued now".
   */
  credentialIssuedAtMs?: number
  /** The auth file this account was read from; newest is preferred. */
  filePath: string
  selected: boolean
  /**
   * This account belongs to an enterprise (issue #124).
   *
   * Present only when `enterpriseId` is set. The credits come from the
   * enterprise table and the consumer daily check-in does not exist for it, so
   * callers branch on this FACT rather than on `status.active` (which reads
   * `false` for every enterprise member).
   */
  enterprise?: boolean
}

/** Legacy single-copy basename (pre-dual-provider); kept as migration source. */
export const WORKBUDDY_AUTH_FILENAME = '.workbuddy-auth.json'

/** Env variable that overrides the desktop auth-file location. */
export const WORKBUDDY_AUTH_FILE_ENV = 'WORKBUDDY_AUTH_FILE'

/**
 * Basenames the live WorkBuddy desktop auth file is known to use.
 *
 * ISSUE #174: the constant used to be ONE name, `workbuddy-desktop.info`, and
 * the 5.7.x Windows app writes `workbuddy-desktop-ai.info` instead — the same
 * directory, the same payload, a different filename (measured by the reporter:
 * `%LOCALAPPDATA%\CodeBuddyExtension\Data\Public\auth\` held
 * `workbuddy-desktop-ai.info` plus timestamped backups of that same name, and no
 * file carrying the constant's name at all). The consequences were both silent:
 * the "live file always wins" rule in {@link fileRank} never matched, so
 * ordering fell back to `lastRefreshAtMs` (correct by luck, not by rule), and
 * `doctor` reported `desktopAuthFile.present: false` with a hint to set
 * `WORKBUDDY_AUTH_FILE` — on a machine whose credential had just been read
 * successfully from the default directory.
 *
 * Ordered, not a set: {@link WORKBUDDY_LIVE_FILENAME} stays the one this build
 * treats as canonical for writing, and the alternatives are probed after it. The
 * FIRST entry is what {@link defaultDesktopAuthCandidates} reports as the
 * expected path, so keep it there.
 */
const WORKBUDDY_LIVE_FILENAMES: readonly string[] = [
  'workbuddy-desktop.info',
  'workbuddy-desktop-ai.info',
]

/** Basename of the live WorkBuddy desktop auth file (the canonical one). */
const WORKBUDDY_LIVE_FILENAME = WORKBUDDY_LIVE_FILENAMES[0] as string

/**
 * Whether one basename is a LIVE desktop auth file (any of the known names).
 *
 * Every place that asked "is this the live file?" now asks this, so a new
 * spelling is added in one list instead of being chased through the reader, the
 * ranker and `doctor` separately — which is exactly how the three drifted apart.
 */
export function isLiveDesktopAuthFileName(name: string): boolean {
  return WORKBUDDY_LIVE_FILENAMES.includes(name)
}

/** Prefix of the plugin-owned per-region credential copies (legacy, read-only). */
const WORKBUDDY_OWN_PREFIX = '.workbuddy-auth'

/**
 * Directory name (inside the Harness home) of the plugin's unified credential
 * vault: every account the plugin knows — scanned from the desktop app AND
 * added through OAuth sign-in — is persisted there, one file per account.
 */
export const WORKBUDDY_VAULT_DIRNAME = 'workbuddy-vault'

/** Current on-disk format of the plugin-owned copy; readers reject others. */
const OWN_FORMAT_VERSION = 1

/**
 * Plugin-owned copy path for one region inside the Harness home. Each
 * region's store refreshes into its own file so two simultaneously signed-in
 * regions never overwrite each other's refreshed token.
 */
export function workbuddyOwnAuthPath(region: WorkBuddyRegion): string {
  return join(resolveDshHome(), `${WORKBUDDY_OWN_PREFIX}.${region}.json`)
}

/**
 * Pre-dual-provider single-copy path. Still read as a migration source (a
 * legacy credential serves the region it belongs to until that region's own
 * first refresh writes the per-region file), and removed by `logout`.
 */
export function legacyWorkbuddyOwnAuthPath(): string {
  return join(resolveDshHome(), WORKBUDDY_AUTH_FILENAME)
}

/**
 * The vault's directory for one region inside the Harness home.
 *
 * The vault is the plugin's UNIFIED credential store: every account the
 * plugin knows lives here, whether it was scanned from the desktop app's
 * auth directory or added through OAuth sign-in. One file per account,
 * named by the account's stable id — so two sources yielding the same
 * account converge on the same file instead of duplicating it.
 */
export function workbuddyVaultDir(region: WorkBuddyRegion): string {
  return join(resolveDshHome(), WORKBUDDY_VAULT_DIRNAME, region)
}

/**
 * Serialize a credential to the vault's on-disk document.
 *
 * The on-disk field names are the DESKTOP document's snake-free shapes
 * (`expiresAt`, `lastRefreshTime`), which is what `parseWorkBuddyAuth`
 * reads back. Serializing the runtime camelCase fields verbatim parsed as
 * `expiresAtMs: 0` on the next read — every restart re-refreshed every
 * account, and a refresh outage could then take down sign-ins that were
 * perfectly healthy on disk.
 */
function vaultDocument(credential: WorkBuddyCredential, accountId: string, refreshedFrom?: string): VaultDocument {
  return {
    version: VAULT_FORMAT_VERSION,
    accountId,
    refreshedAtMs: Date.now(),
    owner: credentialOwnerOf(credential),
    ...refreshedFrom === undefined ? {} : { refreshedFrom: authFileName(refreshedFrom) },
    auth: {
      accessToken: credential.accessToken,
      refreshToken: credential.refreshToken,
      // 0 means "unknown": a zero expiry must not overwrite a known future
      // one, and `expiryToMs` maps 0 back to 0 on the read side.
      expiresAt: credential.expiresAtMs > 0 ? Math.floor(credential.expiresAtMs / 1000) : 0,
      ...credential.refreshExpiresAtMs === undefined ? {} : { refreshExpiresAt: Math.floor(credential.refreshExpiresAtMs / 1000) },
      ...credential.lastRefreshAtMs === undefined ? {} : { lastRefreshTime: Math.floor(credential.lastRefreshAtMs / 1000) },
      domain: credential.domain,
    },
    account: {
      uid: credential.uid,
      ...credential.enterpriseId === undefined ? {} : { enterpriseId: credential.enterpriseId },
      ...credential.nickname === undefined ? {} : { nickname: credential.nickname },
      ...credential.displayName === undefined ? {} : { displayName: credential.displayName },
      ...credential.enterpriseUserName === undefined ? {} : { enterpriseUserName: credential.enterpriseUserName },
      ...credential.uin === undefined ? {} : { uin: credential.uin },
    },
  }
}

/** Parse the vault document; other versions and shapes are rejected. */
function parseVaultDocument(text: string, filePath: string): WorkBuddyCredential | undefined {
  const parsed = parseVaultDocumentWithWriteTime(text, filePath)
  return parsed === undefined ? undefined : parsed.credential
}

/**
 * Parse a vault document into its credential plus the LOCAL write time.
 *
 * Internal merge plumbing: `refreshedAtMs` is the freshness signal
 * {@link isFresherVaultEntry} needs, but it is not part of
 * {@link WorkBuddyCredential} (the runtime type is shared with OAuth and
 * desktop reads, none of which carry it).
 */
function parseVaultDocumentWithWriteTime(
  text: string,
  filePath: string,
): { credential: WorkBuddyCredential, refreshedAtMs?: number, refreshedFrom?: string } | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const document = parsed as Record<string, unknown>
  if (document['version'] !== VAULT_FORMAT_VERSION) return undefined
  if (typeof document['auth'] !== 'object' || document['auth'] === null) return undefined
  const credential = parseWorkBuddyAuth(JSON.stringify({ auth: document['auth'], account: document['account'] }), filePath)
  if (credential === undefined) return undefined
  const refreshedAtMs = typeof document['refreshedAtMs'] === 'number' && document['refreshedAtMs'] > 0
    ? document['refreshedAtMs']
    : undefined
  const refreshedFrom = typeof document['refreshedFrom'] === 'string' && document['refreshedFrom'] !== ''
    ? document['refreshedFrom']
    : undefined
  // Legacy entries predate the owner field. refreshedFrom is written ONLY by
  // the plugin refresh path, so its presence proves the plugin issued the
  // token pair, even when the value names a desktop .info source. An old
  // entry without that proof is treated as desktop-owned and read-only. Before
  // owner tracking existed, a vault entry could be a copy of the desktop
  // session, and rotating it during the first scan after login invalidated the
  // desktop app refresh token.
  const recordedOwner = document['owner']
  // `unknown` was renewable in older builds. Treat it like a missing owner
  // during migration, unless refreshedFrom proves that the plugin issued the
  // current token pair. This prevents an old pool record from rotating the
  // refresh token that the desktop app still owns.
  const owner: WorkBuddyCredentialOwner = recordedOwner === 'plugin' || recordedOwner === 'import' || recordedOwner === 'desktop'
    ? recordedOwner
    : refreshedFrom === undefined ? 'desktop' : 'plugin'
  return {
    credential: { ...credential, source: 'dsh', owner },
    ...(refreshedAtMs === undefined ? {} : { refreshedAtMs }),
    ...(refreshedFrom === undefined ? {} : { refreshedFrom }),
  }
}

/**
 * File name of the vault's DISMISSAL list, stored beside the vault entries.
 *
 * It exists because deleting a vault entry is not the same as deleting an
 * account. `syncVault` writes every desktop sign-in it scans back into the
 * vault — that is how a desktop account becomes selectable — so removing the
 * vault file alone was undone by the very next scan: the row came back and the
 * button read as broken (measured: `removeAccount` returns true, `accounts()`
 * still lists it).
 *
 * Dismissal means HIDDEN UNTIL THE USER SCANS AGAIN, not deleted forever. A
 * desktop sign-in is still there in the app, and the manual 「re-scan」 action is
 * the user asking to see what the machine currently has — so
 * {@link WorkBuddyCredentialStore.clearDismissals} empties this list on every
 * manual scan and the accounts return. Without that, a removed account could
 * never be recovered except by reinstalling or re-signing in.
 *
 * The list must survive the automatic refreshes in between: the card polls the
 * usage route every 60 seconds, and an in-memory-only dismissal would let the
 * account reappear a minute after the user removed it. Hence a file.
 *
 * Dismissal is per ACCOUNT, not per source: hiding only the vault copy would
 * leave the same account listed from the desktop file, which is the
 * half-measure that produced the report.
 */
const VAULT_DISMISSED_FILENAME = '.dismissed.json'

/** Current on-disk format of the dismissal list; readers reject others. */
const DISMISSED_FORMAT_VERSION = 1

/**
 * The dismissal list as persisted: account ids the user removed, newest last.
 *
 * An ARRAY, not a map with timestamps: nothing reads when a dismissal happened,
 * and a size cap is enough to keep the file from growing without bound across
 * years of adding and removing accounts.
 */
interface DismissedDocument {
  version: typeof DISMISSED_FORMAT_VERSION
  accountIds: string[]
}

/**
 * Ceiling on remembered dismissals.
 *
 * Generous on purpose: an entry is 24 characters, so a thousand of them is a
 * ~28 KB file, while dropping a REAL dismissal early would resurrect the account
 * and reintroduce the exact bug this list exists to fix. Only the oldest are
 * dropped, and only far beyond any plausible number of removed accounts.
 */
const DISMISSED_LIMIT = 1000
/**
 * How long one scan may be shared across callers, in milliseconds.
 *
 * One page open asks the store for the same account list six times (usage
 * route: accounts, status, resolve; the credits panel: once PER ACCOUNT through
 * `credentialFor`; and both region tabs poll together). Each read re-listed the
 * auth directory, re-parsed every file and re-ran the vault merge — measured at
 * 6 `readdir` and (6N+12) `readFile` for N accounts.
 *
 * Why a WINDOW and not a plain in-flight share: the six reads are SEQUENTIAL
 * (`await` one after another), so by the time the second starts the first has
 * resolved and there is nothing in flight to join. Sharing only concurrent reads
 * optimised nothing at all.
 *
 * Why so short: this is not a cache of the account list, it is an admission that
 * one page open IS one logical read. Anything longer would delay noticing a
 * sign-in the desktop app made on its own — discovery IS polling, so this window
 * is how long such a change may stay unseen. The card polls every 60 s, so 1 s is
 * invisible to the user while collapsing one page open from six scans to one. A
 * write through this store invalidates the window outright, so the actions the
 * user takes here (OAuth add, import, remove, rescan) are never delayed by it.
 */
const SCAN_SHARE_WINDOW_MS = 1000

/** Read the dismissal list; an absent or unreadable file reads as empty. */
async function readDismissed(dir: string): Promise<Set<string>> {
  const dismissed = new Set<string>()
  try {
    const parsed: unknown = JSON.parse(await readFile(join(dir, VAULT_DISMISSED_FILENAME), 'utf8'))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return dismissed
    const document = parsed as Record<string, unknown>
    if (document['version'] !== DISMISSED_FORMAT_VERSION) return dismissed
    const ids = document['accountIds']
    if (!Array.isArray(ids)) return dismissed
    for (const id of ids) {
      if (typeof id === 'string' && VAULT_ACCOUNT_ID_RE.test(id)) dismissed.add(id)
    }
  } catch {
    // Absent (the common case) or unreadable: nothing is dismissed. A broken
    // list must not take account discovery down — the accounts come back,
    // which is the honest failure direction for a file that only REMOVES things.
  }
  return dismissed
}

/** Write the dismissal list atomically under its own lock. */
async function writeDismissed(dir: string, dismissed: ReadonlySet<string>): Promise<void> {
  const path = join(dir, VAULT_DISMISSED_FILENAME)
  // Oldest-first trim: insertion order is preserved by the Set, so the first
  // entries are the oldest dismissals.
  const ids = [...dismissed].slice(-DISMISSED_LIMIT)
  const document: DismissedDocument = { version: DISMISSED_FORMAT_VERSION, accountIds: ids }
  await withFileLock(path, async () => {
    await writeFileAtomic(path, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
  })
}

/**
 * Whether a directory entry is ONE ACCOUNT's vault credential file.
 *
 * The vault directory holds more than credentials: `writeDismissed` puts
 * `.dismissed.json` here, and atomic writes transiently leave
 * `<id>.json.<hex>.tmp` siblings behind. Both used to be swept up by a bare
 * `endsWith('.json')` check, and the DISMISSAL file in particular is
 * well-formed JSON that is not a credential — so `diagnose` reported it at the
 * user as 「not a readable vault credential」 on any machine where an account
 * had been removed, turning a healthy sign-in into an unreadable-looking one.
 *
 * The rule is the account id shape the store itself writes
 * ({@link VAULT_ACCOUNT_ID_RE}), not a naming convention: a file qualifies only
 * when its stem is a real id, which no bookkeeping or temp file can be. A
 * `.tmp` sibling therefore fails on the dot of its extension, and a hidden file
 * fails on its leading dot even before that.
 */
function isVaultCredentialFileName(name: string): boolean {
  if (!name.endsWith('.json')) return false
  return VAULT_ACCOUNT_ID_RE.test(name.slice(0, -'.json'.length))
}

/** Current on-disk format of the vault; readers reject others. */
const VAULT_FORMAT_VERSION = 1

/**
 * How early a credential is refreshed before its access token expires.
 *
 * FIVE DAYS, not five minutes. The historical default left no retry window at
 * all: the only refresh attempt happened in the last five minutes before
 * expiry, so a single upstream hiccup — or a refresh token another client had
 * already rotated — turned a healthy account permanently `credential-rejected`,
 * with no path back short of signing in again.
 *
 * This is an UPPER BOUND, not the threshold itself: {@link
 * WorkBuddyCredentialStore.needsRefresh} caps it at {@link
 * CREDENTIAL_REFRESH_MARGIN_RATIO} of the token's own lifetime, so a
 * short-lived token is refreshed proportionally sooner instead of satisfying
 * "close to expiry" on every single call.
 */
const CREDENTIAL_REFRESH_MARGIN_MS = 5 * 24 * 60 * 60 * 1000

/**
 * Fraction of a token's lifetime past which it counts as close to expiry.
 *
 * The ratio half of {@link CREDENTIAL_REFRESH_MARGIN_MS}. It exists because a
 * fixed margin cannot serve both ends: five days is a sensible window on a
 * 28-day token but larger than the whole lifetime of an hours-long one, where
 * it would make every call "close to expiry" and turn the threshold into a
 * refresh on every use.
 */
const CREDENTIAL_REFRESH_MARGIN_RATIO = 0.25

/** The vault document, as persisted. */
interface VaultDocument {
  version: typeof VAULT_FORMAT_VERSION
  accountId: string
  /** Session owner; absent on documents written before ownership was recorded. */
  owner?: WorkBuddyCredentialOwner
  /**
   * Local epoch ms of the write that last produced this entry — the FRESHNESS
   * signal the merge rule compares against a desktop document's
   * `lastRefreshTime`. Not part of the credential: the upstream never stated
   * it, and stuffing it there would make `parseWorkBuddyAuth` read the field
   * as one of its own.
   */
  refreshedAtMs?: number
  /**
   * The file NAME of the credential this entry was refreshed FROM, when the
   * entry was produced by {@link WorkBuddyCredentialStore.refreshNow}.
   *
   * The field also proves legacy entries were plugin-issued, because only the
   * plugin's refresh path writes it. For non-authoritative cache entries it
   * still breaks the restart refresh loop: a token the plugin refreshed is
   * strictly newer than the copy the app last wrote, so the live desktop file
   * must not resurrect that stale copy on every restart.
   *
   * Absent for entries written by a scan (the plugin did not refresh them) and
   * for entries written by OAuth sign-in or an import (nothing was refreshed),
   * where precedence is decided by `owner` instead.
   */
  refreshedFrom?: string
  /**
   * The credential in the nested desktop document's TWO-key shape: tokens and
   * session fields under `auth`, identity fields under `account`.
   * `parseWorkBuddyAuth` reads identity from the `account` key only, so a
   * document that folds everything into one key parses back with EMPTY
   * identity — the account id then stops matching the file name and the
   * entry is rejected on read.
   */
  auth: {
    accessToken: string
    refreshToken: string
    expiresAt: number
    refreshExpiresAt?: number
    lastRefreshTime?: number
    domain: string
  }
  account: {
    uid: string
    enterpriseId?: string
    nickname?: string
    uin?: string
  }
}

/**
 * The session owner of a credential. Missing or legacy `unknown` means the
 * session has no proof of plugin ownership, so it is treated as desktop-owned.
 * Vault readers preserve `plugin` only when the stored document proves that
 * the plugin issued the token pair.
 */
export function credentialOwnerOf(
  credential: Pick<WorkBuddyCredential, 'owner'>,
): WorkBuddyCredentialOwner {
  return credential.owner === undefined || credential.owner === 'unknown'
    ? 'desktop'
    : credential.owner
}

/** The read-only owner of a credential, when it must not be refreshed here. */
function readOnlyOwnerOf(
  credential: Pick<WorkBuddyCredential, 'owner'>,
): WorkBuddyReadOnlyCredentialOwner | undefined {
  const owner = credentialOwnerOf(credential)
  return isReadOnlyCredentialOwner(owner) ? owner : undefined
}

/** Whether a credential is actually expired (unknown expiry counts as expired). */
function isCredentialExpired(credential: Pick<WorkBuddyCredential, 'expiresAtMs'>, nowMs = Date.now()): boolean {
  return credential.expiresAtMs <= 0 || nowMs >= credential.expiresAtMs
}

/**
 * 平台名，**比 `NodeJS.Platform` 宽**。
 *
 * DSHM（端侧形态）内嵌的 Node 在鸿蒙上把 `process.platform` 报成
 * `'openharmony'`，而 @types/node 的 `NodeJS.Platform` 里没有这个字面量
 * （issue #190）。用 `| (string & {})` 而不是 `| string`：前者保留联合类型的
 * 自动补全，同时允许这些运行时才出现的值。
 */
type DesktopAuthPlatform = NodeJS.Platform | (string & {})

/**
 * 鸿蒙上用户可见的家目录。
 *
 * `os.homedir()` 在鸿蒙上返回的是**应用沙箱**
 * (`/data/storage/el2/base/haps/entry/files`)，不是用户目录，所以不能像
 * linux 那样由 `home` 派生。真实凭据落在 `/storage/Users/currentUser` 下，
 * 这个挂载点由系统规定，不随应用变化。
 */
const OPENHARMONY_USER_HOME = '/storage/Users/currentUser'

/**
 * Platform-default directories holding the WorkBuddy desktop app's auth file.
 *
 * Windows and Linux prefer the OS-issued env location and fall back to the
 * home-derived convention when it is unset, so a redirected profile (OneDrive
 * folder backup, enterprise policy) still resolves. macOS has no equivalent
 * env variable; the single Application Support path is used as-is.
 *
 * 鸿蒙（issue #190）没有 `homedir()` 可用——它返回应用沙箱，所以那条分支用
 * 系统固定挂载点。Linux 会同时看 XDG 的 data 与 config 两套目录。
 *
 * `platform`, `home`, and `env` are injectable so the platform branches are
 * testable on any host without touching a real machine.
 *
 * `host` 是「外部安装可达性」的解析点（issue #334）。WSL 里执行平台是 Linux，
 * 而桌面端装在 Windows 侧，凭据目录也就不在 Linux 的 XDG 目录里。既有分支保持
 * 原样，宿主侧候选**追加在它们之后**：非 WSL 机器上一个字节都不变，WSL 机器上
 * 先看 Linux 目录、再看 Windows 目录。
 */
export function defaultDesktopAuthDirs(
  platform: DesktopAuthPlatform = process.platform,
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
  host: HostEnvironment = resolveHostEnvironment({ platform, env }),
): string[] {
  if (platform === 'darwin') {
    // WorkBuddy 5.13.0 migrated the live auth file to ~/.workbuddy/auth and
    // left the old Application Support copy in place (issue #397). Probe the
    // live directory first: the old file is frozen, so merely falling back when
    // it is missing would keep selecting a revoked refresh token after re-login.
    return [
      posix.join(home, '.workbuddy', 'auth'),
      posix.join(home, 'Library', 'Application Support', 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
    ]
  }
  if (platform === 'win32') {
    const local = nonEmptyEnv(env['LOCALAPPDATA']) ?? join(home, 'AppData', 'Local')
    const roaming = nonEmptyEnv(env['APPDATA']) ?? join(home, 'AppData', 'Roaming')
    return [
      // 5.13.0+ live location; must precede the copied legacy directories.
      join(home, '.workbuddy', 'auth'),
      join(local, 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
      join(roaming, 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
    ]
  }
  /**
   * 鸿蒙（issue #190）。
   *
   * 走 XDG 的 `~/.local/share` 形状，但 `~` **不能**用 `homedir()`——那是
   * 沙箱路径。用系统固定挂载点，并允许 `WORKBUDDY_USER_HOME` 覆盖（未来的
   * 多用户或不同发行版挂法）。
   *
   * 没有这个分支时落到 `return []`，卡片连一个候选路径都扫不到，账号池恒为 0，
   * 而 `doctor` 只会说"no platform default; set WORKBUDDY_AUTH_FILE"——
   * 把一个本该自动完成的事推给用户。
   */
  if (platform === 'openharmony') {
    const root = nonEmptyEnv(env['WORKBUDDY_USER_HOME']) ?? OPENHARMONY_USER_HOME
    // `posix.join`，不是宿主的 `join`：这些是**数据**规定的分隔符（鸿蒙是
    // POSIX 路径），用宿主 join 会在 Windows 上产出
    // `/storage/Users/currentUser.localshare...` 这种永不存在的混分隔符，
    // 而单元测试也会变成"只在 POSIX 上绿"。同 `turing-sdk.ts` 与 `at-rest.ts`
    // 里踩过的那个坑（docs/WINDOWS.md）。
    return [posix.join(root, '.local', 'share', 'CodeBuddyExtension', 'Data', 'Public', 'auth')]
  }
  if (platform === 'linux') {
    /**
     * Linux 同时看 XDG 的**两套**目录（issue #190 附带发现）。
     *
     * `Data/Public/auth` 是**数据**，按 XDG 惯例该在 `$XDG_DATA_HOME`
     * （缺省 `~/.local/share`）下；而这里原先只读 `$XDG_CONFIG_HOME`
     * （缺省 `~/.config`）。issue #190 的报告机器与鸿蒙实测都指向
     * `.local/share`，所以两套都给。
     *
     * ⚠️ **`.config` 仍然排在前面**，也就是探测顺序与改动前完全一致。
     * 理由：README §平台支持写明"其余候选仍未经真机逐项验证"，Linux 从来没有
     * 真机证据；把 data 提到前面会改变"没设 WORKBUDDY_AUTH_FILE 时用哪一个"
     * 这个已经上线的行为，而换来的收益尚无证据。这里只做**加法**：多一个候选，
     * 不动已有的顺序，老用户的行为一个字节都不变。
     *
     * 两个目录都不存在时与以前一致：扫不到，回落 `WORKBUDDY_AUTH_FILE`。
     */
    const config = nonEmptyEnv(env['XDG_CONFIG_HOME']) ?? posix.join(home, '.config')
    const data = nonEmptyEnv(env['XDG_DATA_HOME']) ?? posix.join(home, '.local', 'share')
    const dirs = [
      posix.join(config, 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
      posix.join(data, 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
    ]
    // WSL：桌面端在 Windows 侧，凭据也写在那边的 CodeBuddyExtension 目录里。
    // 非 WSL 时 `host` 是 native，这里追加的是空数组。
    dirs.push(...host.desktopAuthDirs())
    return dirs
  }
  return []
}

/** A non-empty, trimmed env value, or undefined when unset/blank. */
function nonEmptyEnv(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/**
 * The live auth file's platform candidates, in probe order.
 *
 * Every known basename for every platform directory: a machine can hold the old
 * and the new spelling side by side during an app upgrade, and probing only the
 * canonical one is the defect issue #174 reports.
 */
export function defaultDesktopAuthCandidates(): string[] {
  const candidates: string[] = []
  for (const dir of defaultDesktopAuthDirs()) {
    for (const name of WORKBUDDY_LIVE_FILENAMES) candidates.push(join(dir, name))
  }
  return candidates
}

/** First platform-default candidate; see {@link defaultDesktopAuthCandidates}. */
export function defaultDesktopAuthPath(): string | undefined {
  return defaultDesktopAuthCandidates()[0]
}

/** Normalize an expiry that may arrive in seconds or milliseconds. */
export function expiryToMs(value: number): number {
  if (value <= 0) return 0
  return value > 1e12 ? value : value * 1000
}

/**
 * When a token was issued, read from the token itself (its `iat` claim).
 *
 * The SINGLE authority when the surrounding document carries no issuance time —
 * which is every desktop sign-in this plugin reads, and every vault document it
 * writes without one (measured: the live desktop file has `lastRefreshTime`, but
 * the vault copy written from it keeps only `expiresAt`, so a second read loses
 * the fact). Deriving it here means both paths answer.
 *
 * `exp - iat` is exactly the lifetime these tokens are issued for (measured 28
 * days across a sampled vault), so the pair is enough to draw a proportion that
 * starts full and only ever shrinks.
 *
 * The signature is NOT verified: this reads a token the plugin already holds and
 * already sends upstream, so authenticating it again would only add a key
 * dependency to a pure parse. An opaque or malformed token yields nothing rather
 * than a guess — a bogus timestamp would draw a bar that means nothing.
 */
export function issuanceFromJwt(accessToken: string): number | undefined {
  const dot = accessToken.indexOf('.')
  if (dot <= 0) return undefined
  const second = accessToken.indexOf('.', dot + 1)
  if (second <= dot + 1) return undefined
  let payload: unknown
  try {
    payload = JSON.parse(Buffer.from(accessToken.slice(dot + 1, second), 'base64url').toString('utf8'))
  } catch {
    return undefined
  }
  const iat = typeof payload === 'object' && payload !== null
    ? (payload as Record<string, unknown>)['iat']
    : undefined
  if (typeof iat !== 'number' || !Number.isFinite(iat) || iat <= 0) return undefined
  const issuedAtMs = iat * 1000
  // Past the epoch ceiling this is not a date the process can represent; treat it
  // as unreadable rather than letting it through as "issued in year 5xxx".
  return issuedAtMs > 0 && issuedAtMs < 8.64e15 ? issuedAtMs : undefined
}

/**
 * Resolve one string field, transparently opening the desktop app's
 * encrypted-field wrapper when present.
 *
 * Windows builds of the WorkBuddy desktop app store `accessToken` and
 * `refreshToken` as `{$wbEncrypted:1,envelope}` instead of plain strings; a
 * reader that only accepts strings sees no credential at all and reports the
 * account as signed out. The SAME treatment applies to `nickname`: it is
 * encrypted in those builds too, so a strings-only reader silently degrades the
 * account's display name to its uin (a bare number) even after tokens start
 * working — which reads as "the plugin does not know who this is".
 *
 * `key` is undefined when the at-rest key could not be obtained, in which case
 * an encrypted field resolves to undefined rather than to a fabricated value.
 */
function credentialField(
  value: unknown,
  key: Buffer | undefined,
): string | undefined {
  if (typeof value === 'string') return value
  if (!isEncryptedFieldWrapper(value)) return undefined
  if (key === undefined) return undefined
  return openEncryptedField(value, key)
}

/**
 * An optional field that may legitimately be absent: an absent value, a
 * non-string that is not a wrapper, and an unopenable wrapper all mean
 * "unknown", which must not fail the whole document. Only the REQUIRED token
 * fields treat an unopenable wrapper as fatal (see {@link parseWorkBuddyAuth}).
 *
 * `account.phoneNumber` is deliberately never read: it is encrypted in these
 * builds, and the card's privacy contract admits nickname, masked uin, expiry
 * and credits only — a phone number is none of the plugin's business.
 */
function optionalCredentialField(value: unknown, key: Buffer | undefined): string | undefined {
  if (typeof value === 'string') return value === '' ? undefined : value
  if (!isEncryptedFieldWrapper(value)) return undefined
  if (key === undefined) return undefined
  try {
    return openEncryptedField(value, key)
  } catch {
    return undefined
  }
}

/**
 * Parse a WorkBuddy auth document in either on-disk shape: the plugin OAuth
 * nested form `{"auth":{...},"account":{...}}` and the flat panel form.
 * Returns undefined when the document carries no access token.
 *
 * `atRestKey` is required to read documents whose fields are encrypted
 * (see {@link credentialField}); pass the key obtained from
 * `readAtRestKey()` when the plain read reports no token.
 */
export function parseWorkBuddyAuth(
  text: string,
  filePath: string,
  atRestKey?: Buffer,
): WorkBuddyCredential | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const document = parsed as Record<string, unknown>
  let auth: Record<string, unknown>
  let identity: Record<string, unknown>
  if (typeof document['auth'] === 'object' && document['auth'] !== null) {
    auth = document['auth'] as Record<string, unknown>
    identity = typeof document['account'] === 'object' && document['account'] !== null
      ? document['account'] as Record<string, unknown>
      : {}
  } else {
    auth = document
    identity = document
  }
  let accessToken: string | undefined
  let refreshToken: string | undefined
  try {
    accessToken = credentialField(auth['accessToken'], atRestKey)
    refreshToken = credentialField(auth['refreshToken'], atRestKey)
  } catch {
    // A malformed envelope, a key mismatch, or a failed authentication tag is
    // "this document is not readable", exactly like an absent token — it must
    // never surface as a half-decrypted credential.
    return undefined
  }
  if (accessToken === undefined || accessToken === '') return undefined
  const expiresAtMs = typeof auth['expiresAt'] === 'number' ? expiryToMs(auth['expiresAt']) : 0
  const refreshExpiresAtMs = typeof auth['refreshExpiresAt'] === 'number' ? expiryToMs(auth['refreshExpiresAt']) : undefined
  // The document's own `lastRefreshTime` wins; the token's `iat` is the fallback.
  // Both describe the same instant, but an OAuth-written document (and every
  // vault copy) omits the field entirely, so without the fallback those accounts
  // would lose the only signal that lets a surface show how much lifetime is
  // left — and the renewal margin would stay at its fixed ceiling for them.
  const lastRefreshAtMs = typeof auth['lastRefreshTime'] === 'number'
    ? expiryToMs(auth['lastRefreshTime'])
    : issuanceFromJwt(accessToken)
  const enterpriseId = optionalCredentialField(identity['enterpriseId'], atRestKey)
  const nickname = optionalCredentialField(identity['nickname'], atRestKey)
  const displayName = optionalCredentialField(identity['displayName'], atRestKey)
  const enterpriseUserName = optionalCredentialField(identity['enterpriseUserName'], atRestKey)
  const uin = optionalCredentialField(identity['uin'], atRestKey)
  const credential: WorkBuddyCredential = {
    accessToken,
    refreshToken: refreshToken ?? '',
    expiresAtMs,
    ...refreshExpiresAtMs === undefined ? {} : { refreshExpiresAtMs },
    domain: optionalCredentialField(auth['domain'], atRestKey) ?? '',
    uid: optionalCredentialField(identity['uid'], atRestKey) ?? '',
    ...enterpriseId === undefined ? {} : { enterpriseId },
    ...nickname === undefined ? {} : { nickname },
    ...displayName === undefined ? {} : { displayName },
    ...enterpriseUserName === undefined ? {} : { enterpriseUserName },
    ...uin === undefined ? {} : { uin },
    ...lastRefreshAtMs === undefined ? {} : { lastRefreshAtMs },
    source: 'desktop',
    filePath,
  }
  return credential
}

/**
 * Whether a document carries any field the reader must decrypt — the token
 * fields or the identity fields — i.e. whether reading it needs the at-rest key
 * at all.
 *
 * Deciding this BEFORE asking the app for its key keeps the plain case (macOS
 * and older Windows builds, and every plugin-owned copy) from paying for a
 * child process on every credential read. Identity fields are included because
 * a future build could encrypt the display name while leaving tokens plain;
 * gating on tokens alone would then silently drop the name again.
 */
export function hasEncryptedCredentialFields(text: string): boolean {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return false
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false
  const document = parsed as Record<string, unknown>
  const auth = typeof document['auth'] === 'object' && document['auth'] !== null
    ? document['auth'] as Record<string, unknown>
    : document
  const identity = typeof document['account'] === 'object' && document['account'] !== null
    ? document['account'] as Record<string, unknown>
    : document
  return isEncryptedFieldWrapper(auth['accessToken'])
    || isEncryptedFieldWrapper(auth['refreshToken'])
    || isEncryptedFieldWrapper(identity['nickname'])
    || isEncryptedFieldWrapper(identity['uin'])
    || isEncryptedFieldWrapper(identity['uid'])
    || isEncryptedFieldWrapper(identity['enterpriseId'])
    || isEncryptedFieldWrapper(auth['domain'])
}

/** The key id of the first encrypted token field, when the document has one. */
function encryptedCredentialKeyId(text: string): string | undefined {
  try {
    const parsed = JSON.parse(text) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
    const document = parsed as Record<string, unknown>
    const auth = typeof document['auth'] === 'object' && document['auth'] !== null
      ? document['auth'] as Record<string, unknown>
      : document
    for (const field of [auth['accessToken'], auth['refreshToken']]) {
      if (isEncryptedFieldWrapper(field)) return encryptedFieldKeyId(field)
    }
  } catch {
    // The caller already established that this is encrypted JSON; a malformed
    // envelope simply has no usable key id and must not trigger a key refresh.
  }
  return undefined
}

/**
 * Rank two candidate files for the same account.
 *
 * The live `workbuddy-desktop.info` always wins: it is the app's current
 * sign-in, and the upstream revokes the tokens in the timestamped backups
 * even though their stored `expiresAt` is still in the future (observed on a
 * real machine — every backup claimed a 2027 expiry while only the live
 * file's token was accepted). Expiry is therefore only a tie-breaker among
 * backups, never the primary ordering.
 */
function fileRank(path: string): number {
  return isLiveDesktopAuthFileName(authFileName(path)) ? 0 : 1
}

/**
 * Whether `candidate` is a better pick than `incumbent` for the same account.
 *
 * Ordering, strongest signal first:
 *
 * 1. the live `workbuddy-desktop.info` (the app's current sign-in);
 * 2. the most recent `lastRefreshAtMs` — the upstream's own issuance time;
 * 3. `expiresAtMs`, only as a fallback for documents that omit the field.
 *
 * Step 2 is what makes this correct. `expiresAt` describes how long the token
 * was VALID FOR at issue time, not whether it is still accepted: a revoked
 * backup keeps a far-future `expiresAt` (2027 in the observed case) and would
 * otherwise outrank the working live credential, which is exactly how a
 * signed-in account turned into an upstream HTML 401.
 */
function isFresher(
  candidate: WorkBuddyCredential,
  incumbent: WorkBuddyCredential,
): boolean {
  const rankDiff = fileRank(candidate.filePath) - fileRank(incumbent.filePath)
  if (rankDiff !== 0) return rankDiff < 0
  const candidateRefresh = candidate.lastRefreshAtMs
  const incumbentRefresh = incumbent.lastRefreshAtMs
  if (candidateRefresh !== undefined && incumbentRefresh !== undefined) {
    if (candidateRefresh !== incumbentRefresh) return candidateRefresh > incumbentRefresh
  } else if (candidateRefresh !== undefined) {
    // A file that records its issuance time outranks one that does not; the
    // field is always present in desktop documents, so this only decides
    // against synthetic or truncated input.
    return true
  } else if (incumbentRefresh !== undefined) {
    return false
  }
  return candidate.expiresAtMs > incumbent.expiresAtMs
}

/**
 * Filename of a path regardless of the host separator: Windows paths use `\`
 * and this helper must keep working when a Windows path is compared on a
 * POSIX host (e.g. tests injecting a Windows-style auth dir).
 */
export function authFileName(path: string): string {
  const separator = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return separator === -1 ? path : path.slice(separator + 1)
}

/**
 * The exact shape of an account id — sha256 hex sliced to 24 characters, which
 * is what {@link workbuddyAccountId} emits and therefore the only string a
 * vault file name can legitimately have.
 *
 * An id becomes a path segment, so this is also the traversal guard: an
 * attacker-supplied `../..` is rejected before it can address anything outside
 * the vault directory. Exported so the HTTP route can reject a bad id with a
 * 400 instead of a thrown error.
 */
export const VAULT_ACCOUNT_ID_RE = /^[0-9a-f]{24}$/

/** Whether a string is a well-formed account id. */
export function isVaultAccountId(value: unknown): value is string {
  return typeof value === 'string' && VAULT_ACCOUNT_ID_RE.test(value)
}

/**
 * Stable account id. `uin` is the billing identity the upstream keys on and
 * survives across re-login; `uid` is the fallback for documents without one.
 */
export function workbuddyAccountId(
  credential: Pick<WorkBuddyCredential, 'uin' | 'uid' | 'nickname'>,
): string {
  const stable = credential.uin ?? credential.uid ?? credential.nickname ?? 'unknown'
  return createHash('sha256').update(`workbuddy\0${stable}`).digest('hex').slice(0, 24)
}

/**
 * Parse the plugin-owned copy; other versions and shapes are rejected.
 *
 * Pre-vault copies serialized the RUNTIME credential verbatim, whose expiry
 * field is `expiresAtMs` (ms) rather than the desktop document's
 * `expiresAt` (s) that `parseWorkBuddyAuth` reads — the round trip used to
 * lose the expiry and force a refresh after every restart. The runtime field
 * is read back here as the fallback.
 */
function parseOwnDocument(text: string, filePath: string): WorkBuddyCredential | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const document = parsed as Record<string, unknown>
  if (document['version'] !== OWN_FORMAT_VERSION) return undefined
  if (typeof document['credential'] !== 'object' || document['credential'] === null) return undefined
  const credential = parseWorkBuddyAuth(JSON.stringify({ auth: document['credential'] }), filePath)
  if (credential === undefined) return undefined
  const runtime = document['credential'] as Record<string, unknown>
  const legacyExpiry = typeof runtime['expiresAtMs'] === 'number' ? expiryToMs(runtime['expiresAtMs']) : 0
  return {
    ...credential,
    ...credential.expiresAtMs === 0 && legacyExpiry > 0 ? { expiresAtMs: legacyExpiry } : {},
    source: 'dsh',
    owner: 'plugin',
  }
}

/** Whether a filesystem error reports an absent path. */
function isENOENT(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT'
}

/**
 * Whether a freshly scanned credential should REPLACE a vault entry of the
 * same account.
 *
 * Explicit `plugin` and `import` sessions are authoritative: this function
 * refuses to replace them at all. For the remaining cache entries (desktop and
 * unknown legacy records), two clocks decide, compared like against like:
 *
 * - The scan's clock is the DESKTOP document's `lastRefreshTime` (the
 *   upstream's own issuance time) — and the live file ranks above every
 *   backup regardless of time, per {@link fileRank}.
 * - The vault entry's clock is `refreshedAtMs`, the local write time of the
 *   plugin refresh (or OAuth login) that produced it. A wall clock is not
 *   comparable to an issuance time, so the two are NOT mixed: the entry is
 *   replaced only when the scan's read is the live sign-in AND either the
 *   entry predates the scan read's issuance, or the entry was written before
 *   the plugin refreshed into it — approximated by requiring the live file's
 *   issuance to be NEWER than the entry's write time.
 *
 * The rule's purpose is breaking the refresh loop: without it, a scan keeps
 * reinstating the (older, soon-to-expire) desktop token over the refreshed
 * vault copy, so every restart re-refreshes every account. With it, the
 * desktop token wins only while it is genuinely newer than what the plugin
 * last wrote — after that the refreshed copy is the operative credential,
 * exactly like the pre-vault per-region copies behaved.
 */
function shouldReplaceVaultEntry(
  candidate: WorkBuddyCredential,
  incumbent: VaultEntry,
): boolean {
  // Explicit plugin/import sessions are not a cache of the desktop file. A
  // newer desktop token must not overwrite them: doing so would change the
  // session owner and put the plugin's refresh token back on the shared path.
  const incumbentOwner = credentialOwnerOf(incumbent.credential)
  if (isAuthoritativeVaultOwner(incumbentOwner)) return false
  if (fileRank(candidate.filePath) !== 0) return false
  // A desktop-owned vault entry is only a cache of the desktop file. When the
  // live file is available, refresh the cache from that source and keep the
  // desktop session read-only.
  if (incumbentOwner === 'desktop') return true
  const writeMs = incumbent.refreshedAtMs
  if (writeMs === undefined) return true
  const issuanceMs = candidate.lastRefreshAtMs
  if (issuanceMs === undefined) return candidate.expiresAtMs > incumbent.credential.expiresAtMs
  return issuanceMs > writeMs
}

/**
 * Read every vault entry for one region directory.
 *
 * The map is keyed by account id, which the FILE NAME already carries: the
 * id inside the document is checked against it and a mismatched file is
 * skipped — a file copied between accounts (or a half-written rename) must
 * not silently answer for the wrong account.
 */
async function readVaultEntries(dir: string): Promise<Map<string, VaultEntry>> {
  const entries = new Map<string, VaultEntry>()
  let names: string[]
  try {
    names = await readdir(dir)
  } catch (error: unknown) {
    // Absent vault = empty vault, not an error; anything else propagates so
    // the caller can skip its write pass too.
    if (isENOENT(error)) return entries
    throw error
  }
  for (const name of names) {
    // Credential files only: `.dismissed.json` and `.tmp` siblings live in this
    // directory too, and parsing them here would either add a bogus entry or
    // (the real defect) surface as an unreadable credential to the user. See
    // {@link isVaultCredentialFileName}.
    if (!isVaultCredentialFileName(name)) continue
    const path = join(dir, name)
    try {
      const parsed = parseVaultDocumentWithWriteTime(await readFile(path, 'utf8'), path)
      if (parsed === undefined) continue
      const id = name.slice(0, -'.json'.length)
      if (workbuddyAccountId(parsed.credential) !== id) continue
      entries.set(id, parsed)
    } catch {
      // absent or unreadable between readdir and open — skip, don't fail
    }
  }
  return entries
}

/**
 * One vault entry as read from disk: the credential plus the two bookkeeping
 * fields the merge rules read alongside it.
 */
interface VaultEntry {
  credential: WorkBuddyCredential
  /** Local write time of the file; compared against a desktop issuance time. */
  refreshedAtMs?: number
  /** Desktop file this entry was refreshed FROM; see {@link VaultDocument}. */
  refreshedFrom?: string
}

/**
 * Write one vault entry atomically under the file lock.
 *
 * The directory is hardened BEFORE the file is created (issue #183). Order
 * matters: `writeFileAtomic` commits by creating a temp inode and renaming it
 * over the target, so an ACL applied to the file afterwards would leave the
 * pre-rename window open, and a crash between the two would leave a plaintext
 * token in a file nobody hardened. Hardening the directory first means the
 * replacement inode inherits the restricted ACEs at creation.
 *
 * The hardening is best-effort on purpose: it is defence in depth, and refusing
 * to persist a credential because an ACL call failed would turn it into an
 * outage. `doctor` reports the outcome so a machine where it failed is visible.
 * On POSIX this call is a no-op, and `mode` below carries the same intent.
 *
 * WHICH directory gets hardened is decided by {@link vaultRootToHarden}, not by
 * a bare `dirname(dir)` — see the issue #208 note there.
 */
async function writeVaultEntry(
  dir: string,
  accountId: string,
  credential: WorkBuddyCredential,
  refreshedFrom?: string,
  guard?: (existing: VaultEntry | undefined) => boolean,
): Promise<boolean> {
  const path = join(dir, `${accountId}.json`)
  await protectCredentialDirectory(vaultRootToHarden(dir))
  let wrote = false
  await withFileLock(path, async () => {
    if (guard !== undefined) {
      let existing: VaultEntry | undefined
      try {
        existing = parseVaultDocumentWithWriteTime(await readFile(path, 'utf8'), path)
      } catch (error: unknown) {
        // An unreadable entry must not be overwritten by a background scan.
        if (!isENOENT(error)) return
      }
      if (!guard(existing)) return
    }
    await writeFileAtomic(path, `${JSON.stringify(vaultDocument(credential, accountId, refreshedFrom), null, 2)}\n`, {
      mode: 0o600,
      dirMode: 0o700,
    })
    wrote = true
  })
  return wrote
}

/**
 * The directory {@link writeVaultEntry} hardens: the vault ROOT, not this
 * entry's own directory (issue #183), and never the Harness home (issue #208).
 *
 * WHY THE ROOT. `Everyone: FullControl` is inherited from `~/.dsh` onto
 * `…/workbuddy-vault`; hardening only `<vault>/<region>` would leave the root
 * writable, so any local process could replace the region directory itself and
 * defeat the restriction inside it. Hardening the root propagates down the
 * whole tree in one `icacls` call (measured on a real host: one call on the
 * root left the root, both region directories AND the files inside with exactly
 * the three intended ACEs).
 *
 * WHY NOT ALWAYS `dirname(dir)` — THE ISSUE #208 DEFECT. That shape assumes
 * `dir` is `<vault>/<region>`. It is not for the UNREGIONED store, whose vault
 * directory IS `<DSH home>/workbuddy-vault`; `dirname` then yields `<DSH home>`
 * itself, and `/inheritance:r` there strips the ACEs every other directory
 * under the home inherits. A reporter hit exactly that: `<DSH home>/attachments`
 * became unreadable (EPERM on `scandir`) and every image send failed with the
 * host's unrelated `prompt rejected (session/agent-busy)`. `doctor` reaches
 * this path because it builds an unregioned store.
 *
 * So the parent is used only when it is genuinely a vault root — i.e. NOT the
 * Harness home. When `dir` already IS the vault root, `dir` is the right
 * target. `src/windows-acl.ts` independently refuses the home and its
 * ancestors, which covers an injected `vaultDir` and any future call site that
 * computes this one level too high; this function is what keeps the CORRECT
 * call from relying on that backstop.
 */
function vaultRootToHarden(dir: string): string {
  const parent = dirname(dir)
  // Compared with `resolve` on both sides so a trailing separator or a relative
  // `DSH_HOME` cannot slip past the equality check.
  return resolve(parent) === resolve(resolveDshHome()) ? dir : parent
}

/**
 * One candidate file's probe result: the credential it yielded, or the reason
 * it yielded none.
 *
 * `encrypted` is deliberately its own reason rather than folding into
 * `invalid`. A document whose token fields are encrypted is *unreadable without
 * the desktop app*, not malformed — reporting it as invalid would send a
 * correctly signed-in user off to sign in again, which cannot possibly help.
 */
type AuthFileProbe =
  | { credential: WorkBuddyCredential }
  | { failure: Omit<WorkBuddyCandidateFailure, 'path' | 'source'> }

/**
 * Probe one auth file, reporting WHY it yielded no credential.
 *
 * The desktop app encrypts its token fields on Windows builds. The plain read
 * is tried first and the app is only asked for its at-rest key when the
 * document actually carries encrypted wrappers, so the common case costs no
 * child process. `resolveAtRestKey` is injectable so the encrypted path is
 * testable without a real desktop install.
 */
/**
 * Node's fs error messages repeat the path on newer runtimes (Node 26 emits
 * `EISDIR: illegal operation on a directory, open '<path>'`). Diagnostics
 * already print the path on its own line, so strip the redundant `, open
 * '<path>'` clause and any remaining occurrence before showing the message.
 * The error code and its actual reason (EISDIR / EACCES / …) are preserved.
 */
function readErrorMessageWithoutPath(error: unknown, path: string): string {
  const raw = error instanceof Error ? error.message : String(error)
  if (path === '') return raw
  const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return raw
    .replace(new RegExp(`,\\s*open\\s*(['"]?)${escaped}\\1`, 'gi'), '')
    .split(path).join('')
    .replace(/\s{2,}/g, ' ')
    .replace(/[,\s]+$/u, '')
    .trim()
}

async function probeAuthFile(
  path: string,
  resolveAtRestKey: () => Promise<Buffer | undefined>,
): Promise<AuthFileProbe> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error: unknown) {
    const missing = isENOENT(error)
    return {
      failure: {
        reason: missing ? 'missing' : 'unreadable',
        // An ENOENT message is the path spelled out again ("ENOENT: no such
        // file or directory, open '<path>'"), and the card already prints that
        // path on its own line — carrying it here rendered the same string
        // twice in a row. A genuine read error (EACCES, EISDIR) says something
        // the reason alone does not, so only that one is kept — WITHOUT echoing
        // the path, which Node 26 started including for EISDIR/EACCES too.
        ...missing ? {} : { message: readErrorMessageWithoutPath(error, path) },
      },
    }
  }
  const plain = parseWorkBuddyAuth(text, path)
  if (plain !== undefined) return { credential: plain }
  // Not plain-readable. Distinguish "the app encrypted this and we could not
  // open it" from "this document is simply not a credential": only the former
  // deserves the encrypted-specific advice.
  const encrypted = hasEncryptedCredentialFields(text)
  if (!encrypted) {
    return isParseableJson(text)
      ? { failure: { reason: 'invalid', message: 'no access token in the document' } }
      : { failure: { reason: 'invalid', message: 'the file is not valid JSON' } }
  }
  let key: Buffer | undefined
  try {
    key = await resolveAtRestKey()
  } catch (error: unknown) {
    // The app did not hand over its key (not installed, older or newer build).
    return {
      failure: {
        reason: 'encrypted',
        message: error instanceof Error ? error.message : String(error),
      },
    }
  }
  if (key === undefined) {
    return {
      failure: {
        reason: 'encrypted',
        message: `the credential fields are encrypted and no key was available; the WorkBuddy desktop app must be present (or set ${WORKBUDDY_APP_EXECUTABLE_ENV})`,
      },
    }
  }
  const decrypted = parseWorkBuddyAuth(text, path, key)
  const envelopeKeyId = encryptedCredentialKeyId(text)
  if (decrypted === undefined && envelopeKeyId !== undefined && envelopeKeyId !== deriveAtRestKeyId(key)) {
    // The desktop app rotated its build-time key (usually during an upgrade).
    // The old process-lifetime cache would otherwise make every later scan
    // skip this file and fall back to the vault's stale token (#472). Retry
    // once with a fresh key; a same-key corrupt envelope must not pay this
    // subprocess cost on every scan (#77).
    clearAtRestKeyCache()
    let freshKey: Buffer | undefined
    try { freshKey = await resolveAtRestKey() } catch { freshKey = undefined }
    if (freshKey !== undefined && !freshKey.equals(key)) {
      const retried = parseWorkBuddyAuth(text, path, freshKey)
      if (retried !== undefined) return { credential: retried }
    }
  }
  // A key WAS obtained and the document still did not yield a token: the
  // envelope is malformed, the key belongs to another build, or the auth tag
  // failed. That is a genuine format problem, not a missing app.
  return decrypted === undefined
    ? { failure: { reason: 'invalid', message: 'the encrypted credential fields could not be opened with the desktop app\'s key' } }
    : { credential: decrypted }
}

/** Whether text parses as JSON at all; distinguishes "wrong shape" from "not JSON". */
function isParseableJson(text: string): boolean {
  try {
    JSON.parse(text)
    return true
  } catch {
    return false
  }
}

/**
 * Read one auth file, tolerating absence and unparsable content. Kept as the
 * credential-only view for callers that do not need the failure reason.
 */
async function readAuthFile(
  path: string,
  resolveAtRestKey: () => Promise<Buffer | undefined>,
): Promise<WorkBuddyCredential | undefined> {
  const probe = await probeAuthFile(path, resolveAtRestKey)
  return 'credential' in probe ? probe.credential : undefined
}

/**
 * Read-only credential store with demand-driven refresh and multi-account
 * discovery.
 *
 * Refresh policy: with {@link WorkBuddyStoreOptions.earlyRefreshEnabled} on,
 * refresh when the access token is inside the margin (or already expired).
 * With it off, only refresh an already-expired token when it is needed on
 * demand; a still-valid token inside the margin is used unchanged. Keep the
 * refreshed credential in the plugin-owned copy, and never write the desktop
 * app's files. A failed refresh still returns a not-yet-expired token so an
 * unreachable refresh endpoint does not take down a working session.
 * Only `plugin` owners are eligible for renewal. Desktop, imported, and
 * unclassified legacy credentials are read-only and throw a
 * {@link WorkBuddyReadOnlyCredentialError} once actually expired.
 */
export class WorkBuddyCredentialStore {
  private readonly refresh: WorkBuddyStoreOptions['refresh']
  private readonly onRefreshAudit: WorkBuddyStoreOptions['onRefreshAudit']
  private readonly refreshMarginMs: number
  private readonly earlyRefreshEnabled: () => boolean
  private readonly region: WorkBuddyRegion | undefined
  private readonly ownPathExplicit: string | undefined
  private readonly legacyOwnPath: string
  private readonly legacyOwnPathExplicit: string | undefined
  private readonly vaultDirExplicit: string | undefined
  /** The vault directory, resolved ONCE at construction. */
  private readonly vaultDirResolved: string
  private readonly authDirs: readonly string[] | undefined
  private readonly resolveAtRestKey: () => Promise<Buffer | undefined>
  private desktopPathOverride: string | undefined
  private accountId: string | undefined
  private readonly refreshByCredential = new Map<string, Promise<WorkBuddyCredential>>()
  /**
   * In-flight/completed scan for the CURRENT `readAll` generation.
   *
   * One page open calls `readAll` six times: the usage route asks for the
   * account list, the sign-in state and the resolved credential, then the
   * per-account credits panel asks once PER ACCOUNT (`credentialFor`), and both
   * region tabs poll on the same timer. Each call re-read every auth file,
   * re-parsed it, and re-ran the vault merge — measured at 6 `readdir` + (6N+12)
   * `readFile` for N accounts, i.e. the cost grew with the account count on a
   * path whose answer cannot change within one tick.
   *
   * This is deliberately NOT a time-based cache: a TTL would make the card show
   * a stale account list after an OAuth add or an import, which is the very
   * class of bug this card keeps chasing. Instead the promise is shared while it
   * is in flight, and every WRITE clears it (see `invalidateScan`) — so a read
   * after a write always scans again, and a read during a scan joins it.
   *
   * Undefined means "no scan in flight and nothing cached".
   */
  private scanInflight: Promise<readonly WorkBuddyCredential[]> | undefined
  /**
   * When the cached scan FINISHED, epoch ms; 0 means "not finished yet".
   *
   * Deliberately the finish time, not the start time (issue #77). The window
   * used to be measured from the START, so a scan that took longer than the
   * window was already outside it the moment it landed: the very next `readAll`
   * started a fresh scan, and the sharing this cache exists for never happened.
   * On the machine in that report one scan took 1.4–2.1 s against a 1000 ms
   * window, so every one of a page open's ~6 reads re-scanned the filesystem.
   */
  private scanFinishedAtMs = 0

  /**
   * A RUNTIME account override from the pool's rotation, or undefined.
   *
   * Deliberately separate from {@link accountId}, which is the user's persisted
   * choice. Rotation decides who serves *now*; it must never rewrite what the
   * user picked, or "turn rotation off" could not restore their selection and
   * the plugin would be unable to tell the two apart afterwards. Nothing here
   * is ever written to settings.
   */
  private rotatedAccountId: string | undefined

  constructor(options: WorkBuddyStoreOptions) {
    this.refresh = options.refresh
    this.onRefreshAudit = options.onRefreshAudit
    this.refreshMarginMs = options.refreshMarginMs ?? CREDENTIAL_REFRESH_MARGIN_MS
    this.earlyRefreshEnabled = options.earlyRefreshEnabled ?? (() => true)
    this.region = options.region
    this.ownPathExplicit = options.ownPath
    this.legacyOwnPath = options.legacyOwnPath ?? legacyWorkbuddyOwnAuthPath()
    this.legacyOwnPathExplicit = options.legacyOwnPath
    this.vaultDirExplicit = options.vaultDir
    // Resolved once, at construction: the vault must not follow a later
    // $DSH_HOME change (tests swap it per test; a backgrounded scan that
    // resumes after the swap must keep writing to the store's OWN directory,
    // not the next user's).
    this.vaultDirResolved = options.vaultDir ?? (options.region !== undefined ? workbuddyVaultDir(options.region) : join(resolveDshHome(), WORKBUDDY_VAULT_DIRNAME))
    this.authDirs = options.authDirs
    this.desktopPathOverride = options.desktopPath
    this.resolveAtRestKey = options.resolveAtRestKey ?? readAtRestKey
  }

  /** Whether a credential's login domain belongs to this store's region. */
  private matchesRegion(domain: string): boolean {
    return this.region === undefined || regionOf(domain) === this.region
  }

  /**
   * The path this store refreshes into: the per-region file for a
   * region-scoped store, the legacy single file otherwise, or an explicitly
   * injected path in tests.
   */
  ownAuthPath(): string {
    if (this.ownPathExplicit !== undefined) return this.ownPathExplicit
    return this.region !== undefined ? workbuddyOwnAuthPath(this.region) : this.legacyOwnPath
  }

  /**
   * Every plugin-owned copy to read, most preferred first. A region-scoped
   * store reads the legacy single copy as its migration source (readAll's
   * region filter drops it when it carries the other region's credential); an
   * unscoped store reads everything so diagnostics see both regions.
   *
   * With an explicitly injected own path the legacy source is read ONLY when
   * it was injected too — a test that pins one file must not accidentally see
   * the real machine's legacy copy.
   */
  private ownCandidates(): string[] {
    if (this.ownPathExplicit !== undefined) {
      return this.legacyOwnPathExplicit !== undefined
        ? [this.ownPathExplicit, this.legacyOwnPathExplicit]
        : [this.ownPathExplicit]
    }
    if (this.region !== undefined) {
      return [workbuddyOwnAuthPath(this.region), this.legacyOwnPath]
    }
    return [this.legacyOwnPath, workbuddyOwnAuthPath('cn'), workbuddyOwnAuthPath('global')]
  }

  /** The vault directory this store reads and writes (fixed at construction). */
  private vaultDir(): string {
    return this.vaultDirResolved
  }

  /** Repoint the desktop file or directory; applies on the next read. */
  setDesktopPath(path: string | undefined): void {
    this.desktopPathOverride = path
    this.invalidateScan()
  }

  /**
   * Select an account by id; tokens stay outside settings.
   *
   * The empty string is the settings-level sentinel for "no explicit
   * selection" (the card's Clear action writes it), so it is normalized here
   * rather than being kept as an id that can never match an account. Every
   * caller therefore gets the documented default — follow the app's current
   * sign-in — instead of a dead selection.
   */
  selectAccount(accountId: string | undefined): void {
    this.accountId = accountId === '' ? undefined : accountId
    this.invalidateScan()
  }

  /** Selected account id, for diagnostics and route assembly. */
  selectedAccountId(): string | undefined {
    return this.accountId
  }

  /**
   * Whether the region runs a SAVED choice rather than the documented default.
   *
   * `false` means "follow the app's current sign-in", which is also what the
   * card's Clear action restores. The two states can resolve to the very same
   * account — an upgraded user whose pre-split `accountId` happens to be the
   * app's current sign-in clears the choice and sees no change at all — so the
   * card cannot infer this from the account list alone. It reports the state
   * here so clearing is observable instead of looking like a dead button.
   */
  hasExplicitSelection(): boolean {
    return this.accountId !== undefined
  }

  /** The auth-file path candidates, in probe order. */
  private resolveDesktopCandidates(): string[] {
    const fromEnv = process.env[WORKBUDDY_AUTH_FILE_ENV]
    const explicit = this.desktopPathOverride
      ?? (fromEnv !== undefined && fromEnv.trim() !== '' ? fromEnv : undefined)
    if (explicit !== undefined) return [explicit]
    // THE CONFIGURED DIRECTORIES, not the platform defaults (issue #174). This
    // used to answer `defaultDesktopAuthCandidates()` unconditionally while
    // {@link candidateFiles} honoured `this.authDirs`, so the two disagreed
    // whenever the directories were overridden: the READER found the credential
    // in the configured directory while `desktopAuthPath()` / `desktopFilePresent()`
    // — what `doctor` reports as `present` and what the "set WORKBUDDY_AUTH_FILE"
    // hint is gated on — described a path the reader never touched. That is the
    // same shape the reporter saw from the filename side: a healthy credential on
    // the default path, and `present: false` beside it.
    return (this.authDirs ?? defaultDesktopAuthDirs())
      .flatMap(dir => WORKBUDDY_LIVE_FILENAMES.map(name => join(dir, name)))
  }

  /** The resolved desktop auth-file path, for diagnostics. */
  desktopAuthPath(): string | undefined {
    return this.resolveDesktopCandidates()[0]
  }

  /**
   * Every auth file to scan: the live file plus the timestamped backups
   * WorkBuddy leaves beside it.
   *
   * An explicitly configured path pins the *directory*: its siblings are
   * still scanned, because a user who points the plugin at their auth file
   * expects account switching to work the same way it does on the default
   * path. Only the file ordering changes.
   *
   * A corrupt or signed-out file must never hide the others, so each read is
   * independent and failures are skipped rather than propagated.
   */
  private async candidateFiles(): Promise<string[]> {
    const explicitPath = this.desktopPathOverride
      ?? ((process.env[WORKBUDDY_AUTH_FILE_ENV] ?? '').trim() !== ''
        ? (process.env[WORKBUDDY_AUTH_FILE_ENV] as string)
        : undefined)

    const files: string[] = []
    if (explicitPath !== undefined) {
      files.push(explicitPath)
      for (const backup of await this.backupsBeside(explicitPath)) files.push(backup)
      return files
    }

    const dirs = this.authDirs ?? defaultDesktopAuthDirs()
    const seen = new Set<string>()
    for (const dir of dirs) {
      // EVERY known live basename, not just the canonical one (issue #174): the
      // 5.7.x app writes `workbuddy-desktop-ai.info`, so probing only
      // `workbuddy-desktop.info` found the backups but never the live file.
      //
      // `backupsBeside` answers "the other .info files in this directory", so
      // running it once per live name would return the OTHER live file as a
      // backup — each file would then be scanned twice, and the second read
      // would overwrite the first's rank. The set collapses that, and the live
      // names are pushed first so their rank is decided by `fileRank`, not by
      // which branch happened to reach them.
      for (const name of WORKBUDDY_LIVE_FILENAMES) {
        const live = join(dir, name)
        if (!seen.has(live)) { seen.add(live); files.push(live) }
      }
      for (const name of WORKBUDDY_LIVE_FILENAMES) {
        for (const backup of await this.backupsBeside(join(dir, name))) {
          if (seen.has(backup)) continue
          seen.add(backup)
          files.push(backup)
        }
      }
    }
    return files
  }

  /** Timestamped siblings of one auth file, newest first by filename. */
  private async backupsBeside(path: string): Promise<string[]> {
    const dir = dirname(path)
    const base = path.slice(dir.length + 1)
    try {
      const entries = await readdir(dir)
      return entries
        .filter(name => name !== base && name.endsWith('.info'))
        .sort()
        .reverse()
        .map(name => join(dir, name))
    } catch {
      // Directory absent or unreadable: the live file alone is still probed.
      return []
    }
  }

  /**
   * Read every local credential, deduplicated by account id. Files are
   * probed newest-first, so the first entry for an account is its freshest.
   *
   * A region-scoped store sees only its own region's credentials: the other
   * region's accounts are invisible to selection, refresh, and status alike,
   * which is what keeps the two regions' providers from cross-billing.
   */
  /**
   * The account list, sharing one scan across concurrent and repeated reads.
   *
   * See {@link scanInflight}: the whole performance fix lives in these lines.
   * Every caller keeps its OWN semantics (`current`, `accounts`, `status`,
   * `selectionLost`), because this returns the same array they used to build
   * themselves — only the filesystem work is shared.
   *
   * The window runs from the FINISH time ({@link scanFinishedAtMs}), so a scan
   * slower than the window still serves the reads that follow it. A scan in
   * flight is always joined, however long it has been running.
   *
   * A failed scan is NOT cached: the rejection clears the slot so the next read
   * retries, rather than pinning every later caller to one transient failure.
   */
  private async readAll(): Promise<readonly WorkBuddyCredential[]> {
    if (this.scanInflight !== undefined) {
      // In flight: join it. Finished: share it only inside the window, counted
      // from when it FINISHED — see {@link scanFinishedAtMs}.
      if (this.scanFinishedAtMs === 0 || Date.now() - this.scanFinishedAtMs < SCAN_SHARE_WINDOW_MS) {
        return this.scanInflight
      }
    }
    this.scanFinishedAtMs = 0
    const scan = this.scanAll().then((credentials) => {
      this.scanFinishedAtMs = Date.now()
      return credentials
    }, (error: unknown) => {
      // A failed scan is not cached: the next read retries instead of every
      // later caller inheriting one transient failure.
      if (this.scanInflight === scan) this.scanInflight = undefined
      this.scanFinishedAtMs = 0
      throw error
    })
    this.scanInflight = scan
    return scan
  }

  /** Drop the shared scan so the next read re-reads the filesystem. */
  private invalidateScan(): void {
    this.scanInflight = undefined
    this.scanFinishedAtMs = 0
  }

  /** The one real scan: read every candidate file, then merge the vault. */
  private async scanAll(): Promise<readonly WorkBuddyCredential[]> {
    const files = await this.candidateFiles()
    // Dismissed accounts are filtered at BOTH ends of the merge. Here, before
    // the desktop scan joins the map: without this the account is rebuilt into
    // the vault by `syncVault` on every scan, so a removal never sticks (the
    // reported "cannot delete a desktop-scanned account").
    const dismissed = await readDismissed(this.vaultDir())
    const byId = new Map<string, WorkBuddyCredential>()
    const rejectedById = new Map<string, WorkBuddyCredential>()
    for (const file of files) {
      const raw = await readAuthFile(file, this.resolveAtRestKey)
      if (raw === undefined || !this.matchesRegion(raw.domain)) continue
      // Every credential read from the desktop auth directory belongs to the
      // desktop session, whatever its on-disk shape (plaintext or envelope).
      const credential: WorkBuddyCredential = { ...raw, owner: 'desktop' }
      const id = workbuddyAccountId(credential)
      if (dismissed.has(id)) continue
      if (this.isEdgeRejected(credential)) {
        // Keep it only as a last resort: the vault may hold a working credential
        // for this same account, and a live file must not permanently shadow it.
        rejectedById.set(id, credential)
        continue
      }
      const existing = byId.get(id)
      if (existing === undefined) {
        byId.set(id, credential)
        continue
      }
      // The live file outranks backups; between two backups the freshest
      // issuance time wins (see {@link isFresher}).
      //
      // Display names are carried forward from whichever copy is discarded: the
      // app does not always re-write `displayName` / `enterpriseUserName`, and
      // dropping them here would silently fall back to the login alias — the
      // exact symptom issue #124 reports, returning on its own.
      if (isFresher(credential, existing)) byId.set(id, mergeCredentialDisplayNames(existing, credential))
      else byId.set(id, mergeCredentialDisplayNames(credential, existing))
    }
    for (const own of await this.readOwns()) {
      if (!this.matchesRegion(own.domain)) continue
      const id = workbuddyAccountId(own)
      if (dismissed.has(id)) continue
      const existing = byId.get(id)
      // The plugin's refreshed copy carries no `lastRefreshTime` of its own, so
      // it cannot be ranked by issuance time. It supersedes a desktop file only
      // when it actually lives longer — and never displaces the live sign-in,
      // which the app keeps up to date and which the upstream always accepts.
      if (existing === undefined) {
        byId.set(id, own)
      } else if (fileRank(existing.filePath) !== 0 && own.expiresAtMs > existing.expiresAtMs) {
        byId.set(id, own)
      }
    }
    // The unified vault: scanned sign-ins are merged INTO it (incremental,
    // deduplicated, write-only-on-change), and its entries join the readable
    // set — that is how an OAuth-added account (which no desktop scan will
    // ever re-find) stays selectable across restarts.
    await this.syncVault(byId, dismissed)
    // No vault/alternate credential was found for a demoted file. Restore it so
    // a genuinely single dead credential still reports the useful edge 401,
    // instead of making the account vanish from the card.
    for (const [id, credential] of rejectedById) {
      if (!byId.has(id)) byId.set(id, credential)
    }
    // FROZEN because this exact array is now handed to several callers (see
    // {@link scanInflight}). They all treat it as read-only today — find, some,
    // map — but a future `sort()` or `splice()` on it would silently reorder
    // every other reader's view for the rest of the window. Freezing turns that
    // into an immediate TypeError instead of a wrong account list.
    return Object.freeze([...byId.values()])
  }

  /**
   * Merge the scan's credentials into the vault and read the vault back.
   *
   * Incremental by contract: a scan that finds nothing new writes nothing.
   * Per account, the vault entry is written only when the scan's read is
   * fresher by {@link isFresherVaultEntry} — so a steady-state scan is
   * mtime-stable and every sync is O(accounts) reads with at most one write
   * per CHANGED account.
   */
  private async syncVault(scan: Map<string, WorkBuddyCredential>, dismissed: ReadonlySet<string>): Promise<void> {
    const dir = this.vaultDir()
    let entries: Map<string, VaultEntry>
    try {
      entries = await readVaultEntries(dir)
    } catch {
      // An unreadable vault must not take account discovery down: the scan's
      // own results are still valid. Writing is skipped this round, so a
      // broken directory cannot be made worse by this call.
      return
    }
    let dirReady = false
    const rejectedVaultEntries = new Map<string, WorkBuddyCredential>()
    for (const [id, credential] of scan) {
      // The write-back half of the same filter: this loop is what recreated a
      // deleted desktop account, so a dismissal must stop it here too.
      if (dismissed.has(id)) continue
      const incumbent = entries.get(id)
      if (incumbent !== undefined && !shouldReplaceVaultEntry(credential, incumbent)) continue
      if (!dirReady) {
        try {
          await mkdir(dir, { recursive: true })
          dirReady = true
        } catch {
          // No writable vault: discovery still returns the scan's accounts.
          return
        }
      }
      const wrote = await this.writeVaultCredential(
        dir,
        id,
        credential,
        undefined,
        incumbent === undefined || incumbent.credential.accessToken !== credential.accessToken,
        existing => existing === undefined || shouldReplaceVaultEntry(credential, existing),
      )
      if (!wrote) continue
      entries.set(id, { credential: { ...credential, source: 'dsh' }, refreshedAtMs: Date.now() })
    }
    for (const [id, entry] of entries) {
      if (!this.matchesRegion(entry.credential.domain)) continue
      const existing = scan.get(id)
      // A dismissed account must not re-enter through the vault loop either:
      // its vault file is gone, but a stale entry can outlive the delete when
      // the write and the delete interleave.
      if (dismissed.has(id)) continue
      if (this.isEdgeRejected(entry.credential)) {
        // A demoted vault-only account used to vanish completely: unlike a
        // desktop candidate, it had no last-resort fallback after this skip.
        // Keep it visible unless the scan already found a working alternative.
        rejectedVaultEntries.set(id, entry.credential)
        continue
      }
      // A vault entry the scan did not re-find is exactly the OAuth case (no
      // desktop file backs it), so it joins unconditionally.
      //
      // Explicit plugin/import sessions are authoritative and win before any
      // freshness comparison. For other vault entries the live desktop sign-in
      // keeps priority per {@link fileRank}, with one exception — the entry
      // records, in `refreshedFrom`, that the plugin itself refreshed THAT
      // file. The plugin's token was issued in answer to it and is strictly
      // newer than the copy the app last wrote, so serving the app's older
      // token here would resurrect it on every restart and refresh again each
      // time.
      //
      // ISSUE #316 (2026-11-27): a NON-live desktop file is a timestamped
      // BACKUP, and the upstream has revoked those tokens even though their
      // stored `expiresAt` still advertises a far-future date (2027 on the
      // reported machine). Comparing expiry here made a dead 2027 snapshot beat
      // a working vault copy — the account then got an HTML 401 until the
      // snapshots were moved away. A backup's `expiresAt` is therefore not a
      // trustworthy ordering signal against a vault entry: the vault is the
      // plugin's own validated/refreshable copy, so it wins over ANY non-live
      // desktop file regardless of advertised expiry. Live sign-ins are still
      // untouched (the `fileRank !== 0` guard), so the normal "app is signed in
      // and current" path keeps its priority.
      if (existing === undefined) {
        scan.set(id, entry.credential)
      } else if (isAuthoritativeVaultOwner(credentialOwnerOf(entry.credential))) {
        // A plugin OAuth or imported session is authoritative for this account:
        // never let a desktop scan (live or backup) take it over, even when the
        // desktop file claims a newer issuance time. That takeover is what
        // re-enabled the shared refresh-token path in #439.
        scan.set(id, entry.credential)
      } else if (credentialOwnerOf(entry.credential) === 'desktop' && fileRank(existing.filePath) === 0) {
        // A desktop cache must never override the live desktop file. The live
        // file remains the source of truth and is read-only in this plugin.
        scan.set(id, existing)
      } else if (entry.refreshedFrom !== undefined && entry.refreshedFrom === authFileName(existing.filePath)) {
        scan.set(id, entry.credential)
      } else if (entry.credential.lastRefreshAtMs !== undefined
        && existing.lastRefreshAtMs !== undefined
        && entry.credential.lastRefreshAtMs > existing.lastRefreshAtMs) {
        // The live basename still outranks desktop backups, but it is not a
        // promise that the file's CONTENTS are newer than a fresh OAuth login.
        // When both sides carry the upstream issuance time, the newer vault
        // credential must win; otherwise a stale live file can shadow it until
        // the first edge 401 (#429).
        scan.set(id, entry.credential)
      } else if (fileRank(existing.filePath) !== 0) {
        // The scan found only a backup; the vault's validated copy wins.
        scan.set(id, entry.credential)
      }
    }
    for (const [id, credential] of rejectedVaultEntries) {
      if (!scan.has(id)) scan.set(id, credential)
    }
  }

  /**
   * Default when no account is explicitly selected: the live sign-in, else the
   * freshest credential. Following the app's current sign-in is the documented
   * default behaviour; the backups exist so the user can switch explicitly.
   * This is NOT credit-seeking — it never reorders accounts to find one with
   * remaining credit.
   */
  private preferred(credentials: readonly WorkBuddyCredential[]): WorkBuddyCredential | undefined {
    if (credentials.length === 0) return undefined
    // An expired read-only credential cannot be refreshed, so it must not win
    // the default-selection race over a still-usable credential in the same
    // region. If every candidate is expired, keep the old freshest-first
    // fallback so resolve() still surfaces the read-only error.
    const usable = credentials.filter(credential =>
      readOnlyOwnerOf(credential) === undefined || !isCredentialExpired(credential))
    const candidates = usable.length > 0 ? usable : credentials
    return candidates.reduce((best, credential) => isFresher(credential, best) ? credential : best)
  }

  /**
   * Token-free account list for the plugin card.
   *
   * `selected` answers one question only: which row is the account the plugin
   * is actually going to use? That is exactly what {@link current} decides, so
   * the two must never disagree — the card renders this list while the shim
   * bills through `current()`, and a row marked "selected" that `current()`
   * refuses to use is what made the dropdown look healthy while every request
   * failed with 401.
   *
   * THE POOL'S RUNTIME OVERRIDE IS PART OF `current()`, SO IT IS PART OF THIS.
   * `current()` consults `rotatedAccountId` FIRST; this method used to ignore it
   * and answer from `accountId` alone. With the pool on, the two therefore
   * disagreed on every rotation: the shim billed account B while the card marked
   * account A — the reporter's screenshot showed 「当前选用」 on a rate-limited
   * account while the pill's total belonged to the one actually serving. Worse,
   * the usage document takes its `credential` from `current()` and its
   * `account.accountId` from this list, so one document could name two accounts.
   *
   * So an explicit selection that matches NO local account marks nothing as
   * selected (no silent fallback to a different account — see {@link current}).
   * The implicit default is marked only when nothing was explicitly chosen.
   * A live rotation marker wins over both, mirroring `current()`'s precedence,
   * and only while it still names a local account — `current()` falls through in
   * that case, and so does this.
   */
  async accounts(): Promise<WorkBuddyAccountChoice[]> {
    const credentials = await this.readAll()
    if (credentials.length === 0) return []
    const hasExplicitSelection = this.accountId !== undefined
    const selectedExists = hasExplicitSelection
      && credentials.some(credential => workbuddyAccountId(credential) === this.accountId)
    const defaultSelected = this.preferred(credentials)
    // The SAME precedence `current()` uses, resolved to an id once. Mirroring it
    // here (rather than calling `current()`) keeps this list a single read of
    // the credential directory; the fall-through rules are identical: a rotated
    // id that names no local account is ignored, and an explicit choice that
    // matches nothing marks nothing.
    const rotatedId = this.rotatedAccountId !== undefined
      && credentials.some(credential => workbuddyAccountId(credential) === this.rotatedAccountId)
      ? this.rotatedAccountId
      : undefined
    return credentials.map(credential => {
      const id = workbuddyAccountId(credential)
      return {
        id,
        // The human name, or '' when the app did not give one. Deliberately NO
        // fallback to `uin`/`uid`: those are opaque identifiers, and showing one
        // as a "name" put a bare number in front of the user where a name
        // belonged. Presentation layers render their own placeholder for ''.
        // Preferred order (issue #124): a real display name, then the
        // enterprise-side name, then the login alias. For an enterprise member
        // the ALIAS is not a person's name, and showing it made the card look
        // like it was managing somebody else's account.
        accountName: preferredAccountName(credential),
        domain: credential.domain,
        ...credential.enterpriseId === undefined || credential.enterpriseId === ''
          ? {}
          : { enterprise: true },
        source: credential.source,
        credentialOwner: credentialOwnerOf(credential),
        tokenExpiresAtMs: credential.expiresAtMs,
        ...credential.lastRefreshAtMs === undefined ? {} : { credentialIssuedAtMs: credential.lastRefreshAtMs },
        filePath: credential.filePath,
        // A live rotation is what `current()` returns, so it is what the card
        // must mark; without it the row and the billed account drifted apart on
        // every pool rotation.
        selected: rotatedId !== undefined
          ? id === rotatedId
          : selectedExists
            ? id === this.accountId
            // The default is the account in effect only while the user has not
            // chosen one; a vanished explicit choice leaves nobody in effect.
            : !hasExplicitSelection && credential === defaultSelected,
      }
    })
  }

  /**
   * Whether a persisted selection exists that matches no local account, while
   * other local sign-ins ARE available to choose from.
   *
   * The card uses this to explain the state honestly (the account is signed in,
   * but the SAVED choice is gone) instead of showing the generic "sign in
   * again" hint, which misdirects: the token is usually perfectly healthy and
   * signing in again does not repair an orphaned id. When no local sign-in is
   * available at all, that hint IS accurate and this returns false.
   */
  async selectionLost(): Promise<boolean> {
    if (this.accountId === undefined) return false
    const credentials = await this.readAll()
    if (credentials.length === 0) return false
    return !credentials.some(credential => workbuddyAccountId(credential) === this.accountId)
  }

  /**
   * Why the vault could not be read, when it could not (issue #199).
   *
   * `syncVault` deliberately swallows a failed `readVaultEntries` so account
   * discovery stays up — the right call for availability, the wrong call for
   * honesty: the user then sees the SAVED account reported as "no longer on
   * this machine" when the truth is "this process may not read the directory".
   * The issue #199 lockout (foreign owner + `/inheritance:r`) produces exactly
   * that shape: readdir EPERM while per-path readFile still works, so nothing
   * else in the diagnostics reports the directory either.
   *
   * A dedicated readdir probe rather than a field recorded during the scan:
   * the scan is shared/cached (`scanInflight`), its failure is transient by
   * design, and a probe here is one cheap readdir on a path that is already
   * failing — the error string is the fact the card needs.
   *
   * Returns the raw error message, or `undefined` when the directory reads
   * (including the absent case, which is normal before the first OAuth add).
   */
  async vaultReadError(): Promise<string | undefined> {
    try {
      await readdir(this.vaultDir())
      return undefined
    } catch (error: unknown) {
      if (isENOENT(error)) return undefined
      return error instanceof Error ? error.message : String(error)
    }
  }

  /** The saved selection without the pool's runtime override, no refresh. */
  async savedCredential(): Promise<WorkBuddyCredential | undefined> {
    return this.savedCredentialOf(await this.readAll())
  }

  private savedCredentialOf(credentials: readonly WorkBuddyCredential[]): WorkBuddyCredential | undefined {
    // A saved account can disappear when WorkBuddy replaces its login or
    // cleans up backups. Do NOT silently fall back to a different account: that
    // would bill a different account than the one the user selected. Return
    // undefined so the caller surfaces "no signed-in account" and the user can
    // re-select instead of the plugin quietly switching accounts.
    if (this.accountId === undefined) return this.preferred(credentials)
    return credentials.find(credential => workbuddyAccountId(credential) === this.accountId)
  }

  /** The freshest stored credential for the current selection, no refresh. */
  async current(): Promise<WorkBuddyCredential | undefined> {
    const credentials = await this.readAll()
    // The pool's rotation wins WHILE IT IS SET, and only while it names an
    // account that still exists locally. It is consulted FIRST because it
    // exists precisely to override the default choice at runtime — but it is
    // never allowed to silently fall back either: a rotated id whose account
    // disappeared falls through to the normal selection, since a vanished
    // account cannot be billed whatever the reason.
    if (this.rotatedAccountId !== undefined) {
      const rotated = credentials.find(
        credential => workbuddyAccountId(credential) === this.rotatedAccountId,
      )
      if (rotated !== undefined) return rotated
    }
    return this.savedCredentialOf(credentials)
  }

  /**
   * Set (or clear) the pool's RUNTIME account override.
   *
   * Never persists and never touches {@link accountId}: the user's saved choice
   * is what `clear` restores, which is the whole reason this lives in its own
   * field. Rotation is off when this is called with `undefined`.
   */
  setRotatedAccount(accountId: string | undefined): void {
    this.rotatedAccountId = accountId
  }

  /** The account the pool is currently rotating to, if any. */
  rotatedAccount(): string | undefined {
    return this.rotatedAccountId
  }

  /**
   * One account's stored credential by id, WITHOUT consulting or changing the
   * current selection.
   *
   * Exists so a recovery probe can test whether some OTHER local account is
   * still accepted upstream while a rejected one stays selected: mutating the
   * live selection to find that out would be exactly the silent account switch
   * this store refuses to perform (it would bill the wrong account mid-probe).
   */
  async credentialFor(accountId: string): Promise<WorkBuddyCredential | undefined> {
    const credentials = await this.readAll()
    return credentials.find(credential => workbuddyAccountId(credential) === accountId)
  }

  /**
   * Credential CONTENT rejected by the edge gateway during this process (#404),
   * keyed by the path it was read from. The value is the refused access token
   * (in memory only, never serialized), or `null` for the legacy path-only
   * demotion used by callers that have no credential.
   *
   * This is not a revocation verdict: it only lets another credential for the
   * SAME account (usually the vault copy) serve instead. If no alternative
   * exists the refused credential is restored to the scan so the user still
   * sees the informative 401. Binding to the token matters because the desktop
   * app and plugin refreshes rewrite the SAME path: a path-only set kept hiding
   * the replacement token, so reopening WorkBuddy could not restore service.
   */
  private readonly edgeRejectedFiles = new Map<string, string | null>()

  /** Whether this exact credential content is still under an edge refusal. */
  private isEdgeRejected(credential: Pick<WorkBuddyCredential, 'filePath' | 'accessToken'>): boolean {
    const rejected = this.edgeRejectedFiles.get(credential.filePath)
    return rejected !== undefined && (rejected === null || rejected === credential.accessToken)
  }

  /**
   * Demote one refused credential after an edge-auth 401; never revokes the
   * account. New content at the same path is not demoted, so an app sign-in or
   * a successful refresh written there is picked up by the next scan.
   */
  demoteEdgeRejectedFile(filePath: string | undefined, rejectedAccessToken?: string): void {
    if (filePath === undefined || filePath === '') return
    this.edgeRejectedFiles.set(filePath, rejectedAccessToken ?? null)
    this.invalidateScan()
  }

  /**
   * Replace one vault entry and forget the edge rejection of that exact path.
   *
   * Demotion describes the CONTENT that was refused, not the path forever. Every
   * successful writer goes through here so a new OAuth login, refresh, or scan
   * write cannot leave the replacement hidden by the previous token's rejection.
   * Callers invoke it only for a real add/refresh or a scan write approved by
   * `shouldReplaceVaultEntry`; a failed write leaves the rejection in place.
   */
  private async writeVaultCredential(
    dir: string,
    accountId: string,
    credential: WorkBuddyCredential,
    refreshedFrom?: string,
    clearRejection = true,
    guard?: (existing: VaultEntry | undefined) => boolean,
  ): Promise<boolean> {
    const path = join(dir, `${accountId}.json`)
    const wrote = await writeVaultEntry(dir, accountId, credential, refreshedFrom, guard)
    if (wrote && clearRejection) this.edgeRejectedFiles.delete(path)
    return wrote
  }

  /**
   * A credential for ONE account, usable for an upstream call: refreshed on
   * demand, WITHOUT changing the region's selection (issue #373).
   *
   * `credentialFor()` is deliberately read-only (recovery probes need to test
   * another account without touching the selected one), and `resolve()` only
   * ever refreshes the CURRENT account. Batch paths (check-in, pool probe,
   * growth redeem, credits) address arbitrary members through `credentialFor`,
   * so an EXPIRED token was sent straight upstream and refused at the edge —
   * while the local file already carried the expiry and a refresh token. This
   * seam adds "refreshed on demand" without the selection side effect: a
   * refresh writes the vault entry for THAT account, never `accounts.<region>`.
   *
   * Read-only owners (desktop/import) are never refreshed here: inside the
   * early window the still-valid token is returned unchanged, and once expired
   * this rejects with {@link WorkBuddyReadOnlyCredentialError}.
   *
   * Selected, batch and session-recovery reads share a pending refresh for
   * the same token pair. Other accounts and newer logins proceed independently.
   */
  async credentialForUse(accountId: string, reason: WorkBuddyRefreshReason = 'on-demand'): Promise<WorkBuddyCredential | undefined> {
    const credential = await this.credentialFor(accountId)
    if (credential === undefined || !this.needsRefresh(credential)) return credential
    const readOnly = readOnlyOwnerOf(credential)
    if (readOnly !== undefined) {
      if (isCredentialExpired(credential)) {
        this.auditRefresh(credential, 'blocked', reason)
        throw new WorkBuddyReadOnlyCredentialError(readOnly)
      }
      // Still usable inside the early window, but this owner is never renewed
      // by the plugin. Hand it out unchanged until it actually expires.
      return credential
    }
    return await this.renewCredentialForUse(credential, reason)
  }

  /**
   * Force a refresh for a renewable credential after the upstream rejected its
   * current token, e.g. a session-dead web-search response. Unlike
   * {@link credentialForUse}, this does not wait for the expiry margin.
   *
   * Read-only owners are rejected here before any network call, and the
   * refreshed token is persisted through the same guarded vault write as every
   * other plugin renewal.
   */
  async renewCredentialForUse(credential: WorkBuddyCredential, reason: WorkBuddyRefreshReason = 'on-demand'): Promise<WorkBuddyCredential> {
    const readOnly = readOnlyOwnerOf(credential)
    if (readOnly !== undefined) {
      this.auditRefresh(credential, 'blocked', reason)
      throw new WorkBuddyReadOnlyCredentialError(readOnly)
    }
    // A refresh rotates the pair. Key by the same identity as the guarded
    // vault write so a new login never joins the old login's request. Keep
    // only a digest in the map, and only while that request is pending.
    const key = createHash('sha256').update(JSON.stringify([
      workbuddyAccountId(credential), credential.accessToken, credential.refreshToken,
    ])).digest('hex')
    let task = this.refreshByCredential.get(key)
    if (task === undefined) {
      task = this.refreshNow(credential, reason).finally(() => {
        this.refreshByCredential.delete(key)
      })
      this.refreshByCredential.set(key, task)
    }
    return await task
  }

  /**
   * Obtain a usable credential after an upstream session-dead response, used by
   * paths such as web search that may retry once.
   *
   * Renewable owners go through the normal refresh and persistence path. A
   * desktop credential is never refreshed here: re-scan the desktop source once
   * in case the app already wrote a newer token, otherwise surface the
   * read-only error. Imported credentials cannot be refreshed by design.
   */
  async refreshAfterSessionDead(credential: WorkBuddyCredential): Promise<WorkBuddyCredential> {
    const owner = credentialOwnerOf(credential)
    if (isRenewableCredentialOwner(owner)) return await this.renewCredentialForUse(credential, 'session-dead')
    if (owner === 'desktop') {
      this.invalidateScan()
      const latest = await this.credentialFor(workbuddyAccountId(credential))
      if (latest !== undefined
        && credentialOwnerOf(latest) === 'desktop'
        && isLiveDesktopAuthFileName(authFileName(latest.filePath))
        && latest.accessToken !== credential.accessToken
        && !isCredentialExpired(latest)) {
        return latest
      }
      this.auditRefresh(credential, 'blocked', 'session-dead')
      throw new WorkBuddyReadOnlyCredentialError('desktop')
    }
    this.auditRefresh(credential, 'blocked', 'session-dead')
    throw new WorkBuddyReadOnlyCredentialError('import')
  }

  /** The credential to send upstream: {@link current}, refreshed on demand. */
  async resolve(reason: WorkBuddyRefreshReason = 'selected'): Promise<WorkBuddyCredential> {
    const credential = await this.current()
    if (credential === undefined) {
      throw await this.describeMissingCredential()
    }
    if (!this.needsRefresh(credential)) return credential
    const readOnly = readOnlyOwnerOf(credential)
    if (readOnly !== undefined) {
      if (isCredentialExpired(credential)) {
        this.auditRefresh(credential, 'blocked', reason)
        throw new WorkBuddyReadOnlyCredentialError(readOnly)
      }
      return credential
    }
    return await this.renewCredentialForUse(credential, reason)
  }

  /**
   * WHY no credential resolved, as the error to throw.
   *
   * `resolve()` seeing zero accounts has two very different causes, and the
   * generic "sign in once" message is only correct for one of them. When a
   * probe finds a credential file whose fields are encrypted and the key could
   * not be obtained, the user is signed in and re-authenticating cannot help —
   * so that case gets {@link WorkBuddyEncryptedCredentialError} instead, naming
   * the file and the environment variable that actually fixes it.
   *
   * The probe is only run on the failure path, so the healthy case pays nothing.
   * A probe that itself throws must not replace the real error, hence the
   * fallback to the generic message.
   */
  private async describeMissingCredential(): Promise<Error> {
    let failures: readonly WorkBuddyCandidateFailure[] = []
    try {
      failures = (await this.diagnose()).failures
    } catch {
      // Diagnostics are best-effort: never let them mask the sign-out error.
    }
    // `encrypted` is a DESKTOP-only reason by construction: `probeAuthFile` is
    // what assigns it, and the plugin-owned copies never go through it (they
    // are parsed as the plugin's own document shape, and a damaged one reports
    // `invalid` / `unreadable`). So no source filter is needed here — and the
    // one this replaced was unreachable, which made it read like a guard while
    // guarding nothing.
    const encrypted = failures
      .filter(failure => failure.reason === 'encrypted')
      .map(failure => failure.path)
    if (encrypted.length > 0) return new WorkBuddyEncryptedCredentialError(encrypted)

    const candidates = this.resolveDesktopCandidates()
    const desktop = candidates.length > 0 ? candidates.join(' or ') : '(no desktop path on this platform)'
    return new Error(
      `workbuddy: no signed-in WorkBuddy account found; sign in once in the WorkBuddy desktop app`
      + ` (expected ${desktop} or ${WORKBUDDY_AUTH_FILE_ENV}), or refresh an existing session`,
    )
  }

  /** Read-only sign-in summary; never refreshes and never throws. */
  async status(): Promise<WorkBuddyAuthStatus> {
    try {
      const credential = await this.current()
      if (credential === undefined) return { state: 'signed-out' }
      return {
        state: 'signed-in',
        expiresAtMs: credential.expiresAtMs,
        ...credential.refreshExpiresAtMs === undefined ? {} : { refreshExpiresAtMs: credential.refreshExpiresAtMs },
        ...credential.nickname === undefined ? {} : { nickname: credential.nickname },
        ...credential.domain === '' ? {} : { domain: credential.domain },
        source: credential.source,
      }
    } catch {
      return { state: 'signed-out' }
    }
  }

  /**
   * Persist one OAuth sign-in into the unified vault.
   *
   * The credential is written with `source: 'dsh'` (it never came from a
   * desktop file) and joins the readable set on the next scan — the vault is
   * read by `readAll()` like any other source, so no separate discovery path
   * exists. The write is idempotent per account id: re-adding an account
   * replaces its entry, which is exactly what re-issuing a login means.
   *
   * Returns the account id so the card can offer to select it right away.
   */
  async addOAuthAccount(
    credential: Omit<WorkBuddyCredential, 'source' | 'filePath'>,
    owner: 'plugin' | 'import' = 'plugin',
  ): Promise<string> {
    const id = workbuddyAccountId(credential)
    const dir = this.vaultDir()
    await mkdir(dir, { recursive: true })
    await this.writeVaultCredential(dir, id, {
      ...credential,
      // OAuth sign-in is an issuance event too. Imports already carry the
      // original issuance time and must keep it; only a fresh login without one
      // gets stamped now.
      lastRefreshAtMs: credential.lastRefreshAtMs ?? Date.now(),
      source: 'dsh',
      owner,
      filePath: join(dir, `${id}.json`),
    })
    // Adding an account clears any dismissal of it. Otherwise a user who removed
    // an account and later signed into it again would watch it stay invisible:
    // the dismissal would filter out the credential they just created, with no
    // action left that could bring it back.
    await this.forgetDismissal(dir, id)
    this.invalidateScan()
    return id
  }

  /**
   * Drop one id from the dismissal list, if present.
   *
   * Silent by design: called on the ADD paths, where a list that cannot be
   * updated must not fail the action the user asked for. The consequence is the
   * same as before the fix — the account stays hidden until the list is
   * repaired — while throwing here would report a failed sign-in that succeeded.
   */
  private async forgetDismissal(dir: string, accountId: string): Promise<void> {
    try {
      const dismissed = await readDismissed(dir)
      if (!dismissed.has(accountId)) return
      dismissed.delete(accountId)
      await writeDismissed(dir, dismissed)
    } catch {
      // See above: best-effort, never fatal.
    }
  }
  /**
   * Forget EVERY dismissal, so the next read lists the accounts again.
   *
   * Called by the manual 「re-scan」 action. Dismissal is "hide until I ask to
   * scan again", and this is that ask: the user is requesting what the machine
   * currently has, which includes accounts they hid earlier. Leaving the list
   * intact would make a removed desktop account unrecoverable from the UI — the
   * opposite of what the button promises.
   *
   * PREFERS deleting the file over writing an empty list: an absent file is the
   * normal state and keeps the vault directory free of a file that says nothing.
   * The unlink is not the only way, though, because on Windows removing a file
   * another process holds open fails with `EPERM`/`EBUSY`/`EACCES` — an antivirus
   * scanner, OneDrive, or an editor with it open, the same contention the card's
   * `isFileContentionWriteError` classifies for profile writes and the reason
   * `docs/WINDOWS.md` keeps a register. POSIX unlinks open files happily, so
   * without this the promise 「点重新检测账号即可找回」 would be false, silently,
   * on exactly the platform it matters most on.
   *
   * So the unlink falls back to OVERWRITING the list with an empty one through
   * the same locked atomic write `writeDismissed` uses. For every reader the two
   * outcomes are identical (`readDismissed` yields no ids either way), so the
   * user's ask is honoured even when the file itself cannot be removed.
   *
   * Returns whether the dismissals are now genuinely gone, VERIFIED by reading
   * the list back rather than by trusting the write: the caller renders this, so
   * "it worked" has to mean it. A `false` is the honest answer for a vault that
   * could neither be unlinked nor rewritten, and the rescan still runs — the
   * accounts simply stay hidden, which the UI can now say out loud instead of
   * showing a button that appears to have done nothing.
   */
  async clearDismissals(): Promise<boolean> {
    this.invalidateScan()
    const dir = this.vaultDir()
    const path = join(dir, VAULT_DISMISSED_FILENAME)
    try {
      await rm(path, { force: true })
    } catch {
      // Windows-shaped contention. Fall through to the overwrite.
      try {
        await writeDismissed(dir, new Set())
      } catch {
        // Neither path worked; report it rather than pretending.
        return (await readDismissed(dir)).size === 0
      }
    }
    return (await readDismissed(dir)).size === 0
  }

  /**
   * Remove ONE account from this region's list, by id.
   *
   * The account is DISMISSED, not merely deleted. Deleting the vault entry alone
   * was undone by the next scan: `syncVault` writes every desktop sign-in it
   * finds back into the vault (that is how a desktop account becomes selectable)
   * and `readAll` merges the vault in afterwards, so a removed desktop account
   * returned on the very next read while `removeAccount` had reported `true`.
   * Measured before the fix: remove → `true`, then `accounts()` still lists it.
   *
   * The desktop app's auth files stay read-only: dismissing hides the account
   * from this plugin without signing the app out, and that is exactly what the
   * card says. Re-adding it (a fresh OAuth sign-in or an import) clears the
   * dismissal, so the account is not lost to a future login.
   *
   * Returns whether a stored vault entry was also removed, so the caller can
   * still tell "removed" from "only a desktop sign-in" — the dismissal happens
   * either way, because only the user gets to decide an account is dismissed.
   */
  async removeAccount(accountId: string): Promise<boolean> {
    // The id arrives straight from a query parameter and is about to become a
    // path segment; `join` normalizes `..`, so an unchecked value can address
    // a file OUTSIDE the vault. Only the shape this store actually writes is
    // accepted — `workbuddyAccountId` is sha256 hex sliced to 24.
    if (!VAULT_ACCOUNT_ID_RE.test(accountId)) {
      throw new Error(`workbuddy: refusing to remove '${accountId}': not a vault account id`)
    }
    const path = join(this.vaultDir(), `${accountId}.json`)
    // The delete runs UNDER the lock every write takes. Removing a lock file
    // that a concurrent `writeVaultEntry` is holding would let two writers
    // into the critical section at once, so the lock is taken, not deleted.
    const removed = await withFileLock(path, async () => {
      let existed = true
      try {
        await rm(path, { force: false })
      } catch (error: unknown) {
        if (!isENOENT(error)) throw error
        existed = false
      }
      // `force: true` would be wrong here: while THIS holds the lock, a
      // concurrent writer's own lock file is the same path, and removing it
      // is what the bug was. A leftover from a crashed writer may go, and a
      // failure to remove one must not fail the delete.
      await rm(`${path}.lock`, { force: false }).catch(() => {})
      return existed
    })
    // A rotated override pointing at the removed account would fall through to
    // the normal selection anyway (a vanished account cannot be billed), but
    // clearing it here keeps the runtime state immediately truthful.
    if (this.rotatedAccountId === accountId) this.rotatedAccountId = undefined
    if (this.accountId === accountId) {
      // The user's saved choice is gone with its credential: drop the dead
      // selection rather than reporting it as lost until the next restart.
      this.accountId = undefined
    }
    // Recorded even when no vault entry was found: a desktop-only sign-in has
    // no vault file to delete, yet it is exactly the case the user reported
    // (the account reappeared on the next scan). The dismissal is what makes
    // the row stay gone — see {@link VAULT_DISMISSED_FILENAME}.
    const dir = this.vaultDir()
    try {
      await mkdir(dir, { recursive: true })
      const dismissed = await readDismissed(dir)
      if (!dismissed.has(accountId)) {
        dismissed.add(accountId)
        await writeDismissed(dir, dismissed)
      }
    } catch {
      // A vault that cannot be written leaves the account listed after the next
      // scan. That is the pre-fix behaviour rather than a new failure mode, and
      // the caller still learns what happened from `removed`; failing the whole
      // delete here would be worse, since the vault entry is already gone.
    }
    this.invalidateScan()
    return removed
  }

  /**
   * Remove every plugin-owned copy this store could read (per-region file,
   * legacy single file, and their lock siblings); the desktop files are
   * untouched. A region store's logout therefore also clears the legacy
   * migration source — deliberate: `logout` is the user's "forget what the
   * plugin stored" action, not a per-account toggle.
   */
  async logout(): Promise<void> {
    for (const path of this.ownCandidates()) {
      await rm(path, { force: true })
      await rm(`${path}.lock`, { force: true })
    }
    // The vault's directory for this store's region goes too: logout is the
    // user's "forget what the plugin stored" action, and the vault is plugin
    // storage. The sibling region's directory is untouched.
    await rm(this.vaultDir(), { recursive: true, force: true })
    // The account list this store hands out is now empty.
    this.invalidateScan()
  }

  /**
   * How early to refresh one credential, in milliseconds.
   *
   * `min(refreshMarginMs, lifetime x 25%)` — see both constants for why the
   * ratio half exists. The `Ms` suffix is in the name because every caller
   * compares this against an epoch difference; a bare "margin" reads like a
   * duration in some other unit at each call site.
   *
   * The lifetime is `expiresAtMs - lastRefreshAtMs`, the upstream's own
   * issuance time. When that is unknown (records imported from another tool,
   * older writes) there is nothing to scale by, so the fixed margin is used
   * unchanged rather than guessed at: a missing field must not silently
   * produce a zero threshold, which would mean "never refresh".
   */
  private refreshMarginMsFor(credential: WorkBuddyCredential): number {
    const issuedAt = credential.lastRefreshAtMs ?? 0
    const lifetime = issuedAt > 0 && credential.expiresAtMs > issuedAt
      ? credential.expiresAtMs - issuedAt
      : 0
    if (lifetime <= 0) return this.refreshMarginMs
    return Math.min(this.refreshMarginMs, lifetime * CREDENTIAL_REFRESH_MARGIN_RATIO)
  }

  /**
   * Whether handing this credential out requires a refresh first.
   *
   * Switch ON: the early-refresh window `min(fixed margin, lifetime x 25%)` —
   * the historical behaviour. Switch OFF: only an actually expired credential
   * (or one whose expiry is unknown) is refreshed, on demand; a still-valid
   * credential inside the window is returned unchanged. The switch turns off
   * EARLY renewal, not the recovery of an already-expired login.
   *
   * Read the switch on EVERY call rather than caching it: the config object is
   * live, and turning the switch off must stop the very next hand-out.
   */
  private needsRefresh(credential: WorkBuddyCredential): boolean {
    const nowMs = Date.now()
    if (credential.expiresAtMs <= 0 || nowMs >= credential.expiresAtMs) return true
    if (!this.earlyRefreshEnabled()) return false
    return nowMs + this.refreshMarginMsFor(credential) >= credential.expiresAtMs
  }

  private auditRefresh(
    credential: WorkBuddyCredential,
    outcome: WorkBuddyRefreshAudit['outcome'],
    reason: WorkBuddyRefreshReason,
    early: boolean = credential.expiresAtMs > Date.now() && this.needsRefresh(credential),
  ): void {
    try {
      this.onRefreshAudit?.({
        outcome,
        reason,
        owner: credentialOwnerOf(credential),
        source: credential.source,
        accountId: workbuddyAccountId(credential),
        file: this.refreshAuditFile(credential),
        expiresAtMs: credential.expiresAtMs,
        ...credential.lastRefreshAtMs === undefined ? {} : { lastRefreshAtMs: credential.lastRefreshAtMs },
        early,
      })
    } catch {
      // Diagnostics must never take down the request they describe.
    }
  }

  private refreshAuditFile(credential: WorkBuddyCredential): WorkBuddyRefreshAudit['file'] {
    const name = authFileName(credential.filePath)
    if (isLiveDesktopAuthFileName(name)) return 'desktop-live'
    if (name.endsWith('.info')) return 'desktop-backup'
    if (credential.filePath === join(this.vaultDirResolved, `${workbuddyAccountId(credential)}.json`)) return 'vault'
    if (credential.filePath === this.legacyOwnPath || this.ownCandidates().includes(credential.filePath)) return 'legacy-own'
    return 'custom'
  }

  private async refreshNow(credential: WorkBuddyCredential, reason: WorkBuddyRefreshReason): Promise<WorkBuddyCredential> {
    const early = credential.expiresAtMs > Date.now() && this.needsRefresh(credential)
    const readOnly = readOnlyOwnerOf(credential)
    if (readOnly !== undefined) {
      this.auditRefresh(credential, 'blocked', reason, early)
      throw new WorkBuddyReadOnlyCredentialError(readOnly)
    }
    if (credential.refreshToken === '') {
      if (credential.expiresAtMs > Date.now() + 30_000) {
        this.auditRefresh(credential, 'skipped', reason, early)
        return credential
      }
      this.auditRefresh(credential, 'failed', reason, early)
      throw new Error('workbuddy: access token expired and no refresh token is stored; sign in again in the WorkBuddy desktop app')
    }
    this.auditRefresh(credential, 'started', reason, early)
    try {
      const outcome = await this.refresh(credential)
      const now = Date.now()
      const refreshed: WorkBuddyCredential = {
        ...credential,
        accessToken: outcome.accessToken,
        ...outcome.refreshToken === undefined ? {} : { refreshToken: outcome.refreshToken },
        expiresAtMs: outcome.expiresInSec !== undefined
          ? now + outcome.expiresInSec * 1000
          : credential.expiresAtMs,
        // #402: the refresh endpoint rotates the refresh token too. Keeping the
        // previous `refreshExpiresAtMs` made every refreshed credential claim a
        // stale refresh-token expiry (observed 28 days behind the token's own exp).
        ...outcome.refreshExpiresInSec === undefined
          ? {}
          : { refreshExpiresAtMs: now + outcome.refreshExpiresInSec * 1000 },
        ...outcome.domain === undefined || outcome.domain === '' ? {} : { domain: outcome.domain },
        // Stamped HERE because this is the only place that knows a refresh
        // actually happened. Without it the next read sees a fresh
        // `expiresAtMs` next to the OLD issuance time, which makes the token
        // lifetime read as "since the epoch" and silently disables the ratio
        // cap in `refreshMarginMsFor` — the field the cap depends on would
        // never be written by the very path that needs it.
        lastRefreshAtMs: now,
        source: 'dsh',
        // The refresh path is reached only for plugin-owned credentials. Keep
        // that ownership on the newly issued token pair.
        owner: credentialOwnerOf(credential),
      }
      // The refreshed token lands in the unified vault (one file per
      // account). The legacy per-region copy files stay READ-ONLY now: they
      // remain migration sources for pre-vault installs.
      // `refreshedFrom` records the source file of this plugin-issued token pair
      // (see {@link VaultDocument.refreshedFrom}); OAuth writes omit it.
      // The refreshed token is now IN the vault, so the shared scan is stale.
      this.invalidateScan()
      await this.writeVaultCredential(
        this.vaultDir(),
        workbuddyAccountId(credential),
        refreshed,
        credential.filePath,
        true,
        existing => existing === undefined
          || (existing.credential.accessToken === credential.accessToken
            && existing.credential.refreshToken === credential.refreshToken
            && credentialOwnerOf(existing.credential) === credentialOwnerOf(credential)),
      ).then(() => {
        // A read that joined the scan while the write was in flight may have
        // cached the pre-refresh entry; force the next read to see the replacement.
        this.invalidateScan()
      }).catch(() => {
        // A vault write failure must not fail the request that just got its
        // fresh token: the in-memory credential still serves this call, and
        // the next successful scan or refresh retries the write.
      })
      this.auditRefresh(credential, 'succeeded', reason, early)
      return refreshed
    } catch (error: unknown) {
      this.auditRefresh(credential, 'failed', reason, early)
      if (credential.expiresAtMs > Date.now() + 30_000) return credential
      // A refresh whose upstream said 401/403 is the SAME credential refusal as
      // a credits read that said 401 — the token the app stored is no longer
      // accepted, and re-signing in changes nothing until the user does so. The
      // card classifies `WorkBuddyCredentialRejectedError` into actionable
      // "switch account / sign in again" advice, but only while the marker
      // survives. Wrapping it in a plain Error here used to strip that marker,
      // so a rejected CN token fell through to the generic signed-out branch:
      // the card hid every account (issue #285, "国内版不显示账号") while the
      // export dialog still showed them, and the model picker read "未登录".
      // Re-throw the ORIGINAL error so its code survives the module boundary;
      // other refresh failures keep the existing expiry-plus-remedy message.
      if (isCredentialRejectedError(error)) throw error
      throw new Error(
        `workbuddy: token refresh failed and the access token is expired (${String(error)});`
        + ' open the WorkBuddy desktop app once to sign in again',
      )
    }
  }

  /**
   * Every readable plugin-owned copy, in candidate order; absent or corrupt
   * files are skipped rather than propagated.
   */
  private async readOwns(): Promise<WorkBuddyCredential[]> {
    const copies: WorkBuddyCredential[] = []
    for (const path of this.ownCandidates()) {
      try {
        const parsed = parseOwnDocument(await readFile(path, 'utf8'), path)
        if (parsed !== undefined) copies.push(parsed)
      } catch {
        // absent or unreadable — the next candidate is tried
      }
    }
    return copies
  }

  /** Whether any candidate file exists as a regular file; diagnostics only. */
  async desktopFilePresent(): Promise<boolean> {
    for (const path of this.resolveDesktopCandidates()) {
      try {
        if ((await stat(path)).isFile()) return true
      } catch {
        // absent or not a regular file — try the next candidate
      }
    }
    return false
  }

  /**
   * Which paths were probed and why each one yielded no credential.
   *
   * Read-only and token-free: it exists so a signed-out card can explain
   * itself. A bare "not signed in" is undiagnosable on a machine whose layout
   * differs from the ones this plugin was written against — and on Windows it
   * is actively misleading, because encrypted token fields need the desktop app
   * present to be read at all. Only paths this store actually consults are
   * reported, and only files that failed: one healthy sibling would make the
   * whole list noise.
   */
  async diagnose(): Promise<{
    tried: string[]
    failures: WorkBuddyCandidateFailure[]
  }> {
    const candidates: WorkBuddyCandidateFailure[] = []
    // `tried` is the DESKTOP paths this store actually consults — the resolved
    // live candidates plus the timestamped backups found beside them. Report it
    // from the same `candidateFiles()` the loop below walks (issue #174): the
    // list used to be derived separately, so it could name paths the loop never
    // opened, and add the SECOND known live basename this build now probes.
    // Timestamped backups are excluded on purpose: `doctor` calls them by their
    // directory, and enumerating them here would make the card's two-path line
    // grow a line per app upgrade.
    const desktopTried = this.resolveDesktopCandidates()
    // Read every candidate ONCE, then decide what to report (issue #174): the
    // rules below are about the SET (was anything readable in this directory?),
    // which a single streaming pass cannot answer.
    const probed: { path: string, probe: Awaited<ReturnType<typeof probeAuthFile>> }[] = []
    for (const path of await this.candidateFiles()) {
      probed.push({ path, probe: await probeAuthFile(path, this.resolveAtRestKey) })
    }
    /**
     * Directories that need no `missing` complaint (issue #174).
     *
     * A directory is "accounted for" when it either yielded a readable
     * credential OR produced some other, more specific complaint. The first case
     * is the healthy machine whose app writes only one of the two known
     * spellings; the second is a machine holding a broken file — and telling
     * that user "no auth file at the expected path" would be both false and
     * less useful than the `invalid` line they already have.
     */
    const accountedDirs = new Set<string>()
    for (const entry of probed) {
      if ('credential' in entry.probe) {
        accountedDirs.add(dirname(entry.path))
        continue
      }
      if (entry.probe.failure.reason !== 'missing') accountedDirs.add(dirname(entry.path))
    }
    /** Directories whose `missing` complaint has already been made. */
    const missingReported = new Set<string>()
    for (const { path, probe } of probed) {
      if ('credential' in probe) {
        // Reads fine, but belongs to the other region's tab: this store's
        // `readAll()` filters it out, so the account list will not show it.
        // Dropping it here too is what made a working sign-in invisible to the
        // diagnostics — reported as neither account nor failure, it vanished,
        // and a two-path card could truthfully claim to have checked one. Say
        // whose sign-in this is instead: the fix is the other tab, not a
        // re-login.
        if (!this.matchesRegion(probe.credential.domain)) {
          candidates.push({
            path,
            source: 'desktop',
            reason: 'wrong-region',
            message: `holds a ${regionOf(probe.credential.domain)} sign-in, but this tab reads the ${this.region} region`,
          })
        }
        continue
      }
      // `missing` is reported ONCE PER DIRECTORY, and only when NOTHING in that
      // directory could be read (issue #174). Two rules, one reason each:
      //
      //   - a directory holding a readable credential must not also be
      //     complained about: a machine whose app writes only
      //     `workbuddy-desktop-ai.info` misses the `workbuddy-desktop.info`
      //     probe by design, and reporting it would put "missing" on the card
      //     for a machine whose account list is already populated.
      //   - two `missing` lines for two known spellings in the same directory say
      //     the same thing twice, and the user cannot act on the difference.
      if (probe.failure.reason === 'missing') {
        const dir = dirname(path)
        if (accountedDirs.has(dir) || missingReported.has(dir)) continue
        missingReported.add(dir)
      }
      candidates.push({ path, source: 'desktop', ...probe.failure })
    }
    // Plugin-owned copies are reported separately: they are the plugin's own
    // storage, and their absence is normal rather than a problem to explain.
    for (const path of this.ownCandidates()) {
      let text: string
      try {
        text = await readFile(path, 'utf8')
      } catch (error: unknown) {
        if (isENOENT(error)) continue
        candidates.push({
          path,
          source: 'dsh',
          reason: 'unreadable',
          message: readErrorMessageWithoutPath(error, path),
        })
        continue
      }
      const parsed = parseOwnDocument(text, path)
      if (parsed === undefined || !this.matchesRegion(parsed.domain)) {
        candidates.push({ path, source: 'dsh', reason: 'invalid', message: 'not a readable plugin-owned credential' })
        continue
      }
      // Readable and region-matching, yet no account was found: that is a
      // region mismatch or an unreadable sibling, not a credential problem.
      continue
    }
    // Vault entries count as tried paths too: an OAuth-added account lives
    // only here, so a signed-out card must be able to say whether the file
    // was present but unparsable rather than silently absent.
    const tried = [...await this.candidateFiles(), ...this.ownCandidates()]
    try {
      const names = await readdir(this.vaultDir())
      // Credential files only — this loop REPORTS what it cannot parse, so
      // every non-credential file it admits becomes a failure line at the user.
      // `.dismissed.json` is well-formed JSON but not a credential, and it made
      // a healthy machine look broken the moment an account was removed. See
      // {@link isVaultCredentialFileName}.
      for (const name of names.filter(isVaultCredentialFileName)) {
        const path = join(this.vaultDir(), name)
        tried.push(path)
        let text: string
        try {
          text = await readFile(path, 'utf8')
        } catch (error: unknown) {
          if (!isENOENT(error)) {
            candidates.push({
              path,
              source: 'dsh',
              reason: 'unreadable',
              message: readErrorMessageWithoutPath(error, path),
            })
          }
          continue
        }
        const parsed = parseVaultDocument(text, path)
        if (parsed === undefined) {
          candidates.push({ path, source: 'dsh', reason: 'invalid', message: 'not a readable vault credential' })
        }
      }
    } catch {
      // Absent/unreadable vault directory: absence is normal (nothing added
      // yet), and a read error is already reported through the own copies'
      // diagnostics pass above.
    }
    return { tried: [...desktopTried, ...this.ownCandidates()], failures: candidates }
  }
}
