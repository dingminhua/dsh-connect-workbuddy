/**
 * 路径形状守卫：这些测试把 `node:path.join` 伪造成 `win32.join`，在本机复现
 * Windows runner 上的路径语义（issue #334 CI 回归）。
 *
 * 背景：WSL 宿主产出的凭据目录、exe 候选、SDK 目录都是**POSIX 数据路径**
 * （`/mnt/c/…`）。任何一处把 `posix.join` 写回宿主 `join`，在 Windows runner 上
 * 就会产出 `\mnt\c\…`，让凭据/可执行文件/SDK 全部静默降级为空；而 macOS/Linux
 * 的 `join` 恰好是 posix，本地测试全绿——CI 的 windows-latest 腿因此连红三次
 * （#341、5.36.0 版本提交、#355），本地却一次都没抓到。
 *
 * 本文件让这类回归在`任何`平台上都能被本地测试抓住，不再依赖 CI 的 Windows 腿。
 */
import { describe, expect, it, vi } from 'vitest'

// 把宿主 join 换成 win32.join，模拟「跑在 Windows 上」。posix.join / win32.join
// 保持原样，只有静态 import 的 `join` 被替换——正是要抓的那类误用。
vi.mock('node:path', async () => {
  const actual = await vi.importActual<typeof import('node:path')>('node:path')
  return { ...actual, join: actual.win32.join }
})

import {
  createWslHostEnvironment,
  nativeHostEnvironment,
  parseDrvfsMounts,
  resolveHostEnvironment,
  windowsUserHomes,
} from '../src/host-environment.ts'
import { defaultDesktopAuthDirs } from '../src/auth.ts'
import { workbuddyAppExecutableCandidates } from '../src/at-rest.ts'
import { discoverInstalledSdkDir } from '../src/turing-sdk.ts'

const MOUNTS = 'C:\\134 /mnt/c 9p rw,aname=drvfs;path=C:\\ 0 0'

function wslHost(): ReturnType<typeof createWslHostEnvironment> {
  return createWslHostEnvironment({
    env: { WSL_DISTRO_NAME: 'Ubuntu-24.04' },
    driveMounts: parseDrvfsMounts(MOUNTS),
    userHomes: ['/mnt/c/Users/<you>'],
  })
}

function expectPosix(paths: readonly (string | undefined)[]): void {
  expect(paths.length).toBeGreaterThan(0)
  for (const path of paths) {
    expect(path?.includes('\\'), `POSIX 数据路径里混进反斜杠：${String(path)}`).toBe(false)
  }
}

describe('Windows runner 语义下的 POSIX 数据路径', () => {
  it('windowsUserHomes 产出 POSIX 形状', () => {
    expectPosix(windowsUserHomes(parseDrvfsMounts(MOUNTS), () => ['<you>', 'Public']))
  })

  it('WSL 宿主的凭据目录、exe 候选与 SDK 目录全是 POSIX', () => {
    const host = wslHost()
    expectPosix([
      ...host.desktopAuthDirs(),
      ...host.appExecutableCandidates(),
      host.sdkDirFromExecutable('/mnt/c/Program Files/WorkBuddy/WorkBuddy.exe'),
    ])
  })

  it('resolveHostEnvironment 从挂载表构造的 WSL 宿主也全 POSIX', () => {
    const host = resolveHostEnvironment({
      platform: 'linux',
      env: { WSL_DISTRO_NAME: 'Ubuntu-24.04' },
      readFile: () => MOUNTS,
      readDir: () => ['<you>'],
    })
    expectPosix([...host.desktopAuthDirs(), ...host.appExecutableCandidates()])
  })

  it('linux 的 XDG 候选（native 与 WSL 追加）全是 POSIX', () => {
    for (const host of [nativeHostEnvironment(), wslHost()]) {
      expectPosix(defaultDesktopAuthDirs('linux', '/home/<you>', {}, host))
    }
  })

  it('workbuddyAppExecutableCandidates 的 linux+WSL 分支全是 POSIX', () => {
    expectPosix(workbuddyAppExecutableCandidates('linux', '/home/<you>', {}, undefined, wslHost()))
  })

  it('discoverInstalledSdkDir 的 WSL 链路产出 POSIX SDK 目录', () => {
    const exe = '/mnt/c/Users/<you>/AppData/Local/Programs/WorkBuddy/WorkBuddy.exe'
    const sdk = '/mnt/c/Users/<you>/AppData/Local/Programs/WorkBuddy/resources/app.asar.unpacked/native/turing-sdk'
    const dir = discoverInstalledSdkDir({
      platform: 'linux',
      env: { WSL_DISTRO_NAME: 'Ubuntu-24.04' },
      home: '/home/<you>',
      host: wslHost(),
      exists: path => path === exe || path === `${sdk}/build/Release/turing_sdk.node`,
    })
    expect(dir).toBe(sdk)
  })
})
