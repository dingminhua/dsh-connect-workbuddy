/**
 * Issue #472: a long-running host must notice when the desktop app rotates its
 * build-time at-rest key. The retry is gated by the envelope key id so a corrupt
 * same-key file does not spawn the app on every scan (#77).
 */
import { createCipheriv, createHash } from 'node:crypto'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkBuddyCredentialStore } from '../src/auth.ts'
import { deriveAtRestKeyId } from '../src/at-rest.ts'

const encoder = new TextEncoder()
const DAY = 86_400_000
let root: string
let authDir: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'wb-key-rotation-'))
  authDir = join(root, 'auth')
  await mkdir(authDir, { recursive: true })
  vi.stubEnv('DSH_HOME', root)
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

function uint32(value: number): Buffer {
  const bytes = Buffer.allocUnsafe(4)
  bytes.writeUint32BE(value)
  return bytes
}
function prefixed(value: string): Buffer {
  const bytes = Buffer.from(value, 'utf8')
  return Buffer.concat([uint32(bytes.length), bytes])
}
function seal(plaintext: string, secret: string): object {
  const key = createHash('sha256').update(secret, 'utf8').digest()
  const keyId = deriveAtRestKeyId(key)
  const nonce = Buffer.alloc(12, 7)
  const aad = Buffer.concat([
    Buffer.from('WB-AAD\0', 'ascii'), Buffer.from([1]), prefixed('WBEV1'),
    prefixed('sym-v1'), uint32(1), prefixed(keyId), Buffer.from([2]),
    Buffer.from([0]), Buffer.from([0]),
  ])
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 })
  cipher.setAAD(aad)
  const ciphertext = Buffer.concat([cipher.update(encoder.encode(plaintext)), cipher.final()])
  const envelope = {
    suite: 1, keyId, nonce: nonce.toString('base64'),
    authTag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64'),
  }
  return { $wbEncrypted: 1, envelope: Buffer.from(JSON.stringify(envelope)).toString('base64') }
}
async function writeEncrypted(secret: string): Promise<string> {
  const path = join(authDir, 'workbuddy-desktop.info')
  await writeFile(path, JSON.stringify({
    account: { uid: 'uid-1', uin: '100000000001', nickname: 'Fixture' },
    auth: {
      accessToken: seal('token-new', secret), refreshToken: seal('refresh-new', secret),
      domain: 'www.codebuddy.cn', expiresAt: Date.now() + DAY,
    },
  }))
  return path
}
function storeWith(resolveAtRestKey: () => Promise<Buffer | undefined>): WorkBuddyCredentialStore {
  return new WorkBuddyCredentialStore({
    region: 'cn', authDirs: [authDir], vaultDir: join(root, 'vault'),
    refresh: async () => ({ accessToken: 'never' }), resolveAtRestKey,
  })
}

describe('at-rest key rotation (#472)', () => {
  it('retries once with a fresh key when the envelope key id changed', async () => {
    await writeEncrypted('secret-B')
    const resolver = vi.fn()
      .mockResolvedValueOnce(createHash('sha256').update('secret-A', 'utf8').digest())
      .mockResolvedValueOnce(createHash('sha256').update('secret-B', 'utf8').digest())
    const store = storeWith(resolver)
    const accounts = await store.accounts()
    expect(resolver).toHaveBeenCalledTimes(2)
    expect(accounts).toHaveLength(1)
    expect(accounts[0]).toMatchObject({ source: 'desktop' })
    expect((await store.current())?.accessToken).toBe('token-new')
  })

  it('does not refresh the key for a same-key corrupt envelope', async () => {
    const path = await writeEncrypted('secret-A')
    const document = JSON.parse(await (await import('node:fs/promises')).readFile(path, 'utf8')) as {
      auth: { accessToken: { envelope: string } }
    }
    const envelope = JSON.parse(Buffer.from(document.auth.accessToken.envelope, 'base64').toString('utf8')) as {
      ciphertext: string
    }
    envelope.ciphertext = `${envelope.ciphertext.slice(0, -4)}AAAA`
    document.auth.accessToken.envelope = Buffer.from(JSON.stringify(envelope)).toString('base64')
    await writeFile(path, JSON.stringify(document))
    const resolver = vi.fn(async () => createHash('sha256').update('secret-A', 'utf8').digest())
    expect(await storeWith(resolver).accounts()).toEqual([])
    expect(resolver).toHaveBeenCalledTimes(1)
  })

  it('fails closed when the fresh key is still wrong', async () => {
    await writeEncrypted('secret-B')
    const resolver = vi.fn()
      .mockResolvedValueOnce(createHash('sha256').update('secret-A', 'utf8').digest())
      .mockResolvedValueOnce(createHash('sha256').update('secret-C', 'utf8').digest())
    expect(await storeWith(resolver).accounts()).toEqual([])
    expect(resolver).toHaveBeenCalledTimes(2)
  })

  it('keeps the normal matching-key path at one lookup', async () => {
    await writeEncrypted('secret-A')
    const resolver = vi.fn(async () => createHash('sha256').update('secret-A', 'utf8').digest())
    const accounts = await storeWith(resolver).accounts()
    expect(accounts).toHaveLength(1)
    expect(resolver).toHaveBeenCalledTimes(1)
  })
})
