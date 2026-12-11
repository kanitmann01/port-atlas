import type { Visitor } from '@babel/traverse'
import { literalValue } from '../ast.ts'
import type { SourceFile } from './files.ts'
import type { Facts } from './types.ts'

/** The database column name a Drizzle column builder call declares. */
function columnName(node: unknown): string | null {
  if (typeof node !== 'object' || node === null) return null
  const call = node as { type?: string; callee?: unknown; arguments?: unknown[] }
  if (call.type !== 'CallExpression' || !call.callee) return null
  const callee = call.callee as { type?: string; object?: unknown }
  // `text('key').primaryKey()` chains modifiers; the builder is the inner call.
  if (callee.type === 'MemberExpression') return columnName(callee.object)
  const name = literalValue(call.arguments?.[0])
  return typeof name === 'string' ? name : null
}

/** Reads each sqliteTable with its column names. */
export function tableVisitor(facts: Facts, source: SourceFile): Visitor {
  return {
    CallExpression(path) {
      const { callee, arguments: args } = path.node
      if (callee.type !== 'Identifier' || callee.name !== 'sqliteTable') return
      const tableName = literalValue(args[0])
      if (typeof tableName !== 'string') return
      const columns: string[] = []
      const definition = args[1]
      if (definition?.type === 'ObjectExpression') {
        for (const property of definition.properties) {
          if (property.type !== 'ObjectProperty') continue
          const column = columnName(property.value)
          if (column !== null) columns.push(column)
        }
      }
      facts.tables.push({
        name: tableName,
        columns,
        file: source.path,
        ...(path.node.loc ? { line: path.node.loc.start.line } : {}),
      })
    },
  }
}
