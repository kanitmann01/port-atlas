import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { createSeam, git, openSeamStore, runInProcess, type Seam } from '../cli/seam.test-utils.ts'

const REGISTERED_FIXTURE = fileURLToPath(
  new URL('../../test/fixtures/target-registry/registered', import.meta.url),
)

const seams: Seam[] = []

afterEach(() => {
  for (const seam of seams.splice(0)) seam.cleanup()
})

function copyTree(from: string, to: string): void {
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = join(from, entry.name)
    const target = join(to, entry.name)
    if (entry.isDirectory()) {
      mkdirSync(target, { recursive: true })
      copyTree(source, target)
    } else {
      mkdirSync(dirname(target), { recursive: true })
      copyFileSync(source, target)
    }
  }
}

function writeRepoFiles(repo: string, files: Record<string, string>): void {
  for (const [name, content] of Object.entries(files)) {
    const path = join(repo, ...name.split('/'))
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content)
  }
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'tier fixture')
}

/**
 * A substrate stub with the same CLI contract as the shared seam stub, plus
 * two deterministic code-connection facts keyed by file name: a calls edge
 * between two functions in functions.py and an inherits edge between two
 * classes in classes.py.
 */
const TIER_STUB_SOURCE = `#!/usr/bin/env node
const { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } = require('node:fs')
const { basename, dirname, join, relative } = require('node:path')

const argv = process.argv.slice(2)
const log = process.env.ATLAS_STUB_LOG
if (log) appendFileSync(log, JSON.stringify({ argv, cwd: process.cwd() }) + '\\n')

function walk(dir, base) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walk(full, base))
    else out.push(relative(base, full).split('\\\\').join('/'))
  }
  return out.sort()
}

function sanitize(value) {
  return value.replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '') || 'root'
}

function graphFor(exportDir) {
  const files = walk(exportDir, exportDir)
  const nodes = []
  const edges = []
  for (const file of files) {
    const fileId = sanitize(file)
    nodes.push({ id: fileId, label: basename(file), file_type: 'code', source_file: file, source_location: 'L1', _origin: 'ast' })
    const symbolId = fileId + '_symbol'
    nodes.push({ id: symbolId, label: basename(file) + ' symbol', file_type: 'code', source_file: file, source_location: 'L2', _callable: true, _origin: 'ast' })
    edges.push({ source: fileId, target: symbolId, relation: 'contains', confidence: 'EXTRACTED', source_file: file, source_location: 'L2', weight: 1 })
    if (file.endsWith('functions.py')) {
      nodes.push({ id: 'fetch_inbox', label: 'fetch_inbox()', file_type: 'code', source_file: file, source_location: 'L1', _callable: true, _origin: 'ast' })
      nodes.push({ id: 'render_inbox', label: 'render_inbox()', file_type: 'code', source_file: file, source_location: 'L5', _callable: true, _origin: 'ast' })
      edges.push({ source: 'fetch_inbox', target: 'render_inbox', relation: 'calls', confidence: 'EXTRACTED', source_file: file, source_location: 'L3', weight: 1 })
    }
    if (file.endsWith('feed.ts')) {
      nodes.push({ id: 'fetchInbox', label: 'fetchInbox()', file_type: 'code', source_file: file, source_location: 'L1', _callable: true, _origin: 'ast' })
    }
    if (file.endsWith('classes.py')) {
      nodes.push({ id: 'InboxStore', label: 'InboxStore', file_type: 'code', source_file: file, source_location: 'L1', _origin: 'ast' })
      nodes.push({ id: 'BaseStore', label: 'BaseStore', file_type: 'code', source_file: file, source_location: 'L9', _origin: 'ast' })
      edges.push({ source: 'InboxStore', target: 'BaseStore', relation: 'inherits', confidence: 'EXTRACTED', source_file: file, source_location: 'L1', weight: 1 })
    }
  }
  if (files.length >= 2) {
    edges.push({ source: sanitize(files[0]), target: sanitize(files[1]), relation: 'imports', confidence: 'EXTRACTED', source_file: files[0], source_location: 'L1', weight: 1 })
  }
  return { nodes, edges, hyperedges: [], input_tokens: 0, output_tokens: 0 }
}

const command = argv[0]
if (command === '--version') {
  console.log('graphify 9.9.9')
} else if (command === 'extract') {
  const exportDir = argv[1]
  const outIndex = argv.indexOf('--out')
  const outDir = outIndex === -1 ? process.cwd() : argv[outIndex + 1]
  const graph = graphFor(exportDir)
  mkdirSync(join(outDir, 'graphify-out'), { recursive: true })
  writeFileSync(join(outDir, 'graphify-out', 'graph.json'), JSON.stringify(graph, null, 2))
} else if (command === 'merge-graphs') {
  const inputs = argv.slice(1, argv.indexOf('--out'))
  const out = argv[argv.indexOf('--out') + 1]
  const nodes = []
  const links = []
  const seen = new Set()
  for (const input of inputs) {
    const repo = basename(dirname(dirname(input)))
    const graph = JSON.parse(readFileSync(input, 'utf8'))
    const remap = new Map()
    for (const node of graph.nodes) {
      const local = node.local_id || node.id
      const id = repo + '::' + local
      remap.set(node.id, id)
      if (seen.has(id)) continue
      seen.add(id)
      nodes.push({ ...node, repo, local_id: local, id })
    }
    for (const edge of graph.edges || graph.links || []) {
      const source = remap.get(edge.source)
      const target = remap.get(edge.target)
      if (source && target) links.push({ ...edge, source, target })
    }
  }
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, JSON.stringify({ directed: false, multigraph: false, graph: {}, nodes, links }, null, 2))
} else {
  console.error('stub: unknown command ' + command)
  process.exit(1)
}
`

const ROUTES = `from dataclasses import dataclass


@dataclass(frozen=True)
class Route:
    method: str
    path: str
    handler: str
    prefix: bool = False
    arg: str = "none"
    suffix: str = ""


GET_ROUTES = (
    Route("GET", "/inbox/list", "list_inbox"),
)
`

describe('tier 0 to 2 maps in the live build', () => {
  it('proves each tier at the CLI seam', async () => {
    const seam = createSeam()
    seams.push(seam)
    writeFileSync(join(seam.stubDir, 'stub.js'), TIER_STUB_SOURCE)

    writeRepoFiles(seam.source, {
      'src/app/server/static/navigation.json': JSON.stringify([
        { href: '/', label: 'Dashboard' },
        { href: '/inbox', label: 'Inbox' },
        { href: '/inbox/list', label: 'Inbox list' },
      ]),
      'src/app/server/routes.py': ROUTES,
      'src/functions.py':
        'def fetch_inbox(raw):\n    title = clean(raw)\n    return render_inbox(title)\n\ndef render_inbox():\n    return "ok"\n',
      'src/classes.py': 'class BaseStore:\n    pass\n\n\nclass InboxStore(BaseStore):\n    pass\n',
      'MVP.md': '## The eight steps\n\n1. Open the Dashboard\n2. Open "Inbox"\n',
    })

    copyTree(REGISTERED_FIXTURE, seam.target)
    const ipcPath = join(seam.target, 'src/main/ipc.ts')
    writeFileSync(
      ipcPath,
      `${readFileSync(ipcPath, 'utf8')}\nexport const briefs = sqliteTable('briefs', { id: text('id') })\n`,
    )
    writeRepoFiles(seam.target, {
      'src/feed.ts':
        'export function fetchInbox(raw: string) {\n  const title = clean(raw);\n  const extra = raw.trim();\n  return renderInbox(title);\n}\n',
      'docs/engagement/todos.md': '# Dispatch\n\nWork: #10 -> #11 ships it\n',
      'e2e/smoke.spec.ts':
        "import { test } from '@playwright/test'\n\ntest('the desk opens', async () => {})\n",
      'docs/north-star-path.md':
        '# North Star\n\n| # | Statement |\n| --- | --- |\n| 1 | Surfacing the buzz everywhere |\n',
      'docs/north-star-evidence.md': '# Evidence\n\n1. Buzz evidence\n',
    })

    expect(
      (
        await runInProcess(seam, [
          'init',
          '--source',
          seam.source,
          '--target',
          seam.target,
          '--owner',
          'acme',
        ])
      ).code,
    ).toBe(0)
    const built = await runInProcess(seam, ['build'])
    expect(built.code).toBe(0)

    const store = openSeamStore(seam)
    try {
      const all = store.listNodes({ limit: 10000 }).nodes
      const byId = new Map(all.map((node) => [node.id, node]))
      const edgesOf = (id: string) => [
        ...store.getEdgesOf(id, 'out'),
        ...store.getEdgesOf(id, 'in'),
      ]

      // Tier 0: sections and a subsection, with the root screen unknown.
      expect(byId.get('agent-desk:Capability/inbox')?.kind).toBe('Capability')
      expect(byId.get('agent-desk:Capability/inbox/list')?.kind).toBe('Capability')
      expect(byId.get('agent-desk:Capability/unknown')?.props).toMatchObject({ unknown: true })
      expect(
        edgesOf('agent-desk:Capability/inbox/list').some(
          (edge) =>
            edge.source === 'agent-desk:Capability/inbox/list' &&
            edge.target === 'agent-desk:Screen/inbox-list' &&
            edge.relation === 'contains',
        ),
      ).toBe(true)
      // Old to new trace for the matched section; unknown stays unknown.
      expect(
        edgesOf('agent-desk:Capability/inbox').some(
          (edge) =>
            edge.source === 'agent-desk:Capability/inbox' &&
            edge.target === 'nexuus-bot:Capability/inbox' &&
            edge.relation === 'ports_to',
        ),
      ).toBe(true)
      expect(byId.get('agent-desk:Capability/unknown')?.props.counterpart).toBe('unknown')

      // Tier 1: screen to action on the source, screen to channel to handler
      // and the database table in its defining file on the target.
      expect(
        edgesOf('agent-desk:Screen/inbox-list').some(
          (edge) =>
            edge.source === 'agent-desk:Screen/inbox-list' &&
            edge.target === 'agent-desk:Action/list_inbox' &&
            edge.relation === 'triggers',
        ),
      ).toBe(true)
      expect(
        edgesOf('nexuus-bot:Screen/desk').some(
          (edge) =>
            edge.source === 'nexuus-bot:Screen/desk' &&
            edge.target === 'nexuus-bot:IpcChannel/brief:get' &&
            edge.relation === 'invokes',
        ),
      ).toBe(true)
      expect(
        edgesOf('nexuus-bot:File/src/main/ipc.ts').some(
          (edge) =>
            edge.source === 'nexuus-bot:File/src/main/ipc.ts' &&
            edge.target === 'nexuus-bot:DbTable/briefs' &&
            edge.relation === 'contains',
        ),
      ).toBe(true)

      // Tier 2: one function-to-function and one class-to-class connection.
      const fetchInbox = byId.get('agent-desk:Symbol/fetch_inbox')
      const renderInbox = byId.get('agent-desk:Symbol/render_inbox')
      expect(fetchInbox?.props.tier2Kind).toBe('function')
      expect(renderInbox?.props.tier2Kind).toBe('function')
      expect(
        edgesOf('agent-desk:Symbol/fetch_inbox').some(
          (edge) =>
            edge.source === 'agent-desk:Symbol/fetch_inbox' &&
            edge.target === 'agent-desk:Symbol/render_inbox' &&
            edge.relation === 'calls',
        ),
      ).toBe(true)
      expect(byId.get('agent-desk:Module/InboxStore')?.props.tier2Kind).toBe('class')
      expect(byId.get('agent-desk:Module/BaseStore')?.props.tier2Kind).toBe('class')
      expect(
        edgesOf('agent-desk:Module/InboxStore').some(
          (edge) =>
            edge.source === 'agent-desk:Module/InboxStore' &&
            edge.target === 'agent-desk:Module/BaseStore' &&
            edge.relation === 'inherits',
        ),
      ).toBe(true)

      // Tier 3: the fixture function yields its data points in the live
      // graph, matched old to new, with the target-only point unmatched.
      const titlePoint = byId.get('agent-desk:DataPoint/fetch_inbox__title')
      expect(titlePoint?.kind).toBe('DataPoint')
      expect(titlePoint?.props).toMatchObject({
        tier: 'tier3',
        origin: 'assignment',
        matchStatus: 'matched',
      })
      expect(titlePoint?.props.transformations).toEqual(['clean(raw)'])
      expect(titlePoint?.props.evidence).toEqual(
        expect.arrayContaining(['agent-desk:src/functions.py:2']),
      )
      expect(
        edgesOf('agent-desk:Symbol/fetch_inbox').some(
          (edge) =>
            edge.source === 'agent-desk:Symbol/fetch_inbox' &&
            edge.target === 'agent-desk:DataPoint/fetch_inbox__title' &&
            edge.relation === 'contains',
        ),
      ).toBe(true)
      expect(
        edgesOf('agent-desk:DataPoint/fetch_inbox__title').some(
          (edge) =>
            edge.source === 'agent-desk:DataPoint/fetch_inbox__title' &&
            edge.target === 'nexuus-bot:DataPoint/fetchInbox__title' &&
            edge.relation === 'ports_to',
        ),
      ).toBe(true)
      const extraPoint = byId.get('nexuus-bot:DataPoint/fetchInbox__extra')
      expect(extraPoint?.props).toMatchObject({
        counterpart: 'unknown',
        matchStatus: 'unmatched',
      })

      // Documented flows are criteria sources; the north star is not proof.
      expect(byId.get('agent-desk:Flow/mvp-walk')?.kind).toBe('Flow')
      expect(byId.get('nexuus-bot:Flow/e2e-smoke')?.kind).toBe('Flow')
      const flows = all.filter((node) => node.kind === 'Flow')
      expect(flows.some((node) => node.props.kind === 'north-star')).toBe(false)
      expect(
        all.some(
          (node) =>
            node.id.includes('north-star') &&
            (node.extractor === 'source-flows' || node.extractor === 'target-flows'),
        ),
      ).toBe(false)

      // No dangling edge anywhere in the tier output.
      const ids = new Set(all.map((node) => node.id))
      for (const node of all) {
        for (const edge of store.getEdgesOf(node.id, 'out')) {
          expect(ids.has(edge.source)).toBe(true)
          expect(ids.has(edge.target)).toBe(true)
        }
      }
    } finally {
      store.close()
    }
  })
})
