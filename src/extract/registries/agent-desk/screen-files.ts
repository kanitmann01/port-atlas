import { readFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import type { Edge, Node } from '../../../shared/contracts.ts'
import { fileNodeId } from '../../../shared/ids.ts'
import { parseTs, type ShellRoute } from './app-shell.ts'
import { byId, errorLine, errorMessage, normalizePath } from './support.ts'
import type { RegistryIssue } from './types.ts'

/** Files the walk can parse for imports; anything else is a leaf. */
const CODE_FILE = /\.(ts|tsx|js|jsx|mjs|cjs)$/
/** Suffixes a specifier may omit, in resolution order. */
const FILE_EXTENSIONS = ['.tsx', '.ts', '.jsx', '.js', '.mjs', '.cjs', '.json', '.css']
/** A folder import resolves to its index file. */
const INDEX_FILES = ['index.tsx', 'index.ts', 'index.jsx', 'index.js']

interface StatementNode {
  type?: unknown
  source?: { value?: unknown }
  specifiers?: Array<{ local?: { name?: unknown } }>
}

/** The top-level statements of a module, read structurally. */
function programStatements(ast: unknown): StatementNode[] {
  const program = (ast as { program?: { body?: unknown } } | null)?.program
  return Array.isArray(program?.body) ? (program.body as StatementNode[]) : []
}

/** Parse one code file of the module; a bad file becomes an issue and a leaf. */
function parseCode(exportDir: string, file: string, issues: RegistryIssue[]): unknown | null {
  if (!CODE_FILE.test(file)) return null
  const text = readFileSync(join(exportDir, file), 'utf8')
  try {
    return parseTs(file, text)
  } catch (error) {
    const line = errorLine(error)
    issues.push({
      path: file,
      ...(line === undefined ? {} : { line }),
      message: `Could not parse a screen module file: ${errorMessage(error)}`,
    })
    return null
  }
}

/** The module specifier each local identifier is bound to by an import. */
export function importBindings(ast: unknown): Map<string, string> {
  const bindings = new Map<string, string>()
  for (const statement of programStatements(ast)) {
    if (statement.type !== 'ImportDeclaration') continue
    const source = statement.source?.value
    if (typeof source !== 'string') continue
    for (const specifier of statement.specifiers ?? []) {
      const local = specifier.local?.name
      if (typeof local === 'string' && !bindings.has(local)) bindings.set(local, source)
    }
  }
  return bindings
}

/** Every module specifier a file imports or re-exports. */
export function moduleSpecifiers(ast: unknown): string[] {
  const specifiers = new Set<string>()
  for (const statement of programStatements(ast)) {
    if (
      statement.type !== 'ImportDeclaration' &&
      statement.type !== 'ExportNamedDeclaration' &&
      statement.type !== 'ExportAllDeclaration'
    ) {
      continue
    }
    const source = statement.source?.value
    if (typeof source === 'string') specifiers.add(source)
  }
  return [...specifiers]
}

/**
 * The export file a relative specifier names, or null when it resolves to
 * nothing: the path itself, then each known suffix, then an index file.
 */
export function resolveModule(
  fromFile: string,
  specifier: string,
  files: ReadonlySet<string>,
): string | null {
  if (!specifier.startsWith('.')) return null
  const base = posix.normalize(posix.join(posix.dirname(fromFile), specifier))
  if (base === '.' || base === '..' || base.startsWith('../')) return null
  const candidates = [
    base,
    ...FILE_EXTENSIONS.map((extension) => `${base}${extension}`),
    ...INDEX_FILES.map((index) => `${base}/${index}`),
  ]
  return candidates.find((candidate) => files.has(candidate)) ?? null
}

/**
 * The entry file plus every file it reaches through relative imports that
 * resolve inside its own folder. A file outside the folder is shared code and
 * ends the walk there; the visited set ends a circular import.
 */
export function moduleFiles(
  entry: string,
  exportDir: string,
  files: readonly string[],
  issues: RegistryIssue[],
): string[] {
  const known = new Set(files)
  const folder = posix.dirname(entry)
  const visited = new Set([entry])
  const queue = [entry]
  while (queue.length > 0) {
    const current = queue.shift()
    if (current === undefined) break
    const ast = parseCode(exportDir, current, issues)
    if (ast === null) continue
    for (const specifier of moduleSpecifiers(ast)) {
      const resolved = resolveModule(current, specifier, known)
      if (resolved === null || visited.has(resolved)) continue
      if (!resolved.startsWith(`${folder}/`)) continue
      visited.add(resolved)
      queue.push(resolved)
    }
  }
  return [...visited].sort()
}

/** The App file's AST and the module specifier its imports bind each name to. */
interface AppModule {
  ast: unknown
  bindings: Map<string, string>
}

/** Whether a file itself declares the name: a function, class or variable of it. */
export function declaresComponent(ast: unknown, name: string): boolean {
  for (const statement of programStatements(ast)) {
    const node = statement as StatementNode & {
      id?: { name?: unknown }
      declarations?: Array<{ id?: { name?: unknown } }>
    }
    if (node.id?.name === name) return true
    if ((node.declarations ?? []).some((entry) => entry.id?.name === name)) return true
  }
  return false
}

/**
 * The file that implements a screen: the import binding of the component its
 * branch renders, or the App file itself when the component is declared
 * there. A component that is neither, or a missing entry file, is an issue
 * and no edges, never a failed build.
 */
function entryFile(
  route: ShellRoute,
  app: AppModule,
  files: ReadonlySet<string>,
  issues: RegistryIssue[],
): string | null {
  const specifier = app.bindings.get(route.component)
  const where = route.line === undefined ? {} : { line: route.line }
  if (specifier === undefined) {
    if (declaresComponent(app.ast, route.component)) return route.file
    issues.push({
      path: route.file,
      ...where,
      message: `Screen ${route.href}: ${route.component} is neither imported nor declared in ${route.file}`,
    })
    return null
  }
  const resolved = resolveModule(route.file, specifier, files)
  if (resolved !== null) return resolved
  issues.push({
    path: route.file,
    ...where,
    message: `Screen ${route.href}: the entry file for ${route.component} (${specifier}) is missing from the export`,
  })
  return null
}

/**
 * Screen contains each file of the module that implements it: the entry file
 * its branch's component is imported from, and every file that entry file
 * reaches inside its own folder. Parsed facts, cited at the App.tsx branch.
 */
export function screenFileEdges(
  screens: readonly Node[],
  routes: readonly ShellRoute[],
  exportDir: string,
  files: readonly string[],
  issues: RegistryIssue[],
): Edge[] {
  const byHref = new Map<string, Node>()
  for (const screen of screens) {
    const href = normalizePath(String(screen.props.href))
    if (!byHref.has(href)) byHref.set(href, screen)
  }
  const known = new Set(files)
  const appByFile = new Map<string, AppModule>()
  const edges = new Map<string, Edge>()
  for (const route of routes) {
    const screen = byHref.get(normalizePath(route.href))
    if (screen === undefined) continue
    let app = appByFile.get(route.file)
    if (app === undefined) {
      const ast = parseCode(exportDir, route.file, issues)
      app = { ast, bindings: ast === null ? new Map() : importBindings(ast) }
      appByFile.set(route.file, app)
    }
    const entry = entryFile(route, app, known, issues)
    if (entry === null) continue
    const evidence = [
      `${screen.repo}:${route.file}${route.line === undefined ? '' : `:${route.line}`}`,
    ]
    for (const file of moduleFiles(entry, exportDir, files, issues)) {
      const target = fileNodeId(screen.repo, file)
      const id = `${screen.id}|contains|${target}`
      if (edges.has(id)) continue
      edges.set(id, {
        id,
        source: screen.id,
        target,
        relation: 'contains',
        props: {},
        provenance: 'parsed',
        evidence,
      })
    }
  }
  return [...edges.values()].sort(byId)
}
