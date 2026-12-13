import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  cleanupTempDirs,
  copyGoldenExport,
  exportsOf,
  goldenExport,
  PIN,
} from '../../testing/decisions-fixture.ts'
import { extractDecisions } from './index.ts'

afterEach(cleanupTempDirs)

describe('exception table parsing', () => {
  it('turns an exception-table row into a Decision node naming its source', async () => {
    const result = await extractDecisions({
      sourceName: 'agent-desk',
      targetName: 'nexuus-bot',
      exportDir: goldenExport(),
      commit: PIN,
    })

    expect(result.nodes).toContainEqual({
      id: 'shared:Decision/EX-1',
      repo: 'shared',
      kind: 'Decision',
      label: 'EX-1',
      file: 'docs/engagement/face-port-exceptions.md',
      line: 5,
      props: {
        source: 'exception_table',
        row: 1,
        item: '`sheet.tsx` + `sheet.css`',
        where: '`frontend/src/face/sheet.*`',
        decision: 'not carried',
        reason: 'dev-only review harness',
        pinnedCommit: PIN,
      },
      provenance: 'parsed',
      extractor: 'decisions',
    })
  })

  it('links an exception decision to the exception table', async () => {
    const result = await extractDecisions({
      sourceName: 'agent-desk',
      targetName: 'nexuus-bot',
      exportDir: goldenExport(),
      commit: PIN,
    })

    expect(result.edges).toContainEqual({
      id: 'documented_in|shared:Decision/EX-1|nexuus-bot:Doc/docs/engagement/face-port-exceptions.md',
      source: 'shared:Decision/EX-1',
      target: 'nexuus-bot:Doc/docs/engagement/face-port-exceptions.md',
      relation: 'documented_in',
      props: { citation: 'docs/engagement/face-port-exceptions.md:5' },
      provenance: 'parsed',
    })
  })

  it('links the source files an exception names to its Decision', async () => {
    const result = await extractDecisions({
      sourceName: 'agent-desk',
      targetName: 'nexuus-bot',
      exportDir: goldenExport(),
      exports: exportsOf(),
      commit: PIN,
    })

    expect(result.edges.filter((edge) => edge.target === 'shared:Decision/EX-1')).toEqual([
      {
        id: 'decided_by|agent-desk:File/frontend/src/face/sheet.css|shared:Decision/EX-1',
        source: 'agent-desk:File/frontend/src/face/sheet.css',
        target: 'shared:Decision/EX-1',
        relation: 'decided_by',
        props: {
          citation: 'docs/engagement/face-port-exceptions.md:5',
          token: 'frontend/src/face/sheet.*',
        },
        provenance: 'parsed',
      },
      {
        id: 'decided_by|agent-desk:File/frontend/src/face/sheet.tsx|shared:Decision/EX-1',
        source: 'agent-desk:File/frontend/src/face/sheet.tsx',
        target: 'shared:Decision/EX-1',
        relation: 'decided_by',
        props: {
          citation: 'docs/engagement/face-port-exceptions.md:5',
          token: 'frontend/src/face/sheet.*',
        },
        provenance: 'parsed',
      },
    ])
  })

  it('records a malformed exception row as an issue and keeps the other rows', async () => {
    const exportDir = copyGoldenExport()
    appendFileSync(
      join(exportDir, 'docs/engagement/face-port-exceptions.md'),
      '| Broken | only two |\n',
    )

    const result = await extractDecisions({
      sourceName: 'agent-desk',
      targetName: 'nexuus-bot',
      exportDir,
      commit: PIN,
    })

    expect(result.issues).toContainEqual({
      path: 'docs/engagement/face-port-exceptions.md',
      line: 10,
      message: 'Exception row has 2 cells; expected 4',
    })
    expect(result.nodes.some((node) => node.id === 'shared:Decision/EX-1')).toBe(true)
  })

  it('narrows a directory exception to the file its item names', async () => {
    const result = await extractDecisions({
      sourceName: 'agent-desk',
      targetName: 'nexuus-bot',
      exportDir: goldenExport(),
      exports: exportsOf(),
      commit: PIN,
    })

    expect(result.edges.filter((edge) => edge.target === 'shared:Decision/EX-3')).toEqual([
      {
        id: 'decided_by|agent-desk:File/frontend/src/test/face-pass.test.tsx|shared:Decision/EX-3',
        source: 'agent-desk:File/frontend/src/test/face-pass.test.tsx',
        target: 'shared:Decision/EX-3',
        relation: 'decided_by',
        props: {
          citation: 'docs/engagement/face-port-exceptions.md:7',
          token: 'frontend/src/test',
        },
        provenance: 'parsed',
      },
    ])
  })

  it('expands brace alternatives in an exception location', async () => {
    const result = await extractDecisions({
      sourceName: 'agent-desk',
      targetName: 'nexuus-bot',
      exportDir: goldenExport(),
      exports: exportsOf(),
      commit: PIN,
    })

    expect(
      result.edges.filter((edge) => edge.target === 'shared:Decision/EX-4').map((edge) => edge.id),
    ).toEqual([
      'decided_by|agent-desk:File/frontend/src/components/Button.tsx|shared:Decision/EX-4',
      'decided_by|agent-desk:File/frontend/src/components/useBusy.ts|shared:Decision/EX-4',
    ])
  })

  it('records an exception location that resolves to nothing as an issue', async () => {
    const result = await extractDecisions({
      sourceName: 'agent-desk',
      targetName: 'nexuus-bot',
      exportDir: goldenExport(),
      exports: exportsOf(),
      commit: PIN,
    })

    expect(result.issues).toContainEqual({
      path: 'docs/engagement/face-port-exceptions.md',
      line: 9,
      message: 'Exception location BrowserWindow is not in either export',
    })
    expect(result.summary.unresolvedExceptionItems).toBe(1)
  })

  it('keeps a multi-part line suffix from an exception location in the edge', async () => {
    const exportDir = copyGoldenExport()
    appendFileSync(
      join(exportDir, 'docs/engagement/face-port-exceptions.md'),
      '| Doc anchor | `docs/adr/0001.md:12:5` | kept | the anchor matters |\n',
    )

    const result = await extractDecisions({
      sourceName: 'agent-desk',
      targetName: 'nexuus-bot',
      exportDir,
      exports: exportsOf(),
      commit: PIN,
    })

    expect(result.edges.filter((edge) => edge.target === 'shared:Decision/EX-6')).toEqual([
      {
        id: 'decided_by|agent-desk:File/docs/adr/0001.md|shared:Decision/EX-6',
        source: 'agent-desk:File/docs/adr/0001.md',
        target: 'shared:Decision/EX-6',
        relation: 'decided_by',
        props: {
          citation: 'docs/engagement/face-port-exceptions.md:10',
          token: 'docs/adr/0001.md',
          lines: '12:5',
        },
        provenance: 'parsed',
      },
    ])
  })

  it('records an exception item file that is not in its location as an issue', async () => {
    const exportDir = copyGoldenExport()
    appendFileSync(
      join(exportDir, 'docs/engagement/face-port-exceptions.md'),
      '| `gone.test.ts` | `frontend/src/test/` | not carried | gone |\n',
    )

    const result = await extractDecisions({
      sourceName: 'agent-desk',
      targetName: 'nexuus-bot',
      exportDir,
      exports: exportsOf(),
      commit: PIN,
    })

    expect(result.issues).toContainEqual({
      path: 'docs/engagement/face-port-exceptions.md',
      line: 10,
      message: 'Exception item gone.test.ts is not in frontend/src/test',
    })
    expect(result.edges.filter((edge) => edge.target === 'shared:Decision/EX-6')).toEqual([])
  })
})
