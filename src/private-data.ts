/**
 * 出站隐私声明头 `X-Private-Data`。
 *
 * 官方客户端每轮对话都带：桌面端「体验优化计划」关掉发 `true`（这段对话不用于改进
 * 模型），打开发 `false`。本插件 3.x 逐个头二分过网关闸门时判它「非必需」后一直
 * 没发——那是"能不能过闸"，与上游拿这段对话做什么无关。
 *
 * 读不到设置发 `true`（fail-closed）。两个方向都是替用户决定，选这边是因为代价
 * 不对称：多发一次 `true` 只少一次数据使用机会，错发 `false` 不可撤回。
 *
 * @module dsh-connect-workbuddy/private-data
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 出站头名。值是字符串 `'true'` / `'false'`。 */
export const PRIVATE_DATA_HEADER = 'X-Private-Data'

/** 手动钉死：`on` → `'true'`（声明私有），`off` → `'false'`。 */
export const PRIVATE_DATA_ENV = 'DSH_WORKBUDDY_PRIVATE_DATA'

/** 设置文件位置覆盖，默认 `~/.workbuddy/settings.json`。 */
export const WORKBUDDY_SETTINGS_FILE_ENV = 'WORKBUDDY_SETTINGS_FILE'

/** 读盘缓存窗口，也是改完开关的最长生效延迟。 */
export const PRIVATE_DATA_CACHE_MS = 30_000

export type PrivateDataValue = 'true' | 'false'

/**
 * `$WORKBUDDY_SETTINGS_FILE`，否则 `~/.workbuddy/settings.json`。
 * WSL 里 `homedir()` 读不到 Windows 那侧的设置 → fail-closed。不猜挂载点。
 */
export function settingsFilePath(): string {
  const override = (process.env[WORKBUDDY_SETTINGS_FILE_ENV] ?? '').trim()
  return override === '' ? join(homedir(), '.workbuddy', 'settings.json') : override
}

/**
 * 只认 `{ enabled: boolean }`。字符串 `"false"`、裸布尔、坏 JSON 一律 `undefined`：
 * 宽松解析会反着声明用户意愿，而这条链路上没有一次请求能让他发现这个错。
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

/** 开关 → 头值，唯一一处语义映射。`true`（显式同意）→ `'false'`，其余 → `'true'`。 */
export function privateDataValueFor(enabled: boolean | undefined): PrivateDataValue {
  return enabled === true ? 'false' : 'true'
}

/**
 * `DSH_WORKBUDDY_PRIVATE_DATA`：只认 `on` / `off`。
 * 这一侧是开关不是头值——`on` 表示打开隐私保护，也就是发 `'true'`。
 */
export function parsePrivateDataOverride(raw: string | undefined): PrivateDataValue | undefined {
  const value = (raw ?? '').trim().toLowerCase()
  if (value === 'on' || value === '1') return 'true'
  if (value === 'off' || value === '0') return 'false'
  return undefined
}

let cached: { at: number; value: PrivateDataValue } | undefined

/**
 * 当前应发送的值：`pinned` 合法则直接用，否则 env 优先、再读设置文件。
 * 结果缓存 {@link PRIVATE_DATA_CACHE_MS}。
 */
export function privateDataValue(pinned?: string): PrivateDataValue {
  if (pinned === 'true' || pinned === 'false') return pinned
  const now = Date.now()
  if (cached !== undefined && now - cached.at < PRIVATE_DATA_CACHE_MS) return cached.value
  let value = parsePrivateDataOverride(process.env[PRIVATE_DATA_ENV])
  if (value === undefined) {
    let enabled: boolean | undefined
    try {
      enabled = parseModelOptimizationEnabled(readFileSync(settingsFilePath(), 'utf8'))
    } catch {
      // 不存在 / 非 UTF-8 / 无权限，都是"读不到"，落到 fail-closed。
      enabled = undefined
    }
    value = privateDataValueFor(enabled)
  }
  cached = { at: now, value }
  return value
}

/** 丢缓存，下一次重新读盘。只有测试需要它。 */
export function resetPrivateDataCache(): void {
  cached = undefined
}
