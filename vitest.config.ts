import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineConfig } from 'vitest/config'

/**
 * Tests must never touch the real DSH home: the plugin writes a heartbeat and
 * a credential copy under `$DSH_HOME`, and polluting a developer's real
 * profile (or being blocked by the sandbox) would make results meaningless.
 */
const isolatedHome = mkdtempSync(join(tmpdir(), 'dsh-connect-workbuddy-test-'))

/**
 * The home-derived paths must be isolated too, not just `DSH_HOME`.
 *
 * `defaultDesktopAuthDirs()` resolves the WorkBuddy desktop auth directory from
 * the OS home (`~/Library/Application Support/...` on macOS, `%LOCALAPPDATA%`
 * and `%APPDATA%` on Windows, `$XDG_CONFIG_HOME` or `~/.config` on Linux). Left
 * alone, every test that does not pin `authFile` reads whichever sign-ins the
 * MACHINE happens to have — so a suite that passes on a developer's laptop can
 * fail on a clean CI runner, which is exactly how 2.0.6 shipped a red build:
 * two tests loaded the plugin with `{}` and asserted each region served its
 * fallback roster, which since issue #12 requires a local sign-in. Locally the
 * developer's own accounts satisfied that; on CI neither region had one and
 * both rosters were correctly empty.
 *
 * Pointing these at an empty temp directory makes the ambient answer "no
 * accounts" on every platform, so a test that needs a region to serve MUST pin
 * its own fixture (see `writeRegionFixtures` in settings-integration.spec.ts).
 * That turns an environment-dependent pass into a real assertion.
 *
 * `HOME` and `USERPROFILE` cover `os.homedir()` (POSIX vs Windows);
 * `LOCALAPPDATA` / `APPDATA` cover the Windows branch of
 * `defaultDesktopAuthDirs()`, which prefers them over the home-derived
 * convention; `XDG_CONFIG_HOME` covers the Linux branch. All are set even on
 * platforms that ignore them so one config serves every runner.
 */
const isolatedEnv = {
  DSH_HOME: isolatedHome,
  HOME: isolatedHome,
  USERPROFILE: isolatedHome,
  LOCALAPPDATA: join(isolatedHome, 'AppData', 'Local'),
  APPDATA: join(isolatedHome, 'AppData', 'Roaming'),
  XDG_CONFIG_HOME: join(isolatedHome, '.config'),
  // Key discovery also searches machine-wide installations and an explicit
  // executable override. Keep those probes inside the same synthetic home.
  ProgramFiles: join(isolatedHome, 'Program Files'),
  'ProgramFiles(x86)': join(isolatedHome, 'Program Files (x86)'),
  WORKBUDDY_APP_EXECUTABLE: join(isolatedHome, 'missing-app', 'WorkBuddy.exe'),
  /**
   * 内置 SDK 就在仓库里（`native/turing-sdk/win32-x64`），而插件启动时会
   * **自动预热**一次真实设备 token。不隔离的话，每加载一次插件就是一次子进程
   * 加一次联网取数——测试不该发网络请求，那些进程还会把 CPU 垫高，让时序断言
   * （`tests/tps.spec.ts` 那类）偶发失败。
   *
   * 指到一个不存在的目录：探针立刻答 `missing` 且**不起进程**，预热只是排一次
   * 五分钟后的复查。SDK 的真实链路由 `tests/turing-sdk.spec.ts` 用临时目录 +
   * 假 worker 专门覆盖，那里才是它该被验证的地方。
   */
  WORKBUDDY_TURING_SDK_DIR: join(isolatedHome, 'no-bundled-sdk'),
  /**
   * WSL 的两个标记必须清空（issue #334）。
   *
   * 插件在 WSL 上会去 Windows 侧发现凭据、可执行文件与 SDK。而开发者的机器可能
   * 就是 WSL——不清空这两个变量，一身干净的断言（"Linux 上没有 Windows 候选"）
   * 会拿到 `/mnt/c` 下真实的安装与登录账号，于是 CI 绿、开发者本机红，甚至把真实
   * 账号 id 带进失败输出。宿主的 WSL 分支由注入 `host` 参数的用例专门覆盖。
   */
  WSL_DISTRO_NAME: '',
  WSL_INTEROP: '',
}

/**
 * `WORKBUDDY_AUTH_FILE` is deliberately NOT set here: it is the explicit-path
 * override, and setting it would take every test down the "user pinned one
 * file" branch instead of the platform-default scanning branch.
 */
export default defineConfig({
  test: {
    setupFiles: ['./tests/setup-per-file-home.ts'],
    // `.tsx` entries are component tests that mount the real AccountPool card
    // under jsdom (see tests/pool-render.spec.tsx). They opt into the DOM via a
    // `@vitest-environment jsdom` docblock so every other file stays on the
    // plain node environment — jsdom is a dev-only dependency and must never
    // leak a `window` into tests that assert host-side behaviour.
    include: ['tests/**/*.spec.ts', 'tests/**/*.spec.tsx'],
    environment: 'node',
    /**
     * THE TIMEZONE IS PART OF THE TEST ENVIRONMENT, so it is pinned here.
     *
     * 5.24.9 shipped a red CI on this: the #263 tests rendered an expiry
     * through `Intl` (which formats in the LOCAL zone) and asserted the digits
     * the author's laptop produced — `08:05` in Asia/Shanghai. GitHub runners
     * run in UTC, where the same instant renders `00:05`, so two suites went
     * red on every leg while passing locally. The assertions themselves are now
     * timezone-independent (see `tests/card-panels.spec.tsx`), and this pin is
     * the second half of the fix: it makes "green on my machine" and "green on
     * CI" the same claim instead of two claims that happen to agree.
     *
     * Pinning to UTC rather than to the author's zone is deliberate — UTC is
     * what CI already uses, so the pin can never reintroduce the divergence it
     * exists to prevent. Tests that want another zone must set `TZ` themselves
     * and say why.
     *
     * Note this does NOT make timezone-dependent PRODUCT behaviour safe to
     * assert carelessly: a test that builds a fixture from `Date.UTC(...)` and
     * then hardcodes a wall clock is still wrong, it just fails loudly here
     * instead of only on CI.
     */
    env: { ...isolatedEnv, TZ: 'UTC' },
    // Windows runners cold-start PowerShell very slowly; `processStartTimeMs`
    // shells out to `powershell` there, so give heartbeat tests headroom.
    // Locally (macOS/Linux) each test still finishes in well under a second.
    testTimeout: 30_000,
  },
})
