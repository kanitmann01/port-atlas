import type { Visitor } from '@babel/traverse'
import {
  field,
  isNode,
  jsxElementNames,
  lineOf,
  literalValue,
  propertyName,
  unwrapExpression,
} from '../ast.ts'
import type { SourceFile } from './files.ts'
import type { Facts } from './types.ts'

/** Reads the rail VIEWS and the identifiers that select one. */
export function viewsVisitor(facts: Facts, source: SourceFile): Visitor {
  return {
    VariableDeclarator(path) {
      const { id, init } = path.node
      if (id.type !== 'Identifier' || id.name !== 'VIEWS' || !init) return
      const rail = unwrapExpression(init)
      if (rail.type !== 'ObjectExpression') return
      facts.viewsFile = source.path
      rail.properties.forEach((property, order) => {
        if (property.type !== 'ObjectProperty') return
        const key = propertyName(property.key)
        if (key === null) return
        const value = unwrapExpression(property.value)
        if (value.type !== 'ObjectExpression') return
        let label: string | null = null
        let hint: string | undefined
        for (const viewField of value.properties) {
          if (viewField.type !== 'ObjectProperty') continue
          const viewName = propertyName(viewField.key)
          const fieldValue = literalValue(viewField.value)
          if (viewName === 'label' && typeof fieldValue === 'string') label = fieldValue
          if (viewName === 'hint' && typeof fieldValue === 'string') hint = fieldValue
        }
        if (label === null) return
        facts.screens.push({
          key,
          label,
          ...(hint === undefined ? {} : { hint }),
          order,
          file: source.path,
          ...(property.loc ? { line: property.loc.start.line } : {}),
        })
      })
    },
    MemberExpression(path) {
      const { object, property } = path.node
      if (object.type !== 'Identifier' || object.name !== 'VIEWS') return
      if (property.type !== 'Identifier') return
      if (!facts.viewSelectorNames.includes(property.name)) {
        facts.viewSelectorNames.push(property.name)
      }
    },
  }
}

/** `active === 'desk'` as a view predicate, or null for any other test. */
function viewPredicate(
  test: unknown,
): { view: string; predicate: string; identifier: string } | null {
  if (!isNode(test) || test.type !== 'BinaryExpression') return null
  if (field(test, 'operator') !== '===') return null
  const left = field(test, 'left')
  const right = field(test, 'right')
  if (!isNode(left) || left.type !== 'Identifier') return null
  if (!isNode(right) || right.type !== 'StringLiteral') return null
  const identifier = field(left, 'name')
  const view = field(right, 'value')
  if (typeof identifier !== 'string' || typeof view !== 'string') return null
  return { view, predicate: `${identifier} === '${view}'`, identifier }
}

interface ViewChain {
  identifier: string
  entries: { view: string; predicate: string; elements: string[]; line?: number }[]
  fallbackElements: string[]
  fallbackLine?: number
}

/** The view-selection chain at this conditional, or null when it is not one. */
function readViewChain(path: {
  node: unknown
  parentPath?: { node: unknown } | null
}): ViewChain | null {
  const parent = path.parentPath?.node
  if (
    isNode(parent) &&
    parent.type === 'ConditionalExpression' &&
    field(parent, 'alternate') === path.node
  ) {
    return null
  }
  let current: unknown = path.node
  let identifier: string | null = null
  const entries: ViewChain['entries'] = []
  while (isNode(current) && current.type === 'ConditionalExpression') {
    const test = field(current, 'test')
    const branch = viewPredicate(test)
    if (branch === null) break
    if (identifier !== null && branch.identifier !== identifier) break
    identifier = branch.identifier
    const elements = jsxElementNames(field(current, 'consequent'))
    if (elements.length === 0) break
    const line = lineOf(test)
    entries.push({
      view: branch.view,
      predicate: branch.predicate,
      elements,
      ...(line === undefined ? {} : { line }),
    })
    current = field(current, 'alternate')
  }
  if (identifier === null || entries.length === 0) return null
  // An unfinished chain is not the view-selection chain: stop rather than guess.
  if (isNode(current) && current.type === 'ConditionalExpression') return null
  const fallbackElements = jsxElementNames(current)
  if (fallbackElements.length === 0) return null
  const fallbackLine = lineOf(current)
  return {
    identifier,
    entries,
    fallbackElements,
    ...(fallbackLine === undefined ? {} : { fallbackLine }),
  }
}

/** Records the view-selection chain's predicates, including the final else. */
export function viewPathVisitor(facts: Facts, source: SourceFile): Visitor {
  return {
    ConditionalExpression(path) {
      const chain = readViewChain(path)
      if (chain === null) return
      for (const entry of chain.entries) {
        facts.paths.push({
          view: entry.view,
          predicate: entry.predicate,
          elements: entry.elements,
          identifier: chain.identifier,
          file: source.path,
          ...(entry.line === undefined ? {} : { line: entry.line }),
        })
      }
      facts.paths.push({
        view: null,
        predicate: 'else',
        elements: chain.fallbackElements,
        identifier: chain.identifier,
        file: source.path,
        ...(chain.fallbackLine === undefined ? {} : { line: chain.fallbackLine }),
      })
    },
  }
}
