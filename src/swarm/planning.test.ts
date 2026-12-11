import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { GraphStore } from '../core/graph/store.ts'
import type { Node } from '../shared/contracts.ts'
import { planOntologySlices } from './planning.ts'

function node(id: string, kind: string, file?: string): Node {
  return {
    id,
    repo: 'agent-desk',
    kind,
    label: id.split('/').at(-1) ?? id,
    ...(file === undefined ? {} : { file }),
    props: {},
    provenance: 'parsed',
    extractor: 'test',
  }
}

/** A store whose current build holds exactly these nodes. */
function storeWith(nodes: Node[]): GraphStore {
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
  store.writeGraph(build.id, nodes, [])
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
