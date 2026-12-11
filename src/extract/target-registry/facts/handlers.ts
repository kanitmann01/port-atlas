import type { Visitor } from '@babel/traverse'
import { field, isNode, unwrapExpression } from '../ast.ts'
import { channelKeyOf } from './channels.ts'
import type { SourceFile } from './files.ts'
import type { Facts } from './types.ts'

/** The method a callee names on `ipcMain`, or null for anything else. */
function ipcMainMethod(callee: unknown): 'handle' | 'on' | null {
  if (!isNode(callee) || callee.type !== 'MemberExpression') return null
  const object = field(callee, 'object')
  const property = field(callee, 'property')
  if (!isNode(object) || object.type !== 'Identifier') return null
  if (field(object, 'name') !== 'ipcMain' || !isNode(property) || property.type !== 'Identifier') {
    return null
  }
  const method = field(property, 'name')
  return method === 'handle' || method === 'on' ? method : null
}

/** The channel variable a `for (const channel of ...)` or `for (const [channel, ...] of ...)` binds. */
function loopChannelVariable(left: unknown): string | null {
  if (typeof left !== 'object' || left === null) return null
  const node = left as { type?: string; declarations?: unknown[] }
  if (node.type !== 'VariableDeclaration' || !node.declarations) return null
  const declarator = node.declarations[0] as { id?: unknown } | undefined
  const id = declarator?.id as
    | { type?: string; name?: string; elements?: (unknown | null)[] }
    | undefined
  if (!id) return null
  if (id.type === 'Identifier' && typeof id.name === 'string') return id.name
  if (id.type === 'ArrayPattern' && id.elements) {
    const first = id.elements[0] as { type?: string; name?: string } | null | undefined
    if (first?.type === 'Identifier' && typeof first.name === 'string') return first.name
  }
  return null
}

/** The channel keys a loop's iterable lists, resolving one identifier binding. */
function loopChannelKeys(
  scope: {
    getBinding(name: string): { path: { node: { type: string; init?: unknown } } } | undefined
  },
  right: unknown,
): string[] {
  if (typeof right !== 'object' || right === null) return []
  let iterable = unwrapExpression(right as { type: string })
  if (iterable.type === 'Identifier') {
    const bindingNode = scope.getBinding((iterable as unknown as { name: string }).name)?.path.node
    const init = bindingNode?.type === 'VariableDeclarator' ? bindingNode.init : null
    if (typeof init !== 'object' || init === null) return []
    iterable = unwrapExpression(init as { type: string })
  }
  if (iterable.type !== 'ArrayExpression') return []
  const elements = (iterable as unknown as { elements?: (unknown | null)[] }).elements ?? []
  const keys: string[] = []
  for (const element of elements) {
    if (typeof element !== 'object' || element === null) continue
    const tuple = element as { type?: string; elements?: (unknown | null)[] }
    const candidate =
      tuple.type === 'ArrayExpression' && tuple.elements ? tuple.elements[0] : element
    const key = channelKeyOf(candidate)
    if (key !== null) keys.push(key)
  }
  return keys
}

/** Reads ipcMain.handle/on registrations, direct and inside a channel loop. */
export function handlerVisitor(facts: Facts, source: SourceFile): Visitor {
  return {
    CallExpression(path) {
      const { callee, arguments: args } = path.node
      const method = ipcMainMethod(callee)
      if (method === null) return
      const channelKey = channelKeyOf(args[0])
      if (channelKey === null) return
      facts.handlers.push({
        channelKey,
        method,
        file: source.path,
        ...(path.node.loc ? { line: path.node.loc.start.line } : {}),
      })
    },
    ForOfStatement(path) {
      const channelVar = loopChannelVariable(path.node.left)
      if (channelVar === null) return
      const keys = loopChannelKeys(path.scope, path.node.right)
      if (keys.length === 0) return
      path.get('body').traverse({
        CallExpression(inner) {
          const { callee, arguments: args } = inner.node
          const method = ipcMainMethod(callee)
          if (method === null) return
          const first = args[0]
          if (first?.type !== 'Identifier' || first.name !== channelVar) return
          for (const channelKey of keys) {
            facts.handlers.push({
              channelKey,
              method,
              file: source.path,
              ...(inner.node.loc ? { line: inner.node.loc.start.line } : {}),
            })
          }
        },
      })
    },
  }
}
