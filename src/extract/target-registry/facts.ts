import { type Dirent, readdirSync, readFileSync } from 'node:fs'
import { extname, join, relative, sep } from 'node:path'
import { parse } from '@babel/parser'
import traverse from '@babel/traverse'
import {
  field,
  isNode,
  jsxElementNames,
  lineOf,
  literalArray,
  literalValue,
  propertyName,
  unwrapExpression,
} from './ast.ts'
import type { TargetRegistryIssue } from './types.ts'

interface SourceFile {
  /** Path relative to the export root, with forward slashes. */
  path: string
  ast: ReturnType<typeof parse>
}

export interface ChannelFact {
  key: string
  channel: string
  file: string
  line?: number
}

export interface PreloadFact {
  method: string
  channelKey: string
  direction: 'invoke' | 'listen'
  file: string
  line?: number
}

interface CallSiteFact {
  api: string
  method: string
  file: string
  line: number
}

interface SettingFact {
  key: string
  kind: string
  defaultValue: string | number | boolean
  options?: (string | number)[]
  secretName?: string
  file: string
  line?: number
}

interface InEffectFact {
  key: string
  file: string
  line?: number
}

interface ScreenFact {
  key: string
  label: string
  hint?: string
  order: number
  file: string
  line?: number
}

interface TableFact {
  name: string
  columns: string[]
  file: string
  line?: number
}

interface HandlerFact {
  channelKey: string
  method: 'handle' | 'on'
  file: string
  line?: number
}

interface PathFact {
  /** The view the predicate selects, or null for the chain's final fallback. */
  view: string | null
  predicate: string
  /** The JSX element names the selected branch renders. */
  elements: string[]
  file: string
  line?: number
}

interface ComponentFact {
  name: string
  file: string
}

interface ExposeFact {
  name: string
  file: string
  line?: number
}

export interface Facts {
  channels: ChannelFact[]
  preload: PreloadFact[]
  preloadApiNames: ExposeFact[]
  callSites: CallSiteFact[]
  settings: SettingFact[]
  settingsInEffect: InEffectFact[]
  screens: ScreenFact[]
  tables: TableFact[]
  handlers: HandlerFact[]
  paths: PathFact[]
  components: ComponentFact[]
  /** The file that declares the rail VIEWS, where the view chain lives. */
  viewsFile?: string
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Path relative to the export root, with forward slashes, `.` for the root itself. */
function exportPath(exportDir: string, full: string): string {
  return relative(exportDir, full).split(sep).join('/') || '.'
}

function listSourceFiles(dir: string, exportDir: string, issues: TargetRegistryIssue[]): string[] {
  const files: string[] = []
  let entries: Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (error) {
    issues.push({
      path: exportPath(exportDir, dir),
      message: `could not read directory: ${errorMessage(error)}`,
    })
    return files
  }
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...listSourceFiles(full, exportDir, issues))
    } else if (
      entry.isFile() &&
      (extname(entry.name) === '.ts' || extname(entry.name) === '.tsx')
    ) {
      files.push(full)
    }
  }
  return files
}

function parseExport(exportDir: string, issues: TargetRegistryIssue[]): SourceFile[] {
  const sources: SourceFile[] = []
  for (const full of listSourceFiles(exportDir, exportDir, issues)) {
    const path = exportPath(exportDir, full)
    const isTsx = extname(full) === '.tsx'
    let text: string
    try {
      text = readFileSync(full, 'utf8')
    } catch (error) {
      issues.push({ path, message: `could not read: ${errorMessage(error)}` })
      continue
    }
    try {
      const ast = parse(text, {
        sourceType: 'module',
        plugins: isTsx ? ['typescript', 'jsx'] : ['typescript'],
      })
      sources.push({ path, ast })
    } catch (error) {
      const failure = error as { message: string; loc?: { line: number } }
      issues.push({
        path,
        ...(failure.loc ? { line: failure.loc.line } : {}),
        message: `could not parse: ${failure.message}`,
      })
    }
  }
  return sources
}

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

/** The channel key of an `IPC_CHANNELS.<key>` member expression. */
function channelKeyOf(node: unknown): string | null {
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

type SettingEntry = Omit<SettingFact, 'file' | 'line'>

/**
 * One entry of SETTING_DEFINITIONS: a helper call (`toggle`, `choice`, `text`,
 * `secret`) or an object literal with the same fields.
 */
function readSettingEntry(element: unknown): SettingEntry | null {
  if (typeof element !== 'object' || element === null) return null
  if ((element as { type?: string }).type === 'ObjectExpression') {
    const object = element as { properties: { type: string; key: unknown; value: unknown }[] }
    let key: string | null = null
    let kind: string | null = null
    let defaultValue: string | number | boolean = ''
    let options: (string | number)[] | undefined
    let secretName: string | undefined
    for (const property of object.properties) {
      if (property.type !== 'ObjectProperty') continue
      const name = propertyName(property.key as { type: string })
      if (name === 'key') {
        const value = literalValue(property.value)
        if (typeof value === 'string') key = value
      } else if (name === 'kind') {
        const value = literalValue(property.value)
        if (typeof value === 'string') kind = value
      } else if (name === 'defaultValue') {
        defaultValue = literalValue(property.value) ?? ''
      } else if (name === 'options') {
        options = literalArray(property.value)
      } else if (name === 'secretName') {
        const value = literalValue(property.value)
        if (typeof value === 'string') secretName = value
      }
    }
    if (key === null || kind === null) return null
    return {
      key,
      kind,
      defaultValue,
      ...(options === undefined ? {} : { options }),
      ...(secretName === undefined ? {} : { secretName }),
    }
  }

  const call = element as { type?: string; callee?: unknown; arguments?: unknown[] }
  if (call.type !== 'CallExpression') return null
  const callee = call.callee as { type?: string; name?: string }
  if (callee.type !== 'Identifier' || call.arguments === undefined) return null
  const helper = callee.name
  const key = literalValue(call.arguments[0])
  if (typeof key !== 'string') return null
  if (helper === 'toggle' || helper === 'text') {
    return {
      key,
      kind: helper === 'toggle' ? 'boolean' : 'text',
      defaultValue: literalValue(call.arguments[1]) ?? '',
    }
  }
  if (helper === 'choice') {
    return {
      key,
      kind: 'choice',
      defaultValue: literalValue(call.arguments[1]) ?? '',
      options: literalArray(call.arguments[2]),
    }
  }
  if (helper === 'secret') {
    const secretName = literalValue(call.arguments[1])
    return {
      key,
      kind: 'secret',
      defaultValue: '',
      ...(typeof secretName === 'string' ? { secretName } : {}),
    }
  }
  return null
}

/** Walk the export once and gather every registry fact, recording unreadable files. */
export function collect(exportDir: string, issues: TargetRegistryIssue[]): { facts: Facts } {
  const facts: Facts = {
    channels: [],
    preload: [],
    preloadApiNames: [],
    callSites: [],
    settings: [],
    settingsInEffect: [],
    screens: [],
    tables: [],
    handlers: [],
    paths: [],
    components: [],
  }
  const sources = parseExport(exportDir, issues)

  for (const source of sources) {
    traverse(source.ast, {
      VariableDeclarator(path) {
        const { id, init } = path.node
        if (id.type !== 'Identifier' || !init) return
        if (
          /^[A-Z]/.test(id.name) &&
          (init.type === 'ArrowFunctionExpression' || init.type === 'FunctionExpression')
        ) {
          facts.components.push({ name: id.name, file: source.path })
        }
        if (id.name === 'SETTING_DEFINITIONS') {
          const list = unwrapExpression(init)
          if (list.type !== 'ArrayExpression') return
          for (const element of list.elements) {
            if (!element || element.type === 'SpreadElement') continue
            const entry = readSettingEntry(element)
            if (entry === null) continue
            facts.settings.push({
              ...entry,
              file: source.path,
              ...(element.loc ? { line: element.loc.start.line } : {}),
            })
          }
          return
        }
        if (id.name === 'SETTINGS_IN_EFFECT') {
          const setup = unwrapExpression(init)
          const list =
            setup.type === 'NewExpression' && setup.arguments[0]?.type === 'ArrayExpression'
              ? setup.arguments[0]
              : setup.type === 'ArrayExpression'
                ? setup
                : null
          if (list === null) return
          for (const element of list.elements) {
            const key = literalValue(element)
            if (typeof key !== 'string') continue
            facts.settingsInEffect.push({
              key,
              file: source.path,
              ...(element?.loc ? { line: element.loc.start.line } : {}),
            })
          }
          return
        }
        if (id.name === 'VIEWS') {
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
              const name = propertyName(viewField.key)
              const fieldValue = literalValue(viewField.value)
              if (name === 'label' && typeof fieldValue === 'string') label = fieldValue
              if (name === 'hint' && typeof fieldValue === 'string') hint = fieldValue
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
          return
        }
        if (id.name !== 'IPC_CHANNELS') return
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
      ObjectProperty(path) {
        const method = propertyName(path.node.key)
        if (method === null) return
        const value = unwrapExpression(path.node.value)
        if (value.type !== 'ArrowFunctionExpression' && value.type !== 'FunctionExpression') return
        path.get('value').traverse({
          CallExpression(inner) {
            const { callee, arguments: args } = inner.node
            if (callee.type !== 'MemberExpression' || callee.object.type !== 'Identifier') return
            if (callee.object.name !== 'ipcRenderer' || callee.property.type !== 'Identifier')
              return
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
      CallExpression(path) {
        const { callee, arguments: args } = path.node
        if (callee.type === 'Identifier' && callee.name === 'sqliteTable') {
          const name = literalValue(args[0])
          if (typeof name !== 'string') return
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
            name,
            columns,
            file: source.path,
            ...(path.node.loc ? { line: path.node.loc.start.line } : {}),
          })
          return
        }
        const method = ipcMainMethod(callee)
        if (method !== null) {
          const channelKey = channelKeyOf(args[0])
          if (channelKey !== null) {
            facts.handlers.push({
              channelKey,
              method,
              file: source.path,
              ...(path.node.loc ? { line: path.node.loc.start.line } : {}),
            })
          }
          return
        }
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
      },
      OptionalCallExpression(path) {
        recordCallSite(facts, path.node.callee, source.path, path.node.loc?.start.line)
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
      ConditionalExpression(path) {
        const parent = path.parentPath?.node
        if (
          isNode(parent) &&
          parent.type === 'ConditionalExpression' &&
          field(parent, 'alternate') === path.node
        ) {
          return
        }
        let current: unknown = path.node
        let identifier: string | null = null
        const chain: { view: string; predicate: string; elements: string[]; line?: number }[] = []
        while (isNode(current) && current.type === 'ConditionalExpression') {
          const test = field(current, 'test')
          const branch = viewPredicate(test)
          if (branch === null) break
          if (identifier !== null && branch.identifier !== identifier) break
          identifier = branch.identifier
          const elements = jsxElementNames(field(current, 'consequent'))
          if (elements.length === 0) break
          const line = lineOf(test)
          chain.push({ ...branch, elements, ...(line === undefined ? {} : { line }) })
          current = field(current, 'alternate')
        }
        // An unfinished chain is not the view-selection chain: stop rather than guess.
        if (chain.length === 0 || (isNode(current) && current.type === 'ConditionalExpression')) {
          return
        }
        const fallbackElements = jsxElementNames(current)
        if (fallbackElements.length === 0) return
        for (const entry of chain) {
          facts.paths.push({
            view: entry.view,
            predicate: entry.predicate,
            elements: entry.elements,
            file: source.path,
            ...(entry.line === undefined ? {} : { line: entry.line }),
          })
        }
        const fallbackLine = lineOf(current)
        facts.paths.push({
          view: null,
          predicate: 'else',
          elements: fallbackElements,
          file: source.path,
          ...(fallbackLine === undefined ? {} : { line: fallbackLine }),
        })
      },
      FunctionDeclaration(path) {
        const name = path.node.id?.name
        if (name && /^[A-Z]/.test(name)) facts.components.push({ name, file: source.path })
      },
    })
  }
  return { facts }
}
