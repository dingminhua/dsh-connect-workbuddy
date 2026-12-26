import { readFileSync } from 'node:fs'
import type { UserConfig } from 'tsdown'

const PLUGIN_ID = 'dsh-connect-workbuddy'

/**
 * Read the npm version once so the build injects it into src/version.ts.
 * Inherited from `dsh-workbuddy-connect`, whose CLI reports the package
 * version from a build-time define rather than a runtime package.json read
 * (the published bundle ships only `lib/`).
 */
const PACKAGE_VERSION = JSON.parse(
  readFileSync(new URL('./package.json', import.meta.url), 'utf8'),
).version as string

const VERSION_DEFINE = { __DSH_WORKBUDDY_VERSION__: JSON.stringify(PACKAGE_VERSION) }

const CLIENT_EXTERNALS = [
  'react',
  'react/jsx-runtime',
  /**
   * `react-dom` MUST stay external. It is registered by the shell's module
   * loader (`staticModules`), so externalizing turns the import into a
   * `require` the page resolves. BUNDLING it inlines both the development and
   * production CJS builds, and every one of them opens with
   *   if (process.env.NODE_ENV !== "production") …
   * which throws `ReferenceError: process is not defined` in the browser — at
   * module-evaluation time, so the ENTIRE client half fails to import:
   * web boot: 1 entry did not activate
   * dsh-connect-workbuddy: import failed
   * That is exactly what shipped in the referring project (dsh-connect-trae
   * 2.12.0 / 2.13.0) once its credit panel needed `createPortal`. This plugin
   * now uses `createPortal` too, so the rule applies here verbatim;
   * `tests/client-runtime-imports.spec.ts` pins it.
   */
  'react-dom',
  /**
   * The subpath is externalized alongside the root for the same reason, and
   * because a future `createRoot`/portal helper would otherwise silently pull
   * the whole DOM renderer back into the bundle. The shell registers it.
   */
  'react-dom/client',
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-locale/client',
  '@deepseek-ai/dsh-client-ui-primitives',
] as const

export default [
  {
    entry: {
      index: 'src/index.ts',
      bin: 'src/bin.ts',
    },
    outDir: 'lib',
    format: ['esm'],
    platform: 'node',
    target: 'es2024',
    fixedExtension: false,
    dts: true,
    clean: true,
    define: VERSION_DEFINE,
    deps: {
      /**
       * Every host package stays external so the plugin borrows the DSH
       * installation's copies instead of carrying its own.
       *
       * The `bin` entry shares one chunk with `index`, so keep the HOST-PEER
       * rule in mind when moving code between entries (issue #47): a static
       * import of an entry from this list is fine for `index` (always loaded
       * inside a booted host, where the app-boot interception layer supplies
       * the package) but is a LOAD-TIME crash for `bin`, which `dsh plugin …
       * exec` runs under stock Node resolution in a profile whose peers are
       * never installed (`autoInstallPeers: false`). Code reachable from
       * `bin.ts` must therefore import peers through `import()` at call time —
       * see `src/host-peers.ts`. `tests/host-peers.spec.ts` walks the BUILT
       * output and fails if `lib/bin.js` ever reaches a bare specifier again.
       */
      neverBundle: [
        '@earendil-works/pi-ai',
        '@deepseek-ai/schemastery',
        '@deepseek-ai/cordis',
        '@deepseek-ai/dsh-atomic-write',
        '@deepseek-ai/dsh-attachment',
        '@deepseek-ai/dsh-home-paths',
        '@deepseek-ai/dsh-host-webserver',
        '@deepseek-ai/dsh-llm',
        '@deepseek-ai/dsh-llm-pi-ai',
        '@deepseek-ai/dsh-settings',
      ],
    },
  },
  {
    /**
     * ACP 入口（`dsh-connect-workbuddy/acp`）单独一次构建，且必须与主构建隔离。
     *
     * 为什么不放进上面那次：与 index 同一次构建时，rolldown 会因为两个入口
     * 共享模块把整个 `src/index.ts` 提进公共 chunk——`lib/index.js` 只剩
     * re-export，`@deepseek-ai/dsh-llm` 等宿主对等导入离开该文件本身，
     * `tests/host-peers.spec.ts`（钉住 index.js 必须直接 import 这些对等包，
     * issue #47 的产物级守卫）会红。语义上也确实弱化了「宿主借用」的产物形状。
     *
     * 这里也不内联：acp.ts 复用 index 的整个 apply，任何复制都会让两份代码
     * 随发布漂移。构建产物以 `./index.js` 的相对引用指回主入口（同目录出包，
     * 运行时零复制、零漂移），由 `scripts/patch-acp-entry.mjs` 在构建后校验。
     * `dts` 关闭：类型由主构建的 `lib/index.d.ts` 提供。
     */
    entry: { acp: 'src/acp.ts' },
    outDir: '.tmp-acp-build',
    format: ['esm'],
    platform: 'node',
    target: 'es2024',
    fixedExtension: false,
    dts: false,
    clean: true,
    define: VERSION_DEFINE,
    /**
     * `acp.ts` 只应输出一个指向主入口的 shim。unbundle 默认会把导入图的
     * 每个模块都镜像成独立文件；把主入口显式标为外部后，构建只剩
     * `acp.js`。临时目录由 onSuccess 脚本校验并清理，任何多余产物都会让
     * 构建失败，而不是被 `files: ["lib"]` 静默带进 npm 包。
     */
    inputOptions: {
      external: ['./index.js'],
    },
    /**
     * 镜像源码结构（unbundle）：`src/acp.ts` → `.tmp-acp-build/acp.js`，对
     * `./index.js` 的引用原样保留。不打包、不复制、无 hash 文件名；patch
     * 脚本校验唯一产物后把它安装为 `lib/acp.js` 并清理临时目录。
     */
    unbundle: true,
    onSuccess: 'node scripts/patch-acp-entry.mjs',
  },
  {
    /**
     * ACP 入口的声明文件（`lib/acp.d.ts`）。emitDtsOnly：本项只产 d.ts 不产
     * JS——JS 由上一步的 unbundle 构建产出，两步 `clean: false` 互不清产物。
     * `build: false`：主构建已经让 tsc 跑过一遍类型检查，这里只需单文件发射。
     */
    entry: { acp: 'src/acp.ts' },
    outDir: 'lib',
    format: ['esm'],
    platform: 'node',
    dts: { emitDtsOnly: true, build: false },
    clean: false,
    define: VERSION_DEFINE,
    /**
     * 本包是 `"type": "module"` 且固定 `.js` 扩展（fixedExtension: false），
     * emitDtsOnly 下 dts 插件对 dts chunk 默认落成 `.d.mts`；而主构建（dts:
     * true，非 emitDtsOnly）发出的声明是 `.d.ts`，exports 也声明 `.d.ts`。
     * 这里显式对齐，避免出现没人引用的 `.d.mts` 与缺失的 `.d.ts`。
     */
    outExtensions: () => ({ dts: '.d.ts' }),
  },
  {
    entry: { client: 'src/client/index.tsx' },
    outDir: 'lib',
    format: ['cjs'],
    platform: 'browser',
    dts: false,
    clean: false,
    define: VERSION_DEFINE,
    deps: { neverBundle: [...CLIENT_EXTERNALS] },
    outputOptions: {
      entryFileNames: 'client.js',
      banner: `window.__ModuleLoader__.load({ id: ${JSON.stringify(PLUGIN_ID)}, factory: (require) => {`,
      footer: 'return module.exports; } });',
      intro: 'var module = { exports: {} }; var exports = module.exports;',
    },
  },
] satisfies UserConfig[]
