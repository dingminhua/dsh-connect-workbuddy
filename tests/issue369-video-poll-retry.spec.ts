/**
 * ISSUE #369 — the video task is SUBMITTED and may already be billed when the
 * poll phase starts. A single transient network blip used to fail the whole
 * call with a bare `fetch failed` and NO task id, leaving the caller unable to
 * recover the (possibly paid-for) video. Now: bounded retries with backoff,
 * and every poll failure carries the task id.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkBuddyUpstreamClient } from '../src/upstream.ts'
import type { WorkBuddyCredential } from '../src/auth.ts'

const TASK = 'task-369'
const credential: WorkBuddyCredential = {
  accessToken: 'at', refreshToken: 'rt', expiresAtMs: Date.now() + 3_600_000,
  domain: 'copilot.tencent.com', uid: 'u', source: 'desktop', filePath: '/tmp/auth.info',
}

const done = {
  ok: true,
  status: 200,
  text: async () => JSON.stringify({
    code: 0,
    data: { status: 'completed', data: [{ url: 'https://cos.example/v.mp4' }], usage: { credit: 5 } },
  }),
} as unknown as Response

function client(): WorkBuddyUpstreamClient {
  return new WorkBuddyUpstreamClient(undefined, {}, { cnBase: () => 'https://gateway.example' })
}

describe('pollVideoTask transient retry (#369)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('retries a single fetch failure and returns the video', async () => {
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new Error('fetch failed'))
      .mockResolvedValue(done)
    vi.stubGlobal('fetch', fetchMock)

    const outcome = await client().pollVideoTask(credential, TASK)

    expect(outcome.videos).toEqual(['https://cos.example/v.mp4'])
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('gives up after the bounded retries and names the task id', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error('UND_ERR_CONNECT_TIMEOUT'))
    vi.stubGlobal('fetch', fetchMock)

    await expect(client().pollVideoTask(credential, TASK)).rejects.toMatchObject({
      code: 'UPSTREAM',
      message: expect.stringContaining(`task ${TASK}`),
    })
    expect(fetchMock).toHaveBeenCalledTimes(4) // 1 initial + 3 retries
  })

  it('does not retry when the caller aborts', async () => {
    const controller = new AbortController()
    const fetchMock = vi.fn().mockRejectedValue(new Error('fetch failed'))
    vi.stubGlobal('fetch', fetchMock)

    const outcomePromise = client().pollVideoTask(credential, TASK, controller.signal)
    await Promise.resolve() // let the first fetch reject
    controller.abort()

    await expect(outcomePromise).rejects.toMatchObject({
      code: 'POLL_TIMEOUT',
      message: expect.stringContaining(`task ${TASK}`),
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  }, 15_000)
})
