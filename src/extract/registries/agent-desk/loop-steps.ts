import type { Edge, Node } from '../../../shared/contracts.ts'
import type { JsonObject } from '../../../shared/json.ts'
import { keyOf, labelOf } from './support.ts'
import { type AstFile, type AstStep, NAME, REPO } from './types.ts'

/**
 * The registered loop steps as LoopStep nodes under one structural Module:
 * the Module contains each step, and each step is a step of it.
 */
export function loopFacts(
  astFiles: readonly AstFile[],
  repo: string = REPO,
): { nodes: Node[]; edges: Edge[] } {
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
  const moduleId = `${repo}:Module/agent-loop`
  const moduleNode: Node = {
    id: moduleId,
    repo,
    kind: 'Module',
    label: 'Agent loop',
    file: anchor[1].file.path,
    line: anchor[1].step.line,
    props: {},
    provenance: 'parsed',
    extractor: NAME,
  }

  const nodes: Node[] = [moduleNode]
  const edges: Edge[] = []
  for (const [name, { file, step }] of entries) {
    const id = `${repo}:LoopStep/${keyOf(name, 'unnamed')}`
    const props: JsonObject = { name }
    if (step.order !== undefined) props.order = step.order
    else if (step.orderExpr !== undefined) props.orderExpression = step.orderExpr
    nodes.push({
      id,
      repo,
      kind: 'LoopStep',
      label: labelOf(name, 'unnamed'),
      file: file.path,
      line: step.line,
      props,
      provenance: 'parsed',
      extractor: NAME,
    })
    const evidence = [`${repo}:${file.path}:${step.line}`]
    edges.push({
      id: `${id}|step_of|${moduleId}`,
      source: id,
      target: moduleId,
      relation: 'step_of',
      props: {},
      provenance: 'parsed',
      evidence,
    })
    edges.push({
      id: `${moduleId}|contains|${id}`,
      source: moduleId,
      target: id,
      relation: 'contains',
      props: {},
      provenance: 'parsed',
      evidence,
    })
  }
  return { nodes, edges }
}
