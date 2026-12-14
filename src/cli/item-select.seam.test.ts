import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { REGISTRY_DIR } from '../core/workspace/config.ts'
import type { Edge, Node } from '../shared/contracts.ts'
import { createSeam, openSeamStore, parseJson, runInProcess, type Seam } from './seam.test-utils.ts'

const ISO = '2026-12-13T09:30:00.000Z'
const seams: Seam[] = []

function seam(): Seam {
  const created = createSeam()
  seams.push(created)
  return created
}

afterEach(() => {
  while (seams.length > 0) seams.pop()?.cleanup()
})

function node(fields: Partial<Node> & { id: string; kind: Node['kind'] }): Node {
  return {
    repo: fields.id.slice(0, fields.id.indexOf(':')),
    label: fields.id,
    props: {},
    provenance: 'parsed',
    extractor: 'fixture',
    ...fields,
  }
}

const send = node({
  id: 'agent-desk:Symbol/send',
  kind: 'Symbol',
  label: 'send',
  file: 'src/ask.py',
  line: 10,
})
const askFile = node({
  id: 'agent-desk:File/src/ask.py',
  kind: 'File',
  label: 'ask.py',
  file: 'src/ask.py',
  line: 1,
})
const otherSymbol = node({
  id: 'agent-desk:Symbol/other',
  kind: 'Symbol',
  label: 'other',
  file: 'src/other.py',
  line: 5,
})
const otherFile = node({
  id: 'agent-desk:File/src/other.py',
  kind: 'File',
  label: 'other.py',
  file: 'src/other.py',
  line: 1,
})
const contains = (source: string, target: string): Edge => ({
  id: `e-${source}-${target}`,
  source,
  target,
  relation: 'contains',
  props: {},
  provenance: 'parsed',
})

function writeBuild(s: Seam): void {
  const store = openSeamStore(s)
  try {
    const build = store.createBuild({
      builtAt: ISO,
      substrate: 'graphify',
      repos: {
        'agent-desk': { commit: 'aaaaaaa111', exportedAt: ISO },
        'nexuus-bot': { commit: 'bbbbbbb222', exportedAt: ISO },
      },
    })
    store.writeGraph(
      build.id,
      [askFile, send, otherFile, otherSymbol],
      [contains(askFile.id, send.id), contains(otherFile.id, otherSymbol.id)],
    )
    store.setCurrentBuild(build.id)
  } finally {
    store.close()
  }
}

async function init(s: Seam): Promise<void> {
  const result = await runInProcess(s, [
    'init',
    '--source',
    s.source,
    '--target',
    s.target,
    '--owner',
    'acme',
    '--json',
  ])
  expect(result.code, result.stderr).toBe(0)
}

interface SelectJson {
  action: string
  kind: string
  itemId?: string
  unitKey?: string
  sourceNodeIds?: string[]
  units?: Array<{ unitKey: string; file: string; nodeCount: number }>
}

describe('atlas item select (ticket #146)', { timeout: 60_000 }, () => {
  it('derives a unit by node, lists candidates across files, and refuses without a build', async () => {
    const s = seam()
    await init(s)

    const noBuild = await runInProcess(s, ['item', 'select', '--node', send.id, '--json'])
    expect(noBuild.code).toBe(1)
    expect(JSON.parse(noBuild.stderr) as { error: { code: string } }).toMatchObject({
      error: { code: 'ATLAS_NO_BUILD' },
    })

    writeBuild(s)
    const unit = await runInProcess(s, ['item', 'select', '--node', send.id, '--json'])
    expect(unit.code, unit.stderr).toBe(0)
    expect(parseJson<SelectJson>(unit)).toMatchObject({
      action: 'select',
      kind: 'unit',
      itemId: 'F-001',
      unitKey: 'file:agent-desk:src/ask.py',
      sourceNodeIds: [askFile.id, send.id],
    })
    const stored = JSON.parse(
      readFileSync(join(s.workspace, REGISTRY_DIR, 'items', 'F-001.json'), 'utf8'),
    ) as { unitKey?: string }
    expect(stored.unitKey).toBe('file:agent-desk:src/ask.py')

    // A cross-file feature selection lists candidates and writes nothing new.
    const registryDir = join(s.workspace, REGISTRY_DIR)
    mkdirSync(registryDir, { recursive: true })
    writeFileSync(
      join(registryDir, 'features.json'),
      JSON.stringify({
        schemaVersion: 1,
        entries: [
          {
            id: 'DF-001',
            signature: 'tier2|both|agent-desk:Symbol/other,agent-desk:Symbol/send',
            tier: 'tier2',
            title: 'Both',
            area: 'ask',
            sourceNodeIds: [send.id, otherSymbol.id],
            evidence: ['agent-desk:src/ask.py:10'],
            confidence: 0.7,
            proposalKey: 'run-x/P-001',
            acceptedAt: ISO,
            acceptedBy: 'owner',
          },
        ],
      }),
      'utf8',
    )
    const candidates = await runInProcess(s, ['item', 'select', '--feature', 'DF-001', '--json'])
    expect(candidates.code, candidates.stderr).toBe(0)
    expect(parseJson<SelectJson>(candidates)).toMatchObject({
      kind: 'candidates',
      units: [
        { unitKey: 'file:agent-desk:src/ask.py', file: 'src/ask.py', nodeCount: 2 },
        { unitKey: 'file:agent-desk:src/other.py', file: 'src/other.py', nodeCount: 2 },
      ],
    })

    const text = await runInProcess(s, ['item', 'select', '--node', otherSymbol.id])
    expect(text.code, text.stderr).toBe(0)
    expect(text.stdout).toContain('item F-002 unit file:agent-desk:src/other.py (2 source nodes)')

    const usage = await runInProcess(s, ['item', 'select'])
    expect(usage.code).toBe(2)
  })
})
