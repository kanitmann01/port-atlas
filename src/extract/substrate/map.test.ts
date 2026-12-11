import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ATLAS_CODES, AtlasError } from '../../core/errors.ts'
import { nodeSchema } from '../../shared/contracts.ts'
import { parseNodeId } from '../../shared/ids.ts'
import { mapRawGraph, parseRawGraph, type RawGraph, sanitizeRelation } from './map.ts'

const REPOS = ['agent-desk', 'nexuus-bot']

function raw(value: unknown): RawGraph {
  return parseRawGraph(value, 'test')
}

function map(value: unknown, repos: string[] = REPOS) {
  return mapRawGraph(raw(value), { repos, extractor: 'graphify' })
}

describe('parseRawGraph', () => {
  it('reads edges and networkx links, refusing anything else', () => {
    const graph = raw({
      nodes: [{ id: 'a' }],
      edges: [{ source: 'a', target: 'a' }],
      links: [{ source: 'a', target: 'a' }],
    })
    expect(graph.edges).toHaveLength(2)
    expect(() => raw({ nodes: 'nope' })).toThrow(AtlasError)
    let caught: unknown
    try {
      raw({ nodes: [{ id: '' }] })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(AtlasError)
    expect((caught as AtlasError).code).toBe(ATLAS_CODES.graphInvalid)
  })
})

describe('sanitizeRelation', () => {
  it.each([
    ['calls', 'calls'],
    ['imports_from', 'imports_from'],
    ['Has Space', 'has_space'],
    ['2fa', 'rel_2fa'],
    ['--', 'references'],
  ])('turns %s into %s', (input, expected) => {
    expect(sanitizeRelation(input)).toBe(expected)
  })
})

describe('mapRawGraph', () => {
  it('keeps the same local id in two repositories as two nodes', () => {
    const mapped = map({
      nodes: [
        { id: 'agent-desk::auth_login', repo: 'agent-desk', label: 'login()', _callable: true },
        { id: 'nexuus-bot::auth_login', repo: 'nexuus-bot', label: 'login()', _callable: true },
      ],
    })
    expect(mapped.nodes.map((node) => node.id)).toEqual([
      'agent-desk:Symbol/auth_login',
      'nexuus-bot:Symbol/auth_login',
    ])
    expect(mapped.nodes.map((node) => node.repo)).toEqual(['agent-desk', 'nexuus-bot'])
  })

  it('maps file nodes, symbols and their line numbers', () => {
    const mapped = map(
      {
        nodes: [
          {
            id: 'r::src_app_py',
            repo: 'r',
            label: 'app.py',
            source_file: 'src/app.py',
            source_location: 'L1',
          },
          {
            id: 'r::src_app_hello',
            repo: 'r',
            label: 'hello()',
            source_file: 'src/app.py',
            source_location: 'L12',
            _callable: true,
          },
          { id: 'r::json', repo: 'r', label: 'json' },
        ],
      },
      ['r'],
    )
    expect(mapped.nodes).toEqual([
      expect.objectContaining({
        id: 'r:File/src_app_py',
        kind: 'File',
        file: 'src/app.py',
        line: 1,
      }),
      expect.objectContaining({
        id: 'r:Module/json',
        kind: 'Module',
        label: 'json',
        props: { repo: 'r' },
      }),
      expect.objectContaining({
        id: 'r:Symbol/src_app_hello',
        kind: 'Symbol',
        file: 'src/app.py',
        line: 12,
      }),
    ])
  })

  it('sanitises ids the grammar cannot carry and skips untagged nodes', () => {
    const mapped = map(
      {
        nodes: [
          { id: 'tag::my symbol', repo: 'tag', label: 'my symbol' },
          { id: 'other::thing', repo: 'other', label: 'thing' },
        ],
      },
      ['tag'],
    )
    expect(mapped.nodes.map((node) => node.id)).toEqual(['tag:Module/my_symbol'])
    expect(mapped.skippedNodes).toBe(1)
  })

  it('keeps the first node when two raw ids clean up to the same id', () => {
    const mapped = map(
      {
        nodes: [
          { id: 'r::a b', repo: 'r', label: 'first' },
          { id: 'r::a_b', repo: 'r', label: 'second' },
        ],
      },
      ['r'],
    )
    expect(mapped.nodes.map((node) => node.label)).toEqual(['first'])
    expect(mapped.skippedNodes).toBe(1)
  })

  it('drops edges with an unmapped endpoint and dedupes parallel edges', () => {
    const mapped = map(
      {
        nodes: [
          { id: 'r::a', repo: 'r', label: 'a', _callable: true },
          { id: 'r::b', repo: 'r', label: 'b', _callable: true },
        ],
        edges: [
          { source: 'r::a', target: 'r::b', relation: 'calls' },
          { source: 'r::a', target: 'r::b', relation: 'calls' },
          { source: 'r::a', target: 'r::missing', relation: 'calls' },
        ],
      },
      ['r'],
    )
    expect(mapped.edges.map((edge) => edge.id)).toEqual(['r:Symbol/a|calls|r:Symbol/b'])
    expect(mapped.droppedEdges).toBe(1)
  })

  it('maps confidence to provenance and keeps the tool relation when renamed', () => {
    const mapped = map(
      {
        nodes: [
          { id: 'r::a', repo: 'r', label: 'a', _callable: true },
          { id: 'r::b', repo: 'r', label: 'b', _callable: true },
        ],
        edges: [
          {
            source: 'r::a',
            target: 'r::b',
            relation: 'Calls',
            confidence: 'INFERRED',
            source_file: 'a.py',
          },
        ],
      },
      ['r'],
    )
    expect(mapped.edges[0]).toMatchObject({
      relation: 'calls',
      provenance: 'proposed',
      props: { confidence: 'INFERRED', toolRelation: 'Calls' },
      evidence: ['a.py'],
    })
  })

  it('maps a golden merged graph sampled from both real repositories', () => {
    const fixture = join(import.meta.dirname, '__fixtures__', 'golden-merged.json')
    const mapped = mapRawGraph(parseRawGraph(JSON.parse(readFileSync(fixture, 'utf8')), fixture), {
      repos: REPOS,
      extractor: 'graphify',
    })

    expect(mapped).toMatchObject({ droppedEdges: 0, skippedNodes: 0 })
    expect(mapped.nodes).toHaveLength(59)
    expect(mapped.edges).toHaveLength(95)
    for (const node of mapped.nodes) {
      expect(nodeSchema.safeParse(node).success).toBe(true)
      expect(parseNodeId(node.id)?.repo).toBe(node.repo)
      expect(node.extractor).toBe('graphify')
      expect(node.provenance).toBe('parsed')
    }
    const ids = new Set(mapped.nodes.map((node) => node.id))
    for (const edge of mapped.edges) {
      expect(ids.has(edge.source)).toBe(true)
      expect(ids.has(edge.target)).toBe(true)
    }
    expect(mapped.nodes.filter((node) => node.repo === 'agent-desk').length).toBe(43)
    expect(mapped.nodes.filter((node) => node.repo === 'nexuus-bot').length).toBe(16)
    expect(
      mapped.nodes.find((node) => node.id === 'agent-desk:File/src_nexuusbot_calendar_core'),
    ).toMatchObject({
      kind: 'File',
      label: 'core.py',
      file: 'src/nexuusbot/calendar/core.py',
      line: 1,
    })
    expect(
      mapped.nodes.find(
        (node) => node.id === 'agent-desk:Symbol/src_nexuusbot_calendar_core_calendarunreadable',
      ),
    ).toMatchObject({
      kind: 'Symbol',
      label: 'CalendarUnreadable',
      file: 'src/nexuusbot/calendar/core.py',
      line: 22,
    })
    expect(
      mapped.nodes.find((node) => node.id === 'nexuus-bot:File/src_shared_loopback'),
    ).toMatchObject({ kind: 'File', file: 'src/shared/loopback.ts' })
  })
})
