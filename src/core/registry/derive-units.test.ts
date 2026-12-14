import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Edge, Node, PortItem } from '../../shared/contracts.ts'
import { advisorScopeForItem } from '../../swarm/planning.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { GraphStore } from '../graph/store.ts'
import { enqueueItem, loadQueueRecord } from '../queue/store.ts'
import {
  deriveMigrationUnit,
  loadSelectionGraph,
  type SelectionGraphSource,
} from './derive-units.ts'
import { featureCoverage, loadFeatures, saveFeatures } from './features.ts'
import { recordItemSkip } from './item-writes.ts'
import { loadPortItems, savePortItem } from './items.ts'
import { seedTier0Items } from './seed.ts'

const ISO = '2026-12-13T00:00:00.000Z'
const REPO = 'legacy-app'

const dirs: string[] = []

function throwawayRegistry(): string {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-derive-'))
  dirs.push(dir)
  return join(dir, 'registry')
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function node(fields: Partial<Node> & { id: string; kind: Node['kind'] }): Node {
  return {
    repo: fields.id.slice(0, fields.id.indexOf(':')),
    label: fields.id,
    props: {},
    provenance: 'parsed',
    extractor: 'fixture',
    ...fields,
  }
}

const capability = node({
  id: `${REPO}:Capability/ask`,
  kind: 'Capability',
  label: 'Ask',
  file: 'src/ask.py',
  props: { section: 'ask' },
})
const askFile = node({
  id: `${REPO}:File/src/ask.py`,
  kind: 'File',
  label: 'ask.py',
  file: 'src/ask.py',
  line: 1,
})
const send = node({
  id: `${REPO}:Symbol/send`,
  kind: 'Symbol',
  label: 'send',
  file: 'src/ask.py',
  line: 10,
})
const store = node({
  id: `${REPO}:Symbol/store`,
  kind: 'Symbol',
  label: 'store',
  file: 'src/ask.py',
  line: 20,
})
const textPoint = node({
  id: `${REPO}:DataPoint/text`,
  kind: 'DataPoint',
  label: 'text',
  file: 'src/ask.py',
  line: 12,
})
const otherFile = node({
  id: `${REPO}:File/src/other.py`,
  kind: 'File',
  label: 'other.py',
  file: 'src/other.py',
  line: 1,
})
const otherSymbol = node({
  id: `${REPO}:Symbol/other`,
  kind: 'Symbol',
  label: 'other',
  file: 'src/other.py',
  line: 5,
})
const orphan = node({
  id: `${REPO}:Symbol/orphan`,
  kind: 'Symbol',
  label: 'orphan',
})

const NODES: Node[] = [capability, askFile, send, store, textPoint, otherFile, otherSymbol, orphan]

const contains = (source: string, target: string): Edge => ({
  id: `e-${source}-${target}`,
  source,
  target,
  relation: 'contains',
  props: {},
  provenance: 'parsed',
})

const EDGES: Edge[] = [
  contains(capability.id, askFile.id),
  contains(askFile.id, send.id),
  contains(askFile.id, store.id),
  contains(askFile.id, textPoint.id),
  contains(otherFile.id, otherSymbol.id),
]

const ASK_UNIT_NODES = [
  `${REPO}:DataPoint/text`,
  `${REPO}:File/src/ask.py`,
  `${REPO}:Symbol/send`,
  `${REPO}:Symbol/store`,
]
const ASK_UNIT_KEY = `file:${REPO}:src/ask.py`

function gateCriteria() {
  return {
    revision: 1,
    entries: [
      {
        id: 'ask-works',
        tier: 'tier2' as const,
        currentBehaviour: 'Ask sends the question',
        expectedBehaviour: 'Ask sends the question',
        evidence: [`${REPO}:File/src/ask.py`],
      },
    ],
    advisorNotes: [],
    approval: { revision: 1, by: 'owner', at: ISO },
  }
}

function plainItem(fields: Partial<PortItem> & { id: string }): PortItem {
  return {
    schemaVersion: 1,
    title: `Item ${fields.id}`,
    area: 'ask',
    parity: 'none',
    sourceNodeIds: [],
    links: [],
    tickets: [],
    ...fields,
  }
}

function expectCode(fn: () => unknown, code: string): AtlasError {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(AtlasError)
    expect((error as AtlasError).code).toBe(code)
    return error as AtlasError
  }
  throw new Error('expected the call to refuse')
}

describe('migration unit derivation (ticket #146)', () => {
  it('derives the identical unit from the File node, an inner Symbol, and an intra-file feature', () => {
    const selections: Array<Partial<Parameters<typeof deriveMigrationUnit>[0]>> = [
      { selectedNodeIds: [askFile.id] },
      { selectedNodeIds: [send.id] },
      { selectedNodeIds: [textPoint.id] },
    ]
    for (const selection of selections) {
      const registryDir = throwawayRegistry()
      const result = deriveMigrationUnit({
        registryDir,
        sourceRepo: REPO,
        nodes: NODES,
        edges: EDGES,
        ...selection,
      })
      expect(result).toEqual({
        kind: 'unit',
        itemId: 'F-001',
        unitKey: ASK_UNIT_KEY,
        sourceNodeIds: ASK_UNIT_NODES,
      })
      const item = loadPortItems(registryDir)[0] as PortItem
      expect(item.unitKey).toBe(ASK_UNIT_KEY)
      expect(item.title).toBe('ask.py')
      // The capability ancestor section wins over the module area.
      expect(item.area).toBe('ask')
      expect(item.tierPointers).toEqual([
        {
          tier: 'tier2',
          pointer: `${REPO}:src/ask.py:12`,
          sourceNodeId: `${REPO}:DataPoint/text`,
        },
      ])
      expect(item.evidence).toEqual([`${REPO}:src/ask.py:12`])
      // The Capability citing the same file is a rollup: never owned.
      expect(item.sourceNodeIds).not.toContain(capability.id)
    }

    // Via a discovered feature naming intra-file nodes.
    const registryDir = throwawayRegistry()
    saveFeatures(registryDir, [
      {
        id: 'DF-001',
        signature: 'tier2|ask pipeline|legacy-app:Symbol/send',
        tier: 'tier2',
        title: 'Ask pipeline',
        area: 'ask',
        sourceNodeIds: [send.id],
        evidence: [`${REPO}:src/ask.py:10`],
        confidence: 0.8,
        proposalKey: 'run-x/P-001',
        acceptedAt: ISO,
        acceptedBy: 'owner',
      },
    ])
    const viaFeature = deriveMigrationUnit({
      registryDir,
      sourceRepo: REPO,
      nodes: NODES,
      edges: EDGES,
      featureIds: ['DF-001'],
    })
    expect(viaFeature).toEqual({
      kind: 'unit',
      itemId: 'F-001',
      unitKey: ASK_UNIT_KEY,
      sourceNodeIds: ASK_UNIT_NODES,
    })

    // Idempotent: deriving again returns the same item, written once.
    const again = deriveMigrationUnit({
      registryDir,
      sourceRepo: REPO,
      nodes: NODES,
      edges: EDGES,
      selectedNodeIds: [send.id],
    })
    expect(again).toEqual(viaFeature)
    expect(loadPortItems(registryDir)).toHaveLength(1)
  })

  it('scopes the advisor to exactly one module for a derived item', () => {
    const root = mkdtempSync(join(tmpdir(), 'atlas-derive-scope-'))
    dirs.push(root)
    const registryDir = join(root, 'registry')
    const exportDir = join(root, 'export')
    mkdirSync(join(exportDir, 'src'), { recursive: true })
    writeFileSync(join(exportDir, 'src', 'ask.py'), 'def send():\n    pass\n', 'utf8')
    const store = new GraphStore(join(root, 'graph.sqlite'))
    try {
      const build = store.createBuild({
        builtAt: ISO,
        substrate: 'graphify',
        repos: { [REPO]: { commit: 'aaaaaaa111', exportedAt: ISO } },
      })
      store.writeGraph(build.id, NODES, EDGES)
      store.setCurrentBuild(build.id)
      const result = deriveMigrationUnit({
        registryDir,
        sourceRepo: REPO,
        nodes: NODES,
        edges: EDGES,
        selectedNodeIds: [send.id],
      })
      if (result.kind !== 'unit') throw new Error('expected one unit')
      const item = loadPortItems(registryDir).find((entry) => entry.id === result.itemId)
      if (item === undefined) throw new Error('derived item missing')
      const scope = advisorScopeForItem({ store, sourceExportDir: exportDir, item })
      expect(scope.modules).toHaveLength(1)
      expect(scope.files.map((file) => file.path)).toEqual(['src/ask.py'])
    } finally {
      store.close()
    }
  })

  it('returns per-file candidates for a cross-file selection and writes nothing', () => {
    const registryDir = throwawayRegistry()
    saveFeatures(registryDir, [
      {
        id: 'DF-001',
        signature: 'tier2|both files|legacy-app:Symbol/send,legacy-app:Symbol/other',
        tier: 'tier2',
        title: 'Both files',
        area: 'ask',
        sourceNodeIds: [send.id, otherSymbol.id],
        evidence: [`${REPO}:src/ask.py:10`],
        confidence: 0.7,
        proposalKey: 'run-x/P-001',
        acceptedAt: ISO,
        acceptedBy: 'owner',
      },
    ])
    const result = deriveMigrationUnit({
      registryDir,
      sourceRepo: REPO,
      nodes: NODES,
      edges: EDGES,
      featureIds: ['DF-001'],
    })
    expect(result).toEqual({
      kind: 'candidates',
      units: [
        { unitKey: ASK_UNIT_KEY, file: 'src/ask.py', nodeCount: 4 },
        {
          unitKey: `file:${REPO}:src/other.py`,
          file: 'src/other.py',
          nodeCount: 2,
        },
      ],
    })
    expect(loadPortItems(registryDir)).toEqual([])
  })

  it('refuses a partial overlap with a non-skipped item, writing nothing; a skipped item releases its nodes', () => {
    const registryDir = throwawayRegistry()
    savePortItem(registryDir, plainItem({ id: 'F-001', sourceNodeIds: [send.id] }))
    const refused = expectCode(
      () =>
        deriveMigrationUnit({
          registryDir,
          sourceRepo: REPO,
          nodes: NODES,
          edges: EDGES,
          selectedNodeIds: [askFile.id],
        }),
      ATLAS_CODES.itemDeriveConflict,
    )
    expect(refused.message).toContain('F-001')
    expect(refused.why).toContain(send.id)
    expect(loadPortItems(registryDir).map((item) => item.id)).toEqual(['F-001'])

    // Skip the overlapping legacy item by decision reference: nodes release.
    const skipped = throwawayRegistry()
    savePortItem(
      skipped,
      plainItem({ id: 'F-001', sourceNodeIds: [send.id], decisionRefs: ['decision-9'] }),
    )
    const derived = deriveMigrationUnit({
      registryDir: skipped,
      sourceRepo: REPO,
      nodes: NODES,
      edges: EDGES,
      selectedNodeIds: [askFile.id],
    })
    expect(derived.kind).toBe('unit')
    expect(loadPortItems(skipped)).toHaveLength(2)
  })

  it('refuses derivation over locked items (criteria, links, tickets) and returns an exact unitKey match even when locked', () => {
    const lockedVariants: Array<Partial<PortItem>> = [
      { criteria: gateCriteria() },
      {
        links: [
          {
            targetId: 'nexuus-bot:File/src/ask.py',
            parity: 'none',
            provenance: 'parsed',
          },
        ],
      },
      { tickets: [{ number: 7, kind: 'issue' }] },
      {
        proof: {
          behaviourChecks: [],
          tiers: [],
          exceptions: [],
        },
      },
    ]
    for (const locked of lockedVariants) {
      const registryDir = throwawayRegistry()
      savePortItem(registryDir, plainItem({ id: 'F-001', sourceNodeIds: [send.id], ...locked }))
      expectCode(
        () =>
          deriveMigrationUnit({
            registryDir,
            sourceRepo: REPO,
            nodes: NODES,
            edges: EDGES,
            selectedNodeIds: [askFile.id],
          }),
        ATLAS_CODES.itemDeriveConflict,
      )
      expect(loadPortItems(registryDir)).toHaveLength(1)
    }

    // Exact unitKey match: idempotent return, even once criteria lock it.
    const registryDir = throwawayRegistry()
    const first = deriveMigrationUnit({
      registryDir,
      sourceRepo: REPO,
      nodes: NODES,
      edges: EDGES,
      selectedNodeIds: [send.id],
    })
    if (first.kind !== 'unit') throw new Error('expected one unit')
    const stored = loadPortItems(registryDir)[0] as PortItem
    savePortItem(registryDir, { ...stored, criteria: gateCriteria() })
    const again = deriveMigrationUnit({
      registryDir,
      sourceRepo: REPO,
      nodes: NODES,
      edges: EDGES,
      selectedNodeIds: [askFile.id],
    })
    expect(again).toEqual(first)
    expect(loadPortItems(registryDir)).toHaveLength(1)
  })

  it('refuses derivation over a queued item', () => {
    const registryDir = throwawayRegistry()
    const blocker = savePortItem(
      registryDir,
      plainItem({ id: 'F-001', sourceNodeIds: [send.id], criteria: gateCriteria() }),
    )
    enqueueItem({ registryDir, itemId: blocker.id, now: () => new Date(ISO) })
    expect(loadQueueRecord(registryDir).entries.map((entry) => entry.itemId)).toEqual(['F-001'])
    expectCode(
      () =>
        deriveMigrationUnit({
          registryDir,
          sourceRepo: REPO,
          nodes: NODES,
          edges: EDGES,
          selectedNodeIds: [askFile.id],
        }),
      ATLAS_CODES.itemDeriveConflict,
    )
  })

  it('hangs a derived unit under the untouched seeded capability item, and the queue refuses parent after child', () => {
    const registryDir = throwawayRegistry()
    const seeded = seedTier0Items({
      registryDir,
      sourceRepo: REPO,
      capabilities: [capability],
    })
    expect(seeded.createdIds).toEqual(['F-001'])
    const result = deriveMigrationUnit({
      registryDir,
      sourceRepo: REPO,
      nodes: NODES,
      edges: EDGES,
      selectedNodeIds: [send.id],
    })
    if (result.kind !== 'unit') throw new Error('expected one unit')
    const items = loadPortItems(registryDir)
    const child = items.find((item) => item.id === result.itemId) as PortItem
    expect(child.parentId).toBe('F-001')
    expect(child.unitKey).toBe(ASK_UNIT_KEY)

    // Queue the child (gate-approved); the seeded parent then refuses:
    // ancestor/descendant exclusivity, even though the nodes are disjoint.
    savePortItem(registryDir, { ...child, criteria: gateCriteria() })
    const parent = items.find((item) => item.id === 'F-001') as PortItem
    savePortItem(registryDir, { ...parent, criteria: gateCriteria() })
    enqueueItem({ registryDir, itemId: child.id, now: () => new Date(ISO) })
    const refused = expectCode(
      () => enqueueItem({ registryDir, itemId: 'F-001', now: () => new Date(ISO) }),
      ATLAS_CODES.queueSourceOverlap,
    )
    expect(refused.message).toContain(child.id)
  })

  it('refuses unknown selections and rollup-only selections writing nothing', () => {
    const registryDir = throwawayRegistry()
    expectCode(
      () =>
        deriveMigrationUnit({
          registryDir,
          sourceRepo: REPO,
          nodes: NODES,
          edges: EDGES,
          selectedNodeIds: ['legacy-app:Symbol/nope'],
        }),
      ATLAS_CODES.itemDeriveInvalid,
    )
    expectCode(
      () =>
        deriveMigrationUnit({
          registryDir,
          sourceRepo: REPO,
          nodes: NODES,
          edges: EDGES,
          featureIds: ['DF-999'],
        }),
      ATLAS_CODES.itemDeriveInvalid,
    )
    expectCode(
      () =>
        deriveMigrationUnit({
          registryDir,
          sourceRepo: REPO,
          nodes: NODES,
          edges: EDGES,
          selectedNodeIds: [capability.id],
        }),
      ATLAS_CODES.itemDeriveInvalid,
    )
    expectCode(
      () => deriveMigrationUnit({ registryDir, sourceRepo: REPO, nodes: NODES, edges: EDGES }),
      ATLAS_CODES.itemDeriveInvalid,
    )
    expect(loadPortItems(registryDir)).toEqual([])
    expect(loadFeatures(registryDir)).toEqual([])
  })

  it('derives a singleton unit for a node with no file and no containing File', () => {
    const registryDir = throwawayRegistry()
    const result = deriveMigrationUnit({
      registryDir,
      sourceRepo: REPO,
      nodes: NODES,
      edges: EDGES,
      selectedNodeIds: [orphan.id],
    })
    expect(result).toEqual({
      kind: 'unit',
      itemId: 'F-001',
      unitKey: `node:${orphan.id}`,
      sourceNodeIds: [orphan.id],
    })
    expect(loadPortItems(registryDir)[0]?.title).toBe('orphan')
  })

  it('leaves a cross-file feature partially covered after deriving one file unit, and never pulls the feature into the unit', () => {
    const registryDir = throwawayRegistry()
    const features = [
      {
        id: 'DF-001',
        signature: 'tier2|both files|legacy-app:Symbol/other,legacy-app:Symbol/send',
        tier: 'tier2' as const,
        title: 'Both files',
        area: 'ask',
        sourceNodeIds: [send.id, otherSymbol.id],
        evidence: [`${REPO}:src/ask.py:10`],
        confidence: 0.7,
        proposalKey: 'run-x/P-001',
        acceptedAt: ISO,
        acceptedBy: 'owner',
      },
    ]
    saveFeatures(registryDir, features)
    const result = deriveMigrationUnit({
      registryDir,
      sourceRepo: REPO,
      nodes: NODES,
      edges: EDGES,
      selectedNodeIds: [askFile.id],
    })
    if (result.kind !== 'unit') throw new Error('expected one unit')
    const item = loadPortItems(registryDir)[0] as PortItem
    // The feature's other-file node is not pulled into the unit.
    expect(item.sourceNodeIds).not.toContain(otherSymbol.id)
    const coverage = featureCoverage(features, loadPortItems(registryDir))
    expect(coverage).toEqual([
      {
        featureId: 'DF-001',
        status: 'partially-covered',
        coveredNodeIds: [send.id],
        uncoveredNodeIds: [otherSymbol.id],
      },
    ])
  })

  it('attaches parentId to a locked seeded parent queued first, and the queue refuses the child second (review critical 1)', () => {
    const registryDir = throwawayRegistry()
    seedTier0Items({ registryDir, sourceRepo: REPO, capabilities: [capability] })
    const parent = loadPortItems(registryDir)[0] as PortItem
    // Lock the parent fully: approved criteria and a queue entry.
    savePortItem(registryDir, { ...parent, criteria: gateCriteria() })
    enqueueItem({ registryDir, itemId: parent.id, now: () => new Date(ISO) })

    const result = deriveMigrationUnit({
      registryDir,
      sourceRepo: REPO,
      nodes: NODES,
      edges: EDGES,
      selectedNodeIds: [send.id],
    })
    if (result.kind !== 'unit') throw new Error('expected one unit')
    const child = loadPortItems(registryDir).find((item) => item.id === result.itemId) as PortItem
    expect(child.parentId).toBe(parent.id)

    savePortItem(registryDir, { ...child, criteria: gateCriteria() })
    const refused = expectCode(
      () => enqueueItem({ registryDir, itemId: child.id, now: () => new Date(ISO) }),
      ATLAS_CODES.queueSourceOverlap,
    )
    expect(refused.message).toContain(parent.id)
    expect(loadQueueRecord(registryDir).entries.map((entry) => entry.itemId)).toEqual([parent.id])
  })

  it('re-derives a fresh unit when only a skipped item carries the unitKey (review critical 2)', () => {
    const registryDir = throwawayRegistry()
    const first = deriveMigrationUnit({
      registryDir,
      sourceRepo: REPO,
      nodes: NODES,
      edges: EDGES,
      selectedNodeIds: [send.id],
    })
    if (first.kind !== 'unit') throw new Error('expected one unit')
    recordItemSkip({
      registryDir,
      itemId: first.itemId,
      decisionRef: 'decision-42',
      by: 'owner',
    })

    const second = deriveMigrationUnit({
      registryDir,
      sourceRepo: REPO,
      nodes: NODES,
      edges: EDGES,
      selectedNodeIds: [askFile.id],
    })
    expect(second).toEqual({
      kind: 'unit',
      itemId: 'F-002',
      unitKey: ASK_UNIT_KEY,
      sourceNodeIds: ASK_UNIT_NODES,
    })
    expect(loadPortItems(registryDir).map((item) => [item.id, item.unitKey])).toEqual([
      ['F-001', ASK_UNIT_KEY],
      ['F-002', ASK_UNIT_KEY],
    ])

    // A third derivation returns the live unit, not the skipped trap.
    const third = deriveMigrationUnit({
      registryDir,
      sourceRepo: REPO,
      nodes: NODES,
      edges: EDGES,
      selectedNodeIds: [store.id],
    })
    expect(third).toEqual(second)
    expect(loadPortItems(registryDir)).toHaveLength(2)
  })

  it('owns a fileless symbol contained by the file node (review important 4)', () => {
    const fileless = node({
      id: `${REPO}:Symbol/fileless`,
      kind: 'Symbol',
      label: 'fileless',
    })
    const registryDir = throwawayRegistry()
    const result = deriveMigrationUnit({
      registryDir,
      sourceRepo: REPO,
      nodes: [...NODES, fileless],
      edges: [...EDGES, contains(askFile.id, fileless.id)],
      selectedNodeIds: [askFile.id],
    })
    expect(result.kind).toBe('unit')
    if (result.kind !== 'unit') return
    expect(result.sourceNodeIds).toContain(fileless.id)
    expect(result.sourceNodeIds).toEqual([...ASK_UNIT_NODES, fileless.id].sort())
  })

  it('loads only the bounded selection subset from a graph source (review critical 3)', () => {
    const registryDir = throwawayRegistry()
    const unrelated: Node[] = Array.from({ length: 60 }, (_, index) =>
      node({
        id: `${REPO}:Symbol/unrelated-${index}`,
        kind: 'Symbol',
        label: `unrelated-${index}`,
        file: `src/other-${index}.py`,
        line: 1,
      }),
    )
    const allNodes = [...NODES, ...unrelated]
    const allEdges = EDGES
    const listCalls: Array<{ repo: string; file?: string }> = []
    const edgeCalls: string[] = []
    const source: SelectionGraphSource = {
      getNodes: (ids) => allNodes.filter((candidate) => ids.includes(candidate.id)),
      listNodes: (filter) => {
        listCalls.push({
          repo: filter.repo,
          ...(filter.file === undefined ? {} : { file: filter.file }),
        })
        const rows = allNodes
          .filter(
            (candidate) =>
              candidate.repo === filter.repo &&
              (filter.file === undefined || candidate.file === filter.file),
          )
          .sort((a, b) => (a.id < b.id ? -1 : 1))
        const offset = filter.offset ?? 0
        const limit = filter.limit ?? rows.length
        return { nodes: rows.slice(offset, offset + limit), total: rows.length }
      },
      getEdgesOf: (nodeId, direction) => {
        edgeCalls.push(nodeId)
        return allEdges.filter(
          (edge) =>
            (direction === 'out' && edge.source === nodeId) ||
            (direction === 'in' && edge.target === nodeId) ||
            (direction !== 'in' &&
              direction !== 'out' &&
              (edge.source === nodeId || edge.target === nodeId)),
        )
      },
    }

    const graph = loadSelectionGraph(source, {
      registryDir,
      sourceRepo: REPO,
      selectedNodeIds: [send.id],
    })
    // Bounded: every listNodes call carries an exact file filter, and edge
    // probes stay within the selection, its file and the ancestor climb.
    expect(listCalls.length).toBeGreaterThan(0)
    expect(listCalls.every((call) => call.file === 'src/ask.py')).toBe(true)
    expect(edgeCalls.length).toBeLessThan(15)
    expect(graph.nodes.map((candidate) => candidate.id)).not.toContain(unrelated[0]?.id)
    expect(graph.nodes.map((candidate) => candidate.id)).toContain(send.id)

    // The bounded subset is sufficient: derivation over it yields the unit.
    const result = deriveMigrationUnit({
      registryDir,
      sourceRepo: REPO,
      nodes: graph.nodes,
      edges: graph.edges,
      selectedNodeIds: [send.id],
    })
    expect(result).toEqual({
      kind: 'unit',
      itemId: 'F-001',
      unitKey: ASK_UNIT_KEY,
      sourceNodeIds: ASK_UNIT_NODES,
    })
  })

  it('persists unambiguous deterministic auto-links on a newly derived unit (ticket #148)', () => {
    const registryDir = throwawayRegistry()
    const targetPoint = node({
      id: 'new-app:DataPoint/text',
      kind: 'DataPoint',
      label: 'text',
      file: 'src/ask.ts',
      line: 4,
      props: { tier: 'tier3', counterpart: textPoint.id },
    })
    const linkedPoint = {
      ...textPoint,
      props: { tier: 'tier3', counterpart: targetPoint.id },
    }
    const nodes = [askFile, send, linkedPoint, targetPoint]
    const edges: Edge[] = [
      contains(askFile.id, send.id),
      contains(askFile.id, linkedPoint.id),
      {
        id: `${linkedPoint.id}|ports_to|${targetPoint.id}`,
        source: linkedPoint.id,
        target: targetPoint.id,
        relation: 'ports_to',
        props: { tier: 'tier3' },
        provenance: 'parsed',
        confidence: 0.8,
      },
    ]
    const result = deriveMigrationUnit({
      registryDir,
      sourceRepo: REPO,
      nodes,
      edges,
      selectedNodeIds: [send.id],
    })
    if (result.kind !== 'unit') throw new Error('expected one unit')
    const item = loadPortItems(registryDir).find((candidate) => candidate.id === result.itemId)
    expect(item?.links).toEqual([
      { targetId: targetPoint.id, parity: 'none', provenance: 'parsed', confidence: 0.8 },
    ])
  })

  it('does not persist ambiguous auto-link candidates on a newly derived unit', () => {
    const registryDir = throwawayRegistry()
    const targetA = node({
      id: 'new-app:DataPoint/textA',
      kind: 'DataPoint',
      label: 'textA',
      file: 'src/a.ts',
      line: 1,
    })
    const targetB = node({
      id: 'new-app:DataPoint/textB',
      kind: 'DataPoint',
      label: 'textB',
      file: 'src/b.ts',
      line: 1,
    })
    const nodes = [askFile, send, textPoint, targetA, targetB]
    const edges: Edge[] = [
      contains(askFile.id, send.id),
      contains(askFile.id, textPoint.id),
      {
        id: `${textPoint.id}|ports_to|${targetA.id}`,
        source: textPoint.id,
        target: targetA.id,
        relation: 'ports_to',
        props: { tier: 'tier3' },
        provenance: 'parsed',
      },
      {
        id: `${textPoint.id}|ports_to|${targetB.id}`,
        source: textPoint.id,
        target: targetB.id,
        relation: 'ports_to',
        props: { tier: 'tier3' },
        provenance: 'parsed',
      },
    ]
    const result = deriveMigrationUnit({
      registryDir,
      sourceRepo: REPO,
      nodes,
      edges,
      selectedNodeIds: [send.id],
    })
    if (result.kind !== 'unit') throw new Error('expected one unit')
    const item = loadPortItems(registryDir).find((candidate) => candidate.id === result.itemId)
    expect(item?.links).toEqual([])
  })
})
