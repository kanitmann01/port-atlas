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
  /** The state identifier the chain tests, which must also index VIEWS. */
  identifier?: string
  file: string
  line?: number
}

interface ComponentFact {
  name: string
  file: string
}

/** `const desk = window.desk` (api) or `const second = desk` (from). */
interface AliasFact {
  name: string
  api?: string
  from?: string
  file: string
  line?: number
}

/** A call on a probable alias, `desk.getVersion()`, resolved by the builder. */
interface AliasedCallFact {
  alias: string
  method: string
  file: string
  line: number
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
  aliases: AliasFact[]
  aliasedCalls: AliasedCallFact[]
  /** Identifiers used to index VIEWS, i.e. the ones that select a rail view. */
  viewSelectorNames: string[]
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

function readObjectSettingEntry(object: {
  properties: { type: string; key: unknown; value: unknown }[]
}): SettingEntry | null {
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

function readHelperSettingEntry(call: {
  callee?: unknown
  arguments?: unknown[]
}): SettingEntry | null {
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

/**
 * One entry of SETTING_DEFINITIONS: a helper call (`toggle`, `choice`, `text`,
 * `secret`) or an object literal with the same fields.
 */
function readSettingEntry(element: unknown): SettingEntry | null {
  if (typeof element !== 'object' || element === null) return null
  if ((element as { type?: string }).type === 'ObjectExpression') {
    return readObjectSettingEntry(
      element as { properties: { type: string; key: unknown; value: unknown }[] },
    )
  }
  const call = element as { type?: string; callee?: unknown; arguments?: unknown[] }
  if (call.type !== 'CallExpression') return null
  return readHelperSettingEntry(call)
}

/** A Babel visitor object, as `traverse` takes it. */
type Visitor = NonNullable<Parameters<typeof traverse>[1]>

function emptyFacts(): Facts {
  return {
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
    aliases: [],
    aliasedCalls: [],
    viewSelectorNames: [],
  }
}

function componentVisitor(facts: Facts, source: SourceFile): Visitor {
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

function channelVisitor(facts: Facts, source: SourceFile, issues: TargetRegistryIssue[]): Visitor {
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

function readSettingList(facts: Facts, source: SourceFile, init: { type: string }): void {
  const list = unwrapExpression(init)
  if (list.type !== 'ArrayExpression') return
  const elements = (list as unknown as { elements?: (unknown | null)[] }).elements ?? []
  for (const element of elements) {
    if (!element || (element as { type?: string }).type === 'SpreadElement') continue
    const entry = readSettingEntry(element)
    if (entry === null) continue
    const line = lineOf(element)
    facts.settings.push({
      ...entry,
      file: source.path,
      ...(line === undefined ? {} : { line }),
    })
  }
}

function readInEffectList(facts: Facts, source: SourceFile, init: { type: string }): void {
  const setup = unwrapExpression(init) as unknown as { type: string; arguments?: unknown[] }
  const first = setup.arguments?.[0] as { type?: string } | undefined
  const list =
    setup.type === 'NewExpression' && first?.type === 'ArrayExpression'
      ? first
      : setup.type === 'ArrayExpression'
        ? setup
        : null
  if (list === null) return
  const elements = (list as unknown as { elements?: (unknown | null)[] }).elements ?? []
  for (const element of elements) {
    const key = literalValue(element)
    if (typeof key !== 'string') continue
    const line = lineOf(element)
    facts.settingsInEffect.push({
      key,
      file: source.path,
      ...(line === undefined ? {} : { line }),
    })
  }
}

function settingsVisitor(facts: Facts, source: SourceFile): Visitor {
  return {
    VariableDeclarator(path) {
      const { id, init } = path.node
      if (id.type !== 'Identifier' || !init) return
      if (id.name === 'SETTING_DEFINITIONS') readSettingList(facts, source, init)
      if (id.name === 'SETTINGS_IN_EFFECT') readInEffectList(facts, source, init)
    },
  }
}

function viewsVisitor(facts: Facts, source: SourceFile): Visitor {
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

function preloadVisitor(facts: Facts, source: SourceFile): Visitor {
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

function tableVisitor(facts: Facts, source: SourceFile): Visitor {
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

function handlerVisitor(facts: Facts, source: SourceFile): Visitor {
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

function callSiteVisitor(facts: Facts, source: SourceFile): Visitor {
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
function aliasVisitor(facts: Facts, source: SourceFile): Visitor {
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

function viewPathVisitor(facts: Facts, source: SourceFile): Visitor {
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

/** Walk the export once and gather every registry fact, recording unreadable files. */
export function collect(exportDir: string, issues: TargetRegistryIssue[]): { facts: Facts } {
  const facts = emptyFacts()
  for (const source of parseExport(exportDir, issues)) {
    traverse(source.ast, componentVisitor(facts, source))
    traverse(source.ast, channelVisitor(facts, source, issues))
    traverse(source.ast, settingsVisitor(facts, source))
    traverse(source.ast, viewsVisitor(facts, source))
    traverse(source.ast, preloadVisitor(facts, source))
    traverse(source.ast, tableVisitor(facts, source))
    traverse(source.ast, handlerVisitor(facts, source))
    traverse(source.ast, aliasVisitor(facts, source))
    traverse(source.ast, callSiteVisitor(facts, source))
    traverse(source.ast, viewPathVisitor(facts, source))
  }
  return { facts }
}
