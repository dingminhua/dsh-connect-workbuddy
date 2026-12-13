import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  mergePoolProbe,
  readPoolCredits,
  readPoolProbes,
  readPoolRotation,
  workbuddyPoolStorePath,
  writePoolCredits,
  writePoolProbes,
  writePoolRotation,
  reconcilePoolCredits,
} from '../src/account-pool-store.ts'

/**
 * The pool store names its file from `$DSH_HOME`, which vitest.config.ts points
 * at a temp directory, so these tests never touch a real profile.
 */
let home: string
let previousHome: string | undefined

describe('reconcilePoolCredits', () => {
  it('removes the old monthly exclusion after a later positive balance read, without fabricating a test', async () => {
    await writePoolProbes('cn', { alpha: { outcome: 'out-of-credit', atMs: 100, retryAtMs: 100 + 21 * 86_400_000 } })
    await reconcilePoolCredits('cn', [{ accountId: 'alpha', startedAtMs: 101, total: 20 }])
    expect((await readPoolProbes('cn'))['alpha']).toBeUndefined()
  })

  it('keeps zero, invalid and unread balances excluded even after the recorded refresh time', async () => {
    for (const total of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await writePoolProbes('cn', { alpha: { outcome: 'out-of-credit', atMs: 100, retryAtMs: 101 } })
      await reconcilePoolCredits('cn', [{ accountId: 'alpha', startedAtMs: 200, total }])
      expect((await readPoolProbes('cn'))['alpha']?.outcome).toBe('out-of-credit')
    }
    await reconcilePoolCredits('cn', [])
    expect((await readPoolProbes('cn'))['alpha']?.outcome).toBe('out-of-credit')
  })

  it('preserves a failure written while the balance query was in flight and isolates regions', async () => {
    await writePoolProbes('cn', { alpha: { outcome: 'out-of-credit', atMs: 102 } })
    await writePoolProbes('global', { alpha: { outcome: 'out-of-credit', atMs: 1 } })
    await reconcilePoolCredits('cn', [{ accountId: 'alpha', startedAtMs: 101, total: 20 }])
    expect((await readPoolProbes('cn'))['alpha']?.atMs).toBe(102)
    expect((await readPoolProbes('global'))['alpha']?.outcome).toBe('out-of-credit')
  })

  it('does not clear rate limits or account restrictions when credits arrive', async () => {
    // A positive balance says nothing about a cooldown or a server-side account
    // restriction — those need their own test/upstream decision.
    for (const outcome of ['rate-limited', 'account-restricted'] as const) {
      await writePoolProbes('cn', { alpha: { outcome, atMs: 100 } })
      await reconcilePoolCredits('cn', [{ accountId: 'alpha', startedAtMs: 101, total: 20 }])
      expect((await readPoolProbes('cn'))['alpha']?.outcome).toBe(outcome)
    }
  })

  it('clears a credential-rejected record after a LIVE positive balance read (#305)', async () => {
    // `creditReadings` come from an actual fetchCredits on THIS credential. A
    // token that was revoked cannot return a positive balance, so a live read
    // disproves a previous credential-rejected verdict — which issue #305 showed
    // could come from a gateway HTML 401 on a single route while the same token
    // was perfectly valid on billing. Without this the account stayed benched
    // forever (credential-rejected has no cooldown).
    await writePoolProbes('cn', { alpha: { outcome: 'credential-rejected', atMs: 100 } })
    await reconcilePoolCredits('cn', [{ accountId: 'alpha', startedAtMs: 101, total: 20 }])
    expect((await readPoolProbes('cn'))['alpha']).toBeUndefined()
  })

  it('keeps a credential-rejected record when the balance read fails or is zero', async () => {
    // No positive balance means no disproof — the rejection stands.
    for (const total of [0, -1, Number.NaN]) {
      await writePoolProbes('cn', { alpha: { outcome: 'credential-rejected', atMs: 100 } })
      await reconcilePoolCredits('cn', [{ accountId: 'alpha', startedAtMs: 101, total }])
      expect((await readPoolProbes('cn'))['alpha']?.outcome).toBe('credential-rejected')
    }
  })
})

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'wb-pool-'))
  previousHome = process.env['DSH_HOME']
  process.env['DSH_HOME'] = home
})
afterEach(async () => {
  if (previousHome === undefined) delete process.env['DSH_HOME']
  else process.env['DSH_HOME'] = previousHome
  await rm(home, { force: true, recursive: true })
})

describe('workbuddyPoolStorePath', () => {
  it('keys the file by region so the two pools never share measurements', () => {
    expect(workbuddyPoolStorePath('cn')).not.toBe(workbuddyPoolStorePath('global'))
    expect(workbuddyPoolStorePath('cn')).toContain('.workbuddy-pool.cn.json')
    expect(workbuddyPoolStorePath('global')).toContain('.workbuddy-pool.global.json')
  })
})

describe('readPoolProbes', () => {
  it('reads nothing when the file is absent', async () => {
    // A fresh pool has measured nothing, which is a valid state the card
    // renders as "not tested yet".
    expect(await readPoolProbes('cn')).toEqual({})
  })

  it('round-trips a written measurement', async () => {
    await writePoolProbes('cn', {
      alpha: { outcome: 'ok', atMs: 1_800_000_000_000 },
      beta: { outcome: 'rate-limited', atMs: 1_800_000_000_000, retryAtMs: 1_800_000_600_000 },
    })
    const probes = await readPoolProbes('cn')
    expect(probes['alpha']).toEqual({ outcome: 'ok', atMs: 1_800_000_000_000 })
    expect(probes['beta']?.retryAtMs).toBe(1_800_000_600_000)
  })

  it('round-trips the failure message, so the card can name the reason', async () => {
    // The message is what separates "the request was cancelled" from "the
    // network is down" in the pool table. Dropping it in storage would put every
    // failure of a kind back behind one identical sentence.
    await writePoolProbes('cn', {
      alpha: { outcome: 'unavailable', atMs: 7, message: 'transport error: AbortError' },
    })
    expect((await readPoolProbes('cn'))['alpha']?.message).toBe('transport error: AbortError')
  })

  it('round-trips the model id, so a measurement keeps its scope', async () => {
    // ISSUE #61, second occurrence, and the reason this is a CORRUPTION bug
    // rather than a display one: `modelId` was written but not read back, and
    // `writePoolProbes` does read-merge-write. So the field was not merely
    // invisible — it was ERASED by the next write, and by every write after
    // that. On the old code this fails with `undefined`, which is the silent
    // data loss itself; the card rendering "未记录模型" was only the symptom.
    await writePoolProbes('cn', {
      alpha: { outcome: 'model-busy', atMs: 7, modelId: 'deepseek-v4.1-flash' },
    })
    expect((await readPoolProbes('cn'))['alpha']?.modelId).toBe('deepseek-v4.1-flash')
  })

  it('does not erase a stored model id when a LATER write touches another account', async () => {
    // The erasure needed a SECOND write to show itself, which is why a
    // single-write round-trip test alone would not have caught the bug in the
    // field: the first write does reach the file intact. The second write reads
    // the document back — minus the dropped field — and persists the loss.
    await writePoolProbes('cn', {
      beta: { outcome: 'model-busy', atMs: 9, modelId: 'step-5-preview' },
    })
    await writePoolProbes('cn', { gamma: { outcome: 'ok', atMs: 10 } })
    expect((await readPoolProbes('cn'))['beta']?.modelId).toBe('step-5-preview')
  })

  it('treats a missing message as a complete record, not a corrupt one', async () => {
    // Measurements written before the field existed must stay readable: reading
    // them as corrupt would silently erase a real observation.
    await writePoolProbes('cn', { alpha: { outcome: 'ok', atMs: 1 } })
    const raw = JSON.parse(await readFile(workbuddyPoolStorePath('cn'), 'utf8')) as {
      probes: Record<string, Record<string, unknown>>
    }
    expect(raw.probes['alpha']).not.toHaveProperty('message')
    const probes = await readPoolProbes('cn')
    expect(probes['alpha']).toEqual({ outcome: 'ok', atMs: 1 })
  })

  it('keeps the two regions fully separate', async () => {
    await writePoolProbes('cn', { alpha: { outcome: 'ok', atMs: 1 } })
    expect(await readPoolProbes('global')).toEqual({})
  })

  it('merges rather than replacing, so a partial batch keeps earlier results', async () => {
    // Batches measure one account at a time and can partly fail; a replace
    // would erase what earlier runs learned.
    await writePoolProbes('cn', { alpha: { outcome: 'ok', atMs: 1 } })
    await writePoolProbes('cn', { beta: { outcome: 'out-of-credit', atMs: 2 } })
    const probes = await readPoolProbes('cn')
    expect(Object.keys(probes).sort()).toEqual(['alpha', 'beta'])
  })

  it('overwrites one account without disturbing the others', async () => {
    await writePoolProbes('cn', {
      alpha: { outcome: 'ok', atMs: 1 },
      beta: { outcome: 'ok', atMs: 1 },
    })
    await writePoolProbes('cn', { alpha: { outcome: 'rate-limited', atMs: 9 } })
    const probes = await readPoolProbes('cn')
    expect(probes['alpha']?.atMs).toBe(9)
    expect(probes['beta']?.atMs).toBe(1)
  })

  it('heals a stored success that carries a monthly quota reset as a cooldown', async () => {
    // The exact record behind “测试的是免费模型，为什么要 8 天后才能用？”: an
    // `ok` measurement with `retryAtMs` eight days out, because an older build
    // read a `Retry-After` header on a 200 as a lockout. Every consumer reads
    // through this function, so healing here fixes the card and the panel at
    // once — and the next write persists the healed shape.
    await writeFile(
      workbuddyPoolStorePath('cn'),
      JSON.stringify({
        version: 1,
        probes: {
          alpha: {
            outcome: 'ok',
            atMs: 7,
            retryAtMs: 1_800_000_600_000,
            source: 'test-batch',
            modelId: 'deepseek-v4.1-flash',
          },
        },
      }),
      'utf8',
    )
    const alpha = (await readPoolProbes('cn'))['alpha']
    expect(alpha?.outcome).toBe('ok')
    expect(alpha?.retryAtMs).toBeUndefined()
    // The measurement itself is NOT discarded: only the invented wait goes.
    expect(alpha?.modelId).toBe('deepseek-v4.1-flash')
  })

  it('does not inherit an older wait onto a fresh success', async () => {
    // `mergePoolProbe` inherits `retryAtMs` when an update states none. That rule
    // is right for a limited account and wrong for a success: it would keep
    // resurrecting the eight-day “之后可再用” after the read-time heal removed it.
    await writeFile(
      workbuddyPoolStorePath('cn'),
      JSON.stringify({
        version: 1,
        probes: { alpha: { outcome: 'rate-limited', atMs: 7, retryAtMs: 1_800_000_600_000 } },
      }),
      'utf8',
    )
    await writePoolProbes('cn', { alpha: { outcome: 'ok', atMs: 8 } })
    const alpha = (await readPoolProbes('cn'))['alpha']
    expect(alpha?.outcome).toBe('ok')
    expect(alpha?.retryAtMs).toBeUndefined()
  })

  it('keeps inheriting a wait for an account that is still limited', async () => {
    // The guard is scoped to `ok`. A limited record must keep its stated time
    // across a later write that does not restate it — that inheritance is what
    // stops the pool re-testing an exhausted account every 30 minutes.
    await writeFile(
      workbuddyPoolStorePath('cn'),
      JSON.stringify({
        version: 1,
        probes: { alpha: { outcome: 'out-of-credit', atMs: 7, retryAtMs: 1_800_000_600_000 } },
      }),
      'utf8',
    )
    await writePoolProbes('cn', { alpha: { outcome: 'out-of-credit', atMs: 8 } })
    expect((await readPoolProbes('cn'))['alpha']?.retryAtMs).toBe(1_800_000_600_000)
  })

  it('writes nothing for an empty update', async () => {
    await writePoolProbes('cn', {})
    await expect(readFile(workbuddyPoolStorePath('cn'), 'utf8')).rejects.toThrow()
  })

  it('contains no token material', async () => {
    // The store holds measurements only. A credential leaking in here would be
    // a real disclosure, so the file's shape is asserted rather than assumed.
    await writePoolProbes('cn', { alpha: { outcome: 'ok', atMs: 1 } })
    const raw = await readFile(workbuddyPoolStorePath('cn'), 'utf8')
    expect(raw).not.toContain('token')
    expect(raw).not.toContain('refresh')
    expect(raw).not.toContain('accessToken')
  })

  it('survives a corrupt file by reporting nothing measured', async () => {
    await writeFile(workbuddyPoolStorePath('cn'), '{ not json', 'utf8')
    expect(await readPoolProbes('cn')).toEqual({})
  })

  it('ignores a document from an unknown format version', async () => {
    // A future format must not be read as if it were this one.
    await writeFile(
      workbuddyPoolStorePath('cn'),
      JSON.stringify({ version: 99, probes: { alpha: { outcome: 'ok', atMs: 1 } } }),
      'utf8',
    )
    expect(await readPoolProbes('cn')).toEqual({})
  })

  it('skips individual malformed rows without discarding the good ones', async () => {
    await writeFile(
      workbuddyPoolStorePath('cn'),
      JSON.stringify({
        version: 1,
        probes: {
          good: { outcome: 'ok', atMs: 1 },
          bad: { outcome: 'ok' },
          worse: 'nonsense',
          '': { outcome: 'ok', atMs: 3 },
        },
      }),
      'utf8',
    )
    expect(Object.keys(await readPoolProbes('cn'))).toEqual(['good'])
  })

  it('round-trips the writer, so a record can say what produced it', async () => {
    // The field this whole change exists for: without it, a user who watched an
    // account measure `ok` and later found it limited had no way to tell a newer
    // live failure from an older value somehow winning.
    await writePoolProbes('cn', { alpha: { outcome: 'ok', atMs: 1, source: 'test-batch' } })
    expect((await readPoolProbes('cn'))['alpha']).toEqual({ outcome: 'ok', atMs: 1, source: 'test-batch' })
  })

  it('keeps a record written before the source field existed', async () => {
    // Backward compatibility is the contract that makes this addition safe: an
    // old file must stay readable, and the absent field must read as "unknown"
    // rather than being invented.
    await writeFile(
      workbuddyPoolStorePath('cn'),
      JSON.stringify({ version: 1, probes: { alpha: { outcome: 'ok', atMs: 1, message: 'credit 0.01' } } }),
      'utf8',
    )
    expect(await readPoolProbes('cn')).toEqual({
      alpha: { outcome: 'ok', atMs: 1, message: 'credit 0.01' },
    })
  })

  it('preserves a measurement whose source label is one this build does not know', async () => {
    // A newer build may write a third source. Dropping the whole record would
    // silently discard a real measurement — the account would show as untested
    // and become a billing candidate again on the strength of a lost label. The
    // measurement survives; only the unrecognised label is dropped.
    await writeFile(
      workbuddyPoolStorePath('cn'),
      JSON.stringify({
        version: 1,
        probes: { alpha: { outcome: 'rate-limited', atMs: 5, source: 'some-future-writer' } },
      }),
      'utf8',
    )
    const probes = await readPoolProbes('cn')
    expect(probes['alpha']?.outcome).toBe('rate-limited')
    expect(probes['alpha']?.atMs).toBe(5)
    expect(probes['alpha']?.source).toBeUndefined()
  })

  it('never throws when the write target is unusable', async () => {
    // A failed write loses only the newest measurements; the batch's results
    // are still valid and must not be turned into an error by persistence.
    delete process.env['DSH_HOME']
    process.env['DSH_HOME'] = join(home, 'a-file-not-a-directory')
    await writeFile(process.env['DSH_HOME'], 'x', 'utf8')
    await expect(writePoolProbes('cn', { alpha: { outcome: 'ok', atMs: 1 } })).resolves.toBeUndefined()
  })
})

describe('mergePoolProbe: a transport blip must not downgrade a conclusive verdict (#339)', () => {
  const transport = { outcome: 'unavailable' as const, atMs: 100, retryAtMs: 160_000, source: 'test-batch' as const }

  for (const conclusive of ['out-of-credit', 'credential-rejected', 'account-restricted'] as const) {
    it(`keeps ${conclusive} with its reset time over a 60s transport record`, () => {
      const prior = { outcome: conclusive, atMs: 1, retryAtMs: 1_800_000_000_000, message: 'conclusive' }
      expect(mergePoolProbe(prior, transport)).toBe(prior)
    })
  }

  it('still lets a transport record overwrite a stale ok/rate-limited row', () => {
    // The guard is narrow: only CONCLUSIVE verdicts are protected. An `ok` or a
    // `rate-limited` row can legitimately be superseded by a real network failure.
    expect(mergePoolProbe({ outcome: 'ok', atMs: 1 }, transport)).toEqual(transport)
    expect(mergePoolProbe({ outcome: 'rate-limited', atMs: 1 }, transport)).toEqual(transport)
  })

  it('does not protect against a non-transport unavailable (5xx has no retryAtMs)', () => {
    const prior = { outcome: 'out-of-credit' as const, atMs: 1, retryAtMs: 1_800_000_000_000 }
    const fivexx = { outcome: 'unavailable' as const, atMs: 100, source: 'live-request' as const }
    // The guard is keyed on the transport shape (unavailable + retryAtMs), so a
    // 5xx still supersedes the conclusion — its own retryAtMs inheritance is a
    // separate, pre-existing behaviour. Assert only that the guard did not fire.
    expect(mergePoolProbe(prior, fivexx)?.outcome).toBe('unavailable')
  })
})


describe('shared balance and rotation state (#411)', () => {
  const credits = { total: 123, expiringSoon: 0 }

  it('round-trips balance readings and ignores older writes', async () => {
    await writePoolCredits('cn', [{ accountId: 'alpha', atMs: 100, credits }])
    await writePoolCredits('cn', [{ accountId: 'alpha', atMs: 90, credits: { total: 1, expiringSoon: 0 } }])
    expect((await readPoolCredits('cn'))['alpha']).toEqual({ atMs: 100, credits })
  })

  it('preserves shared fields when probes are written or reconciled', async () => {
    await writePoolCredits('cn', [{ accountId: 'alpha', atMs: 100, credits }])
    await writePoolRotation('cn', 'alpha', 101)
    await writePoolProbes('cn', { alpha: { outcome: 'ok', atMs: 102 } })
    expect((await readPoolCredits('cn'))['alpha']?.credits).toEqual(credits)
    expect((await readPoolRotation('cn'))?.accountId).toBe('alpha')
    await writePoolProbes('cn', { alpha: { outcome: 'out-of-credit', atMs: 103 } })
    await reconcilePoolCredits('cn', [{ accountId: 'alpha', startedAtMs: 104, total: 20 }])
    expect((await readPoolCredits('cn'))['alpha']?.credits).toEqual(credits)
    expect((await readPoolRotation('cn'))?.accountId).toBe('alpha')
  })

  it('keeps the newest shared rotation and supports clearing it', async () => {
    await writePoolRotation('cn', 'alpha', 100)
    await writePoolRotation('cn', 'beta', 90)
    expect((await readPoolRotation('cn'))?.accountId).toBe('alpha')
    await writePoolRotation('cn', '', 101)
    expect((await readPoolRotation('cn'))?.accountId).toBe('')
  })
})
