/**
 * Pure, node-free rules for private local account aliases (#541).
 *
 * Shared by the Host writer, the Host projections and the browser editor so a
 * name accepted in the text box is accepted by the route, and a collision that
 * the Host numbered is rendered the same way on every surface. Nothing here
 * reads credentials or talks to the upstream: an alias is a LOCAL display
 * preference keyed by region + the stable account id, never an account name
 * sent to WorkBuddy or to the model.
 *
 * @module dsh-connect-workbuddy/account-alias
 */

/** Longest accepted alias, measured in user-perceived characters (graphemes). */
export const ACCOUNT_ALIAS_MAX = 32

export type AccountAliasError = 'invalid' | 'too-long' | 'control' | 'bidi'

export type AccountAliasResult =
  | { ok: true, alias: string | null }
  | { ok: false, reason: AccountAliasError }

/** Unicode bidi controls that can reorder or hide surrounding text. */
const BIDI_CONTROLS = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u

/** C0/C1 controls, DEL and the Unicode line/paragraph separators. */
const CONTROL_CHARS = /[\p{Cc}\p{Zl}\p{Zp}]/u

/** Other format characters are invisible too, except ZWJ (emoji sequences). */
const INVISIBLE_FORMAT = /(?!\u200D)[\p{Cf}]/u

/** Lone surrogates cannot be rendered and are not visible characters. */
const UNPAIRED_SURROGATE = /[\uD800-\uDFFF]/u

interface GraphemeSegmenter { segment(text: string): Iterable<{ segment: string }> }
const Segmenter = (Intl as unknown as {
  Segmenter?: new (locale?: string, options?: { granularity: 'grapheme' }) => GraphemeSegmenter
}).Segmenter
const segmenter = Segmenter === undefined ? undefined : new Segmenter(undefined, { granularity: 'grapheme' })

/** Split text into user-perceived characters (code points on old runtimes). */
export function aliasGraphemes(text: string): string[] {
  if (segmenter === undefined) return Array.from(text)
  return Array.from(segmenter.segment(text), part => part.segment)
}

/** Number of visible characters an alias occupies. */
export function aliasVisibleLength(text: string): number {
  return aliasGraphemes(text).length
}

function hasUnpairedSurrogate(text: string): boolean {
  // A well-formed pair is consumed by the u-flag code point iterator; a lone
  // surrogate remains a single code unit in the [0xD800, 0xDFFF] range.
  for (const char of text) {
    const cp = char.codePointAt(0) as number
    if (cp >= 0xD800 && cp <= 0xDFFF) return true
  }
  return false
}

/**
 * Validate and normalize one alias input.
 *
 * Leading/trailing whitespace is removed. A blank result means "clear" (the
 * account falls back to its numbered default); a non-blank result must be
 * 1..32 graphemes after trimming. Controls, bidi controls and invisible
 * format characters are refused BEFORE trimming, so a newline or override
 * cannot sneak in at an edge and disappear from the stored value.
 */
export function normalizeAccountAlias(input: unknown): AccountAliasResult {
  if (typeof input !== 'string') return { ok: false, reason: 'invalid' }
  if (BIDI_CONTROLS.test(input)) return { ok: false, reason: 'bidi' }
  if (CONTROL_CHARS.test(input) || INVISIBLE_FORMAT.test(input) || hasUnpairedSurrogate(input) || UNPAIRED_SURROGATE.test(input)) {
    return { ok: false, reason: 'control' }
  }
  const trimmed = input.trim()
  if (trimmed === '') return { ok: true, alias: null }
  if (aliasVisibleLength(trimmed) > ACCOUNT_ALIAS_MAX) return { ok: false, reason: 'too-long' }
  return { ok: true, alias: trimmed }
}

/**
 * Append a collision number to a base alias without exceeding the visible
 * length cap. The base is shortened by graphemes, never by UTF-16 code units,
 * so a truncated emoji or combining sequence cannot split in half.
 */
export function withCollisionNumber(base: string, number: number): string {
  const suffix = ` ${number}`
  const keep = Math.max(1, ACCOUNT_ALIAS_MAX - aliasVisibleLength(suffix))
  return aliasGraphemes(base).slice(0, keep).join('') + suffix
}

/** Return `base` if it is free, otherwise the first free numbered variant. */
export function uniqueAlias(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base
  for (let number = 2; number <= 9999; number += 1) {
    const candidate = withCollisionNumber(base, number)
    if (!taken.has(candidate)) return candidate
  }
  return withCollisionNumber(base, taken.size + 2)
}

export interface AccountLabelSpec {
  id: string
  /** Custom alias, if the user set one. Empty/absent means the numbered default. */
  alias?: string
  /** 1-based position on the account-management list (store scan order). */
  ordinal?: number
}

/**
 * Compute the visible label of every account, resolving collisions by
 * appending a number. Precedence follows the account-management order
 * (ordinal), NOT the order the caller passed (which may be a ranked pool or a
 * filtered menu), so the same account keeps the same label everywhere.
 */
export function resolveAccountLabels<T extends AccountLabelSpec>(
  accounts: readonly T[],
  fallback: (account: T, index: number) => string,
): Map<string, string> {
  const ordered = accounts
    .map((account, index) => ({ account, index }))
    .sort((left, right) => {
      const lo = typeof left.account.ordinal === 'number' && Number.isFinite(left.account.ordinal)
        ? left.account.ordinal : Number.MAX_SAFE_INTEGER
      const ro = typeof right.account.ordinal === 'number' && Number.isFinite(right.account.ordinal)
        ? right.account.ordinal : Number.MAX_SAFE_INTEGER
      return lo - ro || left.index - right.index
    })
  const used = new Set<string>()
  const labels = new Map<string, string>()
  for (const { account, index } of ordered) {
    const custom = typeof account.alias === 'string' ? account.alias.trim() : ''
    const base = custom !== '' ? custom : fallback(account, index)
    const label = used.has(base) ? uniqueAlias(base, used) : base
    used.add(label)
    labels.set(account.id, label)
  }
  return labels
}
