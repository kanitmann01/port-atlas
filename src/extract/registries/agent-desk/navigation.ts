import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Node } from '../../../shared/contracts.ts'
import { byId, errorMessage, idKey, labelOf } from './support.ts'
import { NAME, type RegistryIssue } from './types.ts'

interface NavigationEntry {
  href: string
  label: string
}

/** A href as an id key: `/` is root, `/a/b` is `a-b`. */
export function screenKey(href: string): string {
  const trimmed = href.replace(/^\/+/, '').replace(/\/+$/, '')
  const key = idKey(trimmed.split('/').join('-'))
  return key === '' ? 'root' : key
}

/**
 * The 1-based lines of every `"href": "<value>"` occurrence, in file order,
 * keyed by the unescaped href. Each manifest entry consumes the next line of
 * its href, so the citation follows the entry whatever the spacing.
 */
function hrefLines(text: string): Map<string, number[]> {
  const lines = new Map<string, number[]>()
  const pattern = /"href"\s*:\s*"((?:[^"\\]|\\.)*)"/g
  text.split(/\r?\n/).forEach((line, index) => {
    for (const match of line.matchAll(pattern)) {
      let href: string
      try {
        href = JSON.parse(`"${match[1]}"`) as string
      } catch {
        continue
      }
      const list = lines.get(href) ?? []
      list.push(index + 1)
      lines.set(href, list)
    }
  })
  return lines
}

/** One Screen per navigation manifest entry, keyed by its href. */
export function screenNodes(
  exportDir: string,
  files: readonly string[],
  issues: RegistryIssue[],
  repo: string,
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
    const occurrences = hrefLines(text)
    for (const entry of entries as Array<Partial<NavigationEntry> | null>) {
      if (typeof entry?.href !== 'string' || typeof entry.label !== 'string') {
        issues.push({
          path: file,
          message: 'Could not read a navigation entry: expected href and label strings',
        })
        continue
      }
      const id = `${repo}:Screen/${screenKey(entry.href)}`
      if (nodes.has(id)) continue
      const line = occurrences.get(entry.href)?.shift()
      if (line === undefined) {
        issues.push({
          path: file,
          message: `Could not locate the line of the navigation entry ${entry.href}`,
        })
      }
      nodes.set(id, {
        id,
        repo,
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
