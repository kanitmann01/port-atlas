import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createSeam,
  git,
  parseJson,
  runAsProcess,
  type Seam,
  withoutSubstrate,
} from './seam.test-utils.ts'

const seams: Seam[] = []

function seam(): Seam {
  const created = createSeam()
  seams.push(created)
  return created
}

afterEach(() => {
  while (seams.length > 0) seams.pop()?.cleanup()
})

/**
 * The primary seam as the spec words it: the atlas command as a real process,
 * in a temporary workspace with throwaway repositories and a stub substrate.
 */
describe('atlas as a real process', { timeout: 30_000 }, () => {
  it('runs init, build and status with exit code 0', () => {
    const s = seam()

    const init = runAsProcess(s, ['init', '--owner', 'acme', '--json'])
    expect(init.code, init.stderr).toBe(0)
    expect(parseJson<{ created: boolean }>(init).created).toBe(true)

    const build = runAsProcess(s, ['build', '--json'])
    expect(build.code, build.stderr).toBe(0)
    const built = parseJson<{ nodes: number; edges: number; substrateVersion: string }>(build)
    expect(built.nodes).toBeGreaterThan(0)
    expect(built.edges).toBeGreaterThan(0)
    expect(built.substrateVersion).toBe('9.9.9')

    const status = runAsProcess(s, ['status', '--json'])
    expect(status.code, status.stderr).toBe(0)
    const report = parseJson<{ stale: boolean; repositories: Array<{ pinnedCommit: string }> }>(
      status,
    )
    expect(report.stale).toBe(false)
    expect(report.repositories.every((repository) => repository.pinnedCommit !== null)).toBe(true)
  })

  it('prints usage and exits 2 without arguments', () => {
    const s = seam()
    const result = runAsProcess(s, [])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain('Usage:')
  })

  it('prints a coded error and exits 1 when the substrate tool is missing', () => {
    const s = seam()
    expect(runAsProcess(s, ['init', '--owner', 'acme']).code).toBe(0)
    const result = runAsProcess(s, ['build', '--json'], withoutSubstrate(s))
    expect(result.code).toBe(1)
    const payload = JSON.parse(result.stderr) as { error: { code: string; fix: string } }
    expect(payload.error.code).toBe('ATLAS_SUBSTRATE_MISSING')
    expect(payload.error.fix).toContain('graphify')
  })

  it('imports a graph file and counts it in status', () => {
    const s = seam()
    expect(runAsProcess(s, ['init', '--owner', 'acme']).code).toBe(0)
    const fixture = join(
      import.meta.dirname,
      '..',
      'extract',
      'substrate',
      '__fixtures__',
      'import-seam.json',
    )
    writeFileSync(join(s.root, 'import-seam.json'), readFileSync(fixture))

    const build = runAsProcess(s, [
      'build',
      '--json',
      '--import',
      'agent-desk=../import-seam.json',
      '--import-commit',
      `agent-desk=${git(s.source, 'rev-parse', 'HEAD')}`,
    ])
    expect(build.code, build.stderr).toBe(0)
    const built = parseJson<{ imports: Array<{ repository: string; nodes: number }> }>(build)
    expect(built.imports).toEqual([expect.objectContaining({ repository: 'agent-desk', nodes: 3 })])

    const status = runAsProcess(s, ['status', '--json'])
    expect(status.code, status.stderr).toBe(0)
    const report = parseJson<{
      repositories: Array<{ name: string; importedNodes: number; importedEdges: number }>
    }>(status)
    expect(report.repositories[0]).toMatchObject({ importedNodes: 3, importedEdges: 2 })
    expect(report.repositories[1]).toMatchObject({ importedNodes: 0, importedEdges: 0 })
  })
})
