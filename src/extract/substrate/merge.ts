import { readFileSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import { parseRawGraph } from './map.ts'

export interface MergedRawGraph {
  nodes: Record<string, unknown>[]
  links: Record<string, unknown>[]
}

/**
 * Merge node-link graph files in process, with the same tags graphify's
 * merge-graphs writes: each node becomes `<repo>::<local id>` and carries its
 * `repo`, where the repository is the folder that holds the graph's
 * `graphify-out` directory.
 */
export function mergeGraphFiles(graphs: readonly string[]): MergedRawGraph {
  const nodes: Record<string, unknown>[] = []
  const links: Record<string, unknown>[] = []
  const seen = new Set<string>()

  for (const graphPath of graphs) {
    const repo = basename(dirname(dirname(graphPath)))
    const raw = parseRawGraph(JSON.parse(readFileSync(graphPath, 'utf8')), graphPath)
    const remapped = new Map<string, string>()
    for (const node of raw.nodes) {
      const local =
        typeof node.local_id === 'string' && node.local_id !== '' ? node.local_id : node.id
      const id = `${repo}::${local}`
      remapped.set(node.id, id)
      if (seen.has(id)) continue
      seen.add(id)
      nodes.push({ ...node, repo, local_id: local, id })
    }
    for (const edge of raw.edges) {
      const source = remapped.get(edge.source)
      const target = remapped.get(edge.target)
      if (source === undefined || target === undefined) continue
      links.push({ ...edge, source, target })
    }
  }
  return { nodes, links }
}
