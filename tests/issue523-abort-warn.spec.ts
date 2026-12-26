import { describe, expect, it, vi } from 'vitest'
import type { ServerResponse } from 'node:http'
import { RecoveryStream } from '../src/shim.ts'

/**
 * Issue #523: `res.on('close')` aborts the upstream fetch on every ordinary
 * client disconnect (including the host closing its loopback response after a
 * completed SSE stream). `Readable.fromWeb(upstream.body)` then rejects with
 * `DOMException [AbortError]`, which `RecoveryStream.consume()` logged as
 * `upstream stream failed mid-flight` on EVERY model request.
 *
 * A client-initiated abort is not an upstream failure. A genuine upstream
 * stream error — even one that happens while the client is already gone —
 * must still be logged.
 */

function fakeResponse(): { res: ServerResponse, writes: string[] } {
  const writes: string[] = []
  const res = {
    writable: true,
    write(chunk: string): boolean { writes.push(chunk); return true },
    end: vi.fn(),
  } as unknown as ServerResponse
  return { res, writes }
}

function failingBody(error: unknown): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":""}]}\n\n'))
      // Error on a later macrotask so `Readable.fromWeb` delivers the buffered
      // frame first, the way a real upstream dies mid-stream after sending bytes.
      setTimeout(() => controller.error(error), 0)
    },
  })
}

async function consumeWith(options: { error: unknown, clientAborted: boolean }): Promise<{ warn: ReturnType<typeof vi.fn>, writes: string[] }> {
  const warn = vi.fn()
  const logger = { warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() }
  const { res, writes } = fakeResponse()
  const writer = new RecoveryStream(res, undefined, logger, undefined, undefined, undefined, undefined, () => options.clientAborted)
  await writer.consume(failingBody(options.error))
  writer.finish()
  return { warn, writes }
}

describe('issue #523: no WARN for a normal client abort', () => {
  const abortError = (): unknown => new DOMException('This operation was aborted', 'AbortError')

  it('stays quiet when the client aborted and the stream rejects with AbortError', async () => {
    const { warn, writes } = await consumeWith({ error: abortError(), clientAborted: true })
    expect(warn).not.toHaveBeenCalled()
    expect(writes.join('')).toContain('"content":"hi"')
  })

  it('still warns when the stream aborts while the client is connected', async () => {
    const { warn } = await consumeWith({ error: abortError(), clientAborted: false })
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]?.[0]).toBe('dsh-connect-workbuddy: upstream stream failed mid-flight')
  })

  it('still warns on a genuine upstream error even if the client has gone', async () => {
    const { warn } = await consumeWith({ error: new TypeError('socket hang up'), clientAborted: true })
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]?.[0]).toBe('dsh-connect-workbuddy: upstream stream failed mid-flight')
  })
})
