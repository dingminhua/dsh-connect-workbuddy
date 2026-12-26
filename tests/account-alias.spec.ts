/**
 * #541 — private local account aliases: pure validation, display labels and
 * the atomic, region-scoped store. All fixtures are synthetic (账号A / 账号B).
 */
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ACCOUNT_ALIAS_MAX,
  aliasVisibleLength,
  normalizeAccountAlias,
  uniqueAlias,
  withCollisionNumber,
} from '../src/account-alias.ts'
import { AccountAliasInputError, accountAliases } from '../src/account-alias-store.ts'
import { accountDisplayLabel, accountDisplayLabels } from '../src/client/account-labels.ts'
import { en, zh, type WorkBuddySettingsKey } from '../src/client/locales.ts'
import { workbuddyAccountId } from '../src/auth.ts'

const A = 'a'.repeat(24)
const B = 'b'.repeat(24)
const C = 'c'.repeat(24)

function translate(locale: Record<string, string>, key: string, params?: Record<string, string | number>): string {
  let text = locale[key] ?? key
  for (const [name, value] of Object.entries(params ?? {})) text = text.replaceAll(`{${name}}`, String(value))
  return text
}
const enT = (key: WorkBuddySettingsKey, params?: Record<string, string | number>): string => translate(en as unknown as Record<string, string>, key, params)
const zhT = (key: WorkBuddySettingsKey, params?: Record<string, string | number>): string => translate(zh as unknown as Record<string, string>, key, params)

const roots: string[] = []
async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'wb-alias-'))
  roots.push(root)
  return root
}
afterEach(async () => {
  while (roots.length > 0) await rm(roots.pop() as string, { recursive: true, force: true })
})

describe('normalizeAccountAlias', () => {
  it('trims outer whitespace and treats blank input as clear', () => {
    expect(normalizeAccountAlias('  工作  ')).toEqual({ ok: true, alias: '工作' })
    expect(normalizeAccountAlias('\u00a0账号A\u00a0')).toEqual({ ok: true, alias: '账号A' })
    expect(normalizeAccountAlias('')).toEqual({ ok: true, alias: null })
    expect(normalizeAccountAlias('   ')).toEqual({ ok: true, alias: null })
    expect(normalizeAccountAlias('Work Account')).toEqual({ ok: true, alias: 'Work Account' })
  })

  it('accepts 1–32 visible characters and rejects 33, by grapheme', () => {
    const ascii32 = 'a'.repeat(ACCOUNT_ALIAS_MAX)
    expect(normalizeAccountAlias(ascii32)).toEqual({ ok: true, alias: ascii32 })
    expect(normalizeAccountAlias('a'.repeat(ACCOUNT_ALIAS_MAX + 1))).toEqual({ ok: false, reason: 'too-long' })
    // 32 emoji (each one grapheme, two UTF-16 code units) are 32 characters.
    const emoji32 = '😀'.repeat(ACCOUNT_ALIAS_MAX)
    expect(aliasVisibleLength(emoji32)).toBe(32)
    expect(normalizeAccountAlias(emoji32)).toEqual({ ok: true, alias: emoji32 })
    expect(normalizeAccountAlias('😀'.repeat(ACCOUNT_ALIAS_MAX + 1))).toEqual({ ok: false, reason: 'too-long' })
    // Combining sequences count as ONE visible character.
    const combining32 = 'e\u0301'.repeat(ACCOUNT_ALIAS_MAX)
    expect(aliasVisibleLength(combining32)).toBe(32)
    expect(normalizeAccountAlias(combining32)).toEqual({ ok: true, alias: combining32 })
    expect(normalizeAccountAlias('e\u0301'.repeat(ACCOUNT_ALIAS_MAX + 1))).toEqual({ ok: false, reason: 'too-long' })
    // Emoji ZWJ sequences keep their joiner; the whole family is one grapheme.
    expect(normalizeAccountAlias('👨‍👩‍👧‍👦')).toEqual({ ok: true, alias: '👨‍👩‍👧‍👦' })
  })

  it('rejects non-strings, control characters and invisible format characters', () => {
    for (const bad of [123, null, undefined, {}, []]) {
      expect(normalizeAccountAlias(bad)).toEqual({ ok: false, reason: 'invalid' })
    }
    for (const bad of ['a\u0000b', 'a\nb', 'a\tb', 'a\rb', 'a\u007fb', 'a\u0085b', 'a\u2028b', 'a\u2029b', '\nAlpha', 'a\u200Bb', 'a\u2060b', 'a\ufeffb', '\uD800']) {
      expect(normalizeAccountAlias(bad), JSON.stringify(bad)).toEqual({ ok: false, reason: 'control' })
    }
  })

  it('rejects bidi controls and overrides wherever they appear', () => {
    for (const bad of [
      'a\u061Cb', 'a\u200Eb', 'a\u200Fb', 'a\u202Ab', 'a\u202Bb', 'a\u202Cb',
      'a\u202Db', 'a\u202Eb', 'a\u2066b', 'a\u2067b', 'a\u2068b', 'a\u2069b', '\u202Eabc',
    ]) {
      expect(normalizeAccountAlias(bad), JSON.stringify(bad)).toEqual({ ok: false, reason: 'bidi' })
    }
  })
})

describe('collision numbering', () => {
  it('appends the next free number and never exceeds 32 visible characters', () => {
    expect(uniqueAlias('Team', new Set())).toBe('Team')
    expect(uniqueAlias('Team', new Set(['Team']))).toBe('Team 2')
    expect(uniqueAlias('Team', new Set(['Team', 'Team 2']))).toBe('Team 3')
    expect(uniqueAlias('Team', new Set(['Team', 'Team 2', 'Team 3']))).toBe('Team 4')
    const long = 'a'.repeat(ACCOUNT_ALIAS_MAX)
    const numbered = withCollisionNumber(long, 2)
    expect(numbered.endsWith(' 2')).toBe(true)
    expect(aliasVisibleLength(numbered)).toBe(ACCOUNT_ALIAS_MAX)
    expect(withCollisionNumber('😀'.repeat(ACCOUNT_ALIAS_MAX), 12).endsWith(' 12')).toBe(true)
    expect(aliasVisibleLength(withCollisionNumber('😀'.repeat(ACCOUNT_ALIAS_MAX), 12))).toBeLessThanOrEqual(ACCOUNT_ALIAS_MAX)
  })
})

describe('accountDisplayLabels (#541 display rule)', () => {
  it('shows the full upstream name, never a masked name', () => {
    const labels = accountDisplayLabels([
      { id: A, accountName: '账号A', ordinal: 1 },
      { id: B, accountName: '账号B', ordinal: 2 },
    ], enT)
    expect(labels.get(A)).toBe('账号A')
    expect(labels.get(B)).toBe('账号B')
    expect([...labels.values()].join('')).not.toContain('*')
  })

  it('composes “alias · full name” and clearing restores the full name', () => {
    const withAlias = accountDisplayLabels([{ id: A, accountName: '账号A', alias: '工作', ordinal: 1 }], zhT)
    expect(withAlias.get(A)).toBe('工作 · 账号A')
    const cleared = accountDisplayLabels([{ id: A, accountName: '账号A', ordinal: 1 }], zhT)
    expect(cleared.get(A)).toBe('账号A')
    // alias + genuinely empty upstream name: the alias alone identifies it.
    expect(accountDisplayLabels([{ id: A, accountName: '', alias: '工作', ordinal: 1 }], zhT).get(A)).toBe('工作')
  })

  it('falls back to the management-list number only when the upstream name is empty', () => {
    // Pool/ranked order is B then A; ordinals come from the management list.
    const labels = accountDisplayLabels([
      { id: B, accountName: '', ordinal: 2 },
      { id: A, accountName: '', ordinal: 1 },
    ], zhT)
    expect(labels.get(A)).toBe('账号 1')
    expect(labels.get(B)).toBe('账号 2')
    const english = accountDisplayLabels([
      { id: B, accountName: '', ordinal: 2 },
      { id: A, accountName: '', ordinal: 1 },
    ], enT)
    expect(english.get(A)).toBe('Account 1')
    expect(english.get(B)).toBe('Account 2')
  })

  it('numbers colliding aliases and colliding final labels in management order', () => {
    const aliases = accountDisplayLabels([
      { id: B, accountName: '账号B', alias: '工作', ordinal: 2 },
      { id: A, accountName: '账号A', alias: '工作', ordinal: 1 },
    ], zhT)
    expect(aliases.get(A)).toBe('工作 · 账号A')
    expect(aliases.get(B)).toBe('工作 2 · 账号B')
    const sameName = accountDisplayLabels([
      { id: A, accountName: '同名', ordinal: 1 },
      { id: B, accountName: '同名', ordinal: 2 },
    ], zhT)
    expect(sameName.get(A)).toBe('同名')
    expect(sameName.get(B)).toBe('同名 2')
  })

  it('keeps raw names on a legacy Host payload with no alias/ordinal fields', () => {
    const labels = accountDisplayLabels([
      { id: A, accountName: '账号A' },
      { id: B, accountName: '' },
    ], zhT)
    expect(labels.get(A)).toBe('账号A')
    expect(labels.get(B)).toBe('未命名账号')
  })

  it('never falls back to an internal account id', () => {
    const labels = accountDisplayLabels([
      { id: A, accountName: '', ordinal: 1 },
    ], zhT)
    const label = accountDisplayLabel(labels, A, '', zhT)
    expect(label).toBe('账号 1')
    expect(label).not.toContain(A)
    expect(accountDisplayLabel(new Map(), A, '', zhT)).toBe('未命名账号')
  })
})

describe('accountAliases store', () => {
  it('keeps regions separate and stores the trimmed alias privately (0600/0700)', async () => {
    const root = await tempRoot()
    const store = accountAliases(root)
    expect(await store.set('cn', A, '  工作  ')).toBe('工作')
    expect(await store.set('global', A, '工作')).toBe('工作')
    expect(await store.set('global', B, '旅行')).toBe('旅行')
    expect(await store.list('cn')).toEqual({ [A]: '工作' })
    expect(await store.list('global')).toEqual({ [A]: '工作', [B]: '旅行' })
    const file = store.filePath
    expect(file.startsWith(root)).toBe(true)
    const fileStat = await stat(file)
    const dirStat = await stat(join(root, 'state', 'workbuddy'))
    expect(fileStat.isFile()).toBe(true)
    expect(dirStat.isDirectory()).toBe(true)
    // Windows stat synthesizes write bits, not the effective file ACL.
    if (process.platform !== 'win32') {
      expect(fileStat.mode & 0o777).toBe(0o600)
      expect(dirStat.mode & 0o777).toBe(0o700)
    }
    const raw = JSON.parse(await readFile(file, 'utf8'))
    expect(raw.version).toBe(1)
  })

  it('numbers a colliding alias inside the region, frees it on change/clear and resets', async () => {
    const root = await tempRoot()
    const store = accountAliases(root)
    expect(await store.set('cn', A, '工作')).toBe('工作')
    expect(await store.set('cn', B, '工作')).toBe('工作 2')
    expect(await store.set('cn', C, '工作')).toBe('工作 3')
    expect(await store.set('cn', B, '工作')).toBe('工作 2')
    // Changing A frees “工作” for a later save; clearing resets to default.
    expect(await store.set('cn', A, '家庭')).toBe('家庭')
    expect(await store.set('cn', C, '工作')).toBe('工作') // C was “工作 3”, now takes the free base
    expect(await store.set('cn', A, '   ')).toBeNull()
    expect(await store.list('cn')).toEqual({ [B]: '工作 2', [C]: '工作' })
    expect(await store.set('cn', A, null)).toBeNull()
    expect((await store.set('cn', A, '工作'))).toBe('工作 3')
  })

  it('refuses invalid input and invalid ids without touching stored aliases', async () => {
    const root = await tempRoot()
    const store = accountAliases(root)
    await store.set('cn', A, '工作')
    for (const [input, reason] of [['a\u0000b', 'control'], ['a\u202Eb', 'bidi'], ['x'.repeat(33), 'too-long'], [42, 'invalid']] as const) {
      await expect(store.set('cn', B, input)).rejects.toMatchObject({ name: AccountAliasInputError.name, reason })
    }
    await expect(store.set('cn', 'not-an-id', '工作')).rejects.toMatchObject({ reason: 'invalid' })
    expect(await store.list('cn')).toEqual({ [A]: '工作' })
  })

  it('clears only the requested account and region, deleting the region key when empty', async () => {
    const root = await tempRoot()
    const store = accountAliases(root)
    await store.set('cn', A, '工作')
    await store.set('cn', B, '旅行')
    await store.set('global', A, '海外')
    expect(await store.remove('cn', A)).toBe(true)
    expect(await store.remove('cn', A)).toBe(false)
    expect(await store.list('cn')).toEqual({ [B]: '旅行' })
    expect(await store.list('global')).toEqual({ [A]: '海外' })
    expect(await store.remove('cn', B)).toBe(true)
    const raw = JSON.parse(await readFile(store.filePath, 'utf8'))
    expect(raw.regions.cn).toBeUndefined()
    expect(raw.regions.global).toEqual({ [A]: '海外' })
  })

  it('serializes concurrent saves without losing any alias', async () => {
    const root = await tempRoot()
    const store = accountAliases(root)
    const ids = Array.from({ length: 12 }, (_, index) => index.toString(16).padStart(24, '0'))
    const results = await Promise.all([
      ...ids.map((id, index) => store.set('cn', id, `账号${index}`)),
      ...ids.map((id, index) => store.set('global', id, `海外${index}`)),
    ])
    expect(results.slice(0, 12)).toEqual(ids.map((_, index) => `账号${index}`))
    expect(results.slice(12)).toEqual(ids.map((_, index) => `海外${index}`))
    const snapshot = await accountAliases(root).snapshot()
    expect(Object.keys(snapshot.cn).sort()).toEqual([...ids].sort())
    expect(Object.keys(snapshot.global).sort()).toEqual([...ids].sort())
    expect(snapshot.cn[ids[0] as string]).toBe('账号0')
    expect(snapshot.global[ids[11] as string]).toBe('海外11')
  })

  it('numbers two concurrent identical aliases deterministically and persists both', async () => {
    const root = await tempRoot()
    const store = accountAliases(root)
    const results = await Promise.all([store.set('cn', A, '同名'), store.set('cn', B, '同名')])
    expect([...results].sort()).toEqual(['同名', '同名 2'])
    expect(Object.values(await store.list('cn')).sort()).toEqual(['同名', '同名 2'])
  })

  it('publishes atomically: no temp/lock residue, and a corrupt file is never silently overwritten', async () => {
    const root = await tempRoot()
    const store = accountAliases(root)
    await store.set('cn', A, '工作')
    await store.set('cn', B, '旅行')
    const dir = join(root, 'state', 'workbuddy')
    expect((await readdir(dir)).sort()).toEqual(['account-aliases.json'])
    const corrupt = '{not-json'
    await writeFile(store.filePath, corrupt, 'utf8')
    await expect(store.list('cn')).rejects.toThrow()
    await expect(store.set('cn', C, '新')).rejects.toThrow()
    expect(await readFile(store.filePath, 'utf8')).toBe(corrupt)
  })

  it('sanitizes malformed entries without dropping valid aliases', async () => {
    const root = await tempRoot()
    const store = accountAliases(root)
    const dir = join(root, 'state', 'workbuddy')
    const { mkdir } = await import('node:fs/promises')
    await mkdir(dir, { recursive: true })
    await writeFile(store.filePath, JSON.stringify({
      version: 1,
      regions: { cn: { 'bad-id': '工作', [A]: ' 有效 ', [B]: 'a\u202Eb' }, global: { [A]: '海外' } },
    }), 'utf8')
    expect(await store.list('cn')).toEqual({ [A]: '有效' })
    expect(await store.set('cn', C, '新增')).toBe('新增')
    expect(await store.list('cn')).toEqual({ [A]: '有效', [C]: '新增' })
    expect(await store.list('global')).toEqual({ [A]: '海外' })
  })

  it('preserves the alias across a token refresh of the same stable account id', async () => {
    const root = await tempRoot()
    const store = accountAliases(root)
    const credential = { uin: '100000000001', uid: 'uid-a', nickname: '账号A', accessToken: 'old-access', refreshToken: 'old-refresh' }
    const id = workbuddyAccountId(credential)
    await store.set('cn', id, '主力')
    const refreshed = { ...credential, accessToken: 'new-access', refreshToken: 'new-refresh' }
    const refreshedId = workbuddyAccountId(refreshed)
    expect(refreshedId).toBe(id)
    expect(await store.list('cn')).toEqual({ [id]: '主力' })
    // Unrelated settings/credential files are not part of the alias document.
    expect((await readdir(join(root, 'state', 'workbuddy'))).sort()).toEqual(['account-aliases.json'])
  })
})
