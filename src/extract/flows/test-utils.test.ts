import { describe, expect, it } from 'vitest'
import { fixtureFromText } from './test-utils.ts'

const header = (fields: readonly string[]): string =>
  ['---', ...fields, '---', 'body', ''].join('\n')

const good = [
  'repository: agent-desk',
  'path: MVP.md',
  'commit: bfec47a5e2f591df7410e96da3d77a971a03a2ed',
  'lines: 16-25',
]

describe('fixtureFromText', () => {
  it('reads a complete header and keeps the body exact', () => {
    const fixture = fixtureFromText(header(good), 'fallback.md')

    expect(fixture).toEqual({
      repository: 'agent-desk',
      path: 'MVP.md',
      commit: 'bfec47a5e2f591df7410e96da3d77a971a03a2ed',
      lines: '16-25',
      text: 'body\n',
      firstLine: 16,
    })
  })

  it('throws when the header is missing, like a malformed one', () => {
    expect(() => fixtureFromText('no header\n', 'fallback.md')).toThrow(
      'Fixture fallback.md has no header',
    )
  })

  it('throws when the repository is missing instead of assuming agent-desk', () => {
    const fields = good.filter((field) => !field.startsWith('repository:'))
    expect(() => fixtureFromText(header(fields), 'fallback.md')).toThrow(
      'Fixture fallback.md has a malformed header: repository is missing',
    )
  })

  it('throws when the repository is not one of the two port repositories', () => {
    const fields = good.map((field) =>
      field.startsWith('repository:') ? 'repository: shared' : field,
    )
    expect(() => fixtureFromText(header(fields), 'fallback.md')).toThrow(
      'Fixture fallback.md has a malformed header: repository shared is not a port repository',
    )
  })

  it('throws when the path is missing', () => {
    const fields = good.filter((field) => !field.startsWith('path:'))
    expect(() => fixtureFromText(header(fields), 'fallback.md')).toThrow(
      'Fixture fallback.md has a malformed header: path is missing',
    )
  })

  it('throws when the commit is not a commit id', () => {
    const fields = good.map((field) => (field.startsWith('commit:') ? 'commit: later' : field))
    expect(() => fixtureFromText(header(fields), 'fallback.md')).toThrow(
      'Fixture fallback.md has a malformed header: commit later is not a commit id',
    )
  })

  it('throws when the line range is not a range', () => {
    const fields = good.map((field) => (field.startsWith('lines:') ? 'lines: the top' : field))
    expect(() => fixtureFromText(header(fields), 'fallback.md')).toThrow(
      'Fixture fallback.md has a malformed header: lines the top is not a line range',
    )
  })
})
