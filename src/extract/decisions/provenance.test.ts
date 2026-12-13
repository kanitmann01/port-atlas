import { describe, expect, it } from 'vitest'
import { exportsOf, goldenExport, PIN } from '../../testing/decisions-fixture.ts'
import { extractDecisions } from './index.ts'

describe('provenance comments', () => {
  it('turns a provenance comment into a references edge to the cited file', async () => {
    const result = await extractDecisions({
      sourceName: 'agent-desk',
      targetName: 'nexuus-bot',
      exportDir: goldenExport(),
      exports: exportsOf(),
      commit: PIN,
    })

    expect(result.edges).toContainEqual({
      id: 'references|nexuus-bot:File/src/main/plugins/render.ts|agent-desk:File/src/nexuusbot/plugins/render.py',
      source: 'nexuus-bot:File/src/main/plugins/render.ts',
      target: 'agent-desk:File/src/nexuusbot/plugins/render.py',
      relation: 'references',
      props: {
        citation: 'src/main/plugins/render.ts:3',
        token: 'nexuusbot/plugins/render.py',
      },
      provenance: 'parsed',
    })
  })

  it('records a citation whose target is missing as an issue and emits no edge for it', async () => {
    const result = await extractDecisions({
      sourceName: 'agent-desk',
      targetName: 'nexuus-bot',
      exportDir: goldenExport(),
      exports: exportsOf(),
      commit: PIN,
    })

    expect(result.issues).toContainEqual({
      path: 'src/main/mail/mail-core.ts',
      line: 1,
      message: 'Citation target not found in the source export: nexuusbot/mail/gone.py',
    })
    expect(
      result.edges.filter((edge) => edge.source === 'nexuus-bot:File/src/main/mail/mail-core.ts'),
    ).toEqual([])
    expect(result.summary.unresolvedCitations).toBe(1)
  })

  it('records an ambiguous citation as an issue instead of guessing a target', async () => {
    const result = await extractDecisions({
      sourceName: 'agent-desk',
      targetName: 'nexuus-bot',
      exportDir: goldenExport(),
      exports: exportsOf(),
      commit: PIN,
    })

    expect(result.issues).toContainEqual({
      path: 'src/shared/settings.ts',
      line: 1,
      message: 'Citation target is ambiguous in the source export: settings.py (2 matches)',
    })
    expect(
      result.edges.some((edge) => edge.source === 'nexuus-bot:File/src/shared/settings.ts'),
    ).toBe(false)
  })

  it('resolves a cited package to every file under its directory', async () => {
    const result = await extractDecisions({
      sourceName: 'agent-desk',
      targetName: 'nexuus-bot',
      exportDir: goldenExport(),
      exports: exportsOf(),
      commit: PIN,
    })

    expect(
      result.edges.filter((edge) => edge.source === 'nexuus-bot:File/src/main/plugins/trust.ts'),
    ).toEqual([
      {
        id: 'references|nexuus-bot:File/src/main/plugins/trust.ts|agent-desk:File/src/nexuusbot/trust/__init__.py',
        source: 'nexuus-bot:File/src/main/plugins/trust.ts',
        target: 'agent-desk:File/src/nexuusbot/trust/__init__.py',
        relation: 'references',
        props: { citation: 'src/main/plugins/trust.ts:3', token: 'nexuusbot/trust' },
        provenance: 'parsed',
      },
      {
        id: 'references|nexuus-bot:File/src/main/plugins/trust.ts|agent-desk:File/src/nexuusbot/trust/verify.py',
        source: 'nexuus-bot:File/src/main/plugins/trust.ts',
        target: 'agent-desk:File/src/nexuusbot/trust/verify.py',
        relation: 'references',
        props: { citation: 'src/main/plugins/trust.ts:3', token: 'nexuusbot/trust' },
        provenance: 'parsed',
      },
    ])
  })

  it('records a citation as unchecked when no source export is given', async () => {
    const result = await extractDecisions({
      sourceName: 'agent-desk',
      targetName: 'nexuus-bot',
      exportDir: goldenExport(),
      commit: PIN,
    })

    expect(result.issues).toContainEqual({
      path: 'src/main/plugins/render.ts',
      line: 3,
      message: 'Cannot check citation target without a source export: nexuusbot/plugins/render.py',
    })
    expect(result.edges.some((edge) => edge.relation === 'references')).toBe(false)
  })

  it('does not read a provenance citation out of a string literal', async () => {
    const result = await extractDecisions({
      sourceName: 'agent-desk',
      targetName: 'nexuus-bot',
      exportDir: goldenExport(),
      exports: exportsOf(),
      commit: PIN,
    })

    expect(
      result.edges.filter((edge) => edge.source === 'nexuus-bot:File/src/main/brief/brief.ts'),
    ).toEqual([])
  })

  it('reads no Markdown document, so a fenced example there is never a citation', async () => {
    const result = await extractDecisions({
      sourceName: 'agent-desk',
      targetName: 'nexuus-bot',
      exportDir: goldenExport(),
      exports: exportsOf(),
      commit: PIN,
    })

    expect(result.edges.filter((edge) => edge.source === 'nexuus-bot:File/docs/note.md')).toEqual(
      [],
    )
  })

  it('does not cite a fenced example inside a doc comment', async () => {
    const result = await extractDecisions({
      sourceName: 'agent-desk',
      targetName: 'nexuus-bot',
      exportDir: goldenExport(),
      exports: exportsOf(),
      commit: PIN,
    })

    expect(
      result.edges.filter(
        (edge) =>
          edge.source === 'nexuus-bot:File/src/main/plugins/fenced.ts' &&
          edge.target === 'agent-desk:File/src/nexuusbot/plugins/sources.py',
      ),
    ).toEqual([])
  })

  it('still cites a real comment outside a fence in the same file', async () => {
    const result = await extractDecisions({
      sourceName: 'agent-desk',
      targetName: 'nexuus-bot',
      exportDir: goldenExport(),
      exports: exportsOf(),
      commit: PIN,
    })

    expect(result.edges).toContainEqual({
      id: 'references|nexuus-bot:File/src/main/plugins/fenced.ts|agent-desk:File/src/nexuusbot/plugins/render.py',
      source: 'nexuus-bot:File/src/main/plugins/fenced.ts',
      target: 'agent-desk:File/src/nexuusbot/plugins/render.py',
      relation: 'references',
      props: { citation: 'src/main/plugins/fenced.ts:9', token: 'nexuusbot/plugins/render.py' },
      provenance: 'parsed',
    })
  })

  it('emits one edge when a comment cites the same file twice', async () => {
    const result = await extractDecisions({
      sourceName: 'agent-desk',
      targetName: 'nexuus-bot',
      exportDir: goldenExport(),
      exports: exportsOf(),
      commit: PIN,
    })

    expect(
      result.edges.filter(
        (edge) => edge.source === 'nexuus-bot:File/src/main/plugins/render-twice.ts',
      ),
    ).toEqual([
      {
        id: 'references|nexuus-bot:File/src/main/plugins/render-twice.ts|agent-desk:File/src/nexuusbot/plugins/render.py',
        source: 'nexuus-bot:File/src/main/plugins/render-twice.ts',
        target: 'agent-desk:File/src/nexuusbot/plugins/render.py',
        relation: 'references',
        props: {
          citation: 'src/main/plugins/render-twice.ts:1',
          token: 'nexuusbot/plugins/render.py',
        },
        provenance: 'parsed',
      },
    ])
  })

  it('emits no edge for a ported comment that names no path', async () => {
    const result = await extractDecisions({
      sourceName: 'agent-desk',
      targetName: 'nexuus-bot',
      exportDir: goldenExport(),
      exports: exportsOf(),
      commit: PIN,
    })

    expect(
      result.edges.filter((edge) => edge.source === 'nexuus-bot:File/src/main/plugins/legacy.ts'),
    ).toEqual([])
  })

  it('does not pair backticks across lines or accept tokens with whitespace', async () => {
    const result = await extractDecisions({
      sourceName: 'agent-desk',
      targetName: 'nexuus-bot',
      exportDir: goldenExport(),
      exports: exportsOf(),
      commit: PIN,
    })

    expect(
      result.edges.filter(
        (edge) => edge.source === 'nexuus-bot:File/src/main/plugins/odd-backticks.ts',
      ),
    ).toEqual([
      {
        id: 'references|nexuus-bot:File/src/main/plugins/odd-backticks.ts|agent-desk:File/src/nexuusbot/plugins/render.py',
        source: 'nexuus-bot:File/src/main/plugins/odd-backticks.ts',
        target: 'agent-desk:File/src/nexuusbot/plugins/render.py',
        relation: 'references',
        props: {
          citation: 'src/main/plugins/odd-backticks.ts:2',
          token: 'nexuusbot/plugins/render.py',
        },
        provenance: 'parsed',
      },
    ])
    expect(
      result.issues.filter((issue) => issue.path === 'src/main/plugins/odd-backticks.ts'),
    ).toEqual([])
  })

  it('counts summary edges from the deduplicated output', async () => {
    const result = await extractDecisions({
      sourceName: 'agent-desk',
      targetName: 'nexuus-bot',
      exportDir: goldenExport(),
      exports: exportsOf(),
      commit: PIN,
    })

    // render-twice cites render.py twice, so it contributes one edge, not two.
    expect(result.summary.provenanceEdges).toBe(8)
  })

  it('does not treat "exported from" as a port provenance comment', async () => {
    const result = await extractDecisions({
      sourceName: 'agent-desk',
      targetName: 'nexuus-bot',
      exportDir: goldenExport(),
      exports: exportsOf(),
      commit: PIN,
    })

    expect(
      result.edges.filter((edge) => edge.source === 'nexuus-bot:File/src/main/plugins/exported.ts'),
    ).toEqual([])
  })

  it('accepts a path-like provenance citation without backticks', async () => {
    const result = await extractDecisions({
      sourceName: 'agent-desk',
      targetName: 'nexuus-bot',
      exportDir: goldenExport(),
      exports: exportsOf(),
      commit: PIN,
    })

    expect(
      result.edges.filter(
        (edge) => edge.source === 'nexuus-bot:File/src/renderer/src/face/face.test.ts',
      ),
    ).toEqual([
      {
        id: 'references|nexuus-bot:File/src/renderer/src/face/face.test.ts|agent-desk:File/frontend/src/test/face.test.ts',
        source: 'nexuus-bot:File/src/renderer/src/face/face.test.ts',
        target: 'agent-desk:File/frontend/src/test/face.test.ts',
        relation: 'references',
        props: {
          citation: 'src/renderer/src/face/face.test.ts:1',
          token: 'frontend/src/test/face.test.ts',
        },
        provenance: 'parsed',
      },
    ])
  })

  it('records a ported comment that cites no path as an issue', async () => {
    const result = await extractDecisions({
      sourceName: 'agent-desk',
      targetName: 'nexuus-bot',
      exportDir: goldenExport(),
      exports: exportsOf(),
      commit: PIN,
    })

    expect(result.issues).toContainEqual({
      path: 'src/main/calendar/calendar-store.ts',
      line: 1,
      message: 'Provenance comment cites no path',
    })
    expect(result.summary.proseOnlyComments).toBe(2)
  })

  it('does not report a bare prose word as a citation', async () => {
    const result = await extractDecisions({
      sourceName: 'agent-desk',
      targetName: 'nexuus-bot',
      exportDir: goldenExport(),
      exports: exportsOf(),
      commit: PIN,
    })

    expect(
      result.issues.filter((issue) => issue.path === 'src/main/calendar/calendar-store.ts'),
    ).toEqual([
      {
        path: 'src/main/calendar/calendar-store.ts',
        line: 1,
        message: 'Provenance comment cites no path',
      },
    ])
  })

  it('records a file path that cannot form a node id as an issue', async () => {
    const result = await extractDecisions({
      sourceName: 'agent-desk',
      targetName: 'nexuus-bot',
      exportDir: goldenExport(),
      exports: exportsOf(),
      commit: PIN,
    })

    expect(result.issues).toContainEqual({
      path: 'src/main/plugins/bad name.ts',
      line: 1,
      message: 'File path cannot form a node id: src/main/plugins/bad name.ts',
    })
    expect(
      result.edges.filter((edge) => edge.source === 'nexuus-bot:File/src/main/plugins/bad name.ts'),
    ).toEqual([])
  })

  it('matches a citation written with backslashes', async () => {
    const result = await extractDecisions({
      sourceName: 'agent-desk',
      targetName: 'nexuus-bot',
      exportDir: goldenExport(),
      exports: exportsOf(),
      commit: PIN,
    })

    expect(
      result.edges.filter(
        (edge) => edge.source === 'nexuus-bot:File/src/main/plugins/backslash.ts',
      ),
    ).toEqual([
      {
        id: 'references|nexuus-bot:File/src/main/plugins/backslash.ts|agent-desk:File/src/nexuusbot/plugins/render.py',
        source: 'nexuus-bot:File/src/main/plugins/backslash.ts',
        target: 'agent-desk:File/src/nexuusbot/plugins/render.py',
        relation: 'references',
        props: {
          citation: 'src/main/plugins/backslash.ts:1',
          token: 'nexuusbot\\plugins\\render.py',
        },
        provenance: 'parsed',
      },
    ])
  })
})
