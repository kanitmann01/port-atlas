import {
  type FlowDocument,
  type MentionVocabulary,
  NO_VOCABULARY,
  numberedLines,
  pointer,
  resolveMentions,
  slug,
} from './common.ts'
import type { DocumentedFlow, FlowStep, ParseResult } from './shapes.ts'

/** A `test(...)`, `test.describe(...)` or `test.skip(...)` call, with its suffix. */
const TEST_CALL = /(?<![\w$.])test((?:\.\w+)*)\s*\(/g

/**
 * Read one nexuus-bot end-to-end spec (`e2e/*.spec.ts`): its literal test
 * titles become the flow's steps in source order. A `test.describe` title names
 * the flow. Calls whose title is not a string literal (a variable, an
 * interpolated template) cannot be named and are skipped.
 */
export function parseE2eTitles(
  document: FlowDocument,
  vocabulary: MentionVocabulary = NO_VOCABULARY,
): ParseResult {
  const text = document.text
  const starts = lineStarts(text)
  const first = document.firstLine ?? 1
  const lineAt = (offset: number): number => first + lineIndex(starts, offset)
  const steps: FlowStep[] = []
  let describe: string | null = null
  for (const match of text.matchAll(TEST_CALL)) {
    const at = match.index ?? 0
    const literal = readString(text, skipSpace(text, at + match[0].length))
    if (literal === null) continue
    const suffix = match[1] ?? ''
    if (suffix.startsWith('.describe')) {
      describe ??= literal.value
      continue
    }
    steps.push({
      index: steps.length + 1,
      text: literal.value,
      evidence: pointer(document.repository, document.path, lineAt(at), lineAt(literal.end - 1)),
      mentions: resolveMentions(literal.value, vocabulary),
    })
  }
  if (steps.length === 0) return { flows: [], issues: [] }
  const stem = fileStem(document.path)
  const last = numberedLines(text, first)
    .filter((line) => line.text.trim() !== '')
    .at(-1)
  const flow: DocumentedFlow = {
    schemaVersion: 1,
    id: `${document.repository}:Flow/e2e-${slug(stem)}`,
    name: describe === null || describe === '' ? stem : describe,
    kind: 'e2e-titles',
    sourceDocument: pointer(document.repository, document.path, first, last?.number ?? first),
    provenance: 'parsed',
    steps,
  }
  return { flows: [flow], issues: [] }
}

/** The spec's name without its `.spec` and extension: `smoke.spec.ts` is `smoke`. */
function fileStem(path: string): string {
  const base = path.split('/').at(-1) ?? path
  return base.replace(/\.spec\.[cm]?[jt]sx?$/, '').replace(/\.\w+$/, '')
}

/** The character offset each line starts at. */
function lineStarts(text: string): number[] {
  const starts = [0]
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '\n') starts.push(index + 1)
  }
  return starts
}

/** The 0-based line holding an offset. */
function lineIndex(starts: readonly number[], offset: number): number {
  let line = 0
  while (line + 1 < starts.length && (starts[line + 1] ?? 0) <= offset) line += 1
  return line
}

/** The next code character, skipping whitespace and line or block comments. */
function skipSpace(text: string, at: number): number {
  let index = at
  while (index < text.length) {
    const char = text[index]
    if (char !== undefined && /\s/.test(char)) {
      index += 1
      continue
    }
    if (char === '/' && text[index + 1] === '/') {
      const end = text.indexOf('\n', index)
      index = end === -1 ? text.length : end + 1
      continue
    }
    if (char === '/' && text[index + 1] === '*') {
      const end = text.indexOf('*/', index)
      index = end === -1 ? text.length : end + 2
      continue
    }
    break
  }
  return index
}

interface Literal {
  value: string
  /** The offset just past the closing quote. */
  end: number
}

/**
 * A string literal at `at`: single or double quoted, or a template with no
 * interpolation. Null for anything else.
 */
function readString(text: string, at: number): Literal | null {
  const quote = text[at]
  if (quote !== "'" && quote !== '"' && quote !== '`') return null
  let value = ''
  for (let index = at + 1; index < text.length; index += 1) {
    const char = text[index]
    if (char === '\\') {
      const next = text[index + 1] ?? ''
      value += next === 'n' ? '\n' : next === 't' ? '\t' : next === 'r' ? '\r' : next
      index += 1
      continue
    }
    if (char === quote) return { value, end: index + 1 }
    if (quote === '`' && char === '$' && text[index + 1] === '{') return null
    if (quote !== '`' && char === '\n') return null
    value += char
  }
  return null
}
