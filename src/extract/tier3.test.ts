import { describe, expect, it } from 'vitest'
import type { Edge, Node } from '../shared/contracts.ts'
import { nodeIdSchema } from '../shared/ids.ts'
import { applyTier3Maps } from './tier3.ts'

function node(
  id: string,
  kind: string,
  label: string,
  extra: Partial<Node> & { props?: Record<string, unknown> } = {},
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

const SRC = 'agent-desk'
const TGT = 'nexuus-bot'

const PYTHON_SOURCE = [
  'def fetch_inbox(raw, user_id):',
  '    title = clean(raw)',
  '    user_id = user_id.strip()',
  '    profile.name = title',
  '    return render_inbox(title, raw, mystery)',
  '',
].join('\r\n')

const TYPESCRIPT_SOURCE = [
  'export function fetchInbox(raw: string, userId: string) {',
  '  const title = clean(raw);',
  '  const trimmed = userId.trim();',
  '  profile.name = title;',
  '  return renderInbox(title, raw);',
  '}',
  '',
].join('\n')

function fixture(): { nodes: Node[]; edges: Edge[]; sources: Map<string, string> } {
  const nodes: Node[] = [
    node(`${SRC}:Symbol/fetch_inbox`, 'Symbol', 'fetch_inbox()', {
      file: 'src/feed.py',
      line: 1,
    }),
    node(`${TGT}:Symbol/fetchInbox`, 'Symbol', 'fetchInbox()', {
      file: 'src/feed.ts',
      line: 1,
    }),
    node(`${SRC}:Symbol/no_source`, 'Symbol', 'no_source()', {
      file: 'src/absent.rb',
      line: 1,
    }),
  ]
  const sources = new Map([
    [`${SRC}:src/feed.py`, PYTHON_SOURCE],
    [`${TGT}:src/feed.ts`, TYPESCRIPT_SOURCE],
  ])
  return { nodes, edges: [], sources }
}

function apply(nodes: Node[], edges: Edge[], sources: Map<string, string>) {
  return applyTier3Maps({ nodes, edges, sourceRepo: SRC, targetRepo: TGT, sources })
}

describe('applyTier3Maps data points', () => {
  it('yields origin, transformation and destination evidence for a fixture function', () => {
    const { nodes, edges, sources } = fixture()
    const out = apply(nodes, edges, sources)
    const byId = new Map(out.nodes.map((entry) => [entry.id, entry]))

    const raw = byId.get(`${SRC}:DataPoint/fetch_inbox__raw`)
    expect(raw?.kind).toBe('DataPoint')
    expect(raw?.props).toMatchObject({
      tier: 'tier3',
      name: 'raw',
      functionName: 'fetch_inbox',
      origin: 'parameter',
      matchStatus: 'matched',
    })
    expect(raw?.props.destinations).toEqual(
      expect.arrayContaining(['assignment', 'call-argument', 'return']),
    )
    expect(raw?.props.evidence).toEqual(
      expect.arrayContaining([
        `${SRC}:src/feed.py:1`,
        `${SRC}:src/feed.py:2`,
        `${SRC}:src/feed.py:5`,
      ]),
    )
    expect(raw?.extractor).toBe('tier3-maps')

    const title = byId.get(`${SRC}:DataPoint/fetch_inbox__title`)
    expect(title?.props).toMatchObject({ origin: 'assignment' })
    expect(title?.props.transformations).toEqual(['clean(raw)'])
    expect(title?.props.destinations).toEqual(expect.arrayContaining(['assignment', 'return']))

    const userId = byId.get(`${SRC}:DataPoint/fetch_inbox__user_id`)
    expect(userId?.props).toMatchObject({ origin: 'parameter', matchStatus: 'matched' })
    expect(userId?.props.transformations).toEqual(['user_id.strip()'])

    const field = [...byId.values()].find((entry) => entry.props.name === 'profile.name')
    expect(field?.id).toMatch(
      new RegExp(`^${SRC}:DataPoint/fetch_inbox__profile_name_[0-9a-f]{8}$`),
    )
    expect(field?.props).toMatchObject({ origin: 'assignment', name: 'profile.name' })
    expect(field?.props.destinations).toEqual(['field-write'])
    expect(field?.props.evidence).toEqual([`${SRC}:src/feed.py:4`])
  })

  it('contains each data point in its function with tier props and no dangling edges', () => {
    const { nodes, edges, sources } = fixture()
    const out = apply(nodes, edges, sources)
    expect(out.edges).toContainEqual(
      expect.objectContaining({
        source: `${SRC}:Symbol/fetch_inbox`,
        target: `${SRC}:DataPoint/fetch_inbox__raw`,
        relation: 'contains',
        props: { tier: 'tier3' },
      }),
    )
    const ids = new Set(out.nodes.map((entry) => entry.id))
    for (const entry of out.edges) {
      expect(ids.has(entry.source)).toBe(true)
      expect(ids.has(entry.target)).toBe(true)
    }
    expect(out.summary.tier3DataPoints).toBeGreaterThan(0)
    expect(out.summary.tier3SkippedFunctions).toBe(1)
  })

  it('matches counterparts across naming conventions and traces them with ports_to', () => {
    const { nodes, edges, sources } = fixture()
    const out = apply(nodes, edges, sources)
    const byId = new Map(out.nodes.map((entry) => [entry.id, entry]))
    expect(byId.get(`${SRC}:DataPoint/fetch_inbox__user_id`)?.props.counterpart).toBe(
      `${TGT}:DataPoint/fetchInbox__userId`,
    )
    expect(byId.get(`${TGT}:DataPoint/fetchInbox__userId`)?.props.counterpart).toBe(
      `${SRC}:DataPoint/fetch_inbox__user_id`,
    )
    expect(out.edges).toContainEqual(
      expect.objectContaining({
        source: `${SRC}:DataPoint/fetch_inbox__raw`,
        target: `${TGT}:DataPoint/fetchInbox__raw`,
        relation: 'ports_to',
        props: { tier: 'tier3' },
      }),
    )
  })

  it('reports unmatched data points as unmatched instead of dropping them', () => {
    const { nodes, edges, sources } = fixture()
    const out = apply(nodes, edges, sources)
    const byId = new Map(out.nodes.map((entry) => [entry.id, entry]))

    const trimmed = byId.get(`${TGT}:DataPoint/fetchInbox__trimmed`)
    expect(trimmed?.props).toMatchObject({
      tier: 'tier3',
      origin: 'assignment',
      counterpart: 'unknown',
      matchStatus: 'unmatched',
    })
    expect(trimmed?.props.transformations).toEqual(['userId.trim()'])

    const mystery = byId.get(`${SRC}:DataPoint/fetch_inbox__mystery`)
    expect(mystery?.props).toMatchObject({
      origin: 'unknown',
      counterpart: 'unknown',
      matchStatus: 'unmatched',
    })
    expect(
      out.edges.some((entry) => entry.relation === 'ports_to' && entry.source === mystery?.id),
    ).toBe(false)
    expect(out.summary.tier3Unmatched).toBeGreaterThanOrEqual(2)
  })

  it('reads TypeScript arrow functions and Python loops and augmented assignments', () => {
    const nodes: Node[] = [
      node(`${TGT}:Symbol/bump`, 'Symbol', 'bump()', { file: 'src/math.ts', line: 1 }),
      node(`${SRC}:Symbol/scan`, 'Symbol', 'scan()', { file: 'src/scan.py', line: 1 }),
    ]
    const sources = new Map([
      [
        `${TGT}:src/math.ts`,
        [
          'export const bump = (count: number) => {',
          '  const next = count + 1;',
          '  return next;',
          '};',
          '',
        ].join('\n'),
      ],
      [
        `${SRC}:src/scan.py`,
        [
          'def scan(rows):',
          '    total = 0',
          '    for row in rows:',
          '        total += row',
          '    return total',
          '',
        ].join('\n'),
      ],
    ])
    const out = apply(nodes, [], sources)
    const byId = new Map(out.nodes.map((entry) => [entry.id, entry]))

    const next = byId.get(`${TGT}:DataPoint/bump__next`)
    expect(next?.props).toMatchObject({ origin: 'assignment', functionName: 'bump' })
    expect(next?.props.transformations).toEqual(['count + 1'])
    const count = byId.get(`${TGT}:DataPoint/bump__count`)
    expect(count?.props).toMatchObject({ origin: 'parameter' })
    expect(count?.props.destinations).toEqual(expect.arrayContaining(['assignment']))

    const total = byId.get(`${SRC}:DataPoint/scan__total`)
    expect(total?.props.transformations).toEqual(['0', '+= row'])
    expect(total?.props.destinations).toEqual(expect.arrayContaining(['return']))
    expect(byId.get(`${SRC}:DataPoint/scan__row`)?.props).toMatchObject({
      origin: 'assignment',
    })
    expect(byId.get(`${SRC}:DataPoint/scan__rows`)?.props).toMatchObject({
      origin: 'parameter',
    })
  })

  it('is idempotent: applying it to its own output adds nothing twice', () => {
    const { nodes, edges, sources } = fixture()
    const once = apply(nodes, edges, sources)
    const twice = apply(once.nodes, once.edges, sources)
    expect(twice.edges).toHaveLength(once.edges.length)
    expect(twice.nodes).toHaveLength(once.nodes.length)
    const ids = twice.edges.map((entry) => entry.id)
    expect(new Set(ids).size).toBe(ids.length)
    const nodeIds = twice.nodes.map((entry) => entry.id)
    expect(new Set(nodeIds).size).toBe(nodeIds.length)
  })

  it('skips code fragments from minified loops instead of emitting invalid ids', () => {
    const nodes: Node[] = [
      node(`${SRC}:Symbol/renderTiles`, 'Symbol', 'renderTiles()', {
        file: 'assets/tiles.js',
        line: 1,
      }),
    ]
    const source = [
      'export function renderTiles(samples, x0, x1) {',
      '  for (let j = 0; j <= 24; j++) { const v = x0 + ((x1 - x0) * j) / 24; for (const rr of samples) { seen += rr; } }',
      '  return seen;',
      '}',
      '',
    ].join('\n')
    const out = apply(nodes, [], new Map([[`${SRC}:assets/tiles.js`, source]]))

    const points = out.nodes.filter((entry) => entry.kind === 'DataPoint')
    expect(points.length).toBeGreaterThan(0)
    for (const point of points) {
      expect(nodeIdSchema.safeParse(point.id).success).toBe(true)
      expect(point.label).not.toContain('j = 0')
      expect(point.id).not.toContain('j_=_0')
    }
    expect(points.map((entry) => entry.label)).toContain('samples')
    expect(out.summary.tier3SkippedDataPoints).toBeGreaterThanOrEqual(1)
  })

  it('adds nothing when no sources are supplied', () => {
    const { nodes, edges } = fixture()
    const out = applyTier3Maps({
      nodes,
      edges,
      sourceRepo: SRC,
      targetRepo: TGT,
      sources: new Map(),
    })
    expect(out.nodes).toHaveLength(nodes.length)
    expect(out.edges).toHaveLength(edges.length)
    expect(out.summary.tier3DataPoints).toBe(0)
  })
})

describe('applyTier3Maps Go functions (ticket #177)', () => {
  const GO_SOURCE = [
    'package feed',
    '',
    'func Parse(raw string, userID string) string {',
    '    title := clean(raw)',
    '    userID = trim(userID)',
    '    label := title',
    '    return label',
    '}',
    '',
  ].join('\n')
  const TS_TARGET = [
    'export function parse(raw: string, userId: string) {',
    '  const title = clean(raw);',
    '  const trimmed = userId.trim();',
    '  return title;',
    '}',
    '',
  ].join('\n')

  function goFixture() {
    return {
      nodes: [
        node(`${SRC}:Symbol/parse`, 'Symbol', 'Parse()', { file: 'src/feed.go', line: 3 }),
        node(`${TGT}:Symbol/parse`, 'Symbol', 'parse()', { file: 'src/feed.ts', line: 1 }),
      ] as Node[],
      sources: new Map([
        [`${SRC}:src/feed.go`, GO_SOURCE],
        [`${TGT}:src/feed.ts`, TS_TARGET],
      ]),
    }
  }

  it('reads Go parameters, := assignments and returns, matched to TypeScript points', () => {
    const { nodes, sources } = goFixture()
    const out = apply(nodes, [], sources)
    const byId = new Map(out.nodes.map((entry) => [entry.id, entry]))

    const raw = byId.get(`${SRC}:DataPoint/parse__raw`)
    expect(raw?.props).toMatchObject({
      tier: 'tier3',
      name: 'raw',
      functionName: 'Parse',
      origin: 'parameter',
      matchStatus: 'matched',
      counterpart: `${TGT}:DataPoint/parse__raw`,
    })
    const title = byId.get(`${SRC}:DataPoint/parse__title`)
    expect(title?.props).toMatchObject({ origin: 'assignment', matchStatus: 'matched' })
    expect(title?.props.transformations).toEqual(['clean(raw)'])
    expect(title?.props.destinations).toEqual(expect.arrayContaining(['assignment']))
    const userID = byId.get(`${SRC}:DataPoint/parse__userID`)
    expect(userID?.props).toMatchObject({ origin: 'parameter', matchStatus: 'matched' })
    expect(userID?.props.transformations).toEqual(['trim(userID)'])
    expect(out.edges).toContainEqual(
      expect.objectContaining({
        source: `${SRC}:DataPoint/parse__title`,
        target: `${TGT}:DataPoint/parse__title`,
        relation: 'ports_to',
        confidence: 1,
      }),
    )
    expect(out.summary.tier3Functions).toBe(2)
  })

  it('skips the Go receiver, reads shared-type parameters and range targets', () => {
    const go = [
      'package feed',
      '',
      'func (s *Feed) Collect(a, b int, items []string) int {',
      '    total := 0',
      '    for _, item := range items {',
      '        total += len(item)',
      '    }',
      '    return total',
      '}',
      '',
    ].join('\n')
    const nodes = [
      node(`${SRC}:Module/feed_collect`, 'Module', '.Collect()', {
        file: 'src/feed.go',
        line: 3,
      }),
    ] as Node[]
    const out = apply(nodes, [], new Map([[`${SRC}:src/feed.go`, go]]))
    const points = out.nodes.filter((entry) => entry.kind === 'DataPoint' && entry.repo === SRC)
    const names = points.map((entry) => entry.props.name).sort()
    expect(names).toEqual(['a', 'b', 'item', 'items', 'total'])
    const byName = new Map(points.map((entry) => [entry.props.name, entry]))
    expect(byName.get('a')?.props.origin).toBe('parameter')
    expect(byName.get('b')?.props.origin).toBe('parameter')
    expect(byName.get('item')?.props.origin).toBe('assignment')
    expect(byName.get('total')?.props.destinations).toEqual(
      expect.arrayContaining(['assignment', 'return']),
    )
    expect(out.summary.tier3DataPoints).toBe(5)
  })

  it('skips the blank identifier in Go assignments, keeping sibling targets and reads (ticket #181)', () => {
    const go = [
      'package feed',
      '',
      'func Load(raw string) string {',
      '    _ = raw',
      '    title, _ := clean(raw)',
      '    _, trimmed := clean(raw)',
      '    return title',
      '}',
      '',
    ].join('\n')
    const nodes = [
      node(`${SRC}:Symbol/load`, 'Symbol', 'Load()', { file: 'src/feed.go', line: 3 }),
    ] as Node[]
    const out = apply(nodes, [], new Map([[`${SRC}:src/feed.go`, go]]))
    const points = out.nodes.filter((entry) => entry.kind === 'DataPoint' && entry.repo === SRC)
    const names = points.map((entry) => entry.props.name).sort()
    expect(names).toEqual(['raw', 'title', 'trimmed'])
    expect(points.some((entry) => entry.props.name === '_')).toBe(false)
    const byName = new Map(points.map((entry) => [entry.props.name, entry]))
    expect(byName.get('raw')?.props.origin).toBe('parameter')
    expect(byName.get('raw')?.props.destinations).toEqual(expect.arrayContaining(['assignment']))
    expect(byName.get('title')?.props).toMatchObject({ origin: 'assignment' })
    expect(byName.get('title')?.props.transformations).toEqual(['clean(raw)'])
    expect(byName.get('trimmed')?.props).toMatchObject({ origin: 'assignment' })
    expect(out.summary.tier3DataPoints).toBe(3)
  })

  it('reads a Go named result group as parameters (ticket #181)', () => {
    const go = [
      'package feed',
      '',
      'func Fetch(raw string) (result string, err error) {',
      '    result = clean(raw)',
      '    err = nil',
      '    return result, err',
      '}',
      '',
    ].join('\n')
    const nodes = [
      node(`${SRC}:Symbol/fetch`, 'Symbol', 'Fetch()', { file: 'src/feed.go', line: 3 }),
    ] as Node[]
    const out = apply(nodes, [], new Map([[`${SRC}:src/feed.go`, go]]))
    const points = out.nodes.filter((entry) => entry.kind === 'DataPoint' && entry.repo === SRC)
    const names = points.map((entry) => entry.props.name).sort()
    expect(names).toEqual(['err', 'raw', 'result'])
    const byName = new Map(points.map((entry) => [entry.props.name, entry]))
    expect(byName.get('result')?.props).toMatchObject({ origin: 'parameter' })
    expect(byName.get('result')?.props.destinations).toEqual(expect.arrayContaining(['return']))
    expect(byName.get('err')?.props).toMatchObject({ origin: 'parameter' })
    expect(byName.get('raw')?.props).toMatchObject({ origin: 'parameter' })
    expect(out.summary.tier3DataPoints).toBe(3)
  })

  it('names no data point for an unnamed Go result group (ticket #181)', () => {
    const go = [
      'package feed',
      '',
      'func Fetch(raw string) (string, error) {',
      '    return clean(raw), nil',
      '}',
      '',
    ].join('\n')
    const nodes = [
      node(`${SRC}:Symbol/fetch`, 'Symbol', 'Fetch()', { file: 'src/feed.go', line: 3 }),
    ] as Node[]
    const out = apply(nodes, [], new Map([[`${SRC}:src/feed.go`, go]]))
    const points = out.nodes.filter((entry) => entry.kind === 'DataPoint' && entry.repo === SRC)
    expect(points.map((entry) => entry.props.name)).toEqual(['raw'])
    expect(out.summary.tier3DataPoints).toBe(1)
  })
})
