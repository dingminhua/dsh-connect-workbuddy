/** 同系列的公共布局规则。两个桥接插件同步维护此文件，功能专属样式留在 styles.ts。 */
export function seriesLayoutCss(plugin: 'trae' | 'workbuddy'): string {
  const p = `.dsm-${plugin}`
  const u = `${p}-usage`
  const members = plugin === 'trae' ? `${p}-pool-card` : `${p}-pool-members`
  const memberHead = plugin === 'trae' ? `${p}-pool-card-head` : `${p}-pool-members-head`
  const memberTitle = plugin === 'trae' ? `${p}-pool-card-title` : `${p}-pool-members-title`
  const memberActions = plugin === 'trae' ? `${p}-pool-card-tools` : `${p}-pool-members-actions`
  const saveBar = plugin === 'trae' ? `${p}-pool-save-row` : `${p}-pool-save-bar`
  const current = plugin === 'trae' ? `${p}-pool-current` : `${p}-pool-current-badge`
  return `
${p}-page{
 font-family:inherit;
 --dsm-series-sticky-top:-28px;
 --dsm-series-save-bottom:-48px;
 --dsm-series-sticky-bleed:20px;
}
/* 粘性偏移抵消的是“这一层自己声明的 padding”。设置面没有整页 padding，
 * 且真正滚动的是宿主列而不是页根，所以三组值都必须归零；否则页签会顶出
 * 视口，保存栏也会被负 bottom 推到滚动视口下面。 */
${p}-settings{--dsm-series-sticky-top:0px;--dsm-series-save-bottom:0px;--dsm-series-sticky-bleed:0px}
/* Doubled selector so this beats the host's own page rule — but NOT at the cost
 * of the settings surface, which shares the class and overrides its padding to 0
 * (see styles.ts: the Settings panel column is already padded and already
 * scrolls, so this page must not add padding of its own).
 *
 * The doubled class is (0,2,0) and a bare .dsm-workbuddy-settings is (0,1,0), so
 * the padding came back and ate 36px off EACH side of the settings column:
 * measured, the content column went 612px -> 540px, i.e. every card and the
 * account table were 72px narrower than they should be. The owner saw it before
 * any test could ("整体宽度变小了"). The :not() keeps the reach of the rule and
 * gives the settings surface its padding back. */
${p}-page${p}-page:not(${p}-settings){height:calc(100% - 16px);margin-bottom:16px;padding:28px clamp(24px,4vw,48px) 48px;gap:20px}
${u} ${p}-pool-auto-checkin-status{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#777)}
${p}-page-desc{font-size:13px;line-height:20px;color:var(--dsw-alias-label-tertiary,#999)}
${u} ${p}-pool-auto-checkin{display:flex;flex-direction:column;gap:6px;margin-top:8px}
/* 1120px, NOT the 860px the shared series layout shipped with.
 *
 * The page's own rule (styles.ts) has always been 1120px, and that is what the
 * cards, the account table and the settings block were laid out and measured
 * against. The series file narrowed the container to 860 as part of "unifying
 * spacing", which does not unify anything for this plugin: it simply made every
 * block on the page ~23% narrower, took the account table's columns with it, and
 * the owner saw it immediately ("整体宽度变小了，不行，要用原来的宽度").
 *
 * Kept as a SECOND declaration next to the page's own one ON PURPOSE: this file is
 * loaded after styles.ts (it is concatenated onto the same bundle), so it would
 * win the cascade. Stating the same 1120 here is what keeps the shared file from
 * silently re-narrowing the page the next time it is synced from trae. */
${p}-page>*{width:100%;max-width:1120px;min-width:0}
${u}{gap:16px;font-size:13px;line-height:1.5;min-width:0}
${u} .dsm-btn{box-sizing:border-box;font:inherit;font-size:13px;line-height:20px;padding:5px 14px;border-radius:8px;min-height:32px}
${u} .dsm-btn-outline{background:transparent;border-color:var(--dsw-alias-border-l2,#777);color:var(--dsw-alias-label-secondary,#999)}
${u} ${p}-tabs{display:flex;gap:8px}
${u} ${p}-tab-cell{flex:1;min-width:0;padding:8px 12px;border-radius:10px}
${u} ${p}-panels{position:sticky;top:var(--dsm-series-sticky-top,0px);z-index:2;display:flex;gap:2px;margin:0;padding:0;border-bottom:1px solid var(--dsw-alias-border-l1,#777);background:var(--dsw-alias-bg-layer-2,#24262c)}
/* 吸顶背景覆盖卡片两侧内边距，顶部偏移抵消滚动容器的顶部内边距。 */
${p}-page-body ${u} ${p}-panels{margin-inline:0;padding:0 0 8px;border:0;border-bottom:1px solid var(--dsw-alias-border-l2,#777);border-radius:0;background:var(--dsw-alias-bg-layer-3,#202126)}
${p}-page[data-tabs-stuck="true"] ${p}-panels{margin-inline:calc(0px - var(--dsm-series-sticky-bleed,20px));padding-inline:var(--dsm-series-sticky-bleed,20px);border-top:1px solid var(--dsw-alias-border-l2,#777);box-shadow:0 3px 6px rgba(0,0,0,.06)}
${u} ${p}-panel-tab{font-size:13px;font-weight:600;line-height:20px;padding:7px 11px}
${u} ${p}-panel{margin-top:0;min-width:0}
${u} ${p}-models-summary,${u} ${p}-panel-note{margin:2px 0 0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,#999)}
${u} ${p}-free-quota-warn{font-weight:600}
/* 说明段落的间距由容器统一控制，避免与卡片的纵向 gap 叠加。 */
${u} ${p}-region-summary{display:flex;flex-direction:column;gap:2px}
${u} ${p}-region-summary ${p}-models-summary{margin:0}
/* 说明与页签之间保留 8px，抵消外层 16px 间隔中多出的部分。 */
${u} ${p}-region-summary+${p}-panels{margin-top:-8px}
/* 页签底边已经分隔账号区，不在账号池顶部重复画线。 */
${u} #dsm-${plugin}-panel-accounts ${p}-pool{border-top:0;padding-top:0}

${u} ${p}-pool{display:flex;flex-direction:column;gap:12px;margin:0;padding:14px 0 0;border-top:1px solid var(--dsw-alias-border-l2,#777)}
${u} ${p}-pool-head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
${u} ${p}-pool-title{margin:0;font-size:13px;font-weight:600;line-height:18px}
${u} ${current}{margin-left:auto;max-width:100%;overflow-wrap:anywhere;white-space:normal;padding:2px 8px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2,#777);font-size:11px;font-weight:500;line-height:16px;background:var(--dsw-alias-bg-layer-2,#24262c);color:var(--dsw-alias-label-secondary,#999)}
${u} ${p}-pool-settings${p}-pool-modebar{padding:12px 14px;gap:8px;border:1px solid var(--dsw-alias-border-l2,#777);border-radius:12px;background:color-mix(in srgb,var(--dsw-alias-brand-primary,#cf795b) 5%,var(--dsw-alias-bg-layer-2,#24262c))}
${u} ${p}-pool-modebar-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap;min-height:20px}
${u} ${p}-pool-modebar-label{font-size:13px;font-weight:600;line-height:20px}
${u} ${p}-pool-modebar-state{padding:1px 9px;font-size:12px;line-height:18px;border-radius:999px;color:var(--dsw-alias-label-secondary,#999);border:1px solid var(--dsw-alias-border-l2,#777);background:var(--dsw-alias-bg-layer-2,#24262c)}
${u} ${p}-pool-note,${u} ${p}-pool-modebar ${p}-pool-note{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,#999)}
${u} ${members}{display:flex;flex-direction:column;gap:0;min-width:0;border:1px solid var(--dsw-alias-border-l2,#777);border-radius:12px;background:var(--dsw-alias-bg-layer-2,#24262c);overflow:hidden}
${u} ${memberHead}{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px;padding:14px 14px 12px}
${u} ${memberTitle}{margin:0;font-size:13px;font-weight:600;line-height:18px;color:var(--dsw-alias-label-primary,#eee)}
${u} ${memberHead} ${p}-pool-note{margin-top:4px}
${u} ${memberActions}{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
${u} ${memberActions} .dsm-btn{padding:5px 14px;font-size:13px;line-height:20px}
${u} ${p}-pool-count,${u} ${memberActions} ${p}-pool-hint{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,#999)}
${u} ${members} ${p}-pool-actions{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;padding:0 14px 12px}
${u} ${p}-pool-actions-end{margin-left:auto}
${u} ${members} ${p}-pool-action-note{margin:0;padding:0 14px 12px;font-size:12px;line-height:18px}
${u} ${members} ${p}-pool-table{border:0;border-top:1px solid var(--dsw-alias-border-l1,#777);border-radius:0}
${u} ${p}-pool-row{padding:10px 14px;align-items:start;font-size:13px;line-height:18px}
${u} ${p}-pool-row-current{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#cf795b) 5%,var(--dsw-alias-bg-layer-2,#24262c));box-shadow:inset 3px 0 0 var(--dsw-alias-brand-primary,#cf795b)}
${u} ${p}-pool-row-actions .dsm-btn{min-height:26px;padding:2px 10px;font-size:12px;line-height:20px}
${u} ${p}-pool-settings-wrap{display:flex;flex-direction:column;gap:10px;border-top:1px solid var(--dsw-alias-border-l2,#777);padding-top:14px}
${u} ${p}-pool-settings{border-radius:12px;gap:0}
${u} ${p}-pool-settings-wrap :is(h3,h4){margin:0;font-size:13px;font-weight:600;line-height:18px;color:var(--dsw-alias-label-primary,#eee)}
${u} ${p}-pool-set-ctl select{box-sizing:border-box;width:240px;min-width:0;max-width:100%}
${u} ${p}-pool-set{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:12px 14px}
${u} ${p}-pool-set-copy{flex:1;min-width:0;gap:3px}
${u} ${p}-pool-set-copy b{font-size:13px;font-weight:500;line-height:18px}
${u} ${p}-pool-set-copy span{font-size:12px;line-height:18px}
/* ONCE THE SETTINGS ROW STACKS, THE CONTROL TAKES THE WHOLE LINE.
 *
 * Two rules above do the stacking (this file's .pool-set is the flex row, the
 * plugin's own @container turns it into a column), and both of the things that
 * finish that move were being overridden here:
 *
 *   - width:240px on the select — (0,2,1) beats the plugin's (0,1,0) width:100%,
 *     so the dropdown stayed a 240px stub in a 612px column, sitting alone under its
 *     label with ~180px of dead space on each side. The owner's screenshot:
 *     「这个应该 100%宽度啊」.
 *   - align-items:center on .pool-set — (0,2,0) beats the @container's
 *     align-items:stretch, so even a width:100% child would have been centred
 *     at its intrinsic width rather than filling.
 *
 * Restated here rather than narrowed above, because this is the same direction the
 * plugin already declares and the file that wins the cascade has to say it too.
 * Specificity matches the base rules above ((0,2,0)/(0,2,1)) and these come later,
 * so they win by order. */
@container (max-width:620px){
 ${u} ${p}-pool-set{flex-direction:column;align-items:stretch;gap:8px}
 ${u} ${p}-pool-set-ctl{flex:1 1 auto;justify-content:flex-start;max-width:100%;min-width:0}
 ${u} ${p}-pool-set-ctl select{width:100%;max-width:none;min-width:0}
}
${u} ${p}-models-title{font-size:13px;line-height:18px;font-weight:600}
${u} ${p}-model-list{border-radius:12px}
${u} ${p}-model{padding:12px 14px;gap:8px}
${u} ${p}-model-name{font-size:13px;line-height:20px}
${u} ${p}-model-actions,${u} ${p}-pool-save-row{gap:12px;padding-top:12px}
/* 保存栏以整个账号池为粘附范围，避免被更多设置的短父级截住。 */
${u} ${p}-pool-settings-wrap{display:contents}
${u} ${saveBar}{position:sticky;bottom:0;z-index:2;isolation:isolate;padding-bottom:12px;background:var(--dsw-alias-bg-layer-3,#202126)}
/* 滚动容器底部的内边距也属于可见区域，负偏移让背景覆盖到视口底边。 */
${p}-page ${saveBar}{bottom:var(--dsm-series-save-bottom,0px)}
${p}-page ${saveBar}[data-save-stuck="true"]{margin-inline:calc(0px - var(--dsm-series-sticky-bleed,20px));padding-inline:var(--dsm-series-sticky-bleed,20px);border-top:1px solid var(--dsw-alias-border-l2,#777);border-bottom:1px solid var(--dsw-alias-border-l2,#777);border-radius:0;box-shadow:0 -3px 6px rgba(0,0,0,.06)}

${u} #dsm-${plugin}-panel-capabilities:not([hidden]){display:flex;flex-direction:column;gap:14px}
${u} ${p}-prefs{gap:14px;padding:0}
${u} ${p}-pref{font-size:13px;line-height:18px;gap:10px}
${u} ${p}-pref-hint{font-size:12px;line-height:18px}
${u} ${p}-draw-image{margin:0;gap:10px;font-size:13px;line-height:18px}
${u} ${p}-draw-image>span{display:flex;flex-direction:column;gap:3px}
${u} ${p}-draw-image-hint{font-size:12px;line-height:18px}
${u} ${p}-pool-table{container-type:inline-size}
${u} ${p}-pool-current-tag{border:1px solid var(--dsw-alias-border-l2,#777);background:var(--dsw-alias-bg-layer-2,#24262c);color:var(--dsw-alias-label-secondary,#999)}
/* The ≤700px RE-GRID OF THE POOL ROW IS DELIBERATELY ABSENT.
 *
 * The shared series layout used to switch the row to display:flex + flex-wrap:wrap,
 * hide the header and give the actions their own full-width line here. That is the
 * stacked form workbuddy REMOVED: the row is three lines at every width (identity +
 * credits / verdict + timestamp + check-in + buttons / provenance), and its narrow
 * concession is one detail — dropping the absolute timestamp where it cannot sit
 * beside the verdict — not a second layout.
 *
 * Copied over, those four rules cost the row its whole shape: measured in headless
 * Chrome at the 564px Settings column, the row went from 80px to 118px, the header
 * disappeared, and the buttons fell onto a line of their own. The two-class selectors
 * below would have outranked the row's own single-class rule, so nothing warned.
 *
 * The series layout keeps everything that is genuinely shared — sticky tabs, the
 * save bar, the paddings and control metrics — and leaves each plugin row to
 * itself. trae still ships its own stacked form in its own stylesheet. */
/* 自动签到、设备参数和 SDK 是功能差异；沿用公共间距，不移除控件。 */
${u} ${p}-device-mode{margin:0;padding:0 14px 12px}
${u} ${p}-pool .sw{width:36px;height:20px}
${u} ${p}-pool .sw-track::after{top:2px;left:2px;width:16px;height:16px;background:var(--dsw-alias-bg-layer-3,#fff)}
${u} ${p}-pool .sw input:checked+.sw-track::after{transform:translateX(16px)}
@media(max-width:600px){
 /* 设置面已经由宿主负责内边距。这里若只按 page.page 命中，就会在窄屏把
  * padding 和独立页的负偏移一起偷偷加回设置面。 */
 ${p}-page${p}-page:not(${p}-settings){
  padding:20px 16px 32px;
  --dsm-series-sticky-top:-20px;
  --dsm-series-save-bottom:-32px;
 }
 ${u} ${memberHead}{align-items:flex-start}
 ${u} ${memberActions}{flex-wrap:wrap}
 ${u} ${p}-pool-set{flex-wrap:wrap}
 ${u} ${p}-pool-set-ctl{max-width:100%;flex-wrap:wrap}
 ${u} ${p}-pool-set-ctl select{min-width:0;max-width:100%}
}
`
}

function isScrollContainer(element: HTMLElement): boolean {
  const overflow = getComputedStyle(element).overflowY
  return overflow === 'auto' || overflow === 'scroll' || overflow === 'overlay'
}

/**
 * Find the element whose scrollport the sticky descendants actually use.
 *
 * A standalone page owns its scroll; the Settings surface deliberately leaves
 * `overflow: visible`, because the host's Settings column is the scroller.
 * Reading `page.scrollTop` and `page.getBoundingClientRect()` on that surface
 * therefore described a box which never moved.
 */
export function stickyScrollRootOf(page: HTMLElement): HTMLElement {
  for (let candidate: HTMLElement | null = page; candidate !== null; candidate = candidate.parentElement) {
    if (isScrollContainer(candidate)) return candidate
  }
  const scrollingElement = page.ownerDocument.scrollingElement
  return scrollingElement instanceof HTMLElement ? scrollingElement : page
}

interface Scrollport {
  top: number
  bottom: number
}

function scrollportOf(scrollRoot: HTMLElement): Scrollport {
  const rect = scrollRoot.getBoundingClientRect()
  const document = scrollRoot.ownerDocument
  // The document-scrolling element's border box describes its content height,
  // not the visual viewport, so use the window height for that one fallback.
  if (scrollRoot === document.scrollingElement) {
    return {
      top: rect.top,
      bottom: document.defaultView?.innerHeight ?? rect.bottom,
    }
  }
  // `getBoundingClientRect` includes borders and scrollbars; the sticky view
  // rectangle is the inner scrollport those overlays subtract from.
  const bottomInset = scrollRoot.offsetHeight - scrollRoot.clientTop - scrollRoot.clientHeight
  return {
    top: rect.top + scrollRoot.clientTop,
    bottom: rect.bottom - bottomInset,
  }
}

/** 根据页签与保存栏在真实滚动视口中的吸附位置显示边界。 */
export function updateStickyTabs(
  page: HTMLElement,
  scrollRoot: HTMLElement = stickyScrollRootOf(page),
): void {
  const tabs = page.querySelector<HTMLElement>('[role="tablist"][class$="-panels"]')
  const viewport = scrollportOf(scrollRoot)
  const stuck = tabs !== null && scrollRoot.scrollTop > 0 && tabs.getBoundingClientRect().top <= viewport.top + 1
  page.dataset.tabsStuck = String(stuck)
  for (const bar of Array.from(page.querySelectorAll<HTMLElement>('[class$="-pool-save-row"],[class$="-pool-save-bar"]'))) {
    const visible = bar.getClientRects().length > 0
    // 保存栏的负 bottom 用于覆盖内边距，判断吸附时需要计入这一偏移。
    const bottom = Number.parseFloat(getComputedStyle(bar).bottom) || 0
    bar.dataset.saveStuck = String(visible && Math.abs(bar.getBoundingClientRect().bottom + bottom - viewport.bottom) <= 1)
  }
}

/**
 * Keep sticky boundaries in sync with the real scroll ancestor and layout size.
 *
 * The Settings shell can shrink the page when an account is removed without
 * firing a page `scroll` event. Observing both boxes covers that reflow, while
 * listening on the resolved scroll root covers whether the page scrolls itself
 * or delegates to the host's Settings column.
 */
export function observeStickyLayout(page: HTMLElement): () => void {
  const scrollRoot = stickyScrollRootOf(page)
  const update = (): void => { updateStickyTabs(page, scrollRoot) }
  const view = page.ownerDocument.defaultView
  // Viewport scrolling dispatches on the document/window rather than reliably
  // reaching the html element returned as `document.scrollingElement`.
  const scrollEventsBelongToView = scrollRoot === page.ownerDocument.scrollingElement
  update()
  if (scrollEventsBelongToView) {
    view?.addEventListener('scroll', update, { passive: true })
  } else {
    page.addEventListener('scroll', update, { passive: true })
    if (scrollRoot !== page) scrollRoot.addEventListener('scroll', update, { passive: true })
  }
  view?.addEventListener('resize', update)
  const resizeObserver = typeof ResizeObserver === 'undefined'
    ? undefined
    : new ResizeObserver(update)
  resizeObserver?.observe(page)
  if (scrollRoot !== page) resizeObserver?.observe(scrollRoot)
  return () => {
    if (scrollEventsBelongToView) {
      view?.removeEventListener('scroll', update)
    } else {
      page.removeEventListener('scroll', update)
      if (scrollRoot !== page) scrollRoot.removeEventListener('scroll', update)
    }
    view?.removeEventListener('resize', update)
    resizeObserver?.disconnect()
  }
}
