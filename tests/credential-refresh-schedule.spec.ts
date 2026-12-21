/**
 * Credential renewal runs on its own clock, as a peer of the three reward jobs.
 *
 * THE DEFECT THIS EXISTS FOR. Renewal used to have no clock of its own:
 * `credentialForUse` only runs when something else already needed a credential,
 * so a token was refreshed at most once, in the last minutes before it expired.
 * One upstream hiccup — or another client having rotated the refresh token first
 * — then turned a healthy account into a permanent `credential-rejected`, with no
 * path back short of signing in again.
 *
 * WHY IT IS NOT A STEP OF CHECK-IN. Every reward job skips enterprise members,
 * because an enterprise account has no consumer check-in (that is what
 * `enterprise` in the auth store means). Renewal answers a different question —
 * "can this credential still be sent" — and every pool member needs that answer.
 * Hanging it off check-in would have inherited the skip and let enterprise tokens
 * expire in silence, so the two are peers in the card and in the timer table.
 *
 * The assertions here are structural on purpose. The behaviour they describe is
 * "which switches exist, what wakes them, and what they are allowed to touch",
 * and that lives in the shape of the code — a value-level test would have to
 * re-implement the timer table to observe it.
 *
 * @module dsh-connect-workbuddy/tests/credential-refresh-schedule
 */

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const indexSrc = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
const cardSrc = readFileSync(new URL('../src/client/AccountPool.tsx', import.meta.url), 'utf8')
const localeSrc = readFileSync(new URL('../src/client/locales.ts', import.meta.url), 'utf8')

/** The body of one top-level function inside `apply`, by brace walking. */
function functionBody(name: string): string {
  const at = indexSrc.indexOf(`function ${name}(`)
  expect(at, `${name} moved — update this guard`).toBeGreaterThan(-1)
  const rest = indexSrc.slice(at)
  const end = rest.indexOf('\n  }')
  expect(end).toBeGreaterThan(-1)
  return rest.slice(0, end)
}

/**
 * The same body with comments removed.
 *
 * Needed for the "must not reference X" assertions: a comment that EXPLAINS why
 * the gate is absent necessarily names the gate (`pool.enabled` is the switch
 * this feature must not consult), so matching raw source would fail on the
 * documentation of the very rule it is checking.
 */
function functionCode(name: string): string {
  return functionBody(name)
    .replace(/\/\*[\s\S]*?\*\//gu, '')
    .replace(/(^|[^:])\/\/[^\n]*/gu, '$1')
}

describe('credential renewal is a peer of the reward jobs', () => {
  it('has its own timer table and a 30-minute heartbeat', () => {
    // Its own table, not a reuse of `growthTimers`: sharing one would make the
    // two features arm and disarm each other, and the reward jobs are keyed by
    // capability which the renewal job does not have.
    expect(indexSrc).toContain('const credentialTimers')
    expect(indexSrc).toContain('const credentialRunning')
    expect(indexSrc).toMatch(/const CREDENTIAL_IDLE_MS = AUTO_CHECKIN_IDLE_MS/u)
    // Both regions, like growth and unlike check-in (which is CN-only).
    expect(indexSrc).toMatch(/const CREDENTIAL_REGIONS[^\n]*\[[^\]]*'cn'[^\]]*'global'/u)
  })

  it('is decided by its own opt-out switch, not by pool.enabled or by check-in', () => {
    // #385's rule applies here too: `pool.enabled` is the ROUTING switch, and
    // gating automation on it is how the card once showed three switches on with
    // only one working.
    const enabled = functionCode('credentialRefreshEnabled')
    expect(enabled).toContain('.refreshCredentials')
    expect(enabled).not.toMatch(/\.enabled\b/u)
    // AND not by `autoCheckin`: that coupling is exactly what this restructure
    // removed, and it would silently disable renewal for anyone who leaves
    // check-in off.
    expect(enabled).not.toContain('autoCheckin')
  })

  it('does not arm a timer for a pool with no members', () => {
    // A pass over zero members provably does nothing, so a timer for it could
    // only wake up to re-arm itself. The gate lives in `credentialRefreshEnabled`
    // rather than in the tick, so an emptied member list also DISARMS instead of
    // leaving a no-op timer behind.
    expect(functionBody('credentialRefreshEnabled')).toContain('memberAccountIds.length > 0')
  })

  it('does not re-arm when it exits early because the switch is off', () => {
    // THE SPIN SHAPE the multiplier job already had to be fixed for: a re-arm in
    // `finally` also fires on the "switch is off" early return, so a disabled
    // region wakes forever to rediscover that it is still disabled. The earlier
    // version of this test checked "no schedule call inside finally", which a
    // move of BOTH arms into finally still satisfies — so it now asserts the
    // property directly: the early return must happen before any re-arm.
    const tick = functionCode('credentialRefreshTick')
    const earlyReturn = tick.indexOf('if (!credentialRefreshEnabled(region)) return')
    expect(earlyReturn, 'the disabled early return moved — update this guard').toBeGreaterThan(-1)
    const firstArm = tick.indexOf('scheduleCredentialRefresh(')
    expect(firstArm, 'the tick must arm the next pass somewhere').toBeGreaterThan(-1)
    // Every re-arm sits AFTER the early return, so the disabled path reaches none
    // of them; and none of them is inside a `finally`, which runs on that path.
    expect(earlyReturn).toBeLessThan(firstArm)
    expect(tick).not.toMatch(/finally\s*\{[^}]*scheduleCredentialRefresh/msu)
  })

  it('covers every pool member, with no enterprise filter', () => {
    // The whole reason this is not a step of check-in. `pendingTargets` /
    // `checkinAllAccounts` drop enterprise members; this loop must not.
    const tick = functionCode('credentialRefreshTick')
    expect(tick).toContain('poolMemberAccounts')
    expect(tick).not.toContain('enterprise')
    expect(tick).not.toContain('pendingTargets')
  })

  it('skips read-only owners before calling credentialForUse', () => {
    // The tick must not even attempt to refresh desktop or imported sessions;
    // credentialForUse enforces the same gate, but the background loop filters
    // first so a read-only member never becomes a renewal candidate.
    const tick = functionCode('credentialRefreshTick')
    expect(tick).toContain('isRenewableCredentialOwner')
    expect(tick).toMatch(/!isRenewableCredentialOwner\([^)]*\)\)\s*continue/u)
  })

  it('re-syncs its timers on a settings write, so the switch bites immediately', () => {
    // Same contract as `refreshGrowthSchedules` / `syncAutoCheckin`: a live
    // settings object means off must stop the NEXT pass, not the one after.
    expect(indexSrc).toContain('function refreshCredentialSchedules')
    const updateHook = indexSrc.slice(indexSrc.indexOf("'loader/volatile-update'"))
    expect(updateHook.slice(0, 2000)).toContain('refreshCredentialSchedules()')
  })
})

describe('the card renders it as a peer, not as a sub-option', () => {
  it('has a top-level switch row, not the indented sub-switch shape', () => {
    // The indented class existed only for the check-in sub-option this
    // restructure removed. Leaving the markup behind would keep claiming a
    // parent-child relation the code no longer has.
    expect(cardSrc).not.toContain('dsm-workbuddy-pool-subswitch')
    expect(cardSrc).toContain("t('row.poolRefreshCredentials')")
  })

  it('is always rendered, not gated on the check-in switch', () => {
    // The old markup wrapped this row in `active.autoCheckin ? … : null`. A
    // reader who turns check-in off must still be able to see and set renewal.
    const at = cardSrc.indexOf("t('row.poolRefreshCredentials')")
    expect(at).toBeGreaterThan(-1)
    // Look backwards for the nearest enclosing conditional; there must not be an
    // `autoCheckin` guard between the growth block and this row.
    const before = cardSrc.slice(Math.max(0, at - 1200), at)
    expect(before).not.toMatch(/active\.autoCheckin\s*\?/u)
  })

  it('reads the opt-out default on the wire, matching the config schema', () => {
    // `!== false`, not `=== true`: an absent key must read as ON. Spelling it the
    // other way would make the Host default it off while the schema says on.
    expect(cardSrc).toMatch(/refreshCredentials:\s*pool\?\.refreshCredentials !== false/u)
    expect(indexSrc).toMatch(/refreshCredentials:\s*pool\?\.refreshCredentials !== false/u)
  })

  it('describes what it does, not its relation to check-in', () => {
    // The copy is the last place the old coupling could survive: a hint that
    // still says "each check-in pass also renews" would be describing a code
    // path that no longer exists.
    expect(localeSrc).toContain("'row.poolRefreshCredentials'")
    const hints = [...localeSrc.matchAll(/'row\.poolRefreshCredentialsHint':\s*'([^']+)'/gu)].map(m => m[1] ?? '')
    expect(hints.length).toBe(2) // en + zh
    for (const hint of hints) {
      expect(hint.toLowerCase()).not.toContain('check-in pass')
      expect(hint).not.toContain('签到轮次')
    }
  })

  it('uses the label wording of a peer switch, not of a subordinate action', () => {
    // 名字与 hint 是两处会各自过期的独立文案：这一行的标题在 `ac99db8` 写下时
    // 还是签到下的二级设置（「顺带…」指的正是那个已不存在的依附关系），hint 在
    // `d3e27dd` 改成同级时改过、标题却漏了。所以两者都要检查。
    const labels = [...localeSrc.matchAll(/'row\.poolRefreshCredentials':\s*'([^']+)'/gu)].map(m => m[1] ?? '')
    expect(labels.length).toBe(2) // en + zh
    for (const label of labels) {
      // 「顺带」/ alongside 都在描述一个依附关系，同级开关不该有这种措辞。
      expect(label).not.toContain('顺带')
      expect(label.toLowerCase()).not.toContain('alongside')
      expect(label.toLowerCase()).not.toContain('also')
    }
    // 与另外三个开关同一句式：动词带「自动」。
    const zh = labels.find(label => /[\u4e00-\u9fff]/u.test(label)) ?? ''
    expect(zh.startsWith('自动')).toBe(true)
    // 用「刷新」而不是「续期」：后者在本仓库专指月度套餐重新计时
    // （`row.poolOrderWhy` 那一族的「临期」语义），拿它说 token 会撞车。
    expect(zh).toContain('刷新')
    expect(zh).not.toContain('续期')
  })
})
