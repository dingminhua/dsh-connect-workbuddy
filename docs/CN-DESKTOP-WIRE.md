# CN 出站形态：`desktop` 档（issue #477）

> 2026-12-25（复核后更新）。本文说明实验性 opt-in 档位 `wireProfile: 'desktop'` 改了哪些字节、哪些没改、以及证据边界。默认仍是 `balanced`，未做真实账号联网复测前不默认改变所有用户。

## 1. 现象与已有结论

- #477「一直掉线」：CN 区用一段时间后 DSH 报 `API 密钥无效` / `gateway_auth 401`，WorkBuddy 桌面端同时被登出，重登只暂时恢复。
- 维护者 2026-12-24 的结论：证据把触发源收窄到「桥用 desktop 凭据发出的真实 chat 请求」，而不是 probe / 签到 / 成长 / 插件 refresh；5.43.1 的只读门禁（PR #493）只覆盖了诊断与写操作，普通 chat 仍走桌面共享会话。
- 同一批现场还暴露出出站字段差异：chat 的 UA 与归属头版本/身份不一致；虚拟设备档发的是盐派生的 `X-Machine-ID` / `X-Session-ID`，而官方桌面端从不发这两个头名；真实设备档（真 `X-Device-Token`）能多撑几轮。

## 2. 改了什么（opt-in `wireProfile: 'desktop'`，默认仍是 `balanced`）

`desktop` 只接管 **CN 区的 chat 与 token refresh**；国际区、billing、目录、生图/视频、以及显式选择的 `balanced` / `conservative` 档保持原字节。

### 2.1 CN chat（`desktopChatHeaders`）

| 维度 | 改前（`balanced`） | 改后（`desktop`） |
| --- | --- | --- |
| 主机 | `https://copilot.tencent.com` | `https://www.workbuddy.cn`（显式 `cnBase` 覆盖仍最优先） |
| User-Agent | `CLI/2.63.2 CodeBuddy/2.63.2` | `WorkBuddy/5.13.2 WorkBuddy/5.13.2 CLI/2.185.0` |
| `X-IDE-Version` | `5.8.3`（来自 `PRODUCT_UA`） | `5.13.2` |
| `X-Product` | `WorkBuddy` | `SaaS`（官方 5.9.3→5.13.x 抓包恒为 `SaaS`，`X-IDE-*` 才承载产品名） |
| `X-IDE-Type` / `X-IDE-Name` | `WorkBuddy` / `WorkBuddy` | `WorkBuddy` / `WorkBuddy` |
| `X-Client-Version` / `Platform` / `Product` | 无 | `5.13.2` / `windows` / `WorkBuddy` |
| `x-stainless-*` | 无 | `arch=x64 lang=js os=Windows package-version=7.39.0 retry-count=0 runtime=node runtime-version=v22.21.1` |
| Agent 头 | 仅 `X-Agent-Purpose: conversation` | 另加 `X-Agent-Intent: craft`、`X-Agent-Type: main`、`X-Agent-Runtime: local-agent`、`X-Agent-Core: agent-cli` |
| `X-Domain` | 凭据 domain（可能是 `www.codebuddy.cn` / `copilot.tencent.com`） | 固定 `www.workbuddy.cn`，与主机一致 |
| 空身份字段 | 发 `X-No-User-Id` / `X-No-Enterprise-Id` / `X-No-Department-Info: 1` | 缺省即不发（官方桌面端个人号不发这些哨兵头） |
| 设备头 | 盐派生 `X-Machine-ID` / `X-Session-ID`；真 token 仅真实值档 | **不再发派生对**；只有配置了真 token（真实值档的 SDK 或 `deviceToken.file`）才发 `X-Device-Token` |
| 会话头 | 三件套；`X-Root-Request-ID` 仅 balanced；`X-Request-ID` 仅 `usageIdentity` | 三件套 + `X-Request-ID`（= `X-Conversation-Message-ID`，32 位 hex）+ `X-Root-Request-ID`（= `X-Conversation-Request-ID`，32 位 hex）+ `acp-connection-id`（v7 形态） |
| 链路头 | 无 | 每条 chat 一组自洽的 `traceparent` / `b3` / `X-B3-TraceId` / `X-B3-ParentSpanId` / `X-B3-SpanId` / `X-B3-Sampled` / `X-Trace-ID` + `baggage` |
| `Origin` / `Referer` / `Accept-Language` | `https://www.codebuddy.cn` / 同域 / `zh-CN` | 不发（官方桌面端 chat 是 node fetch，无浏览器语义头） |
| `Accept` | `application/json, text/plain, */*` | `application/json` |

`X-Conversation-ID` 仍可由 `stableConversationId` 固定为请求前缀派生的亲和键（默认开），其余消息级、轮次级与链路 id 每次请求现生成。

### 2.2 CN token refresh（`desktopRefreshHeaders`）

- 主机改为 `https://www.workbuddy.cn/v2/plugin/auth/token/refresh`（同样受 `cnBase` 覆盖）。
- UA 改为三段式桌面 UA；补 `X-Client-Version` / `Platform` / `Product`。
- `X-Auth-Refresh-Source` 取 `plugin`；同时带旧 access token（`Authorization: Bearer`）与 `X-Refresh-Token`。
- 补 `X-Request-ID`、`X-User-Id`、`X-Domain: www.workbuddy.cn`、`X-Product: SaaS`。
- 不带 `Origin` / `Referer` / `X-Requested-With` / `Accept-Language` / `X-CodeBuddy-Request`。
- 请求体由 0 字节改为 `{}`（官方 5.13.x 抓包是两字节 JSON 对象）。

### 2.3 设备 token 取链

- `wireIdentity` 让 `desktop` 档也走真实值档的 SDK 取链；取不到真 token 时不发任何设备头（不再用派生 id 对顶上）。
- `createTuringSdk` 的 `productVersion` 改为 `5.13.2`，与 chat / refresh 自称的版本一致。

## 3. 回退

在插件配置里设置：

```yaml
wireProfile: balanced   # 回到 2026-12-25 之前的 P1 头族
wireProfile: conservative  # 回到 5.16.0 字节
```

`balanced` / `conservative` 的 chat 与 refresh 输出逐字节不变，仍分别由 `tests/wire-profile.spec.ts`、`tests/cn-desktop-wire.spec.ts` 钉住。

## 4. 同期同类项目对照（2026-12-25 读取各自 main）

| 项目 | CN chat 主机 | CN chat UA | `X-Client-*` | `x-stainless-*` | Agent 头 | `X-Device-Token` | 设备对 `X-Machine-ID/Session-ID` |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 本插件 `balanced`（改前） | `copilot.tencent.com` | `CLI/2.63.2 CodeBuddy/2.63.2` | 无 | 无 | 仅 Purpose | 仅真实值档 | 虚拟值档默认发（盐派生） |
| 本插件 `desktop`（改后） | `www.workbuddy.cn` | `WorkBuddy/5.13.2 WorkBuddy/5.13.2 CLI/2.185.0` | 有 | 有（7.39.0） | 有 | 有真 token 才发 | 不发 |
| `cv-superding/WorkBuddy-Switch2api`（PR #16） | `www.workbuddy.cn` | 动态桌面版本三段式 | 未见（有 `X-Product: SaaS`、`X-Private-Data`、trace 族） | 未见 | 有（`craft`/`local-agent`/`agent-cli`） | 有（Turing SDK，失败带 `X-Device-Token-Error`） | 不发 |
| `smart-open/TraeWorkAssistant`（#279） | `www.workbuddy.cn` | 三段式（CLI 段 2.161.0） | 未见 | 未见 | 不发 | 不发（认为 CN chat 不需要） | 不发 |
| `misakano7545/workbuddy2api-panel` | `www.workbuddy.cn` | `WorkBuddy/5.13.1 … CLI/2.185.0` | 有 | 有（6.25.0） | 有 | 配了才发 | 不发 |
| `justin0406/workbuddy2api-hub` | `www.workbuddy.cn` | `WorkBuddy/5.13.1 … CLI/2.185.0` | 有 | 有（7.39.0） | 有 | 配了才发 | 不发 |
| `xunianooo/All-in`（Build 296） | `copilot.tencent.com` | `WorkBuddy/5.13.2 … CLI/2.185.0` | 有 | 有（7.39.0） | 有 | 未见 | 未见 |
| `XDTrees/dsh-xdpool` | `copilot.tencent.com` | `WorkBuddy/5.13.2 … CLI/2.185.0` | 未见 | 未见 | 未见 | 未见 | 未见 |

共性：**三段式桌面 UA（带 `WorkBuddy/` 前缀）是共识**；`X-Machine-ID` / `X-Session-ID` 这两个头名在官方桌面端出站抓包里不存在，只有本插件在发。分歧仍在 `X-Device-Token` 是否必需、以及 `copilot.tencent.com` 还是 `www.workbuddy.cn`。本档取更接近官方桌面端的一组（`www.workbuddy.cn` + 完整头族），设备 token 交给真实值档，不伪造。

## 5. 证据边界（必须如实告知）

- 以上是**参考公开同类实现的形态实验 + 离线单测**，**不是官方抓包逐字节复刻，也不是线上有效性证明**。本 PR 没有用任何真实账号做联网复测；上游风控策略可能随时变化，也不能排除吊销还叠加了账号、IP、TLS 指纹、调用节奏等因素。
- 仍保留本插件自己的 `X-Requested-With`、`X-CodeBuddy-Request`、`acp-connection-id` 与 4 成员 `baggage`；仓库外同版本抓包记录这三者已不发且 baggage 为 8 成员，因此不宣称「完整对齐官方 5.13.2」。
- `probeChat` 与诊断路径不进入 desktop 档（仍走 balanced + 旧 CN 主机），避免扩大触发面；显式 `cnBase` 覆盖时 `X-Domain` 跟随解析后的实际主机，不再硬编码 `www.workbuddy.cn`。
- `resolveWireIdentity` 对 desktop 仍解析设备盐，保证国际区/其它 balanced 路径的 `X-Machine-ID` / `X-Session-ID` 不回退丢失。
- **未改**：TLS / HTTP2 指纹（仍是 Node 原生 undici）、请求体字段（`cache_retention`、`extra_vars` 等未补）、图片/视频/目录/billing 路径、账号归属与共享会话策略。
- 只要插件仍用 `owner=desktop` 的凭据发 chat，就仍然共用桌面端会话；最稳妥的规避仍是改用插件独立 OAuth（`owner=plugin`）并避免与桌面端共用同一账号（见 #477 的正对照）。
- 若线上复测发现新的失败形态，先把 `wireProfile` 切回 `balanced` 对照，并保留脱敏时间线。

## 6. 参考

- 本仓库 issue #477（主跟踪）、#491、#516、#439、#468
- `cv-superding/WorkBuddy-Switch2api` #11、PR #16
- `smart-open/TraeWorkAssistant` #278、#279
- `misakano7545/workbuddy2api-panel` `internal/upstream/headers.go`、`cn_contract_test.go`
- `justin0406/workbuddy2api-hub` `internal/upstream/headers.go`、`ua_family_test.go`、`testdata/official_*_head.txt`
- `xunianooo/All-in` `WorkBuddyPolicy.java`、#39
- `XDTrees/dsh-xdpool` `src/upstream.ts`
