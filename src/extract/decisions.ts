import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Edge, Node } from '../shared/contracts.ts'
import { nodeIdSchema } from '../shared/ids.ts'

/** What the decisions parser reads: exports only, plus read-only git plumbing. */
export interface DecisionsInput {
  /** Root of the target repository export (nexuus-bot). */
  exportDir: string
  /** The pinned target commit the export was made from. */
  commit: string
  /** Root of the source repository export (agent-desk); resolves citations. */
  sourceExportDir?: string
  /** Live target repository, read only through git plumbing for commit ids. */
  repoDir?: string
  /**
   * Live source repository, read only through git plumbing. A cited commit is
   * resolved against the target first, then here; used with the source export,
   * which names the files the commit may have touched.
   */
  sourceRepoDir?: string
}

/** One input the parser could not use, with the file (and line) it came from. */
export interface DecisionsIssue {
  path: string
  line?: number
  message: string
}

/** Parsed facts for the build, in the shape every extractor returns. */
export interface DecisionsResult {
  nodes: Node[]
  edges: Edge[]
  issues: DecisionsIssue[]
  summary: Record<string, number>
}

/** `extractor` recorded on every node this module emits. */
export const DECISIONS_EXTRACTOR = 'decisions'

const DECISIONS_DOC = 'docs/engagement/decisions.md'
const EXCEPTIONS_DOC = 'docs/engagement/face-port-exceptions.md'

interface DecisionsSummary extends Record<string, number> {
  decisionsLogNodes: number
  exceptionTableNodes: number
  docNodes: number
  documentedInEdges: number
  provenanceEdges: number
  commitEdges: number
  exceptionEdges: number
  unresolvedCitations: number
  ambiguousCitations: number
  uncheckedCitations: number
  proseOnlyComments: number
  resolvedCommits: number
  unresolvedCommits: number
  missingCommitFiles: number
  failedCommitListings: number
  unresolvedExceptionItems: number
  invalidFileIds: number
  issues: number
}

function emptySummary(): DecisionsSummary {
  return {
    decisionsLogNodes: 0,
    exceptionTableNodes: 0,
    docNodes: 0,
    documentedInEdges: 0,
    provenanceEdges: 0,
    commitEdges: 0,
    exceptionEdges: 0,
    unresolvedCitations: 0,
    ambiguousCitations: 0,
    uncheckedCitations: 0,
    proseOnlyComments: 0,
    resolvedCommits: 0,
    unresolvedCommits: 0,
    missingCommitFiles: 0,
    failedCommitListings: 0,
    unresolvedExceptionItems: 0,
    invalidFileIds: 0,
    issues: 0,
  }
}

/**
 * Parse the port's written decisions (the decisions log, the exception table)
 * and the provenance comments in target files into graph nodes and edges.
 *
 * File content is read only from the export directories. Commit ids are read
 * only through read-only git plumbing on `repoDir`. One bad input becomes an
 * issue; it never throws.
 */
export function extractDecisions(input: DecisionsInput): DecisionsResult {
  const issues: DecisionsIssue[] = []
  const nodes: Node[] = []
  const edges: Edge[] = []
  const summary = emptySummary()
  const targetTree = listTree(input.exportDir)
  const sourceTree = input.sourceExportDir === undefined ? null : listTree(input.sourceExportDir)

  const decisionsLog = readDocument(input.exportDir, DECISIONS_DOC, 'Decisions log', issues)
  if (decisionsLog !== null) {
    const logNodes = decisionLogNodes(decisionsLog, input.commit, issues)
    nodes.push(docNode(DECISIONS_DOC, 'Decisions log', 'decisions_log'), ...logNodes)
    edges.push(...documentedInEdges(logNodes, DECISIONS_DOC))
    summary.docNodes += 1
    summary.decisionsLogNodes = logNodes.length
    summary.documentedInEdges += logNodes.length
    const commits = dedupeById(
      commitEdges(logNodes, commitRepos(input, targetTree, sourceTree), issues, summary),
    )
    edges.push(...commits)
    summary.commitEdges = commits.length
  }
  const exceptions = readDocument(input.exportDir, EXCEPTIONS_DOC, 'Exception table', issues)
  if (exceptions !== null) {
    const entries = exceptionTableEntries(exceptions, input.commit, issues)
    const exceptionNodes = entries.map((entry) => entry.node)
    nodes.push(
      docNode(EXCEPTIONS_DOC, 'Face port exceptions', 'exception_table'),
      ...exceptionNodes,
    )
    edges.push(...documentedInEdges(exceptionNodes, EXCEPTIONS_DOC))
    summary.docNodes += 1
    summary.exceptionTableNodes = exceptionNodes.length
    summary.documentedInEdges += exceptionNodes.length
    const exempted = dedupeById(
      exceptionCodeEdges(entries, sourceTree, targetTree, issues, summary),
    )
    edges.push(...exempted)
    summary.exceptionEdges = exempted.length
  }

  const provenance = provenanceEdges(input.exportDir, targetTree, sourceTree, issues, summary)
  edges.push(...provenance)
  summary.provenanceEdges = provenance.length

  const uniqueNodes = dedupeById(nodes)
  const uniqueEdges = dedupeById(edges)
  uniqueNodes.sort(byId)
  uniqueEdges.sort(byId)
  // Counts describe what is emitted: the deduplicated arrays, never the
  // intermediate pushes (a repeated citation is one edge).
  summary.decisionsLogNodes = uniqueNodes.filter(
    (node) => node.kind === 'Decision' && node.props.source === 'decisions_log',
  ).length
  summary.exceptionTableNodes = uniqueNodes.filter(
    (node) => node.kind === 'Decision' && node.props.source === 'exception_table',
  ).length
  summary.docNodes = uniqueNodes.filter((node) => node.kind === 'Doc').length
  summary.documentedInEdges = uniqueEdges.filter((edge) => edge.relation === 'documented_in').length
  summary.provenanceEdges = uniqueEdges.filter((edge) => edge.relation === 'references').length
  summary.issues = issues.length
  return { nodes: uniqueNodes, edges: uniqueEdges, issues, summary }
}

function byId(left: { id: string }, right: { id: string }): number {
  if (left.id < right.id) return -1
  return left.id > right.id ? 1 : 0
}

/** Edge ids are unique in a build, so a repeated fact keeps its first record. */
function dedupeById<T extends { id: string }>(items: readonly T[]): T[] {
  const byId = new Map<string, T>()
  for (const item of items) if (!byId.has(item.id)) byId.set(item.id, item)
  return [...byId.values()]
}

function docNode(path: string, label: string, role: string): Node {
  return {
    id: `nexuus-bot:Doc/${path}`,
    repo: 'nexuus-bot',
    kind: 'Doc',
    label,
    file: path,
    line: 1,
    props: { role },
    provenance: 'parsed',
    extractor: DECISIONS_EXTRACTOR,
  }
}

/** `documented_in` from each decision to the document that records it. */
function documentedInEdges(decisions: readonly Node[], docPath: string): Edge[] {
  const docId = `nexuus-bot:Doc/${docPath}`
  return decisions.map((decision) => ({
    id: `documented_in|${decision.id}|${docId}`,
    source: decision.id,
    target: docId,
    relation: 'documented_in',
    props: { citation: `${docPath}:${decision.line ?? 1}` },
    provenance: 'parsed',
  }))
}

/**
 * Read-only git plumbing. The repository is only ever read: no command here
 * writes, checks out or scans the working tree. Returns null on any failure
 * (an unknown commit, a shallow clone, no git), which the caller counts.
 */
function gitOutput(repoDir: string, args: readonly string[]): string | null {
  try {
    return execFileSync('git', ['-C', repoDir, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 64 * 1024 * 1024,
    })
  } catch {
    return null
  }
}

interface CommitRepo {
  dir: string
  repo: 'nexuus-bot' | 'agent-desk'
  files: readonly string[]
}

/** The live repositories a cited commit may belong to, target first. */
function commitRepos(
  input: DecisionsInput,
  targetTree: ExportTree,
  sourceTree: ExportTree | null,
): CommitRepo[] {
  const repos: CommitRepo[] = []
  if (input.repoDir !== undefined) {
    repos.push({ dir: input.repoDir, repo: 'nexuus-bot', files: targetTree.files })
  }
  if (input.sourceRepoDir !== undefined && sourceTree !== null) {
    repos.push({ dir: input.sourceRepoDir, repo: 'agent-desk', files: sourceTree.files })
  }
  return repos
}

function resolveCommit(
  ref: string,
  repos: readonly CommitRepo[],
): { sha: string; repo: CommitRepo } | null {
  for (const repo of repos) {
    const resolved = gitOutput(repo.dir, ['rev-parse', '--verify', `${ref}^{commit}`])
    if (resolved !== null) return { sha: resolved.trim(), repo }
  }
  return null
}

/**
 * `decided_by` from each file a decision's cited commits touched to that
 * decision. Commit ids are resolved and expanded through git plumbing; a file
 * the commit touched but the export no longer has is an issue, never an edge.
 */
function commitEdges(
  decisions: readonly Node[],
  repos: readonly CommitRepo[],
  issues: DecisionsIssue[],
  summary: DecisionsSummary,
): Edge[] {
  if (repos.length === 0) return []
  const perFile = new Map<string, CommitTarget>()
  for (const decision of decisions) {
    for (const ref of commitRefsOf(decision)) {
      const resolved = resolveCommit(ref, repos)
      if (resolved === null) {
        recordCommitIssue(decision, `Unresolved commit id: ${ref}`, issues)
        summary.unresolvedCommits += 1
        continue
      }
      summary.resolvedCommits += 1
      for (const path of touchedFiles(resolved, decision, issues, summary)) {
        addTouchedFile(perFile, path, decision, resolved)
      }
    }
  }
  return commitEdgeList(perFile, issues, summary)
}

interface CommitTarget {
  decision: Node
  repo: 'nexuus-bot' | 'agent-desk'
  commits: string[]
}

interface ResolvedCommit {
  sha: string
  repo: CommitRepo
}

function commitRefsOf(decision: Node): string[] {
  const refs = decision.props.commits
  if (!Array.isArray(refs)) return []
  return refs.filter((ref): ref is string => typeof ref === 'string')
}

function recordCommitIssue(decision: Node, message: string, issues: DecisionsIssue[]): void {
  issues.push({ path: DECISIONS_DOC, line: decision.line ?? 1, message })
}

/** Files a resolved commit touched that the export still has. */
function touchedFiles(
  resolved: ResolvedCommit,
  decision: Node,
  issues: DecisionsIssue[],
  summary: DecisionsSummary,
): string[] {
  // A merge shows the change it brought in, against its first parent
  // only: `-m --first-parent` would return the union of both parents.
  const listing = gitOutput(resolved.repo.dir, [
    'diff-tree',
    '--no-commit-id',
    '--name-only',
    '-r',
    '--root',
    '--diff-merges=first-parent',
    '-z',
    resolved.sha,
  ])
  if (listing === null) {
    recordCommitIssue(decision, `Could not list the files of commit ${resolved.sha}`, issues)
    summary.failedCommitListings += 1
    return []
  }
  const known = new Set(resolved.repo.files)
  const files: string[] = []
  for (const path of listing.split('\0').filter(Boolean)) {
    if (!known.has(path)) {
      recordCommitIssue(
        decision,
        `Commit ${resolved.sha} touches ${path}, which is not in the export`,
        issues,
      )
      summary.missingCommitFiles += 1
      continue
    }
    files.push(path)
  }
  return files
}

function addTouchedFile(
  perFile: Map<string, CommitTarget>,
  path: string,
  decision: Node,
  resolved: ResolvedCommit,
): void {
  const key = `${path}\u0000${decision.id}`
  const entry = perFile.get(key)
  if (entry === undefined) {
    perFile.set(key, { decision, repo: resolved.repo.repo, commits: [resolved.sha] })
  } else if (!entry.commits.includes(resolved.sha)) {
    entry.commits.push(resolved.sha)
  }
}

function commitEdgeList(
  perFile: Map<string, CommitTarget>,
  issues: DecisionsIssue[],
  summary: DecisionsSummary,
): Edge[] {
  const edges: Edge[] = []
  for (const [key, { decision, repo, commits }] of perFile) {
    const file = key.split('\u0000')[0] ?? ''
    const sourceId = fileNodeId(repo, file)
    if (sourceId === null) {
      recordCommitIssue(decision, `File path cannot form a node id: ${file}`, issues)
      summary.invalidFileIds += 1
      continue
    }
    edges.push({
      id: `decided_by|${sourceId}|${decision.id}`,
      source: sourceId,
      target: decision.id,
      relation: 'decided_by',
      props: { citation: `${DECISIONS_DOC}:${decision.line ?? 1}`, commits },
      provenance: 'parsed',
    })
  }
  return edges
}

interface TableRow {
  cells: string[]
  line: number
}

/** Data rows of every markdown table in the text, with 1-based line numbers. */
function parseTableRows(text: string): TableRow[] {
  const rows: TableRow[] = []
  const lines = text.split(/\r?\n/)
  let inTable = false
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = (lines[index] ?? '').trim()
    if (!trimmed.startsWith('|')) {
      inTable = false
      continue
    }
    // A `\|` inside a cell (common in code spans) is an escaped pipe, not a
    // cell boundary: split on unescaped pipes only, then unescape the cells.
    const cells = trimmed
      .replace(/^\|/, '')
      .replace(/(?<!\\)\|$/, '')
      .split(/(?<!\\)\|/)
      .map((cell) => cell.trim().replace(/\\\|/g, '|'))
    if (!inTable) {
      inTable = true
      continue
    }
    if (cells.every((cell) => /^:?-+:?$/.test(cell))) continue
    rows.push({ cells, line: index + 1 })
  }
  return rows
}

interface ExceptionEntry {
  node: Node
  row: TableRow
}

function exceptionTableEntries(
  text: string,
  pinnedCommit: string,
  issues: DecisionsIssue[],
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

interface Location {
  path: string
  /** The line or range, stripped from the path but kept for the record. */
  lines?: string
}

/**
 * A location in an exception row: `shell.css:110-112` is shell.css at lines
 * 110 onward, `doc.md:12:5` is line 12 column 5. Every trailing `:number`
 * segment is stripped, and the joined suffix is kept.
 */
function normalizeLocation(token: string): Location {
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
function splitLocations(where: string): string[] {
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
function isLocationCandidate(token: string): boolean {
  return token.includes('/') || /\.[A-Za-z0-9]+$/.test(token) || /^[A-Z][A-Za-z0-9]*$/.test(token)
}

/** `components/{Button,useBusy}.ts` names both files. */
function expandBraces(token: string): string[] {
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
function exceptionCodeEdges(
  entries: readonly ExceptionEntry[],
  sourceTree: ExportTree | null,
  targetTree: ExportTree,
  issues: DecisionsIssue[],
  summary: DecisionsSummary,
): Edge[] {
  const edges: Edge[] = []
  for (const { node, row } of entries) {
    const parts = splitLocations(String(node.props.where ?? ''))
    for (let index = 0; index < parts.length; index += 1) {
      const location = normalizeLocation(parts[index] ?? '')
      const token = location.path
      if (!isLocationCandidate(token)) continue
      const roots = rootsFor(parts[index - 1], sourceTree, targetTree)
      for (const candidate of expandBraces(token)) {
        const resolution = resolveInRoots(candidate, roots)
        if (resolution.kind !== 'resolved') {
          const detail =
            resolution.kind === 'ambiguous'
              ? `is ambiguous (${resolution.count} matches)`
              : `is not in ${roots.length > 1 ? 'either export' : 'the export'}`
          issues.push({
            path: EXCEPTIONS_DOC,
            line: row.line,
            message: `Exception location ${candidate} ${detail}`,
          })
          summary.unresolvedExceptionItems += 1
          continue
        }
        const narrowed = narrowToItem(resolution.files, String(node.props.item ?? ''))
        for (const name of narrowed.missing) {
          issues.push({
            path: EXCEPTIONS_DOC,
            line: row.line,
            message: `Exception item ${name} is not in ${candidate}`,
          })
          summary.unresolvedExceptionItems += 1
        }
        for (const file of narrowed.files) {
          const repo =
            roots.find((root) => root.files.includes(file)) === sourceTree
              ? 'agent-desk'
              : 'nexuus-bot'
          const sourceId = fileNodeId(repo, file)
          if (sourceId === null) {
            issues.push({
              path: EXCEPTIONS_DOC,
              line: row.line,
              message: `File path cannot form a node id: ${file}`,
            })
            summary.invalidFileIds += 1
            continue
          }
          edges.push({
            id: `decided_by|${sourceId}|${node.id}`,
            source: sourceId,
            target: node.id,
            relation: 'decided_by',
            props: {
              citation: `${EXCEPTIONS_DOC}:${row.line}`,
              token: candidate,
              ...(location.lines === undefined ? {} : { lines: location.lines }),
            },
            provenance: 'parsed',
          })
        }
      }
    }
  }
  return edges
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

interface ExportTree {
  files: string[]
  dirs: string[]
}

/** Every file and directory under root, as posix-relative paths, sorted. */
function listTree(root: string): ExportTree {
  const files: string[] = []
  const dirs: string[] = []
  const walk = (relative: string): void => {
    const absolute = relative === '' ? root : join(root, ...relative.split('/'))
    for (const entry of readdirSync(absolute, { withFileTypes: true })) {
      const child = relative === '' ? entry.name : `${relative}/${entry.name}`
      if (entry.isDirectory()) {
        dirs.push(child)
        walk(child)
      } else if (entry.isFile()) files.push(child)
    }
  }
  try {
    walk('')
  } catch {
    // A missing or unreadable root has no entries; the caller decides what
    // that means (a missing export is reported where it is expected).
  }
  return { files: files.sort(), dirs: dirs.sort() }
}

const PORTED_FROM = /\bported from/i
// One line only: an odd backtick count must not pair across lines.
const BACKTICKED = /`([^`\n]+)`/g
// A path-like word in prose: `a/b.ts` or `settings.py`.
const PROSE_TOKEN = /[A-Za-z0-9_@.+-]+(?:\/[A-Za-z0-9_@.+-]+)+|[A-Za-z0-9_@-]+\.[A-Za-z0-9]+/g
const SOURCE_FILE = /\.(?:py|pyi|ts|tsx|js|jsx|css|md|json|svg|html)$/i

/** A citation candidate: it has a path separator or a known code extension. */
function isCitationToken(value: string): boolean {
  return value.includes('/') || SOURCE_FILE.test(value)
}

interface Comment {
  text: string
  start: number
}

/**
 * Comments in a TypeScript source, skipping string and template literals so
 * `//` or a comment marker inside a string is not mistaken for a comment.
 * A comment inside a template expression is not seen; missing one is safer
 * than inventing one.
 */
function scanComments(source: string): Comment[] {
  const comments: Comment[] = []
  let index = 0
  while (index < source.length) {
    const char = source[index]
    const next = source[index + 1]
    if (char === '/' && next === '/') {
      const end = source.indexOf('\n', index)
      const stop = end === -1 ? source.length : end
      comments.push({ text: source.slice(index, stop), start: index })
      index = stop
    } else if (char === '/' && next === '*') {
      const end = source.indexOf('*/', index + 2)
      const stop = end === -1 ? source.length : end + 2
      comments.push({ text: source.slice(index, stop), start: index })
      index = stop
    } else if (char === '"' || char === "'" || char === '`') {
      index = skipString(source, index)
    } else {
      index += 1
    }
  }
  return comments
}

function skipString(source: string, start: number): number {
  const quote = source[start]
  let index = start + 1
  while (index < source.length) {
    const char = source[index]
    if (char === '\\') {
      index += 2
      continue
    }
    if (char === quote) return index + 1
    if (quote !== '`' && char === '\n') return index
    index += 1
  }
  return index
}

function lineAt(text: string, index: number): number {
  let line = 1
  for (let cursor = 0; cursor < index && cursor < text.length; cursor += 1) {
    if (text[cursor] === '\n') line += 1
  }
  return line
}

interface Citation {
  file: string
  line: number
  token: string
}

interface ProvenanceScan {
  citations: Citation[]
  /** Ported comments that name no path at all, so nothing can be linked. */
  pathless: { file: string; line: number }[]
}

/** Comments in target files that say they were ported, with each path they cite. */
function provenanceCitations(exportDir: string, files: readonly string[]): ProvenanceScan {
  const citations: Citation[] = []
  const pathless: { file: string; line: number }[] = []
  for (const file of files) {
    if (!/\.tsx?$/.test(file)) continue
    let text: string
    try {
      text = readFileSync(join(exportDir, ...file.split('/')), 'utf8')
    } catch {
      continue
    }
    for (const comment of scanComments(text)) {
      if (!PORTED_FROM.test(comment.text)) continue
      const before = citations.length
      const add = (raw: string, index: number): void => {
        const value = raw.replace(/[.,;:]+$/, '')
        if (value === '' || /\s/.test(value) || !isCitationToken(value)) return
        citations.push({ file, line: lineAt(text, index), token: value })
      }
      // Backticked spans first; the prose scan sees them blanked out so one
      // citation is not read twice.
      for (const token of comment.text.matchAll(BACKTICKED)) {
        add(token[1] ?? '', comment.start + (token.index ?? 0) + 1)
      }
      const prose = comment.text.replace(BACKTICKED, (span) => ' '.repeat(span.length))
      for (const token of prose.matchAll(PROSE_TOKEN)) {
        add(token[0], comment.start + (token.index ?? 0))
      }
      if (citations.length === before) pathless.push({ file, line: lineAt(text, comment.start) })
    }
  }
  return { citations, pathless }
}

type Resolution =
  | { kind: 'resolved'; files: string[] }
  | { kind: 'ambiguous'; count: number }
  | { kind: 'missing' }

/**
 * Paths are compared with forward slashes, and case-insensitively on Windows,
 * where the file system is. Elsewhere case is significant, as it is on disk.
 */
function canonical(path: string): string {
  const slashed = path.replace(/\\/g, '/')
  return process.platform === 'win32' ? slashed.toLowerCase() : slashed
}

/**
 * The files a citation names: an exact path first, then a unique path suffix
 * (comments cite package-relative paths such as `nexuusbot/plugins/render.py`).
 * Several suffix matches are ambiguous and never guessed between.
 */
function resolveCitation(token: string, source: ExportTree): Resolution {
  const wanted = canonical(token)
  if (token.endsWith('*')) {
    const prefix = wanted.slice(0, -1)
    const matches = source.files.filter((file) => {
      const path = canonical(file)
      return path.startsWith(prefix) || path.includes(`/${prefix}`)
    })
    return matches.length > 0 ? { kind: 'resolved', files: matches } : { kind: 'missing' }
  }
  const exactFile = source.files.find((file) => canonical(file) === wanted)
  if (exactFile !== undefined) return { kind: 'resolved', files: [exactFile] }
  const exactDir = source.dirs.find((dir) => canonical(dir) === wanted)
  if (exactDir !== undefined) return { kind: 'resolved', files: filesUnder(source, exactDir) }
  const fileMatches = source.files.filter((file) => canonical(file).endsWith(`/${wanted}`))
  if (fileMatches.length === 1) return { kind: 'resolved', files: fileMatches }
  if (fileMatches.length > 1) return { kind: 'ambiguous', count: fileMatches.length }
  const dirMatches = source.dirs.filter((dir) => canonical(dir).endsWith(`/${wanted}`))
  if (dirMatches.length === 1) {
    return { kind: 'resolved', files: filesUnder(source, dirMatches[0] ?? '') }
  }
  if (dirMatches.length > 1) return { kind: 'ambiguous', count: dirMatches.length }
  return { kind: 'missing' }
}

function filesUnder(source: ExportTree, dir: string): string[] {
  return source.files.filter((file) => file.startsWith(`${dir}/`))
}

/** A file node id, or null when the path breaks the id grammar (a space, a colon). */
function fileNodeId(repo: 'nexuus-bot' | 'agent-desk', file: string): string | null {
  const id = `${repo}:File/${file}`
  return nodeIdSchema.safeParse(id).success ? id : null
}

function provenanceEdges(
  exportDir: string,
  targetTree: ExportTree,
  sourceTree: ExportTree | null,
  issues: DecisionsIssue[],
  summary: DecisionsSummary,
): Edge[] {
  const { citations, pathless } = provenanceCitations(exportDir, targetTree.files)
  for (const comment of pathless) {
    issues.push({
      path: comment.file,
      line: comment.line,
      message: 'Provenance comment cites no path',
    })
    summary.proseOnlyComments += 1
  }
  if (sourceTree === null) {
    for (const citation of citations) {
      issues.push({
        path: citation.file,
        line: citation.line,
        message: `Cannot check citation target without a source export: ${citation.token}`,
      })
      summary.uncheckedCitations += 1
    }
    return []
  }
  return citations.flatMap((citation) => citationEdges(citation, sourceTree, issues, summary))
}

/** Resolve one citation into edges; a problem becomes an issue, never an edge. */
function citationEdges(
  citation: Citation,
  sourceTree: ExportTree,
  issues: DecisionsIssue[],
  summary: DecisionsSummary,
): Edge[] {
  const resolution = resolveCitation(citation.token, sourceTree)
  if (resolution.kind === 'missing') {
    issues.push({
      path: citation.file,
      line: citation.line,
      message: `Citation target not found in the source export: ${citation.token}`,
    })
    summary.unresolvedCitations += 1
    return []
  }
  if (resolution.kind === 'ambiguous') {
    issues.push({
      path: citation.file,
      line: citation.line,
      message: `Citation target is ambiguous in the source export: ${citation.token} (${resolution.count} matches)`,
    })
    summary.ambiguousCitations += 1
    return []
  }
  const sourceId = fileNodeId('nexuus-bot', citation.file)
  if (sourceId === null) {
    issues.push({
      path: citation.file,
      line: citation.line,
      message: `File path cannot form a node id: ${citation.file}`,
    })
    summary.invalidFileIds += 1
    return []
  }
  const edges: Edge[] = []
  for (const target of resolution.files) {
    const targetId = fileNodeId('agent-desk', target)
    if (targetId === null) {
      issues.push({
        path: citation.file,
        line: citation.line,
        message: `File path cannot form a node id: ${target}`,
      })
      summary.invalidFileIds += 1
      continue
    }
    edges.push({
      id: `references|${sourceId}|${targetId}`,
      source: sourceId,
      target: targetId,
      relation: 'references',
      props: { citation: `${citation.file}:${citation.line}`, token: citation.token },
      provenance: 'parsed',
    })
  }
  return edges
}
const BARE_HEX = /(?<![0-9a-zA-Z`])[0-9a-f]{7,40}(?![0-9a-zA-Z`])/g
const HEX_COMMIT = /^[0-9a-f]{7,40}$/

/**
 * Commit ids a decision cites: backticked hex tokens plus bare hex tokens.
 * A token needs a letter a-f, so a numeric id such as a run number is not
 * mistaken for a commit. Whether an id exists is checked later by git.
 */
function commitRefs(text: string): string[] {
  const found: string[] = []
  for (const match of text.matchAll(BACKTICKED)) {
    const token = match[1] ?? ''
    if (HEX_COMMIT.test(token) && /[a-f]/.test(token)) found.push(token)
  }
  for (const match of text.matchAll(BARE_HEX)) {
    if (/[a-f]/.test(match[0])) found.push(match[0])
  }
  return [...new Set(found)]
}

function ticketRefs(text: string): number[] {
  const numbers = new Set<number>()
  for (const match of text.matchAll(/#(\d+)/g)) numbers.add(Number(match[1]))
  return [...numbers].sort((left, right) => left - right)
}

function decisionLogNodes(text: string, pinnedCommit: string, issues: DecisionsIssue[]): Node[] {
  const nodes: Node[] = []
  for (const row of parseTableRows(text)) {
    if (row.cells.length !== 4) {
      issues.push({
        path: DECISIONS_DOC,
        line: row.line,
        message: `Decision row has ${row.cells.length} cells; expected 4`,
      })
      continue
    }
    const [rawId = '', date = '', decision = '', why = ''] = row.cells
    const id = rawId.trim()
    if (id === '') {
      issues.push({ path: DECISIONS_DOC, line: row.line, message: 'Decision row has no id' })
      continue
    }
    if (!nodeIdSchema.safeParse(`shared:Decision/${id}`).success) {
      issues.push({
        path: DECISIONS_DOC,
        line: row.line,
        message: `Decision id is not addressable: ${id}`,
      })
      continue
    }
    const rowText = row.cells.join(' ')
    nodes.push({
      id: `shared:Decision/${id}`,
      repo: 'shared',
      kind: 'Decision',
      label: id,
      file: DECISIONS_DOC,
      line: row.line,
      props: {
        source: 'decisions_log',
        decisionId: id,
        date,
        decision,
        why,
        tickets: ticketRefs(rowText),
        commits: commitRefs(rowText),
        pinnedCommit,
      },
      provenance: 'parsed',
      extractor: DECISIONS_EXTRACTOR,
    })
  }
  return nodes
}

function readDocument(
  exportDir: string,
  path: string,
  label: string,
  issues: DecisionsIssue[],
): string | null {
  try {
    return readFileSync(joinPath(exportDir, path), 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    issues.push({
      path,
      message:
        code === 'ENOENT'
          ? `${label} not found in the export`
          : `Could not read ${label} from the export`,
    })
    return null
  }
}

function joinPath(root: string, relative: string): string {
  return `${root.replace(/[\\/]+$/, '')}/${relative}`
}
