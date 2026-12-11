import type { Edge, Node } from '../../../shared/contracts.ts'
import type { JsonObject } from '../../../shared/json.ts'
import { keyOf, labelOf } from './support.ts'
import { type AstFile, type AstStep, NAME, REPO } from './types.ts'

/** The registered loop steps as LoopStep nodes, each a step of the agent loop Flow. */
export function loopFacts(astFiles: readonly AstFile[]): { nodes: Node[]; edges: Edge[] } {
  const registered = new Map<string, { file: AstFile; step: AstStep }>()
  for (const file of astFiles) {
    for (const step of file.steps ?? []) {
      if (!registered.has(step.name)) registered.set(step.name, { file, step })
    }
  }
  if (registered.size === 0) return { nodes: [], edges: [] }

  const entries = [...registered.entries()]
  const anchor = entries[0]
  if (anchor === undefined) return { nodes: [], edges: [] }
  const flow: Node = {
    id: `${REPO}:Flow/agent-loop`,
    repo: REPO,
    kind: 'Flow',
    label: 'Agent loop pass',
    file: anchor[1].file.path,
    line: anchor[1].step.line,
    props: {},
    provenance: 'parsed',
    extractor: NAME,
  }

  const nodes: Node[] = [flow]
  const edges: Edge[] = []
  for (const [name, { file, step }] of entries) {
    const id = `${REPO}:LoopStep/${keyOf(name, 'unnamed')}`
    const props: JsonObject = { name }
    if (step.order !== undefined) props.order = step.order
    else if (step.orderExpr !== undefined) props.orderExpression = step.orderExpr
    nodes.push({
      id,
      repo: REPO,
      kind: 'LoopStep',
      label: labelOf(name, 'unnamed'),
      file: file.path,
      line: step.line,
      props,
      provenance: 'parsed',
      extractor: NAME,
    })
    edges.push({
      id: `${id}|step_of|${flow.id}`,
      source: id,
      target: flow.id,
      relation: 'step_of',
      props: {},
      provenance: 'parsed',
      evidence: [`agent-desk:${file.path}:${step.line}`],
    })
  }
  return { nodes, edges }
}
