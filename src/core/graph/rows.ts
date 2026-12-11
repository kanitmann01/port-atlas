import type { Edge, Node, NodeRepo } from '../../shared/contracts.ts'
import type { JsonObject } from '../../shared/json.ts'
import type { Provenance } from '../../shared/vocab.ts'

export interface NodeRow {
  id: string
  repo: string
  kind: string
  label: string
  file: string | null
  line: number | null
  props: string
  provenance: string
  extractor: string
}

export interface EdgeRow {
  id: string
  source: string
  target: string
  relation: string
  props: string
  provenance: string
  confidence: number | null
  evidence: string | null
}

/**
 * Rows map to plain contract objects. Optional columns become absent keys, not
 * `undefined`, so the results satisfy exactOptionalPropertyTypes.
 */
export function rowToNode(row: NodeRow): Node {
  const node: Node = {
    id: row.id,
    repo: row.repo as NodeRepo,
    kind: row.kind,
    label: row.label,
    props: JSON.parse(row.props) as JsonObject,
    provenance: row.provenance as Provenance,
    extractor: row.extractor,
  }
  if (row.file !== null) node.file = row.file
  if (row.line !== null) node.line = row.line
  return node
}

export function rowToEdge(row: EdgeRow): Edge {
  const edge: Edge = {
    id: row.id,
    source: row.source,
    target: row.target,
    relation: row.relation,
    props: JSON.parse(row.props) as JsonObject,
    provenance: row.provenance as Provenance,
  }
  if (row.confidence !== null) edge.confidence = row.confidence
  if (row.evidence !== null) edge.evidence = JSON.parse(row.evidence) as string[]
  return edge
}
