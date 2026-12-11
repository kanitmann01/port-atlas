import type { Visitor } from '@babel/traverse'
import { field, isNode, unwrapExpression } from '../ast.ts'
import type { SourceFile } from './files.ts'
import type { Facts } from './types.ts'

/** The `window.<api>.<method>` a call expression calls, optional chaining included. */
function callSiteOf(callee: unknown): { api: string; method: string } | null {
  if (!isNode(callee)) return null
  if (callee.type !== 'MemberExpression' && callee.type !== 'OptionalMemberExpression') return null
  const object = field(callee, 'object')
  const method = field(callee, 'property')
  if (!isNode(object)) return null
  if (object.type !== 'MemberExpression' && object.type !== 'OptionalMemberExpression') return null
  const root = field(object, 'object')
  const api = field(object, 'property')
  if (!isNode(root) || root.type !== 'Identifier' || field(root, 'name') !== 'window') return null
  if (!isNode(api) || api.type !== 'Identifier') return null
  if (!isNode(method) || method.type !== 'Identifier') return null
  const apiName = field(api, 'name')
  const methodName = field(method, 'name')
  if (typeof apiName !== 'string' || typeof methodName !== 'string') return null
  return { api: apiName, method: methodName }
}

function recordCallSite(
  facts: Facts,
  callee: unknown,
  file: string,
  line: number | undefined,
): void {
  if (line === undefined) return
  const site = callSiteOf(callee)
  if (site === null) return
  facts.callSites.push({ ...site, file, line })
}

/** A member call on an identifier, `desk.getVersion()`, kept for alias resolution. */
function recordAliasedCall(
  facts: Facts,
  callee: unknown,
  file: string,
  line: number | undefined,
): void {
  if (line === undefined || !isNode(callee)) return
  if (callee.type !== 'MemberExpression' && callee.type !== 'OptionalMemberExpression') return
  const object = field(callee, 'object')
  const method = field(callee, 'property')
  if (!isNode(object) || object.type !== 'Identifier') return
  if (!isNode(method) || method.type !== 'Identifier') return
  const alias = field(object, 'name')
  const methodName = field(method, 'name')
  if (typeof alias !== 'string' || typeof methodName !== 'string') return
  facts.aliasedCalls.push({ alias, method: methodName, file, line })
}

/** Reads the exposed API name, direct `window.api` calls and alias-shaped calls. */
export function callSiteVisitor(facts: Facts, source: SourceFile): Visitor {
  return {
    CallExpression(path) {
      const { callee, arguments: args } = path.node
      if (callee.type !== 'MemberExpression' || callee.property.type !== 'Identifier') return
      if (callee.property.name === 'exposeInMainWorld') {
        const first = args[0]
        if (first?.type === 'StringLiteral') {
          facts.preloadApiNames.push({
            name: first.value,
            file: source.path,
            ...(path.node.loc ? { line: path.node.loc.start.line } : {}),
          })
        }
        return
      }
      recordCallSite(facts, callee, source.path, path.node.loc?.start.line)
      recordAliasedCall(facts, callee, source.path, path.node.loc?.start.line)
    },
    OptionalCallExpression(path) {
      recordCallSite(facts, path.node.callee, source.path, path.node.loc?.start.line)
      recordAliasedCall(facts, path.node.callee, source.path, path.node.loc?.start.line)
    },
  }
}

/**
 * One alias level: `const desk = window.desk` is recorded as an API alias,
 * and `const second = desk` is recorded as unfollowable when `desk` is one.
 */
export function aliasVisitor(facts: Facts, source: SourceFile): Visitor {
  const known = new Set<string>()
  return {
    VariableDeclarator(path) {
      const { id, init } = path.node
      if (id.type !== 'Identifier' || !init) return
      const value = unwrapExpression(init)
      const line = path.node.loc?.start.line
      const base = { name: id.name, file: source.path, ...(line === undefined ? {} : { line }) }
      if (
        value.type === 'MemberExpression' &&
        value.object.type === 'Identifier' &&
        value.object.name === 'window' &&
        value.property.type === 'Identifier'
      ) {
        facts.aliases.push({ ...base, api: value.property.name })
        known.add(id.name)
      } else if (value.type === 'Identifier' && known.has(value.name)) {
        facts.aliases.push({ ...base, from: value.name })
      }
    },
  }
}
