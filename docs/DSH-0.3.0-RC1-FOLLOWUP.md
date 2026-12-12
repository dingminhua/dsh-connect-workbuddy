# DSH 0.3.0-rc.1 升级复核

> 调研日期：2026-12-12
> 宿主实测版本：`0.3.0-rc.1`（`@deepseek-ai/dsh` 全部 0.3.0-rc.1、cordis 4.2.0、
> schemastery 3.20.0、pi-ai 1.10.0、React 19.3.1）
> 上一份复核：[`DSH-0.2.2-RC5-FOLLOWUP.md`](DSH-0.2.2-RC5-FOLLOWUP.md)（rc.5）
> 结论：**0.3.0-rc.1 没有引入新的运行时适配面；两处已停发的入口删掉即可。**
> 本轮把依赖基线从 0.2.2-rc.5 整体推到 0.3.0-rc.1，并在**不申请版本豁免**的前提下
> 让宿主闸门放行。

## 一、结论速览

| 面 | 状态 | 依据 |
| --- | --- | --- |
| peer 版本范围 | ✅ 已放宽 | `>=0.1.7-rc.1 <0.4.0-0`；`0.3.0-rc.1` 与 `0.3.0` 在宿主闸门下 ADMITTED，`0.4.0-0` 仍 DENIED |
| `dsh-client-ui-settings-plugins` | ✅ 已移除 | 该包停在 `0.2.2-rc.5`，0.3 线不再发布；两处 `import type {}`、`inject`、peer/devDep、tsdown external 全删 |
| `SlotCore` 入口 | ✅ 已适配 | 0.3 根入口只导出 `apply`，客户端运行时可从 `./client` 装载；生产代码只用类型，测试改为双线解析 |
| React 19 | ✅ 无需改代码 | 源码没有 `ReactDOM.render` / `findDOMNode` / `defaultProps` / 字符串 ref；`@types/react` 19.3 下 `tsc` 0 error |
| 工具注册表（Native/PTC） | ✅ 无需改 | `grep` 源码无 `ctx.tools.*` / `tools.resolve` / `tools.executable` / `dsh-tools` 引用 |
| `sessionActivities` 改名 | ✅ 无需改 | 源码无 `sessionActivities` / `sessionPanelActivities` 引用 |
| `working-directory` 上下文拆分 | ✅ 无需改 | 由 `dsh-base` 组合里的 `dsh-working-directory-context` 负责，插件不引用该服务 |
| pi-ai 1.9 目录变化 | ✅ 无需改 | 插件只读 WorkBuddy 上游目录与自己的静态回退表，不依赖 pi-ai 内置模型 ID |
| **本仓库套件** | ✅ 全绿 | 282 文件 / **4288 通过** / 2 按平台跳过；两个 `tsc` 项目 0 error；`check-pii` clean |

一句话：**0.3.0-rc.1 的破坏面落在「停发的客户端包」和「SlotCore 的子路径搬家」两处，
都不需要改插件行为；这一版做的是把依赖基线、宿主范围与测试契据一起跟上。**

## 二、0.3.0-rc.1 的实际破坏面

随包 `docs/upgrade-guide/` 里与客户端插件相关的条目，以及本插件的接触面：

### 2.1 `@deepseek-ai/dsh-client-ui-settings-plugins` 停发

- npm 上最后一个版本是 `0.2.2-rc.5`；`0.3.0-rc.1` 的宿主依赖里没有它，也没有同名替代包。
- 本插件此前只做两件事：`import type {}` 类型增强（`src/client/index.tsx`、
  `src/client/WorkBuddyCard.tsx`），以及把它写进 `dsh.client.inject`。
- 两处 type import 删除后 `tsc` 仍 0 error；卡片的 `settings.section` 注册由
  `@deepseek-ai/dsh-client-ui-settings` 提供，不依赖该包。
- 同时从 `package.json` 的 peer/devDep、`tsdown.config.ts` 的 external 列表删除，
  避免 lockfile 与发布清单继续声称一个不存在的依赖。

### 2.2 `SlotCore` 从根入口搬到 `./client`

- 0.2.x：`@deepseek-ai/dsh-client-ui-slots` 根入口即客户端运行时，`SlotCore` 是根导出。
- 0.3.0-rc.1：根入口变为宿主入口（只导出 `apply`），客户端运行时是
  `./client` 下的 `window.__ModuleLoader__.load({ id, factory })` bundle。
- 生产代码只用 `ctx.slots` 的类型，不受影响；受影响的是四个直接 `new SlotCore()`
  的测试。`tests/slot-core.ts` 现在先读根入口、缺失时安装最小
  `window.__ModuleLoader__` 再动态导入 `./client`，两条宿主线都能驱动**真实**注册表。
- 该 bundle 经检查没有任何外部 `require`；若未来开始 require 宿主模块，loader 会
  直接抛错，而不是悄悄换成桩。

### 2.3 React 19

- 客户端源码没有使用 React 19 移除的 API；`JSX.Element` 仍从 `react` 的 `JSX`
  命名空间导入，`@types/react` 19.3 下可编译。
- `react` / `react-dom` / `@types/react` / `@types/react-dom` 全部升到 19.3 线；
  peer 范围改为 `^18.2.0 || ^19.3.1`，仍保留 0.2 宿主可用的旧线。

### 2.4 宿主范围与闸门口径

- DSH 的 `evaluatePluginCompatibility()` 用 `semver.satisfies(rt, range, { includePrerelease: true })`
  求值；它**不接受 `||` 范围**（旧插件清单若写两段，插件管理器会报
  `unsupported range shape`）。因此上界只能整段推成 `<0.4.0-0`。
- 实测 `evaluatePluginCompatibility(manifest, {}, version)`：

| 宿主版本 | 结果 |
| --- | --- |
| `0.2.2-rc.5` | ADMITTED |
| `0.3.0-alpha.1` | ADMITTED（范围内，但未逐版验证） |
| `0.3.0-rc.1` | **ADMITTED**（本轮验证目标） |
| `0.3.0` | ADMITTED（GA 未发布） |
| `0.4.0-0` / `0.4.0-rc.1` | DENIED（下一线未验证） |

## 三、依赖基线

`pnpm-workspace.yaml` 的 overrides 整块从 `0.2.2-rc.5` 换到 `0.3.0-rc.1`：

| 包 | 旧 | 新 |
| --- | --- | --- |
| `@deepseek-ai/cordis` | 4.1.0 | 4.2.0 |
| `@deepseek-ai/schemastery` | 3.19.0 | 3.20.0 |
| `@earendil-works/pi-ai` | 1.3.0 | 1.10.0 |
| `react` / `react-dom` | 18.3.1 | 19.3.1 |
| `@types/react` / `@types/react-dom` | 18.3 | 19.3 |

`dsh-llm-pi-ai@0.3.0-rc.1` 声明 `@earendil-works/pi-ai ^1.9.0`，1.10.0 落在范围内。

## 四、验证记录

1. `pnpm run typecheck`：两个项目 0 error。
2. `pnpm run build`：`lib/index.js`、`lib/client.js`、`lib/bin.js` 与类型声明全部产出；
   `verify-entry-artifacts` 6 项 ok。
3. `node scripts/check-pii.mjs`：570 文件扫描，clean。
4. `pnpm run test`：**282 文件 / 4288 通过 / 2 按平台跳过**。
5. 隔离 `DSH_HOME`（`/tmp`，不碰本机 profile）：把本版 tarball 装进
   `@deepseek-ai/dsh-base` 组合，`dsh --profile … --dump-config` 正常列出
   `dsh-connect-workbuddy`，stderr 无 `skippedBundles`；headless 启动推进到
   `MISSING_CREDENTIAL`（临时 HOME 没有 DeepSeek 凭据），说明组合与加载阶段已过。
6. 本机现有 web profile 上仍装的是 npm `5.38.16` + 版本豁免；**没有**在本轮改动它。

## 五、未覆盖 / 风险

- 只实测 `0.3.0-rc.1`；`0.3.0-alpha.*`、未来的 `0.3.0-rc.N` / GA 在声明范围内但
  没有逐版跑过。放宽上界等于声明「0.3 线可用」，随后续 rc 仍需复核。
- 真实 Web GUI 的卡片/插槽没有在有凭据的宿主上手工点过；本轮证据是类型、构建、
  全量单测与隔离 profile 组合。建议发布后在 Web 端做一次卡片、模型选择器与
  账号池的目检。
- `dsh-client-ui-settings-plugins` 删除后，若仍有 0.2.x 用户运行旧宿主，卡片的
  `settings.section` 仍由 `dsh-client-ui-settings` 提供，不依赖该包；0.2 线的
  回归由 peer 范围保留、但本轮没有重新安装 0.2.2-rc.5 跑套件。
