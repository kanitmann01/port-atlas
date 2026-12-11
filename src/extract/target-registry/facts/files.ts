import { type Dirent, readdirSync, readFileSync } from 'node:fs'
import { extname, join, relative, sep } from 'node:path'
import { parse } from '@babel/parser'
import type { TargetRegistryIssue } from '../types.ts'

export interface SourceFile {
  /** Path relative to the export root, with forward slashes. */
  path: string
  ast: ReturnType<typeof parse>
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

/** Parse every TypeScript source of the export; unreadable files become issues. */
export function parseExport(exportDir: string, issues: TargetRegistryIssue[]): SourceFile[] {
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
