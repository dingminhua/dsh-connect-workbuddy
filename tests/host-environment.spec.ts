import { describe, expect, it } from 'vitest'
import {
  createWslHostEnvironment,
  nativeHostEnvironment,
  parseDrvfsMounts,
  resolveHostEnvironment,
  windowsUserHomes,
} from '../src/host-environment.ts'

/**
 * 宿主环境的解析点（issue #334）。
 *
 * 这些用例全部靠注入的 `/proc/mounts` 内容与目录列表断言，**不读本机文件系统**：
 * 同一个断言必须在这台机器的 WSL 上、在 CI 的 ubuntu 上、在 macOS 上给出同一个
 * 结果（RELEASING.md §2.5）。任何"跑测试的机器是什么平台"式的期望都会被拒绝。
 */

/** 真实 WSL2 上 `/proc/mounts` 的形状（`\134` 是挂载源里 `\` 的八进制转义）。 */
const WSL_MOUNTS = [
  'drivers /usr/lib/wsl/drivers 9p ro,nosuid,nodev,noatime,aname=drivers 0 0',
  'C:\\134 /mnt/c 9p rw,noatime,aname=drvfs;path=C:\\;uid=1000;gid=1000 0 0',
  'D:\\134 /mnt/d 9p rw,noatime,aname=drvfs;path=D:\\;uid=1000;gid=1000 0 0',
  '/dev/sdc / ext4 rw,relatime 0 0',
].join('\n')

/** `/etc/wsl.conf` 改过 automount 根的机器。 */
const CUSTOM_ROOT_MOUNTS = 'C:\\134 /windows/c 9p rw,aname=drvfs;path=C:\\;uid=1000 0 0'

function wslHost(): ReturnType<typeof createWslHostEnvironment> {
  const driveMounts = parseDrvfsMounts(WSL_MOUNTS)
  return createWslHostEnvironment({
    env: { WSL_DISTRO_NAME: 'Ubuntu-24.04' },
    driveMounts,
    userHomes: ['/mnt/c/Users/<you>', '/mnt/d/Users/<you>'],
  })
}

describe('parseDrvfsMounts', () => {
  it('每个 Windows 盘符与它的挂载点成对取出，别的挂载忽略', () => {
    expect(parseDrvfsMounts(WSL_MOUNTS)).toEqual([
      { drive: 'C', mount: '/mnt/c' },
      { drive: 'D', mount: '/mnt/d' },
    ])
  })

  it('自定义 automount 根不会退回 /mnt/c', () => {
    expect(parseDrvfsMounts(CUSTOM_ROOT_MOUNTS)).toEqual([{ drive: 'C', mount: '/windows/c' }])
  })

  it('挂载点里的 proc(5) 八进制转义会解码（带空格的 automount 根）', () => {
    // `/etc/wsl.conf` 的 `root = /windows drives`：不解码就会拿字面量 `\040`
    // 去 readdir 与前缀匹配，凭据/exe/SDK 会全部静默降级成空。
    const mounts = parseDrvfsMounts('C:\\134 /windows\\040drives/c 9p rw,aname=drvfs;path=C:\\;uid=1000 0 0')
    expect(mounts).toEqual([{ drive: 'C', mount: '/windows drives/c' }])
    const host = createWslHostEnvironment({
      env: { WSL_DISTRO_NAME: 'Ubuntu-24.04' },
      driveMounts: mounts,
      userHomes: [],
    })
    expect(host.windowsPathOf('/windows drives/c/Users/<you>')).toBe('C:/Users/<you>')
  })

  it('没有 drvfs 条目时返回空数组', () => {
    expect(parseDrvfsMounts('/dev/sdc / ext4 rw 0 0')).toEqual([])
  })
})

describe('windowsUserHomes', () => {
  it('跳过 Public / Default 这类系统项', () => {
    const homes = windowsUserHomes(parseDrvfsMounts(WSL_MOUNTS), path =>
      path === '/mnt/c/Users' ? ['<you>', 'Public', 'Default', 'Default User'] : ['<you>'],
    )
    expect(homes).toEqual(['/mnt/c/Users/<you>', '/mnt/d/Users/<you>'])
  })

  it('目录读不到时不抛错，直接跳过该盘', () => {
    expect(windowsUserHomes(parseDrvfsMounts(WSL_MOUNTS), () => { throw new Error('EACCES') })).toEqual([])
  })
})

describe('createWslHostEnvironment', () => {
  it('凭据目录来自 Windows 侧用户目录的 Local 与 Roaming', () => {
    expect(wslHost().desktopAuthDirs()).toEqual([
      '/mnt/c/Users/<you>/AppData/Local/CodeBuddyExtension/Data/Public/auth',
      '/mnt/c/Users/<you>/AppData/Roaming/CodeBuddyExtension/Data/Public/auth',
      '/mnt/d/Users/<you>/AppData/Local/CodeBuddyExtension/Data/Public/auth',
      '/mnt/d/Users/<you>/AppData/Roaming/CodeBuddyExtension/Data/Public/auth',
    ])
  })

  it('可执行文件候选覆盖系统级目录与用户级目录，且跨盘符', () => {
    const candidates = wslHost().appExecutableCandidates()
    expect(candidates).toContain('/mnt/c/Program Files/WorkBuddy/WorkBuddy.exe')
    expect(candidates).toContain('/mnt/c/Program Files (x86)/WorkBuddy/WorkBuddyAI.exe')
    expect(candidates).toContain('/mnt/c/Users/<you>/AppData/Local/Programs/WorkBuddy/WorkBuddy.exe')
    expect(candidates).toContain('/mnt/d/Users/<you>/AppData/Local/WorkBuddyAI/WorkBuddyAI.exe')
  })

  it('Linux 路径与 Windows 路径可双向对应', () => {
    const host = wslHost()
    expect(host.windowsPathOf('/mnt/c/Users/<you>/AppData/Local')).toBe('C:/Users/<you>/AppData/Local')
    expect(host.windowsPathOf('/mnt/d/WorkBuddy')).toBe('D:/WorkBuddy')
    expect(host.windowsPathOf('/mnt/c')).toBe('C:/')
    expect(host.windowsPathOf('/home/<you>/.config')).toBeUndefined()
  })

  it('worker 脚本转成 Windows 进程可读的 UNC 路径', () => {
    expect(wslHost().uncPathOf('/home/<you>/.dsh/worker.cjs'))
      .toBe('\\\\wsl.localhost\\Ubuntu-24.04\\home\\<you>\\.dsh\\worker.cjs')
  })

  it('WSLENV 只列调用方点名的变量', () => {
    expect(wslHost().crossBoundaryEnv(['ELECTRON_RUN_AS_NODE']))
      .toEqual({ WSLENV: 'ELECTRON_RUN_AS_NODE' })
    expect(wslHost().crossBoundaryEnv([])).toBeUndefined()
  })

  it('SDK 目录按 win32 的安装形状从 exe 推出', () => {
    expect(wslHost().sdkDirFromExecutable('/mnt/c/Program Files/WorkBuddy/WorkBuddy.exe'))
      .toBe('/mnt/c/Program Files/WorkBuddy/resources/app.asar.unpacked/native/turing-sdk')
  })
})

describe('resolveHostEnvironment', () => {
  it('非 linux 平台恒为 native', () => {
    expect(resolveHostEnvironment({ platform: 'win32', env: { WSL_DISTRO_NAME: 'Ubuntu-24.04' } }).kind).toBe('native')
    expect(resolveHostEnvironment({ platform: 'darwin', env: {} }).kind).toBe('native')
  })

  it('注入的 env 没有 WSL 标记时是 native，且不碰文件系统', () => {
    // 宿主种类只由标记决定：不读 /proc，否则"这台机器是不是 WSL"会成为断言的
    // 隐含输入，同一份用例在 CI 上绿、在开发者自己的 WSL 上红。
    let touched = false
    const host = resolveHostEnvironment({
      platform: 'linux',
      env: {},
      readFile: () => { touched = true; return 'C:\\134 /mnt/c 9p aname=drvfs;path=C:\\ 0 0' },
      readDir: () => { touched = true; return ['<you>'] },
    })
    expect(host.kind).toBe('native')
    expect(touched).toBe(false)
  })

  it('有 WSL 标记时用注入的挂载内容解析宿主', () => {
    const host = resolveHostEnvironment({
      platform: 'linux',
      env: { WSL_DISTRO_NAME: 'Ubuntu-24.04' },
      readFile: path => path === '/proc/mounts' ? WSL_MOUNTS : '',
      readDir: () => ['<you>'],
    })
    expect(host.kind).toBe('wsl')
    expect(host.desktopAuthDirs()).toEqual([
      '/mnt/c/Users/<you>/AppData/Local/CodeBuddyExtension/Data/Public/auth',
      '/mnt/c/Users/<you>/AppData/Roaming/CodeBuddyExtension/Data/Public/auth',
      '/mnt/d/Users/<you>/AppData/Local/CodeBuddyExtension/Data/Public/auth',
      '/mnt/d/Users/<you>/AppData/Roaming/CodeBuddyExtension/Data/Public/auth',
    ])
  })

  it('挂载表读不到时退化成空宿主，而不是抛错', () => {
    const host = resolveHostEnvironment({
      platform: 'linux',
      env: { WSL_DISTRO_NAME: 'Ubuntu-24.04' },
      readFile: () => { throw new Error('ENOENT') },
      readDir: () => [],
    })
    expect(host.kind).toBe('wsl')
    expect(host.desktopAuthDirs()).toEqual([])
    expect(host.appExecutableCandidates()).toEqual([])
  })
})

describe('nativeHostEnvironment', () => {
  it('native 宿主不贡献任何候选项与转换', () => {
    const host = nativeHostEnvironment()
    expect(host.kind).toBe('native')
    expect(host.desktopAuthDirs()).toEqual([])
    expect(host.appExecutableCandidates()).toEqual([])
    expect(host.sdkDirFromExecutable('/x/WorkBuddy.exe')).toBeUndefined()
    expect(host.windowsPathOf('/mnt/c')).toBeUndefined()
    expect(host.uncPathOf('/home/<you>')).toBeUndefined()
    expect(host.crossBoundaryEnv(['ELECTRON_RUN_AS_NODE'])).toBeUndefined()
  })
})
