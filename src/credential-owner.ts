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
 * `unknown` — legacy vault entry with no recorded owner. It is still eligible
 *             for automatic renewal; a successful refresh promotes it to
 *             `plugin`, because the plugin has then taken over the session.
 */
export type WorkBuddyCredentialOwner = 'plugin' | 'desktop' | 'import' | 'unknown'

export const WORKBUDDY_CREDENTIAL_OWNERS: readonly WorkBuddyCredentialOwner[] = [
  'plugin',
  'desktop',
  'import',
  'unknown',
]

export function isWorkBuddyCredentialOwner(value: unknown): value is WorkBuddyCredentialOwner {
  return typeof value === 'string'
    && (WORKBUDDY_CREDENTIAL_OWNERS as readonly string[]).includes(value)
}
