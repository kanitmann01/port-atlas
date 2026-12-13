import type { Edge, Node } from '../../../shared/contracts.ts'
import { fileNodeId } from '../../../shared/ids.ts'
import type { JsonObject } from '../../../shared/json.ts'
import { byId, citation, keyOf, labelOf } from './support.ts'
import { type AstEntry, type AstFile, NAME, REPO } from './types.ts'

/** One registry family: where it is read, the node it makes and its value key. */
interface Family {
  entries: 'toggles' | 'textKeys' | 'choices'
  kind: 'Setting' | 'Preference'
  type?: 'toggle' | 'text'
  valueKey: 'default' | 'options'
}

const FAMILIES: readonly Family[] = [
  { entries: 'toggles', kind: 'Setting', type: 'toggle', valueKey: 'default' },
  { entries: 'textKeys', kind: 'Setting', type: 'text', valueKey: 'default' },
  { entries: 'choices', kind: 'Preference', valueKey: 'options' },
]

function registryNode(file: AstFile, family: Family, entry: AstEntry, repo: string): Node {
  const props: JsonObject = { key: entry.key }
  if (family.type !== undefined) props.type = family.type
  if (entry.value !== undefined) props[family.valueKey] = entry.value
  else if (entry.expr !== undefined) props.expression = entry.expr
  return {
    id: `${repo}:${family.kind}/${keyOf(entry.key, 'unnamed')}`,
    repo,
    kind: family.kind,
    label: labelOf(entry.key, 'unnamed'),
    file: file.path,
    line: entry.line,
    props,
    provenance: 'parsed',
    extractor: NAME,
  }
}

/**
 * The settings registries as graph nodes: a Setting per toggle and per text
 * key, a Preference per choice list. The first entry of an id wins.
 */
export function registryNodes(astFiles: readonly AstFile[], repo: string = REPO): Node[] {
  const nodes = new Map<string, Node>()
  for (const file of astFiles) {
    for (const family of FAMILIES) {
      for (const entry of file[family.entries] ?? []) {
        const node = registryNode(file, family, entry, repo)
        if (!nodes.has(node.id)) nodes.set(node.id, node)
      }
    }
  }
  return [...nodes.values()]
}

/**
 * Every Setting and Preference is contained by the File its definition was
 * read from. A definition names no screen, so no Screen edge is emitted.
 */
export function registryFileEdges(nodes: readonly Node[]): Edge[] {
  const edges: Edge[] = []
  for (const node of nodes) {
    if (node.kind !== 'Setting' && node.kind !== 'Preference') continue
    if (node.file === undefined) continue
    const file = fileNodeId(node.repo, node.file)
    edges.push({
      id: `${file}|contains|${node.id}`,
      source: file,
      target: node.id,
      relation: 'contains',
      props: {},
      provenance: 'parsed',
      evidence: citation(node),
    })
  }
  return edges.sort(byId)
}
