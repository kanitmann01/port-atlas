import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { RepositoryName } from '../../shared/repos.ts'
import type { FlowDocument } from './common.ts'

/** A fixture cut from a real document, with the header that records its origin. */
export interface Fixture extends FlowDocument {
  commit: string
  /** The document line range as the header states it, for example `16-25`. */
  lines: string
}

const FIXTURES = join(import.meta.dirname, '..', '..', '..', 'test', 'fixtures', 'flows')

/**
 * Read one fixture from `test/fixtures/flows`. The fixture's front matter
 * (repository, path, commit, lines) is stripped from the text and returned;
 * `firstLine` is the first line of the quoted range, so parsers cite real
 * document lines.
 */
export function loadFixture(relative: string): Fixture {
  const raw = readFileSync(join(FIXTURES, relative), 'utf8')
  const header = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(raw)
  if (header === null) throw new Error(`Fixture ${relative} has no header`)
  const meta = new Map<string, string>()
  for (const line of (header[1] ?? '').split(/\r?\n/)) {
    const at = line.indexOf(':')
    if (at > 0) meta.set(line.slice(0, at).trim(), line.slice(at + 1).trim())
  }
  const lines = meta.get('lines') ?? '1'
  return {
    repository: (meta.get('repository') ?? 'agent-desk') as RepositoryName,
    path: meta.get('path') ?? relative,
    commit: meta.get('commit') ?? '',
    lines,
    text: raw.slice(header[0].length),
    firstLine: Number.parseInt(lines, 10) || 1,
  }
}
