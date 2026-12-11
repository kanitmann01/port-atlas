import type { Node } from '../../../shared/contracts.ts'
import type { JsonObject } from '../../../shared/json.ts'
import { keyOf, labelOf } from './support.ts'
import { type AstFile, NAME, REPO } from './types.ts'

/** The settings families and the setting type each one is. */
const SETTING_FAMILIES = [
  ['toggles', 'toggle'],
  ['textKeys', 'text'],
] as const

/** A Setting per toggle and per text key, carrying its default value. */
export function settingNodes(astFiles: readonly AstFile[]): Node[] {
  const nodes = new Map<string, Node>()
  for (const file of astFiles) {
    for (const [family, type] of SETTING_FAMILIES) {
      for (const entry of file[family] ?? []) {
        const id = `${REPO}:Setting/${keyOf(entry.key, 'unnamed')}`
        if (nodes.has(id)) continue
        const props: JsonObject = { key: entry.key, type }
        if (entry.value !== undefined) props.default = entry.value
        else if (entry.expr !== undefined) props.expression = entry.expr
        nodes.set(id, {
          id,
          repo: REPO,
          kind: 'Setting',
          label: labelOf(entry.key, 'unnamed'),
          file: file.path,
          line: entry.line,
          props,
          provenance: 'parsed',
          extractor: NAME,
        })
      }
    }
  }
  return [...nodes.values()]
}

/** A Preference per choice list, carrying its allowed options. */
export function preferenceNodes(astFiles: readonly AstFile[]): Node[] {
  const nodes = new Map<string, Node>()
  for (const file of astFiles) {
    for (const entry of file.choices ?? []) {
      const id = `${REPO}:Preference/${keyOf(entry.key, 'unnamed')}`
      if (nodes.has(id)) continue
      const props: JsonObject = { key: entry.key }
      if (entry.value !== undefined) props.options = entry.value
      else if (entry.expr !== undefined) props.expression = entry.expr
      nodes.set(id, {
        id,
        repo: REPO,
        kind: 'Preference',
        label: labelOf(entry.key, 'unnamed'),
        file: file.path,
        line: entry.line,
        props,
        provenance: 'parsed',
        extractor: NAME,
      })
    }
  }
  return [...nodes.values()]
}
