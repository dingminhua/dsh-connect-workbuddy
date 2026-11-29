import { describe, expect, it } from 'vitest'
import {
  createWslHostEnvironment,
  nativeHostEnvironment,
  parseDrvfsMounts,
} from '../src/host-environment.ts'
import { atRestSpawnEnv, workbuddyAppExecutableCandidates } from '../src/at-rest.ts'
import { defaultDesktopAuthDirs } from '../src/auth.ts'
import { workerSpawnPlan } from '../src/turing-sdk.ts'

/**
 * WSL 宿主下的接线（issue #334）。
 *
 * 断言只依赖注入的宿主描述与候选列表，不读本机文件系统、不 spawn 子进程：
 * 同一份用例要在 CI 的 ubuntu、macOS 与本机 WSL 上给出同一个结果。
 */

const WORKER = '/home/<you>/.dsh/profiles/web/node_modules/dsh-connect-workbuddy/native/turing-sdk/worker.cjs'
const WSL_SDK_DIR = '/mnt/c/Program Files/WorkBuddy/resources/app.asar.unpacked/native/turing-sdk'
const WSL_EXE = '/mnt/c/Program Files/WorkBuddy/WorkBuddy.exe'

function wslHost(): ReturnType<typeof createWslHostEnvironment> {
  return createWslHostEnvironment({
    env: { WSL_DISTRO_NAME: 'Ubuntu-24.04' },
    driveMounts: parseDrvfsMounts('C:\\134 /mnt/c 9p rw,aname=drvfs;path=C:\\;uid=1000 0 0'),
    userHomes: ['/mnt/c/Users/<you>'],
  })
}

describe('workerSpawnPlan', () => {
  it('非 WSL 时保持执行平台的 Node 与原始路径', () => {
    const plan = workerSpawnPlan({
      dir: '/opt/WorkBuddy/resources/app.asar.unpacked/native/turing-sdk',
      worker: WORKER,
      host: nativeHostEnvironment(),
      execPath: '/usr/bin/node',
    })
    expect(plan).toEqual({
      runtime: '/usr/bin/node',
      script: WORKER,
      sdkDir: '/opt/WorkBuddy/resources/app.asar.unpacked/native/turing-sdk',
      crossBoundaryEnv: undefined,
    })
  })

  it('WSL 时换成桌面端 exe 作运行时，路径转成 Windows / UNC 形式', () => {
    const plan = workerSpawnPlan({
      dir: WSL_SDK_DIR,
      worker: WORKER,
      host: wslHost(),
      execPath: '/usr/bin/node',
      executableCandidates: [WSL_EXE],
    })
    expect(plan.runtime).toBe(WSL_EXE)
    expect(plan.sdkDir).toBe('C:/Program Files/WorkBuddy/resources/app.asar.unpacked/native/turing-sdk')
    expect(plan.script).toBe('\\\\wsl.localhost\\Ubuntu-24.04\\home\\<you>\\.dsh\\profiles\\web\\node_modules\\dsh-connect-workbuddy\\native\\turing-sdk\\worker.cjs')
  })

  it('WSL 时 WSLENV 列出全部需要过 interop 边界的变量', () => {
    const plan = workerSpawnPlan({
      dir: WSL_SDK_DIR,
      worker: WORKER,
      host: wslHost(),
      executableCandidates: [WSL_EXE],
    })
    expect(plan.crossBoundaryEnv).toEqual({
      WSLENV: [
        'ELECTRON_RUN_AS_NODE',
        'TURING_SDK_DIR',
        'TURING_CHANNEL_ID',
        'TURING_PRODUCT_NAME',
        'TURING_PRODUCT_VERSION',
        'TURING_TIMEOUT_MS',
        'TURING_KEYCHAIN_STORAGE',
      ].join(':'),
    })
  })

  it('找不到匹配的桌面端 exe 时退回执行平台的 Node，不把 Windows 路径喂给 Linux', () => {
    const plan = workerSpawnPlan({
      dir: WSL_SDK_DIR,
      worker: WORKER,
      host: wslHost(),
      execPath: '/usr/bin/node',
      executableCandidates: [],
    })
    expect(plan.runtime).toBe('/usr/bin/node')
    expect(plan.sdkDir).toBe(WSL_SDK_DIR)
    expect(plan.crossBoundaryEnv).toBeUndefined()
  })
})

describe('atRestSpawnEnv', () => {
  it('WSL 下 exe 在 Windows 侧时列出 WSLENV', () => {
    const env = atRestSpawnEnv(WSL_EXE, wslHost())
    expect(env['ELECTRON_RUN_AS_NODE']).toBe('1')
    expect(env['WSLENV']).toBe('ELECTRON_RUN_AS_NODE')
  })

  it('非 WSL 时不生成 WSLENV（Windows / macOS 行为不变）', () => {
    const env = atRestSpawnEnv('/Applications/WorkBuddy.app/Contents/MacOS/Electron', nativeHostEnvironment())
    expect(env['ELECTRON_RUN_AS_NODE']).toBe('1')
    expect(env['WSLENV']).toBeUndefined()
  })

  it('WSL 但 exe 在 Linux 文件系统里时不生成 WSLENV', () => {
    const env = atRestSpawnEnv('/home/<you>/bin/wb-wrapper.sh', wslHost())
    expect(env['WSLENV']).toBeUndefined()
  })
})

describe('既有平台分支保持不变', () => {
  it('Linux 凭据目录在 native 宿主下仍是两个 XDG 候选', () => {
    const dirs = defaultDesktopAuthDirs('linux', '/home/<you>', {}, nativeHostEnvironment())
    expect(dirs).toEqual([
      '/home/<you>/.config/CodeBuddyExtension/Data/Public/auth',
      '/home/<you>/.local/share/CodeBuddyExtension/Data/Public/auth',
    ])
  })

  it('WSL 宿主把 Windows 侧凭据目录追加在 XDG 之后', () => {
    const dirs = defaultDesktopAuthDirs('linux', '/home/<you>', {}, wslHost())
    expect(dirs.slice(0, 2)).toEqual([
      '/home/<you>/.config/CodeBuddyExtension/Data/Public/auth',
      '/home/<you>/.local/share/CodeBuddyExtension/Data/Public/auth',
    ])
    expect(dirs.slice(2)).toEqual([
      '/mnt/c/Users/<you>/AppData/Local/CodeBuddyExtension/Data/Public/auth',
      '/mnt/c/Users/<you>/AppData/Roaming/CodeBuddyExtension/Data/Public/auth',
    ])
  })

  it('Linux 在 native 宿主下没有可执行文件候选', () => {
    expect(workbuddyAppExecutableCandidates('linux', '/home/<you>', {}, undefined, nativeHostEnvironment())).toEqual([])
  })

  it('WSL 宿主追加 Windows 侧的可执行文件候选', () => {
    const candidates = workbuddyAppExecutableCandidates('linux', '/home/<you>', {}, undefined, wslHost())
    expect(candidates).toContain('/mnt/c/Program Files/WorkBuddy/WorkBuddy.exe')
    expect(candidates).toContain('/mnt/c/Users/<you>/AppData/Local/Programs/WorkBuddy/WorkBuddy.exe')
  })
})
