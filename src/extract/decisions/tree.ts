import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Repo } from '../../shared/ids.ts'
import { nodeIdSchema } from '../../shared/ids.ts'

export interface ExportTree {
  files: string[]
  dirs: string[]
}

/** Every file and directory under root, as posix-relative paths, sorted. */
export function listTree(root: string): ExportTree {
  const files: string[] = []
  const dirs: string[] = []
  const walk = (relative: string): void => {
    const absolute = relative === '' ? root : join(root, ...relative.split('/'))
    for (const entry of readdirSync(absolute, { withFileTypes: true })) {
      const child = relative === '' ? entry.name : `${relative}/${entry.name}`
      if (entry.isDirectory()) {
        dirs.push(child)
        walk(child)
      } else if (entry.isFile()) files.push(child)
    }
  }
  try {
    walk('')
  } catch {
    // A missing or unreadable root has no entries; the caller decides what
    // that means (a missing export is reported where it is expected).
  }
  return { files: files.sort(), dirs: dirs.sort() }
}

/**
 * Paths are compared with forward slashes, and case-insensitively on Windows
 * and macOS, where the file system is by default. Elsewhere case is
 * significant, as it is on disk.
 */
export function canonical(path: string): string {
  const slashed = path.replace(/\\/g, '/')
  return process.platform === 'win32' || process.platform === 'darwin'
    ? slashed.toLowerCase()
    : slashed
}

export type Resolution =
  | { kind: 'resolved'; files: string[] }
  | { kind: 'ambiguous'; count: number }
  | { kind: 'missing' }

/**
 * The files a citation names: an exact path first, then a unique path suffix
 * (comments cite package-relative paths such as `nexuusbot/plugins/render.py`).
 * Several suffix matches are ambiguous and never guessed between.
 */
export function resolveCitation(token: string, source: ExportTree): Resolution {
  const wanted = canonical(token)
  if (token.endsWith('*')) {
    const prefix = wanted.slice(0, -1)
    const matches = source.files.filter((file) => {
      const path = canonical(file)
      return path.startsWith(prefix) || path.includes(`/${prefix}`)
    })
    return matches.length > 0 ? { kind: 'resolved', files: matches } : { kind: 'missing' }
  }
  const exactFile = source.files.find((file) => canonical(file) === wanted)
  if (exactFile !== undefined) return { kind: 'resolved', files: [exactFile] }
  const exactDir = source.dirs.find((dir) => canonical(dir) === wanted)
  if (exactDir !== undefined) return { kind: 'resolved', files: filesUnder(source, exactDir) }
  const fileMatches = source.files.filter((file) => canonical(file).endsWith(`/${wanted}`))
  if (fileMatches.length === 1) return { kind: 'resolved', files: fileMatches }
  if (fileMatches.length > 1) return { kind: 'ambiguous', count: fileMatches.length }
  const dirMatches = source.dirs.filter((dir) => canonical(dir).endsWith(`/${wanted}`))
  if (dirMatches.length === 1) {
    return { kind: 'resolved', files: filesUnder(source, dirMatches[0] ?? '') }
  }
  if (dirMatches.length > 1) return { kind: 'ambiguous', count: dirMatches.length }
  // The documents sometimes name a stale extension (`Button.ts` for a
  // `Button.tsx` on disk): fall back to the stem, but never guess between two.
  const stem = wanted.replace(/\.[^./]+$/, '')
  if (stem !== wanted) {
    const stemMatches = source.files.filter((file) =>
      canonical(file)
        .replace(/\.[^./]+$/, '')
        .endsWith(`/${stem}`),
    )
    if (stemMatches.length === 1) return { kind: 'resolved', files: stemMatches }
    if (stemMatches.length > 1) return { kind: 'ambiguous', count: stemMatches.length }
  }
  return { kind: 'missing' }
}

export function filesUnder(source: ExportTree, dir: string): string[] {
  return source.files.filter((file) => file.startsWith(`${dir}/`))
}

/** A file node id, or null when the path breaks the id grammar (a space, a colon). */
export function fileNodeId(repo: Repo, file: string): string | null {
  const id = `${repo}:File/${file}`
  return nodeIdSchema.safeParse(id).success ? id : null
}
