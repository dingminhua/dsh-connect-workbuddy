/**
 * ISSUE #366 — a bare APISIX/openresty HTML 401 must be classified the SAME on
 * every route. The chat probe already files it as a transient `gateway_auth`
 * failure (#305: the same token can answer 200 elsewhere), but readEnvelope on
 * the JSON routes (credits / check-in) used to throw
 * WorkBuddyCredentialRejectedError — benching the account permanently for a
 * page an ANONYMOUS request also receives.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  WorkBuddyUpstreamClient,
  WorkBuddyUpstreamError,
  isCredentialRejectedError,
  classifyUpstreamError,
} from '../src/upstream.ts'
import type { WorkBuddyCredential } from '../src/auth.ts'

const APISIX_401 = '<html><head><title>401 Authorization Required</title></head>'
  + '<body><center><h1>401 Authorization Required</h1></center><hr><center>openresty</center>'
  + '<p><em>Powered by <a href="https://apisix.apache.org/">APISIX</a>.</em></p></body></html>'

const credential: WorkBuddyCredential = {
  accessToken: 'at', refreshToken: 'rt', expiresAtMs: Date.now() + 86_400_000,
  domain: 'copilot.tencent.com', uid: 'u', source: 'desktop', filePath: '/tmp/auth.info',
}

describe('gateway HTML 401 on JSON routes (#366)', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('classifies as gateway_auth, not a credential revocation', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false, status: 401, text: async () => APISIX_401,
    } as unknown as Response))

    const caught = await new WorkBuddyUpstreamClient()
      .fetchCredits(credential)
      .then(() => undefined, (error: unknown) => error)

    expect(caught, 'an error must be thrown').toBeDefined()
    expect(isCredentialRejectedError(caught), 'must NOT bench the account permanently').toBe(false)
    expect(caught).toBeInstanceOf(WorkBuddyUpstreamError)
    expect((caught as WorkBuddyUpstreamError).status).toBe(401)
    expect((caught as WorkBuddyUpstreamError).body).toContain('openresty')
    // And the shared classifier agrees with the chat probe's verdict.
    expect(classifyUpstreamError(401, APISIX_401)).toBe('gateway_auth')
  })
})
