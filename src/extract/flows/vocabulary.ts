import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { SOURCE_REPOSITORY } from '../../shared/repos.ts'
import { screenKey } from '../registries/agent-desk/navigation.ts'
import { keyOf } from '../registries/agent-desk/support.ts'
import { walkFiles } from '../registries/agent-desk/walk.ts'
import type { MentionVocabulary } from './common.ts'
import type { Mention } from './shapes.ts'

/** One graph name a flow step can mention, with the node id it names. */
export interface NamedNode {
  name: string
  id: string
}

/**
 * The Screen and Action names of the source repository, each with the node id
 * the registry adapter gives it. Only the source repository is read: the target has no
 * registry adapter yet, so linking to a target node would dangle.
 */
export interface FlowVocabulary {
  screens: NamedNode[]
  actions: NamedNode[]
}

/** A `Route(...)` row's method, path and handler, as the route table writes it. */
const ROUTE_ROW = /Route\(\s*"[A-Z]+"\s*,\s*"[^"]*"\s*,\s*"([^"]+)"/g

/**
 * Read the source repository's Screen and Action names from its export: the labels of
 * every navigation manifest and the handler of every `Route(...)` row in its
 * Python files. The ids mirror the registry adapter's (same key helpers), so a
 * link to one of them can never dangle while that adapter runs. A file that
 * cannot be read is skipped; the registry adapter reports it.
 */
export function readVocabulary(
  exportDir: string,
  repository: string = SOURCE_REPOSITORY,
): FlowVocabulary {
  const files = walkFiles(exportDir)
  const screens = new Map<string, NamedNode>()
  for (const file of files) {
    if (file !== 'navigation.json' && !file.endsWith('/navigation.json')) continue
    for (const entry of navigationEntries(read(exportDir, file))) {
      if (screens.has(entry.label)) continue
      screens.set(entry.label, {
        name: entry.label,
        id: `${repository}:Screen/${screenKey(entry.href)}`,
      })
    }
  }
  const actions = new Map<string, NamedNode>()
  for (const file of files) {
    if (!file.endsWith('.py')) continue
    const text = read(exportDir, file)
    if (text === null) continue
    for (const match of text.matchAll(ROUTE_ROW)) {
      const handler = match[1] ?? ''
      if (handler === '' || actions.has(handler)) continue
      actions.set(handler, {
        name: handler,
        id: `${repository}:Action/${keyOf(handler, 'unknown')}`,
      })
    }
  }
  return { screens: sorted(screens), actions: sorted(actions) }
}

/** The names a mention rule matches, without their node ids. */
export function mentionVocabulary(vocabulary: FlowVocabulary): MentionVocabulary {
  return {
    screens: vocabulary.screens.map((node) => node.name),
    actions: vocabulary.actions.map((node) => node.name),
  }
}

/**
 * The node a mention links to, or null. Only an exact-case match of a known
 * name links: a case variant is proposal material and an unknown name has no
 * node at all.
 */
export function nodeIdFor(vocabulary: FlowVocabulary, mention: Mention): string | null {
  if (mention.kind === 'unknown' || mention.match !== 'exact') return null
  const nodes = mention.kind === 'screen' ? vocabulary.screens : vocabulary.actions
  return nodes.find((node) => node.name === mention.name)?.id ?? null
}

function read(exportDir: string, file: string): string | null {
  try {
    return readFileSync(join(exportDir, ...file.split('/')), 'utf8')
  } catch {
    return null
  }
}

/** Entries of one navigation manifest; a manifest that is not an entry array is skipped. */
function navigationEntries(text: string | null): Array<{ href: string; label: string }> {
  if (text === null) return []
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return []
  }
  if (!Array.isArray(raw)) return []
  const entries: Array<{ href: string; label: string }> = []
  for (const entry of raw as Array<Partial<{ href: string; label: string }> | null>) {
    if (typeof entry?.href === 'string' && typeof entry.label === 'string') {
      entries.push({ href: entry.href, label: entry.label })
    }
  }
  return entries
}

function sorted(nodes: ReadonlyMap<string, NamedNode>): NamedNode[] {
  return [...nodes.values()].sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  )
}
