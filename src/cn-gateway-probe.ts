/**
 * When a CN billing call is refused at the gateway EDGE (an openresty / APISIX
 * HTML 401), which host refused — and does the refusal follow the host or the
 * credential?
 *
 * ## Why this exists
 *
 * Issue #220 made the CN gateway host overridable (`WORKBUDDY_CN_BASE` / the
 * card's `regions.cn.cnBase`) because a corporate SNI filter can reset one
 * brand host while another answers. That leaves the opposite question
 * unanswerable from a report: `status` shows `creditsError: workbuddy upstream
 * gateway auth rejection (http 401) …` and neither the user nor a maintainer
 * can tell whether the ONE host they are on is the one their network breaks, or
 * whether EVERY CN host answers the same edge 401 — which since #366 means the
 * credential is the common factor, not the host.
 *
 * So on exactly that failure, and only for the CN region, `status` tries every
 * measured CN host ONCE with the same credential and reports each outcome. The
 * probe is read-only: it sends the billing read (`get-user-resource`), never a
 * refresh, and constructs its client WITHOUT an `onGatewayAuth` observer so a
 * refused probe can never demote the credential file the real call used.
 *
 * ## What the answer means
 *
 *   one host ok, others refused   → that host works for this network and
 *                                   credential; point the override at it.
 *   every host gateway-auth       → the host is not the difference; the token is
 *                                   refused wherever it goes (sign in again, or
 *                                   switch account).
 *   every host network failure    → the network, not the credential, is the
 *                                   story.
 *
 * Nothing here retries the request that failed, and nothing here runs unless
 * that request already failed with a gateway-auth rejection — a healthy
 * `status` pays zero extra requests.
 *
 * @module dsh-connect-workbuddy/cn-gateway-probe
 */

import type { WorkBuddyCredential } from './auth.ts'
import { CN_GATEWAY_HOSTS, WORKBUDDY_CN_BASE_ENV } from './cn-gateway.ts'
import { isGatewayAuthRejection, WorkBuddyUpstreamClient } from './upstream.ts'
import { redactUpstreamText } from './probe.ts'

/** How one CN host answered the billing read. */
export type CnGatewayProbeOutcome = 'ok' | 'gateway-auth' | 'other' | 'network'

/** One host's answer to the probe. */
export interface CnGatewayProbeEntry {
  /** Hostname only — the base the probe used is `https://${host}`. */
  host: string
  outcome: CnGatewayProbeOutcome
  /** HTTP status when the host answered at all. */
  status?: number
  /** Short failure description for `other` / `network`. Never a token. */
  detail?: string
}

export interface CnGatewayProbeOptions {
  /** The credential the failed call used; the probe never refreshes or rewrites it. */
  credential: WorkBuddyCredential
  /** Host the failed call used; not probed again (its answer is already in the report). */
  exclude?: string
  /** Injection seam for tests: one billing read against a base URL. */
  probe?: (base: string) => Promise<unknown>
}

/**
 * Try every allowlisted CN host except the one that already answered.
 *
 * In parallel: a host that blackholes packets costs the billing call's own
 * timeout (30 s), and doing that three times in a row would turn one
 * diagnostics command into a two-minute wait. The result order stays the
 * measured one (default, desktop failover, brand hosts) because `Promise.all`
 * preserves it.
 */
export async function probeCnGateways(options: CnGatewayProbeOptions): Promise<CnGatewayProbeEntry[]> {
  const probe = options.probe ?? ((base: string) =>
    new WorkBuddyUpstreamClient(undefined, {}, { cnBase: () => base }).fetchCredits(options.credential))
  const excluded = (options.exclude ?? '').trim().toLowerCase()
  const hosts = CN_GATEWAY_HOSTS.filter(host => host !== excluded)
  return Promise.all(hosts.map(async (host) => {
    try {
      await probe(`https://${host}`)
      return { host, outcome: 'ok' as const }
    } catch (error: unknown) {
      return describeProbeFailure(host, error)
    }
  }))
}

/**
 * Classify one host's failure by SHAPE, not `instanceof`:
 * `WorkBuddyUpstreamError` is identified elsewhere in this repo by a marker for
 * the same reason — a caller and a thrower in different module instances (the
 * bundled host half vs. a test's source import) must still agree on what the
 * failure is.
 */
function describeProbeFailure(host: string, error: unknown): CnGatewayProbeEntry {
  const status = typeof error === 'object' && error !== null ? (error as { status?: unknown }).status : undefined
  const body = typeof error === 'object' && error !== null ? (error as { body?: unknown }).body : undefined
  if (typeof status === 'number' && typeof body === 'string') {
    return isGatewayAuthRejection(status, body)
      ? { host, outcome: 'gateway-auth', status }
      : { host, outcome: 'other', status, detail: shortDetail(error) }
  }
  return { host, outcome: 'network', detail: shortDetail(error) }
}

/**
 * One line of error text for the report: single line, capped at the same 160
 * characters the upstream summaries use, and with any Bearer value masked even
 * though no request builder puts a token in an error message.
 */
function shortDetail(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  return redactUpstreamText(
    raw.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, '$1[redacted]'),
  )
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160)
}

/** One human line per host, for `status`'s text output. */
export function describeCnGatewayProbeEntry(entry: CnGatewayProbeEntry): string {
  switch (entry.outcome) {
    case 'ok': return 'ok'
    case 'gateway-auth': return `gateway-auth (http ${entry.status})`
    case 'other': return `http ${entry.status}: ${entry.detail ?? ''}`.trim()
    case 'network': return `unreachable: ${entry.detail ?? ''}`.trim()
  }
}

/**
 * The one-line verdict under the per-host lines, or undefined when there is
 * nothing to say.
 *
 *  - A host that answered `ok` is named as the override VALUE, because that is
 *    the only action this probe can justify.
 *  - All `gateway-auth` says the host is NOT the difference: since #366 the edge
 *    401 is known to be token-bound (#305 measured the same page on a token that
 *    answered 200 on other routes), so a host that refuses this token refuses it
 *    everywhere.
 *  - Anything else stays factual: no host answered ok.
 */
export function cnGatewayProbeHint(entries: readonly CnGatewayProbeEntry[]): string | undefined {
  if (entries.length === 0) return undefined
  const working = entries.find(entry => entry.outcome === 'ok')
  if (working !== undefined) {
    return `${working.host} answered the billing read for this credential. It is a billing candidate only; `
      + `verify chat/check-in before setting the global ${WORKBUDDY_CN_BASE_ENV}=https://${working.host} override.`
  }
  if (entries.every(entry => entry.outcome === 'gateway-auth')) {
    return 'every probed CN host refused at the edge the same way — the host is not the difference. '
      + 'An edge response cannot distinguish a credential refusal from route/policy; sign in again or switch account as the next diagnostic, not as proof of revocation.'
  }
  return 'no probed CN host answered ok; see the per-host lines above.'
}

/** The text block `status` prints under a gateway-auth rejection. */
export function cnGatewayProbeLines(entries: readonly CnGatewayProbeEntry[] | undefined): string[] {
  if (entries === undefined || entries.length === 0) return []
  const hint = cnGatewayProbeHint(entries)
  return [
    '  CN gateway probe (the billing call was refused at the edge; every other allowlisted CN host tried once with the same credential):',
    ...entries.map(entry => `    ${entry.host}: ${describeCnGatewayProbeEntry(entry)}`),
    ...hint === undefined ? [] : [`  ${hint}`],
  ]
}
