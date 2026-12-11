import { readFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { GraphStore } from '../core/graph/store.ts'
import type { Node } from '../shared/contracts.ts'
import { nodeRepoSchema } from '../shared/contracts.ts'
import { canonicalJson, type Json } from '../shared/json.ts'
import { sliceKey } from './rules.ts'

/** At most this many files per slice; the rest are left out of its excerpts. */
export const MAX_FILES_PER_SLICE = 40
/** At most this many characters of one file. */
export const MAX_CHARS_PER_FILE = 4000
/** At most this many characters of excerpts in one slice. */
export const MAX_SLICE_CHARS = 30_000

export interface SliceFile {
  /** Relative to the export root: no repository or workspace path ever appears. */
  path: string
  text: string
}

export interface PlannedSlice {
  key: string
  title: string
  /** The graph nodes this slice covers. */
  nodeIds: string[]
  /** Bounded export excerpts, sorted by path. */
  files: SliceFile[]
}

export interface PlanSlicesInput {
  store: GraphStore
  task: 'ontology'
  /** The source repository's name as the workspace config and the graph tag it. */
  sourceRepository: string
  /** The pinned export of the source repository for the current build. */
  sourceExportDir: string
}

/**
 * The module area of a node's file: its directory cut to the first two path
 * segments (`agent_desk/gui/main.py` is `agent_desk/gui`, `src/app.ts` is
 * `src`), or `(root)` for a file at the export root. Deterministic by design.
 */
export function moduleArea(file: string): string {
  const parts = file.split('/').filter((part) => part !== '' && part !== '.')
  const directory = parts.slice(0, -1)
  if (directory.length === 0) return '(root)'
  return directory.slice(0, 2).join('/')
}

/** Read a slice's excerpts from the export, sorted, bounded, never escaping it. */
function readExcerpts(exportDir: string, files: readonly string[]): SliceFile[] {
  const root = resolve(exportDir)
  const excerpts: SliceFile[] = []
  let budget = MAX_SLICE_CHARS
  for (const file of [...new Set(files)].sort()) {
    if (excerpts.length >= MAX_FILES_PER_SLICE || budget <= 0) break
    const full = resolve(join(root, file))
    const inside = relative(root, full)
    if (inside.startsWith('..') || isAbsolute(inside) || inside.split(sep).includes('..')) continue
    let text: string
    try {
      text = readFileSync(full, 'utf8')
    } catch {
      continue
    }
    const bounded = text.slice(0, Math.min(MAX_CHARS_PER_FILE, budget))
    budget -= bounded.length
    excerpts.push({ path: file.split(sep).join('/'), text: bounded })
  }
  return excerpts
}

function screenName(node: Node): string {
  const local = node.id.slice(node.id.indexOf(':') + 1)
  return local.startsWith(`${node.kind}/`) ? local.slice(node.kind.length + 1) : local
}

/** The text a slice's input digest covers: its excerpts, canonically. */
export function sliceContent(slice: { files: readonly SliceFile[] }): string {
  return canonicalJson(slice.files as unknown as Json)
}

/**
 * Plan the ontology task's slices: one per `Screen` node of the source
 * repository when the graph has them, otherwise one per module area. Works on
 * a graph of substrate nodes alone, and picks up Screen nodes as soon as the
 * registry adapter is registered.
 */
export function planOntologySlices(input: PlanSlicesInput): PlannedSlice[] {
  const repo = nodeRepoSchema.parse(input.sourceRepository)
  const nodes = input.store.listNodes({ repo }).nodes
  const screens = nodes.filter((node) => node.kind === 'Screen')
  if (screens.length > 0) {
    return screens
      .map((node) => ({
        key: sliceKey({ task: input.task, repo, kind: 'Screen', name: screenName(node) }),
        title: node.label,
        nodeIds: [node.id],
        files: readExcerpts(input.sourceExportDir, node.file === undefined ? [] : [node.file]),
      }))
      .sort((a, b) => a.key.localeCompare(b.key))
  }

  const byArea = new Map<string, Node[]>()
  for (const node of nodes) {
    const area = node.file === undefined ? `by-kind/${node.kind}` : moduleArea(node.file)
    const group = byArea.get(area) ?? []
    group.push(node)
    byArea.set(area, group)
  }
  return [...byArea.entries()]
    .map(([area, group]) => ({
      key: sliceKey({ task: input.task, repo, kind: 'Area', name: area }),
      title: area,
      nodeIds: group.map((node) => node.id).sort(),
      files: readExcerpts(
        input.sourceExportDir,
        group.flatMap((node) => (node.file === undefined ? [] : [node.file])),
      ),
    }))
    .sort((a, b) => a.key.localeCompare(b.key))
}
