/**
 * Small structural helpers over a Babel AST. They read nodes by shape
 * (`{ type, ...fields }`) so the adapter never imports @babel/types directly.
 */

/** Anything shaped like an AST node: an object with a string `type`. */
export function isNode(value: unknown): value is { type: string } {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { type?: unknown }).type === 'string'
  )
}

/** One field of a node, read structurally. */
export function field(node: unknown, key: string): unknown {
  return typeof node === 'object' && node !== null
    ? (node as Record<string, unknown>)[key]
    : undefined
}

/** The 1-based start line of a node, when the parser recorded one. */
export function lineOf(node: unknown): number | undefined {
  const loc = field(node, 'loc') as { start?: { line?: number } } | undefined
  return loc?.start?.line
}

/** Strip `as const` / `satisfies T` wrappers so the underlying expression is read. */
export function unwrapExpression<T extends { type: string }>(node: T): T {
  let current: { type: string; expression?: unknown } = node
  while (current.type === 'TSAsExpression' || current.type === 'TSSatisfiesExpression') {
    current = current.expression as { type: string; expression?: unknown }
  }
  return current as T
}

/** The name of an object property key, whether written as an identifier or a string. */
export function propertyName(key: { type: string; name?: string; value?: unknown }): string | null {
  if (key.type === 'Identifier' && typeof key.name === 'string') return key.name
  if (key.type === 'StringLiteral' && typeof key.value === 'string') return key.value
  return null
}

/** A string, number or boolean literal's value; anything else is null. */
export function literalValue(node: unknown): string | number | boolean | null {
  if (typeof node !== 'object' || node === null) return null
  const candidate = node as { type?: string; value?: unknown }
  if (
    candidate.type !== 'StringLiteral' &&
    candidate.type !== 'NumericLiteral' &&
    candidate.type !== 'BooleanLiteral'
  ) {
    return null
  }
  const value = candidate.value
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
    ? value
    : null
}

/** The literals of an array expression, spread elements left out. */
export function literalArray(node: unknown): (string | number)[] {
  if (typeof node !== 'object' || node === null) return []
  const candidate = node as { type?: string; elements?: unknown[] }
  if (candidate.type !== 'ArrayExpression' || !candidate.elements) return []
  const values: (string | number)[] = []
  for (const element of candidate.elements) {
    const value = literalValue(element)
    if (typeof value === 'string' || typeof value === 'number') values.push(value)
  }
  return values
}

/** Depth-first walk over an AST node and everything below it. */
export function walk(node: unknown, visit: (node: { type: string }) => void): void {
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visit)
    return
  }
  if (!isNode(node)) return
  visit(node)
  for (const [key, value] of Object.entries(node)) {
    if (key === 'loc' || key === 'start' || key === 'end' || key === 'type') continue
    walk(value, visit)
  }
}

/** The JSX element names an expression renders, top-level tags included. */
export function jsxElementNames(node: unknown): string[] {
  const names: string[] = []
  walk(node, (child) => {
    if (child.type !== 'JSXOpeningElement') return
    const name = field(child, 'name')
    if (!isNode(name) || name.type !== 'JSXIdentifier') return
    const value = field(name, 'name')
    if (typeof value === 'string') names.push(value)
  })
  return names
}
