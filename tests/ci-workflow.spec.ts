import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * The CI workflow is data nobody runs locally. A malformed job tree is
 * therefore invisible until a push — and 5.39.0 shipped exactly that: while
 * editing the pi-ai matrix comment, `test-pi-ai-next:` landed at the wrong
 * indentation and became a key INSIDE the `test` job instead of a sibling job.
 * GitHub Actions then reports "unexpected value" on the whole workflow (or, if
 * it tolerated the key, the entire generation matrix silently stops running).
 *
 * This file reads the raw YAML text rather than importing a parser (the repo
 * has no YAML dependency). It asserts the two structural facts that matter:
 * job keys are at exactly two spaces, and the pi-ai matrix job exists as a
 * sibling of `test` with the two generations the host line actually supports.
 */

const workflow = readFileSync(
  fileURLToPath(new URL('../.github/workflows/ci.yml', import.meta.url)), 'utf8',
)

/** Indent width of a line, or -1 when it is blank/comment-only. */
function indentOf(line: string): number {
  if (line.trim() === '' || line.trimStart().startsWith('#')) return -1
  return line.length - line.trimStart().length
}

/** Lines whose trimmed text is exactly `key:` at the given indent. */
function keysAt(indent: number): string[] {
  return workflow.split(/\r?\n/)
    .filter(line => indentOf(line) === indent && /^[A-Za-z0-9_-]+:\s*$/.test(line.trim()))
    .map(line => line.trim().replace(/:$/, ''))
}

describe('CI workflow structure', () => {
  it('declares both job keys at the top level', () => {
    // `jobs:` itself is at column 0; its children are at exactly 2. A job at
    // 4 spaces is silently swallowed as a property of the preceding job.
    const jobs = keysAt(2)
    expect(jobs).toContain('test')
    expect(jobs).toContain('test-pi-ai-next')
    // The 0.1.7/0.2 line is declared in engines.dsh; without this job that
    // half of the support claim is never exercised on CI.
    expect(jobs).toContain('test-dsh-previous-line')
  })

  it('keeps the previous-line job on the 0.2 runtime and stack', () => {
    expect(workflow).toContain('node-version: 22.19.0')
    expect(workflow).toContain('DSH_BASELINE: 0.2.2-rc.5')
    expect(workflow).toContain('PI_AI: 1.3.0')
    // The client tsconfig cannot resolve the 0.3 slot-core path on 0.2; the
    // job must say so instead of silently claiming full coverage.
    expect(workflow).toMatch(/test-dsh-previous-line:[\s\S]*?host half[\s\S]*?pnpm exec vitest/)
  })

  it('does not nest the pi-ai job inside the main test job', () => {
    expect(keysAt(4), 'only job PROPERTIES belong at 4 spaces').not.toContain('test-pi-ai-next')
  })

  it('pins the matrix to the generations the 0.3 host line supports', () => {
    // `dsh-llm-pi-ai@0.3.0-rc.1` requires `^1.9.0`; the old 1.1/1.3 matrix
    // would install a generation the host cannot load.
    expect(workflow).toMatch(/pi-ai:\s*\['1\.9\.0',\s*'1\.10\.0'\]/)
    expect(workflow).toContain('node-version: 24.22.3')
  })

  it('keeps the release-gate steps in the main test job', () => {
    // Not a parsing check but a policy guard: the previous rewrite of this
    // file touched indentation around these comments too. If they disappear,
    // privacy and artifact checks vanish from CI without any test going red.
    for (const step of ['pnpm run typecheck', 'pnpm run test', 'pnpm run build', 'pnpm run check:pii', 'npm pack --dry-run']) {
      expect(workflow, step).toContain(step)
    }
  })
})
