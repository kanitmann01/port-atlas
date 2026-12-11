import { afterEach, describe, expect, it } from 'vitest'
import { createSeam, openSeamStore, type Seam } from '../cli/seam.test-utils.ts'
import { ATLAS_CODES, AtlasError } from '../core/errors.ts'
import { initWorkspace, loadWorkspace, type Workspace } from '../core/workspace/config.ts'
import { buildGraph } from './build.ts'
import type { Extractor, ExtractorResult } from './extractor.ts'
import { statusReport } from './status.ts'

const seams: Seam[] = []

function seam(): Seam {
  const created = createSeam()
  seams.push(created)
  return created
}

afterEach(() => {
  while (seams.length > 0) seams.pop()?.cleanup()
})

async function workspaceOf(s: Seam): Promise<Workspace> {
  await initWorkspace({
    root: s.workspace,
    source: s.source,
    target: s.target,
    owner: 'acme',
  })
  return loadWorkspace(s.workspace)
}

const EMPTY: ExtractorResult = { nodes: [], edges: [], issues: [], summary: {} }

/**
 * A real extractor implementation handed to the build through its registration
 * point. It reads the export, as the registry adapters will, and returns
 * contract nodes and edges.
 */
function probeExtractor(overrides: Partial<Extractor> = {}): Extractor {
  return {
    name: 'probe-registry',
    repo: 'agent-desk',
    kind: 'registry',
    run: ({ commit }) => ({
      nodes: [
        {
          id: 'agent-desk:Screen/probe',
          repo: 'agent-desk',
          kind: 'Screen',
          label: 'Probe screen',
          file: 'src/app.py',
          props: { commit },
          provenance: 'parsed',
          extractor: 'probe-registry',
        },
      ],
      edges: [
        {
          id: 'agent-desk:Screen/probe|renders|agent-desk:Symbol/src_app_py_symbol',
          source: 'agent-desk:Screen/probe',
          target: 'agent-desk:Symbol/src_app_py_symbol',
          relation: 'renders',
          props: {},
          provenance: 'parsed',
        },
      ],
      issues: [{ path: 'src/app.py', line: 1, message: 'probe note' }],
      summary: { screens: 1 },
    }),
    ...overrides,
  }
}

async function catchAtlasError(promise: Promise<unknown>): Promise<AtlasError> {
  try {
    await promise
  } catch (error) {
    if (error instanceof AtlasError) return error
    throw error
  }
  throw new Error('expected an AtlasError')
}

describe('extractor pipeline', () => {
  it('runs extractors in order and loads their nodes and edges with the substrate', async () => {
    const s = seam()
    const workspace = await workspaceOf(s)
    const order: string[] = []
    const first = probeExtractor({
      run: (input) => {
        order.push('first')
        return probeExtractor().run(input)
      },
    })
    const second = probeExtractor({
      name: 'probe-document',
      repo: 'nexuus-bot',
      kind: 'document',
      run: () => {
        order.push('second')
        return {
          ...EMPTY,
          nodes: [
            {
              id: 'nexuus-bot:Doc/readme',
              repo: 'nexuus-bot',
              kind: 'Doc',
              label: 'README',
              props: {},
              provenance: 'parsed',
              extractor: 'probe-document',
            },
          ],
          summary: { docs: 1 },
        }
      },
    })

    const summary = await buildGraph({ workspace, extractors: [first, second], env: s.env })
    expect(order).toEqual(['first', 'second'])
    expect(summary.extractors).toEqual([
      { name: 'probe-registry', repo: 'agent-desk', kind: 'registry', summary: { screens: 1 } },
      { name: 'probe-document', repo: 'nexuus-bot', kind: 'document', summary: { docs: 1 } },
    ])
    expect(summary.warnings).toEqual([
      { extractor: 'probe-registry', path: 'src/app.py', line: 1, message: 'probe note' },
    ])

    const store = openSeamStore(s)
    try {
      expect(store.listNodes({ q: 'Screen/probe' }).nodes.map((node) => node.id)).toEqual([
        'agent-desk:Screen/probe',
      ])
      expect(store.listNodes({ q: 'Doc/readme' }).nodes.map((node) => node.id)).toEqual([
        'nexuus-bot:Doc/readme',
      ])
      // The extractor edge points at a node the substrate produced: one
      // combined load, one integrity check.
      expect(store.getEdgesOf('agent-desk:Screen/probe', 'out')).toHaveLength(1)
    } finally {
      store.close()
    }

    // Known values from the stub fixture: two files give four nodes and three
    // edges per repository, plus one node and one edge per probe extractor.
    expect(summary.byRepo).toEqual({
      'agent-desk': { nodes: 5, edges: 4 },
      'nexuus-bot': { nodes: 5, edges: 3 },
    })
    const report = await statusReport(workspace, { env: s.env })
    expect(report.stale).toBe(false)
    expect(report.repositories.map((repository) => repository.nodes)).toEqual([5, 5])
    expect(report.repositories[0]?.byExtractor).toEqual({
      graphify: { nodes: 4, edges: 3 },
      'probe-registry': { nodes: 1, edges: 1 },
    })
    expect(report.repositories[1]?.byExtractor).toEqual({
      graphify: { nodes: 4, edges: 3 },
      'probe-document': { nodes: 1, edges: 0 },
    })
  })

  it('treats issues as warnings, never as failures', async () => {
    const s = seam()
    const workspace = await workspaceOf(s)
    const noisy = probeExtractor({
      run: () => ({
        ...EMPTY,
        issues: [
          { path: 'src/app.py', line: 3, message: 'first' },
          { path: 'src/util.py', message: 'second' },
        ],
      }),
    })
    const summary = await buildGraph({ workspace, extractors: [noisy], env: s.env })
    expect(summary.warnings).toEqual([
      { extractor: 'probe-registry', path: 'src/app.py', line: 3, message: 'first' },
      { extractor: 'probe-registry', path: 'src/util.py', message: 'second' },
    ])
  })

  it('fails the build with the error anatomy and keeps the previous build current', async () => {
    const s = seam()
    const workspace = await workspaceOf(s)
    const previous = await buildGraph({ workspace, env: s.env })
    const failing = probeExtractor({
      name: 'boom',
      run: () => {
        throw new Error('bad input')
      },
    })

    const error = await catchAtlasError(
      buildGraph({ workspace, extractors: [failing], env: s.env }),
    )
    expect(error.code).toBe(ATLAS_CODES.extractorFailed)
    expect(error.message).toContain('boom')
    expect(error.why).toBe('bad input')
    expect(error.fix).toBeDefined()
    expect(error.preserved).toContain('still current')

    const store = openSeamStore(s)
    try {
      expect(store.currentBuild()?.id).toBe(previous.buildId)
      expect(store.listBuilds()).toHaveLength(1)
    } finally {
      store.close()
    }
  })

  it('rejects an extractor edge with a missing endpoint like the substrate graph', async () => {
    const s = seam()
    const workspace = await workspaceOf(s)
    const previous = await buildGraph({ workspace, env: s.env })
    const dangling = probeExtractor({
      name: 'dangling',
      run: () => ({
        ...EMPTY,
        edges: [
          {
            id: 'agent-desk:Screen/x|renders|agent-desk:Screen/missing',
            source: 'agent-desk:Screen/x',
            target: 'agent-desk:Screen/missing',
            relation: 'renders',
            props: {},
            provenance: 'parsed',
          },
        ],
      }),
    })

    const error = await catchAtlasError(
      buildGraph({ workspace, extractors: [dangling], env: s.env }),
    )
    expect(error.code).toBe(ATLAS_CODES.loadFailed)
    expect(error.why).toContain('reference nodes outside the build')
    expect(error.preserved).toContain('still current')

    const store = openSeamStore(s)
    try {
      expect(store.currentBuild()?.id).toBe(previous.buildId)
      expect(store.listBuilds()).toHaveLength(1)
    } finally {
      store.close()
    }
  })
})
