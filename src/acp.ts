/**
 * ACP 入口：在编辑器桥（`xintaofei/deepseek-acp`，Codeg / Zed 等 ACP 客户端）
 * 里挂载本插件时使用 `import('dsh-connect-workbuddy/acp')`。
 *
 * 为什么需要单独的入口。桌面宿主提供 `settings` 服务，插件用它驱动配置卡片
 * （`src/index.ts` 的 `ctx.inject(['settings'], …)`）；而 ACP 桥的组合是写死的，
 * 没有 settings 服务。若从 `.` 入口挂载，Cordis 会因 `inject = ['llm', 'settings']`
 * 中服务缺席让 fiber 停在 PENDING——不报错、`apply` 一次都不跑，模型清单完全
 * 不可用，且宿主日志只会把它算成「挂上了但没生效」。
 *
 * 本入口复用同一个 `apply`（provider、adapter、目录刷新全部一致），只把顶层
 * `inject` 收窄到 ACP 宿主实际提供的服务。`settings` 主体内部已经是可选处理：
 * 那段注入是回调式的，服务缺席时只是不注册配置卡片与搜索提供方切换，模型
 * 功能不受影响。
 *
 * 与 `bin` 同一条宿主对等（HOST-PEER）规则在这里天然满足：本入口只 re-export
 * `./index.js` 的符号，宿主包经由主入口的导入在已启动的宿主里解析，本入口
 * 自身不触碰任何宿主包。
 *
 * @module dsh-connect-workbuddy/acp
 */

import * as plugin from './index.js'

export const name = plugin.name

/** ACP 桥没有桌面端的 settings 服务，配置卡片由桌面端单独注入。 */
export const inject = ['llm']

export const apply = plugin.apply
export type { Config } from './index.js'
