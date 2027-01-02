/**
 * Plugin-card copy registered under the settings.workbuddy locale namespace.
 *
 * 参考：dingminhua/dsh-connect-trae（MIT，Copyright (c) 2026 LaoDing）
 *   — `row.*` 的文案键约定与中英 1:1 键对齐（`zh: Record<Key, string>`
 *     强制双语同步）来自该项目，其又继承自
 *     dingminhua/dsh-subagent-default-model（MIT）。
 * 改动：文案按 WorkBuddy 的实际情况改写（积分套餐、模型倍率、多账号）。
 *
 * @module dsh-connect-workbuddy/client/locales
 */

export const en = {
  'sessionAccount.title': 'Session account',
  'sessionAccount.loading': 'Loading…',
  'sessionAccount.detailSeparator': ', ',
  'sessionAccount.follow': 'Follow global',
  'sessionAccount.auto': 'Recommend and keep',
  'sessionAccount.inherit': 'Inherit parent',
  'sessionAccount.main': 'New sessions',
  'sessionAccount.child': 'New subagents',
  'sessionAccount.again': 'Recommend again',
  'sessionAccount.served': 'Last used',
  'sessionAccount.missing': 'Unavailable',
  'sessionAccount.failure': 'Could not update session account',
  'sessionAccount.reason.not-pool-member': 'Not a member of this region’s account pool',
  'sessionAccount.reason.credential-expired': 'Read-only credential expired; update it in the source app',
  'sessionAccount.reason.rate-limited': 'Cooling down',
  'sessionAccount.reason.rate-limited-at': 'Cooling down until {time}',
  'sessionAccount.reason.out-of-credit': 'Out of credits',
  'sessionAccount.reason.below-credit-floor': 'Below the credit safety line',
  'sessionAccount.reason.credential-rejected': 'Credential rejected; sign in again',
  'sessionAccount.reason.account-restricted': 'Account restricted by WorkBuddy',
  'sessionAccount.reason.model-busy': 'Model busy',
  'sessionAccount.reason.unusable': 'Credential unusable',
  'sessionAccount.reason.not-found': 'Account no longer exists',
  'sessionAccount.reason.unavailable': 'Temporarily unavailable',
  'sessionAccount.reason.failed': 'Last account test failed',
  'sessionAccount.snapshot.credits': '{credits} credits',
  'sessionAccount.snapshot.expires': 'Expires {time}',
  'sessionAccount.snapshot.cooldown': 'Cooling until {time}',
  'sessionAccount.snapshot.readOnly': 'Read-only: {reason}',
  'sessionAccount.readOnly.desktop': 'desktop credential',
  'sessionAccount.readOnly.import': 'imported credential',
  'sessionAccount.readOnly.unknown': 'legacy credential',
  'sessionAccount.autoUnavailable': 'No pool account is currently available',
  'row.autoReviewAccount': 'Auto-review account',
  'row.autoReviewAccountFollow': 'Follow normal session/global routing',
  'row.autoReviewAccountHint': 'Pin only DSH auto-review requests to this account. Main and subagent sessions keep their own account routing; a dedicated account never fails over to another account.',
  'row.autoReviewAccountMissing': 'Saved account is no longer available',
  'row.accountDefaultLabel': 'Account {index}',
  'row.accountAliasesTitle': 'Account aliases',
  'row.accountAliasesSummary': '{count} accounts',
  'row.accountAliasesHint': 'Aliases stay on this computer and are never sent to the model. Both the alias and the full account name are shown.',
  'row.accountAliasOriginal': 'Signed-in account: {accountName}',
  'row.accountAliasInputAria': 'Alias for {accountName}',
  'row.accountAliasPlaceholder': 'Alias (1–32 characters)',
  'row.accountAliasSave': 'Save alias',
  'row.accountAliasClear': 'Clear alias',
  'row.accountAliasCancel': 'Cancel',
  'row.accountAliasEditAria': 'Edit alias for {accountName}',
  'row.accountAliasEditTitle': 'Edit alias',
  'row.accountAliasSaving': 'Saving…',
  'row.accountAliasSaved': 'Alias saved',
  'row.accountAliasCleared': 'Alias cleared',
  'row.accountAliasSaveFailed': 'Could not save alias: {reason}',
  'row.accountAliasErrorTooLong': 'Use at most 32 visible characters.',
  'row.accountAliasErrorControl': 'Control and invisible characters are not allowed.',
  'row.accountAliasErrorBidi': 'Bidirectional override characters are not allowed.',
  'row.accountAliasErrorInvalid': 'Enter a valid alias.',
  'row.accountAliasErrorAccount': 'This account is no longer signed in on this computer.',
  'row.accountAliasErrorUnavailable': 'This Host does not support account aliases.',
  'nav.panel': 'WorkBuddy',
  'row.iconStyleLead': 'Appearance — what the plugin looks like, not what it may do.',
  'row.iconStyleLabel': 'Icon style',
  'row.iconStyleHint': 'Takes effect on the click in the sidebar, the page header and the panel. The default is this plugin\'s own icon; the alternative skin follows the theme\'s text colour. The choice is stored in this browser only.',
  'row.iconStyleClaude': 'Claude style',
  'row.iconStyleOriginal': 'Default icon',
  'row.iconStyleSaveFailed': 'The icon choice could not be saved. Check browser storage permissions.',
  'nav.back': 'Back to conversation',
  'row.title': 'WorkBuddy credits & models (dsh-connect-workbuddy)',
  'row.desc': 'Use WorkBuddy models in DSH with multiple accounts, automatic failover, daily check-in and credit tracking.',
  'row.expand': 'Expand',
  'row.collapse': 'Collapse',
  'row.tabCn': 'Domestic',
  'row.tabGlobal': 'Global',
  'row.tabHint': 'Domestic and international providers are independent and can both be active. Changes on one do not affect the other.',
  // The free (×0) models are NOT unlimited: the upstream rate-limits them by
  // single-request volume (6004, measured ~25k tokens through / ~30k refused)
  // and by model-side load (14003). Neither is a cumulative per-window token
  // quota the plugin can read — there is no field for it — so this line states
  // the LIMITATION without naming a mechanism the plugin cannot verify.
  // Stated separately from `tabHint` and in bold because the misreading it
  // prevents is expensive: a user who believes ×0 means unlimited reads a 6004
  // as "the plugin is broken" instead of "this request is too big / too busy".
  'row.tabFreeQuotaWarn': 'Free models are not unlimited — the upstream limits them by request size and load.',
  'row.tabSwitchHint': 'Uncheck to switch this provider off. Its models disappear from the DSH model picker; your account, credits, and model settings are kept and return when you check it again.',
  'row.tabSwitchAria': 'Offer the {region} provider to DSH',
  'row.tabOffNotice': 'This provider is switched off: none of its models are offered to DSH. Your account, credits, and model settings are kept — check the box above the tab to bring it back.',
  'row.signedOutHint': 'Sign in once in the WorkBuddy desktop app; this plugin follows that sign-in automatically.',
  'row.signedOutWrongRegion': 'Your WorkBuddy sign-in was found, but it belongs to the other region tab. Switch tabs above to use it — there is nothing to sign in again.',
  'row.signedOutEncrypted': 'Your WorkBuddy sign-in is present, but its token fields are encrypted and the plugin could not read the key. Install the WorkBuddy desktop app, or set WORKBUDDY_APP_EXECUTABLE to its executable — signing in again will not change this.',
  'row.searchedTitle': 'Paths checked',
  'row.searchedHint': 'If your WorkBuddy keeps its login somewhere else, point the plugin at it with the WORKBUDDY_AUTH_FILE environment variable.',
  'row.reasonMissing': 'not found',
  'row.reasonUnreadable': 'unreadable',
  'row.reasonInvalid': 'no usable token',
  'row.reasonEncrypted': 'encrypted — needs the desktop app',
  'row.reasonWrongRegion': 'belongs to the other region',
  'row.sourceDesktop': 'desktop app',
  'row.sourceDsh': 'plugin copy',
  'row.searchedMore': 'Show the {count} path(s) that were not found',
  'row.reloginHint': 'If errors occur, sign back in to the WorkBuddy app.',
  // Shown when the Host reports that the hidden accounts could NOT be brought
  // back: on Windows a locked vault file can defeat both the unlink and the
  // rewrite. Says what happened and what to do, instead of leaving the user
  // with a rescan that looks like it worked.
  'row.rescanHidesKept': 'The accounts you removed are still hidden: the plugin could not update its own list file. On Windows this is usually a file lock — close antivirus or sync tools that may be holding files in the DSH profile, then try again.',
  'row.credentialRejectedTitle': 'WorkBuddy refused this account\'s token',
  // Headline for a token that was refused during REFRESH (issue #285), when the
  // region stays signed-out but its accounts are still on disk. The dedicated
  // refusal block below carries the switch/re-login advice.
  'row.credentialRejectedNotice': 'The signed-in token was refused by WorkBuddy, but your local accounts are still present — see the recovery options below.',
  'row.credentialRejectedIntro': 'The token for "{accountName}" is no longer accepted by the upstream, so credits and check-in are unavailable. Signing in again only helps if the problem is the token itself — here is what actually applies:',
  'row.credentialRejectedSwitch': 'Another sign-in on this machine answered the upstream: "{accountName}". Switching to it fixes this — no need to sign in again.',
  'row.credentialRejectedSwitchAction': 'Switch to "{accountName}"',
  'row.credentialRejectedRelogin': 'No other local sign-in exists to switch to. Sign in again in the WorkBuddy desktop app.',
  'row.credentialRejectedChoose': 'Other local sign-ins exist but none of them answered the upstream just now. Try switching to one above; if none works, sign in again in the desktop app.',
  'row.requestFailed': 'Request failed',
  // Shown when a REFRESH failed but the last good snapshot is still on
  // screen — distinct from `row.requestFailed`, which replaces the panel.
  'row.requestFailedHint': 'Refresh failed — showing the last loaded data: {message}',
  // Shown when NO document ever landed for the region, so there is nothing to
  // fall back to. Distinguishes a transient transport failure (recoverable,
  // hence the automatic retry and the button) from a refused request.
  'row.usageErrorHint': 'Could not read the account status: {message}. The local DSH service may have just restarted — retrying automatically.',
  'row.usageRetry': 'Retry',
  // The Host's loopback gate refused the card's OWN request with 403 (issue
  // #261). The body names the gate, and that is the only actionable fact:
  // re-signing in to WorkBuddy cannot change a Host header. Generic error copy
  // ("sign back in", "the service may have just restarted") is false here.
  'row.usageGateRefusedTitle': 'The host refused this card\'s request (HTTP 403)',
  'row.usageGateHostRefused': 'The host did not recognise the address this page was opened from, so it refused the request before the plugin could read anything. This is not a sign-in problem — signing in again will not help. Open DSH at its local address (127.0.0.1) instead of a LAN address or reverse proxy; if you must use that address, add it to this plugin\'s trustedHosts setting (same authority as the host\'s --trusted-host).',
  'row.usageGateOriginRefused': 'The host refused the request because the page that sent it came from a different site. Open this card from inside the DSH window itself, not from a bookmark to a mirrored page.',
  'row.poolErrUnavailable': 'The account pool is not available in this build (or its batch route is missing). Restart the app; if it persists, the plugin needs reinstalling.',
  'row.poolErrFailed': 'The batch failed on the host side: {message}',
  'row.poolErrHttp': 'The batch was refused (HTTP {status}). Check the plugin is up to date and try again.',
  'row.poolErrRouteMissing': 'The batch endpoint did not answer (HTTP {status}, no body) — the DSH Host is probably still running older plugin code, so this route is not registered. Quit DSH completely and start it again, then retry.',
  'row.poolErrNoMembers': 'No account is checked into this pool — the batch had nothing to run. Check at least one account and save.',
  'row.poolErrNoLiveMembers': 'Every account checked into this pool has lost its local sign-in, so the batch had nothing to run. Sign in again in the WorkBuddy desktop app, or save to drop them.',
  'row.poolErrNoFreeModel': 'This region has no zero-multiplier model to test with. Refresh the model catalog, or pick a target model yourself.',
  'row.poolErrNoCheckin': 'This region has no daily check-in — the action is not offered here.',
  'row.poolErrTravelUnsupported': 'Cat travel is only available for the domestic region — this region does not offer the action.',
  'row.poolErrStaleModel': 'The target model is no longer offered by this region. Pick another, or switch back to automatic.',
  'row.creditsError': 'Credit query unavailable: {message}',
  'row.turnCredits': 'Priced turns in this region: {turns} — {total} credits',
  'row.turnCreditsLast': '· most recent priced turn {last}',
  'row.footerCredits': 'WorkBuddy · {amount} credits used',
  'row.footerCreditsPartial': 'WorkBuddy · {amount} credits reported',
  'row.footerCreditsZeroReported': 'WorkBuddy · upstream reported 0 credits (actual charge unconfirmed)',
  'row.turnCreditsUnknown': '· {count} turn(s) the upstream did not price',
  'row.refresh': 'Refresh',
  'row.refreshing': 'Refreshing…',
  'row.accountUnnamed': 'Unnamed account',
  'row.accountsHint': 'Choose from locally detected sign-ins. Tokens are never shown or saved in DSH settings.',
  'row.accountsRescan': 'Detect accounts again',
  'row.accountsScanning': 'Detecting…',
  // Shown while the FIRST paint is in flight (issue #77). It replaces the
  // signed-out guidance, which used to render here and told signed-in users
  // they were not signed in for as long as the usage route took.
  'row.accountsLoading': 'Loading your accounts…',
  'row.accountsWriteFailed': 'The account change was not saved: {message} — the active profile\'s configuration file could not be updated (on Windows it may be locked by an antivirus scanner or a sync client). Your previous choice is still in effect; close whatever holds that file and try again (see docs/WINDOWS.md in the plugin repo for the exact path).',
  'row.selectionLostHint': 'The saved account no longer exists locally.',
  'row.selectionLostChoose': 'Choose a current account',
  'row.selectionLostPlaceholder': 'Select an account',
  'row.selectionLostMessage': 'The account saved for this region is no longer among the local sign-ins (WorkBuddy replaced its login or cleaned up backups). Your other sign-ins are fine — pick a current one below. Signing in again in the desktop app will not fix this.',
  'row.vaultUnreadableHint': 'The credential vault directory could not be read ({message}). This is usually a permissions problem, not a lost account: the saved accounts are still on disk. Run as administrator: takeown /F "<vault dir>" /R /D Y && icacls "<vault dir>" /reset /T, then restart DSH. The directory path is documented in docs/WINDOWS.md of the plugin repo.',
  // The card's three sections. The card is 3,500 px tall in one column, and the
  // two jobs on it are unrelated: operating an account (who serves, how much is
  // left, which order) and editing the catalog (which models, what context
  // budget, which reasoning tiers). Their COMMIT semantics even differ — an
  // account change lands on the click, a catalog change is a draft until saved —
  // so a single column puts the save button three screens from the thing it
  // saves.
  'row.panelAccounts': 'Accounts',
  'row.panelModels': 'Models',
  // Its own section because these switches GRANT capabilities (spend, tool
  // registration) rather than pick an account, and because every one of them is
  // due sub-options that a flat list under the tab bar had no room for.
  'row.panelCapabilities': 'Capabilities',
  'row.panelCapabilitiesHint': 'What the plugin may do on your behalf. The switches take effect on the click — there is no Save button for them. The one field at the top (the CN gateway) is a draft and saves on its own button, because a half-typed host must never become the live one.',
  'row.panelDiag': 'Diagnostics',
  'row.panelLedger': 'Statistics',
  'row.panelAria': 'Card sections',
  'row.diagHint': 'What this card actually read, so a report can quote it. Nothing here changes a setting.',
  'row.diagRegion': 'Region',
  'row.diagDomain': 'Upstream domain',
  'row.diagAccount': 'Serving account',
  'row.diagToken': 'Sign-in expires',
  'row.diagRefreshToken': 'Refresh token expires',
  'row.diagCatalog': 'Models in the catalog',
  'row.diagEnabled': 'Enabled models',
  // #377: show the EFFECTIVE count when no explicit selection is saved.
  'row.diagEnabledAll': 'All models ({count})',
  'row.diagPool': 'Account pool',
  'row.diagPoolOn': 'on · {count} accounts',
  'row.diagPoolOff': 'off',
  'row.diagFailures': 'Last failure',
  'row.diagNoFailures': 'Nothing reported.',
  // 统计分栏：只读 Host 的积分账本快照。所有可见文案都在这里，组件不写字面量。
  'row.ledgerTitle': 'Credit statistics',
  'row.ledgerEarned': 'Earned',
  'row.ledgerSpent': 'Spent',
  'row.ledgerBalance': 'Balance',
  'row.ledgerDays': 'Days',
  'row.ledgerEmpty': 'No snapshots yet. The ledger fills in as the card refreshes.',
  'row.ledgerRefresh': 'Refresh',
  'row.ledgerScopeLabel': 'Statistics scope',
  'row.ledgerScopeAll': 'All accounts',
  'row.ledgerScopeCurrent': 'Current account',
  'row.ledgerScopeHint': 'All accounts combines every local account ledger in this region: flows of each account are summed separately and its balance is carried forward on days without a snapshot. Current account shows only the currently selected account.',
  'row.ledgerDay': 'Date',
  'row.ledgerEarn': 'Earned',
  'row.ledgerSpend': 'Spent',
  'row.ledgerTotal': 'Balance',
  'row.ledgerDelta': 'Change',
  'row.ledgerStreak': 'Streak',
  'row.ledgerExpired': 'Expired',
  'row.ledgerExpiredTotal': 'Expired total',
  'row.ledgerExpiryTitle': 'Expiring credits',
  'row.ledgerExpiryRow': '{credits} credits expire {date}',
  'row.ledgerExpiryNone': 'No expiring credits in the current snapshot.',
  'row.ledgerError': 'Failed to load statistics: {message}',
  'row.creditLedgerLabel': 'Record credit ledger',
  'row.creditLedgerHint': 'Off by default. When on, the Host saves one daily credit snapshot to a local file for the statistics tab. Nothing is uploaded and nothing leaves this machine.',
  'row.ledgerDisabledHint': 'Recording is off. Tick the box above to show your credit statistics. Already-recorded days stay on disk and reappear when you turn it back on.',
  // Issue #139. The upstream published daily hours for a promotion that this
  // plugin could not read, so the badge and the discounted price are hidden.
  // Saying so is the whole point: the alternative is a badge that silently
  // stops appearing, which reads as "the promotion ended" and is wrong.
  'row.diagPromoUnreadable': '{count} promotion hour(s) unreadable — badge hidden',
  // Issue #139. The host's own slot boundary draws an EMPTY div on a render
  // throw, which reads as "the plugin is not installed". This face says what
  // actually happened, so the next report can quote it.
  'row.cardCrashed': 'The configuration area failed to render.',
  'row.cardCrashedHint': 'The model provider itself is unaffected — chat and credits keep working. Quote the line above in a bug report.',
  'row.modelsTitle': 'Models',
  // #371/#377: state the SEMANTICS, not the gesture. "Save with nothing ticked"
  // reads as an odd special action; the rule is simply that an empty selection
  // means all models are on, and ticking picks just those (issue #377).
  'row.modelsEmptyHint': 'All models are enabled by default; tick any models to enable only those ticked. New models from upstream are enabled automatically.',
  // Shown in the section header while the list is COLLAPSED. The save/discard
  // buttons live inside the fold, so without this a user could hide their own
  // unsaved edits behind it with nothing on screen saying so.
  'row.modelsDirty': 'unsaved changes',
  // The faint hint in the header's middle. It names the ACTION available right
  // now, so it reads as an instruction rather than as a label for the section —
  // a static "expand or collapse" would make the reader work out which applies.
  'row.modelsRefresh': 'Refresh from WorkBuddy',
  'row.modelsRefreshing': 'Refreshing models…',
  // THE PRICE REFRESH. Worded around PRICES, not models, because that is the
  // whole difference from the button beside it: this one adds and withdraws
  // nothing, it only re-reads what the saved rows cost.
  'row.multiplierRefresh': 'Refresh prices',
  'row.multiplierRefreshing': 'Refreshing prices…',
  'row.multiplierRefreshHint': 'Re-read this region\'s credit multipliers and promotion badges and apply them to the models you already have. One read-only request, no credits spent, and no model is added or removed.',
  'row.multiplierRefreshLabel': 'Refresh prices automatically',
  'row.multiplierRefreshEvery': 'every',
  // `row.multiplierRefreshEvery` renders BESIDE the select, so this option text
  // must not repeat the word: the label and the option concatenate.
  'row.multiplierRefreshHours': '{count} h',
  'row.multiplierRefreshIntervalAria': 'How often the automatic price refresh runs',
  'row.multiplierRefreshNote': 'Runs once at startup and then on this schedule. Read-only and free; it never adds or removes a model, so your list and selection stay as saved. A model the upstream no longer prices keeps its last known multiplier.',
  // The last run, in three distinct wordings: "changed nothing" is an ANSWER,
  // not an absence, and saying so is what stops a user pressing the button
  // again to find out whether it worked.
  'row.multiplierRefreshChanged': 'Last refreshed {at}: {count} model(s) repriced.',
  'row.multiplierRefreshUnchanged': 'Last refreshed {at}: prices were already current.',
  'row.multiplierRefreshPartial': 'Last refreshed {at}: the upstream answered with a partial directory, so some models kept their previous price. The next run will retry.',
  'row.multiplierRefreshFailed': 'Price refresh failed: {message}',
  'row.multiplierRefreshLastFailed': 'Last refreshed {at} failed: {message}',
  // A 429 is not an ordinary failure: the upstream told us WHEN to come back, so
  // the line names that time instead of quoting a refusal. Without this the user
  // saw "failed" every cycle with no way to tell a five-minute throttle from a
  // broken plugin.
  'row.multiplierRefreshRateLimited': 'Rate-limited by the upstream. Next attempt at {at}.',
  // NOT an error, and worded so it cannot be read as one: a region the user does
  // not use carries `enabled: true` by default, and reporting the missing sign-in
  // as a failure painted a red line there every cycle.
  'row.multiplierRefreshPaused': 'Nothing to refresh yet: this region is not signed in. Will retry on the same schedule.',
  // The backoff is invisible otherwise: the user chose "every 6 h" and then sees
  // nothing happen for a while, with no way to know the plugin is backing off
  // rather than broken.
  'row.multiplierRefreshRetrying': 'Last attempt {at} failed ({message}). Retrying sooner than the usual interval.',
  // THE DIRECTORY IS A PARTIAL ANSWER (issue #288). One of the two product
  // documents the international region reads was refused — a rate limit, a
  // transport error — and the other one answered, so the list on screen is
  // missing rows the upstream does publish. Without this notice a rate limit
  // looked exactly like "the upstream only offers this one model", and the
  // user could not tell which of the two they were looking at.
  'row.catalogDegraded': 'Model directory degraded: the {missing} read failed ({reason}). This list comes from the {used} directory, so it may be incomplete.',
  // The upstream states its recovery time in prose, so this is the only place
  // the user learns when the limit lifts. Absent when the upstream named no
  // time — the plugin never invents one.
  'row.catalogDegradedReset': 'The upstream says it recovers at {at}.',
  // Which rows are from the saved snapshot rather than from this read. They
  // are the upstream's offer — the refused document still publishes them — so
  // they are kept, and named, instead of quietly vanishing.
  'row.catalogDegradedCarried': 'Not returned by this read, still from the saved directory: {models}.',
  'row.catalogSourceApp': 'the app channel',
  'row.catalogSourceCli': 'the CLI channel',
  'row.catalogSourceLegacy': 'the legacy directory',
  'row.discard': 'Discard changes',
  'row.save': 'Save',
  'row.saving': 'Saving…',
  'row.saveError': 'Save failed: {message}',
  'row.saveContentionHint': ' (The file was locked, so the write was refused — on Windows this is usually an antivirus scanner, a sync client such as OneDrive, or an editor with that file open. Close whatever holds it and save again; your edits are still here.)',
  'row.modelContext': 'Maximum context {context}',
  'row.contextBudget': 'DSH context budget',
  'row.modelOutput': 'Output {output}',
  'row.modelRate': '{rate}x credits',
  'row.modelMultimodal': 'Multimodal',
  'row.modelImage': 'Image',
  'row.modelImageText': 'Image input: the vendor documents this model as text-only, so a refresh leaves it unchecked. Tick it yourself only if you know it reads images.',
  'row.modelImageUnverified': 'Image input unverified: no vendor source confirms this model reads images, so a refresh leaves it unchecked rather than guessing. Tick it yourself if you have verified it works.',
  'row.modelOff': 'Can disable',
  'row.modelOffHint': 'Offer the “off” level for this model',
  'row.modelOffRefused': 'refuses off',
  'row.modelOffRefusedHint': 'Measured to reject the “off” level with HTTP 400 (code 11133) on both gateways. With this ticked, every request that carries no reasoning tier — compaction summaries above all — would fail, so it cannot be enabled here.',
  'row.modelEffortLabel': 'Default reasoning',
  'row.modelEffortAria': 'Default reasoning level for {model}',
  'row.modelEffortHint': 'The reasoning level this model uses when a request names none — new conversations, compaction summaries and session titles. Only the levels WorkBuddy itself declares for this model are offered; “Default (x)” names the level that will actually be used: your pick if you made one, otherwise the level WorkBuddy declares for this model, otherwise that model’s own middle tier (never its weakest one).',
  'row.modelEffortFollow': 'Default',
  'row.modelEffortFollowNamed': 'Default ({effort})',
  'row.modelUnknown': 'Unknown',
  'row.modelCapabilityPending': 'Only capabilities advertised by WorkBuddy are shown.',
  // The sweep (issue #61 follow-up, mirroring the sibling `trae` plugin). Cost is
  // stated in the HINT rather than a confirm dialog. The "all models" variant was
  // removed on request: it spent credit on models the user had deliberately
  // switched off, and the same information is reachable by enabling one first.
  'row.modelsTestEnabled': 'Test enabled models',
  'row.modelsTesting': 'Testing {done}/{total}…',
  'row.modelsTestEnabledHint': 'Tests every model you have ENABLED, one request each — each probe sends a real-volume request, so this spends real credit (about 0.01 per model at the default 25000-token size). Rows show their verdict as it lands. Stops early if the credential is rejected.',
  'row.tpsSweepEnabled': 'Measure speed (enabled)',
  'row.tpsSweepEnabledHint': 'Measures OUTPUT SPEED for every model you have ENABLED: three runs each, taking the median. Unlike the availability probes above, this sends a tiny prompt and asks for 256 output tokens back, so it costs far less per model (measured 0.01–0.15 credit against 0.72), because this gateway prices by input. Speed matters because DSH dispatches models as parallel sub-agents, so a slow model costs wall-clock time across the whole run.',
  'row.tpsTesting': 'Measuring {done}/{total}…',
  'row.tpsMeasure': 'Speed',
  'row.tpsMeasuring': 'Measuring…',
  'row.tpsHint': 'Measure this model\'s output speed: three short requests, median taken. Uses about 256 output tokens per run and costs far less than an availability probe (measured 0.01–0.15 credit). The result is shown with the time it was taken, because speed changes with load and an old number is worse than none.',
  'row.tpsValue': '{tps} tok/s',
  'row.tpsValueTtft': '{tps} tok/s · first token {ttft}s',
  'row.tpsPartial': '{tps} tok/s ({samples} runs)',
  'row.tpsNoSample': 'Could not time this model (too few stream chunks)',
  'row.tpsNoUsage': 'Could not time this model (upstream reported no token count)',
  'row.tpsAllFailed': 'Speed measurement failed',
  'row.tpsCredit': 'cost {credit} credit',
  'row.tpsMeasuredAt': 'measured {at}',
  'row.modelsTestDone': 'Done: {available} of {total} available',
  'row.modelsTestAuth': 'Stopped: the credential was rejected, so every remaining model would answer the same way. Sign in again, then re-run.',
  'row.probe': 'Test',
  'row.probing': 'Testing…',
  'row.probeHint': 'Send a real-volume request (~25k input tokens) to this model and report whether it answers right now. The upstream rate limit fires on request SIZE — measured: about 20k tokens pass, about 30k are refused — so a small request can look fine while every long-conversation request is refused. This is why every test costs real credits (about 0.7) and runs one model at a time.',
  'row.probeOk': '✓ Usable',
  'row.probeOkMs': '✓ Usable ({ms})',
  'row.probeRateLimitedUnknown': '✗ Rate limited · the upstream gave no time for when it frees up',
  'row.probeRateLimitedAt': '✗ Rate limited · usable again after {at}',
  'row.probeModelBusyUnknown': '✗ This model is loaded right now · not your account — another account will not help; wait about a minute or switch models',
  'row.probeModelBusyAt': '✗ This model is loaded right now · not your account; retry after {at}, or switch models',
  'row.probeCredentialRejected': '✗ WorkBuddy refused this account\'s token — sign in again or pick another account',
  'row.probePolicyRejected': '✗ WorkBuddy\'s server refused this request under its content policy — re-signing in won\'t help; try the desktop app or another region/account',
  'row.probeChannelRejected': '✗ The gateway refused the PROMPT itself, not this account — the opening of a system message matched its third-party-agent filter, so another account or region answers the same way',
  // Short form for the composer panel's one-line mark (issue #108); see the
  // Chinese entry for why the long label cannot live there.
  'row.probeChannelRejectedShort': '✗ Gateway refused the prompt',
  'row.probeNotFound': '✗ The upstream does not know this model',
  // #379: a saved catalog can retain a retired id; 11102 is the upstream saying
  // the model is no longer served, for every account alike.
  'row.probeModelNotFound': '✗ Model no longer served upstream (11102) — pick a live test model; this account is fine',
  'row.probeModelTier': 'This account plan does not include the model (not an API-key failure)',
  'row.probeUnavailable': '✗ The upstream could not be reached — no usable answer came back',
  'row.probeSkipped': 'Skipped: this diagnostic/write action is read-only for desktop/import credentials; normal chat still works. Use plugin OAuth for diagnostics and automatic renewal',
  'row.probeFailed': '✗ Test failed',
  'row.probeFailedStatus': '✗ Test failed (HTTP {status})',
  'row.probeError': 'Could not run the test: {message}',
  'row.cheer': 'Star on GitHub',

  // ---- OAuth sign-in (QR on CN, web page on the international build) ----
  'row.oauthTitle': 'Add an account by QR sign-in',
  'row.oauthStart': 'Sign in with QR code',
  'row.oauthStarting': 'Opening…',
  // The dialog opens the authorization page in the browser automatically
  // (placeholder-window-in-gesture); the copy/reopen buttons are the fallback
  // when that open is blocked.
  'row.oauthOpenHint': 'Open the sign-in page and confirm — the account is added here automatically when you finish:',
  'row.oauthOpened': 'Opened. Waiting for you to finish…',
  'row.oauthWaiting': 'Waiting for the sign-in to finish… ({seconds}s)',
  'row.oauthExpires': 'The sign-in window expires in about {minutes} min.',
  'row.oauthCancel': 'Cancel',
  'row.oauthCancelled': 'Sign-in cancelled.',
  'row.oauthTimedOut': 'The sign-in timed out — start again when ready.',
  'row.oauthDone': 'Added “{accountName}”. Pick it above to use it.',
  'row.oauthError': 'Sign-in failed: {message}',
  'row.oauthCopy': 'Copy link',
  'row.oauthCopied': 'Link copied',
  'row.oauthReopen': 'Open page again',
  'row.oauthDialogClose': 'Close',
  // The INTERNATIONAL sign-in is a browser page, not a QR code — the CN build
  // scans with the WorkBuddy app. Only the three strings that NAME the method
  // are split; every other line (waiting, cancel, done) is method-agnostic and
  // stays shared, so the two regions cannot drift apart on the rest.
  'row.oauthTitleGlobal': 'Add an account by web sign-in',
  'row.oauthStartGlobal': 'Sign in on the web',
  // ---- Shared busy veil ----
  // The line under a veil's scenario text: why the row under it has not moved
  // yet. Same words for every operation, because the wait is the same wait.
  'row.veilHintList': 'The list refreshes as soon as this finishes.',
  'row.oauthSyncing': 'Adding the account…',
  'row.transferTitle': 'Export / import accounts',
  'row.transferHint': 'Move accounts between computers as a JSON file. The file carries the credentials — keep it private. The format is shared with other WorkBuddy credential managers.',
  'row.transferExport': 'Export accounts',
  'row.transferExporting': 'Exporting…',
  'row.transferExportPick': 'Choose the accounts to export ({total} available):',
  'row.transferExportConfirm': 'Export {count} account(s)',
  'row.transferExported': 'Exported {count} account(s) to {fileName}.',
  'row.transferImport': 'Import accounts',
  'row.transferImporting': 'Importing…',
  // Shown while the picked file is being parsed. The picker itself is the OS
  // dialog (the import button opens it directly), so this is the first line the
  // user sees after choosing — it must say what is happening, not ask again.
  'row.transferPreviewing': 'Reading the file…',
  'row.transferPreviewTotal': '{total} account(s) in the file — untick what should stay out. Accounts already stored here are overwritten by the import.',
  'row.transferImportConfirm': 'Import {count} account(s)',
  'row.transferImported': 'Imported {imported} account(s); {skipped} skipped (no token, or belongs to the other region).',
  'row.transferEntryUnknown': 'unknown account',
  'row.transferNoToken': 'no token in this record',
  'row.transferCancel': 'Cancel',
  'row.transferError': 'Transfer failed: {message}',
  'row.transferNoService': 'Could not reach the local plugin service ({size} KiB sent). The file may be too large, or the service may be restarting — try again, and if it keeps failing, trim the file and retry.',

  // ---- Account pool ----
  'row.poolTitle': 'Account pool',
  'row.poolNoCandidate': 'No account in this pool can be used right now.',
  // Careful: "drained quotas" must NOT be listed with the time-based recoveries.
  // Since credit exhaustion stopped clearing on a timer (a balance read is the
  // only evidence), an account out of credits does NOT come back on its own —
  // it comes back once a check-in or a top-up actually lands. Saying otherwise
  // here promises a recovery the pool will never perform, on the one screen the
  // user reads precisely because nothing is serving.
  'row.poolNoCandidateHint': 'Members are rate-limited, out of credits, rejected, or unreachable. Rate limits and transient failures return to the pool on their own — at the time the upstream states, or after a 30-minute fallback. An account out of credits returns once a balance read confirms replenishment (check-in or top-up). Only a rejected credential needs a new sign-in.',
  // The POOL-level verdict for "every member is blocked by the SAME model"
  // (issue #64). Distinct from `poolNoCandidate` above, which blames the
  // ACCOUNTS; here the accounts are fine and the model is the wall. Without this
  // the card's own per-row labels ("model busy") add up to a claim that is
  // false in aggregate, and the user goes looking for a bad account — the exact
  // hunt issue #56 reported.
  'row.poolModelWideBusy': 'Every member is blocked on the same model — this is the model, not your accounts.',
  'row.poolModelWideBusyHint': 'Switching accounts cannot help: the limit follows the model, so a different account hits the same wall. Wait about a minute, or switch to a less busy model in this session.',
  // "Selected", not "all": the batch walks the CHECKED members only. The old
  // label said "all accounts" while the disable gate was "nothing checked", so
  // the button named a set it would never touch — unchecked rows are right there
  // in the table, which is exactly what makes "all" read as "every account I
  // have" rather than "every account in the pool".
  'row.poolCheckinAll': 'Check in selected',
  'row.poolCheckingIn': 'Checking in…',
  'row.poolTestAll': 'Test selected',
  'row.poolTesting': 'Testing…',
  'row.poolBusyHint': 'Running one account at a time…',
  'row.poolTargetAuto': 'Auto',
  'row.poolTargetStaleShort': 'target model unavailable',
  'row.poolTargetNoneShort': 'no free model',
  'row.poolTargetFree': 'Auto-picked free model: {model}',
  'row.poolTargetPreferred': 'Your chosen model: {model}',
  'row.poolTargetCurrentPreferred': 'Current: {model} (your choice).',
  'row.poolTargetCurrentFree': 'Current: {model} (no chats yet since start-up, so a free model stands in).',
  'row.poolTargetCurrentObserved': 'Current: {model} (the model your chats use).',
  'row.poolTargetNone': 'This region has no zero-multiplier model yet.',
  'row.poolTargetStale': 'The target model you saved is no longer offered: {model}',
  'row.poolTargetStaleHint': 'The region\'s catalog changed and no longer lists this model, so testing is off rather than running against a model the upstream may not accept. Pick another target, or switch back to automatic.',
  'row.poolTargetStaleClear': 'Switch back to automatic',
  'row.poolTargetStaleOption': '{model} (no longer offered)',
  'row.poolTargetNoneHint': 'The domestic catalog only reveals its multipliers after a model refresh. Rather than quietly spending credits on a paid model, testing stays off until one appears — refresh the models, or pick a target model yourself.',
  'row.poolNeverTested': 'Untested',
  'row.poolTestedAt': 'Tested {at}',
  'row.poolCheckedIn': 'Checked in',
  'row.poolNotCheckedIn': 'Not checked in',
  'row.poolCheckinUnknown': '—',
  'row.probeAccountRestricted': 'Account restricted upstream',
  'row.poolCheckinEnterprise': 'N/A (enterprise)',
  'row.poolBenefitClaimable': '{title}: {count} credits',
  'row.poolBenefitUrgent': '{title}: {count} credits · {days}d left',
  'row.poolBenefitDueToday': '{title}: {count} credits · last day',
  'row.poolBenefitClaim': 'Claim',
  'row.poolBenefitClaiming': 'Claiming…',
  'row.poolBenefitClaimAria': 'Claim {title} ({count} credits) for this account',
  'row.poolLogBenefitClaimed': '{accountName} claimed {title}: {count} credits',
  'row.poolLogBenefitFailed': '{accountName} claim failed: {message}',
  'row.poolBenefitHint': 'Claim it on the plans page: {url}',
  // Says 失效 rather than 过期 since issue #346: the same warning now covers a
  // monthly cycle reset, and a monthly package is RENEWED at its reset — it does
  // not expire. What the reader loses is identical (unspent points are erased
  // rather than carried over), so one wording has to cover both, and "will be
  // lost" is the only accurate half of the two.
  'row.poolCreditSoon': '{count} credits expiring soon',
  // Which deadline the hover names (issue #346). Kept apart because the two are
  // different upstream facts even though they call for the same action: spend it
  // before then.
  'row.poolCreditSoonExpiry': 'Nearest expiry: {when}',
  'row.poolCreditSoonReset': 'Nearest monthly reset: {when}',
  // The banner above the account pool (issue #263). Same fact as
  // `row.poolCreditSoon`, so it keeps the same wording, but it NAMES the
  // account: `status.credits` is the selected account's answer, not a pool
  // total, and an unlabelled figure above a multi-account table would be read
  // as the table's sum.
  'row.creditExpirySoon': '{accountName}: {count} credits expiring soon',
  // The one printed expiry date in this plugin's account surfaces. Hover-only
  // per row by the 5.20.22 decision; here it appears once for the account.
  'row.creditExpiryEarliest': 'Earliest deadline: {time}',
  // #352: the hover-only lookup for the next one-off expiry, however far out —
  // a query, not a warning, so it never turns a months-away date into a banner.
  'row.nextExpiryHint': 'Next expiry: {amount} credits on {time}',
  // Clicking the row's credit figure opens the package breakdown. The copy
  // names the action, the dialog title and the package rows' own facts; the
  // packages come from the same balance reading as the figure that was clicked.
  'row.creditDetailHint': 'View credit packages',
  'row.creditDetailAria': 'Credit details for {accountName}',
  'row.creditDetailTriggerAria': 'Credit details for {accountName}, balance {credit}',
  'row.creditDetailTitle': 'Credit details',
  'row.creditDetailAccount': 'Account: {accountName}',
  'row.creditDetailBalance': 'Available credits',
  'row.creditDetailPackCount': '{count} credit packages',
  'row.creditDetailPackCountOne': '{count} credit package',
  'row.creditDetailMonthly': 'Monthly allowance',
  'row.creditDetailOneOff': 'One-time allowance',
  'row.creditDetailResets': 'Resets {when}',
  'row.creditDetailExpires': 'Expires {when}',
  'row.creditDetailUnnamedPack': 'Credit package',
  'row.creditDetailEmpty': 'No credit package details are available yet. Refresh and try again.',
  'row.creditDetailClose': 'Close',
  'row.poolExcludedRateLimited': 'Rate limited',
  'row.poolExcludedExpired': 'Sign-in expired',
  'row.poolExcludedModelBusy': 'Model busy',
  'row.poolExcludedOutOfCredit': 'Out of credits',
  // #376: proactive safety-line exclusion — credits remain, just under the floor.
  'row.poolExcludedBelowFloor': 'Below credit safety line',
  'row.creditCheckinTomorrow': 'Retry after tomorrow’s check-in',
  'row.creditCheckinRetry': 'Retry after check-in',
  'row.creditAwaitReplenishment': 'Awaiting credit replenishment',
  'row.poolExcludedRejected': 'Rejected',
  'row.poolExcludedAccountRestricted': 'Account restricted upstream',
  'row.poolExcludedUnusable': 'Unusable',
  'row.poolRetryAt': 'Back after {at}',
  'row.poolRetryUnknown': 'The upstream gave no time for when this frees up',
  // Relative form of a stated recovery time. Always shown NEXT TO the absolute
  // instant, never instead of it: the instant is the upstream's own answer and
  // stays authoritative, while these save the reader the subtraction.
  'row.remainingImminent': 'any moment now',
  'row.remainingMinutes': 'in about {count} min',
  'row.remainingHours': 'in about {count} h',
  'row.remainingDays': 'in about {count} d',
  // The same duration WITH its verb (`recoversInText`). On an account row the
  // bare "in about 2 h" states how long but not what happens then, which is the
  // one thing the row exists to answer.
  'row.recoversImminent': 'recovering any moment now',
  'row.recoversMinutes': 'recovers in about {count} min',
  'row.recoversHours': 'recovers in about {count} h',
  'row.recoversDays': 'recovers in about {count} d',
  // How stale a measurement is, and which writer produced it. Two sites write
  // the same account's record and overwrite each other, so without these the
  // table cannot explain a change the user just watched happen.
  'row.poolProbeJustNow': 'just now',
  'row.poolProbeMinutesAgo': '{count} min ago',
  'row.poolProbeHoursAgo': '{count} h ago',
  'row.poolProbeDaysAgo': '{count} d ago',
  'row.poolProbeSourceTest': 'tested',
  'row.poolProbeSourceLive': 'hit by a live request',
  'row.poolProbeSourceUnknown': 'source unknown',
  // WHICH model a verdict is about (issue #61). 6004 is an account × model
  // condition, so a bare "available" was readable as account-level truth while
  // the model the user actually chats with was the one being refused.
  'row.poolProbeModel': 'model {model}',
  'row.poolProbeModelUnknown': 'model not recorded',
  'row.poolSettingsTitle': 'Advanced settings',
  'row.poolSettingsHint': 'Changes apply on Save. Test results are written automatically.',
  'row.poolEnabled': 'Enable the account pool',
  'row.poolCascadeGuard': 'Pause failover on a rate limit',
  'row.poolCascadeGuardHint': 'Pause the model on a 6004 limit with longer cooldowns instead of switching immediately.',
  'row.poolAutoWaitForReset': 'Wait for cooldown and retry',
  'row.poolAutoWaitForResetHint': 'Wait for the server reset, then retry once. Up to 5 hours; cancel anytime.',
  'row.poolEnabledHint': 'On: pooled accounts are picked and rotated automatically. Off: the selected account serves every request.',
  'row.poolAutomationTitle': 'Automation',
  'row.poolAutomationDaily': 'Daily',
  'row.poolAutomationProtection': 'Sign-in & protection',
  'row.poolAutomationSummary': '{count} of {total} on',
  'row.poolModeAuto': 'picking automatically',
  'row.poolModeManual': 'you pick',
  'row.poolManualAccountLabel': 'Account in use',
  'row.poolManualAccountNone': 'No account in effect',
  'row.poolTargetLabel': 'Model in use (whole pool)',
  'row.poolTargetHint': 'Model used for tests. Auto follows the current session model.',
  'row.poolTargetAutoOption': 'Auto — follow the model I chat with',
  // #376: credit safety line — proactive exclusion before an account is drained
  // to the point the upstream sends the user an SMS.
  'row.poolCreditFloorLabel': 'Credit safety line',
  'row.poolCreditFloorHint': 'Skip accounts whose last balance is below this value. 0 turns it off.',
  'row.poolExpiringWindowLabel': 'Expiring-soon window (days)',
  'row.poolExpiringWindowHint': 'Credits expiring or monthly allowances resetting within this many days count as expiring soon and are used first. 0 turns it off.',
  'row.poolProbeSizeLabel': 'Test request size',
  'row.poolProbeSizeHint': 'Longer tests are more realistic and cost more credits.',
  'row.poolProbeSizeDefault': 'Default (25K)',
  'row.poolProbeSizeOption': '{tokens}K tokens',
  'row.poolSaved': 'Save',
  'row.poolSaving': 'Saving…',
  'row.poolSaveFailed': 'Could not save: {message}',
  'row.poolSavedStaleRefresh': 'Saved, but the panel could not re-read it. The value is stored; the next refresh will show it.',
  'row.poolDiscard': 'Discard changes',
  'row.poolDirty': '● Unsaved changes',
  // The automatic daily check-in (issue #191). OFF by default, and the label
  // says what it DOES rather than naming the feature: "automatic check-in" alone
  // does not tell a user that a background job will write to their account.
  'row.poolAutoCheckin': 'Check in automatically each day',
  'row.poolAutoCheckinHint': 'Check in each pooled account once a day; accounts already checked in are skipped.',
  // A peer of the switches around it, so the copy names what it does rather than
  // its relation to check-in: the background pass renews every pooled account,
  // while the on-use gate covers every account in the region (pool member or not).
  // The margin is 5 days OR a quarter of the token's own lifetime, whichever
  // comes first — stated in days here because that is what a user can reason
  // about, and the ratio only matters for a token that is not 28 days long.
  'row.poolRefreshCredentials': 'Refresh credentials close to expiry',
  'row.poolRefreshCredentialsHint': 'Renew eligible logins before expiry; desktop and imported credentials stay read-only.',
  // Growth center (issue #286) — both switches opt-in, both regions.
  'row.poolGrowthRedeem': 'Redeem growth rewards automatically',
  'row.poolGrowthRedeemHint': 'Redeem available streak rewards daily. Locked tiers are skipped.',
  'row.poolGrowthArmed': 'Enabled — the first run will start shortly; progress shows here.',
  'row.poolGrowthRedeemToday': 'Redeemed: {done} of {total} today',
  'row.poolGrowthRedeemDone': 'Redeemed: all {total} today',
  'row.poolGrowthActivity': 'Light up "active today" automatically',
  'row.poolGrowthActivityHint': 'Send one short chat daily to light up “active today”. Spends a little credit.',
  'row.poolGrowthActivityToday': 'Active today: {done} of {total}',
  'row.poolGrowthActivityDone': 'Active today: all {total}',
  // Per-account stamps on the row (issue #286), sibling of 已签到.
  'row.poolGrowthRedeemed': 'Redeemed',
  'row.poolGrowthActive': 'Activated',
  // Manual "run now" buttons + log lines (issue #286).
  'row.poolGrowthRedeemRun': 'Redeem selected accounts',
  'row.poolGrowthRedeemRunning': 'Redeeming…',
  'row.poolGrowthRedeemRunHint': 'Redeem available streak tiers for every checked account now, regardless of the automatic switch.',
  'row.poolGrowthActivityRun': 'Activate selected accounts',
  'row.poolGrowthActivityRunning': 'Activating…',
  'row.poolGrowthActivityRunHint': 'Light up "active today" for every checked account now. Sends one short chat turn per active account and spends a little credit.',
  'row.poolLogGrowthRedeemStart': 'Redeeming growth tiers for {count} account(s)…',
  'row.poolLogGrowthActivityStart': 'Lighting up "active today" for {count} account(s)…',
  'row.poolLogGrowthRedeemDone': '{accountName}: redeemed{credit}',
  'row.poolLogGrowthActivityDone': '{accountName}: active today',
  'row.poolLogGrowthAlready': '{accountName}: already done, skipped',
  'row.poolLogGrowthSkipped': '{accountName}: nothing to do, skipped',
  'row.poolLogGrowthFailed': '{accountName}: failed — {message}',
  'row.poolLogGrowthRedeemBatchDone': 'Growth redeem finished',
  'row.poolLogGrowthActivityBatchDone': 'Active-today run finished',
  // Cat travel (issue #463) — CN only, opt-in, default off.
  'row.poolGrowthTravel': 'Advance cat travel automatically',
  'row.poolGrowthTravelHint': 'Check Buddy travel every 30 minutes; claim on return and depart only when quota is confirmed. CN only.',
  'row.poolTravelRun': 'Run cat travel',
  'row.poolTravelRunning': 'Checking…',
  'row.poolTravelRunHint': 'Check and advance cat travel for every checked CN account now (claim a finished trip or dispatch an idle Buddy), regardless of the automatic switch.',
  'row.poolLogTravelStart': 'Checking Buddy travel for {count} account(s)…',
  'row.poolLogTravelBatchDone': 'Cat travel check finished',
  'row.poolLogTravelDeparted': '{accountName}: dispatched to {location}, expected back {eta}',
  'row.poolLogTravelClaimed': '{accountName}: claimed travel reward +{credit} credits',
  'row.poolLogTravelClaimedAndDeparted': '{accountName}: claimed travel reward +{credit} credits; dispatched to {location}, expected back {eta}',
  'row.poolLogTravelClaimedNote': '{accountName}: claimed travel reward +{credit} credits ({message})',
  'row.poolLogTravelTraveling': '{accountName}: traveling in {location}, expected back {eta}',
  'row.poolLogTravelNoBuddy': '{accountName}: no Buddy adopted yet, skipped (adopt one in the official growth center first)',
  'row.poolLogTravelDailyLimit': '{accountName}: daily travel quota already used, skipped',
  'row.poolLogTravelFailed': '{accountName}: failed — {message}',
  'row.poolTravelEtaMinutes': 'in ~{minutes} min',
  'row.poolTravelEtaUnknown': 'soon',
  'row.poolTravelUnknownPlace': 'an unknown destination',
  'row.poolAutoCheckinToday': 'Checked in {done}/{total} today',
  'row.poolAutoCheckinDone': 'All {total} checked in today',
  'row.poolAutoCheckinPending': '{count} still to retry',
  'row.poolAutoCheckinFailed': 'Last attempt failed: {message}',
  'row.poolManualUnlock': 'Turn off rotation',
  'row.poolLogTitle': 'Activity',
  'row.poolLogCount': '{count} entries',
  'row.poolLogClear': 'Clear',
  'row.poolLogEmpty': 'No activity yet.',
  'row.poolLogCheckinStart': 'Checking in {count} account(s), one at a time',
  'row.poolLogCheckinClaimed': '{accountName}: checked in (+{credit})',
  'row.poolLogCheckinAlready': '{accountName}: already checked in today — skipped',
  'row.poolLogCheckinSkipped': '{accountName}: enterprise account, no daily check-in',
  'row.poolLogCheckinFailed': '{accountName}: check-in failed — {message}',
  'row.poolLogCheckinDone': 'Check-in finished',
  'row.poolLogBatchFailed': 'Batch failed — nothing ran: {message}',
  'row.poolLogTestStart': 'Testing {count} account(s) against {model}',
  'row.poolLogTestRow': '{accountName}: {outcome}',
  'row.poolLogTestDone': 'Test finished; the pool was re-ranked',
  'row.poolLogTestRowMalformed': '{accountName}: the host returned no result for this account',
  'row.poolRegionNote': 'The domestic and international pools are fully independent: accounts, switches, intervals, and target models never affect each other.',
  'row.poolMembersTitle': 'Accounts in this pool',
  'row.poolMembersHint': 'Checked accounts join rotation and batch actions.',
  'row.poolSelectAll': 'Select all',
  'row.poolSelectNone': 'Clear all',
  'row.poolSelectedCount': '{count} of {total} selected',
  // The ordering rule, spelled out where the arrows are used. This is the ONE
  // place the full priority order is written down for a reader; `rankPool`'s
  // doc comment is the source of truth for the code, and the numbered list
  // below must stay in the same order as that comparator.
  'row.poolOrderRulesTitle': 'How this pool chooses an account',
  'row.poolOrderRulesIntro': 'The pool always picks the first account that can actually be billed right now. The rules below are checked in order — the first one that separates two accounts decides; later rules only break ties.',
  // "until their cooldown ends" is accurate for the cooldown outcomes only.
  // Credit exhaustion has no cooldown any more, so it is named separately rather
  // than being folded into a clause that would promise it clears on a clock.
  'row.poolOrderRuleUsable': '1. Can it be billed right now? Accounts that are rate-limited, credential-rejected, or failing are moved to the back until their cooldown ends; an account out of credit stays out until a balance read confirms replenishment. This outranks everything, including your own order below.',
  'row.poolOrderRuleExpiring': '2. Does it have credits expiring within the expiring-soon window? Yes goes first. This also outranks your manual order — see the note below.',
  'row.poolOrderRuleManual': '3. Your manual order. The position you set with the ↑ / ↓ arrows. Accounts you never ordered are placed after every ordered one.',
  'row.poolOrderRuleNearestExpiry': '4. Which expiry comes first? Between accounts that both have credits expiring, the one losing them sooner goes first.',
  'row.poolOrderRuleExpiringAmount': '5. How many are expiring? Between those same accounts, the one with more at stake goes first. With nothing expiring this is equivalent to comparing totals.',
  'row.poolOrderRuleTotal': '6. Total credits. The account holding more goes first, so a nearly-drained account is kept in reserve.',
  'row.poolOrderRuleFreshness': '7. Freshness of the sign-in. The more recently issued credential wins a draw.',
  'row.poolOrderRuleId': '8. Account id. A final tie-break, so the same pool always produces the same order.',
  'row.poolOrderWhy': 'Why expiring credits outrank your manual order: expiring credits are money about to disappear, while a manual order may be stale or set by accident. If the manual order won, one mis-drag could let credits lapse unused. So an account with credits expiring within the expiring-soon window always goes ahead of one without, even if you dragged it to the bottom.',
  'row.poolOrderBadgeNote': 'The badge shows the position you SAVED, not the live ranking. An account can read "No. 2" while being benched for a rate limit — the number is your saved preference, and the pool skips accounts it cannot bill right now.',
  'row.poolOrderRulesToggle': 'Show the full ordering rule',
  'row.poolNoneSelected': 'No account is checked into this pool.',
  'row.poolNoneSelectedHint': 'Check at least one account to enable check-in and test.',
  'row.poolGhostMembers': '{count} pool member(s) are no longer signed in on this machine, so they are not counted and not used: {names}. Remove any you no longer need below.',
  'row.poolGhostRemove': 'Remove {account} from this pool',
  'row.poolGhostRemoveNamed': 'Remove {account} from this pool. This account is no longer signed in on this machine.',
  'row.poolGhostRemoveUnnamed': 'Remove {account} from this pool. No name was ever recorded for this account, so what you see is the start of its id.',
  'row.poolSelectAria': 'Include {accountName} in this region\'s account pool',
  'row.poolCurrentBadge': 'In use',
  'row.poolCurrentHeader': 'In use: {account}',
  'row.poolNotMember': 'Not in pool',
  'row.poolNotMemberHint': 'Not in the pool: rotation skips it, and batch check-in and test leave it alone.',
  // The row's credential-validity block: how long this sign-in lasts, and when
  // it was last issued. A plain count of days, because that is the unit the
  // decision ("do I need to sign in again this month?") is made in.
  'row.poolValidityLeft': '{days} days left',
  'row.poolValidityDueToday': 'Expires today',
  'row.poolValidityExpired': 'Sign-in expired',
  'row.poolValidityRenewed': 'Renewed {date}',
  'row.poolValidityRenewedUnknown': 'Renewal date unknown',
  'row.poolOwnerPlugin': 'Plugin',
  'row.poolOwnerDesktop': 'Desktop',
  'row.poolOwnerImport': 'Imported',
  'row.poolOwnerUnknown': 'Unknown',
  'row.poolOwnerPluginHint': 'Owned by the plugin; renewed automatically',
  'row.poolOwnerDesktopHint': 'Owned by the WorkBuddy desktop app; read-only, not renewed',
  'row.poolOwnerImportHint': 'User-imported; read-only, not renewed',
  'row.poolOwnerUnknownHint': 'Unknown; renewed automatically and becomes plugin-owned on success',
  'row.poolServingOutside': '“{account}” is serving right now but is not in this pool: rotation will not pick it, and batch check-in and test will not touch it.',
  'row.poolUnsavedMembers': 'Selection changed — save to apply',
  // Manual priority ordering: the rank badge and the ↑/↓ move arrows. The badge
  // is non-interactive (it describes the current order), the arrows act on it.
  'row.poolRankLabel': 'No. {rank}',
  // Deliberately no interpolated ordinal suffix. "{rank}st" is correct for 1
  // but produces "2st" / "3st" for the ranks the badge actually shows, and an
  // English ordinal needs a suffix helper the locale table does not have. This
  // wording reads correctly for every rank and matches the badge's "No. N".
  'row.poolRankManualTitle': 'You placed this account at position {rank} in the pool manually.',
  'row.poolRankAuto': 'Auto',
  'row.poolRankAutoTitle': 'Automatic: the pool spends expiring credits first, then picks accounts by remaining balance. To set your own order, switch the control above to Manual.',
  'row.poolSortModeTitle': 'Serving order',
  'row.poolSortAuto': 'Automatic',
  'row.poolSortAutoTitle': 'Hand it to the credit policy: spend expiring credits first, then pick by remaining balance. Switching here clears the manual order; checked members are unaffected.',
  'row.poolSortManual': 'Manual',
  'row.poolSortManualTitle': 'Serve in the order you set, top row first. Switching here keeps the order currently on screen; use ↑/↓ to adjust it.',
  'row.poolMoveUpTitle': 'Move account up in this pool\'s order',
  'row.poolMoveDownTitle': 'Move account down in this pool\'s order',
  'row.poolMoveUpAria': 'Move {accountName} up in this pool\'s order',
  'row.poolMoveDownAria': 'Move {accountName} down in this pool\'s order',
  // Per-row actions: test ONE account, remove ONE account.
  'row.poolRowTest': 'Test',
  'row.poolRowRemove': 'Remove',
  'row.poolRowRemoveHint': 'Remove this account from the list. The WorkBuddy desktop app is not signed out — it keeps its own sign-in. Removing only hides the account here; 「Detect accounts again」 brings it back.',
  'row.poolRowRemoveAria': 'Remove the stored credential of {accountName}',
  'row.poolRowRemoved': '{accountName}: hidden from the list. 「Detect accounts again」 re-adds it; the desktop app stays signed in.',
  'row.poolRowRemovedStaleRefresh': '{accountName} was removed, but the account list could not refresh. This page keeps the row hidden; the next successful refresh will reconcile it with the Host.',
  'row.poolRowRemoving': 'Removing the account…',
  'row.poolRowRemoveDesktopOnly': '{accountName}: hidden from the list — this account comes from the desktop app\'s own sign-in, which is left untouched. 「Detect accounts again」 re-adds it.',
  // Device-header tier and the per-account gear (虚拟值 / 真实值).
  //
  // The 「Real」 wording promises exactly what the tier does: one real device per
  // machine, shared by every account, signed by the SDK of the WorkBuddy desktop
  // app installed on this machine. The hint names
  // the consequence (the gear is off) rather than only the mechanism, because a
  // greyed-out gear with no sentence next to it reads as a broken control.
  'row.deviceModeTitle': 'Device identity',
  'row.deviceModeVirtual': 'Virtual',
  'row.deviceModeReal': 'Real',
  'row.deviceModeHintVirtual': 'Every account presents a virtual device id derived from this machine. Use the gear on a row to set one by hand.',
  'row.deviceModeHintReal': 'Every account presents this machine\'s real device, signed by the WorkBuddy desktop SDK installed here. The gear is off — one real machine cannot be given two different ids. If the SDK is unavailable, no device header is sent at all (see 「SDK」).',
  'row.deviceModeRealUnsupported': 'Not available on this platform: the desktop SDK cannot hand out a device token here — on macOS it blocks on the main dispatch queue, which a background process never drains. Switching to Real would only fall back to Virtual, so the option is disabled. See the SDK section for the current reading.',
  'row.deviceGearHint': 'Edit this account\'s device id (X-Machine-ID / X-Session-ID)',
  'row.deviceGearBlockedHint': 'Only available in the Virtual tier',
  'row.deviceGearAria': 'Edit device parameters for {accountName}',
  'row.deviceModeRealBlockedTitle': 'Switch to Virtual first',
  'row.deviceModeRealBlocked': 'In the Real tier every account shares one real device, so there is nothing per-account to set. Switch the device identity to 「Virtual」 and open the gear again.',
  'row.deviceDialogTitle': 'Device parameters · {accountName}',
  'row.deviceDialogIntro': 'These two values are the X-Machine-ID / X-Session-ID this account presents upstream. Leave a field empty to keep deriving it from this machine\'s salt — the value that will be sent is shown under the field.',
  'row.deviceMachineLabel': 'Machine ID (X-Machine-ID)',
  'row.deviceSessionLabel': 'Session ID (X-Session-ID)',
  'row.deviceFieldPlaceholder': 'Empty = derived automatically',
  'row.deviceDerivedNow': 'Derived now:',
  'row.deviceDerivedUnavailable': 'No derived value to show — this machine has no device salt yet, so no X-Machine-ID / X-Session-ID is sent.',
  'row.deviceDerivedNoUid': 'This account has no uid, so nothing can be derived for it — it sends no X-Machine-ID / X-Session-ID.',
  'row.deviceRandom': 'Randomize',
  'row.deviceRandomHint': 'Fills both with random 36-character ids',
  'row.deviceDialogP3': 'Real device token',
  'row.deviceDialogP3Hint': 'Signed by the Turing Shield SDK of the WorkBuddy desktop app installed here. The Real tier uses it for every account; it is not editable here — see the 「SDK」 section.',
  'row.deviceDialogCancel': 'Cancel',
  'row.deviceDialogSave': 'Save',
  'row.deviceDialogSaving': 'Saving…',
  'row.deviceInvalid': 'Needs 36 lowercase hex characters (0-9a-f)',
  // 「SDK」 — the real-device section. Its own tab because it is the only page
  // with actions the user performs while nothing is broken (verify the link,
  // look at the value), whereas Diagnostics is read-only by contract.
  'row.panelSdk': 'SDK',
  'sdk.hint': 'The real device token this machine signs through the installed WorkBuddy desktop SDK. Every account sends this one value in the Real tier; the Virtual tier never sends it (the token is still kept warm so this page always shows the current one).',
  'sdk.loading': 'Asking the SDK…',
  'sdk.unavailable': 'This Host build has no SDK route — real device parameters are not available here. The Virtual tier still works.',
  'sdk.state': 'Connection',
  'sdk.statusReady': 'Working',
  'sdk.statusStale': 'Reachable, but the last fetch failed — serving the previous token',
  'sdk.statusNoToken': 'SDK loaded, no token yet — open 「Refresh」',
  'sdk.statusMissing': 'No installed WorkBuddy desktop SDK found on this machine',
  'sdk.statusUnsupported': 'The SDK refused this platform',
  'sdk.statusError': 'The SDK could not be loaded',
  'sdk.statusDisabled': 'Turned off in settings',
  'sdk.masterLabel': 'Use the real-device SDK',
  'sdk.masterHint': 'On: discover the installed desktop SDK, fetch its device token in a background child process and keep it fresh every 10 minutes. Off: none of that happens — no discovery, no child process, no prewarming — so the Real tier has no token to send. The Virtual tier is unaffected (its ids come from the local salt), so turning this off is safe if you only want virtual devices. The switch takes effect immediately: turning it on starts fetching at once and turning it off stops the timer, with no plugin reload.',
  'sdk.bundle': 'SDK',
  'sdk.runtime': 'Runtime',
  'sdk.fetched': 'Last fetched',
  'sdk.tier': 'Tier in use',
  'sdk.tierReal': 'Real — accounts send this token',
  'sdk.tierVirtual': 'Virtual — this token is not sent',
  'sdk.valueLabel': 'X-Device-Token',
  'sdk.noValue': 'No token available',
  'sdk.length': '{count} chars',
  'sdk.reveal': 'Show',
  'sdk.hide': 'Hide',
  'sdk.copy': 'Copy',
  'sdk.copied': 'Copied',
  'sdk.refresh': 'Fetch again',
  'sdk.refreshing': 'Fetching…',
  'sdk.never': 'Never',
  'sdk.unknown': 'Unknown',
  'sdk.ageJustNow': 'just now',
  'sdk.ageMinutes': '{count}m ago',
  'sdk.ageHours': '{count}h {rest}m ago',
  'sdk.dirLabel': 'SDK directory',
  'sdk.dirPlaceholder': 'Empty = find the installed desktop app automatically',
  'sdk.dirSave': 'Save',
  'sdk.dirSaving': 'Saving…',
  'sdk.dirSaved': 'Saved.',
  'sdk.dirClear': 'Clear',
  'sdk.dirHint': 'Point this at the desktop app\'s native/turing-sdk folder, not the folder holding WorkBuddy.exe. Saving re-probes immediately; a wrong path turns the state above into \"not found\" with that path shown, never a silent fall back to discovery. WORKBUDDY_TURING_SDK_DIR still wins.',
  'sdk.fallbackLabel': 'Fall back to the virtual device when no real one is available',
  'sdk.fallbackHint': 'On: when the SDK is unavailable (no desktop app, wrong directory, no token) the plugin sends the salt-derived virtual device pair instead, and the tier shown changes to “Virtual” with it — it never claims to be real. Off: no device header is sent at all, which is what the Real tier did before this switch.',
  // The image tool is the ONE capability where the model spends on its own
  // (no per-call approval in the host). Opt-in for that reason, so the copy says
  // what it costs instead of only naming it — and it names BOTH gateways: the
  // international gateway settles ~0.03 credits per picture, CN's legacy
  // catalog ~5.71 (measured 2026-10-25), while issue #579's CN miora catalog
  // prices per model (the catalog carries no price; the settled credit does).
  // The tool reports the actual charge either way.
  'row.modelToolsHint': 'These three decide what the model may DO on this tab: which commands it can run, and whether it can spend credits generating images or video. Each takes effect on the click.',
  'row.webSearchLabel': 'Use WorkBuddy for web search',
  'row.webSearchHint': 'Registers a WorkBuddy-backed provider for DSH\'s web_search, using this plugin\'s signed-in account (fast snippets; enable agentic mode in the plugin config for a cited synthesis). You still have to pick it in DSH\'s web-search settings. Off by default.',
  'row.webSearchTakeoverFailed': 'WorkBuddy search is on, but DSH is still using the previous search provider. Open DSH web-search settings and select the WorkBuddy provider manually.',
  'row.channelRejectHint': 'One switch, on its own because it is the only one here that spends a real request every time it fires. Read its description before turning it on.',
  'row.sidebarPanelLead': 'Where the card itself appears. This one only affects navigation — it changes no request and spends nothing.',
  'row.upstreamHint': 'These change what the gateway sees, not which provider serves the call. All of them are sampled when the plugin mounts, so reload the plugin (or restart DSH) after changing one.',
  'row.usageIdentityLabel': 'Make the usage page record these calls like the official client',
  'row.usageIdentityHint': 'Adds the X-IDE-* headers (which fill the 使用端 column, otherwise blank) and sends conversation ids as 32-hex UUIDv7. Display alignment only: the User-Agent and the request body never change. Off by default because the evidence comes from a reporter, not from this plugin.',
  'row.keepPromptLastLabel': 'Record what you actually typed, not the injected context',
  'row.keepPromptLastHint': 'Moves the harness-injected runtime context above your real prompt, so the usage page stops showing "Time sampled…" as your question. Message count and text are preserved. Off by default because it changes the message order the upstream counts.',
  'row.sessionTitleLabel': 'Send session titles to the lightweight model',
  'row.sessionTitleHint': 'The host fires one title request per new session and bills it at the main model rate. This re-points that one request at a hidden lightweight model. The request still happens either way. Off by default.',
  'row.sessionTitleModel': 'Target model:',
  'row.extraPrefixesCount': 'Custom injected prefixes in effect:',
  // The channel-gate auto-continue. The copy has to say three things at once —
  // what failure it reacts to, that it spends real requests, and that the cap
  // counts CONSECUTIVE sends — because the switch is off by default and the
  // user's only other source for any of it is the config file.
  'row.channelRejectContinueLabel': 'Resend 「继续」 after the gateway refuses the request',
  'row.channelRejectContinueHint': 'LAST RESORT, not a fix for 11128. When the gateway answers 400 with code 11128 (「被网关的渠道校验拦截」), the turn just fails: the plugin never retries it in place and never swaps accounts, because the gate matches the message contents and every account sends the same ones. Fixed system fingerprints are byte-identical every turn, so resending only pays for the same 400 again; since 5.13.1 `prepareChatBody` rewrites known phrases instead. The narrow case this can help is content that changes between turns. It sends the text below as a NEW turn and spends a real request each time. Stops after N CONSECUTIVE sends (default 1); one successful turn, or one message you type yourself, resets the count. Subagent sessions are never touched. Off by default. Takes effect immediately, no reload.',
  'row.channelRejectContinueLimit': 'Max consecutive sends:',
  'row.channelRejectContinueText': 'Text sent:',
  'row.dropAllThinkingLead': 'Reasoning redaction — when the gateway refuses what we send.',
  'row.dropAllThinkingLabel': 'Strip past thinking from requests (for 11128)',
  'row.dropAllThinkingHint': 'LAST RESORT for 「被网关的渠道校验拦截」(400 / code 11128), and not a fix. The gateway scans the text of every request, and this plugin sends the model its own earlier reasoning as `reasoning_content` whenever a thinking block carries a signature — so past reasoning is one of the things being scanned. On, ALL thinking blocks are removed from the request: your messages, the tool calls and the answers are untouched, but the model no longer sees its own earlier reasoning, and that loss is real (it is the model working memory, not decoration). Off by default. Turn it on when the openings named in a 11128 can be matched to reasoning text in that session, which is what issue #213 measured. Takes effect on the next turn, no reload.',
  'row.cliBridgeLabel': 'Let the local CodeBuddy CLI do the work',
  'row.cliBridgeHint': 'Adds the codebuddy_ask tool and the /codebuddy command. Each call spends CodeBuddy quota. injectResult only affects /codebuddy — its result is injected back into the session, costing one DSH turn when the session is idle; tool calls never read it. Rate-limited: 6 turns per session per hour, 20 per process per hour, one turn at a time. Off by default.',
  'row.cnBaseLabel': 'CN gateway host',
  'row.cnBaseHint': 'Leave empty to use copilot.tencent.com. Set it only if your network resets that host by TLS SNI (connection fails in milliseconds while the WorkBuddy desktop app still works) — the app itself falls back to wb.tencentbuddy.com. Accepted hosts: any subdomain of copilot.tencent.com, tencentbuddy.com, workbuddy.cn or codebuddy.cn, over https. Chat, billing, catalog and check-in all follow it; your account and region do not change.',
  'row.cnBasePlaceholder': 'https://wb.tencentbuddy.com',
  'row.cnBaseInvalidMalformed': 'That is not a full URL. Include https:// and the host, e.g. https://wb.tencentbuddy.com',
  'row.cnBaseInvalidInsecure': 'Only https is accepted — a plaintext host would send your token in the clear.',
  'row.cnBaseInvalidHost': 'That host is not one of the CN brands. Use a subdomain of copilot.tencent.com, tencentbuddy.com, workbuddy.cn or codebuddy.cn.',
  'row.cnBaseSaved': 'CN gateway saved. New requests use it; originals/CORS headers keep naming the CN web app.',
  'row.cnBaseCleared': 'Back to the built-in CN gateway.',
  'row.diagCnBase': 'CN gateway',
  'row.diagCnBaseDefault': 'built-in (copilot.tencent.com)',
  // The card's refresh cadence. Five fixed steps rather than a free number:
  // this is what decides the plugin's upstream request volume.
  'row.pollIntervalLead': 'Refresh frequency',
  'row.pollIntervalLabel': 'Refresh the account table',
  'row.pollIntervalHint': 'How often the card re-reads credits and check-in state. One refresh costs a credits read plus a check-in read per pooled account, so this is the setting that decides the plugin\'s upstream request volume. The composer account panel follows this value, so the two never disagree about one account. Takes effect on the next poll — no Save needed.',
  'row.pollIntervalAria': 'Refresh frequency for the account table',
  'row.pollInterval1m': 'Every 1 minute',
  'row.pollInterval5m': 'Every 5 minutes (default)',
  'row.pollInterval10m': 'Every 10 minutes',
  'row.pollInterval30m': 'Every 30 minutes',
  'row.pollInterval60m': 'Every 60 minutes',
  'row.sidebarPanelLabel': 'Show WorkBuddy in the sidebar',
  'row.sidebarPanelHint': 'Adds a WorkBuddy row to the DSH sidebar that opens this card as a full page. Off by default: the row takes a global sidebar slot shared by every installed plugin, and the Plugins page already reaches the same content. Takes effect on the click — no Save needed — and switching it off while the page is open returns you to the conversation.',
  // The three quick-adjust pins of the route: which model and which reasoning
  // tier the local CLI runs on, and in what order it walks the credential
  // regions. The model list is not hardcoded — it is the catalog the card
  // already synced for the active tab, so it follows the upstream; a pinned
  // value the catalog does not list still shows.
  'row.cliBridgeModelLabel': 'CLI model',
  'row.cliBridgeModelDefault': 'CLI default',
  'row.cliBridgeModelAria': 'Model the local CodeBuddy CLI runs on',
  'row.cliBridgeModelHint': 'Written to cliBridge.model and passed to the CLI as --model. "CLI default" leaves the model to the CLI itself. The list is the catalog this tab synced from the upstream.',
  'row.cliBridgeEffortLabel': 'CLI effort',
  'row.cliBridgeEffortDefault': 'CLI default',
  'row.cliBridgeEffortAria': 'Reasoning effort the local CodeBuddy CLI runs on',
  'row.cliBridgeEffortHint': 'Written to cliBridge.effort and passed to the CLI as --effort. "CLI default" leaves the tier to the CLI itself. When the picked model lists supported tiers, only those are offered.',
  'row.cliBridgeRegionOrderLabel': 'Region order',
  'row.cliBridgeRegionOrderAria': 'Order in which the local CodeBuddy CLI walks the credential regions',
  'row.cliBridgeRegionOrderHint': 'Written to cliBridge.regionOrder: the order the CLI tries the WorkBuddy credentials in, until one logs in. The region actually used is reported per turn as credential_region. Applies from the next call.',
  'row.cliBridgeRegionOrderCnFirst': 'CN first',
  'row.cliBridgeRegionOrderGlobalFirst': 'Global first',
  'row.cliBridgeRegionOrderCnOnly': 'CN only',
  'row.cliBridgeRegionOrderGlobalOnly': 'Global only',
  'row.cliBridgePickersHint': 'All three pickers write the global cliBridge block; "CLI default" on model and effort is an explicit empty value, not "unset" — the CLI then uses its own defaults; the region picker writes cliBridge.regionOrder.',
  'row.imageToolLabel': 'Let the model draw images',
  'row.imageToolHint': 'Adds the workbuddy_draw_image tool, which the MODEL may call on its own — about 0.03 credits per image on the international gateway, and on CN about 5.71 for the legacy catalog (miora catalog models are priced per model and report the actual charge), with no per-call confirmation. Ticking it here only authorizes THIS tab\'s region. Off everywhere means the tool is not registered at all.',
  'row.videoToolLabel': 'Let the model generate videos',
  'row.videoToolHint': 'Adds the workbuddy_draw_video tool, which the MODEL may call on its own — a video is an async task (submit, poll, then download) that costs WorkBuddy credits and runs tens of seconds to minutes, with no per-call confirmation. Ticking it here only authorizes THIS tab\'s region. Off everywhere means the tool is not registered at all.',
  'row.videoModelLabel': 'Video model per mode',
  'row.videoModelHint': 'Pinned separately for text-to-video and image-to-video, from THIS region\'s own catalog — a model id does not carry across regions. A call that names no model uses the pin; with nothing pinned the tool takes the first model of that group. A pin the catalog no longer carries quietly falls back to the first model instead of failing.',
  'row.videoModelDefault': 'Default (first in the group)',
  'row.imageModelLabel': 'Image model (watermark)',
  'row.imageModelHint': 'CN image models come from the live miora capabilities catalog (issue #579), including watermark-free models such as hy-image-3.5 and their own size limits. The picker lists what the catalog currently offers; leave it on "default" to use the catalog default and its advertised capabilities. The legacy hunyuan-image-v3.0 fallback only appears when the new catalog is unavailable.',
  'row.imageModelDefault': 'Default (catalog default model)',
  'row.imageModelWatermarkFree': 'Hunyuan Image v3.0 (no watermark — ~11.1 credits/image, smaller size limit)',
  // The media roster. It answers "what can this region actually draw" from the
  // region's own product configuration, which is the ONLY source of truth for
  // it: the catalog carries no price and no capability flag. Its IMAGE rows stay
  // a list (one model per image tag today); the VIDEO rows are pinnable in the
  // picker above, because CN now publishes two models per video tag.
  'row.mediaModelsLabel': 'Image models in this region',
  'row.mediaModelsHint': 'Read from this account\'s product configuration. The draw tools pick their models from here: a prompt without an image uses a text-to-image model, one WITH an image uses an image-to-image model. Image rows are read-only (pass a model to the tool to change it); the VIDEO model is pinnable in the picker above.',
  'row.mediaModelsEmpty': 'This region publishes no image or video model.',
  'row.mediaModelsError': 'Could not read the media model list: {message}',
  'row.mediaModelsRefresh': 'Re-read',
  'row.mediaModelsRefreshing': 'Reading…',
  'row.mediaTagTextToImage': 'text → image',
  'row.mediaTagImageToImage': 'image → image',
  'row.mediaTagTextToVideo': 'text → video',
  'row.mediaTagImageToVideo': 'image → video',
  'row.showCreditsCn': 'Show credits in the composer toolbar',
  'row.showCreditsGlobal': 'Show credits in the composer toolbar',
  'row.showCreditsCnHint': 'Show the domestic (WB CN) credit balance in the composer toolbar, but only while this session uses a WB CN model. Click it for per-account balances and a one-click test of the checked accounts (the test spends real credits). The readout refreshes by itself every 5 minutes; the per-account table every 60 seconds while it is open.',
  // WHERE the readout sits (issue #62). The composer row is a LIST seat shared
  // with any other plugin that registers there — one report is the readout
  // disappearing once another plugin was installed — so the seat is a choice.
  'row.creditPositionLabel': 'Position',
  'row.compactComposer': 'Original composer',
  'row.compactComposerHint': 'Hide the WorkBuddy credit pill, the session-account model-menu row, and WorkBuddy model-label badges for this region. Model routing, the account pool, the sidebar, and reply-footer credits are unchanged.',
  'row.compactComposerHintInline': 'Hide the credit pill, session-account row, and model badges; keep routing and reply-footer credits.',
  'row.autoPaidFallback': 'Use paid line after free quota limit',
  'row.autoPaidFallbackHint': 'When a free model returns 6004 before any output, retry once on the official ModelRateLimitCap paid counterpart with the same account. Off by default; this can consume credits.',
  'row.autoPaidFallbackHintInline': 'Retry once on the official paid counterpart after a free-model 6004; may consume credits.',
  'row.creditPositionComposer': 'composer toolbar',
  'row.creditPositionStats': 'below the input box',
  'row.creditPositionAria': 'Credit readout position for {region}',
  // The subordinate control's own explanation, ALWAYS visible: it answers "why
  // is there a picker here at all" rather than restating the option names.
  // Restating them belongs to the disabled state only — see
  // creditPositionDisabledHint. Both are deliberately short: they are the
  // second and third text tiers under the switch's title, and a longer line
  // would push the switch itself into second place.
  'row.creditPositionHintInline': 'Where the readout sits. "composer toolbar" is the default — the row with the model picker.',
  'row.creditPositionDisabledHint': 'Unavailable while the switch above is off: tick "Show credits in the composer toolbar" first.',
  // The row's explanation: what the readout IS. Kept distinct from
  // creditPositionHintInline, which explains the picker beside it — one
  // sentence per control.
  'row.showCreditsHintInline': 'The balance for the account currently serving this tab. Click for per-account balances; it also refreshes every 5 minutes.',
  // The new-model segment (opt-IN, off by default). The wording has to carry
  // the one thing that makes "new" honest: it is FIRST SEEN BY THIS MACHINE, not
  // newly listed upstream. On a fresh install every id is first-seen, so the
  // switch is off until someone asks for it.
  'row.showNewModels': 'Show newly seen models',
  'row.showNewModelsHint': 'Adds a "· N new models" segment beside the credit readout, and a "new" mark on those rows in the model picker. "New" means this machine recorded the model id for the first time — it says nothing about when the upstream listed it. Off by default: on a new install the whole roster is "new".',
  'row.showNewModelsHintInline': 'First seen by this machine, not newly listed upstream. Off by default — on a new install the whole roster counts as new.',
  // The supplement to a quota failure (issue #63), rendered as an INLINE
  // PARENTHETICAL in the conversation — one short clause, no dialog, no button.
  // The plugin no longer claims the `shell.quota-notice` chain seat, so this is
  // NOT appended to the host's sentence by this plugin any more (that takeover
  // is what parked an unstyled span at the overlay's top-left); the host draws
  // its own sentence and this qualifies it where the user is already looking.
  // Written to be TRUE FOR BOTH cases the QUOTA code covers — a model's own daily
  // quota that has nothing to do with credits, and a genuinely empty balance —
  // because the upstream says which it is in Chinese prose the plugin must not
  // parse to make policy. The glyphs are part of the string so a locale that
  // brackets differently is not at the mercy of a CSS `content` rule.
  'quotaNotice.fallbackHead': 'The quota for this request is exhausted',
  'quotaNotice.supplement': ' (some models also have a daily limit that is unrelated to your credits)',
  'row.creditPositionHint': 'Where the credit readout sits. "composer toolbar" is the default (the row with the model picker). Choose "below the input box" — the row carrying the round / step / token statistics — if another plugin occupies the composer toolbar and the readout does not appear.',
  'row.showCreditsGlobalHint': 'Show the international (WB AI) credit balance in the composer toolbar, but only while this session uses a WB AI model. Click it for per-account balances and a one-click test of the checked accounts (the test spends real credits). The readout refreshes by itself every 5 minutes; the per-account table every 60 seconds while it is open.',
  'composer.pointsCn': 'WB CN',
  'composer.pointsGlobal': 'WB AI',
  'composer.panelTitleCn': 'WB CN credits',
  'composer.panelTitleGlobal': 'WB AI credits',
  'composer.account': 'Account',
  'composer.credits': 'Credits',
  // Row clicks keep switching the GLOBAL account; the label says so explicitly
  // now that the readout itself is session-scoped.
  'composer.switchTo': 'Switch global account to {account}',
  'composer.current': 'In use',
  'composer.globalCurrent': 'Global in use',
  'composer.sessionLabel': 'Session account',
  'composer.sessionManual': 'session preferred',
  'composer.sessionAuto': 'current binding',
  'composer.sessionFollow': 'follows global',
  'composer.sessionPending': 'pending selection',
  'composer.sessionUnavailable': 'unavailable',
  'composer.globalSwitchHint': 'Row clicks switch the GLOBAL account; the session account is chosen in the model menu.',
  // Hover-only, and the ONLY place this panel names an expiry instant
  // (issue #263). The visible warning reuses `row.poolCreditSoon` — same fact,
  // same measurement, so the two surfaces cannot drift apart — and this key
  // only adds the "when", which 5.20.22 deliberately kept off the printed row.
  'composer.creditSoonHint': 'Earliest deadline: {time}',
  'composer.noAccounts': 'No account in this region',
  'composer.signedOut': 'Not signed in',
  // Issue #285: the selected token was refused by the upstream, but the local
  // accounts are still present (the export dialog can see them). The panel
  // shows them; these two lines say why the balances are blank and what helps.
  'composer.credentialRejectedReLogin': 'The signed-in token was refused by WorkBuddy. Sign in again in the desktop app.',
  'composer.credentialRejectedSwitch': 'The signed-in token was refused by WorkBuddy. Switch to "{accountName}" below to recover.',
  // The panel's link to this plugin's OWN settings. Kept SHORT ("Settings", not
  // "WorkBuddy settings"): the popover is ~250px wide and the header already
  // carries the region title and the batch test, so a longer label wrapped the
  // title onto two lines. The panel is unmistakably this plugin's, and the
  // tooltip names the page, so nothing is lost by the short word.
  'composer.openSettings': 'Settings',
  'composer.openSettingsHint': 'Open this plugin\'s full page (accounts, models, switches)',
  'composer.openSettingsFailed': 'This host offers no route to the plugin page',
  // The header's REFRESH control (left of settings). Named for what the reader
  // gets — this table brought up to date — rather than for the mechanism, which
  // is a probe batch. The hint has to say the mechanism out loud, because
  // "refresh" implies a free re-read and this one spends credits and takes a
  // minute: a control that surprises you with a bill is worse than one with a
  // long label.
  'composer.refresh': 'Refresh',
  'composer.refreshing': 'Refreshing…',
  'composer.refreshHint': 'Refresh every account status in this region — probes each account once, one at a time (spends a small amount of credits, takes up to a minute)',
  // NOT `composer.refreshFailed` (below): that one is the credits read. Two
  // lines both saying "refresh failed" would leave the reader unable to tell
  // which refresh broke.
  'composer.refreshAccountsFailed': 'Could not refresh the account status',
  'composer.refreshFailed': 'Could not refresh credits',
  'composer.lastRefresh': 'Last refreshed',
  'composer.panelTitle': 'WorkBuddy credits',
  // The "· N 新模型" segment. The wording MUST stay "first seen by this
  // machine": this plugin has no upstream "listed since" field, so claiming the
  // gateway added a model would be fabricating an upstream fact. The segment
  // and its row render only when the count is non-zero.
  'composer.newModels': 'new models',
  'composer.newModelsRow': 'Models first seen by this machine',
  'composer.newModelsTitle': 'Models first seen by this machine: ',
  'composer.newModelsSep': ', ',
  'composer.newModelsNote': '"New" means this machine recorded the model id for the first time; it says nothing about when the upstream listed it. Only models first seen within the last 7 days are shown.',
  'sidebar.creditsCn': 'WB CN credits',
  'sidebar.creditsGlobal': 'WB AI credits',
  'sidebar.refresh': 'Refresh',
  'sidebar.refreshing': 'Refreshing…',
  'sidebar.lastRefresh': 'Last refreshed {time}',
  'sidebar.refreshFailed': 'Refresh failed',
  'sidebar.signedOut': 'Not signed in',
  // The live CodeBuddy turn readout. Kept terse: it sits in the composer's
  // ambient dock next to the shell's own round/token pills, where a sentence
  // would wrap and push the composer.
  'cliLive.running': 'CodeBuddy',
  'cliLive.toolCalls': '{count} tools',
  'cliLive.elapsed': '{seconds}s',
  'cliLive.starting': 'starting…',
  'cliLive.finishing': 'finishing…',
  'cliLive.lastTool': 'last: {tool}',
  'cliLive.chars': '{count} chars',
  'cliLive.aria': 'A CodeBuddy turn is running: {detail}',
} as const

export type WorkBuddySettingsKey = keyof typeof en

export const zh: Record<WorkBuddySettingsKey, string> = {
  'sessionAccount.title': '会话账号',
  'sessionAccount.loading': '加载中…',
  'sessionAccount.detailSeparator': '，',
  'sessionAccount.follow': '跟随全局',
  'sessionAccount.auto': '自动推荐并保持',
  'sessionAccount.inherit': '继承父会话',
  'sessionAccount.main': '新会话默认账号',
  'sessionAccount.child': '新子任务默认账号',
  'sessionAccount.again': '重新推荐',
  'sessionAccount.served': '上次使用',
  'sessionAccount.missing': '不可用',
  'sessionAccount.failure': '无法更新会话账号',
  'sessionAccount.reason.not-pool-member': '不属于本区账号池',
  'sessionAccount.reason.credential-expired': '只读凭据已过期，请在来源客户端更新',
  'sessionAccount.reason.rate-limited': '正在冷却',
  'sessionAccount.reason.rate-limited-at': '冷却至 {time}',
  'sessionAccount.reason.out-of-credit': '积分已耗尽',
  'sessionAccount.reason.below-credit-floor': '低于积分安全线',
  'sessionAccount.reason.credential-rejected': '凭据被拒绝，请重新登录',
  'sessionAccount.reason.account-restricted': '账号已被 WorkBuddy 限制',
  'sessionAccount.reason.model-busy': '模型繁忙',
  'sessionAccount.reason.unusable': '凭据不可用',
  'sessionAccount.reason.not-found': '账号已不存在',
  'sessionAccount.reason.unavailable': '暂时不可用',
  'sessionAccount.reason.failed': '上次账号测试失败',
  'sessionAccount.snapshot.credits': '{credits} 积分',
  'sessionAccount.snapshot.expires': '{time} 到期',
  'sessionAccount.snapshot.cooldown': '冷却至 {time}',
  'sessionAccount.snapshot.readOnly': '只读：{reason}',
  'sessionAccount.readOnly.desktop': '桌面端凭据',
  'sessionAccount.readOnly.import': '导入凭据',
  'sessionAccount.readOnly.unknown': '旧版凭据',
  'sessionAccount.autoUnavailable': '当前没有可用池账号',
  'row.autoReviewAccount': '自动审查账号',
  'row.autoReviewAccountFollow': '跟随会话/全局账号路由',
  'row.autoReviewAccountHint': '仅将 DSH 自动审查请求固定到此账号；主会话与子任务仍按各自的账号路由，专用账号不会自动换到其他账号。',
  'row.autoReviewAccountMissing': '已保存账号当前不可用',
  'row.accountDefaultLabel': '账号 {index}',
  'row.accountAliasesTitle': '账号别名',
  'row.accountAliasesSummary': '{count} 个账号',
  'row.accountAliasesHint': '别名只保存在本机，不会发送给模型；设置后会同时显示别名和完整账号名。',
  'row.accountAliasOriginal': '登录账号：{accountName}',
  'row.accountAliasInputAria': '“{accountName}”的别名',
  'row.accountAliasPlaceholder': '别名（1–32 个字符）',
  'row.accountAliasSave': '保存别名',
  'row.accountAliasClear': '清除别名',
  'row.accountAliasCancel': '取消',
  'row.accountAliasEditAria': '编辑 {accountName} 的别名',
  'row.accountAliasEditTitle': '编辑别名',
  'row.accountAliasSaving': '保存中…',
  'row.accountAliasSaved': '别名已保存',
  'row.accountAliasCleared': '别名已清除',
  'row.accountAliasSaveFailed': '无法保存别名：{reason}',
  'row.accountAliasErrorTooLong': '最多 32 个可见字符。',
  'row.accountAliasErrorControl': '不允许控制字符或不可见字符。',
  'row.accountAliasErrorBidi': '不允许双向文本覆盖字符。',
  'row.accountAliasErrorInvalid': '请输入有效的别名。',
  'row.accountAliasErrorAccount': '该账号已不在本机登录列表中。',
  'row.accountAliasErrorUnavailable': '当前 Host 不支持账号别名。',
  'nav.panel': 'WorkBuddy',
  'row.iconStyleLead': '外观 —— 插件长什么样，不是它能做什么。',
  'row.iconStyleLabel': '图标样式',
  'row.iconStyleHint': '点一下立即应用到侧边栏、页头与面板。默认是本插件自己的图标；另一个皮肤跟随主题的文字颜色。选择只存在当前浏览器里。',
  'row.iconStyleClaude': 'Claude 风格',
  'row.iconStyleOriginal': '默认图标',
  'row.iconStyleSaveFailed': '图标选择保存失败，请检查浏览器存储权限。',
  'nav.back': '返回会话',
  'row.title': '接入使用 WorkBuddy 积分与模型（dsh-connect-workbuddy）',
  'row.desc': '在 DSH 中使用 WorkBuddy 模型，支持多账号切换、自动换号与每日签到。',
  'row.expand': '展开',
  'row.collapse': '收起',
  'row.tabCn': '国内版',
  'row.tabGlobal': '国际版',
  'row.tabHint': '国内版与国际版相互独立，可同时启用，改动互不影响。',
  // 免费（×0）模型**不是无限量**：上游按**单次请求体积**限流（6004，实测约 25k token
  // 通过、约 30k 被拒）并按**模型侧负载**限流（14003）。两者都不是插件能读到的
  // 「时间段内累计 token 定额」——上游没有这个字段——所以这句只说限制存在，不声称
  // 插件无法验证的机制。与 `tabHint` 分开、且加粗显示，因为它要防的误读代价很高：
  // 以为 ×0 = 无限用的人，会把 6004 读成「插件坏了」而不是「这个请求太大/太忙」。
  'row.tabFreeQuotaWarn': '免费模型并非无限量：上游按单次请求体积与负载限流。',
  'row.tabSwitchHint': '取消勾选即关闭该供应商：它的模型不再出现在 DSH 模型选择器里；账号、积分与模型设置都会保留，重新勾选即恢复。',
  'row.tabSwitchAria': '是否向 DSH 提供{region}供应商',
  'row.tabOffNotice': '该供应商已关闭：它的模型不会提供给 DSH。账号、积分与模型设置均已保留——勾选上方复选框即可恢复。',
  'row.signedOutHint': '在 WorkBuddy 桌面 App 里登录一次即可，插件会自动跟随当前登录的账号。',
  'row.signedOutWrongRegion': '找到了你的 WorkBuddy 登录信息，但它属于另一个地区的标签页。切换到上方对应标签页即可使用——不需要重新登录。',
  'row.signedOutEncrypted': '你的 WorkBuddy 登录信息在，但其中的 token 字段是加密的，插件拿不到密钥。请安装 WorkBuddy 桌面 App，或用环境变量 WORKBUDDY_APP_EXECUTABLE 指定它的可执行文件——重新登录无法解决这个问题。',
  'row.searchedTitle': '已检查的路径',
  'row.searchedHint': '如果你的 WorkBuddy 把登录信息存在别处，可以用环境变量 WORKBUDDY_AUTH_FILE 指定。',
  'row.reasonMissing': '不存在',
  'row.reasonUnreadable': '无法读取',
  'row.reasonInvalid': '没有可用的 token',
  'row.reasonEncrypted': '已加密——需要桌面 App',
  'row.reasonWrongRegion': '属于另一个地区',
  'row.sourceDesktop': '桌面 App',
  'row.sourceDsh': '插件副本',
  'row.searchedMore': '显示另外 {count} 条「不存在」的路径',
  'row.reloginHint': '出现错误，重新登录 WorkBuddy APP 即可。',
  // 隐藏账号没能恢复时显示：Windows 上被占用的文件会让删除与改写双双失败。
  // 说明发生了什么、该做什么，而不是让用户以为「重新检测」成功了。
  'row.rescanHidesKept': '已删除的账号仍是隐藏状态：插件没能更新自己的名单文件。Windows 上通常是文件被占用——请关闭可能正在占用 DSH 配置目录的杀毒/同步工具后重试。',
  'row.credentialRejectedTitle': 'WorkBuddy 拒绝了这个账号的 token',
  // 刷新 token 时被上游拒绝的 headline（issue #285）：区域仍未登录，但账号还在
  // 本机。下面专门的拒绝块负责给出切换/重新登录的解决办法。
  'row.credentialRejectedNotice': '当前登录的 token 被 WorkBuddy 拒绝，但本机账号仍在——请按下方的恢复提示处理。',
  'row.credentialRejectedIntro': '「{accountName}」的 token 已不被上游接受，所以积分与签到都用不了。重新登录只在「确实是 token 的问题」时才有用——当前实际适用的是下面这一条：',
  'row.credentialRejectedSwitch': '本机另一个账号「{accountName}」刚刚实测可用，切换到它即可恢复，不必重新登录。',
  'row.credentialRejectedSwitchAction': '切换到「{accountName}」',
  'row.credentialRejectedRelogin': '本机没有其他账号可切换。请在 WorkBuddy 桌面端重新登录。',
  'row.credentialRejectedChoose': '本机还有其他账号，但刚才都没能通过上游校验。可以在上方切换一个试试；如果都不行，请在桌面端重新登录。',
  'row.requestFailed': '请求失败',
  'row.requestFailedHint': '刷新失败——下方为上次加载的数据：{message}',
  'row.usageErrorHint': '读取账号状态失败：{message}。本地 DSH 服务可能刚重启过，正在自动重试。',
  'row.usageRetry': '重试',
  // 宿主的回环闸门用 403 拒绝了卡片自己的请求（issue #261）。body 点名了是哪道
  // 门禁，这是唯一能据以行动的信息：重新登录 WorkBuddy 改不了 Host 头。这里若沿用
  // 通用文案（「重新登录」「服务可能刚重启」）就是错的。
  'row.usageGateRefusedTitle': '宿主拒绝了这张卡片的请求（HTTP 403）',
  'row.usageGateHostRefused': '宿主没有认出你打开这个页面所用的地址，因此在插件读到任何数据之前就拒绝了请求。这不是登录问题——重新登录不会有用。请改用本机地址（127.0.0.1）打开 DSH，而不是局域网地址或反向代理；如果必须使用那个地址，请把它加进本插件的 trustedHosts 设置（与宿主的 --trusted-host 填同一个 authority）。',
  'row.usageGateOriginRefused': '宿主因为发出这个请求的页面来自另一个站点而拒绝了它。请从 DSH 窗口内部打开这张卡片，而不是从镜像页面的书签进入。',
  'row.poolErrUnavailable': '本版本没有可用的账号池（或其批量接口缺失）。请重启应用；若仍不行，插件可能需要重新安装。',
  'row.poolErrFailed': '批量操作在宿主侧失败：{message}',
  'row.poolErrHttp': '批量操作被拒绝（HTTP {status}）。请确认插件是最新版本后重试。',
  'row.poolErrRouteMissing': '批量操作接口没有应答（HTTP {status}，无响应体）—— 宿主进程很可能还在跑旧版插件代码，这个接口没有注册上。请完全退出 DSH 再重新打开后重试。',
  'row.poolErrNoMembers': '本池没有勾选任何账号，批量操作没有可执行对象。请至少勾选一个账号并保存。',
  'row.poolErrNoLiveMembers': '本池勾选的账号在本机都已不再登录，批量操作没有可执行对象。请在 WorkBuddy 桌面端重新登录，或保存以移除它们。',
  'row.poolErrNoFreeModel': '本区域没有可用的免费（倍率为 0）模型。请先刷新模型目录，或自己指定一个目标模型。',
  'row.poolErrNoCheckin': '本区域没有每日签到 —— 这里不提供该操作。',
  'row.poolErrTravelUnsupported': '猫猫旅行仅支持国内版 —— 本区域不提供该操作。',
  'row.poolErrStaleModel': '目标模型已不在本区域目录中。请改选一个，或切回自动。',
  'row.creditsError': '积分查询失败：{message}',
  'row.turnCredits': '本区已计价 {turns} 轮，共 {total} 积分',
  'row.turnCreditsLast': '· 最近一次计价 {last}',
  'row.footerCredits': 'WorkBuddy · 本轮消耗 {amount} 积分',
  'row.footerCreditsPartial': 'WorkBuddy · 本轮已报 {amount} 积分',
  'row.footerCreditsZeroReported': 'WorkBuddy · 上游报告 0 积分（实际扣费未确认）',
  'row.turnCreditsUnknown': '· 另有 {count} 轮上游未报价',
  'row.refresh': '刷新',
  'row.refreshing': '正在刷新…',
  'row.accountUnnamed': '未命名账号',
  'row.accountsHint': '选择本机检测到的登录账号；Token 不会显示，也不会保存到 DSH 设置。',
  'row.accountsRescan': '重新检测账号',
  'row.accountsScanning': '正在检测…',
  // 首屏加载中的提示（issue #77）。它取代的正是「未登录」那段说明——
  // 那一段在用量接口返回前一直显示，让已登录的用户以为自己没登录。
  'row.accountsLoading': '正在加载账号…',
  'row.accountsWriteFailed': '账号改动未保存：{message} —— 当前 profile 的配置文件写入失败（Windows 上可能被杀毒软件或同步盘占用）。当前仍是原来保存的选择，请先关闭占用该文件的程序再重试（文件的确切路径见插件仓库的 docs/WINDOWS.md）。',
  'row.selectionLostHint': '已保存的账号在本机已不存在。',
  'row.selectionLostChoose': '选择当前账号',
  'row.selectionLostPlaceholder': '请选择账号',
  'row.selectionLostMessage': '该区域保存的账号已不在本机登录列表中（WorkBuddy 更换了登录或清理了备份文件）。本机其他登录仍然可用——请在下方重新选择一个当前账号。重新登录桌面端 App 无法修复此问题。',
  'row.vaultUnreadableHint': '凭据保险库目录无法读取（{message}）。这通常是权限问题而不是账号丢失：已保存的账号其实还在磁盘上。请以管理员身份运行：takeown /F "<vault 目录>" /R /D Y && icacls "<vault 目录>" /reset /T，然后重启 DSH。目录路径见插件仓库 docs/WINDOWS.md 的 vault 说明。',
  'row.panelAccounts': '账号',
  'row.panelModels': '模型',
  'row.panelCapabilities': '能力',
  'row.panelCapabilitiesHint': '插件可以替你做什么。这些开关点一下立即生效 —— 开关没有保存按钮。顶上那个「CN 网关主机」是草稿，由它自己的按钮保存：一个打到一半的主机名绝不该成为生效值。',
  'row.panelDiag': '诊断',
  'row.panelLedger': '统计',
  'row.panelAria': '卡片分区',
  'row.diagHint': '这张卡片实际读到了什么，方便贴进问题反馈。这里没有任何会改动设置的控件。',
  'row.diagRegion': '区域',
  'row.diagDomain': '上游域名',
  'row.diagAccount': '当前服务账号',
  'row.diagToken': '登录有效期至',
  'row.diagRefreshToken': '刷新令牌有效期至',
  'row.diagCatalog': '目录中的模型',
  'row.diagEnabled': '已启用的模型',
  // #377: an empty selection means "all models", so printing 0 contradicts
  // the picker's hint. Show the effective count instead of the raw field.
  'row.diagEnabledAll': '全部模型（{count}）',
  'row.diagPool': '账号池',
  'row.diagPoolOn': '开启 · {count} 个账号',
  'row.diagPoolOff': '关闭',
  'row.diagFailures': '最近一次失败',
  'row.diagNoFailures': '没有报错。',
  // 统计分栏：只读 Host 的积分账本快照。所有可见文案都在这里，组件不写字面量。
  'row.ledgerTitle': '积分统计',
  'row.ledgerEarned': '累计获取',
  'row.ledgerSpent': '累计消耗',
  'row.ledgerBalance': '当前余额',
  'row.ledgerDays': '统计天数',
  'row.ledgerEmpty': '还没有快照，卡片刷新后会开始记录。',
  'row.ledgerRefresh': '刷新',
  'row.ledgerScopeLabel': '统计范围',
  'row.ledgerScopeAll': '全部账号',
  'row.ledgerScopeCurrent': '当前账号',
  'row.ledgerScopeHint': '全部账号会合并本区域每个本地账号的账本：各账号分别计算收支，余额在账号没有快照的日期沿用最近值；当前账号只显示当前选中的账号。',
  'row.ledgerDay': '日期',
  'row.ledgerEarn': '获取',
  'row.ledgerSpend': '消耗',
  'row.ledgerTotal': '余额',
  'row.ledgerDelta': '变化',
  'row.ledgerStreak': '连登',
  'row.ledgerExpired': '到期作废',
  'row.ledgerExpiredTotal': '累计作废',
  'row.ledgerExpiryTitle': '临期积分',
  'row.ledgerExpiryRow': '{credits} 积分将于 {date} 过期',
  'row.ledgerExpiryNone': '当前快照中没有临期积分。',
  'row.ledgerError': '统计加载失败：{message}',
  'row.creditLedgerLabel': '记录积分账本',
  'row.creditLedgerHint': '默认关闭。开启后宿主会把每日积分快照存到本地文件，供统计页展示；不会上传，也不会离开这台机器。',
  'row.ledgerDisabledHint': '记录未开启。勾选上方开关即可查看积分统计；已记录的数据仍保存在本地，重新开启后会再次显示。',
  'row.diagPromoUnreadable': '{count} 条活动时段读不懂 —— 徽标已隐藏',
  'row.cardCrashed': '配置区渲染失败。',
  'row.cardCrashedHint': '模型服务本身未受影响，对话与积分仍可用。反馈问题时请附上上面这行。',
  'row.modelsTitle': '模型',
  // #371/#377：说明语义而非动作——「全部取消后保存」像个特殊操作，
  // 实际规则就是不勾选=全部启用、勾选=只启用勾选的（issue #377）。
  'row.modelsEmptyHint': '默认所有模型启用；若勾选模型，则只启用勾选中的模型。上游上新模型也会自动启用。',
  // 折叠态显示在标题行。保存/放弃按钮在折叠区里面，没有这个提示，用户会把
  // 自己未保存的改动藏到折叠后面，而界面上什么都不说。
  'row.modelsDirty': '有未保存的修改',
  // 标题行中间的淡色提示。它说的是「此刻能做的动作」，因此读起来像一句指引，
  // 而不是区块的标签——写成固定的「展开或收起」会让读者自己去想该按哪个。
  'row.modelsRefresh': '从 WorkBuddy 刷新',
  'row.modelsRefreshing': '正在刷新模型…',
  // 「刷新倍率」。文案围绕**价格**而不是「模型」，因为这正是它与左边那个按钮的
  // 全部区别：它不增删任何模型，只重新读一次已保存的行现在卖多少钱。
  'row.multiplierRefresh': '刷新倍率',
  'row.multiplierRefreshing': '正在刷新倍率…',
  'row.multiplierRefreshHint': '重新读取本区域的积分倍率与促销徽章，套用到你已有的模型上。只发一次只读请求，不花积分，也不会新增或删除任何模型。',
  'row.multiplierRefreshLabel': '自动刷新倍率',
  'row.multiplierRefreshEvery': '每',
  'row.multiplierRefreshHours': '{count} 小时',
  'row.multiplierRefreshIntervalAria': '自动刷新倍率的间隔',
  'row.multiplierRefreshNote': '启动时刷新一次，之后按这个间隔运行。只读且免费；它从不增删模型，所以列表与选择保持你保存的样子。上游不再报价的模型保留上一次的倍率。',
  // 上次结果，三种措辞刻意不同：「没有变化」是一个**答案**而不是缺失，说出来才能
  // 让用户不必再按一次按钮去确认它到底跑没跑。
  'row.multiplierRefreshChanged': '上次刷新：{at}，{count} 个模型改价。',
  'row.multiplierRefreshUnchanged': '上次刷新：{at}，倍率已是最新。',
  'row.multiplierRefreshPartial': '上次刷新：{at}，上游返回的是残缺目录，部分模型保留了原价，下次会重试。',
  'row.multiplierRefreshFailed': '刷新倍率失败：{message}',
  'row.multiplierRefreshLastFailed': '上次刷新（{at}）失败：{message}',
  // 429 不是普通失败：上游明确告诉了我们什么时候回来，所以这行说的是那个时间，
  // 而不是复述一次拒绝。没有它的话，用户每轮只看到「失败」，分不清是五分钟限流
  // 还是插件坏了。
  'row.multiplierRefreshRateLimited': '被上游限流，下次尝试：{at}。',
  // 这不是错误，措辞也刻意不能读成错误：用户不用的那个区域默认 `enabled: true`，
  // 把「没登录」报成失败就会在那里每轮点一行红字。
  'row.multiplierRefreshPaused': '本区域尚未登录，暂时没有可刷新的对象。仍按同一间隔重试。',
  // 退避不显示出来就是隐形的：用户选了「每 6 小时」，然后发现一段时间没动静，
  // 无法知道插件是在退避还是坏了。
  'row.multiplierRefreshRetrying': '上次尝试（{at}）失败（{message}），现在比常规间隔更早重试。',
  // 目录是「残缺回答」（issue #288）。国际区读的两份产品文档里有一份被拒（限流、
  // 网络错误），另一份答了，于是屏幕上的列表少了上游确实在提供的行。没有这行提示
  // 时，限流看起来和「上游只给这一个模型」一模一样，用户无从分辨自己在看哪一种。
  'row.catalogDegraded': '模型目录降级：{missing}读取失败（{reason}）。当前列表来自{used}，可能不完整。',
  // 恢复时间由上游写在报文里，所以这是用户唯一能看到「什么时候解禁」的地方。上游
  // 没给时间时就不显示——插件从不编一个时间出来。
  'row.catalogDegradedReset': '上游给出的恢复时间：{at}。',
  // 哪些行来自上次保存的目录。它们仍是上游的目录（被拒的那份文档照样发布它们），
  // 所以保留并点名，而不是悄悄消失。
  'row.catalogDegradedCarried': '本次没读到、仍来自已保存目录的模型：{models}。',
  'row.catalogSourceApp': '应用通道',
  'row.catalogSourceCli': 'CLI 通道',
  'row.catalogSourceLegacy': '旧版目录',
  'row.discard': '放弃修改',
  'row.save': '保存',
  'row.saving': '保存中…',
  'row.saveError': '保存失败：{message}',
  'row.saveContentionHint': '（该文件被占用，写入被拒——Windows 上通常是杀毒软件、OneDrive 这类同步盘，或正打开该文件的编辑器。请先关闭占用者再保存一次；你的改动仍然还在。）',
  'row.modelContext': '最大上下文 {context}',
  'row.contextBudget': 'DSH 上下文预算',
  'row.modelOutput': '最大输出 {output}',
  'row.modelRate': '积分 {rate}x',
  'row.modelMultimodal': '多模态',
  'row.modelImage': '图片',
  'row.modelImageText': '图片输入：厂商文档标明该模型仅支持文本，因此刷新时不会自动勾选。只有你确认它能读图，才建议手动勾上。',
  'row.modelImageUnverified': '图片输入未核实：没有厂商资料确认该模型能读图，刷新时按「不猜」处理，不会自动勾选。如果你验证过确实可用，可以手动勾上。',
  'row.modelOff': '可关闭思考',
  'row.modelOffHint': '为这个模型提供「关闭思考」档位',
  'row.modelOffRefused': '拒绝 off',
  'row.modelOffRefusedHint': '实测在两个网关上都拒绝「关闭思考」档位（HTTP 400 / code 11133）。勾选后，所有未指定推理档位的请求（尤其是压缩摘要）都会失败，因此这里不能启用。',
  'row.modelEffortLabel': '默认推理强度',
  'row.modelEffortAria': '{model} 的默认推理强度',
  'row.modelEffortHint': '请求未指定档位时这个模型使用的推理强度——新对话、压缩摘要、会话标题都属于这类请求。这里只列出 WorkBuddy 为该模型声明的档位；「默认（x）」里的 x 就是真正会用的那一档：你选过就是你的选择，否则是 WorkBuddy 为这个模型声明的默认档，再否则是这个模型自己声明的**中档**（永远不是最弱的那一档）。',
  'row.modelEffortFollow': '默认',
  'row.modelEffortFollowNamed': '默认（{effort}）',
  'row.modelUnknown': '未知',
  'row.modelCapabilityPending': '仅展示 WorkBuddy 接口明确公布的模型能力。',
  // 遍历按钮（issue #61 的后续，与同族 trae 插件对齐）。成本写在 title 提示里
  // 而不是二次确认。「所有模型」那个变体已按维护者要求删除：它会花积分在用户
  // 特意关掉的模型上，而同样的信息可以先启用再测。
  'row.modelsTestEnabled': '测试启用模型',
  'row.modelsTesting': '测试中 {done}/{total}…',
  'row.modelsTestEnabledHint': '逐个测试你**已启用**的模型，一个模型一次请求 —— 每次探测都发真实体积的请求，真花积分（默认 25000 token 体积下约 0.01/个）。每行的结果一出来就显示。凭据被拒时提前停止。',
  'row.tpsSweepEnabled': '测速启用模型',
  'row.tpsSweepEnabledHint': '测**已启用**模型的**输出速度**：每个模型跑 3 次取中位数。和上面的可用性探测不同，它只发一个极小的提示、要求返回 256 个输出 token —— 这个网关按**输入**计价，所以单模型成本低得多（实测 0.01–0.15 积分，可用性探测是 0.72）。速度之所以重要：DSH 会把模型当子代理并行派发，慢模型拖的是整个任务的实际耗时。',
  'row.tpsTesting': '测速中 {done}/{total}…',
  'row.tpsMeasure': '测速',
  'row.tpsMeasuring': '测速中…',
  'row.tpsHint': '测量该模型的输出速度：3 次短请求取中位数。每次约 256 个输出 token，成本远低于可用性探测（实测 0.01–0.15 积分）。结果旁边会标出**测量时间** —— 速度随负载变化，一个过期的数字比没有更糟。',
  'row.tpsValue': '{tps} tok/s',
  'row.tpsValueTtft': '{tps} tok/s · 首字 {ttft}s',
  'row.tpsPartial': '{tps} tok/s（{samples} 次）',
  'row.tpsNoSample': '无法测速：流里的分块太少，算不出速率',
  'row.tpsNoUsage': '无法测速：上游没报 token 数',
  'row.tpsAllFailed': '测速失败',
  'row.tpsCredit': '花费 {credit} 积分',
  'row.tpsMeasuredAt': '{at} 测',
  'row.modelsTestDone': '完成：{total} 个里 {available} 个可用',
  'row.modelsTestAuth': '已停止：凭据被拒，剩下的模型都会得到同一个答案。请重新登录后再跑一次。',
  'row.probe': '测试',
  'row.probing': '测试中…',
  'row.probeHint': '对该模型发一条真实体积的请求（约 25k 输入 token），报告它现在能不能用。上游的限流按请求体积触发——实测约 20k 能过、约 30k 被拒——所以小请求看着正常、长对话里却可能每次都被拒。这也是为什么每次测试都会消耗真实积分（约 0.7），且一次只测一个模型。',
  'row.probeOk': '✓ 可用',
  'row.probeOkMs': '✓ 可用（{ms}）',
  'row.probeRateLimitedUnknown': '✗ 被限流 · 上游未给出何时恢复',
  'row.probeRateLimitedAt': '✗ 被限流 · {at} 之后可再用',
  'row.probeModelBusyUnknown': '✗ 该模型当前负载较高 · 不是账号被限流——换账号没用，建议等待约 1 分钟或切换模型',
  'row.probeModelBusyAt': '✗ 该模型当前负载较高 · 不是账号被限流；{at} 之后可重试，或切换模型',
  'row.probeCredentialRejected': '✗ WorkBuddy 拒绝了这个账号的 token——请重新登录或换一个账号',
  'row.probePolicyRejected': '✗ WorkBuddy 服务端按内容策略拒绝了这次请求——重新登录无效；可在桌面端验证或切换区域/账号',
  // PLAIN TEXT, no `**bold**` markup: this label is rendered as a JSX text
  // child (`probeResultView` → `<p>{view.text}</p>`), not through a rich-text
  // renderer, so markdown emphasis would reach the screen as literal
  // asterisks. Every sibling probe label in this file is plain text for the
  // same reason. (The `**` style IS used elsewhere — but only in strings that
  // go into a `title=` tooltip, where the host renders markdown.)
  'row.probeChannelRejected': '✗ 网关拦的是提示词本身，不是这个账号——某条 system 消息的开头命中了它的第三方 agent 过滤，换账号或换区域都会得到同一个答案（测试能过、聊天被拒，正是这个原因）',
  // THE SHORT FORM of the same verdict, for the composer panel's one-line mark
  // (issue #108). The full label above is an EXPLANATION — 88 characters in
  // Chinese, 179 in English — and the panel prints it beside an account name in
  // a column roughly 180 px wide. It cannot fit there by construction, so it was
  // clipped mid-sentence by `nowrap` + `overflow:hidden`, which reads as a
  // rendering bug rather than as "there is more to this". The panel gets the
  // VERDICT; the full sentence stays one hover away in the row's `title` (which
  // carries `availabilityLine`, not this) and on the pool card, which has room.
  'row.probeChannelRejectedShort': '✗ 网关拦的是提示词',
  'row.probeNotFound': '✗ 上游不认识这个模型',
  // #379：目录快照可能留着已下线的 id；11102 是上游说该模型不再接入，对所有账号一样。
  'row.probeModelNotFound': '✗ 该模型上游已下线（11102）——请换一个在用的测试模型，账号本身没问题',
  'row.probeModelTier': '账号套餐不含该模型（不是 API 密钥失效）',
  'row.probeUnavailable': '✗ 连不上上游——上游没有给出可用答复',
  'row.probeSkipped': '已跳过：桌面/导入凭据仅对诊断与写操作只读，普通聊天不受影响；如需测试或自动续期请改用插件 OAuth',
  'row.probeFailed': '✗ 测试失败',
  'row.probeFailedStatus': '✗ 测试失败（HTTP {status}）',
  'row.probeError': '无法执行测试：{message}',
  'row.cheer': '鼓励一下',

  // ---- OAuth 登录（国内扫码，国际版网页） ----
  'row.oauthTitle': '扫码添加账号',
  'row.oauthStart': '扫码登录',
  'row.oauthStarting': '正在打开…',
  // 弹窗内点击后自动在浏览器打开授权页（手势内占位窗口导航）；复制/重开按钮是
  // 打开被拦时的兜底。
  'row.oauthOpenHint': '打开登录页并完成确认——完成后账号会自动出现在这里：',
  'row.oauthOpened': '已打开，等待你完成登录…',
  'row.oauthWaiting': '正在等待登录完成…（{seconds} 秒）',
  'row.oauthExpires': '登录窗口约 {minutes} 分钟后过期。',
  'row.oauthCancel': '取消',
  'row.oauthCancelled': '已取消登录。',
  'row.oauthTimedOut': '登录超时——请重新开始。',
  'row.oauthDone': '已添加「{accountName}」。在上方选中它即可使用。',
  'row.oauthError': '登录失败：{message}',
  'row.oauthCopy': '复制链接',
  'row.oauthCopied': '已复制链接',
  'row.oauthReopen': '重新打开页面',
  'row.oauthDialogClose': '关闭',
  // 国际版登录是浏览器网页，国内版才是用 App 扫码。只拆「称呼登录方式」的三条，
  // 其余（等待、取消、完成）与方式无关，继续共用，避免两个区域在别处走偏。
  'row.oauthTitleGlobal': '网页登录添加账号',
  'row.oauthStartGlobal': '网页登录',
  // ---- 共用缓冲遮罩 ----
  'row.veilHintList': '完成后列表会立即刷新。',
  'row.oauthSyncing': '正在添加账号…',
  'row.transferTitle': '导出 / 导入账号',
  'row.transferHint': '用 JSON 文件在电脑之间迁移账号。文件里是账号凭据——请妥善保管。该格式与同类 WorkBuddy 凭据管理工具通用。',
  'row.transferExport': '导出账号',
  'row.transferExporting': '正在导出…',
  'row.transferExportPick': '选择要导出的账号（共 {total} 个）：',
  'row.transferExportConfirm': '导出 {count} 个账号',
  'row.transferExported': '已导出 {count} 个账号到 {fileName}。',
  'row.transferImport': '导入账号',
  'row.transferImporting': '正在导入…',
  'row.transferPreviewing': '正在读取文件…',
  'row.transferPreviewTotal': '文件中共 {total} 个账号——不需要的请取消勾选。导入会覆盖这里已存储的同名账号。',
  'row.transferImportConfirm': '导入 {count} 个账号',
  'row.transferImported': '已导入 {imported} 个账号；跳过 {skipped} 个（缺 token，或属于另一个区域）。',
  'row.transferEntryUnknown': '未知账号',
  'row.transferNoToken': '此记录没有 token',
  'row.transferCancel': '取消',
  'row.transferError': '传输失败：{message}',
  'row.transferNoService': '与本地插件服务通信失败（本次发送 {size} KiB）。可能是文件过大，或服务正在重启——请重试；若持续失败，请精简文件后再导入。',

  // ---- 账号池 ----
  'row.poolTitle': '账号池',
  'row.poolNoCandidate': '账号池里目前没有可用的账号。',
  // 注意：「积分耗尽」不能和按时间恢复的那几类写在一起。自从积分耗尽改用
  // 「余额读数」作为唯一证据，它**不会**自己按时间回池——要等签到或充值真的到账、
  // 且有一次余额查询读到正数。写在一起就是承诺一件池子永远不会做的事，而这正是
  // 用户"什么都用不了"时盯着的那个屏幕。
  'row.poolNoCandidateHint': '成员要么在限流冷却中、要么积分耗尽、要么凭据被拒、要么上游无响应。限流与瞬时故障会自动回池——按上游给出的恢复时间，没给时间就按 30 分钟兜底；积分耗尽则要等一次余额查询确认到账（签到或充值）后才回池。只有「凭据被拒」需要重新登录。',
  // 「所有成员都撞在同一个模型上」的池级结论（issue #64）。与上面那条刻意分开：
  // 那条说的是**账号**不行，这条说的是**账号没问题、模型才是那堵墙**。没有它，
  // 卡片上每行「模型繁忙」加起来就成了一个整体上错误的结论，用户会去找一个不存
  // 在的坏账号 —— 正是 issue #56 报告的那场搜寻。
  'row.poolModelWideBusy': '所有成员都卡在同一个模型上 —— 这是模型的问题，不是你的账号。',
  'row.poolModelWideBusyHint': '换账号解决不了：限制跟随模型，换一个账号撞的是同一堵墙。等大约 1 分钟，或把这个会话切到负载较低的模型。',
  // 「勾选的」而不是「所有」：这两个按钮只走勾选进池的成员，而表格里
  // 未勾选的行就摆在旁边 —— 「所有账号」会被读成「我登录过的每一个账号」，
  // 与禁用条件（一个都没勾就置灰）和成员区那句「只有勾选的账号参与轮换、
  // 签到与测试」都对不上。
  'row.poolCheckinAll': '签到勾选的账号',
  'row.poolCheckingIn': '签到中…',
  'row.poolTestAll': '测试勾选的账号',
  'row.poolTesting': '测试中…',
  'row.poolBusyHint': '正在逐个账号执行…',
  'row.poolTargetAuto': '自动',
  'row.poolTargetStaleShort': '目标模型已失效',
  'row.poolTargetNoneShort': '无免费模型',
  'row.poolTargetFree': '自动选中的免费模型：{model}',
  'row.poolTargetPreferred': '你指定的模型：{model}',
  'row.poolTargetCurrentPreferred': '当前：{model}（你指定）。',
  'row.poolTargetCurrentFree': '当前：{model}（启动后还没聊过，暂以免费模型代替）。',
  'row.poolTargetCurrentObserved': '当前：{model}（你聊天时用的模型）。',
  'row.poolTargetNone': '本区域暂时没有倍率为 0 的免费模型。',
  'row.poolTargetStale': '你保存的目标模型已不在目录中：{model}',
  'row.poolTargetStaleHint': '本区域的模型目录已变化，不再包含这个模型，因此测试被停用——而不是拿一个上游可能不接受的模型去跑。请改选一个目标模型，或切回自动。',
  'row.poolTargetStaleClear': '切回自动',
  'row.poolTargetStaleOption': '{model}（已下架）',
  'row.poolTargetNoneHint': '国内版的倍率要等模型目录刷新后才会出现。为了不让你在不知情的情况下花掉积分，插件不会自动改用收费模型——请先刷新模型目录，或自己指定一个目标模型。',
  'row.poolNeverTested': '未测试',
  'row.poolTestedAt': '测试于 {at}',
  'row.poolCheckedIn': '已签到',
  'row.poolNotCheckedIn': '未签到',
  'row.poolCheckinUnknown': '—',
  'row.probeAccountRestricted': '账号被上游限制使用',
  'row.poolCheckinEnterprise': '不适用（企业版）',
  'row.poolBenefitClaimable': '{title}：{count} 积分',
  'row.poolBenefitUrgent': '{title}：{count} 积分 · 剩 {days} 天',
  'row.poolBenefitDueToday': '{title}：{count} 积分 · 今天截止',
  'row.poolBenefitClaim': '领取',
  'row.poolBenefitClaiming': '领取中…',
  'row.poolBenefitClaimAria': '为该账号领取{title}（{count} 积分）',
  'row.poolLogBenefitClaimed': '{accountName} 已领取{title}：{count} 积分',
  'row.poolLogBenefitFailed': '{accountName} 领取失败：{message}',
  'row.poolBenefitHint': '去套餐与积分页领取：{url}',
  // 说「失效」而不是「过期」（issue #346）：同一条提醒现在也覆盖月度套餐的周期
  // 刷新，而月度套餐在刷新时是**续期**、不是过期。读者真正失去的东西是一样的
  // （本周期没用完的积分作废、不结转），所以一条措辞要同时盖住两种情况，「失效」
  // 是两者唯一都准确的那一半。
  'row.poolCreditSoon': '{count} 积分即将失效',
  // 悬停时点名是哪一种截止（issue #346）。分开写是因为它们是上游的两个不同事实，
  // 尽管要做的动作一样：在那个时刻之前花掉。
  'row.poolCreditSoonExpiry': '最近到期：{when}',
  'row.poolCreditSoonReset': '最近月度刷新：{when}',
  // 账号池上方的提醒（issue #263）。与 `row.poolCreditSoon` 是同一个事实，措辞
  // 也刻意保持一致，但这里**点名账号**：`status.credits` 是当前选用那个账号的
  // 账单答案，不是整池合计，一个不带主语、又放在多账号表格上方的数字会被当成总和。
  'row.creditExpirySoon': '{accountName}：{count} 积分即将失效',
  // 本插件账号相关界面里唯一打印出来的到期日期。按 5.20.22 的决定，行内只在
  // 悬停时给出；这里只为一个账号出现一次。
  'row.creditExpiryEarliest': '最早截止：{time}',
  // #352：悬停里查询「最近一笔将要过期的积分有多少、什么时候」，不限 72h；
  // 这是查询、不是警告，所以几个月后的日期也不会变成横幅。
  'row.nextExpiryHint': '最近到期：{amount} 积分 · {time}',
  // 点行内积分数字打开积分包明细。文案只描述动作、弹窗标题和每个包自己的事实；
  // 包明细来自与行内合计同一份余额读数，不另发请求。
  'row.creditDetailHint': '查看积分包明细',
  'row.creditDetailAria': '{accountName} 的积分详情',
  'row.creditDetailTriggerAria': '{accountName} 的积分详情，当前积分 {credit}',
  'row.creditDetailTitle': '积分详情',
  'row.creditDetailAccount': '账号：{accountName}',
  'row.creditDetailBalance': '当前积分',
  'row.creditDetailPackCount': '由 {count} 个积分包组成',
  'row.creditDetailPackCountOne': '由 {count} 个积分包组成',
  'row.creditDetailMonthly': '月度额度',
  'row.creditDetailOneOff': '一次性额度',
  'row.creditDetailResets': '下次刷新 {when}',
  'row.creditDetailExpires': '到期 {when}',
  'row.creditDetailUnnamedPack': '积分包',
  'row.creditDetailEmpty': '还没有可显示的积分包明细，刷新后再试。',
  'row.creditDetailClose': '关闭',
  'row.poolExcludedRateLimited': '被限流',
  'row.poolExcludedExpired': '登录已过期',
  'row.poolExcludedModelBusy': '模型繁忙',
  'row.poolExcludedOutOfCredit': '积分耗尽',
  // #376：主动安全线排除——还有积分，只是低于用户设的下限。
  'row.poolExcludedBelowFloor': '低于积分安全线',
  'row.creditCheckinTomorrow': '明日签到后重试',
  'row.creditCheckinRetry': '签到后重试',
  'row.creditAwaitReplenishment': '等待积分补充',
  'row.poolExcludedRejected': '被拒绝',
  'row.poolExcludedAccountRestricted': '账号被上游限制使用',
  'row.poolExcludedUnusable': '不可用',
  'row.poolRetryAt': '{at} 之后可再用',
  'row.poolRetryUnknown': '上游未给出何时恢复',
  // 上游给出的恢复时间的「相对说法」。总是与绝对时刻**并列**显示，而不是取代它：
  // 绝对时刻是上游的原话、始终权威，这几个键只是替读者省掉一次心算。
  'row.remainingImminent': '即将恢复',
  'row.remainingMinutes': '约 {count} 分钟后',
  'row.remainingHours': '约 {count} 小时后',
  'row.remainingDays': '约 {count} 天后',
  // 带动词的同一时长（`recoversInText`）：账号行上单独一句「约 2 小时后」只说了
  // 时长，没说那一刻会发生什么 —— 读起来既可能是「限流解除」也可能是别的。
  // 这一行整行的职责就是回答「这个账号现在能不能用」，所以动词不能省。
  'row.recoversImminent': '即将恢复',
  'row.recoversMinutes': '约 {count} 分钟后恢复',
  'row.recoversHours': '约 {count} 小时后恢复',
  'row.recoversDays': '约 {count} 天后恢复',
  // 记录有多旧、以及是谁写的。两个写入方会互相覆盖同一个账号的记录，
  // 没有这两项就无法解释用户亲眼看到的变化（测出 ok，过后变成被限流）。
  'row.poolProbeJustNow': '刚刚',
  'row.poolProbeMinutesAgo': '{count} 分钟前',
  'row.poolProbeHoursAgo': '{count} 小时前',
  'row.poolProbeDaysAgo': '{count} 天前',
  'row.poolProbeSourceTest': '测得',
  'row.poolProbeSourceLive': '聊天撞上',
  'row.poolProbeSourceUnknown': '来源未知',
  // 结论是针对**哪个模型**的（issue #61）。6004 是「账号 × 模型」维度的条件，
  // 只写「可用」会被读成账号级结论，而被拒的恰恰是用户真在用的那个模型。
  'row.poolProbeModel': '模型 {model}',
  'row.poolProbeModelUnknown': '未记录模型',
  'row.poolSettingsTitle': '高级设置',
  'row.poolSettingsHint': '修改后点保存生效；测试结果会自动写入。',
  'row.poolEnabled': '启用账号池',
  'row.poolCascadeGuard': '限流时暂停换号',
  'row.poolCascadeGuardHint': '遇到 6004 限流先暂停该模型并延长冷却，不立即换号。',
  'row.poolAutoWaitForReset': '自动等待冷却结束再重试',
  'row.poolAutoWaitForResetHint': '限流后等待服务端重置再重试，最长 5 小时，可随时取消。',
  'row.poolEnabledHint': '开启后由池内账号自动挑号与换号；关闭后固定使用所选账号。',
  'row.poolAutomationTitle': '自动任务',
  'row.poolAutomationDaily': '每日任务',
  'row.poolAutomationProtection': '登录与保护',
  'row.poolAutomationSummary': '已开启 {count} / {total} 项',
  'row.poolModeAuto': '自动挑号',
  'row.poolModeManual': '手动选号',
  'row.poolManualAccountLabel': '使用哪个账号',
  'row.poolManualAccountNone': '当前没有生效的账号',
  'row.poolTargetLabel': '当前使用模型（全池统一）',
  'row.poolTargetHint': '测试使用的模型；自动跟随当前会话模型。',
  'row.poolTargetAutoOption': '自动 —— 跟随我聊天的模型',
  // #376：积分安全线——账号被花到见底前主动避开，避免上游给用户发短信。
  'row.poolCreditFloorLabel': '积分安全线',
  'row.poolCreditFloorHint': '余额低于此值的账号会被跳过；0 为关闭。',
  'row.poolExpiringWindowLabel': '临期窗口（天）',
  'row.poolExpiringWindowHint': '多少天内到期或即将重置的积分算临期并优先使用；0 为关闭。',
  'row.poolProbeSizeLabel': '测试请求体积',
  'row.poolProbeSizeHint': '发送的测试文本越长越接近真实请求，也会消耗更多积分。',
  'row.poolProbeSizeDefault': '默认（2.5 万）',
  'row.poolProbeSizeOption': '{tokens} 万 token',
  'row.poolSaved': '保存',
  'row.poolSaving': '保存中…',
  'row.poolSaveFailed': '保存失败：{message}',
  'row.poolSavedStaleRefresh': '已保存，但面板未能重新读取。设置已写入；下次刷新后会显示。',
  'row.poolDiscard': '放弃修改',
  'row.poolDirty': '● 有未保存的修改',
  // 自动签到（issue #191）。默认关，且标题写的是「它会做什么」而不是功能名。
  'row.poolAutoCheckin': '每天自动签到',
  'row.poolAutoCheckinHint': '每天为池内账号签到一次，已签到的不重复领取。',
  // 与相邻的开关同级，所以文案直接说它做什么，而不是它和签到的关系：它对池内
  // 全部账号生效（个人与企业都算），且在奖励都已结算的日子照样运行。续期余量是
  // 「5 天」或「寿命的四分之一」取更早者，这里只写天数，因为比例只对非 28 天
  // 寿命的 token 才有区别。
  //
  // 用词与另外三个开关对齐：动词都带「自动」，动作叫「刷新」（与英文 Refresh 和
  // 仓库既有的 refresh 译法一致；「续期」在本仓库专指月度套餐重新计时）。
  // 「登录」而不是「凭据」：卡片其他地方（「登录有效期至」「它保留自己的登录
  // 状态」）就是这么称呼这件事的，用户更能直接想到过期会发生什么。
  'row.poolRefreshCredentials': '自动刷新即将过期的登录',
  'row.poolRefreshCredentialsHint': '可续期登录临近到期会提前刷新，桌面端与导入凭据只读。',
  // 成长中心（issue #286）：两个开关均默认关闭，两个区都可用。
  'row.poolGrowthRedeem': '自动兑换成长奖励',
  'row.poolGrowthRedeemHint': '每天兑换可领取的连签奖励，已锁定的档位会跳过。',
  'row.poolGrowthArmed': '已开启——即将首次运行，进度会显示在这里。',
  'row.poolGrowthRedeemToday': '已兑换 {done} / {total}',
  'row.poolGrowthRedeemDone': '已兑换 全部 {total}',
  'row.poolGrowthActivity': '自动点亮「今日活跃」',
  'row.poolGrowthActivityHint': '每天发一条简短对话点亮今日活跃，会消耗少量积分。',
  'row.poolGrowthActivityToday': '已点亮 {done} / {total}',
  'row.poolGrowthActivityDone': '已点亮 全部 {total}',
  'row.poolGrowthRedeemed': '已兑换',
  'row.poolGrowthActive': '已点亮',
  // 手动「立即执行」按钮与日志（issue #286）。
  'row.poolGrowthRedeemRun': '兑换勾选的账号',
  'row.poolGrowthRedeemRunning': '兑换中…',
  'row.poolGrowthRedeemRunHint': '立即为勾选的每个账号兑换可领的连签档位，不受自动开关影响。',
  'row.poolGrowthActivityRun': '点亮勾选的账号',
  'row.poolGrowthActivityRunning': '点亮中…',
  'row.poolGrowthActivityRunHint': '立即为勾选的账号点亮「今日活跃」，每个账号发一条简短对话，消耗少量积分。',
  'row.poolLogGrowthRedeemStart': '正在为 {count} 个账号兑换成长档位…',
  'row.poolLogGrowthActivityStart': '正在为 {count} 个账号点亮「今日活跃」…',
  'row.poolLogGrowthRedeemDone': '{accountName}：已兑换{credit}',
  'row.poolLogGrowthActivityDone': '{accountName}：今日已活跃',
  'row.poolLogGrowthAlready': '{accountName}：今日已处理，跳过',
  'row.poolLogGrowthSkipped': '{accountName}：无可处理项，跳过',
  'row.poolLogGrowthFailed': '{accountName}：失败 — {message}',
  'row.poolLogGrowthRedeemBatchDone': '成长档位兑换完成',
  'row.poolLogGrowthActivityBatchDone': '今日活跃点亮完成',
  // 猫猫旅行（issue #463）——仅国内版、默认关闭。
  'row.poolGrowthTravel': '自动猫猫旅行',
  'row.poolGrowthTravelHint': '每 30 分钟检查旅行，回程领奖后有名额才派出。仅国内版。',
  'row.poolTravelRun': '派猫旅行',
  'row.poolTravelRunning': '处理中…',
  'row.poolTravelRunHint': '立即检查并推进勾选的国内版账号的猫猫旅行（回程领奖或待命派出），不受自动开关影响。',
  'row.poolLogTravelStart': '正在检查 {count} 个账号的猫猫旅行…',
  'row.poolLogTravelBatchDone': '猫猫旅行检查完成',
  'row.poolLogTravelDeparted': '{accountName}：已派出猫猫去{location}，预计{eta}归来',
  'row.poolLogTravelClaimed': '{accountName}：已领取旅行奖励 +{credit} 积分',
  'row.poolLogTravelClaimedAndDeparted': '{accountName}：已领取旅行奖励 +{credit} 积分，并派出猫猫去{location}，预计{eta}归来',
  'row.poolLogTravelClaimedNote': '{accountName}：已领取旅行奖励 +{credit} 积分（{message}）',
  'row.poolLogTravelTraveling': '{accountName}：猫猫正在{location}旅行，预计{eta}归来',
  'row.poolLogTravelNoBuddy': '{accountName}：尚未领养 Buddy，跳过（请先在官方成长中心领养）',
  'row.poolLogTravelDailyLimit': '{accountName}：今日旅行名额已用完，跳过',
  'row.poolLogTravelFailed': '{accountName}：失败 — {message}',
  'row.poolTravelEtaMinutes': '约 {minutes} 分钟后',
  'row.poolTravelEtaUnknown': '不久后',
  'row.poolTravelUnknownPlace': '未知地点',
  'row.poolAutoCheckinToday': '今日已签 {done}/{total}',
  'row.poolAutoCheckinDone': '今日已签 {total} 个',
  'row.poolAutoCheckinPending': '待重试 {count} 个',
  'row.poolAutoCheckinFailed': '上次尝试失败：{message}',
  'row.poolManualUnlock': '关闭自动轮换',
  'row.poolLogTitle': '操作记录',
  'row.poolLogCount': '{count} 条',
  'row.poolLogClear': '清空',
  'row.poolLogEmpty': '暂无记录。',
  'row.poolLogCheckinStart': '开始签到 {count} 个账号（逐个执行）',
  'row.poolLogCheckinClaimed': '{accountName}：签到成功 +{credit}',
  'row.poolLogCheckinAlready': '{accountName}：今日已签到，跳过',
  'row.poolLogCheckinSkipped': '{accountName}：企业账号无每日签到',
  'row.poolLogCheckinFailed': '{accountName}：签到失败 —— {message}',
  'row.poolLogCheckinDone': '签到完成',
  'row.poolLogBatchFailed': '批量操作失败 —— 没有执行：{message}',
  'row.poolLogTestStart': '开始测试 {count} 个账号 × {model}',
  'row.poolLogTestRow': '{accountName}：{outcome}',
  'row.poolLogTestDone': '测试完成，已重新计算候选账号',
  'row.poolLogTestRowMalformed': '{accountName}：Host 未返回该账号的结果',
  'row.poolRegionNote': '国内版与国际版是完全独立的两个账号池：账号、开关、间隔、目标模型互不影响。',
  'row.poolMembersTitle': '本池包含的账号',
  'row.poolMembersHint': '勾选的账号参与轮换与批量操作。',
  'row.poolSelectAll': '全选',
  'row.poolSelectNone': '全不选',
  'row.poolSelectedCount': '已选 {count} / {total}',
  // 排序规则说明。顺序必须与 rankPool 的比较器完全一致（见 src/account-pool.ts）。
  'row.poolOrderRulesTitle': '本池如何挑选账号',
  'row.poolOrderRulesIntro': '池子总是先挑「现在确实能扣费的」账号。下面这些规则按顺序逐条比较，第一条分出胜负就停止，后面的只在平局时才看。',
  // 「直到冷却结束」只对真有冷却的那几类成立。积分耗尽已经没有冷却了，所以
  // 单独说它，不塞进那个会让人以为"到点自动回池"的分句里。
  'row.poolOrderRuleUsable': '1. 现在能扣费吗？被限流、凭证被拒或调用失败的账号会被挪到后面，直到冷却结束；积分耗尽的账号则要等一次余额查询确认到账后才回池。这一条优先级最高，压过下面的手动顺序。',
  'row.poolOrderRuleExpiring': '2. 有临期窗口内会过期的积分吗？有就排前面。这一条同样压过手动顺序，原因见下方说明。',
  'row.poolOrderRuleManual': '3. 你排的手动顺序。就是用 ↑ / ↓ 设定的位置。没有手动排过的账号，会排在所有已排序账号之后。',
  'row.poolOrderRuleNearestExpiry': '4. 谁先过期？两个都有临期积分时，先到期的排前面。',
  'row.poolOrderRuleExpiringAmount': '5. 过期多少？同样是两个都有临期积分时，临期数额大的排前面。没有临期积分时，这一步等同于比较总积分。',
  'row.poolOrderRuleTotal': '6. 总积分。积分多的排前面，接近耗尽的号先留着备用。',
  'row.poolOrderRuleFreshness': '7. 登录凭证新旧。凭证签发更晚的赢下平局。',
  'row.poolOrderRuleId': '8. 账号 id。最终兜底，保证同样的池子每次排出来的顺序都一样。',
  'row.poolOrderWhy': '为什么临期积分压过手动顺序：临期积分是马上要过期的钱，而手动顺序可能已经过时、也可能是手滑拖错了。如果让手动顺序赢，一次误拖就足以让积分白白过期。所以有临期窗口内到期积分的账号，永远排在没有的账号前面 —— 哪怕你把它拖到了最后一位。',
  'row.poolOrderBadgeNote': '徽标显示的是你「保存」的位置，不是此刻的实际排序。一个账号可能写着「第 2 位」却因为被限流而暂时不被选中 —— 那个数字代表你的偏好，池子会跳过当下无法扣费的账号。',
  'row.poolOrderRulesToggle': '查看完整排序规则',
  'row.poolNoneSelected': '还没有勾选任何账号。',
  'row.poolNoneSelectedHint': '勾选至少一个账号，才能签到与测试。',
  'row.poolGhostMembers': '有 {count} 个已选入本池的账号在本机已不再登录，因此不计入、也不会被使用：{names}。不需要的可在下方逐个移除。',
  'row.poolGhostRemove': '把 {account} 移出本池',
  'row.poolGhostRemoveNamed': '把 {account} 移出本池。该账号在本机已不再登录。',
  'row.poolGhostRemoveUnnamed': '把 {account} 移出本池。这个账号从未记录过名字，显示的是它 id 的开头几位。',
  'row.poolSelectAria': '把 {accountName} 加入本区域的账号池',
  'row.poolCurrentBadge': '当前使用',
  'row.poolCurrentHeader': '当前使用：{account}',
  'row.poolNotMember': '未入池',
  'row.poolNotMemberHint': '不在池里：不参与轮换，也不进批量签到与测试。',
  // 账号行里的凭证有效期区块：这份登录还能用多久，上一次续期是哪天。
  'row.poolValidityLeft': '还剩 {days} 天',
  'row.poolValidityDueToday': '今天到期',
  'row.poolValidityExpired': '登录已过期',
  'row.poolValidityRenewed': '续期于 {date}',
  'row.poolValidityRenewedUnknown': '续期日期未知',
  'row.poolOwnerPlugin': '插件',
  'row.poolOwnerDesktop': '桌面端',
  'row.poolOwnerImport': '导入',
  'row.poolOwnerUnknown': '未知',
  'row.poolOwnerPluginHint': '插件持有，自动续期',
  'row.poolOwnerDesktopHint': 'WorkBuddy 桌面端持有，只读，不续期',
  'row.poolOwnerImportHint': '用户导入，只读，不续期',
  'row.poolOwnerUnknownHint': '未知，自动续期，成功后转为插件',
  'row.poolServingOutside': '「{account}」正在使用，但不在这个池里：轮换不会挑它，批量签到与测试也不会动它。',
  'row.poolUnsavedMembers': '勾选已改动 —— 保存后生效',
  // 手动优先级排序：排序徽标与 ↑/↓ 移动按钮。徽标不可点（只描述当前顺序），箭头负责调整。
  'row.poolRankLabel': '第 {rank} 位',
  'row.poolRankManualTitle': '你在本池中手动把该账号排在第 {rank} 位。',
  'row.poolRankAuto': '自动排序',
  'row.poolRankAutoTitle': '自动排序：池会先花临期积分，再按余额多寡选号。想自己指定顺序，把上面的开关切到「手动排序」。',
  'row.poolSortModeTitle': '选号顺序',
  'row.poolSortAuto': '自动排序',
  'row.poolSortAutoTitle': '交给积分规则：先花临期积分，再按余额多寡选号。切到这里会清空手动顺序，勾选的账号不受影响。',
  'row.poolSortManual': '手动排序',
  'row.poolSortManualTitle': '按你排的顺序选号（顶部优先）。切到这里会保留当前屏幕上的顺序，之后用 ↑/↓ 调整。',
  'row.poolMoveUpTitle': '在本池顺序中上移该账号',
  'row.poolMoveDownTitle': '在本池顺序中下移该账号',
  'row.poolMoveUpAria': '在本池顺序中上移 {accountName}',
  'row.poolMoveDownAria': '在本池顺序中下移 {accountName}',
  // 行级操作：测试单个账号 / 删除单个账号。
  'row.poolRowTest': '测试',
  'row.poolRowRemove': '删除',
  'row.poolRowRemoveHint': '把这个账号从列表中移除。桌面 App 不会被退出登录——它保留自己的登录状态。移除只是暂时隐藏，点「重新检测账号」即可找回。',
  'row.poolRowRemoveAria': '删除 {accountName} 的已存凭据',
  'row.poolRowRemoved': '{accountName}：已从列表中隐藏。点「重新检测账号」会重新加入，桌面 App 的登录不受影响。',
  'row.poolRowRemovedStaleRefresh': '{accountName} 已删除，但账号列表刷新失败。本页会继续隐藏这一行；下次刷新成功后，再与 Host 同步。',
  'row.poolRowRemoving': '正在删除账号…',
  'row.poolRowRemoveDesktopOnly': '{accountName}：已从列表中隐藏——这个账号来自桌面 App 自己的登录，该登录未被改动。点「重新检测账号」会重新加入。',
  // 设备头档位与逐账号齿轮。中文这几句的要点与英文一致：**「真实值」= 所有账号
  // 共用这台机器真实的设备**，所以齿轮关掉——一台真机不可能有两个 id。只写"不可
  // 编辑"而不写原因，用户会当成控件坏了。
  'row.deviceModeTitle': '设备头',
  'row.deviceModeVirtual': '虚拟值',
  'row.deviceModeReal': '真实值',
  'row.deviceModeHintVirtual': '每个账号使用一台按本机盐派生的虚拟设备。点某行右侧的齿轮可以手工指定它的值。',
  'row.deviceModeHintReal': '所有账号共用这台机器真实的设备，由本机安装的 WorkBuddy 桌面端 SDK 签发。齿轮已关闭——一台真机不能有两个不同的 id。SDK 不可用时一个设备头都不发（见「SDK」分区）。',
  'row.deviceModeRealUnsupported': '本平台用不了：桌面端 SDK 在这里取不到设备 token——macOS 上它会阻塞在 dispatch 主队列，而后台进程永不排空那个队列。切过去也只会降级回虚拟值，所以这一档已禁用。当前读数见「SDK」分区。',
  'row.deviceGearHint': '编辑这个账号的设备标识（X-Machine-ID / X-Session-ID）',
  'row.deviceGearBlockedHint': '只在「虚拟值」档下可用',
  'row.deviceGearAria': '编辑 {accountName} 的设备参数',
  'row.deviceModeRealBlockedTitle': '请先切回「虚拟值」',
  'row.deviceModeRealBlocked': '「真实值」档下所有账号共用这台机器的真实设备，没有"这个账号"的参数可改。把设备头切回「虚拟值」后再点齿轮。',
  'row.deviceDialogTitle': '设备参数 · {accountName}',
  'row.deviceDialogIntro': '这两个值就是该账号发给上游的 X-Machine-ID / X-Session-ID。留空表示继续按本机盐自动派生，字段下方会显示真正会发出去的那个值。',
  'row.deviceMachineLabel': '机器 ID（X-Machine-ID）',
  'row.deviceSessionLabel': '会话 ID（X-Session-ID）',
  'row.deviceFieldPlaceholder': '留空 = 自动派生',
  'row.deviceDerivedNow': '当前派生值：',
  'row.deviceDerivedUnavailable': '没有可显示的派生值——本机还没有设备盐，因此不会发送 X-Machine-ID / X-Session-ID。',
  'row.deviceDerivedNoUid': '这个账号没有 uid，算不出派生值，因此不会发送 X-Machine-ID / X-Session-ID。',
  'row.deviceRandom': '一键随机',
  'row.deviceRandomHint': '一次给两项各填一个 36 位随机 id',
  'row.deviceDialogP3': '真实设备 Token',
  'row.deviceDialogP3Hint': '由本机安装的桌面端 Turing Shield SDK 签发。「真实值」档下所有账号用它；它不在这里编辑——见「SDK」分区。',
  'row.deviceDialogCancel': '取消',
  'row.deviceDialogSave': '保存',
  'row.deviceDialogSaving': '保存中…',
  'row.deviceInvalid': '需要 36 个十六进制字符（0-9a-f）',
  'row.panelSdk': 'SDK',
  'sdk.hint': '这台机器通过本机安装的桌面端 SDK 签发的真实设备 token。「真实值」档下所有账号都发这一个值；「虚拟值」档不发送它（仍会后台预热，所以这一页随时能看到当前值）。',
  'sdk.loading': '正在询问 SDK…',
  'sdk.unavailable': '这个 Host 版本没有 SDK 路由——这里拿不到真实设备参数。「虚拟值」档不受影响。',
  'sdk.state': '连接状态',
  'sdk.statusReady': '正常',
  'sdk.statusStale': '能连上，但最近一次取数失败——仍在使用上一枚 token',
  'sdk.statusNoToken': 'SDK 已加载，还没取到 token——点「重新获取」',
  'sdk.statusMissing': '未在本机找到已安装的 WorkBuddy 桌面端 SDK',
  'sdk.statusUnsupported': 'SDK 拒绝了这个平台',
  'sdk.statusError': 'SDK 加载失败',
  'sdk.statusDisabled': '已在设置里关闭',
  'sdk.masterLabel': '启用真实设备 SDK',
  'sdk.masterHint': '开启时：查找本机安装的桌面端 SDK、在后台子进程里取设备 token，并每 10 分钟换新一次。关闭时这些事一件都不做——不查找、不起子进程、不预热——「真实值」档因此没有 token 可发。「虚拟值」档不受影响（它的 id 由本机盐派生），只想用虚拟设备的话关掉是安全的。开关即时生效：打开后立刻开始取，关掉即停掉定时器，都不用重载插件。',
  'sdk.bundle': 'SDK',
  'sdk.runtime': '运行时',
  'sdk.fetched': '最近取到',
  'sdk.tier': '当前档位',
  'sdk.tierReal': '真实值——账号发的就是它',
  'sdk.tierVirtual': '虚拟值——这枚 token 不发出去',
  'sdk.valueLabel': 'X-Device-Token',
  'sdk.noValue': '还没有可用的 token',
  'sdk.length': '{count} 字符',
  'sdk.reveal': '显示',
  'sdk.hide': '隐藏',
  'sdk.copy': '复制',
  'sdk.copied': '已复制',
  'sdk.refresh': '重新获取',
  'sdk.refreshing': '获取中…',
  'sdk.never': '从未',
  'sdk.unknown': '未知',
  'sdk.ageJustNow': '刚刚',
  'sdk.ageMinutes': '{count} 分钟前',
  'sdk.ageHours': '{count} 小时 {rest} 分前',
  // 设置项（作者意见 #1 / #2）。目录这一条的每一项都要回答「留空会怎样」——
  // 一个空输入框最容易被读成「必须填」。
  'sdk.dirLabel': 'SDK 目录',
  'sdk.dirPlaceholder': '留空 = 自动查找本机安装的桌面端',
  'sdk.dirSave': '保存',
  'sdk.dirSaving': '保存中…',
  'sdk.dirSaved': '已保存。',
  'sdk.dirClear': '清除',
  'sdk.dirHint': '填的是桌面端里 native/turing-sdk 那一层目录，不是 WorkBuddy.exe 所在目录。保存后会立刻重新检测；填错时上面的状态会变成「未找到」并带上这个路径，不会静默回退到自动查找。环境变量 WORKBUDDY_TURING_SDK_DIR 优先级更高。',
  'sdk.fallbackLabel': '取不到真实设备时退回虚拟值',
  'sdk.fallbackHint': '开启时：SDK 不可用（没装桌面端、目录填错、token 取不到）就改发按本机盐派生的虚拟设备对，档位显示也会跟着变成「虚拟值」——不静默冒充。关闭时：一个设备头都不发，那是「真实值」档原本的行为。',
  // 生图工具是本插件里唯一「由模型自己决定花钱」的能力（宿主没有逐次确认的
  // 机制），所以默认关闭，文案也必须把单价说出来，而不是只给它一个名字。
  // 单价按区/目录分：国际区约 0.03、国内旧目录约 5.71 积分/张（2026-10-25
  // 实测；目录里没有价格，只有结算时的 usage.credit）；issue #579 的国内
  // miora 新目录按模型计价，工具本身回报的始终是实扣值。
  'row.modelToolsHint': '这三项决定模型在这个 tab 上能「做」什么：能跑哪些命令，以及能不能花积分生图、生视频。点一下即生效。',
  'row.webSearchLabel': '让 DSH 网页搜索走 WorkBuddy',
  'row.webSearchHint': '给 DSH 的 web_search 注册一个用本插件登录态的搜索提供方（默认约 1 秒的结构化摘要；综述模式在插件配置里开）。开启时会同时把宿主的网页搜索提供方自动切到它，关闭时自动恢复。默认关闭。',
  'row.webSearchTakeoverFailed': 'WorkBuddy 搜索已开启，但 DSH 仍在使用原来的搜索提供方。请打开 DSH 的网页搜索设置，手动选择 WorkBuddy 提供方。',
  'row.channelRejectHint': '单独一项，因为这里是唯一「每触发一次就真花一次请求」的开关。开启前请读完它的说明。',
  'row.sidebarPanelLead': '卡片本身出现在哪。这一项只管导航，不改任何请求、不花任何额度。',
  'row.upstreamHint': '这一组改的是网关看到什么，不是由哪个 provider 提供服务。四项都在插件挂载时采样，改完需重载插件或重启 DSH。',
  'row.usageIdentityLabel': '让用量页把调用记成官方客户端的样子',
  'row.usageIdentityHint': '补上 X-IDE-* 头（「使用端」那一列就不会空白），并把会话 id 改成 32 位十六进制 UUIDv7。只影响显示：User-Agent 与请求正文永不变。默认关闭——证据来自报告者，本插件未在真机复现。',
  'row.keepPromptLastLabel': '记录你真正输入的话，而不是注入的上下文',
  'row.keepPromptLastHint': '把宿主注入的运行上下文挪到真实提问前面，用量页就不会再把「Time sampled…」当成你的提问。消息条数与文本都不变。默认关闭——它会改变上游会数到的消息顺序。',
  'row.sessionTitleLabel': '会话标题请求改用轻量模型',
  'row.sessionTitleHint': '宿主每个新会话都会发一次标题请求，并按主模型费率计费；开启后这一次改投隐藏的轻量模型。请求无论开不开都会发出。默认关闭。',
  'row.sessionTitleModel': '目标模型：',
  'row.extraPrefixesCount': '生效的自定义注入前缀：',
  // 渠道门自动续发。这段文案要同时说清三件事：它只对哪一种失败起作用、它会花掉
  // 真实请求、上限数的是**连续**次数——因为开关默认关闭，而用户了解这些的唯一
  // 其他途径就是配置文件。
  'row.channelRejectContinueLabel': '被网关渠道校验拦截后，自动再发一次「继续」',
  'row.channelRejectContinueHint': '最后兜底，不是 11128 的修复。上游用 400 + code 11128（「被网关的渠道校验拦截」）拒绝时，这一轮就直接失败了：插件不会在原地重试，也不会换号——网关匹配的是消息内容，每个账号发出去都一样。固定 system 指纹每一轮逐字节相同，重发只会再付一次同一个 400；5.13.1 起由 `prepareChatBody` 按句改词处理。只有被拒内容刚好随轮次变化的窄情况才可能靠新回合碰过去。它会把下面这句作为新回合发出，每次真实消耗一次请求；默认只发 1 次、默认关闭；连续计数，成功一轮或你自己发一条消息即清零。子代理会话一律不碰，改完立即生效，不必重载插件。',
  'row.channelRejectContinueLimit': '连续发送上限：',
  'row.channelRejectContinueText': '发送的文本：',
  'row.dropAllThinkingLead': '思考剥离 —— 网关拒收我们发出去的内容时。',
  'row.dropAllThinkingLabel': '把历史思考从请求里剥掉（针对 11128）',
  'row.dropAllThinkingHint': '「被网关的渠道校验拦截」（400 + code 11128）的最后兜底，不是修复。网关会扫描每一份请求的文本，而本插件会把模型过去的思考作为 reasoning_content 发出去（thinking 块带 signature 时就会），所以历史思考也是被扫的内容之一。开启后请求里的 thinking 块会被全部移除——你的消息、工具调用和回答不受影响，但模型看不到自己之前的思考，而这个代价是真的（那是它的工作记忆，不是装饰）。默认关闭。适用情形：这次 11128 报出的那几个开头，能与该会话里的 reasoning 文本逐字对上——#213 里被证实的就是这种情况。改完下一轮生效，不必重载插件。',
  'row.cliBridgeLabel': '允许调用本机 CodeBuddy CLI 干活',
  'row.cliBridgeHint': '开启后多出 codebuddy_ask 工具与 /codebuddy 指令；每次调用花 CodeBuddy 配额。injectResult 只影响 /codebuddy：其结果回注会话，会话空闲时多花一次 DSH 回合；工具调用不读它。限流：每会话每小时 6 回合、每进程每小时 20 回合、同时只跑一个回合。默认关闭。',
  'row.cnBaseLabel': 'CN 网关主机',
  'row.cnBaseHint': '留空即用 copilot.tencent.com。只有当你的网络按 TLS SNI 重置这个域名时才需要填（连接在毫秒级就失败，而同一台机器上的 WorkBuddy 桌面端正常——客户端自己会退回 wb.tencentbuddy.com）。可填 copilot.tencent.com、tencentbuddy.com、workbuddy.cn、codebuddy.cn 任一域名下的子域，且必须是 https。聊天、计费、模型目录、签到都会跟着走；账号与区域不会变。',
  'row.cnBasePlaceholder': 'https://wb.tencentbuddy.com',
  'row.cnBaseInvalidMalformed': '这不是一个完整 URL。请带上 https:// 与主机名，例如 https://wb.tencentbuddy.com',
  'row.cnBaseInvalidInsecure': '只接受 https——明文主机会把你的 token 裸发出去。',
  'row.cnBaseInvalidHost': '这个主机不在 CN 品牌里。请用 copilot.tencent.com、tencentbuddy.com、workbuddy.cn、codebuddy.cn 下的子域。',
  'row.cnBaseSaved': 'CN 网关已保存，新请求即刻使用它；Origin/Referer 仍然自称 CN 网页端。',
  'row.cnBaseCleared': '已回到内置 CN 网关。',
  'row.diagCnBase': 'CN 网关',
  'row.diagCnBaseDefault': '内置（copilot.tencent.com）',
  // 卡片的刷新频率。五档固定值而不是自由输入：这个间隔决定插件的上游请求量。
  'row.pollIntervalLead': '刷新频率',
  'row.pollIntervalLabel': '刷新账号表',
  'row.pollIntervalHint': '卡片多久重读一次积分与签到状态。每次刷新要为池内每个账号各读一次积分和一次签到状态，所以这一项决定插件的上游请求量。输入框的账号面板跟随同一个值，两处不会对同一个账号给出不同说法。下一次轮询即生效，不用保存。',
  'row.pollIntervalAria': '账号表的刷新频率',
  'row.pollInterval1m': '每 1 分钟',
  'row.pollInterval5m': '每 5 分钟（默认）',
  'row.pollInterval10m': '每 10 分钟',
  'row.pollInterval30m': '每 30 分钟',
  'row.pollInterval60m': '每 60 分钟',
  'row.sidebarPanelLabel': '在侧边栏显示 WorkBuddy',
  'row.sidebarPanelHint': '在 DSH 侧边栏加一个 WorkBuddy 行，点开就是这张卡片的整页版。默认关闭：这一行占的是所有插件共用的全局侧边栏座位，而「插件」页本来就能看到同样的内容。点一下即生效，不用保存；页面开着时关掉它，会直接回到对话。',
  // 本地 CLI 路由的三个快调旋钮：跑哪个模型、哪个推理档位、按什么顺序
  // 遍历凭据区域。模型列表不写死——是卡片已为当前页签同步到的目录，
  // 跟随上游；已选值即使目录里没有也会原样列出，不让它无声消失。
  'row.cliBridgeModelLabel': 'CLI 模型',
  'row.cliBridgeModelDefault': 'CLI 默认',
  'row.cliBridgeModelAria': '本地 CodeBuddy CLI 运行所用的模型',
  'row.cliBridgeModelHint': '写入 cliBridge.model，CLI 以 --model 接收；"CLI 默认"表示沿用 CLI 自身默认。列表来自当前页签同步到的目录。',
  'row.cliBridgeEffortLabel': 'CLI 档位',
  'row.cliBridgeEffortDefault': 'CLI 默认',
  'row.cliBridgeEffortAria': '本地 CodeBuddy CLI 的推理档位',
  'row.cliBridgeEffortHint': '写入 cliBridge.effort，CLI 以 --effort 接收；"CLI 默认"表示沿用 CLI 自身默认。所选模型列出支持档位时只给出这些档位。',
  'row.cliBridgeRegionOrderLabel': '区域顺序',
  'row.cliBridgeRegionOrderAria': '本地 CodeBuddy CLI 遍历凭据区域的顺序',
  'row.cliBridgeRegionOrderHint': '写入 cliBridge.regionOrder：CLI 按此顺序尝试 WorkBuddy 凭据，直到登录成功；实际使用的区域在工具输出里以 credential_region 报告。自下次调用起生效。',
  'row.cliBridgeRegionOrderCnFirst': '国内优先',
  'row.cliBridgeRegionOrderGlobalFirst': '国际优先',
  'row.cliBridgeRegionOrderCnOnly': '仅国内',
  'row.cliBridgeRegionOrderGlobalOnly': '仅国际',
  'row.cliBridgePickersHint': '三个选择都写入全局 cliBridge 块；模型/档位的"CLI 默认"是显式的空值而非未设置，届时 CLI 使用自己的默认；区域选择写入 cliBridge.regionOrder。',
  'row.imageToolLabel': '允许模型自主生图',
  'row.imageToolHint': '开启后模型可以自己调用 workbuddy_draw_image 画图——国际区约 0.03 积分/张，国内旧目录约 5.71、miora 新目录按模型计价并以返回的实扣为准，没有逐次确认。在这里勾选只授权当前这一区的账号。两区都关着时该工具根本不会注册。',
  'row.videoToolLabel': '允许模型自主生视频',
  'row.videoToolHint': '开启后模型可以自己调用 workbuddy_draw_video 生成短视频——视频是异步任务（提交、轮询到完成、再下载到本地），要几十秒到几分钟，没有逐次确认。在这里勾选只授权当前这一区的账号。两区都关着时该工具根本不会注册。',
  'row.videoModelLabel': '按模式指定视频模型',
  'row.videoModelHint': '文生视频与图生视频各钉一个，选项只来自当前这一区自己的目录——模型 id 不跨区。调用时不填 model 就用这里钉的；什么都没钉就用该组第一个模型。钉住的模型如果目录里已经没有了，会安静地回落到第一个，而不是让这次生成失败。',
  'row.videoModelDefault': '默认（组内第一个）',
  'row.imageModelLabel': '生图模型（水印）',
  'row.imageModelHint': '国内区生图模型来自动态的 miora 能力目录（issue #579），其中包含 hy-image-3.5 等自带无水印及各自尺寸限制的模型；这里列出的是目录当前下发的选项。留在「默认」使用目录默认模型及其声明能力；旧接口的 hunyuan-image-v3.0 仅在回退到旧目录时出现。',
  'row.imageModelDefault': '默认（目录默认模型）',
  'row.imageModelWatermarkFree': 'Hunyuan Image v3.0（无水印——约 11.1 积分/张，尺寸上限更小）',
  // 媒体模型清单。它回答的是「这一区到底能画什么」，唯一可信来源是该区账号
  // 自己的产品配置：目录里既没有价格也没有能力标志。其中「图像」那一半仍是
  // 列表（目录里每个图像 tag 组今天只有一个模型）；「视频」那一半可以在上面的选择器
  // 里钉住，因为国内区现在每个视频 tag 组有两个模型。「选模型」是两处的共同做法：
  // 国内区文生图还多一条目录之外的 v3.0（无水印但更贵，issue #241），视频则每组两条。
  'row.mediaModelsLabel': '本区可用的图像模型',
  'row.mediaModelsHint': '读自当前账号的产品配置。生图工具就按这里挑模型：不填图片走「文生图」那一组，填了图片走「图生图」那一组。「图像」那几行是只读的（想换就在调用工具时指定模型）；「视频」模型可以在上面的选择器里钉住。',
  'row.mediaModelsEmpty': '这一区的产品配置里没有图像或视频模型。',
  'row.mediaModelsError': '读取媒体模型清单失败：{message}',
  'row.mediaModelsRefresh': '重新读取',
  'row.mediaModelsRefreshing': '正在读取…',
  'row.mediaTagTextToImage': '文生图',
  'row.mediaTagImageToImage': '图生图',
  'row.mediaTagTextToVideo': '文生视频',
  'row.mediaTagImageToVideo': '图生视频',
  'row.showCreditsCn': '在输入框工具栏显示积分读数',
  'row.showCreditsGlobal': '在输入框工具栏显示积分读数',
  'row.showCreditsCnHint': '在对话输入框工具栏显示国内版（WB CN）剩余积分，仅当本会话使用 WB CN 模型时出现。点击可看各账号余额并一键测试勾选的账号（测试会真实消耗积分）。读数每 5 分钟自动刷新；各账号明细在面板打开时每 60 秒刷新。',
  // 积分显示在哪个位置（issue #62）。输入框工具栏是**共享**的 list 插槽，
  // 别的插件也注册在那里时本插件读数会消失（报告者遇到的就是这个），
  // 所以位置做成可选项。
  'row.creditPositionLabel': '显示位置',
  'row.compactComposer': '原版输入框',
  'row.compactComposerHint': '隐藏本区域的 WorkBuddy 积分胶囊、模型菜单「会话账号」行和模型标签徽标。模型路由、账号池、侧边栏与回复页脚积分不受影响。',
  'row.compactComposerHintInline': '隐藏积分胶囊、会话账号行与模型徽标；模型路由和回复页脚积分保持不变。',
  'row.autoPaidFallback': '免费限流后切换付费线路',
  'row.autoPaidFallbackHint': '免费模型在尚未输出内容时返回 6004，使用同一账号在官方 ModelRateLimitCap 配对付费线路上重试一次。默认关闭；重试可能消耗积分。',
  'row.autoPaidFallbackHintInline': '免费模型 6004 后按官方配对重试一次付费线路；可能消耗积分。',
  'row.creditPositionComposer': '输入框工具栏',
  'row.creditPositionStats': '输入框下方',
  'row.creditPositionAria': '{region} 的积分显示位置',
  // 位置选择器的从属说明，**始终可见**：它解释的是「为什么这里还有个下拉框」，
  // 而不是复述选项名称 —— 复述类说明只该在该行灰掉时出现，见
  // creditPositionDisabledHint。两段文字都刻意短：它们是主开关标题下的
  // 第二、三级文字，再长就会把主开关本身挤成次要信息。
  'row.creditPositionHintInline': '读数显示在哪里。「输入框工具栏」是默认位置，与模型选择同一行。',
  'row.creditPositionDisabledHint': '主开关关闭时不可调整：先勾选上方「在输入框工具栏显示积分读数」。',
  // 这一行讲「读数是什么」；下面 creditPositionHintInline 讲「选位置是什么意思」。
  // 一个控件一句说明。
  'row.showCreditsHintInline': '当前为本 tab 服务的那个账号的余额。点一下能看各账号明细，另外每 5 分钟自动刷新一次。',
  // 「新模型」段（opt-IN，默认关闭）。措辞必须带住那个让「新」站得住的前提：
  // 它是「本机首次见到」，不是「上游新上架」。全新安装时每个 id 都是首见，
  // 所以这个开关默认关着，等有人主动要才开。
  'row.showNewModels': '显示新出现的模型',
  'row.showNewModelsHint': '在积分读数旁多加一段「· N 新模型」，并在模型选择器里给这些行标一个「新」。这里的「新」指**本机首次记到这个模型 id**，与上游何时上架无关。默认关闭：全新安装时整个目录都算「新」，那个数字说明不了任何事。',
  'row.showNewModelsHintInline': '指本机首次见到，不是上游新上架。默认关闭——全新安装时整个目录都算新。',
  // 额度失败的补充（issue #63），渲染成**对话里的行内括号**——一句短话，没有对话框、
  // 没有按钮。插件**不再**占用宿主的 `shell.quota-notice` 链座位，所以这句不再由本插件
  // 拼在宿主句子后面（那次占用才是把无样式 span 留在 overlay 左上角的原因）；宿主自己画
  // 它那句，本插件只在这句旁边补一句。措辞对 QUOTA 覆盖的**两种**情况都成立 —— 模型自己
  // 的每日额度（与积分无关）与真的积分耗尽 —— 因为上游说的是中文散文，插件不允许解析它
  // 来下政策判断。
  'quotaNotice.fallbackHead': '当前请求的额度已用尽',
  'quotaNotice.supplement': '（部分模型另有每日额度，与积分无关）',
  'row.creditPositionHint': '积分显示在哪里。「输入框工具栏」是默认位置（与模型选择同一行）。如果装了别的插件后读数不显示，改成「输入框下方」—— 那是「轮次 / 步数 / token」统计所在的那一行。',
  'row.showCreditsGlobalHint': '在对话输入框工具栏显示国际版（WB AI）剩余积分，仅当本会话使用 WB AI 模型时出现。点击可看各账号余额并一键测试勾选的账号（测试会真实消耗积分）。读数每 5 分钟自动刷新；各账号明细在面板打开时每 60 秒刷新。',
  'composer.pointsCn': 'WB CN',
  'composer.pointsGlobal': 'WB AI',
  'composer.panelTitleCn': 'WB CN 积分',
  'composer.panelTitleGlobal': 'WB AI 积分',
  'composer.account': '账号',
  'composer.credits': '积分',
  // 行点击仍是切换全局账号；现在读数按会话显示，标签必须把「全局」说清楚。
  'composer.switchTo': '切换全局账号到 {account}',
  'composer.current': '当前选用',
  'composer.globalCurrent': '全局选用',
  'composer.sessionLabel': '会话账号',
  'composer.sessionManual': '会话首选',
  'composer.sessionAuto': '当前绑定',
  'composer.sessionFollow': '跟随全局',
  'composer.sessionPending': '待选择',
  'composer.sessionUnavailable': '不可用',
  'composer.globalSwitchHint': '点击账号行切换的是全局账号；会话账号请在模型菜单中设置。',
  // 只在悬停时出现，也是这个面板唯一说出「几点到期」的地方（issue #263）。
  // 可见的那条提醒复用 `row.poolCreditSoon`——同一个事实、同一次测量，两处
  // 措辞因此不会各自漂移；这里只补「什么时候」，而 5.20.22 明确把日期从
  // 打印出来的行里撤掉了。
  'composer.creditSoonHint': '最早截止：{time}',
  'composer.noAccounts': '该区域暂无账号',
  'composer.signedOut': '未登录',
  // issue #285：选中的 token 被上游拒绝，但本机账号还在（导出对话框能看到）。
  // 面板会把账号列出来，这两行说明余额为什么是空的、以及该怎么做。
  'composer.credentialRejectedReLogin': '当前登录的 token 被 WorkBuddy 拒绝，请在桌面端重新登录。',
  'composer.credentialRejectedSwitch': '当前登录的 token 被 WorkBuddy 拒绝，可在下方切换到「{accountName}」恢复。',
  // 面板里通往本插件自身页面的入口。措辞取短（「设置」而不是「WorkBuddy 设置」）：
  // 这个浮层只有约 250px 宽，头部还要放区域标题和一键测试，长标签会把标题挤成
  // 两行。面板本身就只属于这个插件，去处由 tooltip 说明，短词不丢信息。
  'composer.openSettings': '设置',
  'composer.openSettingsHint': '打开本插件的完整页面（账号、模型、各项开关）',
  'composer.openSettingsFailed': '这台宿主没有通往插件页面的入口',
  // 头部的刷新按钮（在「设置」左侧）。按读者拿到的东西命名——这张表变成最新的
  // ——而不是按机制命名（机制是一批探测）。提示必须把机制说出来：「刷新」听起来
  // 是免费重读，而这个要花积分、要跑一分钟；让人意外掏钱的控件，比标签长一点的
  // 控件更糟。
  'composer.refresh': '刷新',
  'composer.refreshing': '正在刷新…',
  'composer.refreshHint': '刷新本区所有账号的状态——逐个探测每个账号（会消耗少量积分，最长约一分钟）',
  // 不复用下面的 `composer.refreshFailed`：那条是积分读取。两行都写「刷新失败」
  // 会让读者分不清是哪一次刷新坏了。
  'composer.refreshAccountsFailed': '账号状态刷新失败',
  'composer.refreshFailed': '积分刷新失败',
  'composer.lastRefresh': '最近刷新',
  'composer.panelTitle': 'WorkBuddy 积分',
  // 「· N 新模型」段的措辞。措辞必须停在「本机首次见到」：本插件拿不到上游
  // 的「上架时间」字段，说「网关新增」就是在替上游编一个事实。段与面板行只在
  // 数量非零时渲染。
  'composer.newModels': '新模型',
  'composer.newModelsRow': '本机首次见到的模型',
  'composer.newModelsTitle': '本机首次见到的模型：',
  'composer.newModelsSep': '、',
  'composer.newModelsNote': '「新」指本机首次记到它，与上游何时上架无关。只列最近 7 天内首见的。',
  'sidebar.creditsCn': 'WB CN 积分',
  'sidebar.creditsGlobal': 'WB AI 积分',
  'sidebar.refresh': '刷新',
  'sidebar.refreshing': '刷新中…',
  'sidebar.lastRefresh': '最近刷新 {time}',
  'sidebar.refreshFailed': '刷新失败',
  'sidebar.signedOut': '未登录',
  'cliLive.running': 'CodeBuddy',
  'cliLive.toolCalls': '{count} 次工具',
  'cliLive.elapsed': '{seconds} 秒',
  'cliLive.starting': '启动中…',
  'cliLive.finishing': '收尾中…',
  'cliLive.lastTool': '最近：{tool}',
  'cliLive.chars': '{count} 字',
  'cliLive.aria': '有一个 CodeBuddy 回合正在跑：{detail}',
}
