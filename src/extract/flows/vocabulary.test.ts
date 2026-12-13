import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { loadFixture } from './test-utils.ts'
import { mentionVocabulary, nodeIdFor, readVocabulary } from './vocabulary.ts'

const tempDirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-flows-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function writeExport(files: Record<string, string>): string {
  const root = tempDir()
  for (const [name, content] of Object.entries(files)) {
    const path = join(root, ...name.split('/'))
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content)
  }
  return root
}

// The navigation fixture is two entries of a JSON array; the brackets make it
// a whole document and the last entry's comma is dropped. The entries
// themselves are quoted exactly.
const navigation = loadFixture('vocabulary/navigation.json').text.trimEnd().replace(/,$/, '')
const routes = loadFixture('vocabulary/routes.py').text

function vocabularyExport(): string {
  return writeExport({
    'src/nexuusbot/server/static/navigation.json': `[\n${navigation}\n]\n`,
    'src/nexuusbot/server/routes.py': routes,
  })
}

describe('readVocabulary', () => {
  it('reads screen labels with the ids the registry adapter gives their nodes', () => {
    expect(readVocabulary(vocabularyExport(), 'agent-desk').screens).toEqual([
      { name: 'Dashboard', id: 'agent-desk:Screen/root' },
      { name: 'Inbox', id: 'agent-desk:Screen/inbox' },
    ])
  })

  it('reads route handlers as action names with their node ids', () => {
    expect(readVocabulary(vocabularyExport(), 'agent-desk').actions).toEqual([
      { name: '_send_health', id: 'agent-desk:Action/_send_health' },
      { name: '_send_index_or_dashboard', id: 'agent-desk:Action/_send_index_or_dashboard' },
      { name: '_send_sales_status', id: 'agent-desk:Action/_send_sales_status' },
    ])
  })

  it('keeps the first node when a name appears twice', () => {
    const dir = writeExport({
      'navigation.json': JSON.stringify([
        { href: '/inbox', label: 'Inbox' },
        { href: '/inbox/again', label: 'Inbox' },
      ]),
    })
    expect(readVocabulary(dir, 'agent-desk').screens).toEqual([
      { name: 'Inbox', id: 'agent-desk:Screen/inbox' },
    ])
  })

  it('skips a navigation manifest it cannot read instead of throwing', () => {
    const dir = writeExport({ 'navigation.json': '{not json', 'other/navigation.json': '{}' })
    expect(readVocabulary(dir, 'agent-desk')).toEqual({ screens: [], actions: [] })
  })

  it('reads an export with no registries as an empty vocabulary', () => {
    expect(readVocabulary(writeExport({ 'README.md': '# nothing\n' }), 'agent-desk')).toEqual({
      screens: [],
      actions: [],
    })
  })
})

describe('mentionVocabulary', () => {
  it('reduces the named nodes to the names the mention rule matches', () => {
    expect(
      mentionVocabulary({
        screens: [{ name: 'Inbox', id: 'agent-desk:Screen/inbox' }],
        actions: [{ name: '_send_health', id: 'agent-desk:Action/_send_health' }],
      }),
    ).toEqual({ screens: ['Inbox'], actions: ['_send_health'] })
  })
})

describe('nodeIdFor', () => {
  const vocabulary = {
    screens: [{ name: 'Inbox', id: 'agent-desk:Screen/inbox' }],
    actions: [{ name: 'Retest', id: 'agent-desk:Action/retest' }],
  }

  it('links an exact case screen or action to its node', () => {
    expect(nodeIdFor(vocabulary, { kind: 'screen', name: 'Inbox', match: 'exact' })).toBe(
      'agent-desk:Screen/inbox',
    )
    expect(nodeIdFor(vocabulary, { kind: 'action', name: 'Retest', match: 'exact' })).toBe(
      'agent-desk:Action/retest',
    )
  })

  it('never links a case variant or an unknown name', () => {
    expect(nodeIdFor(vocabulary, { kind: 'screen', name: 'Inbox', match: 'case' })).toBeNull()
    expect(nodeIdFor(vocabulary, { kind: 'unknown', name: 'Inbox' })).toBeNull()
  })

  it('never links a name the vocabulary does not hold', () => {
    expect(nodeIdFor(vocabulary, { kind: 'screen', name: 'Mail', match: 'exact' })).toBeNull()
  })
})
