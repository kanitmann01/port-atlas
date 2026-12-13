import { afterEach, describe, expect, it } from 'vitest'
import { createSeam, openSeamStore, parseJson, runAsProcess, type Seam } from './seam.test-utils.ts'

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
 * Ticket #65: a workspace whose settings name a different pair builds and
 * reports under those names, with node ids keyed by the configured tokens.
 */
describe('a renamed pair through build and status', { timeout: 60_000 }, () => {
  it('builds, loads and reports under the settings names', () => {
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
      '--owner',
      'acme',
      '--json',
    ])
    expect(init.code, init.stderr).toBe(0)

    const build = runAsProcess(s, ['build', '--json'])
    expect(build.code, build.stderr).toBe(0)
    const built = parseJson<{
      nodes: number
      edges: number
      repositories: Array<{ name: string; role: string }>
      byRepo: Record<string, { nodes: number }>
      extractors: Array<{ repo: string }>
    }>(build)
    expect(built.nodes).toBeGreaterThan(0)
    expect(built.repositories.map((item) => [item.role, item.name])).toEqual([
      ['source', 'legacy-app'],
      ['target', 'shiny-app'],
    ])
    expect(Object.keys(built.byRepo).sort()).toEqual(['legacy-app', 'shiny-app'].toSorted())
    expect(built.extractors.map((item) => item.repo)).not.toContain('agent-desk')
    expect(built.extractors.map((item) => item.repo)).not.toContain('nexuus-bot')

    const store = openSeamStore(s)
    try {
      const stats = store.stats()
      expect(stats.nodes.total).toBe(built.nodes)
      expect(Object.keys(store.countsByRepo()).sort()).toEqual(['legacy-app', 'shiny-app'])
      const fileIds = store
        .getNodes(['legacy-app:File/src/app.py', 'shiny-app:File/src/app.ts'])
        .map((node) => node.id)
        .sort()
      expect(fileIds).toEqual(['legacy-app:File/src/app.py', 'shiny-app:File/src/app.ts'])
    } finally {
      store.close()
    }

    const status = runAsProcess(s, ['status', '--json'])
    expect(status.code, status.stderr).toBe(0)
    const report = parseJson<{
      stale: boolean
      repositories: Array<{ name: string; role: string; pinnedCommit: string | null }>
    }>(status)
    expect(report.stale).toBe(false)
    expect(report.repositories.map((item) => [item.role, item.name])).toEqual([
      ['source', 'legacy-app'],
      ['target', 'shiny-app'],
    ])
    expect(report.repositories.every((item) => item.pinnedCommit !== null)).toBe(true)
  })
})
