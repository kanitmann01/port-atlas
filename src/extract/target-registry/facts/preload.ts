import type { Visitor } from '@babel/traverse'
import { propertyName, unwrapExpression } from '../ast.ts'
import { channelKeyOf } from './channels.ts'
import type { SourceFile } from './files.ts'
import type { Facts } from './types.ts'

/** Reads the preload object's methods and the channel each one wraps. */
export function preloadVisitor(facts: Facts, source: SourceFile): Visitor {
  return {
    ObjectProperty(path) {
      const method = propertyName(path.node.key)
      if (method === null) return
      const value = unwrapExpression(path.node.value)
      if (value.type !== 'ArrowFunctionExpression' && value.type !== 'FunctionExpression') return
      path.get('value').traverse({
        CallExpression(inner) {
          const { callee, arguments: args } = inner.node
          if (callee.type !== 'MemberExpression' || callee.object.type !== 'Identifier') return
          if (callee.object.name !== 'ipcRenderer' || callee.property.type !== 'Identifier') return
          const ipcMethod = callee.property.name
          if (ipcMethod !== 'invoke' && ipcMethod !== 'on') return
          const channelKey = channelKeyOf(args[0])
          if (channelKey === null) return
          facts.preload.push({
            method,
            channelKey,
            direction: ipcMethod === 'invoke' ? 'invoke' : 'listen',
            file: source.path,
            ...(inner.node.loc ? { line: inner.node.loc.start.line } : {}),
          })
        },
      })
    },
  }
}
