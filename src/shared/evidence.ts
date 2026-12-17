import { parseNodeId } from './ids.ts'

/** Extensions accepted for file evidence pointers. */
const EVIDENCE_EXTENSIONS = new Set([
  'py',
  'pyi',
  'ts',
  'tsx',
  'mts',
  'cts',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'go',
  'rb',
  'rs',
  'java',
  'kt',
  'kts',
  'swift',
  'php',
  'scala',
  'ex',
  'exs',
  'hs',
  'dart',
  'pl',
  'lua',
  'c',
  'h',
  'cc',
  'cpp',
  'cxx',
  'hpp',
  'cs',
  'json',
  'jsonc',
  'md',
  'mdx',
  'yml',
  'yaml',
  'toml',
  'ini',
  'cfg',
  'conf',
  'css',
  'scss',
  'less',
  'html',
  'htm',
  'xml',
  'sql',
  'sh',
  'bash',
  'zsh',
  'ps1',
  'vue',
  'svelte',
  'graphql',
  'proto',
  'txt',
  'lock',
])

const PLACEHOLDER_EVIDENCE = new Set([
  'placeholder',
  'todo',
  'tbd',
  'fixme',
  'fabricated',
  'xxxx',
  'xxxxx',
  'abcd',
  'dummy',
  'fake',
  'sample',
  'example',
  'test',
  'none',
  'n/a',
  'na',
  'x',
  'the',
  'file',
  'path',
  'slot',
  'unknown',
  'file.txt',
  'path/to/file',
  'path/to/file.txt',
  'example.ts',
  'placeholder.ts',
  'placeholder.txt',
])

const PLACEHOLDER_STEMS = new Set([
  'placeholder',
  'todo',
  'tbd',
  'fixme',
  'fabricated',
  'xxxx',
  'xxxxx',
  'abcd',
  'dummy',
  'fake',
  'sample',
  'example',
  'test',
  'none',
  'unknown',
])

export interface EvidenceAvailabilityContext {
  /** Repository tokens the evidence may name (mapping slices know their repos). */
  repos?: ReadonlySet<string> | undefined
  /** Exact graph node ids available in the context. */
  nodeIds?: ReadonlySet<string> | undefined
  /** Relative file paths available in the context. */
  filePaths?: ReadonlySet<string> | undefined
  /** Known line count per file path, used to reject out-of-range line pointers. */
  fileLineCounts?: ReadonlyMap<string, number> | undefined
}

export type ParsedEvidencePointer =
  | {
      kind: 'node'
      repo: string
      nodeKind: string
      local: string
      filePath?: string
    }
  | {
      kind: 'file'
      path: string
      startLine?: number
      endLine?: number
    }

export function normalizeEvidencePath(path: string): string {
  return path.replaceAll('\\', '/').replace(/^\.\//, '')
}

function extensionOf(path: string): string | undefined {
  const dot = path.lastIndexOf('.')
  if (dot <= 0 || dot === path.length - 1) return undefined
  return path.slice(dot + 1).toLowerCase()
}

function isPlaceholderPath(path: string): boolean {
  const normalized = normalizeEvidencePath(path).toLowerCase()
  if (PLACEHOLDER_EVIDENCE.has(normalized)) return true
  const segments = normalized.split('/')
  for (const segment of segments) {
    if (PLACEHOLDER_EVIDENCE.has(segment)) return true
  }
  const base = segments[segments.length - 1] ?? ''
  const dot = base.lastIndexOf('.')
  const stem = dot > 0 ? base.slice(0, dot) : base
  return PLACEHOLDER_STEMS.has(stem)
}

/**
 * Strict evidence pointer format (ticket #211): either a graph node id
 * `<repo>:<Kind>/<key>` (D4 File node ids name a real relative path) or a
 * relative file path with a known extension and optional positive line range
 * `:line` or `:start-end`. Placeholders such as `placeholder`, `todo`,
 * `fabricated`, `xxxx`, `abcd` or `file.txt` are never pointers.
 */
export function parseEvidencePointer(raw: string): ParsedEvidencePointer | null {
  const trimmed = raw.trim()
  if (trimmed === '') return null
  if (PLACEHOLDER_EVIDENCE.has(trimmed.toLowerCase())) return null

  const node = parseNodeId(trimmed)
  if (node !== null && node.repo !== 'item') {
    const slash = node.local.indexOf('/')
    if (slash <= 0) return null
    const nodeKind = node.local.slice(0, slash)
    const key = node.local.slice(slash + 1)
    if (PLACEHOLDER_STEMS.has(key.toLowerCase())) return null
    if (nodeKind === 'File') {
      const path = normalizeEvidencePath(key)
      const ext = extensionOf(path)
      if (ext === undefined || !EVIDENCE_EXTENSIONS.has(ext)) return null
      if (isPlaceholderPath(path)) return null
      return { kind: 'node', repo: node.repo, nodeKind, local: node.local, filePath: path }
    }
    return { kind: 'node', repo: node.repo, nodeKind, local: node.local }
  }

  const match = /^([A-Za-z0-9_@+.-]+(?:\/[A-Za-z0-9_@+.-]+)*)(?::(\d+)(?:-(\d+))?)?$/.exec(trimmed)
  if (match === null) return null
  const path = normalizeEvidencePath(match[1] as string)
  if (path.startsWith('/') || path.split('/').includes('..')) return null
  const ext = extensionOf(path)
  if (ext === undefined || !EVIDENCE_EXTENSIONS.has(ext)) return null
  if (isPlaceholderPath(path)) return null
  if (ext === 'txt' && !path.includes('/')) return null
  const startLine = match[2] === undefined ? undefined : Number(match[2])
  const endLine = match[3] === undefined ? startLine : Number(match[3])
  if (startLine !== undefined) {
    if (!Number.isInteger(startLine) || startLine < 1) return null
    if (endLine !== undefined && (!Number.isInteger(endLine) || endLine < startLine)) return null
  }
  return {
    kind: 'file',
    path,
    ...(startLine === undefined ? {} : { startLine }),
    ...(endLine === undefined ? {} : { endLine }),
  }
}

/** Whether a string is a concrete evidence pointer (not a placeholder). */
export function isConcreteEvidencePointer(raw: string): boolean {
  return parseEvidencePointer(raw) !== null
}

/**
 * Whether a parsed pointer resolves to real evidence in the supplied context.
 * Node ids must be named node ids (or a File node id whose repo and path are
 * both known); file pointers must name a known path and, when lines are given,
 * stay within the known line count. Repos are checked when the context names
 * its repositories, so an invented repository token cannot borrow a real path.
 */
export function evidencePointerAvailable(
  raw: string,
  context: EvidenceAvailabilityContext,
): boolean {
  const parsed = parseEvidencePointer(raw)
  if (parsed === null) return false
  const nodeIds = context.nodeIds ?? new Set<string>()
  const filePaths = context.filePaths ?? new Set<string>()
  const repos = context.repos
  if (parsed.kind === 'node') {
    if (nodeIds.has(raw.trim())) return true
    if (parsed.filePath === undefined || !filePaths.has(parsed.filePath)) return false
    if (repos !== undefined && !repos.has(parsed.repo)) return false
    return true
  }
  if (!filePaths.has(parsed.path)) return false
  if (parsed.startLine !== undefined && context.fileLineCounts !== undefined) {
    const lineCount = context.fileLineCounts.get(parsed.path)
    if (lineCount === undefined) return false
    const endLine = parsed.endLine ?? parsed.startLine
    if (parsed.startLine > lineCount || endLine > lineCount) return false
  }
  return true
}
