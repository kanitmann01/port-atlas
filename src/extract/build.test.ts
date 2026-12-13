import { afterEach, describe, expect, it } from 'vitest'
import {
  createSeam,
  openSeamStore,
  parseJson,
  runInProcess,
  type Seam,
} from '../cli/seam.test-utils.ts'
import {
  initWorkspace,
  loadWorkspace,
  type Workspace,
  workspaceConfigSchema,
  workspaceFrom,
} from '../core/workspace/config.ts'
import type { Node } from '../shared/contracts.ts'
import { buildGraph, pinnedCommit, registeredExtractorsFor } from './build.ts'
import type { Extractor } from './extractor.ts'

const seams: Seam[] = []

afterEach(() => {
  for (const seam of seams) seam.cleanup()
  seams.length = 0
})

function seam(): Seam {
  const created = createSeam()
  seams.push(created)
  return created
}

function stubNode(id: string, label: string): Node {
  return {
    id,
    repo: 'agent-desk',
    kind: 'Module',
    label,
    file: 'src/app.py',
    line: 1,
    props: {},
    provenance: 'parsed',
    extractor: 'stub-extractor',
  }
}

/**
 * A tiny extractor for the pipeline tests: two nodes and one edge,
 * independent of any real adapter.
 */
const stubExtractor: Extractor = {
  name: 'stub-extractor',
  repo: 'agent-desk',
  kind: 'registry',
  run: () => ({
    nodes: [
      stubNode('agent-desk:Module/stub-a', 'Stub A'),
      stubNode('agent-desk:Module/stub-b', 'Stub B'),
    ],
    edges: [
      {
        id: 'stub-edge',
        source: 'agent-desk:Module/stub-a',
        target: 'agent-desk:Module/stub-b',
        relation: 'depends_on',
        props: {},
        provenance: 'parsed',
      },
    ],
    issues: [],
    summary: { modules: 2 },
  }),
}

interface StatusJson {
  repositories: Array<{
    name: string
    role: string
    byExtractor: Record<string, { nodes: number; edges: number }>
  }>
}

describe('the build pipeline', () => {
  it('reports each extractor in byExtractor with the counts counted by hand', async () => {
    const s = seam()
    expect(
      (
        await runInProcess(s, [
          'init',
          '--source',
          s.source,
          '--target',
          s.target,
          '--owner',
          'acme',
        ])
      ).code,
    ).toBe(0)
    const workspace = loadWorkspace(s.workspace)

    const summary = await buildGraph({ workspace, extractors: [stubExtractor], env: s.env })

    expect(summary.extractors).toEqual([
      {
        name: 'stub-extractor',
        repo: 'agent-desk',
        kind: 'registry',
        summary: { modules: 2 },
      },
    ])
    // The stub substrate gives two files per repository four nodes (file and
    // symbol each) and three edges (two contains, one imports); the stub
    // extractor adds two nodes and one edge to the source only.
    const status = parseJson<StatusJson>(await runInProcess(s, ['status', '--json']))
    expect(status.repositories[0]?.byExtractor).toEqual({
      graphify: { nodes: 4, edges: 3 },
      'stub-extractor': { nodes: 2, edges: 1 },
    })
    expect(status.repositories[1]?.byExtractor).toEqual({ graphify: { nodes: 4, edges: 3 } })
  })

  it('loads only edges whose endpoints are nodes of the stored graph', async () => {
    const s = seam()
    expect(
      (
        await runInProcess(s, [
          'init',
          '--source',
          s.source,
          '--target',
          s.target,
          '--owner',
          'acme',
        ])
      ).code,
    ).toBe(0)
    const workspace = loadWorkspace(s.workspace)
    await buildGraph({ workspace, extractors: [stubExtractor], env: s.env })

    const store = openSeamStore(s)
    try {
      const nodes = store.listNodes().nodes
      const ids = new Set(nodes.map((node) => node.id))
      const edges = nodes.flatMap((node) => store.getEdgesOf(node.id, 'out'))
      expect(edges.map((edge) => edge.id)).toContain('stub-edge')
      expect(edges.filter((edge) => !ids.has(edge.source) || !ids.has(edge.target))).toEqual([])
    } finally {
      store.close()
    }
  })

  it('fails the build on a throwing extractor and keeps the previous build current', async () => {
    const s = seam()
    expect(
      (
        await runInProcess(s, [
          'init',
          '--source',
          s.source,
          '--target',
          s.target,
          '--owner',
          'acme',
        ])
      ).code,
    ).toBe(0)
    const workspace = loadWorkspace(s.workspace)
    await buildGraph({ workspace, extractors: [stubExtractor], env: s.env })

    const before = openSeamStore(s)
    const previous = before.currentBuild()
    const counts = before.countsByExtractor()
    before.close()
    expect(previous).not.toBeNull()

    const failing: Extractor = {
      name: 'failing-extractor',
      repo: 'agent-desk',
      kind: 'registry',
      run: () => {
        throw new Error('boom')
      },
    }

    await expect(
      buildGraph({ workspace, extractors: [failing], env: s.env }),
    ).rejects.toMatchObject({
      code: 'ATLAS_EXTRACTOR_FAILED',
      message: 'Extractor failing-extractor failed on agent-desk',
      why: 'boom',
      fix: 'Fix the extractor or its input, then run atlas build again',
      preserved: expect.stringContaining(`the previous build ${previous?.id.slice(0, 8)}`),
    })

    const after = openSeamStore(s)
    try {
      expect(after.currentBuild()?.id).toBe(previous?.id)
      expect(after.countsByExtractor()).toEqual(counts)
    } finally {
      after.close()
    }
  })

  it('refuses coded between steps when the signal aborts and keeps the previous build current', async () => {
    const s = seam()
    expect(
      (
        await runInProcess(s, [
          'init',
          '--source',
          s.source,
          '--target',
          s.target,
          '--owner',
          'acme',
        ])
      ).code,
    ).toBe(0)
    const workspace = loadWorkspace(s.workspace)
    await buildGraph({ workspace, extractors: [stubExtractor], env: s.env })

    const before = openSeamStore(s)
    const previous = before.currentBuild()
    before.close()
    expect(previous).not.toBeNull()

    const controller = new AbortController()
    await expect(
      buildGraph({
        workspace,
        extractors: [stubExtractor],
        env: s.env,
        signal: controller.signal,
        onProgress: () => controller.abort(),
      }),
    ).rejects.toMatchObject({
      code: 'ATLAS_BUILD_CANCELLED',
      message: 'The build was cancelled',
      preserved: expect.stringContaining(`the previous build ${previous?.id.slice(0, 8)}`),
    })

    const after = openSeamStore(s)
    try {
      expect(after.currentBuild()?.id).toBe(previous?.id)
    } finally {
      after.close()
    }
  })

  it('reports extractor issues as warnings and never fails the build', async () => {
    const s = seam()
    expect(
      (
        await runInProcess(s, [
          'init',
          '--source',
          s.source,
          '--target',
          s.target,
          '--owner',
          'acme',
        ])
      ).code,
    ).toBe(0)
    const workspace = loadWorkspace(s.workspace)

    const issuing: Extractor = {
      name: 'issuing-extractor',
      repo: 'agent-desk',
      kind: 'registry',
      run: () => ({
        nodes: [],
        edges: [],
        summary: {},
        issues: [{ path: 'src/app.py', line: 3, message: 'Could not read a thing' }],
      }),
    }

    const summary = await buildGraph({ workspace, extractors: [issuing], env: s.env })

    expect(summary.warnings).toEqual([
      {
        extractor: 'issuing-extractor',
        path: 'src/app.py',
        line: 3,
        message: 'Could not read a thing',
      },
    ])
  })
})

async function workspaceOf(s: Seam): Promise<Workspace> {
  await initWorkspace({ root: s.workspace, source: s.source, target: s.target, owner: 'acme' })
  return loadWorkspace(s.workspace)
}

describe('buildGraph errors', () => {
  it('records a build under a renamed source name from settings', async () => {
    const s = seam()
    const workspace = await workspaceOf(s)
    // Ticket #65: a settings-named pair is the normal case now, so a renamed
    // source records its pin under the configured name, not the built-in one.
    const renamed = {
      ...workspace,
      config: {
        ...workspace.config,
        repositories: workspace.config.repositories.map((repository) =>
          repository.role === 'source' ? { ...repository, name: 'renamed' } : repository,
        ),
      } as unknown as Workspace['config'],
    }
    const summary = await buildGraph({ workspace: renamed, extractors: [], env: s.env })
    expect(summary.repositories.map((repository) => repository.name)).toContain('renamed')
    expect(pinnedCommit(summary.metadata, 'renamed')).not.toBeNull()
  })
})

describe('adapter kind selection', () => {
  function workspaceWith(adapters: Record<string, string>): Workspace {
    const config = workspaceConfigSchema.parse({
      schemaVersion: 1,
      repositories: [
        {
          path: '../legacy-app',
          github: { owner: 'acme', name: 'legacy-app' },
          role: 'source',
          name: 'legacy-app',
        },
        {
          path: '../shiny-app',
          github: { owner: 'acme', name: 'shiny-app' },
          role: 'target',
          name: 'shiny-app',
        },
      ],
      adapters: { substrate: 'graphify', ...adapters },
      runner: 'hermes',
    })
    return workspaceFrom('/tmp/atlas-adapter-kinds', config)
  }

  it('defaults to today implementations for a renamed pair', () => {
    const names = registeredExtractorsFor(workspaceWith({})).map((extractor) => extractor.name)
    expect(names).toEqual([
      'agent-desk-registry',
      'target-registry',
      'source-flows',
      'target-flows',
      'decisions',
    ])
  })

  it('honours a non-default alias kind selection under the renamed pair', () => {
    const extractors = registeredExtractorsFor(
      workspaceWith({ sourceRegistry: 'source-registry-alias', decisions: 'decisions-alias' }),
    )
    expect(extractors.map((extractor) => extractor.name)).toEqual([
      'source-registry-alias',
      'target-registry',
      'source-flows',
      'target-flows',
      'decisions-alias',
    ])
    expect(extractors.map((extractor) => extractor.repo)).toEqual([
      'legacy-app',
      'shiny-app',
      'legacy-app',
      'shiny-app',
      'shiny-app',
    ])
  })

  it('refuses an unknown kind with a coded config error naming it', () => {
    const workspace = workspaceWith({})
    const broken = {
      ...workspace.config,
      adapters: { ...workspace.config.adapters, sourceRegistry: 'bogus-kind' },
    }
    expect(() => registeredExtractorsFor(workspaceFrom(workspace.root, broken))).toThrow(
      /bogus-kind/,
    )
  })
})
