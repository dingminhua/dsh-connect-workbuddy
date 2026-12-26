import { describe, expect, it } from 'vitest'
import { probeResultView } from '../src/client/WorkBuddyCard.tsx'
import { en, zh } from '../src/client/locales.ts'
import type { WorkBuddyWebProbeResult } from '../src/status-paths.ts'

/**
 * Issue #537: the model row's "测试" button showed the generic "请在 WorkBuddy
 * 客户端操作或改用插件 OAuth" even when the Host had already sent the specific
 * reason ("chat probe skipped so the WorkBuddy app is not signed out"). That
 * made users think their whole account was unusable rather than just the
 * diagnostic/write action being read-only.
 */

const zhT = (key: keyof typeof en): string => zh[key] ?? key
const enT = (key: keyof typeof en): string => en[key] ?? key

const hostReason = 'desktop/import credential is read-only; chat probe skipped so the WorkBuddy app is not signed out'

describe('issue #537: read-only probe skipped copy', () => {
  it('shows the Host-specific reason when present', () => {
    const result: WorkBuddyWebProbeResult = { modelId: 'hy4flash-free', outcome: 'skipped', message: hostReason }
    const view = probeResultView(result, zhT)
    expect(view.tone).toBe('warn')
    expect(view.text).toBe(hostReason)
  })

  it('falls back to a localized message that says normal chat still works', () => {
    const result: WorkBuddyWebProbeResult = { modelId: 'hy4flash-free', outcome: 'skipped' }
    const zhView = probeResultView(result, zhT)
    expect(zhView.tone).toBe('warn')
    expect(zhView.text).toContain('普通聊天不受影响')
    expect(zhView.text).toContain('插件 OAuth')
    expect(zhView.text).not.toContain('请在 WorkBuddy 客户端操作')

    const enView = probeResultView(result, enT)
    expect(enView.text).toContain('normal chat still works')
    expect(enView.text).toContain('plugin OAuth')
  })
})
