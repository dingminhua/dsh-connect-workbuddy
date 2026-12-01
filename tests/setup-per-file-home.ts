import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * Every test FILE gets its own DSH_HOME.
 *
 * The unified credential vault lives under DSH_HOME and persists EVERY
 * credential a scan sees, so with the config-level shared home one file that
 * mounts the real plugin would seed accounts that every later file then
 * "discovers" — issue #12's region-hiding tests read phantom global accounts
 * exactly that way. A per-file home keeps each file's accounts its own, the
 * same isolation `.spec` fixtures already pin through `authDirs`.
 *
 * `setupFiles` run once per test file (in the file's own worker), so this
 * is process-env-wide for the file and needs no restore.
 *
 * ONE HOME PER FILE IS NOT ISOLATION WITHIN A FILE. A single test case that
 * mounts the real plugin seeds the vault exactly the same way, and every LATER
 * case in that file then discovers what it seeded. That is not hypothetical: a
 * new case in `pool-e2e` brought one enterprise sign-in and made two unrelated
 * "there are exactly two accounts" assertions fail with `expected 3 to be 2`,
 * while both passed in isolation — and giving the fixture its own DIRECTORY did
 * not help, because the vault is keyed by `DSH_HOME`, not by where the auth
 * files live. A case that mounts the plugin with an account nobody else should
 * see must redirect `DSH_HOME` itself (and restore it), or the leak resurfaces
 * as a failure somewhere else entirely.
 */
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-connect-workbuddy-file-'))
