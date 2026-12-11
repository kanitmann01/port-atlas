import type { Visitor } from '@babel/traverse'
import { lineOf, literalArray, literalValue, propertyName, unwrapExpression } from '../ast.ts'
import type { SourceFile } from './files.ts'
import type { Facts, SettingFact } from './types.ts'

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

/** Reads SETTING_DEFINITIONS and SETTINGS_IN_EFFECT, flagging which are live. */
export function settingsVisitor(facts: Facts, source: SourceFile): Visitor {
  return {
    VariableDeclarator(path) {
      const { id, init } = path.node
      if (id.type !== 'Identifier' || !init) return
      if (id.name === 'SETTING_DEFINITIONS') readSettingList(facts, source, init)
      if (id.name === 'SETTINGS_IN_EFFECT') readInEffectList(facts, source, init)
    },
  }
}
