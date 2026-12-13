import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from '@babel/parser'
import type { Edge, Node } from '../../../shared/contracts.ts'
import { screenKey } from './navigation.ts'
import { byId, errorLine, errorMessage, normalizePath } from './support.ts'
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
export function parseTs(file: string, text: string): unknown {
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

/**
 * The shell's `if (isXPath(...)) return <X/>`, ternary and default branches,
 * in source order. Only the App body's own statements count, so a nested
 * helper's return is never a routing branch.
 */
function shellBranches(body: TsNode): ShellBranch[] {
  const branches: ShellBranch[] = []
  const statements = Array.isArray(body.body) ? (body.body as unknown[]) : []
  for (const statement of statements) {
    const node = asNode(statement)
    if (node === null) continue
    if (node.type === 'IfStatement') {
      const predicate = pathPredicate(node.test)
      const consequent = asNode(node.consequent)
      if (predicate === null || consequent?.type !== 'ReturnStatement') continue
      const component = jsxComponent(consequent.argument)
      if (component === null) continue
      const line = lineOfNode(node)
      branches.push({ predicate, component, branch: 'if', ...(line === undefined ? {} : { line }) })
    } else if (node.type === 'ReturnStatement') {
      const argument = asNode(node.argument)
      const line = lineOfNode(node)
      const hasLine = line === undefined ? {} : { line }
      if (argument?.type === 'JSXElement') {
        const component = jsxComponent(argument)
        if (component !== null) {
          branches.push({ predicate: null, component, branch: 'default', ...hasLine })
        }
        continue
      }
      if (argument?.type !== 'ConditionalExpression') continue
      const predicate = pathPredicate(argument.test)
      if (predicate === null) continue
      const consequent = jsxComponent(argument.consequent)
      if (consequent !== null) {
        branches.push({ predicate, component: consequent, branch: 'ternary', ...hasLine })
      }
      const alternate = jsxComponent(argument.alternate)
      if (alternate !== null) {
        branches.push({ predicate: null, component: alternate, branch: 'default', ...hasLine })
      }
    }
  }
  return branches
}

/** The body of the App component, so a helper's return is never a shell branch. */
function appBody(ast: unknown): TsNode | null {
  const bodies: TsNode[] = []
  walk(ast, (node) => {
    if (bodies.length > 0 || node.type !== 'FunctionDeclaration') return
    const id = asNode(node.id)
    if (id?.type !== 'Identifier' || String(id.name) !== 'App') return
    const body = asNode(node.body)
    if (body !== null) bodies.push(body)
  })
  return bodies[0] ?? null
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
 * The base path each predicate covers, read from the string literals and
 * module constants in its body: `/inbox` and `/inbox/` both give `/inbox`.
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
    const constants = stringConstants(ast)
    walk(ast, (node) => {
      const declared = declaredPredicate(node)
      if (declared === null || !names.has(declared.name)) return
      walk(declared.body, (inner) => {
        let value: string | null = null
        if (inner.type === 'StringLiteral') value = String(inner.value)
        else if (inner.type === 'Identifier') value = constants.get(String(inner.name)) ?? null
        if (value === null || !value.startsWith('/')) return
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

/** Module-level string constants of one file, so `pathname === SETTINGS_PATH` resolves. */
function stringConstants(ast: unknown): Map<string, string> {
  const constants = new Map<string, string>()
  walk(ast, (node) => {
    if (node.type !== 'VariableDeclarator') return
    const id = asNode(node.id)
    const init = asNode(node.init)
    if (id?.type !== 'Identifier' || init?.type !== 'StringLiteral') return
    if (!constants.has(String(id.name))) constants.set(String(id.name), String(init.value))
  })
  return constants
}

/** One routing branch resolved to the screen it selects and the component it renders. */
export interface ShellRoute {
  /** The App.tsx the branch was read from. */
  file: string
  line?: number
  /** The JSX component the branch renders. */
  component: string
  /** The screen href the branch's predicate covers, normalized. */
  href: string
}

/**
 * The shell's routing branches as navigation: the root Screen navigates to the
 * Screen each branch selects. A branch whose screen is not in the manifest
 * creates one, so a path predicate always becomes a Screen. The resolved
 * branches are returned too, so a later step can follow each screen's
 * component to the module that implements it.
 */
export function shellFacts(
  screens: readonly Node[],
  exportDir: string,
  files: readonly string[],
  issues: RegistryIssue[],
  repo: string = REPO,
): { nodes: Node[]; edges: Edge[]; routes: ShellRoute[] } {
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
    const body = appBody(ast)
    if (body === null) continue
    for (const branch of shellBranches(body)) found.push({ file, branch })
  }
  if (found.length === 0) return { nodes: [], edges: [], routes: [] }

  const names = new Set(
    found.flatMap(({ branch }) => (branch.predicate === null ? [] : [branch.predicate])),
  )
  const paths = predicatePaths(exportDir, files, names, issues)

  const byHref = new Map<string, Node>()
  for (const screen of screens) {
    const href = normalizePath(String(screen.props.href))
    if (!byHref.has(href)) byHref.set(href, screen)
  }
  const root = byHref.get('/')
  if (root === undefined) return { nodes: [], edges: [], routes: [] }

  const created = new Map<string, Node>()
  const edges = new Map<string, Edge>()
  const routes: ShellRoute[] = []
  for (const { file, branch } of found) {
    const path = branch.predicate === null ? '/' : paths.get(branch.predicate)
    if (path === undefined) continue
    const href = normalizePath(path)
    let destination = byHref.get(href)
    if (destination === undefined) {
      destination = {
        id: `${repo}:Screen/${screenKey(path)}`,
        repo,
        kind: 'Screen',
        label: branch.component.replace(/App$/, '') || path,
        file,
        ...(branch.line === undefined ? {} : { line: branch.line }),
        props: { href: path },
        provenance: 'parsed',
        extractor: NAME,
      }
      byHref.set(href, destination)
      created.set(destination.id, destination)
    }
    routes.push({
      file,
      ...(branch.line === undefined ? {} : { line: branch.line }),
      component: branch.component,
      href,
    })
    const edge: Edge = {
      id: `${root.id}|navigates_to|${destination.id}`,
      source: root.id,
      target: destination.id,
      relation: 'navigates_to',
      props: {},
      provenance: 'parsed',
      evidence: [`${repo}:${file}${branch.line === undefined ? '' : `:${branch.line}`}`],
    }
    if (!edges.has(edge.id)) edges.set(edge.id, edge)
  }
  return { nodes: [...created.values()], edges: [...edges.values()].sort(byId), routes }
}
