import { existsSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createRunnerStub, type RunnerStub } from '../swarm/stub.test-utils.ts'
import { createSeam, runAsProcess, type Seam } from './seam.test-utils.ts'

const seams: Seam[] = []

function seam(): Seam {
  const created = createSeam()
  seams.push(created)
  return created
}

afterEach(() => {
  while (seams.length > 0) seams.pop()?.cleanup()
})

/** A runner stub on the seam PATH, so the CLI finds it first. */
function withRunner(seam: Seam, stub: RunnerStub): NodeJS.ProcessEnv {
  return { ...seam.env, PATH: `${stub.dir}${delimiter}${seam.env.PATH ?? ''}` }
}

/** init and build the graph in the seam workspace. */
function prepare(s: Seam, env: NodeJS.ProcessEnv = s.env): void {
  expect(runAsProcess(s, ['init', '--owner', 'acme'], env).code).toBe(0)
  const build = runAsProcess(s, ['build'], env)
  expect(build.code, build.stderr).toBe(0)
}

describe('atlas run', { timeout: 60_000 }, () => {
  it('prints the preflight and starts nothing with --dry-run', () => {
    const s = seam()
    prepare(s)
    const stub = createRunnerStub()
    const result = runAsProcess(s, ['run', 'ontology', '--dry-run'], withRunner(s, stub))
    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toContain('ontology')
    expect(result.stdout).toContain('slices')
    expect(result.stdout).toContain('40,000 tokens per slice')
    expect(existsSync(join(stub.dir, 'calls.jsonl'))).toBe(false)
  })
})
