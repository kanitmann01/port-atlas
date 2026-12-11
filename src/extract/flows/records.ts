import type { Edge, Node } from '../../shared/contracts.ts'
import type { DocumentedFlow, FlowStep, Mention } from './shapes.ts'
import { type FlowVocabulary, nodeIdFor } from './vocabulary.ts'

/** What one flow contributed to the graph, for the build summary. */
export interface FlowRecordCounts {
  flows: number
  steps: number
  screenLinks: number
  actionLinks: number
  caseVariants: number
  unknownMentions: number
}

export interface FlowRecords {
  nodes: Node[]
  edges: Edge[]
  counts: FlowRecordCounts
  /** The unknown names in step order, one entry per mention. */
  unknown: string[]
}

/** A step's node id: the flow's id with FlowStep for Flow, then the step index. */
export function stepIdOf(flowId: string, index: number): string {
  return `${flowId.replace(':Flow/', ':FlowStep/')}/${index}`
}

/**
 * One documented flow as graph records: the Flow node, its FlowStep nodes with
 * `step_of` edges, and a `references` edge for every step mention that names a
 * Screen or Action exactly. A case variant and an unknown name get no edge;
 * they stay on the step node's props so nothing is lost.
 */
export function flowRecords(
  flow: DocumentedFlow,
  vocabulary: FlowVocabulary,
  extractor: string,
): FlowRecords {
  const nodes: Node[] = [flowNode(flow, extractor)]
  const edges: Edge[] = []
  const counts: FlowRecordCounts = {
    flows: 1,
    steps: 0,
    screenLinks: 0,
    actionLinks: 0,
    caseVariants: 0,
    unknownMentions: 0,
  }
  const unknown: string[] = []
  for (const step of flow.steps) {
    const id = stepIdOf(flow.id, step.index)
    const variants = step.mentions.filter(
      (mention) => mention.kind !== 'unknown' && mention.match === 'case',
    )
    const unknowns = step.mentions.filter((mention) => mention.kind === 'unknown')
    counts.steps += 1
    counts.caseVariants += variants.length
    counts.unknownMentions += unknowns.length
    unknown.push(...unknowns.map((mention) => mention.name))
    nodes.push(stepNode(flow, step, id, variants, unknowns, extractor))
    edges.push(stepOfEdge(flow, step, id))
    for (const mention of step.mentions) {
      const target = nodeIdFor(vocabulary, mention)
      if (target === null) continue
      if (mention.kind === 'screen') counts.screenLinks += 1
      else counts.actionLinks += 1
      edges.push(referenceEdge(step, id, target))
    }
  }
  return { nodes, edges, counts, unknown }
}

function flowNode(flow: DocumentedFlow, extractor: string): Node {
  return {
    id: flow.id,
    repo: flow.sourceDocument.repository,
    kind: 'Flow',
    label: flow.name,
    file: flow.sourceDocument.path,
    line: flow.sourceDocument.startLine,
    props: {
      kind: flow.kind,
      stepCount: flow.steps.length,
      sourceDocument: { ...flow.sourceDocument },
    },
    provenance: flow.provenance,
    extractor,
  }
}

function stepNode(
  flow: DocumentedFlow,
  step: FlowStep,
  id: string,
  variants: readonly Mention[],
  unknowns: readonly Mention[],
  extractor: string,
): Node {
  return {
    id,
    repo: flow.sourceDocument.repository,
    kind: 'FlowStep',
    label: step.text,
    file: step.evidence.path,
    line: step.evidence.startLine,
    props: {
      index: step.index,
      flowId: flow.id,
      endLine: step.evidence.endLine,
      caseVariants: variants.map((mention) => ({ kind: mention.kind, name: mention.name })),
      unknown: unknowns.map((mention) => mention.name),
    },
    provenance: flow.provenance,
    extractor,
  }
}

function stepOfEdge(flow: DocumentedFlow, step: FlowStep, stepId: string): Edge {
  return {
    id: `${stepId}|step_of|${flow.id}`,
    source: stepId,
    target: flow.id,
    relation: 'step_of',
    props: { index: step.index },
    provenance: flow.provenance,
  }
}

function referenceEdge(step: FlowStep, stepId: string, target: string): Edge {
  const { repository, path, startLine } = step.evidence
  return {
    id: `${stepId}|references|${target}`,
    source: stepId,
    target,
    relation: 'references',
    props: {},
    provenance: 'parsed',
    evidence: [`${repository}:${path}:${startLine}`],
  }
}
