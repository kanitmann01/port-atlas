import type { Edge, Node } from '../../shared/contracts.ts'
import type { SqliteDb } from './db.ts'
import type { EdgeRow, NodeRow } from './rows.ts'
import { rowToEdge, rowToNode } from './rows.ts'
import { CURRENT_BUILD_KEY } from './store.ts'

/** The relations that tie code to the decisions and documents covering it. */
const EVIDENCE_RELATIONS = ['decided_by', 'documented_in'] as const

/** One Decision or Doc connected to a node, with the relation that connects it. */
export interface EvidenceFact {
  relation: string
  node: Node
}

export interface NodeEvidence {
  nodeId: string
  /** The Decision and Doc nodes covering it, by relation then id. */
  facts: EvidenceFact[]
}

/** A decision with every edge that touches it. */
export interface DecisionMap {
  node: Node
  edges: Edge[]
}

/** The typed outcome of looking a decision up by id. */
export type DecisionLookup =
  | { ok: true; decision: DecisionMap }
  | { ok: false; code: 'DECISION_NOT_FOUND'; id: string; message: string }

function currentBuildId(db: SqliteDb): string | null {
  const row = db.prepare('SELECT value FROM app_state WHERE key = ?').get(CURRENT_BUILD_KEY) as
    | { value: string }
    | undefined
  return row?.value ?? null
}

function nodeById(db: SqliteDb, buildId: string, id: string): Node | null {
  const row = db.prepare('SELECT * FROM nodes WHERE build_id = ? AND id = ?').get(buildId, id) as
    | NodeRow
    | undefined
  return row === undefined ? null : rowToNode(row)
}

function edgesTouching(
  db: SqliteDb,
  buildId: string,
  nodeId: string,
  relations: readonly string[],
): Edge[] {
  const filter =
    relations.length === 0 ? '' : ` AND relation IN (${relations.map(() => '?').join(', ')})`
  const rows = db
    .prepare(
      `SELECT * FROM edges WHERE build_id = ? AND (source = ? OR target = ?)${filter} ORDER BY id`,
    )
    .all(buildId, nodeId, nodeId, ...relations) as EdgeRow[]
  return rows.map(rowToEdge)
}

function addFact(
  db: SqliteDb,
  buildId: string,
  facts: Map<string, EvidenceFact>,
  relation: string,
  nodeId: string,
): void {
  const key = `${relation}|${nodeId}`
  if (facts.has(key)) return
  const node = nodeById(db, buildId, nodeId)
  if (node !== null) facts.set(key, { relation, node })
}

function byRelationThenId(left: EvidenceFact, right: EvidenceFact): number {
  if (left.relation !== right.relation) return left.relation < right.relation ? -1 : 1
  if (left.node.id === right.node.id) return 0
  return left.node.id < right.node.id ? -1 : 1
}

/**
 * What decides, documents or exempts a node: the Decision and Doc nodes
 * connected to it by `decided_by` or `documented_in`, plus each decision's own
 * documents. Empty for an unknown node or an empty workspace.
 */
export function evidenceForNode(db: SqliteDb, nodeId: string): NodeEvidence {
  const buildId = currentBuildId(db)
  if (buildId === null) return { nodeId, facts: [] }
  const facts = new Map<string, EvidenceFact>()
  for (const edge of edgesTouching(db, buildId, nodeId, EVIDENCE_RELATIONS)) {
    addFact(db, buildId, facts, edge.relation, edge.source === nodeId ? edge.target : edge.source)
  }
  for (const fact of [...facts.values()]) {
    if (fact.node.kind !== 'Decision') continue
    for (const edge of edgesTouching(db, buildId, fact.node.id, ['documented_in'])) {
      if (edge.source === fact.node.id) addFact(db, buildId, facts, edge.relation, edge.target)
    }
  }
  return { nodeId, facts: [...facts.values()].sort(byRelationThenId) }
}

/**
 * One decision with its edges, for the map query. An id that is not a
 * Decision in the current build is a typed not-found carrying a code, so a
 * skip record that cites an unknown decision is rejected rather than empty.
 */
export function decisionWithEdges(db: SqliteDb, decisionId: string): DecisionLookup {
  const buildId = currentBuildId(db)
  const node = buildId === null ? null : nodeById(db, buildId, decisionId)
  if (buildId === null || node === null || node.kind !== 'Decision') {
    return {
      ok: false,
      code: 'DECISION_NOT_FOUND',
      id: decisionId,
      message: `No Decision node with id ${decisionId} in the current build`,
    }
  }
  return { ok: true, decision: { node, edges: edgesTouching(db, buildId, decisionId, []) } }
}
