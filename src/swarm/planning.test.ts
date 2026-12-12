import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { GraphStore } from '../core/graph/store.ts'
import type { Edge, Node } from '../shared/contracts.ts'
import { MAX_FILES_PER_SLICE, MAX_SLICE_CHARS, planOntologySlices, selectOnly } from './planning.ts'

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
  it('excerpts around the cited line instead of the file start', () => {
    const text = Array.from({ length: 800 }, (_, index) => `line ${index + 1}`).join('\n')
    const store = storeWith([node('agent-desk:Screen/main', 'Screen', 'navigation.json', 400)])
    const slices = planOntologySlices({
      store,
      task: 'ontology',
      sourceRepository: 'agent-desk',
      sourceExportDir: exportWith({ 'navigation.json': text }),
    })
    const excerpt = slices[0]?.files[0]
    expect(excerpt?.path).toBe('navigation.json')
    expect(excerpt?.text).toContain('line 400')
    expect(excerpt?.text.length).toBe(4000)
    expect(excerpt?.text.startsWith('line 1\n')).toBe(false)
    expect(slices[0]?.report.pastEndCitations).toEqual([])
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

  it('counts the slice bound and the per-file window apart', () => {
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
    const report = slices[0]?.report
    expect(report?.filesIncluded).toBe(7)
    expect(report?.filesCut).toBe(1)
    expect(report?.charsIncluded).toBe(MAX_SLICE_CHARS)
    expect(report?.charsCut).toBe(2_000)
    expect(report?.charsWindowCut).toBe(1_000)
    expect(report?.truncated).toBe(true)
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
