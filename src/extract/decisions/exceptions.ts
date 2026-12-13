import type { Edge, Node } from '../../shared/contracts.ts'
import { SOURCE_REPOSITORY, TARGET_REPOSITORY } from '../../shared/repos.ts'
import type { ExtractorIssue } from '../extractor.ts'
import { DECISIONS_EXTRACTOR, EXCEPTIONS_DOC } from './common.ts'
import type { DecisionsSummary } from './summary.ts'
import type { TableRow } from './table.ts'
import { parseTableRows } from './table.ts'
import { BACKTICKED } from './tokens.ts'
import type { ExportTree, Resolution } from './tree.ts'
import { fileNodeId, resolveCitation } from './tree.ts'

export interface ExceptionEntry {
  node: Node
  row: TableRow
}

/** Exception-table rows as Decision nodes; malformed rows are issues. */
export function exceptionTableEntries(
  text: string,
  pinnedCommit: string,
  issues: ExtractorIssue[],
): ExceptionEntry[] {
  const entries: ExceptionEntry[] = []
  let rowNumber = 0
  for (const row of parseTableRows(text)) {
    rowNumber += 1
    if (row.cells.length !== 4) {
      issues.push({
        path: EXCEPTIONS_DOC,
        line: row.line,
        message: `Exception row has ${row.cells.length} cells; expected 4`,
      })
      continue
    }
    const [item = '', where = '', decision = '', reason = ''] = row.cells
    entries.push({
      row,
      node: {
        id: `shared:Decision/EX-${rowNumber}`,
        repo: 'shared',
        kind: 'Decision',
        label: `EX-${rowNumber}`,
        file: EXCEPTIONS_DOC,
        line: row.line,
        props: {
          source: 'exception_table',
          row: rowNumber,
          item,
          where,
          decision,
          reason,
          pinnedCommit,
        },
        provenance: 'parsed',
        extractor: DECISIONS_EXTRACTOR,
      },
    })
  }
  return entries
}

export interface Location {
  path: string
  /** The line or range, stripped from the path but kept for the record. */
  lines?: string
}

/**
 * A location in an exception row: `shell.css:110-112` is shell.css at lines
 * 110 onward, `doc.md:12:5` is line 12 column 5. Every trailing `:number`
 * segment is stripped, and the joined suffix is kept.
 */
export function normalizeLocation(token: string): Location {
  let path = token.replace(/^`+/, '').replace(/`+$/, '').replace(/\/+$/, '')
  let lines = ''
  const suffix = /:\d+[-.\d]*$/
  for (;;) {
    const match = suffix.exec(path)
    if (match === null) break
    lines = `${match[0]}${lines}`
    path = path.slice(0, match.index)
  }
  return lines === '' ? { path } : { path, lines: lines.slice(1) }
}

/** Split a location cell on whitespace and commas, keeping `{a,b}` together. */
export function splitLocations(where: string): string[] {
  const parts: string[] = []
  let buffer = ''
  let depth = 0
  for (const char of where) {
    if (char === '{') depth += 1
    else if (char === '}') depth = Math.max(0, depth - 1)
    if (depth === 0 && (char === ',' || /\s/.test(char))) {
      if (buffer !== '') parts.push(buffer)
      buffer = ''
      continue
    }
    buffer += char
  }
  if (buffer !== '') parts.push(buffer)
  return parts
}

/** A path (`a/b.ts`, `settings.py`) or a bare symbol (`BrowserWindow`), not prose. */
export function isLocationCandidate(token: string): boolean {
  return token.includes('/') || /\.[A-Za-z0-9]+$/.test(token) || /^[A-Z][A-Za-z0-9]*$/.test(token)
}

/** `components/{Button,useBusy}.ts` names both files. */
export function expandBraces(token: string): string[] {
  const match = /\{([^{}]*)\}/.exec(token)
  if (match === null) return [token]
  const head = token.slice(0, match.index)
  const tail = token.slice(match.index + match[0].length)
  return (match[1] ?? '').split(',').flatMap((part) => expandBraces(`${head}${part}${tail}`))
}

function resolveInRoots(token: string, roots: readonly ExportTree[]): Resolution {
  for (const root of roots) {
    const resolution = resolveCitation(token, root)
    if (resolution.kind !== 'missing') return resolution
  }
  return { kind: 'missing' }
}

/**
 * `decided_by` from the source files an exception row names to its Decision.
 * The location column is free text, so only path-like fragments are resolved;
 * `source`/`target` before a fragment picks that export, otherwise the source
 * export is tried first.
 */
export function exceptionCodeEdges(
  entries: readonly ExceptionEntry[],
  sourceTree: ExportTree | null,
  targetTree: ExportTree,
  issues: ExtractorIssue[],
  summary: DecisionsSummary,
  sourceName: string = SOURCE_REPOSITORY,
  targetName: string = TARGET_REPOSITORY,
): Edge[] {
  return entries.flatMap((entry) =>
    rowCodeEdges(entry, sourceTree, targetTree, issues, summary, sourceName, targetName),
  )
}

function rowCodeEdges(
  entry: ExceptionEntry,
  sourceTree: ExportTree | null,
  targetTree: ExportTree,
  issues: ExtractorIssue[],
  summary: DecisionsSummary,
  sourceName: string,
  targetName: string,
): Edge[] {
  const edges: Edge[] = []
  const parts = splitLocations(String(entry.node.props.where ?? ''))
  for (let index = 0; index < parts.length; index += 1) {
    const location = normalizeLocation(parts[index] ?? '')
    if (!isLocationCandidate(location.path)) continue
    const roots = rootsFor(parts[index - 1], sourceTree, targetTree)
    for (const candidate of expandBraces(location.path)) {
      edges.push(
        ...locationEdges(
          entry,
          candidate,
          location,
          roots,
          sourceTree,
          issues,
          summary,
          sourceName,
          targetName,
        ),
      )
    }
  }
  return edges
}

function locationEdges(
  entry: ExceptionEntry,
  candidate: string,
  location: Location,
  roots: readonly ExportTree[],
  sourceTree: ExportTree | null,
  issues: ExtractorIssue[],
  summary: DecisionsSummary,
  sourceName: string,
  targetName: string,
): Edge[] {
  const resolution = resolveInRoots(candidate, roots)
  if (resolution.kind !== 'resolved') {
    const detail =
      resolution.kind === 'ambiguous'
        ? `is ambiguous (${resolution.count} matches)`
        : `is not in ${roots.length > 1 ? 'either export' : 'the export'}`
    recordExceptionIssue(entry.row, `Exception location ${candidate} ${detail}`, issues, summary)
    return []
  }
  const narrowed = narrowToItem(resolution.files, String(entry.node.props.item ?? ''))
  for (const name of narrowed.missing) {
    recordExceptionIssue(
      entry.row,
      `Exception item ${name} is not in ${candidate}`,
      issues,
      summary,
    )
  }
  return narrowed.files.flatMap((file) =>
    exceptionEdge(
      file,
      candidate,
      entry,
      location,
      roots,
      sourceTree,
      issues,
      summary,
      sourceName,
      targetName,
    ),
  )
}

function recordExceptionIssue(
  row: TableRow,
  message: string,
  issues: ExtractorIssue[],
  summary: DecisionsSummary,
): void {
  issues.push({ path: EXCEPTIONS_DOC, line: row.line, message })
  summary.unresolvedExceptionItems += 1
}

function exceptionEdge(
  file: string,
  candidate: string,
  entry: ExceptionEntry,
  location: Location,
  roots: readonly ExportTree[],
  sourceTree: ExportTree | null,
  issues: ExtractorIssue[],
  summary: DecisionsSummary,
  sourceName: string,
  targetName: string,
): Edge[] {
  const repo =
    roots.find((root) => root.files.includes(file)) === sourceTree ? sourceName : targetName
  const sourceId = fileNodeId(repo, file)
  if (sourceId === null) {
    issues.push({
      path: EXCEPTIONS_DOC,
      line: entry.row.line,
      message: `File path cannot form a node id: ${file}`,
    })
    summary.invalidFileIds += 1
    return []
  }
  return [
    {
      id: `decided_by|${sourceId}|${entry.node.id}`,
      source: sourceId,
      target: entry.node.id,
      relation: 'decided_by',
      props: {
        citation: `${EXCEPTIONS_DOC}:${entry.row.line}`,
        token: candidate,
        ...(location.lines === undefined ? {} : { lines: location.lines }),
      },
      provenance: 'parsed',
    },
  ]
}

/**
 * The files a name picks out of a directory: the exact name, or when the
 * table's extension is stale (`.ts` for a `.tsx` on disk) the same stem.
 */
function matchName(files: readonly string[], name: string): string[] {
  const exact = files.filter((file) => file === name || file.endsWith(`/${name}`))
  if (exact.length > 0) return exact
  const stem = name.replace(/\.[^./]+$/, '')
  return files.filter((file) => {
    const base = file.slice(file.lastIndexOf('/') + 1)
    return base.replace(/\.[^./]+$/, '') === stem
  })
}

/**
 * A row whose item names a file links only that file, even when the location
 * is a directory (`face-pass.test.ts` inside `frontend/src/test/`). A named
 * file that is nowhere in the location is reported, not silently widened.
 * When the item names no file, a directory expands to every file under it:
 * the exception covers the directory.
 */
function narrowToItem(
  files: readonly string[],
  item: string,
): { files: string[]; missing: string[] } {
  const names: string[] = []
  for (const match of item.matchAll(BACKTICKED)) {
    const token = (match[1] ?? '').trim()
    if (/\.[A-Za-z0-9]+$/.test(token)) names.push(token)
  }
  if (names.length === 0 || files.length === 1) return { files: [...files], missing: [] }
  const matched = new Set<string>()
  const missing: string[] = []
  for (const name of names) {
    const found = matchName(files, name)
    if (found.length === 0) missing.push(name)
    for (const file of found) matched.add(file)
  }
  if (matched.size === 0) return { files: [], missing }
  return { files: [...matched].sort(), missing }
}

function rootsFor(
  previous: string | undefined,
  sourceTree: ExportTree | null,
  targetTree: ExportTree,
): ExportTree[] {
  if (previous === 'target') return [targetTree]
  if (previous === 'source') return sourceTree === null ? [] : [sourceTree]
  return sourceTree === null ? [targetTree] : [sourceTree, targetTree]
}
