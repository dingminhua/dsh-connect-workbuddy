/**
 * #448 第四轮 review #2：pruneLedgerFiles 必须与 writeLedgerDay 用同一把锁，
 * 且在锁内重读，删除也要走锁。早期实现在锁外读、锁外算 kept、锁内写旧快照，
 * 整文件删除甚至完全绕过锁——与并发 poll 竞态会丢样本。
 *
 * 这里用 mock 的 withFileLock 同时做两件事：记录每个被锁的路径；在 operation
 * 执行前注入一个新样本（模拟刚拿到锁提交的并发 writer）。于是：
 *   - 旧实现：锁外先读到旧快照，注入的新样本随后被旧快照覆盖 → 丢失；删除路径
 *     根本不调用 withFileLock → 锁路径里没有该删除文件。
 *   - 新实现：锁内重读，看到注入的新样本并保留；删除路径也先加锁。
 * 两条断言各自咬住一个缺陷。
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  lockPaths: [] as string[],
  injectInto: undefined as string | undefined,
  freshDay: undefined as unknown,
}))

vi.mock('../src/host-peers.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/host-peers.ts')>()
  const fs = await import('node:fs/promises')
  return {
    ...actual,
    withFileLock: async (
      filename: string,
      operation: () => Promise<unknown>,
      options?: unknown,
    ): Promise<unknown> => {
      state.lockPaths.push(filename)
      if (filename === state.injectInto && state.freshDay !== undefined) {
        const raw = await fs.readFile(filename, 'utf8')
        const doc = JSON.parse(raw) as { days: unknown[] }
        doc.days.push(state.freshDay)
        await fs.writeFile(filename, JSON.stringify(doc))
      }
      return actual.withFileLock(filename, operation, options as never)
    },
  }
})

import { pruneLedgerFiles } from '../src/ledger-store.ts'
import type { LedgerDay } from '../src/ledger-store.ts'

const ACCOUNT = 'a'.repeat(24)
const TODAY = Date.UTC(2026, 0, 15, 12)
const daysBack = (n: number) => new Date(TODAY - n * 86_400_000).toISOString().slice(0, 10)
const day = (date: string): LedgerDay => ({
  day: date, atMs: Date.parse(`${date}T12:00:00Z`), total: 100, dailyPkgCount: 0, dailyPkgSum: 0,
})

let home: string
let previousHome: string | undefined
beforeEach(async () => {
  previousHome = process.env.DSH_HOME
  home = await mkdtemp(join(tmpdir(), 'wb-prune-race-'))
  process.env.DSH_HOME = home
  state.lockPaths = []
  state.injectInto = undefined
  state.freshDay = undefined
})
afterEach(async () => {
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  await rm(home, { recursive: true, force: true })
})

async function writeRaw(name: string, days: LedgerDay[]): Promise<string> {
  const path = join(home, name)
  await writeFile(path, `${JSON.stringify({ version: 1, days })}\n`, 'utf8')
  return path
}

describe('pruneLedgerFiles 并发 (#448 review #2)', () => {
  it('删除整文件也走与 writeLedgerDay 相同的锁', async () => {
    const path = await writeRaw(`.workbuddy-ledger.cn.${ACCOUNT}.json`, [day(daysBack(90))])
    const deleted = await pruneLedgerFiles(TODAY)
    expect(deleted).toBe(1)
    expect(state.lockPaths).toContain(path)
    expect(await readFile(path, 'utf8').catch(() => null)).toBeNull()
  })

  it('锁内重读，保留并发提交的新样本而不被旧快照覆盖', async () => {
    const name = `.workbuddy-ledger.cn.${ACCOUNT}.json`
    await writeRaw(name, [day(daysBack(90)), day(daysBack(1))])
    // 在 prune 的 withFileLock 回调执行前注入「今天」的样本。
    state.injectInto = join(home, name)
    state.freshDay = day(daysBack(0))
    await pruneLedgerFiles(TODAY)
    const kept = JSON.parse(await readFile(join(home, name), 'utf8')).days as { day: string }[]
    expect(kept.map(d => d.day)).toContain(daysBack(0))
    expect(kept.map(d => d.day)).not.toContain(daysBack(90))
  })

  it('atMs 胜出：并发注入的同一天旧样本不能覆盖新样本', async () => {
    const name = `.workbuddy-ledger.cn.${ACCOUNT}.json`
    const fresh = day(daysBack(1))
    await writeRaw(name, [{ ...fresh, atMs: fresh.atMs + 1000, total: 999 }])
    state.injectInto = join(home, name)
    state.freshDay = { ...fresh, atMs: fresh.atMs - 1000, total: 1 }
    await pruneLedgerFiles(TODAY)
    const kept = JSON.parse(await readFile(join(home, name), 'utf8')).days as { total: number }[]
    expect(kept[0]!.total).toBe(999)
  })
})
