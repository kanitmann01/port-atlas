import type { Visitor } from '@babel/traverse'
import { propertyName, unwrapExpression } from '../ast.ts'
import type { TargetRegistryIssue } from '../types.ts'
import type { SourceFile } from './files.ts'
import type { Facts } from './types.ts'

/** The channel key of an `IPC_CHANNELS.<key>` member expression. */
export function channelKeyOf(node: unknown): string | null {
  if (typeof node !== 'object' || node === null) return null
  const member = node as {
    type?: string
    object?: { type?: string; name?: string }
    property?: { type?: string; name?: string }
  }
  if (member.type !== 'MemberExpression') return null
  if (member.object?.type !== 'Identifier' || member.object.name !== 'IPC_CHANNELS') return null
  if (member.property?.type !== 'Identifier' || typeof member.property.name !== 'string')
    return null
  return member.property.name
}

/** Reads the IPC_CHANNELS registry, one fact per entry. */
export function channelVisitor(
  facts: Facts,
  source: SourceFile,
  issues: TargetRegistryIssue[],
): Visitor {
  return {
    VariableDeclarator(path) {
      const { id, init } = path.node
      if (id.type !== 'Identifier' || id.name !== 'IPC_CHANNELS' || !init) return
      const object = unwrapExpression(init)
      if (object.type !== 'ObjectExpression') return
      for (const property of object.properties) {
        if (property.type !== 'ObjectProperty') continue
        const key = propertyName(property.key)
        if (key === null) continue
        const value = unwrapExpression(property.value)
        if (value.type !== 'StringLiteral') {
          issues.push({
            path: source.path,
            ...(property.loc ? { line: property.loc.start.line } : {}),
            message: `IPC_CHANNELS entry ${key} is not a string literal`,
          })
          continue
        }
        facts.channels.push({
          key,
          channel: value.value,
          file: source.path,
          ...(property.loc ? { line: property.loc.start.line } : {}),
        })
      }
    },
  }
}
