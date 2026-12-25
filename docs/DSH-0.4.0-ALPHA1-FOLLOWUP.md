# DSH 0.4.0-alpha.1 升级复核

> 调研日期：2026-12-24
> 宿主实测版本：`0.4.0-alpha.1`（`@deepseek-ai/dsh` 全部 0.4.0-alpha.1、cordis 4.2.2-alpha.3、
> schemastery 3.20.2-alpha.3、pi-ai 1.11.0、React 19.3.1）；对照组 `0.3.0-rc.5`。
> 上一份复核：[`DSH-0.3.0-RC1-FOLLOWUP.md`](DSH-0.3.0-RC1-FOLLOWUP.md)。
> 结论：**安装门禁是唯一阻断面；放宽上界并把开发基线整块推到 alpha 后，插件无需改运行时行为。**

## 一、结论速览

| 面 | 状态 | 依据 |
| --- | --- | --- |
| peer / engines 范围 | ✅ 已放宽 | `>=0.1.7-rc.1 <0.5.0-0`；官方 npm 0.4.0-alpha.1 宿主闸门 ADMITTED，rc.5 仍 ADMITTED，0.5.0-0 与 0.4.0 以上的下一线 DENIED；未使用 `allow-version` |
| 真实安装（pnpm） | ✅ 通过 | 隔离 `DSH_HOME` 中 `dsh plugin --profile web/headless add <tarball>` 成功 |
| 真实 Loader | ✅ 通过 | `--dump-config` 含插件行；headless 启动推进到默认路由凭据缺失，没有插件加载错误 |
| Web 用户界面 | ✅ 通过 | 真实 Chromium 打开 alpha Web：两个插件页（设置 → WorkBuddy / Command Code）与 Models 页的 WorkBuddy、WorkBuddy Global、Command Code 提供方卡片均渲染，0 console error/pageerror |
| 依赖基线 | ✅ 已整体升级 | overrides + lockfile 指向 0.4.0-alpha.1 / cordis 4.2.2-alpha.3 / schemastery 3.20.2-alpha.3 / pi-ai 1.11.0；`tsc` 两个 program 0 error |
| pi-ai 1.11 目录 | ✅ 无需改 | 插件只注册自有的 `workbuddy` / `workbuddy-global` 目录；`createAssistantMessageEventStream`、`createProvider`、`isContextOverflow` 与 `openAICompletionsApi` 导入仍存在，适配器测试全绿 |
| 宿主事件 | ✅ 无需改 | 插件只监听 `session/event`（alpha 仍在并仍以 `(session, event)` 派发）；未使用 `agent/request-error` / `agentCarrier` |
| Cordis 关联键 | ✅ 无需改 | 客户端只用 `ctx.get('pluginNavigation')` 等普通服务；未使用 `remote.*` 关联注入，不存在 dot/colon 迁移项 |
| 本仓库套件 | ✅ 全绿 | `pnpm run typecheck`、`pnpm run build`、`pnpm run check:pii`、`pnpm run test` 见最终验证记录 |

## 二、0.4.0-alpha.1 的接触面核对

- **门禁**：未升范围的 5.43.1 在 alpha 安装时被拒绝：`Plugin dsh-connect-workbuddy@5.43.1 is incompatible with dsh 0.4.0-alpha.1: requirements {"engines.dsh":">=0.1.7-rc.1 <0.4.0-0"}`。本版把 23 处 `dsh-*` peer / devDependency 范围与 `engines.dsh` 一并对齐为 `>=0.1.7-rc.1 <0.5.0-0`，测试 `tests/dsh-line.spec.ts` 仍看守下一线预发布（0.5.0-0 起 DENIED）。
- **Output cap fitting（宿主新增）**：alpha 的 `dsh-llm` 会在请求出站前按上下文窗口估算并下调 `max_tokens`（`output-cap.ts`）。这是宿主行为，插件只声明模型的 context/maxTokens 元数据，不需要调整；实际调用在宿主内由官方 fitting 处理。
- **Cordis 事件选项**：`ctx.on` / `once` 的第三参数改为 `EventOptions` 对象；本插件没有布尔 `prepend` 调用（`session/event` 为两参数）。
- **React 19 客户端 / slot 契约**：源码在 `@types/react` 19.3 下两个 program 零错误；`conversation.input.model.label` 的 kind 在挂载时读取 `ctx.slots.spec()`，alpha 仍为 single，registration 正常；其余 slots 名称在 alpha 的 `SlotMap` 中均存在。
- **控制面**：`dsh-settings`、`dsh-host-webserver`、`dsh-attachment`、`dsh-atomic-write` 等被导入符号与 alpha 导出逐一比对无缺失；Web `/plugins/dsh-connect-workbuddy/usage` 路由在 alpha 返回 200。

## 三、验证边界

- 实测宿主：官方 npm `@deepseek-ai/dsh@0.4.0-alpha.1` 与 `0.3.0-rc.5`；**未宣称测试过 0.4.0 正式版**（尚未发布）；`0.4.0` 仅做静态 semver 门禁核对。
- 没有使用任何真实账号、凭据或消息；上游模型调用未在真实 alpha 宿主上发起（隔离 `HOME` 下没有 WorkBuddy 登录态，headless 只到默认路由凭据缺失）。模型/账号相关行为由仓库既有离线测试覆盖。
- 未运行 Windows 桌面组合、`dsh plugin update` 在线更新或发布流程。
