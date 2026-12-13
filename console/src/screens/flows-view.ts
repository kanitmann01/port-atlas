import type { GraphNode } from '../api/types.ts'
import { nodeTierLabels } from './port-map-view.ts'

/** One node a flow step names, with the tiers the map routes carry for it. */
export interface FlowStepReference {
  id: string
  label: string
  kind: string
  repo: string
  /** The referenced node as its detail route carries it, when it loaded. */
  node: GraphNode | null
}

/** One flow step in display order, with everything its source step records. */
export interface FlowStepView {
  id: string
  /** The step index prop, or null when the record carries none. */
  index: number | null
  label: string
  references: FlowStepReference[]
  /** Mentioned names that matched no node, kept on the step record. */
  unknownNames: string[]
  /** Mentioned names matched only by case, kept on the step record. */
  caseVariantNames: string[]
}

/** The step index a FlowStep node carries in its props, never its id suffix. */
export function stepIndexOf(node: GraphNode): number | null {
  return typeof node.props.index === 'number' ? node.props.index : null
}

/** Steps in index order: numbered steps first, then by id for ties and gaps. */
export function compareSteps(a: FlowStepView, b: FlowStepView): number {
  const left = a.index ?? Number.POSITIVE_INFINITY
  const right = b.index ?? Number.POSITIVE_INFINITY
  if (left !== right) return left - right
  return a.id.localeCompare(b.id)
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is string => typeof entry === 'string')
}

/** The unmatched mention names a step record keeps when nothing matched. */
export function unknownNamesOf(node: GraphNode): string[] {
  return stringList(node.props.unknown)
}

/** The case-variant mention names a step record keeps beside its exact links. */
export function caseVariantNamesOf(node: GraphNode): string[] {
  if (!Array.isArray(node.props.caseVariants)) return []
  const names: string[] = []
  for (const entry of node.props.caseVariants) {
    if (entry !== null && typeof entry === 'object' && 'name' in entry) {
      const name = (entry as { name: unknown }).name
      if (typeof name === 'string') names.push(name)
    }
  }
  return names
}

/**
 * The tier words for one referenced node, from the tiers field the map routes
 * compute server-side (the list route field landed by ticket 101, carried by
 * the detail route for a by-id read). No tier is ever inferred from the node
 * kind here: a node with no tiers reads as unknown, in words only.
 */
export function referenceTierLabels(reference: FlowStepReference): string[] {
  if (reference.node === null) return []
  return nodeTierLabels(reference.node)
}

/** The shown count for the picker, against the active search when there is one. */
export function pickerCountText(loaded: number, total: number, q: string): string {
  if (loaded < total) {
    const where = q === '' ? '' : ` matching "${q}"`
    return `Showing ${loaded} of ${total} flows${where}`
  }
  if (q === '') return `${loaded} of ${total} flows`
  return `${loaded} of ${total} flows match "${q}"`
}
