import { appendFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  cleanupTempDirs,
  copyGoldenExport,
  d1,
  goldenExport,
  PIN,
  tempDir,
} from '../../testing/decisions-fixture.ts'
import { extractDecisions } from './index.ts'

afterEach(cleanupTempDirs)

describe('decisions log parsing', () => {
  it('records an issue for each missing document instead of throwing', async () => {
    const result = await extractDecisions({
      sourceName: 'agent-desk',
      targetName: 'nexuus-bot',
      exportDir: tempDir(),
      commit: PIN,
    })

    expect(result.issues).toEqual([
      { path: 'docs/engagement/decisions.md', message: 'Decisions log not found in the export' },
      {
        path: 'docs/engagement/face-port-exceptions.md',
        message: 'Exception table not found in the export',
      },
    ])
    expect(result.nodes).toEqual([])
    expect(result.edges).toEqual([])
  })

  it('turns a decisions log row into a Decision node with its citation', async () => {
    const result = await extractDecisions({
      sourceName: 'agent-desk',
      targetName: 'nexuus-bot',
      exportDir: goldenExport(),
      commit: PIN,
    })

    expect(result.nodes).toContainEqual(d1)
  })

  it('links a decision to the document that records it', async () => {
    const result = await extractDecisions({
      sourceName: 'agent-desk',
      targetName: 'nexuus-bot',
      exportDir: goldenExport(),
      commit: PIN,
    })

    expect(result.edges).toContainEqual({
      id: 'documented_in|shared:Decision/D1|nexuus-bot:Doc/docs/engagement/decisions.md',
      source: 'shared:Decision/D1',
      target: 'nexuus-bot:Doc/docs/engagement/decisions.md',
      relation: 'documented_in',
      props: { citation: 'docs/engagement/decisions.md:5' },
      provenance: 'parsed',
    })
  })

  it('records a malformed decisions row as an issue and keeps the other rows', async () => {
    const exportDir = copyGoldenExport()
    appendFileSync(
      join(exportDir, 'docs/engagement/decisions.md'),
      '| D3 | 2026-12-08 | only three cells |\n',
    )

    const result = await extractDecisions({
      sourceName: 'agent-desk',
      targetName: 'nexuus-bot',
      exportDir,
      commit: PIN,
    })

    expect(result.issues).toContainEqual({
      path: 'docs/engagement/decisions.md',
      line: 9,
      message: 'Decision row has 3 cells; expected 4',
    })
    expect(result.nodes).toContainEqual(d1)
  })

  it('keeps parsing the decisions log when the exception table is missing', async () => {
    const exportDir = copyGoldenExport()
    rmSync(join(exportDir, 'docs/engagement/face-port-exceptions.md'))

    const result = await extractDecisions({
      sourceName: 'agent-desk',
      targetName: 'nexuus-bot',
      exportDir,
      commit: PIN,
    })

    expect(result.issues).toContainEqual({
      path: 'docs/engagement/face-port-exceptions.md',
      message: 'Exception table not found in the export',
    })
    expect(result.nodes).toContainEqual(d1)
  })

  it('does not read a ticket number out of a hex colour', async () => {
    const result = await extractDecisions({
      sourceName: 'agent-desk',
      targetName: 'nexuus-bot',
      exportDir: goldenExport(),
      commit: PIN,
    })

    const d99 = result.nodes.find((node) => node.id === 'shared:Decision/D99')
    expect(d99?.props.tickets).toEqual([195])
  })

  it('parses a decisions row whose cells contain escaped pipes', async () => {
    const result = await extractDecisions({
      sourceName: 'agent-desk',
      targetName: 'nexuus-bot',
      exportDir: goldenExport(),
      commit: PIN,
    })

    expect(result.nodes).toContainEqual({
      id: 'shared:Decision/D70',
      repo: 'shared',
      kind: 'Decision',
      label: 'D70',
      file: 'docs/engagement/decisions.md',
      line: 7,
      props: {
        source: 'decisions_log',
        decisionId: 'D70',
        date: '2026-12-08',
        decision:
          "**One canonical ask contract** (commit `888bc6b`). Resolved disagreements: `requestId` (not `correlationId`), `name` (not `displayName`), and #42's invented `type: 'sources' | 'action' | 'complete'` removed.",
        why: "spec-reconciler; advisor's cross-PR drift warning.",
        tickets: [42],
        commits: ['888bc6b'],
        pinnedCommit: PIN,
      },
      provenance: 'parsed',
      extractor: 'decisions',
    })
  })

  it('records a decision id that cannot form a node id as an issue', async () => {
    const exportDir = copyGoldenExport()
    appendFileSync(
      join(exportDir, 'docs/engagement/decisions.md'),
      '| D 3 | 2026-12-08 | spaced id | why |\n',
    )

    const result = await extractDecisions({
      sourceName: 'agent-desk',
      targetName: 'nexuus-bot',
      exportDir,
      commit: PIN,
    })

    expect(result.issues).toContainEqual({
      path: 'docs/engagement/decisions.md',
      line: 9,
      message: 'Decision id is not addressable: D 3',
    })
    expect(result.nodes.some((node) => node.label === 'D 3')).toBe(false)
  })

  it('records a decisions row without an id as an issue', async () => {
    const exportDir = copyGoldenExport()
    appendFileSync(
      join(exportDir, 'docs/engagement/decisions.md'),
      '|  | 2026-12-08 | no id | why |\n',
    )

    const result = await extractDecisions({
      sourceName: 'agent-desk',
      targetName: 'nexuus-bot',
      exportDir,
      commit: PIN,
    })

    expect(result.issues).toContainEqual({
      path: 'docs/engagement/decisions.md',
      line: 9,
      message: 'Decision row has no id',
    })
    expect(result.nodes.some((node) => node.id === 'shared:Decision/')).toBe(false)
  })
})
