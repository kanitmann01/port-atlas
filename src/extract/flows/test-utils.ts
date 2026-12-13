import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isRepositoryToken, type RepositoryName } from '../../shared/repos.ts'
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
  return fixtureFromText(readFileSync(join(FIXTURES, relative), 'utf8'), relative)
}

/**
 * One fixture from its raw text. Every header field is required and checked:
 * a fixture with a missing or malformed header throws rather than guessing a
 * repository or a line, because a wrong header would make a test assert on
 * invented evidence.
 */
export function fixtureFromText(raw: string, name: string): Fixture {
  const header = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(raw)
  if (header === null) throw new Error(`Fixture ${name} has no header`)
  const meta = new Map<string, string>()
  for (const line of (header[1] ?? '').split(/\r?\n/)) {
    const at = line.indexOf(':')
    if (at > 0) meta.set(line.slice(0, at).trim(), line.slice(at + 1).trim())
  }
  const repository = meta.get('repository')
  if (repository === undefined) fail(name, 'repository is missing')
  if (!isRepositoryToken(repository) || repository === 'shared' || repository === 'item') {
    fail(name, `repository ${repository} is not a port repository`)
  }
  const path = meta.get('path')
  if (path === undefined || path === '') fail(name, 'path is missing')
  const commit = meta.get('commit')
  if (commit === undefined || !/^[0-9a-f]{7,40}$/.test(commit)) {
    fail(name, `commit ${commit ?? '(missing)'} is not a commit id`)
  }
  const lines = meta.get('lines')
  if (lines === undefined || !/^\d+(?:-\d+)?$/.test(lines)) {
    fail(name, `lines ${lines ?? '(missing)'} is not a line range`)
  }
  return {
    repository: repository as RepositoryName,
    path,
    commit,
    lines,
    text: raw.slice(header[0].length),
    firstLine: Number.parseInt(lines, 10),
  }
}

function fail(name: string, problem: string): never {
  throw new Error(`Fixture ${name} has a malformed header: ${problem}`)
}
