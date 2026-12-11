import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from '@babel/parser'
import type { Edge, Node } from '../../shared/contracts.ts'
import type { Json, JsonObject } from '../../shared/json.ts'
import { findPython, runProcess } from './python-ast.ts'

/** The pin and export a registry adapter reads; the build owns the pin. */
export interface RegistryAdapterInput {
  exportDir: string
  commit: string
}

/** A file the adapter could not read or parse, with where it stopped. */
export interface RegistryIssue {
  path: string
  line?: number
  message: string
}

/** What one registry adapter produced for the build to load. */
export interface RegistryAdapterResult {
  nodes: Node[]
  edges: Edge[]
  issues: RegistryIssue[]
  summary: Record<string, number>
}

const EXTRACTOR = 'agent-desk-registry'

/** The AST script next to this module, run by the Python interpreter. */
const SCRIPT_PATH = fileURLToPath(new URL('./agent-desk-ast.py', import.meta.url))

/** One Route(...) row as the AST script reports it. */
interface AstRoute {
  method: string
  path: string
  handler: string
  line: number
  prefix?: boolean
  arg?: string
  suffix?: string
}

/** One key/value row of a settings mapping; `expr` when the value is not literal. */
interface AstEntry {
  key: string
  line: number
  value?: Json
  expr?: string
}

/** One register_step(Step(...)) call: the step's name, order and line. */
interface AstStep {
  name: string
  order?: number
  orderExpr?: string
  line: number
}

/** One Python file the AST script read: its facts, or why it could not be read. */
interface AstFile {
  path: string
  routes?: AstRoute[]
  toggles?: AstEntry[]
  choices?: AstEntry[]
  textKeys?: AstEntry[]
  steps?: AstStep[]
  error?: string
  line?: number
}

interface AstOutput {
  files?: AstFile[]
}

interface PythonFacts {
  astFiles: AstFile[]
  issues: RegistryIssue[]
}

/** Run the AST script over the export; no Python file means no interpreter needed. */
async function pythonFacts(exportDir: string, files: readonly string[]): Promise<PythonFacts> {
  if (!files.some((file) => file.endsWith('.py'))) return { astFiles: [], issues: [] }
  const interpreter = findPython()
  if (interpreter === null) {
    return {
      astFiles: [],
      issues: [
        {
          path: 'python3',
          message:
            'No Python interpreter found on PATH (tried python3 and python); install Python 3 to parse the Python registries',
        },
      ],
    }
  }
  const result = await runProcess(interpreter, [SCRIPT_PATH, exportDir])
  if (result.code !== 0) {
    const detail = result.stderr.trim()
    return {
      astFiles: [],
      issues: [
        {
          path: 'agent-desk-ast.py',
          message: `The AST script failed with exit code ${result.code}${detail === '' ? '' : `: ${detail}`}`,
        },
      ],
    }
  }
  let output: AstOutput
  try {
    output = JSON.parse(result.stdout) as AstOutput
  } catch (error) {
    return {
      astFiles: [],
      issues: [
        {
          path: 'agent-desk-ast.py',
          message: `The AST script wrote invalid JSON: ${errorMessage(error)}`,
        },
      ],
    }
  }
  const astFiles = output.files ?? []
  const issues = astFiles
    .filter((file) => file.error !== undefined)
    .map((file) => ({
      path: file.path,
      ...(file.line === undefined ? {} : { line: file.line }),
      message: `Could not parse the Python file: ${file.error}`,
    }))
  return { astFiles, issues }
}

/** A Route node per table row, with the citation of the row it was read from. */
function routeNodes(astFiles: readonly AstFile[]): Node[] {
  const nodes = new Map<string, Node>()
  for (const file of astFiles) {
    for (const row of file.routes ?? []) {
      const id = `agent-desk:Route/${row.method}:${row.path}`
      if (nodes.has(id)) continue
      const props: JsonObject = { method: row.method, path: row.path, handler: row.handler }
      if (row.prefix === true) props.prefix = true
      if (row.arg !== undefined && row.arg !== 'none') props.arg = row.arg
      if (row.suffix !== undefined && row.suffix !== '') props.suffix = row.suffix
      nodes.set(id, {
        id,
        repo: 'agent-desk',
        kind: 'Route',
        label: `${row.method} ${row.path}`,
        file: file.path,
        line: row.line,
        props,
        provenance: 'parsed',
        extractor: EXTRACTOR,
      })
    }
  }
  return [...nodes.values()]
}

/** Directories that never hold registries: VCS data, caches and dead code. */
const SKIP_DIRS = new Set([
  'node_modules',
  '__pycache__',
  '.venv',
  'venv',
  'build',
  'dist',
  'archive',
  '.pytest_cache',
  '.worktrees',
])

/** Every file under the export, as sorted POSIX paths relative to its root. */
function walkFiles(root: string): string[] {
  const files: string[] = []
  const visit = (dir: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    )
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue
        visit(full)
      } else if (entry.isFile()) {
        files.push(relative(root, full).split(sep).join('/'))
      }
    }
  }
  visit(root)
  return files
}

function byId(a: { id: string }, b: { id: string }): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

/** Issues in a stable order: by path, then line, then message. */
function sortIssues(a: RegistryIssue, b: RegistryIssue): number {
  if (a.path !== b.path) return a.path < b.path ? -1 : 1
  if ((a.line ?? 0) !== (b.line ?? 0)) return (a.line ?? 0) - (b.line ?? 0)
  return a.message < b.message ? -1 : a.message > b.message ? 1 : 0
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** The source line a parser error points at, when it carries one. */
function errorLine(error: unknown): number | undefined {
  if (error === null || typeof error !== 'object') return undefined
  const loc = (error as { loc?: { line?: unknown } }).loc
  return typeof loc?.line === 'number' ? loc.line : undefined
}

/** The 1-based line the first occurrence of `needle` sits on, if any. */
function lineOf(text: string, needle: string): number | undefined {
  const lines = text.split(/\r?\n/)
  const index = lines.findIndex((line) => line.includes(needle))
  return index === -1 ? undefined : index + 1
}

/** A href as an id key: `/` is root, `/a/b` is `a-b`. */
function screenKey(href: string): string {
  const trimmed = href.replace(/^\/+/, '').replace(/\/+$/, '')
  return trimmed === '' ? 'root' : trimmed.split('/').join('-')
}

interface NavigationEntry {
  href: string
  label: string
}

function screenNodes(exportDir: string, files: readonly string[], issues: RegistryIssue[]): Node[] {
  const nodes: Node[] = []
  for (const file of files) {
    if (file !== 'navigation.json' && !file.endsWith('/navigation.json')) continue
    const text = readFileSync(join(exportDir, file), 'utf8')
    let entries: unknown
    try {
      entries = JSON.parse(text)
    } catch (error) {
      issues.push({
        path: file,
        message: `Could not read the navigation manifest: ${errorMessage(error)}`,
      })
      continue
    }
    if (!Array.isArray(entries)) {
      issues.push({
        path: file,
        message: 'Could not read the navigation manifest: expected an array of entries',
      })
      continue
    }
    for (const entry of entries as Array<Partial<NavigationEntry> | null>) {
      if (typeof entry?.href !== 'string' || typeof entry.label !== 'string') {
        issues.push({
          path: file,
          message: 'Could not read a navigation entry: expected href and label strings',
        })
        continue
      }
      const line = lineOf(text, `"href": "${entry.href}"`)
      nodes.push({
        id: `agent-desk:Screen/${screenKey(entry.href)}`,
        repo: 'agent-desk',
        kind: 'Screen',
        label: entry.label,
        file,
        ...(line === undefined ? {} : { line }),
        props: { href: entry.href, label: entry.label },
        provenance: 'parsed',
        extractor: EXTRACTOR,
      })
    }
  }
  return nodes.sort(byId)
}

/** A node of the Babel AST, read structurally so no extra types are needed. */
interface TsNode {
  type: string
  [key: string]: unknown
}

function asNode(value: unknown): TsNode | null {
  if (value === null || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  return typeof record.type === 'string' ? (record as TsNode) : null
}

/** Pre-order walk of a Babel AST, skipping source locations. */
function walk(node: unknown, visit: (node: TsNode) => void): void {
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit)
    return
  }
  if (node === null || typeof node !== 'object') return
  const record = node as Record<string, unknown>
  if (typeof record.type === 'string') visit(record as TsNode)
  for (const [key, value] of Object.entries(record)) {
    if (key === 'loc' || key === 'start' || key === 'end' || key === 'extra') continue
    walk(value, visit)
  }
}

function lineOfNode(node: TsNode): number | undefined {
  const loc = node.loc as { start?: { line?: unknown } } | undefined
  const line = loc?.start?.line
  return typeof line === 'number' ? line : undefined
}

/** Parse one TypeScript or TSX file with the Babel parser. */
function parseTs(file: string, text: string): unknown {
  return parse(text, {
    sourceType: 'module',
    plugins: file.endsWith('.tsx') ? ['typescript', 'jsx'] : ['typescript'],
  })
}

/** The name of a `isXPath(pathname)` call, or null for anything else. */
function pathPredicate(test: unknown): string | null {
  const call = asNode(test)
  if (call?.type !== 'CallExpression') return null
  const callee = asNode(call.callee)
  if (callee?.type !== 'Identifier') return null
  const name = String(callee.name)
  return name.endsWith('Path') ? name : null
}

/** The component name of a JSX element with a capitalised identifier, if any. */
function jsxComponent(value: unknown): string | null {
  const element = asNode(value)
  if (element?.type !== 'JSXElement') return null
  const opening = asNode(element.openingElement)
  const name = asNode(opening?.name)
  if (name?.type !== 'JSXIdentifier') return null
  const text = String(name.name)
  return /^[A-Z]/.test(text) ? text : null
}

/** One routing branch of the app shell: what it tests and what it renders. */
interface ShellBranch {
  predicate: string | null
  component: string
  branch: 'if' | 'ternary' | 'default'
  line?: number
}

/** The shell's `if (isXPath(...)) return <X/>` and ternary branches, in source order. */
function shellBranches(ast: unknown): ShellBranch[] {
  const branches: ShellBranch[] = []
  walk(ast, (node) => {
    if (node.type === 'IfStatement') {
      const predicate = pathPredicate(node.test)
      const consequent = asNode(node.consequent)
      if (predicate === null || consequent?.type !== 'ReturnStatement') return
      const component = jsxComponent(consequent.argument)
      if (component === null) return
      const line = lineOfNode(node)
      branches.push({ predicate, component, branch: 'if', ...(line === undefined ? {} : { line }) })
    } else if (node.type === 'ReturnStatement') {
      const argument = asNode(node.argument)
      if (argument?.type !== 'ConditionalExpression') return
      const predicate = pathPredicate(argument.test)
      if (predicate === null) return
      const line = lineOfNode(node)
      const hasLine = line === undefined ? {} : { line }
      const consequent = jsxComponent(argument.consequent)
      if (consequent !== null) {
        branches.push({ predicate, component: consequent, branch: 'ternary', ...hasLine })
      }
      const alternate = jsxComponent(argument.alternate)
      if (alternate !== null) {
        branches.push({ predicate: null, component: alternate, branch: 'default', ...hasLine })
      }
    }
  })
  return branches
}

/** The function a predicate is declared as, with its body to read. */
function declaredPredicate(node: TsNode): { name: string; body: TsNode } | null {
  if (node.type === 'FunctionDeclaration') {
    const id = asNode(node.id)
    const body = asNode(node.body)
    if (id?.type === 'Identifier' && body !== null) return { name: String(id.name), body }
    return null
  }
  if (node.type === 'VariableDeclarator') {
    const id = asNode(node.id)
    const init = asNode(node.init)
    if (id?.type !== 'Identifier' || init === null) return null
    if (init.type !== 'ArrowFunctionExpression' && init.type !== 'FunctionExpression') return null
    const body = asNode(init.body)
    return body === null ? null : { name: String(id.name), body }
  }
  return null
}

/**
 * The base path each predicate covers, read from the string literals in its
 * body: `/inbox` and `/inbox/` both give `/inbox`.
 */
function predicatePaths(
  exportDir: string,
  files: readonly string[],
  names: ReadonlySet<string>,
  issues: RegistryIssue[],
): Map<string, string> {
  const literals = new Map<string, string[]>()
  for (const file of files) {
    if (!/\.(ts|tsx)$/.test(file)) continue
    const text = readFileSync(join(exportDir, file), 'utf8')
    if (![...names].some((name) => text.includes(name))) continue
    let ast: unknown
    try {
      ast = parseTs(file, text)
    } catch (error) {
      const line = errorLine(error)
      issues.push({
        path: file,
        ...(line === undefined ? {} : { line }),
        message: `Could not parse a path predicate: ${errorMessage(error)}`,
      })
      continue
    }
    walk(ast, (node) => {
      const declared = declaredPredicate(node)
      if (declared === null || !names.has(declared.name)) return
      walk(declared.body, (inner) => {
        if (inner.type !== 'StringLiteral') return
        const value = String(inner.value)
        if (!value.startsWith('/')) return
        const list = literals.get(declared.name) ?? []
        if (!list.includes(value)) list.push(value)
        literals.set(declared.name, list)
      })
    })
  }
  const paths = new Map<string, string>()
  for (const [name, values] of literals) {
    const [first] = [...new Set(values.map(normalizePath))].sort(
      (a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0),
    )
    if (first !== undefined) paths.set(name, first)
  }
  return paths
}

/** The routing steps of every App.tsx, as one app-shell Flow of FlowSteps. */
function shellNodes(exportDir: string, files: readonly string[], issues: RegistryIssue[]): Node[] {
  const appFiles = files.filter((file) => file === 'App.tsx' || file.endsWith('/App.tsx'))
  const found: Array<{ file: string; branch: ShellBranch }> = []
  for (const file of appFiles) {
    const text = readFileSync(join(exportDir, file), 'utf8')
    let ast: unknown
    try {
      ast = parseTs(file, text)
    } catch (error) {
      const line = errorLine(error)
      issues.push({
        path: file,
        ...(line === undefined ? {} : { line }),
        message: `Could not parse the app shell: ${errorMessage(error)}`,
      })
      continue
    }
    for (const branch of shellBranches(ast)) found.push({ file, branch })
  }
  const first = found[0]
  if (first === undefined) return []

  const names = new Set(
    found.flatMap(({ branch }) => (branch.predicate === null ? [] : [branch.predicate])),
  )
  const paths = predicatePaths(exportDir, files, names, issues)

  const nodes = new Map<string, Node>()
  nodes.set('agent-desk:Flow/app-shell', {
    id: 'agent-desk:Flow/app-shell',
    repo: 'agent-desk',
    kind: 'Flow',
    label: 'App shell routing',
    file: first.file,
    ...(first.branch.line === undefined ? {} : { line: first.branch.line }),
    props: {},
    provenance: 'parsed',
    extractor: EXTRACTOR,
  })
  found.forEach(({ file, branch }, index) => {
    const surface = branch.component.replace(/App$/, '')
    const id = `agent-desk:FlowStep/${surface.toLowerCase()}`
    if (nodes.has(id)) return
    const path = branch.predicate === null ? '/' : paths.get(branch.predicate)
    const props: JsonObject = {}
    if (branch.predicate !== null) props.predicate = branch.predicate
    if (path !== undefined) props.path = path
    props.component = branch.component
    props.order = index + 1
    props.branch = branch.branch
    nodes.set(id, {
      id,
      repo: 'agent-desk',
      kind: 'FlowStep',
      label: surface,
      file,
      ...(branch.line === undefined ? {} : { line: branch.line }),
      props,
      provenance: 'parsed',
      extractor: EXTRACTOR,
    })
  })
  return [...nodes.values()]
}

/** The shell Flow contains its steps, and each step navigates to its screen. */
function shellEdges(nodes: readonly Node[]): Edge[] {
  const flow = nodes.find((node) => node.id === 'agent-desk:Flow/app-shell')
  if (flow === undefined) return []
  const screens = nodes.filter((node) => node.kind === 'Screen')
  const edges: Edge[] = []
  for (const step of nodes) {
    if (step.kind !== 'FlowStep') continue
    edges.push({
      id: `${flow.id}|contains|${step.id}`,
      source: flow.id,
      target: step.id,
      relation: 'contains',
      props: {},
      provenance: 'parsed',
      evidence: citation(step),
    })
    const path = step.props.path
    if (typeof path !== 'string') continue
    for (const screen of screens) {
      if (normalizePath(String(screen.props.href)) !== normalizePath(path)) continue
      edges.push({
        id: `${step.id}|navigates_to|${screen.id}`,
        source: step.id,
        target: screen.id,
        relation: 'navigates_to',
        props: {},
        provenance: 'parsed',
        evidence: citation(step),
      })
    }
  }
  return edges
}

/** A citation the owner can open: repository, path and line. */
function citation(node: Node): string[] {
  if (node.file === undefined) return []
  const line = node.line === undefined ? '' : `:${node.line}`
  return [`agent-desk:${node.file}${line}`]
}

/** `/a/` and `/a` name the same place; `/` stays itself. */
function normalizePath(path: string): string {
  return path === '/' ? path : path.replace(/\/+$/, '')
}

/** GET routes render the navigation screen whose href they serve. */
function rendersEdges(nodes: readonly Node[]): Edge[] {
  const screens = nodes.filter((node) => node.kind === 'Screen')
  const edges: Edge[] = []
  for (const route of nodes) {
    if (route.kind !== 'Route' || route.props.method !== 'GET') continue
    const path = normalizePath(String(route.props.path))
    for (const screen of screens) {
      if (normalizePath(String(screen.props.href)) !== path) continue
      edges.push({
        id: `${route.id}|renders|${screen.id}`,
        source: route.id,
        target: screen.id,
        relation: 'renders',
        props: {},
        provenance: 'parsed',
        evidence: citation(route),
      })
    }
  }
  return edges.sort(byId)
}

/** The settings families and the setting type each one is. */
const SETTING_FAMILIES = [
  ['toggles', 'toggle'],
  ['textKeys', 'text'],
] as const

/** A Setting per toggle and per text key, carrying its default value. */
function settingNodes(astFiles: readonly AstFile[]): Node[] {
  const nodes = new Map<string, Node>()
  for (const file of astFiles) {
    for (const [family, type] of SETTING_FAMILIES) {
      for (const entry of file[family] ?? []) {
        const id = `agent-desk:Setting/${entry.key}`
        if (nodes.has(id)) continue
        const props: JsonObject = { key: entry.key, type }
        if (entry.value !== undefined) props.default = entry.value
        else if (entry.expr !== undefined) props.expression = entry.expr
        nodes.set(id, {
          id,
          repo: 'agent-desk',
          kind: 'Setting',
          label: entry.key,
          file: file.path,
          line: entry.line,
          props,
          provenance: 'parsed',
          extractor: EXTRACTOR,
        })
      }
    }
  }
  return [...nodes.values()]
}

/** A Preference per choice list, carrying its allowed options. */
function preferenceNodes(astFiles: readonly AstFile[]): Node[] {
  const nodes = new Map<string, Node>()
  for (const file of astFiles) {
    for (const entry of file.choices ?? []) {
      const id = `agent-desk:Preference/${entry.key}`
      if (nodes.has(id)) continue
      const props: JsonObject = { key: entry.key }
      if (entry.value !== undefined) props.options = entry.value
      else if (entry.expr !== undefined) props.expression = entry.expr
      nodes.set(id, {
        id,
        repo: 'agent-desk',
        kind: 'Preference',
        label: entry.key,
        file: file.path,
        line: entry.line,
        props,
        provenance: 'parsed',
        extractor: EXTRACTOR,
      })
    }
  }
  return [...nodes.values()]
}

/** The registered loop steps as LoopStep nodes, each a step of the agent loop Flow. */
function loopFacts(astFiles: readonly AstFile[]): { nodes: Node[]; edges: Edge[] } {
  const registered = new Map<string, { file: AstFile; step: AstStep }>()
  for (const file of astFiles) {
    for (const step of file.steps ?? []) {
      if (!registered.has(step.name)) registered.set(step.name, { file, step })
    }
  }
  if (registered.size === 0) return { nodes: [], edges: [] }

  const entries = [...registered.entries()]
  const anchor = entries[0]
  if (anchor === undefined) return { nodes: [], edges: [] }
  const flow: Node = {
    id: 'agent-desk:Flow/agent-loop',
    repo: 'agent-desk',
    kind: 'Flow',
    label: 'Agent loop pass',
    file: anchor[1].file.path,
    line: anchor[1].step.line,
    props: {},
    provenance: 'parsed',
    extractor: EXTRACTOR,
  }

  const nodes: Node[] = [flow]
  const edges: Edge[] = []
  for (const [name, { file, step }] of entries) {
    const id = `agent-desk:LoopStep/${name}`
    const props: JsonObject = { name }
    if (step.order !== undefined) props.order = step.order
    else if (step.orderExpr !== undefined) props.orderExpression = step.orderExpr
    nodes.push({
      id,
      repo: 'agent-desk',
      kind: 'LoopStep',
      label: name,
      file: file.path,
      line: step.line,
      props,
      provenance: 'parsed',
      extractor: EXTRACTOR,
    })
    edges.push({
      id: `${id}|step_of|${flow.id}`,
      source: id,
      target: flow.id,
      relation: 'step_of',
      props: {},
      provenance: 'parsed',
      evidence: [`agent-desk:${file.path}:${step.line}`],
    })
  }
  return { nodes, edges }
}

/** One Action per route handler, cited where the handler is first named. */
function actionNodes(nodes: readonly Node[]): Node[] {
  const actions = new Map<string, Node>()
  for (const route of nodes) {
    if (route.kind !== 'Route') continue
    const handler = String(route.props.handler)
    if (actions.has(handler)) continue
    actions.set(handler, {
      id: `agent-desk:Action/${handler}`,
      repo: 'agent-desk',
      kind: 'Action',
      label: handler,
      ...(route.file === undefined ? {} : { file: route.file }),
      ...(route.line === undefined ? {} : { line: route.line }),
      props: {},
      provenance: 'parsed',
      extractor: EXTRACTOR,
    })
  }
  return [...actions.values()]
}

/** Every route triggers the Action named by its handler. */
function triggerEdges(nodes: readonly Node[]): Edge[] {
  const actions = new Map(nodes.filter((node) => node.kind === 'Action').map((a) => [a.label, a]))
  const edges: Edge[] = []
  for (const route of nodes) {
    if (route.kind !== 'Route') continue
    const action = actions.get(String(route.props.handler))
    if (action === undefined) continue
    edges.push({
      id: `${route.id}|triggers|${action.id}`,
      source: route.id,
      target: action.id,
      relation: 'triggers',
      props: {},
      provenance: 'parsed',
      evidence: citation(route),
    })
  }
  return edges
}

/** A prefix route contains every route of its method under its path. */
function containsEdges(nodes: readonly Node[]): Edge[] {
  const routes = nodes.filter((node) => node.kind === 'Route')
  const edges: Edge[] = []
  for (const outer of routes) {
    if (outer.props.prefix !== true) continue
    const prefix = String(outer.props.path)
    for (const inner of routes) {
      if (inner.id === outer.id) continue
      if (inner.props.method !== outer.props.method) continue
      if (!String(inner.props.path).startsWith(prefix)) continue
      edges.push({
        id: `${outer.id}|contains|${inner.id}`,
        source: outer.id,
        target: inner.id,
        relation: 'contains',
        props: {},
        provenance: 'parsed',
        evidence: citation(outer),
      })
    }
  }
  return edges
}

/**
 * Read agent-desk's registries from a pinned export: the route table, the
 * navigation manifest, the settings registries, the registered loop steps and
 * the app shell's path predicates. Reads only under `exportDir`; a bad file
 * becomes an issue and never stops the rest of the export.
 */
export async function run(input: RegistryAdapterInput): Promise<RegistryAdapterResult> {
  const { exportDir } = input
  const files = walkFiles(exportDir)
  const issues: RegistryIssue[] = []
  const python = await pythonFacts(exportDir, files)
  issues.push(...python.issues)

  const loop = loopFacts(python.astFiles)
  const baseNodes = [
    ...screenNodes(exportDir, files, issues),
    ...routeNodes(python.astFiles),
    ...settingNodes(python.astFiles),
    ...preferenceNodes(python.astFiles),
    ...loop.nodes,
    ...shellNodes(exportDir, files, issues),
  ]
  const nodes: Node[] = [...baseNodes, ...actionNodes(baseNodes)].sort(byId)
  const edges: Edge[] = [
    ...rendersEdges(nodes),
    ...triggerEdges(nodes),
    ...containsEdges(nodes),
    ...loop.edges,
    ...shellEdges(nodes),
  ].sort(byId)
  issues.sort(sortIssues)

  const count = (kind: string): number => nodes.filter((node) => node.kind === kind).length
  const summary: Record<string, number> = {
    routes: count('Route'),
    screens: count('Screen'),
    actions: count('Action'),
    settings: count('Setting'),
    preferences: count('Preference'),
    flows: count('Flow'),
    flowSteps: count('FlowStep'),
    loopSteps: count('LoopStep'),
    nodes: nodes.length,
    edges: edges.length,
    issues: issues.length,
  }

  return { nodes, edges, issues, summary }
}
