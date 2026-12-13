import { afterEach, describe, expect, it } from 'vitest'
import { run } from './index.ts'
import { screenKey } from './navigation.ts'
import { cleanupDirs, tempExport, writeFile } from './test-utils.ts'

afterEach(cleanupDirs)

describe('the navigation manifest', () => {
  it('emits one Screen per navigation entry with its href and label', async () => {
    const exportDir = tempExport()
    const navigation = [
      '[',
      '  {"href": "/", "label": "Dashboard", "icon": "M0"},',
      '  {"href": "/inbox", "label": "Inbox", "icon": "M1"}',
      ']',
      '',
    ].join('\n')
    writeFile(exportDir, 'src/app/server/static/navigation.json', navigation)

    const result = await run({ sourceName: 'agent-desk', exportDir, commit: 'abc1234' })

    expect(result.nodes).toEqual([
      {
        id: 'agent-desk:Screen/inbox',
        repo: 'agent-desk',
        kind: 'Screen',
        label: 'Inbox',
        file: 'src/app/server/static/navigation.json',
        line: 3,
        props: { href: '/inbox', label: 'Inbox' },
        provenance: 'parsed',
        extractor: 'agent-desk-registry',
      },
      {
        id: 'agent-desk:Screen/root',
        repo: 'agent-desk',
        kind: 'Screen',
        label: 'Dashboard',
        file: 'src/app/server/static/navigation.json',
        line: 2,
        props: { href: '/', label: 'Dashboard' },
        provenance: 'parsed',
        extractor: 'agent-desk-registry',
      },
    ])
    expect(result.summary.screens).toBe(2)
  })

  it('reads an entry line from the manifest text whatever its spacing', async () => {
    const exportDir = tempExport()
    writeFile(
      exportDir,
      'src/app/server/static/navigation.json',
      ['[', '  { "href" : "/inbox", "label": "Inbox" }', ']', ''].join('\n'),
    )

    const result = await run({ sourceName: 'agent-desk', exportDir, commit: 'abc1234' })

    expect(result.nodes.map((n) => [n.id, n.line])).toEqual([['agent-desk:Screen/inbox', 2]])
  })

  it('gives a whitespace-only href the root key instead of an empty one', () => {
    expect(screenKey(' ')).toBe('root')
    expect(screenKey('/inbox list/')).toBe('inbox-list')
  })
})
