import { parseNodeId } from './ids.ts'

/** Extensions accepted for file evidence pointers. */
const EVIDENCE_EXTENSIONS = new Set([
  'py',
  'pyi',
  'pyw',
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
  'sc',
  'ex',
  'exs',
  'hs',
  'lhs',
  'dart',
  'pl',
  'pm',
  'lua',
  'c',
  'h',
  'cc',
  'cpp',
  'cxx',
  'hpp',
  'cs',
  'fs',
  'fsx',
  'fsi',
  'vb',
  'vbs',
  'zig',
  'sol',
  'nim',
  'nims',
  'groovy',
  'gradle',
  'clj',
  'cljs',
  'cljc',
  'edn',
  'erl',
  'hrl',
  'ml',
  'mli',
  'mll',
  'mly',
  'f',
  'f90',
  'f95',
  'for',
  'jl',
  'r',
  'rmd',
  'm',
  'mm',
  'v',
  'sv',
  'vhd',
  'vhdl',
  'asm',
  's',
  'wasm',
  'wat',
  'coffee',
  'cr',
  'd',
  'elm',
  'purs',
  'res',
  'resi',
  're',
  'rei',
  'tcl',
  'awk',
  'sed',
  'sql',
  'graphql',
  'gql',
  'proto',
  'avsc',
  'thrift',
  'json',
  'jsonc',
  'json5',
  'md',
  'mdx',
  'rst',
  'adoc',
  'yml',
  'yaml',
  'toml',
  'ini',
  'cfg',
  'conf',
  'properties',
  'env',
  'css',
  'scss',
  'sass',
  'less',
  'styl',
  'html',
  'htm',
  'xhtml',
  'xml',
  'xsd',
  'xsl',
  'xslt',
  'sh',
  'bash',
  'zsh',
  'fish',
  'ps1',
  'psm1',
  'bat',
  'cmd',
  'vue',
  'svelte',
  'astro',
  'graphqls',
  'tf',
  'tfvars',
  'hcl',
  'dockerfile',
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

export interface EvidenceFileFact {
  repository: string
  path: string
  lineCount: number
}

export interface EvidenceAvailabilityContext {
  /** Repository tokens the evidence may name. Required: no repo checks are ever skipped. */
  repos: ReadonlySet<string>
  /** Exact graph node ids available in the context. */
  nodeIds?: ReadonlySet<string> | undefined
  /** Real files with repository identity and full line count. Required. */
  files: readonly EvidenceFileFact[]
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
      repo?: string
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

function validRelativePath(raw: string): string | null {
  const path = raw.replaceAll('\\', '/')
  if (path === '' || path.startsWith('/')) return null
  const segments = path.split('/')
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) return null
  return path
}

function isPlaceholderPath(path: string): boolean {
  const normalized = normalizeEvidencePath(path).toLowerCase()
  if (PLACEHOLDER_EVIDENCE.has(normalized)) return true
  const segments = normalized.split('/')
  if (segments.length !== 1) return false
  const base = segments[0] ?? ''
  if (PLACEHOLDER_EVIDENCE.has(base)) return true
  const dot = base.lastIndexOf('.')
  const stem = dot > 0 ? base.slice(0, dot) : base
  return PLACEHOLDER_STEMS.has(stem)
}

interface ParsedFilePointer {
  path: string
  repo?: string
  startLine?: number
  endLine?: number
}

function parseFilePointer(raw: string, repo?: string): ParsedFilePointer | null {
  const match = /^([A-Za-z0-9_@+.-]+(?:\/[A-Za-z0-9_@+.-]+)*)(?::(\d+)(?:-(\d+))?)?$/.exec(raw)
  if (match === null) return null
  const path = validRelativePath(match[1] as string)
  if (path === null) return null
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
    path,
    ...(repo === undefined ? {} : { repo }),
    ...(startLine === undefined ? {} : { startLine }),
    ...(endLine === undefined ? {} : { endLine }),
  }
}

function parseFileNodeId(raw: string): ParsedEvidencePointer | null {
  const node = parseNodeId(raw)
  if (node === null || node.repo === 'item') return null
  const slash = node.local.indexOf('/')
  if (slash <= 0) return null
  const nodeKind = node.local.slice(0, slash)
  const key = node.local.slice(slash + 1)
  if (PLACEHOLDER_STEMS.has(key.toLowerCase())) return null
  if (nodeKind !== 'File') {
    return { kind: 'node', repo: node.repo, nodeKind, local: node.local }
  }
  const path = validRelativePath(key)
  if (path === null) return null
  const ext = extensionOf(path)
  if (ext === undefined || !EVIDENCE_EXTENSIONS.has(ext)) return null
  if (isPlaceholderPath(path)) return null
  return { kind: 'node', repo: node.repo, nodeKind, local: node.local, filePath: path }
}

/**
 * Strict evidence pointer format (ticket #211): a graph node id
 * `<repo>:<Kind>/<key>` (D4 File node ids name a real relative path), a
 * repository-prefixed file pointer `<repo>:<path>[:line[-end]]`, or a relative
 * file path with a known extension and optional positive line range.
 * Placeholders such as `placeholder`, `todo`, `fabricated`, `xxxx`, `abcd` or
 * `file.txt` are never pointers. Paths are validated as relative with no
 * empty, `.` or `..` segments.
 */
export function parseEvidencePointer(raw: string): ParsedEvidencePointer | null {
  const trimmed = raw.trim()
  if (trimmed === '') return null
  if (PLACEHOLDER_EVIDENCE.has(trimmed.toLowerCase())) return null

  if (/^[A-Za-z0-9][A-Za-z0-9._-]*:File\//.test(trimmed)) {
    return parseFileNodeId(trimmed)
  }

  const repoPrefix = /^([A-Za-z0-9][A-Za-z0-9._-]*):(.+)$/.exec(trimmed)
  if (repoPrefix !== null) {
    const repo = repoPrefix[1] as string
    const rest = repoPrefix[2] as string
    const hasLineSuffix = /:\d+(?:-\d+)?$/.test(rest)
    const firstSegment = rest.split('/')[0] ?? ''
    if (hasLineSuffix || !/^[A-Z]/.test(firstSegment)) {
      const file = parseFilePointer(rest, repo)
      if (file !== null) return { kind: 'file', ...file }
    }
  }

  const node = parseFileNodeId(trimmed)
  if (node !== null) return node

  const file = parseFilePointer(trimmed)
  if (file !== null) return { kind: 'file', ...file }
  return null
}

/** Whether a string is a concrete evidence pointer (not a placeholder). */
export function isConcreteEvidencePointer(raw: string): boolean {
  return parseEvidencePointer(raw) !== null
}

/** One grounded pointer matched to repository identity and file line facts. */
export interface MatchedEvidenceFact {
  pointer: string
  parsed: ParsedEvidencePointer
  repository: string
  kind: 'file' | 'node'
  path?: string | undefined
  startLine?: number | undefined
  endLine?: number | undefined
  lineCount?: number | undefined
}

function fileFactFor(
  context: EvidenceAvailabilityContext,
  repository: string,
  path: string,
): EvidenceFileFact | undefined {
  return context.files.find((file) => file.repository === repository && file.path === path)
}

/**
 * Resolve one parsed evidence pointer against real repository, file and line
 * facts. Node ids need a known repository and exact node or File path; file
 * pointers need a repository and a real file whose line count covers any
 * requested range. No repository or line check is ever skipped.
 */
export function matchEvidencePointer(
  raw: string,
  context: EvidenceAvailabilityContext,
): MatchedEvidenceFact | null {
  const parsed = parseEvidencePointer(raw)
  if (parsed === null) return null
  const nodeIds = context.nodeIds ?? new Set<string>()
  const trimmed = raw.trim()
  if (parsed.kind === 'node') {
    const repoKnown =
      context.repos.has(parsed.repo) || (parsed.repo === 'shared' && nodeIds.has(trimmed))
    if (!repoKnown) return null
    const file =
      parsed.filePath === undefined ? undefined : fileFactFor(context, parsed.repo, parsed.filePath)
    if (nodeIds.has(trimmed)) {
      return {
        pointer: raw,
        parsed,
        repository: parsed.repo,
        kind: 'node',
        ...(parsed.filePath === undefined ? {} : { path: parsed.filePath }),
        ...(file === undefined ? {} : { lineCount: file.lineCount }),
      }
    }
    if (parsed.filePath === undefined || file === undefined) return null
    return {
      pointer: raw,
      parsed,
      repository: parsed.repo,
      kind: 'node',
      path: parsed.filePath,
      lineCount: file.lineCount,
    }
  }
  if (parsed.repo !== undefined && !context.repos.has(parsed.repo)) return null
  const endLine = parsed.endLine ?? parsed.startLine
  const candidates = context.files.filter(
    (file) =>
      file.path === parsed.path &&
      context.repos.has(file.repository) &&
      (parsed.repo === undefined || file.repository === parsed.repo) &&
      (parsed.startLine === undefined ||
        endLine === undefined ||
        (parsed.startLine <= file.lineCount && endLine <= file.lineCount)),
  )
  const file = candidates[0]
  if (file === undefined) return null
  return {
    pointer: raw,
    parsed,
    repository: file.repository,
    kind: 'file',
    path: parsed.path,
    ...(parsed.startLine === undefined ? {} : { startLine: parsed.startLine }),
    ...(parsed.endLine === undefined ? {} : { endLine: parsed.endLine }),
    lineCount: file.lineCount,
  }
}

/**
 * Whether a parsed pointer resolves to real evidence in the supplied context.
 */
export function evidencePointerAvailable(
  raw: string,
  context: EvidenceAvailabilityContext,
): boolean {
  return matchEvidencePointer(raw, context) !== null
}
