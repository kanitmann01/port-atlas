import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { GraphStore } from '../core/graph/store.ts'
import type { Edge, Node, PortItem } from '../shared/contracts.ts'
import { nodeIdSchema } from '../shared/ids.ts'
import { type BundlePayload, buildBundle } from './bundle.ts'
import {
  buildMappingProposal,
  type MappingAnswer,
  type MappingConformanceEntry,
  mappingAnswerSchema,
  mappingConformanceSignature,
} from './mapping.ts'
import {
  MAX_CHARS_PER_FILE,
  MAX_FILES_PER_SLICE,
  MAX_NODE_INDEX_ENTRIES,
  MAX_SLICE_CHARS,
  planMappingSlices,
  planOntologySlices,
  selectOnly,
  sliceChars,
  TARGET_EVIDENCE_UNAVAILABLE_REASON,
} from './planning.ts'

function node(id: string, kind: string, file?: string, line?: number): Node {
  return {
    id,
    repo: 'agent-desk',
    kind,
    label: id.split('/').at(-1) ?? id,
    ...(file === undefined ? {} : { file }),
    ...(line === undefined ? {} : { line }),
    props: {},
    provenance: 'parsed',
    extractor: 'test',
  }
}

function nodeIn(repo: string, id: string, kind: string, file?: string, line?: number): Node {
  return {
    id,
    repo,
    kind,
    label: id.split('/').at(-1) ?? id,
    ...(file === undefined ? {} : { file }),
    ...(line === undefined ? {} : { line }),
    props: {},
    provenance: 'parsed',
    extractor: 'test',
  }
}

function contains(source: string, target: string): Edge {
  return {
    id: `${source}|contains|${target}`,
    source,
    target,
    relation: 'contains',
    props: {},
    provenance: 'parsed',
  }
}

/** A store whose current build holds exactly these nodes and edges. */
function storeWith(nodes: Node[], edges: Edge[] = []): GraphStore {
  const store = new GraphStore(':memory:')
  const build = store.createBuild({
    builtAt: '2026-12-11T10:00:00.000Z',
    substrate: 'graphify',
    repos: {
      'agent-desk': {
        commit: 'a'.repeat(40),
        exportedAt: '2026-12-11T10:00:00.000Z',
        outcome: 'built',
      },
    },
  })
  store.writeGraph(build.id, nodes, edges)
  store.setCurrentBuild(build.id)
  return store
}

/** An export tree holding each given file. */
function exportWith(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-export-'))
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), text)
  }
  return dir
}

describe('ontology slice planning', () => {
  it('gathers a Screen slice from its contains edges, resolving File and Module nodes by path', () => {
    const store = storeWith(
      [
        node('agent-desk:Screen/main', 'Screen', 'navigation.json', 1),
        node('agent-desk:File/frontend/src/main/App.tsx', 'File', 'frontend/src/main/App.tsx'),
        node('agent-desk:Module/frontend_src_main_util', 'Module', 'frontend/src/main/util.ts'),
      ],
      [
        contains('agent-desk:Screen/main', 'agent-desk:File/frontend/src/main/App.tsx'),
        contains('agent-desk:Screen/main', 'agent-desk:Module/frontend_src_main_util'),
      ],
    )
    const exportDir = exportWith({
      'navigation.json': '{"href":"/main"}\n',
      'frontend/src/main/App.tsx': 'export const App = 1\n',
      'frontend/src/main/util.ts': 'export const util = 2\n',
    })
    const slices = planOntologySlices({
      store,
      task: 'ontology',
      sourceRepository: 'agent-desk',
      sourceExportDir: exportDir,
    })
    expect(slices[0]?.files.map((file) => file.path)).toEqual([
      'navigation.json',
      'frontend/src/main/App.tsx',
      'frontend/src/main/util.ts',
    ])
    expect(slices[0]?.report.missingPaths).toEqual([])
    store.close()
  })

  it('leaves the root screen out: it is the shell, and every file it reaches belongs to a sub-screen', () => {
    const store = storeWith(
      [
        node('agent-desk:Screen/root', 'Screen', 'navigation.json', 1),
        node('agent-desk:Screen/inbox', 'Screen', 'navigation.json', 3),
        node(
          'agent-desk:File/frontend/src/inbox/Inbox.tsx',
          'File',
          'frontend/src/inbox/Inbox.tsx',
        ),
      ],
      [
        contains('agent-desk:Screen/root', 'agent-desk:File/frontend/src/inbox/Inbox.tsx'),
        contains('agent-desk:Screen/inbox', 'agent-desk:File/frontend/src/inbox/Inbox.tsx'),
      ],
    )
    const slices = planOntologySlices({
      store,
      task: 'ontology',
      sourceRepository: 'agent-desk',
      sourceExportDir: exportWith({ 'navigation.json': '{}\n' }),
    })
    expect(slices.map((slice) => slice.key)).toEqual(['ontology:agent-desk:Screen/inbox'])
    store.close()
  })

  it('falls back to module areas when the only screen is the root', () => {
    const store = storeWith([node('agent-desk:Screen/root', 'Screen', 'navigation.json', 1)])
    const slices = planOntologySlices({
      store,
      task: 'ontology',
      sourceRepository: 'agent-desk',
      sourceExportDir: exportWith({ 'navigation.json': '{}\n' }),
    })
    expect(slices.map((slice) => slice.key)).toEqual(['ontology:agent-desk:Area/(root)'])
    store.close()
  })

  it('counts a contains target that resolves to neither a File nor a Module node', () => {
    const store = storeWith(
      [
        node('agent-desk:Screen/main', 'Screen', 'navigation.json', 1),
        node('agent-desk:Symbol/orphan', 'Symbol'),
      ],
      [contains('agent-desk:Screen/main', 'agent-desk:Symbol/orphan')],
    )
    const slices = planOntologySlices({
      store,
      task: 'ontology',
      sourceRepository: 'agent-desk',
      sourceExportDir: exportWith({ 'navigation.json': '{}\n' }),
    })
    expect(slices[0]?.report.missingPaths).toEqual(['agent-desk:Symbol/orphan'])
    store.close()
  })

  it('takes one slice per Screen node in the source repository when the graph has them', () => {
    const store = storeWith([
      node('agent-desk:Screen/main', 'Screen', 'agent_desk/gui/main.py'),
      node('agent-desk:Screen/settings', 'Screen', 'agent_desk/gui/settings.py'),
      node('agent-desk:File/agent_desk/gui/main.py', 'File', 'agent_desk/gui/main.py'),
    ])
    const exportDir = exportWith({ 'agent_desk/gui/main.py': 'class Main: pass\n' })
    const slices = planOntologySlices({
      store,
      task: 'ontology',
      sourceRepository: 'agent-desk',
      sourceExportDir: exportDir,
    })
    expect(slices.map((slice) => slice.key)).toEqual([
      'ontology:agent-desk:Screen/main',
      'ontology:agent-desk:Screen/settings',
    ])
    expect(slices[0]?.files).toEqual([
      { path: 'agent_desk/gui/main.py', text: 'class Main: pass\n' },
    ])
    expect(slices[1]?.files).toEqual([])
    store.close()
  })

  it('falls back to one slice per module area, deterministically', () => {
    const store = storeWith([
      node('agent-desk:File/agent_desk/gui/main.py', 'File', 'agent_desk/gui/main.py'),
      node('agent-desk:File/agent_desk/gui/panel.py', 'File', 'agent_desk/gui/panel.py'),
      node('agent-desk:File/agent_desk/core/engine.py', 'File', 'agent_desk/core/engine.py'),
      node('agent-desk:File/setup.py', 'File', 'setup.py'),
    ])
    const slices = planOntologySlices({
      store,
      task: 'ontology',
      sourceRepository: 'agent-desk',
      sourceExportDir: exportWith({}),
    })
    expect(slices.map((slice) => slice.key)).toEqual([
      'ontology:agent-desk:Area/(root)',
      'ontology:agent-desk:Area/agent_desk/core',
      'ontology:agent-desk:Area/agent_desk/gui',
    ])
    expect(slices[2]?.nodeIds).toEqual([
      'agent-desk:File/agent_desk/gui/main.py',
      'agent-desk:File/agent_desk/gui/panel.py',
    ])
    store.close()
  })
})

describe('slice excerpts and reports', () => {
  it('sends a cited big file as a citation window plus the ranges around it, without overlap', () => {
    const text = Array.from({ length: 800 }, (_, index) => `line ${index + 1}`).join('\n')
    const store = storeWith([node('agent-desk:Screen/main', 'Screen', 'navigation.json', 400)])
    const slices = planOntologySlices({
      store,
      task: 'ontology',
      sourceRepository: 'agent-desk',
      sourceExportDir: exportWith({ 'navigation.json': text }),
    })
    const files = slices[0]?.files ?? []
    expect(files.length).toBeGreaterThan(1)
    expect(files.every((file) => file.path === 'navigation.json')).toBe(true)
    expect(files.every((file) => file.text.length <= MAX_CHARS_PER_FILE)).toBe(true)
    // The citation window goes first, centred on the cited line.
    expect(files[0]?.text).toContain('line 400')
    expect(files[0]?.text.length).toBe(MAX_CHARS_PER_FILE)
    expect(files[0]?.text.startsWith('line 1\n')).toBe(false)
    // The remaining windows cover the rest of the file exactly once: the file
    // start and end are both sent, and the sent total is the file length.
    const joined = files.map((file) => file.text).join('')
    expect(joined).toContain('line 1\n')
    expect(joined).toContain('line 800')
    expect(sliceChars(slices[0] ?? { files: [] })).toBe(text.length)
    expect(slices[0]?.report).toMatchObject({
      filesIncluded: 1,
      filesCut: 0,
      charsIncluded: text.length,
      charsCut: 0,
      charsWindowCut: 0,
      truncated: false,
    })
    expect(slices[0]?.report.pastEndCitations).toEqual([])
    store.close()
  })

  it('sends an uncited big file as sequential windows covering the whole file', () => {
    const text = `${'a'.repeat(4000)}${'b'.repeat(4000)}${'c'.repeat(1000)}`
    const store = storeWith([node('agent-desk:Screen/main', 'Screen', 'big.ts')])
    const slices = planOntologySlices({
      store,
      task: 'ontology',
      sourceRepository: 'agent-desk',
      sourceExportDir: exportWith({ 'big.ts': text }),
    })
    expect(slices[0]?.files).toEqual([
      { path: 'big.ts', text: 'a'.repeat(4000) },
      { path: 'big.ts', text: 'b'.repeat(4000) },
      { path: 'big.ts', text: 'c'.repeat(1000) },
    ])
    expect(slices[0]?.report).toMatchObject({
      filesIncluded: 1,
      filesCut: 0,
      charsIncluded: 9000,
      charsCut: 0,
      charsWindowCut: 0,
      truncated: false,
    })
    store.close()
  })

  it('cuts the file crossing the slice cap and counts every unsent character', () => {
    const store = storeWith([node('agent-desk:Screen/main', 'Screen', 'big.ts')])
    const slices = planOntologySlices({
      store,
      task: 'ontology',
      sourceRepository: 'agent-desk',
      sourceExportDir: exportWith({ 'big.ts': 'x'.repeat(45_000) }),
    })
    expect(sliceChars(slices[0] ?? { files: [] })).toBe(MAX_SLICE_CHARS)
    expect(slices[0]?.files.every((file) => file.text.length <= MAX_CHARS_PER_FILE)).toBe(true)
    expect(slices[0]?.report).toMatchObject({
      filesIncluded: 0,
      filesCut: 1,
      charsIncluded: MAX_SLICE_CHARS,
      charsCut: 15_000,
      charsWindowCut: 0,
      truncated: true,
    })
    store.close()
  })

  it('reports a citation past the last line and clamps the excerpt to the end', () => {
    const text = Array.from({ length: 800 }, (_, index) => `line ${index + 1}`).join('\n')
    const store = storeWith([node('agent-desk:Screen/main', 'Screen', 'navigation.json', 9000)])
    const slices = planOntologySlices({
      store,
      task: 'ontology',
      sourceRepository: 'agent-desk',
      sourceExportDir: exportWith({ 'navigation.json': text }),
    })
    expect(slices[0]?.report.pastEndCitations).toEqual(['navigation.json'])
    expect(slices[0]?.files[0]?.text.endsWith('line 800')).toBe(true)
    expect(slices[0]?.files.length).toBeGreaterThan(1)
    expect(sliceChars(slices[0] ?? { files: [] })).toBe(text.length)
    store.close()
  })

  it('reports files and characters included and cut at the slice bound', () => {
    const paths = Array.from({ length: 8 }, (_, index) => `f${index}.ts`)
    const store = storeWith(
      [
        node('agent-desk:Screen/main', 'Screen'),
        ...paths.map((path) => node(`agent-desk:File/${path}`, 'File', path)),
      ],
      paths.map((path) => contains('agent-desk:Screen/main', `agent-desk:File/${path}`)),
    )
    const slices = planOntologySlices({
      store,
      task: 'ontology',
      sourceRepository: 'agent-desk',
      sourceExportDir: exportWith(
        Object.fromEntries(paths.map((path) => [path, 'x'.repeat(4000)])),
      ),
    })
    const report = slices[0]?.report
    expect(report?.filesIncluded).toBe(7)
    expect(report?.filesCut).toBe(1)
    expect(report?.charsIncluded).toBe(30_000)
    expect(report?.charsCut).toBe(2_000)
    expect(report?.charsWindowCut).toBe(0)
    expect(report?.truncated).toBe(true)
    store.close()
  })

  it('sends a big file in several windows and counts only the slice-bound cut', () => {
    const paths = Array.from({ length: 7 }, (_, index) => `f${index}.ts`)
    const store = storeWith(
      [
        node('agent-desk:Screen/main', 'Screen'),
        node('agent-desk:File/big.ts', 'File', 'big.ts'),
        ...paths.map((path) => node(`agent-desk:File/${path}`, 'File', path)),
      ],
      [
        contains('agent-desk:Screen/main', 'agent-desk:File/big.ts'),
        ...paths.map((path) => contains('agent-desk:Screen/main', `agent-desk:File/${path}`)),
      ],
    )
    const slices = planOntologySlices({
      store,
      task: 'ontology',
      sourceRepository: 'agent-desk',
      sourceExportDir: exportWith({
        'big.ts': 'x'.repeat(5_000),
        ...Object.fromEntries(paths.map((path) => [path, 'x'.repeat(4_000)])),
      }),
    })
    const bigWindows = (slices[0]?.files ?? []).filter((file) => file.path === 'big.ts')
    expect(bigWindows.map((file) => file.text.length)).toEqual([4000, 1000])
    const report = slices[0]?.report
    expect(report?.filesIncluded).toBe(7)
    expect(report?.filesCut).toBe(1)
    expect(report?.charsIncluded).toBe(MAX_SLICE_CHARS)
    expect(report?.charsCut).toBe(3_000)
    expect(report?.charsWindowCut).toBe(0)
    expect(report?.truncated).toBe(true)
    store.close()
  })

  it('counts distinct files, not windows, against the per-slice file bound', () => {
    const small = Array.from({ length: MAX_FILES_PER_SLICE - 1 }, (_, index) => `f${index}.ts`)
    const paths = ['big.ts', ...small, 'zz.ts']
    const store = storeWith(
      [
        node('agent-desk:Screen/main', 'Screen'),
        ...paths.map((path) => node(`agent-desk:File/${path}`, 'File', path)),
      ],
      paths.map((path) => contains('agent-desk:Screen/main', `agent-desk:File/${path}`)),
    )
    const slices = planOntologySlices({
      store,
      task: 'ontology',
      sourceRepository: 'agent-desk',
      sourceExportDir: exportWith({
        'big.ts': 'x'.repeat(8000),
        ...Object.fromEntries(paths.slice(1).map((path) => [path, 'y'.repeat(10)])),
      }),
    })
    // 41 window entries (2 for big.ts) but only 40 distinct files sent.
    expect(slices[0]?.files).toHaveLength(MAX_FILES_PER_SLICE + 1)
    expect(new Set(slices[0]?.files.map((file) => file.path)).size).toBe(MAX_FILES_PER_SLICE)
    expect(slices[0]?.report).toMatchObject({
      filesIncluded: MAX_FILES_PER_SLICE,
      filesCut: 1,
      charsIncluded: 8000 + (MAX_FILES_PER_SLICE - 1) * 10,
      charsCut: 10,
      charsWindowCut: 0,
      truncated: true,
    })
    store.close()
  })

  it('collapses slices whose bundles are identical, keeping the other keys as aliases', () => {
    const store = storeWith(
      [
        node('agent-desk:Screen/a', 'Screen'),
        node('agent-desk:Screen/b', 'Screen'),
        node('agent-desk:File/x.ts', 'File', 'x.ts'),
      ],
      [
        contains('agent-desk:Screen/a', 'agent-desk:File/x.ts'),
        contains('agent-desk:Screen/b', 'agent-desk:File/x.ts'),
      ],
    )
    const slices = planOntologySlices({
      store,
      task: 'ontology',
      sourceRepository: 'agent-desk',
      sourceExportDir: exportWith({ 'x.ts': 'export const x = 1\n' }),
    })
    expect(slices.map((slice) => slice.key)).toEqual(['ontology:agent-desk:Screen/a'])
    expect(slices[0]?.aliases).toEqual(['ontology:agent-desk:Screen/b'])
    expect(slices[0]?.nodeIds).toEqual(['agent-desk:Screen/a', 'agent-desk:Screen/b'])
    store.close()
  })

  it('keeps an aliased bundle truncated and merges its cut candidates once each', () => {
    const shared = Array.from({ length: MAX_FILES_PER_SLICE }, (_, index) => `f${index}.ts`)
    const extraA = 'zz-a.ts'
    const extraB = 'zz-b.ts'
    const screens: Array<[string, string[]]> = [
      ['a', []],
      ['b', [extraA]],
      ['c', [extraB]],
      ['d', [extraA]],
      ['e', [extraB]],
    ]
    const store = storeWith(
      [
        ...screens.map(([name]) => node(`agent-desk:Screen/${name}`, 'Screen')),
        ...shared.map((path) => node(`agent-desk:File/${path}`, 'File', path)),
        node(`agent-desk:File/${extraA}`, 'File', extraA),
        node(`agent-desk:File/${extraB}`, 'File', extraB),
      ],
      screens.flatMap(([name, extras]) =>
        [...shared, ...extras].map((path) =>
          contains(`agent-desk:Screen/${name}`, `agent-desk:File/${path}`),
        ),
      ),
    )
    const slices = planOntologySlices({
      store,
      task: 'ontology',
      sourceRepository: 'agent-desk',
      sourceExportDir: exportWith(
        Object.fromEntries([...shared, extraA, extraB].map((path) => [path, 'x'.repeat(10)])),
      ),
    })
    expect(slices.map((slice) => slice.key)).toEqual(['ontology:agent-desk:Screen/a'])
    expect(slices[0]?.aliases).toEqual(
      screens.slice(1).map(([name]) => `ontology:agent-desk:Screen/${name}`),
    )
    const report = slices[0]?.report
    expect(report?.filesIncluded).toBe(MAX_FILES_PER_SLICE)
    expect(report?.filesCut).toBe(2)
    expect(report?.charsIncluded).toBe(MAX_FILES_PER_SLICE * 10)
    expect(report?.charsCut).toBe(20)
    expect(report?.truncated).toBe(true)
    store.close()
  })

  it('keeps multi-window cut counts exact across collapsed identical bundles', () => {
    const store = storeWith(
      [
        node('agent-desk:Screen/a', 'Screen'),
        node('agent-desk:Screen/b', 'Screen'),
        node('agent-desk:Screen/c', 'Screen'),
        node('agent-desk:File/big.ts', 'File', 'big.ts'),
        node('agent-desk:File/zz-c.ts', 'File', 'zz-c.ts'),
      ],
      [
        contains('agent-desk:Screen/a', 'agent-desk:File/big.ts'),
        contains('agent-desk:Screen/b', 'agent-desk:File/big.ts'),
        contains('agent-desk:Screen/c', 'agent-desk:File/big.ts'),
        contains('agent-desk:Screen/c', 'agent-desk:File/zz-c.ts'),
      ],
    )
    const slices = planOntologySlices({
      store,
      task: 'ontology',
      sourceRepository: 'agent-desk',
      sourceExportDir: exportWith({ 'big.ts': 'x'.repeat(35_000), 'zz-c.ts': 'y'.repeat(10) }),
    })
    expect(slices.map((slice) => slice.key)).toEqual(['ontology:agent-desk:Screen/a'])
    expect(slices[0]?.aliases).toEqual([
      'ontology:agent-desk:Screen/b',
      'ontology:agent-desk:Screen/c',
    ])
    expect(slices[0]?.nodeIds).toEqual([
      'agent-desk:Screen/a',
      'agent-desk:Screen/b',
      'agent-desk:Screen/c',
    ])
    // big.ts crosses the cap once (5,000 unsent), and c alone wanted zz-c.ts
    // (10 unsent): each candidate counts once, however many aliases wanted it.
    expect(slices[0]?.report).toMatchObject({
      filesIncluded: 0,
      filesCut: 2,
      charsIncluded: MAX_SLICE_CHARS,
      charsCut: 5010,
      charsWindowCut: 0,
      truncated: true,
    })
    expect(sliceChars(slices[0] ?? { files: [] })).toBe(MAX_SLICE_CHARS)
    store.close()
  })
})

describe('slice node index (ticket #143)', () => {
  function miningFixture() {
    const store = storeWith(
      [
        node('agent-desk:Screen/main', 'Screen', 'navigation.json', 1),
        node('agent-desk:File/b.ts', 'File', 'b.ts'),
        node('agent-desk:File/a.ts', 'File', 'a.ts'),
        node('agent-desk:Symbol/late', 'Symbol', 'a.ts', 20),
        node('agent-desk:Symbol/early', 'Symbol', 'a.ts', 3),
        node('agent-desk:Module/bmod', 'Module', 'b.ts', 1),
        node('agent-desk:Symbol/elsewhere', 'Symbol', 'c.ts', 1),
        node('agent-desk:File/c.ts', 'File', 'c.ts'),
      ],
      [
        contains('agent-desk:Screen/main', 'agent-desk:File/a.ts'),
        contains('agent-desk:Screen/main', 'agent-desk:File/b.ts'),
      ],
    )
    const exportDir = exportWith({
      'navigation.json': '{}\n',
      'a.ts': 'export const a = 1\n',
      'b.ts': 'export const b = 2\n',
      'c.ts': 'export const c = 3\n',
    })
    return { store, exportDir }
  }

  it('lists real File then Symbol/Module ids for a mining slice files', () => {
    const { store, exportDir } = miningFixture()
    const slices = planOntologySlices({
      store,
      task: 'mining',
      sourceRepository: 'agent-desk',
      sourceExportDir: exportDir,
    })
    const index = slices[0]?.nodeIndex
    expect(index).toEqual({
      ids: [
        'agent-desk:File/a.ts',
        'agent-desk:File/b.ts',
        'agent-desk:Symbol/early',
        'agent-desk:Symbol/late',
        'agent-desk:Module/bmod',
      ],
      omitted: 0,
    })
    for (const id of index?.ids ?? []) {
      expect(nodeIdSchema.safeParse(id).success).toBe(true)
    }
    store.close()
  })

  it('leaves the index off ontology slices, so their bundles stay unchanged', () => {
    const { store, exportDir } = miningFixture()
    const slices = planOntologySlices({
      store,
      task: 'ontology',
      sourceRepository: 'agent-desk',
      sourceExportDir: exportDir,
    })
    expect(slices[0]?.nodeIndex).toBeUndefined()
    store.close()
  })

  it('caps the index, keeps files first, and states the omitted count', () => {
    const symbols = Array.from({ length: MAX_NODE_INDEX_ENTRIES + 5 }, (_, index) =>
      node(`agent-desk:Symbol/sym${index + 1}`, 'Symbol', 'a.ts', index + 1),
    )
    const store = storeWith(
      [
        node('agent-desk:Screen/main', 'Screen'),
        node('agent-desk:File/a.ts', 'File', 'a.ts'),
        ...symbols,
      ],
      [contains('agent-desk:Screen/main', 'agent-desk:File/a.ts')],
    )
    const slices = planOntologySlices({
      store,
      task: 'mining',
      sourceRepository: 'agent-desk',
      sourceExportDir: exportWith({ 'a.ts': 'export const a = 1\n' }),
    })
    const index = slices[0]?.nodeIndex
    expect(index?.ids).toHaveLength(MAX_NODE_INDEX_ENTRIES)
    expect(index?.ids[0]).toBe('agent-desk:File/a.ts')
    expect(index?.ids.at(-1)).toBe('agent-desk:Symbol/sym199')
    expect(index?.ids).not.toContain('agent-desk:Symbol/sym205')
    expect(index?.omitted).toBe(6)
    store.close()
  })

  it('counts index characters in sliceChars but keeps the report excerpt-only', () => {
    const { store, exportDir } = miningFixture()
    const slices = planOntologySlices({
      store,
      task: 'mining',
      sourceRepository: 'agent-desk',
      sourceExportDir: exportDir,
    })
    const slice = slices[0]
    const excerptChars = (slice?.files ?? []).reduce((sum, file) => sum + file.text.length, 0)
    expect(slice?.report.charsIncluded).toBe(excerptChars)
    expect(sliceChars(slice ?? { files: [] })).toBe(
      excerptChars + (slice?.nodeIndex?.ids.join('\n').length ?? 0),
    )
    store.close()
  })

  it('indexes both sides of a mapping slice from the current build', () => {
    const store = storeWith([
      node('agent-desk:Screen/main', 'Screen', 'src/ask.py', 1),
      node('agent-desk:File/src/ask.py', 'File', 'src/ask.py'),
      node('agent-desk:Symbol/Ask', 'Symbol', 'src/ask.py', 2),
      nodeIn('nexuus-bot', 'nexuus-bot:File/src/ask.ts', 'File', 'src/ask.ts'),
      nodeIn('nexuus-bot', 'nexuus-bot:Symbol/Ask', 'Symbol', 'src/ask.ts', 4),
      nodeIn('nexuus-bot', 'nexuus-bot:Symbol/other', 'Symbol', 'src/other.ts', 1),
    ])
    const item: PortItem = {
      schemaVersion: 1,
      id: 'F-001',
      title: 'Ask panel',
      area: 'ask',
      parity: 'partial',
      sourceNodeIds: ['agent-desk:File/src/ask.py'],
      links: [{ targetId: 'nexuus-bot:File/src/ask.ts', parity: 'partial', provenance: 'parsed' }],
      tickets: [],
    }
    const slices = planMappingSlices({
      store,
      sourceRepository: 'agent-desk',
      targetRepository: 'nexuus-bot',
      sourceExportDir: exportWith({ 'src/ask.py': 'class Ask:\n    pass\n' }),
      targetExportDir: exportWith({ 'src/ask.ts': 'export class Ask {}\n' }),
      items: [item],
    })
    expect(slices[0]?.nodeIndex).toEqual({
      ids: ['agent-desk:File/src/ask.py', 'agent-desk:Symbol/Ask'],
      omitted: 0,
    })
    expect(slices[0]?.targetNodeIndex).toEqual({
      ids: ['nexuus-bot:File/src/ask.ts', 'nexuus-bot:Symbol/Ask'],
      omitted: 0,
    })
    store.close()
  })
})

describe('automatic candidate linking in mapping slices (ticket #148)', () => {
  function portsTo(source: string, target: string, tier: string, confidence?: number): Edge {
    return {
      id: `${source}|ports_to|${target}`,
      source,
      target,
      relation: 'ports_to',
      props: { tier },
      provenance: 'parsed',
      ...(confidence === undefined ? {} : { confidence }),
    }
  }

  function withProps(base: Node, props: Node['props']): Node {
    return { ...base, props }
  }

  function linkedFixture() {
    const sourceCapability = withProps(node('agent-desk:Capability/ask', 'Capability'), {
      tier: 'tier0',
      counterpart: 'nexuus-bot:Capability/ask',
    })
    const sourcePoint = withProps(node('agent-desk:DataPoint/text', 'DataPoint', 'src/ask.py', 3), {
      tier: 'tier3',
      counterpart: 'nexuus-bot:DataPoint/text',
    })
    const targetCapability = withProps(
      nodeIn('nexuus-bot', 'nexuus-bot:Capability/ask', 'Capability'),
      {
        tier: 'tier0',
        counterpart: 'agent-desk:Capability/ask',
      },
    )
    const targetPoint = withProps(
      nodeIn('nexuus-bot', 'nexuus-bot:DataPoint/text', 'DataPoint', 'src/ask.ts', 5),
      { tier: 'tier3', counterpart: 'agent-desk:DataPoint/text' },
    )
    const store = storeWith(
      [
        sourceCapability,
        sourcePoint,
        node('agent-desk:File/src/ask.py', 'File', 'src/ask.py'),
        targetCapability,
        targetPoint,
        nodeIn('nexuus-bot', 'nexuus-bot:File/src/ask.ts', 'File', 'src/ask.ts'),
        nodeIn('nexuus-bot', 'nexuus-bot:File/src/other.ts', 'File', 'src/other.ts'),
      ],
      [
        portsTo(sourceCapability.id, targetCapability.id, 'tier0'),
        portsTo(sourcePoint.id, targetPoint.id, 'tier3', 0.9),
      ],
    )
    return { store, sourceCapability, sourcePoint, targetPoint }
  }

  function linkedItem(fields: Partial<PortItem>): PortItem {
    return {
      schemaVersion: 1,
      id: 'F-001',
      title: 'Ask text',
      area: 'ask',
      parity: 'none',
      sourceNodeIds: [],
      links: [],
      tickets: [],
      ...fields,
    }
  }

  it('gives an item with empty links its target slice files from counterpart facts', () => {
    const { store, sourceCapability, sourcePoint } = linkedFixture()
    const item = linkedItem({
      sourceNodeIds: [sourceCapability.id, sourcePoint.id, 'agent-desk:File/src/ask.py'],
    })
    const slices = planMappingSlices({
      store,
      sourceRepository: 'agent-desk',
      targetRepository: 'nexuus-bot',
      sourceExportDir: exportWith({ 'src/ask.py': 'text = ask()\n' }),
      targetExportDir: exportWith({
        'src/ask.ts': 'export const text = ask()\n',
        'src/other.ts': 'export const other = 1\n',
      }),
      items: [item],
    })
    expect(slices[0]?.targetFiles?.map((file) => file.path)).toEqual(['src/ask.ts'])
    expect(slices[0]?.nodeIds).toContain('nexuus-bot:DataPoint/text')
    const candidates = slices[0]?.autoLinkedCandidates ?? []
    expect(candidates).toHaveLength(2)
    const point = candidates.find((candidate) => candidate.sourceNodeId === sourcePoint.id)
    expect(point?.targetId).toBe('nexuus-bot:DataPoint/text')
    expect(point?.via).toEqual(['counterpart', 'ports_to'])
    expect(point?.tier).toBe('tier3')
    expect(point?.confidence).toBe(0.9)
    expect(point?.ambiguous).toBe(false)
    // Planning persists nothing: the item still carries no links.
    expect(item.links).toEqual([])
    expect(slices[0]?.tierAvailability?.source).toEqual(['tier0', 'tier3'])
    expect(slices[0]?.tierAvailability?.source).not.toContain('tier1')
    store.close()
  })

  it('still honours persisted links and does not re-report them as candidates', () => {
    const { store, sourcePoint } = linkedFixture()
    const item = linkedItem({
      sourceNodeIds: [sourcePoint.id],
      links: [
        { targetId: 'nexuus-bot:File/src/other.ts', parity: 'partial', provenance: 'parsed' },
      ],
    })
    const slices = planMappingSlices({
      store,
      sourceRepository: 'agent-desk',
      targetRepository: 'nexuus-bot',
      sourceExportDir: exportWith({ 'src/ask.py': 'text = ask()\n' }),
      targetExportDir: exportWith({
        'src/other.ts': 'export const other = 1\n',
        'src/ask.ts': 'export const text = ask()\n',
      }),
      items: [item],
    })
    expect(slices[0]?.targetFiles?.map((file) => file.path).sort()).toEqual([
      'src/ask.ts',
      'src/other.ts',
    ])
    expect(slices[0]?.autoLinkedCandidates?.map((candidate) => candidate.targetId)).toEqual([
      'nexuus-bot:DataPoint/text',
    ])
    store.close()
  })

  it('reports ambiguous candidates as unconfirmed instead of picking a winner', () => {
    const sourcePoint = node('agent-desk:DataPoint/text', 'DataPoint', 'src/ask.py', 3)
    const store = storeWith(
      [
        sourcePoint,
        nodeIn('nexuus-bot', 'nexuus-bot:DataPoint/textA', 'DataPoint', 'src/a.ts', 1),
        nodeIn('nexuus-bot', 'nexuus-bot:DataPoint/textB', 'DataPoint', 'src/b.ts', 2),
      ],
      [
        portsTo(sourcePoint.id, 'nexuus-bot:DataPoint/textA', 'tier3'),
        portsTo(sourcePoint.id, 'nexuus-bot:DataPoint/textB', 'tier3'),
      ],
    )
    const item = linkedItem({ sourceNodeIds: [sourcePoint.id] })
    const slices = planMappingSlices({
      store,
      sourceRepository: 'agent-desk',
      targetRepository: 'nexuus-bot',
      sourceExportDir: exportWith({ 'src/ask.py': 'text = ask()\n' }),
      targetExportDir: exportWith({ 'src/a.ts': 'a\n', 'src/b.ts': 'b\n' }),
      items: [item],
    })
    const candidates = slices[0]?.autoLinkedCandidates ?? []
    expect(candidates).toHaveLength(2)
    expect(candidates.every((candidate) => candidate.ambiguous)).toBe(true)
    expect(candidates[0]?.ambiguousReason).toContain('several targets')
    expect(slices[0]?.targetFiles?.map((file) => file.path).sort()).toEqual([
      'src/a.ts',
      'src/b.ts',
    ])
    expect(item.links).toEqual([])
    store.close()
  })

  it('reports tier0 and tier1 unavailable on a library-shaped source with no screens', () => {
    const store = storeWith([
      node('agent-desk:File/src/lib.py', 'File', 'src/lib.py'),
      node('agent-desk:Symbol/run', 'Symbol', 'src/lib.py', 2),
      node('agent-desk:DataPoint/value', 'DataPoint', 'src/lib.py', 3),
      nodeIn('nexuus-bot', 'nexuus-bot:File/src/lib.ts', 'File', 'src/lib.ts'),
    ])
    const item = linkedItem({
      sourceNodeIds: ['agent-desk:File/src/lib.py'],
      links: [{ targetId: 'nexuus-bot:File/src/lib.ts', parity: 'none', provenance: 'parsed' }],
    })
    const slices = planMappingSlices({
      store,
      sourceRepository: 'agent-desk',
      targetRepository: 'nexuus-bot',
      sourceExportDir: exportWith({ 'src/lib.py': 'def run():\n    pass\n' }),
      targetExportDir: exportWith({ 'src/lib.ts': 'export const run = 1\n' }),
      items: [item],
    })
    expect(slices[0]?.tierAvailability?.source).toEqual(['tier2', 'tier3'])
    expect(slices[0]?.tierAvailability?.target).toEqual([])
    store.close()
  })

  it('suppresses a derived candidate whose target is already persisted (ticket #148 review)', () => {
    const { store, sourcePoint } = linkedFixture()
    const item = linkedItem({
      sourceNodeIds: [sourcePoint.id],
      links: [
        {
          targetId: 'nexuus-bot:DataPoint/text',
          parity: 'none',
          provenance: 'parsed',
          confidence: 1,
        },
      ],
    })
    const slices = planMappingSlices({
      store,
      sourceRepository: 'agent-desk',
      targetRepository: 'nexuus-bot',
      sourceExportDir: exportWith({ 'src/ask.py': 'text = ask()\n' }),
      targetExportDir: exportWith({ 'src/ask.ts': 'export const text = ask()\n' }),
      items: [item],
    })
    expect(slices[0]?.autoLinkedCandidates).toEqual([])
    expect(slices[0]?.targetFiles?.map((file) => file.path)).toEqual(['src/ask.ts'])
    store.close()
  })

  it('orders targets persisted, unambiguous, ambiguous and reports cut targets (ticket #148 review minor 19)', () => {
    const sourcePoint = node('agent-desk:DataPoint/text', 'DataPoint', 'src/ask.py', 3)
    const store = storeWith(
      [
        sourcePoint,
        nodeIn('nexuus-bot', 'nexuus-bot:File/src/persisted.ts', 'File', 'src/persisted.ts'),
        nodeIn('nexuus-bot', 'nexuus-bot:DataPoint/textA', 'DataPoint', 'src/a.ts', 1),
        nodeIn('nexuus-bot', 'nexuus-bot:DataPoint/textB', 'DataPoint', 'src/b.ts', 2),
      ],
      [
        portsTo(sourcePoint.id, 'nexuus-bot:DataPoint/textA', 'tier3', 1),
        portsTo(sourcePoint.id, 'nexuus-bot:DataPoint/textB', 'tier3', 1),
      ],
    )
    const item = linkedItem({
      sourceNodeIds: [sourcePoint.id],
      links: [
        {
          targetId: 'nexuus-bot:File/src/persisted.ts',
          parity: 'partial',
          provenance: 'parsed',
        },
      ],
    })
    const slices = planMappingSlices({
      store,
      sourceRepository: 'agent-desk',
      targetRepository: 'nexuus-bot',
      sourceExportDir: exportWith({ 'src/ask.py': 'text = ask()\n' }),
      targetExportDir: exportWith({
        'src/persisted.ts': 'export const p = 1\n',
        'src/a.ts': 'a'.repeat(40_000),
        'src/b.ts': 'b'.repeat(40_000),
      }),
      items: [item],
    })
    expect(slices[0]?.targetFiles?.[0]?.path).toBe('src/persisted.ts')
    expect(slices[0]?.report.cutTargetIds).toEqual([
      'nexuus-bot:DataPoint/textA',
      'nexuus-bot:DataPoint/textB',
    ])
    store.close()
  })

  it('carries a library item from planning through bundle to builder (ticket #148 review)', () => {
    const sourcePoint = withProps(node('agent-desk:DataPoint/text', 'DataPoint', 'src/ask.py', 3), {
      tier: 'tier3',
      counterpart: 'nexuus-bot:DataPoint/text',
    })
    const store = storeWith(
      [
        sourcePoint,
        node('agent-desk:File/src/ask.py', 'File', 'src/ask.py'),
        withProps(nodeIn('nexuus-bot', 'nexuus-bot:DataPoint/text', 'DataPoint', 'src/ask.ts', 5), {
          tier: 'tier3',
          counterpart: 'agent-desk:DataPoint/text',
        }),
        nodeIn('nexuus-bot', 'nexuus-bot:File/src/ask.ts', 'File', 'src/ask.ts'),
      ],
      [portsTo(sourcePoint.id, 'nexuus-bot:DataPoint/text', 'tier3', 1)],
    )
    const item = linkedItem({
      id: 'F-007',
      title: 'Ask text datapoint',
      sourceNodeIds: [sourcePoint.id],
    })
    const slices = planMappingSlices({
      store,
      sourceRepository: 'agent-desk',
      targetRepository: 'nexuus-bot',
      sourceExportDir: exportWith({ 'src/ask.py': 'text = ask()\nline 2\nline 3\n' }),
      targetExportDir: exportWith({ 'src/ask.ts': 'export const text = ask()\n' }),
      items: [item],
    })
    const slice = slices[0]
    if (slice === undefined) throw new Error('expected one mapping slice')
    expect(slice.targetFiles?.map((file) => file.path)).toEqual(['src/ask.ts'])
    const payload = JSON.parse(
      buildBundle({
        runId: 'run-1',
        task: 'mapping',
        slice,
        pair: { sourceName: 'agent-desk', targetName: 'nexuus-bot' },
      }).content,
    ) as BundlePayload
    expect(payload.autoLinkedCandidates?.map((candidate) => candidate.targetId)).toEqual([
      'nexuus-bot:DataPoint/text',
    ])
    expect(payload.tierAvailability?.target).toContain('tier3')
    const answer: MappingAnswer = {
      itemId: 'F-007',
      conformance: [
        {
          tier: 'tier0',
          outcome: 'matched',
          sourcePointer: 'agent-desk:Capability/ask',
          targetPointer: 'nexuus-bot:Capability/ask',
          evidence: ['src/ask.py:1'],
        },
        {
          tier: 'tier1',
          outcome: 'matched',
          sourcePointer: 'agent-desk:File/src/ask.py',
          targetPointer: 'nexuus-bot:File/src/ask.ts',
          evidence: ['src/ask.py:1'],
        },
        {
          tier: 'tier2',
          outcome: 'matched',
          sourcePointer: 'agent-desk:File/src/ask.py',
          targetPointer: 'nexuus-bot:File/src/ask.ts',
          evidence: ['src/ask.py:1'],
        },
        {
          tier: 'tier3',
          outcome: 'matched',
          sourcePointer: sourcePoint.id,
          targetPointer: 'nexuus-bot:DataPoint/text',
          evidence: ['src/ask.py:3'],
        },
      ],
    }
    const fillers = answer.conformance.filter(
      (entry) => entry.tier === 'tier1' || entry.tier === 'tier2',
    )
    const built = buildMappingProposal({
      id: 'P-001',
      runId: 'run-1',
      slice,
      answer,
      excludedSignatures: new Set(
        fillers.map((entry) => mappingConformanceSignature('F-007', entry)),
      ),
      createdAt: '2026-12-13T10:00:00.000Z',
    })
    // The claimed Tier 0 target pointer names no node in the slice target
    // index, so the builder drops that entry as fabricated on an
    // unavailable tier; the incomplete proposal is refused rather than
    // written, naming the missing tiers and dropped entry.
    expect(built.unavailableTiers).toEqual([
      { tier: 'tier0', fromOutcome: 'matched', toOutcome: 'dropped' },
    ])
    expect(built.fabricatedTargetPointers).toEqual([
      { tier: 'tier0', targetPointer: 'nexuus-bot:Capability/ask' },
    ])
    expect(built.proposal).toBeNull()
    expect(built.answerRefusal?.missingTiers).toEqual(['tier0', 'tier1', 'tier2'])
    expect(built.answerRefusal?.issues.join(' ')).toContain('fabricated target pointer')
    store.close()
  })

  it('gives a rebuilt target item real target evidence by path pairing (ticket #177)', () => {
    const sourceFile = withProps(
      node(
        'agent-desk:File/internal/platform/identifier/id.go',
        'File',
        'internal/platform/identifier/id.go',
      ),
      { counterpart: 'unknown' },
    )
    const store = storeWith([
      sourceFile,
      node(
        'agent-desk:Module/identifier_id_parseid',
        'Module',
        'internal/platform/identifier/id.go',
        26,
      ),
      withProps(
        nodeIn(
          'nexuus-bot',
          'nexuus-bot:File/src/internal/platform/identifier/id.js',
          'File',
          'src/internal/platform/identifier/id.js',
        ),
        { counterpart: 'unknown' },
      ),
      withProps(
        nodeIn(
          'nexuus-bot',
          'nexuus-bot:File/src/internal/platform/identifier/id.ts',
          'File',
          'src/internal/platform/identifier/id.ts',
        ),
        { counterpart: 'unknown' },
      ),
      nodeIn(
        'nexuus-bot',
        'nexuus-bot:Symbol/parseId',
        'Symbol',
        'src/internal/platform/identifier/id.ts',
        12,
      ),
    ])
    const item = linkedItem({
      sourceNodeIds: [sourceFile.id, 'agent-desk:Module/identifier_id_parseid'],
    })
    const slices = planMappingSlices({
      store,
      sourceRepository: 'agent-desk',
      targetRepository: 'nexuus-bot',
      sourceExportDir: exportWith({ 'internal/platform/identifier/id.go': 'package identifier\n' }),
      targetExportDir: exportWith({
        'src/internal/platform/identifier/id.js': 'export function parseId() {}\n',
        'src/internal/platform/identifier/id.ts': 'export function parseId(): void {}\n',
      }),
      items: [item],
    })
    const slice = slices[0]
    if (slice === undefined) throw new Error('expected one mapping slice')
    // Ticket #181: the derived compiled twin is not shown to the runner
    // when its source twin is a slice target, so only the .ts file and
    // its nodes reach the slice; both twins stay recorded as ambiguous
    // candidates below for transparency.
    expect(slice.targetFiles?.map((file) => file.path)).toEqual([
      'src/internal/platform/identifier/id.ts',
    ])
    expect(slice.targetEvidenceUnavailable).toBeUndefined()
    expect(slice.targetNodeIndex?.ids).toEqual([
      'nexuus-bot:File/src/internal/platform/identifier/id.ts',
      'nexuus-bot:Symbol/parseId',
    ])
    expect(slice.nodeIds).not.toContain('nexuus-bot:File/src/internal/platform/identifier/id.js')
    expect(slice.autoLinkedCandidates?.map((candidate) => candidate.targetId)).toEqual([
      'nexuus-bot:File/src/internal/platform/identifier/id.js',
      'nexuus-bot:File/src/internal/platform/identifier/id.ts',
    ])
    expect(slice.autoLinkedCandidates?.every((candidate) => candidate.ambiguous)).toBe(true)
    const payload = JSON.parse(
      buildBundle({
        runId: 'run-1',
        task: 'mapping',
        slice,
        pair: { sourceName: 'agent-desk', targetName: 'nexuus-bot' },
      }).content,
    ) as BundlePayload
    expect(payload.targetContent?.map((file) => file.path)).toEqual([
      'src/internal/platform/identifier/id.ts',
    ])
    expect(payload.targetNodeIndex?.ids).toEqual([
      'nexuus-bot:File/src/internal/platform/identifier/id.ts',
      'nexuus-bot:Symbol/parseId',
    ])
    expect(payload.instruction).toContain('prefer the source twin')
    expect(payload.targetEvidenceUnavailable).toBeUndefined()
    // A schema-shaped answer can now copy a real target id verbatim for
    // every tier it claims matched or excepted (ticket #177).
    const parseIdTarget = payload.targetNodeIndex?.ids.find((id) => id.endsWith('/parseId'))
    const conformance: MappingConformanceEntry[] = [
      {
        tier: 'tier2',
        outcome: 'matched',
        sourcePointer: 'agent-desk:Module/identifier_id_parseid',
        targetPointer: parseIdTarget as string,
        evidence: ['internal/platform/identifier/id.go:26'],
      },
      {
        tier: 'tier0',
        outcome: 'matched',
        sourcePointer: 'agent-desk:File/internal/platform/identifier/id.go',
        targetPointer: 'nexuus-bot:File/src/internal/platform/identifier/id.ts',
        evidence: ['internal/platform/identifier/id.go:1'],
      },
      {
        tier: 'tier1',
        outcome: 'matched',
        sourcePointer: 'agent-desk:File/internal/platform/identifier/id.go',
        targetPointer: 'nexuus-bot:File/src/internal/platform/identifier/id.ts',
        evidence: ['internal/platform/identifier/id.go:1'],
      },
      {
        tier: 'tier3',
        outcome: 'matched',
        sourcePointer: 'agent-desk:File/internal/platform/identifier/id.go',
        targetPointer: 'nexuus-bot:File/src/internal/platform/identifier/id.ts',
        evidence: ['internal/platform/identifier/id.go:1'],
      },
    ]
    const answer = mappingAnswerSchema.parse({
      itemId: 'F-001',
      conformance,
    })
    expect(answer.conformance[0]?.targetPointer).toBe('nexuus-bot:Symbol/parseId')
    store.close()
  })

  it('keeps a compiled-only target target evidence when no source twin exists (ticket #181)', () => {
    const sourceFile = withProps(
      node(
        'agent-desk:File/internal/platform/identifier/id.go',
        'File',
        'internal/platform/identifier/id.go',
      ),
      { counterpart: 'unknown' },
    )
    const store = storeWith([
      sourceFile,
      withProps(
        nodeIn(
          'nexuus-bot',
          'nexuus-bot:File/src/internal/platform/identifier/id.js',
          'File',
          'src/internal/platform/identifier/id.js',
        ),
        { counterpart: 'unknown' },
      ),
      nodeIn(
        'nexuus-bot',
        'nexuus-bot:Symbol/parseId',
        'Symbol',
        'src/internal/platform/identifier/id.js',
        12,
      ),
    ])
    const item = linkedItem({ sourceNodeIds: [sourceFile.id] })
    const slices = planMappingSlices({
      store,
      sourceRepository: 'agent-desk',
      targetRepository: 'nexuus-bot',
      sourceExportDir: exportWith({ 'internal/platform/identifier/id.go': 'package identifier\n' }),
      targetExportDir: exportWith({
        'src/internal/platform/identifier/id.js': 'export function parseId() {}\n',
      }),
      items: [item],
    })
    const slice = slices[0]
    if (slice === undefined) throw new Error('expected one mapping slice')
    // No .ts twin is named, so the compiled target is the only evidence
    // and stays visible: a JS-only target still maps (ticket #181).
    expect(slice.targetFiles?.map((file) => file.path)).toEqual([
      'src/internal/platform/identifier/id.js',
    ])
    expect(slice.targetNodeIndex?.ids).toEqual([
      'nexuus-bot:File/src/internal/platform/identifier/id.js',
      'nexuus-bot:Symbol/parseId',
    ])
    expect(slice.autoLinkedCandidates?.map((candidate) => candidate.targetId)).toEqual([
      'nexuus-bot:File/src/internal/platform/identifier/id.js',
    ])
    expect(slice.autoLinkedCandidates?.every((candidate) => !candidate.ambiguous)).toBe(true)
    store.close()
  })

  it('names the absence when no target node reaches a mapping slice (ticket #177)', () => {
    const store = storeWith([
      node(
        'agent-desk:File/internal/platform/identifier/id.go',
        'File',
        'internal/platform/identifier/id.go',
      ),
      nodeIn('nexuus-bot', 'nexuus-bot:File/src/other.ts', 'File', 'src/other.ts'),
    ])
    const item = linkedItem({
      sourceNodeIds: ['agent-desk:File/internal/platform/identifier/id.go'],
    })
    const slices = planMappingSlices({
      store,
      sourceRepository: 'agent-desk',
      targetRepository: 'nexuus-bot',
      sourceExportDir: exportWith({ 'internal/platform/identifier/id.go': 'package identifier\n' }),
      targetExportDir: exportWith({ 'src/other.ts': 'export const other = 1\n' }),
      items: [item],
    })
    const slice = slices[0]
    if (slice === undefined) throw new Error('expected one mapping slice')
    expect(slice.targetFiles).toEqual([])
    expect(slice.targetNodeIndex).toEqual({ ids: [], omitted: 0 })
    expect(slice.targetEvidenceUnavailable).toBe(TARGET_EVIDENCE_UNAVAILABLE_REASON)
    const payload = JSON.parse(
      buildBundle({
        runId: 'run-1',
        task: 'mapping',
        slice,
        pair: { sourceName: 'agent-desk', targetName: 'nexuus-bot' },
      }).content,
    ) as BundlePayload
    expect(payload.targetEvidenceUnavailable).toBe(TARGET_EVIDENCE_UNAVAILABLE_REASON)
    store.close()
  })
})

describe('--only selection', () => {
  const slice = (key: string, aliases: string[] = []): { key: string; aliases: string[] } => ({
    key,
    aliases,
  })
  const slices = [
    slice('ontology:agent-desk:Screen/main'),
    slice('ontology:agent-desk:Screen/settings', ['ontology:agent-desk:Screen/preferences']),
    slice('ontology:agent-desk:Area/core'),
  ] as unknown as Parameters<typeof selectOnly>[0]

  it('matches an exact key, a key tail or an alias', () => {
    expect(selectOnly(slices, 'ontology:agent-desk:Screen/main').map((s) => s.key)).toEqual([
      'ontology:agent-desk:Screen/main',
    ])
    expect(selectOnly(slices, 'Screen/settings').map((s) => s.key)).toEqual([
      'ontology:agent-desk:Screen/settings',
    ])
    expect(selectOnly(slices, 'Screen/preferences').map((s) => s.key)).toEqual([
      'ontology:agent-desk:Screen/settings',
    ])
    expect(selectOnly(slices, 'Area/core').map((s) => s.key)).toEqual([
      'ontology:agent-desk:Area/core',
    ])
  })

  it('matches nothing for an unknown name', () => {
    expect(selectOnly(slices, 'Screen/nope')).toEqual([])
  })
})
