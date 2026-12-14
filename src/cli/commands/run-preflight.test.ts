import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { GraphStore } from '../../core/graph/store.ts'
import { MAX_SLICE_CHARS, planOntologySlices } from '../../swarm/planning.ts'
import { preflight } from '../../swarm/rules.ts'
import type { PreparedRun } from './run-plan.ts'
import { preflightJson, preflightText } from './run-preflight.ts'

/** A prepared run over one slice whose big file crosses the slice cap. */
function preparedWithCappedSlice(): PreparedRun {
  const store = new GraphStore(':memory:')
  const build = store.createBuild({
    builtAt: '2026-12-11T10:00:00.000Z',
    substrate: 'graphify',
    repos: {
      'agent-desk': {
        commit: 'a'.repeat(40),
        exportedAt: '2026-12-11T10:00:00.000Z',
        outcome: 'built',
      },
    },
  })
  store.writeGraph(
    build.id,
    [
      {
        id: 'agent-desk:Screen/main',
        repo: 'agent-desk',
        kind: 'Screen',
        label: 'main',
        file: 'big.ts',
        props: {},
        provenance: 'parsed',
        extractor: 'test',
      },
    ],
    [],
  )
  store.setCurrentBuild(build.id)
  const exportDir = mkdtempSync(join(tmpdir(), 'atlas-preflight-'))
  writeFileSync(join(exportDir, 'big.ts'), 'x'.repeat(35_000))
  const slices = planOntologySlices({
    store,
    task: 'ontology',
    sourceRepository: 'agent-desk',
    sourceExportDir: exportDir,
  })
  store.close()
  const slice = slices[0]
  if (slice === undefined) throw new Error('expected one planned slice')
  return {
    task: 'ontology',
    runner: { name: 'opencode', source: 'preferred', installed: true, adapter: true },
    runnerLabel: 'opencode (preferred)',
    concurrency: 2,
    slices,
    plan: preflight({
      sliceCount: slices.length,
      cached: 0,
      charsToRun: slices.map((entry) =>
        entry.files.reduce((sum, file) => sum + file.text.length, 0),
      ),
    }),
    buildId: build.id,
    sourceLine: 'agent-desk@aaaaaaa',
  } as unknown as PreparedRun
}

describe('run preflight for a capped slice', () => {
  it('marks the slice truncated in text, with the cap never exceeded', () => {
    const prepared = preparedWithCappedSlice()
    const text = preflightText(prepared)
    expect(text).toContain('truncated')
    expect(text).toContain(`chars ${MAX_SLICE_CHARS.toLocaleString('en-US')}/35,000`)
    const slice = prepared.slices[0]
    expect(slice?.report.charsIncluded).toBe(MAX_SLICE_CHARS)
    expect(slice?.report.charsCut).toBe(5000)
  })

  it('surfaces ambiguous auto-link candidates in text and JSON (ticket #148 review)', () => {
    const base = preparedWithCappedSlice()
    const slice = base.slices[0]
    if (slice === undefined) throw new Error('expected one slice')
    const prepared = {
      ...base,
      task: 'mapping',
      excludedMappingEntries: new Set<string>(),
      slices: [
        {
          ...slice,
          key: 'mapping:agent-desk:Item/F-001',
          autoLinkedCandidates: [
            {
              sourceNodeId: 'agent-desk:DataPoint/text',
              targetId: 'nexuus-bot:DataPoint/textA',
              via: ['ports_to'] as const,
              tier: 'tier3' as const,
              ambiguous: true,
              ambiguousReason: 'one source node derives several targets',
            },
          ],
        },
      ],
    } as unknown as PreparedRun
    const text = preflightText(prepared)
    expect(text).toContain('ambiguous')
    expect(text).toContain('one source node derives several targets')
    const payload = JSON.parse(preflightJson(prepared, true)) as {
      ambiguousCandidates: Array<{ targetId: string; ambiguousReason?: string }>
    }
    expect(payload.ambiguousCandidates).toEqual([
      {
        slice: 'mapping:agent-desk:Item/F-001',
        sourceNodeId: 'agent-desk:DataPoint/text',
        targetId: 'nexuus-bot:DataPoint/textA',
        ambiguousReason: 'one source node derives several targets',
      },
    ])
  })

  it('marks the slice truncated in JSON with exact counts', () => {
    const prepared = preparedWithCappedSlice()
    const payload = JSON.parse(preflightJson(prepared, true)) as {
      sliceReports: Array<{
        key: string
        filesIncluded: number
        filesCut: number
        charsIncluded: number
        charsCut: number
        charsWindowCut: number
        truncated: boolean
      }>
    }
    expect(payload.sliceReports).toEqual([
      {
        key: 'ontology:agent-desk:Screen/main',
        filesIncluded: 0,
        aliases: [],
        filesCut: 1,
        charsIncluded: MAX_SLICE_CHARS,
        charsCut: 5000,
        charsWindowCut: 0,
        truncated: true,
        missingPaths: [],
        pastEndCitations: [],
      },
    ])
  })
})
