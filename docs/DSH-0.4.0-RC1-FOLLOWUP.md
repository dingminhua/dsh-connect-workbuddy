# DSH 0.4.0-rc.1 升级复核

> 宿主实测版本：`0.4.0-rc.1`（`@deepseek-ai/dsh` 全部 0.4.0-rc.1、cordis 4.3.0、
> schemastery 3.21.0、pi-ai 1.11.0、React 19.3.1）。当前 Desktop profile 中
> `dsh-connect-workbuddy 5.43.7` 为 `enabled=true`、`fiberPhase=active`。

## 结论

- **版本门禁无需调整**：现有 `engines.dsh` 与 `dsh-*` peer 范围已接受 `0.4.0-rc.1`。
- **运行时无需兼容补丁**：alpha.2 的 agent loop、timer、input-trigger、workspace、session-search、PTC 等变更均未触及插件使用的表面；alpha.1 的 Cordis event options 已在 PR #507 完成。
- **需要同步开发基线**：`dsh-*` 升到 `0.4.0-rc.1`，cordis `4.3.0`，schemastery `3.21.0`，pi-ai 保持 `1.11.0`；补齐 cordis-plugin-include/group/loader `1.3.0`。
- **需要迁移类型声明**：alpha.3 要求 `MessageSourceMap` 在 `@deepseek-ai/dsh-llm/types` 上声明，不能再合并包根入口。

## 验证

- 临时克隆切换到 rc.1 依赖线并迁移声明后，`pnpm run typecheck` 通过。
- 同一临时克隆执行 `pnpm run check`：4873 passed / 2 skipped。
- 类型探针确认 `createUserMessage` 接受 `codebuddy-bridge` 与 `workbuddy-continue`，并拒绝未声明来源。
- 当前 profile 的 WorkBuddy 插件条目为 `active`，Config schema 正常投影。

## 边界

- 本复核验证的是 rc.1 加载、类型与完整测试基线，不宣称完成真实 WorkBuddy 账号的端到端验收。
- #477 的桌面共享会话吊销仍未修复；本版不改变普通 chat 的凭据路径。
