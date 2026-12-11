import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from '@babel/parser'
import type { Edge, Node } from '../../../shared/contracts.ts'
import type { JsonObject } from '../../../shared/json.ts'
import { byId, citation, errorLine, errorMessage, normalizePath } from './support.ts'
import { NAME, REPO, type RegistryIssue } from './types.ts'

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
export function shellNodes(
  exportDir: string,
  files: readonly string[],
  issues: RegistryIssue[],
): Node[] {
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
  nodes.set(`${REPO}:Flow/app-shell`, {
    id: `${REPO}:Flow/app-shell`,
    repo: REPO,
    kind: 'Flow',
    label: 'App shell routing',
    file: first.file,
    ...(first.branch.line === undefined ? {} : { line: first.branch.line }),
    props: {},
    provenance: 'parsed',
    extractor: NAME,
  })
  found.forEach(({ file, branch }, index) => {
    const surface = branch.component.replace(/App$/, '')
    const id = `${REPO}:FlowStep/${surface.toLowerCase()}`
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
      repo: REPO,
      kind: 'FlowStep',
      label: surface,
      file,
      ...(branch.line === undefined ? {} : { line: branch.line }),
      props,
      provenance: 'parsed',
      extractor: NAME,
    })
  })
  return [...nodes.values()]
}

/** The shell Flow contains its steps, and each step navigates to its screen. */
export function shellEdges(nodes: readonly Node[]): Edge[] {
  const flow = nodes.find((node) => node.id === `${REPO}:Flow/app-shell`)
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
  return edges.sort(byId)
}
