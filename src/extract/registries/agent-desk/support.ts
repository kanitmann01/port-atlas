import type { Node } from '../../../shared/contracts.ts'
import type { RegistryIssue } from './types.ts'

/** Stable order for graph records. */
export function byId(a: { id: string }, b: { id: string }): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

/** Issues in a stable order: by path, then line, then message. */
export function sortIssues(a: RegistryIssue, b: RegistryIssue): number {
  if (a.path !== b.path) return a.path < b.path ? -1 : 1
  if ((a.line ?? 0) !== (b.line ?? 0)) return (a.line ?? 0) - (b.line ?? 0)
  return a.message < b.message ? -1 : a.message > b.message ? 1 : 0
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** The source line a parser error points at, when it carries one. */
export function errorLine(error: unknown): number | undefined {
  if (error === null || typeof error !== 'object') return undefined
  const loc = (error as { loc?: { line?: unknown } }).loc
  return typeof loc?.line === 'number' ? loc.line : undefined
}

/** A citation the owner can open: repository, path and line. */
export function citation(node: Node): string[] {
  if (node.file === undefined) return []
  const line = node.line === undefined ? '' : `:${node.line}`
  return [`${node.repo}:${node.file}${line}`]
}

/** `/a/` and `/a` name the same place; `/` stays itself. */
export function normalizePath(path: string): string {
  return path === '/' ? path : path.replace(/\/+$/, '')
}

/** An id key that the id grammar accepts: whitespace runs become `-`. */
export function idKey(value: string): string {
  return value.trim().replace(/\s+/g, '-')
}

/** A non-empty id key: whitespace runs become `-`, an empty value falls back. */
export function keyOf(value: string, fallback: string): string {
  const key = idKey(value)
  return key === '' ? fallback : key
}

/** A label the node contract accepts: an empty source string falls back. */
export function labelOf(value: string, fallback: string): string {
  const trimmed = value.trim()
  return trimmed === '' ? fallback : value
}
