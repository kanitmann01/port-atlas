import { afterEach, describe, expect, it } from 'vitest'
import type { Edge, Node } from '../../shared/contracts.ts'
import { decisionWithEdges, evidenceForNode } from './queries.ts'
import { GraphStore } from './store.ts'

const FILE = 'nexuus-bot:File/src/a.ts'
const DECISION = 'shared:Decision/D1'
const OTHER = 'shared:Decision/D2'
const DOC = 'nexuus-bot:Doc/docs/engagement/decisions.md'

const FILE_NODE: Node = {
  id: FILE,
  repo: 'nexuus-bot',
  kind: 'File',
  label: 'a.ts',
  props: {},
  provenance: 'parsed',
  extractor: 'graphify',
}
const DECISION_NODE: Node = {
  id: DECISION,
  repo: 'shared',
  kind: 'Decision',
  label: 'D1',
  props: {},
  provenance: 'parsed',
  extractor: 'decisions',
}
const OTHER_NODE: Node = {
  id: OTHER,
  repo: 'shared',
  kind: 'Decision',
  label: 'D2',
  props: {},
  provenance: 'parsed',
  extractor: 'decisions',
}
const DOC_NODE: Node = {
  id: DOC,
  repo: 'nexuus-bot',
  kind: 'Doc',
  label: 'Decisions log',
  props: {},
  provenance: 'parsed',
  extractor: 'decisions',
}

const EDGES: Edge[] = [
  {
    id: 'e1',
    source: FILE,
    target: DECISION,
    relation: 'decided_by',
    props: {},
    provenance: 'parsed',
  },
  {
    id: 'e2',
    source: DECISION,
    target: DOC,
    relation: 'documented_in',
    props: {},
    provenance: 'parsed',
  },
  {
    id: 'e3',
    source: OTHER,
    target: DOC,
    relation: 'documented_in',
    props: {},
    provenance: 'parsed',
  },
]

let store: GraphStore | undefined

function seeded(): GraphStore {
  const opened = new GraphStore(':memory:')
  const build = opened.createBuild({
    builtAt: '2026-12-10T09:30:00.000Z',
    substrate: 'graphify-ts',
    repos: {},
  })
  opened.setCurrentBuild(build.id)
  opened.writeGraph(build.id, [FILE_NODE, DECISION_NODE, OTHER_NODE, DOC_NODE], EDGES)
  store = opened
  return opened
}

afterEach(() => {
  store?.close()
  store = undefined
})

describe('evidenceForNode', () => {
  it('returns the decision that covers a node and the document behind it', () => {
    const facts = evidenceForNode(seeded().database, FILE)

    expect(facts).toEqual({
      nodeId: FILE,
      facts: [
        { relation: 'decided_by', node: DECISION_NODE },
        { relation: 'documented_in', node: DOC_NODE },
      ],
    })
  })
})

describe('decisionWithEdges', () => {
  it('returns one decision with its edges', () => {
    const result = decisionWithEdges(seeded().database, DECISION)

    expect(result).toEqual({
      ok: true,
      decision: { node: DECISION_NODE, edges: [EDGES[0], EDGES[1]] },
    })
  })

  it('rejects an unknown decision id with a typed result', () => {
    const result = decisionWithEdges(seeded().database, 'shared:Decision/D404')

    expect(result).toEqual({
      ok: false,
      code: 'DECISION_NOT_FOUND',
      id: 'shared:Decision/D404',
      message: 'No Decision node with id shared:Decision/D404 in the current build',
    })
  })

  it('rejects a node that is not a decision', () => {
    const result = decisionWithEdges(seeded().database, FILE)

    expect(result).toMatchObject({ ok: false, code: 'DECISION_NOT_FOUND', id: FILE })
  })
})
