import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * Guard the declared DSH host lines: the ranges, and — the part that actually
 * failed twice — the fact that each upper bound BITES.
 *
 * ## Why this exists
 *
 * 0.1.7 线期间，8~10 条 `dsh-*` peer 写的是 `>=0.1.7-rc.1 <0.2.0`。这个上界在当时
 * 是对的，但它有一个**只在下一个版本线落地那一刻才显形**的缺陷：
 *
 *   - `0.2.0-rc.1 < 0.2.0` 成立 → 整条 0.2.0 预发布线被放行（所以 0.2.0-rc.1 上一切正常）
 *   - `0.2.0 < 0.2.0` 不成立     → 正式版一发布，10 条 peer 全部失败
 *
 * DSH 的 shipped 门禁（`packages/boot/app-boot/src/plugin-compatibility.ts`，
 * `evaluatePluginCompatibility`）对这 10 条逐条判定：**只要有一条不满足，整个组合包
 * 就被 `loadProfileDirectory` 跳过**，只写进 `skippedBundles` 并由
 * `reportSkippedBundles` 打到 stderr。它不是崩溃，是**静默消失**——provider 不注册、
 * 卡片不出现、模型列表清空，页面上没有任何提示。
 *
 * ## 为什么现在有两条线，以及为什么上界是 `<0.4.0-0`
 *
 * DSH 至今 **25 个 tag 全部是预发布**（`-alpha.N` / `-rc.N`），从未发过 GA。所以：
 *
 *   - `<0.3.0`   只挡 `0.3.0` GA —— 而 GA 永远不来 —— 上界**永不生效**，
 *                同时静默放行 `0.3.0-alpha.1` / `0.3.0-rc.1` 整条从未验证过的线。
 *                这正是第一次踩到的形状：**看起来是围栏，实际不挡任何东西。**
 *   - `<0.3.0-0` 显式挡掉 `0.3.0-0`（含）以上的**0.3 线**，围栏真的会响。
 *   - `>=0.3.0-rc.1 <0.4.0-0` 是**第二条线**：0.3.0 起 React 19 / Node 24.22.3 /
 *    `dsh-client-ui-settings-plugins` 被删除，与 0.2 线不是同一个运行环境，所以
 *    单独声明；下界取**实测过的第一个 0.3 版本** `0.3.0-rc.1`，而不是 `0.3.0-0`
 *    ——后者会把从未验证过的 `0.3.0-alpha.*` 一并放行。
 *
 * `-0` 是 semver 里"该版本线的最小可能预发布"，因此 `<0.3.0-0` 的意思是
 * 「0.3.0 线一个都不放」，`<0.4.0-0` 同理。「及 0.3.0 以上」这个承诺的边界是
 * **0.4 线为止**，不是无限上界。
 *
 * ## 三种声明的关系
 *
 * 1. `engines.dsh`（存在时**独占**判定，`peerDependencies` 里的 `dsh-*` 范围被忽略）
 * 2. `peerDependencies` 的 `dsh-*`（没有 `engines.dsh` 时才参与判定；这里是给
 *    `npm install` 与人工阅读的第二份事实）
 * 3. `devDependencies`（开发/CI 实际安装的版本线）
 *
 * 三者必须一致。宿主的求值口径是
 * `semver.satisfies(rt, range, { includePrerelease: true })`（实测
 * `dsh-app-boot/lib/index.js` 的 `satisfies()`；`includePrerelease` 会放过
 * `0.3.0-alpha.1`，所以上界必须靠 `-0` 来挡）。本文件的比较器按**同一口径**求值，
 * 另外保留一条裸 semver 的悬崖用例，记录两种口径的差别。
 *
 * ## 这些用例为什么读文件而不是导入
 *
 * 1. 要断言的是**发布出去的清单**，`package.json` 才是权威副本（`inject` 那套同理）。
 * 2. `peerDependencies` / `engines.dsh` 是给 shipped 门禁读的**数据**，不是给本仓库 import 的代码。
 * 3. 本仓库没有 `semver` 依赖，而引入它只为跑几条断言不划算；下面用一个
 *    小而完整的 semver 序比较直接判定边界，不依赖任何第三方解析器。
 *
 * 变异验证：把 `engines.dsh` 删掉 → `engines` 那组变红；把任一条上界改回
 * `<0.3.0-0`（丢掉第二条线）→ 0.3 放行用例变红；把上界写成 `<0.4.0` →
 * 「上界必须挡住下一线预发布」变红；把 `0.3.0-rc.1` 写成 `0.3.0-0` →
 * 「未验证的 alpha 必须被拒」变红。
 */

const repoRoot = new URL('../', import.meta.url)

/**
 * The declared host range, in ONE place.
 *
 * 2026-12：从 `<0.3.0-0` 一条线扩成两条。第二条的下界是**实测的**第一个 0.3
 * 版本，不是 0.3 线的最小值——本项目从没在 `0.3.0-alpha.*` 上跑过任何东西。
 */
const HOST_RANGE = '>=0.1.7-rc.1 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0'
const FIRST_LINE = '>=0.1.7-rc.1 <0.3.0-0'

/** Parsed `package.json` of the published package. */
function manifest(): {
  engines?: Record<string, unknown>
  peerDependencies?: Record<string, string>
  devDependencies?: Record<string, string>
} {
  return JSON.parse(readFileSync(fileURLToPath(new URL('package.json', repoRoot)), 'utf8'))
}

/** 每个声明了 `dsh-*` peer 的包名与其范围。 */
function dshPeers(section: 'peerDependencies' | 'devDependencies'): Array<[string, string]> {
  const deps = manifest()[section] ?? {}
  return Object.entries(deps).filter(
    ([name]) => name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-'),
  )
}

/** The `engines.dsh` string, or `undefined` when the manifest declares none. */
function declaredEnginesDsh(): string | undefined {
  const value = manifest().engines?.dsh
  return typeof value === 'string' ? value : undefined
}

/**
 * 声明里的那条范围（权威副本）。
 *
 * 取 `engines.dsh` 而不是某条 peer：宿主存在 `engines.dsh` 时**只读它**，
 * 断言当然也要读它，否则守卫与门禁读的是两份不同的东西。
 */
function declaredRange(): string {
  const range = declaredEnginesDsh()
  if (range === undefined) throw new Error('engines.dsh is not declared')
  if (range.trim() === '') throw new Error('engines.dsh is empty')
  return range
}

/** One parsed semver version. */
interface ParsedVersion {
  nums: [number, number, number]
  pre: (string | number)[]
}

/** Parse `x.y.z` or `x.y.z-pre.N`; throw rather than silently mis-compare. */
function parseVersion(value: string): ParsedVersion {
  const [core, ...rest] = value.split('-')
  const pre = rest.join('-')
  const nums = (core ?? '').split('.').map(part => {
    const n = Number(part)
    if (!Number.isInteger(n) || n < 0) throw new Error(`not a version core: ${JSON.stringify(value)}`)
    return n
  })
  if (nums.length !== 3) throw new Error(`not a full x.y.z version: ${JSON.stringify(value)}`)
  return {
    nums: nums as [number, number, number],
    pre: pre === '' ? [] : pre.split('.').map(id => (/^\d+$/.test(id) ? Number(id) : id)),
  }
}

/** Same `[major, minor, patch]` tuple. */
function sameTuple(a: ParsedVersion, b: ParsedVersion): boolean {
  return a.nums[0] === b.nums[0] && a.nums[1] === b.nums[1] && a.nums[2] === b.nums[2]
}

/** Total order over parsed versions (build metadata is ignored, as in semver). */
function compareParsed(left: ParsedVersion, right: ParsedVersion): -1 | 0 | 1 {
  for (let i = 0; i < 3; i += 1) {
    const l = left.nums[i] as number
    const r = right.nums[i] as number
    if (l !== r) return l < r ? -1 : 1
  }
  // A prerelease sorts BELOW the same-numbered release (1.0.0-rc.1 < 1.0.0).
  if (left.pre.length === 0 && right.pre.length === 0) return 0
  if (left.pre.length === 0) return 1
  if (right.pre.length === 0) return -1
  const len = Math.max(left.pre.length, right.pre.length)
  for (let i = 0; i < len; i += 1) {
    const l = left.pre[i]
    const r = right.pre[i]
    if (l === undefined) return -1
    if (r === undefined) return 1
    if (l === r) continue
    const lNum = typeof l === 'number'
    const rNum = typeof r === 'number'
    if (lNum && rNum) return l < r ? -1 : 1
    if (lNum) return -1 // numeric identifiers sort below alphanumeric ones
    if (rNum) return 1
    return l < r ? -1 : 1
  }
  return 0
}

/**
 * One `>=lower <upper` clause, with the prerelease rule the CALLER selects.
 *
 * `includePrerelease: true` is the host's shipped口径（`dsh-app-boot` 的
 * `satisfies()` 第三参数），也是 `engines.dsh` 真正被求值的方式；`false` 是裸
 * npm semver 的悬崖，保留它只为下方那条**记录差异**的用例。
 */
function clauseSatisfied(version: string, clause: string, includePrerelease: boolean): boolean {
  const parts = clause.trim().split(/\s+/)
  if (parts.length !== 2) throw new Error(`unsupported range shape: ${JSON.stringify(clause)}`)
  const [lower, upper] = parts as [string, string]
  if (!lower.startsWith('>=') || !upper.startsWith('<')) {
    throw new Error(`unsupported range shape: ${JSON.stringify(clause)}`)
  }
  const candidate = parseVersion(version)
  const lowerV = parseVersion(lower.slice(2))
  const upperV = parseVersion(upper.slice(1))
  if (compareParsed(candidate, lowerV) < 0) return false
  if (compareParsed(candidate, upperV) >= 0) return false
  if (includePrerelease) return true

  // The prerelease cliff: a prerelease candidate is admitted only when some
  // comparator in the set carries a prerelease on the SAME [major, minor,
  // patch] tuple.
  if (candidate.pre.length === 0) return true
  return [lowerV, upperV].some(bound => bound.pre.length > 0 && sameTuple(bound, candidate))
}

/**
 * 判定一个版本是否落在声明里，支持 `||` 并集与两种预发布口径。
 *
 * 存在的理由：边界用例**必须对声明本身求值**，而不是对测试里另写一遍的字面量
 * 求值。否则声明与断言各自漂移也照样全绿——那正是本套件要防的那类「看起来是
 * 围栏、实际不挡」的缺陷，只不过换了一层。
 */
function satisfiesRange(version: string, range: string, options: { includePrerelease?: boolean } = {}): boolean {
  const includePrerelease = options.includePrerelease ?? true
  return range.split('||').some(clause => clause.trim() !== '' && clauseSatisfied(version, clause, includePrerelease))
}

describe('declared DSH host lines', () => {
  it('declares engines.dsh as the single authority', () => {
    // 宿主的 `evaluatePluginCompatibility()`：有 `engines.dsh` 就**只**看它，
    // peer 范围被整组忽略。没有它时那十条 peer 才逐条参与判定。
    // 这条口径写反了，门禁与测试就会读两份不同的东西。
    expect(declaredEnginesDsh()).toBe(HOST_RANGE)
  })

  it('keeps every dsh-* peer on the same range as engines.dsh', () => {
    // 两份事实必须一致：`engines.dsh` 不在时 peer 就是唯一判据，写窄了会在没有
    // `engines.dsh` 的宿主上静默跳过，写宽了会把未验证的线放进来。
    for (const section of ['peerDependencies', 'devDependencies'] as const) {
      for (const [name, range] of dshPeers(section)) {
        expect(range, `${section}.${name}`).toBe(HOST_RANGE)
      }
    }
  })

  it('declares at least the ten dsh packages the plugin actually imports', () => {
    // 反向兜底：这十条是源码真实 import 的那批（见 `src/` 的 kernel imports）。
    // 少一条意味着有人删声明却没删引用，或反之——两者都该当场发现。
    const names = dshPeers('peerDependencies').map(([name]) => name)
    expect(names).toEqual(expect.arrayContaining([
      '@deepseek-ai/dsh-atomic-write',
      '@deepseek-ai/dsh-attachment',
      '@deepseek-ai/dsh-home-paths',
      '@deepseek-ai/dsh-host-webserver',
      '@deepseek-ai/dsh-llm',
      '@deepseek-ai/dsh-llm-pi-ai',
      '@deepseek-ai/dsh-settings',
    ]))
    expect(names.length).toBeGreaterThanOrEqual(10)
  })

  it('admits the first line: 0.1.7 rc through the 0.2 line', () => {
    // 0.2.3-alpha.* 也在这条线里：它们是 0.2 的最后一段，客户端包与槽位面与
    // 0.2.2-rc.5 同构（`dsh-client-ui-settings-plugins` 在 0.2.3 里还在）。
    const declared = declaredRange()
    for (const host of [
      '0.1.7-rc.1', '0.1.7-rc.2', '0.2.0', '0.2.1', '0.2.2',
      '0.2.2-rc.1', '0.2.2-rc.5', '0.2.3-alpha.4', '0.2.99',
    ]) {
      expect(satisfiesRange(host, declared), `${host} in ${JSON.stringify(declared)}`).toBe(true)
    }
  })

  it('admits the second line from the first tested 0.3 release', () => {
    const declared = declaredRange()
    for (const host of ['0.3.0-rc.1', '0.3.0-rc.2', '0.3.0', '0.3.1', '0.3.99']) {
      expect(satisfiesRange(host, declared), `${host} in ${JSON.stringify(declared)}`).toBe(true)
    }
  })

  it('refuses the 0.3 prereleases this build never ran on', () => {
    // 第二条线的下界是 `0.3.0-rc.1` 而不是 `0.3.0-0`：alpha 与 rc.0 从没被跑过，
    // 而 0.3 线恰好是 React 19 + 一个客户端包被删的那条线，猜不起。
    const declared = declaredRange()
    for (const host of ['0.3.0-0', '0.3.0-alpha.1', '0.3.0-alpha.9']) {
      expect(satisfiesRange(host, declared), `${host} must be refused by ${JSON.stringify(declared)}`).toBe(false)
    }
  })

  it('the upper bound actually stops the next line, prereleases included', () => {
    // 这条是 `<0.4.0-0` 与 `<0.4.0` 的唯一区别，也是第二次复核最重要的一条：
    // DSH 至今 25 个 tag 全部是预发布，所以「只挡 GA」的上界等于不挡。
    const declared = declaredRange()
    for (const host of ['0.4.0-0', '0.4.0-alpha.1', '0.4.0-rc.1', '0.4.0', '1.0.0-rc.1']) {
      expect(satisfiesRange(host, declared), `${host} must be blocked by ${JSON.stringify(declared)}`).toBe(false)
    }
  })

  it('still refuses hosts older than the declared baseline', () => {
    // 下界不是本次改动对象，但同一处口径必须一起守住：0.1.5 线已移除，
    // 停在 v2.0.15 的用户不应被这一版静默接受。
    const declared = declaredRange()
    for (const host of ['0.1.5-rc.3', '0.1.6-alpha.1', '0.1.7-alpha.2']) {
      expect(satisfiesRange(host, declared), `${host} must be refused`).toBe(false)
    }
  })

  it('declares a Node range that admits the 0.3 host baseline', () => {
    // DSH 0.3.0-rc.1 的 `engines.node` 是 `^24.22.3 || >=26.13.1`。插件自己的
    // 引擎声明比宿主窄会让 `pnpm install` 直接拒绝；比宿主宽则声称能在宿主跑不了
    // 的 Node 上运行。
    const node = manifest().engines?.node
    expect(typeof node).toBe('string')
    expect(node).toContain('24.22.3')
    expect(node).toContain('22.19.0') // 第一条宿主线（0.2）的 Node 基线仍在
  })

  it('does not silently drop the two client packages the card composes against', () => {
    // `ui-settings` / `ui-renderer` 承载客户端的 `configForms` 与 `slots` 服务声明；
    // 它们掉出 peer 列表不会让构建失败，只会让卡片在运行时不出现。
    const peers = manifest().peerDependencies ?? {}
    for (const name of ['@deepseek-ai/dsh-client-ui-settings', '@deepseek-ai/dsh-client-ui-renderer']) {
      expect(peers[name], name).toBe(HOST_RANGE)
    }
  })

  it('no longer names the client package 0.3 removed', () => {
    // `@deepseek-ai/dsh-client-ui-settings-plugins` 的 npm 版本停在 0.2.2-rc.5；
    // 它在 `dsh.client.inject` 里会让客户端半在 0.3 宿主上**静默不激活**。
    // 任何一处把它写回来，这条就该红。
    const manifestJson = JSON.stringify(manifest())
    expect(manifestJson).not.toContain('dsh-client-ui-settings-plugins')
    const source = readFileSync(fileURLToPath(new URL('src/client/index.tsx', repoRoot)), 'utf8')
    expect(source).not.toContain('dsh-client-ui-settings-plugins')
  })

  it('marks the host-supplied pi-ai peer optional, so an install is not rejected for it', () => {
    // ISSUE #151. `@earendil-works/pi-ai` is a REQUIRED peer in range terms —
    // the plugin imports it statically, so it must be present at run time — but
    // it is never installed into a profile: the host carries it as its own
    // dependency (`dsh-llm-pi-ai`'s `dependencies`, `^1.9.0`), and answers the
    // bare specifier through its runtime interception layer, while profiles are
    // created with `autoInstallPeers: false`.
    const meta = (manifest() as { peerDependenciesMeta?: Record<string, { optional?: boolean }> })
      .peerDependenciesMeta ?? {}
    expect(meta['@earendil-works/pi-ai']?.optional, 'pi-ai must be optional').toBe(true)

    // The range itself must NOT move: marking it optional is about install
    // validation, not about what this plugin supports at run time. `^1.9.0` is
    // the 0.3 line's requirement.
    const peers = manifest().peerDependencies ?? {}
    expect(peers['@earendil-works/pi-ai']).toBe('>=0.85.0 <0.88.0 || >=1.0.0-0 <2.0.0')
  })

  it('does not keep a devDependency on a package that stopped publishing', () => {
    // `dsh-client-runtime` 停在 0.1.1-rc.2、不在任何受支持主机的捆绑集内，且源码零引用。
    const dev = manifest().devDependencies ?? {}
    expect(dev['@deepseek-ai/dsh-client-runtime']).toBeUndefined()
  })
})

describe('host-range policy is written down where releases read it', () => {
  /**
   * 上界这类口径**只有在人看得到的地方被复核**才不会过期，而发布清单是唯一
   * 「每次发布都必然被读到」的位置（2.1.1 对 `docs/WINDOWS.md` 的处置同理）。
   * 这几条是 POLICY 断言，不是行为断言：它们不证明上界是对的，只证明这条
   * 复核路径还在——少了它，下一次 DSH 换线时没人会被提醒。
   */
  function read(relativePath: string): string {
    return readFileSync(fileURLToPath(new URL(relativePath, repoRoot)), 'utf8')
  }

  it('keeps the host-range check in the release flow', () => {
    const releasing = read('RELEASING.md')
    expect(releasing).toContain('宿主范围核对')
    expect(releasing).toContain('0.4.0-0')
    // 必须说明 -0 的理由，否则下一个人会「顺手」把它删成 <0.4.0。
    expect(releasing).toContain('-0')
  })

  it('keeps the supported-range table in both READMEs', () => {
    expect(read('README.md')).toContain('受支持的宿主范围')
    expect(read('README.en.md')).toContain('Supported host range')
    // 两语的表都必须点名被拒绝的那条线，而不是只写好话。
    for (const doc of ['README.md', 'README.en.md']) {
      expect(read(doc), doc).toContain('0.4.0-0')
    }
  })
})

describe('the GitHub Release step stays in the release flow', () => {
  /**
   * POLICY assertions, not behaviour assertions. 创建 GitHub Release 对 CI、对
   * npm、对测试**都没有任何影响**，所以漏掉它时不会有任何东西报错——历史上
   * `v2.0.0` / `v2.0.16` / `v2.0.17` 就是这么漏掉的，`v2.1.1` 的 Release 也比
   * npm 发布晚了将近两天才补上。它只能靠「发布清单里写着」来保证，因此这里
   * 盯住清单里那几步与那两条形态约定是否还在。
   */
  function read(relativePath: string): string {
    return readFileSync(fileURLToPath(new URL(relativePath, repoRoot)), 'utf8')
  }

  it('keeps the create-release step documented', () => {
    const releasing = read('RELEASING.md')
    expect(releasing).toContain('创建 GitHub Release')
    // The two halves that make the step reproducible rather than improvised.
    expect(releasing).toContain('gh release create')
    expect(releasing).toContain('--verify-tag')
  })

  it('keeps the title/body conventions the historical releases follow', () => {
    const releasing = read('RELEASING.md')
    // The historical name shape is `vX.Y.Z — <一句话>` (em dash), NOT the colon
    // the tag message uses; drift here makes every future release look different
    // from the 16 already published.
    expect(releasing).toContain('vX.Y.Z — ')
    // The body is a curated announcement — never a copy of the CHANGELOG
    // section, and never gh's auto-generated commit list.
    expect(releasing).toContain('--notes-file')
    expect(releasing).toContain('--generate-notes')
  })

  it('declares the gh prerequisite the step depends on', () => {
    expect(read('RELEASING.md')).toContain('gh auth status')
  })
})

describe('version-comparator self-check', () => {
  // 上面全部断言都建立在比较器上；它自己错了，整套守卫就是装饰品。
  //
  // 这段自检**真的救过一次**：初版的 `satisfiesRange` 只做朴素 `>=`/`<`
  // 比较，判 `0.2.1-rc.1` 通过，而 npm 实算是 false。下面的悬崖用例就是
  // 那次缺陷的回归钉。
  it('orders prereleases below their release and compares numeric segments', () => {
    expect(compareParsed(parseVersion('1.0.0-rc.1'), parseVersion('1.0.0'))).toBe(-1)
    expect(compareParsed(parseVersion('1.0.0'), parseVersion('1.0.0-rc.1'))).toBe(1)
    expect(compareParsed(parseVersion('1.0.0-rc.2'), parseVersion('1.0.0-rc.10'))).toBe(-1)
    expect(compareParsed(parseVersion('0.2.0'), parseVersion('0.3.0-0'))).toBe(-1)
    expect(compareParsed(parseVersion('0.3.0-0'), parseVersion('0.3.0-0'))).toBe(0)
    expect(compareParsed(parseVersion('0.3.0-alpha.1'), parseVersion('0.3.0-0'))).toBe(1)
    expect(compareParsed(parseVersion('1.2.0'), parseVersion('1.10.0'))).toBe(-1)
    expect(compareParsed(parseVersion('0.1.7-rc.1'), parseVersion('0.1.7-rc.1'))).toBe(0)
  })

  it('rejects malformed versions instead of treating them as equal', () => {
    expect(() => parseVersion('0.2')).toThrow()
    expect(() => parseVersion('x.y.z')).toThrow()
  })

  it('applies the prerelease cliff exactly as npm semver does', () => {
    // These lines are literal transcriptions of npm semver 7.x output for the
    // BARE range (no `includePrerelease`). They are kept because the host's own
    // call is only distinguishable from this one by that third argument — and
    // that difference is what put 0.2.1-rc.1 on the wrong side of the fence in
    // the first version of this comparator.
    const range = FIRST_LINE
    expect(satisfiesRange('0.2.1-rc.1', range, { includePrerelease: false })).toBe(false)
    expect(satisfiesRange('0.2.0-rc.1', range, { includePrerelease: false })).toBe(false)
    expect(satisfiesRange('0.1.7-rc.1', range, { includePrerelease: false })).toBe(true)
    expect(satisfiesRange('0.2.1', range, { includePrerelease: false })).toBe(true)

    // A comparator carrying a prerelease on the SAME tuple admits it...
    expect(satisfiesRange('0.2.1-rc.1', '>=0.2.1-rc.1 <0.3.0-0', { includePrerelease: false })).toBe(true)
    // ...and one on a DIFFERENT tuple does not.
    expect(satisfiesRange('0.2.5-rc.1', '>=0.2.1-rc.1 <0.3.0-0', { includePrerelease: false })).toBe(false)
  })

  it('matches the host evaluation for the declared union', () => {
    // The host passes `{ includePrerelease: true }`; under that rule the whole
    // first line is admitted — including the rc versions the bare comparator
    // above refuses. This is the fact that made `<0.3.0-0` load on rc hosts all
    // along, and the reason a `0.4.0-0` bound still has to be spelled with `-0`.
    const declared = declaredRange()
    for (const host of ['0.2.1-rc.1', '0.2.2-rc.5', '0.3.0-rc.1', '0.3.0']) {
      expect(satisfiesRange(host, declared), host).toBe(true)
    }
    for (const host of ['0.3.0-0', '0.3.0-alpha.1', '0.4.0-rc.1']) {
      expect(satisfiesRange(host, declared), host).toBe(false)
    }
  })
})
