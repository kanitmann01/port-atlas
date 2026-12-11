import type { Visitor } from '@babel/traverse'
import type { SourceFile } from './files.ts'
import type { Facts } from './types.ts'

/** Records every capitalized component declaration so view branches resolve to files. */
export function componentVisitor(facts: Facts, source: SourceFile): Visitor {
  return {
    VariableDeclarator(path) {
      const { id, init } = path.node
      if (id.type !== 'Identifier' || !init) return
      if (
        /^[A-Z]/.test(id.name) &&
        (init.type === 'ArrowFunctionExpression' || init.type === 'FunctionExpression')
      ) {
        facts.components.push({ name: id.name, file: source.path })
      }
    },
    FunctionDeclaration(path) {
      const name = path.node.id?.name
      if (name && /^[A-Z]/.test(name)) facts.components.push({ name, file: source.path })
    },
  }
}
