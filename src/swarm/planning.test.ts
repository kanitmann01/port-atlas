import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { GraphStore } from '../core/graph/store.ts'
import type { Edge, Node } from '../shared/contracts.ts'
import { planOntologySlices } from './planning.ts'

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
