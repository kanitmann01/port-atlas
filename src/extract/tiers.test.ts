import { describe, expect, it } from 'vitest'
import type { Edge, Node } from '../shared/contracts.ts'
import { nodeIdSchema } from '../shared/ids.ts'
import type { JsonObject } from '../shared/json.ts'
import { applyTierMaps } from './tiers.ts'

function node(
  id: string,
  kind: string,
  label: string,
  extra: Partial<Node> & { props?: JsonObject } = {},
): Node {
  const repo = id.split(':')[0] ?? 'agent-desk'
  return {
    id,
    repo,
    kind,
    label,
    props: extra.props ?? {},
    provenance: 'parsed',
    extractor: 'test',
    ...Object.fromEntries(Object.entries(extra).filter(([key]) => key !== 'props')),
  } as Node
}

function edge(source: string, relation: string, target: string, extra: Partial<Edge> = {}): Edge {
  return {
    id: `${source}|${relation}|${target}`,
    source,
    target,
    relation,
    props: {},
    provenance: 'parsed',
    ...extra,
  }
}

const SRC = 'agent-desk'
const TGT = 'nexuus-bot'

function fixture(): { nodes: Node[]; edges: Edge[] } {
  const nodes: Node[] = [
    node(`${SRC}:Screen/root`, 'Screen', 'Dashboard', {
      file: 'src/app/server/static/navigation.json',
      line: 2,
      props: { href: '/', label: 'Dashboard' },
    }),
    node(`${SRC}:Screen/inbox`, 'Screen', 'Inbox', {
      file: 'src/app/server/static/navigation.json',
      line: 3,
      props: { href: '/inbox', label: 'Inbox' },
    }),
    node(`${SRC}:Screen/inbox-list`, 'Screen', 'Inbox list', {
      file: 'src/app/server/static/navigation.json',
      line: 4,
      props: { href: '/inbox/list', label: 'Inbox list' },
    }),
    node(`${TGT}:Screen/inbox`, 'Screen', 'Inbox', {
      file: 'src/renderer/src/views.ts',
      line: 5,
      props: { order: 1 },
    }),
    node(`${SRC}:Route/get-inbox-list`, 'Route', 'GET /inbox/list', {
      file: 'src/app/server/routes.py',
      line: 7,
      props: { method: 'GET', path: '/inbox/list', handler: 'list_inbox' },
    }),
    node(`${SRC}:Action/list_inbox`, 'Action', 'list_inbox', {
      file: 'src/app/server/inbox.py',
      line: 11,
    }),
    node(`${SRC}:File/src/app/server/inbox.py`, 'File', 'inbox.py', {
      file: 'src/app/server/inbox.py',
      line: 1,
    }),
    node(`${TGT}:Screen/desk`, 'Screen', 'Desk', {
      file: 'src/renderer/src/views.ts',
      line: 3,
      props: { order: 0 },
    }),
    node(`${TGT}:IpcChannel/brief:get`, 'IpcChannel', 'brief:get', {
      file: 'src/shared/ipc-channels.ts',
      line: 2,
    }),
    node(`${TGT}:Action/handler/brief:get`, 'Action', 'handle brief:get', {
      file: 'src/main/ipc.ts',
      line: 3,
      props: { channel: 'brief:get', method: 'handle', role: 'handler' },
    }),
    node(`${TGT}:File/src/main/ipc.ts`, 'File', 'ipc.ts', {
      file: 'src/main/ipc.ts',
      line: 1,
    }),
    node(`${TGT}:DbTable/briefs`, 'DbTable', 'briefs', {
      file: 'src/main/ipc.ts',
      line: 9,
      props: { columns: ['id'] },
    }),
    node(`${SRC}:Symbol/fetch_inbox`, 'Symbol', 'fetch_inbox()', {
      file: 'src/functions.py',
      line: 1,
    }),
    node(`${SRC}:Symbol/render_inbox`, 'Symbol', 'render_inbox()', {
      file: 'src/functions.py',
      line: 5,
    }),
    node(`${SRC}:Module/InboxStore`, 'Module', 'InboxStore', {
      file: 'src/classes.py',
      line: 1,
    }),
    node(`${SRC}:Module/BaseStore`, 'Module', 'BaseStore', {
      file: 'src/classes.py',
      line: 9,
    }),
    node(`${SRC}:Symbol/stub_symbol`, 'Symbol', 'app.py symbol', {
      file: 'src/app.py',
      line: 2,
    }),
  ]
  const edges: Edge[] = [
    edge(`${SRC}:Route/get-inbox-list`, 'renders', `${SRC}:Screen/inbox-list`),
    edge(`${SRC}:Route/get-inbox-list`, 'triggers', `${SRC}:Action/list_inbox`),
    edge(`${TGT}:Screen/desk`, 'invokes', `${TGT}:IpcChannel/brief:get`),
    edge(`${TGT}:IpcChannel/brief:get`, 'handles', `${TGT}:Action/handler/brief:get`),
    edge(`${SRC}:Symbol/fetch_inbox`, 'calls', `${SRC}:Symbol/render_inbox`),
    edge(`${SRC}:Module/InboxStore`, 'inherits', `${SRC}:Module/BaseStore`),
  ]
  return { nodes, edges }
}

describe('applyTierMaps tier 0 capability', () => {
  it('groups source screens into sections and subsections with evidence', () => {
    const { nodes, edges } = fixture()
    const out = applyTierMaps({ nodes, edges, sourceRepo: SRC, targetRepo: TGT })
    const byId = new Map(out.nodes.map((entry) => [entry.id, entry]))

    const unknown = byId.get(`${SRC}:Capability/unknown`)
    expect(unknown?.kind).toBe('Capability')
    expect(unknown?.props).toMatchObject({ tier: 'tier0', section: 'unknown', unknown: true })
    expect(unknown?.extractor).toBe('tier-maps')

    const inbox = byId.get(`${SRC}:Capability/inbox`)
    expect(inbox?.props).toMatchObject({ tier: 'tier0', section: 'inbox' })
    const subsection = byId.get(`${SRC}:Capability/inbox/list`)
    expect(subsection?.props).toMatchObject({ tier: 'tier0', section: 'inbox', subsection: 'list' })

    const contains = out.edges.filter((entry) => entry.relation === 'contains')
    expect(contains).toContainEqual(
      expect.objectContaining({
        source: `${SRC}:Capability/unknown`,
        target: `${SRC}:Screen/root`,
      }),
    )
    expect(contains).toContainEqual(
      expect.objectContaining({ source: `${SRC}:Capability/inbox`, target: `${SRC}:Screen/inbox` }),
    )
    expect(contains).toContainEqual(
      expect.objectContaining({
        source: `${SRC}:Capability/inbox`,
        target: `${SRC}:Capability/inbox/list`,
      }),
    )
    expect(contains).toContainEqual(
      expect.objectContaining({
        source: `${SRC}:Capability/inbox/list`,
        target: `${SRC}:Screen/inbox-list`,
      }),
    )
    // Evidence pointers cite the screen's own location.
    const rootEdge = contains.find((entry) => entry.source === `${SRC}:Capability/unknown`)
    expect(rootEdge?.evidence?.[0]).toContain('navigation.json')
  })

  it('traces a matched section old to new and shows unknowns honestly', () => {
    const { nodes, edges } = fixture()
    const out = applyTierMaps({ nodes, edges, sourceRepo: SRC, targetRepo: TGT })
    const ports = out.edges.filter((entry) => entry.relation === 'ports_to')
    expect(ports).toContainEqual(
      expect.objectContaining({
        source: `${SRC}:Capability/inbox`,
        target: `${TGT}:Capability/inbox`,
      }),
    )
    const byId = new Map(out.nodes.map((entry) => [entry.id, entry]))
    expect(byId.get(`${SRC}:Capability/unknown`)?.props.counterpart).toBe('unknown')
    expect(byId.get(`${SRC}:Capability/inbox/list`)?.props.counterpart).toBe('unknown')
    expect(byId.get(`${SRC}:Capability/inbox`)?.props.counterpart).not.toBe('unknown')
    // No ports_to edge dangles and none is invented for the unknown section.
    const ids = new Set(out.nodes.map((entry) => entry.id))
    for (const entry of ports) {
      expect(ids.has(entry.source)).toBe(true)
      expect(ids.has(entry.target)).toBe(true)
    }
    expect(ports.some((entry) => entry.source === `${SRC}:Capability/unknown`)).toBe(false)
  })

  it('keeps capability ids valid when an href segment is only whitespace', () => {
    const nodes: Node[] = [
      node(`${SRC}:Screen/odd`, 'Screen', 'Odd', {
        file: 'src/nav.json',
        line: 2,
        props: { href: '/ /inbox', label: 'Odd' },
      }),
      node(`${SRC}:Screen/inbox-tail`, 'Screen', 'Tail', {
        file: 'src/nav.json',
        line: 3,
        props: { href: '/inbox/ ', label: 'Tail' },
      }),
    ]
    const out = applyTierMaps({ nodes, edges: [], sourceRepo: SRC, targetRepo: TGT })
    for (const entry of out.nodes) {
      expect(nodeIdSchema.safeParse(entry.id).success).toBe(true)
    }
    expect(out.nodes.some((entry) => entry.id === `${SRC}:Capability/unknown`)).toBe(true)
    expect(out.nodes.some((entry) => entry.id === `${SRC}:Capability/inbox`)).toBe(true)
  })

  it('groups target screens by their view key as sections', () => {
    const { nodes, edges } = fixture()
    const out = applyTierMaps({ nodes, edges, sourceRepo: SRC, targetRepo: TGT })
    const byId = new Map(out.nodes.map((entry) => [entry.id, entry]))
    expect(byId.get(`${TGT}:Capability/inbox`)?.kind).toBe('Capability')
    expect(byId.get(`${TGT}:Capability/desk`)?.kind).toBe('Capability')
    expect(
      out.edges.some(
        (entry) =>
          entry.source === `${TGT}:Capability/desk` &&
          entry.target === `${TGT}:Screen/desk` &&
          entry.relation === 'contains',
      ),
    ).toBe(true)
  })
})

describe('applyTierMaps tier 1 component', () => {
  it('links a source screen to its action through the route that renders and triggers it', () => {
    const { nodes, edges } = fixture()
    const out = applyTierMaps({ nodes, edges, sourceRepo: SRC, targetRepo: TGT })
    expect(out.edges).toContainEqual(
      expect.objectContaining({
        source: `${SRC}:Screen/inbox-list`,
        target: `${SRC}:Action/list_inbox`,
        relation: 'triggers',
      }),
    )
  })

  it('contains handler actions and database tables in their defining files', () => {
    const { nodes, edges } = fixture()
    const out = applyTierMaps({ nodes, edges, sourceRepo: SRC, targetRepo: TGT })
    expect(out.edges).toContainEqual(
      expect.objectContaining({
        source: `${TGT}:File/src/main/ipc.ts`,
        target: `${TGT}:DbTable/briefs`,
        relation: 'contains',
      }),
    )
    expect(out.edges).toContainEqual(
      expect.objectContaining({
        source: `${TGT}:File/src/main/ipc.ts`,
        target: `${TGT}:Action/handler/brief:get`,
        relation: 'contains',
      }),
    )
    // The front-end to back-end chain from the target registry survives intact.
    expect(out.edges).toContainEqual(
      expect.objectContaining({
        source: `${TGT}:Screen/desk`,
        target: `${TGT}:IpcChannel/brief:get`,
        relation: 'invokes',
      }),
    )
    expect(out.edges).toContainEqual(
      expect.objectContaining({
        source: `${TGT}:IpcChannel/brief:get`,
        target: `${TGT}:Action/handler/brief:get`,
        relation: 'handles',
      }),
    )
  })

  it('adds no tier edge whose endpoints are not nodes', () => {
    const { nodes, edges } = fixture()
    const out = applyTierMaps({ nodes, edges, sourceRepo: SRC, targetRepo: TGT })
    const ids = new Set(out.nodes.map((entry) => entry.id))
    for (const entry of out.edges) {
      expect(ids.has(entry.source)).toBe(true)
      expect(ids.has(entry.target)).toBe(true)
    }
  })
})

describe('applyTierMaps tier 2 code connections', () => {
  it('classifies functions and classes from substrate labels and keeps unknown unknown', () => {
    const { nodes, edges } = fixture()
    const out = applyTierMaps({ nodes, edges, sourceRepo: SRC, targetRepo: TGT })
    const byId = new Map(out.nodes.map((entry) => [entry.id, entry]))
    expect(byId.get(`${SRC}:Symbol/fetch_inbox`)?.props.tier2Kind).toBe('function')
    expect(byId.get(`${SRC}:Symbol/render_inbox`)?.props.tier2Kind).toBe('function')
    expect(byId.get(`${SRC}:Module/InboxStore`)?.props.tier2Kind).toBe('class')
    expect(byId.get(`${SRC}:Module/BaseStore`)?.props.tier2Kind).toBe('class')
    expect(byId.get(`${SRC}:Symbol/stub_symbol`)?.props.tier2Kind).toBe('unknown')
  })

  it('keeps the substrate function-to-function and class-to-class connections', () => {
    const { nodes, edges } = fixture()
    const out = applyTierMaps({ nodes, edges, sourceRepo: SRC, targetRepo: TGT })
    expect(out.edges).toContainEqual(
      expect.objectContaining({
        source: `${SRC}:Symbol/fetch_inbox`,
        target: `${SRC}:Symbol/render_inbox`,
        relation: 'calls',
      }),
    )
    expect(out.edges).toContainEqual(
      expect.objectContaining({
        source: `${SRC}:Module/InboxStore`,
        target: `${SRC}:Module/BaseStore`,
        relation: 'inherits',
      }),
    )
    expect(out.summary.tier2FunctionCalls).toBe(1)
    expect(out.summary.tier2ClassLinks).toBe(1)
    expect(out.summary.tier2Functions).toBe(2)
    expect(out.summary.tier2Classes).toBe(2)
  })

  it('is idempotent: applying it to its own output adds nothing twice', () => {
    const { nodes, edges } = fixture()
    const once = applyTierMaps({ nodes, edges, sourceRepo: SRC, targetRepo: TGT })
    const twice = applyTierMaps({
      nodes: once.nodes,
      edges: once.edges,
      sourceRepo: SRC,
      targetRepo: TGT,
    })
    expect(twice.edges).toHaveLength(once.edges.length)
    expect(twice.nodes).toHaveLength(once.nodes.length)
    const ids = twice.edges.map((entry) => entry.id)
    expect(new Set(ids).size).toBe(ids.length)
  })
})
