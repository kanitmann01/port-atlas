import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Node } from '../../../shared/contracts.ts'
import { byId, errorMessage, idKey, labelOf } from './support.ts'
import { NAME, REPO, type RegistryIssue } from './types.ts'

interface NavigationEntry {
  href: string
  label: string
}

/** A href as an id key: `/` is root, `/a/b` is `a-b`. */
export function screenKey(href: string): string {
  const trimmed = href.replace(/^\/+/, '').replace(/\/+$/, '')
  return trimmed === '' ? 'root' : idKey(trimmed.split('/').join('-'))
}

/** The 1-based line the first occurrence of `needle` sits on, if any. */
function lineOf(text: string, needle: string): number | undefined {
  const lines = text.split(/\r?\n/)
  const index = lines.findIndex((line) => line.includes(needle))
  return index === -1 ? undefined : index + 1
}

/** One Screen per navigation manifest entry, keyed by its href. */
export function screenNodes(
  exportDir: string,
  files: readonly string[],
  issues: RegistryIssue[],
): Node[] {
  const nodes = new Map<string, Node>()
  for (const file of files) {
    if (file !== 'navigation.json' && !file.endsWith('/navigation.json')) continue
    const text = readFileSync(join(exportDir, file), 'utf8')
    let entries: unknown
    try {
      entries = JSON.parse(text)
    } catch (error) {
      issues.push({
        path: file,
        message: `Could not read the navigation manifest: ${errorMessage(error)}`,
      })
      continue
    }
    if (!Array.isArray(entries)) {
      issues.push({
        path: file,
        message: 'Could not read the navigation manifest: expected an array of entries',
      })
      continue
    }
    for (const entry of entries as Array<Partial<NavigationEntry> | null>) {
      if (typeof entry?.href !== 'string' || typeof entry.label !== 'string') {
        issues.push({
          path: file,
          message: 'Could not read a navigation entry: expected href and label strings',
        })
        continue
      }
      const line = lineOf(text, `"href": "${entry.href}"`)
      const id = `${REPO}:Screen/${screenKey(entry.href)}`
      if (nodes.has(id)) continue
      nodes.set(id, {
        id,
        repo: REPO,
        kind: 'Screen',
        label: labelOf(entry.label, entry.href),
        file,
        ...(line === undefined ? {} : { line }),
        props: { href: entry.href, label: entry.label },
        provenance: 'parsed',
        extractor: NAME,
      })
    }
  }
  return [...nodes.values()].sort(byId)
}
