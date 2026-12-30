<p align="center">
  <img src="docs/assets/dsh-connect-workbuddy-usage-card.png" width="640" alt="dsh-connect-workbuddy 设置卡：模型目录与倍率、图片与可关闭思考开关、活动标签（本页不含任何账号信息）" />
</p>

<h1 align="center">dsh-connect-workbuddy</h1>

<p align="center"><b>把本机登录的 WorkBuddy 模型（国内版与国际版）接入 DeepSeek Harness：每次刷新自动读取积分倍率，逐模型开关图片输入，多账号可切换，并带国内版每日签到与只读积分概览。</b></p>

<p align="center">
  <a href="README.en.md">English</a> ·
  <a href="#文档索引">文档索引</a> ·
  <a href="CHANGELOG.md">更新日志</a> ·
  <a href="https://github.com/dingminhua/dsh-connect-workbuddy/issues">问题反馈</a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-connect-workbuddy"><img src="https://img.shields.io/npm/v/dsh-connect-workbuddy?style=flat-square&label=npm&color=cb3837" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/dsh-connect-workbuddy"><img src="https://img.shields.io/npm/d18m/dsh-connect-workbuddy?style=flat-square&label=downloads&color=cb3837" alt="npm downloads"></a>
  <a href="https://github.com/dingminhua/dsh-connect-workbuddy/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/dingminhua/dsh-connect-workbuddy/ci.yml?branch=main&style=flat-square&label=tests" alt="test status"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/dingminhua/dsh-connect-workbuddy?style=flat-square" alt="MIT license"></a>
  <a href="https://github.com/dingminhua/dsh-connect-workbuddy/stargazers"><img src="https://img.shields.io/github/stars/dingminhua/dsh-connect-workbuddy?style=flat-square" alt="GitHub stars"></a>
  <a href="https://dshfind.com/plugins/dingminhua/dsh-connect-workbuddy"><img src="https://dshfind.com/api/badge/dingminhua/dsh-connect-workbuddy" alt="dshfind plugin"></a>
</p>

## 简介

一个独立的 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) bundle 插件，把本机已登录的 WorkBuddy 账号接到 DSH 的模型选择器。
国内版与国际版是两个并行供应商（`workbuddy` / `workbuddy-global`），可同时使用、互不干扰；只需本机 WorkBuddy 登录态，或在浏览器里登录一次。

插件本身不提供账号、不共享凭据、不绕过计费：每次调用都消耗**你自己账号**的额度，按上游给出的倍率真实扣费，插件从不修改账号状态。

## 风险提示

> **WorkBuddy 已开始限制非官方客户端请求。上游一旦收紧限制，插件可能失效。请先阅读[免责声明](#免责声明)，自行评估账号风险；使用官方 WorkBuddy 客户端始终是最安全的选择。**

本插件依赖 WorkBuddy 客户端自身的接口（非官方开放 API），上游调整时可能需要跟着调整。详见[风险提示](docs/README/01-风险提示.md)与[已知限制](docs/README/16-已知限制.md)。

## 快速开始

前置：已安装并登录 WorkBuddy 桌面 App；DSH 版本需 `0.1.7-rc.1` 及以上（详见[安装与版本要求](docs/README/07-安装.md)）。

```sh
# 安装
dsh plugin --profile desktop add dsh-connect-workbuddy

# 更新到最新版本（写精确版本号，避免 pnpm 新版本等待期静默回退）
dsh plugin --profile desktop add dsh-connect-workbuddy@<version>
dsh plugin --profile desktop exec dsh-connect-workbuddy doctor   # 第一行确认版本
```

安装、更新或卸载后需重启对应的 DSH 进程。配置入口在**设置面板左侧导航的「WorkBuddy」**。刚发布的版本请写精确版本号，原因与两种绕过路径见[更新](docs/README/08-更新.md)。

### 受支持的宿主范围

本插件要求 DSH `0.1.7-rc.1` 及以上，上界为 `<0.5.0-0`（`0.5.0` 线明确拒绝；`0.3.0-rc.1`、`0.4.0-alpha.1` 与 `0.4.0-rc.1` 已真机复核）。
随包门禁逐条核对 `dsh-*` peer 范围，任一条不满足就会跳过整个组合包。
完整版本判定表与预发布说明见[安装 · 受支持的宿主范围](docs/README/07-安装.md)。

## 功能一览

| 功能 | 说明 | 详细文档 |
| --- | --- | --- |
| 双供应商并行 | 国内版 `workbuddy` / 国际版 `workbuddy-global`，可同时在线，按 tab 分栏管理 | [功能特性](docs/README/02-功能特性.md) |
| 模型管理 | 刷新目录、逐项勾选（草稿需保存）、默认推理档、图片输入、可关闭思考、活动徽标与繁忙度 | [功能特性](docs/README/02-功能特性.md) |
| 自动刷新倍率 | 默认开启、每 6 小时只读重读已保存行的价格与活动徽标，不增删模型；带抖动、失败退避与 429 处理 | [功能特性](docs/README/02-功能特性.md) |
| 账号池 | 多选账号、批量签到/测试、开启后自动换号；成长中心（连签兑换、今日活跃、国内版猫猫旅行，均默认关闭）；成员默认空、显式勾选；每区独立的「自动刷新即将过期的登录」开关 | [账号池](docs/README/06-账号池.md) |
| 只读积分读数 | 卡片与输入框胶囊显示余额，按会话模型自动切区，每 5 分钟刷新 | [功能特性](docs/README/02-功能特性.md) |
| 生图 / 生视频 | `workbuddy_draw_image` / `workbuddy_draw_video`，默认关闭、逐区授权，**会真实扣费** | [功能特性](docs/README/02-功能特性.md) |
| 联网搜索 | 让 DSH 的 `web_search` 走 WorkBuddy 登录态，默认关闭 | [联网搜索](docs/README/03-联网搜索.md) |
| CLI 路线 | `codebuddy_ask` 工具 + `/codebuddy` 指令，让本机 CodeBuddy CLI 直接干活，默认关闭 | [CLI 路线](docs/README/10-CLI路线.md) |
| 命令行诊断 | `status` / `doctor` / `logout`，无需浏览器确认状态 | [命令行](docs/README/11-命令行.md) |

更多能力（模型可用性测试、排队位次、福利领取、扫码登录、凭据导入导出、渠道校验兜底等）见[功能特性全文](docs/README/02-功能特性.md)。

**会话账号**：在模型菜单里选择「跟随全局」（默认）、本区首选账号，或在开池时选「自动推荐并保持」。推荐沿用账号池排序，后续不会仅因排名变化迁移；再次点「重新推荐」会让下次请求重新选号。手动首选在恢复可用后优先使用；自动模式记住成功转移后的账号。池成员、积分安全线及共享冷却优先。关池时不启用自动轮换。账号页的「会话账号」可分别设置新会话和子任务默认值；子任务还可继承父会话最近实际使用的本区账号。仅影响模型请求，不修改全局选择或媒体工具。

**会话积分读数**：输入框旁的积分读数按当前会话与所选区域显示已选账号的余额——会话账号手动首选时显示该首选账号，自动推荐并保持时显示当前实际绑定账号，跟随全局时显示全局当前账号，尚未确定时显示「待选择」。触发器与面板行使用同一标记（会话首选 / 当前绑定 / 跟随全局），全局当前行标为「全局选用」；读不到或失败时显示「不可用」，不显示其它账号或旧值。切换会话、区域或账号会立即清空旧读数并重新读取，旧请求的迟到应答不会覆盖新结果。面板中点击账号行仍是切换全局账号（会明确标注），会话账号请在模型菜单中设置；后台只读取该会话已选账号的余额，不新增全账号轮询。自动模式首次绑定或故障转移后，打开积分面板即可重新读取；面板关闭时按原周期刷新。

**账号别名**：账号页可为本机每个账号设置仅保存在本机的显示别名（按区域与稳定账号 id 保存，默认权限 0600）。保存前会去掉首尾空白，只接受 1–32 个可见字符，拒绝控制字符、不可见格式字符和双向文本覆盖字符；重名时自动追加编号。账号列表、账号池、主会话与子任务选项显示完整的上游账号名（不再打码）；设置别名后显示「别名 · 完整账号名」，清除别名即恢复；只有上游名称为空时才用「账号 1 / 账号 2」按账号管理列表顺序兜底（不跟随池排序）。删除账号会清理其别名，登录续期保留别名。别名不会写入上游账号或凭据，不改变选中账号与账号池排序，也不会发送给 WorkBuddy 或模型。

**国内账号池的限流保护**：在账号池里调整后点「保存」。两个开关只在国内版显示，不影响国际版或手动选号。

- **限流时暂停换号**（`regions.cn.pool.cascadeGuard`，默认开启）：对话首次明确返回 `6004` 时，全池暂停使用该模型 5 分钟，不立即换到下一个账号。30 分钟内每多一个不同账号触发，暂停时间依次升至 10、20、40、60 分钟。受限账号的重试时间以服务端给出的重置时间为下限，池子恢复不代表该账号已解限。
- **自动等待冷却结束再重试**（`regions.cn.pool.autoWaitForReset`，默认关闭）：需同时开启账号池和上述保护。每步最多等待一次，最长 5 小时，可随时取消。

**图标样式**：在设置页「能力」tab 最下方选择，默认是本插件图标，另一个皮肤跟随主题文字颜色；选择立即应用到侧边栏、页头和面板，保存在当前浏览器（其他浏览器需单独设置）。

## 文档索引

各项能力的完整说明按章节放在 `docs/README/`，点击标题即可跳转：

**入门与安全**

- [风险提示](docs/README/01-风险提示.md) — 非官方接口风险与账号评估
- [安装](docs/README/07-安装.md) — 版本要求、宿主范围、安装排错（`ERR_PNPM_IGNORED_BUILDS`）
- [更新](docs/README/08-更新.md) — 市场索引滞后、pnpm 等待期与绕过路径
- [平台支持](docs/README/09-平台支持.md) — Windows / macOS / Linux 差异、服务器搬运凭据
- [免责声明](docs/README/17-免责声明.md) — 账号风险与使用边界

**核心功能**

- [功能特性](docs/README/02-功能特性.md) — 全部能力的完整说明
- [工作原理](docs/README/04-工作原理.md) — 双栈隔离、凭据读取、加密字段处理
- [账号池](docs/README/06-账号池.md) — 自动换号、排序规则、批量动作、出池/回池
- [联网搜索](docs/README/03-联网搜索.md) — WorkBuddy 搜索提供方配置与边界

**网络与排障**

- [CN 网关回退](docs/README/05-CN网关回退.md) — 公司网络 SNI 拦截与备选主机
- [反向代理 / 局域网访问](docs/README/15-反向代理.md) — `trustedHosts` 与 403 排查
- [命令行](docs/README/11-命令行.md) — 诊断命令与设备身份环境变量
- [已知限制](docs/README/16-已知限制.md) — 凭据、策略拒绝、跨区域上下文等已知问题

**进阶与项目**

- [CLI 路线](docs/README/10-CLI路线.md) — CodeBuddy CLI 桥接的配置、权限与边界
- [开发](docs/README/12-开发.md) — 构建、`link:` 安装、宿主心跳、`chatStream()` 用法
- [市场收录与展示](docs/README/13-市场收录.md) — 注册表条目、截图与包元数据
- [隐私与脱敏](docs/README/14-隐私与脱敏.md) — 无遥测承诺与仓库脱敏规则
- [致谢](docs/README/18-致谢.md) — 参照项目与许可证

第三方依赖合规说明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)，许可证见下方。

## 平台支持

Windows、macOS、Linux 都是受支持目标，**Windows 是一等目标平台**：CI 在 `windows-latest`
跑完整套件，凭据路径、进程心跳、App 定位、设置写入四处都有 Windows 专属分支与测试。
各平台差异与已知限制见[平台支持](docs/README/09-平台支持.md)，平台约束登记处见
[`docs/WINDOWS.md`](docs/WINDOWS.md)。

## 免责声明

本项目**仅供个人学习和研究使用**，第三方接入存在账号或功能受限、**账号封禁**等风险；能够正常调用、正常扣费不代表获得官方授权。因使用本项目产生的后果由使用者自行承担，作者不对任何直接或间接损失负责。
本项目与腾讯、WorkBuddy、DeepSeek 均无关联，未获其授权或认可。完整条款见[免责声明](docs/README/17-免责声明.md)。

## 许可证

[MIT](LICENSE) · Copyright (c) 2026 LaoDing
