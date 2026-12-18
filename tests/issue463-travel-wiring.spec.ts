/**
 * ISSUE #463 — wiring guards for the CN-only cat-travel feature.
 *
 * The pure state machine has its own behavioural suite (growth-travel.spec.ts)
 * and the route/UI have theirs. These source guards pin the few cross-file
 * wiring facts that no single module test can see: the switch defaults OFF,
 * the background timer is CN-only and ignores pool.enabled (the #385 rule),
 * the volatile update re-arms it, and the route checks the region BEFORE the
 * manual runner. Modelled on issue385-growth-auto-without-pool-enabled.spec.ts.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { poolActionOf } from '../src/status-paths.ts'

const indexSrc = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
const webSrc = readFileSync(new URL('../src/web-status.ts', import.meta.url), 'utf8')
const travelSrc = readFileSync(new URL('../src/growth-travel.ts', import.meta.url), 'utf8')

function functionBody(src: string, name: string): string {
  const at = src.indexOf(`function ${name}(`)
  expect(at, `${name} moved — update this guard`).toBeGreaterThan(-1)
  const rest = src.slice(at)
  const end = rest.indexOf('\n  }')
  expect(end).toBeGreaterThan(-1)
  return rest.slice(0, end)
}

describe('issue #463 cat-travel wiring', () => {
  it('recognizes the manual travel action in the pool URL parser', () => {
    expect(poolActionOf('/x?action=travel')).toBe('travel')
    expect(poolActionOf('/x?action=traveling')).toBeUndefined()
    expect(poolActionOf('/x?action=checkin')).toBe('checkin')
  })

  it('registers an opt-in growthTravel switch defaulting to false, both in the schema and the reader', () => {
    expect(indexSrc).toMatch(/growthTravel:\s*z\.boolean\(\)\.default\(false\)/u)
    const prefs = indexSrc.slice(indexSrc.indexOf('const poolPreferencesOf ='), indexSrc.indexOf('const poolPreferencesOf =') + 3000)
    expect(prefs).toContain('growthTravel: pool?.growthTravel === true')
    expect(indexSrc).toContain('growthTravel?: boolean')
  })

  it('arms the background travel timer only on CN, gated by its own opt-in and not by pool.enabled', () => {
    const enabled = functionBody(indexSrc, 'travelEnabled')
    expect(enabled).toContain("region !== 'cn'")
    expect(enabled).toContain('growthTravel')
    expect(enabled).not.toMatch(/prefs\.enabled\s*===\s*false|!prefs\.enabled|!poolPreferences[^\n]*\.enabled/u)
    expect(travelSrc).toContain('TRAVEL_IDLE_MS = 30 * 60_000')
    const tick = functionBody(indexSrc, 'travelTick')
    expect(tick).toContain('runTravelBatch(region, all)')
    expect(tick).toContain('TRAVEL_IDLE_MS')
    const sync = functionBody(indexSrc, 'syncTravel')
    expect(indexSrc).toContain("const TRAVEL_REGIONS: readonly WorkBuddyRegion[] = ['cn']")
    expect(sync).toContain('if (travelEnabled(region))')
  })

  it('re-arms travel timers on volatile settings updates and disposes them via ctx.effect', () => {
    const volatileAt = indexSrc.indexOf("'loader/volatile-update'")
    expect(volatileAt).toBeGreaterThan(-1)
    const volatile = indexSrc.slice(volatileAt, volatileAt + 6000)
    expect(volatile).toContain('refreshTravelSchedules()')
    expect(indexSrc).toContain('ctx.effect(() => () => { stopTravel() })')
  })

  it('exposes a CN-only manual travel runner to the pool route', () => {
    expect(indexSrc).toContain("travelSupported: region => region === 'cn'")
    expect(indexSrc).toContain('travelRun: async region =>')
    const run = functionBody(indexSrc, 'runTravelBatch')
    expect(run).toContain('isTravelNoBuddyError')
    expect(run).toContain('client.fetchTravelStatus')
    expect(run).toContain('client.fetchTravelConfig')
    expect(run).toContain('client.departTravel')
    expect(run).toContain('client.claimTravel')
  })

  it('reports travelSupported and the saved growthTravel preference in the usage document', () => {
    expect(webSrc).toContain('travelSupported: pool.travelSupported?.(region) === true')
    expect(webSrc).toContain('preferences.growthTravel !== true ? {} : { growthTravel: true }')
  })

  it('refuses the manual travel route on unsupported regions BEFORE calling the runner', () => {
    const at = webSrc.indexOf("if (action === 'travel')")
    expect(at).toBeGreaterThan(-1)
    const branch = webSrc.slice(at, webSrc.indexOf('if (pool.test === undefined)', at))
    const capabilityCheck = branch.indexOf('pool.travelSupported?.(region) !== true')
    const runnerCheck = branch.indexOf('pool.travelRun === undefined')
    const runnerCall = branch.indexOf('await pool.travelRun(region)')
    expect(capabilityCheck).toBeGreaterThan(-1)
    expect(runnerCheck).toBeGreaterThan(capabilityCheck)
    expect(runnerCall).toBeGreaterThan(runnerCheck)
    expect(branch).toContain("reason: 'travel-unsupported'")
  })

  it('keeps auto-adoption, blind boxes and international travel out of the travel state machine', () => {
    expect(travelSrc).not.toContain('/buddy/agreement')
    expect(travelSrc).not.toContain('/buddy/first')
    expect(travelSrc).not.toContain('/buddy/open')
    expect(travelSrc).not.toContain('/buddy/quota')
    expect(travelSrc).toContain("status.state === 'traveling'")
    expect(travelSrc).toContain("status.state === 'arrived'")
  })
})
