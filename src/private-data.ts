/**
 * 出站隐私声明头：`X-Private-Data`。
 *
 * ## 这个头在说什么
 *
 * 它是官方客户端每一轮对话都带的**一个布尔声明**：这一轮的内容允不允许被拿去
 * 改进模型。取值语义（读的是客户端代码，不是文档）：
 *
 *   `X-Private-Data: true`   —— 这段对话是"私有"的，不要用于模型优化；
 *   `X-Private-Data: false`  —— 允许用于模型优化。
 *
 * 官方把用户开关 `enableModelOptimization.enabled` 翻成这个头，而且**开与关都发**
 * （`codebuddy-lite-wb.mjs` 的 `ModelProvider.getCustomHeaders`：
 * `X-Private-Data = enabled ? 'false' : 'true'`）。桌面端设置里那句
 * 「允许使用你的对话数据帮助改进模型」就是这个开关。
 *
 * ## 为什么本插件要自己发
 *
 * 这个头从来没有出现在插件的出站请求里。它不是被"忘掉"的，而是 3.x 时期为过
 * 网关闸门逐个头二分时**被判定为非必需**、随后一直没请回来（见
 * `src/upstream.ts` 里 {@link conversationHeaders} 的那段测量表）。"非必需"讲的是
 * **能不能过闸**；它与"上游拿不拿这段对话去训练"是两个问题，而当时的二分只回答了
 * 第一个。
 *
 * 直接后果：用户在自己的客户端里把「体验优化计划」关掉之后，官方客户端发出的每一
 * 条请求都带 `true`，而经本插件发出的每一条都不带——于是那条链路对上游来说属于
 * **未声明**。缺省值由上游决定，客户端代码里没有它的证据，所以"缺省就等于关掉"是
 * 一个没有依据的假设。声明比假设可靠。
 *
 * ## 为什么缺省是 `true`（fail-closed）
 *
 * 读不到设置文件、读不懂它的形状、文件不存在（没装桌面端 / 在 WSL 里跑）——这些
 * 情况下本模块给 `'true'`，也就是"别拿去训练"。官方在同样情形下未必这么答
 * （它的 resolve 是"未显式开启即按开启处理"这条路线的另一侧），这里刻意**不照抄**
 * 官方缺省：把这个头的缺省交给上游，等价于替用户做了一个他没做过的决定，而代价
 * 是不可撤回的。
 *
 * 反过来，用户显式打开过「体验优化计划」（`enabled: true`）时照发 `'false'`：
 * 那是他给出的许可，插件没有资格替他收回。
 *
 * ## 覆盖与生效
 *
 *   `DSH_WORKBUDDY_PRIVATE_DATA=on|off`  手动钉死取值（`on` = 声明私有）；
 *   `WORKBUDDY_SETTINGS_FILE=<path>`     设置文件位置覆盖（WSL / 便携安装 / 测试）。
 *
 * 读盘结果缓存 {@link PRIVATE_DATA_CACHE_MS}：改完开关回头看一眼卡片，最多等 30 秒
 * 就生效；不缓存则是每条请求一次 `readFileSync`，而请求是分钟级甚至秒级的。
 *
 * @module dsh-connect-workbuddy/private-data
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 出站头名。值是字符串 `'true'` / `'false'`，不是布尔——HTTP 头没有布尔。 */
export const PRIVATE_DATA_HEADER = 'X-Private-Data'

/** 手动钉死取值：`on` → `'true'`（声明私有），`off` → `'false'`（允许优化）。 */
export const PRIVATE_DATA_ENV = 'DSH_WORKBUDDY_PRIVATE_DATA'

/** 桌面端设置文件的位置覆盖，用来替代 `$HOME/.workbuddy/settings.json`。 */
export const WORKBUDDY_SETTINGS_FILE_ENV = 'WORKBUDDY_SETTINGS_FILE'

/** 读盘缓存窗口。改完开关的最长生效延迟也就是它。 */
export const PRIVATE_DATA_CACHE_MS = 30_000

export type PrivateDataValue = 'true' | 'false'

/**
 * 桌面端设置文件路径：`$WORKBUDDY_SETTINGS_FILE`，否则 `~/.workbuddy/settings.json`。
 *
 * 在 WSL 里 `homedir()` 是 Linux 的家目录，而桌面端的 `settings.json` 在 Windows
 * 那一侧，所以那条路径读不到——此时走 fail-closed 的 `'true'`，需要读到真值的人
 * 用 {@link WORKBUDDY_SETTINGS_FILE_ENV} 指过去。**不做挂载点猜测**：猜错一个
 * `C:\Users\*\...` 的代价是把另一台机器的设置当作自己的，比读不到更糟。
 */
export function settingsFilePath(): string {
  const override = (process.env[WORKBUDDY_SETTINGS_FILE_ENV] ?? '').trim()
  return override === '' ? join(homedir(), '.workbuddy', 'settings.json') : override
}

/**
 * 从设置文件的 JSON 文本里读出 `enableModelOptimization.enabled`。
 *
 * 只认 `{ enabled: boolean }` 这一种形状。裸布尔、别的键名、被改过结构的文档一律
 * 答 `undefined`（= 读不懂），由 {@link privateDataValueFor} 落到 fail-closed。
 * 宽松解析在这里不是好意：把 `{ enabled: "false" }`（字符串）当成 `false` 会
 * **反着**声明用户的意愿，而这条链路上没有任何一次请求能让他发现这个错。
 *
 * 导出是为了测试能直接喂文本——走文件系统才能测到的解析器，最终只会被测到
 * "文件存在"这一条路径。
 */
export function parseModelOptimizationEnabled(text: string): boolean | undefined {
  let doc: unknown
  try {
    doc = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof doc !== 'object' || doc === null) return undefined
  const gate = (doc as { enableModelOptimization?: unknown }).enableModelOptimization
  if (typeof gate !== 'object' || gate === null) return undefined
  const enabled = (gate as { enabled?: unknown }).enabled
  return typeof enabled === 'boolean' ? enabled : undefined
}

/**
 * 开关 → 头的值。**这是唯一一处语义映射**，请求路径与 `doctor` 都读它。
 *
 * `true`（允许优化）→ `'false'`；`false`、`undefined`（读不到 / 读不懂）→ `'true'`。
 * 注意 `undefined` 走的是 `'true'`：缺省不是"照抄官方"，是"别拿去训练"，理由见模块
 * 头的 fail-closed 一节。
 */
export function privateDataValueFor(enabled: boolean | undefined): PrivateDataValue {
  return enabled === true ? 'false' : 'true'
}

/**
 * `DSH_WORKBUDDY_PRIVATE_DATA` 的解析：只认明确的词，其余一律当作没设。
 *
 * 这一侧说的是**开关**不是头值：`on` = 打开隐私保护 = 发 `'true'`。两个方向都提供，
 * 是因为它同时是逃生口（怀疑新头触发网关拒绝时 `off` 立刻退回旧字节）和手动钉死
 * 入口（WSL 里读不到桌面端设置时 `on`）。
 */
export function parsePrivateDataOverride(raw: string | undefined): PrivateDataValue | undefined {
  const value = (raw ?? '').trim().toLowerCase()
  if (value === 'on' || value === '1' || value === 'true') return 'true'
  if (value === 'off' || value === '0' || value === 'false') return 'false'
  return undefined
}

let cached: { at: number; value: PrivateDataValue } | undefined

/**
 * 当前应当发送的值。缓存 {@link PRIVATE_DATA_CACHE_MS}。
 *
 * 环境变量优先于设置文件：它是逃生口，不能被一个读不懂的文件挡住。
 */
export function privateDataValue(): PrivateDataValue {
  const now = Date.now()
  if (cached !== undefined && now - cached.at < PRIVATE_DATA_CACHE_MS) return cached.value
  const forced = parsePrivateDataOverride(process.env[PRIVATE_DATA_ENV])
  let value: PrivateDataValue
  if (forced !== undefined) {
    value = forced
  } else {
    let enabled: boolean | undefined
    try {
      enabled = parseModelOptimizationEnabled(readFileSync(settingsFilePath(), 'utf8'))
    } catch {
      // 文件不存在 / 不是 UTF-8 / 没有读权限：全都是"读不到"，落到 fail-closed。
      enabled = undefined
    }
    value = privateDataValueFor(enabled)
  }
  cached = { at: now, value }
  return value
}

/**
 * 丢掉缓存，下一次调用重新读盘。
 *
 * 只有测试需要它：生产路径靠 30 秒的窗口自然过期，多一条失效通知就多一个可以被
 * 忘掉调用的地方。
 */
export function resetPrivateDataCache(): void {
  cached = undefined
}
