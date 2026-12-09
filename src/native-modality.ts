/**
 * Model-native multimodality, vendored from vendor documentation.
 *
 * The upstream catalog's `supportsImages` is the PLATFORM's image-input
 * declaration, not the model's native capability: on live data it is `true`
 * for 15/16 CN and 23/23 international models, including text-only ones. Using
 * it as the capability answer is a mistake this project already made once (see
 * `docs/DESIGN.md` 「图片输入」), and the sibling `workbuddy-manager` project hit
 * the same defect and fixed it the same way — a reviewed table keyed by exact
 * model id, with a source and a review date per entry.
 *
 * This snapshot BEGAN as a copy of that project's
 * `server/services/native_modalities.json` (all entries reviewed 2026-09-25) and
 * has since grown by two ids whose evidence is a second, weaker class: the
 * upstream catalog's own description for that id (see the table's second
 * section). Provenance — per-id source URL and evidence — is kept in
 * `docs/DESIGN.md` rather than here, because the build ships this module's
 * comments verbatim into the browser bundle. Keep the two in sync when either
 * side is updated; this is a maintained snapshot, NOT a live read.
 *
 * Only two states are vendored because only two are ever confirmed: an id is
 * either documented `multimodal` or documented `text`. Everything else —
 * including brand-new models — is `unknown` and MUST stay unclassified rather
 * than inheriting a neighbour's answer or the platform flag.
 *
 * @module dsh-connect-workbuddy/native-modality
 */

/** Documented native input modality for one exact model id. */
export type WorkBuddyNativeModality = 'text' | 'multimodal' | 'router' | 'unknown'

/**
 * Reviewed vendor classifications, keyed by EXACT model id (never a prefix).
 * Ids absent from this record are `unknown` — see {@link nativeModalityOf}.
 */
export const NATIVE_MODALITY_BY_MODEL_ID: Readonly<Record<string, 'text' | 'multimodal'>> = {
  // ── Documented text-only ──
  'deepseek-v4-pro': 'text',
  'glm-5.1': 'text',
  'glm-5.2': 'text',
  'glm-5.3': 'text',
  'hy3': 'text',
  // ── Documented native multimodal ──
  'deepseek-v4.1-flash': 'multimodal',
  'glm-5.3-flash': 'multimodal',
  'glm-5v-turbo': 'multimodal',
  'kimi-k2.6': 'multimodal',
  'kimi-k2.7': 'multimodal',
  'kimi-k3-1': 'multimodal',
  'minimax-m3': 'multimodal',
  // ── Hy4 (GA, released 2026-11-04) ──
  // The Hy4 GA release introduced vision into the family — it is the first Hy4
  // that reads images, and it is NOT the same model the table used to carry as
  // `hy4-preview: text`. That entry is GONE from the live roster and its
  // classification must not be inherited by the GA ids: `hy4-preview` was the
  // PREVIEW build, documented `pipeline_tag: text-generation` on its model card,
  // and the whole reason this table keys on EXACT ids is that a family
  // relationship would have carried that `text` verdict onto the GA model that
  // does read images.
  //
  // EVIDENCE (measured 2026-11-13, CN gateway, this build's own credentials):
  // both ids below answer an image question correctly — a 512x512 red PNG asked
  // for its dominant color returns "Red" (`content`, not just reasoning), where
  // the prompt carries the image as `image_url` with a base64 data URL. The
  // catalog agrees and says it in words: both are `name: "Hy4"` with
  // `descriptionZh` 「最新旗舰模型，Agent与多模专长」 / `descriptionEn` "Latest
  // Flagship Model: Agentic and Multimodal Expertise".
  //
  // TWO ids, ONE model: `hy4free` is the free-trial tier (`creditMultiplier: 0`)
  // and `hy4std` the paid one (`0.29`); both must be listed because `imageDefaultFor`
  // matches the exact id the roster carries, and a refresh that pre-checks only
  // one of them would leave the other refusing images for no visible reason.
  //
  // WHY THE OLD `hy4-preview` KEY IS REMOVED RATHER THAN KEPT: it is not in the
  // roster any more, so keeping it would preserve a `text` verdict for an id
  // nobody can select while implying the family is still text-only. The
  // measurement above is what replaced it.
  'hy4free': 'multimodal',
  'hy4std': 'multimodal',
  // ── Upstream-catalog self-description (a WEAKER evidence class, see below) ──
  // These two are the only entries whose evidence is the upstream catalog's own
  // `descriptionZh` rather than vendor documentation. Both say it verbatim on
  // the CN gateway: `space-bunny` — 「推理速度极快，编码能力强劲，并支持原生多模态
  // 输入的匿名大模型」; `minimax-m3.1-flash` — 「原生多模态，擅长 office、agentic、
  // 编程任务…」. Measured 2026-10-30 against the desktop's cached CN catalog
  // (`acc-product-config-v3.json`, WorkBuddy 5.8.3, doc date 2026-10-14), where
  // both also carry `supportsImages: true`.
  //
  // WHY THEY ARE STILL HERE despite the weaker source: without them a refresh
  // stamps both text-only purely because the reviewed snapshot predates them,
  // and the host then refuses a pasted image with MODEL_DOES_NOT_SUPPORT_IMAGES —
  // the exact shape of issue #168. A self-description is weaker than a vendor
  // page, not weaker than silence: the rule this table protects is 「没有资料就不
  // 猜」, and these have material. Any FUTURE id still needs vendor documentation
  // to get in; do not treat "the catalog described it" as a reusable licence,
  // because the catalog calls 15/16 CN models image-capable.
  'minimax-m3.1-flash': 'multimodal',
  'space-bunny': 'multimodal',
}

/**
 * Ids the upstream lists in the model roster that are ROUTERS, not models.
 *
 * Two of them are known, one per region, and they are the SAME concept under
 * two ids:
 *
 * - `auto` (CN gateway) — the gateway resolves it to whichever model it
 *   considers the best fit (measured: CN `auto` → `hy4-preview`), and its own
 *   description says so outright: 「平衡效果与速度。自动为每个任务匹配最优模型，
 *   积分倍率随之浮动」 ("picks the best model per task; the credit multiplier
 *   floats accordingly").
 * - `default-model` (international gateway) — identical role (name "Auto",
 *   `isDefault: true`, the region's default pick), also the ONLY entry in that
 *   roster that declares no `credits` at all.
 *
 * The evidence for treating both as routers is the shared, self-describing
 * shape, not the name: measured 2026-10-22 against both live gateways, these
 * two entries are the ONLY ones whose `credits` field is absent/empty (CN 19
 * of 20 priced, global 27 of 28), and the ones carrying `isDefault: true`.
 * A row the plugin cannot price is a row whose cost it cannot state, and the
 * router duplicates a real row already in the same roster.
 *
 * Kept as an explicit table rather than a heuristic: a router is an upstream
 * concept with no declared flag, and guessing from the name would eventually
 * hide a real model. Add an id here only after the same kind of evidence.
 */
export const ROUTER_MODEL_IDS: ReadonlySet<string> = new Set(['auto', 'default-model'])

/** Whether this id is an upstream router rather than a model. */
export function isRouterModelId(modelId: string): boolean {
  return ROUTER_MODEL_IDS.has(modelId)
}

/**
 * Native modality of one model id. Exact match only: a new model never
 * inherits a classification from its family, its display name, or the
 * platform's image flag.
 */
export function nativeModalityOf(modelId: string): WorkBuddyNativeModality {
  if (isRouterModelId(modelId)) return 'router'
  const exact = NATIVE_MODALITY_BY_MODEL_ID[modelId]
  if (exact !== undefined) return exact
  // HY4 FAMILY RULE (user request 2026-12-09): the whole Hy4 family reads
  // images — the GA release introduced vision, and the user (who measured the
  // roster) confirmed every Hy4 variant, flash included, is image-capable.
  // The standard "exact id only, no family guess" rule is deliberately relaxed
  // for this ONE family so a newly-listed Hy4 variant (e.g. a flash tier) is
  // pre-checked instead of silently arriving as `unknown` with an unticked
  // image box — the exact shape of issue #255/#377. This does NOT leak to Hy3:
  // `hy3*` stays text/unknown, and `glm-5.3` vs `glm-5.3-flash` keep their
  // distinct verdicts. `imageDefaultFor` still honours a platform `false`.
  if (modelId.startsWith('hy4')) return 'multimodal'
  return 'unknown'
}

/**
 * Whether a model refresh should PRE-CHECK this model's image box.
 *
 * Only a documented `multimodal` is pre-checked. `text` is documented as
 * unable to read images, and `unknown` is deliberately left unchecked rather
 * than guessed — the whole reason this table exists is that the platform flag
 * guessed wrong. A platform `supportsImages: false` still vetoes, so a
 * documented-multimodal id can never be pre-checked against the platform's
 * explicit "no".
 *
 * The user can always tick a box by hand; this decides a DEFAULT only, and the
 * effective runtime flag remains the saved `imageModelIds`.
 */
export function imageDefaultFor(info: { id: string; supportsImages?: boolean }): boolean {
  if (info.supportsImages === false) return false
  // Go through nativeModalityOf, NOT the raw table: that is where the scoped
  // Hy4-family rule lives (every hy4* reads images, 2026-12-09). Reading the
  // table directly would pre-check only the two pinned GA ids and leave every
  // newer Hy4 flash variant unticked — exactly the gap this closes.
  return nativeModalityOf(info.id) === 'multimodal'
}
