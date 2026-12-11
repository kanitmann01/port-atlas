import type { RepositoryName } from '../../shared/repos.ts'
import type { EvidencePointer, Mention } from './shapes.ts'

/** One line of a document, with its 1-based line number. */
export interface NumberedLine {
  number: number
  text: string
}

/** A document split into numbered lines; CRLF and LF both become lines. */
export function numberedLines(text: string): NumberedLine[] {
  return text.split(/\r?\n/).map((line, index) => ({ number: index + 1, text: line }))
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
 * word boundaries, longest first so `Sales card` hides `Sales`. A name written
 * in double quotes that matches no vocabulary name is reported as `unknown`
 * when it looks like a UI name: it starts with a capital or a digit, has at
 * most eight words and is not code, a path or a sentence fragment.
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
      matches.push({ at: found.index, mention: { kind, name } })
    }
    rest = rest.replace(pattern, (found) => ' '.repeat(found.length))
  }
  for (const found of text.matchAll(/"([^"\n]+)"/g)) {
    const name = found[1] ?? ''
    if (matches.some((match) => match.mention.name.toLowerCase() === name.toLowerCase())) continue
    if (!looksLikeName(name)) continue
    matches.push({ at: found.index, mention: { kind: 'unknown', name: name.trim() } })
  }
  matches.sort((left, right) => left.at - right.at)
  const seen = new Set<string>()
  const mentions: Mention[] = []
  for (const { mention } of matches) {
    const key = `${mention.kind}:${mention.name.toLowerCase()}`
    if (seen.has(key)) continue
    seen.add(key)
    mentions.push(mention)
  }
  return mentions
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Whether a quoted phrase reads like the name of a thing rather than copy or code. */
function looksLikeName(value: string): boolean {
  const name = value.trim().replace(/[.,;:!?]+$/, '')
  if (name.length < 2 || name.length > 80) return false
  if (!/\p{L}/u.test(name)) return false
  if (!/^[A-Z0-9]/.test(name)) return false
  if (name.split(/\s+/).length > 8) return false
  if (/[\\/{}()=<>&|$@]/.test(name)) return false
  if (/\.\w{1,5}$/.test(name)) return false
  return true
}
