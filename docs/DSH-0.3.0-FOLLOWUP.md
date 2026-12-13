# DSH 0.3.0 适配记录（0.3.0-rc.1）

> 日期：2026-12-13 · 目标宿主：`0.3.0-rc.1`（npm `next` tag）
> 对照基线：`0.2.2-rc.5`（插件此前的开发/CI 基线）
> 结论：**一个构建服务两条宿主线**，声明改为
> `>=0.1.7-rc.1 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0`。

---

## 0. 一句话

0.3.0 线不是「版本号 +1」：它换了 React 19、Node 24.22.3、cordis 4.2，删掉了一个插件
曾经注入的客户端包，并把 `main` 槽改成了 `keyed`。**只改 peer 上界会让插件能加载但行为
未验证**，所以这次一并改了依赖基线、客户端类型链与测试口径。

---

## 1. 现象与证据

| 事实 | 取证方式 |
| --- | --- |
| 宿主是 `0.3.0-rc.1` | `cordis_inspect` → Host `Runtime.getVersion` |
| 插件（5.38.16）装了但没挂载 | `Config.listConfigs({ name: 'dsh-connect-workbuddy' })` → `entries: []` |
| 原因 | 10 条 `dsh-*` peer 上界 `<0.3.0-0`；宿主 `evaluatePluginCompatibility()` 任一条不满足就**静默跳过整个组合包** |

这是一次**没有报错的消失**：provider 不注册、设置页没有 WorkBuddy、模型列表为空，
stderr 之外没有任何提示。与 [DSH-0.2.2-RC5-FOLLOWUP.md](DSH-0.2.2-RC5-FOLLOWUP.md) 记录的
同一类失败形状。

**改完之后用宿主自己的判定库复算过**（`semver@7.8.5`，与 `dsh-app-boot` 的
`satisfies(..., { includePrerelease: true })` 同一口径）：

```text
engines.dsh = >=0.1.7-rc.1 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0
0.3.0-rc.1  -> true     0.2.2-rc.5  -> true     0.2.3-alpha.4 -> true
0.3.0-0     -> false    0.3.0-alpha.1 -> false  0.4.0-0       -> false
```

---

## 2. 读过的升级指南

按 `docs/upgrade-guide/README.md`（安装包内）逐段读，范围是 `0.2.2-rc.5` → `0.3.0-rc.1`：

| 版本目录 | 与本次相关的条目 |
| --- | --- |
| `v0.2.2-rc.5` | `ctx.sessionQuery.inspectSession` 移除（未使用）；图片字节上限 |
| `v0.2.3-alpha.1` | **Node `^24.22.3 \|\| >=26.13.1`** |
| `v0.2.3-alpha.2` | **React 19**；`useTheme` 标准 prop；**ui-slots / ui-primitives 变动态插件包**；`settings.general.item` → 分组槽 |
| `v0.2.3-alpha.3` | models Remote；`conversation.session.panel.indicator` 移除（未使用）；`sessionActivities` 更名（未使用） |
| `v0.2.3-alpha.4` | `ctx.agents`；pi-ai 1.9.0 目录；`sessionProjections` 读取（未使用） |
| `v0.3.0-alpha.1` | `dsh-client-ui-rewind` 移除（未使用） |

`v0.3.0-rc.1/` 目录不存在（目标即该版本，按指南规则无需再读）。

---

## 3. 改动清单

### 3.1 门禁与清单

- `package.json`
  - 新增 `engines.dsh`：`>=0.1.7-rc.1 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0`。
    宿主读到它时**只读它**，`dsh-*` peer 范围被整组忽略；这里让两份逐字相同。
  - `engines.node`：`^22.19.0 || ^24.22.3 || >=26.13.1`（第一条线仍允许 Node 22）。
  - `react` peer 改 `^18.2.0 || ^19.3.1`（双线；仍 optional）；devDeps / `@types/*` 升到 19。
  - `@deepseek-ai/schemastery`：`3.19.0` → `3.20.0`（必须与宿主同版，否则 `asVolatile()` 会装进嵌套旧副本）。
  - 从 `dsh.client.inject` 与 devDeps 删除 `@deepseek-ai/dsh-client-ui-settings-plugins`。
- `pnpm-workspace.yaml`：整块 overrides 换到 `0.3.0-rc.1` 线（cordis 4.2.0 / schemastery 3.20.0 / pi-ai 1.9.0）。

### 3.2 客户端

- `src/client/index.tsx`、`src/client/WorkBuddyCard.tsx`：删除对已删除包的 `import type`。
- `tsdown.config.ts`：从 `CLIENT_EXTERNALS` 删除该包（`react` / `react-dom` 保持 external 不变）。
- `src/client/model-label-seat.ts`：`ModelLabelSeatKind` 收录 0.3 新增的 `'hoc'`；`hoc` 与
  `list` / `chain` 一样**不规划任何座位**（它要 `children`，包住的是 owner 自己的内容）。

### 3.3 测试

- `tests/dsh-line.spec.ts`：重写为以 `engines.dsh` 为权威；两条线；比较器按宿主的
  `satisfies(..., { includePrerelease: true })` 求值，另保留裸 semver 悬崖用例。
- `tests/host-0-3-contract.spec.ts`（新增）：React 19 版本与已移除 API、被删客户端包、
  inject 与 devDeps 的双向一致、schemastery 单版本、Node 基线、不引入按宿主分叉的构建开关。
- `tests/slot-core.ts`（新增）：`SlotCore` 改从包的 **`src`** 引入。0.3.0 起包根是
  `immediately` 客户端行的**空 Host 入口**，`/client` 是浏览器 bundle（Node 里 import 即抛），
  而 `src/client/index.ts` 是零运行时依赖的纯核心（只有 React 类型）。
- `tests/pool-render-helpers.tsx`：`act` 改从 `react` 引入——`react-dom/test-utils` 在 19 中**整体移除**。
- `tests/model-label-seat.spec.tsx`：补 `hoc` 的识别与「不规划座位」用例。
- `tests/client-host-contract.spec.ts`、`tests/issue283-optional-client-ui-peers.spec.ts`：inject 断言更新。

### 3.4 CI 与文档

- `.github/workflows/ci.yml`：Node 升到 `24.22.3`；pi-ai 矩阵改为 `1.9.0` / `1.10.0`
  （`dsh-llm-pi-ai@0.3.0-rc.1` 声明 `^1.9.0`）。
- `README.md` / `README.en.md` / `docs/README/07-安装.md` / `RELEASING.md`：宿主范围、两条线、
  `engines.dsh` 优先于 peer、发布核对清单。

---

## 4. 槽位面实测（0.3.0-rc.1 live）

`cordis_inspect` Client `Slots.listSubTree`，逐个核对插件认领的九个座位：

| 槽位 | 0.3.0 的 kind | 与本插件的关系 |
| --- | --- | --- |
| `settings.section` | `list` | 不变，带 `id` 注册 |
| `settings.section.icon` | `list` | 不变，带 `id` 注册 |
| `conversation.input.right` | `list` | 不变 |
| `conversation.input.model.label` | **`single`** | **仍是单格**；插件已同时带 keyed 计划，宿主翻 `keyed` 无需发版 |
| `conversation.composer.dock` | `list` | 不变 |
| `conversation.chat.assistant-actions` | `list` | 不变 |
| `shell.quota-notice` | `chain` | 不变（插件仍不占该座位） |
| `sidebar.panellist` | `list` | 不变 |
| `main` | **`keyed`** | 插件**本来就带 `key: PANEL_ID`** 注册，无需改；这次实测确认这条先见之明生效 |

`conversation.input.model.label` 的标准 props 现在包含 `useTheme`、`useResponsive` 系的
`useMediaQuery` / `useMobile`、`useDocumentPortal` / `useDocumentViewport` 等。插件组件接收
但不读取它们（不自己构造完整 props），所以行为不变；**手工构造 props 的测试**才需要补，
本仓库的组件测试直接传业务 props，不受影响。

---

## 5. 宿主服务面实测

`cordis_inspect` Host `Service.listService` 逐条对照：

| 面 | 0.3.0-rc.1 | 影响 |
| --- | --- | --- |
| `ctx.llm` | `registerAdapter` / `registerConfigurableProviders` / `registerModelDiscovery` 签名未变；`LlmModelInfo.badge` 仍在 | 无 |
| `ctx.settings` | `configure({auto}, fiber)` / `update` / `replace` / `mutate` 未变 | 无 |
| `ctx.webServer` | `register({ kind: 'exact'\|'prefix', path, handler, auth? })` 未变 | 无 |
| `ctx.locale` | `register` / `bind` / `resolveText` 均在 | 无 |
| `ctx.tools` | `register(tool)` 未变 | 生图/生视频工具不受影响 |
| `agent.followup()` | 0.3 宿主 README 仍提供 `followup()` / `steer()` / `inject()` | 「渠道校验继续」功能可用 |
| `dsh-llm` 导出 | `createUserMessage` / `resolveRetryPolicy` 仍在 | 无 |
| `dsh-llm-pi-ai` | `PiAiAdapter` 仍导出；类型检查通过 | 无 |

---

## 6. 验证

| 项目 | 结果 |
| --- | --- |
| `pnpm run typecheck`（两个 tsconfig，对 0.3.0-rc.1 类型） | 通过 |
| `pnpm run build`（tsdown + entry artifacts） | 通过 |
| `pnpm run test` | **283 files / 4303 tests 全绿**（约 57 s） |
| `node scripts/check-pii.mjs` | 通过 |

**变异验证**（逐条改坏，确认会红）：

- 删掉 `engines.dsh` → `declares engines.dsh as the single authority` 红；
- 把上界写回 `<0.3.0-0`（丢掉第二条线）→ 0.3 放行用例红；
- 把 `<0.4.0-0` 写成 `<0.4.0` → 「上界必须挡住下一线预发布」红；
- 把 0.3 下界写成 `0.3.0-0` → 「未验证的 alpha 必须被拒」红；
- 把 `react` devDep 改回 18 → React 19 版本用例红；
- 把 `dsh-client-ui-settings-plugins` 加回 inject → 两条用例红；
- 把 schemastery 的 overrides 改成另一版 → 单版本用例红；
- 去掉 `hoc` 的识别 → 对应用例红。

六条变异都逐条跑过，各自让对应测试变红：`engines.dsh` 置空、上界写成 `<0.4.0`、
React devDep 回 18、把被删客户端包加回 `inject`、schemastery 的 overrides 换成另一版、
去掉 `hoc` 的识别。

（`pool-e2e` 在满负载并发下曾有一例 30s 超时；单文件复跑 50 项 14 s 全绿，整体复跑
亦通过，属并发争用，非 0.3 适配引入的回归。）

---

## 7. 真机挂载结果与仍未验证的两项

1. **真机挂载：已验证（2026-12-13，本机 0.3.0-rc.1）。** 先把 desktop profile 里
   npm 装的 5.38.16 移除，再以 `link:` 装本仓库的 5.39.0。宿主自己的判定库给出了
   改写前后的对照：

   ```text
   改写前  list_bundles → dsh-connect-workbuddy 5.38.16
           error: incompatible-version, runtimeVersion 0.3.0-rc.1,
           requirements: 10 条 peer 全部 unmet
   改写后  Config.listConfigs → [{ id: "include:dsh-connect-workbuddy", name: "dsh-connect-workbuddy", status: "schema" }]
           client Slots.settings.section occupants →
             { registrant: "dsh-connect-workbuddy-client", id: "dsh-connect-workbuddy", order: 35, active: true }
   ```

   即 **host 半挂上了、client 半也注册成功**，不需要重启（DSH 的重组合把它带起来）。
   `codebuddy_ask` 工具在同一时刻出现在工具表里，是 CLI 桥接半边也装载了的旁证。
   注意这次装的是 `link:` 到本工作区，profile 从此指向这个目录；正式分发仍应走 npm 包。
2. **`ctx.slots.spec()` 是否仍在服务实例上**：0.3.0 的 `slots` 服务类型面只列出
   `register` / `registerFactory` / `inject`。缺失时 `declaredSlotKind()` 会保守回退到
   single 座位——当前 `model.label` 本来就是 `single`，所以**行为无变化**；但「宿主翻 keyed
   后自动适配」这条能力需要在 keyed 真正上线时重新确认。
3. **真实业务调用**：对话、账号池、签到、生图/生视频、联网搜索、CLI 桥接都只做了
   「已注册」层面的确认，没有在 0.3 宿主上各跑一次真实请求（那会消耗真实额度）。

---

## 8. 发布注意

- 只有 `engines.dsh` 是权威；改范围先改它，再让 peer/devDeps 与它逐字一致
  （`tests/dsh-line.spec.ts` 会强制）。
- `0.3.0-alpha.*` 被**故意**排除：0.3 线恰好是 React 19 + 删包的线，没跑过的版本不该放行。
- 若上游把 `model.label` 改成 `keyed`，先确认服务的 `spec()` 可读，再删掉这条回退路径。

---

## 9. 二次审查发现的缺陷与处置（2026-12-13）

挂载验证后又做了一轮对抗式只读审查（host 契约 + 客户端槽位），结论如下。

### 9.1 已修：CI workflow 的 job 缩进错误（严重）

上一轮改 CI 注释时，`test-pi-ai-next:` 被写成 4 空格缩进，成了 `test` job 的一个属性，
而不是顶层 job。GitHub Actions 会因此把整个 workflow 判为非法结构（或让 pi-ai 矩阵静默
消失）。肉眼很难发现，所以新增 `tests/ci-workflow.spec.ts` 读原始文本断言 job 键必须在
2 空格、4 空格处不能出现 job 名，并做变异验证（把缩进改回 4 空格 → 测试变红）。

### 9.2 已修：CI 只测 0.3 线，不覆盖 0.2 线（中）

`engines.dsh` 声明两条线，但两个 CI job 全部锁在 0.3 栈（Node 24.22.3 / dsh 0.3.0-rc.1 /
cordis 4.2 / schemastery 3.20 / pi-ai 1.9–1.10）。0.2 基线零覆盖，与「双线支持」的声明
矛盾，而且 ci.yml 自己的注释记载过 pi-ai 代际差异曾造成**静默**的 envelope 回归
（请求没有 system prompt 和 tools，全程无报错）。

补了 `test-dsh-previous-line` job：沿用现有 sed override 手法整体切到 0.2 栈
（Node 22.19.0 / dsh 0.2.2-rc.5 / cordis 4.1.0 / schemastery 3.19.0 / pi-ai 1.3.0），
安装后断言实际版本，再跑 build 与逻辑测试。本地实跑该栈的逻辑测试 3662/3663 通过——
唯一失败的是 0.3 契约测试的 schemastery 断言（它**故意**要求 overrides === dependencies，
而 0.2 leg 把 overrides 改成了 3.19），所以 0.2 leg 排除该 0.3 专用测试文件。

**范围如实限定为 host 半**：`pnpm run typecheck` 与客户端组件测试不在这个 leg 里，因为
`tests/slot-core.ts` 用的是 0.3 才有的 `src/client/index.ts` 路径（0.2 的同名模块在
`src/index.ts`），而且 `dsh-client-ui-settings-plugins` 只在 0.2 存在。声称 0.2 客户端
全覆盖会是假话；job 的注释与测试都写明了这一点。若要覆盖 0.2 客户端半，需要单独维护
一份 0.2 的 inject/路径矩阵，属另一项工作。

### 9.3 审查判定为「无缺陷」的四项

| 检查项 | 结论 |
| --- | --- |
| `channel-continue.ts` 的 `agent.followup()` | 0.3 的真实签名仍是 `followup(message: UserMessage)`；README 里的 `{content, source}` 只是省略了 id/role 的 UserMessage 字面量，`createUserMessage()` 的返回值满足 inbox 校验 |
| `EffortNormalizingAdapter` 对 `PiAiAdapter` 的子类化 | `resolveModel` / `prepareCall` / `stream` 的 override 与 0.3 的实际签名逐项一致，credits 捕获与 effort 钉住仍生效 |
| `package.json` 的 react / schemastery peer 自洽 | react `^18.2.0 \|\| ^19.3.1` 是刻意的双线声明且 optional；schemastery dependencies=overrides=3.20.0，peer 覆盖两条线 |
| 客户端 9 个槽位与 React 19 API | 9 个槽位在 0.3 宿主上全部 available 且本插件注册 active；`shell.quota-notice` 的 chain 声明是「一律 decline」的有意设计；`ModelLabelOwner` props 未变；全 src/client 无 React 19 移除 API |
