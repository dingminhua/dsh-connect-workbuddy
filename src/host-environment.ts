import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { posix, win32 } from 'node:path'

/**
 * 「这个进程能使用哪些外部安装、该用哪个运行时执行它们」的唯一解析点（issue #334）。
 *
 * ## 为什么需要这一层
 *
 * `process.platform` 回答的是**执行平台**——这台机器上的文件与进程语义：rename
 * 会不会被占用、子进程要不要 `windowsHide`、进程起始时间取自 `ps` 还是 PowerShell。
 * 这些判断跟随执行平台是对的。
 *
 * 另一类判断问的是**外部安装是否可达**：已登录凭据在哪、哪个可执行文件能解密钥、
 * SDK 的 `.node` 由谁加载。这类跟随的是**宿主环境**。在 Windows 与 macOS 上两者
 * 恰好恒等，所以历史上各处沿用了同一个判断；WSL 第一次把它们拆开——进程是 Linux，
 * WorkBuddy 桌面端却装在 Windows 侧——于是三个地方各自答错一次。
 *
 * 本模块只回答第二类问题。文件语义那类**不要**搬进来。
 *
 * ## 输入全部来自系统自身
 *
 * WSL 的宿主信息不需要用户配置：`WSL_DISTRO_NAME` / `WSL_INTEROP` 判定宿主种类，
 * `/proc/mounts` 里的 `aname=drvfs;path=X:` 给出盘符与挂载点（自定义 automount 根、
 * 多块盘都覆盖），Windows 用户目录由挂载点下的 `Users/*` 推出。
 *
 * ## 注入约定
 *
 * 所有探测参数都可注入，测试不钉住跑测试的机器（RELEASING.md §2.5）。宿主种类**只**
 * 由注入的 `env` 里的标记决定，不读 `/proc/sys/kernel/osrelease`：读它会让「这台机器
 * 是不是 WSL」成为断言的隐含输入——同一份测试在 CI 上绿、在开发者自己的 WSL 上红。
 * 因此 `vitest.config.ts` 会把两个标记清空，测试里的宿主一律由 `host` 参数显式给出。
 */

/** Windows 桌面端可能使用的可执行文件名，按优先级排列。 */
export const APP_EXECUTABLE_NAMES: readonly string[] = ['WorkBuddy.exe', 'WorkBuddyAI.exe']

/**
 * WorkBuddy 5.12.x 的 Windows 版本化安装布局（issue #355）。
 *
 * 安装根目录的 `WorkBuddy.exe` 这时只是一个约 0.5 MB 的 .NET 引导器（stub），
 * 真正的 Electron 本体（约 196 MB）在 `versions\<ver>\WorkBuddy-app.exe`。注册表
 * 的 `DisplayIcon` 仍指向根目录的 stub，文件名校验也会通过，于是发现流程会命中
 * 一个「存在但解不出密钥」的二进制——静默失败成「没登录」。
 *
 * 判据是「旁边有没有 `resources\app.asar`」：真本体旁边有，stub 没有。命中 stub
 * 时从系统自己写的两个文件解析版本（不猜）：
 *   - `activation.record`：逐行格式，第 4 行是当前健康版本号；
 *   - `versions\*\.versioned-layout-complete.json`：`{ version, executable }`。
 * 两者都试，先得到可用路径者胜出。
 *
 * 所有 IO 都注入，测试不依赖本机是否装了 WorkBuddy（RELEASING.md §2.5）。
 */
export interface VersionedExecutableProbe {
  readonly exists: (path: string) => boolean
  readonly readFile?: ((path: string) => string | undefined) | undefined
  readonly readDir?: ((path: string) => readonly string[]) | undefined
}

/**
 * 把可能的 stub 路径校正为版本化布局里的真 Electron 本体；非 stub 原样返回。
 *
 * `flavor` 决定按哪种路径形状拼。同一套 Windows 安装布局在 WSL 里要用 POSIX 形状
 * 表达：候选是 `/mnt/c/…`，用 `win32.join` 拼出来是 `\mnt\c\…`，在 Linux 文件系统上
 * 永远不存在。形状跟随宿主，不跟随跑这段代码的平台。
 */
export function resolveVersionedWindowsExecutable(
  executable: string,
  probe: VersionedExecutableProbe,
  flavor: typeof win32 = win32,
): string | undefined {
  const install = flavor.dirname(executable)
  // 真本体旁边就有 asar——不是 stub，无需校正。
  if (probe.exists(flavor.join(install, 'resources', 'app.asar'))) return executable
  const versionsDir = flavor.join(install, 'versions')

  // 路线一：activation.record 的第 4 行是健康版本号。
  const record = probe.readFile?.(flavor.join(install, 'activation.record'))
  if (record !== undefined) {
    const version = record.split(/\r?\n/u)[3]?.trim()
    if (version !== undefined && /^\d[\w.\-+]*$/u.test(version)) {
      for (const name of VERSIONED_EXECUTABLE_NAMES) {
        const candidate = flavor.join(versionsDir, version, name)
        if (probe.exists(candidate)) return candidate
      }
    }
  }

  // 路线二：枚举 versions\*\.versioned-layout-complete.json 读 version + executable。
  const versionEntries = probe.readDir?.(versionsDir) ?? []
  for (const entry of versionEntries) {
    const layout = probe.readFile?.(flavor.join(versionsDir, entry, '.versioned-layout-complete.json'))
    if (layout === undefined) continue
    try {
      const parsed = JSON.parse(layout) as { version?: unknown, executable?: unknown }
      if (typeof parsed.version !== 'string' || typeof parsed.executable !== 'string') continue
      // `executable` 是**数据**：Windows 安装器写的 Windows 形态路径。取文件名必须用
      // win32 的分隔符规则（它同时认 `/`），不能跟随宿主口味——POSIX 的 basename 只认
      // `/`，在 WSL 上会把整条 `C:\…\WorkBuddy-app.exe` 当成文件名而匹配失败。
      const name = win32.basename(parsed.executable)
      if (!VERSIONED_EXECUTABLE_NAMES.some(allowed => allowed.toLowerCase() === name.toLowerCase())) continue
      const candidate = flavor.join(versionsDir, parsed.version, name)
      if (probe.exists(candidate)) return candidate
    } catch {
      // 坏的 layout 文件跳过，不影响另一条路线。
    }
  }

  // 路线三：安装器可能只写 {"versioned":true}，没有 version/executable 字段。
  // 这时枚举已知本体文件名，并要求同版本目录确有 app.asar——真本体的判据。
  // 不能读 <version>/version：那里可能是 Electron/Chromium 版本，不是应用版本。
  for (const entry of [...versionEntries].sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))) {
    if (entry.startsWith('.')) continue
    const appAsar = flavor.join(versionsDir, entry, 'resources', 'app.asar')
    if (!probe.exists(appAsar)) continue
    for (const name of VERSIONED_EXECUTABLE_NAMES) {
      const candidate = flavor.join(versionsDir, entry, name)
      if (probe.exists(candidate)) return candidate
    }
  }
  return undefined
}

/** 版本目录内真正可能是 Electron 本体的文件名（含国际版的 WorkBuddyAI-app.exe）。 */
export const VERSIONED_EXECUTABLE_NAMES: readonly string[] = ['WorkBuddy-app.exe', 'WorkBuddyAI-app.exe', ...APP_EXECUTABLE_NAMES]

/**
 * `%LOCALAPPDATA%` 之下桌面端的安装子目录。
 *
 * 每个目录与两个可执行文件名**交叉**展开，而不是假定某个版本的目录名与二进制名
 * 一致（issue #68）：这一层漏一个候选是**静默**的，表现为"凭据读不出"，而不是
 * "可执行文件没找到"。
 */
export const WINDOWS_APP_SUBDIRECTORIES: readonly (readonly string[])[] = [
  ['Programs', 'WorkBuddy'],
  ['WorkBuddy'],
  ['Programs', 'WorkBuddyAI'],
  ['WorkBuddyAI'],
]

/** Windows 盘符在 WSL 里的挂载点。 */
export interface DriveMount {
  readonly drive: string
  readonly mount: string
}

export type HostKind = 'native' | 'wsl'

/**
 * 宿主环境描述。
 *
 * `native` 表示执行平台即宿主：这里的一切「额外」能力都返回空，具体平台分支仍在
 * 各自的旧位置（Windows / macOS / 鸿蒙 / Linux 的既有逻辑一个字节都不改）。
 */
export interface HostEnvironment {
  readonly kind: HostKind
  /** Windows 侧桌面端的凭据目录；`native` 恒为空。 */
  desktopAuthDirs(): string[]
  /** Windows 侧已安装的桌面端可执行文件；`native` 恒为空。 */
  appExecutableCandidates(): string[]
  /** 从某个可执行文件推出它那套 SDK 目录；不适用时 `undefined`。 */
  sdkDirFromExecutable(executable: string): string | undefined
  /** POSIX 路径 → Windows 路径（`/mnt/c/x` → `C:/x`）。 */
  windowsPathOf(path: string): string | undefined
  /** WSL 内路径 → Windows 进程可读的 UNC 路径。 */
  uncPathOf(path: string): string | undefined
  /** 跨 interop 需要显式列进 `WSLENV` 的变量；`native` 返回 `undefined`。 */
  crossBoundaryEnv(names: readonly string[]): NodeJS.ProcessEnv | undefined
}

/** 这些目录不是某个用户的 profile，扫进去只会浪费时间与误判。 */
const SKIPPED_WINDOWS_USER_DIRS = new Set([
  'Public',
  'Default',
  'Default User',
  'All Users',
  'defaultuser0',
])

const NATIVE_HOST: HostEnvironment = {
  kind: 'native',
  desktopAuthDirs: () => [],
  appExecutableCandidates: () => [],
  sdkDirFromExecutable: () => undefined,
  windowsPathOf: () => undefined,
  uncPathOf: () => undefined,
  crossBoundaryEnv: () => undefined,
}

/** 执行平台即宿主时的环境描述。 */
export function nativeHostEnvironment(): HostEnvironment {
  return NATIVE_HOST
}

/**
 * 解码 proc(5) 的字段转义。
 *
 * `/proc/mounts` 会把挂载点里的空格、制表、换行与反斜杠写成 `\040` / `\011` /
 * `\012` / `\134`。自定义 automount 根带空格时（`/etc/wsl.conf` 的
 * `root = /windows drives`），不做解码就会拿字面量 `\040` 去 `readdir` 与做前缀
 * 匹配，结果是凭据、可执行文件、SDK 全部**静默**降级成空——正是这个模块要解决的
 * 那类故障。
 */
function unescapeMountField(field: string): string {
  return field.replace(/\\([0-7]{3})/gu, (_match, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)))
}

/**
 * 从 `/proc/mounts` 的内容里取出 Windows 盘符。
 *
 * WSL2 的条目形如 `C:\134 /mnt/c 9p … aname=drvfs;path=C:\;uid=1000;…`，
 * `\134` 是挂载源里 `\` 的八进制转义。挂载点取自第二个字段（先按 proc(5) 的
 * 转义规则解码），盘符取自 `aname=drvfs;path=` —— 两者一起才能覆盖自定义
 * automount 根（`/etc/wsl.conf`）与非 C 盘。
 */
export function parseDrvfsMounts(mountsFile: string): DriveMount[] {
  const mounts: DriveMount[] = []
  for (const line of mountsFile.split('\n')) {
    const marker = /aname=drvfs;path=([A-Za-z]):/u.exec(line)
    if (marker === null) continue
    const fields = line.trim().split(/\s+/u)
    const rawMount = fields[1]
    if (rawMount === undefined) continue
    const mount = unescapeMountField(rawMount)
    if (!mount.startsWith('/')) continue
    mounts.push({ drive: marker[1]!.toUpperCase(), mount })
  }
  return mounts
}

/** 挂载点下 `Users/*` 里的用户 profile 目录。 */
export function windowsUserHomes(
  mounts: readonly DriveMount[],
  readDir: (path: string) => string[],
): string[] {
  const homes: string[] = []
  for (const { mount } of mounts) {
    let names: string[]
    try {
      names = readDir(posix.join(mount, 'Users'))
    } catch {
      continue
    }
    for (const name of names) {
      if (SKIPPED_WINDOWS_USER_DIRS.has(name)) continue
      homes.push(posix.join(mount, 'Users', name))
    }
  }
  return homes
}

/** 用已经探好的数据构造 WSL 宿主描述；测试直接喂这两个数组即可。 */
export function createWslHostEnvironment(input: {
  env: NodeJS.ProcessEnv
  driveMounts: readonly DriveMount[]
  userHomes: readonly string[]
  /**
   * 判断「某个 Windows 路径存在/可读」的探针。只用于识别 5.12.x 的版本化安装
   * 布局（issue #355）。不注入时不额外读文件系统，候选与旧行为逐字一致。
   */
  probe?: VersionedExecutableProbe | undefined
}): HostEnvironment {
  const { env, driveMounts, userHomes, probe } = input
  const distro = (env['WSL_DISTRO_NAME'] ?? '').trim()
  /** 候选只解析一次：发现流程每个请求都会问，别每次都去 stat Windows 盘。 */
  let cachedExecutableCandidates: string[] | undefined
  return {
    kind: 'wsl',
    desktopAuthDirs() {
      const dirs: string[] = []
      for (const home of userHomes) {
        // WorkBuddy 5.13.0+ writes the live credential here; the legacy
        // AppData copies are intentionally left behind (issue #397).
        dirs.push(posix.join(home, '.workbuddy', 'auth'))
        for (const base of ['Local', 'Roaming']) {
          dirs.push(posix.join(home, 'AppData', base, 'CodeBuddyExtension', 'Data', 'Public', 'auth'))
        }
      }
      return dirs
    },
    appExecutableCandidates() {
      if (cachedExecutableCandidates !== undefined) return cachedExecutableCandidates
      const flat: string[] = []
      // 系统级安装：`C:\Program Files\WorkBuddy\WorkBuddy.exe` 这类。
      for (const { mount } of driveMounts) {
        for (const programFiles of ['Program Files', 'Program Files (x86)']) {
          for (const name of APP_EXECUTABLE_NAMES) {
            flat.push(posix.join(mount, programFiles, 'WorkBuddy', name))
            flat.push(posix.join(mount, programFiles, 'WorkBuddyAI', name))
          }
        }
      }
      // 用户级安装：`%LOCALAPPDATA%\Programs\WorkBuddy\…`。
      for (const home of userHomes) {
        const local = posix.join(home, 'AppData', 'Local')
        for (const subdirectory of WINDOWS_APP_SUBDIRECTORIES) {
          for (const name of APP_EXECUTABLE_NAMES) flat.push(posix.join(local, ...subdirectory, name))
        }
      }
      /**
       * 桌面端 5.12.x 起，安装根下的 `WorkBuddy.exe` 退化成约 0.5 MB 的 .NET
       * 启动器，真 Electron 本体在 `versions/<版本>/WorkBuddy-app.exe`（#355）。
       * 上游的版本化校正只在执行平台是 win32 时启用，而 WSL 的执行平台是 linux——
       * 不在这里补，候选就只剩启动器：凭据解不出密钥、SDK 也找不到，界面表现为
       * 「未登录 / 没装桌面端」。
       *
       * 形状用 POSIX：候选本身就是 `/mnt/c/…`，用 `win32.join` 拼出来是
       * `\mnt\c\…`，在 Linux 文件系统上永远不存在。真本体排在启动器前面，
       * 同一个安装根最多贡献一个。
       */
      const versioned: string[] = []
      if (probe !== undefined) {
        for (const candidate of flat) {
          const real = resolveVersionedWindowsExecutable(candidate, probe, posix)
          if (real !== undefined && real !== candidate && !versioned.includes(real)) versioned.push(real)
        }
      }
      cachedExecutableCandidates = [...versioned, ...flat]
      return cachedExecutableCandidates
    },
    sdkDirFromExecutable(executable) {
      return posix.join(posix.dirname(executable), 'resources', 'app.asar.unpacked', 'native', 'turing-sdk')
    },
    windowsPathOf(path) {
      for (const { drive, mount } of driveMounts) {
        const prefix = mount.endsWith('/') ? mount : `${mount}/`
        if (path === mount) return `${drive}:/`
        if (path.startsWith(prefix)) return `${drive}:/${path.slice(prefix.length)}`
      }
      return undefined
    },
    uncPathOf(path) {
      if (distro === '') return undefined
      return `\\\\wsl.localhost\\${distro}${path.split('/').join('\\')}`
    },
    crossBoundaryEnv(names) {
      // WSL 的 interop 默认**不**把 Linux 进程的环境变量传给 Windows 子进程；
      // 只有列进 WSLENV 的名字才会过边界。空列表时不生成这个变量。
      return names.length === 0 ? undefined : { WSLENV: names.join(':') }
    },
  }
}

/** 探测参数；全部可注入。 */
export interface HostEnvironmentOptions {
  platform?: NodeJS.Platform | (string & {}) | undefined
  env?: NodeJS.ProcessEnv | undefined
  readFile?: ((path: string) => string) | undefined
  readDir?: ((path: string) => string[]) | undefined
}

/**
 * 生产路径的缓存：只看「是不是当前进程的平台与环境」。
 *
 * 探测一次会 `readdir` 每个挂载点下的 `Users/`，在 9p 上是一笔真实开销（本机实测
 * 首次约 0.3 s），而调用方（凭据目录扫描、可执行文件发现）是每个请求都会问的。
 * 只有平台与 env 都指向当前进程时才复用：注入参数的调用（测试）一律现算。
 */
let cachedDefault: HostEnvironment | undefined

/**
 * 解析当前进程的宿主环境。
 *
 * 宿主种类只看标记：`WSL_DISTRO_NAME` / `WSL_INTEROP` 任一非空即 WSL，否则 native。
 * 不读 `/proc/sys/kernel/osrelease`——那会让断言取决于「跑测试的机器是不是 WSL」。
 * 注入 `platform` 或 `env` 的调用一律现算、不共享缓存（缓存只服务生产路径）。
 */
export function resolveHostEnvironment(options: HostEnvironmentOptions = {}): HostEnvironment {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const isProcessIdentity = platform === process.platform && env === process.env
  if (isProcessIdentity && cachedDefault !== undefined) return cachedDefault

  const host = looksLikeWsl(platform, env) ? detectWslHost(env, options) : NATIVE_HOST

  if (isProcessIdentity) cachedDefault = host
  return host
}

function looksLikeWsl(
  platform: NodeJS.Platform | (string & {}),
  env: NodeJS.ProcessEnv,
): boolean {
  if (platform !== 'linux') return false
  /**
   * 只认 WSL 自己注入的标记，不读 `/proc/sys/kernel/osrelease`。
   *
   * 读 `/proc` 会把「这台机器是不是 WSL」变成断言的隐含输入：宿主的测试机就是 WSL
   * 时，一份"Linux 上没有 Windows 候选"的断言会莫名其妙拿到 `/mnt/c` 下的候选，
   * 于是 CI 绿、开发者本机红（RELEASING.md §2.5）。标记缺失时按 native 处理；
   * 需要时仍可用 `WORKBUDDY_AUTH_FILE` / `WORKBUDDY_APP_EXECUTABLE` /
   * `WORKBUDDY_TURING_SDK_DIR` 显式覆盖。
   */
  return (env['WSL_DISTRO_NAME'] ?? '').trim() !== '' || (env['WSL_INTEROP'] ?? '').trim() !== ''
}

function detectWslHost(env: NodeJS.ProcessEnv, options: HostEnvironmentOptions): HostEnvironment {
  const readFile = options.readFile ?? ((path: string): string => readFileSync(path, 'utf8'))
  const readDir = options.readDir ?? ((path: string): string[] => readdirSync(path))
  let mounts: DriveMount[] = []
  try {
    mounts = parseDrvfsMounts(readFile('/proc/mounts'))
  } catch {
    mounts = []
  }
  /**
   * 版本化布局探针读的是 Windows 盘上的安装目录，只在真要解析候选时才调用，
   * 构造它本身不触盘。**不要**复用上面的 `readFile`/`readDir`：那是挂载表与
   * `Users/*` 的注入点，测试用它固定 `/proc/mounts`，顺带当成安装目录探针会把
   * 「候选列表」变成测试机状态的函数（RELEASING.md §2.5）。
   */
  const probe: VersionedExecutableProbe = {
    exists: path => {
      try { return existsSync(path) } catch { return false }
    },
    readFile: path => {
      try { return readFileSync(path, 'utf8') } catch { return undefined }
    },
    readDir: path => {
      try { return readdirSync(path) } catch { return [] }
    },
  }
  return createWslHostEnvironment({
    env,
    driveMounts: mounts,
    userHomes: windowsUserHomes(mounts, readDir),
    probe,
  })
}
