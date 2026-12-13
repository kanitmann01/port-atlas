import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { GraphStore } from '../core/graph/store.ts'
import {
  createSeam,
  git,
  openSeamStore,
  parseJson,
  runInProcess,
  type Seam,
} from './seam.test-utils.ts'

const FIXTURES = join(import.meta.dirname, '..', '..', 'test', 'fixtures', 'decisions', 'golden')

interface Warning {
  extractor: string
  path: string
  line?: number
  message: string
}

interface BuildJson {
  nodes: number
  edges: number
  warnings: Warning[]
}

interface StatusJson {
  repositories: Array<{
    name: string
    byExtractor: Record<string, { nodes: number; edges: number }>
  }>
  shared: {
    nodes: number
    edges: number
    byExtractor: Record<string, { nodes: number; edges: number }>
  }
  totals: { nodes: number; edges: number }
}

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
 * Copy the golden fixture exports into the throwaway repositories and commit
 * them. `bad name.ts` stays out: a space in a path makes an invalid substrate
 * node id, which is checked by the unit test, not by this build.
 */
function populate(s: Seam): void {
  cpSync(join(FIXTURES, 'export'), s.target, { recursive: true })
  cpSync(join(FIXTURES, 'source'), s.source, { recursive: true })
  rmSync(join(s.target, 'src/main/plugins/bad name.ts'))
  for (const repo of [s.target, s.source]) {
    git(repo, 'add', '-A')
    git(repo, 'commit', '-q', '-m', 'fixture files')
  }
}

async function init(s: Seam): Promise<void> {
  const result = await runInProcess(s, [
    'init',
    '--source',
    s.source,
    '--target',
    s.target,
    '--owner',
    'acme',
  ])
  expect(result.code, result.stderr).toBe(0)
}

async function build(s: Seam, env = s.env): Promise<BuildJson> {
  const result = await runInProcess(s, ['build', '--json'], env)
  expect(result.code, result.stderr).toBe(0)
  return parseJson<BuildJson>(result)
}

/** Every loaded edge has both endpoints among the loaded nodes. */
function expectEdgesResolve(store: GraphStore): void {
  const nodes = store.listNodes({ limit: 100_000 }).nodes
  const ids = new Set(nodes.map((node) => node.id))
  const edges = nodes.flatMap((node) => store.getEdgesOf(node.id, 'out'))
  expect(edges.length).toBeGreaterThan(0)
  expect(edges.filter((edge) => !ids.has(edge.source) || !ids.has(edge.target))).toEqual([])
}

describe('the registered decisions extractor', { timeout: 60_000 }, () => {
  it('is listed in status byExtractor with the counts the fixture implies', async () => {
    const s = seam()
    populate(s)
    await init(s)
    const built = await build(s)

    const status = await runInProcess(s, ['status', '--json'])
    expect(status.code, status.stderr).toBe(0)
    const report = parseJson<StatusJson>(status)
    const target = report.repositories.find((repository) => repository.name === 'nexuus-bot')
    expect(target?.byExtractor.decisions).toEqual({ nodes: 2, edges: 0 })
    // 4 log decisions and 5 exception decisions, each with its documented_in edge.
    expect(report.shared).toEqual({
      nodes: 9,
      edges: 9,
      byExtractor: { decisions: { nodes: 9, edges: 9 } },
    })
    // No node vanishes from the total: it is the build's own node count.
    expect(report.totals).toEqual({ nodes: built.nodes, edges: built.edges })

    const text = await runInProcess(s, ['status'])
    expect(text.stdout).toMatch(/^shared\s+shared\s+nodes 9/m)

    const store = openSeamStore(s)
    try {
      // 4 log decisions and 5 exception decisions, each with its documented_in edge.
      expect(store.countsByExtractor().shared?.decisions).toEqual({ nodes: 9, edges: 9 })
      expectEdgesResolve(store)
    } finally {
      store.close()
    }
  })

  it('drops an extractor edge whose endpoint is not in the graph and warns', async () => {
    const s = seam()
    populate(s)
    await init(s)
    // The substrate never sees the Python file the provenance comments cite.
    const env = { ...s.env, ATLAS_STUB_SKIP: 'nexuusbot/plugins/render.py' }

    const text = await runInProcess(s, ['build'], env)
    expect(text.code, text.stderr).toBe(0)
    expect(text.stderr).toContain('Dropped 5 edges whose endpoints are not nodes of this build')

    const payload = await build(s, env)
    expect(
      payload.warnings.filter(
        (warning) => warning.extractor === 'decisions' && warning.message.startsWith('Dropped'),
      ),
    ).toEqual([
      {
        extractor: 'decisions',
        path: 'nexuus-bot:File/src/main/plugins/backslash.ts',
        message:
          'Dropped 5 edges whose endpoints are not nodes of this build (first: references|nexuus-bot:File/src/main/plugins/backslash.ts|agent-desk:File/src/nexuusbot/plugins/render.py, references|nexuus-bot:File/src/main/plugins/fenced.ts|agent-desk:File/src/nexuusbot/plugins/render.py, references|nexuus-bot:File/src/main/plugins/odd-backticks.ts|agent-desk:File/src/nexuusbot/plugins/render.py)',
      },
    ])

    const store = openSeamStore(s)
    try {
      expect(store.getNodes(['agent-desk:File/src/nexuusbot/plugins/render.py'])).toEqual([])
    } finally {
      store.close()
    }
  })

  it('resolves a cited commit of the throwaway repository and reports an unknown one', async () => {
    const s = seam()
    const sha = git(s.target, 'rev-parse', 'HEAD')
    mkdirSync(join(s.target, 'docs/engagement'), { recursive: true })
    writeFileSync(
      join(s.target, 'docs/engagement/decisions.md'),
      [
        '| # | Date | Decision | Why |',
        '|---|---|---|---|',
        `| D1 | 2026-12-08 | Recorded in ${sha}. | why |`,
        '| D2 | 2026-12-08 | Fixed in deadbee. | why |',
        '',
      ].join('\n'),
    )
    git(s.target, 'add', '-A')
    git(s.target, 'commit', '-q', '-m', 'decisions')
    await init(s)

    const payload = await build(s)

    expect(payload.warnings.map((warning) => warning.message)).toContain(
      'Unresolved commit id: deadbee (not found in the local clones of nexuus-bot and agent-desk; it may exist on GitHub)',
    )
    const store = openSeamStore(s)
    try {
      expect(
        store
          .getEdgesOf('shared:Decision/D1', 'in')
          .filter((edge) => edge.relation === 'decided_by')
          .map((edge) => edge.source)
          .sort(),
      ).toEqual(['nexuus-bot:File/src/app.ts', 'nexuus-bot:File/src/route.ts'])
    } finally {
      store.close()
    }
  })
})
