/**
 * Who owns a stored credential, and therefore whether the plugin may renew it.
 *
 * `source` records which FILE a credential was read from; this records which
 * SESSION it belongs to. The two differ for a desktop-scanned credential that
 * the plugin copied into its vault, and for OAuth/import entries that both
 * live in the vault but must not be treated alike.
 *
 * `plugin`  — added by the plugin's own QR OAuth sign-in; the plugin renews it.
 * `desktop` — read from the WorkBuddy desktop app's auth file; read-only here.
 * `import`  — added by the user from an exported credential file; read-only.
 * `unknown` — legacy vault entry with no recorded owner. It is renewable; a
 *             successful refresh promotes it to `plugin`. Old imports and old
 *             plugin OAuth entries share this shape, so the aggressive policy
 *             accepts the old-import rotation risk in exchange for not forcing
 *             old plugin OAuth users to sign in again.
 */
export type WorkBuddyCredentialOwner = 'plugin' | 'desktop' | 'import' | 'unknown'

export const WORKBUDDY_CREDENTIAL_OWNERS: readonly WorkBuddyCredentialOwner[] = [
  'plugin',
  'desktop',
  'import',
  'unknown',
]

/** Every owner the plugin must not renew. */
export type WorkBuddyReadOnlyCredentialOwner = 'desktop' | 'import'

export function isWorkBuddyCredentialOwner(value: unknown): value is WorkBuddyCredentialOwner {
  return typeof value === 'string'
    && (WORKBUDDY_CREDENTIAL_OWNERS as readonly string[]).includes(value)
}

/**
 * Whether the plugin may renew this owner's session.
 *
 * `plugin` sessions and legacy `unknown` records may be renewed. Desktop and
 * imported credentials are read-only: rotating their refresh token can
 * invalidate the source session (#439).
 */
export function isRenewableCredentialOwner(owner: WorkBuddyCredentialOwner): boolean {
  return owner === 'plugin' || owner === 'unknown'
}

/** Whether the owner is read-only for the plugin. */
export function isReadOnlyCredentialOwner(
  owner: WorkBuddyCredentialOwner,
): owner is WorkBuddyReadOnlyCredentialOwner {
  return owner === 'desktop' || owner === 'import'
}

/** Whether a read-only credential is actually expired (unknown expiry counts). */
export function isExpiredReadOnlyOwner(
  owner: WorkBuddyCredentialOwner,
  expiresAtMs: number | undefined,
  nowMs = Date.now(),
): boolean {
  if (!isReadOnlyCredentialOwner(owner)) return false
  return expiresAtMs === undefined || expiresAtMs <= 0 || nowMs >= expiresAtMs
}

/**
 * Whether a scanned desktop credential must leave this stored session alone.
 *
 * Explicit plugin/import sessions are authoritative: a desktop file for the
 * same account may be newer, but replacing the vault entry would change who
 * owns it and expose the plugin session's refresh token to the shared path.
 */
export function isAuthoritativeVaultOwner(owner: WorkBuddyCredentialOwner): boolean {
  return owner === 'plugin' || owner === 'import'
}
