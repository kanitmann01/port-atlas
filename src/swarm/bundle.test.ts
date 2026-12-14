import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { GraphStore } from '../core/graph/store.ts'
import type { Edge, Node } from '../shared/contracts.ts'
import { nodeIdSchema } from '../shared/ids.ts'
import { type BundlePayload, buildBundle } from './bundle.ts'
import { type PlannedSlice, planOntologySlices } from './planning.ts'

function plannedSlice(overrides: Partial<PlannedSlice> = {}): PlannedSlice {
  return {
    key: 'mining:alpha:Screen/main',
    title: 'Main',
    nodeIds: ['alpha:Screen/main'],
    files: [{ path: 'src/ask.py', text: 'class Ask:\n    pass\n' }],
    report: {
      filesIncluded: 1,
      filesCut: 0,
      charsIncluded: 21,
      charsCut: 0,
      charsWindowCut: 0,
      missingPaths: [],
      pastEndCitations: [],
      truncated: false,
    },
    aliases: [],
    ...overrides,
  }
}

function payloadOf(bundle: { content: string }): BundlePayload {
  return JSON.parse(bundle.content) as BundlePayload
}

describe('bundle node index (ticket #143)', () => {
  it('sends the source node index on a mining bundle', () => {
    const slice = plannedSlice({
      nodeIndex: { ids: ['alpha:File/src/ask.py', 'alpha:Symbol/Ask'], omitted: 0 },
    })
    const payload = payloadOf(buildBundle({ runId: 'run-1', task: 'mining', slice }))
    expect(payload.nodeIndex).toEqual({
      ids: ['alpha:File/src/ask.py', 'alpha:Symbol/Ask'],
      omitted: 0,
    })
    expect(payload.targetNodeIndex).toBeUndefined()
  })

  it('sends both indexes on a mapping bundle', () => {
    const slice = plannedSlice({
      key: 'mapping:alpha:Item/F-001',
      targetFiles: [{ path: 'src/ask.ts', text: 'export class Ask {}\n' }],
      nodeIndex: { ids: ['alpha:File/src/ask.py'], omitted: 2 },
      targetNodeIndex: { ids: ['beta:File/src/ask.ts', 'beta:Symbol/Ask'], omitted: 0 },
    })
    const payload = payloadOf(buildBundle({ runId: 'run-1', task: 'mapping', slice }))
    expect(payload.nodeIndex).toEqual({ ids: ['alpha:File/src/ask.py'], omitted: 2 })
    expect(payload.targetNodeIndex).toEqual({
      ids: ['beta:File/src/ask.ts', 'beta:Symbol/Ask'],
      omitted: 0,
    })
  })

  it('leaves indexes off an ontology bundle', () => {
    const slice = plannedSlice({
      nodeIndex: { ids: ['alpha:File/src/ask.py'], omitted: 0 },
      targetNodeIndex: { ids: ['beta:File/src/ask.ts'], omitted: 0 },
    })
    const payload = payloadOf(buildBundle({ runId: 'run-1', task: 'ontology', slice }))
    expect(payload.nodeIndex).toBeUndefined()
    expect(payload.targetNodeIndex).toBeUndefined()
  })

  it('sends auto-linked candidates and tier availability only on a mapping bundle (ticket #148 review)', () => {
    const slice = plannedSlice({
      key: 'mapping:alpha:Item/F-001',
      targetFiles: [{ path: 'src/ask.ts', text: 'export const text = ask()\n' }],
      autoLinkedCandidates: [
        {
          sourceNodeId: 'alpha:DataPoint/text',
          targetId: 'beta:DataPoint/text',
          via: ['counterpart'],
          tier: 'tier3',
          confidence: 1,
          ambiguous: false,
        },
      ],
      tierAvailability: { source: ['tier2', 'tier3'], target: ['tier2', 'tier3'] },
    })
    const mapping = payloadOf(buildBundle({ runId: 'run-1', task: 'mapping', slice }))
    expect(mapping.autoLinkedCandidates).toEqual(slice.autoLinkedCandidates)
    expect(mapping.tierAvailability).toEqual({
      source: ['tier2', 'tier3'],
      target: ['tier2', 'tier3'],
    })
    for (const task of ['mining', 'ontology'] as const) {
      const payload = payloadOf(buildBundle({ runId: 'run-1', task, slice }))
      expect(payload.autoLinkedCandidates).toBeUndefined()
      expect(payload.tierAvailability).toBeUndefined()
    }
  })

  it('carries the planned slice real ids into a mining bundle end to end', () => {
    const node = (id: string, kind: string, file?: string, line?: number): Node => ({
      id,
      repo: 'alpha',
      kind,
      label: id.split('/').at(-1) ?? id,
      ...(file === undefined ? {} : { file }),
      ...(line === undefined ? {} : { line }),
      props: {},
      provenance: 'parsed',
      extractor: 'test',
    })
    const contains: Edge = {
      id: 'alpha:Screen/main|contains|alpha:File/src/ask.py',
      source: 'alpha:Screen/main',
      target: 'alpha:File/src/ask.py',
      relation: 'contains',
      props: {},
      provenance: 'parsed',
    }
    const store = new GraphStore(':memory:')
    const build = store.createBuild({
      builtAt: '2026-12-13T10:00:00.000Z',
      substrate: 'graphify',
      repos: {
        alpha: {
          commit: 'a'.repeat(40),
          exportedAt: '2026-12-13T10:00:00.000Z',
          outcome: 'built',
        },
      },
    })
    store.writeGraph(
      build.id,
      [
        node('alpha:Screen/main', 'Screen'),
        node('alpha:File/src/ask.py', 'File', 'src/ask.py'),
        node('alpha:Symbol/Ask', 'Symbol', 'src/ask.py', 2),
      ],
      [contains],
    )
    store.setCurrentBuild(build.id)
    const exportDir = mkdtempSync(join(tmpdir(), 'atlas-bundle-'))
    mkdirSync(dirname(join(exportDir, 'src/ask.py')), { recursive: true })
    writeFileSync(join(exportDir, 'src/ask.py'), 'class Ask:\n    pass\n')

    const slices = planOntologySlices({
      store,
      task: 'mining',
      sourceRepository: 'alpha',
      sourceExportDir: exportDir,
    })
    const payload = payloadOf(
      buildBundle({
        runId: 'run-1',
        task: 'mining',
        slice: slices[0] ?? plannedSlice(),
        pair: { sourceName: 'alpha', targetName: 'beta' },
      }),
    )
    expect(payload.nodeIndex?.ids).toEqual(['alpha:File/src/ask.py', 'alpha:Symbol/Ask'])
    for (const id of payload.nodeIndex?.ids ?? []) {
      expect(nodeIdSchema.safeParse(id).success).toBe(true)
    }
    expect(payload.instruction).toContain('alpha:File/')
    expect(payload.instruction).toContain('verbatim')
    store.close()
  })
})
