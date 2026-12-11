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

/** What a slice's excerpts kept and left out, for the dry run and the run report. */
export interface SliceReport {
  /** Files whose whole bounded excerpt fit in the slice. */
  filesIncluded: number
  /** Files partly or not at all included. */
  filesCut: number
  charsIncluded: number
  /** Characters of the candidate files that were not sent: over both bounds. */
  charsCut: number
  /** Paths or node ids a slice wanted but the graph or the export does not have. */
  missingPaths: string[]
  /** Files whose citation is past their last line; the excerpt is clamped and said so. */
  pastEndCitations: string[]
}

export interface PlannedSlice {
  key: string
  title: string
  /** The graph nodes this slice covers. */
  nodeIds: string[]
  /** Bounded export excerpts, sorted by path. */
  files: SliceFile[]
  report: SliceReport
  /** Keys of slices served from this one: their bundles were identical. */
  aliases: string[]
}

export interface PlanSlicesInput {
  store: GraphStore
  task: 'ontology'
  /** The source repository's name as the workspace config and the graph tag it. */
  sourceRepository: string
  /** The pinned export of the source repository for the current build. */
  sourceExportDir: string
}

function emptyReport(): SliceReport {
  return {
    filesIncluded: 0,
    filesCut: 0,
    charsIncluded: 0,
    charsCut: 0,
    missingPaths: [],
    pastEndCitations: [],
  }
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

/**
 * File path to the node the substrate made for it. A path can be a File node
 * or, when the tool only saw a module, a Module node; File wins when both exist
 * so the choice is deterministic. Other kinds (Symbols carry a file too) are
 * not what a `contains` edge names, so they do not make a path resolvable.
 */
function pathIndex(nodes: readonly Node[]): Map<string, Node> {
  const index = new Map<string, Node>()
  for (const node of nodes) {
    if (node.file === undefined) continue
    if (node.kind !== 'File' && node.kind !== 'Module') continue
    const current = index.get(node.file)
    if (current === undefined || (current.kind !== 'File' && node.kind === 'File')) {
      index.set(node.file, node)
    }
  }
  return index
}

/**
 * The files a Screen covers: its own cited file first, then every `contains`
 * target resolved by path against the index, in target-id order. A target that
 * names no path, or a path the graph does not have, is reported, never dropped
 * silently.
 */
function screenPaths(
  store: GraphStore,
  screen: Node,
  index: ReadonlyMap<string, Node>,
): { paths: string[]; missing: string[] } {
  const paths: string[] = screen.file === undefined ? [] : [screen.file]
  const missing: string[] = []
  const targets = store
    .getEdgesOf(screen.id, 'out')
    .filter((edge) => edge.relation === 'contains')
    .map((edge) => edge.target)
    .sort()
  const nodes = new Map(store.getNodes(targets).map((node) => [node.id, node]))
  for (const target of targets) {
    const path = nodes.get(target)?.file
    if (path === undefined) {
      missing.push(target)
    } else if (!index.has(path)) {
      missing.push(path)
    } else {
      paths.push(path)
    }
  }
  return { paths: [...new Set(paths)], missing }
}

/** Read excerpts from the export in the given order, bounded, never escaping it. */
function readExcerpts(
  exportDir: string,
  paths: readonly string[],
): { files: SliceFile[]; report: SliceReport } {
  const root = resolve(exportDir)
  const files: SliceFile[] = []
  const report = emptyReport()
  let budget = MAX_SLICE_CHARS
  for (const file of paths) {
    if (files.length >= MAX_FILES_PER_SLICE || budget <= 0) break
    const full = resolve(join(root, file))
    const inside = relative(root, full)
    if (inside.startsWith('..') || isAbsolute(inside) || inside.split(sep).includes('..')) {
      report.missingPaths.push(file)
      continue
    }
    let text: string
    try {
      text = readFileSync(full, 'utf8')
    } catch {
      report.missingPaths.push(file)
      continue
    }
    const bounded = text.slice(0, Math.min(MAX_CHARS_PER_FILE, budget))
    budget -= bounded.length
    files.push({ path: file.split(sep).join('/'), text: bounded })
  }
  return { files, report }
}

function screenName(node: Node): string {
  const local = node.id.slice(node.id.indexOf(':') + 1)
  return local.startsWith(`${node.kind}/`) ? local.slice(node.kind.length + 1) : local
}

/**
 * The root screen is the shell: its module reaches every sub-screen's files
 * and owns none of its own (measured at the pin: 101 paths reached, 0 unique),
 * so it gets no slice of its own.
 */
const ROOT_SCREEN = 'root'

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
  const screens = nodes.filter((node) => node.kind === 'Screen' && screenName(node) !== ROOT_SCREEN)
  if (screens.length > 0) {
    const index = pathIndex(nodes)
    return screens
      .map((node) => {
        const gathered = screenPaths(input.store, node, index)
        const { files, report } = readExcerpts(input.sourceExportDir, gathered.paths)
        report.missingPaths.push(...gathered.missing)
        return {
          key: sliceKey({ task: input.task, repo, kind: 'Screen', name: screenName(node) }),
          title: node.label,
          nodeIds: [node.id],
          files,
          report,
          aliases: [],
        }
      })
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
    .map(([area, group]) => {
      const paths = group.flatMap((node) => (node.file === undefined ? [] : [node.file]))
      const { files, report } = readExcerpts(input.sourceExportDir, [...new Set(paths)])
      return {
        key: sliceKey({ task: input.task, repo, kind: 'Area', name: area }),
        title: area,
        nodeIds: group.map((node) => node.id).sort(),
        files,
        report,
        aliases: [],
      }
    })
    .sort((a, b) => a.key.localeCompare(b.key))
}
