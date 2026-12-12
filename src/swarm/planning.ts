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
  /** Files the slice bound cut into or left out entirely. */
  filesCut: number
  charsIncluded: number
  /** Characters of the candidate files that were not sent: over both bounds. */
  charsCut: number
  /** Paths or node ids a slice wanted but the graph or the export does not have. */
  missingPaths: string[]
  /** Files whose citation is past their last line; the excerpt is clamped and said so. */
  pastEndCitations: string[]
  /** True when the slice bound (characters or file count) left something out. */
  truncated: boolean
}

export interface PlannedSlice {
  key: string
  title: string
  /** The graph nodes this slice covers. */
  nodeIds: string[]
  /** Bounded export excerpts in budget order: the cited file first, then contains targets. */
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

/** A file a slice wants, with the line the graph cites for it when it cites one. */
interface SlicePath {
  path: string
  line?: number
}

function emptyReport(): SliceReport {
  return {
    filesIncluded: 0,
    filesCut: 0,
    charsIncluded: 0,
    charsCut: 0,
    missingPaths: [],
    pastEndCitations: [],
    truncated: false,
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

/** Add a path once, keeping the smallest cited line when several nodes cite it. */
function addPath(paths: SlicePath[], path: string, line?: number): void {
  const existing = paths.find((entry) => entry.path === path)
  if (existing === undefined) {
    paths.push({ path, ...(line === undefined ? {} : { line }) })
  } else if (line !== undefined && (existing.line === undefined || line < existing.line)) {
    existing.line = line
  }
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
): { paths: SlicePath[]; missing: string[] } {
  const paths: SlicePath[] = []
  if (screen.file !== undefined) addPath(paths, screen.file, screen.line)
  const missing: string[] = []
  const targets = store
    .getEdgesOf(screen.id, 'out')
    .filter((edge) => edge.relation === 'contains')
    .map((edge) => edge.target)
    .sort()
  const nodes = new Map(store.getNodes(targets).map((node) => [node.id, node]))
  for (const target of targets) {
    const node = nodes.get(target)
    const path = node?.file
    if (path === undefined) {
      missing.push(target)
    } else if (!index.has(path)) {
      missing.push(path)
    } else {
      addPath(paths, path, node?.line)
    }
  }
  return { paths, missing }
}

/** How many lines a text has; a trailing newline does not start another line. */
function lineCountOf(text: string): number {
  if (text === '') return 0
  const parts = text.split('\n')
  return parts.length - (parts[parts.length - 1] === '' ? 1 : 0)
}

/**
 * One file's bounded excerpt. With a cited line, the window is centred on it
 * (about half before, half after) instead of starting at the file's first
 * character; a citation past the last line is clamped to the end and reported.
 */
function excerptOf(
  text: string,
  line: number | undefined,
  maxChars: number,
): { text: string; pastEnd: boolean } {
  if (line === undefined) return { text: text.slice(0, maxChars), pastEnd: false }
  const lineCount = lineCountOf(text)
  const pastEnd = line > lineCount
  if (text.length <= maxChars) return { text, pastEnd }
  const clamped = Math.max(1, Math.min(line, Math.max(1, lineCount)))
  const parts = text.split('\n')
  let lineStart = 0
  for (let index = 0; index < clamped - 1 && index < parts.length; index += 1) {
    lineStart += (parts[index]?.length ?? 0) + 1
  }
  const start = Math.max(0, Math.min(lineStart - Math.floor(maxChars / 2), text.length - maxChars))
  return { text: text.slice(start, start + maxChars), pastEnd }
}

/**
 * Read excerpts from the export in the given order, bounded, never escaping
 * it. Every candidate file is measured even when the budget is spent, so the
 * report can say what was cut and why.
 */
function readExcerpts(
  exportDir: string,
  paths: readonly SlicePath[],
): { files: SliceFile[]; report: SliceReport } {
  const root = resolve(exportDir)
  const files: SliceFile[] = []
  const report = emptyReport()
  let budget = MAX_SLICE_CHARS
  for (const entry of paths) {
    const full = resolve(join(root, entry.path))
    const inside = relative(root, full)
    if (inside.startsWith('..') || isAbsolute(inside) || inside.split(sep).includes('..')) {
      report.missingPaths.push(entry.path)
      continue
    }
    let text: string
    try {
      text = readFileSync(full, 'utf8')
    } catch {
      report.missingPaths.push(entry.path)
      continue
    }
    const excerpt = excerptOf(text, entry.line, MAX_CHARS_PER_FILE)
    if (excerpt.pastEnd) report.pastEndCitations.push(entry.path)
    if (files.length >= MAX_FILES_PER_SLICE || budget <= 0) {
      report.filesCut += 1
      report.charsCut += text.length
      continue
    }
    const sent = excerpt.text.slice(0, Math.min(excerpt.text.length, budget))
    if (sent.length < excerpt.text.length) report.filesCut += 1
    else report.filesIncluded += 1
    budget -= sent.length
    report.charsIncluded += sent.length
    report.charsCut += text.length - sent.length
    files.push({ path: entry.path.split(sep).join('/'), text: sent })
  }
  report.truncated = report.filesCut > 0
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

/** Characters of excerpts a slice carries: the content the token estimate reads. */
export function sliceChars(slice: { files: readonly SliceFile[] }): number {
  return slice.files.reduce((sum, file) => sum + file.text.length, 0)
}

/** The slices --only selects: an exact key, an alias, or a key's tail (`Screen/main`). */
export function selectOnly(slices: readonly PlannedSlice[], only: string): PlannedSlice[] {
  const matches = (key: string): boolean => key === only || key.endsWith(`:${only}`)
  return slices.filter((slice) => matches(slice.key) || slice.aliases.some(matches))
}

/**
 * Slices whose bundle content is identical are served from the first one (in
 * key order): the alias keys are recorded on it and its node cover grows, so
 * one CLI call answers for all of them.
 */
function collapseIdentical(slices: PlannedSlice[]): PlannedSlice[] {
  const byContent = new Map<string, PlannedSlice>()
  const collapsed: PlannedSlice[] = []
  for (const slice of slices) {
    // An empty bundle is not collapsed: its slice report (missing paths) differs per slice.
    if (slice.files.length === 0) {
      collapsed.push(slice)
      continue
    }
    const kept = byContent.get(sliceContent(slice))
    if (kept === undefined) {
      byContent.set(sliceContent(slice), slice)
      collapsed.push(slice)
      continue
    }
    kept.aliases.push(slice.key)
    kept.nodeIds = [...new Set([...kept.nodeIds, ...slice.nodeIds])].sort()
    for (const path of slice.report.missingPaths) {
      if (!kept.report.missingPaths.includes(path)) kept.report.missingPaths.push(path)
    }
    for (const path of slice.report.pastEndCitations) {
      if (!kept.report.pastEndCitations.includes(path)) kept.report.pastEndCitations.push(path)
    }
  }
  return collapsed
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
    return collapseIdentical(
      screens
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
        .sort((a, b) => a.key.localeCompare(b.key)),
    )
  }

  const byArea = new Map<string, Node[]>()
  for (const node of nodes) {
    const area = node.file === undefined ? `by-kind/${node.kind}` : moduleArea(node.file)
    const group = byArea.get(area) ?? []
    group.push(node)
    byArea.set(area, group)
  }
  return collapseIdentical(
    [...byArea.entries()]
      .map(([area, group]) => {
        const entries: SlicePath[] = []
        for (const node of [...group].sort((a, b) => a.id.localeCompare(b.id))) {
          if (node.file !== undefined) addPath(entries, node.file, node.line)
        }
        const { files, report } = readExcerpts(input.sourceExportDir, entries)
        return {
          key: sliceKey({ task: input.task, repo, kind: 'Area', name: area }),
          title: area,
          nodeIds: group.map((node) => node.id).sort(),
          files,
          report,
          aliases: [],
        }
      })
      .sort((a, b) => a.key.localeCompare(b.key)),
  )
}
