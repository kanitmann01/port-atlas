import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import type { BuildMetadata, Edge, Node } from '../../shared/contracts.ts'
import { parseNodeId } from '../../shared/ids.ts'
import { openDatabase } from './db.ts'
import { DanglingEdgesError, GraphStoreError } from './errors.ts'
import { MIGRATIONS } from './migrations.ts'
import { GraphStore } from './store.ts'

const ISO = '2026-12-10T09:30:00.000Z'

const META: BuildMetadata = {
  builtAt: ISO,
  substrate: 'graphify-ts',
  repos: { 'nexuus-bot': { commit: 'abc1234', exportedAt: ISO } },
}

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  dirs.length = 0
})

function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'port-atlas-'))
  dirs.push(dir)
  return join(dir, 'graph.db')
}

function makeNode(id: string, overrides: Partial<Node> = {}): Node {
  const parsed = parseNodeId(id)
  if (parsed === null || parsed.repo === 'item') throw new Error(`Not a graph node id: ${id}`)
  return {
    id,
    repo: parsed.repo,
    kind: 'Symbol',
    label: id,
    props: {},
    provenance: 'parsed',
    extractor: 'test',
    ...overrides,
  }
}

function makeEdge(source: string, target: string, overrides: Partial<Edge> = {}): Edge {
  return {
    id: `${source}|calls|${target}`,
    source,
    target,
    relation: 'calls',
    props: {},
    provenance: 'parsed',
    ...overrides,
  }
}

/** A store with a current build, ready for writes. */
function openStore(path = ':memory:'): GraphStore {
  const store = new GraphStore(path)
  const build = store.createBuild(META)
  store.setCurrentBuild(build.id)
  return store
}

function currentBuildId(store: GraphStore): string {
  const build = store.currentBuild()
  if (build === null) throw new Error('no current build')
  return build.id
}

describe('GraphStore round trip', () => {
  it('writes and reads back nodes and edges on :memory:', () => {
    const store = openStore()
    try {
      const nodes = [
        makeNode('nexuus-bot:IpcChannel/ask:start', {
          kind: 'IpcChannel',
          label: 'ask:start',
          file: 'src/shared/ipc-channels.ts',
          line: 24,
          props: { direction: 'invoke' },
        }),
        makeNode('nexuus-bot:Route/ask', { kind: 'Route', label: 'ask' }),
        makeNode('shared:Decision/adr-012', {
          kind: 'Decision',
          label: 'Local data only',
          provenance: 'confirmed',
        }),
      ]
      const edges = [
        makeEdge('nexuus-bot:IpcChannel/ask:start', 'nexuus-bot:Route/ask', {
          id: 'edge-1',
          relation: 'handles',
          confidence: 0.8,
          evidence: ['src/main/ask/ask-ipc.ts'],
        }),
        makeEdge('shared:Decision/adr-012', 'nexuus-bot:Route/ask', {
          id: 'edge-2',
          relation: 'decided_by',
          provenance: 'proposed',
        }),
      ]
      store.writeGraph(currentBuildId(store), nodes, edges)

      expect(store.currentBuild()?.metadata).toEqual(META)
      expect(store.getNodes(nodes.map((node) => node.id))).toEqual(nodes)
      expect(store.getNodes(['unknown:id/x', 'nexuus-bot:Route/ask'])).toEqual([nodes[1]])
      expect(store.getEdgesOf('nexuus-bot:Route/ask', 'in')).toEqual(edges)
      expect(store.getEdgesOf('nexuus-bot:Route/ask', 'out')).toEqual([])
    } finally {
      store.close()
    }
  })

  it('answers both directions with a self-loop once, ordered by id (ticket 125)', () => {
    const store = new GraphStore(tempDbPath())
    try {
      const buildId = store.createBuild(META).id
      store.setCurrentBuild(buildId)
      const a = makeNode('agent-desk:Symbol/a')
      const b = makeNode('agent-desk:Symbol/b')
      const selfLoop = makeEdge(a.id, a.id, { id: 'e-self' })
      const out = makeEdge(a.id, b.id, { id: 'e-out' })
      const into = makeEdge(b.id, a.id, { id: 'e-in' })
      const unrelated = makeEdge(b.id, b.id, { id: 'e-other' })
      store.writeGraph(buildId, [a, b], [out, into, selfLoop, unrelated])

      // Both directions in id order; the self-loop appears once even though
      // it is an out edge and an in edge at the same time.
      expect(store.getEdgesOf(a.id, 'both')).toEqual([into, out, selfLoop])
      expect(store.getEdgesOf(a.id, 'both').map((edge) => edge.id)).toEqual([
        'e-in',
        'e-out',
        'e-self',
      ])
      expect(store.getEdgesOf(a.id, 'out')).toEqual([out, selfLoop])
      expect(store.getEdgesOf(a.id, 'in')).toEqual([into, selfLoop])
    } finally {
      store.close()
    }
  })

  it('persists a build to a temporary file', () => {
    const path = tempDbPath()
    const first = new GraphStore(path)
    const build = first.createBuild(META)
    first.setCurrentBuild(build.id)
    first.writeGraph(build.id, [makeNode('agent-desk:Module/src', { kind: 'Module' })], [])
    first.close()

    const second = new GraphStore(path)
    try {
      expect(second.currentBuild()).toEqual({ id: build.id, metadata: META })
      expect(second.listNodes().nodes.map((node) => node.id)).toEqual(['agent-desk:Module/src'])
    } finally {
      second.close()
    }
  })

  it('starts with no current build and refuses reads until one is set', () => {
    const store = new GraphStore(':memory:')
    try {
      expect(store.currentBuild()).toBeNull()
      expect(() => store.listNodes()).toThrow(GraphStoreError)
    } finally {
      store.close()
    }
  })

  it('closes the handle when a migration fails after the file is open', () => {
    const path = tempDbPath()
    // A real database migration 1 cannot apply to, because builds already exists.
    const raw = new Database(path)
    raw.pragma('journal_mode = WAL')
    raw.exec('CREATE TABLE builds (x TEXT)')
    raw.close()
    expect(existsSync(`${path}-wal`)).toBe(false)

    expect(() => new GraphStore(path)).toThrow()
    // WAL side files exist while a connection is open; a closed handle removes them.
    expect(existsSync(`${path}-wal`)).toBe(false)
    expect(existsSync(`${path}-shm`)).toBe(false)
  })
})

describe('GraphStore queries', () => {
  function seeded(): GraphStore {
    const store = openStore()
    store.writeGraph(
      currentBuildId(store),
      [
        makeNode('agent-desk:Screen/five', { kind: 'Screen', provenance: 'confirmed' }),
        makeNode('agent-desk:Route/four', { kind: 'Route' }),
        makeNode('nexuus-bot:Route/one', { kind: 'Route', label: 'Ask route' }),
        makeNode('nexuus-bot:Route/two', { kind: 'Route', label: '100% done' }),
        makeNode('nexuus-bot:Screen/three', {
          kind: 'Screen',
          provenance: 'proposed',
          file: 'src/main/ask.ts',
        }),
      ],
      [],
    )
    return store
  }

  it('paginates in a stable id order and reports the total', () => {
    const store = seeded()
    try {
      const all = store.listNodes()
      expect(all.total).toBe(5)
      expect(all.nodes.map((node) => node.id)).toEqual([
        'agent-desk:Route/four',
        'agent-desk:Screen/five',
        'nexuus-bot:Route/one',
        'nexuus-bot:Route/two',
        'nexuus-bot:Screen/three',
      ])
      expect(store.listNodes({ limit: 2 })).toMatchObject({
        total: 5,
        nodes: [{ id: 'agent-desk:Route/four' }, { id: 'agent-desk:Screen/five' }],
      })
      expect(store.listNodes({ limit: 2, offset: 2 }).nodes.map((node) => node.id)).toEqual([
        'nexuus-bot:Route/one',
        'nexuus-bot:Route/two',
      ])
      expect(store.listNodes({ offset: 3 }).nodes.map((node) => node.id)).toEqual([
        'nexuus-bot:Route/two',
        'nexuus-bot:Screen/three',
      ])
      expect(() => store.listNodes({ limit: -1 })).toThrow(RangeError)
    } finally {
      store.close()
    }
  })

  it('filters by repo, kind and provenance', () => {
    const store = seeded()
    try {
      expect(store.listNodes({ repo: 'nexuus-bot' }).total).toBe(3)
      expect(store.listNodes({ kind: 'Route' }).total).toBe(3)
      expect(store.listNodes({ provenance: 'proposed' }).nodes.map((node) => node.id)).toEqual([
        'nexuus-bot:Screen/three',
      ])
      expect(store.listNodes({ repo: 'agent-desk', kind: 'Route' }).total).toBe(1)
    } finally {
      store.close()
    }
  })

  it('searches id, label and file case-insensitively, escaping LIKE wildcards', () => {
    const store = seeded()
    try {
      expect(store.listNodes({ q: 'ask route' }).total).toBe(1)
      expect(store.listNodes({ q: 'ASK.TS' }).total).toBe(1)
      expect(store.listNodes({ q: 'route/two' }).total).toBe(1)
      expect(store.listNodes({ q: '%' }).nodes.map((node) => node.id)).toEqual([
        'nexuus-bot:Route/two',
      ])
    } finally {
      store.close()
    }
  })

  it('walks the neighborhood by depth and relation', () => {
    const store = openStore()
    try {
      const a = makeNode('nexuus-bot:Module/a', { kind: 'Module' })
      const b = makeNode('nexuus-bot:Route/b', { kind: 'Route' })
      const c = makeNode('nexuus-bot:Screen/c', { kind: 'Screen' })
      const d = makeNode('nexuus-bot:Panel/d', { kind: 'Panel' })
      store.writeGraph(
        currentBuildId(store),
        [a, b, c, d],
        [
          makeEdge(a.id, b.id, { id: 'e1', relation: 'calls' }),
          makeEdge(b.id, c.id, { id: 'e2', relation: 'renders' }),
          makeEdge(c.id, d.id, { id: 'e3', relation: 'calls' }),
        ],
      )

      expect(store.getNeighborhood(b.id)).toEqual({
        nodes: [a, b, c],
        edges: [expect.objectContaining({ id: 'e1' }), expect.objectContaining({ id: 'e2' })],
      })
      expect(store.getNeighborhood(b.id, { depth: 2 }).nodes.map((node) => node.id)).toEqual([
        a.id,
        d.id,
        b.id,
        c.id,
      ])
      expect(store.getNeighborhood(b.id, { depth: 2, relations: ['calls'] })).toMatchObject({
        nodes: [a, b],
        edges: [{ id: 'e1' }],
      })
      expect(store.getNeighborhood(b.id, { depth: 0 })).toEqual({ nodes: [b], edges: [] })
    } finally {
      store.close()
    }
  })

  it('counts nodes and edges by repo, kind, provenance and relation', () => {
    const store = openStore()
    try {
      store.writeGraph(
        currentBuildId(store),
        [
          makeNode('nexuus-bot:Route/a', { kind: 'Route' }),
          makeNode('nexuus-bot:Screen/b', { kind: 'Screen', provenance: 'proposed' }),
          makeNode('shared:Decision/c', { kind: 'Decision' }),
        ],
        [
          makeEdge('nexuus-bot:Route/a', 'nexuus-bot:Screen/b', { id: 'e1', relation: 'renders' }),
          makeEdge('shared:Decision/c', 'nexuus-bot:Route/a', {
            id: 'e2',
            relation: 'decided_by',
            provenance: 'confirmed',
          }),
        ],
      )
      expect(store.stats()).toEqual({
        nodes: {
          total: 3,
          byRepo: { 'nexuus-bot': 2, shared: 1 },
          byKind: { Decision: 1, Route: 1, Screen: 1 },
          byProvenance: { parsed: 2, proposed: 1 },
        },
        edges: {
          total: 2,
          byRelation: { decided_by: 1, renders: 1 },
          byProvenance: { confirmed: 1, parsed: 1 },
        },
      })
    } finally {
      store.close()
    }
  })
})

describe('GraphStore imports', () => {
  it('marks imported rows and counts them per repository beside the code-only ones', () => {
    const store = openStore()
    try {
      const file = makeNode('agent-desk:File/src_app_py', { kind: 'File' })
      const idea = makeNode('agent-desk:Concept/idea', { kind: 'Concept', provenance: 'proposed' })
      const route = makeNode('nexuus-bot:Route/ask', { kind: 'Route' })
      const codeEdge = makeEdge(file.id, route.id, { id: 'e1' })
      const modelEdge = makeEdge(idea.id, file.id, {
        id: 'e2',
        relation: 'references',
        provenance: 'proposed',
      })
      store.writeGraph(currentBuildId(store), [file, idea, route], [codeEdge, modelEdge], {
        importedNodeIds: new Set([idea.id]),
        importedEdgeIds: new Set([modelEdge.id]),
      })

      // Totals are unchanged: an imported row is still a row of the build.
      expect(store.countsByRepo()).toEqual({
        'agent-desk': { nodes: 2, edges: 2 },
        'nexuus-bot': { nodes: 1, edges: 0 },
      })
      expect(store.importedCountsByRepo()).toEqual({
        'agent-desk': { importedNodes: 1, importedEdges: 1 },
      })
      expect(store.listNodes({ imported: true }).nodes.map((node) => node.id)).toEqual([idea.id])
      expect(store.listNodes({ imported: false }).total).toBe(2)
    } finally {
      store.close()
    }
  })

  it('upgrades a version 1 database in place, keeping its rows', () => {
    const path = tempDbPath()
    const db = openDatabase(path)
    const first = MIGRATIONS[0]
    if (first === undefined) throw new Error('no migrations')
    db.exec(first.sql)
    db.exec(`
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
    `)
    db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
      first.version,
      first.name,
      ISO,
    )
    db.prepare('INSERT INTO builds (id, metadata, created_at) VALUES (?, ?, ?)').run(
      'old-build',
      JSON.stringify(META),
      ISO,
    )
    db.prepare(
      `INSERT INTO nodes (build_id, id, repo, kind, label, props, provenance, extractor)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('old-build', 'nexuus-bot:Module/old', 'nexuus-bot', 'Module', 'old', '{}', 'parsed', 't')
    db.close()

    const store = new GraphStore(path)
    try {
      store.setCurrentBuild('old-build')
      expect(store.listNodes().nodes.map((node) => node.id)).toEqual(['nexuus-bot:Module/old'])
      expect(store.importedCountsByRepo()).toEqual({})
      const node = makeNode('nexuus-bot:Module/new', { kind: 'Module' })
      store.writeGraph('old-build', [node], [], { importedNodeIds: new Set([node.id]) })
      expect(store.importedCountsByRepo()).toEqual({
        'nexuus-bot': { importedNodes: 1, importedEdges: 0 },
      })
    } finally {
      store.close()
    }
  })
})

describe('GraphStore builds', () => {
  it('lists builds oldest first and deletes a non-current build with its graph', () => {
    // A file database, so a second connection can see what deleteBuild removed.
    const path = tempDbPath()
    const store = new GraphStore(path)
    try {
      const first = store.createBuild(META)
      const second = store.createBuild({ ...META, substrate: 'graphify' })
      store.setCurrentBuild(second.id)
      const a = makeNode('nexuus-bot:Module/a', { kind: 'Module' })
      const b = makeNode('nexuus-bot:Route/b', { kind: 'Route' })
      store.writeGraph(first.id, [a, b], [makeEdge(a.id, b.id, { id: 'old-edge' })])

      expect(store.listBuilds().map((build) => build.id)).toEqual([first.id, second.id])
      expect(() => store.deleteBuild(second.id)).toThrow(GraphStoreError)

      // The store's queries only see the current build, so the cascade is read
      // from the database itself.
      const db = new Database(path)
      try {
        const rows = (table: string): number =>
          (
            db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE build_id = ?`).get(first.id) as {
              n: number
            }
          ).n
        expect(rows('nodes')).toBe(2)
        expect(rows('edges')).toBe(1)
        store.deleteBuild(first.id)
        expect(rows('nodes')).toBe(0)
        expect(rows('edges')).toBe(0)
      } finally {
        db.close()
      }
      expect(store.listBuilds().map((build) => build.id)).toEqual([second.id])
      expect(() => store.deleteBuild(first.id)).toThrow(GraphStoreError)
    } finally {
      store.close()
    }
  })

  it('counts nodes and edges per repository, attributing an edge to its source', () => {
    const store = openStore()
    try {
      store.writeGraph(
        currentBuildId(store),
        [
          makeNode('agent-desk:Module/a', { kind: 'Module', extractor: 'substrate' }),
          makeNode('agent-desk:Symbol/b', { kind: 'Symbol', extractor: 'registry' }),
          makeNode('nexuus-bot:Route/c', { kind: 'Route' }),
        ],
        [
          makeEdge('agent-desk:Module/a', 'agent-desk:Symbol/b', { id: 'e1' }),
          makeEdge('agent-desk:Symbol/b', 'nexuus-bot:Route/c', { id: 'e2', relation: 'ports_to' }),
        ],
      )
      expect(store.countsByRepo()).toEqual({
        'agent-desk': { nodes: 2, edges: 2 },
        'nexuus-bot': { nodes: 1, edges: 0 },
      })
      expect(store.countsByExtractor()).toEqual({
        'agent-desk': {
          substrate: { nodes: 1, edges: 1 },
          registry: { nodes: 1, edges: 1 },
        },
        'nexuus-bot': { test: { nodes: 1, edges: 0 } },
      })
      // The query orders by repository then extractor, so the JSON key order is stable.
      expect(Object.keys(store.countsByExtractor()['agent-desk'] ?? {})).toEqual([
        'registry',
        'substrate',
      ])
    } finally {
      store.close()
    }
  })
})

describe('GraphStore integrity', () => {
  it('rejects dangling edges with a typed error and writes nothing', () => {
    const store = openStore()
    try {
      const buildId = currentBuildId(store)
      const known = makeNode('nexuus-bot:Route/ask')
      const edges = Array.from({ length: 12 }, (_, index) =>
        makeEdge('nexuus-bot:Route/ask', `nexuus-bot:Missing/x${index}`, {
          id: `dangling-${index}`,
        }),
      )
      let caught: unknown
      try {
        store.writeGraph(buildId, [known], edges)
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(DanglingEdgesError)
      const dangling = caught as DanglingEdgesError
      expect(dangling.total).toBe(12)
      expect(dangling.dangling).toHaveLength(10)
      expect(dangling.dangling[0]?.missing).toEqual(['nexuus-bot:Missing/x0'])
      expect(store.listNodes().total).toBe(0)
      expect(store.stats().edges.total).toBe(0)
    } finally {
      store.close()
    }
  })

  it('accepts edges that point at nodes written by an earlier call', () => {
    const store = openStore()
    try {
      const buildId = currentBuildId(store)
      const a = makeNode('nexuus-bot:Module/a', { kind: 'Module' })
      const b = makeNode('nexuus-bot:Route/b', { kind: 'Route' })
      store.writeGraph(buildId, [a], [])
      store.writeGraph(buildId, [b], [makeEdge(a.id, b.id)])
      expect(store.getEdgesOf(a.id, 'out')).toHaveLength(1)
    } finally {
      store.close()
    }
  })

  it('rejects duplicate node ids without writing the batch', () => {
    const store = openStore()
    try {
      const buildId = currentBuildId(store)
      const node = makeNode('nexuus-bot:Module/a', { kind: 'Module' })
      store.writeGraph(buildId, [node], [])
      expect(() => store.writeGraph(buildId, [node], [])).toThrow(GraphStoreError)
      expect(store.listNodes().total).toBe(1)
    } finally {
      store.close()
    }
  })

  it('rejects a graph for an unknown build', () => {
    const store = openStore()
    try {
      expect(() => store.writeGraph('missing-build', [], [])).toThrow(GraphStoreError)
    } finally {
      store.close()
    }
  })
})
