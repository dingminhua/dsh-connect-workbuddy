/**
 * ACP 入口（`src/acp.ts`）的挂载契约。
 *
 * 背景：`xintaofei/deepseek-acp` 这类编辑器桥没有桌面端的 `settings` 服务。
 * 主入口 `src/index.ts` 的顶层 `inject = ['llm', 'settings']` 在那种宿主里
 * 会让 Cordis 把 fiber 停在 PENDING——不报错、`apply` 一次都不跑，插件在
 * 日志里只显示「挂上了但没生效」。ACP 侧的实际修复（Codeg 会话验证）是把
 * 入口收窄到 `inject = ['llm']`，`apply` 复用主入口的同一个函数。
 *
 * 这个套件钉住两件事，各对应一种会让修复静默退化的改动：
 *
 *   1. `acp` 入口必须比主入口少声明 `settings`——有人「顺手统一」两个入口的
 *      inject 就会原样复发，且 CI 里没有任何其它测试会红。
 *   2. 两个入口的 `apply` 必须是同一个函数、插件名一致——入口收窄只允许改
 *      服务清单，不允许分叉出一套行为不同的挂载逻辑。
 *
 * @module dsh-connect-workbuddy/tests/acp-entry
 */
import { describe, expect, it } from 'vitest'
import * as acp from '../src/acp.ts'
import * as index from '../src/index.ts'

describe('the acp entry (dsh-connect-workbuddy/acp)', () => {
  it('drops settings from the inject list so pending hosts without a settings service still run apply', () => {
    // The reason the entry exists. A host that serves `llm` but not `settings`
    // (the ACP bridge) leaves the main entry's fiber PENDING forever; the acp
    // entry must only ask for what such a host actually provides.
    expect(acp.inject).toEqual(['llm'])
    expect(index.inject).toContain('settings')
    // And it must stay a SUBSET: narrower, never wider. Adding a service here
    // that the main entry does not declare would break hosts that serve the
    // main entry's set exactly.
    for (const service of acp.inject) expect(index.inject).toContain(service)
  })

  it('reuses the main entry\'s apply and name, so the mount logic cannot fork', () => {
    expect(acp.name).toBe(index.name)
    expect(acp.apply).toBe(index.apply)
  })

  it('does not re-export the main entry\'s namespace wholesale', () => {
    // Re-exporting `*` from './index.ts' would drag the main entry's
    // `inject` (and every other export) back into the acp namespace, and the
    // loader picks whichever `inject` it finds. The entry must declare its
    // own surface.
    expect('inject' in acp).toBe(true)
    expect((acp as unknown as Record<string, unknown>).inject).not.toBe(index.inject)
  })
})
