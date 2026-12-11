import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { BACKTICKED, isCitationToken, PROSE_TOKEN, SOURCE_FILE } from './tokens.ts'

const PORTED_FROM = /\bported from/i

interface Comment {
  text: string
  start: number
}

/**
 * Comments in a TypeScript source, skipping string and template literals so
 * `//` or a comment marker inside a string is not mistaken for a comment.
 * A comment inside a template expression is not seen; missing one is safer
 * than inventing one.
 */
export function scanComments(source: string): Comment[] {
  const comments: Comment[] = []
  let index = 0
  while (index < source.length) {
    const char = source[index]
    const next = source[index + 1]
    if (char === '/' && next === '/') {
      const end = source.indexOf('\n', index)
      const stop = end === -1 ? source.length : end
      comments.push({ text: source.slice(index, stop), start: index })
      index = stop
    } else if (char === '/' && next === '*') {
      const end = source.indexOf('*/', index + 2)
      const stop = end === -1 ? source.length : end + 2
      comments.push({ text: source.slice(index, stop), start: index })
      index = stop
    } else if (char === '"' || char === "'" || char === '`') {
      index = skipString(source, index)
    } else {
      index += 1
    }
  }
  return comments
}

function skipString(source: string, start: number): number {
  const quote = source[start]
  let index = start + 1
  while (index < source.length) {
    const char = source[index]
    if (char === '\\') {
      index += 2
      continue
    }
    if (char === quote) return index + 1
    if (quote !== '`' && char === '\n') return index
    index += 1
  }
  return index
}

export function lineAt(text: string, index: number): number {
  let line = 1
  for (let cursor = 0; cursor < index && cursor < text.length; cursor += 1) {
    if (text[cursor] === '\n') line += 1
  }
  return line
}

export interface Citation {
  file: string
  line: number
  token: string
}

export interface ProvenanceScan {
  citations: Citation[]
  /** Ported comments that name no path at all, so nothing can be linked. */
  pathless: { file: string; line: number }[]
}

/** Comments in target files that say they were ported, with each path they cite. */
export function provenanceCitations(exportDir: string, files: readonly string[]): ProvenanceScan {
  const citations: Citation[] = []
  const pathless: { file: string; line: number }[] = []
  for (const file of files) {
    if (!/\.tsx?$/.test(file)) continue
    let text: string
    try {
      text = readFileSync(join(exportDir, ...file.split('/')), 'utf8')
    } catch {
      continue
    }
    for (const comment of scanComments(text)) {
      if (!PORTED_FROM.test(comment.text)) continue
      const before = citations.length
      const add = (raw: string, index: number, fromProse: boolean): void => {
        const value = raw.replace(/[.,;:]+$/, '')
        if (value === '' || /\s/.test(value)) return
        // A bare word in prose counts only when it names a file: otherwise an
        // ordinary slash word (`key/value`) would be reported as a broken path.
        if (fromProse ? !SOURCE_FILE.test(value) : !isCitationToken(value)) return
        citations.push({ file, line: lineAt(text, index), token: value })
      }
      // Backticked spans first; the prose scan sees them blanked out so one
      // citation is not read twice.
      for (const token of comment.text.matchAll(BACKTICKED)) {
        add(token[1] ?? '', comment.start + (token.index ?? 0) + 1, false)
      }
      const prose = comment.text.replace(BACKTICKED, (span) => ' '.repeat(span.length))
      for (const token of prose.matchAll(PROSE_TOKEN)) {
        add(token[0], comment.start + (token.index ?? 0), true)
      }
      if (citations.length === before) pathless.push({ file, line: lineAt(text, comment.start) })
    }
  }
  return { citations, pathless }
}
