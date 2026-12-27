/**
 * ISSUE #553 — Windows 版本化安装下的 SDK 自动发现。
 *
 * createTuringSdk 曾把默认 existsSync 显式传进 discoverInstalledSdkDir，后者据此
 * 构造只有 exists 的版本化探针，于是 activation.record/versions 校正被静默跳过。
 * 这里分别钉住自动发现、注入完整文件系统缝、只注入 exists 不读真实文件三条边界。
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTuringSdk, discoverInstalledSdkDir } from '../src/turing-sdk.ts'

const fsFixture = vi.hoisted(() => ({
  files: {} as Record<string, string>,
  dirs: {} as Record<string, string[]>,
  fileReads: 0,
  dirReads: 0,
}))

// 只替换 Node 的真实文件读取面；其它导出保留，测试仍可写临时假 worker。
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    existsSync: (path: string) => String(path) in fsFixture.files,
    readFileSync: (path: string) => {
      fsFixture.fileReads += 1
      const value = fsFixture.files[String(path)]
      if (value === undefined) throw new Error('fixture file not found')
      return value
    },
    readdirSync: (path: string) => {
      fsFixture.dirReads += 1
      const value = fsFixture.dirs[String(path)]
      if (value === undefined) throw new Error('fixture directory not found')
      return value
    },
  }
})

const HOME = 'C:\\Users\\<you>'
const ROOT = `${HOME}\\AppData\\Local\\Programs\\WorkBuddyAI`
const STUB = `${ROOT}\\WorkBuddyAI.exe`
const VERSION = `${ROOT}\\versions\\5.13.2`
const SDK = `${VERSION}\\resources\\app.asar.unpacked\\native\\turing-sdk`

const FAKE_WORKER = `'use strict'
process.stdout.write(JSON.stringify({ ok: true, supported: true, node: '22.22.2' }) + '\\n')
`

let workerRoot: string
let worker: string

beforeEach(async () => {
  fsFixture.files = {
    [STUB]: '',
    [`${VERSION}\\WorkBuddy-app.exe`]: '',
    [`${VERSION}\\WorkBuddyAI-app.exe`]: '',
    [`${VERSION}\\resources\\app.asar`]: '',
    [`${SDK}\\build\\Release\\turing_sdk.node`]: '',
  }
  fsFixture.dirs = { [`${ROOT}\\versions`]: ['5.13.2'] }
  fsFixture.fileReads = 0
  fsFixture.dirReads = 0
  workerRoot = await mkdtemp(join(tmpdir(), 'issue553-sdk-'))
  worker = join(workerRoot, 'worker.cjs')
  await writeFile(worker, FAKE_WORKER, 'utf8')
})

afterEach(async () => {
  await rm(workerRoot, { recursive: true, force: true })
})

function discoveryOptions() {
  return {
    platform: 'win32',
    home: HOME,
    env: { WORKBUDDY_APP_EXECUTABLE: STUB },
    readRegistryAppPath: () => undefined,
  }
}

function injectedProbe() {
  return {
    exists: (path: string) => path in fsFixture.files,
    readFile: (path: string) => fsFixture.files[path],
    readDir: (path: string) => fsFixture.dirs[path] ?? [],
  }
}

describe('versioned Windows SDK discovery (#553)', () => {
  it('automatic discovery uses the complete real filesystem probe', () => {
    expect(discoverInstalledSdkDir(discoveryOptions())).toBe(SDK)
    expect(fsFixture.fileReads).toBeGreaterThan(0)
    expect(fsFixture.dirReads).toBeGreaterThan(0)
  })

  it('an injected exists/readFile/readDir probe finds the international versioned SDK', () => {
    const probe = injectedProbe()
    expect(discoverInstalledSdkDir({
      ...discoveryOptions(),
      ...probe,
    })).toBe(SDK)
    expect(fsFixture.fileReads).toBe(0)
    expect(fsFixture.dirReads).toBe(0)
  })

  it('an exists-only test seam never falls back to real metadata reads', () => {
    expect(discoverInstalledSdkDir({
      ...discoveryOptions(),
      exists: path => path in fsFixture.files,
    })).toBeUndefined()
    expect(fsFixture.fileReads).toBe(0)
    expect(fsFixture.dirReads).toBe(0)
  })

  it('createTuringSdk automatic discovery reaches the versioned SDK', async () => {
    const sdk = createTuringSdk({
      ...discoveryOptions(),
      worker,
      arch: 'x64',
      enabled: true,
      now: () => 0,
    })
    const info = await sdk.info()
    expect(info.state).toBe('ready')
    expect(info.path).toBe(SDK)
    expect(fsFixture.fileReads).toBeGreaterThan(0)
    expect(fsFixture.dirReads).toBeGreaterThan(0)
  })

  it('createTuringSdk keeps injected filesystem reads inside the test seam', async () => {
    const sdk = createTuringSdk({
      ...discoveryOptions(),
      ...injectedProbe(),
      worker,
      arch: 'x64',
      enabled: true,
      now: () => 0,
    })
    const info = await sdk.info()
    expect(info.state).toBe('ready')
    expect(info.path).toBe(SDK)
    expect(fsFixture.fileReads).toBe(0)
    expect(fsFixture.dirReads).toBe(0)
  })
})
