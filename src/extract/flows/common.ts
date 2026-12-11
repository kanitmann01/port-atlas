import type { RepositoryName } from '../../shared/repos.ts'
import type { EvidencePointer, FlowStep, Mention, ParseIssue } from './shapes.ts'

/** One line of a document, with its 1-based line number. */
export interface NumberedLine {
  number: number
  text: string
}

/**
 * A document a parser reads. `firstLine` is the document line the text starts
 * at: 1 for a whole file, or the excerpt's first line when a fixture quotes a
 * range out of a larger document, so evidence pointers cite the real lines.
 */
export interface FlowDocument {
  repository: RepositoryName
  path: string
  text: string
  firstLine?: number
}

/** A document split into numbered lines; CRLF and LF both become lines. */
export function numberedLines(text: string, firstLine = 1): NumberedLine[] {
  return text.split(/\r?\n/).map((line, index) => ({ number: firstLine + index, text: line }))
}

/** The lines of a flow document, numbered from its first line. */
export function documentLines(document: FlowDocument): NumberedLine[] {
  return numberedLines(document.text, document.firstLine ?? 1)
}

/** One data row of a markdown table, with the line it sits on. */
export interface TableRow {
  cells: string[]
  line: number
}

/**
 * Data rows of every markdown table in the lines, in document order. A table's
 * header row and its separator row are not data; escaped pipes stay in cells.
 */
export function tableRows(lines: readonly NumberedLine[]): TableRow[] {
  const rows: TableRow[] = []
  let inTable = false
  for (const line of lines) {
    const trimmed = line.text.trim()
    if (!trimmed.startsWith('|')) {
      inTable = false
      continue
    }
    const cells = trimmed
      .replace(/^\|/, '')
      .replace(/(?<!\\)\|$/, '')
      .split(/(?<!\\)\|/)
      .map((cell) => cell.trim().replace(/\\\|/g, '|'))
    if (!inTable) {
      inTable = true
      continue
    }
    if (cells.every((cell) => /^:?-+:?$/.test(cell))) continue
    rows.push({ cells, line: line.number })
  }
  return rows
}

/** An issue attributed to the document being read, at an optional line. */
export function issue(
  document: FlowDocument,
  line: number | undefined,
  message: string,
): ParseIssue {
  return {
    repository: document.repository,
    path: document.path,
    ...(line === undefined ? {} : { line }),
    message,
  }
}

/** An inclusive evidence pointer into one repository document. */
export function pointer(
  repository: RepositoryName,
  path: string,
  startLine: number,
  endLine: number,
): EvidencePointer {
  return { repository, path, startLine, endLine: Math.max(startLine, endLine) }
}

/** A key the id grammar accepts: lowercase words joined by dashes. */
export function slug(value: string): string {
  const key = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return key === '' ? 'flow' : key
}

/**
 * Markdown reduced to readable text: emphasis markers and backticks dropped,
 * a link kept as its text. Underscores inside identifiers stay.
 */
export function plainText(markdown: string): string {
  return markdown
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\*\*|__|`/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** The names of screens and actions a step's wording can mention. */
export interface MentionVocabulary {
  screens: readonly string[]
  actions: readonly string[]
}

/** No names are known: only explicitly quoted names are reported. */
export const NO_VOCABULARY: MentionVocabulary = { screens: [], actions: [] }

interface Match {
  at: number
  mention: Mention
}

/**
 * The screens and actions a text mentions, in text order.
 *
 * Vocabulary names are matched anywhere in the text, case-insensitively and on
 * word boundaries, longest first so `Sales card` hides `Sales`. The spelling
 * decides what the mention is: an exact-case name is a fact to link, while a
 * spelling that differs only in case is a `case` variant, recorded but not
 * linked, because cross-mapping is what turns it into a proposal.
 *
 * A name written in double quotes that matches no vocabulary name is reported
 * as `unknown` when it looks like a UI name: it starts with a capital or a
 * digit, has at most eight words and is not code, a path or a sentence
 * fragment.
 */
export function resolveMentions(text: string, vocabulary: MentionVocabulary): Mention[] {
  const matches: Match[] = []
  let rest = text
  const names = [
    ...vocabulary.screens.map((name) => ({ name, kind: 'screen' as const })),
    ...vocabulary.actions.map((name) => ({ name, kind: 'action' as const })),
  ].sort((left, right) => right.name.length - left.name.length)
  for (const { name, kind } of names) {
    const pattern = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(name)}(?![A-Za-z0-9])`, 'gi')
    for (const found of rest.matchAll(pattern)) {
      const match = found[0] === name ? 'exact' : 'case'
      matches.push({ at: found.index, mention: { kind, name, match } })
    }
    rest = rest.replace(pattern, (found) => ' '.repeat(found.length))
  }
  for (const found of text.matchAll(/"([^"\n]+)"/g)) {
    const name = normalizeName(found[1] ?? '')
    if (matches.some((match) => match.mention.name.toLowerCase() === name.toLowerCase())) continue
    if (!looksLikeName(name)) continue
    matches.push({ at: found.index, mention: { kind: 'unknown', name } })
  }
  matches.sort((left, right) => left.at - right.at)
  const seen = new Set<string>()
  const mentions: Mention[] = []
  for (const { mention } of matches) {
    const match = mention.kind === 'unknown' ? 'none' : mention.match
    const key = `${mention.kind}:${mention.name.toLowerCase()}:${match}`
    if (seen.has(key)) continue
    seen.add(key)
    mentions.push(mention)
  }
  return mentions
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * The step above an indented continuation line, joined with it: a new step
 * whose text grows, whose evidence range extends to the line, and whose
 * mentions are read again from the joined wording. Null when the line is not
 * a continuation, and the given step is never changed.
 */
export function extendStep(
  document: FlowDocument,
  step: FlowStep | undefined,
  line: NumberedLine,
  vocabulary: MentionVocabulary,
): FlowStep | null {
  if (step === undefined || !/^\s+\S/.test(line.text)) return null
  const text = `${step.text} ${plainText(line.text)}`
  return {
    ...step,
    text,
    evidence: pointer(document.repository, document.path, step.evidence.startLine, line.number),
    mentions: resolveMentions(`${text} ${line.text}`, vocabulary),
  }
}

/** A quoted name with whitespace collapsed and closing punctuation dropped. */
function normalizeName(value: string): string {
  return value
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.,;:!?]+$/, '')
}

/** Whether a quoted phrase reads like the name of a thing rather than copy or code. */
function looksLikeName(name: string): boolean {
  if (name.length < 2 || name.length > 80) return false
  if (!/\p{L}/u.test(name)) return false
  if (!/^[A-Z0-9]/.test(name)) return false
  if (name.split(/\s+/).length > 8) return false
  if (/[\\/{}()=<>&|$@]/.test(name)) return false
  if (/\.\w{1,5}$/.test(name)) return false
  return true
}
