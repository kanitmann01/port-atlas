import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createSeam,
  git,
  openSeamStore,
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

    const init = runAsProcess(s, [
      'init',
      '--source',
      s.source,
      '--target',
      s.target,
      '--owner',
      'acme',
      '--json',
    ])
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

    // The proving pair keeps its node ids when settings name it (#66).
    const store = openSeamStore(s)
    try {
      expect(Object.keys(store.countsByRepo()).sort()).toEqual(['agent-desk', 'nexuus-bot'])
      const fileIds = store
        .getNodes(['agent-desk:File/src/app.py', 'nexuus-bot:File/src/app.ts'])
        .map((node) => node.id)
        .sort()
      expect(fileIds).toEqual(['agent-desk:File/src/app.py', 'nexuus-bot:File/src/app.ts'])
    } finally {
      store.close()
    }
  })

  it('initialises a renamed throwaway pair and records its settings', () => {
    const s = seam()
    const init = runAsProcess(s, [
      'init',
      '--source',
      s.source,
      '--target',
      s.target,
      '--source-name',
      'legacy-app',
      '--target-name',
      'shiny-app',
      '--substrate',
      'graphify-ts',
      '--owner',
      'acme',
      '--json',
    ])
    expect(init.code, init.stderr).toBe(0)
    const payload = parseJson<{
      created: boolean
      repositories: Array<{ name: string; role: string; github: unknown }>
      adapters: { substrate: string }
    }>(init)
    expect(payload.created).toBe(true)
    expect(payload.repositories.map((item) => [item.role, item.name])).toEqual([
      ['source', 'legacy-app'],
      ['target', 'shiny-app'],
    ])
    expect(payload.repositories.map((item) => item.github)).toEqual([
      { owner: 'acme', name: 'legacy-app' },
      { owner: 'acme', name: 'shiny-app' },
    ])
    expect(payload.adapters).toEqual({ substrate: 'graphify-ts' })
    const recorded = JSON.parse(readFileSync(join(s.workspace, 'atlas.config.json'), 'utf8')) as {
      repositories: Array<{ name: string; role: string }>
      adapters: { substrate: string }
    }
    expect(recorded.repositories.map((item) => [item.role, item.name])).toEqual([
      ['source', 'legacy-app'],
      ['target', 'shiny-app'],
    ])
    expect(recorded.adapters).toEqual({ substrate: 'graphify-ts' })
  })

  it('names the pair from its folder names when no names are given', () => {
    const s = seam()
    const init = runAsProcess(s, [
      'init',
      '--source',
      s.source,
      '--target',
      s.target,
      '--owner',
      'acme',
      '--json',
    ])
    expect(init.code, init.stderr).toBe(0)
    const payload = parseJson<{
      repositories: Array<{ name: string; path: string; role: string }>
      adapters: { substrate: string }
      runner: string
    }>(init)
    expect(payload.repositories).toEqual([
      {
        name: 'agent-desk',
        path: '../agent-desk',
        role: 'source',
        github: { owner: 'acme', name: 'agent-desk' },
      },
      {
        name: 'nexuus-bot',
        path: '../nexuus-bot',
        role: 'target',
        github: { owner: 'acme', name: 'nexuus-bot' },
      },
    ])
    expect(payload.adapters).toEqual({ substrate: 'graphify' })
    expect(payload.runner).toBe('hermes')
  })

  it('rejects an invalid repository name at init and writes no config', () => {
    const s = seam()
    const result = runAsProcess(s, [
      'init',
      '--source',
      s.source,
      '--target',
      s.target,
      '--source-name',
      'bad:name',
      '--owner',
      'acme',
      '--json',
    ])
    expect(result.code).toBe(1)
    const payload = JSON.parse(result.stderr) as {
      error: { code: string; why: string; preserved: string }
    }
    expect(payload.error.code).toBe('ATLAS_CONFIG_INVALID')
    expect(payload.error.why).toContain('name')
    expect(payload.error.preserved).toContain('nothing was changed')
    expect(existsSync(join(s.workspace, 'atlas.config.json'))).toBe(false)
  })

  it('prints usage and exits 2 without arguments', () => {
    const s = seam()
    const result = runAsProcess(s, [])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain('Usage:')
  })

  it('prints a coded error and exits 1 when the substrate tool is missing', () => {
    const s = seam()
    expect(
      runAsProcess(s, ['init', '--source', s.source, '--target', s.target, '--owner', 'acme']).code,
    ).toBe(0)
    const result = runAsProcess(s, ['build', '--json'], withoutSubstrate(s))
    expect(result.code).toBe(1)
    const payload = JSON.parse(result.stderr) as { error: { code: string; fix: string } }
    expect(payload.error.code).toBe('ATLAS_SUBSTRATE_MISSING')
    expect(payload.error.fix).toContain('graphify')
  })

  it('imports a graph file and counts it in status', () => {
    const s = seam()
    expect(
      runAsProcess(s, ['init', '--source', s.source, '--target', s.target, '--owner', 'acme']).code,
    ).toBe(0)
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
