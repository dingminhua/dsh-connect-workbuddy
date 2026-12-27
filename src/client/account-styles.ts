/**
 * Account-tab layout. Appended after the legacy card and shared series CSS so
 * this compact surface wins without disturbing the other tabs or the sibling
 * bridge plugin that shares series-layout.ts.
 *
 * Colours come from the host's semantic tokens (Radix-based in DSH) with Radix
 * scale fallbacks. Borders stay at 0.5px; radii are reserved for real surfaces
 * and controls, never decorative cards.
 */
export const WORKBUDDY_ACCOUNT_CSS = `
.dsm-workbuddy-usage,
.dsm-workbuddy-pool-alias-popover{
  --wb-text:var(--dsw-alias-label-primary,#202020);
  --wb-muted:var(--dsw-alias-label-secondary,#646464);
  --wb-faint:var(--dsw-alias-label-tertiary,#81858c);
  --wb-line:var(--dsw-alias-border-l2,#0000001a);
  --wb-line-soft:var(--dsw-alias-border-l1,#0000000a);
  --wb-surface:var(--dsw-alias-bg-layer-1,#fff);
  --wb-subtle:color-mix(in srgb,var(--wb-text) 4%,transparent);
  --wb-subtle-strong:color-mix(in srgb,var(--wb-text) 8%,transparent);
  --wb-accent:var(--wb-text);
  --wb-on-accent:var(--dsw-alias-bg-layer-1,#fff);
  --wb-success:var(--dsw-alias-state-success-primary,#30a46c);
  --wb-warn:var(--dsw-alias-state-warn-primary,#ffb224);
  --wb-error:var(--dsw-alias-state-error-primary,#e5484d);
  --wb-focus:var(--dsw-alias-brand-primary,#202020);
}
.dsm-workbuddy-page{overflow-x:hidden}

/* ---- Session defaults ---------------------------------------------------- */
.dsm-workbuddy-usage .dsm-workbuddy-session-account{
  box-sizing:border-box;display:flex;flex-wrap:wrap;align-items:center;gap:6px 14px;
  min-width:0;margin:0;padding:6px 12px 9px;border:0.5px solid var(--wb-line);
  border-radius:8px;background:var(--wb-subtle);color:var(--wb-muted);
  font-size:12px;line-height:20px;
}
.dsm-workbuddy-usage .dsm-workbuddy-session-account legend{
  margin:0 0 0 -4px;padding:0 4px;width:auto;float:none;border:0;
  font-size:13px;line-height:20px;font-weight:600;color:var(--wb-text);
}
.dsm-workbuddy-usage .dsm-workbuddy-session-account label{
  display:inline-flex;align-items:center;gap:6px;min-width:0;max-width:100%;white-space:nowrap;
}
.dsm-workbuddy-usage .dsm-workbuddy-session-account select{
  box-sizing:border-box;height:28px;max-width:min(280px,100%);min-width:0;padding:2px 8px;
  border:0.5px solid var(--wb-line);border-radius:6px;background:var(--wb-surface);
  color:var(--wb-text);font:inherit;font-size:12px;line-height:20px;
}
.dsm-workbuddy-usage .dsm-workbuddy-session-account select:focus-visible{
  outline:2px solid var(--wb-focus);outline-offset:1px;
}
.dsm-workbuddy-usage .dsm-workbuddy-session-account [role="alert"]{color:var(--wb-error);font-size:12px}

/* ---- Pool shell ---------------------------------------------------------- */
.dsm-workbuddy-usage .dsm-workbuddy-pool{
  display:flex;flex-direction:column;gap:10px;margin:0;padding:0 0 4px;min-width:0;
  color:var(--wb-text);font-size:13px;line-height:20px;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool *,
.dsm-workbuddy-usage .dsm-workbuddy-pool *::before,
.dsm-workbuddy-usage .dsm-workbuddy-pool *::after{box-sizing:border-box}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-btn{
  box-sizing:border-box;min-height:28px;padding:3px 10px;border:0.5px solid transparent;
  border-radius:6px;font:inherit;font-size:12px;line-height:20px;font-weight:500;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-btn-outline{
  border-color:var(--wb-line);background:transparent;color:var(--wb-text);
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-btn-outline:hover:not(:disabled){
  border-color:var(--wb-line);background:var(--wb-subtle-strong);color:var(--wb-text);
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-btn-primary{
  border-color:transparent;background:var(--wb-accent);color:var(--wb-on-accent);
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-btn:focus-visible,
.dsm-workbuddy-usage .dsm-workbuddy-pool summary:focus-visible,
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-credit-btn:focus-visible,
.dsm-workbuddy-usage .dsm-workbuddy-pool input:focus-visible,
.dsm-workbuddy-usage .dsm-workbuddy-pool select:focus-visible{
  outline:2px solid var(--wb-focus);outline-offset:1px;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-btn:disabled{opacity:.4;cursor:default}
.dsm-workbuddy-usage .dsm-workbuddy-pool summary{list-style:none}
.dsm-workbuddy-usage .dsm-workbuddy-pool summary::-webkit-details-marker{display:none}
.dsm-workbuddy-usage .dsm-workbuddy-pool summary::after{
  content:"";flex:none;width:6px;height:6px;margin-left:auto;
  border-right:1.5px solid var(--wb-faint);border-bottom:1.5px solid var(--wb-faint);
  transform:rotate(45deg);transition:transform .25s ease-out;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool details[open] > summary::after{transform:rotate(225deg)}

.dsm-workbuddy-usage .dsm-workbuddy-pool-head{
  display:flex;align-items:center;gap:8px 10px;flex-wrap:wrap;min-height:28px;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool-title{
  margin:0;font-size:15px;line-height:24px;font-weight:600;color:var(--wb-text);
}
.dsm-workbuddy-usage .dsm-workbuddy-free-quota-warn{
  flex:1 1 auto;min-width:0;margin:0;font-size:12px;line-height:18px;font-weight:400;color:var(--wb-muted);
}
.dsm-workbuddy-usage .dsm-workbuddy-pool-current-badge{
  margin-left:auto;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
  padding:2px 8px;border:0.5px solid color-mix(in srgb,var(--wb-success) 35%,transparent);
  border-radius:6px;background:color-mix(in srgb,var(--wb-success) 10%,transparent);
  color:var(--wb-text);font-size:12px;line-height:18px;font-weight:500;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool-head-pick{
  margin-left:auto;display:flex;align-items:center;gap:6px;font-size:12px;line-height:20px;min-width:0;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool-head-pick-label{color:var(--wb-muted);white-space:nowrap}
.dsm-workbuddy-usage .dsm-workbuddy-pool-note,
.dsm-workbuddy-usage .dsm-workbuddy-pool-hint{
  margin:0;font-size:12px;line-height:18px;color:var(--wb-muted);
}
.dsm-workbuddy-usage .dsm-workbuddy-pool-dirty{font-size:12px;line-height:20px;font-weight:500;color:var(--wb-text)}
.dsm-workbuddy-usage .dsm-workbuddy-pool-warn,
.dsm-workbuddy-usage .dsm-workbuddy-pool-error{
  margin:0;padding:6px 9px;border:0.5px solid color-mix(in srgb,var(--wb-warn) 35%,transparent);
  border-radius:6px;background:color-mix(in srgb,var(--wb-warn) 10%,transparent);
  color:var(--wb-text);font-size:12px;line-height:18px;white-space:pre-line;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool-error{
  border-color:color-mix(in srgb,var(--wb-error) 35%,transparent);
  background:color-mix(in srgb,var(--wb-error) 8%,transparent);
}
.dsm-workbuddy-usage .dsm-workbuddy-pool-serving-note{padding:0;border:0;color:var(--wb-muted)}

/* ---- Mode bar and on-demand automation ---------------------------------- */
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-settings.dsm-workbuddy-pool-modebar{
  display:flex;flex-direction:column;gap:6px;padding:9px 12px;
  border:0.5px solid var(--wb-line);border-radius:8px;overflow:visible;
  background:var(--wb-subtle);
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-modebar-row{
  display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-height:24px;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .sw{
  position:relative;display:inline-block;width:32px;height:18px;flex:none;cursor:pointer;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .sw input{position:absolute;width:0;height:0;opacity:0}
.dsm-workbuddy-usage .dsm-workbuddy-pool .sw-track{
  position:absolute;inset:0;border-radius:999px;
  background:color-mix(in srgb,var(--wb-text) 20%,transparent);transition:background .25s ease-out;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .sw-track::after{
  content:"";position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;
  background:var(--wb-surface);transition:transform .25s ease-out;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .sw input:checked + .sw-track{background:var(--wb-accent)}
.dsm-workbuddy-usage .dsm-workbuddy-pool .sw input:checked + .sw-track::after{transform:translateX(14px)}
.dsm-workbuddy-usage .dsm-workbuddy-pool .sw input:disabled + .sw-track{opacity:.4}
.dsm-workbuddy-usage .dsm-workbuddy-pool .sw input:focus-visible + .sw-track{outline:2px solid var(--wb-focus);outline-offset:2px}
.dsm-workbuddy-usage .dsm-workbuddy-pool-modebar-label{
  font-size:13px;line-height:20px;font-weight:600;color:var(--wb-text);
}
.dsm-workbuddy-usage .dsm-workbuddy-pool-modebar-state,
.dsm-workbuddy-usage .dsm-workbuddy-pool-checkin-badge{
  flex:none;padding:1px 7px;border:0.5px solid var(--wb-line);border-radius:6px;
  background:var(--wb-surface);color:var(--wb-muted);font-size:12px;line-height:18px;font-weight:500;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool-modebar .dsm-workbuddy-pool-dirty{
  margin-left:auto;padding:1px 7px;border-radius:6px;background:color-mix(in srgb,var(--wb-warn) 16%,transparent);
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-automation{
  display:flex;flex-direction:column;gap:8px;margin-top:2px;padding-top:8px;
  border-top:0.5px solid var(--wb-line-soft);
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-automation-head{
  display:flex;align-items:center;justify-content:space-between;gap:8px;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-automation-title{
  color:var(--wb-text);font-size:12px;line-height:20px;font-weight:500;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-automation-meta{
  color:var(--wb-faint);font-size:12px;line-height:20px;font-variant-numeric:tabular-nums;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-automation-groups{
  display:grid;grid-template-columns:minmax(0,1.15fr) minmax(0,1fr);grid-auto-flow:dense;align-items:start;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-automation-group-title{
  margin:0 0 2px;color:var(--wb-faint);font-size:12px;line-height:18px;font-weight:500;white-space:nowrap;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-automation-groups > .dsm-workbuddy-pool-daily{
  grid-column:1;padding-right:14px;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-automation-groups > .dsm-workbuddy-pool-protect{
  grid-column:2;padding-left:14px;border-left:0.5px solid var(--wb-line-soft);
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-automation-groups > .dsm-workbuddy-pool-automation-group-title.dsm-workbuddy-pool-daily{grid-row:1}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-automation-groups > .dsm-workbuddy-pool-automation-group-title.dsm-workbuddy-pool-protect{grid-row:1}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-auto-checkin,
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-cascade{
  display:flex;flex-direction:column;gap:0;margin:0;padding-top:0;padding-bottom:0;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-toggle{
  display:grid;grid-template-columns:32px minmax(0,1fr);column-gap:8px;align-items:start;
  min-width:0;padding:6px 0;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-toggle > .sw{margin-top:1px}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-toggle-copy{
  display:flex;flex-direction:column;gap:1px;min-width:0;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-toggle-head{
  display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-toggle .dsm-workbuddy-pool-modebar-label{
  color:var(--wb-text);font-size:12px;line-height:20px;font-weight:500;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-toggle .dsm-workbuddy-pool-note{
  color:var(--wb-muted);font-size:12px;line-height:18px;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-auto-checkin-status{
  display:flex;flex-wrap:wrap;gap:2px 10px;margin-top:2px;font-size:12px;line-height:18px;color:var(--wb-muted);
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-auto-checkin-error{color:var(--wb-text)}

/* ---- Members, batch actions and compact device mode ---------------------- */
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-members{
  display:flex;flex-direction:column;gap:8px;min-width:0;border:0;border-radius:0;background:transparent;overflow:visible;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-members-head{
  display:flex;align-items:center;justify-content:space-between;gap:8px 12px;flex-wrap:wrap;padding:0;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-members-title{
  margin:0;font-size:13px;line-height:20px;font-weight:600;color:var(--wb-text);
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-members-actions{
  display:flex;align-items:center;gap:4px 6px;flex-wrap:wrap;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-members-actions .dsm-workbuddy-pool-hint{
  margin-right:2px;color:var(--wb-faint);font-variant-numeric:tabular-nums;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-members-actions .dsm-btn{
  min-height:24px;padding:1px 6px;border-color:transparent;background:transparent;color:var(--wb-muted);font-weight:400;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-members-actions .dsm-btn:hover:not(:disabled){
  border-color:var(--wb-line-soft);background:var(--wb-subtle);color:var(--wb-text);
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-sortseg{
  display:inline-flex;align-items:center;gap:1px;padding:1px;border:0.5px solid var(--wb-line);
  border-radius:6px;background:var(--wb-subtle);overflow:hidden;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-sortseg-btn{
  appearance:none;border:0;border-radius:4px;background:transparent;cursor:pointer;
  padding:1px 8px;font:inherit;font-size:12px;line-height:20px;color:var(--wb-muted);
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-sortseg-btn:hover:not(:disabled):not(.dsm-workbuddy-pool-sortseg-on){
  background:var(--wb-subtle-strong);color:var(--wb-text);
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-sortseg-btn:disabled{opacity:.45;cursor:default}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-sortseg-on{
  background:var(--wb-accent);color:var(--wb-on-accent);font-weight:600;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-actions{
  display:flex;align-items:center;justify-content:space-between;gap:8px 12px;flex-wrap:wrap;padding:0;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-actions-group{
  display:flex;align-items:center;gap:6px;flex-wrap:wrap;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-device-mode{
  display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin:0;padding:0;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-device-mode-title{
  font-size:12px;line-height:20px;font-weight:500;color:var(--wb-muted);
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-device-mode-seg{
  display:inline-flex;align-items:center;gap:1px;padding:1px;border:0.5px solid var(--wb-line);
  border-radius:6px;background:var(--wb-subtle);overflow:hidden;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-device-seg-btn{
  appearance:none;border:0;border-radius:4px;background:transparent;cursor:pointer;
  padding:1px 8px;font:inherit;font-size:12px;line-height:20px;color:var(--wb-muted);
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-device-seg-btn:hover:not(:disabled):not(.dsm-workbuddy-device-seg-on){
  background:var(--wb-subtle-strong);color:var(--wb-text);
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-device-seg-btn:disabled{opacity:.45;cursor:default}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-device-seg-on{
  background:var(--wb-accent);color:var(--wb-on-accent);font-weight:600;
}

/* ---- Account table ------------------------------------------------------- */
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-table{
  container-type:inline-size;border:0.5px solid var(--wb-line);border-radius:8px;overflow:hidden;
  background:var(--wb-surface);
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-row{
  display:grid;grid-template-columns:minmax(0,1fr) minmax(0,auto) minmax(0,1fr) 148px;
  grid-template-areas:
    "account account validity credits"
    "probe   checkin validity actions";
  column-gap:10px;row-gap:2px;align-items:center;padding:8px 12px;
  border-top:0.5px solid var(--wb-line-soft);background:transparent;
  font-size:13px;line-height:20px;color:var(--wb-muted);
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-table:not(.dsm-workbuddy-pool-table-checkin) .dsm-workbuddy-pool-row{
  grid-template-areas:
    "account account validity credits"
    "probe   probe   validity actions";
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-row:first-child{border-top:0}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-row-current{
  background:color-mix(in srgb,var(--wb-success) 6%,transparent);box-shadow:none;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-account{
  grid-area:account;display:flex;align-items:center;gap:6px;min-width:0;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-check{display:inline-flex;align-items:center;flex:none;cursor:pointer}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-check input{margin:0;cursor:pointer;accent-color:var(--dsw-alias-brand-primary,#202020)}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-check input:disabled{cursor:default;opacity:.5}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-account-name{
  display:flex;flex-direction:row;flex-wrap:wrap;align-items:center;gap:2px 6px;min-width:0;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-account-name b{
  min-width:0;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
  color:var(--wb-text);font-size:13px;line-height:20px;font-weight:500;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-account-name span{
  font-size:12px;line-height:18px;color:var(--wb-faint);
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-account-name .dsm-workbuddy-pool-current-tag{
  padding:0 5px;border:0.5px solid color-mix(in srgb,var(--wb-success) 32%,transparent);
  border-radius:4px;background:color-mix(in srgb,var(--wb-success) 12%,transparent);
  color:var(--wb-text);font-size:12px;line-height:18px;font-weight:500;white-space:nowrap;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-order{
  display:inline-flex;align-items:center;gap:4px;flex-wrap:wrap;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-rank{
  display:inline-flex;align-items:center;padding:0 5px;border:0.5px solid var(--wb-line);
  border-radius:4px;background:var(--wb-subtle);color:var(--wb-muted);
  font-size:12px;line-height:18px;font-weight:500;white-space:nowrap;font-variant-numeric:tabular-nums;
}
/* Automatic order is already stated once in the member toolbar; repeating it on
   every row only adds noise. Manual rank badges and arrows stay visible. */
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-rank-auto{display:none}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-move{display:inline-flex;align-items:center;gap:2px}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-move-btn{
  width:20px;height:20px;padding:0;display:inline-flex;align-items:center;justify-content:center;
  border:0.5px solid var(--wb-line);border-radius:4px;background:var(--wb-surface);
  color:var(--wb-muted);font:inherit;font-size:12px;line-height:1;cursor:pointer;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-move-btn:hover:not(:disabled){
  background:var(--wb-subtle-strong);color:var(--wb-text);
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-move-btn:disabled{opacity:.35;cursor:default}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-not-member{color:var(--wb-faint)}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-excluded{color:var(--wb-text);font-weight:500}

/* Validity is one line of secondary metadata; issued-at and owner remain in the
   DOM (owner title keeps its explanation) but no longer grow every row. */
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-validity{
  grid-area:validity;display:flex;flex-direction:row;flex-wrap:wrap;align-items:center;justify-content:flex-start;
  gap:2px 6px;min-width:0;text-align:left;font-variant-numeric:tabular-nums;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-validity-line{
  display:flex;flex-direction:row;align-items:center;gap:4px;min-width:0;white-space:nowrap;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-validity-head{
  font-size:12px;line-height:18px;color:var(--wb-muted);
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-validity-date{
  font-size:12px;line-height:18px;color:var(--wb-faint);
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-validity-bar{
  display:block;width:36px;height:3px;flex:none;border-radius:999px;overflow:hidden;
  background:var(--wb-line);
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-validity-fill{
  display:block;height:100%;min-width:2px;border-radius:999px;background:var(--wb-accent);
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-validity-urgent .dsm-workbuddy-pool-validity-fill{background:var(--wb-warn)}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-validity-expired .dsm-workbuddy-pool-validity-fill{background:var(--wb-faint)}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-validity-meta{
  display:flex;flex-direction:row;align-items:center;gap:4px;min-width:0;white-space:nowrap;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-validity-issued{display:none}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-validity-owner{
  flex:none;padding:0 4px;border:0.5px solid var(--wb-line-soft);border-radius:4px;
  color:var(--wb-faint);font-size:12px;line-height:18px;cursor:help;
}

.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-credits{
  grid-area:credits;display:flex;flex-direction:row;flex-wrap:wrap;align-items:center;justify-content:flex-end;
  gap:2px 6px;min-width:0;justify-self:end;text-align:right;font-variant-numeric:tabular-nums;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-credits b,
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-credits button.dsm-workbuddy-pool-credit-btn{
  color:var(--wb-text);font-size:13px;line-height:20px;font-weight:600;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-credits button.dsm-workbuddy-pool-credit-btn{
  appearance:none;border:0;padding:0;margin:0;background:none;font-family:inherit;cursor:pointer;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-credits button.dsm-workbuddy-pool-credit-btn:hover{text-decoration:underline;text-underline-offset:2px}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-not-checked,
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-soon,
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-unknown{font-size:12px;line-height:18px;color:var(--wb-faint);white-space:nowrap}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-soon{color:var(--wb-muted)}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-daystamps{
  display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:2px;
  font-size:12px;line-height:18px;color:var(--wb-success);
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-daystamp{
  display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;
  border-radius:4px;background:color-mix(in srgb,var(--wb-success) 12%,transparent);cursor:help;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-benefits{
  display:flex;flex-wrap:wrap;align-items:center;gap:2px 6px;min-width:0;
  font-size:12px;line-height:18px;color:var(--wb-muted);
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-benefit{display:flex;flex-wrap:wrap;align-items:center;gap:2px 4px;min-width:0;max-width:100%}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-benefit-urgent{color:var(--wb-text);font-weight:500}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-benefit-tag{
  min-width:0;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-benefit-btn{
  display:inline-flex;align-items:center;justify-content:center;flex:none;height:22px;min-height:22px;padding:0 8px;
  border:0.5px solid color-mix(in srgb,var(--wb-warn) 45%,transparent);border-radius:4px;
  background:color-mix(in srgb,var(--wb-warn) 14%,transparent);color:var(--wb-text);
  font-size:12px;line-height:1;font-weight:500;white-space:nowrap;box-shadow:none;filter:none;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-benefit-btn:hover:not(:disabled){
  background:color-mix(in srgb,var(--wb-warn) 24%,transparent);color:var(--wb-text);filter:none;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-benefit-btn > span{padding-top:0}

.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-probe{
  grid-area:probe;display:flex;flex-direction:column;gap:0;min-width:0;
  font-size:12px;line-height:18px;color:var(--wb-faint);overflow-wrap:anywhere;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-probe-line{
  display:flex;flex-wrap:wrap;align-items:baseline;gap:0 4px;min-width:0;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-probe-main{min-width:0;color:var(--wb-muted);overflow-wrap:anywhere}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-probe-sep,
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-tested-at{
  font-size:12px;line-height:18px;color:var(--wb-faint);white-space:nowrap;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-probe-sep{display:none}
/* Measurement provenance stays available to assistive tech without turning
   every account into a third text line. */
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-probe-prov{
  position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;
  clip-path:inset(50%);white-space:nowrap;border:0;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-checkin{
  grid-area:checkin;justify-self:end;align-self:center;white-space:nowrap;min-width:0;
  font-size:12px;line-height:18px;color:var(--wb-faint);
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-row-actions{
  grid-area:actions;display:flex;flex-wrap:wrap;justify-content:flex-end;align-items:center;gap:2px;
  flex:none;justify-self:end;align-self:center;max-width:100%;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-row-actions .dsm-btn,
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-row-actions .dsm-workbuddy-pool-small-btn{
  min-height:24px;padding:1px 6px;border:0.5px solid transparent;border-radius:5px;
  background:transparent;color:var(--wb-muted);font-size:12px;line-height:20px;font-weight:400;white-space:nowrap;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-row-actions .dsm-btn:hover:not(:disabled){
  border-color:var(--wb-line-soft);background:var(--wb-subtle);color:var(--wb-text);
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-row-actions .dsm-workbuddy-device-gear{
  width:24px;padding:0 4px;line-height:1;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-device-gear-off{opacity:.4}

/* ---- Inline alias editor and secondary panels ---------------------------- */
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-alias-edit{
  appearance:none;display:inline-flex;align-items:center;justify-content:center;flex:none;
  width:20px;height:20px;padding:0;border:0.5px solid transparent;border-radius:4px;
  background:transparent;color:var(--wb-faint);cursor:pointer;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-alias-edit:hover,
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-alias-edit-on{
  border-color:var(--wb-line-soft);background:var(--wb-subtle);color:var(--wb-text);
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-alias-edit svg{display:block}
.dsm-workbuddy-pool-alias-popover{
  position:fixed;z-index:80;box-sizing:border-box;display:flex;flex-direction:column;gap:8px;
  padding:10px 12px;border:0.5px solid var(--wb-line);border-radius:8px;background:var(--wb-surface);
  color:var(--wb-text);font-size:12px;line-height:18px;
  box-shadow:0 6px 18px color-mix(in srgb,var(--wb-text) 14%,transparent);
}
.dsm-workbuddy-pool-alias-popover *{box-sizing:border-box}
.dsm-workbuddy-pool-alias-popover::before{
  content:"";position:absolute;top:-4px;left:16px;width:8px;height:8px;
  background:var(--wb-surface);border-left:0.5px solid var(--wb-line);border-top:0.5px solid var(--wb-line);
  transform:rotate(45deg);
}
.dsm-workbuddy-pool-alias-popover[data-placement="top"]::before{
  top:auto;bottom:-4px;transform:rotate(225deg);
}
.dsm-workbuddy-pool-alias-popover-head{display:flex;align-items:baseline;gap:8px;min-width:0}
.dsm-workbuddy-pool-alias-popover-title{flex:none;color:var(--wb-text);font-weight:600}
.dsm-workbuddy-pool-alias-popover-identity{
  flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--wb-faint);
}
.dsm-workbuddy-pool-alias-input{
  width:100%;height:28px;padding:2px 8px;border:0.5px solid var(--wb-line);border-radius:6px;
  background:var(--wb-surface);color:var(--wb-text);font:inherit;font-size:12px;line-height:20px;
}
.dsm-workbuddy-pool-alias-input::placeholder{color:var(--wb-faint)}
.dsm-workbuddy-pool-alias-input:focus-visible{outline:2px solid var(--wb-focus);outline-offset:1px}
.dsm-workbuddy-pool-alias-error{margin:0;color:var(--wb-error);font-size:12px;line-height:18px}
.dsm-workbuddy-pool-alias-popover-actions{display:flex;align-items:center;justify-content:space-between;gap:6px}
.dsm-workbuddy-pool-alias-popover-buttons{display:inline-flex;align-items:center;gap:4px}
.dsm-workbuddy-pool-alias-popover .dsm-btn{
  display:inline-flex;align-items:center;justify-content:center;min-height:26px;padding:2px 9px;
  border:0.5px solid transparent;border-radius:6px;font:inherit;font-size:12px;line-height:20px;
  font-weight:500;white-space:nowrap;cursor:pointer;
}
.dsm-workbuddy-pool-alias-popover .dsm-btn-outline{border-color:var(--wb-line);background:transparent;color:var(--wb-muted)}
.dsm-workbuddy-pool-alias-popover .dsm-btn-outline:hover:not(:disabled){background:var(--wb-subtle);color:var(--wb-text)}
.dsm-workbuddy-pool-alias-popover .dsm-btn-primary{background:var(--wb-accent);color:var(--wb-on-accent)}
.dsm-workbuddy-pool-alias-popover .dsm-btn:disabled{opacity:.4;cursor:default}
.dsm-workbuddy-pool-alias-popover .dsm-btn:focus-visible{outline:2px solid var(--wb-focus);outline-offset:1px}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-log-disclosure{
  border:0.5px solid var(--wb-line);border-radius:8px;background:var(--wb-surface);overflow:hidden;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-log-summary{
  display:flex;align-items:center;gap:8px;min-height:34px;padding:6px 12px;cursor:pointer;
  color:var(--wb-muted);font-size:12px;line-height:20px;font-weight:500;user-select:none;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-log-summary:hover{color:var(--wb-text)}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-log-count{
  color:var(--wb-faint);font-size:12px;line-height:20px;font-weight:400;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-conflict{
  display:flex;align-items:flex-start;justify-content:space-between;gap:8px 12px;flex-wrap:wrap;padding:8px 10px;
  border:0.5px solid color-mix(in srgb,var(--wb-warn) 35%,transparent);border-radius:6px;
  background:color-mix(in srgb,var(--wb-warn) 10%,transparent);
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-conflict-main{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-conflict-main b{color:var(--wb-text);font-size:12px;line-height:18px;font-weight:600}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-conflict-main span{color:var(--wb-muted);font-size:12px;line-height:18px}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-ghosts{display:flex;flex-direction:column;gap:6px}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-ghost-list{display:flex;flex-wrap:wrap;gap:6px;margin:0;padding:0;list-style:none}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-ghost{
  display:inline-flex;align-items:center;gap:4px;padding:1px 3px 1px 8px;border:0.5px solid var(--wb-line);
  border-radius:6px;background:var(--wb-subtle);color:var(--wb-muted);font-size:12px;line-height:20px;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-ghost-name{max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-ghost-remove{
  display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;padding:0;border:0;
  border-radius:4px;background:transparent;color:inherit;font-size:12px;line-height:1;cursor:pointer;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-ghost-remove:hover:not(:disabled){background:var(--wb-subtle-strong)}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-ghost-remove:disabled{opacity:.45;cursor:default}

.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-log{border:0;border-radius:0;background:transparent;overflow:hidden}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-log-head{
  display:flex;justify-content:flex-end;padding:6px 10px 0;border-top:0.5px solid var(--wb-line-soft);
  background:transparent;font-size:12px;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-log-clear{min-height:24px;padding:1px 7px;font-size:12px;line-height:20px}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-log-body{max-height:220px;overflow-y:auto;padding:4px 0 2px}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-log-row{
  display:flex;gap:8px;padding:5px 12px;border-top:0.5px solid var(--wb-line-soft);font-size:12px;line-height:18px;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-log-row:first-child{border-top:0}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-log-time{
  flex:none;min-width:58px;color:var(--wb-faint);font-variant-numeric:tabular-nums;
}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-log-text{min-width:0;overflow-wrap:anywhere;color:var(--wb-muted)}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-log-ok{color:var(--wb-text)}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-log-warn,
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-log-error{color:var(--wb-text);font-weight:500}
.dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-log-empty{
  padding:10px 12px;border-top:0.5px solid var(--wb-line-soft);color:var(--wb-faint);font-size:12px;line-height:18px;
}

@container (max-width:700px){
  .dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-row{
    grid-template-columns:minmax(0,1fr) minmax(0,auto) minmax(0,1fr) 112px;
    column-gap:8px;padding:8px 10px;
  }
  .dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-tested-at{display:none}
}
@container (max-width:620px){
  .dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-automation-groups{grid-template-columns:minmax(0,1fr)}
  .dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-automation-groups > .dsm-workbuddy-pool-daily{
    grid-column:1;padding-right:0;padding-left:0;border-left:0;
  }
  .dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-automation-groups > .dsm-workbuddy-pool-protect{
    grid-column:1;padding-left:0;border-left:0;
  }
  .dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-automation-groups > .dsm-workbuddy-pool-automation-group-title.dsm-workbuddy-pool-daily{grid-row:1}
  .dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-checkin-block{grid-row:2}
  .dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-growth{grid-row:3}
  .dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-automation-groups > .dsm-workbuddy-pool-automation-group-title.dsm-workbuddy-pool-protect{
    grid-row:4;margin-top:6px;padding-top:8px;border-top:0.5px solid var(--wb-line-soft);
  }
  .dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-auto-checkin.dsm-workbuddy-pool-protect{grid-row:5}
  .dsm-workbuddy-usage .dsm-workbuddy-pool .dsm-workbuddy-pool-cascade.dsm-workbuddy-pool-protect{grid-row:6}
}
@media (max-width:760px){
  .dsm-workbuddy-usage .dsm-workbuddy-session-account label{flex:1 1 100%}
  .dsm-workbuddy-usage .dsm-workbuddy-session-account select{flex:1 1 auto;max-width:none}
}
@media (prefers-reduced-motion:reduce){
  .dsm-workbuddy-usage .dsm-workbuddy-pool summary::after,
  .dsm-workbuddy-usage .dsm-workbuddy-pool .sw-track,
  .dsm-workbuddy-usage .dsm-workbuddy-pool .sw-track::after{transition:none}
}
`
