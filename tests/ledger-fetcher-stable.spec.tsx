// @vitest-environment jsdom
/**
 * #448 第四轮 review #4：WorkBuddyCard 传给统计面板的 fetcher 必须是稳定引用。
 *
 * WorkBuddyLedgerPanel 的 `load` useCallback 依赖 fetcher，effect 又依赖 load。
 * 旧写法在 JSX 里内联 `fetcher={(url, init) => fetch(url, init)}`，父组件每次
 * re-render 都造一个新函数 → 面板 abort 上次请求、清空数据、重新 GET。用户只是
 * 切个开关或 etc，账本就被反复拉取。
 *
 * 这里执行真实组件：signed-in + 账本开启时挂载卡片，数 ledgers 的 GET 次数；
 * 再让父组件用相同 props 重渲染一次。稳定 fetcher 下 GET 次数不变；变回内联
 * 写法就会多一次（变异验证确认测试会咬）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkBuddyCard } from '../src/client/WorkBuddyCard.tsx'
import { mount, fakeScope, stubFetch, t } from './pool-render-helpers.tsx'

afterEach(() => { vi.unstubAllGlobals() })

function usageOf(): Record<string, unknown> {
  return {
    status: 'signed-in',
    region: 'cn',
    tokenExpiresAtMs: Date.now() + 86_400_000,
    // creditLedgerOn() reads it off the usage document, not the settings scope.
    creditLedgerEnabled: true,
    selectionExplicit: true,
    accounts: [{ accountId: 'cn-1', accountName: 'CN One' }],
    models: [{ id: 'glm-5.3', name: 'GLM-5.3' }],
    enabledModelIds: ['glm-5.3'],
    imageModelIds: [],
    contextBudgets: {},
    credits: { total: 10, expiringSoon: 0, packages: [] },
  }
}

const emptyLedger = {
  days: [], rows: [],
  summary: { days: 0, earnedTotal: 0, spentTotal: 0, expiredTotal: 0, latestTotal: 0, maxDailySpend: 0 },
}

describe('WorkBuddyCard 传稳定 fetcher 给统计面板 (#448 review #4)', () => {
  it('父组件重渲染不会让账本面板重复 GET', async () => {
    const calls = stubFetch(url => {
      if (url.includes('__save')) return { body: { value: {} } }
      if (url.includes('/ledger')) return { body: emptyLedger }
      return { body: usageOf() }
    })
    const props = {
      t,
      settingsScope: fakeScope({ regions: { cn: { enabled: true, creditLedger: true } } }),
      view: 'page',
    }
    const m = await mount(WorkBuddyCard, props)
    await m.settle()

    // 面板初始是 accounts tab；点开 ledger tab 才挂载 WorkBuddyLedgerPanel。
    const ledgerTab = Array.from(m.container.querySelectorAll<HTMLElement>('[role="tab"]'))
      .find(el => el.id === 'dsm-workbuddy-tab-ledger')
    if (ledgerTab === undefined) throw new Error('ledger tab not found')
    await m.click(ledgerTab)
    await m.settle()

    const ledgerGets = () => calls.filter(c => c.url.includes('/ledger')).length
    const first = ledgerGets()
    expect(first).toBeGreaterThan(0)

    // 相同 props 再 render 一次：等价于父组件的一次普通 re-render。
    await m.update(props)
    await m.settle()
    expect(ledgerGets()).toBe(first)
  })
})
