/**
 * The REAL `SlotCore`, imported from the package's TypeScript source.
 *
 * WHY NOT THE PACKAGE ROOT ANY MORE (0.3.0 line): the root of
 * `@deepseek-ai/dsh-client-ui-slots` became the **empty Host entry** of an
 * `immediately` Client row — `lib/index.js` exports only `apply`. The class moved
 * to the `/client` subpath, which is a BROWSER bundle (`window.__ModuleLoader__…`)
 * and therefore throws on import under Node. The `./src/*` export-map entry is the
 * package's own zero-runtime-dependency core (React *types* only), so vitest can
 * transform and run it in the plain node environment.
 *
 * THE 0.2 LINE IS DIFFERENT: its package root still re-exports `SlotCore`, and
 * its source lives at `src/index.ts` (no `client/` segment). That line is
 * exercised by the `test-dsh-previous-line` CI job with the CLIENT tsconfig
 * excluded — a 0.3-shaped `tests/slot-core.ts` import cannot resolve there.
 * Keep this the ONLY place tests reach for the core: if the path moves again, one
 * import fails loudly instead of five tests failing with TypeErrors.
 */
export { SlotCore } from '@deepseek-ai/dsh-client-ui-slots/src/client/index.ts'
